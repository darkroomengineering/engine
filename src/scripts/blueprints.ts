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
//   bun run blueprints run-checks --blueprint <name|path> --state <path> --stage <id> [--repo <dir>] [--json]
//   bun run blueprints complete --blueprint <name|path> --state <path> --stage <id> [--note <text>] [--repo <dir>] [--json]
//   bun run blueprints fail --blueprint <name|path> --state <path> --stage <id> --error <text> [--repo <dir>] [--json]
//   bun run blueprints approve --blueprint <name|path> --state <path> --stage <id> --decision <approved|rejected> --approver <name> --token <token> [--reason <text>] [--repo <dir>] [--json]
//
// Exit codes:
//   0 — valid / transitioned / ready / completed
//   2 — paused awaiting mandatory human approval
//   1 — validation error, check failure, blocked run, or refused transition/bypass

import { lstat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  assertNoBypassFlags,
  createBlueprintRun,
  discoverBlueprints,
  evaluateBlueprintRun,
  executeStageChecks,
  loadBlueprintDocument,
  loadRunState,
  saveRunState,
  selectBlueprint,
  type TransitionResult,
  transitionBlueprintRun,
} from "../lib/blueprints.ts";
import { withStateLock } from "../lib/hook-runtime.ts";
import {
  claimWriterScope,
  inspectScopeStore,
  reassignWriterScope,
  reconcileScopeEdits,
  releaseWriterScope,
  renewWriterScope,
  sizeBlueprintMission,
} from "../lib/writer-scope.ts";
import {
  type Blueprint,
  type BlueprintRunState,
  BlueprintSkill,
  BlueprintStageRole,
} from "../schemas/blueprint.ts";

interface ParsedFlags {
  readonly flags: ReadonlyMap<string, string>;
  readonly multiFlags: ReadonlyMap<string, readonly string[]>;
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
  "--base",
  "--worktree",
]);

const MULTI_VALUE_FLAGS = new Set(["--path"]);

const BOOLEAN_FLAGS = new Set(["--json", "--help", "-h"]);

function parseArgs(
  argv: readonly string[],
): { ok: true; parsed: ParsedFlags } | { ok: false; error: string } {
  const bypassError = assertNoBypassFlags(argv);
  if (bypassError) return { ok: false, error: bypassError };

  const flags = new Map<string, string>();
  const multiFlags = new Map<string, string[]>();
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
      flags.set(arg, value);
      i++;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, error: `unknown flag "${arg}"` };
    }
    positionals.push(arg);
  }

  return { ok: true, parsed: { flags, multiFlags, booleans, positionals } };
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
    "  complete    Complete a running check-free stage",
    "  fail        Record a stage failure and consume one retry attempt",
    "  approve     Record an explicit human decision (approved|rejected) with its approval token",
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
    if (st?.status === "running") extra = ` (attempt ${st.attempt})`;
    else if (st?.status === "retry_waiting")
      extra = ` (attempt ${st.attempts}/${st.maxAttempts}: ${st.error})`;
    else if (st?.status === "exhausted")
      extra = ` (exhausted ${st.attempts}/${st.maxAttempts}: ${st.error})`;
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

// Checks can take minutes. Lock only the comparison and write so a reviewer can
// still record a decision while the checks run.
async function persistTransition(
  path: string,
  expected: BlueprintRunState | null,
  next: BlueprintRunState,
  jsonMode: boolean,
): Promise<boolean> {
  try {
    return await withStateLock(
      basename(path),
      async () => {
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
        await saveRunState(path, next);
        return true;
      },
      dirname(path),
    );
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
  const { flags, multiFlags, booleans, positionals } = parsedArgs.parsed;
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
        const result = await claimWriterScope({
          repoRoot,
          worktreeDir: flags.get("--worktree") ?? repoRoot,
          storePath,
          owner,
          role: role.value,
          paths: declaredPaths,
          stageId: flags.get("--stage"),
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
        const result = await reassignWriterScope({
          repoRoot,
          worktreeDir: flags.get("--worktree") ?? repoRoot,
          storePath,
          owner,
          role: role.value,
          paths: declaredPaths,
          claimId: flags.get("--claim-id"),
          stageId: flags.get("--stage"),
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
        const result = await reconcileScopeEdits({
          repoRoot,
          worktreeDir: flags.get("--worktree"),
          storePath,
          owner: flags.get("--owner"),
          claimToken: flags.get("--token"),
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

      if (command === "run-checks") {
        const outcome = await executeStageChecks(selected.blueprint, loadedState.state, stageId, {
          cwd: repoRoot,
        });
        if (!outcome.ok) {
          printError(jsonMode, outcome, `${outcome.code}: ${outcome.message}`);
          return 1;
        }
        if (!(await persistTransition(statePath, loadedState.state, outcome.state, jsonMode)))
          return 1;
        const stageState = outcome.state.stages[stageId];
        const passed = stageState?.status === "completed";
        const checkLines = (outcome.checkResults ?? []).map(
          (c) =>
            `  [${c.exitCode === 0 && !c.timedOut ? "PASS" : "FAIL"}] ${c.id}: ${c.command} (${c.durationMs}ms)`,
        );
        printOutput(
          jsonMode,
          { ok: passed, state: outcome.state, checkResults: outcome.checkResults ?? [] },
          [`Stage "${stageId}" -> ${stageState?.status ?? "unknown"}`, ...checkLines],
        );
        return passed ? 0 : 1;
      }

      let transition: TransitionResult;
      if (command === "start") {
        transition = transitionBlueprintRun(selected.blueprint, loadedState.state, {
          type: "start_stage",
          stageId,
        });
      } else if (command === "complete") {
        transition = transitionBlueprintRun(selected.blueprint, loadedState.state, {
          type: "complete_stage",
          stageId,
          note: flags.get("--note"),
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
        transition = transitionBlueprintRun(selected.blueprint, loadedState.state, {
          type: "record_approval",
          stageId,
          decision,
          approver,
          token,
          reason: flags.get("--reason"),
          source: "human",
        });
      }

      if (!transition.ok) {
        printError(jsonMode, transition, `${transition.code}: ${transition.message}`);
        return 1;
      }

      if (!(await persistTransition(statePath, loadedState.state, transition.state, jsonMode)))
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
