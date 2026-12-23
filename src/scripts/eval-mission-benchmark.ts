#!/usr/bin/env bun
import { z } from "../lib/schema.ts";
import { ModelUsageSchema, RunLedgerEntrySchema, RunUsageSchema } from "../schemas/run-ledger.ts";

const sizes = [1, 3, 5, 10] as const;
export const missionPlan = Array.from({ length: 5 }, () => sizes).flat();

const count = z.int().nonnegative().optional();
// Run Ledger uses additive zero defaults. Missing benchmark observations
// must stay unknown, including when a model supplied only some counters.
const Model = ModelUsageSchema.extend({
  provider: z.enum(["anthropic", "openai", "google", "fleet", "local"]),
  inputTokens: count,
  outputTokens: count,
  cachedTokens: count,
});
const Trial = RunLedgerEntrySchema.extend({
  usage: RunUsageSchema.extend({ models: z.array(Model).default([]) }).optional(),
  metadata: z.object({
    source: z.enum(["synthetic", "public-oss"]),
    revision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    protocol: z.string().regex(/^[a-f0-9]{64}$/),
    workload: z.enum(["supplied-design", "retainer", "review", "optimization"]),
    coupling: z.enum(["independent", "coupled"]),
    workers: z.literal(sizes),
    fanout: z.literal(1),
    waitMs: count,
    reworkTasks: count,
    duplicateTasks: count,
    humanMinutes: z.number().nonnegative().optional(),
    measuredUsage: z.boolean().optional(),
  }),
});
type Trial = z.infer<typeof Trial>;

const Batch = z.strictObject({
  gates: z.array(z.string().trim().min(1)).min(1),
  runs: z.array(Trial).min(1),
});

/** Median and range, or null when any sample is missing: absent data never reads as zero. */
export function distribution(samples: (number | undefined)[]) {
  const values = samples.filter((n) => n !== undefined).sort((a, b) => a - b);
  if (values.length !== samples.length || !values.length) return null;
  const mid = Math.floor(values.length / 2);
  const low = values[Math.floor((values.length - 1) / 2)];
  const high = values[mid];
  const min = values[0];
  const max = values.at(-1);
  if (low === undefined || high === undefined || min === undefined || max === undefined)
    return null;
  return { min, median: (low + high) / 2, max };
}

function summarize(runs: Trial[], gates: Set<string>) {
  const accepted = runs.filter(
    (r) =>
      r.outcome === "succeeded" &&
      r.proofReceipts.length === gates.size &&
      new Set(r.proofReceipts.map((p) => p.gate)).size === gates.size &&
      r.proofReceipts.every((p) => p.verdict === "pass" && gates.has(p.gate)),
  );
  const providers = new Set(runs.flatMap((r) => r.usage?.models.map((m) => m.provider) ?? []));
  const phase = (name: string) =>
    distribution(
      runs.map((r) => {
        const steps = r.steps.filter((step) => step.name === name);
        return steps.length === 1 && steps[0]?.status === "succeeded"
          ? steps[0].durationMs
          : undefined;
      }),
    );
  return {
    trials: runs.length,
    accepted: accepted.length,
    verifiedMs:
      accepted.length === runs.length
        ? distribution(runs.map((r) => r.usage?.wallClockMs || undefined))
        : null,
    setupMs: phase("setup"),
    executionMs: phase("execution"),
    reviewMs: phase("review"),
    waitMs: distribution(runs.map((r) => r.metadata.waitMs)),
    reworkTasks: distribution(runs.map((r) => r.metadata.reworkTasks)),
    duplicateTasks: distribution(runs.map((r) => r.metadata.duplicateTasks)),
    humanMinutes: distribution(runs.map((r) => r.metadata.humanMinutes)),
    costUsd: distribution(runs.map((r) => r.usage?.costUsd)),
    providers: [...providers].map((provider) => {
      const usages = runs.map((r) =>
        r.metadata.measuredUsage
          ? r.usage?.models.filter((m) => m.provider === provider)
          : undefined,
      );
      const tokens = (key: "inputTokens" | "outputTokens" | "cachedTokens") =>
        distribution(
          usages.map((models) => {
            if (!models?.length) return undefined;
            let total = 0;
            for (const model of models) {
              const value = model[key];
              if (value === undefined) return undefined;
              total += value;
            }
            return total;
          }),
        );
      return {
        provider,
        inputTokens: tokens("inputTokens"),
        outputTokens: tokens("outputTokens"),
        cachedTokens: tokens("cachedTokens"),
      };
    }),
  };
}

export function missionBenchmark(input: unknown) {
  const data = Batch.safeParse(input);
  if (!data.success)
    throw new Error("Expected pinned synthetic or public-oss ledger trials with fanout 1");
  const { runs, gates } = data.data;
  const expected = new Set(gates);
  if (expected.size !== gates.length) throw new Error("Duplicate acceptance gate");
  const first = runs[0]?.metadata;
  if (!first) throw new Error("Missing trials");
  const seen = new Set<string>();
  let end = -Infinity;
  for (const [i, run] of runs.entries()) {
    const m = run.metadata;
    if (
      m.source !== first.source ||
      m.revision !== first.revision ||
      m.protocol !== first.protocol ||
      m.workload !== first.workload ||
      m.coupling !== first.coupling
    )
      throw new Error("Use one fixture revision, workload and coupling per comparison");
    const start = Date.parse(run.createdAt);
    if (
      seen.has(run.runId) ||
      start < end ||
      Date.parse(run.updatedAt) <= start ||
      m.workers !== sizes[i % sizes.length]
    )
      throw new Error("Expected distinct, sequential trials in 1, 3, 5, 10 order");
    seen.add(run.runId);
    end = Date.parse(run.updatedAt);
    if ((run.usage?.wallClockMs ?? 0) > end - start)
      throw new Error("Measured time exceeds the trial window");
  }
  const groups = sizes.map((workers) => ({
    workers,
    ...summarize(
      runs.filter((r) => r.metadata.workers === workers),
      expected,
    ),
  }));
  const complete =
    runs.length >= missionPlan.length &&
    runs.length % sizes.length === 0 &&
    groups.every((g) => g.verifiedMs);
  const baseline = groups[0]?.verifiedMs;
  return {
    source: first.source,
    revision: first.revision,
    protocol: first.protocol,
    workload: first.workload,
    coupling: first.coupling,
    fanout: 1,
    complete,
    groups: groups.map((group, i) => {
      const ms = group.verifiedMs;
      const comparison =
        !complete || !ms || !baseline
          ? "inconclusive"
          : i === 0
            ? "baseline"
            : ms.max < baseline.min
              ? "below"
              : ms.min > baseline.max
                ? "above"
                : "inconclusive";
      return { ...group, comparison };
    }),
  };
}

if (import.meta.main) {
  const [cmd, ...extra] = process.argv.slice(2);
  if (extra.length || (cmd !== "--plan" && cmd !== "--summary")) {
    console.error("Usage: eval-mission-benchmark.ts --plan | --summary < batch.json");
    process.exit(2);
  }
  if (cmd === "--plan") console.log(JSON.stringify(missionPlan));
  else {
    try {
      const result = missionBenchmark(JSON.parse(await Bun.stdin.text()));
      console.log(JSON.stringify(result, null, 2));
      if (!result.complete) process.exitCode = 1;
    } catch (error) {
      console.error(error instanceof SyntaxError ? "Invalid batch JSON" : String(error));
      process.exitCode = 2;
    }
  }
}
