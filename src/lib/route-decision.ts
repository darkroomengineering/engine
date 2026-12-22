import {
  capacityFor,
  Destination,
  Harness,
  Policy,
  type Pool,
  policyBlock,
  projectCandidates,
  Reading,
  type Stage,
  seatOf,
} from "./audit-routing.ts";
import { type DataClass, DataClasses, scopePermits, Workload } from "./processing-scope.ts";
import { type ProjectDenial, REASONS, type ReasonCode } from "./route-reasons.ts";
import { z } from "./schema.ts";

// Offline decision preview. Nothing here reads the clock, the network or a
// provider: the caller supplies `now` and every observation, so the same input
// always yields the same selection and order. Adaptive execution stays off.

const Id = z.string().min(1).max(256).regex(/^\S+$/);
const Timestamp = z.int().nonnegative();
const Count = z.int().nonnegative();
const Family = z.enum(["claude", "codex", "gemini"]);
const Capability = z.enum(["tools", "long-context", "vision", "structured-output"]);

// Fleet's spend kinds: unknown and subscription carry no dollar figure, and an
// unknown price is never read as zero.
export const PriceKind = z.enum(["measured", "estimated", "free", "subscription", "unknown"]);
const Price = z.discriminatedUnion("kind", [
  z.strictObject({
    model: Id,
    kind: z.enum(["measured", "estimated"]),
    usd: z.number().finite().positive(),
  }),
  z.strictObject({ model: Id, kind: z.literal("free"), usd: z.literal(0) }),
  z.strictObject({ model: Id, kind: z.enum(["subscription", "unknown"]), usd: z.null() }),
]);
const Evidence = z
  .strictObject({
    harness: Harness,
    model: Id,
    workload: Workload,
    observedAt: Timestamp,
    samples: Count.positive(),
    successes: Count,
  })
  .refine((entry) => entry.successes <= entry.samples, "More successes than samples");
const Target = z.strictObject({ harness: Harness, model: Id, account: Id });
const Dispatch = z.discriminatedUnion("state", [
  Target.extend({ state: z.literal("rejected") }),
  Target.extend({
    state: z.literal("interrupted"),
    reconciliation: z.enum(["unknown", "not-executed", "executed"]),
  }),
]);

export const RouteDecisionInput = z.strictObject({
  project: Id,
  now: Timestamp,
  expectedRevision: Id.optional(),
  stage: z.enum(["director", "performance"]),
  workload: Workload,
  data: DataClasses,
  author: Family.optional(),
  coAuthors: z.array(Family).max(3).optional(),
  capabilities: z.array(Capability).optional(),
  pin: Id.optional(),
  requireApproval: z.boolean().optional(),
  installs: z
    .array(Destination.extend({ capabilities: z.array(Capability).optional() }))
    .refine((entries) => {
      const seen = new Set<string>();
      for (const entry of entries) {
        for (const model of entry.models) {
          const key = `${entry.harness}\0${entry.account}\0${model}`;
          if (seen.has(key)) return false;
          seen.add(key);
        }
      }
      return true;
    }, "Duplicate install entry for target"),
  policy: Policy.extend({ scope: z.unknown().optional() }).optional(),
  capacity: z.array(Reading).optional(),
  evidence: z
    .array(Evidence)
    .refine((entries) => {
      const seen = new Set<string>();
      for (const entry of entries) {
        const key = `${entry.harness}\0${entry.model}\0${entry.workload}\0${entry.observedAt}`;
        if (seen.has(key)) return false;
        seen.add(key);
      }
      return true;
    }, "Duplicate evidence entry for target at timestamp")
    .optional(),
  failures: z.array(Target.extend({ at: Timestamp })).optional(),
  prices: z
    .array(Price)
    .refine(
      (entries) => new Set(entries.map((entry) => entry.model)).size === entries.length,
      "Duplicate price entry for model",
    )
    .optional(),
  budget: z
    .strictObject({
      usd: z.number().finite().positive(),
      maxAttempts: Count.positive().optional(),
      attemptsUsed: Count.optional(),
    })
    .optional(),
  previous: Dispatch.optional(),
});
type Input = z.infer<typeof RouteDecisionInput>;

/** A failed option sits out for the cooldown, then ranks below options
 *  without a recent failure until the recovery window ends. */
export const FAILURE_COOLDOWN_MS = 15 * 60_000;
export const FAILURE_RECOVERY_MS = 60 * 60_000;
export const EVIDENCE_STALE_MS = 7 * 24 * 60 * 60_000;
export const EVIDENCE_MIN_SAMPLES = 5;
/** Headroom compares in 20-point bands so small quota drift never reorders. */
const HEADROOM_BAND = 20;

type CapacityState = "fresh" | "stale" | "unknown" | "exhausted" | "unavailable";
type EvidenceState = "fresh" | "stale" | "insufficient" | "unknown";
type FailureState = "none" | "cooling-down" | "recovering";

export interface RouteOption {
  rank: number | null;
  status: "selected" | "eligible" | "skipped";
  reason: ReasonCode;
  detail: string;
  harness: z.infer<typeof Harness>;
  model: string;
  account: string | null;
  family: z.infer<typeof Family>;
  pool: Pool;
  capacity: { state: CapacityState; remaining: number | null; ageMs: number | null };
  evidence: {
    state: EvidenceState;
    samples: number | null;
    successes: number | null;
    ageMs: number | null;
  };
  price: { state: z.infer<typeof PriceKind>; usd: number | null };
  failure: { state: FailureState; ageMs: number | null; retryInMs: number | null };
}

type Selected = Pick<RouteOption, "harness" | "model" | "account" | "family" | "pool">;
export type RouteOutcome =
  | { kind: "denied"; reason: z.infer<typeof ProjectDenial> }
  | { kind: "reconcile"; reason: "reconcile" }
  | { kind: "already-dispatched"; reason: "already-dispatched" }
  | { kind: "manual"; reason: ReasonCode }
  | { kind: "needs-approval"; reason: "pinned" | "selected"; selected: Selected }
  | { kind: "review"; reason: "pinned" | "selected"; selected: Selected };

export const RankKey = z.enum([
  "recent-failure",
  "capacity",
  "evidence",
  "headroom",
  "price",
  "order",
]);
type RankKey = z.infer<typeof RankKey>;

export interface RouteDecision {
  version: 1;
  asOf: number;
  stage: Stage;
  workload: z.infer<typeof Workload>;
  data: z.infer<typeof DataClass>[];
  adaptive: false;
  outcome: RouteOutcome;
  rankedBy: RankKey[];
  options: RouteOption[];
}

type Observed = Pick<RouteOption, "capacity" | "evidence" | "price" | "failure">;

function observe(
  input: Input,
  harness: RouteOption["harness"],
  model: string,
  account: string,
): Observed {
  const { pool } = seatOf(harness, model);
  const reading = capacityFor(input.capacity, input.now, account, pool);
  const capacity = {
    state: reading.capacity,
    remaining: reading.remaining,
    ageMs: reading.observedAt === null ? null : input.now - reading.observedAt,
  };
  let latest: z.infer<typeof Evidence> | undefined;
  for (const entry of input.evidence ?? []) {
    if (entry.harness !== harness || entry.model !== model || entry.workload !== input.workload)
      continue;
    if (entry.observedAt > input.now) continue;
    if (!latest || entry.observedAt > latest.observedAt) latest = entry;
  }
  const evidenceAge = latest ? input.now - latest.observedAt : null;
  const evidence: Observed["evidence"] = {
    state: !latest
      ? "unknown"
      : evidenceAge !== null && evidenceAge >= EVIDENCE_STALE_MS
        ? "stale"
        : latest.samples < EVIDENCE_MIN_SAMPLES
          ? "insufficient"
          : "fresh",
    samples: latest?.samples ?? null,
    successes: latest?.successes ?? null,
    ageMs: evidenceAge,
  };
  const priced = input.prices?.find((entry) => entry.model === model);
  const price = { state: priced?.kind ?? "unknown", usd: priced?.usd ?? null };
  let failedAt: number | null = null;
  for (const entry of input.failures ?? []) {
    if (entry.harness !== harness || entry.model !== model || entry.account !== account) continue;
    if (entry.at <= input.now && (failedAt === null || entry.at > failedAt)) failedAt = entry.at;
  }
  const failureAge = failedAt === null ? null : input.now - failedAt;
  const failure: Observed["failure"] = {
    state:
      failureAge === null || failureAge >= FAILURE_RECOVERY_MS
        ? "none"
        : failureAge < FAILURE_COOLDOWN_MS
          ? "cooling-down"
          : "recovering",
    ageMs: failureAge,
    retryInMs:
      failureAge !== null && failureAge < FAILURE_COOLDOWN_MS
        ? FAILURE_COOLDOWN_MS - failureAge
        : null,
  };
  return { capacity, evidence, price, failure };
}

const sameTarget = (a: z.infer<typeof Target>, b: z.infer<typeof Target>) =>
  a.harness === b.harness && a.model === b.model && a.account === b.account;

/** The policy or install entry that names this tool, account and model. */
function listed<T extends z.infer<typeof Destination>>(
  entries: readonly T[] | undefined,
  target: z.infer<typeof Target>,
) {
  return entries?.find(
    (entry) =>
      entry.harness === target.harness &&
      entry.account === target.account &&
      entry.models.includes(target.model),
  );
}

/** First filter that removes an option, in the order the approval contract
 *  requires: pin, independence, permission, install, capability, quota, history, budget. */
function skipReason(
  input: Input,
  target: z.infer<typeof Target>,
  family: RouteOption["family"],
  firstApproved: string | undefined,
  observed: Observed,
): ReasonCode | null {
  const { model } = target;
  if (input.pin !== undefined && model !== input.pin) return "not-pinned";
  if (input.author === family) return "author";
  if (input.coAuthors?.includes(family)) return "co-author";
  if (!listed(input.policy?.allowed, target)) return "denied";
  if (model !== firstApproved && !input.policy?.fallback) return "fallback-off";
  const install = listed(input.installs, target);
  if (!install) return "unavailable";
  if (input.capabilities?.length) {
    if (!install.capabilities) return "capability-unknown";
    if (input.capabilities.some((need) => !install.capabilities?.includes(need)))
      return "missing-capability";
  }
  if (observed.capacity.state === "exhausted") return "exhausted";
  if (input.previous?.state === "rejected" && sameTarget(input.previous, target)) return "rejected";
  if (observed.failure.state === "cooling-down") return "cooling-down";
  if (input.budget) {
    if (
      input.budget.maxAttempts !== undefined &&
      (input.budget.attemptsUsed ?? 0) >= input.budget.maxAttempts
    ) {
      return "attempts-exhausted";
    }
    const { usd } = observed.price;
    if (usd !== null && usd > input.budget.usd) return "over-budget";
    if (observed.price.state === "unknown" && input.budget.maxAttempts === undefined)
      return "price-unknown";
  }
  return null;
}

interface Row {
  order: number;
  option: RouteOption;
}

const rate = (o: RouteOption) => [o.evidence.successes ?? 0, o.evidence.samples ?? 1] as const;

/** `adaptive` ranks by failures, capacity, evidence, headroom and price.
 *  `approved` keeps the audit router's order: fresh capacity first, then the
 *  approved order. Both run every filter; only the order of survivors differs. */
export type Ranking = "adaptive" | "approved";

/** Lexicographic ranking. A comparative key applies only when every eligible
 *  option has comparable data for it; otherwise the approved order decides. */
function rank(rows: Row[], ranking: Ranking): RankKey[] {
  const options = rows.map((row) => row.option);
  const all = (test: (o: RouteOption) => boolean) => options.length > 1 && options.every(test);
  const keys: RankKey[] = ranking === "approved" ? ["capacity"] : ["recent-failure", "capacity"];
  if (ranking === "adaptive") {
    if (all((o) => o.evidence.state === "fresh")) keys.push("evidence");
    if (all((o) => o.capacity.state === "fresh")) keys.push("headroom");
    if (all((o) => o.price.usd !== null)) keys.push("price");
  }
  keys.push("order");
  const compare: Record<RankKey, (a: Row, b: Row) => number> = {
    "recent-failure": (a, b) =>
      Number(a.option.failure.state !== "none") - Number(b.option.failure.state !== "none"),
    capacity: (a, b) =>
      Number(a.option.capacity.state !== "fresh") - Number(b.option.capacity.state !== "fresh"),
    evidence: (a, b) => {
      const [as, an] = rate(a.option);
      const [bs, bn] = rate(b.option);
      const diff = BigInt(bs) * BigInt(an) - BigInt(as) * BigInt(bn);
      return diff > 0n ? 1 : diff < 0n ? -1 : 0;
    },
    headroom: (a, b) =>
      Math.floor((b.option.capacity.remaining ?? 0) / HEADROOM_BAND) -
      Math.floor((a.option.capacity.remaining ?? 0) / HEADROOM_BAND),
    price: (a, b) => (a.option.price.usd ?? 0) - (b.option.price.usd ?? 0),
    order: (a, b) => a.order - b.order,
  };
  rows.sort((a, b) => {
    for (const key of keys) {
      const result = compare[key](a, b);
      if (result !== 0) return result;
    }
    return 0;
  });
  // Report the key that decided each adjacent pair. A single option keeps the approved order.
  const deciding = new Set<RankKey>();
  rows.forEach((row, index) => {
    const before = rows[index - 1];
    const key = before && keys.find((candidate) => compare[candidate](before, row) !== 0);
    if (key) deciding.add(key);
  });
  return deciding.size ? keys.filter((key) => deciding.has(key)) : ["order"];
}

function candidateRows(input: Input) {
  const rows: { target: z.infer<typeof Target>; family: RouteOption["family"]; pool: Pool }[] = [];
  for (const { harness, model } of projectCandidates[input.stage]) {
    const accounts = new Set<string>();
    for (const entry of [...(input.policy?.allowed ?? []), ...input.installs])
      if (entry.harness === harness && entry.models.includes(model)) accounts.add(entry.account);
    const { family, pool } = seatOf(harness, model);
    for (const account of [...accounts].sort())
      rows.push({ target: { harness, model, account }, family, pool });
  }
  return rows;
}

function projectDenial(input: Input): z.infer<typeof ProjectDenial> | null {
  const blocked = policyBlock(input);
  if (blocked) return blocked;
  return input.policy ? scopePermits(input.policy.scope, input.workload, input.data) : null;
}

function heldOption(
  harness: RouteOption["harness"],
  model: string,
  reason: ReasonCode,
): RouteOption {
  const { family, pool } = seatOf(harness, model);
  return {
    rank: null,
    status: "skipped",
    reason,
    detail: REASONS[reason],
    harness,
    model,
    account: null,
    family,
    pool,
    capacity: { state: "unknown", remaining: null, ageMs: null },
    evidence: { state: "unknown", samples: null, successes: null, ageMs: null },
    price: { state: "unknown", usd: null },
    failure: { state: "none", ageMs: null, retryInMs: null },
  };
}

export function decideRoute(raw: unknown, ranking: Ranking = "adaptive"): RouteDecision {
  const input = RouteDecisionInput.parse(raw);
  const base = {
    version: 1 as const,
    asOf: input.now,
    stage: input.stage,
    workload: input.workload,
    data: input.data,
    adaptive: false as const,
  };
  const hold = (outcome: RouteOutcome): RouteDecision => ({
    ...base,
    outcome,
    rankedBy: [],
    options: projectCandidates[input.stage].map(({ harness, model }) =>
      heldOption(harness, model, outcome.reason),
    ),
  });
  // A project denial wins over every other input, including a pin or a dispatch record.
  const denial = projectDenial(input);
  if (denial) return hold({ kind: "denied", reason: denial });
  // An attempt that may have reached a provider is never raced or repeated.
  if (input.previous?.state === "interrupted") {
    if (input.previous.reconciliation === "unknown")
      return hold({ kind: "reconcile", reason: "reconcile" });
    if (input.previous.reconciliation === "executed")
      return hold({ kind: "already-dispatched", reason: "already-dispatched" });
  }
  if (input.pin && !projectCandidates[input.stage].some(({ model }) => model === input.pin)) {
    return {
      ...base,
      outcome: { kind: "manual", reason: "unsupported" },
      rankedBy: [],
      options: [],
    };
  }

  const { eligible, skipped } = evaluate(input);
  const rankedBy = rank(eligible, ranking);
  eligible.forEach(({ option }, index) => {
    option.rank = index + 1;
  });
  const outcome = choose(input, eligible[0]?.option, skipped);
  return {
    ...base,
    outcome,
    rankedBy: eligible.length ? rankedBy : [],
    options: [...eligible.map((row) => row.option), ...skipped],
  };
}

function evaluate(input: Input) {
  const candidates = candidateRows(input);
  // The approval covers the highest-ranked approved model that the pin and
  // independence rules leave open. Fallback past it needs `policy.fallback`.
  const firstApproved = candidates.find(
    ({ target, family }) =>
      (input.pin === undefined || target.model === input.pin) &&
      input.author !== family &&
      !input.coAuthors?.includes(family) &&
      listed(input.policy?.allowed, target),
  )?.target.model;

  const eligible: Row[] = [];
  const skipped: RouteOption[] = [];
  candidates.forEach(({ target, family, pool }, order) => {
    const observed = observe(input, target.harness, target.model, target.account);
    const capacity = listed(input.installs, target)
      ? observed.capacity
      : { state: "unavailable" as const, remaining: null, ageMs: null };
    const reason = skipReason(input, target, family, firstApproved, observed);
    const option: RouteOption = {
      rank: null,
      status: reason ? "skipped" : "eligible",
      reason: reason ?? "eligible",
      detail: REASONS[reason ?? "eligible"],
      ...target,
      family,
      pool,
      ...observed,
      capacity,
    };
    if (reason) skipped.push(option);
    else eligible.push({ order, option });
  });
  return { eligible, skipped };
}

function choose(input: Input, top: RouteOption | undefined, skipped: RouteOption[]): RouteOutcome {
  if (!top) {
    // A pinned model that fails a filter stops the decision. Nothing substitutes for it.
    if (input.pin) {
      const pinned = skipped.filter((option) => option.model === input.pin);
      const preferred = pinned.find((option) => option.reason !== "denied") ?? pinned[0];
      if (preferred) return { kind: "manual", reason: preferred.reason };
      const candidate = projectCandidates[input.stage].find(({ model }) => model === input.pin);
      if (candidate) {
        const { family } = seatOf(candidate.harness, candidate.model);
        if (input.author === family) return { kind: "manual", reason: "author" };
        if (input.coAuthors?.includes(family)) return { kind: "manual", reason: "co-author" };
        return { kind: "manual", reason: "denied" };
      }
    }
    return { kind: "manual", reason: "no-eligible" };
  }
  const reason = input.pin ? "pinned" : "selected";
  top.status = "selected";
  top.reason = reason;
  top.detail = REASONS[reason];
  const { harness, model, account, family, pool } = top;
  const selected = { harness, model, account, family, pool };
  // An approval requirement attaches to the decision, not to one option, so
  // moving past a failed option never drops it.
  return input.requireApproval
    ? { kind: "needs-approval", reason, selected }
    : { kind: "review", reason, selected };
}
