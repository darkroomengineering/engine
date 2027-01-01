#!/usr/bin/env bun
// `bun run tokens` — price-weighted token spend per session, read from Claude
// Code's own transcripts. Splits cost by billing type (uncached input, cache
// writes by TTL, cache reads, output), main session vs subagents, and
// subagent type, and reports the cold prefix each thread pays before any
// work. Use it to measure a harness change before and after: run the same
// window, compare cost per session and the shares, not raw token counts.
// Work routed to Codex shows up in a Codex section from $CODEX_HOME rollouts
// (default ~/.codex), filtered by the same flags; it counts tokens only.

import type { Dirent } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  claudePath,
  type ConcurrencyLimiter,
  createConcurrencyLimiter,
  mapConcurrent,
} from "../lib/platform.ts";
import {
  BILLING_TYPES,
  type Breakdown,
  buildCodexReport,
  buildReport,
  cacheHitRate,
  type CodexReport,
  type CodexSession,
  type CodexTokens,
  parseCodexMeta,
  parseCodexSession,
  parseTranscript,
  projectSlug,
  type RequestUsage,
  type SessionUsage,
  type Thread,
  total,
} from "../lib/token-usage.ts";

const USAGE = `Usage: token-report [--project <path> | --all] [--sessions N] [--days N] [--json]
  --project <path>  sessions for that working directory (default: cwd)
  --all             every project under ~/.claude/projects
  --sessions N      newest N sessions (default 30)
  --days N          only sessions modified in the last N days
  --json            machine-readable report
Codex rollouts under $CODEX_HOME (default ~/.codex) follow the same flags, matched
on the cwd they started in; --sessions counts each rollout, subagent threads
included. Codex reports tokens only (cost n/a).`;

interface Args {
  project: string | null;
  sessions: number;
  days: number | null;
  json: boolean;
}

function parseArgs(argv: string[]): Args | "invalid" {
  const args: Args = { project: process.cwd(), sessions: 30, days: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--all") args.project = null;
    else if (flag === "--json") args.json = true;
    else if (flag === "--project" && value) {
      args.project = resolve(value);
      i++;
    } else if (
      (flag === "--sessions" || flag === "--days") &&
      value &&
      /^\d+$/.test(value) &&
      Number(value) > 0
    ) {
      if (flag === "--sessions") args.sessions = Number(value);
      else args.days = Number(value);
      i++;
    } else return "invalid";
  }
  return args;
}

const CONCURRENCY = 16;
const STAT_CONCURRENCY = 32;
const CACHE_VERSION = 1;
const MAX_CACHE_ENTRIES = 4000;

interface CachedClaudeEntry {
  mtimeMs: number;
  size: number;
  requests: RequestUsage[];
  metaMtimeMs?: number;
  metaSize?: number;
  kind?: string;
}

interface CachedCodexEntry {
  mtimeMs: number;
  size: number;
  cwd?: string;
  session?: CodexSession | null;
}

interface TokenReportCache {
  claude: Record<string, CachedClaudeEntry>;
  codex: Record<string, CachedCodexEntry>;
  dirty: boolean;
}

function cacheFilePath(): string {
  const base = process.env.CC_SETTINGS_HOME
    ? resolve(process.env.CC_SETTINGS_HOME)
    : join(homedir(), ".claude");
  return join(base, "tmp", "token-report-cache.v1.json");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isValidRequests(v: unknown): v is RequestUsage[] {
  if (!Array.isArray(v)) return false;
  for (const item of v) {
    if (
      !isPlainObject(item) ||
      typeof item.id !== "string" ||
      typeof item.model !== "string" ||
      !isPlainObject(item.tokens)
    ) {
      return false;
    }
  }
  return true;
}

function isValidCodexSession(v: unknown): v is CodexSession | null {
  if (v === null) return true;
  if (!isPlainObject(v)) return false;
  return (
    typeof v.id === "string" &&
    typeof v.cwd === "string" &&
    (v.kind === "main" || v.kind === "subagent") &&
    Array.isArray(v.requests) &&
    typeof v.peakContextShare === "number" &&
    Number.isFinite(v.peakContextShare)
  );
}

async function loadCache(path: string): Promise<TokenReportCache> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (
      !isPlainObject(parsed) ||
      parsed.version !== CACHE_VERSION ||
      !isPlainObject(parsed.claude) ||
      !isPlainObject(parsed.codex)
    ) {
      return { claude: {}, codex: {}, dirty: false };
    }
    return {
      claude: parsed.claude as Record<string, CachedClaudeEntry>,
      codex: parsed.codex as Record<string, CachedCodexEntry>,
      dirty: false,
    };
  } catch {
    return { claude: {}, codex: {}, dirty: false };
  }
}

function trimEntries<T extends { mtimeMs: number }>(
  map: Record<string, T>,
  maxEntries: number,
): Record<string, T> {
  const keys = Object.keys(map);
  if (keys.length <= maxEntries) return map;
  keys.sort((a, b) => (map[b]?.mtimeMs ?? 0) - (map[a]?.mtimeMs ?? 0));
  const out: Record<string, T> = {};
  for (const k of keys.slice(0, maxEntries)) {
    const entry = map[k];
    if (entry) out[k] = entry;
  }
  return out;
}

async function saveCache(path: string, cache: TokenReportCache): Promise<void> {
  if (!cache.dirty) return;
  const payload = {
    version: CACHE_VERSION,
    claude: trimEntries(cache.claude, MAX_CACHE_ENTRIES),
    codex: trimEntries(cache.codex, MAX_CACHE_ENTRIES),
  };
  const tmpPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tmpPath, JSON.stringify(payload), "utf8");
    await rename(tmpPath, path);
  } catch {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

async function readThreadCached(
  path: string,
  kind: string,
  fileStat: { mtimeMs: number; size: number },
  cache: TokenReportCache,
  ioLimit: ConcurrencyLimiter,
): Promise<Thread> {
  const cached = cache.claude[path];
  if (
    isPlainObject(cached) &&
    cached.mtimeMs === fileStat.mtimeMs &&
    cached.size === fileStat.size &&
    isValidRequests(cached.requests)
  ) {
    return { kind, requests: cached.requests };
  }
  const text = await ioLimit.run(() => readFile(path, "utf8"));
  const requests = parseTranscript(text);
  cache.claude[path] = { mtimeMs: fileStat.mtimeMs, size: fileStat.size, requests };
  cache.dirty = true;
  return { kind, requests };
}

async function readSubagents(
  dir: string,
  cache: TokenReportCache,
  ioLimit: ConcurrencyLimiter,
): Promise<Thread[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const jsonlNames = names.filter((n) => n.endsWith(".jsonl"));
  if (jsonlNames.length === 0) return [];
  const results = await mapConcurrent(jsonlNames, CONCURRENCY, async (name) => {
    const filePath = join(dir, name);
    const metaPath = join(dir, name.replace(/\.jsonl$/, ".meta.json"));
    const [fileStat, metaStat] = await Promise.all([
      stat(filePath).catch(() => null),
      stat(metaPath).catch(() => null),
    ]);
    if (!fileStat) return null;
    const metaMtimeMs = metaStat ? metaStat.mtimeMs : -1;
    const metaSize = metaStat ? metaStat.size : -1;
    const cached = cache.claude[filePath];
    const cacheHit =
      isPlainObject(cached) &&
      cached.mtimeMs === fileStat.mtimeMs &&
      cached.size === fileStat.size &&
      isValidRequests(cached.requests);
    let kind: string;
    if (
      cacheHit &&
      cached.metaMtimeMs === metaMtimeMs &&
      cached.metaSize === metaSize &&
      typeof cached.kind === "string"
    ) {
      return { kind: cached.kind, requests: cached.requests };
    }
    kind = "unknown";
    if (metaStat) {
      try {
        const meta = JSON.parse(await ioLimit.run(() => readFile(metaPath, "utf8")));
        if (typeof meta?.agentType === "string") kind = meta.agentType;
      } catch {
        // Corrupt or unreadable meta file: keep "unknown".
      }
    }
    const requests = cacheHit
      ? cached.requests
      : parseTranscript(await ioLimit.run(() => readFile(filePath, "utf8")));
    cache.claude[filePath] = {
      mtimeMs: fileStat.mtimeMs,
      size: fileStat.size,
      requests,
      metaMtimeMs,
      metaSize,
      kind,
    };
    cache.dirty = true;
    return { kind, requests };
  });
  return results.filter((t): t is Thread => t !== null);
}

interface FileMeta {
  path: string;
  mtimeMs: number;
  size: number;
}

const ONE_DAY_MS = 86_400_000;

/** Upper bound (UTC ms, with 1-day timezone buffer) for a Codex date folder
 *  under `sessions/YYYY/MM/DD`, or null if `name` is not a date component. */
function codexDateFolderEndMs(
  name: string,
  depth: number,
  year: number,
  month: number,
): { endMs: number; value: number } | null {
  if (depth === 0) {
    if (!/^\d{4}$/.test(name)) return null;
    const y = Number(name);
    return { endMs: Date.UTC(y + 1, 0, 1) + ONE_DAY_MS, value: y };
  }
  if (depth === 1 && year > 0) {
    if (!/^\d{2}$/.test(name)) return null;
    const m = Number(name);
    if (m < 1 || m > 12) return null;
    return { endMs: Date.UTC(year, m, 1) + ONE_DAY_MS, value: m };
  }
  if (depth === 2 && year > 0 && month > 0) {
    if (!/^\d{2}$/.test(name)) return null;
    const d = Number(name);
    if (d < 1 || d > 31) return null;
    return { endMs: Date.UTC(year, month - 1, d + 1) + ONE_DAY_MS, value: d };
  }
  return null;
}

async function walkJsonl(
  dir: string,
  out: FileMeta[],
  opts: {
    cutoff: number;
    pruneDates: boolean;
    limiter: ConcurrencyLimiter;
    state: { prunedAny: boolean };
  },
  depth = 0,
  year = 0,
  month = 0,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await opts.limiter.run(() => readdir(dir, { withFileTypes: true }));
  } catch {
    return;
  }

  const subdirs: { path: string; nextYear: number; nextMonth: number }[] = [];
  const maybeExpiredDirs: { path: string; nextYear: number; nextMonth: number }[] = [];
  const filePaths: string[] = [];

  for (const e of entries) {
    const path = join(dir, e.name);
    if (e.isDirectory()) {
      if (opts.pruneDates && opts.cutoff > 0 && depth <= 2) {
        const parsed = codexDateFolderEndMs(e.name, depth, year, month);
        if (parsed !== null) {
          const item = {
            path,
            nextYear: depth === 0 ? parsed.value : year,
            nextMonth: depth === 1 ? parsed.value : month,
          };
          if (parsed.endMs < opts.cutoff) maybeExpiredDirs.push(item);
          else subdirs.push(item);
          continue;
        }
      }
      subdirs.push({ path, nextYear: year, nextMonth: month });
    } else if (e.isFile() && e.name.endsWith(".jsonl")) {
      filePaths.push(path);
    }
  }

  if (maybeExpiredDirs.length > 0) {
    await Promise.all(
      maybeExpiredDirs.map((item) =>
        opts.limiter.run(async () => {
          const dirStat = await stat(item.path).catch(() => null);
          if (dirStat && dirStat.mtimeMs < opts.cutoff) {
            opts.state.prunedAny = true;
          } else {
            subdirs.push(item);
          }
        }),
      ),
    );
  }

  const fileStatsPromise =
    filePaths.length > 0
      ? Promise.all(
          filePaths.map((p) =>
            opts.limiter.run(async () => {
              const s = await stat(p).catch(() => null);
              if (s) out.push({ path: p, mtimeMs: s.mtimeMs, size: s.size });
            }),
          ),
        )
      : Promise.resolve();

  const subdirPromise =
    subdirs.length > 0
      ? Promise.all(
          subdirs.map((sub) =>
            walkJsonl(sub.path, out, opts, depth + 1, sub.nextYear, sub.nextMonth),
          ),
        )
      : Promise.resolve();

  await Promise.all([fileStatsPromise, subdirPromise]);
}

// session_meta sits on line 1 and embeds the base instructions (tens of KB);
// rollouts run to hundreds of MB, so the project filter reads bounded chunks
// until the first newline instead of ever reading the entire file.
const FIRST_LINE_INITIAL_BYTES = 64 * 1024;
const FIRST_LINE_MAX_BYTES = 4 * 1024 * 1024;

export async function firstLine(
  path: string,
  maxBytes: number = FIRST_LINE_MAX_BYTES,
): Promise<string> {
  const fh = await open(path, "r");
  try {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let chunkSize = Math.min(FIRST_LINE_INITIAL_BYTES, maxBytes);
    while (totalBytes < maxBytes) {
      const toRead = Math.min(chunkSize, maxBytes - totalBytes);
      const buf = new Uint8Array(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, totalBytes);
      if (bytesRead === 0) break;
      const view = bytesRead === toRead ? buf : buf.subarray(0, bytesRead);
      const nl = view.indexOf(10 /* \n */);
      if (nl >= 0) {
        chunks.push(view.subarray(0, nl));
        totalBytes += nl;
        break;
      }
      chunks.push(view);
      totalBytes += bytesRead;
      chunkSize = Math.min(chunkSize * 4, 1024 * 1024);
    }
    if (chunks.length === 0) return "";
    if (chunks.length === 1) return new TextDecoder().decode(chunks[0]);
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const c of chunks) {
      combined.set(c, offset);
      offset += c.length;
    }
    return new TextDecoder().decode(combined);
  } finally {
    await fh.close();
  }
}

/** Codex rollouts in the same window as the Claude sessions: modified within
 *  --days, started in --project's directory unless --all, newest --sessions. */
async function listCodexSessions(
  args: Args,
  cache: TokenReportCache,
  ioLimit: ConcurrencyLimiter,
): Promise<CodexSession[] | null> {
  const home = process.env.CODEX_HOME ? resolve(process.env.CODEX_HOME) : join(homedir(), ".codex");
  const cutoff = args.days ? Date.now() - args.days * ONE_DAY_MS : 0;
  const files: FileMeta[] = [];
  const walkLimiter = createConcurrencyLimiter(STAT_CONCURRENCY);
  const state = { prunedAny: false };
  await Promise.all([
    walkJsonl(join(home, "sessions"), files, {
      cutoff,
      pruneDates: true,
      limiter: walkLimiter,
      state,
    }),
    walkJsonl(join(home, "archived_sessions"), files, {
      cutoff,
      pruneDates: false,
      limiter: walkLimiter,
      state,
    }),
  ]);
  if (files.length === 0 && !state.prunedAny) return null;

  const sorted = files.filter((c) => c.mtimeMs >= cutoff).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const sessions: CodexSession[] = [];

  let i = 0;
  while (i < sorted.length && sessions.length < args.sessions) {
    const remaining = args.sessions - sessions.length;
    const batchSize = args.project ? CONCURRENCY : Math.min(CONCURRENCY, remaining);
    const batch = sorted.slice(i, i + batchSize);
    i += batch.length;

    // Phase 1: check cache or peek line 1 in parallel to filter by project/meta.
    const checked = await Promise.all(
      batch.map(async (f) => {
        const cached = cache.codex[f.path];
        if (isPlainObject(cached) && cached.mtimeMs === f.mtimeMs && cached.size === f.size) {
          if (cached.session !== undefined && isValidCodexSession(cached.session)) {
            const s = cached.session;
            if (!s || (args.project && (!s.cwd || resolve(s.cwd) !== args.project))) {
              return { file: f, matched: false, session: null as CodexSession | null };
            }
            return { file: f, matched: true, session: s };
          }
          if (typeof cached.cwd === "string") {
            if (args.project && (!cached.cwd || resolve(cached.cwd) !== args.project)) {
              return { file: f, matched: false, session: null as CodexSession | null };
            }
            return { file: f, matched: true, session: null as CodexSession | null };
          }
        }
        const meta = parseCodexMeta(await ioLimit.run(() => firstLine(f.path)));
        if (!meta) {
          cache.codex[f.path] = { mtimeMs: f.mtimeMs, size: f.size, session: null };
          cache.dirty = true;
          return { file: f, matched: false, session: null as CodexSession | null };
        }
        if (args.project && (!meta.cwd || resolve(meta.cwd) !== args.project)) {
          cache.codex[f.path] = { mtimeMs: f.mtimeMs, size: f.size, cwd: meta.cwd };
          cache.dirty = true;
          return { file: f, matched: false, session: null as CodexSession | null };
        }
        return { file: f, matched: true, session: null as CodexSession | null };
      }),
    );

    // Phase 2: only parse the needed matching misses in parallel, preserving order.
    const toTake = checked.filter((c) => c.matched).slice(0, remaining);
    const resolved = await Promise.all(
      toTake.map(async (item) => {
        if (item.session !== null) return item.session;
        const parsed = parseCodexSession(await ioLimit.run(() => readFile(item.file.path, "utf8")));
        const session = parsed ?? null;
        cache.codex[item.file.path] = {
          mtimeMs: item.file.mtimeMs,
          size: item.file.size,
          cwd: session?.cwd,
          session,
        };
        cache.dirty = true;
        return session;
      }),
    );

    for (const s of resolved) {
      if (s && sessions.length < args.sessions) sessions.push(s);
    }
  }

  return sessions;
}

async function listSessions(
  projectDirs: string[],
  args: Args,
  cache: TokenReportCache,
  ioLimit: ConcurrencyLimiter,
): Promise<SessionUsage[]> {
  const perDir = await mapConcurrent(projectDirs, CONCURRENCY, async (dir) => {
    const names = await readdir(dir).catch(() => [] as string[]);
    return names.filter((n) => n.endsWith(".jsonl")).map((name) => ({ dir, name }));
  });
  const allFiles = perDir.flat();
  const statted = await mapConcurrent(allFiles, STAT_CONCURRENCY, async ({ dir, name }) => {
    const path = join(dir, name);
    const s = await stat(path).catch(() => null);
    if (!s) return null;
    return { dir, id: name.replace(/\.jsonl$/, ""), path, mtimeMs: s.mtimeMs, size: s.size };
  });
  const cutoff = args.days ? Date.now() - args.days * ONE_DAY_MS : 0;
  const picked = statted
    .filter((c): c is NonNullable<typeof c> => c !== null && c.mtimeMs >= cutoff)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, args.sessions);
  return mapConcurrent(picked, CONCURRENCY, async (c) => {
    const [main, subagents] = await Promise.all([
      readThreadCached(c.path, "main", c, cache, ioLimit),
      readSubagents(join(c.dir, c.id, "subagents"), cache, ioLimit),
    ]);
    return { id: c.id, mtimeMs: c.mtimeMs, main, subagents };
  });
}

const AGENT_ROWS = 15;

const usd = (n: number) => `$${n.toFixed(2)}`;
const pct = (n: number, d: number) => (d === 0 ? "0%" : `${Math.round((n / d) * 100)}%`);
const kTok = (n: number) => `${(n / 1000).toFixed(1)}K`;

function shareLine(label: string, b: Breakdown, whole: number): string {
  const cells = BILLING_TYPES.map((k) => `${k} ${pct(b[k], whole)}`).join(" · ");
  return `  ${label.padEnd(9)} ${usd(total(b)).padStart(9)}  ${cells}`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args === "invalid") {
    console.error(USAGE);
    process.exit(1);
  }
  const root = claudePath("projects");
  const projectDirs = args.project
    ? [join(root, projectSlug(args.project))]
    : (await readdir(root).catch(() => [])).map((d) => join(root, d));
  const cachePath = cacheFilePath();
  const cache = await loadCache(cachePath);
  const ioLimit = createConcurrencyLimiter(CONCURRENCY);
  const [sessions, codexSessions] = await Promise.all([
    listSessions(projectDirs, args, cache, ioLimit),
    listCodexSessions(args, cache, ioLimit),
  ]);
  await saveCache(cachePath, cache);
  const r = buildReport(sessions);
  const codex = codexSessions ? buildCodexReport(codexSessions) : null;
  if (args.json) {
    console.log(JSON.stringify(codex ? { ...r, codex } : r, null, 2));
    return;
  }
  if (sessions.length === 0) {
    console.log("No transcripts found.");
    if (codex) printCodex(codex);
    return;
  }
  const all = total(r.cost.main) + total(r.cost.subagent);
  const scope = args.project ? projectSlug(args.project) : "all projects";
  console.log(`Token spend: ${r.sessions} sessions, ${scope} (API-equivalent USD)\n`);
  console.log(
    `Total ${usd(all)} · ${usd(all / r.sessions)} per session · median ${r.requestsPerSession} requests per session\n`,
  );
  console.log("Cost by billing type:");
  console.log(shareLine("main", r.cost.main, all));
  console.log(shareLine("subagent", r.cost.subagent, all));
  console.log(
    `\nMain: ${r.requests.main} requests, cache hit ${pct(cacheHitRate(r.tokens.main), 1)}, cold prefix ${kTok(r.coldPrefix.main)}`,
  );
  console.log(
    `Subagents: ${r.requests.subagent} requests, cache hit ${pct(cacheHitRate(r.tokens.subagent), 1)}, cold prefix ${kTok(r.coldPrefix.subagent)}`,
  );
  const agents = Object.entries(r.byAgent).sort((a, b) => b[1].cost - a[1].cost);
  if (agents.length > 0) {
    console.log("\nBy subagent type:");
    const shown = agents.slice(0, AGENT_ROWS);
    for (const [kind, a] of shown) {
      console.log(
        `  ${kind.padEnd(20)} ${String(a.spawns).padStart(3)} spawns  ${String(a.requests).padStart(5)} req  ${usd(a.cost).padStart(9)}  ${usd(a.cost / a.spawns)}/spawn  cold ${kTok(a.coldPrefix)}`,
      );
    }
    const rest = agents.slice(AGENT_ROWS);
    if (rest.length > 0) {
      const cost = rest.reduce((s, [, a]) => s + a.cost, 0);
      console.log(`  ${rest.length} more types, ${usd(cost)} combined (--json lists all)`);
    }
  }
  const subagentModels = Object.entries(r.bySubagentModel).sort(
    (a, b) => b[1].cost - a[1].cost || a[0].localeCompare(b[0]),
  );
  if (subagentModels.length > 0) {
    console.log("\nBy subagent model:");
    for (const [model, usage] of subagentModels) {
      console.log(
        `  ${model.padEnd(20)} ${String(usage.requests).padStart(5)} req  ${kTok(total(usage.tokens))} tokens  ${usd(usage.cost).padStart(9)}`,
      );
    }
  }
  console.log("\nBy model:");
  for (const [model, cost] of Object.entries(r.byModel).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${model.padEnd(20)} ${usd(cost).padStart(9)}  ${pct(cost, all)}`);
  }
  if (r.unpricedModels.length > 0)
    console.log(`\nUnpriced (excluded from cost): ${r.unpricedModels.join(", ")}`);
  if (codex) printCodex(codex);
}

const mTok = (n: number) => `${(n / 1e6).toFixed(2)}M`;

function codexCells(t: CodexTokens): string {
  return `input ${mTok(t.input)} (cached ${pct(t.cached, t.input)}) · output ${mTok(t.output)} (reasoning ${pct(t.reasoning, t.output)})`;
}

function printCodex(c: CodexReport): void {
  const sessions = c.sessions.main + c.sessions.subagent;
  console.log(
    `\nCodex: ${sessions} sessions (${c.sessions.subagent} subagent), tokens only: cost n/a, no confirmed OpenAI price for these models`,
  );
  if (sessions === 0) return;
  console.log(
    `  main      ${String(c.requests.main).padStart(6)} req  ${codexCells(c.tokens.main)}`,
  );
  console.log(
    `  subagent  ${String(c.requests.subagent).padStart(6)} req  ${codexCells(c.tokens.subagent)}`,
  );
  console.log(`  median peak context fill ${pct(c.peakContextShare, 1)}`);
  console.log("  By model:");
  const models = Object.entries(c.byModel).sort((a, b) => b[1].input - a[1].input);
  for (const [model, t] of models) console.log(`    ${model.padEnd(20)} ${codexCells(t)}`);
}

if (import.meta.main) await main();
