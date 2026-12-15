import { z } from "zod";

export const RUN_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export const RunIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(RUN_ID_RE, "runId must contain only A-Z, a-z, 0-9, '.', '_', or '-'")
  .refine((id) => !id.startsWith("."), "runId must not start with '.'");

export const IsoTimestampSchema = z.iso.datetime({ offset: true });

const NonNegativeInt = z.number().int().min(0);
const NonNegativeNumber = z.number().finite().min(0);

export const TriggerKindSchema = z.enum(["issue", "pr", "manual", "schedule"]);

export const RunTriggerSchema = z.strictObject({
  kind: TriggerKindSchema,
  ref: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
  actor: z.string().min(1).optional(),
});

export const RunStepStatusSchema = z.enum([
  "pending",
  "running",
  "succeeded",
  "failed",
  "skipped",
  "cancelled",
]);

export const RunStepSchema = z.strictObject({
  name: z.string().min(1),
  status: RunStepStatusSchema,
  startedAt: IsoTimestampSchema.optional(),
  endedAt: IsoTimestampSchema.optional(),
  durationMs: NonNegativeInt.optional(),
  detail: z.string().optional(),
});

export const ProofVerdictSchema = z.enum(["pass", "fail", "cannot_tell"]);

export const ProofReceiptSchema = z.strictObject({
  gate: z.string().min(1),
  verdict: ProofVerdictSchema,
  detail: z.string().optional(),
  command: z.string().optional(),
  recordedAt: IsoTimestampSchema.optional(),
});

export const ArtifactKindSchema = z.enum(["report", "diff", "screenshot", "log", "other"]);

export const RunArtifactSchema = z
  .strictObject({
    kind: ArtifactKindSchema,
    path: z.string().min(1).optional(),
    uri: z.string().min(1).optional(),
    summary: z.string().optional(),
  })
  .refine((artifact) => Boolean(artifact.path || artifact.uri), {
    message: "artifact must specify path or uri",
  });

export const ModelUsageSchema = z.strictObject({
  provider: z.string().min(1),
  model: z.string().min(1),
  inputTokens: NonNegativeInt.default(0),
  outputTokens: NonNegativeInt.default(0),
  cachedTokens: NonNegativeInt.default(0),
  costUsd: NonNegativeNumber.optional(),
});

export const RunUsageSchema = z.strictObject({
  inputTokens: NonNegativeInt.default(0),
  outputTokens: NonNegativeInt.default(0),
  cachedTokens: NonNegativeInt.default(0),
  wallClockMs: NonNegativeInt.optional(),
  costUsd: NonNegativeNumber.optional(),
  models: z.array(ModelUsageSchema).default([]),
});

export const RunOutcomeSchema = z.enum([
  "succeeded",
  "failed",
  "escalated",
  "cancelled",
  "in_progress",
]);

export const RunMetadataValueSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);

export const RunMetadataSchema = z.record(z.string(), RunMetadataValueSchema);

export const RunLedgerEntrySchema = z.strictObject({
  schemaVersion: z.literal(1).default(1),
  runId: RunIdSchema,
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  trigger: RunTriggerSchema,
  repo: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
  worktree: z.string().min(1).optional(),
  prUrl: z.string().min(1).optional(),
  steps: z.array(RunStepSchema).default([]),
  proofReceipts: z.array(ProofReceiptSchema).default([]),
  artifacts: z.array(RunArtifactSchema).default([]),
  usage: RunUsageSchema.optional(),
  outcome: RunOutcomeSchema,
  summary: z.string().optional(),
  sessionId: z.string().min(1).optional(),
  metadata: RunMetadataSchema.optional(),
});

export const RunLedgerPatchSchema = z.strictObject({
  trigger: RunTriggerSchema.optional(),
  repo: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
  worktree: z.string().min(1).optional(),
  prUrl: z.string().min(1).optional(),
  steps: z.array(RunStepSchema).optional(),
  proofReceipts: z.array(ProofReceiptSchema).optional(),
  artifacts: z.array(RunArtifactSchema).optional(),
  usage: RunUsageSchema.optional(),
  outcome: RunOutcomeSchema.optional(),
  summary: z.string().optional(),
  sessionId: z.string().min(1).optional(),
  metadata: RunMetadataSchema.optional(),
  updatedAt: IsoTimestampSchema.optional(),
});

export type TriggerKind = z.infer<typeof TriggerKindSchema>;
export type RunTrigger = z.infer<typeof RunTriggerSchema>;
export type RunStepStatus = z.infer<typeof RunStepStatusSchema>;
export type RunStep = z.infer<typeof RunStepSchema>;
export type ProofVerdict = z.infer<typeof ProofVerdictSchema>;
export type ProofReceipt = z.infer<typeof ProofReceiptSchema>;
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;
export type RunArtifact = z.infer<typeof RunArtifactSchema>;
export type ModelUsage = z.infer<typeof ModelUsageSchema>;
export type ModelUsageInput = z.input<typeof ModelUsageSchema>;
export type RunUsage = z.infer<typeof RunUsageSchema>;
export type RunUsageInput = z.input<typeof RunUsageSchema>;
export type RunOutcome = z.infer<typeof RunOutcomeSchema>;
export type RunMetadataValue = z.infer<typeof RunMetadataValueSchema>;
export type RunMetadata = z.infer<typeof RunMetadataSchema>;
export type RunLedgerEntry = z.infer<typeof RunLedgerEntrySchema>;
export type RunLedgerEntryInput = z.input<typeof RunLedgerEntrySchema>;
export type RunLedgerPatch = z.infer<typeof RunLedgerPatchSchema>;
export type RunLedgerPatchInput = z.input<typeof RunLedgerPatchSchema>;
