import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runClaimedStageChecks } from "../src/lib/blueprint-attempts.ts";
import {
  bindProofReceiptToStage,
  collectRetainedEvidencePaths,
  createEvidenceArtifactRef,
  createStageEvidenceReceipt,
  getCheckableRequiredOutputs,
  getLegacyRequiredOutputs,
  loadEvidenceReceipts,
  replayBlueprintRunEvidence,
  replayStageEvidence,
  resolveGitHead,
  selectPrunableEvidenceArtifacts,
  verifyStageEvidence,
  verifyStageManifestArtifacts,
} from "../src/lib/blueprint-evidence.ts";
import {
  computeBlueprintHash,
  createBlueprintRun,
  loadRunState,
  parseBlueprintText,
  saveRunState,
  transitionBlueprintRun,
} from "../src/lib/blueprints.ts";
import { proofReceiptsFromGateResults } from "../src/lib/run-ledger.ts";
import { type Blueprint, BlueprintSchema } from "../src/schemas/blueprint.ts";
import { git, makeRepo } from "./support/git.ts";
import { quoteFixturePath } from "./support/portable-process.ts";

const ROOT = resolve(import.meta.dir, "..");
const CLI_SCRIPT = resolve(ROOT, "src", "scripts", "blueprints.ts");
const IS_WIN = process.platform === "win32";
const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "engine-bp-evidence-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runCli(
  args: readonly string[],
  cwd: string = ROOT,
  env?: Record<string, string | undefined>,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, CLI_SCRIPT, ...args], {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function firstStage(bp: Blueprint) {
  const stage = bp.stages[0];
  if (!stage) throw new Error(`blueprint "${bp.name}" has no stages`);
  return stage;
}

function makeEvidenceBlueprint(options?: {
  checkCommand?: string;
  maxRetries?: number;
  maxAgeSeconds?: number;
  includeLegacy?: boolean;
}): Blueprint {
  const requiredOutputs = [
    ...(options?.includeLegacy ? ["human summary note"] : []),
    {
      id: "test-proof",
      kind: "proof_receipt" as const,
      gate: "test",
      artifactKind: "report" as const,
      path: "artifacts/test-report.json",
      ...(options?.maxAgeSeconds !== undefined ? { maxAgeSeconds: options.maxAgeSeconds } : {}),
    },
  ];
  return BlueprintSchema.parse({
    version: 1,
    name: "evidence-check",
    description: "Synthetic OSS-406 blueprint requiring current-revision proof receipts.",
    stages: [
      {
        id: "implement",
        kind: "implement",
        maxRetries: options?.maxRetries ?? 1,
        requiredOutputs,
      },
      {
        id: "verify",
        kind: "verify",
        needs: ["implement"],
        maxRetries: options?.maxRetries ?? 1,
        checks: [
          {
            id: "unit-check",
            command: options?.checkCommand ?? "true",
          },
        ],
        requiredOutputs,
      },
      {
        id: "approve-release",
        kind: "approve",
        needs: ["verify"],
        prompt: "Approve verified revision",
      },
    ],
  });
}

describe("OSS-406 schema validation for requiredOutputs", () => {
  test("accepts legacy strings, structured proof_receipt entries, and mixed arrays", () => {
    const bp = makeEvidenceBlueprint({ includeLegacy: true });
    const stage = bp.stages[0];
    expect(stage).toBeDefined();
    if (!stage) return;
    expect(getLegacyRequiredOutputs(stage)).toEqual(["human summary note"]);
    expect(getCheckableRequiredOutputs(stage).map((r) => r.id)).toEqual(["test-proof"]);
  });

  test("rejects duplicate structured requiredOutput IDs and unsafe relative paths", () => {
    const dup = parseBlueprintText(
      JSON.stringify({
        version: 1,
        name: "dup-outputs",
        description: "Duplicate requiredOutput IDs",
        stages: [
          {
            id: "verify",
            kind: "verify",
            checks: [{ id: "ok", command: "true" }],
            requiredOutputs: [
              { id: "proof-a", kind: "proof_receipt", gate: "test" },
              { id: "proof-a", kind: "proof_receipt", gate: "lint" },
            ],
          },
        ],
      }),
      "json",
    );
    expect(dup.ok).toBe(false);
    if (!dup.ok) {
      expect(dup.errors.some((e) => e.includes('duplicate requiredOutput id "proof-a"'))).toBe(
        true,
      );
    }

    const traversal = parseBlueprintText(
      JSON.stringify({
        version: 1,
        name: "bad-path",
        description: "Traversal path in requiredOutputs",
        stages: [
          {
            id: "implement",
            kind: "implement",
            requiredOutputs: [
              {
                id: "escape",
                kind: "proof_receipt",
                gate: "test",
                path: "../outside/report.json",
              },
            ],
          },
        ],
      }),
      "json",
    );
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) {
      expect(traversal.errors.some((e) => e.includes('without ".." traversal'))).toBe(true);
    }

    const absolutePath = parseBlueprintText(
      JSON.stringify({
        version: 1,
        name: "abs-path",
        description: "Absolute path in requiredOutputs",
        stages: [
          {
            id: "implement",
            kind: "implement",
            requiredOutputs: [
              {
                id: "abs",
                kind: "proof_receipt",
                gate: "test",
                path: "/tmp/report.json",
              },
            ],
          },
        ],
      }),
      "json",
    );
    expect(absolutePath.ok).toBe(false);
  });
});

describe("OSS-406 revision- and attempt-bound requiredOutputs verification", () => {
  test("1. accepts a valid proof receipt bound to run, stage, attempt, claimId, revision, and artifact digest", async () => {
    const repo = await makeRepo("oss-406-valid-");
    try {
      const head = await resolveGitHead(repo);
      expect(head).toMatch(/^[0-9a-f]{40}$/);
      if (!head) return;

      await mkdir(join(repo, "artifacts"), { recursive: true });
      await writeFile(join(repo, "artifacts", "test-report.json"), '{"passed":12}\n');

      const bp = makeEvidenceBlueprint({ includeLegacy: true });
      const hash = computeBlueprintHash(bp);
      let state = createBlueprintRun(bp, { runId: "run-valid-1", now: "2026-12-16T12:00:00Z" });
      const started = transitionBlueprintRun(
        bp,
        state,
        { type: "start_stage", stageId: "implement" },
        "2026-12-16T12:00:01Z",
      );
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      state = started.state;

      const artifactRef = await createEvidenceArtifactRef(
        repo,
        "artifacts/test-report.json",
        "report",
      );
      const [baseReceipt] = proofReceiptsFromGateResults(
        [{ gate: "test", status: "pass", detail: "12 passed" }],
        "2026-12-16T12:01:00Z",
      );
      expect(baseReceipt).toBeDefined();
      if (!baseReceipt) return;

      const boundReceipt = bindProofReceiptToStage(baseReceipt, {
        runId: state.runId,
        stageId: "implement",
        attempt: 1,
        claimId: "claim-abc-1",
        requirementId: "test-proof",
        revision: head,
        artifacts: [artifactRef],
        expiresAt: "2026-12-16T13:00:00Z",
      });

      const verified = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: state.runId,
        stage: firstStage(bp),
        attempt: 1,
        claimId: "claim-abc-1",
        projectRoot: repo,
        expectedRevision: head,
        receipts: [boundReceipt],
        now: "2026-12-16T12:05:00Z",
      });
      expect(verified.ok).toBe(true);
      expect(verified.unmetRequirements).toEqual([]);
      expect(verified.manifest.verdict).toBe("pass");
      expect(verified.manifest.replayDigest).toMatch(/^[0-9a-f]{64}$/);

      const completed = transitionBlueprintRun(
        bp,
        state,
        {
          type: "complete_stage",
          stageId: "implement",
          revision: head,
          evidenceManifest: verified.manifest,
        },
        "2026-12-16T12:05:01Z",
      );
      expect(completed.ok).toBe(true);
      if (!completed.ok) return;
      const doneStage = completed.state.stages.implement;
      expect(doneStage?.status).toBe("completed");
      if (doneStage?.status === "completed") {
        expect(doneStage.revision).toBe(head);
        expect(doneStage.evidence?.replayDigest).toBe(verified.manifest.replayDigest);
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("2. rejects changed artifact content with specific digest mismatch", async () => {
    const repo = await makeRepo("oss-406-changed-");
    try {
      const head = await resolveGitHead(repo);
      if (!head) throw new Error("expected git HEAD");

      const reportPath = join(repo, "artifacts", "test-report.json");
      await mkdir(join(repo, "artifacts"), { recursive: true });
      await writeFile(reportPath, '{"passed":12}\n');

      const artifactRef = await createEvidenceArtifactRef(
        repo,
        "artifacts/test-report.json",
        "report",
      );
      const bp = makeEvidenceBlueprint();
      const hash = computeBlueprintHash(bp);
      const receipt = createStageEvidenceReceipt({
        runId: "run-changed",
        stageId: "implement",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:00:00Z",
        artifacts: [artifactRef],
      });

      // Mutate artifact bytes after receipt issuance.
      await writeFile(reportPath, '{"passed":0,"tampered":true}\n');

      const verified = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: "run-changed",
        stage: firstStage(bp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [receipt],
        now: "2026-12-16T12:01:00Z",
      });
      expect(verified.ok).toBe(false);
      expect(verified.unmetRequirements).toHaveLength(1);
      expect(verified.unmetRequirements[0]?.code).toBe("changed");
      expect(verified.unmetRequirements[0]?.path).toBe("artifacts/test-report.json");
      expect(verified.unmetRequirements[0]?.detail).toContain(artifactRef.sha256.slice(0, 12));

      // Also verify tampered receiptDigest is caught as invalid_receipt.
      const tamperedReceipt = { ...receipt, detail: "edited after hashing" };
      const tampered = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: "run-changed",
        stage: firstStage(bp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [tamperedReceipt],
        now: "2026-12-16T12:01:00Z",
      });
      expect(tampered.ok).toBe(false);
      expect(tampered.unmetRequirements[0]?.code).toBe("invalid_receipt");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  async function prepareRevisionCheck(repo: string) {
    const commitA = await resolveGitHead(repo);
    if (!commitA) throw new Error("expected commitA");

    await mkdir(join(repo, "artifacts"), { recursive: true });
    await writeFile(join(repo, "artifacts", "test-report.json"), '{"commit":"A"}\n');
    const artifactRef = await createEvidenceArtifactRef(
      repo,
      "artifacts/test-report.json",
      "report",
    );

    // Advance HEAD to commit B.
    await writeFile(join(repo, "README.md"), "# commit B\n");
    await git(repo, ["add", "README.md"]);
    await git(repo, ["commit", "-m", "commit B"]);
    const commitB = await resolveGitHead(repo);
    if (!commitB) throw new Error("expected commitB");
    expect(commitB).not.toBe(commitA);

    const bp = makeEvidenceBlueprint({ checkCommand: "true" });
    const hash = computeBlueprintHash(bp);
    const state = createBlueprintRun(bp, { runId: "run-head-1", now: "2026-12-16T12:00:00Z" });

    // Complete implement with commitB receipt so verify stage is ready.
    const startImpl = transitionBlueprintRun(bp, state, {
      type: "start_stage",
      stageId: "implement",
    });
    if (!startImpl.ok) throw new Error(startImpl.message);
    const implReceiptB = createStageEvidenceReceipt({
      runId: state.runId,
      stageId: "implement",
      attempt: 1,
      revision: commitB,
      gate: "test",
      verdict: "pass",
      recordedAt: "2026-12-16T12:00:05Z",
      artifacts: [artifactRef],
    });
    const implVerified = await verifyStageEvidence({
      blueprint: bp,
      blueprintHash: hash,
      runId: state.runId,
      stage: firstStage(bp),
      attempt: 1,
      projectRoot: repo,
      expectedRevision: commitB,
      receipts: [implReceiptB],
      now: "2026-12-16T12:00:10Z",
    });
    expect(implVerified.ok).toBe(true);
    const doneImpl = transitionBlueprintRun(
      bp,
      startImpl.state,
      {
        type: "complete_stage",
        stageId: "implement",
        revision: commitB,
        evidenceManifest: implVerified.manifest,
      },
      "2026-12-16T12:00:11Z",
    );
    if (!doneImpl.ok) throw new Error(doneImpl.message);
    return { bp, state: doneImpl.state, commitA, commitB, artifactRef };
  }

  test("3a. a successful shell check cannot validate evidence from an older revision", async () => {
    const repo = await makeRepo("oss-406-receipt-");
    try {
      const { bp, state, commitA, commitB, artifactRef } = await prepareRevisionCheck(repo);
      const statePathA = join(repo, ".engine", "runs", "head-a.json");
      await saveRunState(statePathA, state);
      const staleVerifyReceiptA = createStageEvidenceReceipt({
        runId: state.runId,
        stageId: "verify",
        attempt: 1,
        revision: commitA,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:00:15Z",
        artifacts: [artifactRef],
      });
      const execOutcome = await runClaimedStageChecks(bp, statePathA, "verify", repo, {
        now: () => "2026-12-16T12:00:20Z",
        evidenceReceipts: [staleVerifyReceiptA],
      });
      expect(execOutcome.kind).toBe("evidence_failed");
      if (execOutcome.kind === "evidence_failed") {
        expect(execOutcome.code).toBe("REVISION_MISMATCH");
        expect(execOutcome.unmetRequirements[0]?.code).toBe("revision_mismatch");
        expect(execOutcome.unmetRequirements[0]?.expectedRevision).toBe(commitB);
        expect(execOutcome.unmetRequirements[0]?.actualRevision).toBe(commitA);
        // Shell check exited 0, yet stage must NOT have completed (attempt consumed via retry_waiting).
        expect(execOutcome.checkResults[0]?.exitCode).toBe(0);
        expect(execOutcome.state.stages.verify?.status).toBe("retry_waiting");
      }

      // (b) Direct complete_stage with a passing checkResult from commitA while targeting commitB.
      const startVerify = transitionBlueprintRun(bp, state, {
        type: "start_stage",
        stageId: "verify",
      });
      if (!startVerify.ok) throw new Error(startVerify.message);
      const staleCheckAttempt = transitionBlueprintRun(bp, startVerify.state, {
        type: "complete_stage",
        stageId: "verify",
        revision: commitB,
        checkResults: [
          {
            id: "unit-check",
            command: "true",
            exitCode: 0,
            durationMs: 5,
            timedOut: false,
            stdout: "",
            stderr: "",
            revision: commitA,
          },
        ],
      });
      expect(staleCheckAttempt.ok).toBe(false);
      if (!staleCheckAttempt.ok) {
        expect(staleCheckAttempt.code).toBe("REVISION_MISMATCH");
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("3b. a successful shell check cannot complete a stage if HEAD moves during the check", async () => {
    const repo = await makeRepo("oss-406-head-");
    try {
      const { bp, state, commitA, commitB } = await prepareRevisionCheck(repo);
      const statePathMoved = join(repo, ".engine", "runs", "head-moved.json");
      await saveRunState(statePathMoved, state);
      let headCalls = 0;
      const movedHead = await runClaimedStageChecks(bp, statePathMoved, "verify", repo, {
        now: () => "2026-12-16T12:00:30Z",
        resolveHead: async () => (++headCalls === 1 ? commitA : commitB),
      });
      expect(movedHead.kind).toBe("evidence_failed");
      if (movedHead.kind === "evidence_failed") {
        expect(movedHead.checkResults[0]?.exitCode).toBe(0);
        expect(movedHead.code).toBe("REVISION_MISMATCH");
        expect(movedHead.unmetRequirements[0]?.code).toBe("revision_mismatch");
        expect(movedHead.state.stages.verify?.status).not.toBe("completed");
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("4. rejects an old attempt receipt on retry and accepts a fresh current-attempt receipt", async () => {
    const repo = await makeRepo("oss-406-attempt-");
    try {
      const head = await resolveGitHead(repo);
      if (!head) throw new Error("expected git HEAD");

      await mkdir(join(repo, "artifacts"), { recursive: true });
      await writeFile(join(repo, "artifacts", "test-report.json"), '{"attempt":2}\n');
      const artifactRef = await createEvidenceArtifactRef(
        repo,
        "artifacts/test-report.json",
        "report",
      );

      const bp = makeEvidenceBlueprint({ maxRetries: 1 });
      const hash = computeBlueprintHash(bp);
      let state = createBlueprintRun(bp, { runId: "run-retry-1" });

      // Attempt 1 starts and fails.
      const s1 = transitionBlueprintRun(bp, state, { type: "start_stage", stageId: "implement" });
      if (!s1.ok) throw new Error(s1.message);
      const f1 = transitionBlueprintRun(bp, s1.state, {
        type: "fail_stage",
        stageId: "implement",
        error: "attempt 1 failed",
      });
      if (!f1.ok) throw new Error(f1.message);
      // Attempt 2 starts.
      const s2 = transitionBlueprintRun(bp, f1.state, {
        type: "start_stage",
        stageId: "implement",
      });
      if (!s2.ok) throw new Error(s2.message);
      state = s2.state;

      const receiptAttempt1 = createStageEvidenceReceipt({
        runId: state.runId,
        stageId: "implement",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:00:00Z",
        artifacts: [artifactRef],
      });

      const rejected = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: state.runId,
        stage: firstStage(bp),
        attempt: 2,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [receiptAttempt1],
        now: "2026-12-16T12:01:00Z",
      });
      expect(rejected.ok).toBe(false);
      expect(rejected.unmetRequirements[0]?.code).toBe("attempt_mismatch");
      expect(rejected.unmetRequirements[0]?.expectedAttempt).toBe(2);
      expect(rejected.unmetRequirements[0]?.actualAttempt).toBe(1);

      // Even if a caller passes a passing attempt-1 manifest directly into complete_stage on attempt 2,
      // transitionBlueprintRun rejects it via pure replayStageEvidence.
      const validManifestAttempt1 = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: state.runId,
        stage: firstStage(bp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [receiptAttempt1],
        now: "2026-12-16T12:00:30Z",
      });
      expect(validManifestAttempt1.ok).toBe(true);
      const staleComplete = transitionBlueprintRun(
        bp,
        state,
        {
          type: "complete_stage",
          stageId: "implement",
          revision: head,
          evidenceManifest: validManifestAttempt1.manifest,
        },
        "2026-12-16T12:00:35Z",
      );
      expect(staleComplete.ok).toBe(false);
      if (!staleComplete.ok) {
        expect(staleComplete.code).toBe("EVIDENCE_UNMET");
        expect(staleComplete.unmetRequirements?.[0]?.code).toBe("attempt_mismatch");
      }

      // Supplying both attempt 1 and a fresh attempt 2 receipt succeeds cleanly.
      const receiptAttempt2 = createStageEvidenceReceipt({
        runId: state.runId,
        stageId: "implement",
        attempt: 2,
        claimId: "claim-2",
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:02:00Z",
        artifacts: [artifactRef],
      });

      // Wrong claimId on attempt 2 is also rejected as attempt_mismatch.
      const wrongClaim = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: state.runId,
        stage: firstStage(bp),
        attempt: 2,
        claimId: "claim-other",
        projectRoot: repo,
        expectedRevision: head,
        receipts: [receiptAttempt2],
        now: "2026-12-16T12:02:30Z",
      });
      expect(wrongClaim.ok).toBe(false);
      expect(wrongClaim.unmetRequirements[0]?.code).toBe("attempt_mismatch");

      const accepted = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: state.runId,
        stage: firstStage(bp),
        attempt: 2,
        claimId: "claim-2",
        projectRoot: repo,
        expectedRevision: head,
        receipts: [receiptAttempt1, receiptAttempt2],
        now: "2026-12-16T12:02:30Z",
      });
      expect(accepted.ok).toBe(true);
      const completed = transitionBlueprintRun(
        bp,
        state,
        {
          type: "complete_stage",
          stageId: "implement",
          revision: head,
          evidenceManifest: accepted.manifest,
        },
        "2026-12-16T12:02:35Z",
      );
      expect(completed.ok).toBe(true);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("5. reports missing receipt and missing artifact as specific unmet requirements", async () => {
    const repo = await makeRepo("oss-406-missing-");
    try {
      const head = await resolveGitHead(repo);
      if (!head) throw new Error("expected git HEAD");

      const bp = makeEvidenceBlueprint();
      const hash = computeBlueprintHash(bp);
      const state = createBlueprintRun(bp, { runId: "run-missing" });
      const started = transitionBlueprintRun(bp, state, {
        type: "start_stage",
        stageId: "implement",
      });
      if (!started.ok) throw new Error(started.message);

      // (a) Direct complete_stage without evidenceManifest or revision fails.
      const noRevision = transitionBlueprintRun(bp, started.state, {
        type: "complete_stage",
        stageId: "implement",
      });
      expect(noRevision.ok).toBe(false);
      if (!noRevision.ok) {
        expect(noRevision.code).toBe("REVISION_MISMATCH");
      }

      const noManifest = transitionBlueprintRun(bp, started.state, {
        type: "complete_stage",
        stageId: "implement",
        revision: head,
      });
      expect(noManifest.ok).toBe(false);
      if (!noManifest.ok) {
        expect(noManifest.code).toBe("EVIDENCE_UNMET");
        expect(noManifest.unmetRequirements?.[0]?.code).toBe("missing");
        expect(noManifest.unmetRequirements?.[0]?.requirementId).toBe("test-proof");
      }

      // (b) Zero receipts provided to validator.
      const noReceipts = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: state.runId,
        stage: firstStage(bp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [],
        now: "2026-12-16T12:00:00Z",
      });
      expect(noReceipts.ok).toBe(false);
      expect(noReceipts.unmetRequirements[0]?.code).toBe("missing");

      // (c) Receipt references an artifact deleted from disk.
      const ghostReceipt = createStageEvidenceReceipt({
        runId: state.runId,
        stageId: "implement",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:00:00Z",
        artifacts: [
          {
            kind: "report",
            path: "artifacts/test-report.json",
            sha256: "a".repeat(64),
          },
        ],
      });
      const missingArtifact = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: state.runId,
        stage: firstStage(bp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [ghostReceipt],
        now: "2026-12-16T12:00:05Z",
      });
      expect(missingArtifact.ok).toBe(false);
      expect(missingArtifact.unmetRequirements[0]?.code).toBe("missing");
      expect(missingArtifact.unmetRequirements[0]?.path).toBe("artifacts/test-report.json");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("6. enforces deterministic expiry via expiresAt, maxAgeSeconds, and artifact mtime retention", async () => {
    const repo = await makeRepo("oss-406-expiry-");
    try {
      const head = await resolveGitHead(repo);
      if (!head) throw new Error("expected git HEAD");

      const reportPath = join(repo, "artifacts", "test-report.json");
      await mkdir(join(repo, "artifacts"), { recursive: true });
      await writeFile(reportPath, '{"ok":true}\n');
      const artifactRef = await createEvidenceArtifactRef(
        repo,
        "artifacts/test-report.json",
        "report",
      );

      const bp = makeEvidenceBlueprint({ maxAgeSeconds: 120 });
      const hash = computeBlueprintHash(bp);
      const receipt = createStageEvidenceReceipt({
        runId: "run-expiry",
        stageId: "implement",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:00:00Z",
        expiresAt: "2026-12-16T12:01:00Z",
        artifacts: [artifactRef],
      });

      // 1 second before expiresAt -> accepted.
      const beforeExpiry = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: "run-expiry",
        stage: firstStage(bp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [receipt],
        now: "2026-12-16T12:00:59Z",
      });
      expect(beforeExpiry.ok).toBe(true);

      // Exactly at expiresAt -> expired.
      const atExpiry = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: "run-expiry",
        stage: firstStage(bp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [receipt],
        now: "2026-12-16T12:01:00Z",
      });
      expect(atExpiry.ok).toBe(false);
      expect(atExpiry.unmetRequirements[0]?.code).toBe("expired");

      // Receipt without expiresAt exceeds requirement maxAgeSeconds (120s).
      const noExpiresReceipt = createStageEvidenceReceipt({
        runId: "run-expiry",
        stageId: "implement",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:00:00Z",
        artifacts: [artifactRef],
      });
      const pastMaxAge = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: "run-expiry",
        stage: firstStage(bp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [noExpiresReceipt],
        now: "2026-12-16T12:02:01Z",
      });
      expect(pastMaxAge.ok).toBe(false);
      expect(pastMaxAge.unmetRequirements[0]?.code).toBe("expired");

      // Backdated artifact mtime exceeds artifactMaxAgeDays.
      const tenDaysAgo = new Date(Date.parse("2026-12-06T12:00:00Z"));
      await utimes(reportPath, tenDaysAgo, tenDaysAgo);
      const staleMtime = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: "run-expiry",
        stage: firstStage(bp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [noExpiresReceipt],
        now: "2026-12-16T12:00:30Z",
        artifactMaxAgeDays: 7,
      });
      expect(staleMtime.ok).toBe(false);
      expect(staleMtime.unmetRequirements[0]?.code).toBe("expired");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("7a. rejects path traversal, non-regular file, and EACCES denied access across all platforms", async () => {
    const repo = await makeRepo("oss-406-access-");
    await withTempDir(async (outsideDir) => {
      try {
        const head = await resolveGitHead(repo);
        if (!head) throw new Error("expected git HEAD");

        const outsideFile = join(outsideDir, "secret.json");
        await writeFile(outsideFile, '{"outside":true}\n');
        await mkdir(join(repo, "artifacts", "test-report.json"), { recursive: true });

        const bp = BlueprintSchema.parse({
          version: 1,
          name: "access-check",
          description: "Access confinement blueprint",
          stages: [
            {
              id: "implement",
              kind: "implement",
              requiredOutputs: [{ id: "proof", kind: "proof_receipt", gate: "test" }],
            },
          ],
        });
        const hash = computeBlueprintHash(bp);

        // Traversal via ../
        const traversalReceipt = createStageEvidenceReceipt({
          runId: "run-access",
          stageId: "implement",
          attempt: 1,
          revision: head,
          gate: "test",
          verdict: "pass",
          recordedAt: "2026-12-16T12:00:00Z",
          artifacts: [{ kind: "report", path: "../outside.json", sha256: "b".repeat(64) }],
        });
        const resTraversal = await verifyStageEvidence({
          blueprint: bp,
          blueprintHash: hash,
          runId: "run-access",
          stage: firstStage(bp),
          attempt: 1,
          projectRoot: repo,
          expectedRevision: head,
          receipts: [traversalReceipt],
          now: "2026-12-16T12:00:05Z",
        });
        expect(resTraversal.ok).toBe(false);
        expect(resTraversal.unmetRequirements[0]?.code).toBe("outside_project");

        // Absolute path outside project root.
        const absReceipt = createStageEvidenceReceipt({
          runId: "run-access",
          stageId: "implement",
          attempt: 1,
          revision: head,
          gate: "test",
          verdict: "pass",
          recordedAt: "2026-12-16T12:00:00Z",
          artifacts: [{ kind: "report", path: outsideFile, sha256: "b".repeat(64) }],
        });
        const resAbs = await verifyStageEvidence({
          blueprint: bp,
          blueprintHash: hash,
          runId: "run-access",
          stage: firstStage(bp),
          attempt: 1,
          projectRoot: repo,
          expectedRevision: head,
          receipts: [absReceipt],
          now: "2026-12-16T12:00:05Z",
        });
        expect(resAbs.ok).toBe(false);
        expect(resAbs.unmetRequirements[0]?.code).toBe("outside_project");

        // Directory at artifact path (not a regular file -> inaccessible).
        const dirReceipt = createStageEvidenceReceipt({
          runId: "run-access",
          stageId: "implement",
          attempt: 1,
          revision: head,
          gate: "test",
          verdict: "pass",
          recordedAt: "2026-12-16T12:00:00Z",
          artifacts: [
            { kind: "report", path: "artifacts/test-report.json", sha256: "c".repeat(64) },
          ],
        });
        const resDir = await verifyStageEvidence({
          blueprint: bp,
          blueprintHash: hash,
          runId: "run-access",
          stage: firstStage(bp),
          attempt: 1,
          projectRoot: repo,
          expectedRevision: head,
          receipts: [dirReceipt],
          now: "2026-12-16T12:00:05Z",
        });
        expect(resDir.ok).toBe(false);
        expect(resDir.unmetRequirements[0]?.code).toBe("inaccessible");

        // Cross-platform injected EACCES on regular file read.
        const realFile = join(repo, "artifacts", "real.json");
        await writeFile(realFile, '{"readable":false}\n');
        const realRef = await createEvidenceArtifactRef(repo, "artifacts/real.json", "report");
        const eaccesReceipt = createStageEvidenceReceipt({
          runId: "run-access",
          stageId: "implement",
          attempt: 1,
          revision: head,
          gate: "test",
          verdict: "pass",
          recordedAt: "2026-12-16T12:00:00Z",
          artifacts: [realRef],
        });
        const resEacces = await verifyStageEvidence({
          blueprint: bp,
          blueprintHash: hash,
          runId: "run-access",
          stage: firstStage(bp),
          attempt: 1,
          projectRoot: repo,
          expectedRevision: head,
          receipts: [eaccesReceipt],
          now: "2026-12-16T12:00:05Z",
          fs: {
            readFile: async () => {
              const err = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
              err.code = "EACCES";
              throw err;
            },
          },
        });
        expect(resEacces.ok).toBe(false);
        expect(resEacces.unmetRequirements[0]?.code).toBe("inaccessible");
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    });
  });

  test.skipIf(IS_WIN)(
    "7b. rejects file symlink and intermediate directory symlink escaping authorized project root",
    async () => {
      const repo = await makeRepo("oss-406-symlink-");
      await withTempDir(async (outsideDir) => {
        try {
          const head = await resolveGitHead(repo);
          if (!head) throw new Error("expected git HEAD");

          const outsideFile = join(outsideDir, "escaped.json");
          await writeFile(outsideFile, '{"escaped":true}\n');
          await mkdir(join(repo, "artifacts"), { recursive: true });
          await symlink(outsideFile, join(repo, "artifacts", "link.json"));
          await symlink(outsideDir, join(repo, "linked-dir"));

          const bp = BlueprintSchema.parse({
            version: 1,
            name: "symlink-check",
            description: "Symlink confinement blueprint",
            stages: [
              {
                id: "implement",
                kind: "implement",
                requiredOutputs: [{ id: "proof", kind: "proof_receipt", gate: "test" }],
              },
            ],
          });
          const hash = computeBlueprintHash(bp);

          for (const relPath of ["artifacts/link.json", "linked-dir/escaped.json"]) {
            const receipt = createStageEvidenceReceipt({
              runId: "run-symlink",
              stageId: "implement",
              attempt: 1,
              revision: head,
              gate: "test",
              verdict: "pass",
              recordedAt: "2026-12-16T12:00:00Z",
              artifacts: [{ kind: "report", path: relPath, sha256: "d".repeat(64) }],
            });
            const res = await verifyStageEvidence({
              blueprint: bp,
              blueprintHash: hash,
              runId: "run-symlink",
              stage: firstStage(bp),
              attempt: 1,
              projectRoot: repo,
              expectedRevision: head,
              receipts: [receipt],
              now: "2026-12-16T12:00:05Z",
            });
            expect(res.ok).toBe(false);
            expect(res.unmetRequirements[0]?.code).toBe("outside_project");
          }
        } finally {
          await rm(repo, { recursive: true, force: true });
        }
      });
    },
  );

  test.skipIf(IS_WIN || IS_ROOT)(
    "7c. rejects chmod 000 unreadable artifact file and unreadable receipt file as inaccessible",
    async () => {
      const repo = await makeRepo("oss-406-chmod-");
      const artifactFile = join(repo, "artifacts", "test-report.json");
      const receiptFile = join(repo, "artifacts", "receipt.json");
      try {
        const head = await resolveGitHead(repo);
        if (!head) throw new Error("expected git HEAD");

        await mkdir(join(repo, "artifacts"), { recursive: true });
        await writeFile(artifactFile, '{"secret":1}\n');
        const ref = await createEvidenceArtifactRef(repo, "artifacts/test-report.json", "report");
        const bp = makeEvidenceBlueprint();
        const hash = computeBlueprintHash(bp);
        const receipt = createStageEvidenceReceipt({
          runId: "run-chmod",
          stageId: "implement",
          attempt: 1,
          revision: head,
          gate: "test",
          verdict: "pass",
          recordedAt: "2026-12-16T12:00:00Z",
          artifacts: [ref],
        });
        await writeFile(receiptFile, JSON.stringify(receipt));

        // Unreadable artifact file.
        await chmod(artifactFile, 0o000);
        const resArtifact = await verifyStageEvidence({
          blueprint: bp,
          blueprintHash: hash,
          runId: "run-chmod",
          stage: firstStage(bp),
          attempt: 1,
          projectRoot: repo,
          expectedRevision: head,
          receipts: [receipt],
          now: "2026-12-16T12:00:05Z",
        });
        expect(resArtifact.ok).toBe(false);
        expect(resArtifact.unmetRequirements[0]?.code).toBe("inaccessible");
        await chmod(artifactFile, 0o644);

        // Unreadable receipt file.
        await chmod(receiptFile, 0o000);
        const loaded = await loadEvidenceReceipts([receiptFile]);
        expect(loaded.ok).toBe(false);
        if (!loaded.ok) {
          expect(loaded.code).toBe("inaccessible");
        }
      } finally {
        await chmod(artifactFile, 0o644).catch(() => {});
        await chmod(receiptFile, 0o644).catch(() => {});
        await rm(repo, { recursive: true, force: true });
      }
    },
  );

  test("8. preserves legacy descriptive requiredOutputs workflows offline without receipts or git", async () => {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, ".engine", "blueprints"), { recursive: true });
      await writeFile(
        join(dir, ".engine", "blueprints", "legacy.json"),
        JSON.stringify({
          version: 1,
          name: "legacy",
          description: "Legacy descriptive requiredOutputs workflow",
          stages: [
            {
              id: "plan",
              kind: "plan",
              requiredOutputs: ["affected files and completion checks", "risk summary"],
            },
          ],
        }),
      );

      const statePath = join(dir, "state.json");
      const init = await runCli(["init", "--repo", dir, "--state", statePath, "--json"], dir, {
        PATH: "",
      });
      expect(init.exitCode).toBe(0);

      const start = await runCli(
        ["start", "--repo", dir, "--state", statePath, "--stage", "plan", "--json"],
        dir,
        { PATH: "" },
      );
      expect(start.exitCode).toBe(0);

      const complete = await runCli(
        [
          "complete",
          "--repo",
          dir,
          "--state",
          statePath,
          "--stage",
          "plan",
          "--note",
          "Legacy note accepted",
          "--json",
        ],
        dir,
        { PATH: "" },
      );
      expect(complete.exitCode).toBe(0);
    });
  });

  test("9. supports deterministic replay without rerunning external actions and detects tampering", async () => {
    const repo = await makeRepo("oss-406-replay-");
    try {
      const head = await resolveGitHead(repo);
      if (!head) throw new Error("expected git HEAD");

      const sentinelPath = join(repo, "sentinel.txt");
      const reportPath = join(repo, "artifacts", "test-report.json");
      await mkdir(join(repo, ".engine", "blueprints"), { recursive: true });
      await mkdir(join(repo, ".engine", "evidence"), { recursive: true });
      await mkdir(join(repo, "artifacts"), { recursive: true });
      await writeFile(reportPath, '{"suite":"synthetic","passed":42}\n');

      // Check command writes a sentinel file whenever executed.
      // Double quotes outside, single inside: the one form both sh and cmd parse.
      const checkCmd = `bun -e "require('node:fs').writeFileSync('sentinel.txt', 'ran')"`;
      const bp = makeEvidenceBlueprint({ checkCommand: checkCmd });
      await writeFile(
        join(repo, ".engine", "blueprints", "evidence-check.json"),
        JSON.stringify(bp, null, 2),
      );

      const statePath = join(repo, ".engine", "runs", "replay-run.json");
      const init = await runCli(
        ["init", "--repo", repo, "--run", "replay-run", "--state", statePath, "--json"],
        repo,
      );
      expect(init.exitCode).toBe(0);

      // Start & complete implement with valid receipt.
      expect(
        (
          await runCli(
            ["start", "--repo", repo, "--state", statePath, "--stage", "implement"],
            repo,
          )
        ).exitCode,
      ).toBe(0);
      const artifactRef = await createEvidenceArtifactRef(
        repo,
        "artifacts/test-report.json",
        "report",
      );
      const nowMinus10s = new Date(Date.now() - 10_000).toISOString();
      const implReceipt = createStageEvidenceReceipt({
        runId: "replay-run",
        stageId: "implement",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: nowMinus10s,
        artifacts: [artifactRef],
      });
      const implReceiptPath = join(repo, ".engine", "evidence", "impl.json");
      await writeFile(implReceiptPath, JSON.stringify(implReceipt, null, 2));

      const completeImpl = await runCli(
        [
          "complete",
          "--repo",
          repo,
          "--state",
          statePath,
          "--stage",
          "implement",
          "--evidence",
          implReceiptPath,
          "--json",
        ],
        repo,
      );
      expect(completeImpl.exitCode).toBe(0);

      // Run verify checks with valid receipt (writes sentinel.txt).
      const verifyReceipt = createStageEvidenceReceipt({
        runId: "replay-run",
        stageId: "verify",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: new Date(Date.now() - 5_000).toISOString(),
        artifacts: [artifactRef],
      });
      const verifyReceiptPath = join(repo, ".engine", "evidence", "verify.json");
      await writeFile(verifyReceiptPath, JSON.stringify(verifyReceipt, null, 2));

      const runVerify = await runCli(
        [
          "run-checks",
          "--repo",
          repo,
          "--state",
          statePath,
          "--stage",
          "verify",
          "--evidence",
          verifyReceiptPath,
          "--json",
        ],
        repo,
      );
      expect(runVerify.exitCode).toBe(0);
      expect(existsSync(sentinelPath)).toBe(true);

      // Human approval gate still pauses with exit code 2.
      const enterApproval = await runCli(
        ["start", "--repo", repo, "--state", statePath, "--stage", "approve-release", "--json"],
        repo,
      );
      expect(enterApproval.exitCode).toBe(2);

      // Delete sentinel, then run deterministic offline replay twice (even with PATH="").
      await rm(sentinelPath);
      const replay1 = await runCli(
        ["replay", "--repo", repo, "--state", statePath, "--json"],
        repo,
        { PATH: "" },
      );
      const replay2 = await runCli(
        ["replay", "--repo", repo, "--state", statePath, "--json"],
        repo,
        { PATH: "" },
      );
      expect(replay1.exitCode).toBe(0);
      expect(replay2.exitCode).toBe(0);
      expect(existsSync(sentinelPath)).toBe(false);
      expect(JSON.parse(replay1.stdout)).toEqual(JSON.parse(replay2.stdout));

      // Verify manifest replay detects in-memory tampering of the persisted manifest.
      const loaded = await loadRunState(statePath);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      const verifyStage = loaded.state.stages.verify;
      expect(verifyStage?.status).toBe("completed");
      if (verifyStage?.status !== "completed" || !verifyStage.evidence) return;
      const tamperedManifest = { ...verifyStage.evidence, attempt: 99 };
      const tamperedReplay = replayStageEvidence(tamperedManifest);
      expect(tamperedReplay.ok).toBe(false);
      expect(tamperedReplay.unmetRequirements[0]?.code).toBe("changed");

      // Tampering with the artifact on disk flips `--verify-disk` replay to `changed` without running checks.
      await writeFile(reportPath, '{"suite":"synthetic","passed":0}\n');
      const replayDisk = await runCli(
        [
          "replay",
          "--repo",
          repo,
          "--state",
          statePath,
          "--stage",
          "verify",
          "--verify-disk",
          "--json",
        ],
        repo,
        { PATH: "" },
      );
      expect(replayDisk.exitCode).toBe(1);
      expect(existsSync(sentinelPath)).toBe(false);
      const diskPayload = JSON.parse(replayDisk.stderr) as {
        ok: boolean;
        stages: Array<{ unmetRequirements: Array<{ code: string }> }>;
      };
      expect(diskPayload.ok).toBe(false);
      expect(diskPayload.stages[0]?.unmetRequirements[0]?.code).toBe("changed");

      const directDisk = await verifyStageManifestArtifacts(verifyStage.evidence, repo);
      expect(directDisk.ok).toBe(false);
      expect(directDisk.unmetRequirements[0]?.code).toBe("changed");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("10. retains active referenced evidence under existing artifact-store retention rules and prunes unreferenced/expired files", async () => {
    const repo = await makeRepo("oss-406-retention-");
    try {
      const head = await resolveGitHead(repo);
      if (!head) throw new Error("expected git HEAD");

      const artifactsDir = join(repo, "artifacts");
      await mkdir(artifactsDir, { recursive: true });
      const activeFile = join(artifactsDir, "active-report.json");
      const expiredRefFile = join(artifactsDir, "expired-report.json");
      const orphanFile = join(artifactsDir, "orphan-report.json");

      await writeFile(activeFile, '{"kind":"active"}\n');
      await writeFile(expiredRefFile, '{"kind":"expired"}\n');
      await writeFile(orphanFile, '{"kind":"orphan"}\n');

      const activeRef = await createEvidenceArtifactRef(
        repo,
        "artifacts/active-report.json",
        "report",
      );
      const expiredRef = await createEvidenceArtifactRef(
        repo,
        "artifacts/expired-report.json",
        "report",
      );

      // Backdate all 3 files past the 7-day retention cutoff.
      const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      await utimes(activeFile, tenDaysAgo, tenDaysAgo);
      await utimes(expiredRefFile, tenDaysAgo, tenDaysAgo);
      await utimes(orphanFile, tenDaysAgo, tenDaysAgo);

      const bp = BlueprintSchema.parse({
        version: 1,
        name: "retention-bp",
        description: "Retention test blueprint",
        stages: [
          {
            id: "verify",
            kind: "verify",
            checks: [{ id: "ok", command: "true" }],
            requiredOutputs: [{ id: "active-proof", kind: "proof_receipt", gate: "test" }],
          },
        ],
      });
      const hash = computeBlueprintHash(bp);
      const state = createBlueprintRun(bp, { runId: "run-retain-1" });
      const started = transitionBlueprintRun(bp, state, { type: "start_stage", stageId: "verify" });
      if (!started.ok) throw new Error(started.message);

      const activeReceipt = createStageEvidenceReceipt({
        runId: state.runId,
        stageId: "verify",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:00:00Z",
        expiresAt: "2026-12-30T12:00:00Z",
        artifacts: [activeRef],
      });
      const expiredReceipt = createStageEvidenceReceipt({
        runId: "run-old",
        stageId: "verify",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-01T12:00:00Z",
        expiresAt: "2026-12-10T12:00:00Z",
        artifacts: [expiredRef],
      });

      const verified = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: hash,
        runId: state.runId,
        stage: firstStage(bp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [activeReceipt],
        now: "2026-12-16T12:05:00Z",
      });
      expect(verified.ok).toBe(true);
      const done = transitionBlueprintRun(
        bp,
        started.state,
        {
          type: "complete_stage",
          stageId: "verify",
          checkResults: [
            {
              id: "ok",
              command: "true",
              exitCode: 0,
              durationMs: 1,
              timedOut: false,
              stdout: "",
              stderr: "",
              revision: head,
            },
          ],
          revision: head,
          evidenceManifest: verified.manifest,
        },
        "2026-12-16T12:05:01Z",
      );
      if (!done.ok) throw new Error(done.message);

      const retained = await collectRetainedEvidencePaths([done.state], repo, {
        now: "2026-12-16T12:05:00Z",
        receipts: [expiredReceipt],
      });
      const prunable = await selectPrunableEvidenceArtifacts(artifactsDir, {
        pattern: /-report\.json$/,
        keep: 0,
        maxAgeDays: 7,
        retainedPaths: retained,
      });

      // Active referenced file is retained; expired-reference and orphan files are prunable.
      expect(prunable).not.toContain(activeFile);
      expect(prunable).toContain(expiredRefFile);
      expect(prunable).toContain(orphanFile);

      // Replaying the retained run with verifyDisk succeeds while activeFile is retained.
      const replayOk = await replayBlueprintRunEvidence(bp, done.state, {
        blueprintHash: hash,
        verifyDisk: true,
        projectRoot: repo,
        now: "2026-12-16T12:05:00Z",
      });
      expect(replayOk.ok).toBe(true);

      // Once an artifact is deleted, disk replay reports `missing`.
      await rm(activeFile);
      const replayMissing = await replayBlueprintRunEvidence(bp, done.state, {
        blueprintHash: hash,
        verifyDisk: true,
        projectRoot: repo,
        now: "2026-12-16T12:05:00Z",
      });
      expect(replayMissing.ok).toBe(false);
      expect(replayMissing.stages[0]?.unmetRequirements[0]?.code).toBe("missing");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("11. CLI complete and run-checks report structured unmet requirements on missing, changed, and mismatched-revision evidence", async () => {
    const repo = await makeRepo("oss-406-cli-errors-");
    try {
      const commitA = await resolveGitHead(repo);
      if (!commitA) throw new Error("expected commitA");

      await mkdir(join(repo, ".engine", "blueprints"), { recursive: true });
      await mkdir(join(repo, ".engine", "evidence"), { recursive: true });
      await mkdir(join(repo, "artifacts"), { recursive: true });
      await writeFile(join(repo, "artifacts", "test-report.json"), '{"passed":1}\n');

      const bp = makeEvidenceBlueprint({ checkCommand: "true" });
      await writeFile(
        join(repo, ".engine", "blueprints", "evidence-check.json"),
        JSON.stringify(bp, null, 2),
      );
      const statePath = join(repo, ".engine", "runs", "cli-err.json");
      expect(
        (await runCli(["init", "--repo", repo, "--run", "cli-err", "--state", statePath], repo))
          .exitCode,
      ).toBe(0);
      expect(
        (
          await runCli(
            ["start", "--repo", repo, "--state", statePath, "--stage", "implement"],
            repo,
          )
        ).exitCode,
      ).toBe(0);

      // Missing receipt -> exit 1 with EVIDENCE_UNMET + missing code.
      const missingRes = await runCli(
        ["complete", "--repo", repo, "--state", statePath, "--stage", "implement", "--json"],
        repo,
      );
      expect(missingRes.exitCode).toBe(1);
      const missingJson = JSON.parse(missingRes.stderr) as {
        code: string;
        unmetRequirements: Array<{ code: string; requirementId: string }>;
      };
      expect(missingJson.code).toBe("EVIDENCE_UNMET");
      expect(missingJson.unmetRequirements[0]?.code).toBe("missing");
      expect(missingJson.unmetRequirements[0]?.requirementId).toBe("test-proof");

      // Create receipt for commitA, then commit B -> complete returns REVISION_MISMATCH.
      const refA = await createEvidenceArtifactRef(repo, "artifacts/test-report.json", "report");
      const receiptA = createStageEvidenceReceipt({
        runId: "cli-err",
        stageId: "implement",
        attempt: 1,
        revision: commitA,
        gate: "test",
        verdict: "pass",
        recordedAt: new Date(Date.now() - 10_000).toISOString(),
        artifacts: [refA],
      });
      const receiptPath = join(repo, ".engine", "evidence", "receipt-a.json");
      await writeFile(receiptPath, JSON.stringify(receiptA, null, 2));

      await writeFile(join(repo, "README.md"), "# commit B\n");
      await git(repo, ["add", "README.md"]);
      await git(repo, ["commit", "-m", "commit B"]);

      const mismatchRes = await runCli(
        [
          "complete",
          "--repo",
          repo,
          "--state",
          statePath,
          "--stage",
          "implement",
          "--evidence",
          receiptPath,
          "--json",
        ],
        repo,
      );
      expect(mismatchRes.exitCode).toBe(1);
      const mismatchJson = JSON.parse(mismatchRes.stderr) as {
        code: string;
        unmetRequirements: Array<{ code: string }>;
      };
      expect(mismatchJson.code).toBe("REVISION_MISMATCH");
      expect(mismatchJson.unmetRequirements[0]?.code).toBe("revision_mismatch");

      // Supplying --revision <commitA> while repo HEAD is commitB MUST still fail closed.
      const forgedRevisionRes = await runCli(
        [
          "complete",
          "--repo",
          repo,
          "--state",
          statePath,
          "--stage",
          "implement",
          "--evidence",
          receiptPath,
          "--revision",
          commitA,
          "--json",
        ],
        repo,
      );
      expect(forgedRevisionRes.exitCode).toBe(1);
      const forgedJson = JSON.parse(forgedRevisionRes.stderr) as {
        code: string;
        unmetRequirements: Array<{ code: string }>;
      };
      expect(forgedJson.code).toBe("REVISION_MISMATCH");
      expect(forgedJson.unmetRequirements[0]?.code).toBe("revision_mismatch");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("12. rejects future recordedAt, disappearing HEAD, unavailable HEAD with expectedRevision, and shared-gate disk tamper", async () => {
    const repo = await makeRepo("oss-406-hardening-");
    try {
      const head = await resolveGitHead(repo);
      if (!head) throw new Error("expected git HEAD");

      await mkdir(join(repo, "artifacts"), { recursive: true });
      await writeFile(join(repo, "artifacts", "first.json"), '{"part":1}\n');
      await writeFile(join(repo, "artifacts", "second.json"), '{"part":2}\n');
      const ref1 = await createEvidenceArtifactRef(repo, "artifacts/first.json", "report");
      const ref2 = await createEvidenceArtifactRef(repo, "artifacts/second.json", "report");

      const sharedGateBp = BlueprintSchema.parse({
        version: 1,
        name: "shared-gate",
        description: "Two requiredOutputs sharing one gate with separate artifacts",
        stages: [
          {
            id: "verify",
            kind: "verify",
            checks: [{ id: "ok", command: "true" }],
            requiredOutputs: [
              {
                id: "first-out",
                kind: "proof_receipt",
                gate: "test",
                path: "artifacts/first.json",
              },
              {
                id: "second-out",
                kind: "proof_receipt",
                gate: "test",
                path: "artifacts/second.json",
              },
            ],
          },
        ],
      });
      const hash = computeBlueprintHash(sharedGateBp);

      // (a) Future recordedAt rejected even with generous maxAgeSeconds.
      const futureReceipt = createStageEvidenceReceipt({
        runId: "run-hard",
        stageId: "verify",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:10:00Z",
        artifacts: [ref1],
      });
      const futureCheck = await verifyStageEvidence({
        blueprint: sharedGateBp,
        blueprintHash: hash,
        runId: "run-hard",
        stage: firstStage(sharedGateBp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [futureReceipt],
        now: "2026-12-16T12:00:00Z",
        defaultMaxAgeSeconds: 3600,
      });
      expect(futureCheck.ok).toBe(false);
      expect(futureCheck.unmetRequirements[0]?.code).toBe("invalid_receipt");
      expect(futureCheck.unmetRequirements[0]?.detail).toContain("future recordedAt");

      // (b) Shared gate with two separate receipts (no requirementId): disk replay catches tampering on the second artifact.
      const r1 = createStageEvidenceReceipt({
        runId: "run-hard",
        stageId: "verify",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:00:00Z",
        artifacts: [ref1],
      });
      const r2 = createStageEvidenceReceipt({
        runId: "run-hard",
        stageId: "verify",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:00:00Z",
        artifacts: [ref2],
      });
      const bothOk = await verifyStageEvidence({
        blueprint: sharedGateBp,
        blueprintHash: hash,
        runId: "run-hard",
        stage: firstStage(sharedGateBp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [r1, r2],
        now: "2026-12-16T12:00:05Z",
      });
      expect(bothOk.ok).toBe(true);

      await writeFile(join(repo, "artifacts", "second.json"), '{"part":999}\n');
      const diskAfterTamper = await verifyStageManifestArtifacts(bothOk.manifest, repo);
      expect(diskAfterTamper.ok).toBe(false);
      expect(
        diskAfterTamper.unmetRequirements.some(
          (u) => u.path === "artifacts/second.json" && u.code === "changed",
        ),
      ).toBe(true);

      // (c) runClaimedStageChecks with expectedRevision fails closed when HEAD is unavailable (zero effects).
      const state = createBlueprintRun(sharedGateBp, { runId: "run-hard" });
      const statePathUnavail = join(repo, ".engine", "runs", "unavail.json");
      await saveRunState(statePathUnavail, state);
      const unavailableHead = await runClaimedStageChecks(
        sharedGateBp,
        statePathUnavail,
        "verify",
        repo,
        {
          expectedRevision: head,
          resolveHead: async () => null,
        },
      );
      expect(unavailableHead.kind).toBe("refused");
      if (unavailableHead.kind === "refused") {
        expect(unavailableHead.code).toBe("REVISION_MISMATCH");
      }

      // (d) runClaimedStageChecks fails closed when known HEAD disappears during check execution.
      const statePathVanish = join(repo, ".engine", "runs", "vanish.json");
      await saveRunState(statePathVanish, state);
      let calls = 0;
      const vanishedHead = await runClaimedStageChecks(
        sharedGateBp,
        statePathVanish,
        "verify",
        repo,
        {
          resolveHead: async () => (++calls === 1 ? head : null),
        },
      );
      expect(vanishedHead.kind).toBe("evidence_failed");
      if (vanishedHead.kind === "evidence_failed") {
        expect(vanishedHead.code).toBe("REVISION_MISMATCH");
        expect(vanishedHead.state.stages.verify?.status).not.toBe("completed");
      }

      // (e) complete_stage rejects a previously verified manifest once its receipt expires by completion time.
      const expBp = makeEvidenceBlueprint({ maxAgeSeconds: 60 });
      const expHash = computeBlueprintHash(expBp);
      const expState0 = createBlueprintRun(expBp, {
        runId: "run-exp-complete",
        now: "2026-12-16T12:00:00Z",
      });
      const expStarted = transitionBlueprintRun(
        expBp,
        expState0,
        { type: "start_stage", stageId: "implement" },
        "2026-12-16T12:00:01Z",
      );
      if (!expStarted.ok) throw new Error(expStarted.message);
      await writeFile(join(repo, "artifacts", "test-report.json"), '{"exp":1}\n');
      const expRef = await createEvidenceArtifactRef(repo, "artifacts/test-report.json", "report");
      const expReceipt = createStageEvidenceReceipt({
        runId: "run-exp-complete",
        stageId: "implement",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:00:00Z",
        artifacts: [expRef],
      });
      const verifiedEarly = await verifyStageEvidence({
        blueprint: expBp,
        blueprintHash: expHash,
        runId: "run-exp-complete",
        stage: firstStage(expBp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [expReceipt],
        now: "2026-12-16T12:00:10Z",
      });
      expect(verifiedEarly.ok).toBe(true);
      const expiredComplete = transitionBlueprintRun(
        expBp,
        expStarted.state,
        {
          type: "complete_stage",
          stageId: "implement",
          revision: head,
          evidenceManifest: verifiedEarly.manifest,
        },
        "2026-12-16T12:05:00Z",
      );
      expect(expiredComplete.ok).toBe(false);
      if (!expiredComplete.ok) {
        expect(expiredComplete.code).toBe("EVIDENCE_UNMET");
        expect(expiredComplete.unmetRequirements?.[0]?.code).toBe("expired");
      }

      // (f) collectRetainedEvidencePaths stops retaining artifacts after requirement maxAgeSeconds elapses.
      const completedEarly = transitionBlueprintRun(
        expBp,
        expStarted.state,
        {
          type: "complete_stage",
          stageId: "implement",
          revision: head,
          evidenceManifest: verifiedEarly.manifest,
        },
        "2026-12-16T12:00:20Z",
      );
      expect(completedEarly.ok).toBe(true);
      if (!completedEarly.ok) return;
      const retainedBeforeAge = await collectRetainedEvidencePaths([completedEarly.state], repo, {
        now: "2026-12-16T12:00:50Z",
      });
      const retainedAfterAge = await collectRetainedEvidencePaths([completedEarly.state], repo, {
        now: "2026-12-16T12:02:00Z",
      });
      expect(retainedBeforeAge.size).toBe(1);
      expect(retainedAfterAge.size).toBe(0);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("13. failed evidence and mismatched revisions never complete a stage or cause duplicate effects", async () => {
    const repo = await makeRepo("oss-406-no-dup-");
    try {
      const commitA = await resolveGitHead(repo);
      if (!commitA) throw new Error("expected commitA");

      const counterFile = join(repo, "counter.log");
      await mkdir(join(repo, "artifacts"), { recursive: true });
      await writeFile(join(repo, "artifacts", "report.json"), '{"v":1}\n');
      const refA = await createEvidenceArtifactRef(repo, "artifacts/report.json", "report");

      await writeFile(join(repo, "README.md"), "# commit B\n");
      await git(repo, ["add", "README.md"]);
      await git(repo, ["commit", "-m", "commit B"]);
      const commitB = await resolveGitHead(repo);
      if (!commitB) throw new Error("expected commitB");

      const counterCmd = `${quoteFixturePath(process.execPath)} -e "require('node:fs').appendFileSync('counter.log', '1\\n')"`;
      const bp = BlueprintSchema.parse({
        version: 1,
        name: "single-effect-evidence",
        description: "Verify single execution with no duplicate effects on failed evidence",
        stages: [
          {
            id: "verify",
            kind: "verify",
            maxRetries: 0,
            checks: [{ id: "count", command: counterCmd }],
            requiredOutputs: [
              { id: "proof", kind: "proof_receipt", gate: "test", path: "artifacts/report.json" },
            ],
          },
        ],
      });

      const statePath = join(repo, ".engine", "runs", "no-dup.json");
      const initState = createBlueprintRun(bp, { runId: "run-no-dup" });
      await saveRunState(statePath, initState);

      // (a) Mismatched expectedRevision fails before claiming -> 0 effects executed.
      const preMismatch = await runClaimedStageChecks(bp, statePath, "verify", repo, {
        expectedRevision: commitA,
      });
      expect(preMismatch.kind).toBe("refused");
      if (preMismatch.kind === "refused") {
        expect(preMismatch.code).toBe("REVISION_MISMATCH");
      }
      expect(existsSync(counterFile)).toBe(false);

      // (b) Check runs once (counter = 1), exits 0, but receipt is for commitA -> stage fails/exhausts, never completes.
      const staleReceipt = createStageEvidenceReceipt({
        runId: "run-no-dup",
        stageId: "verify",
        attempt: 1,
        revision: commitA,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:00:00Z",
        artifacts: [refA],
      });
      const firstRun = await runClaimedStageChecks(bp, statePath, "verify", repo, {
        now: () => "2026-12-16T12:00:05Z",
        evidenceReceipts: [staleReceipt],
      });
      expect(firstRun.kind).toBe("evidence_failed");
      if (firstRun.kind === "evidence_failed") {
        expect(firstRun.code).toBe("REVISION_MISMATCH");
        expect(firstRun.state.stages.verify?.status).toBe("exhausted");
      }
      expect((await readFile(counterFile, "utf8")).trim().split("\n")).toHaveLength(1);

      // (c) A second run-checks attempt is refused (RUN_BLOCKED) and cannot execute a second effect.
      const freshReceiptB = createStageEvidenceReceipt({
        runId: "run-no-dup",
        stageId: "verify",
        attempt: 1,
        revision: commitB,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:00:10Z",
        artifacts: [refA],
      });
      const secondRun = await runClaimedStageChecks(bp, statePath, "verify", repo, {
        now: () => "2026-12-16T12:00:15Z",
        evidenceReceipts: [freshReceiptB],
      });
      expect(secondRun.kind).toBe("refused");
      if (secondRun.kind === "refused") {
        expect(secondRun.code).toBe("RUN_BLOCKED");
      }
      expect((await readFile(counterFile, "utf8")).trim().split("\n")).toHaveLength(1);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("14. same-stage contention under revision-bound requiredOutputs executes once and blocks contender", async () => {
    const repo = await makeRepo("oss-406-contention-");
    try {
      const head = await resolveGitHead(repo);
      if (!head) throw new Error("expected git HEAD");

      const counterFile = join(repo, "counter.log");
      const startedFile = join(repo, "started.flag");
      const releaseFile = join(repo, "release.flag");
      await mkdir(join(repo, ".engine", "blueprints"), { recursive: true });
      await mkdir(join(repo, ".engine", "evidence"), { recursive: true });
      await mkdir(join(repo, "artifacts"), { recursive: true });
      await writeFile(join(repo, "artifacts", "report.json"), '{"contended":true}\n');

      const artifactRef = await createEvidenceArtifactRef(repo, "artifacts/report.json", "report");
      const barrierScript = join(repo, "barrier-check.js");
      await writeFile(
        barrierScript,
        [
          'const fs = require("node:fs");',
          `fs.appendFileSync(${JSON.stringify(counterFile)}, "1\\n");`,
          `fs.writeFileSync(${JSON.stringify(startedFile)}, "1");`,
          "const deadline = Date.now() + 8000;",
          `while (!fs.existsSync(${JSON.stringify(releaseFile)}) && Date.now() < deadline) {`,
          "  Bun.sleepSync(15);",
          "}",
        ].join("\n"),
      );

      const bp = BlueprintSchema.parse({
        version: 1,
        name: "contended-evidence",
        description: "Same-stage contention blueprint with revision-bound evidence",
        stages: [
          {
            id: "verify",
            kind: "verify",
            maxRetries: 1,
            checks: [
              {
                id: "barrier",
                command: `${quoteFixturePath(process.execPath)} ${quoteFixturePath(barrierScript)}`,
              },
            ],
            requiredOutputs: [
              { id: "proof", kind: "proof_receipt", gate: "test", path: "artifacts/report.json" },
            ],
          },
        ],
      });
      await writeFile(
        join(repo, ".engine", "blueprints", "contended-evidence.json"),
        JSON.stringify(bp, null, 2),
      );

      const statePath = join(repo, ".engine", "runs", "contended.json");
      expect(
        (await runCli(["init", "--repo", repo, "--run", "contended", "--state", statePath], repo))
          .exitCode,
      ).toBe(0);

      const receipt = createStageEvidenceReceipt({
        runId: "contended",
        stageId: "verify",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: new Date(Date.now() - 5_000).toISOString(),
        artifacts: [artifactRef],
      });
      const receiptPath = join(repo, ".engine", "evidence", "verify.json");
      await writeFile(receiptPath, JSON.stringify(receipt, null, 2));

      const args = [
        "run-checks",
        "--repo",
        repo,
        "--state",
        statePath,
        "--stage",
        "verify",
        "--evidence",
        receiptPath,
        "--json",
      ];

      // Start winner, wait until it enters the barrier, then launch contender.
      const winnerPromise = runCli(args, repo);
      const waitDeadline = Date.now() + 8_000;
      while (!existsSync(startedFile) && Date.now() < waitDeadline) {
        await Bun.sleep(15);
      }
      expect(existsSync(startedFile)).toBe(true);

      const contender = await runCli(args, repo);
      expect(contender.exitCode).toBe(1);
      const contenderJson = JSON.parse(contender.stderr) as { code: string };
      expect(contenderJson.code).toBe("STAGE_CLAIMED");

      // Release the winner and confirm single execution + completed verified manifest.
      await writeFile(releaseFile, "go");
      const winner = await winnerPromise;
      expect(winner.exitCode).toBe(0);
      expect((await readFile(counterFile, "utf8")).trim().split("\n")).toHaveLength(1);

      const replay = await runCli(
        ["replay", "--repo", repo, "--state", statePath, "--verify-disk", "--json"],
        repo,
        { PATH: "" },
      );
      expect(replay.exitCode).toBe(0);
      expect((await readFile(counterFile, "utf8")).trim().split("\n")).toHaveLength(1);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("15. disjoint stages execute concurrently and both persist verified revision-bound evidence", async () => {
    const repo = await makeRepo("oss-406-disjoint-");
    try {
      const head = await resolveGitHead(repo);
      if (!head) throw new Error("expected git HEAD");

      const counterA = join(repo, "counter-a.log");
      const counterB = join(repo, "counter-b.log");
      await mkdir(join(repo, ".engine", "blueprints"), { recursive: true });
      await mkdir(join(repo, ".engine", "evidence"), { recursive: true });
      await mkdir(join(repo, "artifacts"), { recursive: true });
      await writeFile(join(repo, "artifacts", "a.json"), '{"stage":"a"}\n');
      await writeFile(join(repo, "artifacts", "b.json"), '{"stage":"b"}\n');

      const refA = await createEvidenceArtifactRef(repo, "artifacts/a.json", "report");
      const refB = await createEvidenceArtifactRef(repo, "artifacts/b.json", "report");

      // Checks run in the repo, so relative names keep Windows backslashes out of the JS source.
      const cmdA = `${quoteFixturePath(process.execPath)} -e "require('node:fs').appendFileSync('counter-a.log', '1\\n'); Bun.sleepSync(80);"`;
      const cmdB = `${quoteFixturePath(process.execPath)} -e "require('node:fs').appendFileSync('counter-b.log', '1\\n'); Bun.sleepSync(80);"`;

      const bp = BlueprintSchema.parse({
        version: 1,
        name: "disjoint-evidence",
        description: "Parallel disjoint stages with independent revision-bound evidence",
        stages: [
          {
            id: "verify-a",
            kind: "verify",
            needs: [],
            checks: [{ id: "check-a", command: cmdA }],
            requiredOutputs: [
              { id: "proof-a", kind: "proof_receipt", gate: "test-a", path: "artifacts/a.json" },
            ],
          },
          {
            id: "verify-b",
            kind: "verify",
            needs: [],
            checks: [{ id: "check-b", command: cmdB }],
            requiredOutputs: [
              { id: "proof-b", kind: "proof_receipt", gate: "test-b", path: "artifacts/b.json" },
            ],
          },
        ],
      });
      await writeFile(
        join(repo, ".engine", "blueprints", "disjoint-evidence.json"),
        JSON.stringify(bp, null, 2),
      );

      const statePath = join(repo, ".engine", "runs", "disjoint.json");
      expect(
        (await runCli(["init", "--repo", repo, "--run", "disjoint", "--state", statePath], repo))
          .exitCode,
      ).toBe(0);

      const ts = new Date(Date.now() - 5_000).toISOString();
      const receiptA = createStageEvidenceReceipt({
        runId: "disjoint",
        stageId: "verify-a",
        attempt: 1,
        revision: head,
        gate: "test-a",
        verdict: "pass",
        recordedAt: ts,
        artifacts: [refA],
      });
      const receiptB = createStageEvidenceReceipt({
        runId: "disjoint",
        stageId: "verify-b",
        attempt: 1,
        revision: head,
        gate: "test-b",
        verdict: "pass",
        recordedAt: ts,
        artifacts: [refB],
      });
      const pathA = join(repo, ".engine", "evidence", "a.json");
      const pathB = join(repo, ".engine", "evidence", "b.json");
      await writeFile(pathA, JSON.stringify(receiptA, null, 2));
      await writeFile(pathB, JSON.stringify(receiptB, null, 2));

      const [resA, resB] = await Promise.all([
        runCli(
          [
            "run-checks",
            "--repo",
            repo,
            "--state",
            statePath,
            "--stage",
            "verify-a",
            "--evidence",
            pathA,
            "--json",
          ],
          repo,
        ),
        runCli(
          [
            "run-checks",
            "--repo",
            repo,
            "--state",
            statePath,
            "--stage",
            "verify-b",
            "--evidence",
            pathB,
            "--json",
          ],
          repo,
        ),
      ]);
      expect(resA.exitCode).toBe(0);
      expect(resB.exitCode).toBe(0);
      expect((await readFile(counterA, "utf8")).trim().split("\n")).toHaveLength(1);
      expect((await readFile(counterB, "utf8")).trim().split("\n")).toHaveLength(1);

      const finalState = await loadRunState(statePath);
      expect(finalState.ok).toBe(true);
      if (finalState.ok) {
        expect(finalState.state.lifecycle.phase).toBe("completed");
        expect(finalState.state.stages["verify-a"]?.status).toBe("completed");
        expect(finalState.state.stages["verify-b"]?.status).toBe("completed");
      }

      const replay = await runCli(
        ["replay", "--repo", repo, "--state", statePath, "--verify-disk", "--json"],
        repo,
        { PATH: "" },
      );
      expect(replay.exitCode).toBe(0);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("16. concurrent approval pauses checked stage with requiredOutputs across restart without rerun or auto-completion, then reconciles and enforces attempt-bound evidence on retry", async () => {
    const repo = await makeRepo("oss-406-pause-reconcile-");
    try {
      const head = await resolveGitHead(repo);
      if (!head) throw new Error("expected git HEAD");

      const counterFile = join(repo, "counter.log");
      const startedFile = join(repo, "started");
      const releaseFile = join(repo, "release");
      await mkdir(join(repo, ".engine", "blueprints"), { recursive: true });
      await mkdir(join(repo, ".engine", "evidence"), { recursive: true });
      await mkdir(join(repo, "artifacts"), { recursive: true });
      await writeFile(join(repo, "artifacts", "report.json"), '{"pausedIntegration":true}\n');

      const artifactRef = await createEvidenceArtifactRef(repo, "artifacts/report.json", "report");
      const barrierScript = join(repo, "barrier-check.js");
      await writeFile(
        barrierScript,
        [
          'const fs = require("node:fs");',
          `fs.appendFileSync(${JSON.stringify(counterFile)}, "1\\n");`,
          `fs.writeFileSync(${JSON.stringify(startedFile)}, "1");`,
          "const deadline = Date.now() + 8000;",
          `while (!fs.existsSync(${JSON.stringify(releaseFile)}) && Date.now() < deadline) {`,
          "  Bun.sleepSync(15);",
          "}",
        ].join("\n"),
      );

      const bp = BlueprintSchema.parse({
        version: 1,
        name: "pause-evidence",
        description: "Reconciliation pause combined with revision-bound requiredOutputs",
        stages: [
          {
            id: "verify",
            kind: "verify",
            needs: [],
            maxRetries: 2,
            checks: [
              {
                id: "barrier",
                command: `${quoteFixturePath(process.execPath)} ${quoteFixturePath(barrierScript)}`,
              },
            ],
            requiredOutputs: [
              { id: "proof", kind: "proof_receipt", gate: "test", path: "artifacts/report.json" },
            ],
          },
          {
            id: "review",
            kind: "approve",
            needs: [],
            prompt: "Approve release",
            requireReason: true,
          },
        ],
      });
      const bpHash = computeBlueprintHash(bp);
      await writeFile(
        join(repo, ".engine", "blueprints", "pause-evidence.json"),
        JSON.stringify(bp, null, 2),
      );

      const statePath = join(repo, ".engine", "runs", "pause-ev.json");
      const baseArgs = ["--repo", repo, "--state", statePath, "--json"];
      expect(
        (await runCli(["init", "--repo", repo, "--run", "pause-ev", "--state", statePath], repo))
          .exitCode,
      ).toBe(0);

      const receipt1 = createStageEvidenceReceipt({
        runId: "pause-ev",
        stageId: "verify",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: new Date(Date.now() - 5_000).toISOString(),
        artifacts: [artifactRef],
      });
      const receipt1Path = join(repo, ".engine", "evidence", "attempt-1.json");
      await writeFile(receipt1Path, JSON.stringify(receipt1, null, 2));

      const verifyAttempt1Args = [
        "run-checks",
        ...baseArgs,
        "--stage",
        "verify",
        "--evidence",
        receipt1Path,
      ];

      const runnerPromise = runCli(verifyAttempt1Args, repo);
      const waitDeadline = Date.now() + 8_000;
      while (!existsSync(startedFile) && Date.now() < waitDeadline) {
        await Bun.sleep(15);
      }
      expect(existsSync(startedFile)).toBe(true);
      expect((await readFile(counterFile, "utf8")).trim().split("\n")).toHaveLength(1);

      // Concurrently approve the parallel approval gate while verify is running.
      const gate = await runCli(["start", ...baseArgs, "--stage", "review"], repo);
      expect(gate.exitCode, gate.stderr).toBe(2);
      const token = (
        JSON.parse(gate.stdout) as { state: { stages: { review: { approvalToken: string } } } }
      ).state.stages.review.approvalToken;
      const approval = await runCli(
        [
          "approve",
          ...baseArgs,
          "--stage",
          "review",
          "--decision",
          "approved",
          "--approver",
          "alice",
          "--token",
          token,
          "--reason",
          "reviewed concurrently",
        ],
        repo,
      );
      expect(approval.exitCode, approval.stderr).toBe(0);

      // Release verify: even with valid attempt-1 evidence, approval conflict must pause, not complete.
      await writeFile(releaseFile, "go");
      const first = await runnerPromise;
      expect(first.exitCode).toBe(1);
      expect((JSON.parse(first.stderr) as { code: string }).code).toBe("STATE_CONFLICT");

      const paused = await loadRunState(statePath);
      expect(paused.ok).toBe(true);
      if (!paused.ok) throw new Error(paused.errors.join("\n"));
      expect(paused.state.stages.review?.status).toBe("approved");
      expect(paused.state.stages.verify).toMatchObject({
        status: "running",
        attempt: 1,
        claim: { conflict: { reason: expect.stringContaining("effects may have happened") } },
      });

      // Across restart: run-checks refuses without rerunning or mutating paused state.
      for (let restart = 0; restart < 2; restart++) {
        const again = await runCli(verifyAttempt1Args, repo);
        expect(again.exitCode).toBe(1);
        expect((JSON.parse(again.stderr) as { code: string }).code).toBe("STATE_CONFLICT");
        expect((await readFile(counterFile, "utf8")).trim().split("\n")).toHaveLength(1);
        expect(await loadRunState(statePath)).toEqual(paused);
      }

      // CLI `complete` with valid evidence refuses without completing or mutating paused state.
      const cliComplete = await runCli(
        ["complete", ...baseArgs, "--stage", "verify", "--evidence", receipt1Path],
        repo,
      );
      expect(cliComplete.exitCode).toBe(1);
      expect((JSON.parse(cliComplete.stderr) as { code: string }).code).toBe("CHECKS_INCOMPLETE");
      expect(await loadRunState(statePath)).toEqual(paused);

      // Direct transition API cannot auto-complete a paused attempt even with passing checks + valid manifest.
      const verifyStage = firstStage(bp);
      const pausedStage = paused.state.stages.verify;
      const pausedClaimId = pausedStage?.status === "running" ? pausedStage.claim?.id : undefined;
      const verifiedForPaused = await verifyStageEvidence({
        blueprint: bp,
        blueprintHash: bpHash,
        runId: "pause-ev",
        stage: verifyStage,
        attempt: 1,
        ...(pausedClaimId ? { claimId: pausedClaimId } : {}),
        projectRoot: repo,
        expectedRevision: head,
        receipts: [receipt1],
        now: new Date().toISOString(),
      });
      expect(verifiedForPaused.ok).toBe(true);
      const directComplete = transitionBlueprintRun(bp, paused.state, {
        type: "complete_stage",
        stageId: "verify",
        checkResults: [
          {
            id: "barrier",
            command: "true",
            exitCode: 0,
            timedOut: false,
            durationMs: 1,
            stdout: "",
            stderr: "",
            revision: head,
          },
        ],
        revision: head,
        evidenceManifest: verifiedForPaused.manifest,
      });
      expect(directComplete.ok).toBe(false);
      if (!directComplete.ok) {
        expect(directComplete.code).toBe("INVALID_TRANSITION");
      }

      // Explicit reconciliation via `fail` spends attempt 1 and transitions to retry_waiting.
      const reconciled = await runCli(
        ["fail", ...baseArgs, "--stage", "verify", "--error", "reconciled after conflict"],
        repo,
      );
      expect(reconciled.exitCode, reconciled.stderr).toBe(0);
      expect(
        (JSON.parse(reconciled.stdout) as { state: { stages: { verify: unknown } } }).state.stages
          .verify,
      ).toMatchObject({ status: "retry_waiting", attempts: 1 });

      // Attempt 2 reusing attempt-1 receipt is rejected (attempt_mismatch) and spends attempt 2.
      const staleRetry = await runCli(verifyAttempt1Args, repo);
      expect(staleRetry.exitCode).toBe(1);
      const staleRetryJson = JSON.parse(staleRetry.stderr) as {
        code: string;
        unmetRequirements: Array<{ code: string }>;
      };
      expect(staleRetryJson.code).toBe("EVIDENCE_UNMET");
      expect(staleRetryJson.unmetRequirements[0]?.code).toBe("attempt_mismatch");
      expect((await readFile(counterFile, "utf8")).trim().split("\n")).toHaveLength(2);

      // Attempt 3 with fresh attempt-3 receipt bound to current HEAD completes cleanly.
      const receipt3 = createStageEvidenceReceipt({
        runId: "pause-ev",
        stageId: "verify",
        attempt: 3,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: new Date(Date.now() - 2_000).toISOString(),
        artifacts: [artifactRef],
      });
      const receipt3Path = join(repo, ".engine", "evidence", "attempt-3.json");
      await writeFile(receipt3Path, JSON.stringify(receipt3, null, 2));

      const finalTry = await runCli(
        ["run-checks", ...baseArgs, "--stage", "verify", "--evidence", receipt3Path],
        repo,
      );
      expect(finalTry.exitCode, finalTry.stderr).toBe(0);
      expect((await readFile(counterFile, "utf8")).trim().split("\n")).toHaveLength(3);

      const finalState = await loadRunState(statePath);
      expect(finalState.ok).toBe(true);
      if (finalState.ok) {
        expect(finalState.state.lifecycle.phase).toBe("completed");
        expect(finalState.state.stages.verify).toMatchObject({ status: "completed", attempts: 3 });
        expect(finalState.state.stages.review?.status).toBe("approved");
      }

      const replay = await runCli(
        ["replay", "--repo", repo, "--state", statePath, "--verify-disk", "--json"],
        repo,
        { PATH: "" },
      );
      expect(replay.exitCode, replay.stderr).toBe(0);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("17. concurrent approval pauses instead of auto-failing even when requiredOutputs evidence is missing", async () => {
    const repo = await makeRepo("oss-406-pause-missing-ev-");
    try {
      const counterFile = join(repo, "counter.log");
      const startedFile = join(repo, "started");
      const releaseFile = join(repo, "release");
      await mkdir(join(repo, ".engine", "blueprints"), { recursive: true });
      await mkdir(join(repo, "artifacts"), { recursive: true });
      await writeFile(join(repo, "artifacts", "report.json"), '{"missingReceipt":true}\n');

      const barrierScript = join(repo, "barrier-check.js");
      await writeFile(
        barrierScript,
        [
          'const fs = require("node:fs");',
          `fs.appendFileSync(${JSON.stringify(counterFile)}, "1\\n");`,
          `fs.writeFileSync(${JSON.stringify(startedFile)}, "1");`,
          "const deadline = Date.now() + 8000;",
          `while (!fs.existsSync(${JSON.stringify(releaseFile)}) && Date.now() < deadline) {`,
          "  Bun.sleepSync(15);",
          "}",
        ].join("\n"),
      );

      const bp = BlueprintSchema.parse({
        version: 1,
        name: "pause-missing-evidence",
        description: "Approval conflict takes precedence over evidence failure during settlement",
        stages: [
          {
            id: "verify",
            kind: "verify",
            needs: [],
            maxRetries: 1,
            checks: [
              {
                id: "barrier",
                command: `${quoteFixturePath(process.execPath)} ${quoteFixturePath(barrierScript)}`,
              },
            ],
            requiredOutputs: [
              { id: "proof", kind: "proof_receipt", gate: "test", path: "artifacts/report.json" },
            ],
          },
          {
            id: "review",
            kind: "approve",
            needs: [],
            prompt: "Approve release",
            requireReason: true,
          },
        ],
      });
      await writeFile(
        join(repo, ".engine", "blueprints", "pause-missing-evidence.json"),
        JSON.stringify(bp, null, 2),
      );

      const statePath = join(repo, ".engine", "runs", "pause-missing.json");
      const baseArgs = ["--repo", repo, "--state", statePath, "--json"];
      expect(
        (
          await runCli(
            ["init", "--repo", repo, "--run", "pause-missing", "--state", statePath],
            repo,
          )
        ).exitCode,
      ).toBe(0);

      // Run verify WITHOUT --evidence so evidence verification fails at settlement time.
      const runnerPromise = runCli(["run-checks", ...baseArgs, "--stage", "verify"], repo);
      const waitDeadline = Date.now() + 8_000;
      while (!existsSync(startedFile) && Date.now() < waitDeadline) {
        await Bun.sleep(15);
      }
      expect(existsSync(startedFile)).toBe(true);

      const gate = await runCli(["start", ...baseArgs, "--stage", "review"], repo);
      expect(gate.exitCode, gate.stderr).toBe(2);
      const token = (
        JSON.parse(gate.stdout) as { state: { stages: { review: { approvalToken: string } } } }
      ).state.stages.review.approvalToken;
      expect(
        (
          await runCli(
            [
              "approve",
              ...baseArgs,
              "--stage",
              "review",
              "--decision",
              "approved",
              "--approver",
              "alice",
              "--token",
              token,
              "--reason",
              "approved while verify running",
            ],
            repo,
          )
        ).exitCode,
      ).toBe(0);

      await writeFile(releaseFile, "go");
      const first = await runnerPromise;
      expect(first.exitCode).toBe(1);
      expect((JSON.parse(first.stderr) as { code: string }).code).toBe("STATE_CONFLICT");

      const paused = await loadRunState(statePath);
      expect(paused.ok).toBe(true);
      if (!paused.ok) throw new Error(paused.errors.join("\n"));
      expect(paused.state.stages.review?.status).toBe("approved");
      expect(paused.state.stages.verify).toMatchObject({
        status: "running",
        attempt: 1,
        claim: { conflict: { reason: expect.stringContaining("effects may have happened") } },
      });

      const restart = await runCli(["run-checks", ...baseArgs, "--stage", "verify"], repo);
      expect(restart.exitCode).toBe(1);
      expect((JSON.parse(restart.stderr) as { code: string }).code).toBe("STATE_CONFLICT");
      expect((await readFile(counterFile, "utf8")).trim().split("\n")).toHaveLength(1);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("18. structured stages reject untagged check results while legacy stages allow checks in a submodule cwd", async () => {
    const repo = await makeRepo("oss-406-review-fixes-");
    const subRepo = await makeRepo("oss-406-subrepo-");
    try {
      await writeFile(join(subRepo, "sub.txt"), "submodule commit\n");
      await git(subRepo, ["add", "sub.txt"]);
      await git(subRepo, ["commit", "-m", "subrepo commit"]);
      const head = await resolveGitHead(repo);
      const subHead = await resolveGitHead(subRepo);
      if (!head || !subHead) throw new Error("expected git HEADs");
      expect(subHead).not.toBe(head);

      await mkdir(join(repo, "artifacts"), { recursive: true });
      await writeFile(join(repo, "artifacts", "out.json"), '{"ok":true}\n');
      const ref = await createEvidenceArtifactRef(repo, "artifacts/out.json", "report");

      // (a) Structured evidence stage refuses untagged CheckRunResult (missing revision).
      const structuredBp = BlueprintSchema.parse({
        version: 1,
        name: "require-check-rev",
        description: "Structured stage requires check result revision tag",
        stages: [
          {
            id: "verify",
            kind: "verify",
            checks: [{ id: "ok", command: "true" }],
            requiredOutputs: [
              { id: "proof", kind: "proof_receipt", gate: "test", path: "artifacts/out.json" },
            ],
          },
        ],
      });
      const structuredHash = computeBlueprintHash(structuredBp);
      const init = createBlueprintRun(structuredBp, {
        runId: "untagged-check",
        now: "2026-12-16T12:00:00Z",
      });
      const started = transitionBlueprintRun(
        structuredBp,
        init,
        { type: "start_stage", stageId: "verify" },
        "2026-12-16T12:00:01Z",
      );
      if (!started.ok) throw new Error(started.message);
      const receipt = createStageEvidenceReceipt({
        runId: "untagged-check",
        stageId: "verify",
        attempt: 1,
        revision: head,
        gate: "test",
        verdict: "pass",
        recordedAt: "2026-12-16T12:00:00Z",
        artifacts: [ref],
      });
      const verified = await verifyStageEvidence({
        blueprint: structuredBp,
        blueprintHash: structuredHash,
        runId: "untagged-check",
        stage: firstStage(structuredBp),
        attempt: 1,
        projectRoot: repo,
        expectedRevision: head,
        receipts: [receipt],
        now: "2026-12-16T12:00:02Z",
      });
      expect(verified.ok).toBe(true);
      const untagged = transitionBlueprintRun(
        structuredBp,
        started.state,
        {
          type: "complete_stage",
          stageId: "verify",
          revision: head,
          evidenceManifest: verified.manifest,
          checkResults: [
            {
              id: "ok",
              command: "true",
              exitCode: 0,
              timedOut: false,
              durationMs: 1,
              stdout: "",
              stderr: "",
            },
          ],
        },
        "2026-12-16T12:00:03Z",
      );
      expect(untagged.ok).toBe(false);
      if (!untagged.ok) {
        expect(untagged.code).toBe("REVISION_MISMATCH");
        expect(untagged.unmetRequirements?.[0]?.detail).toContain("no recorded revision");
      }

      // (b) Legacy stage (no structured outputs or --revision) allows check.cwd in a separate repo.
      const legacyBp = BlueprintSchema.parse({
        version: 1,
        name: "legacy-subrepo",
        description: "Legacy verify stage running a check in another repo",
        stages: [
          {
            id: "verify",
            kind: "verify",
            checks: [{ id: "sub", command: "true", cwd: subRepo }],
          },
        ],
      });
      const statePath = join(repo, ".engine", "runs", "legacy-sub.json");
      await saveRunState(
        statePath,
        createBlueprintRun(legacyBp, {
          runId: "legacy-sub",
        }),
      );
      const legacyRun = await runClaimedStageChecks(legacyBp, statePath, "verify", repo);
      expect(legacyRun.kind).toBe("settled");
      if (legacyRun.kind === "settled") {
        expect(legacyRun.state.stages.verify?.status).toBe("completed");
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(subRepo, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("blueprint-evidence concurrent scale, determinism, and fail-closed parity", () => {
  test("loadEvidenceReceipts loads 240+ receipts in deterministic sorted order and enforces caps and error precedence", async () => {
    await withTempDir(async (dir) => {
      const receiptsDir = join(dir, "receipts");
      await mkdir(receiptsDir, { recursive: true });
      const count = 240;

      // Write 240 receipts in reverse order to confirm deterministic filename sorting.
      await Promise.all(
        Array.from({ length: count }, (_, idx) => {
          const id = String(count - 1 - idx).padStart(4, "0");
          return writeFile(
            join(receiptsDir, `receipt-${id}.json`),
            JSON.stringify({ id: `r-${id}`, index: count - 1 - idx }),
          );
        }),
      );
      // Hidden and non-JSON files must be ignored.
      await writeFile(join(receiptsDir, ".hidden.json"), '{"ignored":true}');
      await writeFile(join(receiptsDir, "notes.txt"), "not json");

      const loaded = await loadEvidenceReceipts([receiptsDir]);
      expect(loaded.ok).toBe(true);
      if (loaded.ok) {
        expect(loaded.receipts).toHaveLength(count);
        const indices = loaded.receipts.map((entry) => (entry as { index: number }).index);
        expect(indices).toEqual(Array.from({ length: count }, (_, idx) => idx));
      }

      // Cap enforcement reports the exact first file that exceeds maxReceipts.
      const capped = await loadEvidenceReceipts([receiptsDir], { maxReceipts: 100 });
      expect(capped.ok).toBe(false);
      if (!capped.ok) {
        expect(capped.code).toBe("invalid_receipt");
        expect(capped.path).toBe(join(receiptsDir, "receipt-0100.json"));
        expect(capped.detail).toContain("exceeds limit (100)");
      }

      // Corrupt JSON fails deterministically on the earliest corrupt file even when later errors exist.
      const badDir = join(dir, "bad-receipts");
      await mkdir(badDir, { recursive: true });
      await Promise.all(
        Array.from({ length: 80 }, (_, idx) =>
          writeFile(
            join(badDir, `r-${String(idx).padStart(3, "0")}.json`),
            JSON.stringify({ idx }),
          ),
        ),
      );
      const firstCorrupt = join(badDir, "r-010.json");
      const laterCorrupt = join(badDir, "r-060.json");
      await writeFile(firstCorrupt, "{not valid json");
      await writeFile(laterCorrupt, "{also invalid");

      const corruptRes = await loadEvidenceReceipts([badDir]);
      expect(corruptRes.ok).toBe(false);
      if (!corruptRes.ok) {
        expect(corruptRes.code).toBe("invalid_receipt");
        expect(corruptRes.path).toBe(firstCorrupt);
        expect(corruptRes.detail).toContain("invalid JSON");
      }

      // Oversized receipt fails with invalid_receipt and exact size detail.
      const overDir = join(dir, "oversized");
      await mkdir(overDir, { recursive: true });
      await writeFile(join(overDir, "a-small.json"), '{"ok":true}');
      const bigFile = join(overDir, "b-big.json");
      await writeFile(bigFile, JSON.stringify({ pad: "x".repeat(4096) }));
      const overRes = await loadEvidenceReceipts([overDir], { maxBytes: 1024 });
      expect(overRes.ok).toBe(false);
      if (!overRes.ok) {
        expect(overRes.code).toBe("invalid_receipt");
        expect(overRes.path).toBe(bigFile);
        expect(overRes.detail).toContain("exceeds size limit");
      }

      // Non-regular file (directory named *.json) fails closed as inaccessible.
      const nonRegDir = join(dir, "non-regular");
      await mkdir(join(nonRegDir, "001-dir.json"), { recursive: true });
      const nonRegRes = await loadEvidenceReceipts([nonRegDir]);
      expect(nonRegRes.ok).toBe(false);
      if (!nonRegRes.ok) {
        expect(nonRegRes.code).toBe("inaccessible");
        expect(nonRegRes.path).toBe(join(nonRegDir, "001-dir.json"));
      }

      // Symlinked receipt fails closed via O_NOFOLLOW as inaccessible (POSIX).
      if (!IS_WIN) {
        const symDir = join(dir, "symlink-receipts");
        await mkdir(symDir, { recursive: true });
        const target = join(dir, "real-receipt.json");
        await writeFile(target, '{"ok":true}');
        const linkPath = join(symDir, "002-link.json");
        await symlink(target, linkPath);
        const symRes = await loadEvidenceReceipts([symDir]);
        expect(symRes.ok).toBe(false);
        if (!symRes.ok) {
          expect(symRes.code).toBe("inaccessible");
          expect(symRes.path).toBe(linkPath);
        }
      }
    });
  });

  test("verifyStageEvidence, verifyStageManifestArtifacts, replayBlueprintRunEvidence, and retention handle 200+ artifacts deterministically", async () => {
    await withTempDir(async (dir) => {
      const artifactsDir = join(dir, "artifacts");
      await mkdir(artifactsDir, { recursive: true });
      const revision = "a".repeat(40);
      const now = "2026-12-16T12:05:00Z";
      const recordedAt = "2026-12-16T12:00:00Z";
      const artifactCount = 210;

      // Create 210 distinct artifact files and corresponding requiredOutputs + receipts.
      const refs = await Promise.all(
        Array.from({ length: artifactCount }, async (_, idx) => {
          const relPath = `artifacts/report-${String(idx).padStart(4, "0")}.json`;
          await writeFile(join(dir, relPath), JSON.stringify({ idx, status: "ok" }));
          return createEvidenceArtifactRef(dir, relPath, "report");
        }),
      );

      const requiredOutputs = refs.map((ref, idx) => ({
        id: `req-${String(idx).padStart(4, "0")}`,
        kind: "proof_receipt" as const,
        gate: "test",
        artifactKind: "report" as const,
        path: ref.path,
      }));

      const bp = BlueprintSchema.parse({
        version: 1,
        name: "scale-evidence",
        description: "210 requiredOutputs concurrency parity test",
        stages: [
          {
            id: "verify",
            kind: "verify",
            checks: [{ id: "ok", command: "true" }],
            requiredOutputs,
          },
        ],
      });
      const bpHash = computeBlueprintHash(bp);
      const stage = firstStage(bp);

      const receipts = refs.map((ref, idx) =>
        createStageEvidenceReceipt({
          requirementId: `req-${String(idx).padStart(4, "0")}`,
          runId: "scale-run-1",
          stageId: "verify",
          attempt: 1,
          revision,
          gate: "test",
          verdict: "pass",
          recordedAt,
          artifacts: [ref],
        }),
      );

      // Run verification twice and verify exact deterministic output & replayDigest.
      const [first, second] = await Promise.all([
        verifyStageEvidence({
          blueprint: bp,
          blueprintHash: bpHash,
          runId: "scale-run-1",
          stage,
          attempt: 1,
          projectRoot: dir,
          expectedRevision: revision,
          receipts,
          now,
        }),
        verifyStageEvidence({
          blueprint: bp,
          blueprintHash: bpHash,
          runId: "scale-run-1",
          stage,
          attempt: 1,
          projectRoot: dir,
          expectedRevision: revision,
          receipts,
          now,
        }),
      ]);

      expect(first.ok).toBe(true);
      expect(first.manifest.observations).toHaveLength(artifactCount);
      expect(first.manifest.observations.map((obs) => obs.requirementId)).toEqual(
        requiredOutputs.map((r) => r.id),
      );
      expect(first.manifest.replayDigest).toBe(second.manifest.replayDigest);

      // Disk manifest re-verification passes cleanly across all 210 artifacts.
      const diskReplay = await verifyStageManifestArtifacts(first.manifest, dir, { now });
      expect(diskReplay.ok).toBe(true);
      expect(diskReplay.replayDigest).toBe(first.manifest.replayDigest);

      // Build completed run state and verify replayBlueprintRunEvidence + retention + pruning.
      let state = createBlueprintRun(bp, { runId: "scale-run-1", now: recordedAt });
      const started = transitionBlueprintRun(
        bp,
        state,
        { type: "start_stage", stageId: "verify" },
        "2026-12-16T12:00:01Z",
      );
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const completed = transitionBlueprintRun(
        bp,
        started.state,
        {
          type: "complete_stage",
          stageId: "verify",
          revision,
          evidenceManifest: first.manifest,
          checkResults: [
            {
              id: "ok",
              command: "true",
              exitCode: 0,
              timedOut: false,
              durationMs: 1,
              stdout: "",
              stderr: "",
              revision,
            },
          ],
        },
        now,
      );
      expect(completed.ok).toBe(true);
      if (!completed.ok) return;
      state = completed.state;

      const fullReplay = await replayBlueprintRunEvidence(bp, state, {
        blueprintHash: bpHash,
        verifyDisk: true,
        projectRoot: dir,
        currentRevision: revision,
        now,
      });
      expect(fullReplay.ok).toBe(true);
      expect(fullReplay.stages).toHaveLength(1);
      expect(fullReplay.stages[0]?.replayDigest).toBe(first.manifest.replayDigest);

      // Add 40 unreferenced old artifact files and confirm only those 40 are selected for pruning.
      const unreferencedNames: string[] = [];
      const oldDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      await Promise.all(
        Array.from({ length: 40 }, async (_, idx) => {
          const name = `report-orphan-${String(idx).padStart(3, "0")}.json`;
          unreferencedNames.push(join(artifactsDir, name));
          const full = join(artifactsDir, name);
          await writeFile(full, JSON.stringify({ orphan: idx }));
          await utimes(full, oldDate, oldDate);
        }),
      );
      unreferencedNames.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

      const retained = await collectRetainedEvidencePaths([state], dir, { now });
      expect(retained.size).toBe(artifactCount);

      const prunable = await selectPrunableEvidenceArtifacts(artifactsDir, {
        pattern: /^report-.*\.json$/,
        keep: 10,
        maxAgeDays: 7,
        retainedPaths: retained,
      });
      expect(prunable).toEqual(unreferencedNames);

      // Tampering one artifact causes disk replay to fail with exact deterministic unmet requirement.
      await writeFile(join(dir, "artifacts/report-0150.json"), '{"tampered":true}');
      const tamperedReplay = await verifyStageManifestArtifacts(first.manifest, dir, { now });
      expect(tamperedReplay.ok).toBe(false);
      expect(tamperedReplay.unmetRequirements).toHaveLength(1);
      expect(tamperedReplay.unmetRequirements[0]).toMatchObject({
        requirementId: "req-0150",
        code: "changed",
        path: "artifacts/report-0150.json",
      });
    });
  });
});
