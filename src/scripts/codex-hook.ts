#!/usr/bin/env bun

import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { HookIO } from "../lib/hook-runtime.ts";
import {
  installedHookPaths,
  parseHookObject,
  resolveTarget,
  spawnInstalledHook,
} from "../lib/installed-hook-runner.ts";
import { isPlainObject } from "../lib/merge-keyed.ts";

const QUESTION_HELP =
  "Codex can't show this question, so the command did not run. Tell the user what it does and why it was stopped. If they want it, they can run it in their own terminal. Do not retry it or reword it to get past this check.";

const IN_PROCESS_HOOKS = {
  "src/hooks/safety-net.ts": "safety-net",
  "src/hooks/test-protect.ts": "test-protect",
  "src/hooks/config-guard.ts": "config-guard",
  "src/hooks/pre-edit-validate.ts": "pre-edit-validate",
} as const;

const FAST_SAFE_SHELL_META_RE = /['"\\;|&$`\r\n\0()<>^?*[{]/;
const FAST_SAFE_SENSITIVE_RE =
  /\.(?:ssh|aws|gnupg|netrc|git-credentials|npmrc|kube)\b|\.docker\/config|hosts\.yml|\.env(?:rc|\b)|dotenvx|\b(?:skills?|add-skill)\b/i;
const CONFIG_WRITE_VERB_RE = /\b(?:tee|sed|perl)\b/i;
const TEST_PROTECT_BASH_VERB_RE = /\b(?:rm|unlink|mv|find|remove-item|ri|rd|rmdir|del|erase)\b/i;

/** Conservative allowlist mirroring engine-core's `is_fast_safe_bash` plus
 *  secret/skill guards: commands that safety-net, test-protect, and
 *  config-guard never block, ask about, or annotate. */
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

type InProcessHook = (typeof IN_PROCESS_HOOKS)[keyof typeof IN_PROCESS_HOOKS];

interface HookInvocation {
  script: string;
  hook: InProcessHook;
}

interface ChildOutcome {
  blocked?: string;
  ask?: string;
  context?: string;
  malformed?: boolean;
}

function parseChildOutcome(exitCode: number, stdout: string): ChildOutcome {
  if (stdout.trim() === "") return {};
  let output: unknown;
  try {
    output = JSON.parse(stdout);
  } catch {
    return { malformed: true };
  }
  if (!isPlainObject(output)) return { malformed: true };
  if (exitCode === 2 && output.decision === "block" && typeof output.reason === "string") {
    return { blocked: output.reason };
  }
  const specific = output.hookSpecificOutput;
  if (exitCode === 0 && isPlainObject(specific)) {
    const outcome: ChildOutcome = {};
    if (specific.permissionDecision === "ask") {
      outcome.ask =
        typeof specific.permissionDecisionReason === "string"
          ? specific.permissionDecisionReason
          : "A safety check has a question.";
    }
    if (typeof specific.additionalContext === "string" && specific.additionalContext.length > 0) {
      outcome.context = specific.additionalContext;
    }
    return outcome;
  }
  return {};
}

/** The reason to refuse the tool call, or undefined when the hook did not refuse it.
 *  Codex takes a refusal's reason only from stderr with exit 2. It has no "ask":
 *  a hook that answers it counts as failed, and the reason is never shown. */
function refusalReason(exitCode: number, stdout: string): string | undefined {
  const outcome = parseChildOutcome(exitCode, stdout);
  if (outcome.blocked !== undefined) return outcome.blocked;
  if (outcome.ask !== undefined) return `${outcome.ask}\n${QUESTION_HELP}`;
  return undefined;
}

function parsePreToolUseInvocations(
  pluginRoot: string,
  scripts: readonly string[],
): HookInvocation[] | null {
  const invocations: HookInvocation[] = [];
  for (const candidate of scripts) {
    const normalized = candidate.replaceAll("\\", "/");
    if (!Object.hasOwn(IN_PROCESS_HOOKS, normalized)) return null;
    resolveTarget(pluginRoot, normalized);
    invocations.push({
      script: normalized,
      hook: IN_PROCESS_HOOKS[normalized as keyof typeof IN_PROCESS_HOOKS],
    });
  }
  return invocations.length > 0 ? invocations : null;
}

function canRunHooksInProcess(pluginRoot: string, invocations: readonly HookInvocation[]): boolean {
  let sameInstallRoot = false;
  try {
    sameInstallRoot =
      realpathSync.native(pluginRoot) === realpathSync.native(resolve(import.meta.dir, "../.."));
  } catch {
    return false;
  }
  if (!sameInstallRoot) return false;
  if (!existsSync(join(pluginRoot, "src", "lib", "hook-runtime.ts"))) return false;
  for (const { script } of invocations) {
    const resolved = resolveTarget(pluginRoot, script);
    if (resolved !== join(pluginRoot, ...script.split("/"))) return false;
  }
  return true;
}

function dedupeInvocations(invocations: readonly HookInvocation[]): HookInvocation[] {
  const seen = new Set<InProcessHook>();
  const unique: HookInvocation[] = [];
  for (const item of invocations) {
    if (seen.has(item.hook)) continue;
    seen.add(item.hook);
    unique.push(item);
  }
  return unique;
}

async function finishPreToolUse(
  order: readonly InProcessHook[],
  asksByHook: ReadonlyMap<InProcessHook, readonly string[]>,
  contextsByHook: ReadonlyMap<InProcessHook, readonly string[]>,
  blockedReason: string | undefined,
): Promise<never> {
  if (blockedReason !== undefined) {
    await Bun.write(Bun.stderr, `${blockedReason}\n`);
    process.exit(2);
  }

  const allAsks = order.flatMap((h) => asksByHook.get(h) ?? []);
  if (allAsks.length > 0) {
    const reason = allAsks.join("\n") || "A safety check has a question.";
    await Bun.write(Bun.stderr, `${reason}\n${QUESTION_HELP}\n`);
    process.exit(2);
  }

  const allContexts = order.flatMap((h) => contextsByHook.get(h) ?? []);
  if (allContexts.length > 0) {
    await Bun.write(
      Bun.stdout,
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: allContexts.join("\n"),
        },
      })}\n`,
    );
  }

  process.exit(0);
}

async function runPreToolUseInProcess(
  paths: ReturnType<typeof installedHookPaths>,
  payload: Record<string, unknown>,
  invocations: readonly HookInvocation[],
  codexHome: string,
): Promise<never> {
  const unique = dedupeInvocations(invocations);
  const toolName = typeof payload.tool_name === "string" ? payload.tool_name : "";
  const toolInput = isPlainObject(payload.tool_input) ? payload.tool_input : null;
  const bashCommand =
    toolName === "Bash" && toolInput && typeof toolInput.command === "string"
      ? toolInput.command
      : undefined;

  // Zero-import fast path: commands that safety-net, test-protect, and
  // config-guard never block, ask about, or annotate exit before loading
  // hook-runtime or hook modules.
  if (
    bashCommand !== undefined &&
    !process.env.CC_SAFETY_TEST_CRASH &&
    unique.every(
      ({ hook }) => hook === "safety-net" || hook === "test-protect" || hook === "config-guard",
    ) &&
    isFastSafeBash(bashCommand)
  ) {
    process.exit(0);
  }

  // Set CC_SETTINGS_HOME before loading platform.ts (via hook-runtime.ts or
  // hook modules), since platform.ts captures RUNTIME_DIR and safety-net.ts
  // computes LOG_FILE at module load time.
  process.env.CC_SETTINGS_HOME = paths.dataDir;
  process.env.CC_SETTINGS_SOURCE = paths.pluginRoot;

  // Dynamic imports keep top-level startup free of hook-runtime/platform so
  // minimal adapter checkouts and fallback targets stay self-contained.
  const { captureParsedIO, HookBlocked } = await import("../lib/hook-runtime.ts");

  const failClosedHooks = unique.filter((item) => item.hook === "safety-net");
  const advisoryHooks = unique.filter((item) => {
    if (item.hook === "safety-net") return false;
    if (bashCommand !== undefined) {
      if (item.hook === "config-guard" && !mayHaveConfigWriteOp(bashCommand)) return false;
      if (item.hook === "test-protect" && !mayHaveTestProtectBashOp(bashCommand)) return false;
    }
    return true;
  });

  const runHookModule = async (hook: InProcessHook, io: HookIO): Promise<void> => {
    if (hook === "safety-net") {
      const safetyNet = await import("../hooks/safety-net.ts");
      await safetyNet.main(io);
    } else if (hook === "test-protect") {
      const testProtect = await import("../hooks/test-protect.ts");
      await testProtect.main(io);
    } else if (hook === "config-guard") {
      const configGuard = await import("../hooks/config-guard.ts");
      await configGuard.main(io, (p) => configGuard.isCodexConfig(p, codexHome));
    } else if (hook === "pre-edit-validate") {
      const preEditValidate = await import("../hooks/pre-edit-validate.ts");
      await preEditValidate.main(io);
    }
  };

  const asksByHook = new Map<InProcessHook, string[]>();
  const contextsByHook = new Map<InProcessHook, string[]>();

  // Phase 1: fail-closed hooks run sequentially first so a block stops immediately.
  for (const { hook } of failClosedHooks) {
    const io = captureParsedIO(payload);
    try {
      await runHookModule(hook, io);
    } catch (cause) {
      if (cause instanceof HookBlocked) {
        await Bun.write(Bun.stderr, `${cause.reason}\n`);
        process.exit(2);
      }
      const detail = cause instanceof Error ? cause.message : String(cause);
      await Bun.write(Bun.stderr, `[Safety Net] internal error, failing closed: ${detail}\n`);
      process.exit(2);
    }
    if (io.asks.length > 0) asksByHook.set(hook, io.asks);
    if (io.contexts.length > 0) contextsByHook.set(hook, io.contexts);
  }

  // Phase 2: remaining PreToolUse hooks run concurrently (fail-open) and merge in order.
  let blockedReason: string | undefined;
  const phase2Results = await Promise.all(
    advisoryHooks.map(async ({ hook }) => {
      const io = captureParsedIO(payload);
      try {
        await runHookModule(hook, io);
        return {
          hook,
          asks: io.asks,
          contexts: io.contexts,
          blocked: undefined as string | undefined,
        };
      } catch (cause) {
        if (cause instanceof HookBlocked) {
          return { hook, asks: io.asks, contexts: io.contexts, blocked: cause.reason };
        }
        return {
          hook,
          asks: io.asks,
          contexts: io.contexts,
          blocked: undefined as string | undefined,
        };
      }
    }),
  );

  for (const result of phase2Results) {
    if (result.blocked !== undefined && blockedReason === undefined) {
      blockedReason = result.blocked;
    }
    if (result.asks.length > 0) asksByHook.set(result.hook, result.asks);
    if (result.contexts.length > 0) contextsByHook.set(result.hook, result.contexts);
  }

  return await finishPreToolUse(
    unique.map((item) => item.hook),
    asksByHook,
    contextsByHook,
    blockedReason,
  );
}

async function runPreToolUseSubprocess(
  paths: ReturnType<typeof installedHookPaths>,
  raw: string,
  payload: Record<string, unknown>,
  invocations: readonly HookInvocation[],
): Promise<never> {
  const unique = dedupeInvocations(invocations);
  const failClosedHooks = unique.filter((item) => item.hook === "safety-net");
  const advisoryHooks = unique.filter((item) => item.hook !== "safety-net");

  const asksByHook = new Map<InProcessHook, string[]>();
  const contextsByHook = new Map<InProcessHook, string[]>();

  const spawnOne = async (
    script: string,
    hookArgs: string[],
  ): Promise<{ exitCode: number; stdout: string }> => {
    const child = spawnInstalledHook(paths, script, hookArgs, raw, payload, { stdout: "pipe" });
    const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    return { exitCode, stdout };
  };

  // Phase 1: fail-closed hooks run sequentially first so a block, crash, or malformed
  // output stops immediately.
  for (const { script, hook } of failClosedHooks) {
    const { exitCode, stdout } = await spawnOne(script, []);
    const outcome = parseChildOutcome(exitCode, stdout);
    if (outcome.blocked !== undefined) {
      await Bun.write(Bun.stderr, `${outcome.blocked}\n`);
      process.exit(2);
    }
    if (exitCode !== 0 || outcome.malformed) {
      const detail = outcome.malformed ? "malformed hook output" : `exited with code ${exitCode}`;
      await Bun.write(Bun.stderr, `[Safety Net] internal error, failing closed: ${detail}\n`);
      process.exit(2);
    }
    if (outcome.ask !== undefined) asksByHook.set(hook, [outcome.ask]);
    if (outcome.context !== undefined) contextsByHook.set(hook, [outcome.context]);
  }

  // Phase 2: remaining PreToolUse hooks run concurrently (fail-open) and merge in order.
  let blockedReason: string | undefined;
  const phase2Results = await Promise.all(
    advisoryHooks.map(async ({ script, hook }) => {
      try {
        const hookArgs = hook === "config-guard" ? ["codex"] : [];
        const { exitCode, stdout } = await spawnOne(script, hookArgs);
        return { hook, outcome: parseChildOutcome(exitCode, stdout) };
      } catch {
        return { hook, outcome: {} as ChildOutcome };
      }
    }),
  );

  for (const { hook, outcome } of phase2Results) {
    if (outcome.blocked !== undefined && blockedReason === undefined) {
      blockedReason = outcome.blocked;
    }
    if (outcome.ask !== undefined) asksByHook.set(hook, [outcome.ask]);
    if (outcome.context !== undefined) contextsByHook.set(hook, [outcome.context]);
  }

  return await finishPreToolUse(
    unique.map((item) => item.hook),
    asksByHook,
    contextsByHook,
    blockedReason,
  );
}

try {
  const [script, ...args] = process.argv.slice(2);
  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  const paths = installedHookPaths(
    "codex-hook.ts",
    join(codexHome, "plugins", "data", "darkroom-cc-settings"),
    process.env.PLUGIN_ROOT ?? process.env.CLAUDE_PLUGIN_ROOT,
  );
  if (!script) throw new Error("missing relative script target");
  const raw = await Bun.stdin.text();
  const payload = parseHookObject(raw);
  resolveTarget(paths.pluginRoot, script);

  const invocations = parsePreToolUseInvocations(paths.pluginRoot, [script, ...args]);
  if (invocations !== null) {
    if (canRunHooksInProcess(paths.pluginRoot, invocations)) {
      await runPreToolUseInProcess(paths, payload, invocations, codexHome);
    }
    await runPreToolUseSubprocess(paths, raw, payload, invocations);
  }

  const child = spawnInstalledHook(paths, script, args, raw, payload, {
    stdout: "pipe",
  });
  const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  const reason = refusalReason(exitCode, stdout);
  if (reason !== undefined) {
    await Bun.write(Bun.stderr, `${reason}\n`);
    process.exit(2);
  }
  if (stdout.length > 0) await Bun.write(Bun.stdout, stdout);
  process.exit(exitCode);
} catch (cause) {
  console.error(`[codex-hook] ${cause instanceof Error ? cause.message : String(cause)}`);
  process.exit(2);
}
