#!/usr/bin/env bun
// Statusline hook — port of scripts/statusline.sh.
// Reads statusline payload JSON from stdin, writes a single status line to
// stdout. Budget p95 < 100ms (bash baseline ~104ms → TS target ~20ms).
//
// Hardened: the whole build runs inside main() under a try/catch — any
// unexpected error (git binary missing → Bun.spawn throws synchronously,
// payload weirdness, state-file corruption) still prints a degraded
// statusline (model/cwd only) and exits 0, never a blank line.

import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { antigravityPaths } from "../lib/antigravity-state.ts";
import { readCodexVerdict } from "../lib/codex.ts";
import { RAW_SEQUENCES } from "../lib/colors.ts";

// NOT lib/colors.ts's `palette`: that one gates every code on
// `process.stdout.isTTY`, and Claude Code captures the statusline via a pipe
// (isTTY false) — so the gated palette renders the whole statusline gray.
// Claude Code DOES interpret ANSI in statusline output, so gate only on
// NO_COLOR here. The VALUES stay single-sourced in colors.ts (RAW_SEQUENCES).
const NO = process.env.NO_COLOR === "1";
const c = (code: string): string => (NO ? "" : code);
const palette = {
  red: c(RAW_SEQUENCES.red),
  green: c(RAW_SEQUENCES.green),
  yellow: c(RAW_SEQUENCES.yellow),
  cyan: c(RAW_SEQUENCES.cyan),
  dim: c(RAW_SEQUENCES.dim),
  reset: c(RAW_SEQUENCES.reset),
} as const;

import { runProcessFull } from "../lib/git.ts";
import { readHookInput, readState, readValidatedState, writeState } from "../lib/hook-runtime.ts";
import { formatNeedsMeSegment, needsMeCounts } from "../lib/needs-me.ts";
import { claudePath } from "../lib/platform.ts";
import {
  computeBand,
  formatTimeToReset,
  mergeSessionRateLimits,
  type RateLimitsCache,
  readRateLimitsCache,
  resolveRateLimits,
  type SessionRateLimits,
  writeRateLimitsCache,
} from "../lib/quota.ts";
import { ageMs, formatAge, maxUnreviewed, parseReviewQueueState } from "../lib/review-queue.ts";
import {
  refreshSessionModelMap,
  runningSubagentModels,
  SESSION_MODEL_STATE,
  SessionModelMapSchema,
} from "../lib/session-model.ts";
import {
  computeDrift,
  readPackagedVersion,
  refreshSessionInstallMap,
  SESSION_INSTALL_STATE,
  SessionInstallMapSchema,
  VersionDriftSchema,
} from "../lib/version-delta.ts";

// session_id → version map (SessionInstallMapSchema, imported): the PRIMARY
// writer is session-start.ts, which refreshes the entry on every launch and
// resume; the write in this file is a first-render FALLBACK for sessions that
// never got a SessionStart refresh.

const IS_ANTIGRAVITY = process.argv.includes("--host=antigravity");

type Payload = {
  session_id?: string;
  conversation_id?: string;
  transcript_path?: string;
  cwd?: string;
  model?: { id?: string; display_name?: string };
  workspace?: { current_dir?: string; project_dir?: string };
  context_window?: {
    used_percentage?: number;
    remaining_percentage?: number;
    total_input_tokens?: number;
    total_output_tokens?: number;
    context_window_size?: number;
    current_usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    } | null;
  };
  rate_limits?: {
    five_hour?: {
      used_percentage?: number;
      // Unix epoch seconds (per Claude Code statusline docs). Tolerate ISO
      // strings too — older Claude Code builds emitted them and our tests
      // used to mock with ISO.
      resets_at?: number | string;
    };
    seven_day?: {
      used_percentage?: number;
      resets_at?: number | string;
    };
    // 2.1.251, gateway-only — used_percentage can exceed 100; 2.1.284 adds the
    // dollar amounts and period. Type-only: no visual segment reads this yet.
    spend_limit?: {
      used_percentage?: number;
      resets_at?: number | string;
      used_usd?: number;
      limit_usd?: number;
      period?: string;
    };
  };
  // 2.1.119 — effort level + thinking flag are now in statusline stdin.
  effort?: { level?: string };
  thinking?: { enabled?: boolean };
  // 2.1.251 — prompt-cache diagnostics. Absent until the main conversation's
  // first API response; subagent requests are not counted.
  prompt_cache?: {
    warm?: boolean;
    caching_observed?: boolean;
    ttl?: "5m" | "1h" | string;
    expires_at?: number | null;
    requests?: number;
    misses?: number;
    expected_rebuilds?: number;
    hit_ratio?: number | null;
    cache_write_tokens?: number;
    miss_recache_tokens?: number;
    last_miss_at?: number | null;
    // 2.1.260 — client-side diagnosis of the most recent miss. `causes` is a
    // closed set: system_prompt_changed, tools_changed, model_changed,
    // messages_rewritten, ttl_expired_5m, ttl_expired_1h, likely_server_side,
    // unknown. Null when nothing was diagnosed.
    last_miss_cause?: {
      causes?: string[];
      tools_added?: number;
      tools_removed?: number;
      system_char_delta?: number;
    } | null;
    // 2.1.260 — misses per diagnosed cause this session (same cause names).
    miss_causes?: Record<string, number>;
    recache_tokens_if_cold?: number | null;
  };
};

function formatTokens(n: number): string {
  if (n > 500_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1000)}k`;
}

// Programa renders the same 5h/7d quota numbers in its own sidebar, so the ⚡
// chip below is suppressed there — same fact twice, and the statusline is the
// more crowded of the two surfaces. Every other terminal has no second quota
// surface, so the chip is the only signal and it renders.
const IN_PROGRAMA = Boolean(process.env.PROGRAMA_SURFACE_ID);

export const GIT_STATUS_CACHE_TTL_MS = 2_000;
const GIT_STATUS_CACHE_SUBDIR = "git-status";
const RATE_LIMITS_REFRESH_MS = 60_000;

export interface GitStatusCacheOptions {
  cacheDir?: string;
  now?: number;
  ttlMs?: number;
}

interface FileStamp {
  mtimeNs: string;
  size: number;
}

interface CachedGitStatus {
  gitdir: string;
  at: number;
  head: FileStamp;
  index: FileStamp;
  branchRef: string | null;
  branchRefStamp: FileStamp | null;
  upstreamRef: string | null;
  upstreamRefStamp: FileStamp | null;
  packedRefs: FileStamp | null;
  fetchHead: FileStamp | null;
  branch: string;
  isDirty: boolean;
  upstream: string;
}

let gitCacheWrites = 0;

function formatGitSegment(
  branch: string,
  isDirty: boolean,
  upstream: string,
): { segment: string | null; inRepo: boolean } {
  if (!branch || branch === "(detached)") return { segment: null, inRepo: true };
  const dirty = isDirty ? `${palette.yellow}✱${palette.reset}` : "";
  return { segment: `${palette.cyan}${branch}${palette.reset}${dirty}${upstream}`, inRepo: true };
}

function stampEq(a: FileStamp | null, b: FileStamp | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.mtimeNs === b.mtimeNs && a.size === b.size;
}

async function statStamp(path: string): Promise<FileStamp | null> {
  try {
    const info = await stat(path, { bigint: true });
    return { mtimeNs: info.mtimeNs.toString(), size: Number(info.size) };
  } catch {
    return null;
  }
}

async function resolveGitDirs(cwd: string): Promise<{ gitdir: string; commondir: string } | null> {
  let dir = resolve(cwd);
  for (;;) {
    const dotGit = join(dir, ".git");
    try {
      const info = await lstat(dotGit);
      if (info.isDirectory()) {
        return { gitdir: dotGit, commondir: dotGit };
      }
      if (info.isFile()) {
        const content = await readFile(dotGit, "utf8");
        const match = /^gitdir:\s*(.+)$/m.exec(content);
        if (!match?.[1]) return null;
        const gitdir = resolve(dir, match[1].trim());
        let commondir = gitdir;
        try {
          const commonRaw = (await readFile(join(gitdir, "commondir"), "utf8")).trim();
          if (commonRaw) commondir = resolve(gitdir, commonRaw);
        } catch {
          // Non-worktree gitfile (e.g. submodule) uses gitdir as commondir.
        }
        return { gitdir, commondir };
      }
      return null;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
}

async function readHeadRefPath(gitdir: string): Promise<string | null> {
  try {
    const raw = (await readFile(join(gitdir, "HEAD"), "utf8")).trim();
    if (raw.startsWith("ref: ")) {
      const ref = raw.slice(5).trim();
      return ref || null;
    }
  } catch {
    // Missing or unreadable HEAD falls back to null.
  }
  return null;
}

async function readGitStatusCache(
  cachePath: string,
  gitdir: string,
): Promise<CachedGitStatus | null> {
  try {
    const parsed = JSON.parse(await readFile(cachePath, "utf8")) as Partial<CachedGitStatus>;
    if (
      parsed &&
      parsed.gitdir === gitdir &&
      typeof parsed.at === "number" &&
      parsed.head &&
      typeof parsed.head.mtimeNs === "string" &&
      typeof parsed.head.size === "number" &&
      parsed.index &&
      typeof parsed.index.mtimeNs === "string" &&
      typeof parsed.index.size === "number" &&
      typeof parsed.branch === "string" &&
      typeof parsed.isDirty === "boolean" &&
      typeof parsed.upstream === "string"
    ) {
      return parsed as CachedGitStatus;
    }
  } catch {
    // Missing or corrupt cache degrades to live git status.
  }
  return null;
}

async function writeGitStatusCache(
  cacheDir: string,
  cachePath: string,
  entry: CachedGitStatus,
): Promise<void> {
  try {
    await mkdir(cacheDir, { recursive: true });
    const tmp = join(cacheDir, `.${process.pid}-${++gitCacheWrites}.tmp`);
    await writeFile(tmp, JSON.stringify(entry));
    await rename(tmp, cachePath);
  } catch {
    // Cache writes are best-effort; never fail statusline rendering.
  }
}

/** `segment` is null outside a repo and on a detached HEAD; `inRepo` still
 *  tells those two apart. */
export async function buildGitStatus(
  cwd: string,
  opts?: GitStatusCacheOptions,
): Promise<{ segment: string | null; inRepo: boolean }> {
  if (!existsSync(cwd)) return { segment: null, inRepo: false };

  const now = opts?.now ?? Date.now();
  const ttlMs = opts?.ttlMs ?? GIT_STATUS_CACHE_TTL_MS;
  const cacheDir = opts?.cacheDir ?? claudePath("tmp", GIT_STATUS_CACHE_SUBDIR);

  const gitDirs = await resolveGitDirs(cwd);
  let cachePath: string | null = null;
  let headStamp: FileStamp | null = null;
  let indexStamp: FileStamp | null = null;

  if (gitDirs) {
    cachePath = join(cacheDir, `${Bun.hash(gitDirs.gitdir).toString(36)}.json`);
    const [head, index, cached] = await Promise.all([
      statStamp(join(gitDirs.gitdir, "HEAD")),
      statStamp(join(gitDirs.gitdir, "index")),
      readGitStatusCache(cachePath, gitDirs.gitdir),
    ]);
    headStamp = head;
    indexStamp = index;
    if (
      head &&
      index &&
      cached &&
      now - cached.at >= 0 &&
      now - cached.at < ttlMs &&
      stampEq(cached.head, head) &&
      stampEq(cached.index, index)
    ) {
      const [packedRefs, fetchHead, branchRefStamp, upstreamRefStamp] = await Promise.all([
        statStamp(join(gitDirs.commondir, "packed-refs")),
        statStamp(join(gitDirs.gitdir, "FETCH_HEAD")),
        cached.branchRef ? statStamp(join(gitDirs.commondir, cached.branchRef)) : null,
        cached.upstreamRef ? statStamp(join(gitDirs.commondir, cached.upstreamRef)) : null,
      ]);
      if (
        stampEq(cached.packedRefs, packedRefs) &&
        stampEq(cached.fetchHead, fetchHead) &&
        stampEq(cached.branchRefStamp, branchRefStamp) &&
        stampEq(cached.upstreamRefStamp, upstreamRefStamp)
      ) {
        return formatGitSegment(cached.branch, cached.isDirty, cached.upstream);
      }
    }
  }

  // Single git spawn on the normal path: `--porcelain=v2 --branch
  // --untracked-files=no` returns branch name (including unborn branches),
  // detached state, ahead/behind counts, and tracked staged/unstaged dirtiness
  // while ignoring untracked files. `--no-optional-locks` avoids contending
  // with a concurrent git process holding the index lock; runProcessFull bounds
  // the spawn with GIT_TIMEOUT_MS + SIGKILL.
  const res = await runProcessFull("git", [
    "-C",
    cwd,
    "--no-optional-locks",
    "status",
    "--porcelain=v2",
    "--branch",
    "--untracked-files=no",
  ]);
  if (res.exit !== 0) {
    // Non-zero exit covers outside-repo (128), bare repos ("must be run in a
    // work tree"), and timeouts. Fall back to `symbolic-ref -q HEAD` (exits 0
    // with the branch, 1 on detached HEAD, 128 outside a repo) so bare repos
    // and degraded working trees still report `inRepo` and branch name.
    const head = await runProcessFull("git", [
      "-C",
      cwd,
      "--no-optional-locks",
      "symbolic-ref",
      "--short",
      "-q",
      "HEAD",
    ]);
    const inRepo = head.exit === 0 || head.exit === 1;
    const branch = head.exit === 0 ? head.stdout.trim() : "";
    if (!branch) return { segment: null, inRepo };
    return { segment: `${palette.cyan}${branch}${palette.reset}`, inRepo: true };
  }

  let branch = "";
  let upstream = "";
  let upstreamName = "";
  let isDirty = false;
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith("#")) {
      if (line.startsWith("# branch.head ")) {
        branch = line.slice("# branch.head ".length);
      } else if (line.startsWith("# branch.upstream ")) {
        upstreamName = line.slice("# branch.upstream ".length);
      } else if (line.startsWith("# branch.ab ")) {
        const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(line);
        if (match) {
          if (Number(match[1]) > 0) upstream += "↑";
          if (Number(match[2]) > 0) upstream += "↓";
        }
      }
    } else {
      isDirty = true;
    }
  }

  if (gitDirs && cachePath && headStamp && indexStamp) {
    const branchRef = await readHeadRefPath(gitDirs.gitdir);
    const upstreamRef = upstreamName
      ? upstreamName.includes("/")
        ? `refs/remotes/${upstreamName}`
        : `refs/heads/${upstreamName}`
      : null;
    const [packedRefs, fetchHead, branchRefStamp, upstreamRefStamp] = await Promise.all([
      statStamp(join(gitDirs.commondir, "packed-refs")),
      statStamp(join(gitDirs.gitdir, "FETCH_HEAD")),
      branchRef ? statStamp(join(gitDirs.commondir, branchRef)) : null,
      upstreamRef ? statStamp(join(gitDirs.commondir, upstreamRef)) : null,
    ]);
    await writeGitStatusCache(cacheDir, cachePath, {
      gitdir: gitDirs.gitdir,
      at: now,
      head: headStamp,
      index: indexStamp,
      branchRef,
      branchRefStamp,
      upstreamRef,
      upstreamRefStamp,
      packedRefs,
      fetchHead,
      branch,
      isDirty,
      upstream,
    });
  }

  return formatGitSegment(branch, isDirty, upstream);
}

const dimSep = `${palette.dim} | ${palette.reset}`;

function cacheResetValue(value: number | string | undefined): string | undefined {
  return value === undefined ? undefined : String(value);
}

// Degraded-path capture: filled as soon as the payload parses, so the catch
// block at the bottom can still print the model/cwd segment.
let model = "";
let dirName = "";

async function readAntigravitySentinel(): Promise<{
  version: string;
  repoPath: string | null;
} | null> {
  try {
    const raw = JSON.parse(await readFile(antigravityPaths().sentinel, "utf8")) as {
      version?: unknown;
      repo_path?: unknown;
    };
    if (typeof raw?.version !== "string" || !/^\d+\.\d+\.\d+$/.test(raw.version)) return null;
    return {
      version: raw.version,
      repoPath:
        typeof raw.repo_path === "string" && raw.repo_path.length > 0 ? raw.repo_path : null,
    };
  } catch {
    return null;
  }
}

// Fast sentinel version reader for the per-turn statusline path: reads only
// the top-level `version` string without Zod-validating the 500-entry
// `managed_files` SHA-256 map on every render.
async function readInstalledVersionFast(claudeDir: string): Promise<string | null> {
  try {
    const raw = JSON.parse(
      await readFile(join(claudeDir, ".cc-settings-version"), "utf8"),
    ) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const version = (raw as { version?: unknown }).version;
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}

function rateLimitWindowEqual(
  a: { used_percentage?: number; resets_at?: number | string } | undefined,
  b: { used_percentage?: number; resets_at?: number | string } | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.used_percentage === b.used_percentage && a.resets_at === b.resets_at;
}

// Per-session write: this hot path renders from EVERY concurrent workspace,
// and each one only ever sees its OWN rate_limits reading in the payload.
// A flat single-object overwrite here is a last-writer-wins clobber across
// N workspaces — the bug this per-session map fixes. Each session's own
// reading is stored under its session_id in `sessions`; the top-level
// five_hour/seven_day/updated_at are then DERIVED (max-of-fresh via
// resolveRateLimits) rather than "whoever wrote last", for Programa's
// ClaudeQuotaSnapshotParser (programa repo, Sources/ClaudeQuotaMonitor.swift)
// which only reads those three top-level keys and ignores `sessions`.
async function refreshRateLimitsCache(
  sessionId: string,
  rateLimits: NonNullable<Payload["rate_limits"]>,
): Promise<void> {
  try {
    const now = Date.now();
    const sessionEntry: SessionRateLimits = {
      five_hour: rateLimits.five_hour
        ? {
            used_percentage: rateLimits.five_hour.used_percentage,
            resets_at: cacheResetValue(rateLimits.five_hour.resets_at),
          }
        : undefined,
      // Parsed and cached here only to feed quota-steer.ts's routing
      // guidance — no visual segment in this file consumes it.
      seven_day: rateLimits.seven_day
        ? {
            used_percentage: rateLimits.seven_day.used_percentage,
            resets_at: cacheResetValue(rateLimits.seven_day.resets_at),
          }
        : undefined,
      updated_at: now,
    };
    const existing = await readRateLimitsCache();
    const sessions = mergeSessionRateLimits(existing?.sessions ?? {}, sessionId, sessionEntry);
    const derived = resolveRateLimits(sessions, now) ?? { updated_at: now };
    const prev = existing?.sessions?.[sessionId];
    if (
      existing !== null &&
      prev !== undefined &&
      now - prev.updated_at >= 0 &&
      now - prev.updated_at < RATE_LIMITS_REFRESH_MS &&
      rateLimitWindowEqual(prev.five_hour, sessionEntry.five_hour) &&
      rateLimitWindowEqual(prev.seven_day, sessionEntry.seven_day) &&
      rateLimitWindowEqual(existing.five_hour, derived.five_hour) &&
      rateLimitWindowEqual(existing.seven_day, derived.seven_day)
    ) {
      return;
    }
    const cache: RateLimitsCache = {
      five_hour: derived.five_hour,
      seven_day: derived.seven_day,
      updated_at: derived.updated_at,
      sessions,
    };
    await writeRateLimitsCache(cache);
  } catch {
    // Statusline rendering must stay fail-open; quota steering can miss a sample.
  }
}

async function main(): Promise<void> {
  const input = await readHookInput<Payload>();

  model = input.model?.display_name ?? input.model?.id ?? "";
  const currentDir = input.workspace?.current_dir ?? input.cwd ?? "";
  dirName = currentDir ? basename(currentDir) : "";
  const sessionId = input.session_id ?? input.conversation_id;

  // Launch independent async I/O in one parallel wave: git status, needs-me
  // live sessions + transcript tail, rate-limits cache update, running
  // subagent models, codex verdict, review queue, and version/session state
  // reads. Only cachedPrCount waits on `git.inRepo`.
  const gitPromise = currentDir
    ? buildGitStatus(currentDir)
    : Promise.resolve({ segment: null, inRepo: false });

  // What needs the user (same sources as `bun run needs-me`). PRs come from a
  // 60 s cache refreshed in the background, so this never waits on `gh`.
  const needsMePromise = needsMeCounts({
    sessionId,
    cwd: currentDir,
    inRepo: gitPromise.then((git) => git.inRepo),
    transcriptPath: input.transcript_path,
  });

  // Gated on sessionId, same as the SESSION_MODEL_STATE/SESSION_INSTALL_STATE
  // writes below — a payload without one can't be keyed per-session.
  const rateLimitsWritePromise =
    !IS_ANTIGRAVITY && input.rate_limits && sessionId
      ? refreshRateLimitsCache(sessionId, input.rate_limits)
      : Promise.resolve();

  try {
    const antigravityStatePromise = IS_ANTIGRAVITY
      ? Promise.all([
          readAntigravitySentinel().then(async (release) => ({
            release,
            packaged: release ? await readPackagedVersion(release.repoPath) : null,
          })),
          sessionId
            ? readValidatedState(
                SESSION_INSTALL_STATE,
                SessionInstallMapSchema,
                {},
                antigravityPaths().state,
              )
            : Promise.resolve(null),
        ])
      : Promise.resolve(null);

    const claudeStatePromise = !IS_ANTIGRAVITY
      ? Promise.all([
          readState<unknown>("review-queue.json", null),
          readInstalledVersionFast(claudePath()),
          readValidatedState("version-drift.json", VersionDriftSchema, {}),
          sessionId
            ? readValidatedState(SESSION_INSTALL_STATE, SessionInstallMapSchema, {})
            : Promise.resolve(null),
          sessionId && model
            ? readValidatedState(SESSION_MODEL_STATE, SessionModelMapSchema, {})
            : Promise.resolve(null),
        ])
      : Promise.resolve(null);

    const [git, subagentModels, codexVerdict, needsMeResult, antigravityState, claudeState] =
      await Promise.all([
        gitPromise,
        runningSubagentModels(input.transcript_path),
        readCodexVerdict(),
        needsMePromise,
        antigravityStatePromise,
        claudeStatePromise,
      ]);
    const gitStatus = git.segment;

    const effortLevel = input.effort?.level;
    const thinkingEnabled = input.thinking?.enabled === true;

    const parts: string[] = [];
    if (model) {
      // Suffix model with effort marker — e.g. "Opus 4.8 ⚙xhigh" or "Opus 4.8 ⚙xhigh+".
      // `+` = thinking enabled. Used `+` instead of `†` (dagger) because the dagger
      // glyph reads as a "t" in many monospace terminal fonts, making "xhigh†" look
      // like "xhight".
      const marker = effortLevel
        ? `${palette.dim} ⚙${effortLevel}${thinkingEnabled ? "+" : ""}${palette.reset}`
        : "";
      parts.push(`${model}${marker}`);
    }
    if (dirName) parts.push(dirName);
    if (gitStatus) parts.push(gitStatus);
    if (subagentModels) parts.push(`${palette.dim}${subagentModels}${palette.reset}`);

    const {
      used_percentage: used,
      total_input_tokens,
      context_window_size,
      current_usage,
    } = input.context_window ?? {};
    if (typeof used === "number") {
      const usedInt = Math.round(used);
      const filled = Math.max(0, Math.min(10, Math.floor(usedInt / 10)));
      const empty = 10 - filled;
      const bar = "█".repeat(filled) + "░".repeat(empty);
      const tokenRatio =
        typeof total_input_tokens === "number" &&
        typeof context_window_size === "number" &&
        context_window_size > 0
          ? ` (${formatTokens(total_input_tokens)}/${formatTokens(context_window_size)})`
          : "";
      parts.push(`${bar} ${usedInt}%${tokenRatio}`);
    }

    // Rate-limit headroom — rendered everywhere EXCEPT Programa (see IN_PROGRAMA).
    //
    // IMPORTANT: the gate drops only the *display*. This ⚡ chip renders straight
    // from `input.rate_limits` — THIS session's own live payload from Claude
    // Code, never the shared cache — so it can't be clobbered by another
    // workspace. The read of `input.rate_limits` and the per-session
    // `refreshRateLimitsCache` call above stay unconditional regardless of
    // IN_PROGRAMA — that cache file is what Programa's sidebar and
    // quota-steer.ts both read, and statusline is what keeps it fresh between
    // sessions (session-start.ts only refreshes it on launch and resume).
    // Gating the write would leave the sidebar showing stale numbers from
    // whenever the last session started.
    if (!IS_ANTIGRAVITY && !IN_PROGRAMA) {
      const rateUsed = input.rate_limits?.five_hour?.used_percentage;
      if (rateUsed !== undefined) {
        const rInt = Math.round(rateUsed);
        const color = rInt >= 80 ? palette.red : rInt >= 50 ? palette.yellow : palette.green;
        const ttr = formatTimeToReset(input.rate_limits?.five_hour?.resets_at);
        const band = computeBand(
          input.rate_limits?.five_hour?.used_percentage,
          input.rate_limits?.seven_day?.used_percentage,
        );
        const routing =
          band === "exhausted" && codexVerdict.state === "available"
            ? ` ${palette.red}→codex${palette.reset}`
            : "";
        const suffix = ttr ? `${palette.dim} ↻${ttr}${palette.reset}` : "";
        parts.push(`${color}⚡${rInt}%${palette.reset}${routing}${suffix}`);
      }
    }

    // Prompt-cache hit ratio (2.1.251) — cheapest cache diagnostic we can give
    // users, since the default model prices cache reads far below base. Shown
    // on every terminal, including Programa: it's cache stats, not quota, so
    // the IN_PROGRAMA suppression above (which is quota-specific) doesn't apply.
    // Suppressed until 3 requests have landed — too early to be meaningful.
    const cache = input.prompt_cache;
    if (
      cache &&
      cache.caching_observed === true &&
      cache.hit_ratio !== null &&
      cache.hit_ratio !== undefined &&
      (cache.requests ?? 0) >= 3
    ) {
      const pct = Math.round(cache.hit_ratio * 100);
      const color =
        cache.hit_ratio >= 0.8
          ? palette.green
          : cache.hit_ratio >= 0.5
            ? palette.yellow
            : palette.red;
      // When the prefix is cold, name the diagnosed cause (2.1.260) so the user
      // can tell a TTL expiry from a tools/system-prompt change they triggered.
      const cause = cache.warm === false ? cache.last_miss_cause?.causes?.[0] : undefined;
      const coldSuffix =
        cache.warm === false
          ? `${palette.dim} cold${cause ? ` ${cause}` : ""}${palette.reset}`
          : "";
      parts.push(`${color}♻${pct}%${palette.reset}${coldSuffix}`);
    } else if (
      current_usage &&
      typeof current_usage.cache_read_input_tokens === "number" &&
      current_usage.cache_read_input_tokens > 0
    ) {
      const uncached =
        typeof current_usage.input_tokens === "number" ? current_usage.input_tokens : 0;
      const created =
        typeof current_usage.cache_creation_input_tokens === "number"
          ? current_usage.cache_creation_input_tokens
          : 0;
      const totalTurnInput = uncached + current_usage.cache_read_input_tokens + created;
      if (totalTurnInput > 0) {
        const ratio = Math.min(1, current_usage.cache_read_input_tokens / totalTurnInput);
        const pct = Math.round(ratio * 100);
        const color = ratio >= 0.8 ? palette.green : ratio >= 0.5 ? palette.yellow : palette.red;
        parts.push(`${color}♻${pct}%${palette.reset}`);
      }
    }

    // Review-queue backpressure: agents spawned since the last commit, awaiting
    // your review (written by tool-cadence.ts). Suppressed at 0 — yellow
    // under the threshold, red at/over CC_MAX_UNREVIEWED.
    if (claudeState) {
      const reviewQueue = parseReviewQueueState(claudeState[0]);
      if (reviewQueue.kind === "pending") {
        const color = reviewQueue.awaiting >= maxUnreviewed() ? palette.red : palette.yellow;
        const age = ageMs(reviewQueue, Date.now());
        const ageLabel = age > 0 ? ` (${formatAge(age)})` : "";
        parts.push(`${color}⚠ ${reviewQueue.awaiting} review${ageLabel}${palette.reset}`);
      }
    }

    const needsMe = formatNeedsMeSegment(needsMeResult);
    if (needsMe) parts.push(`${palette.dim}${needsMe}${palette.reset}`);

    const pendingWrites: Promise<void>[] = [rateLimitsWritePromise];

    if (antigravityState) {
      const [{ release, packaged }, sessionVersions] = antigravityState;
      if (release) {
        if (computeDrift(release.version, packaged)) {
          parts.push(
            `${palette.yellow}⬆ cc v${release.version}${palette.dim} stale${palette.reset}`,
          );
        }
        if (sessionId && sessionVersions) {
          const stateDir = antigravityPaths().state;
          const seen = sessionVersions[sessionId];
          if (!seen) {
            // Re-read immediately before merging so concurrent sessions' writes
            // during the parallel I/O wave above are not overwritten.
            pendingWrites.push(
              (async () => {
                const latest = await readValidatedState(
                  SESSION_INSTALL_STATE,
                  SessionInstallMapSchema,
                  {},
                  stateDir,
                );
                if (latest[sessionId]) return;
                await writeState(
                  SESSION_INSTALL_STATE,
                  refreshSessionInstallMap(latest, sessionId, release.version, Date.now()),
                  stateDir,
                );
              })().catch(() => {}),
            );
          } else if (seen.v !== release.version) {
            parts.push(
              `${palette.green}⟳ v${release.version} installed — restart Antigravity to apply${palette.reset}`,
            );
          }
        }
      }
    } else if (claudeState) {
      const [, installedNow, { installed, packaged }, sessionVersions, sessionModels] = claudeState;
      // cc-settings install staleness — surfaced only when the cached SessionStart
      // drift check found the repo's packaged version ahead of what's installed.
      // Suppressed otherwise (like the review queue), so it costs nothing when current.
      // The cache is only rewritten at SessionStart, so an install mid-session would
      // leave it flagging the old version; drop it once the sentinel has moved on.
      if (
        installed &&
        (!installedNow || installedNow === installed) &&
        computeDrift(installed, packaged ?? null)
      ) {
        parts.push(`${palette.yellow}⬆ cc v${installed}${palette.dim} stale${palette.reset}`);
      }

      // Restart-pending: the installer wrote a newer version sentinel AFTER this
      // session started. Settings/hooks/MCP/CLAUDE.md are snapshotted at launch,
      // so the running session is still on the old config — surface it here
      // (`claude -c` resumes the conversation on the new install). Inverse of the
      // ⬆ stale check above, which flags an install BEHIND the repo.
      if (sessionId && installedNow && sessionVersions) {
        const seen = sessionVersions[sessionId];
        if (!seen) {
          // Fallback recorder only — session-start.ts refreshes this entry on
          // every launch AND resume (same session_id survives a resume), which is
          // what lets the banner clear after a restart. Re-read right before
          // writing so concurrent sessions' entries aren't clobbered.
          // A failed state write (unwritable/full tmp) must cost this segment only,
          // never the whole render — without the catch it would bubble to main()'s
          // outer catch and degrade the statusline to model/cwd on every render.
          pendingWrites.push(
            (async () => {
              const latest = await readValidatedState(
                SESSION_INSTALL_STATE,
                SessionInstallMapSchema,
                {},
              );
              if (latest[sessionId]) return;
              await writeState(
                SESSION_INSTALL_STATE,
                refreshSessionInstallMap(latest, sessionId, installedNow, Date.now()),
              );
            })().catch(() => {}),
          );
        } else if (seen.v !== installedNow) {
          parts.push(
            `${palette.green}⟳ v${installedNow} installed — restart Claude to apply${palette.reset}`,
          );
        }
      }

      // Session model map — lets escalate-model.ts (UserPromptSubmit) know whether
      // the session is already on Fable 5 before recommending it as the
      // escalation target. Write-on-change only: a no-op read + comparison on
      // every render, a write only when this session's entry is missing or the
      // model actually changed (a mid-session model switch), never on every
      // render of an unchanged model.
      if (sessionId && model && sessionModels) {
        const seenModel = sessionModels[sessionId];
        if (!seenModel || seenModel.m !== model) {
          // Re-read right before writing so concurrent sessions' updates aren't
          // clobbered; same catch rationale as SESSION_INSTALL_STATE above.
          pendingWrites.push(
            (async () => {
              const latest = await readValidatedState(
                SESSION_MODEL_STATE,
                SessionModelMapSchema,
                {},
              );
              if (latest[sessionId]?.m === model) return;
              await writeState(
                SESSION_MODEL_STATE,
                refreshSessionModelMap(latest, sessionId, model, Date.now()),
              );
            })().catch(() => {}),
          );
        }
      }
    }

    // Codex bridge availability badge — codexVerdict was read in the parallel
    // wave above so both the ⚡ chip and this segment share it. "not-installed"
    // and "unknown" → silent (no clutter for teammates without Codex).
    if (codexVerdict.state === "available") {
      parts.push(`${palette.green}codex ✓${palette.reset}`);
    } else if (codexVerdict.state === "unauthenticated" || codexVerdict.state === "no-access") {
      parts.push(`${palette.yellow}codex auth?${palette.reset}`);
    } else if (codexVerdict.state === "rate-limited") {
      parts.push(`${palette.yellow}codex ⏳${palette.reset}`);
    }
    // "not-installed" | "unknown" → push nothing

    await Promise.all(pendingWrites);
    process.stdout.write(`${parts.join(dimSep)}\n`);
  } finally {
    await rateLimitsWritePromise;
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch {
    // Degraded statusline — never blank, never a non-zero exit. If the error
    // struck before model/dirName were populated (e.g. Bun.stdin.text() itself
    // threw), fall back to a static label instead of an empty line.
    const parts = [model, dirName].filter((p) => p.length > 0);
    const line = parts.length > 0 ? parts.join(dimSep) : IS_ANTIGRAVITY ? "antigravity" : "claude";
    process.stdout.write(`${line}\n`);
    process.exit(0);
  }
}
