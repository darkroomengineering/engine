#!/usr/bin/env bun
// Opt-in, cross-host Stop verification gate (Claude Code + Codex).
//
// Activates ONLY when the operator explicitly opts in via ENGINE_STOP_GATE=1
// or ENGINE_STOP_GATE_CMD in env. A repo's `.engine/policy.{json,yaml,yml}`
// can configure `stopGate` (command/maxTries/timeoutSec) or opt out once
// ENGINE_STOP_GATE=1 is set, but can never self-authorize execution on its own.
// Otherwise exits 0 silently with zero subprocesses.
//
// Cross-host protocol:
// - Green / disabled / clean worktree / exhausted -> exit 0, empty stdout & stderr
//   (Codex rejects plain stdout on Stop hooks).
// - Red within `maxTries` -> concise failure tail on stderr, exit 2 (both Claude
//   Code and Codex treat exit 2 + stderr on Stop as "keep working").
// - Do NOT short-circuit on `stop_hook_active === true`: Claude Code sets that
//   flag on the second stop attempt after a Stop hook blocks. Retries are bounded
//   explicitly by the per-session `maxTries` counter stored under `os.tmpdir()`.
//
// Fail-open: malformed stdin, missing command, or any internal error exits 0.

import { writeSync } from "node:fs";
import { readHookInput, runHook } from "../lib/hook-runtime.ts";
import { evaluateStopGate, type StopGateHookPayload } from "../lib/stop-gate.ts";

async function main(): Promise<void> {
  const payload = await readHookInput<StopGateHookPayload>();
  const outcome = await evaluateStopGate({ payload });
  if (outcome.action === "block") {
    writeSync(2, outcome.stderr);
    process.exit(2);
  }
}

if (import.meta.main) await runHook(main);
