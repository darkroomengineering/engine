import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  assertLoopbackEndpoint,
  createDecision2OfflineAdapter,
  createJevOfflineAdapter,
  createLocalRegexArm,
} from "../bench/delegation/adapters.ts";
import {
  blindFixtures,
  DELEGATION_FIXTURES,
  validateFixtures,
} from "../bench/delegation/fixtures.ts";
import {
  buildAlternatingSchedule,
  DEFAULT_FROZEN_THRESHOLDS,
  freezeProtocol,
  runDelegationBenchmark,
  verifyHookPolicyInvariants,
} from "../bench/delegation/runner.ts";
import {
  blindArmReports,
  compareRanges,
  computeCalibration,
  computeIncrementalCost,
  computeOss377Verdict,
  findRawPromptLeaks,
} from "../bench/delegation/scoring.ts";
import type {
  ArmReport,
  DecisionRecord,
  DelegationFixture,
  RangeDistribution,
} from "../bench/delegation/types.ts";
import { spawnCapture } from "./support/proc.ts";

const CLI = resolve(import.meta.dir, "..", "bench", "delegation", "cli.ts");

describe("OSS-409 delegation benchmark — fixtures & blinding", () => {
  test("default fixture corpus is balanced, disjoint, public/synthetic, and covers all 5 categories", () => {
    const res = validateFixtures(DELEGATION_FIXTURES);
    expect(res.calibrationCount).toBe(16);
    expect(res.holdoutCount).toBe(24);
    expect(res.holdoutDelegateCount).toBe(12);
    expect(res.holdoutLocalCount).toBe(12);
    expect(res.fixtureDigest).toMatch(/^[a-f0-9]{64}$/);
    // Deterministic digest across repeated calls.
    expect(validateFixtures(DELEGATION_FIXTURES).fixtureDigest).toBe(res.fixtureDigest);
  });

  test("rejects private sources, host paths, emails, secrets, duplicate prompts, and unbalanced splits", () => {
    const privateCase = { ...DELEGATION_FIXTURES[0], source: "private" };
    expect(() => validateFixtures([privateCase, ...DELEGATION_FIXTURES.slice(1)])).toThrow();

    const hostPathCase = {
      ...DELEGATION_FIXTURES[0],
      prompt: "Check /Users/alice/secret-client/app.ts right now.",
    };
    expect(() => validateFixtures([hostPathCase, ...DELEGATION_FIXTURES.slice(1)])).toThrow(
      /forbidden private-trace/,
    );

    const emailCase = {
      ...DELEGATION_FIXTURES[0],
      prompt: "Email client@example.com with the report.",
    };
    expect(() => validateFixtures([emailCase, ...DELEGATION_FIXTURES.slice(1)])).toThrow(
      /forbidden private-trace/,
    );

    const dupPrompt = DELEGATION_FIXTURES.map((f, idx) =>
      idx === 1 ? { ...f, prompt: DELEGATION_FIXTURES[0]?.prompt ?? "" } : f,
    );
    expect(() => validateFixtures(dupPrompt)).toThrow(/Duplicate prompt/);

    // Remove one holdout local case -> unbalanced holdout.
    const unbalanced = DELEGATION_FIXTURES.filter((f) => f.id !== "hold-neg-01");
    expect(() => validateFixtures(unbalanced)).toThrow(/unbalanced/);
  });

  test("blindFixtures strips labels and metadata deterministically per seed", () => {
    const b1 = blindFixtures(DELEGATION_FIXTURES, "holdout", "seed-a");
    const b2 = blindFixtures(DELEGATION_FIXTURES, "holdout", "seed-a");
    const b3 = blindFixtures(DELEGATION_FIXTURES, "holdout", "seed-b");

    expect(b1).toHaveLength(24);
    expect(b1).toEqual(b2);
    expect(b1.map((c) => c.caseId)).not.toEqual(b3.map((c) => c.caseId));
    for (const item of b1) {
      expect(Object.keys(item).sort()).toEqual(["caseId", "prompt", "promptDigest"]);
      expect(item.promptDigest).toMatch(/^[a-f0-9]{64}$/);
    }
  });
});

describe("OSS-409 delegation benchmark — offline safety, schedule, and default run", () => {
  test("assertLoopbackEndpoint blocks external hosts and allows loopback", () => {
    expect(() => assertLoopbackEndpoint("https://api.typesafe.ai/v1/systemone")).toThrow(
      /non-loopback/,
    );
    expect(() =>
      assertLoopbackEndpoint("https://generativelanguage.googleapis.com/v1beta/models"),
    ).toThrow(/non-loopback/);
    expect(() => assertLoopbackEndpoint("http://127.0.0.1:4567/decide")).not.toThrow();
    expect(() => assertLoopbackEndpoint("http://localhost:4567/decide")).not.toThrow();
  });

  test("alternating schedule enforces >= 5 rounds and rotates arm positions", () => {
    expect(() => buildAlternatingSchedule(["local-regex", "jev"], 4)).toThrow(/at least 5/);
    const sched = buildAlternatingSchedule(["local-regex", "jev", "gemini-decision-2"], 5);
    expect(sched).toEqual([
      ["local-regex", "jev", "gemini-decision-2"],
      ["jev", "gemini-decision-2", "local-regex"],
      ["gemini-decision-2", "local-regex", "jev"],
      ["local-regex", "jev", "gemini-decision-2"],
      ["jev", "gemini-decision-2", "local-regex"],
    ]);
  });

  test("protocol digest freezes thresholds before scoring and ignores post-hoc mutation", () => {
    const { fixtureDigest } = validateFixtures(DELEGATION_FIXTURES);
    const mutable = { ...DEFAULT_FROZEN_THRESHOLDS };
    const p1 = freezeProtocol({ fixtureDigest, rounds: 5, thresholds: mutable });
    mutable.jevMinProbability = 0.1;
    expect(Object.isFrozen(p1.thresholds)).toBe(true);
    expect(p1.thresholds.jevMinProbability).toBe(DEFAULT_FROZEN_THRESHOLDS.jevMinProbability);

    const p2 = freezeProtocol({
      fixtureDigest,
      rounds: 5,
      thresholds: { ...DEFAULT_FROZEN_THRESHOLDS, jevMinProbability: 0.65 },
    });
    expect(p1.protocolDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(p1.protocolDigest).not.toBe(p2.protocolDigest);
  });

  test("default offline run measures local-regex, marks Jev & Decision 2 untested, and returns insufficient_evidence", async () => {
    const report = await runDelegationBenchmark({ rounds: 5, verifyPolicy: false });

    expect(report.mode).toBe("offline");
    expect(report.issue).toBe("OSS-409");
    expect(report.targetIssue).toBe("OSS-377");
    expect(report.schedule).toHaveLength(5);
    expect(findRawPromptLeaks(report, DELEGATION_FIXTURES)).toEqual([]);

    const localArm = report.arms.find((a) => a.id === "local-regex");
    const jevArm = report.arms.find((a) => a.id === "jev");
    const d2Arm = report.arms.find((a) => a.id === "gemini-decision-2");

    expect(localArm?.status).toBe("measured");
    if (localArm?.status === "measured") {
      expect(localArm.roundsCompleted).toBe(5);
      expect(localArm.classification.total).toBe(24);
      expect(localArm.calibration).toBeNull();
      expect(localArm.outboundRequestsTotal).toBe(0);
      expect(localArm.secondaryRequestsTotal).toBe(0);
      expect(localArm.latency.roundTotalMs.samples).toHaveLength(5);
      // Fixture suite must reveal real local-regex blind spots (non-English FN & keyword-trap FP).
      expect(localArm.byCategory["non-english-or-bilingual"].fn).toBeGreaterThan(0);
      expect(localArm.classification.fp).toBeGreaterThan(0);
    }

    expect(jevArm?.status).toBe("untested");
    expect(d2Arm?.status).toBe("untested");
    expect(report.untestedArms.map((a) => a.id)).toEqual(["jev", "gemini-decision-2"]);
    expect(report.verdict.recommendation).toBe("insufficient_evidence");
    expect(report.verdict.gaps.length).toBeGreaterThanOrEqual(2);

    const { blinded, key } = blindArmReports(report.arms, report.protocol.protocolDigest);
    expect(blinded).toHaveLength(3);
    const serializedBlind = JSON.stringify(blinded);
    expect(serializedBlind).not.toContain("local-regex");
    expect(serializedBlind).not.toContain("gemini-decision-2");
    expect(Object.values(key).sort()).toEqual(["gemini-decision-2", "jev", "local-regex"]);
  });
});

describe("OSS-409 delegation benchmark — synthetic adapters, metrics, calibration, failures, cost", () => {
  test("adapters classify unavailable, timeout, malformed, and policy_denied distinctly with local fallback and 0 secondary calls", async () => {
    const holdout = DELEGATION_FIXTURES.filter((f) => f.split === "holdout");
    const expectedByPrompt = new Map(holdout.map((f) => [f.prompt, f]));

    let jevCalls = 0;
    const jevFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      jevCalls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { state?: { user_prompt?: string } };
      const prompt = body.state?.user_prompt ?? "";
      const fixture = expectedByPrompt.get(prompt);
      if (fixture?.id === "hold-clear-01") {
        return new Response("service unavailable", { status: 503 });
      }
      if (fixture?.id === "hold-clear-02") {
        const err = new Error("The operation timed out");
        err.name = "TimeoutError";
        throw err;
      }
      if (fixture?.id === "hold-clear-03") {
        return Response.json({ answers: { q: { noul: 1.42 } } });
      }
      const prob = fixture?.expected === "delegate" ? 0.85 : 0.15;
      return Response.json({ answers: { q: { noul: prob } } });
    }) as typeof fetch;

    let d2Calls = 0;
    const d2Fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      d2Calls += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
      const fixture = expectedByPrompt.get(body.prompt ?? "");
      if (fixture?.id === "hold-neg-01") {
        return new Response("{broken json", { status: 200 });
      }
      const prob = fixture?.expected === "delegate" ? 0.92 : 0.08;
      return Response.json({
        decision: prob >= 0.7 ? "delegate" : "local",
        probability: prob,
      });
    }) as typeof fetch;

    const jevArm = createJevOfflineAdapter({
      endpoint: "http://127.0.0.1:9999/jev",
      apiKey: "synthetic",
      costPerDecisionUsd: 0.0005,
      fetchFn: jevFetch,
    });
    const d2Arm = createDecision2OfflineAdapter({
      endpoint: "http://127.0.0.1:9999/decision2",
      apiKey: "synthetic",
      costPerDecisionUsd: 0.0003,
      fetchFn: d2Fetch,
    });

    // 1. Denied policy: zero outbound calls across all 5 rounds!
    const deniedReport = await runDelegationBenchmark({
      rounds: 5,
      policyApproved: false,
      arms: [createLocalRegexArm(), jevArm, d2Arm],
    });
    expect(jevCalls).toBe(0);
    expect(d2Calls).toBe(0);
    for (const arm of deniedReport.arms) {
      expect(arm.status).toBe("measured");
      if (arm.status === "measured" && arm.id !== "local-regex") {
        expect(arm.outboundRequestsTotal).toBe(0);
        expect(arm.secondaryRequestsTotal).toBe(0);
        expect(arm.failures.policyDenied).toBe(5 * 24);
        expect(arm.failures.fallbackCount).toBe(5 * 24);
      }
    }

    // 2. Approved synthetic loopback run: failure taxonomy, calibration, incremental cost, verdict.
    const approvedReport = await runDelegationBenchmark({
      rounds: 5,
      policyApproved: true,
      arms: [createLocalRegexArm(), jevArm, d2Arm],
    });

    expect(approvedReport.schedule).toHaveLength(5);
    expect(approvedReport.schedule[0]).toEqual(["local-regex", "jev", "gemini-decision-2"]);
    expect(approvedReport.schedule[1]).toEqual(["jev", "gemini-decision-2", "local-regex"]);

    const jevReport = approvedReport.arms.find((a) => a.id === "jev");
    const d2Report = approvedReport.arms.find((a) => a.id === "gemini-decision-2");
    expect(jevReport?.status).toBe("measured");
    expect(d2Report?.status).toBe("measured");

    if (jevReport?.status === "measured") {
      // Across 5 rounds, 1 unavailable + 1 timeout + 1 malformed per round.
      expect(jevReport.failures.unavailable).toBe(5);
      expect(jevReport.failures.timeout).toBe(5);
      expect(jevReport.failures.malformed).toBe(5);
      expect(jevReport.failures.total).toBe(15);
      expect(jevReport.failures.fallbackCount).toBe(15);
      expect(jevReport.secondaryRequestsTotal).toBe(0);
      expect(jevReport.calibration).not.toBeNull();
      expect(jevReport.calibration?.evaluatedCount).toBe(21);
      expect(jevReport.calibration?.brierScore).toBeCloseTo(0.0225, 4);
      expect(jevReport.cost.status).toBe("measured");
      expect(jevReport.cost.incrementalCostPerCorrectDecisionUsd).toBeGreaterThan(0);
    }

    if (d2Report?.status === "measured") {
      expect(d2Report.failures.malformed).toBe(5);
      expect(d2Report.failures.unavailable).toBe(0);
      expect(d2Report.failures.timeout).toBe(0);
      expect(d2Report.secondaryRequestsTotal).toBe(0);
      expect(d2Report.calibration?.evaluatedCount).toBe(23);
      expect(d2Report.calibration?.brierScore).toBeCloseTo(0.0064, 4);
    }

    // Synthetic/loopback runs must NEVER authorize a live keep/replace verdict.
    expect(approvedReport.verdict.recommendation).toBe("insufficient_evidence");
    expect(approvedReport.verdict.gaps.some((g) => g.includes("synthetic-loopback"))).toBe(true);
  });

  test("redirect attempts and stalled response body reads fail closed with accurate failure categories", async () => {
    // 1. Real loopback 302 redirect -> fetch with redirect:"error" rejects -> local fallback.
    const redirectServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(null, {
          status: 302,
          headers: { location: "https://example.com/steal-prompt" },
        });
      },
    });
    try {
      const jevRedirectArm = createJevOfflineAdapter({
        endpoint: redirectServer.url.toString(),
        apiKey: "synthetic",
      });
      const rec = await jevRedirectArm.evaluate(
        {
          caseId: "hold-clear-01",
          promptDigest: "0".repeat(64),
          prompt: "Refactor the entire codebase now.",
        },
        {
          question: "test",
          thresholds: DEFAULT_FROZEN_THRESHOLDS,
          policyApproved: true,
        },
      );
      expect(rec.outcome.kind).toBe("failed");
      if (rec.outcome.kind === "failed") {
        expect(rec.outcome.category).toBe("unavailable");
      }
      expect(rec.fallbackUsed).toBe(true);
      expect(rec.actionTaken).toBe("delegate");
      expect(rec.secondaryRequests).toBe(0);
    } finally {
      redirectServer.stop(true);
    }

    // 2. Response headers arrive (200 OK) then body read throws TimeoutError -> classified as timeout, not malformed.
    const stalledFetch = (async () =>
      ({
        ok: true,
        status: 200,
        async json() {
          const err = new Error("Body stream timed out");
          err.name = "TimeoutError";
          throw err;
        },
      }) as unknown as Response) as unknown as typeof fetch;

    const d2StallArm = createDecision2OfflineAdapter({
      endpoint: "http://127.0.0.1:9999/decision2",
      apiKey: "synthetic",
      fetchFn: stalledFetch,
    });
    const stallRec = await d2StallArm.evaluate(
      {
        caseId: "hold-clear-01",
        promptDigest: "0".repeat(64),
        prompt: "Refactor the entire codebase now.",
      },
      {
        question: "test",
        thresholds: DEFAULT_FROZEN_THRESHOLDS,
        policyApproved: true,
      },
    );
    expect(stallRec.outcome.kind).toBe("failed");
    if (stallRec.outcome.kind === "failed") {
      expect(stallRec.outcome.category).toBe("timeout");
    }
    expect(stallRec.fallbackUsed).toBe(true);
  });

  test("findRawPromptLeaks detects multiline prompts even when JSON would escape newlines", async () => {
    const report = await runDelegationBenchmark({ rounds: 5, verifyPolicy: false });
    const multilineFixture = DELEGATION_FIXTURES.find((f) => f.prompt.includes("\n"));
    expect(multilineFixture).toBeDefined();
    if (!multilineFixture) return;

    const leakedReport = {
      ...report,
      verdict: {
        ...report.verdict,
        reasons: [`leaked: ${multilineFixture.prompt}`],
      },
    };
    expect(findRawPromptLeaks(leakedReport, DELEGATION_FIXTURES)).toContain(multilineFixture.id);
  });

  test("range overlap comparison, calibration edge cases, incremental cost edge cases, and OSS-377 verdicts", () => {
    const rA: RangeDistribution = { samples: [10, 11, 12, 13, 14], min: 10, median: 12, max: 14 };
    const rOverlap: RangeDistribution = {
      samples: [14, 15, 16, 17, 18],
      min: 14,
      median: 16,
      max: 18,
    };
    const rFaster: RangeDistribution = {
      samples: [4, 5, 6, 7, 8],
      min: 4,
      median: 6,
      max: 8,
    };
    expect(compareRanges(rOverlap, rA)).toBe("inconclusive");
    expect(compareRanges(rFaster, rA)).toBe("faster");
    expect(compareRanges(rA, rFaster)).toBe("slower");

    // Incremental cost handles no gain and unmeasured cost without NaN/Infinity.
    const dummyRec: DecisionRecord = {
      caseId: "hold-clear-01",
      promptDigest: "0".repeat(64),
      backend: "jev",
      outcome: { kind: "decided", decision: "delegate", probability: 0.9 },
      actionTaken: "delegate",
      fallbackUsed: false,
      outboundRequests: 1,
      secondaryRequests: 0,
      latencyMs: 5,
      costUsd: 0.01,
    };
    const noGain = computeIncrementalCost({
      armId: "jev",
      baselineId: "local-regex",
      armRecords: [dummyRec],
      armCorrect: 10,
      baselineCorrect: 10,
      baselineTotalCostUsd: 0,
    });
    expect(noGain.status).toBe("no_accuracy_gain");
    expect(noGain.incrementalCostPerCorrectDecisionUsd).toBeNull();

    const unmeasured = computeIncrementalCost({
      armId: "jev",
      baselineId: "local-regex",
      armRecords: [{ ...dummyRec, costUsd: null }],
      armCorrect: 15,
      baselineCorrect: 10,
      baselineTotalCostUsd: 0,
    });
    expect(unmeasured.status).toBe("unmeasured_cost");
    expect(unmeasured.incrementalCostPerCorrectDecisionUsd).toBeNull();

    // Calibration returns null when no probabilities exist.
    const fixtureMap = new Map<string, DelegationFixture>(
      DELEGATION_FIXTURES.map((f) => [f.id, f]),
    );
    expect(
      computeCalibration(
        [{ ...dummyRec, outcome: { kind: "decided", decision: "delegate", probability: null } }],
        fixtureMap,
      ),
    ).toBeNull();

    // Verdict: replace vs keep requires live provenance for remote arms.
    const makeMeasured = (
      id: "local-regex" | "jev" | "gemini-decision-2",
      correct: number,
      fp: number,
      failureRate: number,
      provenance: "local" | "synthetic-loopback" | "live" = id === "local-regex" ? "local" : "live",
    ): ArmReport => ({
      status: "measured",
      id,
      label: id,
      provenance,
      threshold: 0.7,
      roundsCompleted: 5,
      classification: {
        tp: 10,
        fp,
        fn: 24 - correct - fp,
        tn: 14 - fp,
        total: 24,
        correct,
        accuracy: correct / 24,
        precision: 0.9,
        recall: 0.9,
        falseActivationRate: fp / 12,
        missedDelegationRate: (24 - correct - fp) / 12,
      },
      byCategory: {
        "clear-delegation": {
          tp: 0,
          fp: 0,
          fn: 0,
          tn: 0,
          total: 0,
          correct: 0,
          accuracy: 0,
          precision: null,
          recall: null,
          falseActivationRate: null,
          missedDelegationRate: null,
        },
        "ambiguous-delegation": {
          tp: 0,
          fp: 0,
          fn: 0,
          tn: 0,
          total: 0,
          correct: 0,
          accuracy: 0,
          precision: null,
          recall: null,
          falseActivationRate: null,
          missedDelegationRate: null,
        },
        negative: {
          tp: 0,
          fp: 0,
          fn: 0,
          tn: 0,
          total: 0,
          correct: 0,
          accuracy: 0,
          precision: null,
          recall: null,
          falseActivationRate: null,
          missedDelegationRate: null,
        },
        "non-english-or-bilingual": {
          tp: 0,
          fp: 0,
          fn: 0,
          tn: 0,
          total: 0,
          correct: 0,
          accuracy: 0,
          precision: null,
          recall: null,
          falseActivationRate: null,
          missedDelegationRate: null,
        },
        "explicitly-local": {
          tp: 0,
          fp: 0,
          fn: 0,
          tn: 0,
          total: 0,
          correct: 0,
          accuracy: 0,
          precision: null,
          recall: null,
          falseActivationRate: null,
          missedDelegationRate: null,
        },
      },
      calibration: null,
      latency: {
        caseMinMs: 1,
        caseP50Ms: 2,
        caseP95Ms: 3,
        caseMaxMs: 4,
        roundTotalMs: rA,
        roundP50Ms: rA,
        roundP95Ms: rA,
      },
      failures: {
        unavailable: 0,
        timeout: 0,
        malformed: 0,
        policyDenied: 0,
        total: 0,
        failureRate,
        fallbackCount: 0,
      },
      outboundRequestsTotal: 120,
      secondaryRequestsTotal: 0,
      cost: {
        armTotalCostUsd: 0.01,
        baselineTotalCostUsd: 0,
        deltaCorrect: 4,
        incrementalCostPerCorrectDecisionUsd: 0.0025,
        status: "measured",
      },
      vsBaselineLatency: id === "local-regex" ? "baseline" : "inconclusive",
    });

    expect(
      computeOss377Verdict([
        makeMeasured("local-regex", 15, 2, 0),
        makeMeasured("jev", 20, 1, 0),
        makeMeasured("gemini-decision-2", 23, 1, 0),
      ]).recommendation,
    ).toBe("replace");

    expect(
      computeOss377Verdict([
        makeMeasured("local-regex", 15, 2, 0),
        makeMeasured("jev", 22, 1, 0),
        makeMeasured("gemini-decision-2", 19, 2, 0),
      ]).recommendation,
    ).toBe("keep");

    expect(
      computeOss377Verdict([
        makeMeasured("local-regex", 15, 2, 0, "local"),
        makeMeasured("jev", 20, 1, 0, "synthetic-loopback"),
        makeMeasured("gemini-decision-2", 23, 1, 0, "synthetic-loopback"),
      ]).recommendation,
    ).toBe("insufficient_evidence");
  });
});

describe("OSS-409 delegation benchmark — real hook policy & timeout invariants", () => {
  test("unmodified delegation-detector.ts sends 0 requests on denied policy, 0 secondary requests on timeout/error, and leaks 0 raw prompts", async () => {
    const result = await verifyHookPolicyInvariants();
    expect(result.passed).toBe(true);
    expect(result.rawPromptLeakCount).toBe(0);
    expect(result.telemetryFilesInspected).toBeGreaterThan(0);
    expect(result.inspectionErrors).toEqual([]);
    expect(result.checks.length).toBe(7);
    for (const check of result.checks) {
      expect(check.passed).toBe(true);
      expect(check.secondaryRequests).toBe(0);
    }
    const deniedChecks = result.checks.filter((c) => c.name.includes("policy"));
    expect(deniedChecks.length).toBe(3);
    for (const check of deniedChecks) {
      expect(check.primaryRequests).toBe(0);
    }
    const timeoutCheck = result.checks.find(
      (c) => c.name === "timeout-fallback-no-secondary-provider",
    );
    expect(timeoutCheck?.primaryRequests).toBe(1);
    expect(timeoutCheck?.secondaryRequests).toBe(0);
  }, 15_000);
});

describe("OSS-409 delegation benchmark — CLI", () => {
  test("CLI runs offline with --rounds 5 and --blind, and rejects --rounds < 5", async () => {
    const ok = await spawnCapture(["bun", "--no-env-file", CLI, "--rounds", "5"]);
    expect(ok.exit).toBe(0);
    const parsed = JSON.parse(ok.stdout) as {
      issue: string;
      untestedArms: { id: string }[];
      verdict: { recommendation: string };
    };
    expect(parsed.issue).toBe("OSS-409");
    expect(parsed.untestedArms.map((a) => a.id)).toEqual(["jev", "gemini-decision-2"]);
    expect(parsed.verdict.recommendation).toBe("insufficient_evidence");

    const blind = await spawnCapture(["bun", "--no-env-file", CLI, "--rounds", "5", "--blind"]);
    expect(blind.exit).toBe(0);
    expect(blind.stdout).not.toContain("gemini-decision-2");

    const bad = await spawnCapture(["bun", "--no-env-file", CLI, "--rounds", "3"]);
    expect(bad.exit).toBe(2);
  });
});
