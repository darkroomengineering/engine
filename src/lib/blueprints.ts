import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { z } from "zod";
import {
  BLUEPRINT_SCHEMA_VERSION,
  type Blueprint,
  BlueprintCollectionSchema,
  type BlueprintRunState,
  BlueprintRunStateSchema,
  BlueprintSchema,
  type BlueprintSkill,
  type BlueprintStage,
  type CheckRunResult,
  GitRevisionSchema,
  type RunLifecycle,
  resolveStageDependencies,
  type StageEvidenceManifest,
  type StageState,
  type TransitionRecord,
  type UnmetEvidenceRequirement,
} from "../schemas/blueprint.ts";
import {
  type EvidenceFsDeps,
  getCheckableRequiredOutputs,
  replayStageEvidence,
  resolveGitHead,
  verifyStageEvidence,
} from "./blueprint-evidence.ts";
import { atomicWriteJson, readJsonOrNull } from "./json-io.ts";
import { isWindows, sha256 } from "./platform.ts";
import { scrubProjectSubprocessEnv } from "./tsc.ts";

export type BlueprintFormat = "json" | "yaml";

export const BLUEPRINTS_DIR_REL = join(".engine", "blueprints");
export const BLUEPRINT_ROOT_CANDIDATES = [
  "engine.blueprints.json",
  "engine.blueprints.yaml",
  "engine.blueprints.yml",
] as const;

export const FORBIDDEN_BYPASS_FLAGS = new Set([
  "--skip-approval",
  "--skip-gate",
  "--skip-verify",
  "--auto-approve",
  "--no-approval",
  "--bypass",
  "--bypass-approval",
  "--force",
  "--yes",
  "-y",
]);

export const RESERVED_AUTOMATED_APPROVERS = new Set([
  "auto",
  "automated",
  "agent",
  "ai",
  "bot",
  "bypass",
  "ci",
  "claude",
  "codex",
  "gemini",
  "none",
  "null",
  "skip",
  "system",
  "unknown",
]);

const DEFAULT_CHECK_TIMEOUT_SECONDS = 300;
const MAX_CAPTURE_CHARS = 16_384;

export type BlueprintLoadResult =
  | {
      readonly ok: true;
      readonly blueprint: Blueprint;
      readonly hash: string;
      readonly path?: string;
    }
  | {
      readonly ok: false;
      readonly errors: readonly string[];
      readonly path?: string;
    };

export interface DiscoveredBlueprint {
  readonly blueprint: Blueprint;
  readonly hash: string;
  readonly path: string;
}

export interface BlueprintDiscoveryError {
  readonly path: string;
  readonly errors: readonly string[];
}

export interface BlueprintDiscoveryResult {
  readonly blueprints: readonly DiscoveredBlueprint[];
  readonly defaultBlueprintName?: string;
  readonly errors: readonly BlueprintDiscoveryError[];
}

export type TransitionErrorCode =
  | "BLUEPRINT_DRIFT"
  | "STATE_MISMATCH"
  | "UNKNOWN_STAGE"
  | "RUN_BLOCKED"
  | "RUN_COMPLETED"
  | "PRECONDITION_UNMET"
  | "INVALID_TRANSITION"
  | "RETRY_CAP_EXCEEDED"
  | "CHECKS_INCOMPLETE"
  | "CHECK_FAILED"
  | "APPROVAL_GATE_NON_BYPASSABLE"
  | "GATE_NON_BYPASSABLE"
  | "APPROVAL_SOURCE_INVALID"
  | "APPROVAL_APPROVER_INVALID"
  | "APPROVAL_APPROVER_UNAUTHORIZED"
  | "APPROVAL_TOKEN_MISMATCH"
  | "APPROVAL_REASON_REQUIRED"
  | "EVIDENCE_UNMET"
  | "REVISION_MISMATCH";

export type BlueprintEvent =
  | { readonly type: "start_stage"; readonly stageId: string }
  | {
      readonly type: "complete_stage";
      readonly stageId: string;
      readonly checkResults?: readonly CheckRunResult[];
      readonly note?: string;
      readonly revision?: string;
      readonly evidenceManifest?: StageEvidenceManifest;
    }
  | {
      readonly type: "fail_stage";
      readonly stageId: string;
      readonly error: string;
      readonly checkResults?: readonly CheckRunResult[];
    }
  | {
      readonly type: "record_approval";
      readonly stageId: string;
      readonly decision: "approved" | "rejected";
      readonly approver: string;
      readonly token: string;
      readonly reason?: string;
      readonly source?: string;
    }
  | {
      readonly type: "skip_stage";
      readonly stageId: string;
      readonly reason?: string;
    };

export type TransitionResult =
  | { readonly ok: true; readonly state: BlueprintRunState }
  | {
      readonly ok: false;
      readonly code: TransitionErrorCode;
      readonly message: string;
      readonly unmetRequirements?: readonly UnmetEvidenceRequirement[];
    };

export type NextAction =
  | { readonly kind: "run_stage"; readonly stageIds: readonly string[] }
  | {
      readonly kind: "retry_stage";
      readonly stageId: string;
      readonly attempt: number;
      readonly maxAttempts: number;
    }
  | {
      readonly kind: "await_approval";
      readonly stageId: string;
      readonly prompt: string;
      readonly approvalToken: string;
      readonly approvers: readonly string[];
      readonly requireReason: boolean;
    }
  | { readonly kind: "in_progress"; readonly stageIds: readonly string[] }
  | { readonly kind: "blocked"; readonly stageId: string; readonly reason: string }
  | { readonly kind: "completed" };

export type EvaluationResult =
  | { readonly ok: true; readonly next: NextAction; readonly lifecycle: RunLifecycle }
  | { readonly ok: false; readonly code: TransitionErrorCode; readonly message: string };

export function formatZodIssues(err: z.ZodError): string[] {
  return err.issues.map((issue) => {
    const loc = issue.path.length > 0 ? issue.path.join(".") : "<root>";
    return `${loc}: ${issue.message}`;
  });
}

export function detectBlueprintFormat(filePath: string): BlueprintFormat | null {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".json") return "json";
  if (ext === ".yaml" || ext === ".yml") return "yaml";
  return null;
}

function parseRawDocument(
  text: string,
  format: BlueprintFormat,
): { ok: true; data: unknown } | { ok: false; error: string } {
  if (text.trim().length === 0) {
    return { ok: false, error: `blueprint ${format.toUpperCase()} document is empty` };
  }
  try {
    const data = format === "json" ? JSON.parse(text) : Bun.YAML.parse(text);
    return { ok: true, data };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `${format.toUpperCase()} parse error: ${message}` };
  }
}

export function computeBlueprintHash(blueprint: Blueprint): string {
  // Exclude optional editor `$schema` so updating an IDE schema URL does not
  // trigger drift on an active run, while any structural change does.
  const { $schema: _schema, ...canonical } = blueprint;
  return sha256(JSON.stringify(canonical));
}

export function parseBlueprintText(
  text: string,
  format: BlueprintFormat,
  sourcePath?: string,
): BlueprintLoadResult {
  const raw = parseRawDocument(text, format);
  if (!raw.ok) {
    return { ok: false, path: sourcePath, errors: [raw.error] };
  }
  const parsed = BlueprintSchema.safeParse(raw.data);
  if (!parsed.success) {
    return { ok: false, path: sourcePath, errors: formatZodIssues(parsed.error) };
  }
  return {
    ok: true,
    blueprint: parsed.data,
    hash: computeBlueprintHash(parsed.data),
    path: sourcePath,
  };
}

export async function loadBlueprintFile(filePath: string): Promise<BlueprintLoadResult> {
  const abs = resolve(filePath);
  const format = detectBlueprintFormat(abs);
  if (!format) {
    return {
      ok: false,
      path: abs,
      errors: [`unsupported blueprint file extension for ${abs} (expected .json, .yaml, or .yml)`],
    };
  }
  let text: string;
  try {
    text = await readFile(abs, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, path: abs, errors: [`unable to read blueprint file: ${message}`] };
  }
  return parseBlueprintText(text, format, abs);
}

export type BlueprintDocumentResult =
  | {
      readonly ok: true;
      readonly blueprints: readonly DiscoveredBlueprint[];
      readonly defaultName?: string;
    }
  | {
      readonly ok: false;
      readonly path: string;
      readonly errors: readonly string[];
    };

export async function loadBlueprintDocument(filePath: string): Promise<BlueprintDocumentResult> {
  const abs = resolve(filePath);
  const format = detectBlueprintFormat(abs);
  if (!format) {
    return {
      ok: false,
      path: abs,
      errors: [`unsupported blueprint file extension for ${abs} (expected .json, .yaml, or .yml)`],
    };
  }
  let text: string;
  try {
    text = await readFile(abs, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, path: abs, errors: [`unable to read blueprint file: ${message}`] };
  }
  const parsed = parseCollectionOrSingle(text, format);
  if (!parsed.ok) {
    return { ok: false, path: abs, errors: parsed.errors };
  }
  return {
    ok: true,
    defaultName: parsed.defaultName,
    blueprints: parsed.blueprints.map((blueprint) => ({
      blueprint,
      hash: computeBlueprintHash(blueprint),
      path: abs,
    })),
  };
}

function parseCollectionOrSingle(
  text: string,
  format: BlueprintFormat,
): { ok: true; blueprints: Blueprint[]; defaultName?: string } | { ok: false; errors: string[] } {
  const raw = parseRawDocument(text, format);
  if (!raw.ok) return { ok: false, errors: [raw.error] };
  if (
    raw.data !== null &&
    typeof raw.data === "object" &&
    !Array.isArray(raw.data) &&
    "blueprints" in raw.data
  ) {
    const parsed = BlueprintCollectionSchema.safeParse(raw.data);
    if (!parsed.success) {
      return { ok: false, errors: formatZodIssues(parsed.error) };
    }
    return {
      ok: true,
      blueprints: parsed.data.blueprints,
      defaultName: parsed.data.default,
    };
  }
  const single = BlueprintSchema.safeParse(raw.data);
  if (!single.success) {
    return { ok: false, errors: formatZodIssues(single.error) };
  }
  return { ok: true, blueprints: [single.data] };
}

export async function discoverBlueprints(repoRoot: string): Promise<BlueprintDiscoveryResult> {
  const root = resolve(repoRoot);
  const discovered: DiscoveredBlueprint[] = [];
  const errors: BlueprintDiscoveryError[] = [];
  const seenNames = new Map<string, string>();
  let defaultBlueprintName: string | undefined;

  const dirPath = join(root, BLUEPRINTS_DIR_REL);
  if (existsSync(dirPath)) {
    const entries = (await readdir(dirPath, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && detectBlueprintFormat(entry.name) !== null)
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      const loaded = await loadBlueprintFile(fullPath);
      if (!loaded.ok) {
        errors.push({ path: fullPath, errors: loaded.errors });
        continue;
      }
      const existingPath = seenNames.get(loaded.blueprint.name);
      if (existingPath) {
        errors.push({
          path: fullPath,
          errors: [
            `duplicate blueprint name "${loaded.blueprint.name}" (already defined in ${existingPath})`,
          ],
        });
        continue;
      }
      seenNames.set(loaded.blueprint.name, fullPath);
      discovered.push({ blueprint: loaded.blueprint, hash: loaded.hash, path: fullPath });
    }
  }

  for (const rel of BLUEPRINT_ROOT_CANDIDATES) {
    const fullPath = join(root, rel);
    if (!existsSync(fullPath)) continue;
    const format = detectBlueprintFormat(fullPath);
    if (!format) continue;
    let text: string;
    try {
      text = await readFile(fullPath, "utf8");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push({ path: fullPath, errors: [`unable to read blueprint file: ${message}`] });
      continue;
    }
    const parsed = parseCollectionOrSingle(text, format);
    if (!parsed.ok) {
      errors.push({ path: fullPath, errors: parsed.errors });
      continue;
    }
    if (parsed.defaultName && !defaultBlueprintName) {
      defaultBlueprintName = parsed.defaultName;
    }
    for (const bp of parsed.blueprints) {
      const existingPath = seenNames.get(bp.name);
      if (existingPath) {
        errors.push({
          path: fullPath,
          errors: [`duplicate blueprint name "${bp.name}" (already defined in ${existingPath})`],
        });
        continue;
      }
      seenNames.set(bp.name, fullPath);
      discovered.push({ blueprint: bp, hash: computeBlueprintHash(bp), path: fullPath });
    }
  }

  return { blueprints: discovered, defaultBlueprintName, errors };
}

export async function selectBlueprint(
  repoRoot: string,
  options: { name?: string; skill?: BlueprintSkill } = {},
): Promise<BlueprintLoadResult> {
  if (options.name) {
    const directPath = isAbsolute(options.name) ? options.name : resolve(repoRoot, options.name);
    if (detectBlueprintFormat(directPath) !== null && existsSync(directPath)) {
      return loadBlueprintFile(directPath);
    }
  }

  const discovery = await discoverBlueprints(repoRoot);
  if (discovery.errors.length > 0) {
    const formatted = discovery.errors.flatMap((item) =>
      item.errors.map((msg) => `${item.path}: ${msg}`),
    );
    return { ok: false, errors: formatted };
  }

  if (options.name) {
    const match = discovery.blueprints.find((item) => item.blueprint.name === options.name);
    if (!match) {
      const available = discovery.blueprints.map((item) => item.blueprint.name);
      const hint = available.length > 0 ? `available: ${available.join(", ")}` : "none discovered";
      return {
        ok: false,
        errors: [`blueprint "${options.name}" not found (${hint})`],
      };
    }
    return { ok: true, blueprint: match.blueprint, hash: match.hash, path: match.path };
  }

  const candidates = options.skill
    ? discovery.blueprints.filter(
        (item) =>
          !item.blueprint.skills || item.blueprint.skills.includes(options.skill as BlueprintSkill),
      )
    : discovery.blueprints;

  if (candidates.length === 0) {
    return {
      ok: false,
      errors: [
        options.skill
          ? `no blueprint found for skill "${options.skill}"`
          : "no blueprints found in repository",
      ],
    };
  }

  if (candidates.length === 1) {
    const only = candidates[0];
    if (only) {
      return { ok: true, blueprint: only.blueprint, hash: only.hash, path: only.path };
    }
  }

  if (discovery.defaultBlueprintName) {
    const def = candidates.find((item) => item.blueprint.name === discovery.defaultBlueprintName);
    if (def) {
      return { ok: true, blueprint: def.blueprint, hash: def.hash, path: def.path };
    }
  }

  return {
    ok: false,
    errors: [
      `multiple blueprints match (${candidates.map((item) => item.blueprint.name).join(", ")}); specify --blueprint <name>`,
    ],
  };
}

export function effectiveMaxRetries(blueprint: Blueprint, stage: BlueprintStage): number {
  if (stage.kind === "approve") return 0;
  return stage.maxRetries ?? blueprint.defaults?.maxRetries ?? 0;
}

export function effectiveMaxAttempts(blueprint: Blueprint, stage: BlueprintStage): number {
  return effectiveMaxRetries(blueprint, stage) + 1;
}

export function isStageSatisfied(stage: BlueprintStage, state: StageState): boolean {
  if (stage.kind === "approve") return state.status === "approved";
  return state.status === "completed";
}

export function computeApprovalToken(
  runId: string,
  stageId: string,
  blueprintHash: string,
  requestedAt: string,
): string {
  return sha256(`${runId}:${stageId}:${blueprintHash}:${requestedAt}`).slice(0, 16);
}

export function assertNoBypassFlags(argv: readonly string[]): string | null {
  for (const arg of argv) {
    const normalized = arg.split("=")[0]?.toLowerCase() ?? "";
    if (FORBIDDEN_BYPASS_FLAGS.has(normalized)) {
      return `refused forbidden bypass flag "${arg}": workflow blueprint gates and human approvals cannot be skipped`;
    }
  }
  return null;
}

function deriveLifecycle(
  blueprint: Blueprint,
  stages: Readonly<Record<string, StageState>>,
  now: string,
): RunLifecycle {
  for (const stage of blueprint.stages) {
    const st = stages[stage.id];
    if (!st) continue;
    if (st.status === "exhausted") {
      return {
        phase: "blocked",
        stageId: stage.id,
        reason: `retry cap exhausted (${st.attempts}/${st.maxAttempts}): ${st.error}`,
      };
    }
    if (st.status === "rejected") {
      const detail = st.approval.reason ? `: ${st.approval.reason}` : "";
      return {
        phase: "blocked",
        stageId: stage.id,
        reason: `rejected by ${st.approval.approver}${detail}`,
      };
    }
  }

  for (const stage of blueprint.stages) {
    const st = stages[stage.id];
    if (st?.status === "awaiting_approval") {
      return {
        phase: "awaiting_approval",
        gateStageId: stage.id,
        prompt: st.prompt,
        approvalToken: st.approvalToken,
      };
    }
  }

  const runningIds = blueprint.stages
    .filter((stage) => stages[stage.id]?.status === "running")
    .map((stage) => stage.id);
  if (runningIds.length > 0) {
    return { phase: "in_progress", activeStageIds: runningIds };
  }

  const allDone = blueprint.stages.every((stage) => {
    const st = stages[stage.id];
    return st !== undefined && isStageSatisfied(stage, st);
  });
  if (allDone) {
    return { phase: "completed", completedAt: now };
  }

  return { phase: "idle" };
}

function validateStateAlignment(
  blueprint: Blueprint,
  state: BlueprintRunState,
): { ok: true } | { ok: false; code: TransitionErrorCode; message: string } {
  const expectedHash = computeBlueprintHash(blueprint);
  if (state.blueprintHash !== expectedHash) {
    return {
      ok: false,
      code: "BLUEPRINT_DRIFT",
      message: `blueprint "${blueprint.name}" changed after run "${state.runId}" started (expected hash ${state.blueprintHash.slice(0, 12)}, got ${expectedHash.slice(0, 12)})`,
    };
  }
  const expectedIds = new Set(blueprint.stages.map((s) => s.id));
  for (const id of expectedIds) {
    if (!state.stages[id]) {
      return {
        ok: false,
        code: "STATE_MISMATCH",
        message: `run state "${state.runId}" is missing stage "${id}"`,
      };
    }
  }
  for (const id of Object.keys(state.stages)) {
    if (!expectedIds.has(id)) {
      return {
        ok: false,
        code: "STATE_MISMATCH",
        message: `run state "${state.runId}" contains unknown stage "${id}"`,
      };
    }
  }
  return { ok: true };
}

export function createBlueprintRun(
  blueprint: Blueprint,
  options: { runId?: string; blueprintPath?: string; now?: string } = {},
): BlueprintRunState {
  const now = options.now ?? new Date().toISOString();
  const hash = computeBlueprintHash(blueprint);
  const runId =
    options.runId ??
    `${blueprint.name}-${sha256(`${blueprint.name}:${hash}:${now}:${process.pid}`).slice(0, 10)}`;
  const stages: Record<string, StageState> = {};
  for (const stage of blueprint.stages) {
    stages[stage.id] = { status: "pending" };
  }
  return {
    version: BLUEPRINT_SCHEMA_VERSION,
    runId,
    blueprintName: blueprint.name,
    ...(options.blueprintPath ? { blueprintPath: options.blueprintPath } : {}),
    blueprintHash: hash,
    createdAt: now,
    updatedAt: now,
    lifecycle: { phase: "idle" },
    stages,
    history: [],
  };
}

export function evaluateBlueprintRun(
  blueprint: Blueprint,
  state: BlueprintRunState,
): EvaluationResult {
  const aligned = validateStateAlignment(blueprint, state);
  if (!aligned.ok) return aligned;

  const lifecycle = deriveLifecycle(blueprint, state.stages, state.updatedAt);

  if (lifecycle.phase === "blocked") {
    return {
      ok: true,
      lifecycle,
      next: { kind: "blocked", stageId: lifecycle.stageId, reason: lifecycle.reason },
    };
  }

  if (lifecycle.phase === "awaiting_approval") {
    const gate = state.stages[lifecycle.gateStageId];
    if (gate?.status === "awaiting_approval") {
      return {
        ok: true,
        lifecycle,
        next: {
          kind: "await_approval",
          stageId: lifecycle.gateStageId,
          prompt: gate.prompt,
          approvalToken: gate.approvalToken,
          approvers: gate.approvers,
          requireReason: gate.requireReason,
        },
      };
    }
  }

  if (lifecycle.phase === "in_progress") {
    return {
      ok: true,
      lifecycle,
      next: { kind: "in_progress", stageIds: lifecycle.activeStageIds },
    };
  }

  if (lifecycle.phase === "completed") {
    return { ok: true, lifecycle, next: { kind: "completed" } };
  }

  for (const stage of blueprint.stages) {
    const st = state.stages[stage.id];
    if (st?.status === "retry_waiting") {
      return {
        ok: true,
        lifecycle,
        next: {
          kind: "retry_stage",
          stageId: stage.id,
          attempt: st.attempts + 1,
          maxAttempts: st.maxAttempts,
        },
      };
    }
  }

  const stageById = new Map(blueprint.stages.map((stage) => [stage.id, stage]));
  const deps = resolveStageDependencies(blueprint.stages);
  const readyIds: string[] = [];
  for (const stage of blueprint.stages) {
    const st = state.stages[stage.id];
    if (st?.status !== "pending") continue;
    const reqs = deps.get(stage.id) ?? [];
    const allMet = reqs.every((depId) => {
      const depStage = stageById.get(depId);
      const depState = state.stages[depId];
      return (
        depStage !== undefined && depState !== undefined && isStageSatisfied(depStage, depState)
      );
    });
    if (allMet) readyIds.push(stage.id);
  }

  if (readyIds.length === 0) {
    return {
      ok: false,
      code: "STATE_MISMATCH",
      message: "no runnable stages remain even though the blueprint is not complete",
    };
  }

  return { ok: true, lifecycle, next: { kind: "run_stage", stageIds: readyIds } };
}

function withStageUpdate(
  blueprint: Blueprint,
  state: BlueprintRunState,
  stageId: string,
  nextStageState: StageState,
  eventName: string,
  now: string,
  detail?: string,
): BlueprintRunState {
  const prevStatus = state.stages[stageId]?.status ?? "unknown";
  const nextStages: Record<string, StageState> = {
    ...state.stages,
    [stageId]: nextStageState,
  };
  const record: TransitionRecord = {
    at: now,
    stageId,
    from: prevStatus,
    to: nextStageState.status,
    event: eventName,
    ...(detail ? { detail } : {}),
  };
  return {
    ...state,
    updatedAt: now,
    lifecycle: deriveLifecycle(blueprint, nextStages, now),
    stages: nextStages,
    history: [...state.history, record],
  };
}

export function transitionBlueprintRun(
  blueprint: Blueprint,
  state: BlueprintRunState,
  event: BlueprintEvent,
  now: string = new Date().toISOString(),
): TransitionResult {
  const aligned = validateStateAlignment(blueprint, state);
  if (!aligned.ok) return aligned;

  const stage = blueprint.stages.find((item) => item.id === event.stageId);
  if (!stage) {
    return {
      ok: false,
      code: "UNKNOWN_STAGE",
      message: `unknown stage "${event.stageId}" in blueprint "${blueprint.name}"`,
    };
  }

  const current = state.stages[stage.id];
  if (!current) {
    return {
      ok: false,
      code: "STATE_MISMATCH",
      message: `missing state entry for stage "${stage.id}"`,
    };
  }

  // Structural non-bypassability checked before lifecycle short-circuits so
  // attempted skips always produce the explicit non-bypassable error code.
  if (event.type === "skip_stage") {
    if (stage.kind === "approve") {
      return {
        ok: false,
        code: "APPROVAL_GATE_NON_BYPASSABLE",
        message: `human approval gate "${stage.id}" cannot be skipped or bypassed`,
      };
    }
    return {
      ok: false,
      code: "GATE_NON_BYPASSABLE",
      message: `stage "${stage.id}" (${stage.kind}) is required by blueprint "${blueprint.name}" and cannot be skipped`,
    };
  }

  const currentLifecycle = deriveLifecycle(blueprint, state.stages, state.updatedAt);
  if (currentLifecycle.phase === "blocked") {
    return {
      ok: false,
      code: "RUN_BLOCKED",
      message: `run "${state.runId}" is blocked at stage "${currentLifecycle.stageId}": ${currentLifecycle.reason}`,
    };
  }
  if (currentLifecycle.phase === "completed") {
    return {
      ok: false,
      code: "RUN_COMPLETED",
      message: `run "${state.runId}" is already completed`,
    };
  }

  switch (event.type) {
    case "start_stage": {
      if (currentLifecycle.phase === "awaiting_approval") {
        return {
          ok: false,
          code: "APPROVAL_GATE_NON_BYPASSABLE",
          message: `cannot start stage "${stage.id}" while human approval gate "${currentLifecycle.gateStageId}" is awaiting approval`,
        };
      }

      const stageById = new Map(blueprint.stages.map((item) => [item.id, item]));
      const deps = resolveStageDependencies(blueprint.stages).get(stage.id) ?? [];
      const unmet = deps.filter((depId) => {
        const depStage = stageById.get(depId);
        const depState = state.stages[depId];
        return !depStage || !depState || !isStageSatisfied(depStage, depState);
      });
      if (unmet.length > 0) {
        const summary = unmet
          .map((id) => `${id} (${state.stages[id]?.status ?? "missing"})`)
          .join(", ");
        return {
          ok: false,
          code: "PRECONDITION_UNMET",
          message: `stage "${stage.id}" cannot start until prerequisites are satisfied: ${summary}`,
        };
      }

      if (stage.kind === "approve") {
        if (current.status !== "pending") {
          return {
            ok: false,
            code: "INVALID_TRANSITION",
            message: `approval gate "${stage.id}" cannot start from status "${current.status}"`,
          };
        }
        const token = computeApprovalToken(state.runId, stage.id, state.blueprintHash, now);
        const nextStage: StageState = {
          status: "awaiting_approval",
          requestedAt: now,
          prompt: stage.prompt,
          approvers: stage.approvers ?? [],
          requireReason: stage.requireReason ?? false,
          approvalToken: token,
        };
        return {
          ok: true,
          state: withStageUpdate(
            blueprint,
            state,
            stage.id,
            nextStage,
            "start_stage",
            now,
            `awaiting human approval (token ${token})`,
          ),
        };
      }

      const maxAttempts = effectiveMaxAttempts(blueprint, stage);
      if (current.status === "pending") {
        const nextStage: StageState = {
          status: "running",
          attempt: 1,
          startedAt: now,
        };
        return {
          ok: true,
          state: withStageUpdate(
            blueprint,
            state,
            stage.id,
            nextStage,
            "start_stage",
            now,
            `attempt 1/${maxAttempts}`,
          ),
        };
      }
      if (current.status === "retry_waiting") {
        if (current.attempts >= maxAttempts) {
          return {
            ok: false,
            code: "RETRY_CAP_EXCEEDED",
            message: `stage "${stage.id}" reached its retry cap (${current.attempts}/${maxAttempts} attempts)`,
          };
        }
        const nextAttempt = current.attempts + 1;
        const nextStage: StageState = {
          status: "running",
          attempt: nextAttempt,
          startedAt: now,
        };
        return {
          ok: true,
          state: withStageUpdate(
            blueprint,
            state,
            stage.id,
            nextStage,
            "start_stage",
            now,
            `retry attempt ${nextAttempt}/${maxAttempts}`,
          ),
        };
      }
      if (current.status === "exhausted") {
        return {
          ok: false,
          code: "RETRY_CAP_EXCEEDED",
          message: `stage "${stage.id}" exhausted its retry cap (${current.attempts}/${current.maxAttempts} attempts)`,
        };
      }
      return {
        ok: false,
        code: "INVALID_TRANSITION",
        message: `stage "${stage.id}" cannot start from status "${current.status}"`,
      };
    }

    case "complete_stage": {
      if (stage.kind === "approve") {
        return {
          ok: false,
          code: "APPROVAL_GATE_NON_BYPASSABLE",
          message: `human approval gate "${stage.id}" cannot be completed directly; record an explicit human decision`,
        };
      }
      if (current.status !== "running") {
        return {
          ok: false,
          code: "INVALID_TRANSITION",
          message: `stage "${stage.id}" must be "running" to complete (currently "${current.status}")`,
        };
      }

      const results = event.checkResults ? [...event.checkResults] : [];
      const requiredChecks = stage.checks ?? [];
      if (requiredChecks.length > 0) {
        const resultById = new Map(results.map((r) => [r.id, r]));
        const missing = requiredChecks
          .filter((check) => !resultById.has(check.id))
          .map((check) => check.id);
        if (missing.length > 0) {
          return {
            ok: false,
            code: "CHECKS_INCOMPLETE",
            message: `stage "${stage.id}" cannot complete without passing required checks: ${missing.join(", ")}`,
          };
        }
        const failed = requiredChecks
          .map((check) => resultById.get(check.id))
          .filter(
            (res): res is CheckRunResult =>
              res !== undefined && (res.exitCode !== 0 || res.timedOut),
          );
        if (failed.length > 0) {
          const summary = failed
            .map((res) => `${res.id} (exit ${res.exitCode}${res.timedOut ? ", timed out" : ""})`)
            .join(", ");
          return {
            ok: false,
            code: "CHECK_FAILED",
            message: `stage "${stage.id}" cannot complete because required checks failed: ${summary}`,
          };
        }
      }

      if (event.revision !== undefined && !GitRevisionSchema.safeParse(event.revision).success) {
        const unmet: UnmetEvidenceRequirement[] = [
          {
            requirementId: stage.id,
            code: "revision_mismatch",
            detail: `invalid git revision "${event.revision}" for stage "${stage.id}"`,
            actualRevision: event.revision,
          },
        ];
        return {
          ok: false,
          code: "REVISION_MISMATCH",
          message: `stage "${stage.id}" cannot complete with invalid revision: ${formatUnmetRequirements(unmet)}`,
          unmetRequirements: unmet,
        };
      }

      const checkRevisionMismatches = findCheckRevisionMismatches(
        results,
        event.evidenceManifest?.revision ?? event.revision,
      );
      if (checkRevisionMismatches.length > 0) {
        return {
          ok: false,
          code: "REVISION_MISMATCH",
          message: `stage "${stage.id}" cannot complete with checks from another revision: ${formatUnmetRequirements(checkRevisionMismatches)}`,
          unmetRequirements: checkRevisionMismatches,
        };
      }

      const checkableOutputs = getCheckableRequiredOutputs(stage);
      if (checkableOutputs.length > 0) {
        if (event.revision === undefined) {
          const unmet: UnmetEvidenceRequirement[] = checkableOutputs.map((req) => ({
            requirementId: req.id,
            gate: req.gate,
            code: "revision_mismatch",
            detail: `stage "${stage.id}" requires active git revision binding for required output "${req.id}"`,
          }));
          return {
            ok: false,
            code: "REVISION_MISMATCH",
            message: `stage "${stage.id}" cannot complete without active revision binding: ${formatUnmetRequirements(unmet)}`,
            unmetRequirements: unmet,
          };
        }
        if (!event.evidenceManifest) {
          const unmet: UnmetEvidenceRequirement[] = checkableOutputs.map((req) => ({
            requirementId: req.id,
            gate: req.gate,
            code: "missing",
            detail: `missing verified proof receipt for required output "${req.id}" (gate "${req.gate}")`,
            ...(req.path ? { path: req.path } : {}),
          }));
          return {
            ok: false,
            code: "EVIDENCE_UNMET",
            message: `stage "${stage.id}" cannot complete without verified requiredOutputs: ${formatUnmetRequirements(unmet)}`,
            unmetRequirements: unmet,
          };
        }
        const replayed = replayStageEvidence(event.evidenceManifest, {
          blueprintHash: state.blueprintHash,
          runId: state.runId,
          stage,
          expectedAttempt: current.attempt,
          expectedRevision: event.revision,
          checkExpiryAt: now,
        });
        if (!replayed.ok || replayed.verdict !== "pass") {
          const code = classifyEvidenceErrorCode(replayed.unmetRequirements);
          return {
            ok: false,
            code,
            message: `stage "${stage.id}" evidence verification failed: ${formatUnmetRequirements(replayed.unmetRequirements)}`,
            unmetRequirements: replayed.unmetRequirements,
          };
        }
      } else if (event.evidenceManifest !== undefined) {
        const replayed = replayStageEvidence(event.evidenceManifest, {
          blueprintHash: state.blueprintHash,
          runId: state.runId,
          stage,
          expectedAttempt: current.attempt,
          expectedRevision: event.revision,
          checkExpiryAt: now,
        });
        if (!replayed.ok || replayed.verdict !== "pass") {
          const code = classifyEvidenceErrorCode(replayed.unmetRequirements);
          return {
            ok: false,
            code,
            message: `stage "${stage.id}" evidence manifest is invalid: ${formatUnmetRequirements(replayed.unmetRequirements)}`,
            unmetRequirements: replayed.unmetRequirements,
          };
        }
      }

      const trimmedNote = event.note?.trim();
      const effectiveRevision = event.evidenceManifest?.revision ?? event.revision;
      const nextStage: StageState = {
        status: "completed",
        attempts: current.attempt,
        completedAt: now,
        checkResults: results,
        ...(trimmedNote ? { note: trimmedNote } : {}),
        ...(effectiveRevision ? { revision: effectiveRevision } : {}),
        ...(event.evidenceManifest ? { evidence: event.evidenceManifest } : {}),
      };
      return {
        ok: true,
        state: withStageUpdate(
          blueprint,
          state,
          stage.id,
          nextStage,
          "complete_stage",
          now,
          trimmedNote,
        ),
      };
    }

    case "fail_stage": {
      if (stage.kind === "approve") {
        return {
          ok: false,
          code: "APPROVAL_GATE_NON_BYPASSABLE",
          message: `human approval gate "${stage.id}" cannot fail automatically; record an explicit human rejection`,
        };
      }
      if (current.status !== "running") {
        return {
          ok: false,
          code: "INVALID_TRANSITION",
          message: `stage "${stage.id}" must be "running" to fail (currently "${current.status}")`,
        };
      }
      const errorMsg = event.error.trim() || "stage failed";
      const maxAttempts = effectiveMaxAttempts(blueprint, stage);
      const results = event.checkResults ? [...event.checkResults] : [];
      const exhausted = current.attempt >= maxAttempts;
      const nextStage: StageState = exhausted
        ? {
            status: "exhausted",
            attempts: current.attempt,
            maxAttempts,
            failedAt: now,
            error: errorMsg,
            checkResults: results,
          }
        : {
            status: "retry_waiting",
            attempts: current.attempt,
            maxAttempts,
            failedAt: now,
            error: errorMsg,
            checkResults: results,
          };
      return {
        ok: true,
        state: withStageUpdate(
          blueprint,
          state,
          stage.id,
          nextStage,
          "fail_stage",
          now,
          `attempt ${current.attempt}/${maxAttempts}: ${errorMsg}`,
        ),
      };
    }

    case "record_approval": {
      if (stage.kind !== "approve") {
        return {
          ok: false,
          code: "INVALID_TRANSITION",
          message: `stage "${stage.id}" (${stage.kind}) is not a human approval gate`,
        };
      }
      if (current.status !== "awaiting_approval") {
        return {
          ok: false,
          code: "INVALID_TRANSITION",
          message: `approval gate "${stage.id}" is "${current.status}", not "awaiting_approval"`,
        };
      }
      if (event.source !== undefined && event.source !== "human") {
        return {
          ok: false,
          code: "APPROVAL_SOURCE_INVALID",
          message: `approval gate "${stage.id}" requires source "human" (got "${event.source}")`,
        };
      }
      const approver = event.approver.trim();
      if (!approver || RESERVED_AUTOMATED_APPROVERS.has(approver.toLowerCase())) {
        return {
          ok: false,
          code: "APPROVAL_APPROVER_INVALID",
          message: `approval gate "${stage.id}" requires a real human approver identifier (rejected "${event.approver}")`,
        };
      }
      if (current.approvers.length > 0 && !current.approvers.includes(approver)) {
        return {
          ok: false,
          code: "APPROVAL_APPROVER_UNAUTHORIZED",
          message: `approver "${approver}" is not authorized for gate "${stage.id}" (allowed: ${current.approvers.join(", ")})`,
        };
      }
      if (event.token.trim() !== current.approvalToken) {
        return {
          ok: false,
          code: "APPROVAL_TOKEN_MISMATCH",
          message: `approval token mismatch for gate "${stage.id}"`,
        };
      }
      const reason = event.reason?.trim();
      if (current.requireReason && !reason) {
        return {
          ok: false,
          code: "APPROVAL_REASON_REQUIRED",
          message: `approval gate "${stage.id}" requires a non-empty reason`,
        };
      }

      const approval = {
        decision: event.decision,
        approver,
        token: current.approvalToken,
        decidedAt: now,
        source: "human" as const,
        ...(reason ? { reason } : {}),
      };
      const nextStage: StageState =
        event.decision === "approved"
          ? { status: "approved", approvedAt: now, approval }
          : { status: "rejected", rejectedAt: now, approval };

      return {
        ok: true,
        state: withStageUpdate(
          blueprint,
          state,
          stage.id,
          nextStage,
          "record_approval",
          now,
          `${event.decision} by ${approver}${reason ? `: ${reason}` : ""}`,
        ),
      };
    }
  }
}

function classifyEvidenceErrorCode(
  unmet: readonly UnmetEvidenceRequirement[],
): "REVISION_MISMATCH" | "EVIDENCE_UNMET" {
  return unmet.length > 0 && unmet.every((item) => item.code === "revision_mismatch")
    ? "REVISION_MISMATCH"
    : "EVIDENCE_UNMET";
}

function formatUnmetRequirements(unmet: readonly UnmetEvidenceRequirement[]): string {
  return unmet.map((item) => `${item.requirementId} [${item.code}]: ${item.detail}`).join("; ");
}

function findCheckRevisionMismatches(
  results: readonly CheckRunResult[],
  expectedRevision?: string,
): UnmetEvidenceRequirement[] {
  const mismatches: UnmetEvidenceRequirement[] = [];
  if (expectedRevision !== undefined) {
    for (const res of results) {
      if (res.revision !== undefined && res.revision !== expectedRevision) {
        mismatches.push({
          requirementId: res.id,
          code: "revision_mismatch",
          detail: `check "${res.id}" passed on revision ${res.revision.slice(0, 12)}, not current revision ${expectedRevision.slice(0, 12)}`,
          ...(GitRevisionSchema.safeParse(expectedRevision).success ? { expectedRevision } : {}),
          actualRevision: res.revision,
        });
      }
    }
    return mismatches;
  }

  let firstRevision: string | undefined;
  for (const res of results) {
    if (res.revision === undefined) continue;
    if (firstRevision === undefined) {
      firstRevision = res.revision;
    } else if (res.revision !== firstRevision) {
      mismatches.push({
        requirementId: res.id,
        code: "revision_mismatch",
        detail: `check "${res.id}" ran on revision ${res.revision.slice(0, 12)}, which conflicts with earlier check revision ${firstRevision.slice(0, 12)}`,
        expectedRevision: firstRevision,
        actualRevision: res.revision,
      });
    }
  }
  return mismatches;
}

function tailText(text: string, limit: number = MAX_CAPTURE_CHARS): string {
  if (text.length <= limit) return text;
  return `...[truncated ${text.length - limit} chars]\n${text.slice(text.length - limit)}`;
}

export async function runStageChecks(
  blueprint: Blueprint,
  stage: BlueprintStage,
  options: { cwd?: string; revision?: string } = {},
): Promise<CheckRunResult[]> {
  if (stage.kind === "approve" || !stage.checks || stage.checks.length === 0) {
    return [];
  }
  const baseCwd = resolve(options.cwd ?? process.cwd());
  const defaultTimeout = blueprint.defaults?.timeoutSeconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS;
  const results: CheckRunResult[] = [];
  const stampedRevision =
    options.revision !== undefined && GitRevisionSchema.safeParse(options.revision).success
      ? options.revision
      : undefined;

  for (const check of stage.checks) {
    const checkCwd = check.cwd ? resolve(baseCwd, check.cwd) : baseCwd;
    const timeoutSeconds = check.timeoutSeconds ?? defaultTimeout;
    const argv = isWindows() ? ["cmd", "/c", check.command] : ["sh", "-c", check.command];
    const started = Date.now();
    const proc = Bun.spawn(argv, {
      cwd: checkCwd,
      env: scrubProjectSubprocessEnv(),
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutSeconds * 1000,
      killSignal: "SIGKILL",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const durationMs = Math.max(0, Date.now() - started);
    const timedOut = proc.killed && exitCode !== 0;
    results.push({
      id: check.id,
      command: check.command,
      exitCode,
      durationMs,
      timedOut,
      stdout: tailText(stdout),
      stderr: tailText(stderr),
      ...(stampedRevision ? { revision: stampedRevision } : {}),
    });
  }

  return results;
}

export interface ExecuteStageChecksOptions {
  readonly cwd?: string;
  readonly now?: string;
  readonly evidenceReceipts?: readonly unknown[];
  readonly expectedRevision?: string;
  readonly claimId?: string;
  readonly defaultMaxAgeSeconds?: number;
  readonly artifactMaxAgeDays?: number;
  readonly resolveHead?: (cwd: string) => Promise<string | null>;
  readonly fs?: Partial<EvidenceFsDeps>;
}

export async function executeStageChecks(
  blueprint: Blueprint,
  state: BlueprintRunState,
  stageId: string,
  options: ExecuteStageChecksOptions = {},
): Promise<
  TransitionResult & {
    checkResults?: readonly CheckRunResult[];
    evidenceManifest?: StageEvidenceManifest;
  }
> {
  const stage = blueprint.stages.find((item) => item.id === stageId);
  if (!stage) {
    return {
      ok: false,
      code: "UNKNOWN_STAGE",
      message: `unknown stage "${stageId}" in blueprint "${blueprint.name}"`,
    };
  }
  if (stage.kind === "approve") {
    return {
      ok: false,
      code: "APPROVAL_GATE_NON_BYPASSABLE",
      message: `human approval gate "${stage.id}" has no automated checks and cannot be executed automatically`,
    };
  }
  if (!stage.checks || stage.checks.length === 0) {
    return {
      ok: false,
      code: "CHECKS_INCOMPLETE",
      message: `stage "${stage.id}" defines no checks; use complete_stage after work finishes`,
    };
  }

  const baseCwd = resolve(options.cwd ?? process.cwd());
  const resolveHeadFn = options.resolveHead ?? resolveGitHead;
  const headBefore = await resolveHeadFn(baseCwd);

  if (options.expectedRevision !== undefined) {
    if (!GitRevisionSchema.safeParse(options.expectedRevision).success) {
      const unmet: UnmetEvidenceRequirement[] = [
        {
          requirementId: stage.id,
          code: "revision_mismatch",
          detail: `invalid expectedRevision "${options.expectedRevision}"`,
          actualRevision: options.expectedRevision,
        },
      ];
      return {
        ok: false,
        code: "REVISION_MISMATCH",
        message: `stage "${stage.id}" rejected invalid expectedRevision "${options.expectedRevision}"`,
        unmetRequirements: unmet,
      };
    }
    if (headBefore === null) {
      const unmet: UnmetEvidenceRequirement[] = [
        {
          requirementId: stage.id,
          code: "revision_mismatch",
          detail: `cannot verify expected revision ${options.expectedRevision.slice(0, 12)} because repository HEAD is unavailable`,
          expectedRevision: options.expectedRevision,
        },
      ];
      return {
        ok: false,
        code: "REVISION_MISMATCH",
        message: `stage "${stage.id}" cannot run checks: ${formatUnmetRequirements(unmet)}`,
        unmetRequirements: unmet,
      };
    }
    if (headBefore !== options.expectedRevision) {
      const unmet: UnmetEvidenceRequirement[] = [
        {
          requirementId: stage.id,
          code: "revision_mismatch",
          detail: `working tree HEAD ${headBefore.slice(0, 12)} does not match expected revision ${options.expectedRevision.slice(0, 12)}`,
          expectedRevision: options.expectedRevision,
          actualRevision: headBefore,
        },
      ];
      return {
        ok: false,
        code: "REVISION_MISMATCH",
        message: `stage "${stage.id}" cannot run checks: ${formatUnmetRequirements(unmet)}`,
        unmetRequirements: unmet,
      };
    }
  }

  // Ensure any check using a custom cwd targets the same repository revision.
  if (headBefore !== null) {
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
          ok: false,
          code: "REVISION_MISMATCH",
          message: `stage "${stage.id}" cannot run checks: ${formatUnmetRequirements(unmet)}`,
          unmetRequirements: unmet,
        };
      }
    }
  }

  let working = state;
  const current = working.stages[stageId];
  if (current?.status === "pending" || current?.status === "retry_waiting") {
    const started = transitionBlueprintRun(
      blueprint,
      working,
      { type: "start_stage", stageId },
      options.now,
    );
    if (!started.ok) return started;
    working = started.state;
  } else if (current?.status !== "running") {
    const attempted = transitionBlueprintRun(
      blueprint,
      working,
      { type: "start_stage", stageId },
      options.now,
    );
    if (!attempted.ok) return attempted;
    working = attempted.state;
  }

  const runningStage = working.stages[stageId];
  const activeAttempt = runningStage?.status === "running" ? runningStage.attempt : 1;

  const checkResults = await runStageChecks(blueprint, stage, {
    cwd: options.cwd,
    ...(headBefore ? { revision: headBefore } : {}),
  });
  const headAfter = await resolveHeadFn(baseCwd);
  if (headBefore !== null && headAfter !== headBefore) {
    const unmet: UnmetEvidenceRequirement[] = [
      {
        requirementId: stage.id,
        code: "revision_mismatch",
        detail: `git HEAD changed during stage "${stage.id}" checks from ${headBefore.slice(0, 12)} to ${headAfter ? headAfter.slice(0, 12) : "unavailable"}; shell exit 0 from another revision cannot satisfy completion`,
        ...(headAfter ? { expectedRevision: headAfter } : {}),
        actualRevision: headBefore,
      },
    ];
    return {
      ok: false,
      code: "REVISION_MISMATCH",
      message: `stage "${stage.id}" cannot complete: ${formatUnmetRequirements(unmet)}`,
      unmetRequirements: unmet,
      checkResults,
    };
  }

  const failed = checkResults.filter((res) => res.exitCode !== 0 || res.timedOut);
  if (failed.length === 0) {
    const effectiveRevision = headAfter;
    const checkableOutputs = getCheckableRequiredOutputs(stage);
    if (checkableOutputs.length > 0 || options.evidenceReceipts !== undefined) {
      const verified = await verifyStageEvidence({
        blueprint,
        blueprintHash: working.blueprintHash,
        runId: working.runId,
        stage,
        attempt: activeAttempt,
        claimId: options.claimId,
        projectRoot: baseCwd,
        expectedRevision: effectiveRevision,
        receipts: options.evidenceReceipts ?? [],
        checkResults,
        now: options.now,
        defaultMaxAgeSeconds: options.defaultMaxAgeSeconds,
        artifactMaxAgeDays: options.artifactMaxAgeDays,
        fs: options.fs,
      });
      if (!verified.ok) {
        const code = classifyEvidenceErrorCode(verified.unmetRequirements);
        return {
          ok: false,
          code,
          message: `stage "${stage.id}" evidence verification failed: ${formatUnmetRequirements(verified.unmetRequirements)}`,
          unmetRequirements: verified.unmetRequirements,
          evidenceManifest: verified.manifest,
          checkResults,
        };
      }
      const headAfterEvidence = await resolveHeadFn(baseCwd);
      if (effectiveRevision !== null && headAfterEvidence !== effectiveRevision) {
        const unmet: UnmetEvidenceRequirement[] = [
          {
            requirementId: stage.id,
            code: "revision_mismatch",
            detail: `git HEAD changed during stage "${stage.id}" evidence verification from ${effectiveRevision.slice(0, 12)} to ${headAfterEvidence ? headAfterEvidence.slice(0, 12) : "unavailable"}`,
            ...(headAfterEvidence ? { expectedRevision: headAfterEvidence } : {}),
            actualRevision: effectiveRevision,
          },
        ];
        return {
          ok: false,
          code: "REVISION_MISMATCH",
          message: `stage "${stage.id}" cannot complete: ${formatUnmetRequirements(unmet)}`,
          unmetRequirements: unmet,
          evidenceManifest: verified.manifest,
          checkResults,
        };
      }
      const completed = transitionBlueprintRun(
        blueprint,
        working,
        {
          type: "complete_stage",
          stageId,
          checkResults,
          revision: verified.manifest.revision ?? undefined,
          evidenceManifest: verified.manifest,
        },
        options.now,
      );
      return { ...completed, checkResults, evidenceManifest: verified.manifest };
    }

    const completed = transitionBlueprintRun(
      blueprint,
      working,
      {
        type: "complete_stage",
        stageId,
        checkResults,
        ...(effectiveRevision ? { revision: effectiveRevision } : {}),
      },
      options.now,
    );
    return { ...completed, checkResults };
  }

  const errorSummary = failed
    .map((res) => `${res.id} exited ${res.exitCode}${res.timedOut ? " (timeout)" : ""}`)
    .join("; ");
  const failedResult = transitionBlueprintRun(
    blueprint,
    working,
    { type: "fail_stage", stageId, error: errorSummary, checkResults },
    options.now,
  );
  return { ...failedResult, checkResults };
}

export async function loadRunState(
  statePath: string,
): Promise<
  | { readonly ok: true; readonly state: BlueprintRunState }
  | { readonly ok: false; readonly errors: readonly string[] }
> {
  const abs = resolve(statePath);
  let raw: unknown;
  try {
    raw = await readJsonOrNull(abs);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, errors: [message] };
  }
  if (raw === null) {
    return { ok: false, errors: [`run state file not found: ${abs}`] };
  }
  const parsed = BlueprintRunStateSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, errors: formatZodIssues(parsed.error) };
  }
  return { ok: true, state: parsed.data };
}

export async function saveRunState(statePath: string, state: BlueprintRunState): Promise<void> {
  const abs = resolve(statePath);
  await mkdir(dirname(abs), { recursive: true });
  await atomicWriteJson(abs, state);
}
