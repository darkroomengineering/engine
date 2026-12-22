import { expect, test } from "bun:test";
import { deepStrictEqual } from "node:assert/strict";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { attemptPatch, attemptSummary, AttemptSummarySchema } from "../src/lib/run-attempts.ts";
import { appendRun, getRun, ledgerJsonlPath, recordRun } from "../src/lib/run-ledger.ts";
import { RunLedgerEntrySchema } from "../src/schemas/run-ledger.ts";
import invalid from "./fixtures/run-ledger/attempts-invalid.json";
import valid from "./fixtures/run-ledger/attempts-valid.json";

const base = { order: 1, retry: 0, stopReason: "completed", evidence: "pass" };
const cli = resolve(import.meta.dir, "../src/scripts/run-ledger.ts");
const codex = {
  ...base,
  harness: "codex",
  model: "gpt-6.3-astra",
  usage: {
    input_tokens: 80,
    cached_input_tokens: 20,
    output_tokens: 5,
    reasoning_output_tokens: 2,
  },
};
const claude = {
  ...base,
  harness: "claude",
  model: "claude-opus-5-5",
  usage: {
    input_tokens: 2,
    cache_read_input_tokens: 9000,
    cache_creation_input_tokens: 1000,
    cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 960 },
    output_tokens: 100,
  },
};
const agy = {
  ...base,
  harness: "agy",
  usage: {
    current: {
      input: 60,
      cacheRead: 20,
      cacheWrite: 0,
      output: 3,
      reasoning: 2,
      inputIncludesCache: false,
      outputIncludesReasoning: false,
    },
    cumulative: { input: 235000 },
  },
};
const empty = {
  runId: "synthetic",
  createdAt: valid.updatedAt,
  updatedAt: valid.updatedAt,
  trigger: { kind: "manual" },
  outcome: "in_progress",
};
function summary(raw: unknown) {
  return attemptSummary(RunLedgerEntrySchema.parse({ ...empty, ...attemptPatch(raw) }));
}

test("one equivalent attempt keeps cache and reasoning inside the appropriate totals", () => {
  for (const raw of [
    {
      ...claude,
      usage: {
        input_tokens: 60,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 0,
        output_tokens: 5,
      },
    },
    codex,
    agy,
    {
      ...agy,
      usage: {
        current: {
          input: 80,
          cacheRead: 20,
          output: 5,
          reasoning: 2,
          inputIncludesCache: true,
          outputIncludesReasoning: true,
        },
      },
    },
  ]) {
    expect(summary(raw).totals).toMatchObject({
      inputTokens: 80,
      outputTokens: 5,
      cacheReadTokens: 20,
      totalTokens: 85,
    });
  }
  deepStrictEqual(summary(claude).totals, valid.attempts[0]?.usage);
  deepStrictEqual(summary(codex).totals, valid.attempts[1]?.usage);
  expect(
    summary({ ...codex, usage: { ...codex.usage, cache_write_input_tokens: 2 } }).totals
      .totalTokens,
  ).toBe(87);
});
test("Antigravity cumulative input never substitutes for an absent current count", () => {
  const current = { ...agy.usage.current, input: 2000, cacheRead: 18000 };
  expect(summary({ ...agy, usage: { ...agy.usage, current } }).totals.inputTokens).toBe(20000);
  const missing = summary({
    ...agy,
    stopReason: "interrupted",
    evidence: "missing",
    usage: { cumulative: { input: 235000 } },
  });
  expect(missing.attempts[0]?.outcome).toBe("failed");
  expect(missing.totals.inputTokens).toBeNull();
  expect(missing.totals.totalTokens).toBeNull();
  expect(
    summary({ ...codex, usage: { input_tokens: 0, output_tokens: 0 } }).totals.totalTokens,
  ).toBe(0);
});
test("unknown metrics, running totals and inconsistent counts cannot attest success", () => {
  for (const raw of [
    { ...codex, usage: {} },
    { ...codex, usage: { ...codex.usage, total_token_usage: 123 } },
    { ...codex, usage: { ...codex.usage, reasoning_output_tokens: 6 } },
    { ...codex, usage: { ...codex.usage, cached_input_tokens: 81 } },
    { ...codex, usage: { ...codex.usage, input_tokens: Number.MAX_SAFE_INTEGER } },
    { ...codex, evidence: "missing" },
    { ...codex, stopReason: "some explanation" },
    { ...claude, usage: { ...claude.usage, cache_creation_input_tokens: 1 } },
  ])
    expect(() => attemptPatch(raw)).toThrow();
});
test("the summary accepts only bounded typed fields and excludes local text", () => {
  deepStrictEqual(AttemptSummarySchema.parse(valid), valid);
  expect(AttemptSummarySchema.safeParse(invalid).success).toBe(false);
  for (const key of [
    "prompt",
    "response",
    "command",
    "path",
    "credential",
    "terminalOutput",
    "explanation",
  ]) {
    const data = { [key]: "private synthetic content" };
    expect(AttemptSummarySchema.safeParse({ ...valid, ...data }).success).toBe(false);
    expect(
      AttemptSummarySchema.safeParse({ ...valid, attempts: [{ ...valid.attempts[0], ...data }] })
        .success,
    ).toBe(false);
    expect(
      AttemptSummarySchema.safeParse({ ...valid, totals: { ...valid.totals, ...data } }).success,
    ).toBe(false);
  }
  const patch = attemptPatch({ ...codex, model: "private synthetic content" });
  const result = attemptSummary(
    RunLedgerEntrySchema.parse({
      ...empty,
      ...patch,
      summary: "private synthetic content",
      branch: "private",
      proofReceipts: [{ gate: "private", verdict: "pass", command: "private" }],
    }),
  );
  expect(result.attempts[0]?.model).toBeNull();
  expect(JSON.stringify(result)).not.toContain("private");
});
test("latest 50 attempts are ordered while totals include older attempts and legacy usage", () => {
  const receipts = Array.from(
    { length: 55 },
    (_, n) => attemptPatch({ ...codex, order: 55 - n }).metadata,
  );
  const summary = attemptSummary(
    RunLedgerEntrySchema.parse({
      ...empty,
      metadata: Object.assign({}, ...receipts),
      usage: { inputTokens: 55 * 80 + 12, outputTokens: 55 * 5 + 1, cachedTokens: 55 * 20 },
    }),
  );
  expect(summary.truncated).toBe(5);
  expect(summary.attempts).toHaveLength(50);
  expect(summary.attempts[0]?.order).toBe(6);
  expect(summary.totals.totalTokens).toBe(55 * 85 + 13);
  expect(summary.totals.reasoningTokens).toBe(110);
  const old = attemptSummary(RunLedgerEntrySchema.parse({ ...empty, usage: { inputTokens: 17 } }));
  expect(old.attempts).toEqual([]);
  expect(old.totals).toMatchObject({ inputTokens: 17, outputTokens: null, totalTokens: null });
});

test("CLI redelivery, out-of-order attempts, conflicts and interruption keep one sealed summary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "engine-attempts-"));
  try {
    function invoke(id?: string, payload?: unknown) {
      const result = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          cli,
          id ? "attempt" : "attempts",
          "--json",
          "--dir",
          dir,
          "--run-id",
          "synthetic",
          ...(id ? ["--attempt-id", id, "--input", "-"] : []),
        ],
        { stdin: Buffer.from(JSON.stringify(payload ?? {})), stdout: "pipe", stderr: "pipe" },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return AttemptSummarySchema.parse(JSON.parse(result.stdout.toString()));
    }
    const first = { ...claude, durationMs: 2100, stopReason: "timeout", evidence: "missing" };
    const second = { ...codex, durationMs: 412, order: 2, retry: 1 };
    invoke("second", second);
    invoke("first", first);
    invoke("first", first);
    const run = await getRun("synthetic", dir);
    expect(run?.usage?.inputTokens).toBe(10082);
    const identity = { type: "usage", attemptId: "invalid" };
    await expect(
      appendRun("synthetic", { metadata: { "engineAttemptV1.3": "not JSON" } }, dir, identity),
    ).rejects.toThrow("receipt JSON");
    const mismatch = { ...attemptPatch({ ...second, order: 3 }), usage: { inputTokens: 0 } };
    await expect(appendRun("synthetic", mismatch, dir, identity)).rejects.toThrow("does not match");
    await expect(
      appendRun("synthetic", attemptPatch(second), dir, { type: "usage", attemptId: "different" }),
    ).rejects.toThrow("order");
    await expect(
      appendRun("synthetic", { usage: { inputTokens: 235000 } }, dir, {
        type: "usage",
        attemptId: "first",
      }),
    ).rejects.toThrow("different payload");
    await appendFile(ledgerJsonlPath(dir), '{"broken":');
    deepStrictEqual({ ...invoke(), updatedAt: valid.updatedAt }, valid);
    await recordRun(
      { runId: "synthetic", trigger: { kind: "manual" }, outcome: "in_progress" },
      dir,
    );
    expect(invoke().attempts).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
