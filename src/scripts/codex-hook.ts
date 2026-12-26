#!/usr/bin/env bun

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  installedHookPaths,
  parseHookObject,
  resolveTarget,
  spawnInstalledHook,
} from "../lib/installed-hook-runner.ts";
import { isPlainObject } from "../lib/merge-keyed.ts";

const QUESTION_HELP =
  "Codex can't show this question, so the command did not run. Tell the user what it does and why it was stopped. If they want it, they can run it in their own terminal. Do not retry it or reword it to get past this check.";

/** The reason to refuse the tool call, or undefined when the hook did not refuse it.
 *  Codex takes a refusal's reason only from stderr with exit 2. It has no "ask":
 *  a hook that answers it counts as failed, and the reason is never shown. */
function refusalReason(exitCode: number, stdout: string): string | undefined {
  let output: unknown;
  try {
    output = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!isPlainObject(output)) return undefined;
  if (exitCode === 2 && output.decision === "block" && typeof output.reason === "string") {
    return output.reason;
  }
  const specific = output.hookSpecificOutput;
  if (exitCode === 0 && isPlainObject(specific) && specific.permissionDecision === "ask") {
    return `${specific.permissionDecisionReason ?? "A safety check has a question."}\n${QUESTION_HELP}`;
  }
  return undefined;
}

async function runSafetyNetInProcess(
  paths: ReturnType<typeof installedHookPaths>,
  raw: string,
): Promise<never> {
  // Set CC_SETTINGS_HOME before loading platform.ts (via hook-runtime.ts or
  // safety-net.ts), since platform.ts captures RUNTIME_DIR and safety-net.ts
  // computes LOG_FILE at module load time.
  process.env.CC_SETTINGS_HOME = paths.dataDir;
  process.env.CC_SETTINGS_SOURCE = paths.pluginRoot;

  // Dynamic imports keep top-level startup free of hook-runtime/platform so
  // minimal adapter checkouts and fallback targets stay self-contained.
  const [{ captureIO, HookBlocked }, safetyNet] = await Promise.all([
    import("../lib/hook-runtime.ts"),
    import("../hooks/safety-net.ts"),
  ]);

  const io = captureIO(raw);
  try {
    await safetyNet.main(io);
  } catch (cause) {
    if (cause instanceof HookBlocked) {
      await Bun.write(Bun.stderr, `${cause.reason}\n`);
      process.exit(2);
    }
    const detail = cause instanceof Error ? cause.message : String(cause);
    await Bun.write(Bun.stderr, `[Safety Net] internal error, failing closed: ${detail}\n`);
    process.exit(2);
  }

  if (io.asks.length > 0) {
    const reason = io.asks.join("\n") || "A safety check has a question.";
    await Bun.write(Bun.stderr, `${reason}\n${QUESTION_HELP}\n`);
    process.exit(2);
  }
  process.exit(0);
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
  const target = resolveTarget(paths.pluginRoot, script);

  const sameInstallRoot = (() => {
    try {
      return realpathSync(paths.pluginRoot) === realpathSync(resolve(import.meta.dir, "../.."));
    } catch {
      return false;
    }
  })();

  if (
    sameInstallRoot &&
    args.length === 0 &&
    target === join(paths.pluginRoot, "src", "hooks", "safety-net.ts")
  ) {
    await runSafetyNetInProcess(paths, raw);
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
