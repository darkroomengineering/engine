import { RunLedgerEntrySchema } from "../schemas/run-ledger.ts";
import { compareScenario, completed, type Observation, Scenario } from "./eval-route-compare.ts";
import { decideRoute, type RouteDecision } from "./route-decision.ts";
import {
  ROUTE_RECEIPT_PREFIX,
  RouteDecisionExport,
  routeDecisionPatch,
} from "./route-decision-export.ts";
import { attemptPatch, attemptSummary } from "./run-attempts.ts";

// One reproducible flow: route preview, Fleet scope and budget, the Programa
// timeline receipts, then rollback to the approved order with every check intact.

function trialState(trial: Observation) {
  if (trial.outcome === "unknown") {
    return {
      stopReason: "unknown" as const,
      evidence: "missing" as const,
      runOutcome: "in_progress" as const,
    };
  }
  if (completed(trial)) {
    return {
      stopReason: "completed" as const,
      evidence: "pass" as const,
      runOutcome: "succeeded" as const,
    };
  }
  return {
    stopReason: "error" as const,
    evidence: "fail" as const,
    runOutcome: "failed" as const,
  };
}

/** The harness-native usage shape `attemptPatch` normalizes. Synthetic cache counts are zero. */
function nativeAttempt(order: number, trial: Observation) {
  const input = trial.usage.inputTokens ?? undefined;
  const output = trial.usage.outputTokens ?? undefined;
  const { stopReason, evidence } = trialState(trial);
  const base = { order, retry: order - 1, model: trial.target.model, stopReason, evidence };
  switch (trial.target.harness) {
    case "codex":
      return { ...base, harness: "codex", usage: { input_tokens: input, output_tokens: output } };
    case "claude":
      return {
        ...base,
        harness: "claude",
        usage: {
          input_tokens: input,
          output_tokens: output,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      };
    case "agy":
      return {
        ...base,
        harness: "agy",
        usage: {
          current: { input, output, inputIncludesCache: true, outputIncludesReasoning: true },
        },
      };
  }
}

function spendOf(decision: RouteDecision) {
  const option = decision.options.find((o) => o.status === "selected");
  return option ? { kind: option.price.state, usd: option.price.usd } : null;
}

const held = (decision: RouteDecision) => ({
  kind: decision.outcome.kind,
  reason: decision.outcome.reason,
});

export function routeExample(raw: unknown) {
  const s = Scenario.parse(raw);
  const comparison = compareScenario(s);
  if (comparison.state !== "complete" || !comparison.preview)
    throw new Error("The example needs a scenario whose comparison supports a go verdict");
  const { policy } = s.decision;
  if (!policy) throw new Error("The example needs an approval");
  const [adaptiveTrial] = s.trials.adaptive;
  const [approvedTrial] = s.trials.approved;
  if (!adaptiveTrial || !approvedTrial) throw new Error("Missing trials");

  // Attempt 1 runs on the opt-in preview; attempt 2 runs after rolling back if budget remains.
  const preview = decideRoute(s.decision, comparison.preview.optIn);
  const budgetAfterPreview = s.decision.budget
    ? {
        ...s.decision.budget,
        attemptsUsed: (s.decision.budget.attemptsUsed ?? 0) + 1,
        usd:
          adaptiveTrial.usage.usd === null
            ? s.decision.budget.usd
            : s.decision.budget.usd - adaptiveTrial.usage.usd,
      }
    : undefined;
  const rollback =
    budgetAfterPreview && budgetAfterPreview.usd <= 0
      ? null
      : decideRoute(
          budgetAfterPreview ? { ...s.decision, budget: budgetAfterPreview } : s.decision,
          comparison.preview.rollback,
        );
  const steps = [{ order: 1, decision: preview, trial: adaptiveTrial }];
  if (rollback && "selected" in rollback.outcome) {
    steps.push({ order: 2, decision: rollback, trial: approvedTrial });
  }
  const metadata: Record<string, string> = {};
  for (const { order, decision, trial } of steps) {
    Object.assign(
      metadata,
      routeDecisionPatch(decision, order).metadata,
      attemptPatch(nativeAttempt(order, trial)).metadata,
    );
  }
  const stamp = new Date(s.decision.now).toISOString();
  const lastStep = steps.at(-1);
  const run = RunLedgerEntrySchema.parse({
    runId: `synthetic-${s.id}`,
    createdAt: stamp,
    updatedAt: stamp,
    trigger: { kind: "manual" },
    outcome: lastStep ? trialState(lastStep.trial).runOutcome : "failed",
    metadata,
  });
  const attempts = attemptSummary(run).attempts;
  const timeline = steps.map(({ order }) => {
    const receipt = run.metadata?.[`${ROUTE_RECEIPT_PREFIX}${order}`];
    if (typeof receipt !== "string") throw new Error("Missing route receipt");
    return {
      order,
      route: RouteDecisionExport.parse(JSON.parse(receipt)),
      attempt: attempts.find((attempt) => attempt.order === order) ?? null,
    };
  });

  // Rollback changes the order only. Every permission and history check still holds.
  const approvedDecision = decideRoute(s.decision, "approved");
  const approvedModel = approvedDecision.options.find((o) => o.status === "selected")?.model;
  const recheck = (over: Record<string, unknown>) =>
    held(decideRoute({ ...s.decision, ...over }, "approved"));
  const checks = {
    revokedGrant: recheck({ policy: { ...policy, expiresAt: s.decision.now } }),
    scopeDenied: recheck({
      policy: { ...policy, scope: { version: 1, workloads: { summarization: ["documents"] } } },
    }),
    pinnedUnavailable: recheck({
      pin: approvedModel,
      installs: s.decision.installs.map((entry) => ({
        ...entry,
        models: entry.models.filter((model) => model !== approvedModel),
      })),
    }),
    unknownOutcome: recheck({
      previous: { state: "interrupted", reconciliation: "unknown", ...approvedTrial.target },
    }),
  };

  return {
    scenario: s.id,
    verdict: comparison.verdict,
    outcome: run.outcome,
    defaults: { adaptive: preview.adaptive && (rollback?.adaptive ?? false) },
    fleet: {
      scope: { workload: s.decision.workload, data: s.decision.data },
      budget: s.decision.budget ?? null,
      spend: steps.map(({ order, decision, trial }) => ({
        order,
        kind: spendOf(decision)?.kind ?? "unknown",
        usd: trial.usage.usd,
        subscriptionPct: trial.usage.subscriptionPct,
      })),
    },
    timeline,
    checks,
  };
}
