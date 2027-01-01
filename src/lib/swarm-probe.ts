import { stat } from "node:fs/promises";
import { join } from "node:path";
import { probeProviderAccount } from "./audit-account.ts";
import { preflightClaudeBridge } from "./claude-bridge.ts";
import { checkCodexAvailability, readCodexVerdict } from "./codex.ts";
import { readState, writeState } from "./hook-runtime.ts";
import { isPlainObject } from "./merge-keyed.ts";
import { CLAUDE_DIR, isWindows, whichCommand } from "./platform.ts";
import { independentReviewEnv, settlesWithin, stopTimedOutProvider } from "./process-tree.ts";
import {
  CACHE_STALE_MS,
  computeBand,
  effectiveBand,
  type QuotaBand,
  readRateLimitsCache,
  resolveRateLimits,
} from "./quota.ts";
import {
  type CurrentHost,
  type HarnessProbeStatus,
  HEADLESS_CAPABILITIES,
  type SwarmEnvironment,
  type SwarmHarness,
  type SwarmQuotaBand,
} from "./swarm-routing.ts";

const DEFAULT_AGY_USAGE_TIMEOUT_MS = 10_000;
const MAX_AGY_USAGE_BYTES = 64 * 1024;
export const DEFAULT_AGY_USAGE_CACHE_TTL_MS = 30_000;
const AGY_USAGE_CACHE_FILE = "agy-usage-cache.json";
const VERIFIED_QUOTA_BANDS = new Set<QuotaBand>(["normal", "elevated", "critical", "exhausted"]);

export interface SwarmProbeOptions {
  readonly env?: Record<string, string | undefined>;
  /** When true, also verify live signed-in accounts via CLI status commands (slower). */
  readonly verifyAuth?: boolean;
  readonly now?: number;
  /** Maximum time to wait for `agy usage --json` before falling back to `"unknown"`. */
  readonly agyUsageTimeoutMs?: number;
  /** Subset of harnesses to probe. Unselected harnesses return a synthetic unprobed
   *  status without spawning any subprocesses. Defaults to all harnesses. */
  readonly harnesses?: readonly SwarmHarness[];
  /** TTL in ms for caching verified `agy usage --json` quota bands on disk. Set to 0 to disable. */
  readonly agyUsageCacheTtlMs?: number;
}

function resolveCommand(cmd: string, env: Record<string, string | undefined>): string | null {
  return env.PATH !== undefined ? Bun.which(cmd, { PATH: env.PATH }) : whichCommand(cmd);
}

/** Detect which coding host owns the current process. */
export function detectCurrentHost(
  env: Record<string, string | undefined> = process.env,
): CurrentHost {
  if (env.CLAUDECODE) return "claude";
  if (env.ANTIGRAVITY_AGENT || env.ANTIGRAVITY_CONVERSATION_ID) return "agy";
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX_NETWORK_DISABLED !== undefined) return "codex";
  return "standalone";
}

async function probeClaudeQuotaBand(now: number): Promise<QuotaBand> {
  try {
    const cache = await readRateLimitsCache();
    if (!cache) return "normal";
    const resolved = cache.sessions ? resolveRateLimits(cache.sessions, now) : cache;
    if (!resolved || now - resolved.updated_at > CACHE_STALE_MS) return "normal";
    return await effectiveBand(
      resolved.five_hour?.used_percentage,
      resolved.seven_day?.used_percentage,
    );
  } catch {
    return "normal";
  }
}

async function probeClaude(
  env: Record<string, string | undefined>,
  verifyAuth: boolean,
  now: number,
): Promise<HarnessProbeStatus> {
  const binaryPath = resolveCommand("claude", env);
  if (!binaryPath) {
    return {
      harness: "claude",
      installed: false,
      binaryPath: null,
      available: false,
      quotaBand: "normal",
      reason: "claude not found on PATH",
      capabilities: HEADLESS_CAPABILITIES.claude,
    };
  }
  // Use independentRoute=true so nested Claude Code sessions still see `claude`
  // as installed and usable for isolated headless workers (recursion is gated
  // separately by ENGINE_SWARM_DEPTH).
  const preflight = preflightClaudeBridge(env, () => true, true);
  const quotaBand = await probeClaudeQuotaBand(now);
  if (preflight.state !== "available") {
    return {
      harness: "claude",
      installed: true,
      binaryPath,
      available: false,
      quotaBand,
      reason: preflight.detail,
      capabilities: HEADLESS_CAPABILITIES.claude,
    };
  }
  if (verifyAuth) {
    const auth = await probeProviderAccount("claude");
    if (auth.status === "unauthenticated" || auth.status === "not-installed") {
      return {
        harness: "claude",
        installed: auth.status !== "not-installed",
        binaryPath,
        available: false,
        quotaBand,
        reason: auth.status,
        capabilities: HEADLESS_CAPABILITIES.claude,
      };
    }
  }
  return {
    harness: "claude",
    installed: true,
    binaryPath,
    available: true,
    quotaBand,
    reason: quotaBand === "normal" ? "ready" : `ready (quota ${quotaBand})`,
    capabilities: HEADLESS_CAPABILITIES.claude,
  };
}

async function probeCodex(
  env: Record<string, string | undefined>,
  verifyAuth: boolean,
): Promise<HarnessProbeStatus> {
  const binaryPath = resolveCommand("codex", env);
  if (!binaryPath) {
    return {
      harness: "codex",
      installed: false,
      binaryPath: null,
      available: false,
      quotaBand: "normal",
      reason: "codex not found on PATH",
      capabilities: HEADLESS_CAPABILITIES.codex,
    };
  }
  const verdict = await readCodexVerdict();
  if (verdict.state === "rate-limited") {
    return {
      harness: "codex",
      installed: true,
      binaryPath,
      available: false,
      quotaBand: "exhausted",
      reason: verdict.detail ?? "rate-limited",
      capabilities: HEADLESS_CAPABILITIES.codex,
    };
  }
  if (verdict.state === "no-access") {
    return {
      harness: "codex",
      installed: true,
      binaryPath,
      available: false,
      quotaBand: "normal",
      reason: verdict.detail ?? "no-access",
      capabilities: HEADLESS_CAPABILITIES.codex,
    };
  }
  if (verifyAuth) {
    const live = await checkCodexAvailability();
    if (live === "not-installed" || live === "unauthenticated") {
      return {
        harness: "codex",
        installed: live !== "not-installed",
        binaryPath,
        available: false,
        quotaBand: "normal",
        reason: live,
        capabilities: HEADLESS_CAPABILITIES.codex,
      };
    }
  }
  return {
    harness: "codex",
    installed: true,
    binaryPath,
    available: true,
    quotaBand: "normal",
    reason: "ready",
    capabilities: HEADLESS_CAPABILITIES.codex,
  };
}

/** Parse `agy usage --json` output into a verified quota band for Gemini models.
 *  Returns `"unknown"` whenever usage cannot be verified from structured buckets. */
export function parseAgyUsageQuotaBand(stdout: string): SwarmQuotaBand {
  const trimmed = stdout.trim();
  if (!trimmed) return "unknown";
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return "unknown";
  }
  if (!isPlainObject(parsed)) return "unknown";
  if (parsed.status !== "SUCCESS") return "unknown";
  if (!isPlainObject(parsed.command) || parsed.command.name !== "usage") return "unknown";
  const data = parsed.command.data;
  if (!isPlainObject(data) || !Array.isArray(data.groups)) return "unknown";

  const geminiGroup = data.groups.find((group) => {
    if (!isPlainObject(group) || !Array.isArray(group.buckets)) return false;
    const hasGeminiBucket = group.buckets.some(
      (bucket) =>
        isPlainObject(bucket) &&
        typeof bucket.id === "string" &&
        bucket.id.toLowerCase().startsWith("gemini-"),
    );
    if (hasGeminiBucket) return true;
    return typeof group.name === "string" && /\bgemini\b/i.test(group.name);
  });
  if (!isPlainObject(geminiGroup) || !Array.isArray(geminiGroup.buckets)) {
    return "unknown";
  }

  let fiveHourUsed: number | undefined;
  let sevenDayUsed: number | undefined;
  const groupNamedGemini =
    typeof geminiGroup.name === "string" && /\bgemini\b/i.test(geminiGroup.name);
  for (const bucket of geminiGroup.buckets) {
    if (!isPlainObject(bucket)) continue;
    const id = typeof bucket.id === "string" ? bucket.id.toLowerCase() : "";
    // A group can mix providers: count a bucket only when its id names Gemini,
    // or when it has no id and the group itself is Gemini's.
    if (id ? !id.startsWith("gemini-") : !groupNamedGemini) continue;
    const remaining = bucket.remaining_fraction;
    if (
      typeof remaining !== "number" ||
      !Number.isFinite(remaining) ||
      remaining < 0 ||
      remaining > 1
    ) {
      continue;
    }
    const usedPct = (1 - remaining) * 100;
    const window = typeof bucket.window === "string" ? bucket.window.toLowerCase() : "";
    if (window === "5h" || id === "gemini-5h") {
      fiveHourUsed = fiveHourUsed === undefined ? usedPct : Math.max(fiveHourUsed, usedPct);
    } else if (window === "weekly" || window === "7d" || id === "gemini-weekly") {
      sevenDayUsed = sevenDayUsed === undefined ? usedPct : Math.max(sevenDayUsed, usedPct);
    }
  }

  if (fiveHourUsed === undefined && sevenDayUsed === undefined) {
    return "unknown";
  }
  return computeBand(fiveHourUsed, sevenDayUsed);
}

async function probeAgyQuotaBand(
  binaryPath: string,
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<SwarmQuotaBand> {
  const probeEnv: Record<string, string | undefined> = {
    ...independentReviewEnv(env),
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    BROWSER: isWindows() ? "cmd /c exit 1" : "false",
  };
  const startedAt = Date.now();
  let proc: Bun.Subprocess<"ignore", "pipe", "ignore">;
  try {
    proc = Bun.spawn([binaryPath, "usage", "--json"], {
      env: probeEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch {
    return "unknown";
  }

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let stdout = "";
  let totalBytes = 0;
  let exceeded = false;
  let resolveLimit: (() => void) | undefined;
  const limitSignal = new Promise<void>((resolve) => {
    resolveLimit = resolve;
  });

  const readDone = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        totalBytes += chunk.value.byteLength;
        if (totalBytes > MAX_AGY_USAGE_BYTES) {
          exceeded = true;
          resolveLimit?.();
          reader.cancel().catch(() => {});
          break;
        }
        stdout += decoder.decode(chunk.value, { stream: true });
      }
      if (!exceeded) stdout += decoder.decode();
    } catch {
      // Stream cancelled on timeout or byte limit.
    }
  })();

  const finished = Promise.all([proc.exited, readDone]);
  const settled = await settlesWithin(Promise.race([finished, limitSignal]), timeoutMs);
  if (!settled || exceeded) {
    await stopTimedOutProvider(proc, finished, startedAt);
    reader.cancel().catch(() => {});
    return "unknown";
  }
  const [exit] = await finished;
  if (exit !== 0) return "unknown";
  return parseAgyUsageQuotaBand(stdout);
}

function resolveAgyCacheTmpDir(
  explicitEnv: Record<string, string | undefined> | undefined,
): string | null {
  if (explicitEnv === undefined) return join(CLAUDE_DIR, "tmp");
  if (explicitEnv.CC_SETTINGS_HOME) return join(explicitEnv.CC_SETTINGS_HOME, "tmp");
  if (explicitEnv.HOME) return join(explicitEnv.HOME, ".claude", "tmp");
  return null;
}

interface AgyUsageCacheEntry {
  readonly binaryPath: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly ino: number;
  readonly home: string;
  readonly quotaBand: QuotaBand;
  readonly at: number;
}

async function statBinaryIdentity(
  binaryPath: string,
): Promise<{ mtimeMs: number; size: number; ino: number } | null> {
  try {
    const st = await stat(binaryPath);
    return { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
  } catch {
    return null;
  }
}

async function readCachedAgyQuotaBand(
  tmpDir: string,
  binaryPath: string,
  identity: { mtimeMs: number; size: number; ino: number },
  home: string,
  now: number,
  ttlMs: number,
): Promise<QuotaBand | null> {
  const raw = await readState<unknown>(AGY_USAGE_CACHE_FILE, null, tmpDir);
  if (!isPlainObject(raw)) return null;
  if (
    raw.binaryPath !== binaryPath ||
    raw.mtimeMs !== identity.mtimeMs ||
    raw.size !== identity.size ||
    raw.ino !== identity.ino ||
    raw.home !== home ||
    typeof raw.at !== "number" ||
    typeof raw.quotaBand !== "string" ||
    !VERIFIED_QUOTA_BANDS.has(raw.quotaBand as QuotaBand)
  ) {
    return null;
  }
  const age = now - raw.at;
  if (age < 0 || age >= ttlMs) return null;
  return raw.quotaBand as QuotaBand;
}

async function probeAgy(
  env: Record<string, string | undefined>,
  verifyAuth: boolean,
  timeoutMs: number,
  now: number,
  cacheTmpDir: string | null,
  cacheTtlMs: number,
): Promise<HarnessProbeStatus> {
  const binaryPath = resolveCommand("agy", env);
  if (!binaryPath) {
    return {
      harness: "agy",
      installed: false,
      binaryPath: null,
      available: false,
      quotaBand: "unknown",
      reason: "agy not found on PATH",
      capabilities: HEADLESS_CAPABILITIES.agy,
    };
  }
  if (verifyAuth) {
    const auth = await probeProviderAccount("gemini");
    if (auth.status === "unauthenticated" || auth.status === "not-installed") {
      return {
        harness: "agy",
        installed: auth.status !== "not-installed",
        binaryPath,
        available: false,
        quotaBand: "unknown",
        reason: auth.status,
        capabilities: HEADLESS_CAPABILITIES.agy,
      };
    }
  }
  const homeKey = `${env.HOME ?? ""}|${env.XDG_CONFIG_HOME ?? ""}`;
  const identity =
    !verifyAuth && cacheTmpDir && cacheTtlMs > 0 ? await statBinaryIdentity(binaryPath) : null;
  if (identity && cacheTmpDir) {
    const cached = await readCachedAgyQuotaBand(
      cacheTmpDir,
      binaryPath,
      identity,
      homeKey,
      now,
      cacheTtlMs,
    );
    if (cached) {
      return {
        harness: "agy",
        installed: true,
        binaryPath,
        available: true,
        quotaBand: cached,
        reason: cached === "normal" ? "ready" : `ready (quota ${cached})`,
        capabilities: HEADLESS_CAPABILITIES.agy,
      };
    }
  }
  const quotaBand = await probeAgyQuotaBand(binaryPath, env, timeoutMs);
  if (identity && cacheTmpDir && quotaBand !== "unknown") {
    const entry: AgyUsageCacheEntry = {
      binaryPath,
      mtimeMs: identity.mtimeMs,
      size: identity.size,
      ino: identity.ino,
      home: homeKey,
      quotaBand,
      at: now,
    };
    await writeState(AGY_USAGE_CACHE_FILE, entry, cacheTmpDir).catch(() => {});
  }
  return {
    harness: "agy",
    installed: true,
    binaryPath,
    available: true,
    quotaBand,
    reason: quotaBand === "normal" ? "ready" : `ready (quota ${quotaBand})`,
    capabilities: HEADLESS_CAPABILITIES.agy,
  };
}

function skippedHarnessStatus(harness: SwarmHarness): HarnessProbeStatus {
  return {
    harness,
    installed: false,
    binaryPath: null,
    available: false,
    quotaBand: harness === "agy" ? "unknown" : "normal",
    reason: `${harness} skipped (excluded from probe)`,
    capabilities: HEADLESS_CAPABILITIES[harness],
  };
}

/** Discover installed CLIs (claude, codex, agy), current host, and live quota/verdict health. */
export async function probeSwarmEnvironment(
  options: SwarmProbeOptions = {},
): Promise<SwarmEnvironment> {
  const env = options.env ?? process.env;
  const verifyAuth = options.verifyAuth ?? false;
  const now = options.now ?? Date.now();
  const agyUsageTimeoutMs =
    options.agyUsageTimeoutMs && options.agyUsageTimeoutMs > 0
      ? options.agyUsageTimeoutMs
      : DEFAULT_AGY_USAGE_TIMEOUT_MS;
  const agyUsageCacheTtlMs =
    options.agyUsageCacheTtlMs !== undefined && options.agyUsageCacheTtlMs >= 0
      ? options.agyUsageCacheTtlMs
      : DEFAULT_AGY_USAGE_CACHE_TTL_MS;
  const cacheTmpDir = resolveAgyCacheTmpDir(options.env);
  const selected = options.harnesses ? new Set<SwarmHarness>(options.harnesses) : null;
  const shouldProbe = (h: SwarmHarness) => selected === null || selected.has(h);
  const [claude, codex, agy] = await Promise.all([
    shouldProbe("claude")
      ? probeClaude(env, verifyAuth, now)
      : Promise.resolve(skippedHarnessStatus("claude")),
    shouldProbe("codex")
      ? probeCodex(env, verifyAuth)
      : Promise.resolve(skippedHarnessStatus("codex")),
    shouldProbe("agy")
      ? probeAgy(env, verifyAuth, agyUsageTimeoutMs, now, cacheTmpDir, agyUsageCacheTtlMs)
      : Promise.resolve(skippedHarnessStatus("agy")),
  ]);
  return {
    currentHost: detectCurrentHost(env),
    detectedAt: new Date(now).toISOString(),
    harnesses: { claude, codex, agy },
  };
}
