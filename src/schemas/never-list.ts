import { KEBAB_CASE_RE } from "../lib/frontmatter.ts";
import { z } from "../lib/schema.ts";
import { DECLARED_SCOPE_PATH_RE } from "./blueprint.ts";
import { FailureSignatureSchema } from "./failure-packet.ts";

// Repo-local harness memory (`.engine/never.{json,yaml,yml}`).
//
// Stores path-scoped and signature-scoped constraints learned from recurring
// failures so they load deterministically only when relevant paths or failure
// signatures are touched, instead of bloating global prompts.

export const NEVER_LIST_SCHEMA_VERSION = 1 as const;

export const NeverEntryIdSchema = z
  .string()
  .min(1)
  .regex(KEBAB_CASE_RE, "entry id must be kebab-case (a-z, 0-9, single hyphens)");

export const NeverPathPatternSchema = z
  .string()
  .trim()
  .min(1)
  .regex(
    DECLARED_SCOPE_PATH_RE,
    "path pattern must be a normalized repository-relative glob or prefix without parent (..) traversal",
  );

export const NeverAddedAtSchema = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

const NonEmptyText = z.string().trim().min(1);

export const NeverEntrySchema = z.strictObject({
  id: NeverEntryIdSchema,
  paths: z.array(NeverPathPatternSchema).min(1),
  signature: FailureSignatureSchema.optional(),
  rule: NonEmptyText,
  instead: NonEmptyText,
  reason: NonEmptyText,
  evidence: NonEmptyText.optional(),
  addedAt: NeverAddedAtSchema.optional(),
});
export type NeverEntry = z.infer<typeof NeverEntrySchema>;
export type NeverEntryInput = z.input<typeof NeverEntrySchema>;

export const NeverListSchema = z
  .strictObject({
    $schema: z.string().min(1).optional(),
    version: z.literal(NEVER_LIST_SCHEMA_VERSION),
    entries: z.array(NeverEntrySchema).default([]),
  })
  .superRefine((list, ctx) => {
    const seen = new Map<string, number>();
    for (let i = 0; i < list.entries.length; i++) {
      const entry = list.entries[i];
      if (!entry) continue;
      const prior = seen.get(entry.id);
      if (prior !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["entries", i, "id"],
          message: `duplicate entry id "${entry.id}" (first declared at entries[${prior}])`,
        });
      } else {
        seen.set(entry.id, i);
      }
    }
  });

export type NeverList = z.infer<typeof NeverListSchema>;
export type NeverListInput = z.input<typeof NeverListSchema>;
