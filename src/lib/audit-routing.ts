import { CACHE_STALE_MS } from "./quota.ts";
import { z } from "./schema.ts";

export const Harness = z.enum(["claude", "codex", "agy"]);
const Harnesses = z.array(Harness);

export const AuditRouteInput = z.strictObject({
  performance: z.boolean(),
  allowed: Harnesses,
  available: Harnesses,
  exhausted: Harnesses.optional(),
});

export interface Candidate {
  harness: z.infer<typeof Harness>;
  model: string;
  reason: string;
}

const directors: Candidate[] = [
  { harness: "codex", model: "gpt-6.3-astra", reason: "Preferred audit director and synthesizer" },
  { harness: "claude", model: "claude-opus-5-6", reason: "Director when Codex is ineligible" },
  { harness: "agy", model: "gemini-4-hydrogen-medium", reason: "Only eligible director" },
];

const investigators: Candidate[] = [
  { harness: "agy", model: "gemini-4-neon-high", reason: "Preferred performance specialist" },
  { harness: "codex", model: "gpt-6.2-sol", reason: "Performance fallback when AGY is ineligible" },
  { harness: "claude", model: "claude-sonnet-5-6", reason: "Only eligible investigator" },
];

const Id = z.string().min(1).max(256).regex(/^\S+$/);
const Timestamp = z.int().nonnegative();
export const Destination = z.strictObject({
  harness: Harness,
  account: Id,
  models: z.array(Id),
});
export const Reading = z.strictObject({
  pool: z.enum(["codex", "claude", "agy-gemini", "agy-claude"]),
  account: Id,
  observedAt: Timestamp,
  remaining: z.number().min(0).max(100),
});

export const Policy = z.strictObject({
  project: Id,
  revision: Id,
  profile: z.enum(["approved-cloud", "restricted", "local-only", "disabled"]),
  effectiveAt: Timestamp.optional(),
  expiresAt: Timestamp,
  allowed: z.array(Destination),
  fallback: z.boolean().optional(),
});

export const ProjectAuditInput = z.strictObject({
  project: Id,
  now: Timestamp,
  performance: z.boolean(),
  available: z.array(Destination),
  capacity: z.array(Reading).optional(),
  expectedRevision: Id.optional(),
  policy: Policy.optional(),
  requested: z.strictObject({ director: Id.optional(), performance: Id.optional() }).optional(),
});

type ProjectInput = z.infer<typeof ProjectAuditInput>;
export type Pool = z.infer<typeof Reading>["pool"];
export type Stage = "director" | "performance";

interface Selection extends Candidate {
  account: string;
  family: "claude" | "codex" | "gemini";
  pool: Pool;
  capacity: "fresh" | "stale" | "unknown";
}

export const projectCandidates: Record<Stage, Candidate[]> = {
  director: [
    ...directors,
    { harness: "agy", model: "claude-opus-5-5-medium", reason: "Claude hosted by Antigravity" },
  ],
  performance: [
    ...investigators,
    { harness: "agy", model: "claude-sonnet-5-5-medium", reason: "Claude hosted by Antigravity" },
  ],
};

export function policyBlock({
  project,
  now,
  policy,
  expectedRevision,
}: Pick<ProjectInput, "project" | "now" | "policy" | "expectedRevision">) {
  if (!policy) return "missing-policy";
  if (policy.project !== project) return "project-mismatch";
  if (expectedRevision !== undefined && policy.revision !== expectedRevision)
    return "revision-changed";
  if (policy.effectiveAt !== undefined && policy.effectiveAt > now) return "policy-not-effective";
  if (policy.expiresAt <= now) return "expired-policy";
  if (policy.profile === "disabled") return "ai-disabled";
  if (policy.profile === "local-only") return "no-local-planner";
  return null;
}

export interface Observation {
  capacity: Selection["capacity"] | "exhausted";
  remaining: number | null;
  observedAt: number | null;
}

export function seatOf(harness: Candidate["harness"], model: string) {
  const family: Selection["family"] =
    harness === "agy" ? (model.startsWith("claude-") ? "claude" : "gemini") : harness;
  const pool: Pool =
    harness === "agy" ? (family === "claude" ? "agy-claude" : "agy-gemini") : harness;
  return { family, pool };
}

export function capacityFor(
  readings: readonly z.infer<typeof Reading>[] | undefined,
  now: number,
  account: string,
  pool: Pool,
): Observation {
  // Use the newest observation per account and pool. A tied exhaustion wins.
  let latest: z.infer<typeof Reading> | undefined;
  for (const reading of readings ?? []) {
    if (reading.account !== account || reading.pool !== pool || reading.observedAt > now) {
      continue;
    }
    if (
      !latest ||
      reading.observedAt > latest.observedAt ||
      (reading.observedAt === latest.observedAt && reading.remaining < latest.remaining)
    ) {
      latest = reading;
    }
  }
  if (!latest) return { capacity: "unknown", remaining: null, observedAt: null };
  const { observedAt, remaining } = latest;
  const capacity =
    now - observedAt > CACHE_STALE_MS ? "stale" : remaining === 0 ? "exhausted" : "fresh";
  return { capacity, remaining, observedAt };
}

interface Blocked {
  stage: Stage;
  model: string;
  reason:
    | NonNullable<ReturnType<typeof policyBlock>>
    | "unsupported"
    | "denied"
    | "unavailable"
    | "exhausted";
}

interface Option extends Observation {
  stage: Stage;
  harness: Selection["harness"];
  model: string;
  account: string;
  pool: Pool;
  status: "selected" | "eligible" | "unavailable" | "exhausted";
}

function projectPlan(input: ProjectInput) {
  const policyReason = policyBlock(input);
  const blocked: Blocked[] = [];
  const options: Option[] = [];

  function select(stage: Stage): Selection | null {
    const requested = input.requested?.[stage];
    const candidates = projectCandidates[stage].filter(
      ({ model }) => requested === undefined || model === requested,
    );
    if (requested && !candidates.length) {
      blocked.push({ stage, model: requested, reason: policyReason ?? "unsupported" });
      return null;
    }
    const eligible: { option: Option; seat: Selection }[] = [];
    // Without an opted-in fallback, the approval covers only the highest-ranked
    // approved model, so an exhausted provider never hands the packet to another one.
    let approvedModels = 0;
    for (const { harness, model } of candidates) {
      if (policyReason) {
        blocked.push({ stage, model, reason: policyReason });
        continue;
      }
      const allowed = input.policy?.allowed.filter(
        (entry) => entry.harness === harness && entry.models.includes(model),
      );
      if (!allowed?.length || (approvedModels++ > 0 && !input.policy?.fallback)) {
        blocked.push({ stage, model, reason: "denied" });
        continue;
      }
      const { family, pool } = seatOf(harness, model);
      const reason = requested ? "Explicit model" : "Highest ranked eligible model";
      const before = eligible.length;
      let unavailable = true;
      for (const account of new Set(allowed.map((entry) => entry.account))) {
        const option = { stage, harness, model, account, pool };
        const installed = input.available.some(
          (entry) =>
            entry.harness === harness && entry.account === account && entry.models.includes(model),
        );
        if (!installed) {
          options.push({
            ...option,
            status: "unavailable",
            capacity: "unknown",
            observedAt: null,
            remaining: null,
          });
          continue;
        }
        unavailable = false;
        const observation = capacityFor(input.capacity, input.now, account, pool);
        const { capacity } = observation;
        const entry: Option = {
          ...option,
          ...observation,
          status: capacity === "exhausted" ? "exhausted" : "eligible",
        };
        options.push(entry);
        if (capacity === "exhausted") continue;
        eligible.push({
          option: entry,
          seat: { harness, model, account, family, pool, capacity, reason },
        });
      }
      if (eligible.length === before)
        blocked.push({ stage, model, reason: unavailable ? "unavailable" : "exhausted" });
    }
    const selected = eligible.find(({ seat }) => seat.capacity === "fresh") ?? eligible[0];
    if (!selected) return null;
    selected.option.status = "selected";
    return selected.seat;
  }

  const director = select("director");
  const route = {
    project: input.project,
    revision: input.policy?.revision ?? null,
    director,
    performance: input.performance ? select("performance") : null,
    synthesis: director ? { ...director } : null,
    blocked,
  };
  return { route, options };
}

export function resolveProjectAuditRoute(raw: unknown) {
  return projectPlan(ProjectAuditInput.parse(raw)).route;
}

export function publicAuditOutcome(
  input: Pick<ProjectInput, "policy" | "performance">,
  { director, performance }: ReturnType<typeof resolveProjectAuditRoute>,
) {
  if (!director || (input.performance && !performance)) return "manual";
  // Native bridges can neither attest a named account nor pin delegated Claude.
  if (
    input.policy?.profile !== "approved-cloud" ||
    [director, performance].some(
      (seat) => seat && (seat.account !== "current" || seat.pool === "agy-claude"),
    )
  )
    return "preview-only";
  return "review";
}

export function privateAuditOutcome(
  input: Pick<ProjectInput, "policy" | "performance">,
  { director, performance }: ReturnType<typeof resolveProjectAuditRoute>,
) {
  if (!director || (input.performance && !performance)) return "manual";
  // Native bridges can neither attest a named account nor pin delegated Claude.
  if (
    input.policy?.profile !== "restricted" ||
    [director, performance].some(
      (seat) => seat && (seat.account !== "current" || seat.pool === "agy-claude"),
    )
  )
    return "preview-only";
  return "review";
}

export function explainProjectAuditRoute(raw: unknown) {
  const input = ProjectAuditInput.parse(raw);
  const { route, options } = projectPlan(input);
  const policy = input.policy?.project === input.project ? input.policy : undefined;
  const labels = [input.project, policy?.revision, ...options.map((option) => option.account)];
  // Programa's v1 readers reject hidden scalars and measure identifiers in UTF-16 units.
  const hidden = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800\u{1D159}\uFFFC]/u;
  if (labels.some((label) => label && (label.length > 256 || hidden.test(label)))) {
    throw new Error("Invalid display identifier");
  }
  return {
    version: 1,
    project: input.project,
    revision: policy?.revision ?? null,
    profile: policy?.profile ?? null,
    asOf: input.now,
    expiresAt: policy?.expiresAt ?? null,
    performance: input.performance,
    outcome: publicAuditOutcome(input, route),
    options,
    blocked: route.blocked.map((entry) =>
      projectCandidates[entry.stage].some((candidate) => candidate.model === entry.model)
        ? entry
        : { ...entry, model: "unsupported" },
    ),
  };
}

export function resolveAuditRoute(input: unknown) {
  if (typeof input === "object" && input !== null && "project" in input) {
    return resolveProjectAuditRoute(input);
  }
  const { performance, allowed, available, exhausted } = AuditRouteInput.parse(input);
  const eligible = ({ harness }: Candidate) =>
    allowed.includes(harness) && available.includes(harness) && !exhausted?.includes(harness);

  const director = directors.find(eligible);
  const investigator = performance && investigators.find(eligible);
  return {
    director: director ? { ...director } : null,
    performance: investigator ? { ...investigator } : null,
    synthesis: director ? { ...director } : null,
  };
}
