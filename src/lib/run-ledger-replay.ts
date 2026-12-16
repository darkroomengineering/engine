// Replay of the run ledger's append-only log.
//
// `ledger.jsonl` is the one durable source. Each line is either a full
// snapshot (`RunLedgerEntrySchema`, which resets that run) or an event
// (`RunLedgerEventSchema`, which applies a patch). `runs/<runId>.json` is a
// cache derived from this replay and is never read back as the truth.
//
// Commit rule: a line counts once it ends in "\n". A final fragment without
// one is an interrupted write and is ignored; anything unreadable before the
// last line is damage and fails loudly.

import { createHash } from "node:crypto";
import {
  type ModelUsage,
  type RunEventIdentity,
  type RunLedgerEntry,
  RunLedgerEntrySchema,
  type RunLedgerEvent,
  type RunLedgerEventPatch,
  RunLedgerEventSchema,
  type RunLedgerPatch,
  type RunUsage,
} from "../schemas/run-ledger.ts";

export type LedgerRecord =
  | { readonly kind: "snapshot"; readonly line: number; readonly entry: RunLedgerEntry }
  | { readonly kind: "event"; readonly line: number; readonly event: RunLedgerEvent };

export interface ParsedLedger {
  readonly records: readonly LedgerRecord[];
  /** Length of the committed prefix of the text. Anything after it is a torn
   *  final write that must be cut before the next append. */
  readonly committedLength: number;
  /** True when the last committed record lacks its newline and the next
   *  append must add one first. */
  readonly needsNewline: boolean;
}

export interface ReplayState {
  readonly runs: Map<string, RunLedgerEntry>;
  /** eventId → payload digest of every event already applied. */
  readonly events: Map<string, string>;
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
  const event = RunLedgerEventSchema.safeParse(raw);
  if (event.success) return { kind: "event", line: lineNumber, event: event.data };
  const entry = RunLedgerEntrySchema.safeParse(raw);
  if (entry.success) return { kind: "snapshot", line: lineNumber, entry: entry.data };
  return null;
}

/** Parse ledger text. Throws RunLedgerDamagedError for an unreadable line
 *  that is followed by more data. */
export function parseLedgerText(text: string): ParsedLedger {
  const records: LedgerRecord[] = [];
  const lines = text.split("\n");
  const last = lines.length - 1;
  let offset = 0;
  for (let i = 0; i <= last; i++) {
    const line = lines[i] ?? "";
    const isTail = i === last;
    if (line.trim() !== "") {
      const record = parseRecord(line, i + 1);
      if (record) {
        records.push(record);
      } else if (isTail) {
        return { records, committedLength: offset, needsNewline: false };
      } else {
        throw new RunLedgerDamagedError(i + 1, "unreadable record before the end of the log");
      }
    }
    offset += line.length + (isTail ? 0 : 1);
  }
  return {
    records,
    committedLength: text.length,
    needsNewline: text.length > 0 && !text.endsWith("\n"),
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [key, v] of entries) {
      if (v !== undefined) out[key] = canonical(v);
    }
    return out;
  }
  return value;
}

/** Digest of what an event says, ignoring when it was written, so an
 *  identical redelivery at a later time matches. */
export function patchDigest(patch: RunLedgerPatch): string {
  const { updatedAt: _ignored, ...content } = patch;
  return createHash("sha256")
    .update(JSON.stringify(canonical(content)))
    .digest("hex");
}

/** Stable identity for an event, or a one-off identity when the caller has
 *  none (every such delivery counts, as before identities existed). */
export function runEventId(runId: string, identity: RunEventIdentity | undefined): string {
  return identity
    ? `${runId}/${identity.attemptId}/${identity.type}`
    : `${runId}/once/${crypto.randomUUID()}`;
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
  for (const m of [...existing.models, ...incoming.models]) {
    const key = `${m.provider}\0${m.model}`;
    const prev = modelMap.get(key);
    if (!prev) {
      modelMap.set(key, { ...m });
    } else {
      const mergedCost =
        prev.costUsd !== undefined || m.costUsd !== undefined
          ? (prev.costUsd ?? 0) + (m.costUsd ?? 0)
          : undefined;
      modelMap.set(key, {
        provider: prev.provider,
        model: prev.model,
        inputTokens: prev.inputTokens + m.inputTokens,
        outputTokens: prev.outputTokens + m.outputTokens,
        cachedTokens: prev.cachedTokens + m.cachedTokens,
        ...(mergedCost !== undefined ? { costUsd: mergedCost } : {}),
      });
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

/** Apply one already-sanitized patch to a run. `patch.updatedAt` is the
 *  event's time, so replay produces the same entry every time. */
export function applyRunPatch(
  existing: RunLedgerEntry | null,
  runId: string,
  patch: RunLedgerEventPatch,
): RunLedgerEntry {
  const metadata =
    existing?.metadata || patch.metadata
      ? { ...(existing?.metadata ?? {}), ...(patch.metadata ?? {}) }
      : undefined;
  return RunLedgerEntrySchema.parse({
    schemaVersion: 1,
    runId,
    createdAt: existing?.createdAt ?? patch.updatedAt,
    updatedAt: patch.updatedAt,
    trigger: patch.trigger ?? existing?.trigger ?? { kind: "manual" },
    repo: patch.repo ?? existing?.repo,
    branch: patch.branch ?? existing?.branch,
    worktree: patch.worktree ?? existing?.worktree,
    prUrl: patch.prUrl ?? existing?.prUrl,
    steps: [...(existing?.steps ?? []), ...(patch.steps ?? [])],
    proofReceipts: [...(existing?.proofReceipts ?? []), ...(patch.proofReceipts ?? [])],
    artifacts: [...(existing?.artifacts ?? []), ...(patch.artifacts ?? [])],
    usage: mergeUsage(existing?.usage, patch.usage),
    outcome: patch.outcome ?? existing?.outcome ?? "in_progress",
    summary: patch.summary ?? existing?.summary,
    sessionId: patch.sessionId ?? existing?.sessionId,
    metadata,
  });
}

/** Fold parsed records into the current state of every run. A repeated event
 *  with the same payload is skipped; one with a different payload can only be
 *  written outside the ledger's lock, so replay refuses to guess. */
export function replayRecords(records: readonly LedgerRecord[]): ReplayState {
  const runs = new Map<string, RunLedgerEntry>();
  const events = new Map<string, string>();
  for (const record of records) {
    if (record.kind === "snapshot") {
      runs.set(record.entry.runId, record.entry);
      continue;
    }
    const { event } = record;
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
    if (patchDigest(event.patch) !== event.digest) {
      throw new RunLedgerDamagedError(
        record.line,
        `event ${event.eventId} does not match its digest`,
      );
    }
    events.set(event.eventId, event.digest);
    runs.set(event.runId, applyRunPatch(runs.get(event.runId) ?? null, event.runId, event.patch));
  }
  return { runs, events };
}
