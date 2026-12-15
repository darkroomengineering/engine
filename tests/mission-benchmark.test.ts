import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { missionBenchmark, missionPlan } from "../src/scripts/eval-mission-benchmark.ts";

// Illustrative arithmetic for the parser only. No benchmark claims.
function batch() {
  return {
    gates: ["test", "review"],
    runs: missionPlan.map((workers, i) => ({
      runId: `test-${i}`,
      createdAt: new Date(i * 1000).toISOString(),
      updatedAt: new Date(i * 1000 + 999).toISOString(),
      trigger: { kind: "manual" },
      metadata: {
        source: "synthetic",
        revision: "a".repeat(64),
        protocol: "b".repeat(64),
        workload: "review",
        coupling: "independent",
        workers,
        fanout: 1,
        waitMs: 0,
        measuredUsage: true,
      },
      steps: [{ name: "review", durationMs: 3, status: "succeeded" }],
      proofReceipts: [
        { gate: "test", verdict: "pass" },
        { gate: "review", verdict: "pass" },
      ],
      outcome: "succeeded",
      usage: {
        wallClockMs:
          (workers === 1 ? 50 : workers === 3 ? 54 : workers === 5 ? 10 : 100) + Math.floor(i / 4),
        models: [1, 2].map((n) => ({
          provider: "local",
          model: `fixture-${n}`,
          inputTokens: n,
          outputTokens: n,
          cachedTokens: 0,
        })),
      },
    })),
  };
}

test("five alternating rounds compare ranges to one worker, treating touching ranges as inconclusive", () => {
  expect(missionPlan).toEqual(Array(5).fill([1, 3, 5, 10]).flat());
  const report = missionBenchmark(batch());
  expect(report.complete).toBe(true);
  expect(report.groups.map((g) => g.comparison)).toEqual([
    "baseline",
    "inconclusive",
    "below",
    "above",
  ]);
  expect(report.groups[0]).toMatchObject({
    trials: 5,
    accepted: 5,
    verifiedMs: { min: 50, median: 52, max: 54 },
    reviewMs: { median: 3 },
    setupMs: null,
    waitMs: { median: 0 },
    costUsd: null,
    humanMinutes: null,
    providers: [{ provider: "local", inputTokens: { median: 3 } }],
  });
});

test("missing metrics remain unknown and incomplete rounds never support comparisons", () => {
  const data = batch();
  assert(data.runs[0]);
  assert(data.runs[0].usage.models[1]);
  Reflect.deleteProperty(data.runs[0].usage.models[1], "outputTokens");
  const model = missionBenchmark(data).groups[0]?.providers[0];
  expect(model?.inputTokens?.median).toBe(3);
  expect(model?.outputTokens).toBeNull();
  data.runs[0].metadata.measuredUsage = false;
  const partial = missionBenchmark({ ...data, runs: data.runs.slice(0, 1) });
  expect(partial.complete).toBe(false);
  expect(partial.groups[0]?.providers[0]?.inputTokens).toBeNull();
  expect(partial.groups[1]).toMatchObject({ workers: 3, trials: 0, verifiedMs: null });
  expect(partial.groups.every((g) => g.comparison === "inconclusive")).toBe(true);
});

test("CLI distinguishes complete, inconclusive and invalid batches without echoing receipt details", () => {
  const run = (input: unknown) =>
    Bun.spawnSync({
      cmd: [
        process.execPath,
        "--no-env-file",
        "src/scripts/eval-mission-benchmark.ts",
        "--summary",
      ],
      cwd: `${import.meta.dir}/..`,
      stdin: Buffer.from(JSON.stringify(input)),
    });
  const sample = batch();
  assert(sample.runs[0]);
  Object.assign(sample.runs[0], { summary: "do not echo" });
  const full = run(sample);
  expect(full.exitCode).toBe(0);
  expect(full.stdout.toString()).not.toContain("do not echo");
  expect(JSON.parse(full.stdout.toString()).groups[0].accepted).toBe(5);
  expect(run({ ...sample, runs: sample.runs.slice(0, 19) }).exitCode).toBe(1);
  const invalid = run({ "do not echo": true });
  expect(invalid.exitCode).toBe(2);
  expect(invalid.stderr.toString()).not.toContain("do not echo");
});

test("failed, missing, duplicated and uncertain proof or absent timing invalidate the whole comparison", () => {
  for (const override of [
    { outcome: "cancelled" },
    { proofReceipts: [] },
    { usage: {} },
    { proofReceipts: ["test", "test"].map((gate) => ({ gate, verdict: "pass" })) },
    ...["fail", "cannot_tell"].map((verdict) => ({
      proofReceipts: [
        { gate: "test", verdict },
        { gate: "review", verdict: "pass" },
      ],
    })),
  ]) {
    const data = batch();
    assert(data.runs[1]);
    Object.assign(data.runs[1], override);
    const report = missionBenchmark(data);
    expect(report.complete).toBe(false);
    expect(report.groups[1]?.verifiedMs).toBeNull();
    expect(report.groups.every((g) => g.comparison === "inconclusive")).toBe(true);
  }
});

test("rejects private, racing, mixed, overlapping and repeated trials", () => {
  for (const override of [
    { source: "private" },
    { fanout: 2 },
    { revision: "c".repeat(64) },
    { protocol: "d".repeat(64) },
    { coupling: "coupled" },
    { workload: "optimization" },
    { workers: 10 },
  ]) {
    const data = batch();
    assert(data.runs[1]);
    Object.assign(data.runs[1].metadata, override);
    expect(() => missionBenchmark(data)).toThrow();
  }
  for (const override of [
    { runId: "test-0" },
    { createdAt: new Date(1).toISOString() },
    { usage: { wallClockMs: 1000 } },
  ]) {
    const data = batch();
    assert(data.runs[1]);
    Object.assign(data.runs[1], override);
    expect(() => missionBenchmark(data)).toThrow();
  }
});
