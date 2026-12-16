import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  JEV_INSTRUCTIONS,
  JEV_THRESHOLD,
} from "../../src/hooks/delegation-detector.ts";
import { sha256 } from "../../src/lib/platform.ts";
import {
  assertLoopbackEndpoint,
  createLocalRegexArm,
  createUntestedArm,
  DECISION_2_DEFAULT_THRESHOLD,
  LOCAL_REGEX_THRESHOLD,
} from "./adapters.ts";
import { blindFixtures, DELEGATION_FIXTURES, validateFixtures } from "./fixtures.ts";
import {
  compareRanges,
  computeByCategory,
  computeCalibration,
  computeConfusion,
  computeFailureCounts,
  computeIncrementalCost,
  computeLatencySummary,
  computeOss377Verdict,
  findRawPromptLeaks,
} from "./scoring.ts";
import type {
  ArmId,
  ArmReport,
  BenchmarkProtocol,
  BenchmarkReport,
  DecisionArm,
  DecisionRecord,
  DelegationFixture,
  FrozenThresholds,
  PolicyVerificationCheck,
  PolicyVerificationSummary,
} from "./types.ts";

export const MIN_ALTERNATING_ROUNDS = 5;

export const DEFAULT_FROZEN_THRESHOLDS: FrozenThresholds = {
  localRegexMinScore: LOCAL_REGEX_THRESHOLD,
  jevMinProbability: JEV_THRESHOLD,
  decision2MinProbability: DECISION_2_DEFAULT_THRESHOLD,
};

export function createDefaultOfflineArms(): DecisionArm[] {
  return [
    createLocalRegexArm(DEFAULT_FROZEN_THRESHOLDS.localRegexMinScore),
    createUntestedArm({
      id: "jev",
      label: "TypeSafe Jev (live API)",
      producesProbability: true,
      threshold: DEFAULT_FROZEN_THRESHOLDS.jevMinProbability,
      reason: "offline-only run: live TypeSafe Jev endpoint is not provisioned or authorized",
    }),
    createUntestedArm({
      id: "gemini-decision-2",
      label: "Gemini Decision 2 (live API)",
      producesProbability: true,
      threshold: DEFAULT_FROZEN_THRESHOLDS.decision2MinProbability,
      reason: "offline-only run: live Gemini Decision 2 endpoint is not provisioned or authorized",
    }),
  ];
}

/**
 * Generates an alternating arm order schedule across `rounds` (>= 5).
 */
export function buildAlternatingSchedule(armIds: readonly ArmId[], rounds: number): ArmId[][] {
  if (!Number.isInteger(rounds) || rounds < MIN_ALTERNATING_ROUNDS) {
    throw new Error(`Benchmark requires at least ${MIN_ALTERNATING_ROUNDS} alternating rounds`);
  }
  const schedule: ArmId[][] = [];
  for (let r = 0; r < rounds; r += 1) {
    if (armIds.length <= 1) {
      schedule.push([...armIds]);
      continue;
    }
    const shift = r % armIds.length;
    const rotated = [...armIds.slice(shift), ...armIds.slice(0, shift)];
    schedule.push(rotated);
  }
  return schedule;
}

export function freezeProtocol(opts: {
  question?: string;
  thresholds?: FrozenThresholds;
  rounds?: number;
  fixtureDigest: string;
}): BenchmarkProtocol {
  const question = opts.question ?? JEV_INSTRUCTIONS;
  const sourceThresholds = opts.thresholds ?? DEFAULT_FROZEN_THRESHOLDS;
  const thresholds: FrozenThresholds = Object.freeze({
    localRegexMinScore: sourceThresholds.localRegexMinScore,
    jevMinProbability: sourceThresholds.jevMinProbability,
    decision2MinProbability: sourceThresholds.decision2MinProbability,
  });
  const rounds = opts.rounds ?? MIN_ALTERNATING_ROUNDS;
  const labels = Object.freeze(["local", "delegate"] as const);

  if (!Number.isInteger(rounds) || rounds < MIN_ALTERNATING_ROUNDS) {
    throw new Error(`Protocol requires at least ${MIN_ALTERNATING_ROUNDS} alternating rounds`);
  }

  const canonical = JSON.stringify({
    question,
    labels,
    thresholds,
    rounds,
    fixtureDigest: opts.fixtureDigest,
  });

  return Object.freeze({
    question,
    labels,
    thresholds,
    rounds,
    fixtureDigest: opts.fixtureDigest,
    protocolDigest: sha256(canonical),
  });
}

function effectiveArmThreshold(arm: DecisionArm, frozen: FrozenThresholds): number {
  if (arm.id === "local-regex") return frozen.localRegexMinScore;
  if (arm.id === "jev") return frozen.jevMinProbability;
  if (arm.id === "gemini-decision-2") return frozen.decision2MinProbability;
  return arm.threshold;
}

export interface RunBenchmarkOptions {
  fixtures?: readonly DelegationFixture[];
  arms?: readonly DecisionArm[];
  thresholds?: FrozenThresholds;
  rounds?: number;
  policyApproved?: boolean;
  seed?: string;
  verifyPolicy?: boolean;
}

export async function runDelegationBenchmark(
  opts: RunBenchmarkOptions = {},
): Promise<BenchmarkReport> {
  const fixtures = opts.fixtures ?? DELEGATION_FIXTURES;
  const validation = validateFixtures(fixtures);
  const thresholds = opts.thresholds ?? DEFAULT_FROZEN_THRESHOLDS;
  const rounds = opts.rounds ?? MIN_ALTERNATING_ROUNDS;
  const policyApproved = opts.policyApproved ?? false;
  const arms = opts.arms ?? createDefaultOfflineArms();
  const seed = opts.seed ?? validation.fixtureDigest;

  const protocol = freezeProtocol({
    thresholds,
    rounds,
    fixtureDigest: validation.fixtureDigest,
  });

  const holdoutFixtures = fixtures.filter((f) => f.split === "holdout");
  const expectedById = new Map<string, DelegationFixture>(
    holdoutFixtures.map((f) => [f.id, f]),
  );
  const blindedHoldout = blindFixtures(fixtures, "holdout", seed);

  const measuredArms = arms.filter((a) => a.kind === "measured");
  const measuredById = new Map(measuredArms.map((a) => [a.id, a]));
  const schedule = buildAlternatingSchedule(
    measuredArms.map((a) => a.id),
    rounds,
  );

  const recordsByArm = new Map<ArmId, DecisionRecord[][]>();
  for (const arm of measuredArms) {
    recordsByArm.set(arm.id, []);
  }

  // Execute alternating rounds over blinded holdout cases with frozen thresholds.
  for (const roundOrder of schedule) {
    for (const armId of roundOrder) {
      const arm = measuredById.get(armId);
      if (!arm) continue;
      const roundRecords: DecisionRecord[] = [];
      for (const item of blindedHoldout) {
        const record = await arm.evaluate(item, {
          question: protocol.question,
          thresholds: protocol.thresholds,
          policyApproved,
        });
        roundRecords.push(record);
      }
      recordsByArm.get(armId)?.push(roundRecords);
    }
  }

  // Score baseline first so incremental cost and latency comparisons reference it.
  const baselineId: ArmId = measuredById.has("local-regex")
    ? "local-regex"
    : (measuredArms[0]?.id ?? "local-regex");
  const baselineRounds = recordsByArm.get(baselineId) ?? [];
  const baselineFirstRound = baselineRounds[0] ?? [];
  const baselineConfusion = baselineFirstRound.length
    ? computeConfusion(baselineFirstRound, expectedById)
    : null;
  const baselineLatency = baselineRounds.length ? computeLatencySummary(baselineRounds) : null;
  const baselineAllCostMeasured =
    baselineFirstRound.length > 0 && baselineFirstRound.every((r) => r.costUsd !== null);
  const baselineTotalCostUsd = baselineAllCostMeasured
    ? baselineFirstRound.reduce((acc, r) => acc + (r.costUsd ?? 0), 0)
    : null;

  const armReports: ArmReport[] = arms.map((arm) => {
    const threshold = effectiveArmThreshold(arm, protocol.thresholds);
    if (arm.kind === "untested") {
      return {
        status: "untested",
        id: arm.id,
        label: arm.label,
        threshold,
        reason: arm.reason,
        classification: null,
        byCategory: null,
        calibration: null,
        latency: null,
        failures: null,
        outboundRequestsTotal: 0,
        secondaryRequestsTotal: 0,
        cost: null,
        vsBaselineLatency: "untested",
      };
    }

    const roundSets = recordsByArm.get(arm.id) ?? [];
    const allRecords = roundSets.flat();
    const representativeRound = roundSets[0] ?? [];
    const classification = computeConfusion(representativeRound, expectedById);
    const byCategory = computeByCategory(representativeRound, expectedById);
    const calibration = arm.producesProbability
      ? computeCalibration(representativeRound, expectedById)
      : null;
    const latency = computeLatencySummary(roundSets);
    const failures = computeFailureCounts(allRecords);
    const outboundRequestsTotal = allRecords.reduce((acc, r) => acc + r.outboundRequests, 0);
    const secondaryRequestsTotal = allRecords.reduce((acc, r) => acc + r.secondaryRequests, 0);
    const cost = computeIncrementalCost({
      armId: arm.id,
      baselineId,
      armRecords: representativeRound,
      armCorrect: classification.correct,
      baselineCorrect: baselineConfusion?.correct ?? classification.correct,
      baselineTotalCostUsd,
    });
    const vsBaselineLatency =
      arm.id === baselineId
        ? "baseline"
        : baselineLatency
          ? compareRanges(latency.roundTotalMs, baselineLatency.roundTotalMs)
          : "inconclusive";

    return {
      status: "measured",
      id: arm.id,
      label: arm.label,
      provenance: arm.provenance,
      threshold,
      roundsCompleted: roundSets.length,
      classification,
      byCategory,
      calibration,
      latency,
      failures,
      outboundRequestsTotal,
      secondaryRequestsTotal,
      cost,
      vsBaselineLatency,
    };
  });

  const untestedArms = armReports
    .filter((a) => a.status === "untested")
    .map((a) => ({ id: a.id, reason: a.reason }));

  const policyVerification = opts.verifyPolicy ? await verifyHookPolicyInvariants() : null;
  const verdict = computeOss377Verdict(armReports);

  const report: BenchmarkReport = {
    schemaVersion: 1,
    issue: "OSS-409",
    targetIssue: "OSS-377",
    mode: "offline",
    runtime: {
      bun: Bun.version,
      os: process.platform,
      arch: process.arch,
    },
    protocol,
    splits: {
      calibrationCount: validation.calibrationCount,
      holdoutCount: validation.holdoutCount,
      holdoutDelegateCount: validation.holdoutDelegateCount,
      holdoutLocalCount: validation.holdoutLocalCount,
    },
    schedule,
    arms: armReports,
    untestedArms,
    policyVerification,
    verdict,
  };

  const leaks = findRawPromptLeaks(report, fixtures);
  if (leaks.length > 0) {
    throw new Error(`Raw prompt leaked into benchmark report for cases: ${leaks.join(", ")}`);
  }

  return report;
}

async function spawnHookSubprocess(
  hookPath: string,
  stdinPayload: string,
  env: Record<string, string | undefined>,
): Promise<{ exitCode: number; stdout: string }> {
  const mergedEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) mergedEnv[k] = v;
  }
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete mergedEnv[k];
    else mergedEnv[k] = v;
  }

  const proc = Bun.spawn(["bun", "--no-env-file", hookPath], {
    stdin: new Response(stdinPayload),
    stdout: "pipe",
    stderr: "ignore",
    env: mergedEnv,
  });

  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { exitCode, stdout };
}

function hookFired(stdout: string): boolean {
  if (!stdout.trim()) return false;
  try {
    const parsed = JSON.parse(stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    return typeof parsed.hookSpecificOutput?.additionalContext === "string";
  } catch {
    return false;
  }
}

/**
 * End-to-end offline proof against the real unmodified `src/hooks/delegation-detector.ts`:
 * 1. Denied / absent project opt-in sends 0 outbound requests and uses local fallback.
 * 2. Primary timeout sends 1 primary request, 0 secondary provider requests, and uses local fallback.
 * 3. Primary unavailable (HTTP 500) and malformed responses fall back locally with 0 secondary requests.
 * 4. Raw prompt sentinel never appears in telemetry logs or pending markers.
 */
export async function verifyHookPolicyInvariants(): Promise<PolicyVerificationSummary> {
  const hookPath = resolve(import.meta.dir, "..", "..", "src", "hooks", "delegation-detector.ts");
  const tempHome = await mkdtemp(join(tmpdir(), "oss409-policy-"));
  const sentinel = "OSS409_RAW_PROMPT_SENTINEL_7f3c9a";

  let primaryRequests = 0;
  let secondaryRequests = 0;
  let primaryMode: "ok" | "hang" | "http500" | "malformed-range" | "malformed-json" = "ok";

  const primaryServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      primaryRequests += 1;
      if (primaryMode === "hang") {
        await Bun.sleep(2500);
        return Response.json({ answers: { q: { noul: 0.99 } } });
      }
      if (primaryMode === "http500") {
        return new Response("upstream unavailable", { status: 503 });
      }
      if (primaryMode === "malformed-range") {
        return Response.json({ answers: { q: { noul: 1.75 } } });
      }
      if (primaryMode === "malformed-json") {
        return new Response("{not valid json", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return Response.json({ answers: { q: { noul: 0.92 } } });
    },
  });

  const secondaryServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      secondaryRequests += 1;
      return Response.json({ decision: "delegate", probability: 0.95 });
    },
  });

  assertLoopbackEndpoint(primaryServer.url.toString());
  assertLoopbackEndpoint(secondaryServer.url.toString());

  const baseEnv: Record<string, string | undefined> = {
    HOME: tempHome,
    USERPROFILE: tempHome,
    CC_SETTINGS_HOME: join(tempHome, ".claude"),
    TYPESAFE_API_KEY: "synthetic-offline-key",
    TYPESAFE_ENDPOINT: primaryServer.url.toString(),
    GEMINI_API_KEY: "synthetic-secondary-key",
    GEMINI_ENDPOINT: secondaryServer.url.toString(),
    CC_TYPESAFE_PROJECT: undefined,
    HTTP_PROXY: undefined,
    HTTPS_PROXY: undefined,
    ALL_PROXY: undefined,
    NO_PROXY: "127.0.0.1,localhost",
    http_proxy: undefined,
    https_proxy: undefined,
    all_proxy: undefined,
    no_proxy: "127.0.0.1,localhost",
  };

  const checks: PolicyVerificationCheck[] = [];

  try {
    // 1. Denied/absent opt-in variants -> 0 primary, 0 secondary, local fallback decides.
    for (const [label, optInValue] of [
      ["absent-policy-local-fallback", undefined],
      ["denied-policy-zero-local-fallback", "0"],
      ["denied-policy-false-local-fallback", "false"],
    ] as const) {
      const pBefore = primaryRequests;
      const sBefore = secondaryRequests;
      const prompt = `Execute the plan across the repo (${sentinel}).`;
      const res = await spawnHookSubprocess(
        hookPath,
        JSON.stringify({ prompt, session_id: `sess-${label}` }),
        { ...baseEnv, CC_TYPESAFE_PROJECT: optInValue },
      );
      const pDelta = primaryRequests - pBefore;
      const sDelta = secondaryRequests - sBefore;
      const fired = hookFired(res.stdout);
      const passed =
        res.exitCode === 0 &&
        pDelta === 0 &&
        sDelta === 0 &&
        fired &&
        /\bscore [2-9]\d*\b/.test(res.stdout) &&
        !res.stdout.includes("Jev");
      checks.push({
        name: label,
        passed,
        primaryRequests: pDelta,
        secondaryRequests: sDelta,
        exitCode: res.exitCode,
        fired,
        detail: passed
          ? "zero outbound requests; local regex fallback decided"
          : `unexpected policy behavior (p=${pDelta}, s=${sDelta}, fired=${fired})`,
      });
    }

    // 2. Primary timeout -> 1 primary, 0 secondary, local fallback decides.
    {
      primaryMode = "hang";
      const pBefore = primaryRequests;
      const sBefore = secondaryRequests;
      const prompt = `Refactor the entire codebase now (${sentinel}).`;
      const res = await spawnHookSubprocess(
        hookPath,
        JSON.stringify({ prompt, session_id: "sess-timeout" }),
        { ...baseEnv, CC_TYPESAFE_PROJECT: "1" },
      );
      const pDelta = primaryRequests - pBefore;
      const sDelta = secondaryRequests - sBefore;
      const fired = hookFired(res.stdout);
      const passed =
        res.exitCode === 0 &&
        pDelta === 1 &&
        sDelta === 0 &&
        fired &&
        /\bscore [2-9]\d*\b/.test(res.stdout) &&
        !res.stdout.includes("Jev");
      checks.push({
        name: "timeout-fallback-no-secondary-provider",
        passed,
        primaryRequests: pDelta,
        secondaryRequests: sDelta,
        exitCode: res.exitCode,
        fired,
        detail: passed
          ? "primary timed out; fell back locally with 0 secondary provider calls"
          : `unexpected timeout behavior (p=${pDelta}, s=${sDelta}, fired=${fired})`,
      });
    }

    // 3. Primary unavailable (HTTP 503) + malformed range + malformed JSON -> local fallback, 0 secondary.
    for (const [label, mode] of [
      ["unavailable-http503-fallback", "http500"],
      ["malformed-out-of-range-fallback", "malformed-range"],
      ["malformed-json-fallback", "malformed-json"],
    ] as const) {
      primaryMode = mode;
      const pBefore = primaryRequests;
      const sBefore = secondaryRequests;
      const prompt = `Do everything on the checklist (${sentinel}).`;
      const res = await spawnHookSubprocess(
        hookPath,
        JSON.stringify({ prompt, session_id: `sess-${label}` }),
        { ...baseEnv, CC_TYPESAFE_PROJECT: "1" },
      );
      const pDelta = primaryRequests - pBefore;
      const sDelta = secondaryRequests - sBefore;
      const fired = hookFired(res.stdout);
      const passed =
        res.exitCode === 0 &&
        pDelta === 1 &&
        sDelta === 0 &&
        fired &&
        /\bscore [2-9]\d*\b/.test(res.stdout) &&
        !res.stdout.includes("Jev");
      checks.push({
        name: label,
        passed,
        primaryRequests: pDelta,
        secondaryRequests: sDelta,
        exitCode: res.exitCode,
        fired,
        detail: passed
          ? `mode=${mode} fell back locally with 0 secondary calls`
          : `unexpected fallback for mode=${mode} (p=${pDelta}, s=${sDelta}, fired=${fired})`,
      });
    }

    // 4. Inspect telemetry & pending markers under temp HOME for raw prompt leaks.
    let rawPromptLeakCount = 0;
    let telemetryFilesInspected = 0;
    const inspectionErrors: string[] = [];
    const telemetryPath = join(tempHome, ".claude", "logs", "escalate-telemetry.jsonl");
    const filesToInspect: string[] = [telemetryPath];
    const tmpDir = join(tempHome, ".claude", "tmp");
    try {
      const entries = await readdir(tmpDir);
      for (const entry of entries) {
        filesToInspect.push(join(tmpDir, entry));
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        inspectionErrors.push(`readdir(${tmpDir}): ${code ?? String(err)}`);
      }
    }

    for (const filePath of filesToInspect) {
      try {
        const content = await readFile(filePath, "utf8");
        telemetryFilesInspected += 1;
        if (content.includes(sentinel)) rawPromptLeakCount += 1;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT") {
          inspectionErrors.push(`readFile(${filePath}): ${code ?? String(err)}`);
        }
      }
    }

    if (telemetryFilesInspected === 0) {
      inspectionErrors.push(
        `expected fired telemetry artifact at ${telemetryPath}, but none was observed`,
      );
    }

    return {
      passed:
        checks.every((c) => c.passed) &&
        rawPromptLeakCount === 0 &&
        inspectionErrors.length === 0 &&
        telemetryFilesInspected > 0,
      checks,
      telemetryFilesInspected,
      inspectionErrors,
      rawPromptLeakCount,
    };
  } finally {
    primaryServer.stop(true);
    secondaryServer.stop(true);
    await rm(tempHome, { recursive: true, force: true });
  }
}
