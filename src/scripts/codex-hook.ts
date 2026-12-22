#!/usr/bin/env bun

import { homedir } from "node:os";
import { join } from "node:path";
import {
  installedHookPaths,
  parseHookObject,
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
  const child = spawnInstalledHook(paths, script, args, raw, parseHookObject(raw), {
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
