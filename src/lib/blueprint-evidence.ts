// Revision- and attempt-bound proof-receipt verification, retention, and
// deterministic offline replay for blueprint `requiredOutputs`.
//
// Isolates filesystem confinement, SHA-256 content-digest checks, git HEAD
// resolution, artifact-store retention filtering, and pure in-memory replay
// from the core blueprint state machine in `src/lib/blueprints.ts`.

import { constants as fsConstants, existsSync, type Stats } from "node:fs";
import { lstat, open, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  type Blueprint,
  type BlueprintRunState,
  type BlueprintStage,
  type CheckRunResult,
  type EvidenceArtifactRef,
  type EvidenceFailureCode,
  type EvidenceObservation,
  GitRevisionSchema,
  type RequiredProofReceiptOutput,
  type StageEvidenceManifest,
  StageEvidenceManifestSchema,
  type StageEvidenceReceipt,
  type StageEvidenceReceiptInput,
  StageEvidenceReceiptSchema,
  type UnmetEvidenceRequirement,
} from "../schemas/blueprint.ts";
import type { ArtifactKind, ProofReceipt } from "../schemas/run-ledger.ts";
import { pruneArtifacts, pruneStaleFiles } from "./artifact-store.ts";
import { runGit } from "./git.ts";
import {
  type ConcurrencyLimiter,
  createConcurrencyLimiter,
  isoNow,
  mapConcurrent,
  sha256,
} from "./platform.ts";

export interface EvidenceFsDeps {
  lstat: (path: string) => Promise<Stats>;
  stat: (path: string) => Promise<Stats>;
  realpath: (path: string) => Promise<string>;
  readlink: (path: string) => Promise<string>;
  readFile: (path: string) => Promise<Uint8Array>;
  readdir: (path: string) => Promise<string[]>;
}

const DEFAULT_FS: EvidenceFsDeps = {
  lstat: (p) => lstat(p),
  stat: (p) => stat(p),
  realpath: (p) => realpath(p),
  readlink: (p) => readlink(p),
  readFile: (p) => readFile(p),
  readdir: (p) => readdir(p),
};

export interface VerifyStageEvidenceInput {
  readonly blueprint: Blueprint;
  readonly blueprintHash: string;
  readonly runId: string;
  readonly stage: BlueprintStage;
  readonly attempt: number;
  readonly claimId?: string;
  readonly projectRoot: string;
  readonly expectedRevision: string | null;
  readonly receipts: readonly unknown[];
  readonly checkResults?: readonly CheckRunResult[];
  readonly now?: string;
  readonly defaultMaxAgeSeconds?: number;
  readonly artifactMaxAgeDays?: number;
  readonly fs?: Partial<EvidenceFsDeps>;
}

export interface EvidenceVerificationResult {
  readonly ok: boolean;
  readonly manifest: StageEvidenceManifest;
  readonly unmetRequirements: readonly UnmetEvidenceRequirement[];
}

export interface ReplayExpectation {
  readonly blueprintHash?: string;
  readonly runId?: string;
  readonly stage?: BlueprintStage;
  readonly expectedAttempt?: number;
  readonly expectedClaimId?: string;
  readonly expectedRevision?: string;
  /** Optional live clock timestamp (e.g. completion time) to recheck receipt expiry against. */
  readonly checkExpiryAt?: string;
}

export interface StageReplayResult {
  readonly ok: boolean;
  readonly verdict: "pass" | "fail";
  readonly replayDigest: string | null;
  readonly unmetRequirements: readonly UnmetEvidenceRequirement[];
}

export interface StageReplayEntry {
  readonly stageId: string;
  readonly status: string;
  readonly ok: boolean;
  readonly verdict: "pass" | "fail" | "skipped";
  readonly replayDigest: string | null;
  readonly unmetRequirements: readonly UnmetEvidenceRequirement[];
}

export interface BlueprintReplayReport {
  readonly ok: boolean;
  readonly runId: string;
  readonly blueprintName: string;
  readonly blueprintHash: string;
  readonly stages: readonly StageReplayEntry[];
  readonly error?: string;
}

export type LoadReceiptsResult =
  | { readonly ok: true; readonly receipts: readonly unknown[] }
  | {
      readonly ok: false;
      readonly code: EvidenceFailureCode;
      readonly detail: string;
      readonly path: string;
    };

function mergeFs(override?: Partial<EvidenceFsDeps>): EvidenceFsDeps {
  return override ? { ...DEFAULT_FS, ...override } : DEFAULT_FS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errnoCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Deterministic recursive key-sorted JSON serialization for replay & receipt digests. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? "null" : canonicalJson(item)));
    return `[${items.join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const pairs: string[] = [];
  for (const key of keys) {
    const val = record[key];
    if (val === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(val)}`);
  }
  return `{${pairs.join(",")}}`;
}

export function normalizeRelativePath(value: string): string {
  const slashes = value.replaceAll("\\", "/").replace(/\/+/g, "/");
  return slashes.replace(/^(?:\.\/)+/, "");
}

export function isUnsafeRelativePath(value: string): boolean {
  if (value.length === 0 || value.includes("\0")) return true;
  if (value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(value)) {
    return true;
  }
  return value.split(/[\\/]/).some((segment) => segment === "..");
}

function isInsideRoot(canonicalRoot: string, target: string): boolean {
  const rel = relative(canonicalRoot, target);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  const firstSegment = rel.split(/[\\/]/)[0];
  return firstSegment !== "..";
}

/** Extract structured checkable `proof_receipt` requirements from a blueprint stage. */
export function getCheckableRequiredOutputs(stage: BlueprintStage): RequiredProofReceiptOutput[] {
  if (stage.kind === "approve" || !stage.requiredOutputs) return [];
  return stage.requiredOutputs.filter(
    (entry): entry is RequiredProofReceiptOutput => typeof entry !== "string",
  );
}

/** Extract legacy descriptive string labels from a blueprint stage. */
export function getLegacyRequiredOutputs(stage: BlueprintStage): string[] {
  if (stage.kind === "approve" || !stage.requiredOutputs) return [];
  return stage.requiredOutputs.filter((entry): entry is string => typeof entry === "string");
}

export function computeReceiptDigest(receipt: Omit<StageEvidenceReceipt, "receiptDigest">): string {
  return sha256(canonicalJson(receipt));
}

export function computeReplayDigest(manifest: Omit<StageEvidenceManifest, "replayDigest">): string {
  return sha256(canonicalJson(manifest));
}

/** Build a schema-valid, digest-bound StageEvidenceReceipt. */
export function createStageEvidenceReceipt(
  input: Omit<StageEvidenceReceiptInput, "receiptDigest">,
): StageEvidenceReceipt {
  const parsed = StageEvidenceReceiptSchema.parse(input);
  const { receiptDigest: _ignored, ...withoutDigest } = parsed;
  const receiptDigest = computeReceiptDigest(withoutDigest);
  return { ...withoutDigest, receiptDigest };
}

/** Bind an existing ProofReceipt (from proof-of-work / run-ledger) to a blueprint stage attempt and revision. */
export function bindProofReceiptToStage(
  receipt: ProofReceipt,
  binding: {
    readonly runId: string;
    readonly stageId: string;
    readonly attempt: number;
    readonly revision: string;
    readonly artifacts: readonly EvidenceArtifactRef[];
    readonly claimId?: string;
    readonly requirementId?: string;
    readonly expiresAt?: string;
    readonly recordedAt?: string;
  },
): StageEvidenceReceipt {
  return createStageEvidenceReceipt({
    schemaVersion: 1,
    ...(binding.requirementId ? { requirementId: binding.requirementId } : {}),
    runId: binding.runId,
    stageId: binding.stageId,
    attempt: binding.attempt,
    ...(binding.claimId ? { claimId: binding.claimId } : {}),
    revision: binding.revision,
    gate: receipt.gate,
    verdict: receipt.verdict,
    ...(receipt.command ? { command: receipt.command } : {}),
    ...(receipt.detail !== undefined ? { detail: receipt.detail } : {}),
    recordedAt: binding.recordedAt ?? receipt.recordedAt ?? isoNow(),
    ...(binding.expiresAt ? { expiresAt: binding.expiresAt } : {}),
    artifacts: [...binding.artifacts],
  });
}

function hasGitAncestor(startDir: string): boolean {
  if (process.env.GIT_DIR) return true;
  let current = resolve(startDir);
  while (true) {
    if (existsSync(join(current, ".git"))) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** Resolve current git HEAD SHA for `projectRoot`, or null outside a repo or when git is unavailable. */
export async function resolveGitHead(projectRoot: string): Promise<string | null> {
  const abs = resolve(projectRoot);
  if (!hasGitAncestor(abs)) return null;
  try {
    const out = await runGit(["rev-parse", "--verify", "HEAD"], { cwd: abs });
    const parsed = GitRevisionSchema.safeParse(out);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Open a regular file strictly inside `canonicalRoot` without following symlinks
 *  or blocking on FIFOs, then stat and read through the opened file descriptor. */
async function readConfinedRegularFile(
  canonicalRoot: string,
  relativePath: string,
): Promise<{ bytes: Uint8Array; stats: Stats }> {
  const normalized = normalizeRelativePath(relativePath);
  const segments = normalized.split("/").filter((s) => s.length > 0 && s !== ".");
  if (segments.length === 0) {
    const err = new Error("path resolves to directory") as NodeJS.ErrnoException;
    err.code = "EISDIR";
    throw err;
  }

  // SHORTCUT: verify ancestor inodes before and after O_NOFOLLOW|O_NONBLOCK open instead of openat2.
  // ceiling: concurrent local writer renaming a parent directory inside the project root during open
  // upgrade: switch to native openat2(RESOLVE_BENEATH) once Bun exposes descriptor-relative no-follow opens
  const ancestors: Array<{ path: string; dev: number; ino: number }> = [];
  let current = canonicalRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (!seg) continue;
    current = join(current, seg);
    const lst = await lstat(current);
    if (lst.isSymbolicLink()) {
      const err = new Error("symlink traversal forbidden") as NodeJS.ErrnoException;
      err.code = "ELOOP";
      throw err;
    }
    if (!lst.isDirectory()) {
      const err = new Error("not a directory") as NodeJS.ErrnoException;
      err.code = "ENOTDIR";
      throw err;
    }
    ancestors.push({ path: current, dev: lst.dev, ino: lst.ino });
  }

  const leaf = segments[segments.length - 1];
  if (!leaf) {
    const err = new Error("missing leaf path segment") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }
  const target = join(current, leaf);
  if (!isInsideRoot(canonicalRoot, target)) {
    const err = new Error("path escapes project root") as NodeJS.ErrnoException;
    err.code = "ELOOP";
    throw err;
  }

  const openFlags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const handle = await open(target, openFlags);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      const err = new Error("target is not a regular file") as NodeJS.ErrnoException;
      err.code = "EISDIR";
      throw err;
    }
    for (const anc of ancestors) {
      const postAnc = await lstat(anc.path);
      if (postAnc.isSymbolicLink() || postAnc.dev !== anc.dev || postAnc.ino !== anc.ino) {
        const err = new Error(
          "ancestor directory changed during confined open",
        ) as NodeJS.ErrnoException;
        err.code = "ELOOP";
        throw err;
      }
    }
    const postLeaf = await lstat(target);
    if (postLeaf.isSymbolicLink() || postLeaf.dev !== st.dev || postLeaf.ino !== st.ino) {
      const err = new Error("target changed during confined open") as NodeJS.ErrnoException;
      err.code = "ELOOP";
      throw err;
    }
    const realTarget = await realpath(target);
    if (!isInsideRoot(canonicalRoot, realTarget)) {
      const err = new Error("target resolved outside project root") as NodeJS.ErrnoException;
      err.code = "ELOOP";
      throw err;
    }
    const bytes = await handle.readFile();
    return { bytes, stats: st };
  } finally {
    await handle.close();
  }
}

/** Hash an existing in-project regular file into an EvidenceArtifactRef. */
export async function createEvidenceArtifactRef(
  projectRoot: string,
  relativePath: string,
  kind: ArtifactKind,
  fsOverride?: Partial<EvidenceFsDeps>,
): Promise<EvidenceArtifactRef> {
  const fs = mergeFs(fsOverride);
  if (isUnsafeRelativePath(relativePath)) {
    throw new Error(`artifact path "${relativePath}" escapes authorized project root`);
  }
  const canonicalRoot = await fs.realpath(resolve(projectRoot));
  const candidate = resolve(canonicalRoot, relativePath);
  if (!isInsideRoot(canonicalRoot, candidate)) {
    throw new Error(`artifact path "${relativePath}" escapes authorized project root`);
  }
  if (!fsOverride) {
    const { bytes } = await readConfinedRegularFile(canonicalRoot, relativePath);
    return {
      kind,
      path: normalizeRelativePath(relativePath),
      sha256: sha256(bytes),
      sizeBytes: bytes.byteLength,
    };
  }
  const realTarget = await fs.realpath(candidate);
  if (!isInsideRoot(canonicalRoot, realTarget)) {
    throw new Error(`artifact path "${relativePath}" resolves outside authorized project root`);
  }
  const st = await fs.stat(realTarget);
  if (!st.isFile()) {
    throw new Error(`artifact path "${relativePath}" is not a regular file`);
  }
  const bytes = await fs.readFile(realTarget);
  return {
    kind,
    path: normalizeRelativePath(relativePath),
    sha256: sha256(bytes),
    sizeBytes: bytes.byteLength,
  };
}

const MAX_RECEIPT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_RECEIPTS_TOTAL = 1_000;
const EVIDENCE_IO_CONCURRENCY = 32;
const UTF8_DECODER = new TextDecoder();

type LoadReceiptsFailure = Extract<LoadReceiptsResult, { readonly ok: false }>;

type InspectedEvidencePath =
  | { readonly ok: true; readonly files: readonly string[] }
  | { readonly ok: false; readonly error: LoadReceiptsFailure };

type LoadedReceiptFile =
  | { readonly ok: true; readonly parsed: unknown; readonly filePath: string }
  | { readonly ok: false; readonly error: LoadReceiptsFailure };

async function inspectEvidencePath(
  rawPath: string,
  fs: EvidenceFsDeps,
): Promise<InspectedEvidencePath> {
  const abs = resolve(rawPath);
  let st: Stats;
  try {
    st = await fs.stat(abs);
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        ok: false,
        error: {
          ok: false,
          code: "missing",
          detail: `evidence path not found: ${abs}`,
          path: abs,
        },
      };
    }
    return {
      ok: false,
      error: {
        ok: false,
        code: "inaccessible",
        detail: `unable to access evidence path ${abs}: ${errorMessage(err)}`,
        path: abs,
      },
    };
  }

  if (st.isDirectory()) {
    let names: string[];
    try {
      names = (await fs.readdir(abs))
        .filter((name) => name.endsWith(".json") && !name.startsWith("."))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch (err) {
      return {
        ok: false,
        error: {
          ok: false,
          code: "inaccessible",
          detail: `unable to list evidence directory ${abs}: ${errorMessage(err)}`,
          path: abs,
        },
      };
    }
    return {
      ok: true,
      files: names.map((name) => join(abs, name)),
    };
  }

  if (st.isFile()) {
    return { ok: true, files: [abs] };
  }

  return {
    ok: false,
    error: {
      ok: false,
      code: "inaccessible",
      detail: `evidence path is neither a regular file nor a directory: ${abs}`,
      path: abs,
    },
  };
}

async function readAndParseReceiptFile(
  filePath: string,
  options: { fs: EvidenceFsDeps; useFdConfinement: boolean; maxBytes: number },
): Promise<LoadedReceiptFile> {
  const { fs, useFdConfinement, maxBytes } = options;
  let bytes: Uint8Array;
  try {
    if (useFdConfinement) {
      const openFlags =
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
      const handle = await open(filePath, openFlags);
      try {
        const fileStat = await handle.stat();
        if (!fileStat.isFile()) {
          return {
            ok: false,
            error: {
              ok: false,
              code: "inaccessible",
              detail: `evidence receipt is not a regular file: ${filePath}`,
              path: filePath,
            },
          };
        }
        if (fileStat.size > maxBytes) {
          return {
            ok: false,
            error: {
              ok: false,
              code: "invalid_receipt",
              detail: `evidence receipt exceeds size limit (${fileStat.size} > ${maxBytes} bytes): ${filePath}`,
              path: filePath,
            },
          };
        }
        bytes = await handle.readFile();
      } finally {
        await handle.close();
      }
    } else {
      bytes = await fs.readFile(filePath);
    }
    if (bytes.byteLength > maxBytes) {
      return {
        ok: false,
        error: {
          ok: false,
          code: "invalid_receipt",
          detail: `evidence receipt exceeds size limit (${bytes.byteLength} > ${maxBytes} bytes): ${filePath}`,
          path: filePath,
        },
      };
    }
  } catch (err) {
    const code = errnoCode(err);
    return {
      ok: false,
      error: {
        ok: false,
        code: code === "ENOENT" ? "missing" : "inaccessible",
        detail: `unable to read evidence receipt ${filePath}: ${errorMessage(err)}`,
        path: filePath,
      },
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(UTF8_DECODER.decode(bytes));
  } catch (err) {
    return {
      ok: false,
      error: {
        ok: false,
        code: "invalid_receipt",
        detail: `invalid JSON in evidence receipt ${filePath}: ${errorMessage(err)}`,
        path: filePath,
      },
    };
  }
  return { ok: true, parsed, filePath };
}

/** Load raw evidence receipt JSON object(s) from one or more file/directory paths. */
export async function loadEvidenceReceipts(
  evidencePaths: readonly string[],
  options: { fs?: Partial<EvidenceFsDeps>; maxBytes?: number; maxReceipts?: number } = {},
): Promise<LoadReceiptsResult> {
  const fs = mergeFs(options.fs);
  const maxBytes = options.maxBytes ?? MAX_RECEIPT_FILE_BYTES;
  const maxReceipts = options.maxReceipts ?? MAX_RECEIPTS_TOTAL;
  const useFdConfinement = !options.fs;
  const receipts: unknown[] = [];

  let earliestPathFailure = Number.POSITIVE_INFINITY;
  const inspectedPaths = await mapConcurrent(
    evidencePaths,
    EVIDENCE_IO_CONCURRENCY,
    async (rawPath, index): Promise<InspectedEvidencePath | null> => {
      if (index > earliestPathFailure) return null;
      const result = await inspectEvidencePath(rawPath, fs);
      if (!result.ok && index < earliestPathFailure) {
        earliestPathFailure = index;
      }
      return result;
    },
  );

  const filesToRead: string[] = [];
  let trailingPathError: LoadReceiptsFailure | null = null;
  for (const inspected of inspectedPaths) {
    if (inspected === null) break;
    if (!inspected.ok) {
      trailingPathError = inspected.error;
      break;
    }
    for (const filePath of inspected.files) {
      filesToRead.push(filePath);
    }
  }

  let offset = 0;
  while (offset < filesToRead.length) {
    const remainingBudget = Math.max(0, maxReceipts - receipts.length);
    const chunkEnd = Math.min(filesToRead.length, offset + remainingBudget + 1);
    const chunk = filesToRead.slice(offset, chunkEnd);
    offset = chunkEnd;

    let earliestFileFailure = Number.POSITIVE_INFINITY;
    const loadedChunk = await mapConcurrent(
      chunk,
      EVIDENCE_IO_CONCURRENCY,
      async (filePath, index): Promise<LoadedReceiptFile | null> => {
        if (index > earliestFileFailure) return null;
        const result = await readAndParseReceiptFile(filePath, {
          fs,
          useFdConfinement,
          maxBytes,
        });
        if (!result.ok && index < earliestFileFailure) {
          earliestFileFailure = index;
        }
        return result;
      },
    );

    for (const loaded of loadedChunk) {
      if (loaded === null) continue;
      if (!loaded.ok) return loaded.error;
      if (Array.isArray(loaded.parsed)) {
        for (const entry of loaded.parsed) {
          if (receipts.length >= maxReceipts) {
            return {
              ok: false,
              code: "invalid_receipt",
              detail: `evidence receipt count exceeds limit (${maxReceipts}): ${loaded.filePath}`,
              path: loaded.filePath,
            };
          }
          receipts.push(entry);
        }
      } else {
        if (receipts.length >= maxReceipts) {
          return {
            ok: false,
            code: "invalid_receipt",
            detail: `evidence receipt count exceeds limit (${maxReceipts}): ${loaded.filePath}`,
            path: loaded.filePath,
          };
        }
        receipts.push(loaded.parsed);
      }
    }
  }

  if (trailingPathError !== null) {
    return trailingPathError;
  }

  return { ok: true, receipts };
}

interface ArtifactInspection {
  readonly observation: EvidenceObservation;
  readonly error?: { readonly code: EvidenceFailureCode; readonly detail: string };
}

async function inspectProjectArtifact(
  canonicalRoot: string,
  requirementId: string,
  gate: string,
  ref: EvidenceArtifactRef,
  options: { nowMs: number; maxAgeDays?: number; fs: EvidenceFsDeps; useFdConfinement: boolean },
): Promise<ArtifactInspection> {
  const { fs } = options;
  const baseObs = {
    requirementId,
    gate,
    path: ref.path,
    expectedSha256: ref.sha256,
  };

  if (isUnsafeRelativePath(ref.path)) {
    return {
      observation: { ...baseObs, contained: false, status: "outside_project" },
      error: {
        code: "outside_project",
        detail: `artifact "${ref.path}" escapes authorized project root`,
      },
    };
  }

  const candidate = resolve(canonicalRoot, ref.path);
  if (!isInsideRoot(canonicalRoot, candidate)) {
    return {
      observation: { ...baseObs, contained: false, status: "outside_project" },
      error: {
        code: "outside_project",
        detail: `artifact "${ref.path}" resolves outside authorized project root`,
      },
    };
  }

  let lst: Stats;
  try {
    lst = await fs.lstat(candidate);
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        observation: { ...baseObs, contained: true, status: "missing" },
        error: {
          code: "missing",
          detail: `required artifact "${ref.path}" does not exist`,
        },
      };
    }
    return {
      observation: { ...baseObs, contained: true, status: "inaccessible" },
      error: {
        code: "inaccessible",
        detail: `cannot stat artifact "${ref.path}": ${errorMessage(err)}`,
      },
    };
  }

  let realTarget: string;
  try {
    realTarget = await fs.realpath(candidate);
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") {
      if (lst.isSymbolicLink()) {
        try {
          const linkTarget = await fs.readlink(candidate);
          const resolvedLink = resolve(dirname(candidate), linkTarget);
          if (!isInsideRoot(canonicalRoot, resolvedLink)) {
            return {
              observation: { ...baseObs, contained: false, status: "outside_project" },
              error: {
                code: "outside_project",
                detail: `artifact symlink "${ref.path}" points outside authorized project root`,
              },
            };
          }
        } catch {
          // Fall through to missing if readlink fails.
        }
      }
      return {
        observation: { ...baseObs, contained: true, status: "missing" },
        error: {
          code: "missing",
          detail: `required artifact "${ref.path}" does not exist`,
        },
      };
    }
    return {
      observation: { ...baseObs, contained: true, status: "inaccessible" },
      error: {
        code: "inaccessible",
        detail: `cannot resolve artifact "${ref.path}": ${errorMessage(err)}`,
      },
    };
  }

  if (!isInsideRoot(canonicalRoot, realTarget)) {
    return {
      observation: { ...baseObs, contained: false, status: "outside_project" },
      error: {
        code: "outside_project",
        detail: `artifact "${ref.path}" resolves outside authorized project root`,
      },
    };
  }

  let st: Stats;
  let bytes: Uint8Array;
  if (options.useFdConfinement) {
    try {
      const opened = await readConfinedRegularFile(canonicalRoot, ref.path);
      st = opened.stats;
      bytes = opened.bytes;
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ELOOP") {
        return {
          observation: { ...baseObs, contained: false, status: "outside_project" },
          error: {
            code: "outside_project",
            detail: `artifact "${ref.path}" traverses a symlink outside root-confined open`,
          },
        };
      }
      if (code === "ENOENT" || code === "ENOTDIR") {
        return {
          observation: { ...baseObs, contained: true, status: "missing" },
          error: {
            code: "missing",
            detail: `required artifact "${ref.path}" vanished before verification`,
          },
        };
      }
      if (code === "EISDIR") {
        return {
          observation: { ...baseObs, contained: true, status: "inaccessible" },
          error: {
            code: "inaccessible",
            detail: `artifact "${ref.path}" is not a regular file`,
          },
        };
      }
      return {
        observation: { ...baseObs, contained: true, status: "inaccessible" },
        error: {
          code: "inaccessible",
          detail: `permission denied or unreadable artifact "${ref.path}": ${errorMessage(err)}`,
        },
      };
    }
  } else {
    try {
      st = await fs.stat(realTarget);
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT" || code === "ENOTDIR") {
        return {
          observation: { ...baseObs, contained: true, status: "missing" },
          error: {
            code: "missing",
            detail: `required artifact "${ref.path}" vanished before verification`,
          },
        };
      }
      return {
        observation: { ...baseObs, contained: true, status: "inaccessible" },
        error: {
          code: "inaccessible",
          detail: `cannot access artifact "${ref.path}": ${errorMessage(err)}`,
        },
      };
    }

    if (!st.isFile()) {
      return {
        observation: { ...baseObs, contained: true, status: "inaccessible" },
        error: {
          code: "inaccessible",
          detail: `artifact "${ref.path}" is not a regular file`,
        },
      };
    }

    try {
      bytes = await fs.readFile(realTarget);
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT") {
        return {
          observation: { ...baseObs, contained: true, status: "missing" },
          error: {
            code: "missing",
            detail: `required artifact "${ref.path}" vanished before hashing`,
          },
        };
      }
      return {
        observation: { ...baseObs, contained: true, status: "inaccessible" },
        error: {
          code: "inaccessible",
          detail: `permission denied or unreadable artifact "${ref.path}": ${errorMessage(err)}`,
        },
      };
    }
  }

  const observedSha256 = sha256(bytes);
  const observedSizeBytes = bytes.byteLength;

  if (
    observedSha256 !== ref.sha256 ||
    (ref.sizeBytes !== undefined && observedSizeBytes !== ref.sizeBytes)
  ) {
    return {
      observation: {
        ...baseObs,
        contained: true,
        observedSha256,
        observedSizeBytes,
        status: "changed",
      },
      error: {
        code: "changed",
        detail: `artifact "${ref.path}" content changed (expected sha256 ${ref.sha256.slice(0, 12)}, got ${observedSha256.slice(0, 12)})`,
      },
    };
  }

  if (options.maxAgeDays !== undefined) {
    const cutoffMs = options.nowMs - options.maxAgeDays * 24 * 60 * 60 * 1000;
    if (st.mtimeMs < cutoffMs) {
      return {
        observation: {
          ...baseObs,
          contained: true,
          observedSha256,
          observedSizeBytes,
          status: "verified",
        },
        error: {
          code: "expired",
          detail: `artifact "${ref.path}" exceeded ${options.maxAgeDays}-day retention window`,
        },
      };
    }
  }

  return {
    observation: {
      ...baseObs,
      contained: true,
      observedSha256,
      observedSizeBytes,
      status: "verified",
    },
  };
}

function receiptMatchesRequirementConstraints(
  req: RequiredProofReceiptOutput,
  receipt: StageEvidenceReceipt,
): boolean {
  const expectedPath = req.path !== undefined ? normalizeRelativePath(req.path) : undefined;
  return receipt.artifacts.some((artifact) => {
    if (req.artifactKind !== undefined && artifact.kind !== req.artifactKind) return false;
    if (expectedPath !== undefined && normalizeRelativePath(artifact.path) !== expectedPath) {
      return false;
    }
    return true;
  });
}

function validateReceiptMetadata(
  req: RequiredProofReceiptOutput,
  receipt: StageEvidenceReceipt,
  context: {
    runId: string;
    stageId: string;
    attempt: number;
    claimId?: string;
    expectedRevision: string;
    evaluatedAtMs: number;
    defaultMaxAgeSeconds?: number;
  },
): UnmetEvidenceRequirement[] {
  const unmet: UnmetEvidenceRequirement[] = [];

  if (receipt.receiptDigest !== undefined) {
    const { receiptDigest, ...withoutDigest } = receipt;
    const expectedDigest = computeReceiptDigest(withoutDigest);
    if (receiptDigest !== expectedDigest) {
      unmet.push({
        requirementId: req.id,
        gate: req.gate,
        code: "invalid_receipt",
        detail: `proof receipt digest mismatch for "${req.id}" (expected ${expectedDigest.slice(0, 12)}, got ${receiptDigest.slice(0, 12)})`,
      });
      return unmet;
    }
  }

  if (receipt.runId !== context.runId) {
    unmet.push({
      requirementId: req.id,
      gate: req.gate,
      code: "invalid_receipt",
      detail: `proof receipt runId "${receipt.runId}" does not match active run "${context.runId}"`,
    });
  }

  if (receipt.stageId !== context.stageId) {
    unmet.push({
      requirementId: req.id,
      gate: req.gate,
      code: "invalid_receipt",
      detail: `proof receipt stageId "${receipt.stageId}" does not match stage "${context.stageId}"`,
    });
  }

  if (receipt.gate !== req.gate) {
    unmet.push({
      requirementId: req.id,
      gate: req.gate,
      code: "invalid_receipt",
      detail: `proof receipt gate "${receipt.gate}" does not match required gate "${req.gate}"`,
    });
  }

  if (receipt.verdict !== "pass") {
    unmet.push({
      requirementId: req.id,
      gate: req.gate,
      code: "invalid_receipt",
      detail: `proof receipt for "${req.id}" has verdict "${receipt.verdict}" (expected "pass")`,
    });
  }

  if (receipt.revision !== context.expectedRevision) {
    unmet.push({
      requirementId: req.id,
      gate: req.gate,
      code: "revision_mismatch",
      detail: `proof receipt for "${req.id}" targets revision ${receipt.revision.slice(0, 12)}, not current revision ${context.expectedRevision.slice(0, 12)}`,
      expectedRevision: context.expectedRevision,
      actualRevision: receipt.revision,
    });
  }

  if (receipt.attempt !== context.attempt) {
    unmet.push({
      requirementId: req.id,
      gate: req.gate,
      code: "attempt_mismatch",
      detail: `proof receipt for "${req.id}" targets attempt ${receipt.attempt}, not active attempt ${context.attempt}`,
      expectedAttempt: context.attempt,
      actualAttempt: receipt.attempt,
    });
  } else if (
    context.claimId !== undefined &&
    receipt.claimId !== undefined &&
    receipt.claimId !== context.claimId
  ) {
    unmet.push({
      requirementId: req.id,
      gate: req.gate,
      code: "attempt_mismatch",
      detail: `proof receipt for "${req.id}" claimId "${receipt.claimId}" does not match active claim "${context.claimId}"`,
      expectedAttempt: context.attempt,
      actualAttempt: receipt.attempt,
    });
  }

  const recordedMs = Date.parse(receipt.recordedAt);
  if (Number.isNaN(recordedMs)) {
    unmet.push({
      requirementId: req.id,
      gate: req.gate,
      code: "invalid_receipt",
      detail: `proof receipt for "${req.id}" has invalid recordedAt timestamp`,
    });
  } else {
    if (recordedMs > context.evaluatedAtMs) {
      unmet.push({
        requirementId: req.id,
        gate: req.gate,
        code: "invalid_receipt",
        detail: `proof receipt for "${req.id}" has future recordedAt timestamp ${receipt.recordedAt}`,
      });
    }
    if (receipt.expiresAt !== undefined) {
      const expiresMs = Date.parse(receipt.expiresAt);
      if (Number.isNaN(expiresMs)) {
        unmet.push({
          requirementId: req.id,
          gate: req.gate,
          code: "invalid_receipt",
          detail: `proof receipt for "${req.id}" has invalid expiresAt timestamp`,
        });
      } else if (context.evaluatedAtMs >= expiresMs) {
        unmet.push({
          requirementId: req.id,
          gate: req.gate,
          code: "expired",
          detail: `proof receipt for "${req.id}" expired at ${receipt.expiresAt}`,
        });
      }
    }
    const maxAgeSeconds = req.maxAgeSeconds ?? context.defaultMaxAgeSeconds;
    if (maxAgeSeconds !== undefined && context.evaluatedAtMs - recordedMs > maxAgeSeconds * 1000) {
      unmet.push({
        requirementId: req.id,
        gate: req.gate,
        code: "expired",
        detail: `proof receipt for "${req.id}" exceeded maxAgeSeconds (${maxAgeSeconds}s)`,
      });
    }
  }

  if (!receiptMatchesRequirementConstraints(req, receipt)) {
    const expectedParts = [
      req.artifactKind ? `kind=${req.artifactKind}` : null,
      req.path ? `path=${req.path}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    unmet.push({
      requirementId: req.id,
      gate: req.gate,
      code: "invalid_receipt",
      detail: `proof receipt for "${req.id}" does not include matching artifact (${expectedParts})`,
      ...(req.path ? { path: req.path } : {}),
    });
  }

  return unmet;
}

function candidateTargetsRequirement(raw: unknown, req: RequiredProofReceiptOutput): boolean {
  if (!isRecord(raw)) return false;
  if (typeof raw.requirementId === "string") {
    return raw.requirementId === req.id;
  }
  return typeof raw.gate === "string" && raw.gate === req.gate;
}

function scoreReceiptCandidate(
  receipt: StageEvidenceReceipt,
  req: RequiredProofReceiptOutput,
  context: {
    runId: string;
    stageId: string;
    attempt: number;
    claimId?: string;
    expectedRevision: string;
  },
): number {
  let score = 0;
  if (receipt.runId === context.runId) score += 32;
  if (receipt.stageId === context.stageId) score += 16;
  if (receipt.revision === context.expectedRevision) score += 8;
  if (receipt.attempt === context.attempt) score += 4;
  if (context.claimId === undefined || receipt.claimId === context.claimId) score += 2;
  if (receipt.requirementId === req.id) score += 1;
  if (receipt.verdict === "pass") score += 0.5;
  return score;
}

/**
 * Verify all checkable `requiredOutputs` (and check-result revision alignment) for a stage
 * against the authorized `projectRoot`, producing a replayable StageEvidenceManifest.
 */
export async function verifyStageEvidence(
  input: VerifyStageEvidenceInput,
): Promise<EvidenceVerificationResult> {
  const fs = mergeFs(input.fs);
  const evaluatedAt = input.now ?? isoNow();
  const evaluatedAtMs = Date.parse(evaluatedAt);
  if (Number.isNaN(evaluatedAtMs)) {
    throw new Error(`invalid evaluation timestamp: "${evaluatedAt}"`);
  }

  const rawRequirements = getCheckableRequiredOutputs(input.stage);
  const requirements = rawRequirements.map((req) =>
    req.maxAgeSeconds === undefined && input.defaultMaxAgeSeconds !== undefined
      ? { ...req, maxAgeSeconds: input.defaultMaxAgeSeconds }
      : req,
  );
  const validRevision =
    input.expectedRevision !== null && GitRevisionSchema.safeParse(input.expectedRevision).success
      ? input.expectedRevision
      : null;

  const unmetRequirements: UnmetEvidenceRequirement[] = [];
  const selectedReceipts: StageEvidenceReceipt[] = [];
  const observations: EvidenceObservation[] = [];

  // A successful shell check from another revision never satisfies completion.
  if (input.checkResults) {
    for (const check of input.checkResults) {
      if (check.revision !== undefined) {
        if (validRevision === null || check.revision !== validRevision) {
          unmetRequirements.push({
            requirementId: check.id,
            code: "revision_mismatch",
            detail: `check "${check.id}" ran on revision ${check.revision.slice(0, 12)}, not current revision ${validRevision ? validRevision.slice(0, 12) : "unknown"}`,
            ...(validRevision ? { expectedRevision: validRevision } : {}),
            actualRevision: check.revision,
          });
        }
      }
    }
  }

  let canonicalRoot: string | null = null;
  let rootAccessError: { code: EvidenceFailureCode; detail: string } | null = null;
  if (requirements.length > 0) {
    try {
      canonicalRoot = await fs.realpath(resolve(input.projectRoot));
    } catch (err) {
      const code = errnoCode(err);
      rootAccessError = {
        code: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "inaccessible",
        detail: `cannot access authorized project root "${input.projectRoot}": ${errorMessage(err)}`,
      };
    }
  }

  const ioLimiter = createConcurrencyLimiter(EVIDENCE_IO_CONCURRENCY);
  const requirementOutcomes = await mapConcurrent(
    requirements,
    EVIDENCE_IO_CONCURRENCY,
    async (
      req,
    ): Promise<{
      readonly selectedReceipt?: StageEvidenceReceipt;
      readonly observations: readonly EvidenceObservation[];
      readonly unmet: readonly UnmetEvidenceRequirement[];
    }> => {
      if (validRevision === null) {
        return {
          observations: [],
          unmet: [
            {
              requirementId: req.id,
              gate: req.gate,
              code: "revision_mismatch",
              detail: `cannot bind required output "${req.id}" because current git revision is unavailable`,
              ...(input.expectedRevision ? { actualRevision: input.expectedRevision } : {}),
            },
          ],
        };
      }

      if (rootAccessError !== null || canonicalRoot === null) {
        return {
          observations: [],
          unmet: [
            {
              requirementId: req.id,
              gate: req.gate,
              code: rootAccessError?.code ?? "inaccessible",
              detail: rootAccessError?.detail ?? "authorized project root is inaccessible",
            },
          ],
        };
      }

      const targetedRaw = input.receipts.filter((raw) => candidateTargetsRequirement(raw, req));
      const parsedCandidates: StageEvidenceReceipt[] = [];
      const malformedMessages: string[] = [];

      for (const raw of targetedRaw) {
        const parsed = StageEvidenceReceiptSchema.safeParse(raw);
        if (parsed.success) {
          parsedCandidates.push(parsed.data);
        } else {
          const summary = parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
            .join("; ");
          malformedMessages.push(summary);
        }
      }

      if (parsedCandidates.length === 0) {
        if (malformedMessages.length > 0) {
          return {
            observations: [],
            unmet: [
              {
                requirementId: req.id,
                gate: req.gate,
                code: "invalid_receipt",
                detail: `malformed proof receipt for "${req.id}": ${malformedMessages[0]}`,
              },
            ],
          };
        }
        const untargetedMalformed = input.receipts.find(
          (raw) =>
            !isRecord(raw) ||
            (typeof raw.requirementId !== "string" && typeof raw.gate !== "string"),
        );
        if (untargetedMalformed !== undefined) {
          const errResult = StageEvidenceReceiptSchema.safeParse(untargetedMalformed);
          const summary = errResult.success
            ? "receipt missing target requirementId or gate"
            : errResult.error.issues
                .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
                .join("; ");
          return {
            observations: [],
            unmet: [
              {
                requirementId: req.id,
                gate: req.gate,
                code: "invalid_receipt",
                detail: `malformed proof receipt supplied for "${req.id}": ${summary}`,
              },
            ],
          };
        }
        return {
          observations: [],
          unmet: [
            {
              requirementId: req.id,
              gate: req.gate,
              code: "missing",
              detail: `missing proof receipt for required output "${req.id}" (gate "${req.gate}")`,
              ...(req.path ? { path: req.path } : {}),
            },
          ],
        };
      }

      const rankContext = {
        runId: input.runId,
        stageId: input.stage.id,
        attempt: input.attempt,
        claimId: input.claimId,
        expectedRevision: validRevision,
      };

      parsedCandidates.sort((a, b) => {
        const scoreDiff =
          scoreReceiptCandidate(b, req, rankContext) - scoreReceiptCandidate(a, req, rankContext);
        if (scoreDiff !== 0) return scoreDiff;
        return Date.parse(b.recordedAt) - Date.parse(a.recordedAt);
      });

      let bestFailure: {
        receipt: StageEvidenceReceipt;
        errors: UnmetEvidenceRequirement[];
        observations: EvidenceObservation[];
      } | null = null;

      for (const candidate of parsedCandidates) {
        const metaErrors = validateReceiptMetadata(req, candidate, {
          ...rankContext,
          evaluatedAtMs,
          defaultMaxAgeSeconds: input.defaultMaxAgeSeconds,
        });

        const candidateObservations: EvidenceObservation[] = [];
        const artifactErrors: UnmetEvidenceRequirement[] = [];

        // Inspect artifacts even if metadata fails so the manifest captures deterministic
        // observations for replay, except when the receipt digest itself was tampered.
        const digestInvalid = metaErrors.some(
          (err) => err.code === "invalid_receipt" && err.detail.includes("digest mismatch"),
        );
        if (!digestInvalid) {
          const inspections = await mapConcurrent(
            candidate.artifacts,
            EVIDENCE_IO_CONCURRENCY,
            (artifact) =>
              ioLimiter.run(() =>
                inspectProjectArtifact(canonicalRoot, req.id, req.gate, artifact, {
                  nowMs: evaluatedAtMs,
                  maxAgeDays: input.artifactMaxAgeDays,
                  fs,
                  useFdConfinement: input.fs === undefined,
                }),
              ),
          );
          for (let i = 0; i < candidate.artifacts.length; i++) {
            const artifact = candidate.artifacts[i] as EvidenceArtifactRef;
            const inspected = inspections[i] as ArtifactInspection;
            candidateObservations.push(inspected.observation);
            if (inspected.error) {
              artifactErrors.push({
                requirementId: req.id,
                gate: req.gate,
                code: inspected.error.code,
                detail: inspected.error.detail,
                path: artifact.path,
              });
            }
          }
        }

        const combinedErrors = [...metaErrors, ...artifactErrors];
        if (combinedErrors.length === 0) {
          return {
            selectedReceipt: candidate,
            observations: candidateObservations,
            unmet: [],
          };
        }

        if (bestFailure === null) {
          bestFailure = {
            receipt: candidate,
            errors: combinedErrors,
            observations: candidateObservations,
          };
        }
      }

      if (bestFailure !== null) {
        return {
          selectedReceipt: bestFailure.receipt,
          observations: bestFailure.observations,
          unmet: bestFailure.errors,
        };
      }

      return { observations: [], unmet: [] };
    },
  );

  for (const outcome of requirementOutcomes) {
    if (outcome.selectedReceipt !== undefined) {
      selectedReceipts.push(outcome.selectedReceipt);
    }
    observations.push(...outcome.observations);
    unmetRequirements.push(...outcome.unmet);
  }

  const verdict: "pass" | "fail" = unmetRequirements.length === 0 ? "pass" : "fail";
  const manifestBody: Omit<StageEvidenceManifest, "replayDigest"> = {
    version: 1,
    runId: input.runId,
    blueprintHash: input.blueprintHash,
    stageId: input.stage.id,
    attempt: input.attempt,
    ...(input.claimId ? { claimId: input.claimId } : {}),
    revision: validRevision,
    evaluatedAt,
    requirements,
    receipts: selectedReceipts,
    observations,
    verdict,
    unmetRequirements,
  };
  const replayDigest = computeReplayDigest(manifestBody);
  const manifest: StageEvidenceManifest = { ...manifestBody, replayDigest };

  return {
    ok: verdict === "pass",
    manifest,
    unmetRequirements,
  };
}

/**
 * Deterministically replay a recorded StageEvidenceManifest purely in memory.
 * Zero subprocesses, zero network calls, zero filesystem I/O.
 */
export function replayStageEvidence(
  manifestInput: unknown,
  expected: ReplayExpectation = {},
): StageReplayResult {
  const parsed = StageEvidenceManifestSchema.safeParse(manifestInput);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    return {
      ok: false,
      verdict: "fail",
      replayDigest: null,
      unmetRequirements: [
        {
          requirementId: "manifest",
          code: "invalid_receipt",
          detail: `invalid stage evidence manifest: ${summary}`,
        },
      ],
    };
  }

  const manifest = parsed.data;
  const { replayDigest, ...withoutDigest } = manifest;
  const recomputedDigest = computeReplayDigest(withoutDigest);
  const unmet: UnmetEvidenceRequirement[] = [];

  if (recomputedDigest !== replayDigest) {
    unmet.push({
      requirementId: "manifest",
      code: "changed",
      detail: `evidence manifest replayDigest mismatch (expected ${recomputedDigest.slice(0, 12)}, got ${replayDigest.slice(0, 12)})`,
    });
  }

  if (expected.blueprintHash !== undefined && manifest.blueprintHash !== expected.blueprintHash) {
    unmet.push({
      requirementId: "manifest",
      code: "invalid_receipt",
      detail: `evidence manifest blueprintHash ${manifest.blueprintHash.slice(0, 12)} does not match ${expected.blueprintHash.slice(0, 12)}`,
    });
  }

  if (expected.runId !== undefined && manifest.runId !== expected.runId) {
    unmet.push({
      requirementId: "manifest",
      code: "invalid_receipt",
      detail: `evidence manifest runId "${manifest.runId}" does not match "${expected.runId}"`,
    });
  }

  if (expected.stage !== undefined && manifest.stageId !== expected.stage.id) {
    unmet.push({
      requirementId: "manifest",
      code: "invalid_receipt",
      detail: `evidence manifest stageId "${manifest.stageId}" does not match "${expected.stage.id}"`,
    });
  }

  if (expected.expectedAttempt !== undefined && manifest.attempt !== expected.expectedAttempt) {
    unmet.push({
      requirementId: "manifest",
      code: "attempt_mismatch",
      detail: `evidence manifest attempt ${manifest.attempt} does not match expected attempt ${expected.expectedAttempt}`,
      expectedAttempt: expected.expectedAttempt,
      actualAttempt: manifest.attempt,
    });
  }

  if (expected.expectedClaimId !== undefined && manifest.claimId !== expected.expectedClaimId) {
    unmet.push({
      requirementId: "manifest",
      code: "attempt_mismatch",
      detail: `evidence manifest claimId "${manifest.claimId ?? "none"}" does not match expected claim "${expected.expectedClaimId}"`,
      expectedAttempt: expected.expectedAttempt ?? manifest.attempt,
      actualAttempt: manifest.attempt,
    });
  }

  if (expected.expectedRevision !== undefined && manifest.revision !== expected.expectedRevision) {
    unmet.push({
      requirementId: "manifest",
      code: "revision_mismatch",
      detail: `evidence manifest revision ${manifest.revision ? manifest.revision.slice(0, 12) : "none"} does not match expected revision ${expected.expectedRevision.slice(0, 12)}`,
      ...(GitRevisionSchema.safeParse(expected.expectedRevision).success
        ? { expectedRevision: expected.expectedRevision }
        : {}),
      ...(manifest.revision ? { actualRevision: manifest.revision } : {}),
    });
  }

  if (expected.stage !== undefined) {
    const required = getCheckableRequiredOutputs(expected.stage);
    const manifestReqById = new Map(manifest.requirements.map((r) => [r.id, r]));
    for (const req of required) {
      const recorded = manifestReqById.get(req.id);
      const matchesCore =
        recorded !== undefined &&
        recorded.id === req.id &&
        recorded.kind === req.kind &&
        recorded.gate === req.gate &&
        recorded.artifactKind === req.artifactKind &&
        recorded.path === req.path &&
        recorded.description === req.description &&
        (req.maxAgeSeconds === undefined ||
          (recorded.maxAgeSeconds !== undefined && recorded.maxAgeSeconds <= req.maxAgeSeconds));
      if (!matchesCore) {
        unmet.push({
          requirementId: req.id,
          gate: req.gate,
          code: "missing",
          detail: `evidence manifest does not cover required output "${req.id}"`,
          ...(req.path ? { path: req.path } : {}),
        });
      }
    }
  }

  const evaluatedAtMs = Date.parse(manifest.evaluatedAt);
  if (Number.isNaN(evaluatedAtMs)) {
    unmet.push({
      requirementId: "manifest",
      code: "invalid_receipt",
      detail: `evidence manifest evaluatedAt "${manifest.evaluatedAt}" is invalid`,
    });
  }

  let expiryCheckMs = evaluatedAtMs;
  if (expected.checkExpiryAt !== undefined) {
    const parsedCheck = Date.parse(expected.checkExpiryAt);
    if (Number.isNaN(parsedCheck)) {
      unmet.push({
        requirementId: "manifest",
        code: "invalid_receipt",
        detail: `invalid checkExpiryAt timestamp "${expected.checkExpiryAt}"`,
      });
    } else {
      if (!Number.isNaN(evaluatedAtMs) && evaluatedAtMs > parsedCheck) {
        unmet.push({
          requirementId: "manifest",
          code: "invalid_receipt",
          detail: `evidence manifest evaluatedAt ${manifest.evaluatedAt} is in the future relative to ${expected.checkExpiryAt}`,
        });
      }
      expiryCheckMs = parsedCheck;
    }
  }

  // Re-evaluate recorded requirements, receipts, and observations purely in memory.
  const obsByKey = new Map<string, EvidenceObservation>();
  for (const obs of manifest.observations) {
    obsByKey.set(`${obs.requirementId}\0${obs.gate}\0${normalizeRelativePath(obs.path)}`, obs);
  }

  const recomputedUnmet: UnmetEvidenceRequirement[] = [];
  for (const req of manifest.requirements) {
    if (manifest.revision === null) {
      recomputedUnmet.push({
        requirementId: req.id,
        gate: req.gate,
        code: "revision_mismatch",
        detail: `manifest lacks a valid git revision for "${req.id}"`,
      });
      continue;
    }

    const matchingReceipts = manifest.receipts.filter((r) =>
      r.requirementId ? r.requirementId === req.id : r.gate === req.gate,
    );
    if (matchingReceipts.length === 0) {
      recomputedUnmet.push({
        requirementId: req.id,
        gate: req.gate,
        code: "missing",
        detail: `manifest has no proof receipt for "${req.id}" (gate "${req.gate}")`,
      });
      continue;
    }

    let reqSatisfied = false;
    const reqErrors: UnmetEvidenceRequirement[] = [];
    for (const receipt of matchingReceipts) {
      const metaErrors = validateReceiptMetadata(req, receipt, {
        runId: manifest.runId,
        stageId: manifest.stageId,
        attempt: manifest.attempt,
        claimId: manifest.claimId,
        expectedRevision: manifest.revision,
        evaluatedAtMs: expiryCheckMs,
      });

      const obsErrors: UnmetEvidenceRequirement[] = [];
      for (const artifact of receipt.artifacts) {
        const key = `${req.id}\0${req.gate}\0${normalizeRelativePath(artifact.path)}`;
        const obs = obsByKey.get(key);
        if (!obs) {
          obsErrors.push({
            requirementId: req.id,
            gate: req.gate,
            code: "missing",
            detail: `manifest is missing verification observation for artifact "${artifact.path}"`,
            path: artifact.path,
          });
          continue;
        }
        if (!obs.contained || obs.status === "outside_project") {
          obsErrors.push({
            requirementId: req.id,
            gate: req.gate,
            code: "outside_project",
            detail: `artifact "${artifact.path}" is outside authorized project root`,
            path: artifact.path,
          });
        } else if (obs.status === "missing") {
          obsErrors.push({
            requirementId: req.id,
            gate: req.gate,
            code: "missing",
            detail: `artifact "${artifact.path}" was missing during verification`,
            path: artifact.path,
          });
        } else if (obs.status === "inaccessible") {
          obsErrors.push({
            requirementId: req.id,
            gate: req.gate,
            code: "inaccessible",
            detail: `artifact "${artifact.path}" was inaccessible during verification`,
            path: artifact.path,
          });
        } else if (
          obs.status === "changed" ||
          obs.observedSha256 !== artifact.sha256 ||
          obs.expectedSha256 !== artifact.sha256 ||
          (artifact.sizeBytes !== undefined && obs.observedSizeBytes !== artifact.sizeBytes)
        ) {
          obsErrors.push({
            requirementId: req.id,
            gate: req.gate,
            code: "changed",
            detail: `artifact "${artifact.path}" digest did not match expected sha256 ${artifact.sha256.slice(0, 12)}`,
            path: artifact.path,
          });
        }
      }

      const combined = [...metaErrors, ...obsErrors];
      if (combined.length === 0) {
        reqSatisfied = true;
        break;
      }
      reqErrors.push(...combined);
    }

    if (!reqSatisfied) {
      recomputedUnmet.push(...reqErrors);
    }
  }

  // Carry any non-requirement unmet items recorded in the manifest (such as check revision mismatch).
  for (const recordedUnmet of manifest.unmetRequirements) {
    const duplicate = recomputedUnmet.some(
      (item) =>
        item.requirementId === recordedUnmet.requirementId &&
        item.code === recordedUnmet.code &&
        item.path === recordedUnmet.path,
    );
    if (!duplicate) {
      recomputedUnmet.push(recordedUnmet);
    }
  }

  const recomputedVerdict: "pass" | "fail" = recomputedUnmet.length === 0 ? "pass" : "fail";
  const expiredAtCheckTimeOnly =
    expected.checkExpiryAt !== undefined &&
    manifest.verdict === "pass" &&
    recomputedUnmet.length > 0 &&
    recomputedUnmet.every((item) => item.code === "expired");
  if (recomputedVerdict !== manifest.verdict && !expiredAtCheckTimeOnly) {
    unmet.push({
      requirementId: "manifest",
      code: "invalid_receipt",
      detail: `evidence manifest verdict "${manifest.verdict}" disagrees with deterministic replay verdict "${recomputedVerdict}"`,
    });
  }

  const allUnmet = [...unmet, ...recomputedUnmet];
  const ok = allUnmet.length === 0 && recomputedVerdict === "pass";
  return {
    ok,
    verdict: ok ? "pass" : "fail",
    replayDigest: recomputedDigest,
    unmetRequirements: allUnmet,
  };
}

async function verifyStageManifestArtifactsInternal(
  manifest: StageEvidenceManifest,
  projectRoot: string,
  options: {
    readonly expected?: ReplayExpectation;
    readonly now?: string;
    readonly artifactMaxAgeDays?: number;
    readonly fs?: Partial<EvidenceFsDeps>;
  },
  ioLimiter?: ConcurrencyLimiter,
): Promise<StageReplayResult> {
  const pure = replayStageEvidence(manifest, options.expected);
  const fs = mergeFs(options.fs);
  const nowMs = Date.parse(options.now ?? manifest.evaluatedAt);
  const diskErrors: UnmetEvidenceRequirement[] = [];

  let canonicalRoot: string;
  try {
    canonicalRoot = await fs.realpath(resolve(projectRoot));
  } catch (err) {
    const code = errnoCode(err);
    return {
      ok: false,
      verdict: "fail",
      replayDigest: pure.replayDigest,
      unmetRequirements: [
        ...pure.unmetRequirements,
        {
          requirementId: "manifest",
          code: code === "ENOENT" || code === "ENOTDIR" ? "missing" : "inaccessible",
          detail: `cannot access project root "${projectRoot}" during replay: ${errorMessage(err)}`,
        },
      ],
    };
  }

  // Re-verify every artifact referenced by every recorded receipt so no receipt or
  // shared-gate output can ever be skipped during offline disk replay.
  const seenArtifactKeys = new Set<string>();
  const artifactsToInspect: Array<{
    readonly requirementId: string;
    readonly gate: string;
    readonly artifact: EvidenceArtifactRef;
  }> = [];
  for (const receipt of manifest.receipts) {
    const matchedReq = manifest.requirements.find(
      (req) =>
        (receipt.requirementId ? receipt.requirementId === req.id : receipt.gate === req.gate) &&
        receiptMatchesRequirementConstraints(req, receipt),
    );
    const requirementId = receipt.requirementId ?? matchedReq?.id ?? receipt.gate;
    for (const artifact of receipt.artifacts) {
      const key = `${requirementId}\0${receipt.gate}\0${normalizeRelativePath(artifact.path)}\0${artifact.sha256}`;
      if (seenArtifactKeys.has(key)) continue;
      seenArtifactKeys.add(key);
      artifactsToInspect.push({ requirementId, gate: receipt.gate, artifact });
    }
  }

  const resolvedNowMs = Number.isNaN(nowMs) ? Date.now() : nowMs;
  const inspections = await mapConcurrent(artifactsToInspect, EVIDENCE_IO_CONCURRENCY, (item) => {
    const runInspect = () =>
      inspectProjectArtifact(canonicalRoot, item.requirementId, item.gate, item.artifact, {
        nowMs: resolvedNowMs,
        maxAgeDays: options.artifactMaxAgeDays,
        fs,
        useFdConfinement: options.fs === undefined,
      });
    return ioLimiter ? ioLimiter.run(runInspect) : runInspect();
  });

  for (let i = 0; i < artifactsToInspect.length; i++) {
    const item = artifactsToInspect[i] as (typeof artifactsToInspect)[number];
    const inspected = inspections[i] as ArtifactInspection;
    if (inspected.error) {
      diskErrors.push({
        requirementId: item.requirementId,
        gate: item.gate,
        code: inspected.error.code,
        detail: inspected.error.detail,
        path: item.artifact.path,
      });
    }
  }

  const allUnmet = [...pure.unmetRequirements, ...diskErrors];
  const ok = pure.ok && diskErrors.length === 0;
  return {
    ok,
    verdict: ok ? "pass" : "fail",
    replayDigest: pure.replayDigest,
    unmetRequirements: allUnmet,
  };
}

/**
 * Re-verify a recorded StageEvidenceManifest's artifacts against `projectRoot` on disk
 * without running any shell checks or external actions.
 */
export async function verifyStageManifestArtifacts(
  manifest: StageEvidenceManifest,
  projectRoot: string,
  options: {
    readonly expected?: ReplayExpectation;
    readonly now?: string;
    readonly artifactMaxAgeDays?: number;
    readonly fs?: Partial<EvidenceFsDeps>;
  } = {},
): Promise<StageReplayResult> {
  return verifyStageManifestArtifactsInternal(manifest, projectRoot, options);
}

/**
 * Deterministically replay evidence across a blueprint run state without executing
 * any shell checks or external actions.
 */
export async function replayBlueprintRunEvidence(
  blueprint: Blueprint,
  state: BlueprintRunState,
  options: {
    readonly blueprintHash: string;
    readonly stageId?: string;
    readonly verifyDisk?: boolean;
    readonly projectRoot?: string;
    readonly currentRevision?: string;
    readonly now?: string;
    readonly artifactMaxAgeDays?: number;
    readonly fs?: Partial<EvidenceFsDeps>;
  },
): Promise<BlueprintReplayReport> {
  if (state.blueprintHash !== options.blueprintHash) {
    return {
      ok: false,
      runId: state.runId,
      blueprintName: blueprint.name,
      blueprintHash: state.blueprintHash,
      stages: [],
      error: `blueprint hash mismatch (state ${state.blueprintHash.slice(0, 12)}, current ${options.blueprintHash.slice(0, 12)})`,
    };
  }

  const targetStages = options.stageId
    ? blueprint.stages.filter((s) => s.id === options.stageId)
    : blueprint.stages;

  if (options.stageId && targetStages.length === 0) {
    return {
      ok: false,
      runId: state.runId,
      blueprintName: blueprint.name,
      blueprintHash: state.blueprintHash,
      stages: [],
      error: `unknown stage "${options.stageId}" in blueprint "${blueprint.name}"`,
    };
  }

  const ioLimiter =
    options.verifyDisk && options.projectRoot
      ? createConcurrencyLimiter(EVIDENCE_IO_CONCURRENCY)
      : undefined;
  const entries = await mapConcurrent(
    targetStages,
    EVIDENCE_IO_CONCURRENCY,
    async (stage): Promise<StageReplayEntry> => {
      const st = state.stages[stage.id];
      const checkable = getCheckableRequiredOutputs(stage);

      if (!st) {
        return {
          stageId: stage.id,
          status: "missing",
          ok: false,
          verdict: "fail",
          replayDigest: null,
          unmetRequirements: [
            {
              requirementId: stage.id,
              code: "missing",
              detail: `missing state entry for stage "${stage.id}"`,
            },
          ],
        };
      }

      if (st.status !== "completed") {
        if (options.stageId) {
          return {
            stageId: stage.id,
            status: st.status,
            ok: false,
            verdict: "fail",
            replayDigest: null,
            unmetRequirements: [
              {
                requirementId: stage.id,
                code: "missing",
                detail: `stage "${stage.id}" is "${st.status}", not "completed"`,
              },
            ],
          };
        }
        return {
          stageId: stage.id,
          status: st.status,
          ok: true,
          verdict: "skipped",
          replayDigest: null,
          unmetRequirements: [],
        };
      }

      if (checkable.length === 0 && st.evidence === undefined) {
        return {
          stageId: stage.id,
          status: st.status,
          ok: true,
          verdict: "skipped",
          replayDigest: null,
          unmetRequirements: [],
        };
      }

      if (st.evidence === undefined) {
        return {
          stageId: stage.id,
          status: st.status,
          ok: false,
          verdict: "fail",
          replayDigest: null,
          unmetRequirements: checkable.map((req) => ({
            requirementId: req.id,
            gate: req.gate,
            code: "missing",
            detail: `completed stage "${stage.id}" has no persisted evidence manifest for "${req.id}"`,
            ...(req.path ? { path: req.path } : {}),
          })),
        };
      }

      const expected: ReplayExpectation = {
        blueprintHash: state.blueprintHash,
        runId: state.runId,
        stage,
        expectedAttempt: st.attempts,
        expectedRevision: options.currentRevision ?? st.revision,
      };

      const replayed =
        options.verifyDisk && options.projectRoot
          ? await verifyStageManifestArtifactsInternal(
              st.evidence,
              options.projectRoot,
              {
                expected,
                now: options.now,
                artifactMaxAgeDays: options.artifactMaxAgeDays,
                fs: options.fs,
              },
              ioLimiter,
            )
          : replayStageEvidence(st.evidence, expected);

      return {
        stageId: stage.id,
        status: st.status,
        ok: replayed.ok,
        verdict: replayed.verdict,
        replayDigest: replayed.replayDigest,
        unmetRequirements: replayed.unmetRequirements,
      };
    },
  );

  return {
    ok: entries.every((entry) => entry.ok),
    runId: state.runId,
    blueprintName: blueprint.name,
    blueprintHash: state.blueprintHash,
    stages: entries,
  };
}

/**
 * Collect canonical absolute paths of non-expired artifact references held by
 * blueprint run states (or active receipts) so existing artifact-store retention
 * rules preserve referenced evidence while pruning expired or unreferenced files.
 */
export async function collectRetainedEvidencePaths(
  states: readonly BlueprintRunState[],
  projectRoot: string,
  options: {
    readonly now?: string;
    readonly receipts?: readonly StageEvidenceReceipt[];
    readonly fs?: Partial<EvidenceFsDeps>;
  } = {},
): Promise<Set<string>> {
  const fs = mergeFs(options.fs);
  const nowMs = Date.parse(options.now ?? isoNow());
  const retained = new Set<string>();

  let canonicalRoot: string;
  try {
    canonicalRoot = await fs.realpath(resolve(projectRoot));
  } catch {
    return retained;
  }

  const receiptWithLimits: Array<{ receipt: StageEvidenceReceipt; maxAgeSeconds?: number }> = (
    options.receipts ?? []
  ).map((receipt) => ({ receipt }));

  for (const state of states) {
    for (const stageState of Object.values(state.stages)) {
      if (stageState.status === "completed" && stageState.evidence) {
        const reqs = stageState.evidence.requirements;
        for (const receipt of stageState.evidence.receipts) {
          const matchingReqs = reqs.filter(
            (req) =>
              (receipt.requirementId
                ? receipt.requirementId === req.id
                : receipt.gate === req.gate) && receiptMatchesRequirementConstraints(req, receipt),
          );
          const limits = matchingReqs
            .map((req) => req.maxAgeSeconds)
            .filter((n): n is number => n !== undefined);
          // Retain while at least one governing requirement still considers the receipt valid.
          const hasUnbounded = matchingReqs.length === 0 || limits.length < matchingReqs.length;
          const maxAgeSeconds = hasUnbounded ? undefined : Math.max(...limits);
          receiptWithLimits.push({ receipt, maxAgeSeconds });
        }
      }
    }
  }

  const candidatePaths = new Set<string>();
  for (const { receipt, maxAgeSeconds } of receiptWithLimits) {
    if (receipt.expiresAt !== undefined) {
      const expiresMs = Date.parse(receipt.expiresAt);
      if (!Number.isNaN(expiresMs) && !Number.isNaN(nowMs) && nowMs >= expiresMs) {
        continue;
      }
    }
    if (maxAgeSeconds !== undefined && !Number.isNaN(nowMs)) {
      const recordedMs = Date.parse(receipt.recordedAt);
      if (Number.isNaN(recordedMs) || nowMs - recordedMs > maxAgeSeconds * 1000) {
        continue;
      }
    }
    for (const artifact of receipt.artifacts) {
      if (isUnsafeRelativePath(artifact.path)) continue;
      const candidate = resolve(canonicalRoot, artifact.path);
      if (!isInsideRoot(canonicalRoot, candidate)) continue;
      candidatePaths.add(candidate);
    }
  }

  const resolvedTargets = await mapConcurrent(
    Array.from(candidatePaths),
    EVIDENCE_IO_CONCURRENCY,
    async (candidate): Promise<string | null> => {
      try {
        const realTarget = await fs.realpath(candidate);
        return isInsideRoot(canonicalRoot, realTarget) ? realTarget : null;
      } catch {
        // Missing/broken paths cannot be pruned anyway.
        return null;
      }
    },
  );
  for (const realTarget of resolvedTargets) {
    if (realTarget !== null) {
      retained.add(realTarget);
    }
  }

  return retained;
}

/**
 * Select prune candidates in `dir` under existing `artifact-store.ts` count (`keep`)
 * and age (`maxAgeDays`) retention rules while retaining any actively referenced
 * evidence paths returned by `collectRetainedEvidencePaths`.
 */
export async function selectPrunableEvidenceArtifacts(
  dir: string,
  options: {
    readonly pattern: RegExp;
    readonly keep?: number;
    readonly maxAgeDays?: number;
    readonly retainedPaths: ReadonlySet<string>;
    readonly fs?: Partial<EvidenceFsDeps>;
  },
): Promise<string[]> {
  const fs = mergeFs(options.fs);
  const candidates = new Set<string>();

  const [keptPrunes, stalePrunes] = await Promise.all([
    options.keep !== undefined
      ? pruneArtifacts(dir, options.pattern, options.keep)
      : Promise.resolve<string[]>([]),
    options.maxAgeDays !== undefined
      ? pruneStaleFiles(dir, options.pattern, options.maxAgeDays)
      : Promise.resolve<string[]>([]),
  ]);
  for (const file of keptPrunes) candidates.add(file);
  for (const file of stalePrunes) candidates.add(file);

  const candidateList = Array.from(candidates);
  const checked = await mapConcurrent(
    candidateList,
    EVIDENCE_IO_CONCURRENCY,
    async (file): Promise<string | null> => {
      const resolved = resolve(file);
      if (options.retainedPaths.has(resolved)) return null;
      let canonical = resolved;
      try {
        canonical = await fs.realpath(file);
      } catch {
        // Keep resolved path when realpath fails.
      }
      return !options.retainedPaths.has(canonical) ? file : null;
    },
  );

  const prunable: string[] = [];
  for (const file of checked) {
    if (file !== null) prunable.push(file);
  }

  prunable.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return prunable;
}
