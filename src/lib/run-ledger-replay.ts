// Replay of the run ledger's append-only log.
//
// `ledger.jsonl` is the one durable source. Each line is either a full
// snapshot (`RunLedgerEntrySchema`, which resets that run) or an event
// (`RunLedgerEventSchema`, which applies a patch). `runs/<runId>.json` is a
// cache derived from this replay and is never read back as the truth.
//
// Commit rule: a line counts once it ends in "\n". A final fragment without
// one is an interrupted write and is ignored; an unreadable committed line is
// damage and fails loudly.

import { createHash } from "node:crypto";
import {
  type ModelUsage,
  type ProofReceipt,
  type RunArtifact,
  type RunEventIdentity,
  type RunFailure,
  type RunLedgerEntry,
  RunLedgerEntrySchema,
  type RunLedgerEvent,
  type RunLedgerEventPatch,
  RunLedgerEventSchema,
  type RunLedgerPatch,
  RunLedgerSnapshotSchema,
  type RunMetadata,
  type RunOutcome,
  type RunStep,
  type RunTrigger,
  type RunUsage,
} from "../schemas/run-ledger.ts";

export type LedgerRecord =
  | {
      readonly kind: "snapshot";
      readonly line: number;
      readonly entry: RunLedgerEntry;
      /** Written before replay existed (a bare entry, not an envelope). */
      readonly legacy: boolean;
    }
  | { readonly kind: "event"; readonly line: number; readonly event: RunLedgerEvent };

export interface ParsedLedger {
  readonly records: readonly LedgerRecord[];
  /** Length of the committed prefix of the text. Anything after it is an
   *  interrupted final write that must be cut before the next append. */
  readonly committedLength: number;
  /** Number of committed newline-terminated lines in the parsed prefix. */
  readonly lineCount: number;
}

export interface ReplayState {
  readonly runs: Map<string, RunLedgerEntry>;
  /** eventId → payload digest of every event already applied. */
  readonly events: Map<string, string>;
  /** Runs with at least one line from a replay-aware writer. */
  readonly migrated: Set<string>;
}

/** History that cannot be replayed without guessing. */
export class RunLedgerDamagedError extends Error {
  constructor(
    public readonly line: number,
    reason: string,
  ) {
    super(`Run ledger history is damaged at line ${line}: ${reason}`);
    this.name = "RunLedgerDamagedError";
  }
}

/** The same event identity arrived with a different payload. */
export class RunEventConflictError extends Error {
  constructor(public readonly eventId: string) {
    super(`Run ledger event ${eventId} was already recorded with a different payload`);
    this.name = "RunEventConflictError";
  }
}

function parseRecord(line: string, lineNumber: number): LedgerRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const tag = (raw as { record?: unknown }).record;
  if (tag === "event") {
    const event = RunLedgerEventSchema.safeParse(raw);
    return event.success ? { kind: "event", line: lineNumber, event: event.data } : null;
  }
  if (tag === "snapshot") {
    const snapshot = RunLedgerSnapshotSchema.safeParse(raw);
    return snapshot.success
      ? { kind: "snapshot", line: lineNumber, entry: snapshot.data.entry, legacy: false }
      : null;
  }
  if (tag === undefined) {
    const entry = RunLedgerEntrySchema.safeParse(raw);
    return entry.success
      ? { kind: "snapshot", line: lineNumber, entry: entry.data, legacy: true }
      : null;
  }
  return null;
}

/** Parse ledger text. The text after the last newline is uncommitted and
 *  ignored, even when it looks complete. Throws RunLedgerDamagedError for an
 *  unreadable committed line. */
export function parseLedgerText(text: string, startLine = 1): ParsedLedger {
  const committedLength = text.lastIndexOf("\n") + 1;
  const records: LedgerRecord[] = [];
  let pos = 0;
  let lineNumber = startLine;
  while (pos < committedLength) {
    const nl = text.indexOf("\n", pos);
    const end = nl === -1 || nl >= committedLength ? committedLength : nl;
    const line = text.slice(pos, end);
    if (line.trim() !== "") {
      const record = parseRecord(line, lineNumber);
      if (!record) throw new RunLedgerDamagedError(lineNumber, "unreadable record");
      records.push(record);
    }
    pos = end + 1;
    lineNumber++;
  }
  return { records, committedLength, lineCount: lineNumber - startLine };
}

function canonicalStringify(value: unknown, omitTopLevelKey?: string): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    let out = "[";
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out += ",";
      const item = value[i];
      out += item === undefined ? "null" : canonicalStringify(item);
    }
    return `${out}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  keys.sort();
  let out = "{";
  let first = true;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i] as string;
    if (omitTopLevelKey !== undefined && key === omitTopLevelKey) continue;
    const v = obj[key];
    if (v === undefined) continue;
    if (!first) out += ",";
    first = false;
    out += `${JSON.stringify(key)}:${canonicalStringify(v)}`;
  }
  return `${out}}`;
}

/** Compute both `patchDigest` and `patchSha256` in a single canonicalization
 *  pass over `patch` (every top-level field except `updatedAt` is identical). */
function patchDigests(patch: RunLedgerPatch): { digest: string; sha256: string } {
  const obj = patch as Record<string, unknown>;
  const keys = Object.keys(obj);
  keys.sort();
  let withoutUpdatedAt = "{";
  let withUpdatedAt = "{";
  let firstWithout = true;
  let firstWith = true;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i] as string;
    const v = obj[key];
    if (v === undefined) continue;
    const pair = `${JSON.stringify(key)}:${canonicalStringify(v)}`;
    if (!firstWith) withUpdatedAt += ",";
    firstWith = false;
    withUpdatedAt += pair;
    if (key !== "updatedAt") {
      if (!firstWithout) withoutUpdatedAt += ",";
      firstWithout = false;
      withoutUpdatedAt += pair;
    }
  }
  return {
    digest: createHash("sha256").update(`${withoutUpdatedAt}}`).digest("hex"),
    sha256: createHash("sha256").update(`${withUpdatedAt}}`).digest("hex"),
  };
}

/** Digest of what an event says, ignoring when it was written, so an
 *  identical redelivery at a later time matches. */
export function patchDigest(patch: RunLedgerPatch): string {
  return createHash("sha256").update(canonicalStringify(patch, "updatedAt")).digest("hex");
}

/** Digest of a whole patch, timestamp included, for integrity. */
export function patchSha256(patch: RunLedgerPatch): string {
  return createHash("sha256").update(canonicalStringify(patch)).digest("hex");
}

/** One-off ids use `~once`, which no attempt id can spell, so identified
 *  and one-off events never share an id. */
const ONE_OFF_SEGMENT = "~once";

/** Stable identity for an event, or a one-off identity when the caller has
 *  none (every such delivery counts). */
export function runEventId(runId: string, identity: RunEventIdentity | undefined): string {
  return identity
    ? `${runId}/${identity.attemptId}/${identity.type}`
    : `${runId}/${ONE_OFF_SEGMENT}/${crypto.randomUUID()}`;
}

/** Merge two RunUsage records by summing tokens, wallClockMs, costUsd, and
 *  per-provider/model breakdowns. */
export function mergeUsage(
  existing: RunUsage | undefined,
  incoming: RunUsage | undefined,
): RunUsage | undefined {
  if (!existing) return incoming;
  if (!incoming) return existing;

  const modelMap = new Map<string, ModelUsage>();
  for (const m of existing.models) {
    const key = `${m.provider}\0${m.model}`;
    const prev = modelMap.get(key);
    if (!prev) {
      modelMap.set(key, { ...m });
    } else {
      prev.inputTokens += m.inputTokens;
      prev.outputTokens += m.outputTokens;
      prev.cachedTokens += m.cachedTokens;
      if (prev.costUsd !== undefined || m.costUsd !== undefined) {
        prev.costUsd = (prev.costUsd ?? 0) + (m.costUsd ?? 0);
      }
    }
  }
  for (const m of incoming.models) {
    const key = `${m.provider}\0${m.model}`;
    const prev = modelMap.get(key);
    if (!prev) {
      modelMap.set(key, { ...m });
    } else {
      prev.inputTokens += m.inputTokens;
      prev.outputTokens += m.outputTokens;
      prev.cachedTokens += m.cachedTokens;
      if (prev.costUsd !== undefined || m.costUsd !== undefined) {
        prev.costUsd = (prev.costUsd ?? 0) + (m.costUsd ?? 0);
      }
    }
  }

  const wallClockMs =
    existing.wallClockMs !== undefined || incoming.wallClockMs !== undefined
      ? (existing.wallClockMs ?? 0) + (incoming.wallClockMs ?? 0)
      : undefined;
  const costUsd =
    existing.costUsd !== undefined || incoming.costUsd !== undefined
      ? (existing.costUsd ?? 0) + (incoming.costUsd ?? 0)
      : undefined;

  return {
    inputTokens: existing.inputTokens + incoming.inputTokens,
    outputTokens: existing.outputTokens + incoming.outputTokens,
    cachedTokens: existing.cachedTokens + incoming.cachedTokens,
    ...(wallClockMs !== undefined ? { wallClockMs } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
    models: [...modelMap.values()],
  };
}

interface WorkingUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  wallClockMs?: number;
  costUsd?: number;
  modelsByKey: Map<string, ModelUsage>;
}

interface WorkingRun {
  runId: string;
  createdAt: string;
  updatedAt: string;
  trigger: RunTrigger;
  repo?: string;
  branch?: string;
  worktree?: string;
  prUrl?: string;
  steps: RunStep[];
  proofReceipts: ProofReceipt[];
  artifacts: RunArtifact[];
  failures: RunFailure[];
  usage?: WorkingUsage;
  outcome: RunOutcome;
  summary?: string;
  sessionId?: string;
  metadata?: RunMetadata;
}

function initWorkingUsage(usage: RunUsage): WorkingUsage {
  const modelsByKey = new Map<string, ModelUsage>();
  for (const m of usage.models) {
    const key = `${m.provider}\0${m.model}`;
    const prev = modelsByKey.get(key);
    if (!prev) {
      modelsByKey.set(key, { ...m });
    } else {
      prev.inputTokens += m.inputTokens;
      prev.outputTokens += m.outputTokens;
      prev.cachedTokens += m.cachedTokens;
      if (prev.costUsd !== undefined || m.costUsd !== undefined) {
        prev.costUsd = (prev.costUsd ?? 0) + (m.costUsd ?? 0);
      }
    }
  }
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedTokens: usage.cachedTokens,
    ...(usage.wallClockMs !== undefined ? { wallClockMs: usage.wallClockMs } : {}),
    ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
    modelsByKey,
  };
}

function mergeUsageInPlace(target: WorkingUsage | undefined, incoming: RunUsage): WorkingUsage {
  if (!target) return initWorkingUsage(incoming);
  target.inputTokens += incoming.inputTokens;
  target.outputTokens += incoming.outputTokens;
  target.cachedTokens += incoming.cachedTokens;
  if (incoming.wallClockMs !== undefined) {
    target.wallClockMs = (target.wallClockMs ?? 0) + incoming.wallClockMs;
  }
  if (incoming.costUsd !== undefined) {
    target.costUsd = (target.costUsd ?? 0) + incoming.costUsd;
  }
  for (const m of incoming.models) {
    const key = `${m.provider}\0${m.model}`;
    const prev = target.modelsByKey.get(key);
    if (!prev) {
      target.modelsByKey.set(key, { ...m });
    } else {
      prev.inputTokens += m.inputTokens;
      prev.outputTokens += m.outputTokens;
      prev.cachedTokens += m.cachedTokens;
      if (prev.costUsd !== undefined || m.costUsd !== undefined) {
        prev.costUsd = (prev.costUsd ?? 0) + (m.costUsd ?? 0);
      }
    }
  }
  return target;
}

function initWorkingRun(
  existing: RunLedgerEntry | null,
  runId: string,
  fallbackCreatedAt: string,
): WorkingRun {
  if (!existing) {
    return {
      runId,
      createdAt: fallbackCreatedAt,
      updatedAt: fallbackCreatedAt,
      trigger: { kind: "manual" },
      steps: [],
      proofReceipts: [],
      artifacts: [],
      failures: [],
      outcome: "in_progress",
    };
  }
  return {
    runId,
    createdAt: existing.createdAt,
    updatedAt: existing.updatedAt,
    trigger: existing.trigger,
    ...(existing.repo !== undefined ? { repo: existing.repo } : {}),
    ...(existing.branch !== undefined ? { branch: existing.branch } : {}),
    ...(existing.worktree !== undefined ? { worktree: existing.worktree } : {}),
    ...(existing.prUrl !== undefined ? { prUrl: existing.prUrl } : {}),
    steps: [...existing.steps],
    proofReceipts: [...existing.proofReceipts],
    artifacts: [...existing.artifacts],
    failures: [...existing.failures],
    ...(existing.usage !== undefined ? { usage: initWorkingUsage(existing.usage) } : {}),
    outcome: existing.outcome,
    ...(existing.summary !== undefined ? { summary: existing.summary } : {}),
    ...(existing.sessionId !== undefined ? { sessionId: existing.sessionId } : {}),
    ...(existing.metadata !== undefined ? { metadata: { ...existing.metadata } } : {}),
  };
}

function applyPatchInPlace(target: WorkingRun, patch: RunLedgerEventPatch): void {
  target.updatedAt = patch.updatedAt;
  if (patch.trigger !== undefined) target.trigger = patch.trigger;
  if (patch.repo !== undefined) target.repo = patch.repo;
  if (patch.branch !== undefined) target.branch = patch.branch;
  if (patch.worktree !== undefined) target.worktree = patch.worktree;
  if (patch.prUrl !== undefined) target.prUrl = patch.prUrl;
  if (patch.steps !== undefined) {
    for (let i = 0; i < patch.steps.length; i++) target.steps.push(patch.steps[i] as RunStep);
  }
  if (patch.proofReceipts !== undefined) {
    for (let i = 0; i < patch.proofReceipts.length; i++) {
      target.proofReceipts.push(patch.proofReceipts[i] as ProofReceipt);
    }
  }
  if (patch.artifacts !== undefined) {
    for (let i = 0; i < patch.artifacts.length; i++) {
      target.artifacts.push(patch.artifacts[i] as RunArtifact);
    }
  }
  if (patch.failures !== undefined) {
    for (let i = 0; i < patch.failures.length; i++) {
      target.failures.push(patch.failures[i] as RunFailure);
    }
  }
  if (patch.usage !== undefined) {
    target.usage = mergeUsageInPlace(target.usage, patch.usage);
  }
  if (patch.outcome !== undefined) target.outcome = patch.outcome;
  if (patch.summary !== undefined) target.summary = patch.summary;
  if (patch.sessionId !== undefined) target.sessionId = patch.sessionId;
  if (patch.metadata !== undefined) {
    if (target.metadata === undefined) target.metadata = { ...patch.metadata };
    else Object.assign(target.metadata, patch.metadata);
  }
}

function finalizeWorkingRun(w: WorkingRun): RunLedgerEntry {
  const usage: RunUsage | undefined = w.usage
    ? {
        inputTokens: w.usage.inputTokens,
        outputTokens: w.usage.outputTokens,
        cachedTokens: w.usage.cachedTokens,
        ...(w.usage.wallClockMs !== undefined ? { wallClockMs: w.usage.wallClockMs } : {}),
        ...(w.usage.costUsd !== undefined ? { costUsd: w.usage.costUsd } : {}),
        models: [...w.usage.modelsByKey.values()],
      }
    : undefined;
  return RunLedgerEntrySchema.parse({
    schemaVersion: 1,
    runId: w.runId,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
    trigger: w.trigger,
    ...(w.repo !== undefined ? { repo: w.repo } : {}),
    ...(w.branch !== undefined ? { branch: w.branch } : {}),
    ...(w.worktree !== undefined ? { worktree: w.worktree } : {}),
    ...(w.prUrl !== undefined ? { prUrl: w.prUrl } : {}),
    steps: w.steps,
    proofReceipts: w.proofReceipts,
    artifacts: w.artifacts,
    failures: w.failures,
    ...(usage !== undefined ? { usage } : {}),
    outcome: w.outcome,
    ...(w.summary !== undefined ? { summary: w.summary } : {}),
    ...(w.sessionId !== undefined ? { sessionId: w.sessionId } : {}),
    ...(w.metadata !== undefined ? { metadata: w.metadata } : {}),
  });
}

/** Apply one already-sanitized patch to a run. `patch.updatedAt` is the
 *  event's time, so replay produces the same entry every time. */
export function applyRunPatch(
  existing: RunLedgerEntry | null,
  runId: string,
  patch: RunLedgerEventPatch,
): RunLedgerEntry {
  const working = initWorkingRun(existing, runId, patch.updatedAt);
  applyPatchInPlace(working, patch);
  return finalizeWorkingRun(working);
}

/** True when a run's cached copy may hold a newer state than the log. Only
 *  Engine before replay wrote the cache before the log, so this holds only
 *  while every log line for the run is a bare pre-replay snapshot. */
export function cacheMayLead(state: ReplayState, runId: string): boolean {
  return !state.migrated.has(runId);
}

function checkEvent(event: RunLedgerEvent, line: number): void {
  const { digest, sha256 } = patchDigests(event.patch);
  if (digest !== event.digest || sha256 !== event.patchSha256) {
    throw new RunLedgerDamagedError(line, `event ${event.eventId} does not match its digest`);
  }
  const prefix = event.identity
    ? `${event.runId}/${event.identity.attemptId}/${event.identity.type}`
    : `${event.runId}/${ONE_OFF_SEGMENT}/`;
  const matches = event.identity ? event.eventId === prefix : event.eventId.startsWith(prefix);
  if (!matches) {
    throw new RunLedgerDamagedError(
      line,
      `event ${event.eventId} does not match its run and identity`,
    );
  }
}

/** Fold parsed records onto an optional starting replay state. Working arrays
 *  and usage totals mutate in-place across events and each modified run is
 *  validated once at the end of replay. A repeated event with the same payload
 *  is skipped; one with a different payload throws RunLedgerDamagedError. */
export function applyReplayRecords(
  base: ReplayState | null,
  records: readonly LedgerRecord[],
): ReplayState {
  const runs = base ? new Map(base.runs) : new Map<string, RunLedgerEntry>();
  const events = base ? new Map(base.events) : new Map<string, string>();
  const migrated = base ? new Set(base.migrated) : new Set<string>();
  const working = new Map<string, WorkingRun>();

  for (const record of records) {
    if (record.kind === "snapshot") {
      runs.set(record.entry.runId, record.entry);
      working.delete(record.entry.runId);
      if (!record.legacy) migrated.add(record.entry.runId);
      continue;
    }
    const { event } = record;
    checkEvent(event, record.line);
    const seen = events.get(event.eventId);
    if (seen !== undefined) {
      if (seen !== event.digest) {
        throw new RunLedgerDamagedError(
          record.line,
          `event ${event.eventId} is recorded twice with different payloads`,
        );
      }
      continue;
    }
    events.set(event.eventId, event.digest);
    migrated.add(event.runId);
    let w = working.get(event.runId);
    if (!w) {
      w = initWorkingRun(runs.get(event.runId) ?? null, event.runId, event.patch.updatedAt);
      working.set(event.runId, w);
    }
    applyPatchInPlace(w, event.patch);
  }

  for (const [runId, w] of working) {
    runs.set(runId, finalizeWorkingRun(w));
  }
  return { runs, events, migrated };
}

/** Fold parsed records into the current state of every run. A repeated event
 *  with the same payload is skipped; one with a different payload can only be
 *  written outside the ledger's lock, so replay refuses to guess. */
export function replayRecords(records: readonly LedgerRecord[]): ReplayState {
  return applyReplayRecords(null, records);
}
