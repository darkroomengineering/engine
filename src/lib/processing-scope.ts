import { z } from "./schema.ts";

export const Workload = z.enum(["review", "implementation", "summarization"]);
export const DataClass = z.enum(["source-code", "documents", "transcripts"]);
export const DataClasses = z
  .array(DataClass)
  .min(1)
  .refine((items) => new Set(items).size === items.length, "Duplicate data class");

/** Darkroom OS `processing-scope-v1`. An unknown field, label or version
 *  invalidates the whole grant, and an empty grant permits nothing. */
const ProcessingScopeV1 = z.strictObject({
  version: z.literal(1),
  workloads: z
    .partialRecord(Workload, DataClasses)
    .refine((grants) => Object.keys(grants).length > 0, "Empty grant"),
});

/** The operation and every data class it needs must sit under that one workload. */
export function scopePermits(
  scope: unknown,
  workload: z.infer<typeof Workload>,
  data: readonly z.infer<typeof DataClass>[],
) {
  const parsed = ProcessingScopeV1.safeParse(scope);
  if (!parsed.success) return "scope-invalid";
  const granted = parsed.data.workloads[workload];
  return granted && data.every((item) => granted.includes(item)) ? null : "scope-denied";
}
