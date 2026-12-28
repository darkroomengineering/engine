import { describe, expect, test } from "bun:test";
import {
  compareAgainstBestOfN,
  successOnlyScore,
  tokenEfficiency,
} from "../src/lib/eval-route-compare.ts";

describe("successOnlyScore", () => {
  test("failed trials always score 0 regardless of token fraction or lambda", () => {
    expect(successOnlyScore(false, 0)).toBe(0);
    expect(successOnlyScore(false, 0.2)).toBe(0);
    expect(successOnlyScore(false, 1.0)).toBe(0);
    expect(successOnlyScore(false, 2.5)).toBe(0);
    expect(successOnlyScore(false, 0.9, 1.0)).toBe(0);
    expect(successOnlyScore(false, 0.01, 0.5)).toBe(0);
  });

  test("passing trials apply lambda penalty clamped to [0, 1]", () => {
    expect(successOnlyScore(true, 0)).toBe(1);
    expect(successOnlyScore(true, 0.4)).toBeCloseTo(0.9, 10);
    expect(successOnlyScore(true, 1)).toBeCloseTo(0.75, 10);
    expect(successOnlyScore(true, 1.8)).toBeCloseTo(0.75, 10);
    expect(successOnlyScore(true, -0.5)).toBe(1);
    expect(successOnlyScore(true, 0.5, 0.5)).toBeCloseTo(0.75, 10);
    expect(successOnlyScore(true, 0.8, 0)).toBe(1);
  });

  test("rejects non-finite tokenFraction or out-of-range lambda", () => {
    expect(() => successOnlyScore(true, Number.NaN)).toThrow(RangeError);
    expect(() => successOnlyScore(true, Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => successOnlyScore(true, 0.5, -0.1)).toThrow(RangeError);
    expect(() => successOnlyScore(true, 0.5, 1.1)).toThrow(RangeError);
  });
});

describe("tokenEfficiency", () => {
  test("computes passRate / meanTokenFraction with failures included", () => {
    expect(tokenEfficiency(0.8, 0.4)).toBeCloseTo(2.0, 10);
    expect(tokenEfficiency(0.5, 1.0)).toBeCloseTo(0.5, 10);
    expect(tokenEfficiency(0, 0.5)).toBe(0);
    expect(tokenEfficiency(0, 0)).toBe(0);
  });

  test("rejects invalid passRate or non-positive token fraction on positive passRate", () => {
    expect(() => tokenEfficiency(-0.1, 0.5)).toThrow(RangeError);
    expect(() => tokenEfficiency(1.1, 0.5)).toThrow(RangeError);
    expect(() => tokenEfficiency(0.5, -0.1)).toThrow(RangeError);
    expect(() => tokenEfficiency(0.5, 0)).toThrow(RangeError);
  });
});

describe("compareAgainstBestOfN", () => {
  test("marks beats-best-of-n when matched-budget swarm improves pass rate and efficiency", () => {
    const result = compareAgainstBestOfN({
      swarm: {
        budgetN: 4,
        trials: [
          { succeeded: true, tokenFraction: 0.4 },
          { succeeded: true, tokenFraction: 0.5 },
          { succeeded: true, tokenFraction: 0.5 },
          { succeeded: false, tokenFraction: 0.6 },
        ],
      },
      bestOfN: {
        budgetN: 4,
        trials: [
          { succeeded: true, tokenFraction: 0.8 },
          { succeeded: true, tokenFraction: 0.8 },
          { succeeded: false, tokenFraction: 0.8 },
          { succeeded: false, tokenFraction: 0.8 },
        ],
      },
    });

    expect(result.budgetMatched).toBe(true);
    expect(result.verdict).toBe("beats-best-of-n");
    expect(result.beatsBestOfN).toBe(true);
    expect(result.swarm.passRate).toBeCloseTo(0.75, 10);
    expect(result.swarm.meanTokenFraction).toBeCloseTo(0.5, 10);
    expect(result.swarm.tokenEfficiency).toBeCloseTo(1.5, 10);
    // Success-only mean score: ((1 - 0.1) + (1 - 0.125) + (1 - 0.125) + 0) / 4 = 2.65 / 4 = 0.6625
    expect(result.swarm.meanSuccessOnlyScore).toBeCloseTo(0.6625, 10);
    expect(result.bestOfN.passRate).toBeCloseTo(0.5, 10);
    expect(result.bestOfN.tokenEfficiency).toBeCloseTo(0.625, 10);
    expect(result.passRateDelta).toBeCloseTo(0.25, 10);
    expect(result.tokenEfficiencyDelta).toBeCloseTo(0.875, 10);
    expect(result.successOnlyScoreDelta).toBeGreaterThan(0);
  });

  test("rejects unmatched budget comparisons even when swarm pass rate is higher (no N=1 loophole)", () => {
    const result = compareAgainstBestOfN({
      swarm: {
        budgetN: 4,
        trials: [
          { succeeded: true, tokenFraction: 0.5 },
          { succeeded: true, tokenFraction: 0.5 },
        ],
      },
      bestOfN: {
        budgetN: 1,
        trials: [
          { succeeded: true, tokenFraction: 0.5 },
          { succeeded: false, tokenFraction: 0.5 },
        ],
      },
    });

    expect(result.budgetMatched).toBe(false);
    expect(result.beatsBestOfN).toBe(false);
    expect(result.verdict).toBe("budget-mismatch");
  });

  test("rejects over-budget trials (tokenFraction > 1) as budget-mismatch even when budgetN matches", () => {
    const result = compareAgainstBestOfN({
      swarm: {
        budgetN: 4,
        trials: [
          { succeeded: true, tokenFraction: 1.2 },
          { succeeded: true, tokenFraction: 0.4 },
        ],
      },
      bestOfN: {
        budgetN: 4,
        trials: [
          { succeeded: true, tokenFraction: 0.9 },
          { succeeded: false, tokenFraction: 0.9 },
        ],
      },
    });

    expect(result.budgetMatched).toBe(false);
    expect(result.beatsBestOfN).toBe(false);
    expect(result.verdict).toBe("budget-mismatch");
  });

  test("rejects mismatched absolute tokenBudget values as budget-mismatch", () => {
    const result = compareAgainstBestOfN({
      swarm: {
        budgetN: 4,
        tokenBudget: 200_000,
        trials: [
          { succeeded: true, tokenFraction: 0.4 },
          { succeeded: true, tokenFraction: 0.4 },
        ],
      },
      bestOfN: {
        budgetN: 4,
        tokenBudget: 100_000,
        trials: [
          { succeeded: true, tokenFraction: 0.8 },
          { succeeded: false, tokenFraction: 0.8 },
        ],
      },
    });

    expect(result.budgetMatched).toBe(false);
    expect(result.beatsBestOfN).toBe(false);
    expect(result.verdict).toBe("budget-mismatch");
  });

  test("flags mixed when higher token efficiency comes from quitting early with lower pass rate", () => {
    const result = compareAgainstBestOfN({
      swarm: {
        budgetN: 4,
        trials: [
          { succeeded: true, tokenFraction: 0.2 },
          { succeeded: false, tokenFraction: 0.2 },
        ],
      },
      bestOfN: {
        budgetN: 4,
        trials: [
          { succeeded: true, tokenFraction: 0.8 },
          { succeeded: true, tokenFraction: 0.8 },
        ],
      },
    });

    expect(result.passRateDelta).toBeLessThan(0);
    expect(result.tokenEfficiencyDelta).toBeGreaterThan(0);
    expect(result.beatsBestOfN).toBe(false);
    expect(result.verdict).toBe("mixed");
  });

  test("does not count equal pass rate with earlier failure quits as beating Best-of-N", () => {
    const result = compareAgainstBestOfN({
      swarm: {
        budgetN: 4,
        trials: [
          { succeeded: true, tokenFraction: 0.8 },
          { succeeded: true, tokenFraction: 0.8 },
          { succeeded: false, tokenFraction: 0.1 },
          { succeeded: false, tokenFraction: 0.1 },
        ],
      },
      bestOfN: {
        budgetN: 4,
        trials: [
          { succeeded: true, tokenFraction: 0.8 },
          { succeeded: true, tokenFraction: 0.8 },
          { succeeded: false, tokenFraction: 0.8 },
          { succeeded: false, tokenFraction: 0.8 },
        ],
      },
    });

    expect(result.passRateDelta).toBe(0);
    expect(result.tokenEfficiencyDelta).toBeGreaterThan(0);
    expect(result.successOnlyScoreDelta).toBe(0);
    expect(result.beatsBestOfN).toBe(false);
    expect(result.verdict).toBe("mixed");
  });

  test("ignores floating-point rounding noise when token efficiency is mathematically equal", () => {
    // Both arms have exact mathematical efficiency = 2.0 (0.8/0.4 vs 0.3/0.15),
    // where IEEE-754 summation of [0.1, 0.2] x 5 produces a ~4.44e-16 positive delta.
    const result = compareAgainstBestOfN({
      swarm: {
        budgetN: 4,
        trials: [
          { succeeded: true, tokenFraction: 0.4 },
          { succeeded: true, tokenFraction: 0.4 },
          { succeeded: true, tokenFraction: 0.4 },
          { succeeded: true, tokenFraction: 0.4 },
          { succeeded: false, tokenFraction: 0.4 },
        ],
      },
      bestOfN: {
        budgetN: 4,
        trials: [
          { succeeded: true, tokenFraction: 0.1 },
          { succeeded: true, tokenFraction: 0.2 },
          { succeeded: true, tokenFraction: 0.1 },
          { succeeded: false, tokenFraction: 0.2 },
          { succeeded: false, tokenFraction: 0.1 },
          { succeeded: false, tokenFraction: 0.2 },
          { succeeded: false, tokenFraction: 0.1 },
          { succeeded: false, tokenFraction: 0.2 },
          { succeeded: false, tokenFraction: 0.1 },
          { succeeded: false, tokenFraction: 0.2 },
        ],
      },
    });

    expect(result.passRateDelta).toBeGreaterThan(0);
    expect(result.tokenEfficiencyDelta).toBeGreaterThan(0);
    expect(result.tokenEfficiencyDelta).toBeLessThan(1e-12);
    expect(result.beatsBestOfN).toBe(false);
    expect(result.verdict).toBe("mixed");
  });

  test("flags below-best-of-n when swarm ties or regresses on both pass rate and efficiency", () => {
    const result = compareAgainstBestOfN({
      swarm: {
        budgetN: 4,
        trials: [
          { succeeded: true, tokenFraction: 0.9 },
          { succeeded: false, tokenFraction: 0.9 },
        ],
      },
      bestOfN: {
        budgetN: 4,
        trials: [
          { succeeded: true, tokenFraction: 0.7 },
          { succeeded: false, tokenFraction: 0.7 },
        ],
      },
    });

    expect(result.beatsBestOfN).toBe(false);
    expect(result.verdict).toBe("below-best-of-n");
  });

  test("validates input arms", () => {
    expect(() =>
      compareAgainstBestOfN({
        swarm: { budgetN: 0, trials: [{ succeeded: true, tokenFraction: 0.5 }] },
        bestOfN: { budgetN: 4, trials: [{ succeeded: true, tokenFraction: 0.5 }] },
      }),
    ).toThrow(RangeError);
    expect(() =>
      compareAgainstBestOfN({
        swarm: { budgetN: 4, trials: [] },
        bestOfN: { budgetN: 4, trials: [{ succeeded: true, tokenFraction: 0.5 }] },
      }),
    ).toThrow(RangeError);
    expect(() =>
      compareAgainstBestOfN({
        swarm: { budgetN: 4, trials: [{ succeeded: true, tokenFraction: -0.2 }] },
        bestOfN: { budgetN: 4, trials: [{ succeeded: true, tokenFraction: 0.5 }] },
      }),
    ).toThrow(RangeError);
  });
});
