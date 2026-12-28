// Opt-in, cross-host Stop verification gate (Claude Code + Codex).
//
// Design invariants:
// - Strictly operator opt-in: does nothing (zero subprocesses, zero repo reads,
//   <5ms) unless ENGINE_STOP_GATE=1 or ENGINE_STOP_GATE_CMD is set in the
//   operator environment. A repository's `.engine/policy.{json,yaml,yml}` can
//   NEVER self-authorize executing commands on Stop without explicit operator
//   opt-in outside the repo; when ENGINE_STOP_GATE=1 is set, the repo policy
//   supplies `stopGate.command` / `maxTries` / `timeoutSec` (or opts out via
//   `stopGate.enabled: false`).
// - Dirty-worktree guard: clean `git status --porcelain` exits 0 silently so a
//   red `main` branch never hijacks read-only or unrelated sessions.
// - No shell execution: ENGINE_STOP_GATE_CMD is tokenized without `/bin/sh -c`
//   and rejects shell metacharacters; policy commands pass argv arrays directly.
// - Bounded timeout: check commands are clamped to <= 270s so the hook always
//   keeps >= 30s cleanup/accounting headroom inside the 300s host Stop timeout.
// - Private temp state & redaction: retry counters and `.failed.json` markers
//   live under `os.tmpdir()` with 0o700 dirs and 0o600 files (never inside the
//   repo), and secrets are redacted from command args and output before writing
//   or truncating.
// - Cross-host protocol:
//   * Green / skip / exhausted -> exit 0 with ZERO stdout and ZERO stderr
//     (Codex rejects plain stdout on Stop hooks).
//   * Red within `maxTries` -> concise message + output tail on stderr and exit 2
//     (both Claude Code and Codex treat exit 2 + stderr on Stop as "keep working").
// - `stop_hook_active`: Claude Code sets `stop_hook_active: true` on the very
//   second stop attempt after a Stop hook blocks. We intentionally do NOT skip
//   on `stop_hook_active === true`; instead the persisted per-session `maxTries`
//   counter (default 3) under `os.tmpdir()` bounds retries cleanly and writes a
//   `.failed.json` marker once exceeded.

import { chmodSync, existsSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { StopGatePolicy } from "../schemas/undo-policy.ts";
import { isPlainObject } from "./merge-keyed.ts";
import {
  collectText,
  settlesWithin,
  stopTimedOutProvider,
  stripSensitiveEnv,
} from "./process-tree.ts";
import { redactSecrets } from "./redact.ts";

export const DEFAULT_STOP_GATE_MAX_TRIES = 3;
export const DEFAULT_STOP_GATE_TIMEOUT_SEC = 240;
/** Must stay <= 270s to keep >= 30s headroom inside the 300s Stop hook timeout. */
export const MAX_STOP_GATE_TIMEOUT_SEC = 270;
export const STOP_GATE_OUTPUT_TAIL_CHARS = 1500;

const GIT_CHECK_TIMEOUT_MS = 10_000;
const POLICY_CANDIDATES = [
  join(".engine", "policy.json"),
  join(".engine", "policy.yaml"),
  join(".engine", "policy.yml"),
] as const;

const GIT_ENV_KEYS_TO_STRIP = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

const GENERIC_KEY_ASSIGNMENT_RE =
  /\b([A-Z0-9_]+_KEY)=(?:"(?:[^"\\]|\\[\s\S])*(?:"|$)|'[^']*(?:'|$)|\\[\s\S]|[^\s&"';|\\])+/gi;

export interface StopGateHookPayload extends Record<string, unknown> {
  session_id?: string;
  cwd?: string;
  transcript_path?: string;
  stop_hook_active?: boolean;
  last_assistant_message?: string;
  hook_event_name?: string;
}

export interface StopGateFailureMarker {
  readonly repo: string;
  readonly session: string;
  readonly tries: number;
  readonly maxTries: number;
  readonly exitCode: number;
  readonly timedOut: boolean;
  readonly command: readonly string[];
  readonly tail: string;
  readonly timestamp: string;
}

export interface EvaluateStopGateOptions {
  readonly payload?: Partial<StopGateHookPayload>;
  readonly cwd?: string;
  readonly env?: Record<string, string | undefined>;
  readonly tmpDir?: string;
}

export type StopGateOutcome =
  | {
      readonly action: "skip";
      readonly reason:
        "disabled" | "not-a-git-repo" | "clean-worktree" | "no-command" | "invalid-command";
    }
  | {
      readonly action: "pass";
      readonly repoRoot: string;
      readonly session: string;
      readonly command: readonly string[];
    }
  | {
      readonly action: "block";
      readonly repoRoot: string;
      readonly session: string;
      readonly command: readonly string[];
      readonly tries: number;
      readonly maxTries: number;
      readonly exitCode: number;
      readonly timedOut: boolean;
      readonly stderr: string;
    }
  | {
      readonly action: "exhausted";
      readonly repoRoot: string;
      readonly session: string;
      readonly command: readonly string[];
      readonly tries: number;
      readonly maxTries: number;
      readonly exitCode: number;
      readonly timedOut: boolean;
      readonly markerPath: string;
    };

type EnabledStopGatePolicy = Extract<StopGatePolicy, { enabled: true }>;

type PolicyStopGateLookup =
  | { readonly kind: "absent" }
  | { readonly kind: "disabled" }
  | { readonly kind: "invalid" }
  | { readonly kind: "enabled"; readonly gate: EnabledStopGatePolicy };

/** Redact secrets (reusing `src/lib/redact.ts` plus generic `*_KEY=...` assignments). */
export function redactStopGateText(text: string): string {
  return redactSecrets(text).replace(GENERIC_KEY_ASSIGNMENT_RE, "$1=[redacted]");
}

/**
 * Parse a command string into argv tokens without invoking a shell.
 * Supports single quotes, double quotes (with `\"`, `\\`, `\$`, `` \` ``),
 * and backslash escapes outside quotes. Rejects shell control operators,
 * redirections, command substitutions, newlines, NUL bytes, and unclosed quotes.
 */
export function parseCommandArgv(raw: string): string[] | null {
  if (typeof raw !== "string") return null;
  if (/[\0\r\n]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i] as string;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "`") return null;
      if (ch === "$" && trimmed[i + 1] === "(") return null;
      if (ch === "\\") {
        const next = trimmed[i + 1];
        if (next === undefined) return null;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i++;
        } else {
          current += ch;
        }
        continue;
      }
      current += ch;
      continue;
    }

    // Outside quotes: reject shell control/redirection/substitution metacharacters.
    if (ch === ";" || ch === "|" || ch === "&" || ch === "<" || ch === ">" || ch === "`") {
      return null;
    }
    if (ch === "$" && trimmed[i + 1] === "(") {
      return null;
    }

    if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === "\\") {
      const next = trimmed[i + 1];
      if (next === undefined) return null;
      current += next;
      inToken = true;
      i++;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  if (tokens.length === 0 || (tokens[0]?.trim().length ?? 0) === 0) return null;
  return tokens;
}

/** Sanitize a session ID into a safe, path-traversal-proof filename stem. */
export function sanitizeSessionId(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "default";
  const cleaned = trimmed.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+/, "");
  if (cleaned === trimmed && cleaned.length > 0 && cleaned.length <= 64) return cleaned;
  const hash = new Bun.CryptoHasher("sha256").update(trimmed).digest("hex").slice(0, 12);
  const stem = cleaned.slice(0, 48) || "session";
  return `${stem}-${hash}`;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function stopGateStateRoot(tmpBase: string = tmpdir()): string {
  return join(tmpBase, "engine-stop-gate");
}

/** Compute the per-repo state directory under os.tmpdir() (never inside the repo). */
export function stopGateStateDir(repoRoot: string, tmpBase: string = tmpdir()): string {
  const canonical = canonicalPath(repoRoot);
  const repoHash = new Bun.CryptoHasher("sha256").update(canonical).digest("hex");
  return join(stopGateStateRoot(tmpBase), repoHash);
}

async function readRepoPolicyStopGate(repoRoot: string): Promise<PolicyStopGateLookup> {
  const matches = POLICY_CANDIDATES.map((rel) => join(repoRoot, rel)).filter((candidate) =>
    existsSync(candidate),
  );
  if (matches.length === 0) return { kind: "absent" };
  if (matches.length > 1) return { kind: "invalid" };
  const policyPath = matches[0];
  if (!policyPath) return { kind: "absent" };

  let text: string;
  try {
    text = await readFile(policyPath, "utf8");
  } catch {
    return { kind: "invalid" };
  }
  let raw: unknown;
  try {
    raw = policyPath.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text);
  } catch {
    return { kind: "invalid" };
  }
  const { UndoPolicySchema } = await import("../schemas/undo-policy.ts");
  const parsed = UndoPolicySchema.safeParse(raw);
  if (!parsed.success) return { kind: "invalid" };
  const gate = parsed.data.stopGate;
  if (!gate) return { kind: "absent" };
  if (!gate.enabled) return { kind: "disabled" };
  return { kind: "enabled", gate };
}

function cleanGitEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = stripSensitiveEnv(env);
  for (const key of GIT_ENV_KEYS_TO_STRIP) {
    delete out[key];
  }
  return out;
}

async function runGitQuick(
  cwd: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
): Promise<{ exitCode: number; stdout: string }> {
  try {
    const proc = Bun.spawn(["git", "-C", cwd, ...args], {
      env: cleanGitEnv(env),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: GIT_CHECK_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { exitCode, stdout };
  } catch {
    return { exitCode: 1, stdout: "" };
  }
}

async function fallbackCommandFromPackageJson(repoRoot: string): Promise<string[] | null> {
  const pkgPath = join(repoRoot, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const raw: unknown = JSON.parse(await readFile(pkgPath, "utf8"));
    if (!isPlainObject(raw) || !isPlainObject(raw.scripts)) return null;
    if (typeof raw.scripts.proof === "string" && raw.scripts.proof.trim().length > 0) {
      return ["bun", "run", "proof", "--quick"];
    }
    if (typeof raw.scripts.test === "string" && raw.scripts.test.trim().length > 0) {
      return ["bun", "run", "test"];
    }
    return null;
  } catch {
    return null;
  }
}

function executableExists(
  bin: string,
  cwd: string,
  env: Record<string, string | undefined>,
): boolean {
  if (!bin || bin.trim().length === 0) return false;
  if (bin.includes("/") || bin.includes("\\")) {
    const target = isAbsolute(bin) ? bin : resolve(cwd, bin);
    return existsSync(target);
  }
  return Bun.which(bin, env.PATH ? { PATH: env.PATH } : undefined) !== null;
}

async function readTriesCount(triesPath: string): Promise<number> {
  try {
    const parsed: unknown = JSON.parse(await readFile(triesPath, "utf8"));
    if (
      isPlainObject(parsed) &&
      typeof parsed.tries === "number" &&
      Number.isInteger(parsed.tries) &&
      parsed.tries >= 0
    ) {
      return parsed.tries;
    }
    return 0;
  } catch {
    return 0;
  }
}

let atomicCounter = 0;

async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(dirPath, 0o700);
  }
}

async function writePrivateJsonAtomic(
  filePath: string,
  data: unknown,
  stateRoot: string,
): Promise<void> {
  await ensurePrivateDir(stateRoot);
  const dir = dirname(filePath);
  if (dir !== stateRoot) await ensurePrivateDir(dir);
  const tmp = join(dir, `.${process.pid}-${Date.now()}-${++atomicCounter}.tmp`);
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(tmp, 0o600);
  }
  await rename(tmp, filePath);
}

interface CommandRunResult {
  readonly spawned: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

async function runCheckCommand(
  argv: readonly string[],
  cwd: string,
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<CommandRunResult> {
  const childEnv = stripSensitiveEnv(env);
  // Prevent nested tools or tests started by the check from recursively triggering the stop gate.
  delete childEnv.ENGINE_STOP_GATE;
  delete childEnv.ENGINE_STOP_GATE_CMD;

  const startedAt = Date.now();
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn([...argv], {
      cwd,
      env: childEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    return { spawned: false, exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }

  const stdoutPipe = collectText(proc.stdout);
  const stderrPipe = collectText(proc.stderr);
  const finished = Promise.all([proc.exited, stdoutPipe.done, stderrPipe.done]);

  if (await settlesWithin(finished, timeoutMs)) {
    await finished;
    return {
      spawned: true,
      exitCode: await proc.exited,
      stdout: stdoutPipe.text(),
      stderr: stderrPipe.text(),
      timedOut: false,
    };
  }

  const timedOut = proc.exitCode === null && proc.signalCode === null;
  await stopTimedOutProvider(proc, finished, startedAt);
  stdoutPipe.cancel();
  stderrPipe.cancel();
  return {
    spawned: true,
    exitCode: timedOut ? 124 : (proc.exitCode ?? 1),
    stdout: stdoutPipe.text(),
    stderr: stderrPipe.text(),
    timedOut,
  };
}

function resolveSessionId(
  payload: Partial<StopGateHookPayload>,
  env: Record<string, string | undefined>,
): string {
  const raw =
    (typeof payload.session_id === "string" && payload.session_id.trim()) ||
    env.CLAUDE_SESSION_ID ||
    env.CLAUDE_CODE_SESSION_ID ||
    env.CODEX_THREAD_ID ||
    env.SESSION_ID ||
    "default";
  return sanitizeSessionId(raw);
}

/**
 * Evaluate the opt-in Stop verification gate.
 *
 * Security boundary: requires operator opt-in outside the repo via
 * `ENGINE_STOP_GATE=1` or `ENGINE_STOP_GATE_CMD`. A repo's `.engine/policy.json`
 * can configure or opt out of the check once the operator opts in, but can never
 * self-authorize command execution on Stop.
 *
 * Note on `payload.stop_hook_active`: Claude Code sets `stop_hook_active: true`
 * on the second Stop attempt immediately after a Stop hook blocks. Skipping on
 * `stop_hook_active === true` would cap retries at 1 instead of `maxTries` (3).
 * Retries are bounded strictly by the per-session counter under `os.tmpdir()`.
 */
export async function evaluateStopGate(
  options: EvaluateStopGateOptions = {},
): Promise<StopGateOutcome> {
  const payload = options.payload ?? {};
  const env = options.env ?? process.env;
  const cwd =
    options.cwd ??
    (typeof payload.cwd === "string" && payload.cwd.trim().length > 0
      ? payload.cwd.trim()
      : process.cwd());

  const envGateEnabled = env.ENGINE_STOP_GATE === "1";
  const envCmdRaw = (env.ENGINE_STOP_GATE_CMD ?? "").trim();

  // Mandatory operator activation switch: without ENGINE_STOP_GATE=1 or
  // ENGINE_STOP_GATE_CMD, exit silently with zero subprocesses and zero repo reads.
  if (!envGateEnabled && envCmdRaw.length === 0) {
    return { action: "skip", reason: "disabled" };
  }

  // Resolve git repository root and guard against hijacking clean worktrees on a red main.
  const top = await runGitQuick(cwd, ["rev-parse", "--show-toplevel"], env);
  if (top.exitCode !== 0 || top.stdout.trim().length === 0) {
    return { action: "skip", reason: "not-a-git-repo" };
  }
  const repoRoot = canonicalPath(top.stdout.trim());

  const status = await runGitQuick(repoRoot, ["status", "--porcelain", "-uall"], env);
  if (status.exitCode !== 0) {
    return { action: "skip", reason: "not-a-git-repo" };
  }
  if (status.stdout.trim().length === 0) {
    return { action: "skip", reason: "clean-worktree" };
  }

  const policyLookup = await readRepoPolicyStopGate(repoRoot);
  const enabledPolicy = policyLookup.kind === "enabled" ? policyLookup.gate : null;

  // Resolve check command argv (no shell execution).
  let command: string[] | null = null;
  if (envCmdRaw.length > 0) {
    command = parseCommandArgv(envCmdRaw);
    if (!command) return { action: "skip", reason: "invalid-command" };
  } else if (policyLookup.kind === "disabled") {
    // Respect repo opt-out when operator enabled ENGINE_STOP_GATE=1 without an explicit command.
    return { action: "skip", reason: "disabled" };
  } else if (policyLookup.kind === "invalid") {
    return { action: "skip", reason: "invalid-command" };
  } else if (enabledPolicy) {
    command = [...enabledPolicy.command];
  } else {
    command = await fallbackCommandFromPackageJson(repoRoot);
  }

  if (!command || command.length === 0) {
    return { action: "skip", reason: "no-command" };
  }
  const bin = command[0];
  if (!bin || !executableExists(bin, repoRoot, env)) {
    return { action: "skip", reason: "invalid-command" };
  }

  const maxTries = enabledPolicy?.maxTries ?? DEFAULT_STOP_GATE_MAX_TRIES;
  const rawTimeoutSec = enabledPolicy?.timeoutSec ?? DEFAULT_STOP_GATE_TIMEOUT_SEC;
  const timeoutSec = Math.min(Math.max(1, Math.trunc(rawTimeoutSec)), MAX_STOP_GATE_TIMEOUT_SEC);

  const session = resolveSessionId(payload, env);
  const tmpBase = options.tmpDir ?? tmpdir();
  const stateRoot = stopGateStateRoot(tmpBase);
  const stateDir = stopGateStateDir(repoRoot, tmpBase);
  const triesPath = join(stateDir, `${session}.tries.json`);
  const failedPath = join(stateDir, `${session}.failed.json`);
  const redactedCommand = command.map(redactStopGateText);

  const run = await runCheckCommand(command, repoRoot, env, timeoutSec * 1000);
  if (!run.spawned) {
    return { action: "skip", reason: "invalid-command" };
  }

  if (run.exitCode === 0 && !run.timedOut) {
    await rm(triesPath, { force: true }).catch(() => {});
    await rm(failedPath, { force: true }).catch(() => {});
    return {
      action: "pass",
      repoRoot,
      session,
      command: redactedCommand,
    };
  }

  const prevTries = await readTriesCount(triesPath);
  const tries = prevTries + 1;
  const now = new Date().toISOString();
  await writePrivateJsonAtomic(triesPath, { tries, updatedAt: now }, stateRoot);

  const combined = [run.stdout.trim(), run.stderr.trim()].filter(Boolean).join("\n");
  const withTimeout = run.timedOut
    ? [combined, `[stop-gate] command timed out after ${timeoutSec}s`].filter(Boolean).join("\n")
    : combined;
  // Redact secrets BEFORE slicing so no partial credential survives truncation.
  const tail = redactStopGateText(withTimeout).slice(-STOP_GATE_OUTPUT_TAIL_CHARS);

  if (tries <= maxTries) {
    const header = `Stop gate failed (${tries}/${maxTries}). Fix the code, not the tests.`;
    const stderr = tail ? `${header}\n\n${tail}\n` : `${header}\n`;
    return {
      action: "block",
      repoRoot,
      session,
      command: redactedCommand,
      tries,
      maxTries,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      stderr,
    };
  }

  const marker: StopGateFailureMarker = {
    repo: repoRoot,
    session,
    tries,
    maxTries,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    command: redactedCommand,
    tail,
    timestamp: now,
  };
  await writePrivateJsonAtomic(failedPath, marker, stateRoot);
  return {
    action: "exhausted",
    repoRoot,
    session,
    command: redactedCommand,
    tries,
    maxTries,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    markerPath: failedPath,
  };
}
