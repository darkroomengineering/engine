import { z } from "../../src/lib/schema.ts";

export type DelegationDecision = "local" | "delegate";

export type FixtureSplit = "calibration" | "holdout";

export type FixtureCategory =
  | "clear-delegation"
  | "ambiguous-delegation"
  | "negative"
  | "non-english-or-bilingual"
  | "explicitly-local";

export type FixtureSource = "synthetic" | "public-oss";

export type FailureCategory = "unavailable" | "timeout" | "malformed";

export type ArmId = "local-regex" | "jev" | "gemini-decision-2" | (string & {});

export const DelegationFixtureSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  split: z.enum(["calibration", "holdout"]),
  category: z.enum([
    "clear-delegation",
    "ambiguous-delegation",
    "negative",
    "non-english-or-bilingual",
    "explicitly-local",
  ]),
  source: z.enum(["synthetic", "public-oss"]),
  language: z.string().min(2).max(32),
  expected: z.enum(["local", "delegate"]),
  prompt: z.string().min(1),
  rationale: z.string().min(1),
});

export type DelegationFixture = z.infer<typeof DelegationFixtureSchema>;

export interface BlindedCase {
  caseId: string;
  promptDigest: string;
  prompt: string;
}

export interface FrozenThresholds {
  localRegexMinScore: number;
  jevMinProbability: number;
  decision2MinProbability: number;
}

export interface BenchmarkProtocol {
  question: string;
  labels: readonly [DelegationDecision, DelegationDecision];
  thresholds: FrozenThresholds;
  rounds: number;
  fixtureDigest: string;
  protocolDigest: string;
}

/** Tagged union for a single decision backend outcome (no implicit state machines). */
export type DecisionOutcome =
  | {
      kind: "decided";
      decision: DelegationDecision;
      probability: number | null;
      rawScore?: number;
    }
  | {
      kind: "failed";
      category: FailureCategory;
      detail: string;
    }
  | {
      kind: "policy_denied";
      detail: string;
    };

/** Freefall-inspired typed decision record separating validated backend outcome from action taken. */
export interface DecisionRecord {
  caseId: string;
  promptDigest: string;
  backend: ArmId;
  outcome: DecisionOutcome;
  actionTaken: DelegationDecision;
  fallbackUsed: boolean;
  outboundRequests: number;
  secondaryRequests: number;
  latencyMs: number;
  costUsd: number | null;
}

export interface DecisionArmContext {
  question: string;
  thresholds: FrozenThresholds;
  policyApproved: boolean;
}

export type MeasurementProvenance = "local" | "synthetic-loopback" | "live";

export interface MeasuredDecisionArm {
  kind: "measured";
  id: ArmId;
  label: string;
  provenance: MeasurementProvenance;
  producesProbability: boolean;
  threshold: number;
  evaluate: (item: BlindedCase, ctx: DecisionArmContext) => Promise<DecisionRecord>;
}

export interface UntestedDecisionArm {
  kind: "untested";
  id: ArmId;
  label: string;
  producesProbability: boolean;
  threshold: number;
  reason: string;
}

export type DecisionArm = MeasuredDecisionArm | UntestedDecisionArm;

export interface ConfusionCounts {
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  total: number;
  correct: number;
  accuracy: number;
  precision: number | null;
  recall: number | null;
  falseActivationRate: number | null;
  missedDelegationRate: number | null;
}

export interface CalibrationBin {
  lower: number;
  upper: number;
  count: number;
  meanProbability: number;
  empiricalRate: number;
}

export interface CalibrationMetrics {
  evaluatedCount: number;
  brierScore: number;
  ece: number;
  bins: CalibrationBin[];
}

export interface RangeDistribution {
  samples: number[];
  min: number;
  median: number;
  max: number;
}

export interface LatencySummary {
  caseMinMs: number;
  caseP50Ms: number;
  caseP95Ms: number;
  caseMaxMs: number;
  roundTotalMs: RangeDistribution;
  roundP50Ms: RangeDistribution;
  roundP95Ms: RangeDistribution;
}

export interface FailureCounts {
  unavailable: number;
  timeout: number;
  malformed: number;
  policyDenied: number;
  total: number;
  failureRate: number;
  fallbackCount: number;
}

export interface IncrementalCostSummary {
  armTotalCostUsd: number | null;
  baselineTotalCostUsd: number | null;
  deltaCorrect: number;
  incrementalCostPerCorrectDecisionUsd: number | null;
  status: "measured" | "unmeasured_cost" | "no_accuracy_gain" | "baseline";
}

export type ArmReport =
  | {
      status: "measured";
      id: ArmId;
      label: string;
      provenance: MeasurementProvenance;
      threshold: number;
      roundsCompleted: number;
      classification: ConfusionCounts;
      byCategory: Record<FixtureCategory, ConfusionCounts>;
      calibration: CalibrationMetrics | null;
      latency: LatencySummary;
      failures: FailureCounts;
      outboundRequestsTotal: number;
      secondaryRequestsTotal: number;
      cost: IncrementalCostSummary;
      vsBaselineLatency: "baseline" | "faster" | "slower" | "inconclusive";
    }
  | {
      status: "untested";
      id: ArmId;
      label: string;
      threshold: number;
      reason: string;
      classification: null;
      byCategory: null;
      calibration: null;
      latency: null;
      failures: null;
      outboundRequestsTotal: 0;
      secondaryRequestsTotal: 0;
      cost: null;
      vsBaselineLatency: "untested";
    };

export interface PolicyVerificationCheck {
  name: string;
  passed: boolean;
  primaryRequests: number;
  secondaryRequests: number;
  exitCode: number;
  fired: boolean;
  detail: string;
}

export interface PolicyVerificationSummary {
  passed: boolean;
  checks: PolicyVerificationCheck[];
  telemetryFilesInspected: number;
  inspectionErrors: string[];
  rawPromptLeakCount: number;
}

export type Oss377Verdict = "keep" | "replace" | "insufficient_evidence";

export interface BenchmarkReport {
  schemaVersion: 1;
  issue: "OSS-409";
  targetIssue: "OSS-377";
  mode: "offline";
  runtime: {
    bun: string;
    os: string;
    arch: string;
  };
  protocol: BenchmarkProtocol;
  splits: {
    calibrationCount: number;
    holdoutCount: number;
    holdoutDelegateCount: number;
    holdoutLocalCount: number;
  };
  schedule: ArmId[][];
  arms: ArmReport[];
  untestedArms: { id: ArmId; reason: string }[];
  policyVerification: PolicyVerificationSummary | null;
  verdict: {
    recommendation: Oss377Verdict;
    reasons: string[];
    gaps: string[];
  };
}
