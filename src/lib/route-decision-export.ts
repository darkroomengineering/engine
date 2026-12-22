import type { RunLedgerPatchInput } from "../schemas/run-ledger.ts";
import { Harness, projectCandidates, Reading } from "./audit-routing.ts";
import { DataClasses, Workload } from "./processing-scope.ts";
import { PriceKind, RankKey, type RouteDecision } from "./route-decision.ts";
import { ReasonCode } from "./route-reasons.ts";
import { z } from "./schema.ts";

const Count = z.int().nonnegative();
const EXPORT_LIMIT = 16;

const ExportModel = z.enum(
  [...new Set(Object.values(projectCandidates).flatMap((list) => list.map((c) => c.model)))].sort(),
);
const ExportOption = z.strictObject({
  rank: Count.positive().nullable(),
  status: z.enum(["selected", "eligible", "skipped"]),
  reason: ReasonCode,
  harness: Harness,
  model: ExportModel,
  pool: Reading.shape.pool,
  seat: z.enum(["current", "named", "none"]),
  capacity: z.enum(["fresh", "stale", "unknown", "exhausted", "unavailable"]),
  capacityAgeMs: Count.nullable(),
  evidence: z.enum(["fresh", "stale", "insufficient", "unknown"]),
  evidenceAgeMs: Count.nullable(),
  price: PriceKind,
  failure: z.enum(["none", "cooling-down", "recovering"]),
});

/** The only route fields that may leave the machine, for the run ledger and
 *  Programa. Accounts collapse to a seat kind; projects, revisions, prompts,
 *  paths and free text never appear. */
export const RouteDecisionExport = z.strictObject({
  version: z.literal(1),
  asOf: Count,
  stage: z.enum(["director", "performance"]),
  workload: Workload,
  data: DataClasses,
  outcome: z.enum([
    "denied",
    "reconcile",
    "already-dispatched",
    "manual",
    "needs-approval",
    "review",
  ]),
  reason: ReasonCode,
  rankedBy: z.array(RankKey).max(RankKey.options.length),
  options: z.array(ExportOption).max(EXPORT_LIMIT),
  truncated: Count,
});

export function exportRouteDecision(decision: RouteDecision) {
  return RouteDecisionExport.parse({
    version: decision.version,
    asOf: decision.asOf,
    stage: decision.stage,
    workload: decision.workload,
    data: decision.data,
    outcome: decision.outcome.kind,
    reason: decision.outcome.reason,
    rankedBy: decision.rankedBy,
    options: decision.options.slice(0, EXPORT_LIMIT).map((option) => ({
      rank: option.rank,
      status: option.status,
      reason: option.reason,
      harness: option.harness,
      model: option.model,
      pool: option.pool,
      seat: option.account === null ? "none" : option.account === "current" ? "current" : "named",
      capacity: option.capacity.state,
      capacityAgeMs: option.capacity.ageMs,
      evidence: option.evidence.state,
      evidenceAgeMs: option.evidence.ageMs,
      price: option.price.state,
      failure: option.failure.state,
    })),
    truncated: Math.max(0, decision.options.length - EXPORT_LIMIT),
  });
}

export const ROUTE_RECEIPT_PREFIX = "engineRouteV1.";

/** One decision per attempt order in the run ledger's metadata extension. */
export function routeDecisionPatch(decision: RouteDecision, order: number): RunLedgerPatchInput {
  const position = Count.positive().parse(order);
  return {
    metadata: {
      [`${ROUTE_RECEIPT_PREFIX}${position}`]: JSON.stringify(exportRouteDecision(decision)),
    },
  };
}
