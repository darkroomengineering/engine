import { KEBAB_CASE_RE } from "../lib/frontmatter.ts";
import { z } from "../lib/schema.ts";
import { FailureSignatureSchema } from "./failure-packet.ts";
import { ArtifactKindSchema, IsoTimestampSchema, ProofVerdictSchema } from "./run-ledger.ts";

// Declarative workflow blueprint schema.
//
// Blueprints live in Git (`.engine/blueprints/<name>.{json,yaml,yml}` or
// `engine.blueprints.{json,yaml,yml}`) and enforce deterministic outer
// orchestration: ordered/DAG stages, hard verification checks, bounded retry
// caps, and non-bypassable human approval gates.

export const BLUEPRINT_SCHEMA_VERSION = 1 as const;

export const BlueprintSkill = z.enum(["build", "land", "fleet", "orchestrate"]);
export type BlueprintSkill = z.infer<typeof BlueprintSkill>;

export const BlueprintStageKind = z.enum([
  "plan",
  "implement",
  "verify",
  "review",
  "approve",
  "land",
]);
export type BlueprintStageKind = z.infer<typeof BlueprintStageKind>;

export const BlueprintStageRole = z.enum(["read-only", "writer"]);
export type BlueprintStageRole = z.infer<typeof BlueprintStageRole>;

// Portable repository-relative scope path pattern (shared with emitted JSON Schema):
// rejects empty/whitespace-only, NUL/newlines, leading / or \, Windows drive prefixes,
// and any exact `..` parent traversal segment.
const SCOPE_FIRST_SEG =
  "(?:[^A-Za-z.\\r\\n\\0/\\\\\\s][^\\r\\n\\0/\\\\]*|[A-Za-z](?:[^:\\r\\n\\0/\\\\][^\\r\\n\\0/\\\\]*)?|\\.[^.\\r\\n\\0/\\\\][^\\r\\n\\0/\\\\]*|\\.\\.[^\\r\\n\\0/\\\\]+|\\.)";
const SCOPE_NEXT_SEG =
  "(?:[^.\\r\\n\\0/\\\\][^\\r\\n\\0/\\\\]*|\\.[^.\\r\\n\\0/\\\\][^\\r\\n\\0/\\\\]*|\\.\\.[^\\r\\n\\0/\\\\]+|\\.)";
export const DECLARED_SCOPE_PATH_RE = new RegExp(
  `^${SCOPE_FIRST_SEG}(?:[/\\\\]+${SCOPE_NEXT_SEG})*[/\\\\]*$`,
);

export const DeclaredScopePathSchema = z
  .string()
  .trim()
  .min(1)
  .regex(
    DECLARED_SCOPE_PATH_RE,
    "scope path must be a normalized repository-relative path without parent (..) traversal",
  );

/**
 * Validate a static repository-relative scope path declared in a blueprint file.
 * Returns null when valid, or an error message describing why it is invalid.
 */
export function validateDeclaredScopePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "scope path must not be empty";
  if (trimmed.includes("\0")) return "scope path must not contain NUL bytes";
  const posix = trimmed.replaceAll("\\", "/");
  if (posix.startsWith("/") || /^[A-Za-z]:/.test(posix)) {
    return `scope path "${raw}" must be repository-relative`;
  }
  const segments = posix.split("/");
  for (const segment of segments) {
    if (segment === "..") {
      return `scope path "${raw}" must not contain parent traversal (..)`;
    }
  }
  if (!DECLARED_SCOPE_PATH_RE.test(trimmed)) {
    return `scope path "${raw}" must be a single-line repository-relative path`;
  }
  return null;
}

export const StageIdSchema = z
  .string()
  .min(1)
  .regex(KEBAB_CASE_RE, "id must be kebab-case (a-z, 0-9, single hyphens)");

const NonEmptyLine = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\r\n]+$/, "must be a single non-empty line");

const NonEmptyText = z.string().trim().min(1);

export const GitRevisionSchema = z
  .string()
  .regex(
    /^[0-9a-f]{40}([0-9a-f]{24})?$/,
    "must be a 40- or 64-character lowercase hex git commit SHA",
  );
export type GitRevision = z.infer<typeof GitRevisionSchema>;

export const Sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "must be a 64-character lowercase hex SHA-256 digest");
export type Sha256Hex = z.infer<typeof Sha256HexSchema>;

export const RequiredProofReceiptOutputSchema = z.strictObject({
  id: StageIdSchema,
  kind: z.literal("proof_receipt"),
  gate: NonEmptyLine,
  artifactKind: ArtifactKindSchema.optional(),
  path: NonEmptyLine.optional(),
  maxAgeSeconds: z.number().int().min(1).max(31_536_000).optional(),
  description: NonEmptyText.optional(),
});
export type RequiredProofReceiptOutput = z.infer<typeof RequiredProofReceiptOutputSchema>;

export const RequiredOutputSchema = z.union([NonEmptyLine, RequiredProofReceiptOutputSchema]);
export type RequiredOutput = z.infer<typeof RequiredOutputSchema>;

export const EvidenceFailureCodeSchema = z.enum([
  "missing",
  "changed",
  "revision_mismatch",
  "attempt_mismatch",
  "expired",
  "outside_project",
  "inaccessible",
  "invalid_receipt",
]);
export type EvidenceFailureCode = z.infer<typeof EvidenceFailureCodeSchema>;

export const EvidenceArtifactRefSchema = z.strictObject({
  kind: ArtifactKindSchema,
  path: NonEmptyLine,
  sha256: Sha256HexSchema,
  sizeBytes: z.number().int().min(0).optional(),
});
export type EvidenceArtifactRef = z.infer<typeof EvidenceArtifactRefSchema>;

export const StageEvidenceReceiptSchema = z.strictObject({
  schemaVersion: z.literal(1).default(1),
  requirementId: StageIdSchema.optional(),
  runId: NonEmptyLine,
  stageId: StageIdSchema,
  attempt: z.number().int().min(1),
  claimId: NonEmptyLine.optional(),
  revision: GitRevisionSchema,
  gate: NonEmptyLine,
  verdict: ProofVerdictSchema,
  command: NonEmptyText.optional(),
  detail: z.string().optional(),
  recordedAt: IsoTimestampSchema,
  expiresAt: IsoTimestampSchema.optional(),
  artifacts: z.array(EvidenceArtifactRefSchema).min(1),
  receiptDigest: Sha256HexSchema.optional(),
});
export type StageEvidenceReceipt = z.infer<typeof StageEvidenceReceiptSchema>;
export type StageEvidenceReceiptInput = z.input<typeof StageEvidenceReceiptSchema>;

export const UnmetEvidenceRequirementSchema = z.strictObject({
  requirementId: NonEmptyLine,
  gate: NonEmptyLine.optional(),
  code: EvidenceFailureCodeSchema,
  detail: NonEmptyText,
  path: NonEmptyLine.optional(),
  expectedRevision: GitRevisionSchema.optional(),
  actualRevision: NonEmptyLine.optional(),
  expectedAttempt: z.number().int().min(1).optional(),
  actualAttempt: z.number().int().min(1).optional(),
});
export type UnmetEvidenceRequirement = z.infer<typeof UnmetEvidenceRequirementSchema>;

export const EvidenceObservationSchema = z.strictObject({
  requirementId: StageIdSchema,
  gate: NonEmptyLine,
  path: NonEmptyLine,
  contained: z.boolean(),
  expectedSha256: Sha256HexSchema,
  observedSha256: Sha256HexSchema.optional(),
  observedSizeBytes: z.number().int().min(0).optional(),
  status: z.enum(["verified", "missing", "changed", "outside_project", "inaccessible"]),
});
export type EvidenceObservation = z.infer<typeof EvidenceObservationSchema>;

export const StageEvidenceManifestSchema = z.strictObject({
  version: z.literal(1),
  runId: NonEmptyLine,
  blueprintHash: NonEmptyLine,
  stageId: StageIdSchema,
  attempt: z.number().int().min(1),
  claimId: NonEmptyLine.optional(),
  revision: GitRevisionSchema.nullable(),
  evaluatedAt: IsoTimestampSchema,
  requirements: z.array(RequiredProofReceiptOutputSchema),
  receipts: z.array(StageEvidenceReceiptSchema),
  observations: z.array(EvidenceObservationSchema),
  verdict: z.enum(["pass", "fail"]),
  unmetRequirements: z.array(UnmetEvidenceRequirementSchema),
  replayDigest: Sha256HexSchema,
});
export type StageEvidenceManifest = z.infer<typeof StageEvidenceManifestSchema>;

function isUnsafeBlueprintOutputPath(value: string): boolean {
  if (value.length === 0 || value.includes("\0")) return true;
  if (value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(value)) {
    return true;
  }
  return value.split(/[\\/]/).some((segment) => segment === "..");
}

export const BlueprintCheckSchema = z.strictObject({
  id: StageIdSchema,
  command: NonEmptyText,
  timeoutSeconds: z.number().int().min(1).max(7200).optional(),
  cwd: NonEmptyLine.optional(),
  requireRedOnBase: z.boolean().optional(),
});
export type BlueprintCheck = z.infer<typeof BlueprintCheckSchema>;

const BaseStageFields = {
  id: StageIdSchema,
  title: NonEmptyLine.optional(),
  description: NonEmptyText.optional(),
  needs: z.array(StageIdSchema).optional(),
};

const WorkStageBaseFields = {
  ...BaseStageFields,
  maxRetries: z.number().int().min(0).max(20).optional(),
  sameFailureLimit: z.number().int().min(1).max(20).optional(),
  skill: NonEmptyLine.optional(),
  requiredOutputs: z.array(RequiredOutputSchema).min(1).optional(),
  role: BlueprintStageRole.optional(),
  paths: z.array(DeclaredScopePathSchema).min(1).optional(),
};

// `verify` stages are hard verification gates and MUST declare at least one
// check command so a verify gate cannot pass vacuously.
export const VerifyStageSchema = z.strictObject({
  ...WorkStageBaseFields,
  kind: z.literal("verify"),
  checks: z.array(BlueprintCheckSchema).min(1),
});
export type VerifyStage = z.infer<typeof VerifyStageSchema>;

// `approve` stages are mandatory human-in-the-loop gate nodes. Strict object
// shape structurally forbids bypass/auto-approve/skip flags.
export const ApproveStageSchema = z.strictObject({
  ...BaseStageFields,
  kind: z.literal("approve"),
  prompt: NonEmptyText,
  approvers: z.array(NonEmptyLine).min(1).optional(),
  requireReason: z.boolean().optional(),
});
export type ApproveStage = z.infer<typeof ApproveStageSchema>;

export const WorkStageSchema = z.strictObject({
  ...WorkStageBaseFields,
  kind: z.enum(["plan", "implement", "review", "land"]),
  checks: z.array(BlueprintCheckSchema).min(1).optional(),
});
export type WorkStage = z.infer<typeof WorkStageSchema>;

export const BlueprintStageSchema = z.union([
  WorkStageSchema,
  VerifyStageSchema,
  ApproveStageSchema,
]);
export type BlueprintStage = z.infer<typeof BlueprintStageSchema>;

export const BlueprintDefaultsSchema = z.strictObject({
  maxRetries: z.number().int().min(0).max(20).optional(),
  timeoutSeconds: z.number().int().min(1).max(7200).optional(),
  sameFailureLimit: z.number().int().min(1).max(20).optional(),
});
export type BlueprintDefaults = z.infer<typeof BlueprintDefaultsSchema>;

/**
 * Resolve each stage's effective prerequisites.
 * - If a stage declares `needs` (even `[]`), those exact stage IDs are used.
 * - If a stage omits `needs`, it defaults to the preceding stage in array order
 *   (and `[]` for the first stage), so linear pipelines do not need boilerplate.
 */
export function resolveStageDependencies(
  stages: readonly Pick<BlueprintStage, "id" | "needs">[],
): Map<string, readonly string[]> {
  const deps = new Map<string, readonly string[]>();
  for (let i = 0; i < stages.length; i++) {
    const stage = stages[i];
    if (!stage) continue;
    if (stage.needs !== undefined) {
      deps.set(stage.id, [...stage.needs]);
    } else if (i === 0) {
      deps.set(stage.id, []);
    } else {
      const prev = stages[i - 1];
      deps.set(stage.id, prev ? [prev.id] : []);
    }
  }
  return deps;
}

/** Detect the first cycle in a stage dependency graph, returning the cycle path or null. */
export function findDependencyCycle(
  stages: readonly Pick<BlueprintStage, "id" | "needs">[],
): string[] | null {
  const deps = resolveStageDependencies(stages);
  const state = new Map<string, "visiting" | "visited">();
  const stack: string[] = [];

  function dfs(id: string): string[] | null {
    state.set(id, "visiting");
    stack.push(id);
    for (const dep of deps.get(id) ?? []) {
      if (!deps.has(dep)) continue;
      const depState = state.get(dep);
      if (depState === "visiting") {
        const start = stack.indexOf(dep);
        return [...stack.slice(start), dep];
      }
      if (depState === undefined) {
        const cycle = dfs(dep);
        if (cycle) return cycle;
      }
    }
    stack.pop();
    state.set(id, "visited");
    return null;
  }

  for (const stage of stages) {
    if (state.get(stage.id) === undefined) {
      const cycle = dfs(stage.id);
      if (cycle) return cycle;
    }
  }
  return null;
}

const BlueprintBaseSchema = z.strictObject({
  $schema: z.string().min(1).optional(),
  version: z.literal(BLUEPRINT_SCHEMA_VERSION),
  name: StageIdSchema,
  description: NonEmptyText,
  skills: z.array(BlueprintSkill).min(1).optional(),
  defaults: BlueprintDefaultsSchema.optional(),
  stages: z.array(BlueprintStageSchema).min(1),
});

export const BlueprintSchema = BlueprintBaseSchema.superRefine((bp, ctx) => {
  const seenStageIds = new Map<string, number>();

  for (let i = 0; i < bp.stages.length; i++) {
    const stage = bp.stages[i];
    if (!stage) continue;

    const firstIndex = seenStageIds.get(stage.id);
    if (firstIndex !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["stages", i, "id"],
        message: `duplicate stage id "${stage.id}" (first declared at stages[${firstIndex}])`,
      });
    } else {
      seenStageIds.set(stage.id, i);
    }

    if ("paths" in stage && stage.paths) {
      for (let p = 0; p < stage.paths.length; p++) {
        const entry = stage.paths[p];
        if (entry === undefined) continue;
        const pathError = validateDeclaredScopePath(entry);
        if (pathError) {
          ctx.addIssue({
            code: "custom",
            path: ["stages", i, "paths", p],
            message: pathError,
          });
        }
      }
    }

    if ("checks" in stage && stage.checks) {
      const seenChecks = new Set<string>();
      for (let c = 0; c < stage.checks.length; c++) {
        const check = stage.checks[c];
        if (!check) continue;
        if (seenChecks.has(check.id)) {
          ctx.addIssue({
            code: "custom",
            path: ["stages", i, "checks", c, "id"],
            message: `duplicate check id "${check.id}" in stage "${stage.id}"`,
          });
        } else {
          seenChecks.add(check.id);
        }
      }
    }

    if ("requiredOutputs" in stage && stage.requiredOutputs) {
      const seenOutputIds = new Set<string>();
      for (let o = 0; o < stage.requiredOutputs.length; o++) {
        const output = stage.requiredOutputs[o];
        if (!output || typeof output === "string") continue;
        if (seenOutputIds.has(output.id)) {
          ctx.addIssue({
            code: "custom",
            path: ["stages", i, "requiredOutputs", o, "id"],
            message: `duplicate requiredOutput id "${output.id}" in stage "${stage.id}"`,
          });
        } else {
          seenOutputIds.add(output.id);
        }
        if (output.path !== undefined && isUnsafeBlueprintOutputPath(output.path)) {
          ctx.addIssue({
            code: "custom",
            path: ["stages", i, "requiredOutputs", o, "path"],
            message: `requiredOutput "${output.id}" path must be relative to the project root without ".." traversal`,
          });
        }
      }
    }
  }

  for (let i = 0; i < bp.stages.length; i++) {
    const stage = bp.stages[i];
    if (!stage?.needs) continue;
    const seenNeeds = new Set<string>();
    for (let n = 0; n < stage.needs.length; n++) {
      const ref = stage.needs[n];
      if (!ref) continue;
      if (ref === stage.id) {
        ctx.addIssue({
          code: "custom",
          path: ["stages", i, "needs", n],
          message: `stage "${stage.id}" cannot depend on itself`,
        });
        continue;
      }
      if (!seenStageIds.has(ref)) {
        ctx.addIssue({
          code: "custom",
          path: ["stages", i, "needs", n],
          message: `unknown stage reference "${ref}" in stage "${stage.id}"`,
        });
        continue;
      }
      if (seenNeeds.has(ref)) {
        ctx.addIssue({
          code: "custom",
          path: ["stages", i, "needs", n],
          message: `duplicate stage dependency "${ref}" in stage "${stage.id}"`,
        });
        continue;
      }
      seenNeeds.add(ref);
    }
  }

  const cycle = findDependencyCycle(bp.stages);
  if (cycle) {
    ctx.addIssue({
      code: "custom",
      path: ["stages"],
      message: `stage dependency cycle detected: ${cycle.join(" -> ")}`,
    });
  }
});

export type Blueprint = z.infer<typeof BlueprintSchema>;

// Multi-blueprint bundle format supported in `engine.blueprints.{json,yaml,yml}`.
export const BlueprintCollectionSchema = z
  .strictObject({
    $schema: z.string().min(1).optional(),
    version: z.literal(BLUEPRINT_SCHEMA_VERSION),
    default: StageIdSchema.optional(),
    blueprints: z.array(BlueprintSchema).min(1),
  })
  .superRefine((bundle, ctx) => {
    const names = new Map<string, number>();
    for (let i = 0; i < bundle.blueprints.length; i++) {
      const bp = bundle.blueprints[i];
      if (!bp) continue;
      const prior = names.get(bp.name);
      if (prior !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["blueprints", i, "name"],
          message: `duplicate blueprint name "${bp.name}" (first declared at blueprints[${prior}])`,
        });
      } else {
        names.set(bp.name, i);
      }
    }
    if (bundle.default !== undefined && !names.has(bundle.default)) {
      ctx.addIssue({
        code: "custom",
        path: ["default"],
        message: `default blueprint "${bundle.default}" is not defined in blueprints`,
      });
    }
  });
export type BlueprintCollection = z.infer<typeof BlueprintCollectionSchema>;

// --- Persisted run-state schemas (tagged unions; zero implicit flag bags) ---

export const CheckRunResultSchema = z.strictObject({
  id: StageIdSchema,
  command: NonEmptyText,
  exitCode: z.number().int(),
  durationMs: z.number().int().min(0),
  timedOut: z.boolean(),
  stdout: z.string(),
  stderr: z.string(),
  revision: GitRevisionSchema.optional(),
});
export type CheckRunResult = z.infer<typeof CheckRunResultSchema>;

export const RecordedHumanApprovalSchema = z.strictObject({
  decision: z.enum(["approved", "rejected"]),
  approver: NonEmptyLine,
  token: NonEmptyLine,
  decidedAt: NonEmptyLine,
  source: z.literal("human"),
  reason: NonEmptyText.optional(),
  revision: GitRevisionSchema.optional(),
});
export type RecordedHumanApproval = z.infer<typeof RecordedHumanApprovalSchema>;

// The process that owns a running attempt. Written under the state lock before
// any check launches, so a second runner sees it and reports the owner instead
// of executing the check again.
export const AttemptClaimSchema = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
  owner: z.strictObject({
    pid: z.number().int().min(1),
    host: NonEmptyLine,
  }),
  revision: NonEmptyLine.nullable(),
  claimedAt: NonEmptyLine,
  // The check process the owner launched last. It can outlive the owner.
  checkPid: z.number().int().min(1).optional(),
  // Set when the run changed while this attempt's checks ran. The checks may
  // have acted, so the attempt stays claimed and nothing reruns it until a
  // person records the outcome with `fail`.
  conflict: z
    .strictObject({
      at: NonEmptyLine,
      reason: NonEmptyLine,
    })
    .optional(),
});
export type AttemptClaim = z.infer<typeof AttemptClaimSchema>;

export const MAX_DEAD_ENDS = 20 as const;

export const DeadEndEntrySchema = z.strictObject({
  attempt: z.number().int().min(1),
  checkId: StageIdSchema,
  signatureKey: FailureSignatureSchema,
  command: NonEmptyText,
  summary: z.string(),
  recordedAt: IsoTimestampSchema,
});
export type DeadEndEntry = z.infer<typeof DeadEndEntrySchema>;

export const StageHaltReasonSchema = z.enum(["same_failure_twice"]);
export type StageHaltReason = z.infer<typeof StageHaltReasonSchema>;

export const StageStateSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("pending"),
  }),
  z.strictObject({
    status: z.literal("running"),
    attempt: z.number().int().min(1),
    startedAt: NonEmptyLine,
    // Absent when a person started the stage with `start`.
    claim: AttemptClaimSchema.optional(),
    deadEnds: z.array(DeadEndEntrySchema).max(MAX_DEAD_ENDS).optional(),
    lastFailureSignature: FailureSignatureSchema.optional(),
    consecutiveSameFailureCount: z.number().int().min(0).optional(),
  }),
  z.strictObject({
    status: z.literal("retry_waiting"),
    attempts: z.number().int().min(1),
    maxAttempts: z.number().int().min(1),
    failedAt: NonEmptyLine,
    error: NonEmptyText,
    checkResults: z.array(CheckRunResultSchema),
    deadEnds: z.array(DeadEndEntrySchema).max(MAX_DEAD_ENDS).optional(),
    lastFailureSignature: FailureSignatureSchema.optional(),
    consecutiveSameFailureCount: z.number().int().min(0).optional(),
  }),
  z.strictObject({
    status: z.literal("exhausted"),
    attempts: z.number().int().min(1),
    maxAttempts: z.number().int().min(1),
    failedAt: NonEmptyLine,
    error: NonEmptyText,
    checkResults: z.array(CheckRunResultSchema),
    deadEnds: z.array(DeadEndEntrySchema).max(MAX_DEAD_ENDS).optional(),
    lastFailureSignature: FailureSignatureSchema.optional(),
    consecutiveSameFailureCount: z.number().int().min(0).optional(),
    haltReason: StageHaltReasonSchema.optional(),
  }),
  z.strictObject({
    status: z.literal("awaiting_approval"),
    requestedAt: NonEmptyLine,
    prompt: NonEmptyText,
    approvers: z.array(NonEmptyLine),
    requireReason: z.boolean(),
    approvalToken: NonEmptyLine,
  }),
  z.strictObject({
    status: z.literal("approved"),
    approvedAt: NonEmptyLine,
    approval: RecordedHumanApprovalSchema,
  }),
  z.strictObject({
    status: z.literal("rejected"),
    rejectedAt: NonEmptyLine,
    approval: RecordedHumanApprovalSchema,
  }),
  z.strictObject({
    status: z.literal("completed"),
    attempts: z.number().int().min(1),
    completedAt: NonEmptyLine,
    checkResults: z.array(CheckRunResultSchema),
    note: NonEmptyText.optional(),
    revision: GitRevisionSchema.optional(),
    evidence: StageEvidenceManifestSchema.optional(),
    deadEnds: z.array(DeadEndEntrySchema).max(MAX_DEAD_ENDS).optional(),
  }),
]);
export type StageState = z.infer<typeof StageStateSchema>;

export const RunLifecycleSchema = z.discriminatedUnion("phase", [
  z.strictObject({ phase: z.literal("idle") }),
  z.strictObject({
    phase: z.literal("in_progress"),
    activeStageIds: z.array(StageIdSchema).min(1),
  }),
  z.strictObject({
    phase: z.literal("awaiting_approval"),
    gateStageId: StageIdSchema,
    prompt: NonEmptyText,
    approvalToken: NonEmptyLine,
  }),
  z.strictObject({
    phase: z.literal("blocked"),
    stageId: StageIdSchema,
    reason: NonEmptyText,
  }),
  z.strictObject({
    phase: z.literal("completed"),
    completedAt: NonEmptyLine,
  }),
]);
export type RunLifecycle = z.infer<typeof RunLifecycleSchema>;

export const TransitionRecordSchema = z.strictObject({
  at: NonEmptyLine,
  stageId: StageIdSchema,
  from: z.string().min(1),
  to: z.string().min(1),
  event: NonEmptyLine,
  detail: z.string().optional(),
});
export type TransitionRecord = z.infer<typeof TransitionRecordSchema>;

export const BlueprintRunStateSchema = z.strictObject({
  version: z.literal(BLUEPRINT_SCHEMA_VERSION),
  runId: NonEmptyLine,
  blueprintName: StageIdSchema,
  blueprintPath: NonEmptyLine.optional(),
  blueprintHash: NonEmptyLine,
  createdAt: NonEmptyLine,
  updatedAt: NonEmptyLine,
  lifecycle: RunLifecycleSchema,
  stages: z.record(StageIdSchema, StageStateSchema),
  history: z.array(TransitionRecordSchema),
});
export type BlueprintRunState = z.infer<typeof BlueprintRunStateSchema>;
