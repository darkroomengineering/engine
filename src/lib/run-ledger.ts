// Unified per-run telemetry ledger.
//
// Complements (does not replace) the per-session file-touch hook ledger
// (src/lib/session-ledger.ts): a Run Ledger entry records one end-to-end task
// run — trigger context, branch/worktree/PR links, step timings, proof-of-work
// receipts, produced artifacts, token/wall-clock/cost usage, and final outcome.
//
// Persistence layout under `<ledgerDir>` (default: `~/.claude/state/run-ledger`
// or `$ENGINE_RUN_LEDGER_DIR`):
//   ledger.jsonl            — the durable source: append-only snapshots and
//                             events, written under the ledger's SQLite writer
//                             lock and replayed by src/lib/run-ledger-replay.ts
//   ledger.checkpoint.json  — derived replay checkpoint with file stat metadata
//                             and a 4 KiB block-chain SHA-256 prefix digest for
//                             O(1) reads and tail-only recovery; never trusted
//                             when stat or prefix integrity checks fail
//   runs/<runId>.json       — cached latest state of one run, rewritten
//                             atomically (tmp + rename) after each append;
//                             derived, never trusted
//
// All persisted strings and metadata values pass through canonical secret
// redaction (reusing src/lib/redact.ts) before schema validation and disk I/O.

import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import {
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  type ArtifactKind,
  type ProofReceipt,
  RUN_ID_RE,
  type RunArtifact,
  type RunEventIdentity,
  RunEventIdentitySchema,
  type RunFailure,
  type RunLedgerEntry,
  type RunLedgerEntryInput,
  RunLedgerEntrySchema,
  type RunLedgerEvent,
  type RunLedgerPatch,
  type RunLedgerPatchInput,
  RunLedgerPatchSchema,
  type RunLedgerSnapshot,
  type RunMetadata,
  type RunMetadataValue,
  type RunOutcome,
  type RunStep,
  type RunTrigger,
  type RunUsage,
  type TriggerKind,
} from "../schemas/run-ledger.ts";
import { timestampId } from "./artifact-store.ts";
import { withStateLock } from "./hook-runtime.ts";
import { atomicWriteJson, readJsonOrNull } from "./json-io.ts";
import { claudePath, isoNow } from "./platform.ts";
import { computeSignatureKey } from "./problem-signature.ts";
import type { GateResult, ProbeName } from "./proof-of-work.ts";
import { PRIVATE_KEY_HEADER, redactSecrets } from "./redact.ts";
import { parseAttemptReceipt, RECEIPT_PREFIX } from "./run-attempts.ts";
import {
  applyReplayRecords,
  applyRunPatch,
  cacheMayLead,
  parseLedgerText,
  patchDigest,
  patchSha256,
  replayRecords,
  type ReplayState,
  RunEventConflictError,
  runEventId,
} from "./run-ledger-replay.ts";
import { costOf, priceFor, total } from "./token-usage.ts";

export const RUN_LEDGER_DIR = claudePath("state", "run-ledger");

const LEDGER_LOCK_NAME = "run-ledger";
const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g;
const URL_CREDENTIALS_RE = /([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;
const SENSITIVE_METADATA_KEY_RE =
  /(?:api[_-]?key|token|secret|password|passwd|auth(?:orization)?|credential|cookie|private[_-]?key)/i;

/** Resolve the active Run Ledger directory: explicit override > env > default. */
export function resolveLedgerDir(override?: string): string {
  if (override && override.trim() !== "") return resolve(override);
  const envDir = process.env.ENGINE_RUN_LEDGER_DIR?.trim();
  if (envDir) return resolve(envDir);
  return RUN_LEDGER_DIR;
}

export function runEntriesDir(dir?: string): string {
  return join(resolveLedgerDir(dir), "runs");
}

export function runEntryPath(runId: string, dir?: string): string {
  return join(runEntriesDir(dir), `${runId}.json`);
}

export function ledgerJsonlPath(dir?: string): string {
  return join(resolveLedgerDir(dir), "ledger.jsonl");
}

export function ledgerCheckpointPath(dir?: string): string {
  return join(resolveLedgerDir(dir), CHECKPOINT_FILENAME);
}

/** A runId is used directly as a filename (`runs/<runId>.json`) and must never
 *  escape the ledger directory or smuggle a secret prefix onto disk. */
export function isSafeRunId(id: unknown): id is string {
  if (typeof id !== "string") return false;
  if (!RUN_ID_RE.test(id) || id.startsWith(".")) return false;
  return redactSecrets(id) === id;
}

/** Generate a filesystem-safe, collision-resistant run ID. */
export function createRunId(prefix = "run", now: Date = new Date()): string {
  const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+|-+$/g, "") || "run";
  const suffix = crypto.randomUUID().slice(0, 8);
  return `${timestampId(`${safePrefix}-`, "-", now)}-${suffix}`;
}

/** Redact secrets, PEM private key blocks, and embedded URL credentials from a
 *  string before persisting it to the Run Ledger. Reuses src/lib/redact.ts. */
export function redactLedgerString(text: string): string {
  let out = text;
  if (PRIVATE_KEY_HEADER.test(out)) {
    out = out.replace(PRIVATE_KEY_BLOCK_RE, "[redacted-private-key]");
  }
  out = out.replace(URL_CREDENTIALS_RE, "$1$2:[redacted]@");
  return redactSecrets(out);
}

function redactOptional(value: string | undefined): string | undefined {
  return value === undefined ? undefined : redactLedgerString(value);
}

/** Redact metadata values. Any key whose name signals a credential or secret
 *  is unconditionally masked even if its value has no known token prefix. */
export function redactLedgerMetadata(metadata: RunMetadata): RunMetadata {
  const out: RunMetadata = {};
  for (const [key, value] of Object.entries(metadata)) {
    const safeKey = redactLedgerString(key);
    if (SENSITIVE_METADATA_KEY_RE.test(safeKey)) {
      out[safeKey] = "[redacted]";
      continue;
    }
    const nextValue: RunMetadataValue =
      typeof value === "string" ? redactLedgerString(value) : value;
    out[safeKey] = nextValue;
  }
  return out;
}

function redactTrigger(trigger: RunTrigger): RunTrigger {
  return {
    kind: trigger.kind,
    ...(trigger.ref !== undefined ? { ref: redactLedgerString(trigger.ref) } : {}),
    ...(trigger.url !== undefined ? { url: redactLedgerString(trigger.url) } : {}),
    ...(trigger.actor !== undefined ? { actor: redactLedgerString(trigger.actor) } : {}),
  };
}

function redactStep(step: RunStep): RunStep {
  return {
    name: redactLedgerString(step.name),
    status: step.status,
    ...(step.startedAt !== undefined ? { startedAt: step.startedAt } : {}),
    ...(step.endedAt !== undefined ? { endedAt: step.endedAt } : {}),
    ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
    ...(step.detail !== undefined ? { detail: redactLedgerString(step.detail) } : {}),
  };
}

function redactReceipt(receipt: ProofReceipt): ProofReceipt {
  return {
    gate: redactLedgerString(receipt.gate),
    verdict: receipt.verdict,
    ...(receipt.detail !== undefined ? { detail: redactLedgerString(receipt.detail) } : {}),
    ...(receipt.command !== undefined ? { command: redactLedgerString(receipt.command) } : {}),
    ...(receipt.recordedAt !== undefined ? { recordedAt: receipt.recordedAt } : {}),
  };
}

function redactArtifact(artifact: RunArtifact): RunArtifact {
  return {
    kind: artifact.kind,
    ...(artifact.path !== undefined ? { path: redactLedgerString(artifact.path) } : {}),
    ...(artifact.uri !== undefined ? { uri: redactLedgerString(artifact.uri) } : {}),
    ...(artifact.summary !== undefined ? { summary: redactLedgerString(artifact.summary) } : {}),
  };
}

function redactFailure(failure: RunFailure): RunFailure {
  return {
    signature: failure.signature,
    ...(failure.checkName !== undefined
      ? { checkName: redactLedgerString(failure.checkName) }
      : {}),
    ...(failure.command !== undefined ? { command: redactLedgerString(failure.command) } : {}),
    ...(failure.summary !== undefined ? { summary: redactLedgerString(failure.summary) } : {}),
    ...(failure.affectedFiles !== undefined
      ? { affectedFiles: failure.affectedFiles.map(redactLedgerString) }
      : {}),
    ...(failure.recordedAt !== undefined ? { recordedAt: failure.recordedAt } : {}),
  };
}

function redactUsage(usage: RunUsage): RunUsage {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cachedTokens: usage.cachedTokens,
    ...(usage.wallClockMs !== undefined ? { wallClockMs: usage.wallClockMs } : {}),
    ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
    models: usage.models.map((m) => ({
      provider: redactLedgerString(m.provider),
      model: redactLedgerString(m.model),
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cachedTokens: m.cachedTokens,
      ...(m.costUsd !== undefined ? { costUsd: m.costUsd } : {}),
    })),
  };
}

/** Validate and redact a full RunLedgerEntry before persistence. */
export function sanitizeRunLedgerEntry(input: RunLedgerEntryInput): RunLedgerEntry {
  if (!isSafeRunId(input.runId)) {
    throw new Error(`Invalid or unsafe runId: "${String(input.runId)}"`);
  }
  const parsed = RunLedgerEntrySchema.parse(input);
  const redacted: RunLedgerEntry = {
    schemaVersion: 1,
    runId: parsed.runId,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
    trigger: redactTrigger(parsed.trigger),
    ...(parsed.repo !== undefined ? { repo: redactOptional(parsed.repo) } : {}),
    ...(parsed.branch !== undefined ? { branch: redactOptional(parsed.branch) } : {}),
    ...(parsed.worktree !== undefined ? { worktree: redactOptional(parsed.worktree) } : {}),
    ...(parsed.prUrl !== undefined ? { prUrl: redactOptional(parsed.prUrl) } : {}),
    steps: parsed.steps.map(redactStep),
    proofReceipts: parsed.proofReceipts.map(redactReceipt),
    artifacts: parsed.artifacts.map(redactArtifact),
    failures: parsed.failures.map(redactFailure),
    ...(parsed.usage !== undefined ? { usage: redactUsage(parsed.usage) } : {}),
    outcome: parsed.outcome,
    ...(parsed.summary !== undefined ? { summary: redactOptional(parsed.summary) } : {}),
    ...(parsed.sessionId !== undefined ? { sessionId: redactOptional(parsed.sessionId) } : {}),
    ...(parsed.metadata !== undefined ? { metadata: redactLedgerMetadata(parsed.metadata) } : {}),
  };
  for (const [key, value] of Object.entries(redacted.metadata ?? {})) {
    if (key.startsWith(RECEIPT_PREFIX)) parseAttemptReceipt(key, value);
  }
  return RunLedgerEntrySchema.parse(redacted);
}

/** Validate and redact an incremental RunLedgerPatch before merging. */
export function sanitizeRunLedgerPatch(input: RunLedgerPatchInput): RunLedgerPatch {
  const parsed = RunLedgerPatchSchema.parse(input);
  const redacted: RunLedgerPatch = {
    ...(parsed.trigger !== undefined ? { trigger: redactTrigger(parsed.trigger) } : {}),
    ...(parsed.repo !== undefined ? { repo: redactOptional(parsed.repo) } : {}),
    ...(parsed.branch !== undefined ? { branch: redactOptional(parsed.branch) } : {}),
    ...(parsed.worktree !== undefined ? { worktree: redactOptional(parsed.worktree) } : {}),
    ...(parsed.prUrl !== undefined ? { prUrl: redactOptional(parsed.prUrl) } : {}),
    ...(parsed.steps !== undefined ? { steps: parsed.steps.map(redactStep) } : {}),
    ...(parsed.proofReceipts !== undefined
      ? { proofReceipts: parsed.proofReceipts.map(redactReceipt) }
      : {}),
    ...(parsed.artifacts !== undefined ? { artifacts: parsed.artifacts.map(redactArtifact) } : {}),
    ...(parsed.failures !== undefined ? { failures: parsed.failures.map(redactFailure) } : {}),
    ...(parsed.usage !== undefined ? { usage: redactUsage(parsed.usage) } : {}),
    ...(parsed.outcome !== undefined ? { outcome: parsed.outcome } : {}),
    ...(parsed.summary !== undefined ? { summary: redactOptional(parsed.summary) } : {}),
    ...(parsed.sessionId !== undefined ? { sessionId: redactOptional(parsed.sessionId) } : {}),
    ...(parsed.metadata !== undefined ? { metadata: redactLedgerMetadata(parsed.metadata) } : {}),
    ...(parsed.updatedAt !== undefined ? { updatedAt: parsed.updatedAt } : {}),
  };
  return RunLedgerPatchSchema.parse(redacted);
}

/** Estimate API-equivalent USD cost for a priced model using src/lib/token-usage.ts.
 *  Returns undefined when the model has no confirmed rate table entry. */
export function estimateModelCostUsd(
  model: string,
  tokens: { inputTokens: number; outputTokens: number; cachedTokens?: number },
): number | undefined {
  if (!priceFor(model)) return undefined;
  return total(
    costOf(model, {
      input: tokens.inputTokens,
      write5m: 0,
      write1h: 0,
      cacheRead: tokens.cachedTokens ?? 0,
      output: tokens.outputTokens,
    }),
  );
}

const PROBE_COMMANDS: Record<ProbeName, string> = {
  typecheck: "bun run typecheck",
  test: "bun run test",
  lint: "bun run lint",
  repro: "repro",
  "react-doctor": "npx react-doctor --score --no-telemetry",
  deslop: "npx deslop --json",
};

/** Convert proof-of-work GateResult items into schema-valid ProofReceipts. */
export function proofReceiptsFromGateResults(
  results: readonly GateResult[],
  recordedAt: string = isoNow(),
): ProofReceipt[] {
  return results.map((r) => ({
    gate: r.gate,
    verdict: r.status === "pass" ? "pass" : r.status === "fail" ? "fail" : "cannot_tell",
    command: redactLedgerString(r.command ?? PROBE_COMMANDS[r.gate]),
    ...(r.detail !== undefined ? { detail: redactLedgerString(r.detail) } : {}),
    recordedAt,
  }));
}

export interface RecordRunInput extends Omit<
  RunLedgerEntryInput,
  "runId" | "createdAt" | "updatedAt"
> {
  runId?: string;
  createdAt?: string;
  updatedAt?: string;
}

const CHECKPOINT_FILENAME = "ledger.checkpoint.json";
const CHECKPOINT_VERSION = 1;
const PREFIX_HASH_BLOCK_SIZE = 4096;
const EMPTY_BLOCK_CHAIN_HASH = "0".repeat(64);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const UINT_STR_RE = /^\d+$/;
const INT_STR_RE = /^-?\d+$/;
/** Guard window (ns) on non-darwin platforms where file timestamps can share a
 *  coarse kernel tick across back-to-back writes. Within this window of mtime,
 *  exact-size stat hits still verify the full prefix digest against disk. */
const COARSE_MTIME_GUARD_NS = 50_000_000n;
const MAX_MEMORY_CACHE_DIRS = 16;
const CACHE_READ_CONCURRENCY = 16;

interface PrefixDigestState {
  blockChainHash: string;
  tailBytes: Buffer;
}

interface CachedLedgerSnapshot {
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  byteOffset: number;
  lineCount: number;
  blockChainHash: string;
  tailBytes: Buffer;
  state: ReplayState;
}

interface LedgerCheckpointFile {
  version: typeof CHECKPOINT_VERSION;
  dev: string;
  ino: string;
  mtimeNs: string;
  ctimeNs: string;
  byteOffset: number;
  lineCount: number;
  blockChainHash: string;
  tailBytes: string;
  runs: [string, RunLedgerEntry][];
  events: [string, string][];
  migrated: string[];
}

interface LoadedLedger {
  state: ReplayState;
  byteOffset: number;
  lineCount: number;
  blockChainHash: string;
  tailBytes: Buffer;
}

const memoryCache = new Map<string, CachedLedgerSnapshot>();

function setMemoryCache(dir: string, entry: CachedLedgerSnapshot): void {
  memoryCache.delete(dir);
  memoryCache.set(dir, entry);
  while (memoryCache.size > MAX_MEMORY_CACHE_DIRS) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
}

function emptyReplayState(): ReplayState {
  return { runs: new Map(), events: new Map(), migrated: new Set() };
}

function cloneReplayState(state: ReplayState): ReplayState {
  const runs = new Map<string, RunLedgerEntry>();
  for (const [id, entry] of state.runs) {
    runs.set(id, structuredClone(entry));
  }
  return {
    runs,
    events: new Map(state.events),
    migrated: new Set(state.migrated),
  };
}

function advancePrefixDigest(prev: PrefixDigestState, chunk: Uint8Array): PrefixDigestState {
  if (chunk.length === 0) return prev;
  const combined =
    prev.tailBytes.length === 0
      ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
      : Buffer.concat([prev.tailBytes, chunk]);
  let hash = prev.blockChainHash;
  let offset = 0;
  while (offset + PREFIX_HASH_BLOCK_SIZE <= combined.length) {
    hash = createHash("sha256")
      .update(hash)
      .update(combined.subarray(offset, offset + PREFIX_HASH_BLOCK_SIZE))
      .digest("hex");
    offset += PREFIX_HASH_BLOCK_SIZE;
  }
  // Copy remainder so the cache never retains a slice of a large ledger buffer.
  const tailBytes = Buffer.from(combined.subarray(offset));
  return { blockChainHash: hash, tailBytes };
}

function computePrefixDigest(buf: Uint8Array): PrefixDigestState {
  return advancePrefixDigest(
    { blockChainHash: EMPTY_BLOCK_CHAIN_HASH, tailBytes: Buffer.alloc(0) },
    buf,
  );
}

function verifyPrefixDigest(
  prefixBuf: Uint8Array,
  expectedHash: string,
  expectedTail: Buffer,
): boolean {
  const actual = computePrefixDigest(prefixBuf);
  return actual.blockChainHash === expectedHash && actual.tailBytes.equals(expectedTail);
}

function parseCheckpointFile(raw: unknown): CachedLedgerSnapshot | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== CHECKPOINT_VERSION) return null;
  if (
    typeof obj.dev !== "string" ||
    !UINT_STR_RE.test(obj.dev) ||
    typeof obj.ino !== "string" ||
    !UINT_STR_RE.test(obj.ino) ||
    typeof obj.mtimeNs !== "string" ||
    !INT_STR_RE.test(obj.mtimeNs) ||
    typeof obj.ctimeNs !== "string" ||
    !INT_STR_RE.test(obj.ctimeNs)
  ) {
    return null;
  }
  if (
    typeof obj.byteOffset !== "number" ||
    !Number.isSafeInteger(obj.byteOffset) ||
    obj.byteOffset < 0 ||
    typeof obj.lineCount !== "number" ||
    !Number.isSafeInteger(obj.lineCount) ||
    obj.lineCount < 0
  ) {
    return null;
  }
  if (typeof obj.blockChainHash !== "string" || !SHA256_HEX_RE.test(obj.blockChainHash)) {
    return null;
  }
  if (typeof obj.tailBytes !== "string") return null;
  const tailBytes = Buffer.from(obj.tailBytes, "base64");
  if (tailBytes.length !== obj.byteOffset % PREFIX_HASH_BLOCK_SIZE) return null;
  if (!Array.isArray(obj.runs) || !Array.isArray(obj.events) || !Array.isArray(obj.migrated)) {
    return null;
  }

  const runs = new Map<string, RunLedgerEntry>();
  for (const pair of obj.runs) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [id, entry] = pair as [unknown, unknown];
    if (
      typeof id !== "string" ||
      entry === null ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      (entry as { runId?: unknown }).runId !== id
    ) {
      return null;
    }
    runs.set(id, entry as RunLedgerEntry);
  }

  const events = new Map<string, string>();
  for (const pair of obj.events) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [eventId, digest] = pair as [unknown, unknown];
    if (typeof eventId !== "string" || typeof digest !== "string") return null;
    events.set(eventId, digest);
  }

  const migrated = new Set<string>();
  for (const id of obj.migrated) {
    if (typeof id !== "string") return null;
    migrated.add(id);
  }

  return {
    dev: BigInt(obj.dev),
    ino: BigInt(obj.ino),
    mtimeNs: BigInt(obj.mtimeNs),
    ctimeNs: BigInt(obj.ctimeNs),
    byteOffset: obj.byteOffset,
    lineCount: obj.lineCount,
    blockChainHash: obj.blockChainHash,
    tailBytes,
    state: { runs, events, migrated },
  };
}

async function readCheckpointFile(dir: string): Promise<CachedLedgerSnapshot | null> {
  let raw: string;
  try {
    raw = await readFile(ledgerCheckpointPath(dir), "utf8");
  } catch {
    return null;
  }
  try {
    return parseCheckpointFile(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function writeCheckpointBestEffort(dir: string, snap: CachedLedgerSnapshot): Promise<void> {
  const payload: LedgerCheckpointFile = {
    version: CHECKPOINT_VERSION,
    dev: snap.dev.toString(),
    ino: snap.ino.toString(),
    mtimeNs: snap.mtimeNs.toString(),
    ctimeNs: snap.ctimeNs.toString(),
    byteOffset: snap.byteOffset,
    lineCount: snap.lineCount,
    blockChainHash: snap.blockChainHash,
    tailBytes: snap.tailBytes.toString("base64"),
    runs: [...snap.state.runs.entries()],
    events: [...snap.state.events.entries()],
    migrated: [...snap.state.migrated],
  };
  const target = ledgerCheckpointPath(dir);
  const tmp = join(dir, `.ledger-checkpoint-${process.pid}-${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(tmp, JSON.stringify(payload));
    await rename(tmp, target);
  } catch {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

function statExactMatch(
  snap: CachedLedgerSnapshot,
  fileStat: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint },
): boolean {
  return (
    snap.dev === fileStat.dev &&
    snap.ino === fileStat.ino &&
    BigInt(snap.byteOffset) === fileStat.size &&
    snap.mtimeNs === fileStat.mtimeNs &&
    snap.ctimeNs === fileStat.ctimeNs
  );
}

function needsCoarseClockVerification(mtimeNs: bigint): boolean {
  if (process.platform === "darwin") return false;
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  return nowNs - mtimeNs < COARSE_MTIME_GUARD_NS;
}

async function loadLedgerState(dir: string, forAppend: boolean): Promise<LoadedLedger> {
  const ledgerPath = ledgerJsonlPath(dir);
  let fileStat: BigIntStats;
  try {
    fileStat = await stat(ledgerPath, { bigint: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      memoryCache.delete(dir);
      return {
        state: emptyReplayState(),
        byteOffset: 0,
        lineCount: 0,
        blockChainHash: EMPTY_BLOCK_CHAIN_HASH,
        tailBytes: Buffer.alloc(0),
      };
    }
    throw err;
  }

  if (fileStat.size === 0n) {
    memoryCache.delete(dir);
    return {
      state: emptyReplayState(),
      byteOffset: 0,
      lineCount: 0,
      blockChainHash: EMPTY_BLOCK_CHAIN_HASH,
      tailBytes: Buffer.alloc(0),
    };
  }

  // Prefer the in-process cache if it matches exact stat metadata; otherwise
  // check the on-disk checkpoint (which another process may have advanced).
  const memCand = memoryCache.get(dir) ?? null;
  let candidate: CachedLedgerSnapshot | null = null;
  let fromMemory = false;
  if (memCand && statExactMatch(memCand, fileStat)) {
    candidate = memCand;
    fromMemory = true;
  } else {
    const diskCand = await readCheckpointFile(dir);
    if (diskCand && diskCand.dev === fileStat.dev && diskCand.ino === fileStat.ino) {
      candidate = diskCand;
    } else if (memCand && memCand.dev === fileStat.dev && memCand.ino === fileStat.ino) {
      candidate = memCand;
      fromMemory = true;
    }
  }

  let rawBuf: Buffer | null = null;

  // Fast path: exact stat match against the committed checkpoint.
  if (candidate && statExactMatch(candidate, fileStat)) {
    let verified = true;
    if (needsCoarseClockVerification(fileStat.mtimeNs)) {
      rawBuf = await readFile(ledgerPath);
      verified =
        rawBuf.length === candidate.byteOffset &&
        verifyPrefixDigest(rawBuf, candidate.blockChainHash, candidate.tailBytes);
    }
    if (verified) {
      if (!fromMemory) setMemoryCache(dir, candidate);
      return {
        state: candidate.state,
        byteOffset: candidate.byteOffset,
        lineCount: candidate.lineCount,
        blockChainHash: candidate.blockChainHash,
        tailBytes: candidate.tailBytes,
      };
    }
  }

  // Tail-replay path: file grew since the checkpoint (external append or torn
  // trailing fragment). Verify every byte of the prefix before trusting it.
  if (
    candidate &&
    candidate.byteOffset > 0 &&
    candidate.dev === fileStat.dev &&
    candidate.ino === fileStat.ino &&
    BigInt(candidate.byteOffset) < fileStat.size
  ) {
    rawBuf ??= await readFile(ledgerPath);
    if (
      rawBuf.length >= candidate.byteOffset &&
      verifyPrefixDigest(
        rawBuf.subarray(0, candidate.byteOffset),
        candidate.blockChainHash,
        candidate.tailBytes,
      )
    ) {
      const tailBuf = rawBuf.subarray(candidate.byteOffset);
      const tailCommittedBytes = tailBuf.lastIndexOf(0x0a) + 1;
      const tailCommittedBuf = tailBuf.subarray(0, tailCommittedBytes);
      const parsed =
        tailCommittedBytes > 0
          ? parseLedgerText(tailCommittedBuf.toString("utf8"), candidate.lineCount + 1)
          : { records: [], committedLength: 0, lineCount: 0 };
      const nextState =
        parsed.records.length > 0
          ? applyReplayRecords(candidate.state, parsed.records)
          : candidate.state;
      const nextDigest = advancePrefixDigest(
        { blockChainHash: candidate.blockChainHash, tailBytes: candidate.tailBytes },
        tailCommittedBuf,
      );
      const nextByteOffset = candidate.byteOffset + tailCommittedBytes;
      const nextLineCount = candidate.lineCount + parsed.lineCount;

      if (forAppend && nextByteOffset < rawBuf.length) {
        await truncate(ledgerPath, nextByteOffset);
      }

      if (forAppend || nextByteOffset === rawBuf.length) {
        const afterStat = await stat(ledgerPath, { bigint: true }).catch(() => null);
        if (
          afterStat &&
          afterStat.size === BigInt(nextByteOffset) &&
          (forAppend ||
            (afterStat.dev === fileStat.dev &&
              afterStat.ino === fileStat.ino &&
              afterStat.mtimeNs === fileStat.mtimeNs &&
              afterStat.ctimeNs === fileStat.ctimeNs))
        ) {
          const snap: CachedLedgerSnapshot = {
            dev: afterStat.dev,
            ino: afterStat.ino,
            mtimeNs: afterStat.mtimeNs,
            ctimeNs: afterStat.ctimeNs,
            byteOffset: nextByteOffset,
            lineCount: nextLineCount,
            blockChainHash: nextDigest.blockChainHash,
            tailBytes: nextDigest.tailBytes,
            state: nextState,
          };
          setMemoryCache(dir, snap);
          await writeCheckpointBestEffort(dir, snap);
        }
      }

      return {
        state: nextState,
        byteOffset: nextByteOffset,
        lineCount: nextLineCount,
        blockChainHash: nextDigest.blockChainHash,
        tailBytes: nextDigest.tailBytes,
      };
    }
  }

  // Full byte-0 replay: no usable checkpoint, size shrink, stat mismatch at
  // same size, or prefix digest mismatch. Guarantees RunLedgerDamagedError on
  // any tampered or corrupt committed line.
  rawBuf ??= await readFile(ledgerPath);
  const committedByteLength = rawBuf.lastIndexOf(0x0a) + 1;
  const committedBuf = rawBuf.subarray(0, committedByteLength);
  const parsed = parseLedgerText(committedBuf.toString("utf8"), 1);
  const state = replayRecords(parsed.records);

  if (forAppend && committedByteLength < rawBuf.length) {
    await truncate(ledgerPath, committedByteLength);
  }

  const digest = computePrefixDigest(committedBuf);
  if (committedByteLength > 0 && (forAppend || committedByteLength === rawBuf.length)) {
    const afterStat = await stat(ledgerPath, { bigint: true }).catch(() => null);
    if (
      afterStat &&
      afterStat.size === BigInt(committedByteLength) &&
      (forAppend ||
        (afterStat.dev === fileStat.dev &&
          afterStat.ino === fileStat.ino &&
          afterStat.mtimeNs === fileStat.mtimeNs &&
          afterStat.ctimeNs === fileStat.ctimeNs))
    ) {
      const snap: CachedLedgerSnapshot = {
        dev: afterStat.dev,
        ino: afterStat.ino,
        mtimeNs: afterStat.mtimeNs,
        ctimeNs: afterStat.ctimeNs,
        byteOffset: committedByteLength,
        lineCount: parsed.lineCount,
        blockChainHash: digest.blockChainHash,
        tailBytes: digest.tailBytes,
        state,
      };
      setMemoryCache(dir, snap);
      await writeCheckpointBestEffort(dir, snap);
    }
  }

  return {
    state,
    byteOffset: committedByteLength,
    lineCount: parsed.lineCount,
    blockChainHash: digest.blockChainHash,
    tailBytes: digest.tailBytes,
  };
}

async function commitCheckpointAfterAppend(
  dir: string,
  loaded: LoadedLedger,
  appendedText: string,
  appendedLines: number,
): Promise<void> {
  const appendedBuf = Buffer.from(appendedText, "utf8");
  const nextDigest = advancePrefixDigest(
    { blockChainHash: loaded.blockChainHash, tailBytes: loaded.tailBytes },
    appendedBuf,
  );
  const nextByteOffset = loaded.byteOffset + appendedBuf.length;
  const nextLineCount = loaded.lineCount + appendedLines;
  const afterStat = await stat(ledgerJsonlPath(dir), { bigint: true }).catch(() => null);
  if (!afterStat || afterStat.size !== BigInt(nextByteOffset)) {
    memoryCache.delete(dir);
    return;
  }
  const snap: CachedLedgerSnapshot = {
    dev: afterStat.dev,
    ino: afterStat.ino,
    mtimeNs: afterStat.mtimeNs,
    ctimeNs: afterStat.ctimeNs,
    byteOffset: nextByteOffset,
    lineCount: nextLineCount,
    blockChainHash: nextDigest.blockChainHash,
    tailBytes: nextDigest.tailBytes,
    state: loaded.state,
  };
  setMemoryCache(dir, snap);
  await writeCheckpointBestEffort(dir, snap);
}

/** Read a cached `runs/<runId>.json`. The cache is derived, so an unreadable
 *  file is skipped. */
async function readCachedRun(path: string): Promise<RunLedgerEntry | null> {
  try {
    const raw = await readJsonOrNull(path);
    if (raw === null) return null;
    const parsed = RunLedgerEntrySchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Replay `ledger.jsonl` into the current state of every run. Throws
 *  RunLedgerDamagedError when history before the last line is unreadable. */
export async function replayLedger(dir?: string): Promise<ReplayState> {
  const loaded = await loadLedgerState(resolveLedgerDir(dir), false);
  return cloneReplayState(loaded.state);
}

/** Under the ledger lock: cut an interrupted final write and return the
 *  replayed state. Refuses damaged history. */
async function prepareLedgerForAppend(dir: string): Promise<LoadedLedger> {
  return loadLedgerState(dir, true);
}

/** The current state of one run. The log decides, except for a run whose
 *  every log line came from Engine before replay: that writer updated the
 *  cache first, so a crash between its two writes left the newest state only
 *  in the cache. */
async function currentRun(
  state: ReplayState,
  runId: string,
  path: string,
): Promise<RunLedgerEntry | null> {
  if (cacheMayLead(state, runId)) {
    const cached = await readCachedRun(path);
    if (cached?.runId === runId) return cached;
  }
  return state.runs.get(runId) ?? null;
}

function snapshotLine(entry: RunLedgerEntry): string {
  const snapshot: RunLedgerSnapshot = { record: "snapshot", schemaVersion: 2, entry };
  return JSON.stringify(snapshot);
}

/** Refresh a run's cache after its log line is committed. A failure must not
 *  fail the write, or a caller would retry a committed change; reads and the
 *  next write rebuild the cache from the log. */
async function refreshCache(path: string, entry: RunLedgerEntry): Promise<void> {
  try {
    await atomicWriteJson(path, entry);
  } catch (err) {
    console.error(`Warning: run ledger cache refresh failed: ${(err as Error).message}`);
  }
}

function parseEventIdentity(identity: RunEventIdentity): RunEventIdentity {
  const parsed = RunEventIdentitySchema.parse(identity);
  if (redactLedgerString(parsed.attemptId) !== parsed.attemptId) {
    throw new Error("Invalid or unsafe attemptId");
  }
  return parsed;
}

export interface RecordRunInput extends Omit<
  RunLedgerEntryInput,
  "runId" | "createdAt" | "updatedAt"
> {
  runId?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** Create or replace a full RunLedgerEntry: append it to `ledger.jsonl`
 *  under the ledger's cross-process lock, then refresh the cached copy. */
export async function recordRun(input: RecordRunInput, dir?: string): Promise<RunLedgerEntry> {
  const now = isoNow();
  const runId = input.runId ?? createRunId();
  const entry = sanitizeRunLedgerEntry({
    ...input,
    runId,
    createdAt: input.createdAt ?? now,
    updatedAt: input.updatedAt ?? now,
  });
  const targetDir = resolveLedgerDir(dir);
  await withStateLock(
    LEDGER_LOCK_NAME,
    async () => {
      await mkdir(runEntriesDir(targetDir), { recursive: true });
      const loaded = await prepareLedgerForAppend(targetDir);
      const line = `${snapshotLine(entry)}\n`;
      await appendDurable(ledgerJsonlPath(targetDir), line);
      memoryCache.delete(targetDir);
      loaded.state.runs.set(entry.runId, structuredClone(entry));
      loaded.state.migrated.add(entry.runId);
      await commitCheckpointAfterAppend(targetDir, loaded, line, 1);
      await refreshCache(runEntryPath(entry.runId, targetDir), entry);
    },
    targetDir,
  );
  return entry;
}

/** Apply a patch to a run (creating it if needed) as one event in
 *  `ledger.jsonl`, under the ledger's cross-process lock.
 *
 *  With an `identity`, the event is recorded at most once: an identical
 *  redelivery returns the current run unchanged, and a different payload for
 *  the same identity throws RunEventConflictError. A legitimate retry is a new
 *  attempt, so it carries a new `attemptId`. Without an identity every call
 *  counts. */
export async function appendRun(
  runId: string,
  patchInput: RunLedgerPatchInput,
  dir?: string,
  identity?: RunEventIdentity,
): Promise<RunLedgerEntry> {
  if (!isSafeRunId(runId)) {
    throw new Error(`Invalid or unsafe runId: "${String(runId)}"`);
  }
  const patch = sanitizeRunLedgerPatch(patchInput);
  const eventIdentity = identity === undefined ? undefined : parseEventIdentity(identity);
  const targetDir = resolveLedgerDir(dir);

  return withStateLock(
    LEDGER_LOCK_NAME,
    async () => {
      await mkdir(runEntriesDir(targetDir), { recursive: true });
      const loaded = await prepareLedgerForAppend(targetDir);
      const { state } = loaded;
      const path = runEntryPath(runId, targetDir);
      const pending: string[] = [];

      // A pre-replay run whose newest state is only in its cache is copied
      // into the log first; that line marks the run migrated.
      const base = await currentRun(state, runId, path);
      if (base !== null && base !== state.runs.get(runId)) pending.push(snapshotLine(base));

      const eventId = runEventId(runId, eventIdentity);
      const stamped = { ...patch, updatedAt: patch.updatedAt ?? isoNow() };
      const digest = patchDigest(stamped);
      const seen = state.events.get(eventId);
      if (seen !== undefined && seen !== digest) throw new RunEventConflictError(eventId);

      let next: RunLedgerEntry;
      let recordedEvent = false;
      if (seen !== undefined && base !== null) {
        next = structuredClone(base);
      } else {
        let hasReceipt = false;
        for (const [key, value] of Object.entries(patch.metadata ?? {})) {
          if (!key.startsWith(RECEIPT_PREFIX)) continue;
          if (eventIdentity?.type !== "usage") throw new Error("An attempt requires a usage event");
          if (Object.hasOwn(base?.metadata ?? {}, key))
            throw new Error("Attempt order already recorded");
          if (hasReceipt) throw new Error("Only one attempt per usage event");
          hasReceipt = true;
          const { usage } = parseAttemptReceipt(key, value);
          if (
            patch.usage?.inputTokens !== (usage.inputTokens ?? 0) ||
            patch.usage.outputTokens !== (usage.outputTokens ?? 0) ||
            patch.usage.cachedTokens !== (usage.cacheReadTokens ?? 0)
          )
            throw new Error("Usage does not match attempt receipt");
        }
        next = applyRunPatch(base, runId, stamped);
        const event: RunLedgerEvent = {
          record: "event",
          schemaVersion: 2,
          eventId,
          runId,
          ...(eventIdentity ? { identity: eventIdentity } : {}),
          digest,
          patchSha256: patchSha256(stamped),
          patch: stamped,
        };
        pending.push(JSON.stringify(event));
        recordedEvent = true;
      }

      if (pending.length > 0) {
        const text = `${pending.join("\n")}\n`;
        await appendDurable(ledgerJsonlPath(targetDir), text);
        memoryCache.delete(targetDir);
        state.runs.set(runId, structuredClone(next));
        state.migrated.add(runId);
        if (recordedEvent) state.events.set(eventId, digest);
        await commitCheckpointAfterAppend(targetDir, loaded, text, pending.length);
      }
      await refreshCache(path, next);
      return next;
    },
    targetDir,
  );
}

/** Append to the log and flush it to disk before the write is acknowledged,
 *  so a committed event survives a machine crash, not only a process exit. */
async function appendDurable(path: string, text: string): Promise<void> {
  const handle = await open(path, "a");
  try {
    await handle.appendFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (process.platform !== "win32") await syncDirectoryChain(dirname(path));
}

/** Directory fsync codes from filesystems that cannot sync a directory; there
 *  is nothing further to flush on them. */
const DIR_SYNC_UNSUPPORTED = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP"]);

/** Open codes for a directory the user may enter but not read. Such a
 *  directory cannot be flushed, and the event is already committed, so the
 *  write goes on without that flush. */
const DIR_OPEN_DENIED = new Set(["EACCES", "EPERM"]);

function errorCode(error: unknown): string | undefined {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" ? code : undefined;
}

/** The directories whose entries hold a log at `logDir`: its physical path,
 *  symlinks resolved, then each parent up to the root. */
export async function ledgerSyncChain(logDir: string): Promise<string[]> {
  const chain: string[] = [];
  let current = await realpath(logDir);
  for (;;) {
    chain.push(current);
    const parent = dirname(current);
    if (parent === current) return chain;
    current = parent;
  }
}

/** Opens a directory for fsync; a parameter so tests can simulate denial. */
export type OpenDirectory = (path: string) => Promise<{
  sync(): Promise<void>;
  close(): Promise<void>;
}>;

const openForSync: OpenDirectory = (path) => open(path, "r");

/** Flush the log's directory and every physical ancestor (POSIX callers only).
 *  Every append does this, not only the one that created the log: directories
 *  the first write created need their entries flushed in their parents, and a
 *  sync that failed before is retried instead of skipped. A directory that
 *  refuses to open, the log's own included, is skipped. */
export async function syncDirectoryChain(
  start: string,
  openDirectory: OpenDirectory = openForSync,
): Promise<void> {
  for (const dir of await ledgerSyncChain(start)) await syncDirectory(dir, openDirectory);
}

async function syncDirectory(path: string, openDirectory: OpenDirectory): Promise<void> {
  let dir: Awaited<ReturnType<OpenDirectory>>;
  try {
    dir = await openDirectory(path);
  } catch (error) {
    if (DIR_OPEN_DENIED.has(errorCode(error) ?? "")) return;
    throw error;
  }
  try {
    await dir.sync();
  } catch (error) {
    if (!DIR_SYNC_UNSUPPORTED.has(errorCode(error) ?? "")) throw error;
  } finally {
    await dir.close();
  }
}

/** Read one run by `runId` from the replayed log, or null when missing or
 *  unsafe. Throws RunLedgerDamagedError for damaged history. */
export async function getRun(runId: string, dir?: string): Promise<RunLedgerEntry | null> {
  if (!isSafeRunId(runId)) return null;
  const targetDir = resolveLedgerDir(dir);
  const { state } = await loadLedgerState(targetDir, false);
  const entry = await currentRun(state, runId, runEntryPath(runId, targetDir));
  return entry ? structuredClone(entry) : null;
}

export interface ListRunsFilter {
  trigger?: TriggerKind;
  outcome?: RunOutcome;
  branch?: string;
  repo?: string;
  since?: string;
  days?: number;
  limit?: number;
}

function parseSinceMs(filter: ListRunsFilter): number | null {
  if (filter.since) {
    const raw = /^\d{4}-\d{2}-\d{2}$/.test(filter.since)
      ? `${filter.since}T00:00:00Z`
      : filter.since;
    const ms = Date.parse(raw);
    if (!Number.isNaN(ms)) return ms;
  }
  if (filter.days !== undefined && filter.days > 0) {
    return Date.now() - filter.days * 24 * 60 * 60_000;
  }
  return null;
}

/** Filter and sort run entries newest-first by `updatedAt`. */
export function filterRuns(
  runs: readonly RunLedgerEntry[],
  filter: ListRunsFilter = {},
): RunLedgerEntry[] {
  const sinceMs = parseSinceMs(filter);
  const filtered = runs.filter((run) => {
    if (filter.trigger && run.trigger.kind !== filter.trigger) return false;
    if (filter.outcome && run.outcome !== filter.outcome) return false;
    if (filter.branch && run.branch !== filter.branch) return false;
    if (filter.repo && run.repo !== filter.repo) return false;
    if (sinceMs !== null) {
      const ts = Date.parse(run.updatedAt);
      if (Number.isNaN(ts) || ts < sinceMs) return false;
    }
    return true;
  });
  filtered.sort((a, b) => {
    const byUpdated = b.updatedAt.localeCompare(a.updatedAt);
    if (byUpdated !== 0) return byUpdated;
    const byCreated = b.createdAt.localeCompare(a.createdAt);
    if (byCreated !== 0) return byCreated;
    return b.runId.localeCompare(a.runId);
  });
  if (filter.limit !== undefined && filter.limit >= 0) {
    return filtered.slice(0, filter.limit);
  }
  return filtered;
}

/** List runs from the replayed log (newest first), with the same cache rule
 *  as getRun. */
export async function listRuns(
  dir?: string,
  filter: ListRunsFilter = {},
): Promise<RunLedgerEntry[]> {
  const targetDir = resolveLedgerDir(dir);
  const { state } = await loadLedgerState(targetDir, false);
  const byId = new Map(state.runs);
  const runsDir = runEntriesDir(targetDir);
  let names: string[] = [];
  try {
    names = await readdir(runsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  // Only inspect cache files for runs that have not yet been migrated to the
  // replay log; migrated runs are already authoritative in `state.runs`.
  const unmigrated: { runId: string; path: string }[] = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.startsWith(".")) continue;
    const runId = name.slice(0, -".json".length);
    if (!cacheMayLead(state, runId)) continue;
    unmigrated.push({ runId, path: join(runsDir, name) });
  }
  for (let i = 0; i < unmigrated.length; i += CACHE_READ_CONCURRENCY) {
    const batch = unmigrated.slice(i, i + CACHE_READ_CONCURRENCY);
    const entries = await Promise.all(batch.map((item) => readCachedRun(item.path)));
    for (let j = 0; j < batch.length; j++) {
      const item = batch[j];
      const cached = entries[j];
      if (item && cached?.runId === item.runId) {
        byId.set(item.runId, cached);
      }
    }
  }
  return filterRuns([...byId.values()], filter).map((r) => structuredClone(r));
}

export interface ProviderModelSummary {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  runs: number;
}

export interface GateSummary {
  pass: number;
  fail: number;
  cannot_tell: number;
}

export interface RecurringFailureSummary {
  signature: string;
  source: "failure" | "proof_receipt";
  label: string;
  runCount: number;
  totalOccurrences: number;
  runIds: string[];
  affectedFiles: string[];
  latestDetail: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface RunLedgerSummary {
  totalRuns: number;
  byOutcome: Record<RunOutcome, number>;
  byTrigger: Record<TriggerKind, number>;
  proofReceipts: {
    total: number;
    pass: number;
    fail: number;
    cannot_tell: number;
    byGate: Record<string, GateSummary>;
  };
  artifacts: {
    total: number;
    byKind: Record<ArtifactKind, number>;
  };
  steps: {
    total: number;
    succeeded: number;
    failed: number;
  };
  usage: {
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    totalWallClockMs: number;
    totalCostUsd: number;
    costedRuns: number;
    byProviderModel: Record<string, ProviderModelSummary>;
  };
  recurringFailures: RecurringFailureSummary[];
  window: {
    earliest: string | null;
    latest: string | null;
  };
}

/** Aggregate a collection of RunLedgerEntry records into rollup metrics for
 *  `/retro`, CLI summaries, and remote review surfaces. */
export function summarizeRuns(runs: readonly RunLedgerEntry[]): RunLedgerSummary {
  const byOutcome: Record<RunOutcome, number> = {
    succeeded: 0,
    failed: 0,
    escalated: 0,
    cancelled: 0,
    in_progress: 0,
  };
  const byTrigger: Record<TriggerKind, number> = {
    issue: 0,
    pr: 0,
    manual: 0,
    schedule: 0,
  };
  const byKind: Record<ArtifactKind, number> = {
    report: 0,
    diff: 0,
    screenshot: 0,
    log: 0,
    other: 0,
  };
  const byGate: Record<string, GateSummary> = {};
  const byProviderModel: Record<string, ProviderModelSummary> = {};

  let receiptTotal = 0;
  let receiptPass = 0;
  let receiptFail = 0;
  let receiptCannotTell = 0;

  let artifactTotal = 0;

  let stepTotal = 0;
  let stepSucceeded = 0;
  let stepFailed = 0;

  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let totalWallClockMs = 0;
  let totalCostUsd = 0;
  let costedRuns = 0;

  let earliest: string | null = null;
  let latest: string | null = null;

  interface FailureBucket {
    signature: string;
    source: "failure" | "proof_receipt";
    label: string;
    labelFromFailure: boolean;
    totalOccurrences: number;
    runIds: Set<string>;
    affectedFiles: Set<string>;
    latestDetail: string | null;
    latestDetailAt: string | null;
    latestDetailRunId: string | null;
    firstSeenAt: string;
    lastSeenAt: string;
  }
  const failureBuckets = new Map<string, FailureBucket>();

  const recordFailureOccurrence = (occurrence: {
    signature: string;
    source: "failure" | "proof_receipt";
    label: string;
    runId: string;
    affectedFiles?: readonly string[];
    detail: string | null;
    timestamp: string;
  }): void => {
    const existing = failureBuckets.get(occurrence.signature);
    if (!existing) {
      const affected = new Set<string>(occurrence.affectedFiles ?? []);
      failureBuckets.set(occurrence.signature, {
        signature: occurrence.signature,
        source: occurrence.source,
        label: occurrence.label,
        labelFromFailure:
          occurrence.source === "failure" && occurrence.label !== occurrence.signature,
        totalOccurrences: 1,
        runIds: new Set([occurrence.runId]),
        affectedFiles: affected,
        latestDetail: occurrence.detail,
        latestDetailAt: occurrence.detail !== null ? occurrence.timestamp : null,
        latestDetailRunId: occurrence.detail !== null ? occurrence.runId : null,
        firstSeenAt: occurrence.timestamp,
        lastSeenAt: occurrence.timestamp,
      });
      return;
    }

    existing.totalOccurrences++;
    existing.runIds.add(occurrence.runId);
    if (occurrence.source === "failure") {
      existing.source = "failure";
      if (!existing.labelFromFailure && occurrence.label !== occurrence.signature) {
        existing.label = occurrence.label;
        existing.labelFromFailure = true;
      }
    }
    const compareIsoTimestamps = (a: string, b: string): number => {
      const ta = Date.parse(a);
      const tb = Date.parse(b);
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
        return ta - tb;
      }
      return a < b ? -1 : a > b ? 1 : 0;
    };

    for (const file of occurrence.affectedFiles ?? []) existing.affectedFiles.add(file);
    if (compareIsoTimestamps(occurrence.timestamp, existing.firstSeenAt) < 0) {
      existing.firstSeenAt = occurrence.timestamp;
    }
    if (compareIsoTimestamps(occurrence.timestamp, existing.lastSeenAt) > 0) {
      existing.lastSeenAt = occurrence.timestamp;
    }
    const detailCmp =
      existing.latestDetailAt === null
        ? 1
        : compareIsoTimestamps(occurrence.timestamp, existing.latestDetailAt);
    if (
      occurrence.detail !== null &&
      (detailCmp > 0 ||
        (detailCmp === 0 &&
          (existing.latestDetailRunId === null || occurrence.runId > existing.latestDetailRunId)))
    ) {
      existing.latestDetail = occurrence.detail;
      existing.latestDetailAt = occurrence.timestamp;
      existing.latestDetailRunId = occurrence.runId;
    }
  };

  for (const run of runs) {
    byOutcome[run.outcome]++;
    byTrigger[run.trigger.kind]++;

    if (earliest === null || run.createdAt < earliest) earliest = run.createdAt;
    if (latest === null || run.updatedAt > latest) latest = run.updatedAt;

    for (const step of run.steps) {
      stepTotal++;
      if (step.status === "succeeded") stepSucceeded++;
      else if (step.status === "failed") stepFailed++;
    }

    const explicitSignaturesInRun = new Set<string>();
    for (const failure of run.failures) {
      explicitSignaturesInRun.add(failure.signature);
      recordFailureOccurrence({
        signature: failure.signature,
        source: "failure",
        label: failure.checkName ?? failure.command ?? failure.signature,
        runId: run.runId,
        affectedFiles: failure.affectedFiles,
        detail: failure.summary ?? failure.command ?? null,
        timestamp: failure.recordedAt ?? run.updatedAt,
      });
    }

    for (const receipt of run.proofReceipts) {
      receiptTotal++;
      if (receipt.verdict === "pass") receiptPass++;
      else if (receipt.verdict === "fail") receiptFail++;
      else receiptCannotTell++;

      const gateStats = byGate[receipt.gate] ?? { pass: 0, fail: 0, cannot_tell: 0 };
      gateStats[receipt.verdict]++;
      byGate[receipt.gate] = gateStats;

      if (receipt.verdict === "fail") {
        const sig = computeSignatureKey(receipt.gate, receipt.detail ?? receipt.command ?? "fail");
        const referencesExplicitSig =
          receipt.detail !== undefined &&
          [...explicitSignaturesInRun].some((explicitSig) => receipt.detail?.includes(explicitSig));
        if (!explicitSignaturesInRun.has(sig) && !referencesExplicitSig) {
          recordFailureOccurrence({
            signature: sig,
            source: "proof_receipt",
            label: receipt.gate,
            runId: run.runId,
            detail: receipt.detail ?? receipt.command ?? null,
            timestamp: receipt.recordedAt ?? run.updatedAt,
          });
        }
      }
    }

    for (const artifact of run.artifacts) {
      artifactTotal++;
      byKind[artifact.kind]++;
    }

    if (run.usage) {
      inputTokens += run.usage.inputTokens;
      outputTokens += run.usage.outputTokens;
      cachedTokens += run.usage.cachedTokens;
      totalWallClockMs += run.usage.wallClockMs ?? 0;
      if (run.usage.costUsd !== undefined) {
        totalCostUsd += run.usage.costUsd;
        costedRuns++;
      }

      const seenInRun = new Set<string>();
      for (const m of run.usage.models) {
        const key = `${m.provider}/${m.model}`;
        const bucket = byProviderModel[key] ?? {
          provider: m.provider,
          model: m.model,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          costUsd: 0,
          runs: 0,
        };
        bucket.inputTokens += m.inputTokens;
        bucket.outputTokens += m.outputTokens;
        bucket.cachedTokens += m.cachedTokens;
        bucket.costUsd += m.costUsd ?? 0;
        if (!seenInRun.has(key)) {
          bucket.runs++;
          seenInRun.add(key);
        }
        byProviderModel[key] = bucket;
      }
    }
  }

  const recurringFailures: RecurringFailureSummary[] = [...failureBuckets.values()]
    .filter((bucket) => bucket.runIds.size >= 2)
    .map((bucket) => ({
      signature: bucket.signature,
      source: bucket.source,
      label: bucket.label,
      runCount: bucket.runIds.size,
      totalOccurrences: bucket.totalOccurrences,
      runIds: [...bucket.runIds].sort(),
      affectedFiles: [...bucket.affectedFiles].sort(),
      latestDetail: bucket.latestDetail,
      firstSeenAt: bucket.firstSeenAt,
      lastSeenAt: bucket.lastSeenAt,
    }))
    .sort((a, b) => {
      if (b.runCount !== a.runCount) return b.runCount - a.runCount;
      if (b.totalOccurrences !== a.totalOccurrences) return b.totalOccurrences - a.totalOccurrences;
      return a.signature.localeCompare(b.signature);
    });

  return {
    totalRuns: runs.length,
    byOutcome,
    byTrigger,
    proofReceipts: {
      total: receiptTotal,
      pass: receiptPass,
      fail: receiptFail,
      cannot_tell: receiptCannotTell,
      byGate,
    },
    artifacts: {
      total: artifactTotal,
      byKind,
    },
    steps: {
      total: stepTotal,
      succeeded: stepSucceeded,
      failed: stepFailed,
    },
    usage: {
      inputTokens,
      outputTokens,
      cachedTokens,
      totalWallClockMs,
      totalCostUsd,
      costedRuns,
      byProviderModel,
    },
    recurringFailures,
    window: { earliest, latest },
  };
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = Math.round(secs % 60);
  return `${mins}m ${remSecs}s`;
}

function formatCount(n: number): string {
  return n.toLocaleString("en-US");
}

/** Human-readable rollup report for `/retro` and terminal inspection. */
export function formatRunSummary(summary: RunLedgerSummary, label = "all runs"): string {
  if (summary.totalRuns === 0) {
    return `No run ledger entries found (${label}).`;
  }
  const lines: string[] = [
    `=== Run Ledger Summary (${label}) ===`,
    `Runs: ${summary.totalRuns}`,
    `Outcomes: succeeded ${summary.byOutcome.succeeded}, failed ${summary.byOutcome.failed}, escalated ${summary.byOutcome.escalated}, cancelled ${summary.byOutcome.cancelled}, in_progress ${summary.byOutcome.in_progress}`,
    `Triggers: issue ${summary.byTrigger.issue}, pr ${summary.byTrigger.pr}, manual ${summary.byTrigger.manual}, schedule ${summary.byTrigger.schedule}`,
    `Steps: ${summary.steps.total} total (${summary.steps.succeeded} succeeded, ${summary.steps.failed} failed)`,
    `Proof receipts: ${summary.proofReceipts.total} total (${summary.proofReceipts.pass} pass, ${summary.proofReceipts.fail} fail, ${summary.proofReceipts.cannot_tell} cannot_tell)`,
    `Artifacts: ${summary.artifacts.total} total (report ${summary.artifacts.byKind.report}, diff ${summary.artifacts.byKind.diff}, screenshot ${summary.artifacts.byKind.screenshot}, log ${summary.artifacts.byKind.log}, other ${summary.artifacts.byKind.other})`,
    `Usage: in ${formatCount(summary.usage.inputTokens)} / out ${formatCount(summary.usage.outputTokens)} / cached ${formatCount(summary.usage.cachedTokens)} tokens, wall ${formatDuration(summary.usage.totalWallClockMs)}${summary.usage.costedRuns > 0 ? `, cost $${summary.usage.totalCostUsd.toFixed(4)} (${summary.usage.costedRuns} costed run(s))` : ""}`,
  ];

  const gates = Object.entries(summary.proofReceipts.byGate).sort(([a], [b]) => a.localeCompare(b));
  if (gates.length > 0) {
    lines.push("", "Proof gates:");
    for (const [gate, counts] of gates) {
      lines.push(
        `  ${gate}: ${counts.pass} pass, ${counts.fail} fail, ${counts.cannot_tell} cannot_tell`,
      );
    }
  }

  const models = Object.entries(summary.usage.byProviderModel).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (models.length > 0) {
    lines.push("", "By provider/model:");
    for (const [key, m] of models) {
      const costPart = m.costUsd > 0 ? `, $${m.costUsd.toFixed(4)}` : "";
      lines.push(
        `  ${key}: ${m.runs} run(s), in ${formatCount(m.inputTokens)} / out ${formatCount(m.outputTokens)} / cached ${formatCount(m.cachedTokens)}${costPart}`,
      );
    }
  }

  if (summary.recurringFailures.length > 0) {
    lines.push("", "Recurring failures (>= 2 runs):");
    for (const rf of summary.recurringFailures) {
      const detailPart = rf.latestDetail ? ` — ${rf.latestDetail}` : "";
      lines.push(
        `  [${rf.signature}] ${rf.label}: ${rf.runCount} runs (${rf.totalOccurrences} occurrences)${detailPart}`,
      );
    }
    lines.push(
      "  Next: run /harvest on recurring failure classes and assign an owning_layer (harness-tool, harness-memory, loop-check, graph-rule, or prompt as last resort).",
    );
  }

  return lines.join("\n");
}

/** Human-readable compact list of runs. */
export function formatRunList(runs: readonly RunLedgerEntry[]): string {
  if (runs.length === 0) return "No runs recorded.";
  return runs
    .map((r) => {
      const trig = r.trigger.ref ? `${r.trigger.kind}:${r.trigger.ref}` : r.trigger.kind;
      const branch = r.branch ? ` [${r.branch}]` : "";
      const passCount = r.proofReceipts.filter((p) => p.verdict === "pass").length;
      const failCount = r.proofReceipts.filter((p) => p.verdict === "fail").length;
      const receipts = r.proofReceipts.length > 0 ? ` proof:${passCount}✓/${failCount}✗` : "";
      return `${r.updatedAt}  ${r.runId}  ${r.outcome}  ${trig}${branch}${receipts}`;
    })
    .join("\n");
}

/** Human-readable detail view of a single run. */
export function formatRunDetail(run: RunLedgerEntry): string {
  const lines: string[] = [
    `Run: ${run.runId}`,
    `Outcome: ${run.outcome}`,
    `Trigger: ${run.trigger.kind}${run.trigger.ref ? ` (${run.trigger.ref})` : ""}${run.trigger.url ? ` ${run.trigger.url}` : ""}`,
    `Timestamps: created ${run.createdAt}, updated ${run.updatedAt}`,
  ];
  if (run.repo) lines.push(`Repo: ${run.repo}`);
  if (run.branch) lines.push(`Branch: ${run.branch}`);
  if (run.worktree) lines.push(`Worktree: ${run.worktree}`);
  if (run.prUrl) lines.push(`PR: ${run.prUrl}`);
  if (run.sessionId) lines.push(`Session: ${run.sessionId}`);
  if (run.summary) lines.push(`Summary: ${run.summary}`);
  if (run.steps.length > 0) {
    lines.push("", "Steps:");
    for (const s of run.steps) {
      const dur = s.durationMs !== undefined ? ` (${formatDuration(s.durationMs)})` : "";
      lines.push(`  - ${s.name}: ${s.status}${dur}${s.detail ? ` — ${s.detail}` : ""}`);
    }
  }
  if (run.proofReceipts.length > 0) {
    lines.push("", "Proof receipts:");
    for (const p of run.proofReceipts) {
      lines.push(`  - ${p.gate}: ${p.verdict}${p.detail ? ` — ${p.detail}` : ""}`);
    }
  }
  if (run.artifacts.length > 0) {
    lines.push("", "Artifacts:");
    for (const a of run.artifacts) {
      const loc = a.path ?? a.uri ?? "";
      lines.push(`  - [${a.kind}] ${loc}${a.summary ? ` — ${a.summary}` : ""}`);
    }
  }
  if (run.failures.length > 0) {
    lines.push("", "Failures:");
    for (const f of run.failures) {
      const checkPart = f.checkName ? ` (${f.checkName})` : "";
      const summaryPart = f.summary ? ` — ${f.summary}` : "";
      lines.push(`  - [${f.signature}]${checkPart}${summaryPart}`);
    }
  }
  if (run.usage) {
    const cost = run.usage.costUsd !== undefined ? `, $${run.usage.costUsd.toFixed(4)}` : "";
    const wall =
      run.usage.wallClockMs !== undefined ? `, wall ${formatDuration(run.usage.wallClockMs)}` : "";
    lines.push(
      "",
      `Usage: in ${formatCount(run.usage.inputTokens)} / out ${formatCount(run.usage.outputTokens)} / cached ${formatCount(run.usage.cachedTokens)}${wall}${cost}`,
    );
  }
  return lines.join("\n");
}
