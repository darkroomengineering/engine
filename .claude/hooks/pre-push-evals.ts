#!/usr/bin/env bun
// Repo-local PreToolUse hook for cc-settings (wired in .claude/settings.json,
// never installed). On `git push`, run the `claude plugin eval` cases for the
// skills changed since the upstream branch (src/scripts/eval-changed.ts) and
// block the push when a changed skill has no case or a case fails. Pushes that
// touch no skill, or only delete branches or tags, pass through with no model calls.
//
// Exit 0 allows. Exit 2 blocks with the reason on stderr. Infrastructure
// errors and a run that hits the time limit fail open. Claude Code hides the
// stderr of a hook that exits 0, so what an allowed push should know (passes,
// an incomplete run, a run that never finished) goes out as JSON on stdout.

import { readHookInput } from "../../src/lib/hook-runtime.ts";
import {
  collectText,
  KILL_DRAIN_GRACE_MS,
  killProcessTree,
  settlesWithin,
} from "../../src/lib/process-tree.ts";
import { gatedCheckout, gitTargets } from "./git-target.ts";

const EVAL_COMMAND = ["bun", "src/scripts/eval-changed.ts"];
// Below the hook's own 900 s limit in .claude/settings.json: past that one,
// Claude Code drops the hook and nothing stops the evals or reports them.
const EVAL_TIMEOUT_MS = 840_000;

export type EvalRun =
  | { kind: "exited"; code: number | null; output: string }
  | { kind: "timed-out"; limitMs: number; output: string }
  | { kind: "not-started"; reason: string };

export type PushDecision =
  | { kind: "allow" }
  | { kind: "allow-with-notice"; notice: string }
  | { kind: "block"; reason: string };

/** Run the evals, and on a timeout stop them with every process they started:
 *  `claude plugin eval` is a grandchild, and it keeps spending if it survives. */
export async function runEvals(cmd: string[], cwd: string, limitMs: number): Promise<EvalRun> {
  try {
    const proc = Bun.spawn(cmd, { cwd, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    const stderr = collectText(proc.stderr);
    const finished = await settlesWithin(proc.exited, limitMs);
    if (!finished) killProcessTree(proc);
    if (!(await settlesWithin(stderr.done, KILL_DRAIN_GRACE_MS))) stderr.cancel();
    const output = stderr.text().trim();
    return finished
      ? { kind: "exited", code: proc.exitCode, output }
      : { kind: "timed-out", limitMs, output };
  } catch (error) {
    return { kind: "not-started", reason: error instanceof Error ? error.message : String(error) };
  }
}

export function decidePush(run: EvalRun): PushDecision {
  const byHand = `Run: ${EVAL_COMMAND.join(" ")}`;
  const unchecked = (what: string, output = "") => ({
    kind: "allow-with-notice" as const,
    notice: [`[Harness] ${what} The push goes ahead without that check.`, output, byHand]
      .filter(Boolean)
      .join("\n"),
  });
  switch (run.kind) {
    case "not-started":
      return unchecked(`Skill evals could not start: ${run.reason}.`);
    case "timed-out":
      return unchecked(
        `Skill evals did not finish within ${Math.round(run.limitMs / 60_000)} minutes and were stopped.`,
        run.output,
      );
    case "exited":
      if (run.code === 1) {
        return {
          kind: "block",
          reason: `[Harness] Skill evals failed; push blocked.\n${run.output}\n${byHand}`,
        };
      }
      if (run.code !== 0) {
        return unchecked(`Skill evals stopped early (exit ${run.code}).`, run.output);
      }
      return run.output ? { kind: "allow-with-notice", notice: run.output } : { kind: "allow" };
  }
}

// Claude Code sends the PreToolUse payload on stdin; the env vars are fallbacks.
async function readInput(): Promise<{ command: string; cwd: string }> {
  const input = await readHookInput<{ cwd?: unknown; tool_input?: { command?: unknown } }>();
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  return { command: readCommand(input.tool_input?.command), cwd };
}

function readCommand(fromStdin: unknown): string {
  if (typeof fromStdin === "string") return fromStdin;
  const env = process.env.TOOL_INPUT_command;
  if (env) return env;
  try {
    const parsed = JSON.parse(process.env.TOOL_INPUT ?? "{}") as { command?: string };
    return parsed.command ?? "";
  } catch {
    return "";
  }
}

// Parse the shell so only a real push runs the evals: the words inside a quoted
// grep pattern or commit message must not spend eval money, and env prefixes
// (`GIT_SSH_COMMAND=... git push`, `env git push`) must not skip the gate.
export function isPush(cmd: string): boolean {
  return pushTargets(cmd, process.cwd()).length > 0;
}

// The flags that leave a delete a delete. Any other (`--tags`, `--no-delete`,
// `--follow-tags`) can send commits, so it keeps the gate on.
const DELETE_FLAG_RE =
  /^(?:-[dfqv]|--(?:delete|force|quiet|verbose|no-verify|porcelain|push-option=.*))$/s;
const PUSH_OPTION_FLAGS = new Set(["-o", "--push-option"]);

// `git push origin --delete x` and `git push origin :x` send no commits, so there
// is nothing to evaluate. A lone `:` pushes every matching branch, and `:$X` is
// that when X is empty, so both keep the gate on.
function onlyDeletes(args: string[]): boolean {
  let deletes = false;
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (PUSH_OPTION_FLAGS.has(arg)) i++;
    else if (!arg.startsWith("-")) operands.push(arg);
    else if (!DELETE_FLAG_RE.test(arg)) return false;
    else if (arg === "-d" || arg === "--delete") deletes = true;
  }
  const refs = operands.slice(1);
  return refs.length > 0 && (deletes || refs.every((ref) => /^:[\w./-]+$/.test(ref)));
}

function pushTargets(cmd: string, cwd: string): Array<string | null> {
  return gitTargets(cmd, "push", cwd, onlyDeletes);
}

if (import.meta.main) {
  const { command, cwd } = await readInput();
  const pushes = gitTargets(command, "push", cwd);
  if (pushes.length === 0) process.exit(0);
  // A push to another repository (Programa, a client repo) runs no evals.
  const projectDir = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  if (gatedCheckout(pushes, projectDir) === null) process.exit(0);
  const root = gatedCheckout(pushTargets(command, cwd), projectDir);
  const decision: PushDecision =
    root === null
      ? {
          kind: "allow-with-notice",
          notice: "[Harness] Skill evals skipped: this push only deletes branches or tags.",
        }
      : decidePush(await runEvals(EVAL_COMMAND, root, EVAL_TIMEOUT_MS));
  if (decision.kind === "block") {
    console.error(decision.reason);
    process.exit(2);
  }
  if (decision.kind === "allow-with-notice") {
    console.log(
      JSON.stringify({
        systemMessage: decision.notice,
        hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: decision.notice },
      }),
    );
  }
  process.exit(0);
}
