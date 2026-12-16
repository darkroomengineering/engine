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
import { basename, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  AttemptClaim,
  Blueprint,
  BlueprintRunState,
  CheckRunResult,
  StageState,
} from "../schemas/blueprint.ts";
import { ATTEMPT_ID_RE } from "../schemas/run-ledger.ts";
import {
  evaluateBlueprintRun,
  loadRunState,
  runStageChecks,
  saveRunState,
  type TransitionErrorCode,
  transitionBlueprintRun,
  withStageUpdate,
} from "./blueprints.ts";
import { withStateLock } from "./hook-runtime.ts";

type RunningStage = Extract<StageState, { status: "running" }>;

export type ClaimOutcome =
  | { readonly kind: "claimed"; readonly state: BlueprintRunState; readonly attempt: number }
  | { readonly kind: "held"; readonly claim: AttemptClaim; readonly attempt: number }
  | { readonly kind: "conflicted"; readonly claim: AttemptClaim; readonly attempt: number }
  | { readonly kind: "refused"; readonly code: TransitionErrorCode; readonly message: string };

export type SettleOutcome =
  | { readonly kind: "settled"; readonly state: BlueprintRunState }
  | { readonly kind: "conflict"; readonly state: BlueprintRunState }
  | { readonly kind: "stale" }
  | { readonly kind: "refused"; readonly code: TransitionErrorCode; readonly message: string };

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
  const result =
    failed.length === 0
      ? transitionBlueprintRun(
          blueprint,
          current,
          { type: "complete_stage", stageId, checkResults },
          now,
        )
      : transitionBlueprintRun(
          blueprint,
          current,
          {
            type: "fail_stage",
            stageId,
            error: failed
              .map((res) => `${res.id} exited ${res.exitCode}${res.timedOut ? " (timeout)" : ""}`)
              .join("; "),
            checkResults,
          },
          now,
        );
  if (!result.ok) return { kind: "refused", code: result.code, message: result.message };
  return { kind: "settled", state: result.state };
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

export type AttemptRunResult =
  | { readonly kind: "refused"; readonly code: TransitionErrorCode; readonly message: string }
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
      readonly kind: "settled";
      readonly state: BlueprintRunState;
      readonly checkResults: readonly CheckRunResult[];
    };

/**
 * Claim the stage's attempt, run its checks outside the lock, then settle.
 * Lock errors and unreadable state throw.
 */
export async function runClaimedStageChecks(
  blueprint: Blueprint,
  statePath: string,
  stageId: string,
  repoRoot: string,
): Promise<AttemptRunResult> {
  const claim = newAttemptClaim(repoRoot, new Date().toISOString());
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

  const stage = blueprint.stages.find((item) => item.id === stageId);
  if (!stage) return { kind: "refused", code: "UNKNOWN_STAGE", message: stageId };
  let claimed = acquired.state;
  const checkResults = await runStageChecks(blueprint, stage, {
    cwd: repoRoot,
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

  return withRunStateLock(statePath, async () => {
    const current = await loadOrThrow(statePath);
    const settled = settleStageAttempt(
      blueprint,
      current,
      claimed,
      stageId,
      claim.id,
      checkResults,
      new Date().toISOString(),
    );
    if (settled.kind === "refused") return settled;
    if (settled.kind === "stale") return { kind: "stale", checkResults };
    await saveRunState(statePath, settled.state);
    if (settled.kind === "conflict") {
      return { kind: "conflict", attempt: acquired.attempt, checkResults };
    }
    return { kind: "settled", state: settled.state, checkResults };
  });
}
