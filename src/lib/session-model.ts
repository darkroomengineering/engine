// Session model map — session_id → the model display_name the statusline last
// saw for that session, so other hooks (escalate-model.ts) can tell whether
// the session is already running Fable 5 before recommending it as the
// escalation target.
//
// Mirrors version-delta.ts's SessionInstallMapSchema/refreshSessionInstallMap
// pattern exactly: zod schema + pure refresh function here, IO at the call
// site (statusline.ts writes, escalate-model.ts reads via readSessionModel).
// The statusline write site is a hot path rendered on every turn, so the
// write only happens when the entry is new or the model actually changed —
// never on every render.

import { mkdir, open, readdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readValidatedState } from "./hook-runtime.ts";
import { claudePath } from "./platform.ts";
import { z } from "./schema.ts";

const SUBAGENT_TAIL_BYTES = 64 * 1024;
const SUBAGENT_STALE_MS = 30 * 60 * 1000;
const SUBAGENT_CACHE_SUBDIR = "subagent-models";

interface SubagentMeta {
  finished?: boolean | null;
  model?: string | null;
  // The session model the subagent inherits when `model` is unset.
  pickedEffortModel?: string | null;
}

interface CachedSubagentEntry {
  metaMtimeNs: string;
  metaSize: number;
  finished: boolean;
  jsonlMtimeNs?: string;
  jsonlSize?: number;
  model: string | null;
}

interface SubagentDirCache {
  dir: string;
  entries: Record<string, CachedSubagentEntry>;
}

const subagentDirCacheMemory = new Map<string, SubagentDirCache>();
let subagentCacheWrites = 0;

function parseSubagentMeta(raw: unknown): SubagentMeta | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const { finished, model, pickedEffortModel } = obj;
  if (finished !== undefined && finished !== null && typeof finished !== "boolean") return null;
  if (model !== undefined && model !== null && typeof model !== "string") return null;
  if (
    pickedEffortModel !== undefined &&
    pickedEffortModel !== null &&
    typeof pickedEffortModel !== "string"
  ) {
    return null;
  }
  return { finished, model, pickedEffortModel };
}

function parseAssistantModel(
  raw: unknown,
): { type: string; model: string | null | undefined } | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.type !== "string") return null;
  if (obj.message !== undefined) {
    if (typeof obj.message !== "object" || obj.message === null || Array.isArray(obj.message)) {
      return null;
    }
    const msgModel = (obj.message as Record<string, unknown>).model;
    if (msgModel !== undefined && msgModel !== null && typeof msgModel !== "string") {
      return null;
    }
    return { type: obj.type, model: msgModel };
  }
  return { type: obj.type, model: undefined };
}

function normalizeModelName(model: string | null | undefined): string | null {
  return model ? model.replace(/^claude-(.+?)-\d.*$/, "$1") : null;
}

function bigintMtimeMs(mtimeNs: bigint): number {
  return Number(mtimeNs / 1_000_000n) + Number(mtimeNs % 1_000_000n) / 1_000_000;
}

function isSubagentDirCache(raw: unknown, dir: string): raw is SubagentDirCache {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  return (
    obj.dir === dir &&
    typeof obj.entries === "object" &&
    obj.entries !== null &&
    !Array.isArray(obj.entries)
  );
}

async function readSubagentDirCache(
  cachePath: string,
  dir: string,
): Promise<Record<string, CachedSubagentEntry>> {
  const mem = subagentDirCacheMemory.get(cachePath);
  if (mem && mem.dir === dir) return { ...mem.entries };
  try {
    const parsed = JSON.parse(await readFile(cachePath, "utf8")) as unknown;
    if (isSubagentDirCache(parsed, dir)) {
      subagentDirCacheMemory.set(cachePath, parsed);
      return { ...parsed.entries };
    }
  } catch {
    // Missing or corrupt cache degrades to a fresh scan.
  }
  return {};
}

async function writeSubagentDirCache(
  cachePath: string,
  cacheDir: string,
  cache: SubagentDirCache,
): Promise<void> {
  subagentDirCacheMemory.set(cachePath, cache);
  try {
    await mkdir(cacheDir, { recursive: true });
    const tmp = join(cacheDir, `.${process.pid}-${++subagentCacheWrites}.tmp`);
    await writeFile(tmp, JSON.stringify(cache));
    await rename(tmp, cachePath);
  } catch {
    // Cache writes are best-effort; never fail statusline rendering.
  }
}

async function parseSubagentTailModel(
  jsonlPath: string,
  fallback: string | null | undefined,
  now: number,
): Promise<{
  stale: boolean;
  jsonlMtimeNs: string;
  jsonlSize: number;
  model: string | null;
} | null> {
  const file = await open(jsonlPath, "r");
  try {
    const info = await file.stat({ bigint: true });
    const mtimeMs = bigintMtimeMs(info.mtimeNs);
    const jsonlMtimeNs = info.mtimeNs.toString();
    const jsonlSize = Number(info.size);
    // SHORTCUT: infer liveness from mtime.
    // ceiling: a subagent blocked on one tool call for longer than 30 minutes drops out of the count.
    // upgrade: when Claude Code writes a completion field for a killed subagent, read that field.
    if (now - mtimeMs >= SUBAGENT_STALE_MS) {
      return { stale: true, jsonlMtimeNs, jsonlSize, model: null };
    }
    const readSize = Math.min(jsonlSize, SUBAGENT_TAIL_BYTES);
    const start = Math.max(0, jsonlSize - SUBAGENT_TAIL_BYTES);
    let model = fallback;
    if (readSize > 0) {
      const buffer = Buffer.allocUnsafe(readSize);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
      const text = buffer.subarray(0, bytesRead).toString("utf8");
      let minIndex = 0;
      if (start > 0) {
        const firstNl = text.indexOf("\n");
        if (firstNl === -1) {
          return {
            stale: false,
            jsonlMtimeNs,
            jsonlSize,
            model: normalizeModelName(fallback),
          };
        }
        minIndex = firstNl + 1;
      }
      let end = text.length;
      while (end > minIndex) {
        const nl = text.lastIndexOf("\n", end - 1);
        const lineStart = nl < minIndex ? minIndex : nl + 1;
        const line = text.slice(lineStart, end);
        end = nl < minIndex ? minIndex : nl;
        if (!line.trim()) continue;
        // Fast prefilter before JSON.parse: only assistant records can resolve or
        // terminate the model lookup. Preserve lines containing `\u` escapes.
        if (!line.includes('"assistant"') && !line.includes("\\u")) continue;
        // The last line can be half-written while the subagent runs.
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          continue;
        }
        const record = parseAssistantModel(raw);
        if (!record) continue;
        if (record.type === "assistant") {
          model = record.model || fallback;
          break;
        }
      }
    }
    return { stale: false, jsonlMtimeNs, jsonlSize, model: normalizeModelName(model) };
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

export async function runningSubagentModels(
  transcriptPath?: string,
  now = Date.now(),
  cacheDir?: string,
): Promise<string> {
  if (!transcriptPath) return "";
  try {
    const dir = `${transcriptPath.replace(/\.jsonl$/, "")}/subagents`;
    const names = await readdir(dir);
    const metaNames = names.filter((name) => /^agent-.+\.meta\.json$/.test(name));
    if (metaNames.length === 0) return "";

    const effectiveCacheDir = cacheDir ?? join(claudePath("tmp"), SUBAGENT_CACHE_SUBDIR);
    const cachePath = join(effectiveCacheDir, `${Bun.hash(dir).toString(36)}.json`);
    const cachedEntries = await readSubagentDirCache(cachePath, dir);
    const nextEntries: Record<string, CachedSubagentEntry> = {};
    let cacheDirty = false;

    const models = await Promise.all(
      metaNames.map(async (name): Promise<string | null> => {
        try {
          const metaPath = join(dir, name);
          const metaStat = await stat(metaPath, { bigint: true });
          const metaMtimeNs = metaStat.mtimeNs.toString();
          const metaSize = Number(metaStat.size);
          const cached = cachedEntries[name];
          const metaUnchanged =
            cached !== undefined &&
            cached.metaMtimeNs === metaMtimeNs &&
            cached.metaSize === metaSize;

          if (metaUnchanged && cached.finished) {
            nextEntries[name] = cached;
            return null;
          }

          const jsonlPath = join(dir, name.replace(/\.meta\.json$/, ".jsonl"));
          if (metaUnchanged && !cached.finished) {
            const jsonlStat = await stat(jsonlPath, { bigint: true }).catch(() => null);
            if (!jsonlStat) {
              cacheDirty = true;
              return null;
            }
            if (now - bigintMtimeMs(jsonlStat.mtimeNs) >= SUBAGENT_STALE_MS) {
              nextEntries[name] = cached;
              return null;
            }
            const jsonlMtimeNs = jsonlStat.mtimeNs.toString();
            const jsonlSize = Number(jsonlStat.size);
            if (cached.jsonlMtimeNs === jsonlMtimeNs && cached.jsonlSize === jsonlSize) {
              nextEntries[name] = cached;
              return cached.model;
            }
          }

          cacheDirty = true;
          const meta = parseSubagentMeta(JSON.parse(await readFile(metaPath, "utf8")));
          if (!meta || meta.finished === true) {
            nextEntries[name] = {
              metaMtimeNs,
              metaSize,
              finished: true,
              model: null,
            };
            return null;
          }

          const fallback = meta.model || meta.pickedEffortModel;
          const parsed = await parseSubagentTailModel(jsonlPath, fallback, now);
          if (!parsed) return null;
          if (parsed.stale) {
            // Preserve unfinished state without caching a stale null model, so a
            // caller passing an earlier `now` still parses the tail.
            nextEntries[name] = {
              metaMtimeNs,
              metaSize,
              finished: false,
              model: null,
            };
            return null;
          }
          nextEntries[name] = {
            metaMtimeNs,
            metaSize,
            finished: false,
            jsonlMtimeNs: parsed.jsonlMtimeNs,
            jsonlSize: parsed.jsonlSize,
            model: parsed.model,
          };
          return parsed.model;
        } catch {
          return null;
        }
      }),
    );

    if (!cacheDirty && Object.keys(cachedEntries).length !== Object.keys(nextEntries).length) {
      cacheDirty = true;
    }
    if (cacheDirty) {
      await writeSubagentDirCache(cachePath, effectiveCacheDir, { dir, entries: nextEntries });
    }

    const counts = new Map<string, number>();
    for (const model of models) if (model) counts.set(model, (counts.get(model) ?? 0) + 1);
    return [...counts]
      .sort(([a, ac], [b, bc]) => bc - ac || a.localeCompare(b))
      .map(([name, count]) => `${count} ${name}`)
      .join(" · ");
  } catch {
    return "";
  }
}

export const SESSION_MODEL_STATE = "session-models.json";

/** Cap on remembered sessions, mirroring escalate.ts's MAX_ANNOUNCED_SESSIONS
 *  and version-delta.ts's SESSION_MAP_CAP — a machine running many short
 *  sessions over time can't grow this file without bound. Oldest (by last
 *  update) drops first. */
export const SESSION_MODEL_MAP_CAP = 50;

/** Single shape definition for the state file — every reader/writer validates
 *  through this so a corrupted/partial write degrades to "absent" rather than
 *  feeding garbage into a downstream advisory. */
export const SessionModelMapSchema = z.record(
  z.string(),
  z.object({ m: z.string(), t: z.number() }),
);

export type SessionModelMap = z.infer<typeof SessionModelMapSchema>;

/**
 * Set (or refresh) a session's recorded model display_name and prune the map
 * to the SESSION_MODEL_MAP_CAP most recently updated entries. Pure — callers
 * own the state IO (same split as refreshSessionInstallMap).
 */
export function refreshSessionModelMap(
  map: SessionModelMap,
  sessionId: string,
  displayName: string,
  now: number,
): SessionModelMap {
  const next: SessionModelMap = { ...map, [sessionId]: { m: displayName, t: now } };
  return Object.fromEntries(
    Object.entries(next)
      .sort((a, b) => b[1].t - a[1].t)
      .slice(0, SESSION_MODEL_MAP_CAP),
  );
}

/** Read the model display_name last recorded for `sessionId`, or null when
 *  there's no entry, the state file is missing, or it's corrupt — fail-open,
 *  same convention as every other state reader in this codebase. Callers
 *  (escalate-model.ts) treat null as "unknown" and keep their existing
 *  fail-open default rather than branching on absence.
 *
 *  `tmpDir` defaults to the real ~/.claude/tmp (readValidatedState's default)
 *  — same optional-override convention readState/readValidatedState already
 *  expose, so tests can point at a fixture directory instead of mutating
 *  process.env.HOME after this module's already been imported (CLAUDE_DIR in
 *  platform.ts is resolved once at import time, not per-call). */
export async function readSessionModel(sessionId: string, tmpDir?: string): Promise<string | null> {
  const map = await readValidatedState(SESSION_MODEL_STATE, SessionModelMapSchema, {}, tmpDir);
  return map[sessionId]?.m ?? null;
}
