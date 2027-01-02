#!/usr/bin/env bun

import { statSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AntigravityHookGroup, AntigravityHookTarget } from "../lib/antigravity-hooks.ts";
import type { HookIO } from "../lib/hook-runtime.ts";
import { installedHookPaths, parseHookObject } from "../lib/installed-hook-runner.ts";
import { isPlainObject } from "../lib/merge-keyed.ts";

// Compile-time verified against AntigravityHookTarget / AntigravityHookGroup so
// startup avoids importing platform.ts through antigravity-hooks.ts on fast paths.
const HOOK_TARGETS: Record<AntigravityHookTarget, string> = {
  "safety-net": "src/hooks/safety-net.ts",
  "config-guard": "src/hooks/config-guard.ts",
  "visual-proof": "src/hooks/visual-proof.ts",
  "spawn-cap": "src/hooks/spawn-cap.ts",
  "test-protect": "src/hooks/test-protect.ts",
  "pre-edit-validate": "src/hooks/pre-edit-validate.ts",
  "stop-gate": "src/hooks/stop-gate.ts",
};

const HOOK_GROUPS: Record<AntigravityHookGroup, readonly AntigravityHookTarget[]> = {
  "run-command": ["safety-net", "test-protect", "config-guard", "visual-proof"],
  "edit-file": ["test-protect", "pre-edit-validate"],
};

const FAST_SAFE_SHELL_META_RE = /['"\\;|&$`\r\n\0()<>^?*[{]/;
const FAST_SAFE_SENSITIVE_RE =
  /\.(?:ssh|aws|gnupg|netrc|git-credentials|npmrc|kube)\b|\.docker\/config|hosts\.yml|\.env(?:rc|\b)|dotenvx|\b(?:skills?|add-skill)\b/i;
const CONFIG_WRITE_VERB_RE = /\b(?:tee|sed|perl)\b/i;
const TEST_PROTECT_BASH_VERB_RE = /\b(?:rm|unlink|mv|find|remove-item|ri|rd|rmdir|del|erase)\b/i;
const VISUAL_PROOF_HINT_RE = /(?:gh|\b(?:powershell|pwsh)\b)/i;
const TEST_DIRS = new Set(["__tests__", "tests", "test", "e2e"]);
const TEST_NAME_RE = /(?:\.(?:test|spec)\.[A-Za-z0-9]+|_test\.(?:go|py))$|^test_.*\.py$/;

function isFastSafeBash(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (trimmed.length === 0) return true;
  if (FAST_SAFE_SHELL_META_RE.test(trimmed) || FAST_SAFE_SENSITIVE_RE.test(trimmed)) return false;
  const parts = trimmed.split(/\s+/);
  const prog = parts[0];
  if (!prog) return true;
  const rest = parts.slice(1);
  switch (prog) {
    case "pwd":
    case "ls":
    case "true":
    case "false":
    case "which":
    case "whoami":
    case "uname":
    case "date":
    case "wc":
      return true;
    case "git": {
      const sub = rest[0];
      if (
        sub !== "status" &&
        sub !== "diff" &&
        sub !== "log" &&
        sub !== "rev-parse" &&
        sub !== "show" &&
        sub !== "ls-files"
      ) {
        return false;
      }
      return !rest
        .slice(1)
        .some(
          (a) =>
            a === "-c" ||
            a === "--ext-diff" ||
            a === "--textconv" ||
            a === "--output" ||
            a.startsWith("--output=") ||
            a.startsWith("--exec"),
        );
    }
    case "bun":
      return (
        rest[0] === "test" ||
        rest[0] === "check" ||
        (rest[0] === "run" &&
          rest.length === 2 &&
          (rest[1] === "typecheck" || rest[1] === "lint" || rest[1] === "test"))
      );
    case "cargo":
      return (
        (rest[0] === "test" ||
          rest[0] === "build" ||
          rest[0] === "check" ||
          rest[0] === "clippy" ||
          rest[0] === "fmt") &&
        !rest.slice(1).some((a) => a.startsWith("--config"))
      );
    default:
      return false;
  }
}

function mayHaveConfigWriteOp(command: string): boolean {
  if (command.includes(">") || command.includes("$'")) return true;
  if (CONFIG_WRITE_VERB_RE.test(command)) return true;
  if (/['"\\]/.test(command)) {
    const unquoted = command.replace(/\\\n/g, "").replace(/['"\\]/g, "");
    if (CONFIG_WRITE_VERB_RE.test(unquoted)) return true;
  }
  return false;
}

function mayHaveTestProtectBashOp(command: string): boolean {
  if (command.includes("$'")) return true;
  if (TEST_PROTECT_BASH_VERB_RE.test(command)) return true;
  if (/['"\\]/.test(command)) {
    const unquoted = command.replace(/\\\n/g, "").replace(/['"\\]/g, "");
    if (TEST_PROTECT_BASH_VERB_RE.test(unquoted)) return true;
  }
  return false;
}

function mayInvokeGh(command: string): boolean {
  if (VISUAL_PROOF_HINT_RE.test(command) || command.includes("$'")) return true;
  if (/['"\\^]/.test(command)) {
    const unquoted = command.replace(/\\\n/g, "").replace(/['"\\^]/g, "");
    if (VISUAL_PROOF_HINT_RE.test(unquoted)) return true;
  }
  return false;
}

function isTestFilePath(filePath: string, cwd: string): boolean {
  let display = filePath;
  if (cwd) {
    const rel = relative(cwd, resolve(cwd, filePath));
    if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) display = rel;
  }
  const parts = display.split(/[/\\]+/).filter((p) => p !== "" && p !== ".");
  const name = parts.pop();
  if (name === undefined) return false;
  return TEST_NAME_RE.test(name) || parts.some((p) => TEST_DIRS.has(p));
}

interface HookInput {
  session_id?: string;
  cwd: string;
  tool_name?: "Agent" | "Bash" | "Edit" | "Write";
  tool_input?: Record<string, string | number | boolean>;
}

interface ToolDecision {
  decision: "deny" | "ask";
  reason: string;
}

function stringField(...values: unknown[]): string | undefined {
  return values.find((value) => typeof value === "string");
}

function validDirectory(path: string): string {
  if (!isAbsolute(path)) return "";
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ? path : "";
  } catch {
    return "";
  }
}

function toolPath(cwd: string, path: string): string {
  return cwd || isAbsolute(path) ? resolve(cwd, path) : "";
}

function normalizedInputs(
  payload: Record<string, unknown>,
  target: AntigravityHookTarget,
  getBaseCwd: () => string,
): HookInput[] {
  if (payload.hookEventName !== "PreToolUse") return [];
  const base = {
    session_id: stringField(payload.conversationId),
    cwd: "",
  };

  const call = payload.toolCall;
  if (!isPlainObject(call) || !isPlainObject(call.args)) return [];
  const args = call.args;
  if (target === "spawn-cap") {
    if (call.name !== "invoke_subagent") return [];
    const agents = args.Subagents ?? args.subagents;
    const count = Array.isArray(agents) ? agents.length : 1;
    return count > 0 ? [{ ...base, tool_name: "Agent", tool_input: { count } }] : [];
  }
  base.cwd = getBaseCwd();
  if (call.name === "run_command" && target !== "pre-edit-validate") {
    const command = stringField(args.CommandLine, args.commandLine);
    if (!command) return [];
    const workDir = stringField(args.Cwd, args.cwd, args.WorkingDirectory, args.workingDirectory);
    return [
      {
        ...base,
        cwd: workDir ? validDirectory(toolPath(base.cwd, workDir)) : base.cwd,
        tool_name: "Bash",
        tool_input: { command },
      },
    ] satisfies HookInput[];
  }
  if (target === "safety-net" || target === "config-guard" || target === "visual-proof") return [];

  const path = stringField(
    args.Path,
    args.path,
    args.TargetFile,
    args.targetFile,
    args.target_file,
  );
  if (!path) return [];
  const file_path = toolPath(base.cwd, path);
  if (!file_path) return [];
  if (call.name === "write_file" && target === "test-protect") {
    const content = stringField(args.Content, args.content, args.CodeContent, args.codeContent);
    return content === undefined
      ? []
      : ([
          {
            ...base,
            tool_name: "Write",
            tool_input: { file_path, content, append: (args.Append ?? args.append) === true },
          },
        ] satisfies HookInput[]);
  }
  if (call.name !== "edit_file") return [];

  const edits = args.Edits ?? args.edits ?? args.ReplacementChunks ?? args.replacementChunks;
  // Multi-edit tools may match against intermediate content after an earlier edit.
  // Only the host knows those intermediate states, so pre-edit validation checks single edits.
  if (Array.isArray(edits) && target === "pre-edit-validate") return [];
  const chunks: unknown[] = Array.isArray(edits) ? edits : [args];
  return chunks.flatMap((chunk): HookInput[] => {
    if (!isPlainObject(chunk)) return [];
    const oldString = stringField(
      chunk.Target,
      chunk.target,
      chunk.TargetContent,
      chunk.targetContent,
    );
    const newString = stringField(
      chunk.Replacement,
      chunk.replacement,
      chunk.ReplacementContent,
      chunk.replacementContent,
    );
    if (oldString === undefined || newString === undefined) return [];
    return [
      {
        ...base,
        tool_name: "Edit",
        tool_input: { file_path, old_string: oldString, new_string: newString },
      },
    ];
  });
}

function isAntigravityConfig(path: string): boolean {
  const parts = path.split(/[/\\]+/);
  const file = parts.at(-1);
  return (
    file === "mcp_config.json" ||
    (file === "hooks.json" &&
      parts.some((part) =>
        [".agents", ".agent", "_agents", "_agent", ".gemini", "plugins"].includes(part),
      )) ||
    (file === "plugin.json" &&
      parts.some((part) => ["plugins", ".antigravity-plugin", ".gemini-plugin"].includes(part)))
  );
}

interface HookModule {
  main: (io: HookIO, protectedConfig?: (path: string) => boolean) => Promise<void>;
  isAntigravityConfig?: (path: string) => boolean;
}

async function loadHandler(
  pluginRoot: string,
  target: AntigravityHookTarget,
  relativeScript: string,
): Promise<(io: HookIO) => Promise<void>> {
  const mod = (await import(
    pathToFileURL(join(pluginRoot, relativeScript)).href
  )) as Partial<HookModule>;
  if (typeof mod.main !== "function") {
    throw new Error(`${relativeScript} does not export main`);
  }
  const run = mod.main;
  if (target === "config-guard") {
    const predicate =
      typeof mod.isAntigravityConfig === "function" ? mod.isAntigravityConfig : isAntigravityConfig;
    return (io) => run(io, predicate);
  }
  return (io) => run(io);
}

async function within(work: Promise<void>, ms: number): Promise<void> {
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  try {
    await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

interface PlannedTarget {
  orderIndex: number;
  target: AntigravityHookTarget;
  inputs: HookInput[];
}

interface TargetOutcome {
  orderIndex: number;
  deny?: string;
  asks: string[];
}

function filterActiveInputs(target: AntigravityHookTarget, inputs: HookInput[]): HookInput[] {
  if (target === "test-protect") {
    return inputs.filter((input) => {
      if (input.tool_name === "Bash") {
        const cmd = input.tool_input?.command;
        return typeof cmd === "string" && mayHaveTestProtectBashOp(cmd);
      }
      if (input.tool_name === "Write" || input.tool_name === "Edit") {
        const filePath = input.tool_input?.file_path;
        return typeof filePath === "string" && isTestFilePath(filePath, input.cwd);
      }
      return true;
    });
  }
  if (target === "config-guard") {
    return inputs.filter((input) => {
      const cmd = input.tool_input?.command;
      return typeof cmd === "string" && mayHaveConfigWriteOp(cmd);
    });
  }
  if (target === "visual-proof") {
    return inputs.filter((input) => {
      const cmd = input.tool_input?.command;
      return typeof cmd === "string" && mayInvokeGh(cmd);
    });
  }
  return inputs;
}

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0) throw new Error("unknown Antigravity hook target");

  const targets: AntigravityHookTarget[] = [];
  const seen = new Set<AntigravityHookTarget>();
  const addTarget = (target: AntigravityHookTarget) => {
    if (!seen.has(target)) {
      seen.add(target);
      targets.push(target);
    }
  };
  for (const arg of rawArgs) {
    if (Object.hasOwn(HOOK_GROUPS, arg)) {
      for (const target of HOOK_GROUPS[arg as AntigravityHookGroup]) addTarget(target);
    } else if (Object.hasOwn(HOOK_TARGETS, arg)) {
      addTarget(arg as AntigravityHookTarget);
    } else {
      throw new Error("unknown Antigravity hook target");
    }
  }

  if (targets.length === 1 && targets[0] === "stop-gate") {
    if (!process.env.ENGINE_STOP_GATE && !process.env.ENGINE_STOP_GATE_CMD) return {};
    const stopPayload = parseHookObject(await Bun.stdin.text());
    const terminationReason = stringField(stopPayload.terminationReason);
    if (terminationReason !== undefined && terminationReason !== "NO_TOOL_CALL") return {};
    const workspaceFirst = Array.isArray(stopPayload.workspacePaths)
      ? stopPayload.workspacePaths.find((p): p is string => typeof p === "string")
      : undefined;
    const cwd = validDirectory(stringField(stopPayload.cwd, workspaceFirst) ?? process.cwd());
    const sessionId = stringField(stopPayload.conversationId, stopPayload.session_id);
    const { evaluateStopGate } = await import("../lib/stop-gate.ts");
    const outcome = await evaluateStopGate({
      payload: {
        ...(cwd ? { cwd } : {}),
        ...(sessionId ? { session_id: sessionId } : {}),
      },
    });
    if (outcome.action === "block") {
      return { decision: "continue", reason: outcome.stderr };
    }
    return {};
  }

  const fallbackData = join(homedir(), ".gemini", "config", "cc-settings-data");
  const paths = installedHookPaths("antigravity-hook.ts", fallbackData);
  const payload = parseHookObject(await Bun.stdin.text());

  const originalCwd = process.cwd();
  let cachedBaseCwd: string | undefined;
  const getBaseCwd = (): string => {
    if (cachedBaseCwd === undefined) {
      cachedBaseCwd = validDirectory(stringField(payload.cwd) ?? originalCwd);
    }
    return cachedBaseCwd;
  };

  // Zero-import fast path for fast-safe run_command invocations.
  const call = payload.toolCall;
  if (
    payload.hookEventName === "PreToolUse" &&
    isPlainObject(call) &&
    call.name === "run_command" &&
    isPlainObject(call.args) &&
    !process.env.CC_SAFETY_TEST_CRASH &&
    targets.every(
      (target) =>
        target === "safety-net" ||
        target === "test-protect" ||
        target === "config-guard" ||
        target === "visual-proof",
    )
  ) {
    const command = stringField(call.args.CommandLine, call.args.commandLine);
    if (command !== undefined && isFastSafeBash(command)) {
      return {};
    }
  }

  const planned: PlannedTarget[] = [];
  for (const [orderIndex, target] of targets.entries()) {
    const rawInputs = normalizedInputs(payload, target, getBaseCwd);
    if (rawInputs.length === 0) continue;
    const inputs = filterActiveInputs(target, rawInputs);
    if (inputs.length === 0) continue;
    planned.push({ orderIndex, target, inputs });
  }
  if (planned.length === 0) return {};

  // Set CC_SETTINGS_HOME before loading platform.ts (via hook-runtime.ts or
  // any hook module), since platform.ts captures RUNTIME_DIR at module load.
  process.env.CC_SETTINGS_HOME = paths.dataDir;
  process.env.CC_SETTINGS_SOURCE = paths.pluginRoot;

  const { captureParsedIO, HookBlocked } = await import("../lib/hook-runtime.ts");
  const deadline = performance.now() + 4400;

  const runTarget = async (
    entry: PlannedTarget,
    manageCwd: boolean,
    budgetForInput: () => number,
  ): Promise<TargetOutcome> => {
    const outcome: TargetOutcome = { orderIndex: entry.orderIndex, asks: [] };
    let handler: ((io: HookIO) => Promise<void>) | undefined;
    try {
      handler = await loadHandler(paths.pluginRoot, entry.target, HOOK_TARGETS[entry.target]);
    } catch (cause) {
      console.error(
        `[antigravity-hook] ${entry.target}: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      return outcome;
    }
    for (const input of entry.inputs) {
      const budget = budgetForInput();
      if (budget < 1) break;
      const io = captureParsedIO(input);
      const switched = manageCwd && Boolean(input.cwd && input.cwd !== process.cwd());
      if (switched) {
        try {
          process.chdir(input.cwd);
        } catch {
          // keep originalCwd if directory disappeared between stat and chdir
        }
      }
      try {
        await within(handler(io), budget);
      } catch (cause) {
        io.close();
        if (cause instanceof HookBlocked) {
          outcome.deny = cause.reason;
          return outcome;
        }
        console.error(
          `[antigravity-hook] ${entry.target}: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      } finally {
        if (switched) {
          try {
            process.chdir(originalCwd);
          } catch {
            // ignore restore errors on exit
          }
        }
      }
      if (io.asks.length > 0) outcome.asks.push(...io.asks);
    }
    return outcome;
  };

  const phase1 = planned.filter((entry) => entry.target === "safety-net");
  const phase2 = planned.filter((entry) => entry.target !== "safety-net");
  const outcomes: TargetOutcome[] = [];

  // Phase 1: safety-net runs sequentially first so a deny stops immediately
  // without loading or executing advisory targets.
  for (const [idx, entry] of phase1.entries()) {
    const remainingTargets = phase1.length - idx + (phase2.length > 0 ? 1 : 0);
    const outcome = await runTarget(entry, true, () => {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 1) return 0;
      return Math.min(remaining, Math.max(100, Math.floor(remaining / remainingTargets)));
    });
    if (outcome.deny !== undefined) {
      return { decision: "deny", reason: outcome.deny } satisfies ToolDecision;
    }
    outcomes.push(outcome);
  }

  // Phase 2: remaining advisory targets run concurrently when they share one
  // effective working directory, merging outcomes in declaration order.
  if (phase2.length > 0) {
    const distinctCwds = new Set(
      phase2.flatMap((entry) => entry.inputs.map((input) => input.cwd).filter(Boolean)),
    );
    if (distinctCwds.size <= 1) {
      const sharedCwd = [...distinctCwds][0] ?? "";
      const switched = Boolean(sharedCwd && sharedCwd !== originalCwd);
      if (switched) {
        try {
          process.chdir(sharedCwd);
        } catch {
          // keep originalCwd if directory disappeared between stat and chdir
        }
      }
      try {
        const phase2Outcomes = await Promise.all(
          phase2.map((entry) =>
            runTarget(entry, false, () => Math.floor(deadline - performance.now())),
          ),
        );
        outcomes.push(...phase2Outcomes);
      } finally {
        if (switched) {
          try {
            process.chdir(originalCwd);
          } catch {
            // ignore restore errors on exit
          }
        }
      }
    } else {
      for (const [idx, entry] of phase2.entries()) {
        const remainingTargets = phase2.length - idx;
        const outcome = await runTarget(entry, true, () => {
          const remaining = Math.floor(deadline - performance.now());
          if (remaining < 1) return 0;
          return Math.min(remaining, Math.max(100, Math.floor(remaining / remainingTargets)));
        });
        outcomes.push(outcome);
      }
    }
  }

  outcomes.sort((a, b) => a.orderIndex - b.orderIndex);
  for (const outcome of outcomes) {
    if (outcome.deny !== undefined) {
      return { decision: "deny", reason: outcome.deny } satisfies ToolDecision;
    }
  }
  const asks = outcomes.flatMap((outcome) => outcome.asks);
  if (asks.length > 0) {
    return { decision: "ask", reason: asks.join("\n") } satisfies ToolDecision;
  }
  return {};
}

// Antigravity reads `{}` as a deny with an empty reason, so "no decision" prints nothing.
try {
  const result = await main();
  if (Object.keys(result).length > 0) writeSync(1, `${JSON.stringify(result)}\n`);
} catch (cause) {
  console.error(`[antigravity-hook] ${cause instanceof Error ? cause.message : String(cause)}`);
}
process.exit(0);
