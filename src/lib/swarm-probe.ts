import { probeProviderAccount } from "./audit-account.ts";
import { preflightClaudeBridge } from "./claude-bridge.ts";
import { checkCodexAvailability, readCodexVerdict } from "./codex.ts";
import { whichCommand } from "./platform.ts";
import {
  CACHE_STALE_MS,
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
} from "./swarm-routing.ts";

export interface SwarmProbeOptions {
  readonly env?: Record<string, string | undefined>;
  /** When true, also verify live signed-in accounts via CLI status commands (slower). */
  readonly verifyAuth?: boolean;
  readonly now?: number;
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
  const binaryPath = whichCommand("claude");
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

async function probeCodex(verifyAuth: boolean): Promise<HarnessProbeStatus> {
  const binaryPath = whichCommand("codex");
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

async function probeAgy(verifyAuth: boolean): Promise<HarnessProbeStatus> {
  const binaryPath = whichCommand("agy");
  if (!binaryPath) {
    return {
      harness: "agy",
      installed: false,
      binaryPath: null,
      available: false,
      quotaBand: "normal",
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
        quotaBand: "normal",
        reason: auth.status,
        capabilities: HEADLESS_CAPABILITIES.agy,
      };
    }
  }
  return {
    harness: "agy",
    installed: true,
    binaryPath,
    available: true,
    quotaBand: "normal",
    reason: "ready",
    capabilities: HEADLESS_CAPABILITIES.agy,
  };
}

/** Discover installed CLIs (claude, codex, agy), current host, and live quota/verdict health. */
export async function probeSwarmEnvironment(
  options: SwarmProbeOptions = {},
): Promise<SwarmEnvironment> {
  const env = options.env ?? process.env;
  const verifyAuth = options.verifyAuth ?? false;
  const now = options.now ?? Date.now();
  const [claude, codex, agy] = await Promise.all([
    probeClaude(env, verifyAuth, now),
    probeCodex(verifyAuth),
    probeAgy(verifyAuth),
  ]);
  return {
    currentHost: detectCurrentHost(env),
    detectedAt: new Date(now).toISOString(),
    harnesses: { claude, codex, agy },
  };
}
