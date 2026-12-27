#!/usr/bin/env bun
// CLI runner & evaluator for declarative workflow blueprints.
//
// Usage:
//   bun run blueprints discover [--repo <dir>] [--skill <build|land|fleet|orchestrate>] [--json]
//   bun run blueprints validate [file...] [--repo <dir>] [--json]
//   bun run blueprints init --blueprint <name|path> [--run <id>] [--state <path>] [--repo <dir>] [--json]
//   bun run blueprints status --blueprint <name|path> --state <path> [--repo <dir>] [--json]
//   bun run blueprints mission --state <path> --slots <0..100> [--repo <dir>] [--json]
//   bun run blueprints start --blueprint <name|path> --state <path> --stage <id> [--repo <dir>] [--json]
//   bun run blueprints run-checks --blueprint <name|path> --state <path> --stage <id> [--base <ref>] [--evidence <path>] [--revision <sha>] [--repo <dir>] [--json]
//   bun run blueprints complete --blueprint <name|path> --state <path> --stage <id> [--note <text>] [--evidence <path>] [--revision <sha>] [--repo <dir>] [--json]
//   bun run blueprints replay --blueprint <name|path> --state <path> [--stage <id>] [--verify-disk] [--revision <sha>] [--repo <dir>] [--json]
//   bun run blueprints fail --blueprint <name|path> --state <path> --stage <id> --error <text> [--repo <dir>] [--json]
//   bun run blueprints approve --blueprint <name|path> --state <path> --stage <id> --decision <approved|rejected> --approver <name> --token <token> [--reason <text>] [--repo <dir>] [--json]
//   bun run blueprints gate --base <ref> [--policy <path>] [--state <path>] [--working-tree] [--repo <dir>] [--json]
//
// Exit codes:
//   0 — valid / transitioned / ready / completed
//   2 — paused awaiting mandatory human approval
//   1 — validation error, check failure, blocked run, or refused transition/bypass

import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type AttemptRunResult,
  ownerActivity,
  runClaimedStageChecks,
  withRunStateLock,
} from "../lib/blueprint-attempts.ts";
import {
  getCheckableRequiredOutputs,
  loadEvidenceReceipts,
  replayBlueprintRunEvidence,
  resolveGitHead,
  verifyStageEvidence,
} from "../lib/blueprint-evidence.ts";
import {
  assertNoBypassFlags,
  computeBlueprintHash,
  createBlueprintRun,
  discoverBlueprints,
  evaluateBlueprintRun,
  loadBlueprintDocument,
  loadRunState,
  saveRunState,
  selectBlueprint,
  summarizeFailurePacketSaw,
  transitionBlueprintRun,
  type TransitionResult,
} from "../lib/blueprints.ts";
import { evaluateUndoPolicyGate } from "../lib/undo-policy.ts";
import {
  bindWriterScopeAttempt,
  claimWriterScope,
  effectiveStageRole,
  inspectScopeStore,
  reassignWriterScope,
  reconcileScopeEdits,
  releaseWriterScope,
  renewWriterScope,
  resolveRepoContext,
  sizeBlueprintMission,
  withActiveScopeLock,
} from "../lib/writer-scope.ts";
import {
  type Blueprint,
  type BlueprintRunState,
  BlueprintSkill,
  BlueprintStageRole,
  type StageEvidenceManifest,
} from "../schemas/blueprint.ts";

interface ParsedFlags {
  readonly flags: ReadonlyMap<string, string>;
  readonly multiFlags: ReadonlyMap<string, readonly string[]>;
  readonly evidencePaths: readonly string[];
  readonly booleans: ReadonlySet<string>;
  readonly positionals: readonly string[];
}

const VALUE_FLAGS = new Set([
  "--repo",
  "--skill",
  "--blueprint",
  "--run",
  "--state",
  "--slots",
  "--stage",
  "--note",
  "--error",
  "--decision",
  "--approver",
  "--token",
  "--reason",
  "--scopes",
  "--owner",
  "--role",
  "--ttl-ms",
  "--claim-id",
  "--attempt-claim",
  "--scope-token",
  "--base",
  "--policy",
  "--worktree",
  "--evidence",
  "--revision",
]);

const MULTI_VALUE_FLAGS = new Set(["--path"]);

const BOOLEAN_FLAGS = new Set(["--json", "--verify-disk", "--working-tree", "--help", "-h"]);

function parseArgs(
  argv: readonly string[],
): { ok: true; parsed: ParsedFlags } | { ok: false; error: string } {
  const bypassError = assertNoBypassFlags(argv);
  if (bypassError) return { ok: false, error: bypassError };

  const flags = new Map<string, string>();
  const multiFlags = new Map<string, string[]>();
  const evidencePaths: string[] = [];
  const booleans = new Set<string>();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (BOOLEAN_FLAGS.has(arg)) {
      booleans.add(arg);
      continue;
    }
    if (MULTI_VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, error: `flag "${arg}" requires a value` };
      }
      const list = multiFlags.get(arg) ?? [];
      list.push(value);
      multiFlags.set(arg, list);
      i++;
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { ok: false, error: `flag "${arg}" requires a value` };
      }
      if (arg === "--evidence") {
        evidencePaths.push(value);
      } else {
        flags.set(arg, value);
      }
      i++;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, error: `unknown flag "${arg}"` };
    }
    positionals.push(arg);
  }

  return { ok: true, parsed: { flags, multiFlags, evidencePaths, booleans, positionals } };
}

function usage(): string {
  return [
    "Usage: bun run blueprints <command> [options]",
    "",
    "Commands:",
    "  discover    Discover and validate blueprints in a repository",
    "  validate    Validate blueprint file(s) or all discovered repo blueprints",
    "  init        Initialize a deterministic blueprint run state file",
    "  status      Evaluate run state and report the next required action (exit 2 when awaiting approval)",
    "  mission     Preview worker demand from --state and --slots <0..100> without starting work",
    "  scope       Manage writer/read-only scope leases (claim|renew|release|reassign|status|reconcile)",
    "  start       Start a ready stage or enter a mandatory human approval gate",
    "  run-checks  Execute required check commands for a stage and record pass/fail",
    "  complete    Complete a running check-free stage (verifying checkable requiredOutputs)",
    "  replay      Deterministically replay recorded stage evidence without running checks",
    "  fail        Record a stage failure and consume one retry attempt",
    "  approve     Record an explicit human decision (approved|rejected) with its approval token",
    "  gate        Evaluate diff undo-cost tier (one-click|cleanup|no-undo) and exit 2 on unapproved no-undo",
  ].join("\n");
}

function printOutput(jsonMode: boolean, payload: unknown, textLines: readonly string[]): void {
  if (jsonMode) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    for (const line of textLines) console.log(line);
  }
}

function printError(jsonMode: boolean, payload: unknown, message: string): void {
  if (jsonMode) {
    console.error(JSON.stringify(payload, null, 2));
  } else {
    console.error(`blueprints: ${message}`);
  }
}

function parseOptionalTtlMs(
  raw: string | undefined,
): { ok: true; value?: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (!/^[1-9]\d*$/.test(raw)) {
    return {
      ok: false,
      error: `invalid --ttl-ms "${raw}" (expected positive integer milliseconds)`,
    };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    return { ok: false, error: `invalid --ttl-ms "${raw}" (out of safe integer range)` };
  }
  return { ok: true, value };
}

function parseOptionalRole(
  raw: string | undefined,
): { ok: true; value?: BlueprintStageRole } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  const parsed = BlueprintStageRole.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: `invalid --role "${raw}" (expected "writer" or "read-only")` };
  }
  return { ok: true, value: parsed.data };
}

function summarizeRun(blueprint: Blueprint, state: BlueprintRunState): string[] {
  const lines = [
    `Blueprint: ${blueprint.name} (run ${state.runId})`,
    `Lifecycle: ${state.lifecycle.phase}`,
    "Stages:",
  ];
  for (const stage of blueprint.stages) {
    const st = state.stages[stage.id];
    const status = st?.status ?? "missing";
    let extra = "";
    if (st?.status === "running") {
      const owner = st.claim ? `, pid ${st.claim.owner.pid} on ${st.claim.owner.host}` : "";
      const paused = st.claim?.conflict ? ", paused until reconciled with fail" : "";
      extra = ` (attempt ${st.attempt}${owner}${paused})`;
    } else if (st?.status === "retry_waiting")
      extra = ` (attempt ${st.attempts}/${st.maxAttempts}: ${st.error})`;
    else if (st?.status === "exhausted")
      extra = ` (exhausted ${st.attempts}/${st.maxAttempts}${st.haltReason === "same_failure_twice" ? ", SAME_FAILURE_TWICE" : ""}: ${st.error})`;
    else if (st?.status === "awaiting_approval") extra = ` (token=${st.approvalToken})`;
    else if (st?.status === "approved") extra = ` (by ${st.approval.approver})`;
    else if (st?.status === "rejected") extra = ` (by ${st.approval.approver})`;
    lines.push(`  - ${stage.id} [${stage.kind}]: ${status}${extra}`);
  }
  return lines;
}

async function resolveSelectedBlueprint(
  repoRoot: string,
  flags: ReadonlyMap<string, string>,
  fallbackName?: string,
): Promise<
  { ok: true; blueprint: Blueprint; path?: string } | { ok: false; errors: readonly string[] }
> {
  const name = flags.get("--blueprint") ?? fallbackName;
  const skillRaw = flags.get("--skill");
  let skill: BlueprintSkill | undefined;
  if (skillRaw !== undefined) {
    const parsedSkill = BlueprintSkill.safeParse(skillRaw);
    if (!parsedSkill.success) {
      return {
        ok: false,
        errors: [`invalid --skill "${skillRaw}" (expected build, land, fleet, or orchestrate)`],
      };
    }
    skill = parsedSkill.data;
  }
  const loaded = await selectBlueprint(repoRoot, { name, skill });
  if (!loaded.ok) return { ok: false, errors: loaded.errors };
  return { ok: true, blueprint: loaded.blueprint, path: loaded.path };
}

function heldAttemptError(
  stageId: string,
  held: Extract<AttemptRunResult, { kind: "held" }>,
): { code: string; message: string } {
  const { owner, claimedAt } = held.claim;
  const who = `pid ${owner.pid} on ${owner.host}`;
  if (held.activity === "gone") {
    return {
      code: "ATTEMPT_ABANDONED",
      message: `Attempt ${held.attempt} of "${stageId}" was claimed by ${who} at ${claimedAt}, and that process has exited. Its checks may have run partly or fully, so nothing was executed. Inspect their effects, then record the outcome with "fail --stage ${stageId} --error <what you found>"; that consumes the attempt and allows a bounded retry.`,
    };
  }
  const reach =
    held.activity === "alive"
      ? "still running"
      : `on another host, so it cannot be checked. Once that host can no longer act, record the outcome with "fail --stage ${stageId} --error <what you found>"`;
  return {
    code: "STAGE_CLAIMED",
    message: `Attempt ${held.attempt} of "${stageId}" is owned by ${who} (claimed ${claimedAt}), which is ${reach}. Nothing was executed.`,
  };
}

function conflictMessage(stageId: string, attempt: number, earlier: boolean): string {
  const when = earlier
    ? `The run changed while attempt ${attempt} of "${stageId}" ran its checks, so nothing was executed now.`
    : `The run changed while attempt ${attempt} of "${stageId}" ran its checks. Their results were not recorded.`;
  return `${when} The checks may have acted, so the attempt is paused: inspect their effects, then record the outcome with "fail --stage ${stageId} --error <what you found>". That consumes the attempt and allows a retry only if the stage has one left.`;
}

// Checks can take minutes. Lock only the comparison and write so a reviewer can
// still record a decision while the checks run.
async function persistTransition(
  path: string,
  expected: BlueprintRunState | null,
  next: BlueprintRunState,
  jsonMode: boolean,
  withWriteLock?: (
    write: () => Promise<void>,
  ) => Promise<{ ok: true } | { ok: false; payload: unknown; text: string }>,
): Promise<boolean> {
  try {
    return await withRunStateLock(path, async () => {
      if (expected === null) {
        const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (existing) {
          const message = "Run state already exists. Resume it or choose a new state path.";
          printError(jsonMode, { ok: false, code: "STATE_EXISTS", message }, message);
          return false;
        }
      } else {
        const current = await loadRunState(path);
        if (!current.ok) throw new Error(current.errors.join("\n"));
        if (!isDeepStrictEqual(current.state, expected)) {
          const message =
            "Run state changed. Review the latest status before retrying this command.";
          printError(jsonMode, { ok: false, code: "STATE_CONFLICT", message }, message);
          return false;
        }
      }
      if (withWriteLock) {
        const guarded = await withWriteLock(() => saveRunState(path, next));
        if (!guarded.ok) {
          printError(jsonMode, guarded.payload, guarded.text);
          return false;
        }
        return true;
      }
      await saveRunState(path, next);
      return true;
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    printError(jsonMode, { ok: false, code: "STATE_WRITE_FAILED", message }, message);
    return false;
  }
}

export async function runBlueprintsCli(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    console.log(usage());
    return 0;
  }

  const bypassTop = assertNoBypassFlags([command, ...rest]);
  if (bypassTop) {
    console.error(`blueprints: ${bypassTop}`);
    return 1;
  }

  const parsedArgs = parseArgs(rest);
  if (!parsedArgs.ok) {
    console.error(`blueprints: ${parsedArgs.error}`);
    return 1;
  }
  const { flags, multiFlags, evidencePaths, booleans, positionals } = parsedArgs.parsed;
  const jsonMode = booleans.has("--json");

  if (booleans.has("--help") || booleans.has("-h")) {
    console.log(usage());
    return 0;
  }

  const repoRoot = resolve(flags.get("--repo") ?? process.cwd());

  switch (command) {
    case "discover": {
      const skillRaw = flags.get("--skill");
      let skillFilter: BlueprintSkill | undefined;
      if (skillRaw !== undefined) {
        const parsedSkill = BlueprintSkill.safeParse(skillRaw);
        if (!parsedSkill.success) {
          printError(
            jsonMode,
            { ok: false, error: `invalid --skill "${skillRaw}"` },
            `invalid --skill "${skillRaw}"`,
          );
          return 1;
        }
        skillFilter = parsedSkill.data;
      }

      const result = await discoverBlueprints(repoRoot);
      const matching = skillFilter
        ? result.blueprints.filter(
            (item) => !item.blueprint.skills || item.blueprint.skills.includes(skillFilter),
          )
        : result.blueprints;

      const payload = {
        ok: result.errors.length === 0,
        repo: repoRoot,
        defaultBlueprint: result.defaultBlueprintName ?? null,
        blueprints: matching.map((item) => ({
          name: item.blueprint.name,
          description: item.blueprint.description,
          skills: item.blueprint.skills ?? null,
          stages: item.blueprint.stages.map((s) => ({ id: s.id, kind: s.kind })),
          path: item.path,
          hash: item.hash,
        })),
        errors: result.errors,
      };

      if (result.errors.length > 0) {
        const errText = result.errors
          .flatMap((entry) => entry.errors.map((e) => `${entry.path}: ${e}`))
          .join("\n");
        printError(jsonMode, payload, `invalid blueprint(s) discovered:\n${errText}`);
        return 1;
      }

      const lines =
        matching.length === 0
          ? ["No workflow blueprints discovered."]
          : [
              `Discovered ${matching.length} blueprint(s):`,
              ...matching.map(
                (item) =>
                  `  - ${item.blueprint.name} (${item.blueprint.stages.length} stages) — ${item.path}`,
              ),
            ];
      printOutput(jsonMode, payload, lines);
      return 0;
    }

    case "validate": {
      if (positionals.length === 0) {
        const result = await discoverBlueprints(repoRoot);
        if (result.errors.length > 0) {
          const errText = result.errors
            .flatMap((entry) => entry.errors.map((e) => `${entry.path}: ${e}`))
            .join("\n");
          printError(
            jsonMode,
            { ok: false, errors: result.errors },
            `validation failed:\n${errText}`,
          );
          return 1;
        }
        printOutput(
          jsonMode,
          {
            ok: true,
            validated: result.blueprints.map((item) => ({
              name: item.blueprint.name,
              path: item.path,
              hash: item.hash,
            })),
          },
          result.blueprints.length === 0
            ? ["No workflow blueprints found to validate."]
            : result.blueprints.map((item) => `VALID ${item.blueprint.name} (${item.path})`),
        );
        return 0;
      }

      const validated: { name: string; path: string; hash: string }[] = [];
      const errors: { path: string; errors: readonly string[] }[] = [];
      for (const fileArg of positionals) {
        const target = resolve(repoRoot, fileArg);
        const doc = await loadBlueprintDocument(target);
        if (!doc.ok) {
          errors.push({ path: doc.path, errors: doc.errors });
        } else {
          for (const item of doc.blueprints) {
            validated.push({ name: item.blueprint.name, path: item.path, hash: item.hash });
          }
        }
      }
      if (errors.length > 0) {
        const errText = errors
          .flatMap((entry) => entry.errors.map((e) => `${entry.path}: ${e}`))
          .join("\n");
        printError(jsonMode, { ok: false, validated, errors }, `validation failed:\n${errText}`);
        return 1;
      }
      printOutput(
        jsonMode,
        { ok: true, validated },
        validated.map((item) => `VALID ${item.name} (${item.path})`),
      );
      return 0;
    }

    case "init": {
      const selected = await resolveSelectedBlueprint(repoRoot, flags);
      if (!selected.ok) {
        printError(jsonMode, { ok: false, errors: selected.errors }, selected.errors.join("\n"));
        return 1;
      }
      const state = createBlueprintRun(selected.blueprint, {
        runId: flags.get("--run"),
        blueprintPath: selected.path,
      });
      const statePath = resolve(
        repoRoot,
        flags.get("--state") ?? join(".engine", "runs", `${state.runId}.json`),
      );
      if (!(await persistTransition(statePath, null, state, jsonMode))) return 1;
      const evalResult = evaluateBlueprintRun(selected.blueprint, state);
      printOutput(
        jsonMode,
        {
          ok: true,
          statePath,
          state,
          next: evalResult.ok ? evalResult.next : null,
        },
        [
          `Initialized run ${state.runId} for blueprint "${selected.blueprint.name}"`,
          `State file: ${statePath}`,
          ...(evalResult.ok && evalResult.next.kind === "run_stage"
            ? [`Next stage(s): ${evalResult.next.stageIds.join(", ")}`]
            : []),
        ],
      );
      return 0;
    }

    case "mission":
    case "status": {
      const stateArg = flags.get("--state");
      if (!stateArg) {
        printError(
          jsonMode,
          { ok: false, error: "missing --state <path>" },
          "missing --state <path>",
        );
        return 1;
      }
      const loadedState = await loadRunState(resolve(repoRoot, stateArg));
      if (!loadedState.ok) {
        printError(
          jsonMode,
          { ok: false, errors: loadedState.errors },
          loadedState.errors.join("\n"),
        );
        return 1;
      }
      const selected = await resolveSelectedBlueprint(
        repoRoot,
        flags,
        loadedState.state.blueprintPath ?? loadedState.state.blueprintName,
      );
      if (!selected.ok) {
        printError(jsonMode, { ok: false, errors: selected.errors }, selected.errors.join("\n"));
        return 1;
      }
      const evalResult = evaluateBlueprintRun(selected.blueprint, loadedState.state);
      if (!evalResult.ok) {
        printError(jsonMode, evalResult, `${evalResult.code}: ${evalResult.message}`);
        return 1;
      }
      if (command === "mission") {
        const slots = flags.get("--slots");
        if (slots === undefined || !/^(0|[1-9][0-9]?|100)$/.test(slots)) {
          const error = "expected --slots with an integer from 0 to 100";
          printError(jsonMode, { ok: false, error }, error);
          return 1;
        }
        const summary = await sizeBlueprintMission({
          blueprint: selected.blueprint,
          state: loadedState.state,
          next: evalResult.next,
          slots: Number(slots),
          repoRoot,
          storePath: flags.get("--scopes"),
        });
        const lines = [
          `Mission: ${summary.phase} (${summary.completed}/${summary.total} completed, ${summary.running} running)`,
          `Ready: ${summary.ready}. Free slots: ${summary.slots}. Recommended workers: ${summary.recommended}.`,
        ];
        if (summary.blocked && summary.blocked.length > 0) {
          for (const item of summary.blocked) {
            const pathSuffix =
              item.paths && item.paths.length > 0 ? ` [${item.paths.join(", ")}]` : "";
            lines.push(
              `Blocked: ${item.stageId} (${item.reason}; owner: ${item.owner})${pathSuffix}`,
            );
          }
        }
        printOutput(jsonMode, summary, lines);
        if (summary.phase === "approval") return 2;
        return summary.phase === "blocked" ? 1 : 0;
      }
      const lines = [
        ...summarizeRun(selected.blueprint, loadedState.state),
        `Next action: ${evalResult.next.kind}`,
      ];
      if (evalResult.next.kind === "run_stage") {
        lines.push(`Ready stage(s): ${evalResult.next.stageIds.join(", ")}`);
      } else if (evalResult.next.kind === "retry_stage") {
        lines.push(
          `Retry stage: ${evalResult.next.stageId} (next attempt ${evalResult.next.attempt}/${evalResult.next.maxAttempts})`,
        );
      } else if (evalResult.next.kind === "await_approval") {
        lines.push(`Approval gate: ${evalResult.next.stageId}`);
        lines.push(`Prompt: ${evalResult.next.prompt}`);
        lines.push(`Approval token: ${evalResult.next.approvalToken}`);
      } else if (evalResult.next.kind === "blocked") {
        lines.push(`Blocked at ${evalResult.next.stageId}: ${evalResult.next.reason}`);
      }
      printOutput(jsonMode, { ok: true, state: loadedState.state, next: evalResult.next }, lines);
      if (evalResult.next.kind === "await_approval") return 2;
      if (evalResult.next.kind === "blocked") return 1;
      return 0;
    }

    case "scope": {
      const action = positionals[0];
      const storePath = flags.get("--scopes");
      const declaredPaths = multiFlags.get("--path");

      if (action === "status") {
        try {
          const status = await inspectScopeStore({ repoRoot, storePath });
          const lines =
            status.activeClaims.length === 0
              ? ["No active scope claims."]
              : [
                  `Active scope claims (${status.activeClaims.length}):`,
                  ...status.activeClaims.map((claim) => {
                    const desc =
                      claim.role === "writer"
                        ? claim.scope.kind === "declared"
                          ? claim.scope.paths.join(", ")
                          : "<undeclared>"
                        : (claim.paths?.join(", ") ?? "<all>");
                    return `  - ${claim.id} [${claim.role}] owner=${claim.owner} fencing=${claim.fencingToken} paths=${desc}`;
                  }),
                ];
          printOutput(jsonMode, status, lines);
          return 0;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          printError(jsonMode, { ok: false, error: message }, message);
          return 1;
        }
      }

      if (action === "claim") {
        const owner = flags.get("--owner");
        if (!owner) {
          printError(
            jsonMode,
            { ok: false, error: "missing --owner <name>" },
            "missing --owner <name>",
          );
          return 1;
        }
        const role = parseOptionalRole(flags.get("--role"));
        if (!role.ok) {
          printError(jsonMode, { ok: false, error: role.error }, role.error);
          return 1;
        }
        const ttl = parseOptionalTtlMs(flags.get("--ttl-ms"));
        if (!ttl.ok) {
          printError(jsonMode, { ok: false, error: ttl.error }, ttl.error);
          return 1;
        }
        const worktreeArg = flags.get("--worktree");
        const result = await claimWriterScope({
          repoRoot,
          worktreeDir: worktreeArg ? resolve(repoRoot, worktreeArg) : repoRoot,
          storePath,
          owner,
          role: role.value,
          paths: declaredPaths,
          stageId: flags.get("--stage"),
          runId: flags.get("--run"),
          attemptClaimId: flags.get("--attempt-claim"),
          ttlMs: ttl.value,
        });
        if (!result.ok) {
          printError(jsonMode, result, `${result.code}: ${result.message}`);
          return 1;
        }
        printOutput(jsonMode, result, [
          `Claimed scope ${result.claim.id} for "${result.claim.owner}" (role=${result.claim.role}, fencing=${result.claim.fencingToken})`,
          `Token: ${result.claim.claimToken}`,
        ]);
        return 0;
      }

      if (action === "renew") {
        const owner = flags.get("--owner");
        const token = flags.get("--token");
        if (!owner || !token) {
          const error = "renew requires --owner <name> and --token <claim-token>";
          printError(jsonMode, { ok: false, error }, error);
          return 1;
        }
        const ttl = parseOptionalTtlMs(flags.get("--ttl-ms"));
        if (!ttl.ok) {
          printError(jsonMode, { ok: false, error: ttl.error }, ttl.error);
          return 1;
        }
        const result = await renewWriterScope({
          repoRoot,
          storePath,
          owner,
          claimToken: token,
          ttlMs: ttl.value,
        });
        if (!result.ok) {
          printError(jsonMode, result, `${result.code}: ${result.message}`);
          return 1;
        }
        printOutput(jsonMode, result, [
          `Renewed scope ${result.claim.id} for "${result.claim.owner}" until ${result.claim.expiresAt}`,
        ]);
        return 0;
      }

      if (action === "release") {
        const owner = flags.get("--owner");
        const token = flags.get("--token");
        if (!owner || !token) {
          const error = "release requires --owner <name> and --token <claim-token>";
          printError(jsonMode, { ok: false, error }, error);
          return 1;
        }
        const result = await releaseWriterScope({
          repoRoot,
          storePath,
          owner,
          claimToken: token,
        });
        if (!result.ok) {
          printError(jsonMode, result, `${result.code}: ${result.message}`);
          return 1;
        }
        printOutput(jsonMode, result, [
          `Released scope ${result.released.id} for "${result.released.owner}"`,
        ]);
        return 0;
      }

      if (action === "reassign") {
        const owner = flags.get("--owner");
        if (!owner) {
          printError(
            jsonMode,
            { ok: false, error: "missing --owner <name>" },
            "missing --owner <name>",
          );
          return 1;
        }
        const role = parseOptionalRole(flags.get("--role"));
        if (!role.ok) {
          printError(jsonMode, { ok: false, error: role.error }, role.error);
          return 1;
        }
        const ttl = parseOptionalTtlMs(flags.get("--ttl-ms"));
        if (!ttl.ok) {
          printError(jsonMode, { ok: false, error: ttl.error }, ttl.error);
          return 1;
        }
        const worktreeArg = flags.get("--worktree");
        const result = await reassignWriterScope({
          repoRoot,
          worktreeDir: worktreeArg ? resolve(repoRoot, worktreeArg) : repoRoot,
          storePath,
          owner,
          role: role.value,
          paths: declaredPaths,
          claimId: flags.get("--claim-id"),
          stageId: flags.get("--stage"),
          runId: flags.get("--run"),
          attemptClaimId: flags.get("--attempt-claim"),
          ttlMs: ttl.value,
        });
        if (!result.ok) {
          printError(jsonMode, result, `${result.code}: ${result.message}`);
          return 1;
        }
        printOutput(jsonMode, result, [
          `Reassigned scope ${result.claim.id} to "${result.claim.owner}" (fencing=${result.claim.fencingToken}, replaced=${result.replacedClaims.length})`,
          `Token: ${result.claim.claimToken}`,
        ]);
        return 0;
      }

      if (action === "reconcile") {
        const role = parseOptionalRole(flags.get("--role"));
        if (!role.ok) {
          printError(jsonMode, { ok: false, error: role.error }, role.error);
          return 1;
        }
        const reconcileWorktreeArg = flags.get("--worktree");
        const result = await reconcileScopeEdits({
          repoRoot,
          worktreeDir: reconcileWorktreeArg ? resolve(repoRoot, reconcileWorktreeArg) : undefined,
          storePath,
          owner: flags.get("--owner"),
          claimToken: flags.get("--token"),
          expectedRunId: flags.get("--run"),
          expectedStageId: flags.get("--stage"),
          expectedAttemptClaimId: flags.get("--attempt-claim"),
          role: role.value,
          paths: declaredPaths,
          baseRef: flags.get("--base"),
        });
        if (!result.ok) {
          printError(jsonMode, result, `${result.code}: ${result.message}`);
          return 1;
        }
        printOutput(jsonMode, result, [
          `Reconciliation OK (${result.role}): ${result.inScope.length} in-scope edit(s), 0 out-of-scope.`,
        ]);
        return 0;
      }

      const error =
        'unknown scope action (expected "claim", "renew", "release", "reassign", "status", or "reconcile")';
      printError(jsonMode, { ok: false, error }, error);
      return 1;
    }

    case "gate": {
      const baseRef = flags.get("--base");
      if (!baseRef) {
        printError(
          jsonMode,
          { ok: false, code: "MISSING_BASE", error: "missing --base <ref>" },
          "missing --base <ref>",
        );
        return 1;
      }

      const evalRes = await evaluateUndoPolicyGate({
        repoRoot,
        baseRef,
        policyPath: flags.get("--policy"),
        statePath: flags.get("--state"),
        blueprintName: flags.get("--blueprint"),
        workingTree: booleans.has("--working-tree"),
      });
      if (!evalRes.ok) {
        printError(
          jsonMode,
          {
            ok: false,
            code: evalRes.code,
            error: evalRes.error,
            ...(evalRes.errors ? { errors: evalRes.errors } : {}),
          },
          `${evalRes.code}: ${evalRes.error}`,
        );
        return 1;
      }

      const { result } = evalRes;
      const lines = [
        `Undo-cost tier: ${result.tier} (${result.approved ? "cleared" : "human approval required"})`,
        `Revisions: ${result.baseRevision.slice(0, 12)}...${result.headRevision.slice(0, 12)}`,
        `Policy: ${result.policySource}`,
        `Requirements: ${result.requirements.join(", ")}`,
      ];
      if (result.matchedRules.length > 0) {
        lines.push("Matched rules:");
        for (const rule of result.matchedRules) {
          lines.push(
            `  - [${rule.tier}] ${rule.id} (${rule.source}): ${rule.reason} (${rule.matchedPaths.join(", ")})`,
          );
        }
      }
      if (result.files.length > 0) {
        lines.push(`Changed files (${result.files.length}):`);
        for (const file of result.files) {
          const pathLabel = file.previousPath ? `${file.previousPath} -> ${file.path}` : file.path;
          lines.push(`  - [${file.tier}] ${file.action} ${pathLabel}`);
        }
      } else {
        lines.push("Changed files: none");
      }
      if (result.tier === "no-undo") {
        lines.push(`Approval: ${result.approval.status} — ${result.approval.detail}`);
      }

      printOutput(jsonMode, { ok: result.approved, ...result }, lines);
      return result.approved ? 0 : 2;
    }

    case "replay": {
      const stateArg = flags.get("--state");
      if (!stateArg) {
        printError(
          jsonMode,
          { ok: false, error: "missing --state <path>" },
          "missing --state <path>",
        );
        return 1;
      }
      const loadedState = await loadRunState(resolve(repoRoot, stateArg));
      if (!loadedState.ok) {
        printError(
          jsonMode,
          { ok: false, errors: loadedState.errors },
          loadedState.errors.join("\n"),
        );
        return 1;
      }
      const selected = await resolveSelectedBlueprint(
        repoRoot,
        flags,
        loadedState.state.blueprintPath ?? loadedState.state.blueprintName,
      );
      if (!selected.ok) {
        printError(jsonMode, { ok: false, errors: selected.errors }, selected.errors.join("\n"));
        return 1;
      }

      const replayWorktreeArg = flags.get("--worktree");
      const report = await replayBlueprintRunEvidence(selected.blueprint, loadedState.state, {
        blueprintHash: computeBlueprintHash(selected.blueprint),
        stageId: flags.get("--stage"),
        verifyDisk: booleans.has("--verify-disk"),
        projectRoot: replayWorktreeArg ? resolve(repoRoot, replayWorktreeArg) : repoRoot,
        currentRevision: flags.get("--revision"),
      });

      if (!report.ok) {
        const detail =
          report.error ??
          report.stages
            .filter((s) => !s.ok)
            .map(
              (s) =>
                `${s.stageId}: ${s.unmetRequirements.map((u) => `${u.requirementId} [${u.code}] ${u.detail}`).join("; ")}`,
            )
            .join("\n");
        printError(jsonMode, report, `replay failed:\n${detail}`);
        return 1;
      }

      const lines = [
        `Replay OK: ${report.blueprintName} (run ${report.runId})`,
        ...report.stages.map(
          (s) =>
            `  - ${s.stageId}: ${s.verdict}${s.replayDigest ? ` (digest ${s.replayDigest.slice(0, 12)})` : ""}`,
        ),
      ];
      printOutput(jsonMode, report, lines);
      return 0;
    }

    case "start":
    case "run-checks":
    case "complete":
    case "fail":
    case "approve": {
      const stateArg = flags.get("--state");
      const stageId = flags.get("--stage");
      if (!stateArg) {
        printError(
          jsonMode,
          { ok: false, error: "missing --state <path>" },
          "missing --state <path>",
        );
        return 1;
      }
      if (!stageId) {
        printError(jsonMode, { ok: false, error: "missing --stage <id>" }, "missing --stage <id>");
        return 1;
      }
      const statePath = resolve(repoRoot, stateArg);
      const loadedState = await loadRunState(statePath);
      if (!loadedState.ok) {
        printError(
          jsonMode,
          { ok: false, errors: loadedState.errors },
          loadedState.errors.join("\n"),
        );
        return 1;
      }
      const selected = await resolveSelectedBlueprint(
        repoRoot,
        flags,
        loadedState.state.blueprintPath ?? loadedState.state.blueprintName,
      );
      if (!selected.ok) {
        printError(jsonMode, { ok: false, errors: selected.errors }, selected.errors.join("\n"));
        return 1;
      }

      const worktreeArg = flags.get("--worktree");
      const repoCtx = await resolveRepoContext(repoRoot);
      const worktreeCtx = worktreeArg
        ? await resolveRepoContext(resolve(repoRoot, worktreeArg))
        : repoCtx;
      if (worktreeArg !== undefined && worktreeCtx.repoId !== repoCtx.repoId) {
        const message = `worktree "${worktreeCtx.worktreeRoot}" does not belong to the same repository as "${repoCtx.worktreeRoot}"`;
        printError(
          jsonMode,
          { ok: false, code: "INVALID_INPUT", message },
          `INVALID_INPUT: ${message}`,
        );
        return 1;
      }
      // Preserve the caller's selected project directory when --worktree is omitted (e.g., a
      // repo subdirectory), while always using the canonical worktree root for scope validation.
      const effectiveProjectRoot = worktreeArg !== undefined ? worktreeCtx.worktreeRoot : repoRoot;
      const effectiveWorktree = worktreeCtx.worktreeRoot;
      const scopeToken = flags.get("--scope-token");
      const targetStageDef = selected.blueprint.stages.find((item) => item.id === stageId);
      const stageDeclaresScope =
        targetStageDef !== undefined &&
        (("role" in targetStageDef && targetStageDef.role !== undefined) ||
          ("paths" in targetStageDef && targetStageDef.paths !== undefined));
      const targetStageScopeExpectations = targetStageDef
        ? {
            expectedStageRole: effectiveStageRole(targetStageDef),
            ...("paths" in targetStageDef && targetStageDef.paths
              ? { expectedStagePaths: targetStageDef.paths }
              : {}),
          }
        : {};
      const reconcileStageScope = (expectedAttemptClaimId?: string) =>
        reconcileScopeEdits({
          repoRoot,
          worktreeDir: effectiveWorktree,
          storePath: flags.get("--scopes"),
          owner: flags.get("--owner"),
          claimToken: scopeToken,
          expectedRunId: loadedState.state.runId,
          expectedStageId: stageId,
          requireIdentityBinding: true,
          ...targetStageScopeExpectations,
          ...(expectedAttemptClaimId ? { expectedAttemptClaimId } : {}),
        });
      const stageIsLegacyWriter =
        !stageDeclaresScope &&
        targetStageDef !== undefined &&
        effectiveStageRole(targetStageDef) === "writer";
      const checkUnscopedWriterConflict = async (): Promise<boolean> => {
        if (!stageIsLegacyWriter || scopeToken !== undefined) return true;
        const inspected = await inspectScopeStore({
          repoRoot: effectiveWorktree,
          storePath: flags.get("--scopes"),
        });
        const activeWriter = inspected.activeClaims.find((claim) => claim.role === "writer");
        if (!activeWriter) return true;
        const message = `stage "${stageId}" is an unscoped writer and cannot run while "${activeWriter.owner}" holds an active writer scope; claim a disjoint scope and pass --scope-token`;
        printError(
          jsonMode,
          {
            ok: false,
            code: "MISSING_SCOPE",
            currentOwner: activeWriter.owner,
            blockingClaimId: activeWriter.id,
            message,
          },
          `MISSING_SCOPE: ${message}`,
        );
        return false;
      };
      if (command === "run-checks") {
        const preStageState = loadedState.state.stages[stageId];
        if (preStageState?.status === "running" && preStageState.claim?.conflict) {
          const message = conflictMessage(stageId, preStageState.attempt, true);
          printError(
            jsonMode,
            {
              ok: false,
              code: "STATE_CONFLICT",
              message,
              attempt: preStageState.attempt,
              claim: preStageState.claim,
            },
            message,
          );
          return 1;
        }
        if (stageDeclaresScope && scopeToken === undefined) {
          const message = `stage "${stageId}" declares writer-scope settings and requires --scope-token <token>`;
          printError(
            jsonMode,
            { ok: false, code: "SCOPE_TOKEN_REQUIRED", message },
            `SCOPE_TOKEN_REQUIRED: ${message}`,
          );
          return 1;
        }
        if (!(await checkUnscopedWriterConflict())) return 1;
        let verifiedFencingToken: number | undefined;
        if (scopeToken !== undefined) {
          const preScope = await reconcileStageScope(
            preStageState?.status === "running" ? preStageState.claim?.id : undefined,
          );
          if (!preScope.ok) {
            printError(jsonMode, preScope, `${preScope.code}: ${preScope.message}`);
            return 1;
          }
          verifiedFencingToken = preScope.claim?.fencingToken;
        }
        let outcome: AttemptRunResult;
        try {
          outcome = await runClaimedStageChecks(
            selected.blueprint,
            statePath,
            stageId,
            effectiveProjectRoot,
            {
              ...(evidencePaths.length > 0 ? { evidencePaths } : {}),
              ...(flags.get("--revision") ? { expectedRevision: flags.get("--revision") } : {}),
              ...(flags.get("--base") ? { baseRef: flags.get("--base") } : {}),
              ...(scopeToken !== undefined && verifiedFencingToken !== undefined
                ? {
                    onAttemptClaimed: async ({ claimId }) => {
                      const bound = await bindWriterScopeAttempt({
                        repoRoot: effectiveWorktree,
                        storePath: flags.get("--scopes"),
                        owner: flags.get("--owner"),
                        claimToken: scopeToken,
                        fencingToken: verifiedFencingToken,
                        attemptClaimId: claimId,
                        expectedRunId: loadedState.state.runId,
                        expectedStageId: stageId,
                      });
                      if (!bound.ok) {
                        return {
                          ok: false,
                          code: bound.code,
                          message: bound.message,
                          details: bound,
                        };
                      }
                      return { ok: true };
                    },
                    beforeSettle: async ({ claimId }) => {
                      const postScope = await reconcileStageScope(claimId);
                      if (!postScope.ok) {
                        return {
                          ok: false,
                          code: postScope.code,
                          message: postScope.message,
                          details: postScope,
                        };
                      }
                      return { ok: true };
                    },
                    withSettlementLock: async ({ claimId }, settleAndSave) => {
                      const guarded = await withActiveScopeLock(
                        {
                          repoRoot: effectiveWorktree,
                          storePath: flags.get("--scopes"),
                          owner: flags.get("--owner"),
                          claimToken: scopeToken,
                          expectedFencingToken: verifiedFencingToken,
                          expectedRunId: loadedState.state.runId,
                          expectedStageId: stageId,
                          expectedAttemptClaimId: claimId,
                          requireIdentityBinding: true,
                        },
                        async () => {
                          const lockedReconcile = await reconcileStageScope(claimId);
                          if (!lockedReconcile.ok) {
                            return { ok: false as const, error: lockedReconcile };
                          }
                          return { ok: true as const, outcome: await settleAndSave() };
                        },
                      );
                      if (!guarded.ok) {
                        return {
                          ok: false,
                          code: guarded.code,
                          message: guarded.message,
                          details: guarded,
                        };
                      }
                      if (!guarded.value.ok) {
                        return {
                          ok: false,
                          code: guarded.value.error.code,
                          message: guarded.value.error.message,
                          details: guarded.value.error,
                        };
                      }
                      return { ok: true, value: guarded.value.outcome };
                    },
                  }
                : {}),
            },
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          printError(jsonMode, { ok: false, code: "STATE_WRITE_FAILED", message }, message);
          return 1;
        }
        if (outcome.kind === "refused") {
          printError(
            jsonMode,
            {
              ok: false,
              code: outcome.code,
              message: outcome.message,
              ...(outcome.unmetRequirements
                ? { unmetRequirements: outcome.unmetRequirements }
                : {}),
            },
            `${outcome.code}: ${outcome.message}`,
          );
          return 1;
        }
        if (outcome.kind === "conflicted") {
          const message = conflictMessage(stageId, outcome.attempt, true);
          printError(
            jsonMode,
            {
              ok: false,
              code: "STATE_CONFLICT",
              message,
              attempt: outcome.attempt,
              claim: outcome.claim,
            },
            message,
          );
          return 1;
        }
        if (outcome.kind === "held") {
          const { code, message } = heldAttemptError(stageId, outcome);
          printError(
            jsonMode,
            { ok: false, code, message, attempt: outcome.attempt, claim: outcome.claim },
            message,
          );
          return 1;
        }
        if (outcome.kind === "conflict" || outcome.kind === "stale") {
          const [code, message] =
            outcome.kind === "conflict"
              ? ["STATE_CONFLICT", conflictMessage(stageId, outcome.attempt, false)]
              : [
                  "STALE_CLAIM",
                  "This attempt was reconciled while the checks ran. Their results were not recorded.",
                ];
          printError(
            jsonMode,
            { ok: false, code, message, checkResults: outcome.checkResults },
            message,
          );
          return 1;
        }
        if (outcome.kind === "precondition_failed") {
          const payload =
            outcome.details && typeof outcome.details === "object"
              ? {
                  ...(outcome.details as Record<string, unknown>),
                  checkResults: outcome.checkResults,
                }
              : {
                  ok: false,
                  code: outcome.code,
                  message: outcome.message,
                  checkResults: outcome.checkResults,
                };
          printError(jsonMode, payload, `${outcome.code}: ${outcome.message}`);
          return 1;
        }
        if (outcome.kind === "evidence_failed") {
          printError(
            jsonMode,
            {
              ok: false,
              code: outcome.code,
              message: outcome.message,
              unmetRequirements: outcome.unmetRequirements,
              state: outcome.state,
              checkResults: outcome.checkResults,
              ...(outcome.evidenceManifest ? { evidenceManifest: outcome.evidenceManifest } : {}),
            },
            `${outcome.code}: ${outcome.message}`,
          );
          return 1;
        }
        const stageState = outcome.state.stages[stageId];
        const passed = stageState?.status === "completed";
        const checkLines = outcome.checkResults.map(
          (c) =>
            `  [${c.exitCode === 0 && !c.timedOut ? "PASS" : "FAIL"}] ${c.id}: ${c.command} (${c.durationMs}ms)`,
        );
        const failureLines: string[] = [];
        if (!passed) {
          for (const packet of outcome.failurePackets) {
            const label = packet.checkName ?? packet.command;
            failureLines.push(
              `FAILED: ${label} (exit ${packet.exitCode}, sig ${packet.signature}) — ${packet.command}`,
            );
            failureLines.push(`SAW: ${summarizeFailurePacketSaw(packet)}`);
          }
          if (outcome.deadEnds.length > 0) {
            failureLines.push(`DEAD ENDS (${outcome.deadEnds.length}):`);
            for (const entry of outcome.deadEnds) {
              failureLines.push(
                `  - attempt ${entry.attempt} [${entry.checkId}] sig ${entry.signatureKey}: ${entry.summary}`,
              );
            }
          }
          if (outcome.haltReason === "same_failure_twice") {
            failureLines.push(
              `HALT: SAME_FAILURE_TWICE — identical failure signature repeated consecutively; stage halted early.`,
            );
          }
        }
        printOutput(
          jsonMode,
          {
            ok: passed,
            ...(outcome.haltReason === "same_failure_twice" ? { code: "SAME_FAILURE_TWICE" } : {}),
            state: outcome.state,
            checkResults: outcome.checkResults,
            failurePackets: outcome.failurePackets,
            deadEnds: outcome.deadEnds,
            haltReason: outcome.haltReason ?? null,
            ...(outcome.evidenceManifest ? { evidenceManifest: outcome.evidenceManifest } : {}),
          },
          [
            `Stage "${stageId}" -> ${stageState?.status ?? "unknown"}${outcome.haltReason === "same_failure_twice" ? " [SAME_FAILURE_TWICE]" : ""}`,
            ...checkLines,
            ...failureLines,
          ],
        );
        return passed ? 0 : 1;
      }

      // A live runner owns its attempt. A person may complete or fail it by hand
      // once its processes have exited, when they ran on another host, or once
      // the runner paused the attempt for conflict reconciliation.
      const claimed = loadedState.state.stages[stageId];
      if ((command === "complete" || command === "fail") && claimed?.status === "running") {
        const activity = claimed.claim ? ownerActivity(claimed.claim) : "gone";
        if (claimed.claim && !claimed.claim.conflict && activity === "alive") {
          const { code, message } = heldAttemptError(stageId, {
            kind: "held",
            claim: claimed.claim,
            attempt: claimed.attempt,
            activity,
          });
          printError(jsonMode, { ok: false, code, message }, message);
          return 1;
        }
      }

      let transition: TransitionResult;
      let completeScopeWriteGuard:
        | ((
            write: () => Promise<void>,
          ) => Promise<{ ok: true } | { ok: false; payload: unknown; text: string }>)
        | undefined;
      if (command === "start") {
        transition = transitionBlueprintRun(selected.blueprint, loadedState.state, {
          type: "start_stage",
          stageId,
        });
      } else if (command === "complete") {
        const stageDef = selected.blueprint.stages.find((item) => item.id === stageId);
        const stageState = loadedState.state.stages[stageId];
        const pausedOnConflict =
          stageState?.status === "running" && Boolean(stageState.claim?.conflict);
        if (!pausedOnConflict && stageDeclaresScope && scopeToken === undefined) {
          const message = `stage "${stageId}" declares writer-scope settings and requires --scope-token <token>`;
          printError(
            jsonMode,
            { ok: false, code: "SCOPE_TOKEN_REQUIRED", message },
            `SCOPE_TOKEN_REQUIRED: ${message}`,
          );
          return 1;
        }
        if (!pausedOnConflict && !(await checkUnscopedWriterConflict())) return 1;
        if (!pausedOnConflict && scopeToken !== undefined) {
          const scopeRec = await reconcileStageScope(
            stageState?.status === "running" ? stageState.claim?.id : undefined,
          );
          if (!scopeRec.ok) {
            printError(jsonMode, scopeRec, `${scopeRec.code}: ${scopeRec.message}`);
            return 1;
          }
        }
        const checkableOutputs = stageDef ? getCheckableRequiredOutputs(stageDef) : [];
        const suppliedRevision = flags.get("--revision");
        let revision: string | undefined;
        let evidenceManifest: StageEvidenceManifest | undefined;

        if (
          stageDef &&
          stageState?.status === "running" &&
          !stageState.claim?.conflict &&
          !(stageDef.kind !== "approve" && stageDef.checks && stageDef.checks.length > 0) &&
          (checkableOutputs.length > 0 ||
            evidencePaths.length > 0 ||
            suppliedRevision !== undefined)
        ) {
          const actualHead = await resolveGitHead(effectiveProjectRoot);
          if (actualHead === null) {
            const detail =
              suppliedRevision !== undefined
                ? `cannot verify supplied --revision ${suppliedRevision.slice(0, 12)} because repository HEAD is unavailable`
                : `cannot verify evidence for stage "${stageId}" because repository HEAD is unavailable`;
            const unmet = [
              {
                requirementId: stageId,
                code: "revision_mismatch" as const,
                detail,
                ...(suppliedRevision ? { actualRevision: suppliedRevision } : {}),
              },
            ];
            printError(
              jsonMode,
              { ok: false, code: "REVISION_MISMATCH", message: detail, unmetRequirements: unmet },
              `REVISION_MISMATCH: ${detail}`,
            );
            return 1;
          }
          if (suppliedRevision !== undefined && suppliedRevision !== actualHead) {
            const detail = `supplied --revision ${suppliedRevision.slice(0, 12)} does not match repository HEAD ${actualHead.slice(0, 12)}`;
            const unmet = [
              {
                requirementId: stageId,
                code: "revision_mismatch" as const,
                detail,
                expectedRevision: actualHead,
                actualRevision: suppliedRevision,
              },
            ];
            printError(
              jsonMode,
              { ok: false, code: "REVISION_MISMATCH", message: detail, unmetRequirements: unmet },
              `REVISION_MISMATCH: ${detail}`,
            );
            return 1;
          }
          revision = actualHead;

          if (checkableOutputs.length > 0 || evidencePaths.length > 0) {
            let receipts: readonly unknown[] = [];
            if (evidencePaths.length > 0) {
              const loaded = await loadEvidenceReceipts(
                evidencePaths.map((p) => resolve(effectiveProjectRoot, p)),
              );
              if (!loaded.ok) {
                const unmet = [
                  {
                    requirementId: stageId,
                    code: loaded.code,
                    detail: loaded.detail,
                    path: loaded.path,
                  },
                ];
                printError(
                  jsonMode,
                  {
                    ok: false,
                    code: "EVIDENCE_UNMET",
                    message: loaded.detail,
                    unmetRequirements: unmet,
                  },
                  `EVIDENCE_UNMET: ${loaded.detail}`,
                );
                return 1;
              }
              receipts = loaded.receipts;
            }
            const verified = await verifyStageEvidence({
              blueprint: selected.blueprint,
              blueprintHash: loadedState.state.blueprintHash,
              runId: loadedState.state.runId,
              stage: stageDef,
              attempt: stageState.attempt,
              ...(stageState.claim ? { claimId: stageState.claim.id } : {}),
              projectRoot: effectiveProjectRoot,
              expectedRevision: actualHead,
              receipts,
            });
            if (!verified.ok) {
              const code =
                verified.unmetRequirements.length > 0 &&
                verified.unmetRequirements.every((item) => item.code === "revision_mismatch")
                  ? "REVISION_MISMATCH"
                  : "EVIDENCE_UNMET";
              const summary = verified.unmetRequirements
                .map((item) => `${item.requirementId} [${item.code}]: ${item.detail}`)
                .join("; ");
              printError(
                jsonMode,
                {
                  ok: false,
                  code,
                  message: `stage "${stageId}" evidence verification failed: ${summary}`,
                  unmetRequirements: verified.unmetRequirements,
                  evidenceManifest: verified.manifest,
                },
                `${code}: stage "${stageId}" evidence verification failed: ${summary}`,
              );
              return 1;
            }
            evidenceManifest = verified.manifest;
          }

          const headAfter = await resolveGitHead(effectiveProjectRoot);
          if (headAfter !== actualHead) {
            const detail = `repository HEAD changed during stage "${stageId}" verification from ${actualHead.slice(0, 12)} to ${headAfter ? headAfter.slice(0, 12) : "unavailable"}`;
            const unmet = [
              {
                requirementId: stageId,
                code: "revision_mismatch" as const,
                detail,
                ...(headAfter ? { expectedRevision: headAfter } : {}),
                actualRevision: actualHead,
              },
            ];
            printError(
              jsonMode,
              { ok: false, code: "REVISION_MISMATCH", message: detail, unmetRequirements: unmet },
              `REVISION_MISMATCH: ${detail}`,
            );
            return 1;
          }
        }

        if (!pausedOnConflict && scopeToken !== undefined) {
          // Recheck active writer scope after evidence verification and revalidate the exact
          // fencing token under the scope lock inside persistTransition's run-state lock.
          const expectedAttemptId =
            stageState?.status === "running" ? stageState.claim?.id : undefined;
          const postScope = await reconcileStageScope(expectedAttemptId);
          if (!postScope.ok) {
            printError(jsonMode, postScope, `${postScope.code}: ${postScope.message}`);
            return 1;
          }
          const expectedFencingToken = postScope.claim?.fencingToken;
          if (expectedFencingToken !== undefined) {
            completeScopeWriteGuard = async (write) => {
              const guarded = await withActiveScopeLock(
                {
                  repoRoot: effectiveWorktree,
                  storePath: flags.get("--scopes"),
                  owner: flags.get("--owner"),
                  claimToken: scopeToken,
                  expectedFencingToken,
                  expectedRunId: loadedState.state.runId,
                  expectedStageId: stageId,
                  ...(expectedAttemptId ? { expectedAttemptClaimId: expectedAttemptId } : {}),
                  requireIdentityBinding: true,
                },
                async () => {
                  const lockedReconcile = await reconcileStageScope(expectedAttemptId);
                  if (!lockedReconcile.ok) {
                    return { ok: false as const, error: lockedReconcile };
                  }
                  if (revision !== undefined) {
                    const lockedHead = await resolveGitHead(effectiveProjectRoot);
                    if (lockedHead !== revision) {
                      const detail = `repository HEAD changed before completing stage "${stageId}" from ${revision.slice(0, 12)} to ${lockedHead ? lockedHead.slice(0, 12) : "unavailable"}`;
                      return {
                        ok: false as const,
                        error: {
                          ok: false,
                          code: "REVISION_MISMATCH",
                          message: detail,
                          unmetRequirements: [
                            {
                              requirementId: stageId,
                              code: "revision_mismatch" as const,
                              detail,
                              ...(lockedHead ? { expectedRevision: lockedHead } : {}),
                              actualRevision: revision,
                            },
                          ],
                        },
                      };
                    }
                  }
                  await write();
                  return { ok: true as const };
                },
              );
              if (!guarded.ok) {
                return {
                  ok: false,
                  payload: guarded,
                  text: `${guarded.code}: ${guarded.message}`,
                };
              }
              if (!guarded.value.ok) {
                return {
                  ok: false,
                  payload: guarded.value.error,
                  text: `${guarded.value.error.code}: ${guarded.value.error.message}`,
                };
              }
              return { ok: true };
            };
          }
        }

        transition = transitionBlueprintRun(selected.blueprint, loadedState.state, {
          type: "complete_stage",
          stageId,
          note: flags.get("--note"),
          ...(revision ? { revision } : {}),
          ...(evidenceManifest ? { evidenceManifest } : {}),
        });
      } else if (command === "fail") {
        const errorMsg = flags.get("--error");
        if (!errorMsg) {
          printError(
            jsonMode,
            { ok: false, error: "missing --error <text>" },
            "missing --error <text>",
          );
          return 1;
        }
        transition = transitionBlueprintRun(selected.blueprint, loadedState.state, {
          type: "fail_stage",
          stageId,
          error: errorMsg,
        });
      } else {
        const decision = flags.get("--decision");
        const approver = flags.get("--approver");
        const token = flags.get("--token");
        if (decision !== "approved" && decision !== "rejected") {
          printError(
            jsonMode,
            {
              ok: false,
              error: 'missing or invalid --decision (expected "approved" or "rejected")',
            },
            'missing or invalid --decision (expected "approved" or "rejected")',
          );
          return 1;
        }
        if (!approver) {
          printError(
            jsonMode,
            { ok: false, error: "missing --approver <name>" },
            "missing --approver <name>",
          );
          return 1;
        }
        if (!token) {
          printError(
            jsonMode,
            { ok: false, error: "missing --token <token>" },
            "missing --token <token>",
          );
          return 1;
        }
        const approvalRevision = await resolveGitHead(effectiveProjectRoot);
        transition = transitionBlueprintRun(selected.blueprint, loadedState.state, {
          type: "record_approval",
          stageId,
          decision,
          approver,
          token,
          reason: flags.get("--reason"),
          source: "human",
          ...(approvalRevision ? { revision: approvalRevision } : {}),
        });
      }

      if (!transition.ok) {
        printError(jsonMode, transition, `${transition.code}: ${transition.message}`);
        return 1;
      }

      if (
        !(await persistTransition(
          statePath,
          loadedState.state,
          transition.state,
          jsonMode,
          completeScopeWriteGuard,
        ))
      )
        return 1;
      const evalAfter = evaluateBlueprintRun(selected.blueprint, transition.state);
      const lines = summarizeRun(selected.blueprint, transition.state);
      if (evalAfter.ok && evalAfter.next.kind === "await_approval") {
        lines.push(
          `Awaiting human approval on "${evalAfter.next.stageId}" (token: ${evalAfter.next.approvalToken})`,
        );
      }
      printOutput(
        jsonMode,
        { ok: true, state: transition.state, next: evalAfter.ok ? evalAfter.next : null },
        lines,
      );
      if (transition.state.lifecycle.phase === "awaiting_approval") return 2;
      if (transition.state.lifecycle.phase === "blocked") return 1;
      return 0;
    }

    default:
      printError(
        jsonMode,
        { ok: false, error: `unknown command "${command}"` },
        `unknown command "${command}"\n\n${usage()}`,
      );
      return 1;
  }
}

if (import.meta.main) {
  process.exit(await runBlueprintsCli(process.argv.slice(2)));
}
