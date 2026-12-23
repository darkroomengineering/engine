#!/usr/bin/env bun
// Nulla exec probe comparing the Bun+TS PreToolUse hook dispatcher (`bun-baseline`)
// against the compiled Rust + SIMD binary (`rust-simd`) on identical payloads.
// Every invocation asserts the exact protected-behavior exit code and JSON block
// envelope before recording latency.

import { statSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const BUILD = process.env.NULLA_BUILD ?? "rust-simd";
const CACHE = process.env.NULLA_CACHE ?? "cold";
const RUST_BIN = resolve(ROOT, "target", "release", "engine-core");
const BUN_DISPATCH = resolve(ROOT, "src", "hooks", "dispatch.ts");

interface Case {
  name: string;
  payload: string;
  expectExit: number;
}

const SESSION = "00000000-0000-4000-8000-000000000099";

const CASES: readonly Case[] = [
  {
    name: "safe-bash",
    payload: JSON.stringify({
      session_id: SESSION,
      cwd: ROOT,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "git status -sb" },
      tool_use_id: "toolu_1",
    }),
    expectExit: 0,
  },
  {
    name: "safe-edit",
    payload: JSON.stringify({
      session_id: SESSION,
      cwd: ROOT,
      hook_event_name: "PreToolUse",
      tool_name: "Edit",
      tool_input: { file_path: resolve(ROOT, "src", "setup.ts") },
      tool_use_id: "toolu_2",
    }),
    expectExit: 0,
  },
  {
    name: "block-rm-rf",
    payload: JSON.stringify({
      session_id: SESSION,
      cwd: ROOT,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "rm -rf /etc/important" },
      tool_use_id: "toolu_3",
    }),
    expectExit: 2,
  },
  {
    name: "block-force-push",
    payload: JSON.stringify({
      session_id: SESSION,
      cwd: ROOT,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "git push --force origin main" },
      tool_use_id: "toolu_4",
    }),
    expectExit: 2,
  },
];

function commandForBuild(build: string): string[] {
  if (build === "original" || build === "bun-baseline") {
    return [process.execPath, "--no-env-file", BUN_DISPATCH, "PreToolUse"];
  }
  if (build === "local" || build === "rust-simd") {
    return [RUST_BIN, "dispatch", "PreToolUse"];
  }
  throw new Error(`Unknown NULLA_BUILD: ${build}`);
}

function artifactBytesForBuild(build: string): number {
  if (build === "original" || build === "bun-baseline") {
    return statSync(process.execPath).size;
  }
  return statSync(RUST_BIN).size;
}

async function runCase(argv: string[], c: Case): Promise<number> {
  const t0 = performance.now();
  const proc = Bun.spawn(argv, {
    cwd: ROOT,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  proc.stdin.write(c.payload);
  proc.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const elapsed = performance.now() - t0;
  if (exitCode !== c.expectExit) {
    throw new Error(
      `Protected behavior failed for ${BUILD}/${c.name}: expected exit ${c.expectExit}, got ${exitCode} (stdout=${stdout.trim()}, stderr=${stderr.trim()})`,
    );
  }
  if (c.expectExit === 2) {
    const parsed = JSON.parse(stdout.trim()) as { decision?: string; reason?: string };
    if (parsed.decision !== "block" || !parsed.reason) {
      throw new Error(`Invalid block JSON for ${BUILD}/${c.name}: ${stdout.trim()}`);
    }
  }
  return elapsed;
}

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

const argv = commandForBuild(BUILD);
const iterations = CACHE === "warm" ? 3 : 1;
const timings: number[] = [];

for (let round = 0; round < iterations; round++) {
  for (const c of CASES) {
    timings.push(await runCase(argv, c));
  }
}

const coldStart = Number((timings[0] ?? 0).toFixed(3));
const p95Latency = Number(percentile(timings, 95).toFixed(3));
const binarySize = artifactBytesForBuild(BUILD);

console.log(
  JSON.stringify({
    coldStart: { value: coldStart, unit: "ms" },
    p95Latency: { value: p95Latency, unit: "ms" },
    binarySize: { value: binarySize, unit: "bytes" },
    workloadCheck: { value: 1, unit: "count" },
  }),
);
