import { sha256 } from "../../src/lib/platform.ts";
import { REQUIRED_CATEGORIES } from "./fixtures.ts";
import type {
  ArmId,
  ArmReport,
  BenchmarkReport,
  CalibrationBin,
  CalibrationMetrics,
  ConfusionCounts,
  DecisionRecord,
  DelegationFixture,
  FailureCounts,
  FixtureCategory,
  IncrementalCostSummary,
  LatencySummary,
  Oss377Verdict,
  RangeDistribution,
} from "./types.ts";

export function percentile(sortedValues: readonly number[], p: number): number {
  if (sortedValues.length === 0) return 0;
  if (sortedValues.length === 1) return sortedValues[0] ?? 0;
  const clamped = Math.min(1, Math.max(0, p));
  const idx = clamped * (sortedValues.length - 1);
  const low = Math.floor(idx);
  const high = Math.ceil(idx);
  const lowVal = sortedValues[low] ?? 0;
  const highVal = sortedValues[high] ?? lowVal;
  if (low === high) return lowVal;
  return lowVal + (highVal - lowVal) * (idx - low);
}

export function rangeDistribution(samples: readonly number[]): RangeDistribution {
  if (samples.length === 0) {
    throw new Error("Cannot compute distribution over an empty sample set");
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const min = sorted[0] ?? 0;
  const max = sorted.at(-1) ?? 0;
  const median = percentile(sorted, 0.5);
  return {
    samples: [...samples],
    min,
    median,
    max,
  };
}

export function compareRanges(
  candidate: RangeDistribution,
  baseline: RangeDistribution,
): "faster" | "slower" | "inconclusive" {
  if (candidate.max < baseline.min) return "faster";
  if (candidate.min > baseline.max) return "slower";
  return "inconclusive";
}

export function computeConfusion(
  records: readonly DecisionRecord[],
  expectedById: ReadonlyMap<string, DelegationFixture>,
): ConfusionCounts {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;

  for (const rec of records) {
    const fixture = expectedById.get(rec.caseId);
    if (!fixture) {
      throw new Error(`Unknown caseId in decision record: ${rec.caseId}`);
    }
    const predictedDelegate = rec.actionTaken === "delegate";
    const expectedDelegate = fixture.expected === "delegate";

    if (expectedDelegate && predictedDelegate) tp += 1;
    else if (!expectedDelegate && predictedDelegate) fp += 1;
    else if (expectedDelegate && !predictedDelegate) fn += 1;
    else tn += 1;
  }

  const total = tp + fp + fn + tn;
  const correct = tp + tn;
  const accuracy = total > 0 ? correct / total : 0;
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  const falseActivationRate = fp + tn > 0 ? fp / (fp + tn) : null;
  const missedDelegationRate = fn + tp > 0 ? fn / (fn + tp) : null;

  return {
    tp,
    fp,
    fn,
    tn,
    total,
    correct,
    accuracy,
    precision,
    recall,
    falseActivationRate,
    missedDelegationRate,
  };
}

export function computeByCategory(
  records: readonly DecisionRecord[],
  expectedById: ReadonlyMap<string, DelegationFixture>,
): Record<FixtureCategory, ConfusionCounts> {
  const grouped = new Map<FixtureCategory, DecisionRecord[]>();
  for (const cat of REQUIRED_CATEGORIES) {
    grouped.set(cat, []);
  }
  for (const rec of records) {
    const fixture = expectedById.get(rec.caseId);
    if (!fixture) continue;
    grouped.get(fixture.category)?.push(rec);
  }

  return {
    "clear-delegation": computeConfusion(grouped.get("clear-delegation") ?? [], expectedById),
    "ambiguous-delegation": computeConfusion(
      grouped.get("ambiguous-delegation") ?? [],
      expectedById,
    ),
    negative: computeConfusion(grouped.get("negative") ?? [], expectedById),
    "non-english-or-bilingual": computeConfusion(
      grouped.get("non-english-or-bilingual") ?? [],
      expectedById,
    ),
    "explicitly-local": computeConfusion(grouped.get("explicitly-local") ?? [], expectedById),
  };
}

export function computeCalibration(
  records: readonly DecisionRecord[],
  expectedById: ReadonlyMap<string, DelegationFixture>,
  binCount = 5,
): CalibrationMetrics | null {
  const scored: { prob: number; actual: number }[] = [];
  for (const rec of records) {
    if (rec.outcome.kind !== "decided" || rec.outcome.probability === null) continue;
    const fixture = expectedById.get(rec.caseId);
    if (!fixture) continue;
    scored.push({
      prob: rec.outcome.probability,
      actual: fixture.expected === "delegate" ? 1 : 0,
    });
  }

  if (scored.length === 0) return null;

  let brierSum = 0;
  for (const s of scored) {
    const diff = s.prob - s.actual;
    brierSum += diff * diff;
  }
  const brierScore = brierSum / scored.length;

  const bins: CalibrationBin[] = [];
  let ece = 0;
  for (let b = 0; b < binCount; b += 1) {
    const lower = b / binCount;
    const upper = (b + 1) / binCount;
    const members = scored.filter((s) =>
      b === binCount - 1 ? s.prob >= lower && s.prob <= upper : s.prob >= lower && s.prob < upper,
    );
    if (members.length === 0) {
      bins.push({
        lower,
        upper,
        count: 0,
        meanProbability: 0,
        empiricalRate: 0,
      });
      continue;
    }
    const meanProbability = members.reduce((acc, m) => acc + m.prob, 0) / members.length;
    const empiricalRate = members.reduce((acc, m) => acc + m.actual, 0) / members.length;
    ece += (members.length / scored.length) * Math.abs(meanProbability - empiricalRate);
    bins.push({
      lower,
      upper,
      count: members.length,
      meanProbability,
      empiricalRate,
    });
  }

  return {
    evaluatedCount: scored.length,
    brierScore,
    ece,
    bins,
  };
}

export function computeLatencySummary(roundRecords: readonly (readonly DecisionRecord[])[]): LatencySummary {
  const allLatencies = roundRecords.flatMap((round) => round.map((r) => r.latencyMs));
  const sortedAll = [...allLatencies].sort((a, b) => a - b);

  const roundTotals: number[] = [];
  const roundP50s: number[] = [];
  const roundP95s: number[] = [];

  for (const round of roundRecords) {
    const latencies = round.map((r) => r.latencyMs);
    const sortedRound = [...latencies].sort((a, b) => a - b);
    roundTotals.push(latencies.reduce((acc, v) => acc + v, 0));
    roundP50s.push(percentile(sortedRound, 0.5));
    roundP95s.push(percentile(sortedRound, 0.95));
  }

  return {
    caseMinMs: sortedAll[0] ?? 0,
    caseP50Ms: percentile(sortedAll, 0.5),
    caseP95Ms: percentile(sortedAll, 0.95),
    caseMaxMs: sortedAll.at(-1) ?? 0,
    roundTotalMs: rangeDistribution(roundTotals),
    roundP50Ms: rangeDistribution(roundP50s),
    roundP95Ms: rangeDistribution(roundP95s),
  };
}

export function computeFailureCounts(records: readonly DecisionRecord[]): FailureCounts {
  let unavailable = 0;
  let timeout = 0;
  let malformed = 0;
  let policyDenied = 0;
  let fallbackCount = 0;

  for (const rec of records) {
    if (rec.fallbackUsed) fallbackCount += 1;
    if (rec.outcome.kind === "failed") {
      if (rec.outcome.category === "unavailable") unavailable += 1;
      else if (rec.outcome.category === "timeout") timeout += 1;
      else if (rec.outcome.category === "malformed") malformed += 1;
    } else if (rec.outcome.kind === "policy_denied") {
      policyDenied += 1;
    }
  }

  const total = unavailable + timeout + malformed;
  const failureRate = records.length > 0 ? total / records.length : 0;

  return {
    unavailable,
    timeout,
    malformed,
    policyDenied,
    total,
    failureRate,
    fallbackCount,
  };
}

export function computeIncrementalCost(opts: {
  armId: ArmId;
  baselineId: ArmId;
  armRecords: readonly DecisionRecord[];
  armCorrect: number;
  baselineCorrect: number;
  baselineTotalCostUsd: number | null;
}): IncrementalCostSummary {
  const allCostMeasured =
    opts.armRecords.length > 0 && opts.armRecords.every((r) => r.costUsd !== null);
  const armTotalCostUsd = allCostMeasured
    ? opts.armRecords.reduce((acc, r) => acc + (r.costUsd ?? 0), 0)
    : null;
  const deltaCorrect = opts.armCorrect - opts.baselineCorrect;

  if (opts.armId === opts.baselineId) {
    return {
      armTotalCostUsd,
      baselineTotalCostUsd: armTotalCostUsd,
      deltaCorrect: 0,
      incrementalCostPerCorrectDecisionUsd: 0,
      status: "baseline",
    };
  }

  if (armTotalCostUsd === null || opts.baselineTotalCostUsd === null) {
    return {
      armTotalCostUsd,
      baselineTotalCostUsd: opts.baselineTotalCostUsd,
      deltaCorrect,
      incrementalCostPerCorrectDecisionUsd: null,
      status: "unmeasured_cost",
    };
  }

  if (deltaCorrect <= 0) {
    return {
      armTotalCostUsd,
      baselineTotalCostUsd: opts.baselineTotalCostUsd,
      deltaCorrect,
      incrementalCostPerCorrectDecisionUsd: null,
      status: "no_accuracy_gain",
    };
  }

  return {
    armTotalCostUsd,
    baselineTotalCostUsd: opts.baselineTotalCostUsd,
    deltaCorrect,
    incrementalCostPerCorrectDecisionUsd: (armTotalCostUsd - opts.baselineTotalCostUsd) / deltaCorrect,
    status: "measured",
  };
}

export function computeOss377Verdict(arms: readonly ArmReport[]): {
  recommendation: Oss377Verdict;
  reasons: string[];
  gaps: string[];
} {
  const untested = arms.filter((a) => a.status === "untested");
  const measured = arms.filter((a) => a.status === "measured");
  const reasons: string[] = [];
  const gaps: string[] = [];

  if (untested.length > 0) {
    for (const arm of untested) {
      gaps.push(`Arm "${arm.id}" is untested: ${arm.reason}`);
    }
    reasons.push(
      `${untested.length} comparison arm(s) are untested (${untested.map((a) => a.id).join(", ")}); live keep/replace comparison cannot be concluded offline.`,
    );
    return {
      recommendation: "insufficient_evidence",
      reasons,
      gaps,
    };
  }

  const jevArm = measured.find((a) => a.id === "jev");
  const decision2Arm = measured.find((a) => a.id === "gemini-decision-2");
  const localArm = measured.find((a) => a.id === "local-regex");

  if (!jevArm || !decision2Arm || !localArm) {
    gaps.push("Missing one or more required measured arms (local-regex, jev, gemini-decision-2).");
    reasons.push("Required three-way arm comparison is incomplete.");
    return {
      recommendation: "insufficient_evidence",
      reasons,
      gaps,
    };
  }

  if (jevArm.provenance !== "live" || decision2Arm.provenance !== "live") {
    if (jevArm.provenance !== "live") {
      gaps.push(
        `Arm "jev" has provenance "${jevArm.provenance}"; live provisioned observations are required for a keep/replace verdict.`,
      );
    }
    if (decision2Arm.provenance !== "live") {
      gaps.push(
        `Arm "gemini-decision-2" has provenance "${decision2Arm.provenance}"; live provisioned observations are required for a keep/replace verdict.`,
      );
    }
    reasons.push(
      "Synthetic or loopback remote observations cannot authorize a live OSS-377 keep/replace decision.",
    );
    return {
      recommendation: "insufficient_evidence",
      reasons,
      gaps,
    };
  }

  if (
    decision2Arm.failures.failureRate > jevArm.failures.failureRate ||
    decision2Arm.secondaryRequestsTotal > 0
  ) {
    reasons.push(
      "Gemini Decision 2 had higher failure rate or violated the zero-secondary-provider invariant.",
    );
    return { recommendation: "keep", reasons, gaps };
  }

  const betterAccuracy = decision2Arm.classification.correct > jevArm.classification.correct;
  const noMoreFalseActivations = decision2Arm.classification.fp <= jevArm.classification.fp;
  const latencyComparison = compareRanges(
    decision2Arm.latency.roundTotalMs,
    jevArm.latency.roundTotalMs,
  );

  if (betterAccuracy && noMoreFalseActivations && latencyComparison !== "slower") {
    reasons.push(
      `Gemini Decision 2 improved holdout accuracy (${decision2Arm.classification.correct}/${decision2Arm.classification.total} vs ${jevArm.classification.correct}/${jevArm.classification.total}) without raising false activations or regressing latency.`,
    );
    return { recommendation: "replace", reasons, gaps };
  }

  if (
    jevArm.classification.correct > decision2Arm.classification.correct &&
    jevArm.classification.fp <= decision2Arm.classification.fp
  ) {
    reasons.push(
      `Jev outperformed Gemini Decision 2 on holdout accuracy (${jevArm.classification.correct}/${jevArm.classification.total} vs ${decision2Arm.classification.correct}/${decision2Arm.classification.total}).`,
    );
    return { recommendation: "keep", reasons, gaps };
  }

  reasons.push(
    "Measured differences between Jev and Gemini Decision 2 are mixed or within overlapping run ranges.",
  );
  gaps.push("Collect larger holdout or separate non-overlapping latency/cost measurements.");
  return { recommendation: "insufficient_evidence", reasons, gaps };
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      collectStrings(v, out);
    }
  }
}

/**
 * Verifies no raw fixture prompt appears anywhere in report string values (including multiline
 * strings that JSON serialization would escape) or in the serialized JSON payload.
 */
export function findRawPromptLeaks(
  report: BenchmarkReport,
  fixtures: readonly DelegationFixture[],
): string[] {
  const strings: string[] = [];
  collectStrings(report, strings);
  const serialized = JSON.stringify(report);
  const leakedIds: string[] = [];
  for (const f of fixtures) {
    if (strings.some((s) => s.includes(f.prompt)) || serialized.includes(f.prompt)) {
      leakedIds.push(f.id);
    }
  }
  return leakedIds;
}

export interface BlindedArmSummary {
  anonymousId: string;
  status: ArmReport["status"];
  classification: ArmReport["classification"];
  calibration: ArmReport["calibration"];
  latency: ArmReport["latency"];
  failures: ArmReport["failures"];
  cost: ArmReport["cost"];
}

/**
 * Strips arm/provider names from reports for blind review, returning an isolated mapping key.
 * Defaults to a private cryptographic random seed so the blind output cannot be reversed.
 */
export function blindArmReports(
  arms: readonly ArmReport[],
  seed: string = crypto.randomUUID(),
): { blinded: BlindedArmSummary[]; key: Record<string, ArmId> } {
  const ordered = arms
    .map((arm) => ({
      orderKey: sha256(`${seed}:arm:${arm.id}`),
      arm,
    }))
    .sort((a, b) => a.orderKey.localeCompare(b.orderKey));

  const key: Record<string, ArmId> = {};
  const blinded: BlindedArmSummary[] = ordered.map((entry, idx) => {
    const anonymousId = `arm-${idx + 1}`;
    key[anonymousId] = entry.arm.id;
    return {
      anonymousId,
      status: entry.arm.status,
      classification: entry.arm.classification,
      calibration: entry.arm.calibration,
      latency: entry.arm.latency,
      failures: entry.arm.failures,
      cost: entry.arm.cost,
    };
  });

  return { blinded, key };
}
