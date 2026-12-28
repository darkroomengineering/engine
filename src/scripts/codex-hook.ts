#!/usr/bin/env bun

import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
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

type InProcessHook = (typeof IN_PROCESS_HOOKS)[keyof typeof IN_PROCESS_HOOKS];

interface HookInvocation {
  script: string;
  hook: InProcessHook;
}

const CODEX_PROTECTED_FILES = new Set([
  "hooks.json",
  "config.toml",
  "mcp.json",
  "plugin.json",
  "darkroom.rules",
]);

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

function normalizeForFs(path: string): string {
  return CASE_INSENSITIVE_FS ? path.toLowerCase() : path;
}

function isInsideDir(path: string, dir: string): boolean {
  const rel = relative(normalizeForFs(dir), normalizeForFs(path));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Resolve symlinks across both existing paths and missing tails (including dangling
 *  symlinks pointing into protected directories whose target file does not exist yet). */
function canonicalizePath(inputPath: string, maxSymlinks = 40): string {
  let current = resolve(inputPath);
  for (let depth = 0; depth < maxSymlinks; depth++) {
    try {
      return realpathSync.native(current);
    } catch {
      // Walk up to find either an existing ancestor or a dangling symlink.
    }
    let cursor = current;
    const tail: string[] = [];
    let expandedSymlink = false;
    while (true) {
      try {
        const stat = lstatSync(cursor);
        if (stat.isSymbolicLink()) {
          const linkTarget = readlinkSync(cursor);
          const resolvedTarget = isAbsolute(linkTarget)
            ? linkTarget
            : resolve(dirname(cursor), linkTarget);
          current = tail.length > 0 ? join(resolvedTarget, ...tail) : resolvedTarget;
          expandedSymlink = true;
          break;
        }
        const realAncestor = realpathSync.native(cursor);
        return tail.length > 0 ? join(realAncestor, ...tail) : realAncestor;
      } catch {
        const parent = dirname(cursor);
        if (parent === cursor) return current;
        tail.unshift(basename(cursor));
        cursor = parent;
      }
    }
    if (!expandedSymlink) break;
  }
  return current;
}

function matchesProtectedConfigPath(path: string, codexHomeRoots: readonly string[]): boolean {
  const parts = path.split(/[/\\]+/).map((part) => part.toLowerCase());
  const file = parts.at(-1);
  if (file === ".mcp.json" || parts.includes(".claude-plugin") || parts.includes(".codex-plugin")) {
    return true;
  }
  if (file === undefined || !CODEX_PROTECTED_FILES.has(file)) return false;
  if (parts.includes(".codex")) return true;
  const resolved = resolve(path);
  return codexHomeRoots.some((root) => isInsideDir(resolved, root));
}

function isCodexProtectedConfig(path: string, codexHomeRoots: readonly string[]): boolean {
  if (matchesProtectedConfigPath(path, codexHomeRoots)) return true;
  const canonical = canonicalizePath(path);
  return canonical !== path && matchesProtectedConfigPath(canonical, codexHomeRoots);
}

function codexHomeRootsFor(codexHome: string): string[] {
  const resolved = resolve(codexHome);
  const canonical = canonicalizePath(resolved);
  return canonical === resolved ? [resolved] : [resolved, canonical];
}

interface ChildOutcome {
  blocked?: string;
  ask?: string;
  context?: string;
}

function parseChildOutcome(exitCode: number, stdout: string): ChildOutcome {
  let output: unknown;
  try {
    output = JSON.parse(stdout);
  } catch {
    return {};
  }
  if (!isPlainObject(output)) return {};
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
  raw: string,
  invocations: readonly HookInvocation[],
  codexHome: string,
): Promise<never> {
  // Set CC_SETTINGS_HOME before loading platform.ts (via hook-runtime.ts or
  // hook modules), since platform.ts captures RUNTIME_DIR and safety-net.ts
  // computes LOG_FILE at module load time.
  process.env.CC_SETTINGS_HOME = paths.dataDir;
  process.env.CC_SETTINGS_SOURCE = paths.pluginRoot;

  // Dynamic imports keep top-level startup free of hook-runtime/platform so
  // minimal adapter checkouts and fallback targets stay self-contained.
  const { captureParsedIO, HookBlocked, parseHookPayload } = await import("../lib/hook-runtime.ts");
  const parsed = parseHookPayload(raw);
  const codexHomeRoots = codexHomeRootsFor(codexHome);

  const unique = dedupeInvocations(invocations);
  const failClosedHooks = unique.filter((item) => item.hook === "safety-net");
  const advisoryHooks = unique.filter((item) => item.hook !== "safety-net");

  const runHookModule = async (hook: InProcessHook, io: HookIO): Promise<void> => {
    if (hook === "safety-net") {
      const safetyNet = await import("../hooks/safety-net.ts");
      await safetyNet.main(io);
    } else if (hook === "test-protect") {
      const testProtect = await import("../hooks/test-protect.ts");
      await testProtect.main(io);
    } else if (hook === "config-guard") {
      const configGuard = await import("../hooks/config-guard.ts");
      await configGuard.main(io, (p) => isCodexProtectedConfig(p, codexHomeRoots));
    } else if (hook === "pre-edit-validate") {
      const preEditValidate = await import("../hooks/pre-edit-validate.ts");
      await preEditValidate.main(io);
    }
  };

  const asksByHook = new Map<InProcessHook, string[]>();
  const contextsByHook = new Map<InProcessHook, string[]>();

  // Phase 1: fail-closed hooks run sequentially first so a block stops immediately.
  for (const { hook } of failClosedHooks) {
    const io = captureParsedIO(parsed);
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
      const io = captureParsedIO(parsed);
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

  const spawnOne = async (script: string): Promise<{ exitCode: number; stdout: string }> => {
    const child = spawnInstalledHook(paths, script, [], raw, payload, { stdout: "pipe" });
    const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    return { exitCode, stdout };
  };

  // Phase 1: fail-closed hooks run sequentially first so a block or crash stops immediately.
  for (const { script, hook } of failClosedHooks) {
    const { exitCode, stdout } = await spawnOne(script);
    const outcome = parseChildOutcome(exitCode, stdout);
    if (outcome.blocked !== undefined) {
      await Bun.write(Bun.stderr, `${outcome.blocked}\n`);
      process.exit(2);
    }
    if (exitCode !== 0) {
      await Bun.write(
        Bun.stderr,
        `[Safety Net] internal error, failing closed: exited with code ${exitCode}\n`,
      );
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
        const { exitCode, stdout } = await spawnOne(script);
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
      await runPreToolUseInProcess(paths, raw, invocations, codexHome);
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
  await Bun.write(Bun.stdout, stdout);
  process.exit(exitCode);
} catch (cause) {
  console.error(`[codex-hook] ${cause instanceof Error ? cause.message : String(cause)}`);
  process.exit(2);
}
