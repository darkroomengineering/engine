import { KEBAB_CASE_RE } from "../lib/frontmatter.ts";
import { z } from "../lib/schema.ts";
import { DECLARED_SCOPE_PATH_RE } from "./blueprint.ts";

// Declarative undo-cost policy schema.
//
// Policies live in Git (`.engine/policy.{json,yaml,yml}`) and classify diff
// paths into monotonic undo-cost tiers (`one-click` < `cleanup` < `no-undo`).
// Built-in `no-undo` safety floor rules (secrets, env files, migrations,
// release/publish/deploy workflows, and bulk deletions) are always enforced
// by the evaluator and cannot be weakened or removed by policy files.

export const UNDO_POLICY_SCHEMA_VERSION = 1 as const;

export const UndoCostTierSchema = z.enum(["one-click", "cleanup", "no-undo"]);
export type UndoCostTier = z.infer<typeof UndoCostTierSchema>;

export const DefaultUndoCostTierSchema = z.enum(["one-click", "cleanup"]);
export type DefaultUndoCostTier = z.infer<typeof DefaultUndoCostTierSchema>;

export const UndoPolicyActionSchema = z.enum(["added", "modified", "deleted", "renamed"]);
export type UndoPolicyAction = z.infer<typeof UndoPolicyActionSchema>;

export const UndoPolicyRequirementSchema = z.enum([
  "ci_green",
  "proof_receipt",
  "independent_review",
  "human_approval",
]);
export type UndoPolicyRequirement = z.infer<typeof UndoPolicyRequirementSchema>;

export const UndoPolicyRuleIdSchema = z
  .string()
  .min(1)
  .regex(KEBAB_CASE_RE, "rule id must be kebab-case (a-z, 0-9, single hyphens)");

export const UndoPolicyPathPatternSchema = z
  .string()
  .trim()
  .min(1)
  .regex(
    DECLARED_SCOPE_PATH_RE,
    "path pattern must be a normalized repository-relative glob or prefix without parent (..) traversal",
  );

const NonEmptyText = z.string().trim().min(1);

export const UndoPolicyRuleSchema = z.strictObject({
  id: UndoPolicyRuleIdSchema,
  tier: UndoCostTierSchema,
  paths: z.array(UndoPolicyPathPatternSchema).min(1),
  actions: z.array(UndoPolicyActionSchema).min(1).optional(),
  reason: NonEmptyText,
});
export type UndoPolicyRule = z.infer<typeof UndoPolicyRuleSchema>;

export const MAX_STOP_GATE_TIMEOUT_SEC = 270 as const;

const StopGateCommandSchema = z
  .array(z.string().regex(/\S/, "command token must contain at least one non-whitespace character"))
  .min(1);

const StopGateSharedFields = {
  maxTries: z.number().int().min(1).max(20).optional(),
  timeoutSec: z.number().int().min(1).max(MAX_STOP_GATE_TIMEOUT_SEC).optional(),
};

export const StopGateEnabledPolicySchema = z.strictObject({
  enabled: z.literal(true),
  command: StopGateCommandSchema,
  ...StopGateSharedFields,
});

export const StopGateDisabledPolicySchema = z.strictObject({
  enabled: z.literal(false),
  command: StopGateCommandSchema.optional(),
  ...StopGateSharedFields,
});

export const StopGatePolicySchema = z.discriminatedUnion("enabled", [
  StopGateEnabledPolicySchema,
  StopGateDisabledPolicySchema,
]);
export type StopGatePolicy = z.infer<typeof StopGatePolicySchema>;

export const UndoPolicySchema = z
  .strictObject({
    $schema: z.string().min(1).optional(),
    version: z.literal(UNDO_POLICY_SCHEMA_VERSION),
    defaultTier: DefaultUndoCostTierSchema.default("cleanup"),
    rules: z.array(UndoPolicyRuleSchema).default([]),
    stopGate: StopGatePolicySchema.optional(),
  })
  .superRefine((policy, ctx) => {
    const seen = new Map<string, number>();
    for (let i = 0; i < policy.rules.length; i++) {
      const rule = policy.rules[i];
      if (!rule) continue;
      const prior = seen.get(rule.id);
      if (prior !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["rules", i, "id"],
          message: `duplicate rule id "${rule.id}" (first declared at rules[${prior}])`,
        });
      } else {
        seen.set(rule.id, i);
      }
      if (rule.actions) {
        const seenActions = new Set<string>();
        for (let a = 0; a < rule.actions.length; a++) {
          const action = rule.actions[a];
          if (!action) continue;
          if (seenActions.has(action)) {
            ctx.addIssue({
              code: "custom",
              path: ["rules", i, "actions", a],
              message: `duplicate action "${action}" in rule "${rule.id}"`,
            });
          } else {
            seenActions.add(action);
          }
        }
      }
    }
  });

export type UndoPolicy = z.infer<typeof UndoPolicySchema>;
export type UndoPolicyInput = z.input<typeof UndoPolicySchema>;
