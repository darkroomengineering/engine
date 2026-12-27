// Proof-of-work gate — the Amdahl-shrink move from the "Orchestration Tax".
//
// Human review is the serial bottleneck. The way to raise throughput isn't only
// to throttle agents (tool-cadence) — it's to shrink the serial fraction:
// make the machine prove the boring 80% (types, tests, lint) so the human lock
// is spent only on the 20% that needs judgment. A diff is "review-ready" when
// the verification battery is green; what a machine can verify shouldn't cost a
// human's attention.
//
// Pure detection/formatting (unit-tested) + the subprocess runner.

import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
  buildFailurePacket,
  collectGitFailureContext,
  type FailurePacket,
  type GitFailureContext,
} from "./failure-packet.ts";
import { isWindows } from "./platform.ts";
import {
  collectText,
  KILL_DRAIN_GRACE_MS,
  killProcessTree,
  settlesWithin,
} from "./process-tree.ts";
import { redactSecrets } from "./redact.ts";
import { scrubProjectSubprocessEnv } from "./tsc.ts";

export type GateName = "typecheck" | "test" | "lint";

export type HardGateName = GateName | "repro";

// Advisory probes run alongside the hard gates but never flip the verdict.
export type ProbeName = HardGateName | "react-doctor" | "deslop";

export interface GateResult {
  gate: ProbeName;
  status: "pass" | "fail" | "skip";
  command?: string;
  detail?: string;
  exitCode?: number;
  failurePacket?: FailurePacket;
}

export interface ReproResult {
  command: string;
  baseRevision: string;
  headRevision: string | null;
  baseExitCode: number;
  headExitCode: number | null;
  passed: boolean;
  detail?: string;
}

export interface BaseWorktreeRunOptions {
  repoCwd: string;
  checkCwd?: string;
  baseRef: string;
  command: string;
  timeoutMs?: number;
  env?: Readonly<Record<string, string>>;
}

export interface BaseWorktreeRunResult {
  baseRevision: string;
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** Set when base verification failed due to worktree/environment setup
   *  rather than the reproducer command detecting the defect. */
  baseSetupError?: string;
}

export interface RunReproOptions extends RunGateOptions {
  command: string;
  baseRef: string;
  cwd: string;
  timeoutMs?: number;
  env?: Readonly<Record<string, string>>;
}

export interface RunGateOptions {
  collectFailurePacket?: boolean;
  attempt?: number;
  maxAttempts?: number;
  outputByteCap?: number;
  diffByteCap?: number;
  gitContext?: GitFailureContext;
}

// Each gate maps to the package.json script it runs.
const GATE_SCRIPTS: Record<GateName, string> = {
  typecheck: "typecheck",
  test: "test",
  lint: "lint",
};

const GIT_SHA40_RE = /^[0-9a-f]{40}$/;
const GIT_WORKTREE_TIMEOUT_MS = 30_000;
const DEFAULT_REPRO_TIMEOUT_MS = 300_000;

function isAdvisory(gate: ProbeName): boolean {
  return gate === "react-doctor" || gate === "deslop";
}

/** Which gates are runnable, given the project's package.json scripts. Order is
 *  cheapest-failure-first (typecheck → test → lint). */
export function detectGates(scripts: Record<string, string>): GateName[] {
  return (["typecheck", "test", "lint"] as GateName[]).filter((g) => GATE_SCRIPTS[g] in scripts);
}

/** react-doctor is an OPTIONAL advisory probe for React projects. We run it only
 *  when the project already depends on it — that way local `npx` resolves the
 *  lockfile-pinned binary from `node_modules/.bin` with no network fetch, so the
 *  gate never pulls an unpinned `@latest` (cc-settings supply-chain posture).
 *  Silently absent for non-React projects, and for React projects that haven't
 *  opted in by adding the dependency. Pass the merged deps + devDeps map. */
export function detectReactDoctor(deps: Record<string, string>): boolean {
  return "react-doctor" in deps;
}

/** deslop is an OPTIONAL advisory probe — a framework-agnostic cross-file
 *  dead-code / unused-export scanner (millionco `deslop-cli`) that catches what
 *  per-file linting can't. Same opt-in rule as react-doctor: runs only
 *  when the project depends on `deslop-cli`, so local `npx` resolves the pinned
 *  binary with no network fetch. Pass the merged deps + devDeps map. */
export function detectDeslop(deps: Record<string, string>): boolean {
  return "deslop-cli" in deps;
}

/** Overall verdict: green iff no NON-ADVISORY gate FAILED. Skips are allowed (a
 *  project without a lint script isn't "not review-ready"), and advisory probes
 *  never block regardless of their status. */
export function allGreen(results: GateResult[]): boolean {
  return results.every((r) => isAdvisory(r.gate) || r.status !== "fail");
}

export function formatReport(results: GateResult[]): string {
  const icon: Record<GateResult["status"], string> = { pass: "✓", fail: "✗", skip: "−" };
  const lines = results.map((r) => {
    const advisory = isAdvisory(r.gate);
    const mark = advisory ? "ℹ" : icon[r.status];
    const suffix = advisory ? " (advisory)" : "";
    return `  ${mark} ${r.gate}${r.detail ? ` — ${r.detail}` : ""}${suffix}`;
  });
  const verdict = allGreen(results)
    ? "review-ready ✓ — machine-verifiable checks pass; spend review on judgment, not these"
    : "NOT review-ready ✗ — fix the failing gate(s) before this reaches a human";
  return ["Proof of work:", ...lines, "", verdict].join("\n");
}

/** Last non-empty lines of combined stdout+stderr, trimmed — used as a failing
 *  gate's diagnostic detail so a red verdict is actually diagnosable without a
 *  separate manual re-run. Pure so it's unit-testable without a subprocess. */
export function tailOutput(text: string, maxLines = 12): string {
  const lines = text
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  return lines.slice(-maxLines).join("\n");
}

/** Extract packaged FailurePackets from non-advisory failing gates. */
export function extractFailurePackets(results: readonly GateResult[]): FailurePacket[] {
  return results
    .filter(
      (r): r is GateResult & { failurePacket: FailurePacket } =>
        !isAdvisory(r.gate) && r.status === "fail" && r.failurePacket !== undefined,
    )
    .map((r) => r.failurePacket);
}

/** Run one gate via `bun run <script>`; pass iff exit 0. Captures stdout+stderr
 *  (same as runReactDoctor/runDeslop) so a failing gate carries a `detail` tail
 *  of its output instead of a bare pass/fail — formatReport only prints
 *  `detail` when set, so a red verdict was otherwise undiagnosable without a
 *  separate manual re-run of the failing script. */
export async function runGate(
  gate: GateName,
  cwd: string,
  options: RunGateOptions = {},
): Promise<GateResult> {
  const proc = Bun.spawn(["bun", "run", GATE_SCRIPTS[gate]], {
    cwd,
    env: scrubProjectSubprocessEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exit === 0) return { gate, status: "pass" };

  let failurePacket: FailurePacket | undefined;
  if (options.collectFailurePacket) {
    const gitContext =
      options.gitContext ??
      (await collectGitFailureContext(cwd, { diffByteCap: options.diffByteCap }));
    failurePacket = buildFailurePacket({
      command: `bun run ${GATE_SCRIPTS[gate]}`,
      checkName: gate,
      source: "proof-of-work",
      exitCode: exit,
      stdout,
      stderr,
      affectedFiles: gitContext.affectedFiles,
      diff: gitContext.diffHunk,
      attempt: options.attempt,
      maxAttempts: options.maxAttempts,
      outputByteCap: options.outputByteCap,
      diffByteCap: options.diffByteCap,
    });
  }

  return {
    gate,
    status: "fail",
    detail: tailOutput(`${stdout}\n${stderr}`),
    exitCode: exit,
    ...(failurePacket ? { failurePacket } : {}),
  };
}

/** Run gates sequentially — tsc / the test runner are CPU-heavy, so parallel
 *  execution would just thrash. Cheapest-failure-first ordering surfaces the
 *  fastest signal first. */
export async function runGates(
  gates: GateName[],
  cwd: string,
  options: RunGateOptions = {},
): Promise<GateResult[]> {
  const results: GateResult[] = [];
  let cachedGitContext = options.gitContext;
  for (const g of gates) {
    const result = await runGate(g, cwd, {
      ...options,
      ...(cachedGitContext ? { gitContext: cachedGitContext } : {}),
    });
    if (options.collectFailurePacket && !cachedGitContext && result.failurePacket) {
      cachedGitContext = {
        affectedFiles: result.failurePacket.affectedFiles,
        diffHunk: result.failurePacket.diffHunk,
      };
    }
    results.push(result);
  }
  return results;
}

/** Run the react-doctor advisory probe. Uses local `npx` (resolves the project's
 *  pinned binary — never `@latest`), scores the project, and forces telemetry
 *  off. Always advisory: any non-zero exit or unparseable output is a SKIP, not
 *  a fail, so a missing/broken react-doctor can never block review. */
export async function runReactDoctor(cwd: string): Promise<GateResult> {
  const proc = Bun.spawn(["npx", "react-doctor", "--score", "--no-telemetry"], {
    cwd,
    env: scrubProjectSubprocessEnv(),
    stdout: "pipe",
    stderr: "ignore",
  });
  const [out, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const score = out.match(/\d{1,3}/)?.[0];
  if (exit !== 0 || !score) {
    return { gate: "react-doctor", status: "skip", detail: "unavailable" };
  }
  return { gate: "react-doctor", status: "pass", detail: `score ${score}/100` };
}

/** Run the deslop advisory probe. Local `npx` resolves the project's pinned
 *  binary; `--json` returns a flat object of finding-category arrays plus scalar
 *  metadata (`totalFiles`, `analysisTimeMs`, …). Total findings = the sum of the
 *  array-valued fields, so the scalars are naturally excluded. Always advisory:
 *  any non-zero exit or unparseable output is a SKIP, never a fail. */
export async function runDeslop(cwd: string): Promise<GateResult> {
  const proc = Bun.spawn(["npx", "deslop", "--json"], {
    cwd,
    env: scrubProjectSubprocessEnv(),
    stdout: "pipe",
    stderr: "ignore",
  });
  const [out, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const total = sumDeslopFindings(out);
  if (exit !== 0 || total === null) {
    return { gate: "deslop", status: "skip", detail: "unavailable" };
  }
  return { gate: "deslop", status: "pass", detail: `${total} findings` };
}

/** Sum the finding-category arrays in a deslop `--json` report. Returns null if
 *  the text isn't a parseable JSON object (pure, so it's unit-testable without a
 *  subprocess). */
export function sumDeslopFindings(jsonText: string): number | null {
  try {
    const report = JSON.parse(jsonText) as Record<string, unknown>;
    if (typeof report !== "object" || report === null) return null;
    return Object.values(report).reduce<number>((n, v) => n + (Array.isArray(v) ? v.length : 0), 0);
  } catch {
    return null;
  }
}

function scrubWorktreeEnv(
  extra?: Readonly<Record<string, string>>,
): Record<string, string | undefined> {
  const env = scrubProjectSubprocessEnv();
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  return { ...env, GIT_TERMINAL_PROMPT: "0", ...extra };
}

async function runGitCommand(
  cwd: string,
  args: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], {
    env: scrubWorktreeEnv(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: GIT_WORKTREE_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

/** Resolve a git ref to a 40-character lowercase hex commit SHA via
 *  `git rev-parse --verify <ref>^{commit}`. Rejects empty, flag-like, or
 *  unresolvable refs. */
export async function resolveGitCommitSha(cwd: string, ref: string): Promise<string> {
  const trimmed = ref.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-")) {
    throw new Error(`Invalid --base ref "${ref}": expected a valid git commit ref`);
  }
  const resolved = await runGitCommand(resolve(cwd), [
    "rev-parse",
    "--verify",
    `${trimmed}^{commit}`,
  ]);
  if (resolved.exitCode !== 0 || !GIT_SHA40_RE.test(resolved.stdout)) {
    const detail = resolved.stderr ? ` (${resolved.stderr})` : "";
    throw new Error(
      `Invalid --base ref "${ref}": must resolve to a 40-character git commit SHA${detail}`,
    );
  }
  return resolved.stdout;
}

async function runBoundedShellCommand(
  command: string,
  cwd: string,
  options: { timeoutMs?: number; env?: Readonly<Record<string, string>> } = {},
): Promise<{
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
}> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REPRO_TIMEOUT_MS;
  const windows = isWindows();
  const argv = windows ? ["cmd", "/d", "/s", "/c", `"${command}"`] : ["sh", "-c", command];
  const started = performance.now();
  const proc = Bun.spawn(argv, {
    cwd,
    env: scrubWorktreeEnv(options.env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: !windows,
    windowsHide: true,
    windowsVerbatimArguments: windows,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(proc);
  }, timeoutMs);
  const out = collectText(proc.stdout);
  const err = collectText(proc.stderr);
  const drained = Promise.all([out.done, err.done]);
  try {
    const rawExit = await proc.exited;
    clearTimeout(timer);
    if (!(await settlesWithin(drained, KILL_DRAIN_GRACE_MS))) {
      out.cancel();
      err.cancel();
    } else {
      await drained;
    }
    const durationMs = Math.round(performance.now() - started);
    const exitCode = timedOut && rawExit === 0 ? 1 : rawExit;
    return {
      exitCode,
      timedOut,
      stdout: out.text(),
      stderr: err.text(),
      durationMs,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function removeOwnWorktreeAdminEntry(repoRoot: string, worktreeDir: string): Promise<void> {
  try {
    const dotGit = await readFile(join(worktreeDir, ".git"), "utf8");
    const match = /^gitdir:\s*(.+)$/m.exec(dotGit.trim());
    if (!match?.[1]) return;
    const adminDir = resolve(worktreeDir, match[1].trim());
    const common = await runGitCommand(repoRoot, ["rev-parse", "--git-common-dir"]);
    if (common.exitCode !== 0 || common.stdout.length === 0) return;
    const expectedParent = await realpath(join(resolve(repoRoot, common.stdout), "worktrees"));
    const actualParent = await realpath(dirname(adminDir));
    if (actualParent === expectedParent) {
      await rm(adminDir, { recursive: true, force: true });
    }
  } catch {
    // Best effort: never touch unrelated worktree registrations.
  }
}

/** Run `command` inside an isolated detached temporary git worktree checked out
 *  at `baseRef`, always removing the temporary worktree in `finally`. */
export async function runCommandInBaseWorktree(
  options: BaseWorktreeRunOptions,
): Promise<BaseWorktreeRunResult> {
  const repoCwd = resolve(options.repoCwd);
  const baseRevision = await resolveGitCommitSha(repoCwd, options.baseRef);
  const top = await runGitCommand(repoCwd, ["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0 || top.stdout.length === 0) {
    throw new Error(`Unable to determine git repository root for "${repoCwd}"`);
  }
  const repoRoot = top.stdout;
  const realRepoRoot = await realpath(repoRoot);
  const realTargetCwd = await realpath(resolve(options.checkCwd ?? repoCwd));
  const relCwd = relative(realRepoRoot, realTargetCwd);

  const tmpParent = await mkdtemp(join(tmpdir(), "engine-repro-"));
  const worktreeDir = join(tmpParent, "wt");
  let worktreeAdded = false;
  try {
    const added = await runGitCommand(repoRoot, [
      "worktree",
      "add",
      "--detach",
      worktreeDir,
      baseRevision,
    ]);
    if (added.exitCode !== 0) {
      const baseSetupError = `failed to create temporary worktree at ${baseRevision.slice(0, 12)}: ${added.stderr || added.stdout}`;
      return {
        baseRevision,
        exitCode: added.exitCode || 1,
        timedOut: false,
        stdout: added.stdout,
        stderr: added.stderr || baseSetupError,
        durationMs: 0,
        baseSetupError,
      };
    }
    worktreeAdded = true;

    const execCwd =
      relCwd.length > 0 && !relCwd.startsWith("..") && relCwd !== "."
        ? join(worktreeDir, relCwd)
        : worktreeDir;
    if (!existsSync(execCwd)) {
      const baseSetupError = `working directory "${relCwd}" does not exist on base ${baseRevision.slice(0, 12)}`;
      return {
        baseRevision,
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: baseSetupError,
        durationMs: 0,
        baseSetupError,
      };
    }

    let result: {
      exitCode: number;
      timedOut: boolean;
      stdout: string;
      stderr: string;
      durationMs: number;
    };
    try {
      result = await runBoundedShellCommand(options.command, execCwd, {
        timeoutMs: options.timeoutMs,
        env: options.env,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const baseSetupError = `failed to spawn reproducer on base ${baseRevision.slice(0, 12)}: ${detail}`;
      return {
        baseRevision,
        exitCode: 1,
        timedOut: false,
        stdout: "",
        stderr: baseSetupError,
        durationMs: 0,
        baseSetupError,
      };
    }

    if (!result.timedOut && result.exitCode === 126) {
      return {
        baseRevision,
        ...result,
        baseSetupError: `reproducer could not be executed on base ${baseRevision.slice(0, 12)} (exit 126: permission denied or not executable)`,
      };
    }
    if (!result.timedOut && result.exitCode === 127) {
      return {
        baseRevision,
        ...result,
        baseSetupError: `reproducer command not found on base ${baseRevision.slice(0, 12)} (exit 127)`,
      };
    }

    return { baseRevision, ...result };
  } finally {
    if (worktreeAdded) {
      const removed = await runGitCommand(repoRoot, ["worktree", "remove", "--force", worktreeDir]);
      if (removed.exitCode !== 0) {
        await removeOwnWorktreeAdminEntry(repoRoot, worktreeDir);
      }
    }
    await rm(tmpParent, { recursive: true, force: true }).catch(() => {});
  }
}

/** Enforced red-before-green reproducer gate: resolves `baseRef`, runs `command`
 *  in an isolated detached worktree at `baseRef` requiring a non-zero exit
 *  without timeout or setup error, then runs `command` on the current working
 *  tree requiring exit 0. */
export async function runReproGate(
  options: RunReproOptions,
): Promise<{ repro: ReproResult; gate: GateResult }> {
  const command = options.command.trim();
  if (command.length === 0) {
    throw new Error("--repro requires a non-empty command");
  }
  const redactedCommand = redactSecrets(command);
  const cwd = resolve(options.cwd);
  const headQuery = await runGitCommand(cwd, ["rev-parse", "--verify", "HEAD"]);
  const headRevision =
    headQuery.exitCode === 0 && GIT_SHA40_RE.test(headQuery.stdout) ? headQuery.stdout : null;

  const baseRun = await runCommandInBaseWorktree({
    repoCwd: cwd,
    baseRef: options.baseRef,
    command,
    timeoutMs: options.timeoutMs,
    env: options.env,
  });

  const maybePacket = async (
    exitCode: number,
    stdout: string,
    stderr: string,
  ): Promise<FailurePacket | undefined> => {
    if (!options.collectFailurePacket) return undefined;
    const gitContext =
      options.gitContext ??
      (await collectGitFailureContext(cwd, { diffByteCap: options.diffByteCap }));
    return buildFailurePacket({
      command: redactedCommand,
      checkName: "repro",
      source: "proof-of-work",
      exitCode,
      stdout,
      stderr,
      affectedFiles: gitContext.affectedFiles,
      diff: gitContext.diffHunk,
      attempt: options.attempt,
      maxAttempts: options.maxAttempts,
      outputByteCap: options.outputByteCap,
      diffByteCap: options.diffByteCap,
    });
  };

  if (baseRun.baseSetupError) {
    const detail = baseRun.baseSetupError;
    const exitCode = baseRun.exitCode || 1;
    const failurePacket = await maybePacket(
      exitCode,
      baseRun.stdout,
      `${detail}\n${baseRun.stderr}`,
    );
    return {
      repro: {
        command: redactedCommand,
        baseRevision: baseRun.baseRevision,
        headRevision,
        baseExitCode: baseRun.exitCode,
        headExitCode: null,
        passed: false,
        detail,
      },
      gate: {
        gate: "repro",
        command: redactedCommand,
        status: "fail",
        detail,
        exitCode,
        ...(failurePacket ? { failurePacket } : {}),
      },
    };
  }

  if (baseRun.timedOut) {
    const detail = "repro timed out on base — cannot verify defect reproduction";
    const exitCode = baseRun.exitCode || 1;
    const failurePacket = await maybePacket(
      exitCode,
      baseRun.stdout,
      `${detail}\n${baseRun.stderr}`,
    );
    return {
      repro: {
        command: redactedCommand,
        baseRevision: baseRun.baseRevision,
        headRevision,
        baseExitCode: baseRun.exitCode,
        headExitCode: null,
        passed: false,
        detail,
      },
      gate: {
        gate: "repro",
        command: redactedCommand,
        status: "fail",
        detail,
        exitCode,
        ...(failurePacket ? { failurePacket } : {}),
      },
    };
  }

  if (baseRun.exitCode === 0) {
    const detail = "repro passed on base — test does not reproduce the defect";
    const failurePacket = await maybePacket(1, baseRun.stdout, `${detail}\n${baseRun.stderr}`);
    return {
      repro: {
        command: redactedCommand,
        baseRevision: baseRun.baseRevision,
        headRevision,
        baseExitCode: 0,
        headExitCode: null,
        passed: false,
        detail,
      },
      gate: {
        gate: "repro",
        command: redactedCommand,
        status: "fail",
        detail,
        exitCode: 1,
        ...(failurePacket ? { failurePacket } : {}),
      },
    };
  }

  const headRun = await runBoundedShellCommand(command, cwd, {
    timeoutMs: options.timeoutMs,
    env: options.env,
  });

  if (headRun.timedOut) {
    const detail = "repro timed out on current working tree";
    const exitCode = headRun.exitCode || 1;
    const failurePacket = await maybePacket(
      exitCode,
      headRun.stdout,
      `${detail}\n${headRun.stderr}`,
    );
    return {
      repro: {
        command: redactedCommand,
        baseRevision: baseRun.baseRevision,
        headRevision,
        baseExitCode: baseRun.exitCode,
        headExitCode: headRun.exitCode,
        passed: false,
        detail,
      },
      gate: {
        gate: "repro",
        command: redactedCommand,
        status: "fail",
        detail,
        exitCode,
        ...(failurePacket ? { failurePacket } : {}),
      },
    };
  }

  if (headRun.exitCode !== 0) {
    const tail = tailOutput(`${headRun.stdout}\n${headRun.stderr}`);
    const detail = tail || `repro failed on current working tree (exit ${headRun.exitCode})`;
    const failurePacket = await maybePacket(headRun.exitCode, headRun.stdout, headRun.stderr);
    return {
      repro: {
        command: redactedCommand,
        baseRevision: baseRun.baseRevision,
        headRevision,
        baseExitCode: baseRun.exitCode,
        headExitCode: headRun.exitCode,
        passed: false,
        detail,
      },
      gate: {
        gate: "repro",
        command: redactedCommand,
        status: "fail",
        detail,
        exitCode: headRun.exitCode,
        ...(failurePacket ? { failurePacket } : {}),
      },
    };
  }

  const headLabel = headRevision ? headRevision.slice(0, 12) : "working-tree";
  const detail = `red on base ${baseRun.baseRevision.slice(0, 12)} (exit ${baseRun.exitCode}) -> green on ${headLabel} (exit 0)`;
  return {
    repro: {
      command: redactedCommand,
      baseRevision: baseRun.baseRevision,
      headRevision,
      baseExitCode: baseRun.exitCode,
      headExitCode: 0,
      passed: true,
      detail,
    },
    gate: {
      gate: "repro",
      command: redactedCommand,
      status: "pass",
      detail,
    },
  };
}
