import { z } from "../lib/schema.ts";

export const DEFAULT_MAX_ATTEMPTS = 2;
export const DEFAULT_SAME_PREMISE_LIMIT = 2;
export const DEFAULT_OUTPUT_BYTE_CAP = 8_192;
export const DEFAULT_DIFF_BYTE_CAP = 8_192;
export const DEFAULT_MAX_AFFECTED_FILES = 50;

export const FailureSourceSchema = z.enum(["proof-of-work", "land-ci", "fleet", "command"]);

export const FailureSignatureSchema = z.string().regex(/^[0-9a-f]{12}$/);

export const FailurePacketSchema = z.strictObject({
  schemaVersion: z.literal(1),
  command: z.string().min(1),
  checkName: z.string().min(1).optional(),
  source: FailureSourceSchema.optional(),
  exitCode: z.number().int(),
  output: z.string(),
  outputBytes: z.number().int().nonnegative(),
  outputTruncated: z.boolean(),
  affectedFiles: z.array(z.string().min(1)),
  diffHunk: z.string(),
  diffBytes: z.number().int().nonnegative(),
  diffTruncated: z.boolean(),
  attempt: z.number().int().min(1),
  maxAttempts: z.number().int().min(1),
  signature: FailureSignatureSchema,
  timestamp: z.iso.datetime(),
});

export const EscalationReasonSchema = z.enum([
  "max_attempts_reached",
  "repeated_premise",
  "max_attempts_and_repeated_premise",
]);

export const EscalationHistoryEntrySchema = z.strictObject({
  attempt: z.number().int().min(1),
  exitCode: z.number().int(),
  signature: FailureSignatureSchema,
  command: z.string().min(1),
  checkName: z.string().min(1).optional(),
  outputExcerpt: z.string(),
});

export const EscalationPayloadSchema = z.strictObject({
  schemaVersion: z.literal(1),
  reason: EscalationReasonSchema,
  summary: z.string().min(1),
  command: z.string().min(1),
  checkName: z.string().min(1).optional(),
  signature: FailureSignatureSchema,
  attempts: z.number().int().min(1),
  maxAttempts: z.number().int().min(1),
  repeatedSignatureCount: z.number().int().min(1),
  affectedFiles: z.array(z.string().min(1)),
  latestPacket: FailurePacketSchema,
  history: z.array(EscalationHistoryEntrySchema).min(1),
  recommendedAction: z.string().min(1),
});

export const VerificationLoopStateSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("idle"),
    maxAttempts: z.number().int().min(1),
    samePremiseLimit: z.number().int().min(2),
    packets: z.array(FailurePacketSchema),
  }),
  z.strictObject({
    status: z.literal("continue"),
    maxAttempts: z.number().int().min(1),
    samePremiseLimit: z.number().int().min(2),
    attempt: z.number().int().min(1),
    remainingAttempts: z.number().int().min(1),
    latestPacket: FailurePacketSchema,
    packets: z.array(FailurePacketSchema).min(1),
    reason: z.string().min(1),
  }),
  z.strictObject({
    status: z.literal("change_approach"),
    maxAttempts: z.number().int().min(1),
    samePremiseLimit: z.number().int().min(2),
    attempt: z.number().int().min(1),
    remainingAttempts: z.number().int().min(1),
    repeatedSignatureCount: z.number().int().min(2),
    signature: FailureSignatureSchema,
    latestPacket: FailurePacketSchema,
    packets: z.array(FailurePacketSchema).min(2),
    reason: z.string().min(1),
  }),
  z.strictObject({
    status: z.literal("escalate"),
    maxAttempts: z.number().int().min(1),
    samePremiseLimit: z.number().int().min(2),
    attempt: z.number().int().min(1),
    repeatedSignatureCount: z.number().int().min(1),
    signature: FailureSignatureSchema,
    latestPacket: FailurePacketSchema,
    packets: z.array(FailurePacketSchema).min(1),
    escalation: EscalationPayloadSchema,
  }),
  z.strictObject({
    status: z.literal("resolved"),
    maxAttempts: z.number().int().min(1),
    samePremiseLimit: z.number().int().min(2),
    attempts: z.number().int().nonnegative(),
    packets: z.array(FailurePacketSchema),
  }),
]);

export type FailureSource = z.infer<typeof FailureSourceSchema>;
export type FailurePacket = z.infer<typeof FailurePacketSchema>;
export type EscalationReason = z.infer<typeof EscalationReasonSchema>;
export type EscalationHistoryEntry = z.infer<typeof EscalationHistoryEntrySchema>;
export type EscalationPayload = z.infer<typeof EscalationPayloadSchema>;
export type VerificationLoopState = z.infer<typeof VerificationLoopStateSchema>;
