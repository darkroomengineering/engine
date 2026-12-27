// Attempt claims for blueprint stages that run checks.
//
// A runner claims the attempt under the state lock, releases the lock while the
// checks run, then takes it again to settle. Only the runner holding the
// current claim may record results, so two CLIs racing on one ready stage run
// its checks once. When a decision or blocker changes the run while checks run,
// the claim stays with a conflict marker: the checks may have acted, so no
// runner may start them again until a person records the outcome with `fail`.

import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type AttemptClaim,
  type Blueprint,
  type BlueprintRunState,
  type CheckRunResult,
  type DeadEndEntry,
  GitRevisionSchema,
  type StageEvidenceManifest,
  type StageHaltReason,
  type StageState,
  type UnmetEvidenceRequirement,
} from "../schemas/blueprint.ts";
import { ATTEMPT_ID_RE } from "../schemas/run-ledger.ts";
import {
  type EvidenceFsDeps,
  getCheckableRequiredOutputs,
  loadEvidenceReceipts,
  resolveGitHead,
  verifyStageEvidence,
} from "./blueprint-evidence.ts";
import {
  buildCheckFailurePackets,
  classifyEvidenceErrorCode,
  effectiveMaxAttempts,
  evaluateBlueprintRun,
  formatUnmetRequirements,
  loadRunState,
  runStageChecks,
  saveRunState,
  transitionBlueprintRun,
  type TransitionErrorCode,
  withStageUpdate,
} from "./blueprints.ts";
import type { FailurePacket } from "./failure-packet.ts";
import { withStateLock } from "./hook-runtime.ts";
import { posixCheckGone } from "./process-tree.ts";
import { resolveGitCommitSha } from "./proof-of-work.ts";

type RunningStage = Extract<StageState, { status: "running" }>;

export type ClaimOutcome =
  | { readonly kind: "claimed"; readonly state: BlueprintRunState; readonly attempt: number }
  | { readonly kind: "held"; readonly claim: AttemptClaim; readonly attempt: number }
  | { readonly kind: "conflicted"; readonly claim: AttemptClaim; readonly attempt: number }
  | { readonly kind: "refused"; readonly code: TransitionErrorCode; readonly message: string };

export interface EvidenceSettlementFailure {
  readonly code: "REVISION_MISMATCH" | "EVIDENCE_UNMET";
  readonly message: string;
  readonly unmetRequirements: readonly UnmetEvidenceRequirement[];
  readonly manifest?: StageEvidenceManifest;
}

export interface SettleAttemptOptions {
  readonly revision?: string;
  readonly evidenceManifest?: StageEvidenceManifest;
  readonly evidenceFailure?: EvidenceSettlementFailure;
}

export type SettleOutcome =
  | {
      readonly kind: "settled";
      readonly state: BlueprintRunState;
      readonly failurePackets: readonly FailurePacket[];
      readonly deadEnds: readonly DeadEndEntry[];
      readonly haltReason?: StageHaltReason;
    }
  | {
      readonly kind: "evidence_failed";
      readonly code: "REVISION_MISMATCH" | "EVIDENCE_UNMET";
      readonly message: string;
      readonly unmetRequirements: readonly UnmetEvidenceRequirement[];
      readonly state: BlueprintRunState;
      readonly manifest?: StageEvidenceManifest;
    }
  | { readonly kind: "conflict"; readonly state: BlueprintRunState }
  | { readonly kind: "stale" }
  | {
      readonly kind: "refused";
      readonly code: TransitionErrorCode;
      readonly message: string;
      readonly unmetRequirements?: readonly UnmetEvidenceRequirement[];
    };

/** Persist `claim` on the stage's running attempt, starting it first when it is ready. */
export function claimStageAttempt(
  blueprint: Blueprint,
  state: BlueprintRunState,
  stageId: string,
  claim: AttemptClaim,
  now: string,
): ClaimOutcome {
  const stage = blueprint.stages.find((item) => item.id === stageId);
  if (!stage) {
    return {
      kind: "refused",
      code: "UNKNOWN_STAGE",
      message: `unknown stage "${stageId}" in blueprint "${blueprint.name}"`,
    };
  }
  if (stage.kind === "approve") {
    return {
      kind: "refused",
      code: "APPROVAL_GATE_NON_BYPASSABLE",
      message: `human approval gate "${stage.id}" has no automated checks and cannot be executed automatically`,
    };
  }
  if (!stage.checks || stage.checks.length === 0) {
    return {
      kind: "refused",
      code: "CHECKS_INCOMPLETE",
      message: `stage "${stage.id}" defines no checks; use complete_stage after work finishes`,
    };
  }

  let working = state;
  const current = state.stages[stageId];
  if (current?.status === "running") {
    // A conflict is checked first: whether its owner lives or not, and however
    // long ago it was recorded, only a person's `fail` clears it.
    if (current.claim?.conflict) {
      return { kind: "conflicted", claim: current.claim, attempt: current.attempt };
    }
    if (current.claim) return { kind: "held", claim: current.claim, attempt: current.attempt };
    const evaluated = evaluateBlueprintRun(blueprint, state);
    if (!evaluated.ok) return { kind: "refused", code: evaluated.code, message: evaluated.message };
    if (evaluated.lifecycle.phase === "blocked") {
      return {
        kind: "refused",
        code: "RUN_BLOCKED",
        message: `run "${state.runId}" is blocked at stage "${evaluated.lifecycle.stageId}": ${evaluated.lifecycle.reason}`,
      };
    }
  } else {
    const started = transitionBlueprintRun(blueprint, state, { type: "start_stage", stageId }, now);
    if (!started.ok) return { kind: "refused", code: started.code, message: started.message };
    working = started.state;
  }

  const running = working.stages[stageId];
  if (running?.status !== "running") {
    return {
      kind: "refused",
      code: "STATE_MISMATCH",
      message: `stage "${stageId}" is not running after start`,
    };
  }
  const claimed: RunningStage = { ...running, claim };
  return {
    kind: "claimed",
    attempt: running.attempt,
    state: withStageUpdate(
      blueprint,
      working,
      stageId,
      claimed,
      "claim_attempt",
      now,
      `attempt ${running.attempt} claimed by pid ${claim.owner.pid} on ${claim.owner.host}`,
    ),
  };
}

/**
 * Whether every change between `claimed` and `current` belongs to another
 * stage's own attempt: a claim, start, completion or failure of a stage that is
 * not an approval gate, with history only appended. Any approval or rejection,
 * any change to this stage, or a run that became blocked is not independent.
 */
function onlyIndependentAttemptsChanged(
  blueprint: Blueprint,
  current: BlueprintRunState,
  claimed: BlueprintRunState,
  stageId: string,
): boolean {
  if (current.lifecycle.phase === "blocked") return false;
  if (
    current.runId !== claimed.runId ||
    current.blueprintHash !== claimed.blueprintHash ||
    !isDeepStrictEqual(current.history.slice(0, claimed.history.length), claimed.history)
  ) {
    return false;
  }
  return blueprint.stages.every((stage) => {
    if (isDeepStrictEqual(current.stages[stage.id], claimed.stages[stage.id])) return true;
    return stage.id !== stageId && stage.kind !== "approve";
  });
}

/**
 * Record check results for the attempt `claimed` describes. `current` is the
 * state on disk, read under the lock. Results count only while the claim is
 * still current, and they are applied to `current` so other stages' attempts
 * that settled meanwhile are kept.
 */
export function settleStageAttempt(
  blueprint: Blueprint,
  current: BlueprintRunState,
  claimed: BlueprintRunState,
  stageId: string,
  claimId: string,
  checkResults: readonly CheckRunResult[],
  now: string,
  options: SettleAttemptOptions = {},
): SettleOutcome {
  const stageState = current.stages[stageId];
  if (stageState?.status !== "running" || stageState.claim?.id !== claimId) {
    return { kind: "stale" };
  }

  if (!onlyIndependentAttemptsChanged(blueprint, current, claimed, stageId)) {
    // A decision or blocker changed the run while the checks ran. Keep it and
    // discard these results, but keep the claim: the checks may have acted, so
    // a rerun waits for a person to reconcile the attempt with `fail`.
    const reason = `run state changed while checks ran; results not recorded (${summarizeResults(checkResults)}); effects may have happened`;
    const paused: RunningStage = {
      ...stageState,
      claim: { ...stageState.claim, conflict: { at: now, reason } },
    };
    return {
      kind: "conflict",
      state: withStageUpdate(blueprint, current, stageId, paused, "attempt_conflict", now, reason),
    };
  }

  const failed = checkResults.filter(checkFailed);
  if (failed.length > 0) {
    const stageDef = blueprint.stages.find((item) => item.id === stageId);
    const maxAttempts = stageDef ? effectiveMaxAttempts(blueprint, stageDef) : 1;
    const failurePackets = buildCheckFailurePackets(checkResults, {
      attempt: stageState.attempt,
      maxAttempts,
      now,
    });
    const result = transitionBlueprintRun(
      blueprint,
      current,
      {
        type: "fail_stage",
        stageId,
        error: failed
          .map((res) => `${res.id} exited ${res.exitCode}${res.timedOut ? " (timeout)" : ""}`)
          .join("; "),
        checkResults,
        failurePackets,
      },
      now,
    );
    if (!result.ok) {
      return {
        kind: "refused",
        code: result.code,
        message: result.message,
        ...(result.unmetRequirements ? { unmetRequirements: result.unmetRequirements } : {}),
      };
    }
    const settledStage = result.state.stages[stageId];
    const deadEnds =
      settledStage && "deadEnds" in settledStage && settledStage.deadEnds
        ? settledStage.deadEnds
        : [];
    const haltReason = settledStage?.status === "exhausted" ? settledStage.haltReason : undefined;
    return {
      kind: "settled",
      state: result.state,
      failurePackets,
      deadEnds,
      ...(haltReason ? { haltReason } : {}),
    };
  }

  if (options.evidenceFailure) {
    const failOutcome = transitionBlueprintRun(
      blueprint,
      current,
      {
        type: "fail_stage",
        stageId,
        error: `${options.evidenceFailure.code}: ${options.evidenceFailure.message}`,
        checkResults,
      },
      now,
    );
    if (!failOutcome.ok) {
      return {
        kind: "refused",
        code: failOutcome.code,
        message: failOutcome.message,
        ...(failOutcome.unmetRequirements
          ? { unmetRequirements: failOutcome.unmetRequirements }
          : {}),
      };
    }
    return {
      kind: "evidence_failed",
      code: options.evidenceFailure.code,
      message: options.evidenceFailure.message,
      unmetRequirements: options.evidenceFailure.unmetRequirements,
      state: failOutcome.state,
      ...(options.evidenceFailure.manifest ? { manifest: options.evidenceFailure.manifest } : {}),
    };
  }

  const completed = transitionBlueprintRun(
    blueprint,
    current,
    {
      type: "complete_stage",
      stageId,
      checkResults,
      ...(options.revision ? { revision: options.revision } : {}),
      ...(options.evidenceManifest ? { evidenceManifest: options.evidenceManifest } : {}),
    },
    now,
  );
  if (!completed.ok) {
    if (completed.code === "EVIDENCE_UNMET" || completed.code === "REVISION_MISMATCH") {
      // Checks already ran under this claim; consume the attempt via fail_stage so
      // a late expiry or evidence refusal never leaves the attempt open for rerun.
      const consumed = transitionBlueprintRun(
        blueprint,
        current,
        {
          type: "fail_stage",
          stageId,
          error: `${completed.code}: ${completed.message}`,
          checkResults,
        },
        now,
      );
      if (consumed.ok) {
        return {
          kind: "evidence_failed",
          code: completed.code,
          message: completed.message,
          unmetRequirements: completed.unmetRequirements ?? [],
          state: consumed.state,
          ...(options.evidenceManifest ? { manifest: options.evidenceManifest } : {}),
        };
      }
    }
    return {
      kind: "refused",
      code: completed.code,
      message: completed.message,
      ...(completed.unmetRequirements ? { unmetRequirements: completed.unmetRequirements } : {}),
    };
  }
  const completedStage = completed.state.stages[stageId];
  const completedDeadEnds =
    completedStage && "deadEnds" in completedStage && completedStage.deadEnds
      ? completedStage.deadEnds
      : [];
  return {
    kind: "settled",
    state: completed.state,
    failurePackets: [],
    deadEnds: completedDeadEnds,
  };
}

function checkFailed(res: CheckRunResult): boolean {
  return res.exitCode !== 0 || res.timedOut;
}

function summarizeResults(checkResults: readonly CheckRunResult[]): string {
  if (checkResults.length === 0) return "no check started";
  return checkResults
    .map((res) =>
      checkFailed(res)
        ? `${res.id} exited ${res.exitCode}${res.timedOut ? " after its time limit" : ""}`
        : `${res.id} passed`,
    )
    .join(", ");
}

/**
 * Note the running check's pid on the claim so the attempt stays active if the
 * owner dies first. Returns null when the claim is no longer current. Only this
 * stage changes in `claimed`, so decisions made meanwhile still conflict.
 */
export function recordCheckProcess(
  current: BlueprintRunState,
  claimed: BlueprintRunState,
  stageId: string,
  claimId: string,
  pid: number,
): { readonly current: BlueprintRunState; readonly claimed: BlueprintRunState } | null {
  const stageState = current.stages[stageId];
  if (stageState?.status !== "running" || stageState.claim?.id !== claimId) return null;
  const updated: RunningStage = { ...stageState, claim: { ...stageState.claim, checkPid: pid } };
  return {
    current: { ...current, stages: { ...current.stages, [stageId]: updated } },
    claimed: { ...claimed, stages: { ...claimed.stages, [stageId]: updated } },
  };
}

/** Child-process env that names the claimed attempt for proof and ledger records. */
export function attemptEnv(
  stageId: string,
  attempt: number,
  claimId: string,
): Record<string, string> {
  return { ENGINE_RUN_ATTEMPT_ID: attemptId(stageId, attempt, claimId) };
}

// Stage ids are kebab-case, so they never contain ".". A stage id too long for
// the ledger's attempt-id limit is shortened to a prefix plus "." and 128 bits
// of its SHA-256, which stays stable across runs and cannot equal a real id.
const STAGE_PREFIX_LENGTH = 32;
const STAGE_DIGEST_LENGTH = 32;

export function attemptId(stageId: string, attempt: number, claimId: string): string {
  const full = `${stageId}:${attempt}:${claimId}`;
  if (ATTEMPT_ID_RE.test(full)) return full;
  const digest = createHash("sha256").update(stageId).digest("hex").slice(0, STAGE_DIGEST_LENGTH);
  return `${stageId.slice(0, STAGE_PREFIX_LENGTH)}.${digest}:${attempt}:${claimId}`;
}

export type OwnerActivity = "alive" | "gone" | "unverifiable";

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return code !== "ESRCH";
  }
}

/**
 * Whether the claim's owner or its check process still exists. There is
 * deliberately no timeout: a slow check or a worker waiting on a person stays
 * "alive", and only missing processes count as gone. A reused pid reads as
 * alive, which refuses a rerun rather than allowing a second effect.
 */
export function ownerActivity(claim: AttemptClaim): OwnerActivity {
  if (claim.owner.host !== hostname()) return "unverifiable";
  if (claim.checkPid && process.platform !== "win32") {
    return posixCheckGone(claim.checkPid, claim.owner.pid) ? "gone" : "alive";
  }
  const pids = [claim.owner.pid, ...(claim.checkPid ? [claim.checkPid] : [])];
  return pids.some(processExists) ? "alive" : "gone";
}

function headRevision(repoRoot: string): string | null {
  const proc = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "ignore",
  });
  const out = proc.stdout.toString().trim();
  return proc.exitCode === 0 && out ? out : null;
}

export function newAttemptClaim(repoRoot: string, now: string): AttemptClaim {
  return {
    id: randomUUID(),
    owner: { pid: process.pid, host: hostname() },
    revision: headRevision(repoRoot),
    claimedAt: now,
  };
}

/** The SQLite lock every writer of one run-state file shares. */
export function withRunStateLock<T>(statePath: string, operation: () => Promise<T>): Promise<T> {
  return withStateLock(basename(statePath), operation, dirname(statePath));
}

async function loadOrThrow(statePath: string): Promise<BlueprintRunState> {
  const loaded = await loadRunState(statePath);
  if (!loaded.ok) throw new Error(loaded.errors.join("\n"));
  return loaded.state;
}

export type BeforeSettleDecision =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly details?: unknown;
    };

export interface RunClaimedStageChecksOptions {
  readonly evidenceReceipts?: readonly unknown[];
  readonly evidencePaths?: readonly string[];
  readonly expectedRevision?: string;
  readonly baseRef?: string;
  readonly now?: () => string;
  readonly defaultMaxAgeSeconds?: number;
  readonly artifactMaxAgeDays?: number;
  readonly resolveHead?: (cwd: string) => Promise<string | null>;
  readonly fs?: Partial<EvidenceFsDeps>;
  readonly onAttemptClaimed?: (context: {
    readonly attempt: number;
    readonly claimId: string;
  }) => Promise<BeforeSettleDecision>;
  readonly beforeSettle?: (context: {
    readonly attempt: number;
    readonly claimId: string;
    readonly checksPassed: boolean;
  }) => Promise<BeforeSettleDecision>;
  /**
   * Optional lock-wrapper invoked INSIDE `withRunStateLock` around settlement and
   * `saveRunState`. Enforces consistent lock ordering (`run-state lock -> external lock`)
   * so external ownership/fencing cannot change before persistence finishes.
   */
  readonly withSettlementLock?: <T>(
    context: { readonly attempt: number; readonly claimId: string },
    settleAndSave: () => Promise<T>,
  ) => Promise<
    | { readonly ok: true; readonly value: T }
    | {
        readonly ok: false;
        readonly code: string;
        readonly message: string;
        readonly details?: unknown;
      }
  >;
}

export type AttemptRunResult =
  | {
      readonly kind: "refused";
      readonly code: TransitionErrorCode;
      readonly message: string;
      readonly unmetRequirements?: readonly UnmetEvidenceRequirement[];
    }
  | {
      readonly kind: "held";
      readonly claim: AttemptClaim;
      readonly attempt: number;
      readonly activity: OwnerActivity;
    }
  | { readonly kind: "conflicted"; readonly claim: AttemptClaim; readonly attempt: number }
  | { readonly kind: "stale"; readonly checkResults: readonly CheckRunResult[] }
  | {
      readonly kind: "conflict";
      readonly attempt: number;
      readonly checkResults: readonly CheckRunResult[];
    }
  | {
      readonly kind: "precondition_failed";
      readonly code: string;
      readonly message: string;
      readonly details?: unknown;
      readonly checkResults: readonly CheckRunResult[];
    }
  | {
      readonly kind: "evidence_failed";
      readonly code: "REVISION_MISMATCH" | "EVIDENCE_UNMET";
      readonly message: string;
      readonly unmetRequirements: readonly UnmetEvidenceRequirement[];
      readonly state: BlueprintRunState;
      readonly checkResults: readonly CheckRunResult[];
      readonly evidenceManifest?: StageEvidenceManifest;
    }
  | {
      readonly kind: "settled";
      readonly state: BlueprintRunState;
      readonly checkResults: readonly CheckRunResult[];
      readonly failurePackets: readonly FailurePacket[];
      readonly deadEnds: readonly DeadEndEntry[];
      readonly haltReason?: StageHaltReason;
      readonly evidenceManifest?: StageEvidenceManifest;
    };

/**
 * Claim the stage's attempt, run its checks outside the lock, verify revision
 * and requiredOutputs evidence, then settle under the lock.
 * Lock errors and unreadable state throw.
 */
export async function runClaimedStageChecks(
  blueprint: Blueprint,
  statePath: string,
  stageId: string,
  repoRoot: string,
  options: RunClaimedStageChecksOptions = {},
): Promise<AttemptRunResult> {
  const baseCwd = resolve(repoRoot);
  const resolveHeadFn = options.resolveHead ?? resolveGitHead;
  const nowFn = options.now ?? (() => new Date().toISOString());
  const stage = blueprint.stages.find((item) => item.id === stageId);
  const checkableOutputs = stage ? getCheckableRequiredOutputs(stage) : [];
  const enforceRevisionBinding =
    checkableOutputs.length > 0 ||
    options.expectedRevision !== undefined ||
    options.evidenceReceipts !== undefined ||
    (options.evidencePaths !== undefined && options.evidencePaths.length > 0);
  const headBefore = await resolveHeadFn(baseCwd);

  // Validate explicit revision, required HEAD availability, and check.cwd revision
  // before claiming or launching any check so invalid revisions cause zero effects.
  if (options.expectedRevision !== undefined) {
    if (!GitRevisionSchema.safeParse(options.expectedRevision).success) {
      const unmet: UnmetEvidenceRequirement[] = [
        {
          requirementId: stageId,
          code: "revision_mismatch",
          detail: `invalid expectedRevision "${options.expectedRevision}"`,
          actualRevision: options.expectedRevision,
        },
      ];
      return {
        kind: "refused",
        code: "REVISION_MISMATCH",
        message: `stage "${stageId}" rejected invalid expectedRevision "${options.expectedRevision}"`,
        unmetRequirements: unmet,
      };
    }
    if (headBefore === null) {
      const unmet: UnmetEvidenceRequirement[] = [
        {
          requirementId: stageId,
          code: "revision_mismatch",
          detail: `cannot verify expected revision ${options.expectedRevision.slice(0, 12)} because repository HEAD is unavailable`,
          expectedRevision: options.expectedRevision,
        },
      ];
      return {
        kind: "refused",
        code: "REVISION_MISMATCH",
        message: `stage "${stageId}" cannot run checks: ${formatUnmetRequirements(unmet)}`,
        unmetRequirements: unmet,
      };
    }
    if (headBefore !== options.expectedRevision) {
      const unmet: UnmetEvidenceRequirement[] = [
        {
          requirementId: stageId,
          code: "revision_mismatch",
          detail: `working tree HEAD ${headBefore.slice(0, 12)} does not match expected revision ${options.expectedRevision.slice(0, 12)}`,
          expectedRevision: options.expectedRevision,
          actualRevision: headBefore,
        },
      ];
      return {
        kind: "refused",
        code: "REVISION_MISMATCH",
        message: `stage "${stageId}" cannot run checks: ${formatUnmetRequirements(unmet)}`,
        unmetRequirements: unmet,
      };
    }
  }

  if (stage && checkableOutputs.length > 0 && headBefore === null) {
    const unmet: UnmetEvidenceRequirement[] = checkableOutputs.map((req) => ({
      requirementId: req.id,
      gate: req.gate,
      code: "revision_mismatch",
      detail: `cannot bind required output "${req.id}" because repository HEAD is unavailable`,
    }));
    return {
      kind: "refused",
      code: "REVISION_MISMATCH",
      message: `stage "${stageId}" cannot run checks without an active git revision: ${formatUnmetRequirements(unmet)}`,
      unmetRequirements: unmet,
    };
  }

  if (
    enforceRevisionBinding &&
    stage &&
    stage.kind !== "approve" &&
    stage.checks &&
    headBefore !== null
  ) {
    for (const check of stage.checks) {
      if (!check.cwd) continue;
      const checkCwd = resolve(baseCwd, check.cwd);
      const checkHead = await resolveHeadFn(checkCwd);
      if (checkHead !== headBefore) {
        const unmet: UnmetEvidenceRequirement[] = [
          {
            requirementId: check.id,
            code: "revision_mismatch",
            detail: `check "${check.id}" cwd "${check.cwd}" is at revision ${checkHead ? checkHead.slice(0, 12) : "unavailable"}, not stage revision ${headBefore.slice(0, 12)}`,
            expectedRevision: headBefore,
            ...(checkHead ? { actualRevision: checkHead } : {}),
          },
        ];
        return {
          kind: "refused",
          code: "REVISION_MISMATCH",
          message: `stage "${stageId}" cannot run checks: ${formatUnmetRequirements(unmet)}`,
          unmetRequirements: unmet,
        };
      }
    }
  }

  let resolvedBaseRevision: string | undefined;
  if (stage && stage.kind !== "approve" && stage.checks) {
    const redChecks = stage.checks.filter((check) => check.requireRedOnBase);
    if (redChecks.length > 0) {
      const ids = redChecks.map((check) => check.id).join(", ");
      if (!options.baseRef || options.baseRef.trim().length === 0) {
        return {
          kind: "refused",
          code: "PRECONDITION_UNMET",
          message: `stage "${stageId}" check(s) [${ids}] declare requireRedOnBase: true and require --base <ref>`,
        };
      }
      try {
        resolvedBaseRevision = await resolveGitCommitSha(baseCwd, options.baseRef);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          kind: "refused",
          code: "PRECONDITION_UNMET",
          message: `stage "${stageId}" cannot run requireRedOnBase check(s) [${ids}]: ${detail}`,
        };
      }
    }
  }

  const claim: AttemptClaim = {
    id: randomUUID(),
    owner: { pid: process.pid, host: hostname() },
    revision: headBefore,
    claimedAt: nowFn(),
  };
  const acquired = await withRunStateLock(statePath, async () => {
    const current = await loadOrThrow(statePath);
    const outcome = claimStageAttempt(blueprint, current, stageId, claim, claim.claimedAt);
    if (outcome.kind === "claimed") await saveRunState(statePath, outcome.state);
    return outcome;
  });
  if (acquired.kind === "refused" || acquired.kind === "conflicted") return acquired;
  if (acquired.kind === "held") {
    return { ...acquired, activity: ownerActivity(acquired.claim) };
  }

  if (!stage) return { kind: "refused", code: "UNKNOWN_STAGE", message: stageId };
  let claimed = acquired.state;
  const recordConflictOrReleaseOwnClaimUnlocked = async (
    note: string,
    checksRan: boolean,
    results: readonly CheckRunResult[],
  ): Promise<"conflict" | "released" | "stale"> => {
    const current = await loadOrThrow(statePath);
    const stageState = current.stages[stageId];
    if (stageState?.status !== "running" || stageState.claim?.id !== claim.id) return "stale";
    if (stageState.claim.conflict) return "conflict";
    if (checksRan && !onlyIndependentAttemptsChanged(blueprint, current, claimed, stageId)) {
      const now = nowFn();
      const reason = `run state changed while checks ran; results not recorded (${summarizeResults(results)}); effects may have happened`;
      const paused: RunningStage = {
        ...stageState,
        claim: { ...stageState.claim, conflict: { at: now, reason } },
      };
      await saveRunState(
        statePath,
        withStageUpdate(blueprint, current, stageId, paused, "attempt_conflict", now, reason),
      );
      return "conflict";
    }
    const { claim: _released, ...released } = stageState;
    await saveRunState(
      statePath,
      withStageUpdate(blueprint, current, stageId, released, "release_claim", nowFn(), note),
    );
    return "released";
  };
  const releaseOwnClaim = async (
    note: string,
    checksRan = false,
    results: readonly CheckRunResult[] = [],
  ): Promise<"conflict" | "released" | "stale"> => {
    return withRunStateLock(statePath, () =>
      recordConflictOrReleaseOwnClaimUnlocked(note, checksRan, results),
    );
  };

  if (options.onAttemptClaimed) {
    let bound: BeforeSettleDecision;
    try {
      bound = await options.onAttemptClaimed({
        attempt: acquired.attempt,
        claimId: claim.id,
      });
    } catch (error) {
      await releaseOwnClaim("attempt claim released because attempt binding failed");
      throw error;
    }
    if (!bound.ok) {
      await releaseOwnClaim(`attempt claim released (${bound.code})`);
      return {
        kind: "precondition_failed",
        code: bound.code,
        message: bound.message,
        ...(bound.details !== undefined ? { details: bound.details } : {}),
        checkResults: [],
      };
    }
  }

  const checkResults = await runStageChecks(blueprint, stage, {
    cwd: repoRoot,
    ...(headBefore ? { revision: headBefore } : {}),
    ...(resolvedBaseRevision
      ? { baseRef: resolvedBaseRevision }
      : options.baseRef
        ? { baseRef: options.baseRef }
        : {}),
    env: attemptEnv(stageId, acquired.attempt, claim.id),
    // The check is held until its pid is saved; a failure here stops it unrun.
    onSpawn: async (pid) => {
      claimed = await withRunStateLock(statePath, async () => {
        const recorded = recordCheckProcess(
          await loadOrThrow(statePath),
          claimed,
          stageId,
          claim.id,
          pid,
        );
        if (!recorded)
          throw new Error(`claim on "${stageId}" was released before its check started`);
        await saveRunState(statePath, recorded.current);
        return recorded.claimed;
      });
    },
  });

  const failed = checkResults.filter(checkFailed);
  let settleOptions: SettleAttemptOptions = {};

  if (failed.length === 0) {
    const headAfterChecks = await resolveHeadFn(baseCwd);
    let cwdDriftUnmet: UnmetEvidenceRequirement | null = null;
    if (
      enforceRevisionBinding &&
      headBefore !== null &&
      headAfterChecks === headBefore &&
      stage.kind !== "approve" &&
      stage.checks
    ) {
      for (const check of stage.checks) {
        if (!check.cwd) continue;
        const checkHeadAfter = await resolveHeadFn(resolve(baseCwd, check.cwd));
        if (checkHeadAfter !== headBefore) {
          cwdDriftUnmet = {
            requirementId: check.id,
            code: "revision_mismatch",
            detail: `check "${check.id}" cwd "${check.cwd}" changed revision during checks from ${headBefore.slice(0, 12)} to ${checkHeadAfter ? checkHeadAfter.slice(0, 12) : "unavailable"}`,
            ...(checkHeadAfter ? { expectedRevision: checkHeadAfter } : {}),
            actualRevision: headBefore,
          };
          break;
        }
      }
    }

    if (headBefore !== null && headAfterChecks !== headBefore) {
      const unmet: UnmetEvidenceRequirement[] = [
        {
          requirementId: stage.id,
          code: "revision_mismatch",
          detail: `git HEAD changed during stage "${stage.id}" checks from ${headBefore.slice(0, 12)} to ${headAfterChecks ? headAfterChecks.slice(0, 12) : "unavailable"}; shell exit 0 from another revision cannot satisfy completion`,
          ...(headAfterChecks ? { expectedRevision: headAfterChecks } : {}),
          actualRevision: headBefore,
        },
      ];
      settleOptions = {
        evidenceFailure: {
          code: "REVISION_MISMATCH",
          message: `stage "${stage.id}" cannot complete: ${formatUnmetRequirements(unmet)}`,
          unmetRequirements: unmet,
        },
      };
    } else if (cwdDriftUnmet !== null) {
      const unmet = [cwdDriftUnmet];
      settleOptions = {
        evidenceFailure: {
          code: "REVISION_MISMATCH",
          message: `stage "${stage.id}" cannot complete: ${formatUnmetRequirements(unmet)}`,
          unmetRequirements: unmet,
        },
      };
    } else if (
      checkableOutputs.length > 0 ||
      options.evidenceReceipts !== undefined ||
      (options.evidencePaths !== undefined && options.evidencePaths.length > 0)
    ) {
      let loadedReceipts: readonly unknown[] | null = null;
      if (options.evidenceReceipts !== undefined) {
        loadedReceipts = options.evidenceReceipts;
      } else if (options.evidencePaths && options.evidencePaths.length > 0) {
        const loaded = await loadEvidenceReceipts(
          options.evidencePaths.map((p) => resolve(baseCwd, p)),
          { fs: options.fs },
        );
        if (!loaded.ok) {
          const unmet: UnmetEvidenceRequirement[] = [
            {
              requirementId: stage.id,
              code: loaded.code,
              detail: loaded.detail,
              path: loaded.path,
            },
          ];
          settleOptions = {
            evidenceFailure: {
              code: "EVIDENCE_UNMET",
              message: loaded.detail,
              unmetRequirements: unmet,
            },
          };
        } else {
          loadedReceipts = loaded.receipts;
        }
      } else {
        loadedReceipts = [];
      }

      if (loadedReceipts !== null) {
        const verified = await verifyStageEvidence({
          blueprint,
          blueprintHash: claimed.blueprintHash,
          runId: claimed.runId,
          stage,
          attempt: acquired.attempt,
          claimId: claim.id,
          projectRoot: baseCwd,
          expectedRevision: headAfterChecks,
          receipts: loadedReceipts,
          checkResults,
          now: nowFn(),
          defaultMaxAgeSeconds: options.defaultMaxAgeSeconds,
          artifactMaxAgeDays: options.artifactMaxAgeDays,
          fs: options.fs,
        });
        if (!verified.ok) {
          const code = classifyEvidenceErrorCode(verified.unmetRequirements);
          settleOptions = {
            evidenceFailure: {
              code,
              message: `stage "${stage.id}" evidence verification failed: ${formatUnmetRequirements(verified.unmetRequirements)}`,
              unmetRequirements: verified.unmetRequirements,
              manifest: verified.manifest,
            },
          };
        } else {
          const headAfterEvidence = await resolveHeadFn(baseCwd);
          if (headAfterChecks !== null && headAfterEvidence !== headAfterChecks) {
            const unmet: UnmetEvidenceRequirement[] = [
              {
                requirementId: stage.id,
                code: "revision_mismatch",
                detail: `git HEAD changed during stage "${stage.id}" evidence verification from ${headAfterChecks.slice(0, 12)} to ${headAfterEvidence ? headAfterEvidence.slice(0, 12) : "unavailable"}`,
                ...(headAfterEvidence ? { expectedRevision: headAfterEvidence } : {}),
                actualRevision: headAfterChecks,
              },
            ];
            settleOptions = {
              evidenceFailure: {
                code: "REVISION_MISMATCH",
                message: `stage "${stage.id}" cannot complete: ${formatUnmetRequirements(unmet)}`,
                unmetRequirements: unmet,
                manifest: verified.manifest,
              },
            };
          } else {
            settleOptions = {
              revision: verified.manifest.revision ?? undefined,
              evidenceManifest: verified.manifest,
            };
          }
        }
      }
    } else if (headAfterChecks !== null) {
      settleOptions = { revision: headAfterChecks };
    }
  }

  if (options.beforeSettle) {
    let precheck: BeforeSettleDecision;
    try {
      precheck = await options.beforeSettle({
        attempt: acquired.attempt,
        claimId: claim.id,
        checksPassed: failed.length === 0,
      });
    } catch (error) {
      await releaseOwnClaim(
        "check results not settled because post-check precondition failed",
        true,
        checkResults,
      );
      throw error;
    }
    if (!precheck.ok) {
      const disposition = await releaseOwnClaim(
        `check results not settled (${precheck.code})`,
        true,
        checkResults,
      );
      if (disposition === "conflict") {
        return { kind: "conflict", attempt: acquired.attempt, checkResults };
      }
      if (disposition === "stale") {
        return { kind: "stale", checkResults };
      }
      return {
        kind: "precondition_failed",
        code: precheck.code,
        message: precheck.message,
        ...(precheck.details !== undefined ? { details: precheck.details } : {}),
        checkResults,
      };
    }
  }

  return withRunStateLock(statePath, async () => {
    const settleAndSave = async (): Promise<AttemptRunResult> => {
      const current = await loadOrThrow(statePath);
      const settled = settleStageAttempt(
        blueprint,
        current,
        claimed,
        stageId,
        claim.id,
        checkResults,
        nowFn(),
        settleOptions,
      );
      if (settled.kind === "refused") return settled;
      if (settled.kind === "stale") return { kind: "stale", checkResults };
      await saveRunState(statePath, settled.state);
      if (settled.kind === "conflict") {
        return { kind: "conflict", attempt: acquired.attempt, checkResults };
      }
      if (settled.kind === "evidence_failed") {
        return {
          kind: "evidence_failed",
          code: settled.code,
          message: settled.message,
          unmetRequirements: settled.unmetRequirements,
          state: settled.state,
          checkResults,
          ...(settled.manifest ? { evidenceManifest: settled.manifest } : {}),
        };
      }
      return {
        kind: "settled",
        state: settled.state,
        checkResults,
        failurePackets: settled.failurePackets,
        deadEnds: settled.deadEnds,
        ...(settled.haltReason ? { haltReason: settled.haltReason } : {}),
        ...(settleOptions.evidenceManifest
          ? { evidenceManifest: settleOptions.evidenceManifest }
          : {}),
      };
    };

    if (options.withSettlementLock) {
      // Preserve an explicit conflict reconciliation pause immediately when the run state
      // changed while checks ran, regardless of external scope state.
      const currentBeforeLock = await loadOrThrow(statePath);
      const currentStage = currentBeforeLock.stages[stageId];
      if (
        currentStage?.status === "running" &&
        currentStage.claim?.id === claim.id &&
        !onlyIndependentAttemptsChanged(blueprint, currentBeforeLock, claimed, stageId)
      ) {
        return settleAndSave();
      }
      const locked = await options.withSettlementLock(
        { attempt: acquired.attempt, claimId: claim.id },
        settleAndSave,
      );
      if (!locked.ok) {
        const disposition = await recordConflictOrReleaseOwnClaimUnlocked(
          `check results not settled (${locked.code})`,
          true,
          checkResults,
        );
        if (disposition === "conflict") {
          return { kind: "conflict", attempt: acquired.attempt, checkResults };
        }
        if (disposition === "stale") {
          return { kind: "stale", checkResults };
        }
        return {
          kind: "precondition_failed",
          code: locked.code,
          message: locked.message,
          ...(locked.details !== undefined ? { details: locked.details } : {}),
          checkResults,
        };
      }
      return locked.value;
    }

    return settleAndSave();
  });
}
