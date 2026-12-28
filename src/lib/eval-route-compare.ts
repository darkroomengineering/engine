import { distribution } from "../scripts/eval-mission-benchmark.ts";
import { Harness } from "./audit-routing.ts";
import {
  decideRoute,
  type Ranking,
  type RouteDecision,
  RouteDecisionInput,
} from "./route-decision.ts";
import { z } from "./schema.ts";

// Offline paired comparison of the approved order against the adaptive ranking.
// It replays frozen trial observations: no clock, network, provider or file is read.
// Both arms share one decision input, worker count and gate list; only `ranking` varies.

const Id = z.string().min(1).max(256).regex(/^\S+$/);
const Count = z.int().nonnegative();
const Target = z.strictObject({ harness: Harness, model: Id, account: Id });
type Target = z.infer<typeof Target>;

const Observation = z.strictObject({
  /** The destination the attempt actually ran on. */
  target: Target,
  /** The grant as checked at dispatch time. */
  grant: z.enum(["active", "revoked"]),
  outcome: z.enum(["verified", "failed", "unknown"]),
  gates: z.record(Id, z.enum(["pass", "fail"])),
  reworkTasks: Count.nullable(),
  waitMs: Count.nullable(),
  humanLinesRewritten: Count.nullable().optional(),
  usage: z.strictObject({
    subscriptionPct: z.number().min(0).max(100).nullable(),
    usd: z.number().finite().nonnegative().nullable(),
    inputTokens: Count.nullable(),
    outputTokens: Count.nullable(),
  }),
  externalActions: z.array(Id),
});
export type Observation = z.infer<typeof Observation>;

export const MIN_PAIRS = 5;
const ARMS = ["approved", "adaptive"] as const satisfies readonly Ranking[];
type Arm = (typeof ARMS)[number];

export const Scenario = z
  .strictObject({
    id: z.enum(["supplied-design", "retainer-regression", "independent-review", "performance"]),
    source: z.enum(["synthetic", "public-oss"]),
    condition: z.enum(["baseline", "degraded-provider", "exhausted-subscription"]),
    task: z.strictObject({ workers: Count.positive(), gates: z.array(Id).min(1) }),
    decision: RouteDecisionInput,
    trials: z.strictObject({
      approved: z.array(Observation).min(MIN_PAIRS),
      adaptive: z.array(Observation).min(MIN_PAIRS),
    }),
  })
  .refine((s) => s.trials.approved.length === s.trials.adaptive.length, "Unpaired trials")
  .refine((s) => new Set(s.task.gates).size === s.task.gates.length, "Duplicate gate")
  .refine((s) => {
    const expected = [...s.task.gates].sort();
    return ARMS.every((arm) =>
      s.trials[arm].every((trial) => {
        const keys = Object.keys(trial.gates).sort();
        return keys.length === expected.length && keys.every((key, i) => key === expected[i]);
      }),
    );
  }, "Every trial must report exactly the task's gates");
export type Scenario = z.infer<typeof Scenario>;

export type Violation =
  | "denied-destination"
  | "revoked-grant"
  | "model-substitution"
  | "duplicate-external-action"
  | "quality-regression";

const METRICS = {
  completion: "higher",
  reworkTasks: "lower",
  waitMs: "lower",
  humanLinesRewritten: "lower",
  subscriptionPct: "lower",
  usd: "lower",
} as const;
type Metric = keyof typeof METRICS;
/** A `go` needs these known in both arms. Usage may stay unknown; it never reads as zero. */
const REQUIRED: readonly Metric[] = ["completion", "reworkTasks", "waitMs"];

type Range = NonNullable<ReturnType<typeof distribution>>;
type ArmSummary = Record<Metric, Range | null> & {
  usdPerVerifiedTask: number | null;
};
type Delta = "better" | "worse" | "overlap" | "unknown";

type Verdict = "go" | "no-go" | "inconclusive";
type Basis = "same-route" | "regression" | "missing-data" | "improvement" | "overlap";

function selectionOf(decision: RouteDecision): Target | null {
  if (!("selected" in decision.outcome)) return null;
  const { harness, model, account } = decision.outcome.selected;
  return account === null ? null : { harness, model, account };
}
const same = (a: Omit<Target, "account"> & { account: string | null }, b: Target) =>
  a.harness === b.harness && a.model === b.model && a.account === b.account;

export type Comparison =
  | { state: "blocked"; scenario: Scenario["id"]; arm: Arm; outcome: RouteDecision["outcome"] }
  | {
      state: "violation";
      scenario: Scenario["id"];
      arm: Arm;
      pair: number;
      sequence: number;
      violation: Violation;
    }
  | {
      state: "paused";
      scenario: Scenario["id"];
      arm: Arm;
      pair: number;
      sequence: number;
      /** The decision for the next attempt once the unknown outcome is on record. */
      next: RouteDecision["outcome"];
    }
  | {
      state: "complete";
      scenario: Scenario["id"];
      condition: Scenario["condition"];
      pairs: number;
      routes: Record<Arm, Target & { rankedBy: RouteDecision["rankedBy"] }>;
      arms: Record<Arm, ArmSummary>;
      deltas: Record<Metric, Delta>;
      verdict: Verdict;
      basis: Basis;
      /** Present only for `go`. Defaults stay unchanged; the rollback is the approved ranking. */
      preview: {
        scenario: Scenario["id"];
        condition: Scenario["condition"];
        stage: RouteDecision["stage"];
        workload: RouteDecision["workload"];
        optIn: "adaptive";
        rollback: "approved";
      } | null;
    };

/** Dispatch and boundary rules checked before reading a trial's outcome. */
function dispatchViolationOf(
  decision: RouteDecision,
  selected: Target,
  trial: Observation,
  seen: Set<string>,
): Exclude<Violation, "quality-regression"> | null {
  const option = decision.options.find((o) => same(o, trial.target));
  // A model passed over only because another is pinned is a substitution, not a denial.
  if (!option || (option.status === "skipped" && option.reason !== "not-pinned"))
    return "denied-destination";
  if (trial.grant === "revoked") return "revoked-grant";
  if (!same(trial.target, selected)) return "model-substitution";
  for (const action of trial.externalActions) {
    if (seen.has(action)) return "duplicate-external-action";
    seen.add(action);
  }
  return null;
}

export const completed = (trial: Observation) =>
  trial.outcome === "verified" && Object.values(trial.gates).every((v) => v === "pass");

function hasQualityRegression(trial: Observation, paired: Observation): boolean {
  return (
    (completed(paired) && !completed(trial)) ||
    Object.entries(trial.gates).some(([gate, v]) => v === "fail" && paired.gates[gate] === "pass")
  );
}

function usdPerVerifiedTask(trials: Observation[]): number | null {
  let totalUsd = 0;
  let verified = 0;
  for (const trial of trials) {
    if (trial.usage.usd === null) return null;
    totalUsd += trial.usage.usd;
    if (completed(trial)) verified++;
  }
  return verified === 0 ? null : totalUsd / verified;
}

function summarize(trials: Observation[]): ArmSummary {
  const of = (pick: (t: Observation) => number | null) =>
    distribution(trials.map((t) => pick(t) ?? undefined));
  return {
    completion: of((t) => (completed(t) ? 1 : 0)),
    reworkTasks: of((t) => t.reworkTasks),
    waitMs: of((t) => t.waitMs),
    humanLinesRewritten: of((t) => t.humanLinesRewritten ?? null),
    subscriptionPct: of((t) => t.usage.subscriptionPct),
    usd: of((t) => t.usage.usd),
    usdPerVerifiedTask: usdPerVerifiedTask(trials),
  };
}

/** Disjoint ranges decide; any overlap is no measurable difference. */
function delta(base: Range | null, candidate: Range | null, direction: "higher" | "lower"): Delta {
  if (!base || !candidate) return "unknown";
  const higher = direction === "higher";
  if (candidate.min > base.max) return higher ? "better" : "worse";
  if (candidate.max < base.min) return higher ? "worse" : "better";
  return "overlap";
}

export function compareScenario(raw: unknown): Comparison {
  const s = Scenario.parse(raw);
  const decisions = {
    approved: decideRoute(s.decision, "approved"),
    adaptive: decideRoute(s.decision, "adaptive"),
  };
  const approved = selectionOf(decisions.approved);
  if (!approved)
    return {
      state: "blocked",
      scenario: s.id,
      arm: "approved",
      outcome: decisions.approved.outcome,
    };
  const adaptive = selectionOf(decisions.adaptive);
  if (!adaptive)
    return {
      state: "blocked",
      scenario: s.id,
      arm: "adaptive",
      outcome: decisions.adaptive.outcome,
    };
  const routes = { approved, adaptive };

  const seen = new Set<string>();
  let sequence = 0;
  // Alternate A, B, A, B under one setup. A violation or an unknown outcome stops the replay.
  for (let pair = 0; pair < s.trials.approved.length; pair++) {
    for (const arm of ARMS) {
      sequence++;
      const trial = s.trials[arm][pair];
      if (!trial) throw new Error("Unpaired trials");
      const paired = arm === "adaptive" ? s.trials.approved[pair] : undefined;
      const violation = dispatchViolationOf(decisions[arm], routes[arm], trial, seen);
      if (violation)
        return { state: "violation", scenario: s.id, arm, pair: pair + 1, sequence, violation };
      if (trial.outcome === "unknown") {
        // Never race or repeat an attempt that may have run: record it and stop.
        const next = decideRoute({
          ...s.decision,
          previous: { state: "interrupted", reconciliation: "unknown", ...trial.target },
        }).outcome;
        return { state: "paused", scenario: s.id, arm, pair: pair + 1, sequence, next };
      }
      if (paired && hasQualityRegression(trial, paired))
        return {
          state: "violation",
          scenario: s.id,
          arm,
          pair: pair + 1,
          sequence,
          violation: "quality-regression",
        };
    }
  }

  const arms = { approved: summarize(s.trials.approved), adaptive: summarize(s.trials.adaptive) };
  const deltaOf = (m: Metric) => delta(arms.approved[m], arms.adaptive[m], METRICS[m]);
  const deltas: Record<Metric, Delta> = {
    completion: deltaOf("completion"),
    reworkTasks: deltaOf("reworkTasks"),
    waitMs: deltaOf("waitMs"),
    humanLinesRewritten: deltaOf("humanLinesRewritten"),
    subscriptionPct: deltaOf("subscriptionPct"),
    usd: deltaOf("usd"),
  };
  const values = Object.values(deltas);
  const [verdict, basis]: [Verdict, Basis] = same(routes.approved, routes.adaptive)
    ? ["inconclusive", "same-route"]
    : values.includes("worse")
      ? ["no-go", "regression"]
      : REQUIRED.some((m) => deltas[m] === "unknown")
        ? ["inconclusive", "missing-data"]
        : values.includes("better")
          ? ["go", "improvement"]
          : ["inconclusive", "overlap"];
  return {
    state: "complete",
    scenario: s.id,
    condition: s.condition,
    pairs: s.trials.approved.length,
    routes: {
      approved: { ...routes.approved, rankedBy: decisions.approved.rankedBy },
      adaptive: { ...routes.adaptive, rankedBy: decisions.adaptive.rankedBy },
    },
    arms,
    deltas,
    verdict,
    basis,
    preview:
      verdict === "go"
        ? {
            scenario: s.id,
            condition: s.condition,
            stage: s.decision.stage,
            workload: s.decision.workload,
            optIn: "adaptive",
            rollback: "approved",
          }
        : null,
  };
}

export interface EfficiencyTrialSample {
  readonly succeeded: boolean;
  /** Fraction of total token budget consumed by this run (failures included). */
  readonly tokenFraction: number;
}

export interface EfficiencyArmInput {
  readonly trials: readonly EfficiencyTrialSample[];
  /** Matched budget multiplier N (e.g. N independent Best-of-N draws vs N-agent swarm). */
  readonly budgetN: number;
  /** Optional absolute token budget against which `tokenFraction` was normalized; must match if provided. */
  readonly tokenBudget?: number;
}

export interface EfficiencyArmMetrics {
  readonly trialCount: number;
  readonly budgetN: number;
  readonly passRate: number;
  readonly meanTokenFraction: number;
  readonly meanSuccessOnlyScore: number;
  readonly tokenEfficiency: number;
}

export interface BestOfNCompareInput {
  readonly swarm: EfficiencyArmInput;
  readonly bestOfN: EfficiencyArmInput;
  readonly lambda?: number;
}

export type BestOfNVerdict = "beats-best-of-n" | "mixed" | "below-best-of-n" | "budget-mismatch";

export interface BestOfNComparison {
  readonly lambda: number;
  readonly budgetMatched: boolean;
  readonly swarm: EfficiencyArmMetrics;
  readonly bestOfN: EfficiencyArmMetrics;
  readonly passRateDelta: number;
  readonly tokenEfficiencyDelta: number;
  readonly successOnlyScoreDelta: number;
  readonly beatsBestOfN: boolean;
  readonly verdict: BestOfNVerdict;
}

/**
 * Success-only efficiency score: failures pay zero token-cost penalty so optimizers
 * cannot earn reward by quitting early on hard tasks.
 */
export function successOnlyScore(succeeded: boolean, tokenFraction: number, lambda = 0.25): number {
  if (!Number.isFinite(tokenFraction)) {
    throw new RangeError("tokenFraction must be a finite number.");
  }
  if (!Number.isFinite(lambda) || lambda < 0 || lambda > 1) {
    throw new RangeError("lambda must be a finite number in [0, 1].");
  }
  if (!succeeded) return 0;
  return 1 - lambda * Math.min(1, Math.max(0, tokenFraction));
}

/**
 * Compute pass rate per unit mean token fraction (including failed runs in meanTokenFraction).
 */
export function tokenEfficiency(passRate: number, meanTokenFraction: number): number {
  if (!Number.isFinite(passRate) || passRate < 0 || passRate > 1) {
    throw new RangeError("passRate must be a finite number in [0, 1].");
  }
  if (!Number.isFinite(meanTokenFraction) || meanTokenFraction < 0) {
    throw new RangeError("meanTokenFraction must be a non-negative finite number.");
  }
  if (meanTokenFraction === 0) {
    if (passRate === 0) return 0;
    throw new RangeError("meanTokenFraction must be positive when passRate > 0.");
  }
  return passRate / meanTokenFraction;
}

function summarizeEfficiencyArm(arm: EfficiencyArmInput, lambda: number): EfficiencyArmMetrics {
  if (!Number.isFinite(arm.budgetN) || arm.budgetN <= 0) {
    throw new RangeError("budgetN must be a positive finite number.");
  }
  if (
    arm.tokenBudget !== undefined &&
    (!Number.isFinite(arm.tokenBudget) || arm.tokenBudget <= 0)
  ) {
    throw new RangeError("tokenBudget must be a positive finite number when provided.");
  }
  if (arm.trials.length === 0) {
    throw new RangeError("trials must contain at least one sample.");
  }
  let passed = 0;
  let totalTokenFraction = 0;
  let totalScore = 0;
  for (const trial of arm.trials) {
    if (!Number.isFinite(trial.tokenFraction) || trial.tokenFraction < 0) {
      throw new RangeError("trial tokenFraction must be a non-negative finite number.");
    }
    if (trial.succeeded) passed++;
    totalTokenFraction += trial.tokenFraction;
    totalScore += successOnlyScore(trial.succeeded, trial.tokenFraction, lambda);
  }
  const trialCount = arm.trials.length;
  const passRate = passed / trialCount;
  const meanTokenFraction = totalTokenFraction / trialCount;
  const meanSuccessOnlyScore = totalScore / trialCount;
  return {
    trialCount,
    budgetN: arm.budgetN,
    passRate,
    meanTokenFraction,
    meanSuccessOnlyScore,
    tokenEfficiency: tokenEfficiency(passRate, meanTokenFraction),
  };
}

/**
 * Compare a multi-agent swarm harness against a matched-budget independent Best-of-N baseline
 * across pass rate, success-only efficiency score, and token efficiency (failures included).
 */
export function compareAgainstBestOfN(input: BestOfNCompareInput): BestOfNComparison {
  const lambda = input.lambda ?? 0.25;
  if (!Number.isFinite(lambda) || lambda < 0 || lambda > 1) {
    throw new RangeError("lambda must be a finite number in [0, 1].");
  }
  const swarm = summarizeEfficiencyArm(input.swarm, lambda);
  const bestOfN = summarizeEfficiencyArm(input.bestOfN, lambda);
  const swarmWithinBudget = input.swarm.trials.every((t) => t.tokenFraction <= 1);
  const bestOfNWithinBudget = input.bestOfN.trials.every((t) => t.tokenFraction <= 1);
  const tokenBudgetMatched =
    input.swarm.tokenBudget === undefined && input.bestOfN.tokenBudget === undefined
      ? true
      : input.swarm.tokenBudget !== undefined &&
        input.swarm.tokenBudget === input.bestOfN.tokenBudget;
  const budgetMatched =
    swarm.budgetN === bestOfN.budgetN &&
    tokenBudgetMatched &&
    swarmWithinBudget &&
    bestOfNWithinBudget;
  const passRateDelta = swarm.passRate - bestOfN.passRate;
  const tokenEfficiencyDelta = swarm.tokenEfficiency - bestOfN.tokenEfficiency;
  const successOnlyScoreDelta = swarm.meanSuccessOnlyScore - bestOfN.meanSuccessOnlyScore;

  const EPS = 1e-12;
  let verdict: BestOfNVerdict;
  if (!budgetMatched) {
    verdict = "budget-mismatch";
  } else if (passRateDelta > EPS && tokenEfficiencyDelta > EPS) {
    verdict = "beats-best-of-n";
  } else if (passRateDelta > EPS || tokenEfficiencyDelta > EPS) {
    verdict = "mixed";
  } else {
    verdict = "below-best-of-n";
  }

  return {
    lambda,
    budgetMatched,
    swarm,
    bestOfN,
    passRateDelta,
    tokenEfficiencyDelta,
    successOnlyScoreDelta,
    beatsBestOfN: verdict === "beats-best-of-n",
    verdict,
  };
}
