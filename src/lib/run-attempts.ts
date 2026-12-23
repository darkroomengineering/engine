import {
  IsoTimestampSchema,
  ProofVerdictSchema,
  type RunLedgerEntry,
  type RunLedgerPatchInput,
  RunOutcomeSchema,
} from "../schemas/run-ledger.ts";
import { z } from "./schema.ts";
import { promptSize } from "./token-usage.ts";

const Count = z.int().nonnegative();
const Model = z.enum([
  "claude-opus-5-6",
  "claude-sonnet-5-6",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-fable-5-2",
  "claude-haiku-5-5",
  "gpt-6.3-astra",
  "gpt-6.2-sol",
  "gemini-4-hydrogen-medium",
  "gemini-4-neon-high",
  "claude-opus-5-5-medium",
  "claude-sonnet-5-5-medium",
]);
const Usage = z.strictObject({
  inputTokens: Count.nullable(),
  outputTokens: Count.nullable(),
  cacheReadTokens: Count.nullable(),
  cacheWriteTokens: Count.nullable(),
  reasoningTokens: Count.nullable(),
  totalTokens: Count.nullable(),
});
type Counts = z.infer<typeof Usage>;

const StopReason = z.enum([
  "completed",
  "running",
  "cancelled",
  "approval",
  "policy",
  "quota",
  "timeout",
  "error",
  "interrupted",
  "unknown",
]);
const outcomes = {
  completed: "succeeded",
  running: "in_progress",
  cancelled: "cancelled",
  approval: "escalated",
  policy: "escalated",
  quota: "escalated",
  timeout: "failed",
  error: "failed",
  interrupted: "failed",
  unknown: "in_progress",
} satisfies Record<z.infer<typeof StopReason>, z.infer<typeof RunOutcomeSchema>>;
const AttemptFields = z.strictObject({
  order: Count.positive(),
  retry: Count,
  harness: z.enum(["claude", "codex", "agy"]),
  model: Model.nullable(),
  durationMs: Count.nullable(),
  outcome: RunOutcomeSchema,
  evidence: z.union([ProofVerdictSchema, z.literal("missing")]),
  stopReason: StopReason,
  usage: Usage,
});
const Attempt = AttemptFields.refine(
  (a) =>
    a.outcome === outcomes[a.stopReason] &&
    (a.stopReason !== "completed" || (a.evidence === "pass" && a.usage.totalTokens !== null)) &&
    a.usage.totalTokens === total(a.usage.inputTokens, a.usage.outputTokens) &&
    (a.usage.inputTokens === null ||
      (a.usage.cacheReadTokens ?? 0) + (a.usage.cacheWriteTokens ?? 0) <= a.usage.inputTokens) &&
    (a.usage.outputTokens === null || (a.usage.reasoningTokens ?? 0) <= a.usage.outputTokens),
  "Inconsistent outcome, evidence or usage",
);
type Receipt = z.infer<typeof Attempt>;
const LIMIT = 50;
export const AttemptSummarySchema = z.strictObject({
  schemaVersion: z.literal(1),
  updatedAt: IsoTimestampSchema,
  attempts: z.array(Attempt).max(LIMIT),
  truncated: Count,
  totals: Usage,
});

const Context = AttemptFields.pick({
  order: true,
  retry: true,
  evidence: true,
  stopReason: true,
}).extend({
  model: z.string().max(128).optional(),
  durationMs: Count.optional(),
});
const Claude = z.strictObject({
  input_tokens: Count.optional(),
  output_tokens: Count.optional(),
  cache_read_input_tokens: Count.optional(),
  cache_creation_input_tokens: Count.optional(),
  cache_creation: z
    .strictObject({ ephemeral_5m_input_tokens: Count, ephemeral_1h_input_tokens: Count })
    .optional(),
});
const Codex = z.strictObject({
  input_tokens: Count.optional(),
  output_tokens: Count.optional(),
  cached_input_tokens: Count.optional(),
  cache_write_input_tokens: Count.optional(),
  reasoning_output_tokens: Count.optional(),
});
// Only per-attempt measurements can be attributed. A workspace counter or a quota
// window is never substituted when the current measurement is missing.
const Current = z.strictObject({
  input: Count.optional(),
  output: Count.optional(),
  cacheRead: Count.optional(),
  cacheWrite: Count.optional(),
  reasoning: Count.optional(),
  inputIncludesCache: z.boolean(),
  outputIncludesReasoning: z.boolean(),
});
const Native = z.discriminatedUnion("harness", [
  Context.extend({ harness: z.literal("claude"), usage: Claude }),
  Context.extend({ harness: z.literal("codex"), usage: Codex }),
  Context.extend({
    harness: z.literal("agy"),
    usage: z.strictObject({
      current: Current.optional(),
      cumulative: z.record(z.string(), Count).optional(),
    }),
  }),
]);

function total(input: number | null, output: number | null) {
  return input === null || output === null ? null : input + output;
}

function normalize(source: z.infer<typeof Native>): Counts {
  let input: number | undefined;
  let output: number | undefined;
  let read: number | undefined;
  let write: number | undefined;
  let reasoning: number | undefined;
  switch (source.harness) {
    case "claude": {
      const u = source.usage;
      read = u.cache_read_input_tokens;
      const creation = u.cache_creation;
      const split =
        creation && creation.ephemeral_5m_input_tokens + creation.ephemeral_1h_input_tokens;
      write = u.cache_creation_input_tokens ?? split;
      if (write !== undefined && split !== undefined && split > write)
        throw new Error("Invalid cache write total");
      if (u.input_tokens !== undefined && read !== undefined && write !== undefined) {
        input = promptSize({
          input: u.input_tokens,
          cacheRead: read,
          write5m: write,
          write1h: 0,
          output: 0,
        });
      }
      output = u.output_tokens;
      break;
    }
    case "codex": {
      const u = source.usage;
      read = u.cached_input_tokens;
      write = u.cache_write_input_tokens;
      reasoning = u.reasoning_output_tokens;
      if (u.input_tokens !== undefined) input = u.input_tokens + (write ?? 0);
      output = u.output_tokens;
      break;
    }
    case "agy": {
      const u = source.usage.current;
      if (!u) break;
      read = u.cacheRead;
      write = u.cacheWrite;
      reasoning = u.reasoning;
      if (u.inputIncludesCache) input = u.input;
      else if (u.input !== undefined && read !== undefined && write !== undefined)
        input = u.input + read + write;
      if (u.outputIncludesReasoning) output = u.output;
      else if (u.output !== undefined && reasoning !== undefined) output = u.output + reasoning;
      break;
    }
  }
  return {
    inputTokens: input ?? null,
    outputTokens: output ?? null,
    cacheReadTokens: read ?? null,
    cacheWriteTokens: write ?? null,
    reasoningTokens: reasoning ?? null,
    totalTokens: total(input ?? null, output ?? null),
  };
}

// Store one strict, versioned receipt per order in the v2 ledger's existing
// metadata extension. Older readers can replay its normal usage patch.
export const RECEIPT_PREFIX = "engineAttemptV1.";
export function attemptPatch(raw: unknown): RunLedgerPatchInput {
  const source = Native.parse(raw);
  const usage = normalize(source);
  const receipt = Attempt.parse({
    ...source,
    model: Model.safeParse(source.model).data ?? null,
    durationMs: source.durationMs ?? null,
    usage,
    outcome: outcomes[source.stopReason],
  });
  return {
    metadata: { [`${RECEIPT_PREFIX}${receipt.order}`]: JSON.stringify(receipt) },
    usage: {
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      cachedTokens: usage.cacheReadTokens ?? 0,
    },
  };
}

function sum(rows: Receipt[], key: keyof Counts) {
  let n: number | null = null;
  for (const row of rows) {
    const value = row.usage[key];
    if (value !== null) n = (n ?? 0) + value;
  }
  return n;
}

export function parseAttemptReceipt(key: string, value: unknown) {
  if (typeof value !== "string") throw new Error("Invalid attempt receipt");
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    throw new Error("Invalid attempt receipt JSON");
  }
  const parsed = Attempt.safeParse(raw);
  if (!parsed.success || key !== RECEIPT_PREFIX + parsed.data.order)
    throw new Error("Invalid attempt receipt or order");
  return parsed.data;
}

export function attemptSummary(run: RunLedgerEntry) {
  const rows: Receipt[] = [];
  for (const [key, value] of Object.entries(run.metadata ?? {})) {
    if (!key.startsWith(RECEIPT_PREFIX)) continue;
    rows.push(parseAttemptReceipt(key, value));
  }
  rows.sort((a, b) => a.order - b.order);
  // Legacy ledgers supplied zeros for absent counts. Only an explicit receipt
  // proves a zero was measured. Include legacy positives once via the run totals.
  const inputTokens = run.usage?.inputTokens || sum(rows, "inputTokens");
  const outputTokens = run.usage?.outputTokens || sum(rows, "outputTokens");
  return AttemptSummarySchema.parse({
    schemaVersion: 1,
    updatedAt: run.updatedAt,
    attempts: rows.slice(-LIMIT),
    truncated: Math.max(0, rows.length - LIMIT),
    totals: {
      inputTokens,
      outputTokens,
      cacheReadTokens: run.usage?.cachedTokens || sum(rows, "cacheReadTokens"),
      cacheWriteTokens: sum(rows, "cacheWriteTokens"),
      reasoningTokens: sum(rows, "reasoningTokens"),
      totalTokens: total(inputTokens, outputTokens),
    },
  });
}
