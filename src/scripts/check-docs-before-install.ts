#!/usr/bin/env bun
// PreToolUse hook — remind to fetch docs before installing packages.
// Triggers on bun add/install/i, npm install/i, npx add, pnpm add/install/i,
// and yarn add.
//
// Reads tool_input.command from the stdin JSON payload. Exits 0 no matter what
// — a regex/string-handling crash here must never block a package install.
//
// Delivery: plain console.log stdout on a PreToolUse hook never reaches the
// model (verified against Claude Code 2.1.220 by a headless marker probe,
// replicated twice — see docs/hooks-reference.md "Sync vs Async Behavior").
// The reminder below is emitted via the hookSpecificOutput.additionalContext
// envelope instead.

import { emitAdditionalContext, readToolInput } from "../lib/hook-runtime.ts";

// Same regex shape as the bash version: match well-known install verbs.
// `bun i`/`npm i` must NOT include the trailing space here — the outer
// `\s` already supplies the single separator after the verb, same as the
// long-form alternatives. Including it (as before) required a SECOND
// whitespace char that a normal single-space invocation never has.
const INSTALL =
  /(bun add|bun install|npm install|npx add|pnpm add|pnpm install|yarn add|bun i|npm i|pnpm i)\s/;
const STRIP_INSTALL =
  /^.*(bun add|bun install|npm install|npx add|pnpm add|pnpm install|yarn add|bun i|npm i|pnpm i)\s+/m;

/** Extract the first non-flag package argument from an install command, or null. */
export function extractInstallPackage(cmd: string): string | null {
  if (!cmd || !INSTALL.test(cmd)) return null;
  // Strip everything up to and including the install verb on its line, then take the first
  // arg. Mirrors the `sed | awk | sed` pipeline in the bash version.
  const stripped = cmd.replace(STRIP_INSTALL, "");
  const firstArg = (stripped.split(/\s+/)[0] ?? "").replace(/@[^/]*$/, "");
  if (!firstArg || firstArg.startsWith("-")) return null;
  return firstArg;
}

if (import.meta.main) {
  try {
    const { command: cmd = "" } = await readToolInput<{ command: string }>();
    const firstArg = extractInstallPackage(cmd);
    if (firstArg) {
      const message = [
        `[Hook] Installing '${firstArg}' — did you fetch docs first?`,
        `  Run: /docs ${firstArg} (or use context7 MCP to get latest API docs)`,
        `  Check your lockfile or package manager registry for the pinned/latest version of ${firstArg}`,
      ].join("\n");
      emitAdditionalContext("PreToolUse", message);
    }
  } catch {
    // fail-open: never block install on a hook bug
  }
}
