import { existsSync } from "node:fs";
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CLAUDE_BRIDGE_ALLOWED_TOOLS, CLAUDE_BRIDGE_TOOLS } from "./claude-bridge.ts";
import { sanitizeOutput } from "./codex.ts";
import { createCowWorktree } from "./cow-worktree.ts";
import { isPlainObject } from "./merge-keyed.ts";
import { claudePath, isoNow, isWindows, mapConcurrent } from "./platform.ts";
import {
  collectText,
  measurementEnv,
  settlesWithin,
  stopTimedOutProvider,
} from "./process-tree.ts";
import { z } from "./schema.ts";
import {
  buildSwarmBoardProtocol,
  createSwarmBoardDir,
  initSwarmBoard,
  readSwarmBoard,
  summarizeSwarmBoard,
  SWARM_BOARD_FILENAME,
} from "./swarm-board.ts";
import {
  type AllowedProviders,
  DEFAULT_MODE_BY_ROLE,
  type LaneDecision,
  planSwarmBatch,
  type SwarmBatchSpec,
  type SwarmEnvironment,
  type SwarmHarness,
  type SwarmLaneSpec,
  type SwarmMode,
  type SwarmPlan,
} from "./swarm-routing.ts";
import {
  findPathOverlaps,
  isPathCovered,
  normalizeRepoPaths,
  type RepoContext,
  resolveRepoContext,
} from "./writer-scope.ts";

export const SWARM_DEPTH_ENV = "ENGINE_SWARM_DEPTH";
const SWARM_ROOT_MARKER_FILE = ".engine-swarm-root.json";
const DEFAULT_LANE_TIMEOUT_MS = 10 * 60_000;
const MAX_DIFF_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_UPSTREAM_OUTPUT_BYTES = 8 * 1024;
const MAX_UPSTREAM_DIFF_BYTES = 16 * 1024;
const MAX_VERIFY_OUTPUT_BYTES = 16 * 1024;
const VERIFY_TIMEOUT_MS = 2 * 60_000;
const MIN_VERIFY_RETRY_REMAINING_MS = 15_000;

const SwarmLaneMarkerStateSchema = z.strictObject({
  status: z.enum(["pending", "succeeded", "failed", "timed-out", "scope-violation"]),
  paths: z.array(z.string().min(1)).optional(),
  diffDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
type SwarmLaneMarkerState = z.infer<typeof SwarmLaneMarkerStateSchema>;

type SwarmBatchStatus = "running" | "succeeded" | "failed";

const SwarmRootMarkerSchema = z.strictObject({
  marker: z.literal("engine-swarm-v1"),
  runId: z.string().min(1),
  repoRoot: z.string().min(1),
  baseHead: z.string().min(1).optional(),
  batchStatus: z.enum(["running", "succeeded", "failed"]).optional(),
  boardFile: z.literal(SWARM_BOARD_FILENAME).optional(),
  lanes: z.array(z.string().min(1)),
  laneStates: z.record(z.string().min(1), SwarmLaneMarkerStateSchema).optional(),
});

export function currentSwarmDepth(env: Record<string, string | undefined> = process.env): number {
  const raw = env[SWARM_DEPTH_ENV];
  if (raw === undefined || raw.trim() === "") return 0;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 1;
}

export function swarmWorkerEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const nextDepth = currentSwarmDepth(base) + 1;
  return {
    ...measurementEnv(base),
    [SWARM_DEPTH_ENV]: String(nextDepth),
  };
}

export interface VerifyReceipt {
  readonly command: string;
  readonly exitCode: number;
  readonly passed: boolean;
  readonly output: string;
}

export type LaneExecutionResult =
  | {
      readonly status: "succeeded";
      readonly laneId: string;
      readonly role: SwarmLaneSpec["role"];
      readonly mode: SwarmMode;
      readonly harness: SwarmHarness;
      readonly model: string;
      readonly durationMs: number;
      readonly output: string;
      readonly worktreePath?: string;
      readonly changedFiles?: readonly string[];
      readonly outOfScopeFiles?: readonly string[];
      readonly headMoved?: boolean;
      readonly diff?: string;
      readonly verify?: VerifyReceipt;
      readonly verifyRetries?: number;
    }
  | {
      readonly status: "delegate-native";
      readonly laneId: string;
      readonly role: SwarmLaneSpec["role"];
      readonly mode: SwarmMode;
      readonly host: SwarmHarness;
      readonly nativeAgent: string;
      readonly model: string;
      readonly reason: string;
      readonly prompt: string;
    }
  | {
      readonly status: "failed" | "timed-out" | "scope-violation";
      readonly laneId: string;
      readonly role: SwarmLaneSpec["role"];
      readonly mode: SwarmMode;
      readonly harness: SwarmHarness;
      readonly model: string;
      readonly durationMs: number;
      readonly error: string;
      readonly output: string;
      readonly worktreePath?: string;
      readonly changedFiles?: readonly string[];
      readonly outOfScopeFiles?: readonly string[];
      readonly headMoved?: boolean;
      readonly diff?: string;
      readonly verify?: VerifyReceipt;
      readonly verifyRetries?: number;
    };

export type SwarmProgressEvent =
  | {
      readonly type: "wave-start";
      readonly waveIndex: number;
      readonly totalWaves: number;
      readonly lanes: readonly string[];
    }
  | {
      readonly type: "lane-start";
      readonly laneId: string;
      readonly role: SwarmLaneSpec["role"];
      readonly mode: SwarmMode;
      readonly harness: SwarmHarness;
      readonly model: string;
      readonly waveIndex: number;
    }
  | {
      readonly type: "lane-verify-retry";
      readonly laneId: string;
      readonly harness: SwarmHarness;
      readonly model: string;
      readonly command: string;
      readonly exitCode: number;
    }
  | {
      readonly type: "lane-done";
      readonly laneId: string;
      readonly status: LaneExecutionResult["status"];
      readonly harness?: SwarmHarness;
      readonly model: string;
      readonly durationMs?: number;
      readonly verifyPassed?: boolean;
      readonly verifyRetries?: number;
      readonly error?: string;
    };

export interface SwarmRunReceipt {
  readonly ok: boolean;
  readonly runId: string;
  readonly repoRoot: string;
  readonly worktreeRoot: string | null;
  readonly boardPath?: string;
  readonly boardEntryCount?: number;
  readonly boardInvalidLines?: number;
  readonly boardError?: string;
  readonly plan: SwarmPlan;
  readonly results: readonly LaneExecutionResult[];
  readonly error?: string;
}

export interface SwarmRunTelemetryLane {
  readonly id: string;
  readonly role: SwarmLaneSpec["role"];
  readonly mode: SwarmMode;
  readonly harness?: SwarmHarness;
  readonly model: string;
  readonly status: LaneExecutionResult["status"];
  readonly durationMs?: number;
  readonly verifyPassed?: boolean;
  readonly verifyRetries?: number;
  readonly outOfScopeCount?: number;
}

export interface SwarmRunTelemetryRecord {
  readonly ts: string;
  readonly runId: string;
  readonly ok: boolean;
  readonly repoRoot: string;
  readonly host: SwarmPlan["currentHost"];
  readonly waveCount: number;
  readonly boardEntryCount?: number;
  readonly boardInvalidLines?: number;
  readonly lanes: readonly SwarmRunTelemetryLane[];
}

export interface SwarmLandResult {
  readonly ok: true;
  readonly worktreeRoot: string;
  readonly landedLanes: readonly string[];
  readonly skippedCleanLanes: readonly string[];
  readonly filesApplied: readonly string[];
  readonly cleanedWorktrees: readonly string[];
}

export interface SwarmExecuteOptions {
  readonly repoRoot: string;
  readonly env?: Record<string, string | undefined>;
  readonly worktreeRoot?: string;
  /** Authoritative provider allowlist from CLI (`--allow-providers`).
   *  When omitted, routing stays confined to `swarmEnv.currentHost` (host-only). */
  readonly allowProviders?: AllowedProviders;
  readonly allowFallback?: boolean;
  /** Explicit authorization to execute manifest `verify` shell commands on the host. */
  readonly allowVerify?: boolean;
  /** Automatically retry a write lane once when its `verify` command fails (default true). */
  readonly allowVerifyRetry?: boolean;
  readonly cleanupCleanWorktrees?: boolean;
  /** Enable or disable the shared append-only claim/dead-end board for parallel read waves.
   *  When omitted, enabled automatically when a wave has >=2 read lanes. Never applied to write lanes. */
  readonly board?: boolean;
  /** Live lifecycle progress callback (fail-open). */
  readonly onProgress?: (event: SwarmProgressEvent) => void;
}

interface ProviderCallResult {
  readonly ok: boolean;
  readonly timedOut?: boolean;
  readonly output: string;
  readonly error?: string;
}

type WorktreeInspection =
  | {
      readonly ok: true;
      readonly changedFiles: readonly string[];
      readonly diff: string;
      readonly headMoved: boolean;
      readonly hasIgnoredFiles: boolean;
    }
  | { readonly ok: false; readonly error: string };

const TRUNCATION_SUFFIX = "\n...[truncated]";
const TRUNCATION_SUFFIX_BYTES = Buffer.byteLength(TRUNCATION_SUFFIX, "utf8");

/** Truncate to at most `maxBytes` UTF-8 bytes (including suffix) without splitting a code point. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  if (maxBytes <= TRUNCATION_SUFFIX_BYTES) {
    return TRUNCATION_SUFFIX.slice(0, maxBytes);
  }
  let end = maxBytes - TRUNCATION_SUFFIX_BYTES;
  // Walk back past UTF-8 continuation bytes (10xxxxxx) to land on a code-point boundary.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
    end--;
  }
  return `${bytes.subarray(0, end).toString("utf8")}${TRUNCATION_SUFFIX}`;
}

interface UpstreamLaneOutput {
  readonly laneId: string;
  readonly output: string;
  readonly changedFiles?: readonly string[];
  readonly diff?: string;
  readonly worktreePath?: string;
}

interface BoardPromptContext {
  readonly path?: string;
  readonly summary?: string;
}

function buildLanePrompt(
  lane: SwarmLaneSpec,
  mode: SwarmMode,
  upstreamOutputs: readonly UpstreamLaneOutput[] = [],
  boardContext?: BoardPromptContext,
): string {
  const lines = [
    `[Engine Swarm Lane: ${lane.id} | role=${lane.role} | mode=${mode}]`,
    mode === "write"
      ? "Rules: Work only inside the current worktree. Do NOT commit, push, stash, switch branches, or modify files outside your owned paths."
      : "Rules: Read-only lane. Do NOT modify files, run destructive commands, or commit.",
  ];
  if (lane.paths && lane.paths.length > 0) {
    lines.push(`Owned paths: ${lane.paths.join(", ")}`);
  }
  if (lane.verify) {
    lines.push(`Verification command (will also be re-run by the lead): ${lane.verify}`);
  }
  if (mode === "read" && boardContext) {
    if (boardContext.path) {
      lines.push("", buildSwarmBoardProtocol(boardContext.path, lane.id));
    }
    if (boardContext.summary) {
      lines.push("", boardContext.summary);
    }
  }
  if (upstreamOutputs.length > 0) {
    lines.push("", "[Upstream Lane Outputs]");
    for (const upstream of upstreamOutputs) {
      lines.push(`--- ${upstream.laneId} ---`);
      if (upstream.changedFiles && upstream.changedFiles.length > 0) {
        lines.push(`Changed files: ${upstream.changedFiles.join(", ")}`);
      }
      if (upstream.worktreePath) {
        lines.push(`Worktree path: ${upstream.worktreePath}`);
      }
      const excerpt = truncateUtf8(upstream.output, MAX_UPSTREAM_OUTPUT_BYTES);
      lines.push(excerpt || "(no output)");
      if (upstream.diff) {
        const diffTruncated = Buffer.byteLength(upstream.diff, "utf8") > MAX_UPSTREAM_DIFF_BYTES;
        if (diffTruncated) {
          lines.push(
            `Note: Upstream diff exceeded ${MAX_UPSTREAM_DIFF_BYTES} bytes and is truncated below; inspect the worktree above before claiming full diff coverage.`,
          );
        }
        lines.push("Diff:", truncateUtf8(upstream.diff, MAX_UPSTREAM_DIFF_BYTES));
      }
    }
  }
  lines.push("", lane.prompt);
  return lines.join("\n");
}

async function computeCanonicalWorktreeDiff(
  worktreePath: string,
  baseHead: string,
): Promise<{ ok: true; diff: string; digest: string } | { ok: false; error: string }> {
  const diffRes = await runGitIn(
    [
      "-c",
      "diff.noprefix=false",
      "-c",
      "diff.mnemonicPrefix=false",
      "diff",
      "--no-ext-diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--no-color",
      "--binary",
      baseHead,
    ],
    worktreePath,
  );
  if (diffRes.exitCode !== 0) {
    return { ok: false, error: `git diff failed: ${diffRes.stderr.trim()}` };
  }
  const digest = new Bun.CryptoHasher("sha256").update(diffRes.stdout).digest("hex");
  return { ok: true, diff: diffRes.stdout, digest };
}

async function runBoundedProcess(
  argv: string[],
  opts: {
    cwd: string;
    env: Record<string, string | undefined>;
    stdin?: string;
    timeoutMs: number;
  },
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  const startedAt = Date.now();
  const proc = Bun.spawn(argv, {
    cwd: opts.cwd,
    env: opts.env,
    stdin: opts.stdin !== undefined ? new Blob([opts.stdin]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdoutPipe = collectText(proc.stdout);
  const stderrPipe = collectText(proc.stderr);
  const finished = Promise.all([proc.exited, stdoutPipe.done, stderrPipe.done]);
  if (await settlesWithin(finished, opts.timeoutMs)) {
    await finished;
    return {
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
    exitCode: proc.exitCode ?? 1,
    stdout: stdoutPipe.text(),
    stderr: stderrPipe.text(),
    timedOut,
  };
}

function parseAgyStreamOutput(
  stdout: string,
): { ok: true; text: string } | { ok: false; error: string } {
  const lines = stdout
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return { ok: false, error: "agy produced no output." };
  try {
    const events: unknown[] = lines.map((line) => JSON.parse(line));
    const results = events.filter((e) => isPlainObject(e) && e.event === "result");
    const envelope = results.at(-1);
    if (isPlainObject(envelope) && isPlainObject(envelope.result)) {
      const { status, response, error } = envelope.result;
      if (status === "SUCCESS" && typeof response === "string") {
        return { ok: true, text: response };
      }
      return {
        ok: false,
        error: typeof error === "string" && error ? error : "agy did not complete the turn.",
      };
    }
  } catch {
    return { ok: false, error: "agy did not emit valid stream-json output." };
  }
  return { ok: false, error: "agy stream-json output contained no result event." };
}

async function invokeProviderCli(
  harness: SwarmHarness,
  model: string,
  mode: SwarmMode,
  prompt: string,
  cwd: string,
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<ProviderCallResult> {
  const workerEnv = swarmWorkerEnv(env);
  const bin = Bun.which(harness, workerEnv.PATH ? { PATH: workerEnv.PATH } : undefined);
  if (!bin) {
    return { ok: false, output: "", error: `${harness} binary not found on PATH.` };
  }

  if (harness === "codex") {
    const sandbox = mode === "write" ? "workspace-write" : "read-only";
    const res = await runBoundedProcess(
      [
        bin,
        "exec",
        "--sandbox",
        sandbox,
        "--model",
        model,
        "--skip-git-repo-check",
        "--ephemeral",
        "--",
        "-",
      ],
      { cwd, env: workerEnv, stdin: prompt, timeoutMs },
    );
    const out = truncateUtf8(sanitizeOutput(res.stdout.trim()), MAX_OUTPUT_BYTES);
    if (res.timedOut) {
      return {
        ok: false,
        timedOut: true,
        output: out,
        error: `codex timed out after ${Math.round(timeoutMs / 1000)}s.`,
      };
    }
    if (res.exitCode !== 0) {
      const err = sanitizeOutput(res.stderr.trim()).slice(0, 400);
      return {
        ok: false,
        output: out,
        error: `codex exited ${res.exitCode}${err ? `: ${err}` : ""}`,
      };
    }
    return { ok: true, output: out };
  }

  if (harness === "claude") {
    const argv =
      mode === "write"
        ? [
            bin,
            "-p",
            "--model",
            model,
            "--permission-mode",
            "acceptEdits",
            "--tools",
            "Read,Edit,Write,Glob,Grep,Bash",
            "--no-session-persistence",
            "--output-format",
            "text",
          ]
        : [
            bin,
            "-p",
            "--model",
            model,
            "--permission-mode",
            "dontAsk",
            "--tools",
            CLAUDE_BRIDGE_TOOLS.join(","),
            "--allowedTools",
            CLAUDE_BRIDGE_ALLOWED_TOOLS.join(","),
            "--no-session-persistence",
            "--output-format",
            "text",
          ];
    const res = await runBoundedProcess(argv, { cwd, env: workerEnv, stdin: prompt, timeoutMs });
    const out = truncateUtf8(sanitizeOutput(res.stdout.trim()), MAX_OUTPUT_BYTES);
    if (res.timedOut) {
      return {
        ok: false,
        timedOut: true,
        output: out,
        error: `claude timed out after ${Math.round(timeoutMs / 1000)}s.`,
      };
    }
    if (res.exitCode !== 0) {
      const err = sanitizeOutput(res.stderr.trim()).slice(0, 400);
      return {
        ok: false,
        output: out,
        error: `claude exited ${res.exitCode}${err ? `: ${err}` : ""}`,
      };
    }
    return { ok: true, output: out };
  }

  // harness === "agy"
  const settings =
    mode === "write"
      ? {
          agentMode: "auto",
          allowNonWorkspaceAccess: false,
        }
      : {
          agentMode: "",
          toolPermission: "strict",
          allowNonWorkspaceAccess: false,
          permissions: {
            deny: ["write_file(*)", "edit_file(*)", "command(*)", "unsandboxed(*)"],
          },
        };
  const timeoutMinutes = Math.max(1, Math.ceil(timeoutMs / 60_000));
  const stdin = `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
  const res = await runBoundedProcess(
    [
      bin,
      "--model",
      model,
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--settings",
      JSON.stringify(settings),
      "--print-timeout",
      `${timeoutMinutes}m`,
    ],
    { cwd, env: workerEnv, stdin, timeoutMs },
  );
  if (res.timedOut) {
    return {
      ok: false,
      timedOut: true,
      output: "",
      error: `agy timed out after ${Math.round(timeoutMs / 1000)}s.`,
    };
  }
  if (res.exitCode !== 0) {
    const err = sanitizeOutput(res.stderr.trim()).slice(0, 400);
    return { ok: false, output: "", error: `agy exited ${res.exitCode}${err ? `: ${err}` : ""}` };
  }
  const parsed = parseAgyStreamOutput(res.stdout);
  if (!parsed.ok) {
    return { ok: false, output: "", error: parsed.error };
  }
  return { ok: true, output: truncateUtf8(sanitizeOutput(parsed.text.trim()), MAX_OUTPUT_BYTES) };
}

async function runGitIn(
  args: string[],
  cwd: string,
  stdin?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env = { ...process.env };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ]) {
    delete env[key];
  }
  const res = await runBoundedProcess(["git", ...args], { cwd, env, stdin, timeoutMs: 30_000 });
  return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
}

async function createLaneWorktree(
  repoRoot: string,
  worktreePath: string,
  baseHead: string,
  onRegistered?: () => Promise<void>,
): Promise<void> {
  let registered = false;
  const markRegistered = async () => {
    if (registered) return;
    registered = true;
    await onRegistered?.();
  };
  try {
    await createCowWorktree(
      repoRoot,
      worktreePath,
      ["--detach", worktreePath, baseHead],
      undefined,
      markRegistered,
    );
    return;
  } catch {
    if (existsSync(worktreePath)) {
      await runGitIn(["worktree", "remove", "--force", worktreePath], repoRoot).catch(() => {});
    }
    const res = await runGitIn(["worktree", "add", "--detach", worktreePath, baseHead], repoRoot);
    if (res.exitCode !== 0) {
      throw new Error(`Failed to create worktree ${worktreePath}: ${res.stderr.trim()}`);
    }
    await markRegistered();
  }
}

async function snapshotIgnoredEntries(worktreePath: string): Promise<ReadonlySet<string>> {
  const res = await runGitIn(
    ["status", "--porcelain", "--ignored=matching", "-z", "-uall"],
    worktreePath,
  );
  const ignored = new Set<string>();
  if (res.exitCode !== 0 || res.stdout.length === 0) return ignored;
  const tokens = res.stdout.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const path = entry.slice(3);
    if (xy === "!!" && path) {
      ignored.add(path);
    } else if (xy.includes("R") || xy.includes("C")) {
      i++;
    }
  }
  return ignored;
}

async function removeRegisteredWorktree(repoRoot: string, worktreePath: string): Promise<void> {
  const res = await runGitIn(["worktree", "remove", "--force", worktreePath], repoRoot);
  if (res.exitCode !== 0) {
    throw new Error(`git worktree remove failed for ${worktreePath}: ${res.stderr.trim()}`);
  }
}

async function listRegisteredWorktrees(repoRoot: string): Promise<Set<string>> {
  const res = await runGitIn(["worktree", "list", "--porcelain"], repoRoot);
  if (res.exitCode !== 0) {
    throw new Error(`git worktree list failed: ${res.stderr.trim()}`);
  }
  const paths = new Set<string>();
  for (const line of res.stdout.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const raw = line.slice("worktree ".length).trim();
    if (!raw) continue;
    try {
      paths.add(await realpath(raw));
    } catch {
      paths.add(resolve(raw));
    }
  }
  return paths;
}

async function inspectWorktreeChanges(
  worktreePath: string,
  baseHead: string,
  initialIgnored?: ReadonlySet<string>,
  opts?: { readonly includeDiff?: boolean },
): Promise<WorktreeInspection> {
  const [headRes, statusRes] = await Promise.all([
    runGitIn(["rev-parse", "HEAD"], worktreePath),
    runGitIn(["status", "--porcelain", "--ignored=matching", "-z", "-uall"], worktreePath),
  ]);
  if (headRes.exitCode !== 0) {
    return { ok: false, error: `git rev-parse HEAD failed: ${headRes.stderr.trim()}` };
  }
  const currentHead = headRes.stdout.trim();
  const headMoved = currentHead !== baseHead;

  if (statusRes.exitCode !== 0) {
    return { ok: false, error: `git status failed: ${statusRes.stderr.trim()}` };
  }

  const statusFiles: string[] = [];
  const untrackedFiles: string[] = [];
  let hasIgnoredFiles = false;
  if (statusRes.stdout.length > 0) {
    const tokens = statusRes.stdout.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const path = entry.slice(3);
      if (xy === "!!") {
        if (!initialIgnored?.has(path)) {
          hasIgnoredFiles = true;
        }
        continue;
      }
      if (path) {
        statusFiles.push(path);
        if (xy === "??") untrackedFiles.push(path);
      }
      if (xy.includes("R") || xy.includes("C")) {
        const orig = tokens[i + 1];
        if (orig) statusFiles.push(orig);
        i++;
      }
    }
  }

  if (untrackedFiles.length > 0) {
    const addRes = await runGitIn(["add", "-N", "--", ...untrackedFiles], worktreePath);
    if (addRes.exitCode !== 0) {
      return { ok: false, error: `git add -N failed: ${addRes.stderr.trim()}` };
    }
  }

  const namesRes = await runGitIn(
    ["diff", "--no-renames", "--name-only", "-z", baseHead],
    worktreePath,
  );
  if (namesRes.exitCode !== 0) {
    return { ok: false, error: `git diff --name-only failed: ${namesRes.stderr.trim()}` };
  }
  const diffFiles = namesRes.stdout.split("\0").filter(Boolean);
  const changedFiles = [...new Set([...statusFiles, ...diffFiles])].sort();

  if (changedFiles.length === 0 && !headMoved) {
    return { ok: true, changedFiles: [], diff: "", headMoved: false, hasIgnoredFiles };
  }

  if (opts?.includeDiff === false) {
    return { ok: true, changedFiles, diff: "", headMoved, hasIgnoredFiles };
  }

  const diffRes = await runGitIn(["diff", "--no-color", baseHead], worktreePath);
  if (diffRes.exitCode !== 0) {
    return { ok: false, error: `git diff failed: ${diffRes.stderr.trim()}` };
  }
  return {
    ok: true,
    changedFiles,
    diff: truncateUtf8(sanitizeOutput(diffRes.stdout), MAX_DIFF_BYTES),
    headMoved,
    hasIgnoredFiles,
  };
}

function findOutOfScopeFiles(
  allowedPaths: readonly string[] | undefined,
  changedFiles: readonly string[],
  repoContext: RepoContext,
): string[] {
  if (!allowedPaths || allowedPaths.length === 0 || changedFiles.length === 0) return [];
  const normalizedAllowed = normalizeRepoPaths(allowedPaths, repoContext);
  if (!normalizedAllowed.ok) return [...changedFiles];
  return changedFiles.filter(
    (file) => !isPathCovered(file, normalizedAllowed.paths, repoContext.ignoreCase),
  );
}

async function runVerifyCommand(
  command: string,
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<VerifyReceipt> {
  const argv = isWindows() ? ["cmd.exe", "/d", "/s", "/c", command] : ["/bin/sh", "-c", command];
  const res = await runBoundedProcess(argv, {
    cwd,
    env: swarmWorkerEnv(env),
    timeoutMs: VERIFY_TIMEOUT_MS,
  });
  const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n");
  return {
    command,
    exitCode: res.timedOut ? 124 : res.exitCode,
    passed: !res.timedOut && res.exitCode === 0,
    output: truncateUtf8(sanitizeOutput(combined), MAX_VERIFY_OUTPUT_BYTES),
  };
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx] as T);
    }
  });
  await Promise.all(runners);
  return results;
}

/** Execute a validated swarm batch in parallel across installed CLIs with
 *  isolated git worktrees and out-of-scope edit detection for write lanes. */
export async function executeSwarmBatch(
  batch: SwarmBatchSpec,
  swarmEnv: SwarmEnvironment,
  options: SwarmExecuteOptions,
): Promise<SwarmRunReceipt> {
  const env = options.env ?? process.env;
  const runId = `swarm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const repoContext: RepoContext = await resolveRepoContext(options.repoRoot);
  const plan = planSwarmBatch(batch, swarmEnv, repoContext, {
    allowProviders: options.allowProviders,
  });

  if (currentSwarmDepth(env) >= 1) {
    return {
      ok: false,
      runId,
      repoRoot: repoContext.worktreeRoot,
      worktreeRoot: null,
      plan,
      results: [],
      error: `Refusing nested cross-CLI swarm execution (${SWARM_DEPTH_ENV}=${env[SWARM_DEPTH_ENV]}).`,
    };
  }

  const verifyLanes = batch.lanes.filter((l) => Boolean(l.verify));
  if (verifyLanes.length > 0 && !options.allowVerify) {
    return {
      ok: false,
      runId,
      repoRoot: repoContext.worktreeRoot,
      worktreeRoot: null,
      plan,
      results: [],
      error: `Manifest declares host verify commands on lane(s) ${verifyLanes.map((l) => l.id).join(", ")}. Pass --allow-verify (allowVerify: true) to authorize host shell execution.`,
    };
  }

  if (!plan.ok) {
    const reasons = [
      ...plan.scopeErrors.map((e) => e.message),
      ...plan.dependencyErrors.map((e) => e.message),
      ...plan.decisions
        .filter((d): d is Extract<LaneDecision, { kind: "blocked" }> => d.kind === "blocked")
        .map((d) => `${d.laneId}: ${d.reason}`),
    ];
    return {
      ok: false,
      runId,
      repoRoot: repoContext.worktreeRoot,
      worktreeRoot: null,
      plan,
      results: [],
      error: reasons.join(" | "),
    };
  }

  const cliWriteLanes = plan.decisions.filter(
    (d): d is Extract<LaneDecision, { kind: "cli" }> => d.kind === "cli" && d.mode === "write",
  );
  if (cliWriteLanes.length > 0 && !repoContext.isGitRepo) {
    return {
      ok: false,
      runId,
      repoRoot: repoContext.worktreeRoot,
      worktreeRoot: null,
      plan,
      results: [],
      error: "Write lanes require a Git repository for isolated worktree execution.",
    };
  }

  const laneById = new Map(batch.lanes.map((lane) => [lane.id, lane]));
  const decisionById = new Map(plan.decisions.map((decision) => [decision.laneId, decision]));
  const parallelReadWaveIndices = new Set<number>();
  const readWaveIndices = new Set<number>();
  for (let w = 0; w < plan.waves.length; w++) {
    const wave = plan.waves[w] as readonly string[];
    let readCount = 0;
    for (const laneId of wave) {
      const lane = laneById.get(laneId);
      const mode = lane ? (lane.mode ?? DEFAULT_MODE_BY_ROLE[lane.role]) : "read";
      if (mode === "read") readCount++;
    }
    if (readCount >= 1) readWaveIndices.add(w);
    if (readCount >= 2) parallelReadWaveIndices.add(w);
  }
  const boardEnabled =
    options.board === false
      ? false
      : options.board === true
        ? readWaveIndices.size > 0
        : parallelReadWaveIndices.size > 0;

  let baseHead = "";
  let worktreeRoot: string | null = null;
  let markerRepoRoot = "";
  let markerBoardFile: typeof SWARM_BOARD_FILENAME | undefined;
  let batchStatus: SwarmBatchStatus = "running";
  const createdWorktreeLanes = new Set<string>();
  const laneStates = new Map<string, SwarmLaneMarkerState>();
  let markerWriteChain: Promise<void> = Promise.resolve();
  const persistMarker = (
    mutate: (lanes: Set<string>, states: Map<string, SwarmLaneMarkerState>) => void,
  ): Promise<void> => {
    if (!worktreeRoot) return Promise.resolve();
    const targetPath = join(worktreeRoot, SWARM_ROOT_MARKER_FILE);
    markerWriteChain = markerWriteChain.then(async () => {
      mutate(createdWorktreeLanes, laneStates);
      const marker = SwarmRootMarkerSchema.parse({
        marker: "engine-swarm-v1",
        runId,
        repoRoot: markerRepoRoot,
        baseHead,
        batchStatus,
        ...(markerBoardFile ? { boardFile: markerBoardFile } : {}),
        lanes: [...createdWorktreeLanes].sort(),
        laneStates: Object.fromEntries(
          [...laneStates.entries()].sort(([a], [b]) => a.localeCompare(b)),
        ),
      });
      await writeFile(targetPath, `${JSON.stringify(marker, null, 2)}\n`);
    });
    return markerWriteChain;
  };

  if (cliWriteLanes.length > 0) {
    const headRes = await runGitIn(["rev-parse", "HEAD"], repoContext.worktreeRoot);
    if (headRes.exitCode !== 0 || !headRes.stdout.trim()) {
      return {
        ok: false,
        runId,
        repoRoot: repoContext.worktreeRoot,
        worktreeRoot: null,
        plan,
        results: [],
        error: `Could not resolve repository HEAD before creating worktrees: ${headRes.stderr.trim()}`,
      };
    }
    baseHead = headRes.stdout.trim();
    markerRepoRoot = await realpath(repoContext.worktreeRoot);

    if (options.worktreeRoot) {
      const candidateRoot = resolve(options.worktreeRoot);
      if (existsSync(candidateRoot)) {
        const st = await lstat(candidateRoot);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          return {
            ok: false,
            runId,
            repoRoot: repoContext.worktreeRoot,
            worktreeRoot: null,
            plan,
            results: [],
            error: `Refusing worktreeRoot "${candidateRoot}": path must be an empty directory, not a symlink or file.`,
          };
        }
        const existing = await readdir(candidateRoot);
        if (existing.length > 0) {
          return {
            ok: false,
            runId,
            repoRoot: repoContext.worktreeRoot,
            worktreeRoot: null,
            plan,
            results: [],
            error: `Refusing non-empty worktreeRoot "${candidateRoot}": custom worktree root must be empty before spawning write lanes.`,
          };
        }
      } else {
        await mkdir(candidateRoot, { recursive: true });
      }
      worktreeRoot = candidateRoot;
    } else {
      worktreeRoot = await mkdtemp(join(tmpdir(), `engine-${runId}-`));
    }
    if (boardEnabled) {
      markerBoardFile = SWARM_BOARD_FILENAME;
    }
    const marker = SwarmRootMarkerSchema.parse({
      marker: "engine-swarm-v1",
      runId,
      repoRoot: markerRepoRoot,
      baseHead,
      batchStatus: "running",
      ...(markerBoardFile ? { boardFile: markerBoardFile } : {}),
      lanes: [],
      laneStates: {},
    });
    await writeFile(
      join(worktreeRoot, SWARM_ROOT_MARKER_FILE),
      `${JSON.stringify(marker, null, 2)}\n`,
      { flag: "wx" },
    );
  }

  let boardPath: string | null = null;
  if (boardEnabled) {
    if (worktreeRoot) {
      boardPath = await initSwarmBoard(join(worktreeRoot, SWARM_BOARD_FILENAME));
    } else {
      const boardDir = await createSwarmBoardDir(`engine-${runId}-board-`);
      boardPath = await initSwarmBoard(join(boardDir, SWARM_BOARD_FILENAME));
    }
  }
  const allowFallback = options.allowFallback ?? true;
  const allowVerifyRetry = options.allowVerifyRetry ?? true;
  const cleanupClean = options.cleanupCleanWorktrees ?? true;
  const emitProgress = (event: SwarmProgressEvent): void => {
    try {
      options.onProgress?.(event);
    } catch {
      // Progress callbacks are observational; never fail swarm execution.
    }
  };
  const emitLaneDone = (result: LaneExecutionResult): void => {
    if (result.status === "delegate-native") {
      emitProgress({
        type: "lane-done",
        laneId: result.laneId,
        status: result.status,
        model: result.model,
      });
      return;
    }
    emitProgress({
      type: "lane-done",
      laneId: result.laneId,
      status: result.status,
      harness: result.harness,
      model: result.model,
      durationMs: result.durationMs,
      ...(result.verify !== undefined ? { verifyPassed: result.verify.passed } : {}),
      ...(result.verifyRetries !== undefined ? { verifyRetries: result.verifyRetries } : {}),
      ...(result.status !== "succeeded" ? { error: result.error } : {}),
    });
  };

  const completedByLaneId = new Map<string, LaneExecutionResult>();

  const ancestorsByLaneId = new Map<string, Set<string>>();
  const collectAncestors = (laneId: string): Set<string> => {
    const cached = ancestorsByLaneId.get(laneId);
    if (cached) return cached;
    const set = new Set<string>();
    const lane = laneById.get(laneId);
    for (const depId of lane?.dependsOn ?? []) {
      set.add(depId);
      for (const grand of collectAncestors(depId)) {
        set.add(grand);
      }
    }
    ancestorsByLaneId.set(laneId, set);
    return set;
  };
  for (const lane of batch.lanes) {
    collectAncestors(lane.id);
  }
  const boardWriterLanes = new Set<string>();
  if (boardEnabled) {
    for (let w = 0; w < plan.waves.length; w++) {
      const wave = plan.waves[w] as readonly string[];
      if (options.board !== true && !parallelReadWaveIndices.has(w)) continue;
      for (const laneId of wave) {
        const lane = laneById.get(laneId);
        const mode = lane ? (lane.mode ?? DEFAULT_MODE_BY_ROLE[lane.role]) : "read";
        if (mode === "read") boardWriterLanes.add(laneId);
      }
    }
  }

  let boardReadError: string | undefined;
  const runLane = async (
    laneId: string,
    waveIndex: number,
    waveLanes: readonly string[],
  ): Promise<LaneExecutionResult> => {
    const decision = decisionById.get(laneId) as LaneDecision;
    const lane = laneById.get(laneId) as SwarmLaneSpec;
    const mode = lane.mode ?? DEFAULT_MODE_BY_ROLE[lane.role];

    const deps = [...new Set(lane.dependsOn ?? [])];
    const failedDeps = deps.filter((depId) => {
      const upstream = completedByLaneId.get(depId);
      return upstream?.status !== "succeeded";
    });
    if (failedDeps.length > 0) {
      return {
        status: "failed",
        laneId: decision.laneId,
        role: decision.role,
        mode,
        harness:
          decision.kind === "cli"
            ? decision.harness
            : decision.kind === "native-subagent"
              ? decision.host
              : "claude",
        model: decision.kind === "blocked" ? "" : decision.model,
        durationMs: 0,
        error: `Skipped because upstream dependency failed: ${failedDeps.join(", ")}`,
        output: "",
      } satisfies LaneExecutionResult;
    }

    const upstreamOutputs: UpstreamLaneOutput[] = [];
    for (const depId of deps) {
      const upstream = completedByLaneId.get(depId);
      if (upstream?.status !== "succeeded") continue;
      upstreamOutputs.push({
        laneId: depId,
        output: upstream.output,
        ...(upstream.changedFiles && upstream.changedFiles.length > 0
          ? { changedFiles: upstream.changedFiles }
          : {}),
        ...(upstream.diff ? { diff: upstream.diff } : {}),
        ...(upstream.worktreePath ? { worktreePath: upstream.worktreePath } : {}),
      });
    }

    const canWriteBoard =
      mode === "read" &&
      boardPath !== null &&
      (options.board === true || parallelReadWaveIndices.has(waveIndex));
    // Scope board summaries to transitive `dependsOn` board-writing ancestors plus same-wave
    // board-writing peers (so staggered lanes within a wave see prior peer claims while unrelated
    // review/security lanes stay isolated).
    // SHORTCUT: cooperative single JSONL board per batch.
    // ceiling: trusted repo read lanes (N<=6).
    // upgrade: ingest per-lane runner-owned files if adversarial lane isolation is needed.
    const allowedBoardLanes = new Set<string>();
    if (mode === "read" && boardPath !== null) {
      for (const ancestorId of ancestorsByLaneId.get(lane.id) ?? []) {
        if (boardWriterLanes.has(ancestorId)) {
          allowedBoardLanes.add(ancestorId);
        }
      }
      if (canWriteBoard) {
        for (const peerId of waveLanes) {
          if (peerId !== lane.id && boardWriterLanes.has(peerId)) {
            allowedBoardLanes.add(peerId);
          }
        }
      }
    }
    let laneBoardSummary = "";
    if (allowedBoardLanes.size > 0 && boardPath !== null) {
      try {
        const boardSnapshot = await readSwarmBoard(boardPath);
        if (boardSnapshot.entries.length > 0) {
          laneBoardSummary = summarizeSwarmBoard(boardSnapshot.entries, {
            allowedLanes: allowedBoardLanes,
          });
        }
      } catch (err) {
        boardReadError = err instanceof Error ? err.message : String(err);
      }
    }
    const boardContext: BoardPromptContext | undefined =
      mode === "read" && (canWriteBoard || laneBoardSummary.length > 0)
        ? {
            ...(canWriteBoard && boardPath ? { path: boardPath } : {}),
            ...(laneBoardSummary ? { summary: laneBoardSummary } : {}),
          }
        : undefined;
    const prompt = buildLanePrompt(lane, mode, upstreamOutputs, boardContext);

    if (decision.kind === "native-subagent") {
      return {
        status: "delegate-native",
        laneId: decision.laneId,
        role: decision.role,
        mode: decision.mode,
        host: decision.host,
        nativeAgent: decision.nativeAgent,
        model: decision.model,
        reason: decision.reason,
        prompt,
      } satisfies LaneExecutionResult;
    }

    if (decision.kind === "blocked") {
      return {
        status: "failed",
        laneId: decision.laneId,
        role: decision.role,
        mode: decision.mode,
        harness: "claude",
        model: "",
        durationMs: 0,
        error: decision.reason,
        output: "",
      } satisfies LaneExecutionResult;
    }

    const startedAt = Date.now();
    const timeoutMs = lane.timeoutMs ?? DEFAULT_LANE_TIMEOUT_MS;
    let worktreePath: string | undefined;
    let activeHarness = decision.harness;
    let activeModel = decision.model;
    let verifyRetries = 0;

    emitProgress({
      type: "lane-start",
      laneId: decision.laneId,
      role: decision.role,
      mode,
      harness: activeHarness,
      model: activeModel,
      waveIndex,
    });

    try {
      let cwd = repoContext.worktreeRoot;
      let initialIgnored: ReadonlySet<string> | undefined;
      if (mode === "write" && worktreeRoot) {
        const candidateWorktree = join(worktreeRoot, decision.laneId);
        await createLaneWorktree(
          repoContext.worktreeRoot,
          candidateWorktree,
          baseHead,
          async () => {
            worktreePath = candidateWorktree;
            await persistMarker((lanes, states) => {
              lanes.add(decision.laneId);
              states.set(decision.laneId, {
                status: "pending",
                ...(lane.paths && lane.paths.length > 0 ? { paths: [...lane.paths] } : {}),
              });
            });
          },
        );
        worktreePath = candidateWorktree;
        initialIgnored = await snapshotIgnoredEntries(worktreePath);
        cwd = worktreePath;
      }

      const attempts: Array<{ harness: SwarmHarness; model: string }> = [
        { harness: decision.harness, model: decision.model },
        ...(allowFallback && mode === "read" ? decision.fallbackChain : []),
      ];

      const deadline = startedAt + timeoutMs;
      let callResult: ProviderCallResult = { ok: false, output: "", error: "No attempt ran." };
      for (const attempt of attempts) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          callResult = {
            ok: false,
            timedOut: true,
            output: callResult.output,
            error: `Lane exceeded ${Math.round(timeoutMs / 1000)}s total timeout budget.`,
          };
          break;
        }
        activeHarness = attempt.harness;
        activeModel = attempt.model;
        callResult = await invokeProviderCli(
          attempt.harness,
          attempt.model,
          mode,
          prompt,
          cwd,
          env,
          remainingMs,
        );
        if (callResult.ok) break;
      }

      let changedFiles: readonly string[] | undefined;
      let outOfScopeFiles: readonly string[] | undefined;
      let headMoved = false;
      let hasIgnoredFiles = false;
      let diff: string | undefined;
      let verify: VerifyReceipt | undefined;

      if (worktreePath) {
        const preInspect = await inspectWorktreeChanges(worktreePath, baseHead, initialIgnored);
        if (!preInspect.ok) {
          return {
            status: "failed",
            laneId: decision.laneId,
            role: decision.role,
            mode,
            harness: activeHarness,
            model: activeModel,
            durationMs: Date.now() - startedAt,
            error: `Worktree inspection failed (worktree preserved): ${preInspect.error}`,
            output: callResult.output,
            worktreePath,
          } satisfies LaneExecutionResult;
        }
        changedFiles = preInspect.changedFiles;
        diff = preInspect.diff;
        headMoved = preInspect.headMoved;
        hasIgnoredFiles = preInspect.hasIgnoredFiles;
        outOfScopeFiles = findOutOfScopeFiles(lane.paths, changedFiles, repoContext);

        if (callResult.ok && outOfScopeFiles.length === 0 && lane.verify) {
          verify = await runVerifyCommand(lane.verify, worktreePath, env);
          // Re-inspect after verify so a verify script that edits files cannot bypass scope enforcement.
          const postInspect = await inspectWorktreeChanges(worktreePath, baseHead, initialIgnored);
          if (!postInspect.ok) {
            return {
              status: "failed",
              laneId: decision.laneId,
              role: decision.role,
              mode,
              harness: activeHarness,
              model: activeModel,
              durationMs: Date.now() - startedAt,
              error: `Post-verify worktree inspection failed (worktree preserved): ${postInspect.error}`,
              output: callResult.output,
              worktreePath,
              verify,
            } satisfies LaneExecutionResult;
          }
          changedFiles = postInspect.changedFiles;
          diff = postInspect.diff;
          headMoved = postInspect.headMoved;
          hasIgnoredFiles = postInspect.hasIgnoredFiles;
          outOfScopeFiles = findOutOfScopeFiles(lane.paths, changedFiles, repoContext);

          if (
            !verify.passed &&
            outOfScopeFiles.length === 0 &&
            allowVerifyRetry &&
            deadline - Date.now() > MIN_VERIFY_RETRY_REMAINING_MS
          ) {
            verifyRetries = 1;
            emitProgress({
              type: "lane-verify-retry",
              laneId: decision.laneId,
              harness: activeHarness,
              model: activeModel,
              command: verify.command,
              exitCode: verify.exitCode,
            });
            const retryPrompt = [
              prompt,
              "",
              "[Verification Failure — Retry 1/1]",
              `Command: ${verify.command}`,
              `Exit code: ${verify.exitCode}`,
              "Output:",
              verify.output || "(no output)",
              "",
              "Fix the verification failure without touching files outside your owned paths.",
            ].join("\n");
            callResult = await invokeProviderCli(
              activeHarness,
              activeModel,
              mode,
              retryPrompt,
              worktreePath,
              env,
              deadline - Date.now(),
            );

            const retryPreInspect = await inspectWorktreeChanges(
              worktreePath,
              baseHead,
              initialIgnored,
            );
            if (!retryPreInspect.ok) {
              return {
                status: "failed",
                laneId: decision.laneId,
                role: decision.role,
                mode,
                harness: activeHarness,
                model: activeModel,
                durationMs: Date.now() - startedAt,
                error: `Worktree inspection failed after verify retry (worktree preserved): ${retryPreInspect.error}`,
                output: callResult.output,
                worktreePath,
                verify,
                verifyRetries,
              } satisfies LaneExecutionResult;
            }
            changedFiles = retryPreInspect.changedFiles;
            diff = retryPreInspect.diff;
            headMoved = retryPreInspect.headMoved;
            hasIgnoredFiles = retryPreInspect.hasIgnoredFiles;
            outOfScopeFiles = findOutOfScopeFiles(lane.paths, changedFiles, repoContext);

            if (callResult.ok && outOfScopeFiles.length === 0) {
              verify = await runVerifyCommand(lane.verify, worktreePath, env);
              const retryPostInspect = await inspectWorktreeChanges(
                worktreePath,
                baseHead,
                initialIgnored,
              );
              if (!retryPostInspect.ok) {
                return {
                  status: "failed",
                  laneId: decision.laneId,
                  role: decision.role,
                  mode,
                  harness: activeHarness,
                  model: activeModel,
                  durationMs: Date.now() - startedAt,
                  error: `Post-verify worktree inspection failed after retry (worktree preserved): ${retryPostInspect.error}`,
                  output: callResult.output,
                  worktreePath,
                  verify,
                  verifyRetries,
                } satisfies LaneExecutionResult;
              }
              changedFiles = retryPostInspect.changedFiles;
              diff = retryPostInspect.diff;
              headMoved = retryPostInspect.headMoved;
              hasIgnoredFiles = retryPostInspect.hasIgnoredFiles;
              outOfScopeFiles = findOutOfScopeFiles(lane.paths, changedFiles, repoContext);
            }
          }
        }

        if (cleanupClean && changedFiles.length === 0 && !headMoved && !hasIgnoredFiles) {
          await removeRegisteredWorktree(repoContext.worktreeRoot, worktreePath);
          await persistMarker((lanes, states) => {
            lanes.delete(decision.laneId);
            states.delete(decision.laneId);
          });
          worktreePath = undefined;
        }
      }

      const durationMs = Date.now() - startedAt;

      if (outOfScopeFiles && outOfScopeFiles.length > 0) {
        return {
          status: "scope-violation",
          laneId: decision.laneId,
          role: decision.role,
          mode,
          harness: activeHarness,
          model: activeModel,
          durationMs,
          error: `Modified files outside declared scope: ${outOfScopeFiles.join(", ")}`,
          output: callResult.output,
          ...(worktreePath ? { worktreePath } : {}),
          changedFiles,
          outOfScopeFiles,
          ...(headMoved ? { headMoved } : {}),
          diff,
          ...(verify ? { verify } : {}),
          ...(verifyRetries > 0 ? { verifyRetries } : {}),
        } satisfies LaneExecutionResult;
      }

      if (!callResult.ok) {
        return {
          status: callResult.timedOut ? "timed-out" : "failed",
          laneId: decision.laneId,
          role: decision.role,
          mode,
          harness: activeHarness,
          model: activeModel,
          durationMs,
          error: callResult.error ?? "Provider invocation failed.",
          output: callResult.output,
          ...(worktreePath ? { worktreePath } : {}),
          ...(changedFiles ? { changedFiles } : {}),
          ...(headMoved ? { headMoved } : {}),
          ...(diff !== undefined ? { diff } : {}),
          ...(verify ? { verify } : {}),
          ...(verifyRetries > 0 ? { verifyRetries } : {}),
        } satisfies LaneExecutionResult;
      }

      if (verify && !verify.passed) {
        return {
          status: "failed",
          laneId: decision.laneId,
          role: decision.role,
          mode,
          harness: activeHarness,
          model: activeModel,
          durationMs,
          error: `Verification failed (exit ${verify.exitCode}): ${verify.command}`,
          output: callResult.output,
          ...(worktreePath ? { worktreePath } : {}),
          ...(changedFiles ? { changedFiles } : {}),
          ...(headMoved ? { headMoved } : {}),
          ...(diff !== undefined ? { diff } : {}),
          verify,
          ...(verifyRetries > 0 ? { verifyRetries } : {}),
        } satisfies LaneExecutionResult;
      }

      return {
        status: "succeeded",
        laneId: decision.laneId,
        role: decision.role,
        mode,
        harness: activeHarness,
        model: activeModel,
        durationMs,
        output: callResult.output,
        ...(worktreePath ? { worktreePath } : {}),
        ...(changedFiles ? { changedFiles } : {}),
        ...(outOfScopeFiles ? { outOfScopeFiles } : {}),
        ...(headMoved ? { headMoved } : {}),
        ...(diff !== undefined ? { diff } : {}),
        ...(verify ? { verify } : {}),
        ...(verifyRetries > 0 ? { verifyRetries } : {}),
      } satisfies LaneExecutionResult;
    } catch (err) {
      return {
        status: "failed",
        laneId: decision.laneId,
        role: decision.role,
        mode,
        harness: activeHarness,
        model: activeModel,
        durationMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
        output: "",
        ...(worktreePath ? { worktreePath } : {}),
        ...(verifyRetries > 0 ? { verifyRetries } : {}),
      } satisfies LaneExecutionResult;
    }
  };

  for (let waveIndex = 0; waveIndex < plan.waves.length; waveIndex++) {
    const wave = plan.waves[waveIndex] as readonly string[];
    emitProgress({
      type: "wave-start",
      waveIndex,
      totalWaves: plan.waves.length,
      lanes: wave,
    });
    const waveResults = await runWithConcurrency(wave, plan.maxConcurrency, async (laneId) => {
      const result = await runLane(laneId, waveIndex, wave);
      if (result.status !== "delegate-native") {
        let diffDigest: string | undefined;
        if (result.status === "succeeded" && result.worktreePath && baseHead) {
          const canonical = await computeCanonicalWorktreeDiff(result.worktreePath, baseHead);
          if (canonical.ok) {
            diffDigest = canonical.digest;
          }
        }
        const terminalStatus = result.status;
        await persistMarker((_lanes, states) => {
          const existing = states.get(result.laneId);
          states.set(result.laneId, {
            ...(existing ?? {}),
            status: terminalStatus,
            ...(diffDigest ? { diffDigest } : {}),
          });
        });
      }
      emitLaneDone(result);
      return result;
    });
    for (const res of waveResults) {
      completedByLaneId.set(res.laneId, res);
    }
  }

  const results: LaneExecutionResult[] = batch.lanes.map(
    (lane) => completedByLaneId.get(lane.id) as LaneExecutionResult,
  );
  const ok = results.every((r) => r.status === "succeeded" || r.status === "delegate-native");
  batchStatus = ok ? "succeeded" : "failed";
  await persistMarker(() => {});
  let boardEntryCount: number | undefined;
  let boardInvalidLines: number | undefined;
  let boardError = boardReadError;
  if (boardPath) {
    try {
      const finalBoard = await readSwarmBoard(boardPath);
      boardEntryCount = finalBoard.totalValidEntries;
      if (finalBoard.invalidLines > 0) {
        boardInvalidLines = finalBoard.invalidLines;
      }
      if (finalBoard.truncated && !boardError) {
        boardError = "Swarm board exceeded read byte ceiling and was truncated.";
      }
    } catch (err) {
      boardError = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    ok,
    runId,
    repoRoot: repoContext.worktreeRoot,
    worktreeRoot: worktreeRoot && existsSync(worktreeRoot) ? worktreeRoot : null,
    ...(boardPath ? { boardPath } : {}),
    ...(boardEntryCount !== undefined ? { boardEntryCount } : {}),
    ...(boardInvalidLines !== undefined ? { boardInvalidLines } : {}),
    ...(boardError ? { boardError } : {}),
    plan,
    results,
  };
}

/** Append one compact JSONL telemetry record for a completed swarm run. Fail-open on error. */
export async function appendSwarmRunTelemetry(
  receipt: SwarmRunReceipt,
  logPath: string = claudePath("logs", "swarm-runs.jsonl"),
): Promise<void> {
  try {
    const record: SwarmRunTelemetryRecord = {
      ts: isoNow(),
      runId: receipt.runId,
      ok: receipt.ok,
      repoRoot: receipt.repoRoot,
      host: receipt.plan.currentHost,
      waveCount: receipt.plan.waves.length,
      ...(receipt.boardEntryCount !== undefined
        ? { boardEntryCount: receipt.boardEntryCount }
        : {}),
      ...(receipt.boardInvalidLines !== undefined
        ? { boardInvalidLines: receipt.boardInvalidLines }
        : {}),
      lanes: receipt.results.map((r) => {
        if (r.status === "delegate-native") {
          return {
            id: r.laneId,
            role: r.role,
            mode: r.mode,
            model: r.model,
            status: r.status,
          };
        }
        return {
          id: r.laneId,
          role: r.role,
          mode: r.mode,
          harness: r.harness,
          model: r.model,
          status: r.status,
          durationMs: r.durationMs,
          ...(r.verify !== undefined ? { verifyPassed: r.verify.passed } : {}),
          ...(r.verifyRetries !== undefined ? { verifyRetries: r.verifyRetries } : {}),
          ...(r.outOfScopeFiles && r.outOfScopeFiles.length > 0
            ? { outOfScopeCount: r.outOfScopeFiles.length }
            : {}),
        };
      }),
    };
    await mkdir(dirname(logPath), { recursive: true });
    await appendFile(logPath, `${JSON.stringify(record)}\n`);
  } catch {
    // Telemetry is fail-open: never disturb swarm execution or CLI exit codes.
  }
}

interface ValidatedSwarmWorktreeRoot {
  readonly resolvedRoot: string;
  readonly resolvedRepo: string;
  readonly repoCtx: RepoContext;
  readonly markerPath: string;
  readonly boardPath: string | null;
  readonly marker: z.infer<typeof SwarmRootMarkerSchema>;
  readonly worktrees: ReadonlyArray<{
    readonly laneId: string;
    readonly wtPath: string;
    readonly resolvedWt: string;
  }>;
}

async function validateSwarmWorktreeRoot(
  repoRoot: string,
  worktreeRoot: string,
  action: "clean up" | "land",
): Promise<ValidatedSwarmWorktreeRoot> {
  const targetRoot = resolve(worktreeRoot);
  const rootStat = await lstat(targetRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(
      `Refusing to ${action} "${targetRoot}": worktree root must be a real directory, not a symlink.`,
    );
  }
  const resolvedRoot = await realpath(targetRoot);
  const repoCtx = await resolveRepoContext(resolve(repoRoot));
  const resolvedRepo = await realpath(repoCtx.worktreeRoot);
  const markerPath = join(resolvedRoot, SWARM_ROOT_MARKER_FILE);
  if (!existsSync(markerPath)) {
    throw new Error(
      `Refusing to ${action} "${resolvedRoot}": missing ${SWARM_ROOT_MARKER_FILE} ownership marker.`,
    );
  }
  const markerStat = await lstat(markerPath);
  if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
    throw new Error(
      `Refusing to ${action} "${resolvedRoot}": ${SWARM_ROOT_MARKER_FILE} must be a regular file.`,
    );
  }
  const marker = SwarmRootMarkerSchema.parse(JSON.parse(await readFile(markerPath, "utf8")));
  if (marker.repoRoot !== resolvedRepo) {
    throw new Error(
      `Refusing to ${action} "${resolvedRoot}": marker belongs to repository "${marker.repoRoot}", not "${resolvedRepo}".`,
    );
  }

  const allowedLanes = new Set(marker.lanes);
  const registered = await listRegisteredWorktrees(resolvedRepo);
  const entries = await readdir(resolvedRoot, { withFileTypes: true });

  const worktrees: Array<{ laneId: string; wtPath: string; resolvedWt: string }> = [];
  let boardPath: string | null = null;
  for (const entry of entries) {
    if (entry.name === SWARM_ROOT_MARKER_FILE) continue;
    if (entry.name === SWARM_BOARD_FILENAME && marker.boardFile === SWARM_BOARD_FILENAME) {
      if (entry.isSymbolicLink() || !entry.isFile()) {
        throw new Error(
          `Refusing to ${action} "${resolvedRoot}": ${SWARM_BOARD_FILENAME} must be a regular file.`,
        );
      }
      const candidateBoard = join(resolvedRoot, entry.name);
      const resolvedBoard = await realpath(candidateBoard);
      if (dirname(resolvedBoard) !== resolvedRoot || resolvedBoard !== candidateBoard) {
        throw new Error(
          `Refusing to ${action} "${candidateBoard}": resolved path "${resolvedBoard}" is outside "${resolvedRoot}".`,
        );
      }
      boardPath = resolvedBoard;
      continue;
    }
    if (!allowedLanes.has(entry.name)) {
      throw new Error(
        `Refusing to ${action} "${resolvedRoot}": unexpected entry present (${entry.name}).`,
      );
    }
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new Error(
        `Refusing to ${action} "${resolvedRoot}": lane entry "${entry.name}" must be a real directory, not a symlink or file.`,
      );
    }
    const wtPath = join(resolvedRoot, entry.name);
    const resolvedWt = await realpath(wtPath);
    if (dirname(resolvedWt) !== resolvedRoot || resolvedWt !== wtPath) {
      throw new Error(
        `Refusing to ${action} "${wtPath}": resolved path "${resolvedWt}" is outside "${resolvedRoot}".`,
      );
    }
    if (!registered.has(resolvedWt)) {
      throw new Error(
        `Refusing to ${action} "${resolvedWt}": directory is not a registered worktree of "${resolvedRepo}".`,
      );
    }
    worktrees.push({ laneId: entry.name, wtPath, resolvedWt });
  }
  worktrees.sort((a, b) => a.laneId.localeCompare(b.laneId));
  return { resolvedRoot, resolvedRepo, repoCtx, markerPath, boardPath, marker, worktrees };
}

/** Safely remove registered git worktrees created under a marker-owned swarm root. */
export async function cleanupSwarmWorktrees(
  repoRoot: string,
  worktreeRoot: string,
): Promise<{ removed: string[] }> {
  const { resolvedRoot, resolvedRepo, markerPath, boardPath, worktrees } =
    await validateSwarmWorktreeRoot(repoRoot, worktreeRoot, "clean up");

  const removed: string[] = [];
  for (const { wtPath, resolvedWt } of worktrees) {
    await removeRegisteredWorktree(resolvedRepo, resolvedWt);
    removed.push(wtPath);
  }

  if (boardPath) {
    await rm(boardPath);
  }
  await rm(markerPath);
  // Non-recursive rmdir fails if anything unexpected remained inside resolvedRoot.
  await rmdir(resolvedRoot);
  return { removed };
}

/** Atomically verify and apply disjoint diffs from a swarm worktree root onto `repoRoot`. */
export async function landSwarmWorktrees(
  repoRoot: string,
  worktreeRoot: string,
  opts?: { keepWorktrees?: boolean },
): Promise<SwarmLandResult> {
  const { resolvedRoot, resolvedRepo, repoCtx, marker, worktrees } =
    await validateSwarmWorktreeRoot(repoRoot, worktreeRoot, "land");

  if (!marker.baseHead) {
    throw new Error(
      `Refusing to land "${resolvedRoot}": ${SWARM_ROOT_MARKER_FILE} is missing baseHead.`,
    );
  }
  const baseHead = marker.baseHead;

  if (!marker.laneStates) {
    throw new Error(
      `Refusing to land "${resolvedRoot}": ${SWARM_ROOT_MARKER_FILE} is missing laneStates.`,
    );
  }
  const recordedStates = marker.laneStates;

  for (const [laneId, laneState] of Object.entries(recordedStates)) {
    if (laneState.status !== "succeeded") {
      throw new Error(
        `Refusing to land "${resolvedRoot}": lane "${laneId}" has status "${laneState.status}" (only succeeded lanes may be landed).`,
      );
    }
  }

  for (const { laneId } of worktrees) {
    const laneState = recordedStates[laneId];
    if (laneState?.status !== "succeeded") {
      throw new Error(
        `Refusing to land "${resolvedRoot}": lane "${laneId}" has status "${laneState?.status ?? "missing"}" (only succeeded lanes may be landed).`,
      );
    }
  }

  if (marker.batchStatus !== "succeeded") {
    throw new Error(
      `Refusing to land "${resolvedRoot}": swarm batch status is "${marker.batchStatus ?? "missing"}" (only finalized succeeded batches may be landed).`,
    );
  }

  const [headRes, repoStatus] = await Promise.all([
    runGitIn(["rev-parse", "HEAD"], resolvedRepo),
    runGitIn(["status", "--porcelain", "-uall"], resolvedRepo),
  ]);
  if (headRes.exitCode !== 0 || !headRes.stdout.trim()) {
    throw new Error(`git rev-parse HEAD failed in "${resolvedRepo}": ${headRes.stderr.trim()}`);
  }
  const currentRepoHead = headRes.stdout.trim();
  if (currentRepoHead !== baseHead) {
    throw new Error(
      `Refusing to land "${resolvedRoot}": repository HEAD (${currentRepoHead}) does not match swarm baseHead (${baseHead}).`,
    );
  }

  if (repoStatus.exitCode !== 0) {
    throw new Error(`git status failed in "${resolvedRepo}": ${repoStatus.stderr.trim()}`);
  }
  if (repoStatus.stdout.trim().length > 0) {
    throw new Error(
      `Refusing to land "${resolvedRoot}": repository "${resolvedRepo}" has uncommitted changes. Commit or stash local work before landing.`,
    );
  }

  type LaneLandPrep =
    | { readonly kind: "error"; readonly message: string }
    | { readonly kind: "clean"; readonly laneId: string }
    | {
        readonly kind: "patch";
        readonly laneId: string;
        readonly changedFiles: readonly string[];
        readonly diff: string;
      };

  const LAND_INSPECT_CONCURRENCY = 8;
  const preps = await mapConcurrent(
    worktrees,
    LAND_INSPECT_CONCURRENCY,
    async ({ laneId, resolvedWt }): Promise<LaneLandPrep> => {
      const laneState = recordedStates[laneId];
      const inspection = await inspectWorktreeChanges(resolvedWt, baseHead, undefined, {
        includeDiff: false,
      });
      if (!inspection.ok) {
        return {
          kind: "error",
          message: `Failed to inspect worktree for lane "${laneId}": ${inspection.error}`,
        };
      }
      if (inspection.headMoved) {
        return {
          kind: "error",
          message: `Refusing to land lane "${laneId}": worktree HEAD moved from ${baseHead} (unexpected commit in worktree).`,
        };
      }
      if (inspection.changedFiles.length === 0) {
        return { kind: "clean", laneId };
      }

      const outOfScope = findOutOfScopeFiles(laneState?.paths, inspection.changedFiles, repoCtx);
      if (outOfScope.length > 0) {
        return {
          kind: "error",
          message: `Refusing to land lane "${laneId}": modified files outside declared scope (${outOfScope.join(", ")}).`,
        };
      }

      const canonical = await computeCanonicalWorktreeDiff(resolvedWt, baseHead);
      if (!canonical.ok) {
        return {
          kind: "error",
          message: `git diff failed for lane "${laneId}": ${canonical.error}`,
        };
      }
      if (!laneState?.diffDigest) {
        return {
          kind: "error",
          message: `Refusing to land lane "${laneId}": missing verified diffDigest in ${SWARM_ROOT_MARKER_FILE}.`,
        };
      }
      if (canonical.digest !== laneState.diffDigest) {
        return {
          kind: "error",
          message: `Refusing to land lane "${laneId}": worktree diff changed after verification (expected ${laneState.diffDigest.slice(0, 12)}, got ${canonical.digest.slice(0, 12)}).`,
        };
      }
      if (canonical.diff.length === 0) {
        return { kind: "clean", laneId };
      }
      return {
        kind: "patch",
        laneId,
        changedFiles: inspection.changedFiles,
        diff: canonical.diff,
      };
    },
  );

  const skippedCleanLanes: string[] = [];
  const patches: Array<{
    readonly laneId: string;
    readonly changedFiles: readonly string[];
    readonly diff: string;
  }> = [];

  for (const prep of preps) {
    if (prep.kind === "error") {
      throw new Error(prep.message);
    }
    if (prep.kind === "clean") {
      skippedCleanLanes.push(prep.laneId);
      continue;
    }
    patches.push({
      laneId: prep.laneId,
      changedFiles: prep.changedFiles,
      diff: prep.diff,
    });
  }

  const conflicts: string[] = [];
  for (let i = 0; i < patches.length; i++) {
    const left = patches[i];
    if (!left) continue;
    for (let j = i + 1; j < patches.length; j++) {
      const right = patches[j];
      if (!right) continue;
      const overlaps = findPathOverlaps(left.changedFiles, right.changedFiles, repoCtx.ignoreCase);
      if (overlaps.length > 0) {
        conflicts.push(`${overlaps.join(", ")} (${left.laneId}, ${right.laneId})`);
      }
    }
  }
  if (conflicts.length > 0) {
    throw new Error(
      `Refusing to land "${resolvedRoot}": overlapping modified paths across lanes: ${conflicts.join("; ")}.`,
    );
  }

  const landedLanes: string[] = [];
  const allFilesApplied = new Set<string>();
  if (patches.length > 0) {
    const combinedPatch = patches
      .map((p) => (p.diff.endsWith("\n") ? p.diff : `${p.diff}\n`))
      .join("");
    const checkRes = await runGitIn(["apply", "--check", "-"], resolvedRepo, combinedPatch);
    if (checkRes.exitCode !== 0) {
      throw new Error(
        `Refusing to land "${resolvedRoot}": combined patch failed git apply --check: ${checkRes.stderr.trim()}`,
      );
    }

    const applyRes = await runGitIn(["apply", "-"], resolvedRepo, combinedPatch);
    if (applyRes.exitCode !== 0) {
      throw new Error(
        `Failed to apply combined patch onto "${resolvedRepo}": ${applyRes.stderr.trim()}`,
      );
    }
    for (const patch of patches) {
      landedLanes.push(patch.laneId);
      for (const file of patch.changedFiles) {
        allFilesApplied.add(file);
      }
    }
  }

  let cleanedWorktrees: string[] = [];
  if (!opts?.keepWorktrees) {
    const cleaned = await cleanupSwarmWorktrees(resolvedRepo, resolvedRoot);
    cleanedWorktrees = cleaned.removed;
  }

  return {
    ok: true,
    worktreeRoot: resolvedRoot,
    landedLanes,
    skippedCleanLanes,
    filesApplied: [...allFilesApplied].sort(),
    cleanedWorktrees,
  };
}
