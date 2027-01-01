// Shared `tsc --noEmit` runner with hoisted binary discovery and per-project
// coalescing for `post-edit-tsc`. post-edit-tsc.ts filters the combined
// stdout+stderr to the edited file(s); the downstream policy stays in the caller.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sha256 } from "./platform.ts";

export interface TscResult {
  /** stdout followed by stderr, untrimmed — callers filter or tail as needed. */
  combined: string;
  exitCode: number;
}

export interface TscOptions {
  /** Working directory for the spawn; defaults to the current process cwd. */
  cwd?: string;
  /** Pass `--pretty` for human-readable output. */
  pretty?: boolean;
  /**
   * Reuse a cached `.tsbuildinfo` across runs (default true). The post-edit
   * hook fires once per edit, so a cold full-project check every time is the
   * dominant cost; incremental turns the repeat runs into a fraction of that.
   * Set false to force a cold check.
   */
  incremental?: boolean;
}

export interface CoalescedTscOptions extends TscOptions {
  /** File path that triggered this check (tracked across coalesced waiters). */
  filePath?: string;
  /** Maximum incremental passes one lock owner runs before exiting. Default 3. */
  maxPasses?: number;
  /** Stale lock TTL in ms. Default TSC_TIMEOUT_MS + 30_000 (150_000). */
  lockTtlMs?: number;
  /** Injectable runner for tests; defaults to runTsc. */
  runner?: (options: TscOptions) => Promise<TscResult>;
}

export interface CoalescedTscOutcome {
  /** True when this caller owned the run; false when coalesced into an active owner. */
  ran: boolean;
  /** Final tsc output when `ran` is true; undefined when coalesced. */
  result?: TscResult;
  /** All file paths (owner + coalesced waiters) covered by the final pass. */
  filePaths: string[];
  /** Number of tsc passes executed by this caller (0 when coalesced). */
  passes: number;
}

// A cold `bunx` fetch (offline registry) or a pathological tsconfig (huge
// project, circular references) can hang indefinitely. The caller awaits this
// synchronously, so an unbounded spawn freezes every edit. Generous because a large
// monorepo's tsc run can legitimately take a while.
const TSC_TIMEOUT_MS = 120_000;
const DEFAULT_LOCK_TTL_MS = TSC_TIMEOUT_MS + 30_000;
const DEFAULT_MAX_COALESCED_PASSES = 3;
const LOCK_INIT_GRACE_MS = 1_000;
const RECLAIM_STALE_MS = 5_000;

/**
 * TypeScript before 5.6 rejects `--incremental` alongside `--noEmit`, and a
 * `.tsbuildinfo` torn by two concurrent hook runs makes tsc complain about the
 * cache rather than the code. Both surface as an option/cache diagnostic
 * rather than a `TS2xxx` type error, so they're safe to distinguish and
 * retry cold. Deliberately narrow: it must be a tsc error line that names the
 * cache machinery, never a user type error that happens to mention it.
 */
const CACHE_UNUSABLE = /error TS\d+:[^\n]*(incremental|tsBuildInfoFile|buildinfo)/i;

interface TscCachePaths {
  buildInfoPath: string;
  lockPath: string;
  pendingPath: string;
  reclaimPath: string;
}

/**
 * Per-project incremental cache and lock paths, under ~/.claude/tmp so a client
 * repo never gets a stray `.tsbuildinfo` showing up in `git status`. Keyed by
 * resolved cwd so two projects can't invalidate each other's cache or lock.
 */
function tscCachePaths(cwd: string): TscCachePaths {
  const settingsHome = process.env.CC_SETTINGS_HOME ?? join(homedir(), ".claude");
  const dir = join(settingsHome, "tmp", "tsc-cache");
  mkdirSync(dir, { recursive: true });
  const key = sha256(resolve(cwd)).slice(0, 16);
  return {
    buildInfoPath: join(dir, `${key}.tsbuildinfo`),
    lockPath: join(dir, `${key}.lock`),
    pendingPath: join(dir, `${key}.pending`),
    reclaimPath: join(dir, `${key}.reclaim`),
  };
}

/**
 * Locate a local `node_modules/typescript/bin/tsc` by walking up from `cwd`
 * (stopping at the git root or filesystem root) so monorepo subpackages reuse
 * the workspace's hoisted TypeScript instead of falling back to `bunx tsc`.
 */
export function findLocalTsc(cwd: string): string | null {
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, "node_modules", "typescript", "bin", "tsc");
    if (existsSync(candidate)) return candidate;
    // Stop at the repository boundary so we never execute an unrelated
    // node_modules/typescript outside the project tree.
    if (existsSync(join(dir, ".git"))) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const fallbackCandidates = [
    resolve(import.meta.dir, "../node_modules/typescript/bin/tsc"),
    resolve(import.meta.dir, "../../node_modules/typescript/bin/tsc"),
  ];
  return fallbackCandidates.find(existsSync) ?? null;
}

async function spawnTsc(options: TscOptions, cachePath: string | null): Promise<TscResult> {
  const cwd = options.cwd ?? process.cwd();
  const localTsc = findLocalTsc(cwd);
  const argv = localTsc ? [process.execPath, localTsc, "--noEmit"] : ["bunx", "tsc", "--noEmit"];
  if (options.pretty) argv.push("--pretty");
  if (cachePath) argv.push("--incremental", "--tsBuildInfoFile", cachePath);
  const proc = Bun.spawn(argv, {
    cwd,
    env: scrubProjectSubprocessEnv(),
    stdout: "pipe",
    stderr: "pipe",
    timeout: TSC_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { combined: stdout + stderr, exitCode };
}

export function scrubProjectSubprocessEnv(): Record<string, string | undefined> {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key === "TOOL_INPUT" ||
      key.startsWith("TOOL_INPUT_") ||
      key === "PROMPT" ||
      key === "SESSION_ID" ||
      key.endsWith("_SESSION_ID") ||
      key === "TRANSCRIPT_PATH" ||
      key.endsWith("_TRANSCRIPT_PATH") ||
      key === "HOOK_INPUT" ||
      key.endsWith("_HOOK_INPUT") ||
      key === "HOOK_EVENT_NAME" ||
      key === "CLAUDE_HOOK_EVENT" ||
      key === "PLUGIN_ROOT" ||
      key === "PLUGIN_DATA" ||
      key === "CC_SETTINGS_HOME" ||
      key === "CC_SETTINGS_SOURCE"
    ) {
      delete env[key];
    }
  }
  return env;
}

/**
 * Run `tsc --noEmit` (optionally `--pretty`) and return the combined
 * output plus exit code. Throws on spawn failure — callers keep their own
 * fail-open policy. Bounded by TSC_TIMEOUT_MS: on timeout Bun hard-kills the
 * process (SIGKILL, so a child that ignores SIGTERM can't outrun the cap)
 * and this resolves with whatever partial output was captured plus a
 * non-zero exit — callers already treat that as "fail open, don't block".
 *
 * Incremental by default, with a cold retry whenever the cache turns out to
 * be unusable — an unwritable HOME, a TypeScript too old for the flag combo,
 * or a corrupt buildinfo must never turn into a phantom type error.
 */
export async function runTsc(options: TscOptions = {}): Promise<TscResult> {
  if (options.incremental === false) return spawnTsc(options, null);

  let cachePath: string | null = null;
  try {
    cachePath = tscCachePaths(options.cwd ?? process.cwd()).buildInfoPath;
  } catch {
    return spawnTsc(options, null); // unwritable HOME — run cold
  }

  const result = await spawnTsc(options, cachePath);
  if (result.exitCode !== 0 && CACHE_UNUSABLE.test(Bun.stripANSI(result.combined))) {
    try {
      rmSync(cachePath, { force: true });
    } catch {
      // best effort — the cold retry below is what actually matters
    }
    return spawnTsc(options, null);
  }
  return result;
}

interface LockPayload {
  pid: number;
  startedAt: number;
  token: string;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists under another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseLockPayload(raw: string): LockPayload | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.pid === "number" &&
      typeof obj.startedAt === "number" &&
      typeof obj.token === "string"
    ) {
      return { pid: obj.pid, startedAt: obj.startedAt, token: obj.token };
    }
    return null;
  } catch {
    return null;
  }
}

type LockState = "missing" | "live" | "stale" | "initializing";

function inspectLock(lockPath: string, lockTtlMs: number): LockState {
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "live";
  }
  const info = parseLockPayload(raw);
  if (!info) {
    try {
      const age = Date.now() - statSync(lockPath).mtimeMs;
      return age < LOCK_INIT_GRACE_MS ? "initializing" : "stale";
    } catch {
      return "missing";
    }
  }
  if (Date.now() - info.startedAt > lockTtlMs || !isPidAlive(info.pid)) {
    return "stale";
  }
  return "live";
}

function writeLockExclusive(lockPath: string, token: string): boolean {
  const payload: LockPayload = { pid: process.pid, startedAt: Date.now(), token };
  try {
    writeFileSync(lockPath, JSON.stringify(payload), { flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

function releaseLock(lockPath: string, token: string): void {
  try {
    const current = parseLockPayload(readFileSync(lockPath, "utf8"));
    if (current?.token === token) rmSync(lockPath, { force: true });
  } catch {
    // Already removed or unreadable.
  }
}

async function tryAcquireLock(
  lockPath: string,
  reclaimPath: string,
  token: string,
  lockTtlMs: number,
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (writeLockExclusive(lockPath, token)) return true;

    let state = inspectLock(lockPath, lockTtlMs);
    if (state === "initializing") {
      await Bun.sleep(10);
      state = inspectLock(lockPath, lockTtlMs);
    }
    if (state === "missing") continue;
    if (state === "live" || state === "initializing") return false;

    // Stale lock (dead PID or expired TTL): serialize reclamation so two
    // simultaneous waiters cannot unlink each other's newly acquired lock.
    let gotReclaim = false;
    try {
      writeFileSync(reclaimPath, token, { flag: "wx" });
      gotReclaim = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        try {
          if (Date.now() - statSync(reclaimPath).mtimeMs > RECLAIM_STALE_MS) {
            rmSync(reclaimPath, { force: true });
            continue;
          }
        } catch {
          continue;
        }
        await Bun.sleep(15);
        continue;
      }
      throw err;
    }

    if (gotReclaim) {
      try {
        if (inspectLock(lockPath, lockTtlMs) === "stale") {
          rmSync(lockPath, { force: true });
        }
        if (writeLockExclusive(lockPath, token)) return true;
      } finally {
        try {
          rmSync(reclaimPath, { force: true });
        } catch {
          // best effort
        }
      }
      return false;
    }
  }
  return false;
}

/**
 * Serialize `tsc` per project cwd with latest-wins coalescing.
 *
 * When a `tsc` run is already in flight for the same cwd, this records
 * `filePath` in a pending marker next to the `.tsbuildinfo` cache key and exits
 * cleanly instead of spawning concurrent `tsc` processes that tear the shared
 * `.tsbuildinfo`. The active owner drains any pending marker when its pass
 * finishes and runs at most `maxPasses` incremental passes total.
 */
export async function runCoalescedTsc(
  options: CoalescedTscOptions = {},
): Promise<CoalescedTscOutcome> {
  const cwd = options.cwd ?? process.cwd();
  const runner = options.runner ?? runTsc;
  const maxPasses = Math.max(1, options.maxPasses ?? DEFAULT_MAX_COALESCED_PASSES);
  const lockTtlMs = options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;

  let paths: TscCachePaths;
  try {
    paths = tscCachePaths(cwd);
  } catch {
    // Unwritable HOME — fall back to a single unserialized run.
    const result = await runner(options);
    return { ran: true, result, filePaths: options.filePath ? [options.filePath] : [], passes: 1 };
  }

  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let acquired = false;
  try {
    acquired = await tryAcquireLock(paths.lockPath, paths.reclaimPath, token, lockTtlMs);
    if (!acquired) {
      appendFileSync(paths.pendingPath, `${options.filePath ?? ""}\n`);
      // Dekker re-check: close the lost-wakeup window if the active owner
      // released its lock just before our pending append landed.
      acquired = await tryAcquireLock(paths.lockPath, paths.reclaimPath, token, lockTtlMs);
      if (!acquired) {
        return { ran: false, filePaths: [], passes: 0 };
      }
    }
  } catch {
    // Lock/pending I/O failure — fail open with a single direct run.
    const result = await runner(options);
    return { ran: true, result, filePaths: options.filePath ? [options.filePath] : [], passes: 1 };
  }

  const trackedFiles = new Set<string>();
  if (options.filePath) trackedFiles.add(options.filePath);
  let passes = 0;
  let lastResult: TscResult | undefined;
  let holdingLock = true;

  const consumePending = (): { hadPending: boolean; files: string[] } => {
    const claimed = `${paths.pendingPath}.${token}.${passes}`;
    try {
      renameSync(paths.pendingPath, claimed);
    } catch {
      return { hadPending: false, files: [] };
    }
    try {
      const files = readFileSync(claimed, "utf8").split("\n").filter(Boolean);
      return { hadPending: true, files };
    } catch {
      return { hadPending: true, files: [] };
    } finally {
      try {
        rmSync(claimed, { force: true });
      } catch {
        // best effort
      }
    }
  };

  try {
    for (const f of consumePending().files) trackedFiles.add(f);

    while (passes < maxPasses) {
      passes++;
      lastResult = await runner(options);

      const pending = consumePending();
      if (pending.hadPending) {
        for (const f of pending.files) trackedFiles.add(f);
        if (passes < maxPasses) continue;
        break;
      }

      // Dekker release handshake: unlink lock first, then re-check pending so
      // an append landing concurrently with our exit cannot be lost.
      releaseLock(paths.lockPath, token);
      holdingLock = false;

      if (!existsSync(paths.pendingPath) || passes >= maxPasses) break;
      if (!(await tryAcquireLock(paths.lockPath, paths.reclaimPath, token, lockTtlMs))) break;
      holdingLock = true;

      const late = consumePending();
      for (const f of late.files) trackedFiles.add(f);
      if (!late.hadPending) break;
    }
  } finally {
    if (holdingLock) releaseLock(paths.lockPath, token);
  }

  return {
    ran: true,
    result: lastResult,
    filePaths: [...trackedFiles],
    passes,
  };
}
