// Review finding ledger: findings and their evidence kept across revisions,
// restarts, model handoffs and worktrees.
//
// A finding's identity is scoped to one project (the Git directory every
// worktree shares) and excludes the line number, so the same finding seen from
// a second worktree, or after its line moved, keeps one history. Every event is
// appended to one JSONL file per project and never rewritten.
//
// Clearance never travels on identity alone. A refutation, supersession or
// verified fix clears a blocker only for the exact revision, diff digest and review
// policy it was made against, and only while its reviewer is still independent
// of the author and not excluded. Changed bytes, another policy or another
// project leave the blocker open. A dispute without evidence clears nothing,
// conflicting verdicts block, and a finding observed again after clearance
// reopens as a regression.

import { appendFile, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { runGit } from "./git.ts";
import { withStateLock } from "./hook-runtime.ts";
import { claudePath, sha256 } from "./platform.ts";
import { FAMILIES, type Family, storable } from "./review-reuse.ts";
import { z } from "./schema.ts";

const HEX64 = /^[0-9a-f]{64}$/;
const REVISION = /^(?:[0-9a-f]{7,64}|unborn)$/;
/** A ledger larger than this is not read; the gate then fails closed. */
export const MAX_LEDGER_BYTES = 4 * 1024 * 1024;
/** The Programa read model never lists more findings than this. */
export const EXPORT_CAP = 200;
const EXPORT_DEFAULT = 50;

const Digest = z.string().regex(HEX64);
const Text = z.string().trim().min(1).refine(storable, "Cannot store sensitive review text.");
const Actor = z.strictObject({ family: z.enum(FAMILIES), model: Text });
const Evidence = z.strictObject({
  kind: z.enum(["quote", "trace", "test", "repro"]),
  /** Where it was found: `path:line`, a test name or a command. */
  ref: Text,
  text: Text,
});
export type Evidence = z.infer<typeof Evidence>;
export type Severity = "critical" | "warning" | "suggestion";

const Base = {
  v: z.literal(1),
  at: z.iso.datetime(),
  project: Digest,
  findingId: Digest,
  /** The commit the event was made against. */
  revision: z.string().regex(REVISION),
  /** Digest of the exact patch bytes the event was made against. */
  diffDigest: Digest,
  /** Digest of the review policy (routing code, checklist) in force. */
  policy: Digest,
  actor: Actor,
};

const EventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...Base,
    kind: z.literal("observed"),
    sourceRevision: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
      .optional(),
    severity: z.enum(["critical", "warning", "suggestion"]),
    rule: Text,
    path: Text,
    line: z.number().int().positive(),
    title: Text,
    evidence: z.array(Evidence).min(1),
    author: z.enum(FAMILIES),
    excluded: z.array(z.enum(FAMILIES)),
  }),
  z.strictObject({
    ...Base,
    kind: z.literal("verdict"),
    verdict: z.enum(["confirmed", "refuted", "superseded", "disputed"]),
    reason: Text,
    evidence: z.array(Evidence),
    supersededBy: Digest.optional(),
  }),
  z.strictObject({ ...Base, kind: z.literal("fix-claimed"), evidence: z.array(Evidence).min(1) }),
  z.strictObject({ ...Base, kind: z.literal("fix-verified"), evidence: z.array(Evidence).min(1) }),
]);
export type LedgerEvent = z.infer<typeof EventSchema>;
type Observed = Extract<LedgerEvent, { kind: "observed" }>;

/** What the caller is reviewing now. Clearance is judged against this. */
export interface ReviewContext {
  project: string;
  revision: string;
  diffDigest: string;
  policy: string;
  author: Family;
  excluded: Family[];
}

export type FindingStatus =
  | "open"
  | "confirmed"
  | "disputed"
  | "conflicted"
  | "fix-claimed"
  | "refuted"
  | "superseded"
  | "fix-verified"
  /** Cleared once, but for other bytes or another policy: needs a fresh look. */
  | "stale-clearance";

export interface FindingView {
  id: string;
  severity: Severity;
  rule: string;
  path: string;
  line: number;
  title: string;
  status: FindingStatus;
  blocking: boolean;
  regression: boolean;
  /** Line moves seen since the first observation. */
  moves: number;
  firstRevision: string;
  lastRevision: string;
  events: number;
  updatedAt: string;
}

export type Integrity = "ok" | "damaged" | "oversize";

export interface Ledger {
  integrity: Integrity;
  events: LedgerEvent[];
}

export class LedgerError extends Error {}

const CLEARED: ReadonlySet<FindingStatus> = new Set(["refuted", "superseded", "fix-verified"]);

// ---------------------------------------------------------------------------
// Identity

/** Project identity: the realpath of the Git directory all worktrees share. */
export async function projectId(cwd: string): Promise<string> {
  const common = await runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd,
    throwOnFailure: true,
  });
  return sha256(`project:${await realpath(common)}`);
}

const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
const ruleKey = (rule: string) => normalize(rule).toLowerCase();

/** Stable finding identity. The line number is left out so a moved line keeps
 *  its history; the quoted anchor line ties it to the code it is about. */
export function findingId(input: {
  project: string;
  rule: string;
  path: string;
  anchor: string;
}): string {
  return sha256(
    JSON.stringify({
      v: 1,
      project: input.project,
      rule: ruleKey(input.rule),
      path: input.path,
      anchor: normalize(input.anchor),
    }),
  );
}

// ---------------------------------------------------------------------------
// Pure derivation

/** A reviewer may clear a finding only when it is independent of the change's
 *  author, of the context's author and exclusions, and of whoever claimed it. */
function independent(reviewer: Family, observed: Observed, ctx: ReviewContext, others: Family[]) {
  const barred = new Set<Family>([
    observed.author,
    ...observed.excluded,
    ctx.author,
    ...ctx.excluded,
    ...others,
  ]);
  return !barred.has(reviewer);
}

const sameBytes = (event: LedgerEvent, ctx: ReviewContext) =>
  event.project === ctx.project &&
  event.revision === ctx.revision &&
  event.diffDigest === ctx.diffDigest &&
  event.policy === ctx.policy;

function deriveOne(
  events: LedgerEvent[],
  ctx: ReviewContext,
  ids: Set<string>,
): FindingView | null {
  const observations = events.filter((e): e is Observed => e.kind === "observed");
  const first = observations[0];
  const latest = observations.at(-1);
  if (!first || !latest) return null;

  // History since the last observation that followed a clearance: a later
  // observation of a cleared finding is a regression and starts over.
  let start = 0;
  let regression = false;
  let clearedAt = -1;
  events.forEach((event, index) => {
    if (event.kind === "verdict" && (event.verdict === "refuted" || event.verdict === "superseded"))
      clearedAt = index;
    if (event.kind === "fix-verified") clearedAt = index;
    if (event.kind === "observed" && clearedAt >= 0 && index > clearedAt) {
      start = index;
      regression = true;
      clearedAt = -1;
    }
  });
  const window = events.slice(start);
  const claimers = window.filter((e) => e.kind === "fix-claimed").map((e) => e.actor.family);
  const excluded = observations.flatMap((o) => [o.author, ...o.excluded]);
  const valid = (event: LedgerEvent) =>
    sameBytes(event, ctx) &&
    independent(event.actor.family, first, ctx, [...excluded, ...claimers]);

  const verdicts = window.filter((e) => e.kind === "verdict");
  const current = verdicts.filter((e) => sameBytes(e, ctx));
  const confirmed = current.some((e) => e.verdict === "confirmed");
  const refuted = current.some((e) => e.verdict === "refuted" && valid(e) && e.evidence.length > 0);
  const superseded = current.some(
    (e) =>
      e.verdict === "superseded" &&
      valid(e) &&
      e.evidence.length > 0 &&
      e.supersededBy !== undefined &&
      ids.has(e.supersededBy),
  );
  const verified = window.some((e) => e.kind === "fix-verified" && valid(e));
  const clearedElsewhere = window.some(
    (e) =>
      ((e.kind === "verdict" && (e.verdict === "refuted" || e.verdict === "superseded")) ||
        e.kind === "fix-verified") &&
      !sameBytes(e, ctx),
  );

  let status: FindingStatus;
  if (confirmed && (refuted || verified || superseded)) status = "conflicted";
  else if (verified) status = "fix-verified";
  else if (refuted) status = "refuted";
  else if (superseded) status = "superseded";
  else if (confirmed) status = "confirmed";
  else if (window.some((e) => e.kind === "fix-claimed" && sameBytes(e, ctx)))
    status = "fix-claimed";
  else if (current.some((e) => e.verdict === "disputed" || e.verdict === "refuted"))
    status = "disputed";
  else if (clearedElsewhere) status = "stale-clearance";
  else status = "open";

  const lines = new Set(observations.map((o) => o.line));
  const severity = observations.some((o) => o.severity === "critical")
    ? "critical"
    : latest.severity;
  const last = events.at(-1) ?? latest;
  return {
    id: first.findingId,
    severity,
    rule: first.rule,
    path: latest.path,
    line: latest.line,
    title: latest.title,
    status,
    blocking: severity === "critical" && !CLEARED.has(status),
    regression,
    moves: lines.size - 1,
    firstRevision: first.revision,
    lastRevision: last.revision,
    events: events.length,
    updatedAt: last.at,
  };
}

/** Every finding of the context's project, as it stands for that context. */
export function deriveFindings(events: LedgerEvent[], ctx: ReviewContext): FindingView[] {
  const byId = new Map<string, LedgerEvent[]>();
  for (const event of events) {
    if (event.project !== ctx.project) continue;
    const list = byId.get(event.findingId) ?? [];
    list.push(event);
    byId.set(event.findingId, list);
  }
  const ids = new Set(byId.keys());
  return [...byId.values()]
    .map((list) => deriveOne(list, ctx, ids))
    .filter((view): view is FindingView => view !== null);
}

/** Whether the context may proceed: no open blocker, and a ledger that was
 *  read whole. A damaged or oversize ledger fails closed. */
export function gate(ledger: Ledger, ctx: ReviewContext, precomputed?: readonly FindingView[]) {
  const findings = precomputed ?? deriveFindings(ledger.events, ctx);
  const blockers = findings.filter((f) => f.blocking);
  return {
    pass: ledger.integrity === "ok" && blockers.length === 0,
    integrity: ledger.integrity,
    blockers,
  };
}

// ---------------------------------------------------------------------------
// Append-time checks

function validationIndex() {
  const observations = new Map<string, { rule: string; barred: Set<Family> }>();
  const claims = new Map<string, Map<string, string>>();
  const successors = new Map<string, Set<string>>();
  function accept(event: LedgerEvent): void {
    const observed = observations.get(event.findingId);
    if (event.kind === "observed") {
      if (event.sourceRevision && event.sourceRevision !== event.revision)
        throw new LedgerError("Source revision differs from the reviewed commit.");
      if (observed && ruleKey(observed.rule) !== ruleKey(event.rule))
        throw new LedgerError("Finding identity mismatch.");
      const barred = observed?.barred ?? new Set<Family>();
      barred.add(event.author);
      for (const family of event.excluded) barred.add(family);
      observations.set(event.findingId, { rule: event.rule, barred });
      claims.delete(event.findingId);
      return;
    }
    if (!observed) throw new LedgerError("No such finding in this project.");
    const { barred } = observed;
    if (event.kind === "verdict") {
      if (
        (event.verdict === "refuted" || event.verdict === "superseded") &&
        barred.has(event.actor.family)
      )
        throw new LedgerError("The author or an excluded family cannot clear its own finding.");
      if (event.verdict === "refuted" && event.evidence.length === 0) {
        throw new LedgerError("A rebuttal needs evidence and a reason; record it as disputed.");
      }
      if (event.verdict === "superseded") {
        const successor = event.supersededBy;
        if (!successor || !event.evidence.length || !observations.has(successor))
          throw new LedgerError("Superseded needs an observed successor and evidence.");
        const reachable = new Set([successor]);
        for (const id of reachable) {
          if (id === event.findingId) throw new LedgerError("Circular supersession.");
          for (const next of successors.get(id) ?? []) reachable.add(next);
        }
        const next = successors.get(event.findingId) ?? new Set<string>();
        next.add(successor);
        successors.set(event.findingId, next);
      }
      return;
    }
    const key = `${event.revision}:${event.diffDigest}`;
    if (event.kind === "fix-claimed") {
      const pending = claims.get(event.findingId) ?? new Map<string, string>();
      pending.set(key, event.policy);
      barred.add(event.actor.family);
      claims.set(event.findingId, pending);
    } else {
      const claim = claims.get(event.findingId)?.get(key);
      if (!claim) throw new LedgerError("Verification must name the exact fix revision and diff.");
      if (barred.has(event.actor.family)) {
        throw new LedgerError("A fix needs an eligible independent reviewer.");
      }
      if (claim !== event.policy) throw new LedgerError("The review policy changed since the fix.");
    }
  }
  return accept;
}

export function validateAppend(prior: LedgerEvent[], event: LedgerEvent): void {
  const accept = validationIndex();
  for (const entry of prior) if (entry.project === event.project) accept(entry);
  accept(EventSchema.parse(event));
}

// ---------------------------------------------------------------------------
// Storage

export const ledgerDir = () => claudePath("state", "review-findings");
const ledgerPath = (dir: string, project: string) => join(dir, `${project}.jsonl`);

async function loadLedger(
  project: string,
  dir: string,
  pending?: readonly LedgerEvent[],
): Promise<Ledger & { size?: number; separator?: string }> {
  if (!HEX64.test(project)) throw new LedgerError("Invalid project id.");
  const path = ledgerPath(dir, project);
  let text: string;
  try {
    const info = await stat(path);
    if (!info.isFile()) return { integrity: "damaged", events: [] };
    if (info.size > MAX_LEDGER_BYTES) return { integrity: "oversize", events: [] };
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    if (missing && pending && pending.length > 0) {
      const accept = validationIndex();
      for (const event of pending) accept(event);
    }
    return { integrity: missing ? "ok" : "damaged", events: [], size: 0, separator: "" };
  }
  let byteSize: number;
  try {
    text = await readFile(path, "utf8");
    byteSize = Buffer.byteLength(text);
    if (byteSize > MAX_LEDGER_BYTES) return { integrity: "oversize", events: [] };
  } catch {
    return { integrity: "damaged", events: [] };
  }
  const events: LedgerEvent[] = [];
  const accept = validationIndex();
  let integrity: Integrity = "ok";
  let start = 0;
  const len = text.length;
  while (start < len) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = len;
    const line = text.slice(start, end);
    start = end + 1;
    if (!line.trim()) continue;
    try {
      const parsed = EventSchema.safeParse(JSON.parse(line));
      if (!parsed.success || parsed.data.project !== project) {
        integrity = "damaged";
        continue;
      }
      accept(parsed.data);
      events.push(parsed.data);
    } catch {
      integrity = "damaged";
    }
  }
  if (integrity === "ok" && pending && pending.length > 0) {
    for (const event of pending) accept(event);
  }
  return {
    integrity,
    events,
    size: byteSize,
    separator: text && !text.endsWith("\n") ? "\n" : "",
  };
}

export async function readLedger(project: string, dir = ledgerDir()): Promise<Ledger> {
  const { integrity, events } = await loadLedger(project, dir);
  return { integrity, events };
}

/** Validate and append a batch of events for one project atomically under a
 *  single ledger lock, single load/validation pass, and single write. Never
 *  partially writes if any event fails schema, domain, or size checks. */
export async function appendEvents(
  inputs: readonly unknown[],
  dir = ledgerDir(),
): Promise<LedgerEvent[]> {
  if (inputs.length === 0) return [];
  const events: LedgerEvent[] = [];
  let project: string | undefined;
  for (const input of inputs) {
    const parsed = EventSchema.safeParse(input);
    if (!parsed.success) throw new LedgerError(`Invalid event: ${parsed.error.issues[0]?.message}`);
    if (project === undefined) project = parsed.data.project;
    else if (parsed.data.project !== project) {
      throw new LedgerError("All events in a batch must belong to the same project.");
    }
    events.push(parsed.data);
  }
  const targetProject = project;
  if (targetProject === undefined) return [];
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return withStateLock(
    `review-findings-${targetProject}`,
    async () => {
      const ledger = await loadLedger(targetProject, dir, events);
      if (ledger.integrity !== "ok" || ledger.size === undefined)
        throw new LedgerError(`The ledger is ${ledger.integrity}.`);
      const path = ledgerPath(dir, targetProject);
      const payload = `${ledger.separator}${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
      if (ledger.size + Buffer.byteLength(payload) > MAX_LEDGER_BYTES)
        throw new LedgerError("Review ledger size limit reached.");
      await appendFile(path, payload, {
        mode: 0o600,
      });
      return events;
    },
    dir,
  );
}

/** Validate and append one event under the ledger lock. Never rewrites. */
export async function appendEvent(input: unknown, dir = ledgerDir()): Promise<LedgerEvent> {
  const [event] = await appendEvents([input], dir);
  if (event === undefined) throw new LedgerError("Invalid event.");
  return event;
}

// ---------------------------------------------------------------------------
// Programa read model

/** A bounded summary for Programa: identities, states and digests only. No
 *  path, title, evidence, reason or patch text leaves the ledger. */
export function programaExport(
  ledger: Ledger,
  ctx: ReviewContext,
  now: Date,
  limit = EXPORT_DEFAULT,
) {
  if (!HEX64.test(ctx.project) || !HEX64.test(ctx.diffDigest) || !REVISION.test(ctx.revision))
    throw new LedgerError("Invalid review context.");
  const cap = Number.isFinite(limit)
    ? Math.max(1, Math.min(EXPORT_CAP, Math.floor(limit)))
    : EXPORT_DEFAULT;
  const findings = deriveFindings(ledger.events, ctx).sort(
    (a, b) =>
      Number(b.blocking) - Number(a.blocking) ||
      (b.updatedAt < a.updatedAt ? -1 : b.updatedAt > a.updatedAt ? 1 : 0),
  );
  let blocking = 0;
  let regressions = 0;
  let staleClearance = 0;
  let conflicted = 0;
  for (const f of findings) {
    if (f.blocking) blocking++;
    if (f.regression) regressions++;
    if (f.status === "stale-clearance") staleClearance++;
    else if (f.status === "conflicted") conflicted++;
  }
  return {
    version: 1 as const,
    generatedAt: now.toISOString(),
    project: ctx.project,
    revision: ctx.revision,
    diffDigest: ctx.diffDigest,
    integrity: ledger.integrity,
    pass: gate(ledger, ctx, findings).pass,
    totals: {
      findings: findings.length,
      blocking,
      regressions,
      staleClearance,
      conflicted,
    },
    findings: findings.slice(0, cap).map((f) => ({
      id: f.id,
      severity: f.severity,
      status: f.status,
      blocking: f.blocking,
      regression: f.regression,
      pathDigest: sha256(f.path),
      line: f.line,
      moves: f.moves,
      lastRevision: f.lastRevision,
      events: f.events,
      updatedAt: f.updatedAt,
    })),
    truncated: Math.max(0, findings.length - cap),
  };
}
