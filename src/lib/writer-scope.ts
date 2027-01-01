import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  type Blueprint,
  type BlueprintRunState,
  type BlueprintStage,
  BlueprintStageRole,
} from "../schemas/blueprint.ts";
import { isStageSatisfied, type NextAction } from "./blueprints.ts";
import { withStateLock } from "./hook-runtime.ts";
import { atomicWriteJson, readJsonOrNull } from "./json-io.ts";
import { sha256 } from "./platform.ts";
import { z } from "./schema.ts";

// Writer scope normalization, overlap detection, fenced lease tracking,
// pre-integration edit reconciliation, and scope-aware mission sizing.
//
// All git probes run strictly read-only with scrubbed GIT_* env vars so
// uncommitted work in any worktree is never modified, reset, or discarded.

export const SCOPE_STORE_VERSION = 1 as const;
export const DEFAULT_SCOPE_TTL_MS = 15 * 60_000;
export const MAX_SCOPE_TTL_MS = 7 * 24 * 60 * 60_000;

const GIT_TIMEOUT_MS = 10_000;
const GIT_ENV_SCRUB_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

const NonEmptyLine = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\r\n]+$/, "must be a single non-empty line");

export const WriterScopeClaimSpecSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("declared"),
    paths: z.array(NonEmptyLine).min(1),
  }),
  z.strictObject({
    kind: z.literal("undeclared"),
  }),
]);
export type WriterScopeClaimSpec = z.infer<typeof WriterScopeClaimSpecSchema>;

export const ScopeClaimSchema = z.discriminatedUnion("role", [
  z.strictObject({
    id: NonEmptyLine,
    claimToken: NonEmptyLine,
    fencingToken: z.number().int().min(1),
    repoId: NonEmptyLine,
    owner: NonEmptyLine,
    role: z.literal("writer"),
    scope: WriterScopeClaimSpecSchema,
    stageId: NonEmptyLine.optional(),
    runId: NonEmptyLine.optional(),
    attemptClaimId: NonEmptyLine.optional(),
    baseCommit: NonEmptyLine.optional(),
    worktreePath: NonEmptyLine,
    claimedAt: NonEmptyLine,
    updatedAt: NonEmptyLine,
    expiresAt: NonEmptyLine,
  }),
  z.strictObject({
    id: NonEmptyLine,
    claimToken: NonEmptyLine,
    fencingToken: z.number().int().min(1),
    repoId: NonEmptyLine,
    owner: NonEmptyLine,
    role: z.literal("read-only"),
    paths: z.array(NonEmptyLine).min(1).optional(),
    stageId: NonEmptyLine.optional(),
    runId: NonEmptyLine.optional(),
    attemptClaimId: NonEmptyLine.optional(),
    baseCommit: NonEmptyLine.optional(),
    worktreePath: NonEmptyLine,
    claimedAt: NonEmptyLine,
    updatedAt: NonEmptyLine,
    expiresAt: NonEmptyLine,
  }),
]);
export type ScopeClaim = z.infer<typeof ScopeClaimSchema>;

export const ScopeStoreSchema = z.strictObject({
  version: z.literal(SCOPE_STORE_VERSION),
  repoId: NonEmptyLine,
  nextFencingToken: z.number().int().min(1),
  claims: z.array(ScopeClaimSchema),
});
export type ScopeStore = z.infer<typeof ScopeStoreSchema>;

export interface RepoContext {
  readonly isGitRepo: boolean;
  readonly repoId: string;
  readonly worktreeRoot: string;
  readonly gitDir: string | null;
  readonly commonGitDir: string | null;
  readonly defaultStorePath: string | null;
  readonly worktreeRoots: readonly string[];
  readonly ignoreCase: boolean;
}

export type PathNormalizeResult =
  | { readonly ok: true; readonly path: string }
  | {
      readonly ok: false;
      readonly code: "INVALID_PATH" | "PATH_OUTSIDE_REPO";
      readonly message: string;
    };

export interface ScopeConflictDetail {
  readonly reason: "scope_conflict" | "missing_scope";
  readonly currentOwner: string;
  readonly blockingClaimId?: string;
  readonly overlappingPaths: readonly string[];
  readonly message: string;
}

export type ClaimScopeResult =
  | { readonly ok: true; readonly claim: ScopeClaim; readonly storePath: string }
  | {
      readonly ok: false;
      readonly code:
        | "INVALID_INPUT"
        | "INVALID_PATH"
        | "PATH_OUTSIDE_REPO"
        | "SCOPE_CONFLICT"
        | "MISSING_SCOPE"
        | "STORE_UNAVAILABLE";
      readonly message: string;
      readonly reason?: "scope_conflict" | "missing_scope";
      readonly currentOwner?: string;
      readonly blockingClaimId?: string;
      readonly overlappingPaths?: readonly string[];
    };

export type RenewScopeResult =
  | {
      readonly ok: true;
      readonly claim: ScopeClaim;
      readonly previousClaim?: ScopeClaim;
      readonly storePath: string;
    }
  | {
      readonly ok: false;
      readonly code:
        | "INVALID_INPUT"
        | "STORE_UNAVAILABLE"
        | "CLAIM_NOT_FOUND"
        | "CLAIM_EXPIRED"
        | "OWNERSHIP_CHANGED";
      readonly message: string;
      readonly currentOwner?: string;
    };

export type ReleaseScopeResult =
  | { readonly ok: true; readonly released: ScopeClaim; readonly storePath: string }
  | {
      readonly ok: false;
      readonly code:
        | "INVALID_INPUT"
        | "STORE_UNAVAILABLE"
        | "CLAIM_NOT_FOUND"
        | "OWNERSHIP_CHANGED"
        | "OWNERSHIP_MISMATCH";
      readonly message: string;
      readonly currentOwner?: string;
    };

export type ReassignScopeResult =
  | {
      readonly ok: true;
      readonly claim: ScopeClaim;
      readonly replacedClaims: readonly ScopeClaim[];
      readonly storePath: string;
      readonly preservedUncommittedWork: true;
    }
  | {
      readonly ok: false;
      readonly code:
        | "INVALID_INPUT"
        | "INVALID_PATH"
        | "PATH_OUTSIDE_REPO"
        | "SCOPE_CONFLICT"
        | "MISSING_SCOPE"
        | "CLAIM_NOT_FOUND"
        | "STORE_UNAVAILABLE";
      readonly message: string;
      readonly currentOwner?: string;
      readonly blockingClaimId?: string;
      readonly overlappingPaths?: readonly string[];
      readonly preservedUncommittedWork: true;
    };

export type VerifyOwnershipResult =
  | { readonly ok: true; readonly claim: ScopeClaim; readonly storePath: string }
  | {
      readonly ok: false;
      readonly code:
        | "INVALID_INPUT"
        | "STORE_UNAVAILABLE"
        | "CLAIM_NOT_FOUND"
        | "CLAIM_EXPIRED"
        | "OWNERSHIP_CHANGED"
        | "OWNERSHIP_MISMATCH";
      readonly message: string;
      readonly currentOwner?: string;
    };

export type PublicScopeClaim =
  | Omit<Extract<ScopeClaim, { role: "writer" }>, "claimToken">
  | Omit<Extract<ScopeClaim, { role: "read-only" }>, "claimToken">;

export interface ScopeStatusResult {
  readonly ok: true;
  readonly repoId: string;
  readonly storePath: string | null;
  readonly activeClaims: readonly PublicScopeClaim[];
  readonly expiredCount: number;
}

export interface ReconcileConflictOwner {
  readonly owner: string;
  readonly claimId: string;
  readonly paths: readonly string[];
}

export type ReconcileResult =
  | {
      readonly ok: true;
      readonly role: BlueprintStageRole;
      readonly assignedPaths: readonly string[];
      readonly editedPaths: readonly string[];
      readonly inScope: readonly string[];
      readonly outOfScope: readonly string[];
      readonly conflictingOwners: readonly ReconcileConflictOwner[];
      readonly preservedUncommittedWork: true;
      readonly claim?: ScopeClaim;
    }
  | {
      readonly ok: false;
      readonly code:
        | "INVALID_INPUT"
        | "INVALID_PATH"
        | "PATH_OUTSIDE_REPO"
        | "GIT_UNAVAILABLE"
        | "CLAIM_NOT_FOUND"
        | "CLAIM_EXPIRED"
        | "OWNERSHIP_CHANGED"
        | "READ_ONLY_VIOLATION"
        | "MISSING_SCOPE"
        | "SCOPE_DISAGREEMENT";
      readonly message: string;
      readonly currentOwner?: string;
      readonly assignedPaths: readonly string[];
      readonly editedPaths: readonly string[];
      readonly inScope: readonly string[];
      readonly outOfScope: readonly string[];
      readonly conflictingOwners: readonly ReconcileConflictOwner[];
      readonly preservedUncommittedWork: true;
      readonly claim?: ScopeClaim;
    };

export interface MissionBlockedStage {
  readonly stageId: string;
  readonly reason: "scope_conflict" | "missing_scope" | "invalid_scope";
  readonly owner: string;
  readonly paths?: readonly string[];
}

export interface MissionSummary {
  readonly version: 1;
  readonly phase: "approval" | "capacity" | "ready" | "retry" | "running" | "blocked" | "completed";
  readonly total: number;
  readonly completed: number;
  readonly running: number;
  readonly ready: number;
  readonly slots: number;
  readonly recommended: number;
  readonly blocked?: readonly MissionBlockedStage[];
}

function scrubbedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" };
  for (const key of GIT_ENV_SCRUB_KEYS) delete env[key];
  return env;
}

async function runReadOnlyGit(
  cwd: string,
  args: readonly string[],
): Promise<{ ok: true; stdout: string } | { ok: false; stderr: string }> {
  try {
    const proc = Bun.spawn(
      ["git", "-C", cwd, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
      {
        env: scrubbedGitEnv(),
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        timeout: GIT_TIMEOUT_MS,
        killSignal: "SIGKILL",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      return { ok: false, stderr: stderr.trim() };
    }
    return { ok: true, stdout };
  } catch (error) {
    return { ok: false, stderr: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Canonicalize a filesystem path even when its trailing segments do not yet exist.
 * Resolves symlinks (including macOS `/var` -> `/private/var` and `/tmp` -> `/private/tmp`)
 * on the deepest existing ancestor, then appends the remaining tail segments.
 */
export function realpathExistingPrefix(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync.native(abs);
  } catch {
    // Walk upward until we reach an existing directory/file.
  }

  const missingTail: string[] = [];
  let cursor = abs;
  for (;;) {
    const parent = dirname(cursor);
    if (parent === cursor) {
      return resolve(cursor, ...missingTail.reverse());
    }
    missingTail.push(basename(cursor));
    cursor = parent;
    try {
      const canonicalAncestor = realpathSync.native(cursor);
      return resolve(canonicalAncestor, ...missingTail.reverse());
    } catch {
      // Continue walking upward.
    }
  }
}

function toPosix(pathStr: string): string {
  return pathStr.replaceAll("\\", "/");
}

function isWindowsAbsolute(pathStr: string): boolean {
  return /^[A-Za-z]:[/\\]/.test(pathStr) || pathStr.startsWith("\\\\");
}

function foldCase(value: string, ignoreCase: boolean): string {
  return ignoreCase ? value.toLowerCase() : value;
}

function isEscapingRelative(rel: string): boolean {
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\");
}

function isInsideRoot(candidate: string, root: string, ignoreCase: boolean): boolean {
  const rel = relative(root, candidate);
  if (rel === "") return true;
  if (!isEscapingRelative(rel) && !isAbsolute(rel)) return true;
  if (!ignoreCase) return false;
  const candLower = toPosix(candidate).toLowerCase();
  const rootLower = toPosix(root).toLowerCase().replace(/\/+$/, "");
  return candLower === rootLower || candLower.startsWith(`${rootLower}/`);
}

function relativeFromRoot(candidate: string, root: string, ignoreCase: boolean): string | null {
  if (!isInsideRoot(candidate, root, ignoreCase)) return null;
  const rawRel = relative(root, candidate);
  if (!isEscapingRelative(rawRel) && !isAbsolute(rawRel)) {
    const posix = toPosix(rawRel).replace(/^\/+|\/+$/g, "");
    return posix === "" ? "." : posix;
  }
  if (ignoreCase) {
    const candPosix = toPosix(candidate);
    const rootPosix = toPosix(root).replace(/\/+$/, "");
    if (candPosix.length === rootPosix.length) return ".";
    const sliced = candPosix.slice(rootPosix.length + 1).replace(/^\/+|\/+$/g, "");
    return sliced === "" ? "." : sliced;
  }
  return null;
}

const REPO_CONTEXT_CACHE_TTL_MS = 5_000;
const REPO_CONTEXT_CACHE_MAX_ENTRIES = 128;

interface CachedRepoContext {
  readonly ctx: RepoContext;
  readonly expiresAt: number;
  readonly stamp: string;
}

const repoContextCache = new Map<string, CachedRepoContext>();
const inFlightRepoContext = new Map<string, Promise<RepoContext>>();

/** Clear the in-process `resolveRepoContext` memoization cache. */
export function clearRepoContextCache(): void {
  repoContextCache.clear();
  inFlightRepoContext.clear();
}

function statSignature(path: string): string {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch {
    return "missing";
  }
}

function computeGitContextStamp(ctx: RepoContext): string {
  if (!ctx.isGitRepo || !ctx.gitDir || !ctx.commonGitDir) return "non-git";
  const parts = [
    statSignature(ctx.gitDir),
    statSignature(join(ctx.commonGitDir, "config")),
    statSignature(join(ctx.commonGitDir, "worktrees")),
    statSignature(join(ctx.gitDir, "config.worktree")),
    statSignature(join(ctx.worktreeRoot, ".git")),
  ];
  if (ctx.commonGitDir !== ctx.gitDir) {
    parts.push(statSignature(ctx.commonGitDir));
  }
  return parts.join("|");
}

function hasAncestorGitMarker(dir: string, stopAtExclusive?: string): boolean {
  let cursor = dir;
  for (;;) {
    if (stopAtExclusive !== undefined && cursor === stopAtExclusive) return false;
    if (existsSync(join(cursor, ".git"))) return true;
    const parent = dirname(cursor);
    if (parent === cursor) return false;
    cursor = parent;
  }
}

function isCachedEntryValid(resolvedDir: string, entry: CachedRepoContext, now: number): boolean {
  if (now >= entry.expiresAt) return false;
  if (!entry.ctx.isGitRepo) {
    return !hasAncestorGitMarker(resolvedDir);
  }
  return computeGitContextStamp(entry.ctx) === entry.stamp;
}

function lookupCachedRepoContext(resolvedDir: string, now: number): RepoContext | null {
  const direct = repoContextCache.get(resolvedDir);
  if (direct) {
    if (isCachedEntryValid(resolvedDir, direct, now)) {
      return direct.ctx;
    }
    repoContextCache.delete(resolvedDir);
  }

  if (!existsSync(resolvedDir)) return null;

  let cursor = dirname(resolvedDir);
  let prev = resolvedDir;
  while (cursor !== prev) {
    const ancestor = repoContextCache.get(cursor);
    if (ancestor?.ctx.isGitRepo && ancestor.ctx.worktreeRoot === cursor) {
      if (isCachedEntryValid(cursor, ancestor, now) && !hasAncestorGitMarker(resolvedDir, cursor)) {
        return ancestor.ctx;
      }
      break;
    }
    prev = cursor;
    cursor = dirname(cursor);
  }
  return null;
}

function storeCachedRepoContext(resolvedDir: string, ctx: RepoContext, now: number): void {
  const entry: CachedRepoContext = {
    ctx,
    expiresAt: now + REPO_CONTEXT_CACHE_TTL_MS,
    stamp: computeGitContextStamp(ctx),
  };
  const setEntry = (key: string): void => {
    if (repoContextCache.has(key)) repoContextCache.delete(key);
    repoContextCache.set(key, entry);
  };
  setEntry(resolvedDir);
  if (ctx.isGitRepo && ctx.worktreeRoot !== resolvedDir) {
    setEntry(ctx.worktreeRoot);
  }
  while (repoContextCache.size > REPO_CONTEXT_CACHE_MAX_ENTRIES) {
    const oldestKey = repoContextCache.keys().next().value;
    if (oldestKey === undefined) break;
    repoContextCache.delete(oldestKey);
  }
}

interface ParsedCoreConfig {
  hasInclude: boolean;
  bare?: boolean;
  hasWorktreeOverride: boolean;
  ignoreCase?: boolean;
}

function parseGitBool(raw: string): boolean | undefined {
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === "" ||
    normalized === "true" ||
    normalized === "yes" ||
    normalized === "on" ||
    normalized === "1"
  ) {
    return true;
  }
  if (normalized === "false" || normalized === "no" || normalized === "off" || normalized === "0") {
    return false;
  }
  return undefined;
}

function stripGitConfigComment(value: string): string {
  let inQuotes = false;
  let escaped = false;
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] ?? "";
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === "#" || ch === ";")) break;
    out += ch;
  }
  return out.trim();
}

function parseSimpleGitCoreConfig(content: string): ParsedCoreConfig {
  let inCore = false;
  let hasInclude = false;
  let hasWorktreeOverride = false;
  let bare: boolean | undefined;
  let ignoreCase: boolean | undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const close = line.indexOf("]");
      if (close === -1) {
        return { hasInclude: true, hasWorktreeOverride: true };
      }
      const header = line.slice(1, close).trim();
      const lowerHeader = header.toLowerCase();
      if (lowerHeader === "include" || lowerHeader.startsWith("includeif ")) {
        hasInclude = true;
        inCore = false;
      } else {
        inCore = lowerHeader === "core";
      }
      continue;
    }
    if (!inCore) continue;
    const eq = line.indexOf("=");
    const key = (eq === -1 ? line : line.slice(0, eq)).trim().toLowerCase();
    const val = eq === -1 ? "" : stripGitConfigComment(line.slice(eq + 1));
    if (key === "bare") {
      bare = parseGitBool(val);
    } else if (key === "worktree") {
      hasWorktreeOverride = true;
    } else if (key === "ignorecase") {
      ignoreCase = parseGitBool(val);
    }
  }
  return { hasInclude, bare, hasWorktreeOverride, ignoreCase };
}

function readLocalCoreConfig(commonGitDir: string, gitDir: string): ParsedCoreConfig | null {
  try {
    const commonRaw = readFileSync(join(commonGitDir, "config"), "utf8");
    const merged = parseSimpleGitCoreConfig(commonRaw);
    if (merged.hasInclude) return null;
    const worktreeConfigPath = join(gitDir, "config.worktree");
    if (existsSync(worktreeConfigPath)) {
      const wtParsed = parseSimpleGitCoreConfig(readFileSync(worktreeConfigPath, "utf8"));
      if (wtParsed.hasInclude) return null;
      if (wtParsed.bare !== undefined) merged.bare = wtParsed.bare;
      if (wtParsed.hasWorktreeOverride) merged.hasWorktreeOverride = true;
      if (wtParsed.ignoreCase !== undefined) merged.ignoreCase = wtParsed.ignoreCase;
    }
    return merged;
  } catch {
    return null;
  }
}

function tryReadWorktreeRoots(
  commonGitDir: string,
  worktreeRoot: string,
  coreCfg: ParsedCoreConfig | null,
): string[] | null {
  if (!coreCfg || coreCfg.hasWorktreeOverride || coreCfg.bare === true) return null;
  const roots = new Set<string>([worktreeRoot]);
  if (basename(commonGitDir) === ".git") {
    roots.add(realpathExistingPrefix(dirname(commonGitDir)));
  }
  const worktreesDir = join(commonGitDir, "worktrees");
  try {
    const entries = readdirSync(worktreesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const entryDir = join(worktreesDir, entry.name);
      const gitdirFile = join(entryDir, "gitdir");
      const raw = readFileSync(gitdirFile, "utf8").trim();
      if (!raw) return null;
      const resolvedGitdir = isAbsolute(raw) ? raw : resolve(entryDir, raw);
      if (basename(resolvedGitdir) !== ".git") return null;
      roots.add(realpathExistingPrefix(dirname(resolvedGitdir)));
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") return null;
  }
  return [...roots].sort((a, b) => b.length - a.length || a.localeCompare(b));
}

async function resolveRepoContextUncached(resolvedDir: string): Promise<RepoContext> {
  const revParse = await runReadOnlyGit(resolvedDir, [
    "rev-parse",
    "--path-format=absolute",
    "--git-dir",
    "--git-common-dir",
    "--show-toplevel",
  ]);

  if (!revParse.ok) {
    return {
      isGitRepo: false,
      repoId: sha256(resolvedDir),
      worktreeRoot: resolvedDir,
      gitDir: null,
      commonGitDir: null,
      defaultStorePath: null,
      worktreeRoots: [resolvedDir],
      ignoreCase: process.platform === "darwin" || process.platform === "win32",
    };
  }

  const lines = revParse.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const [gitDirLine, commonGitDirLine, worktreeRootLine] = lines;
  if (!gitDirLine || !commonGitDirLine || !worktreeRootLine) {
    return {
      isGitRepo: false,
      repoId: sha256(resolvedDir),
      worktreeRoot: resolvedDir,
      gitDir: null,
      commonGitDir: null,
      defaultStorePath: null,
      worktreeRoots: [resolvedDir],
      ignoreCase: process.platform === "darwin" || process.platform === "win32",
    };
  }

  const gitDir = realpathExistingPrefix(gitDirLine);
  const commonGitDir = realpathExistingPrefix(commonGitDirLine);
  const worktreeRoot = realpathExistingPrefix(worktreeRootLine);

  const coreCfg = readLocalCoreConfig(commonGitDir, gitDir);
  const fastRoots = tryReadWorktreeRoots(commonGitDir, worktreeRoot, coreCfg);
  const fastIgnoreCase = coreCfg?.ignoreCase;

  const [worktreeList, ignoreCaseCfg] = await Promise.all([
    fastRoots === null
      ? runReadOnlyGit(worktreeRoot, ["worktree", "list", "--porcelain"])
      : Promise.resolve(null),
    fastIgnoreCase === undefined
      ? runReadOnlyGit(worktreeRoot, ["config", "--bool", "--get", "core.ignorecase"])
      : Promise.resolve(null),
  ]);

  let sortedRoots: string[];
  if (fastRoots !== null) {
    sortedRoots = fastRoots;
  } else {
    const roots = new Set<string>([worktreeRoot]);
    if (worktreeList?.ok) {
      for (const line of worktreeList.stdout.split(/\r?\n/)) {
        if (line.startsWith("worktree ")) {
          const wtPath = line.slice("worktree ".length).trim();
          if (wtPath.length > 0) {
            roots.add(realpathExistingPrefix(wtPath));
          }
        }
      }
    }
    sortedRoots = [...roots].sort((a, b) => b.length - a.length || a.localeCompare(b));
  }

  const ignoreCase =
    fastIgnoreCase !== undefined
      ? fastIgnoreCase
      : ignoreCaseCfg?.ok
        ? ignoreCaseCfg.stdout.trim().toLowerCase() === "true"
        : process.platform === "darwin" || process.platform === "win32";

  return {
    isGitRepo: true,
    repoId: sha256(commonGitDir),
    worktreeRoot,
    gitDir,
    commonGitDir,
    defaultStorePath: join(commonGitDir, "engine-scopes.json"),
    worktreeRoots: sortedRoots,
    ignoreCase,
  };
}

/**
 * Inspect a repository/worktree directory read-only to establish its canonical
 * repo identity, linked worktree roots, case-sensitivity, and default scope store.
 * Degrades cleanly when `git` is unavailable or `dir` is not a git repository.
 */
export async function resolveRepoContext(dir: string): Promise<RepoContext> {
  const resolvedDir = realpathExistingPrefix(dir);
  const now = Date.now();
  const cached = lookupCachedRepoContext(resolvedDir, now);
  if (cached) return cached;

  const existing = inFlightRepoContext.get(resolvedDir);
  if (existing) return existing;

  const pending = resolveRepoContextUncached(resolvedDir)
    .then((ctx) => {
      storeCachedRepoContext(resolvedDir, ctx, Date.now());
      return ctx;
    })
    .finally(() => {
      inFlightRepoContext.delete(resolvedDir);
    });
  inFlightRepoContext.set(resolvedDir, pending);
  return pending;
}

function resolveRelativeWithSymlinks(root: string, posixInput: string): string {
  let cursor = root;
  for (const segment of posixInput.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      cursor = dirname(cursor);
      continue;
    }
    cursor = join(cursor, segment);
    try {
      cursor = realpathSync.native(cursor);
    } catch {
      // Non-existent segment: keep lexical cursor for remaining tail segments.
    }
  }
  return cursor;
}

/**
 * Normalize a raw path (relative, repo-absolute, or sibling-worktree absolute)
 * against the repository context into a canonical repo-relative POSIX path.
 * Rejects empty strings, NUL bytes, path traversal, and symlinks escaping the repo.
 */
export function normalizeRepoPath(rawPath: string, ctx: RepoContext): PathNormalizeResult {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return { ok: false, code: "INVALID_PATH", message: "scope path must not be empty" };
  }
  if (rawPath.includes("\0")) {
    return { ok: false, code: "INVALID_PATH", message: "scope path must not contain NUL bytes" };
  }

  const trimmed = rawPath.trim();
  const isAbs = isAbsolute(trimmed) || trimmed.startsWith("/") || isWindowsAbsolute(trimmed);

  let canonicalAbs: string;
  if (isAbs) {
    canonicalAbs = realpathExistingPrefix(trimmed);
  } else {
    const posixInput = toPosix(trimmed);
    const lexicalCandidate = resolve(ctx.worktreeRoot, posixInput);
    if (!isInsideRoot(lexicalCandidate, ctx.worktreeRoot, ctx.ignoreCase)) {
      return {
        ok: false,
        code: "PATH_OUTSIDE_REPO",
        message: `scope path "${rawPath}" escapes repository root`,
      };
    }
    canonicalAbs = resolveRelativeWithSymlinks(ctx.worktreeRoot, posixInput);
  }

  for (const root of ctx.worktreeRoots) {
    const rel = relativeFromRoot(canonicalAbs, root, ctx.ignoreCase);
    if (rel !== null) {
      return { ok: true, path: rel };
    }
  }

  return {
    ok: false,
    code: "PATH_OUTSIDE_REPO",
    message: `scope path "${rawPath}" resolves outside the repository (${canonicalAbs})`,
  };
}

export function normalizeRepoPaths(
  rawPaths: readonly string[],
  ctx: RepoContext,
):
  | { readonly ok: true; readonly paths: readonly string[] }
  | {
      readonly ok: false;
      readonly code: "INVALID_PATH" | "PATH_OUTSIDE_REPO";
      readonly message: string;
    } {
  const seen = new Map<string, string>();
  for (const raw of rawPaths) {
    const normalized = normalizeRepoPath(raw, ctx);
    if (!normalized.ok) return normalized;
    const key = foldCase(normalized.path, ctx.ignoreCase);
    if (!seen.has(key)) seen.set(key, normalized.path);
  }
  const unique = [...seen.values()].sort((a, b) => a.localeCompare(b));
  if (unique.includes(".")) {
    return { ok: true, paths: ["."] };
  }
  return { ok: true, paths: unique };
}

/** True when two normalized repo-relative POSIX paths are equal or ancestor/descendant. */
export function pathsOverlap(a: string, b: string, ignoreCase = false): boolean {
  const ka = foldCase(a, ignoreCase);
  const kb = foldCase(b, ignoreCase);
  if (ka === "." || kb === "." || ka === kb) return true;
  return ka.startsWith(`${kb}/`) || kb.startsWith(`${ka}/`);
}

/** Return the specific overlapping path descriptions between two normalized path lists. */
export function findPathOverlaps(
  candidatePaths: readonly string[],
  existingPaths: readonly string[],
  ignoreCase = false,
): string[] {
  const overlaps = new Set<string>();
  for (const a of candidatePaths) {
    for (const b of existingPaths) {
      if (pathsOverlap(a, b, ignoreCase)) {
        // Report the more specific path (or equal path) so callers see the exact collision.
        const ka = foldCase(a, ignoreCase);
        const kb = foldCase(b, ignoreCase);
        if (ka === ".") overlaps.add(b);
        else if (kb === ".") overlaps.add(a);
        else overlaps.add(ka.length >= kb.length ? a : b);
      }
    }
  }
  return [...overlaps].sort((x, y) => x.localeCompare(y));
}

/** True when an edited file path is covered by at least one assigned path. */
export function isPathCovered(
  editedPath: string,
  assignedPaths: readonly string[],
  ignoreCase = false,
): boolean {
  const ke = foldCase(editedPath, ignoreCase);
  for (const assigned of assignedPaths) {
    const ka = foldCase(assigned, ignoreCase);
    if (ka === "." || ke === ka || ke.startsWith(`${ka}/`)) {
      return true;
    }
  }
  return false;
}

/** Default role for a blueprint stage when `stage.role` is omitted. */
export function effectiveStageRole(stage: BlueprintStage): BlueprintStageRole {
  if ("role" in stage && stage.role !== undefined) return stage.role;
  if (stage.kind === "implement" || stage.kind === "land") return "writer";
  return "read-only";
}

function isClaimActive(claim: ScopeClaim, nowMs: number): boolean {
  const expiresAtMs = Date.parse(claim.expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

function validateOwner(owner: string): string | null {
  const trimmed = owner.trim();
  if (trimmed.length === 0 || /[\r\n]/.test(trimmed)) return null;
  return trimmed;
}

function validateTtlMs(ttlMs: number): boolean {
  return Number.isSafeInteger(ttlMs) && ttlMs >= 1 && ttlMs <= MAX_SCOPE_TTL_MS;
}

async function resolveStorePath(
  ctx: RepoContext,
  explicitStorePath?: string,
): Promise<string | null> {
  if (explicitStorePath && explicitStorePath.trim().length > 0) {
    return resolve(ctx.worktreeRoot, explicitStorePath);
  }
  return ctx.defaultStorePath;
}

async function loadScopeStoreUnlocked(storePath: string, repoId: string): Promise<ScopeStore> {
  const raw = await readJsonOrNull(storePath);
  if (raw === null) {
    return {
      version: SCOPE_STORE_VERSION,
      repoId,
      nextFencingToken: 1,
      claims: [],
    };
  }
  const parsed = ScopeStoreSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `invalid scope store at ${storePath}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  return parsed.data;
}

function checkWriterConflicts(
  incomingScope: WriterScopeClaimSpec,
  activeWriters: readonly Extract<ScopeClaim, { role: "writer" }>[],
  ignoreCase: boolean,
): ScopeConflictDetail | null {
  if (incomingScope.kind === "undeclared") {
    const existing = activeWriters[0];
    if (!existing) return null;
    const blockingPaths = existing.scope.kind === "declared" ? existing.scope.paths : ["."];
    return {
      reason: "missing_scope",
      currentOwner: existing.owner,
      blockingClaimId: existing.id,
      overlappingPaths: blockingPaths,
      message: `writer must declare paths while "${existing.owner}" holds an active write claim (${blockingPaths.join(", ")})`,
    };
  }

  for (const existing of activeWriters) {
    if (existing.scope.kind === "undeclared") {
      return {
        reason: "scope_conflict",
        currentOwner: existing.owner,
        blockingClaimId: existing.id,
        overlappingPaths: ["."],
        message: `scope overlaps undeclared active write claim held by "${existing.owner}"`,
      };
    }
    const overlaps = findPathOverlaps(incomingScope.paths, existing.scope.paths, ignoreCase);
    if (overlaps.length > 0) {
      return {
        reason: "scope_conflict",
        currentOwner: existing.owner,
        blockingClaimId: existing.id,
        overlappingPaths: overlaps,
        message: `scope overlaps active write claim held by "${existing.owner}" on ${overlaps.join(", ")}`,
      };
    }
  }
  return null;
}

function redactScopeClaim(claim: ScopeClaim): PublicScopeClaim {
  const { claimToken: _secret, ...pub } = claim;
  return pub;
}

async function resolveBaselineCommit(
  ctx: RepoContext,
): Promise<
  | { readonly ok: true; readonly baseCommit?: string }
  | { readonly ok: false; readonly message: string }
> {
  if (!ctx.isGitRepo) return { ok: true };
  const head = await runReadOnlyGit(ctx.worktreeRoot, ["rev-parse", "--verify", "HEAD"]);
  if (head.ok) {
    const sha = head.stdout.trim();
    if (sha.length > 0) return { ok: true, baseCommit: sha };
  }
  // Check whether HEAD is an unborn branch; if so, record the repo's empty tree hash so a
  // worker's very first commit is still diffed during reconciliation.
  const sym = await runReadOnlyGit(ctx.worktreeRoot, ["symbolic-ref", "--quiet", "HEAD"]);
  if (sym.ok) {
    const emptyTree = await runReadOnlyGit(ctx.worktreeRoot, [
      "hash-object",
      "-t",
      "tree",
      "/dev/null",
    ]);
    if (emptyTree.ok && emptyTree.stdout.trim().length > 0) {
      return { ok: true, baseCommit: emptyTree.stdout.trim() };
    }
  }
  return {
    ok: false,
    message: `unable to resolve baseline HEAD commit for "${ctx.worktreeRoot}": ${head.ok ? "empty revision" : head.stderr}`,
  };
}

/**
 * Verify that `owner` and `claimToken` refer to a currently active claim without
 * mutating the scope store. Used before external lease/process control actions so
 * a failed control call never mutates or prematurely releases the scope reservation.
 */
export async function verifyScopeOwnership(options: {
  readonly repoRoot: string;
  readonly storePath?: string;
  readonly owner: string;
  readonly claimToken: string;
  readonly requireActive?: boolean;
  readonly nowMs?: number;
}): Promise<VerifyOwnershipResult> {
  const owner = validateOwner(options.owner);
  if (!owner || !options.claimToken.trim()) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "owner and claimToken are required to verify scope ownership",
    };
  }
  const ctx = await resolveRepoContext(options.repoRoot);
  const storePath = await resolveStorePath(ctx, options.storePath);
  if (!storePath) {
    return {
      ok: false,
      code: "STORE_UNAVAILABLE",
      message: "cannot resolve scope store outside a git repository without --scopes <path>",
    };
  }
  const nowMs = options.nowMs ?? Date.now();
  const store = await loadScopeStoreUnlocked(storePath, ctx.repoId);
  const exact = store.claims.find((claim) => claim.claimToken === options.claimToken);
  const activeClaims = store.claims.filter((claim) => isClaimActive(claim, nowMs));

  if (!exact) {
    const activeReplacement =
      activeClaims.find(
        (claim) => claim.repoId === ctx.repoId && claim.role === "writer" && claim.owner !== owner,
      ) ?? activeClaims.find((claim) => claim.repoId === ctx.repoId && claim.role === "writer");
    if (activeReplacement) {
      return {
        ok: false,
        code: "OWNERSHIP_CHANGED",
        currentOwner: activeReplacement.owner,
        message: `claim token is no longer active; current owner is "${activeReplacement.owner}"`,
      };
    }
    return {
      ok: false,
      code: "CLAIM_NOT_FOUND",
      message: `no matching scope claim found for "${owner}"`,
    };
  }

  if (exact.owner !== owner) {
    return {
      ok: false,
      code: "OWNERSHIP_MISMATCH",
      currentOwner: exact.owner,
      message: `claim is owned by "${exact.owner}", not "${owner}"`,
    };
  }

  if (options.requireActive !== false && !isClaimActive(exact, nowMs)) {
    return {
      ok: false,
      code: "CLAIM_EXPIRED",
      message: `claim ${exact.id} for "${owner}" has expired`,
    };
  }

  return { ok: true, claim: exact, storePath };
}

/**
 * Inspect active scope claims strictly read-only. Never creates or modifies files.
 */
export async function inspectScopeStore(options: {
  readonly repoRoot: string;
  readonly storePath?: string;
  readonly nowMs?: number;
}): Promise<ScopeStatusResult> {
  const ctx = await resolveRepoContext(options.repoRoot);
  const storePath = await resolveStorePath(ctx, options.storePath);
  const nowMs = options.nowMs ?? Date.now();
  if (!storePath) {
    return { ok: true, repoId: ctx.repoId, storePath: null, activeClaims: [], expiredCount: 0 };
  }
  const raw = await readJsonOrNull(storePath);
  if (raw === null) {
    return { ok: true, repoId: ctx.repoId, storePath, activeClaims: [], expiredCount: 0 };
  }
  const parsed = ScopeStoreSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `invalid scope store at ${storePath}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  const repoClaims = parsed.data.claims.filter((claim) => claim.repoId === ctx.repoId);
  const activeClaims = repoClaims.filter((claim) => isClaimActive(claim, nowMs));
  return {
    ok: true,
    repoId: ctx.repoId,
    storePath,
    activeClaims: activeClaims.map(redactScopeClaim),
    expiredCount: repoClaims.length - activeClaims.length,
  };
}

async function inspectScopeStoreRaw(options: {
  readonly repoRoot: string;
  readonly storePath?: string;
  readonly nowMs?: number;
}): Promise<readonly ScopeClaim[]> {
  const ctx = await resolveRepoContext(options.repoRoot);
  const storePath = await resolveStorePath(ctx, options.storePath);
  const nowMs = options.nowMs ?? Date.now();
  if (!storePath) return [];
  const raw = await readJsonOrNull(storePath);
  if (raw === null) return [];
  const parsed = ScopeStoreSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `invalid scope store at ${storePath}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  }
  return parsed.data.claims.filter(
    (claim) => claim.repoId === ctx.repoId && isClaimActive(claim, nowMs),
  );
}

/**
 * Atomically claim a writer or read-only scope lease in the repository's scope store.
 */
export async function claimWriterScope(options: {
  readonly repoRoot: string;
  readonly storePath?: string;
  readonly owner: string;
  readonly role?: BlueprintStageRole;
  readonly paths?: readonly string[];
  readonly stageId?: string;
  readonly runId?: string;
  readonly attemptClaimId?: string;
  readonly worktreeDir?: string;
  readonly ttlMs?: number;
  readonly nowMs?: number;
}): Promise<ClaimScopeResult> {
  const owner = validateOwner(options.owner);
  if (!owner) {
    return { ok: false, code: "INVALID_INPUT", message: "owner must be a single non-empty line" };
  }
  const stageId = options.stageId !== undefined ? validateOwner(options.stageId) : undefined;
  if (options.stageId !== undefined && !stageId) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "stageId must be a single non-empty line",
    };
  }
  const runId = options.runId !== undefined ? validateOwner(options.runId) : undefined;
  if (options.runId !== undefined && !runId) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "runId must be a single non-empty line",
    };
  }
  const attemptClaimId =
    options.attemptClaimId !== undefined ? validateOwner(options.attemptClaimId) : undefined;
  if (options.attemptClaimId !== undefined && !attemptClaimId) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "attemptClaimId must be a single non-empty line",
    };
  }
  const roleParsed = BlueprintStageRole.safeParse(options.role ?? "writer");
  if (!roleParsed.success) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: `invalid role "${String(options.role)}" (expected "writer" or "read-only")`,
    };
  }
  const role = roleParsed.data;
  const ttlMs = options.ttlMs ?? DEFAULT_SCOPE_TTL_MS;
  if (!validateTtlMs(ttlMs)) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: `ttlMs must be an integer from 1 to ${MAX_SCOPE_TTL_MS}`,
    };
  }

  const worktreeDir = options.worktreeDir ?? options.repoRoot;
  const ctx = await resolveRepoContext(worktreeDir);
  const storePath = await resolveStorePath(ctx, options.storePath);
  if (!storePath) {
    return {
      ok: false,
      code: "STORE_UNAVAILABLE",
      message: "cannot resolve scope store outside a git repository without --scopes <path>",
    };
  }

  let normalizedPaths: readonly string[] | undefined;
  if (options.paths && options.paths.length > 0) {
    const normalized = normalizeRepoPaths(options.paths, ctx);
    if (!normalized.ok) {
      return { ok: false, code: normalized.code, message: normalized.message };
    }
    normalizedPaths = normalized.paths;
  }

  const baseline = await resolveBaselineCommit(ctx);
  if (!baseline.ok) {
    return { ok: false, code: "STORE_UNAVAILABLE", message: baseline.message };
  }
  const baseCommit = baseline.baseCommit;
  const nowMs = options.nowMs ?? Date.now();
  return withStateLock(
    basename(storePath),
    async () => {
      const store = await loadScopeStoreUnlocked(storePath, ctx.repoId);
      const activeClaims = store.claims.filter((claim) => isClaimActive(claim, nowMs));
      const activeRepoWriters = activeClaims.filter(
        (claim): claim is Extract<ScopeClaim, { role: "writer" }> =>
          claim.repoId === ctx.repoId && claim.role === "writer",
      );

      if (role === "writer") {
        const incomingScope: WriterScopeClaimSpec =
          normalizedPaths && normalizedPaths.length > 0
            ? { kind: "declared", paths: [...normalizedPaths] }
            : { kind: "undeclared" };
        const conflict = checkWriterConflicts(incomingScope, activeRepoWriters, ctx.ignoreCase);
        if (conflict) {
          return {
            ok: false,
            code: conflict.reason === "missing_scope" ? "MISSING_SCOPE" : "SCOPE_CONFLICT",
            reason: conflict.reason,
            currentOwner: conflict.currentOwner,
            blockingClaimId: conflict.blockingClaimId,
            overlappingPaths: conflict.overlappingPaths,
            message: conflict.message,
          } satisfies ClaimScopeResult;
        }
      }

      const isoNow = new Date(nowMs).toISOString();
      const isoExpires = new Date(nowMs + ttlMs).toISOString();
      const fencingToken = store.nextFencingToken;
      const base = {
        id: randomUUID(),
        claimToken: randomBytes(16).toString("hex"),
        fencingToken,
        repoId: ctx.repoId,
        owner,
        ...(stageId ? { stageId } : {}),
        ...(runId ? { runId } : {}),
        ...(attemptClaimId ? { attemptClaimId } : {}),
        ...(baseCommit ? { baseCommit } : {}),
        worktreePath: ctx.worktreeRoot,
        claimedAt: isoNow,
        updatedAt: isoNow,
        expiresAt: isoExpires,
      };

      const claim: ScopeClaim =
        role === "writer"
          ? {
              ...base,
              role: "writer",
              scope:
                normalizedPaths && normalizedPaths.length > 0
                  ? { kind: "declared", paths: [...normalizedPaths] }
                  : { kind: "undeclared" },
            }
          : {
              ...base,
              role: "read-only",
              ...(normalizedPaths && normalizedPaths.length > 0
                ? { paths: [...normalizedPaths] }
                : {}),
            };

      const nextStore = ScopeStoreSchema.parse({
        version: SCOPE_STORE_VERSION,
        repoId: store.repoId,
        nextFencingToken: fencingToken + 1,
        claims: [...activeClaims, claim],
      });
      await atomicWriteJson(storePath, nextStore);
      return { ok: true, claim, storePath } satisfies ClaimScopeResult;
    },
    dirname(storePath),
  );
}

/**
 * Renew an active claim. Requires the exact `owner` and `claimToken` so a
 * delayed former owner cannot extend or hijack another worker's claim.
 */
export async function renewWriterScope(options: {
  readonly repoRoot: string;
  readonly storePath?: string;
  readonly owner: string;
  readonly claimToken: string;
  readonly ttlMs?: number;
  readonly nowMs?: number;
}): Promise<RenewScopeResult> {
  const owner = validateOwner(options.owner);
  if (!owner || !options.claimToken.trim()) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "owner and claimToken are required to renew a scope claim",
    };
  }
  const ttlMs = options.ttlMs ?? DEFAULT_SCOPE_TTL_MS;
  if (!validateTtlMs(ttlMs)) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: `ttlMs must be an integer from 1 to ${MAX_SCOPE_TTL_MS}`,
    };
  }

  const ctx = await resolveRepoContext(options.repoRoot);
  const storePath = await resolveStorePath(ctx, options.storePath);
  if (!storePath) {
    return {
      ok: false,
      code: "STORE_UNAVAILABLE",
      message: "cannot resolve scope store outside a git repository without --scopes <path>",
    };
  }

  const nowMs = options.nowMs ?? Date.now();
  return withStateLock(
    basename(storePath),
    async () => {
      const store = await loadScopeStoreUnlocked(storePath, ctx.repoId);
      const exact = store.claims.find((claim) => claim.claimToken === options.claimToken);
      const activeClaims = store.claims.filter((claim) => isClaimActive(claim, nowMs));

      if (!exact) {
        const activeReplacement =
          activeClaims.find(
            (claim) =>
              claim.repoId === ctx.repoId && claim.role === "writer" && claim.owner !== owner,
          ) ?? activeClaims.find((claim) => claim.repoId === ctx.repoId && claim.role === "writer");
        if (activeReplacement) {
          return {
            ok: false,
            code: "OWNERSHIP_CHANGED",
            currentOwner: activeReplacement.owner,
            message: `claim token is no longer active; current active writer owner is "${activeReplacement.owner}"`,
          } satisfies RenewScopeResult;
        }
        return {
          ok: false,
          code: "CLAIM_NOT_FOUND",
          message: "no matching scope claim found for the provided token",
        } satisfies RenewScopeResult;
      }

      if (exact.owner !== owner) {
        return {
          ok: false,
          code: "OWNERSHIP_CHANGED",
          currentOwner: exact.owner,
          message: `claim is owned by "${exact.owner}", not "${owner}"`,
        } satisfies RenewScopeResult;
      }

      if (!isClaimActive(exact, nowMs)) {
        const nextStore: ScopeStore = { ...store, claims: activeClaims };
        await atomicWriteJson(storePath, nextStore);
        return {
          ok: false,
          code: "CLAIM_EXPIRED",
          message: `claim ${exact.id} for "${owner}" has expired`,
        } satisfies RenewScopeResult;
      }

      const isoNow = new Date(nowMs).toISOString();
      const renewed: ScopeClaim = {
        ...exact,
        updatedAt: isoNow,
        expiresAt: new Date(nowMs + ttlMs).toISOString(),
      };
      const nextClaims = activeClaims.map((claim) =>
        claim.claimToken === options.claimToken ? renewed : claim,
      );
      await atomicWriteJson(storePath, { ...store, claims: nextClaims });
      return {
        ok: true,
        claim: renewed,
        previousClaim: exact,
        storePath,
      } satisfies RenewScopeResult;
    },
    dirname(storePath),
  );
}

/**
 * Fenced rollback for a failed lease renewal: restores `expiresAt` (and `updatedAt`)
 * only when `claimToken`, `fencingToken`, `owner`, and optional expected timestamps
 * (`expectedUpdatedAt` / `expectedExpiresAt`) still match the stored claim.
 */
export async function restoreWriterScopeExpiry(options: {
  readonly repoRoot: string;
  readonly storePath?: string;
  readonly owner: string;
  readonly claimToken: string;
  readonly fencingToken: number;
  readonly expiresAt: string;
  readonly updatedAt?: string;
  readonly expectedUpdatedAt?: string;
  readonly expectedExpiresAt?: string;
}): Promise<RenewScopeResult> {
  const owner = validateOwner(options.owner);
  if (
    !owner ||
    !options.claimToken.trim() ||
    !Number.isSafeInteger(options.fencingToken) ||
    options.fencingToken < 1 ||
    !Number.isFinite(Date.parse(options.expiresAt))
  ) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "owner, claimToken, fencingToken, and valid expiresAt are required",
    };
  }
  if (options.updatedAt !== undefined && !Number.isFinite(Date.parse(options.updatedAt))) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "updatedAt must be a valid ISO timestamp when provided",
    };
  }

  const ctx = await resolveRepoContext(options.repoRoot);
  const storePath = await resolveStorePath(ctx, options.storePath);
  if (!storePath) {
    return {
      ok: false,
      code: "STORE_UNAVAILABLE",
      message: "cannot resolve scope store outside a git repository without --scopes <path>",
    };
  }

  return withStateLock(
    basename(storePath),
    async () => {
      const store = await loadScopeStoreUnlocked(storePath, ctx.repoId);
      const exact = store.claims.find((claim) => claim.claimToken === options.claimToken);
      if (!exact) {
        return {
          ok: false,
          code: "CLAIM_NOT_FOUND",
          message: "no matching scope claim found for expiry rollback",
        } satisfies RenewScopeResult;
      }
      if (exact.owner !== owner || exact.fencingToken !== options.fencingToken) {
        return {
          ok: false,
          code: "OWNERSHIP_CHANGED",
          currentOwner: exact.owner,
          message: `claim ownership or fencing changed; refusing expiry rollback for "${owner}"`,
        } satisfies RenewScopeResult;
      }
      if (
        (options.expectedUpdatedAt !== undefined &&
          exact.updatedAt !== options.expectedUpdatedAt) ||
        (options.expectedExpiresAt !== undefined && exact.expiresAt !== options.expectedExpiresAt)
      ) {
        return {
          ok: false,
          code: "OWNERSHIP_CHANGED",
          currentOwner: exact.owner,
          message: `scope claim was updated concurrently; refusing renewal rollback for "${owner}"`,
        } satisfies RenewScopeResult;
      }

      const restored: ScopeClaim = {
        ...exact,
        expiresAt: options.expiresAt,
        updatedAt: options.updatedAt ?? exact.updatedAt,
      };
      const nextClaims = store.claims.map((claim) =>
        claim.claimToken === options.claimToken ? restored : claim,
      );
      await atomicWriteJson(storePath, { ...store, claims: nextClaims });
      return { ok: true, claim: restored, storePath } satisfies RenewScopeResult;
    },
    dirname(storePath),
  );
}

/**
 * Bind an active scope claim to a newly acquired blueprint stage attempt claim ID.
 * Requires exact `claimToken`, `fencingToken`, and optional `owner`/`runId`/`stageId`.
 */
export async function bindWriterScopeAttempt(options: {
  readonly repoRoot: string;
  readonly storePath?: string;
  readonly owner?: string;
  readonly claimToken: string;
  readonly fencingToken: number;
  readonly attemptClaimId: string;
  readonly expectedRunId?: string;
  readonly expectedStageId?: string;
  readonly nowMs?: number;
}): Promise<RenewScopeResult> {
  const attemptClaimId = validateOwner(options.attemptClaimId);
  if (
    !options.claimToken.trim() ||
    !Number.isSafeInteger(options.fencingToken) ||
    options.fencingToken < 1 ||
    !attemptClaimId
  ) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message:
        "claimToken, fencingToken, and attemptClaimId are required to bind attempt ownership",
    };
  }
  const expectedOwner = options.owner !== undefined ? validateOwner(options.owner) : undefined;
  if (options.owner !== undefined && !expectedOwner) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "owner must be a single non-empty line",
    };
  }

  const ctx = await resolveRepoContext(options.repoRoot);
  const storePath = await resolveStorePath(ctx, options.storePath);
  if (!storePath) {
    return {
      ok: false,
      code: "STORE_UNAVAILABLE",
      message: "cannot resolve scope store outside a git repository without --scopes <path>",
    };
  }

  const nowMs = options.nowMs ?? Date.now();
  return withStateLock(
    basename(storePath),
    async () => {
      const store = await loadScopeStoreUnlocked(storePath, ctx.repoId);
      const exact = store.claims.find((claim) => claim.claimToken === options.claimToken);
      const activeClaims = store.claims.filter((claim) => isClaimActive(claim, nowMs));
      if (!exact) {
        const activeReplacement = activeClaims.find(
          (claim) => claim.repoId === ctx.repoId && claim.role === "writer",
        );
        if (activeReplacement) {
          return {
            ok: false,
            code: "OWNERSHIP_CHANGED",
            currentOwner: activeReplacement.owner,
            message: `claim token is no longer active; current owner is "${activeReplacement.owner}"`,
          } satisfies RenewScopeResult;
        }
        return {
          ok: false,
          code: "CLAIM_NOT_FOUND",
          message: "no matching scope claim found to bind attempt ownership",
        } satisfies RenewScopeResult;
      }
      if (expectedOwner !== undefined && exact.owner !== expectedOwner) {
        return {
          ok: false,
          code: "OWNERSHIP_CHANGED",
          currentOwner: exact.owner,
          message: `claim is owned by "${exact.owner}", not "${expectedOwner}"`,
        } satisfies RenewScopeResult;
      }
      if (exact.fencingToken !== options.fencingToken) {
        return {
          ok: false,
          code: "OWNERSHIP_CHANGED",
          currentOwner: exact.owner,
          message: `claim fencing token changed from ${options.fencingToken} to ${exact.fencingToken}`,
        } satisfies RenewScopeResult;
      }
      if (!isClaimActive(exact, nowMs)) {
        return {
          ok: false,
          code: "CLAIM_EXPIRED",
          message: `claim ${exact.id} for "${exact.owner}" has expired`,
        } satisfies RenewScopeResult;
      }
      if (
        (options.expectedRunId !== undefined && exact.runId !== options.expectedRunId) ||
        (options.expectedStageId !== undefined && exact.stageId !== options.expectedStageId)
      ) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: `scope claim ${exact.id} is not bound to the expected run/stage identity`,
        } satisfies RenewScopeResult;
      }

      const bound: ScopeClaim = {
        ...exact,
        attemptClaimId,
        updatedAt: new Date(nowMs).toISOString(),
      };
      const nextClaims = store.claims.map((claim) =>
        claim.claimToken === options.claimToken ? bound : claim,
      );
      await atomicWriteJson(storePath, { ...store, claims: nextClaims });
      return { ok: true, claim: bound, storePath } satisfies RenewScopeResult;
    },
    dirname(storePath),
  );
}

/**
 * Hold the scope-store lock while verifying active ownership, fencing token, and
 * run/stage/attempt identity, then run `onVerified` before releasing the lock.
 * Callers holding a run-state lock MUST acquire it before calling this helper so
 * lock order is always `run-state lock -> scope-store lock`.
 */
export async function withActiveScopeLock<T>(
  options: {
    readonly repoRoot: string;
    readonly storePath?: string;
    readonly owner?: string;
    readonly claimToken: string;
    readonly expectedFencingToken: number;
    readonly expectedRunId?: string;
    readonly expectedStageId?: string;
    readonly expectedAttemptClaimId?: string;
    readonly requireIdentityBinding?: boolean;
    readonly nowMs?: number;
  },
  onVerified: (claim: ScopeClaim) => Promise<T>,
): Promise<
  | { readonly ok: true; readonly value: T; readonly claim: ScopeClaim }
  | Extract<VerifyOwnershipResult, { ok: false }>
> {
  if (
    !options.claimToken.trim() ||
    !Number.isSafeInteger(options.expectedFencingToken) ||
    options.expectedFencingToken < 1
  ) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "claimToken and expectedFencingToken are required",
    };
  }
  const expectedOwner = options.owner !== undefined ? validateOwner(options.owner) : undefined;
  if (options.owner !== undefined && !expectedOwner) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "owner must be a single non-empty line",
    };
  }

  const ctx = await resolveRepoContext(options.repoRoot);
  const storePath = await resolveStorePath(ctx, options.storePath);
  if (!storePath) {
    return {
      ok: false,
      code: "STORE_UNAVAILABLE",
      message: "cannot resolve scope store outside a git repository without --scopes <path>",
    };
  }

  return withStateLock(
    basename(storePath),
    async () => {
      const nowMs = options.nowMs ?? Date.now();
      const store = await loadScopeStoreUnlocked(storePath, ctx.repoId);
      const exact = store.claims.find((claim) => claim.claimToken === options.claimToken);
      const activeClaims = store.claims.filter(
        (claim) => claim.repoId === ctx.repoId && isClaimActive(claim, nowMs),
      );
      if (!exact) {
        const replacement =
          (options.expectedStageId !== undefined
            ? activeClaims.find(
                (claim) => claim.role === "writer" && claim.stageId === options.expectedStageId,
              )
            : undefined) ?? activeClaims.find((claim) => claim.role === "writer");
        if (replacement) {
          return {
            ok: false,
            code: "OWNERSHIP_CHANGED",
            currentOwner: replacement.owner,
            message: `claim token is no longer active; current owner is "${replacement.owner}"`,
          } as const;
        }
        return {
          ok: false,
          code: "CLAIM_NOT_FOUND",
          message: "no active scope claim matches the provided token",
        } as const;
      }
      if (expectedOwner !== undefined && exact.owner !== expectedOwner) {
        return {
          ok: false,
          code: "OWNERSHIP_MISMATCH",
          currentOwner: exact.owner,
          message: `claim is owned by "${exact.owner}", not "${expectedOwner}"`,
        } as const;
      }
      if (exact.fencingToken !== options.expectedFencingToken) {
        return {
          ok: false,
          code: "OWNERSHIP_CHANGED",
          currentOwner: exact.owner,
          message: `claim fencing token changed from ${options.expectedFencingToken} to ${exact.fencingToken}`,
        } as const;
      }
      if (!isClaimActive(exact, nowMs)) {
        return {
          ok: false,
          code: "CLAIM_EXPIRED",
          message: `claim ${exact.id} for "${exact.owner}" has expired`,
        } as const;
      }
      const runMismatch =
        options.expectedRunId !== undefined &&
        (options.requireIdentityBinding
          ? exact.runId !== options.expectedRunId
          : exact.runId !== undefined && exact.runId !== options.expectedRunId);
      const stageMismatch =
        options.expectedStageId !== undefined &&
        (options.requireIdentityBinding
          ? exact.stageId !== options.expectedStageId
          : exact.stageId !== undefined && exact.stageId !== options.expectedStageId);
      const attemptMismatch =
        options.expectedAttemptClaimId !== undefined &&
        (options.requireIdentityBinding
          ? exact.attemptClaimId !== options.expectedAttemptClaimId
          : exact.attemptClaimId !== undefined &&
            exact.attemptClaimId !== options.expectedAttemptClaimId);
      if (runMismatch || stageMismatch || attemptMismatch) {
        return {
          ok: false,
          code: "INVALID_INPUT",
          message: `scope claim ${exact.id} does not match expected run/stage/attempt identity`,
        } as const;
      }

      const value = await onVerified(exact);
      return { ok: true, value, claim: exact } as const;
    },
    dirname(storePath),
  );
}

/**
 * Fenced release: requires both the exact `claimToken` and `owner`.
 * A delayed former owner can never release another worker's claim.
 */
export async function releaseWriterScope(options: {
  readonly repoRoot: string;
  readonly storePath?: string;
  readonly owner: string;
  readonly claimToken: string;
  readonly nowMs?: number;
}): Promise<ReleaseScopeResult> {
  const owner = validateOwner(options.owner);
  if (!owner || !options.claimToken.trim()) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "owner and claimToken are required to release a scope claim",
    };
  }

  const ctx = await resolveRepoContext(options.repoRoot);
  const storePath = await resolveStorePath(ctx, options.storePath);
  if (!storePath) {
    return {
      ok: false,
      code: "STORE_UNAVAILABLE",
      message: "cannot resolve scope store outside a git repository without --scopes <path>",
    };
  }

  const nowMs = options.nowMs ?? Date.now();
  return withStateLock(
    basename(storePath),
    async () => {
      const store = await loadScopeStoreUnlocked(storePath, ctx.repoId);
      const exact = store.claims.find((claim) => claim.claimToken === options.claimToken);
      const activeClaims = store.claims.filter((claim) => isClaimActive(claim, nowMs));

      if (!exact) {
        const activeReplacement =
          activeClaims.find(
            (claim) =>
              claim.repoId === ctx.repoId && claim.role === "writer" && claim.owner !== owner,
          ) ?? activeClaims.find((claim) => claim.repoId === ctx.repoId && claim.role === "writer");
        if (activeReplacement) {
          return {
            ok: false,
            code: "OWNERSHIP_CHANGED",
            currentOwner: activeReplacement.owner,
            message: `refused stale release for "${owner}": active claim is held by "${activeReplacement.owner}" under a newer token`,
          } satisfies ReleaseScopeResult;
        }
        return {
          ok: false,
          code: "CLAIM_NOT_FOUND",
          message: `refused release for "${owner}": no active claim matches the provided token`,
        } satisfies ReleaseScopeResult;
      }

      if (exact.owner !== owner) {
        return {
          ok: false,
          code: "OWNERSHIP_MISMATCH",
          currentOwner: exact.owner,
          message: `refused release by "${owner}": claim is owned by "${exact.owner}"`,
        } satisfies ReleaseScopeResult;
      }

      const remaining = activeClaims.filter((claim) => claim.claimToken !== options.claimToken);
      await atomicWriteJson(storePath, { ...store, claims: remaining });
      return { ok: true, released: exact, storePath } satisfies ReleaseScopeResult;
    },
    dirname(storePath),
  );
}

/**
 * Hold the scope-store lock across ownership verification, an external release action
 * (such as releasing a supervised process lease), and removal of the verified scope claim.
 * Prevents a concurrent reassignment from invalidating the token before the external action runs.
 */
export async function releaseWriterScopeWithAction<T>(
  options: {
    readonly repoRoot: string;
    readonly storePath?: string;
    readonly owner: string;
    readonly claimToken: string;
    readonly allowMissing?: boolean;
    readonly nowMs?: number;
  },
  action: () => Promise<T>,
): Promise<
  | {
      readonly ok: true;
      readonly released?: ScopeClaim;
      readonly value: T;
      readonly storePath: string;
    }
  | Extract<ReleaseScopeResult, { ok: false }>
> {
  const owner = validateOwner(options.owner);
  if (!owner || !options.claimToken.trim()) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "owner and claimToken are required to release a scope claim",
    };
  }

  const ctx = await resolveRepoContext(options.repoRoot);
  const storePath = await resolveStorePath(ctx, options.storePath);
  if (!storePath) {
    return {
      ok: false,
      code: "STORE_UNAVAILABLE",
      message: "cannot resolve scope store outside a git repository without --scopes <path>",
    };
  }

  const nowMs = options.nowMs ?? Date.now();
  return withStateLock(
    basename(storePath),
    async () => {
      const store = await loadScopeStoreUnlocked(storePath, ctx.repoId);
      const exact = store.claims.find((claim) => claim.claimToken === options.claimToken);
      const activeClaims = store.claims.filter((claim) => isClaimActive(claim, nowMs));

      if (!exact) {
        if (options.allowMissing) {
          const value = await action();
          return { ok: true, value, storePath } as const;
        }
        const activeReplacement =
          activeClaims.find(
            (claim) =>
              claim.repoId === ctx.repoId && claim.role === "writer" && claim.owner !== owner,
          ) ?? activeClaims.find((claim) => claim.repoId === ctx.repoId && claim.role === "writer");
        if (activeReplacement) {
          return {
            ok: false,
            code: "OWNERSHIP_CHANGED",
            currentOwner: activeReplacement.owner,
            message: `refused stale release for "${owner}": active claim is held by "${activeReplacement.owner}" under a newer token`,
          } as const;
        }
        return {
          ok: false,
          code: "CLAIM_NOT_FOUND",
          message: `refused release for "${owner}": no active claim matches the provided token`,
        } as const;
      }

      if (exact.owner !== owner) {
        return {
          ok: false,
          code: "OWNERSHIP_MISMATCH",
          currentOwner: exact.owner,
          message: `refused release by "${owner}": claim is owned by "${exact.owner}"`,
        } as const;
      }

      const value = await action();
      const remaining = activeClaims.filter((claim) => claim.claimToken !== options.claimToken);
      await atomicWriteJson(storePath, { ...store, claims: remaining });
      return { ok: true, released: exact, value, storePath } as const;
    },
    dirname(storePath),
  );
}

/**
 * Explicitly reassign an existing claim (or overlapping active claims) to a new owner.
 * Mints a new claimToken and incremented fencingToken so the prior owner's token is fenced off.
 * Strictly leaves all uncommitted work in every worktree untouched.
 */
export async function reassignWriterScope(options: {
  readonly repoRoot: string;
  readonly storePath?: string;
  readonly owner: string;
  readonly role?: BlueprintStageRole;
  readonly paths?: readonly string[];
  readonly claimId?: string;
  readonly stageId?: string;
  readonly runId?: string;
  readonly attemptClaimId?: string;
  readonly worktreeDir?: string;
  readonly ttlMs?: number;
  readonly nowMs?: number;
}): Promise<ReassignScopeResult> {
  const owner = validateOwner(options.owner);
  if (!owner) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "owner must be a single non-empty line",
      preservedUncommittedWork: true,
    };
  }
  const stageId = options.stageId !== undefined ? validateOwner(options.stageId) : undefined;
  if (options.stageId !== undefined && !stageId) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "stageId must be a single non-empty line",
      preservedUncommittedWork: true,
    };
  }
  const runId = options.runId !== undefined ? validateOwner(options.runId) : undefined;
  if (options.runId !== undefined && !runId) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "runId must be a single non-empty line",
      preservedUncommittedWork: true,
    };
  }
  const attemptClaimId =
    options.attemptClaimId !== undefined ? validateOwner(options.attemptClaimId) : undefined;
  if (options.attemptClaimId !== undefined && !attemptClaimId) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "attemptClaimId must be a single non-empty line",
      preservedUncommittedWork: true,
    };
  }
  const roleParsed = BlueprintStageRole.safeParse(options.role ?? "writer");
  if (!roleParsed.success) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: `invalid role "${String(options.role)}" (expected "writer" or "read-only")`,
      preservedUncommittedWork: true,
    };
  }
  const role = roleParsed.data;
  const ttlMs = options.ttlMs ?? DEFAULT_SCOPE_TTL_MS;
  if (!validateTtlMs(ttlMs)) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: `ttlMs must be an integer from 1 to ${MAX_SCOPE_TTL_MS}`,
      preservedUncommittedWork: true,
    };
  }

  const worktreeDir = options.worktreeDir ?? options.repoRoot;
  if (!options.claimId && (!options.paths || options.paths.length === 0)) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "reassign requires --claim-id <id> or at least one --path <path>",
      preservedUncommittedWork: true,
    };
  }
  const ctx = await resolveRepoContext(worktreeDir);
  const storePath = await resolveStorePath(ctx, options.storePath);
  if (!storePath) {
    return {
      ok: false,
      code: "STORE_UNAVAILABLE",
      message: "cannot resolve scope store outside a git repository without --scopes <path>",
      preservedUncommittedWork: true,
    };
  }

  let normalizedPaths: readonly string[] | undefined;
  if (options.paths && options.paths.length > 0) {
    const normalized = normalizeRepoPaths(options.paths, ctx);
    if (!normalized.ok) {
      return {
        ok: false,
        code: normalized.code,
        message: normalized.message,
        preservedUncommittedWork: true,
      };
    }
    normalizedPaths = normalized.paths;
  }

  const baseline = await resolveBaselineCommit(ctx);
  if (!baseline.ok) {
    return {
      ok: false,
      code: "STORE_UNAVAILABLE",
      message: baseline.message,
      preservedUncommittedWork: true,
    };
  }
  const baseCommit = baseline.baseCommit;
  const nowMs = options.nowMs ?? Date.now();
  return withStateLock(
    basename(storePath),
    async () => {
      const store = await loadScopeStoreUnlocked(storePath, ctx.repoId);
      const activeClaims = store.claims.filter((claim) => isClaimActive(claim, nowMs));

      const replaced: ScopeClaim[] = [];
      const kept: ScopeClaim[] = [];

      if (options.claimId) {
        let found = false;
        for (const claim of activeClaims) {
          if (claim.id === options.claimId && claim.repoId === ctx.repoId) {
            replaced.push(claim);
            found = true;
          } else {
            kept.push(claim);
          }
        }
        if (!found) {
          return {
            ok: false,
            code: "CLAIM_NOT_FOUND",
            message: `no active claim with id "${options.claimId}" found to reassign`,
            preservedUncommittedWork: true,
          } satisfies ReassignScopeResult;
        }
        // Carry over paths from the reassigned writer claim when the caller didn't specify new ones.
        if (!normalizedPaths) {
          const prev = replaced[0];
          if (prev?.role === "writer" && prev.scope.kind === "declared") {
            normalizedPaths = prev.scope.paths;
          } else if (prev?.role === "read-only" && prev.paths) {
            normalizedPaths = prev.paths;
          }
        }
      } else {
        for (const claim of activeClaims) {
          if (claim.repoId !== ctx.repoId || claim.role !== "writer") {
            kept.push(claim);
            continue;
          }
          const overlapsTarget =
            !normalizedPaths ||
            claim.scope.kind === "undeclared" ||
            findPathOverlaps(normalizedPaths, claim.scope.paths, ctx.ignoreCase).length > 0;
          if (overlapsTarget) {
            replaced.push(claim);
          } else {
            kept.push(claim);
          }
        }
      }

      const remainingWriters = kept.filter(
        (claim): claim is Extract<ScopeClaim, { role: "writer" }> =>
          claim.repoId === ctx.repoId && claim.role === "writer",
      );

      if (role === "writer") {
        const incomingScope: WriterScopeClaimSpec =
          normalizedPaths && normalizedPaths.length > 0
            ? { kind: "declared", paths: [...normalizedPaths] }
            : { kind: "undeclared" };
        const conflict = checkWriterConflicts(incomingScope, remainingWriters, ctx.ignoreCase);
        if (conflict) {
          return {
            ok: false,
            code: conflict.reason === "missing_scope" ? "MISSING_SCOPE" : "SCOPE_CONFLICT",
            currentOwner: conflict.currentOwner,
            blockingClaimId: conflict.blockingClaimId,
            overlappingPaths: conflict.overlappingPaths,
            message: conflict.message,
            preservedUncommittedWork: true,
          } satisfies ReassignScopeResult;
        }
      }

      const isoNow = new Date(nowMs).toISOString();
      const isoExpires = new Date(nowMs + ttlMs).toISOString();
      const fencingToken = store.nextFencingToken;
      // Preserve the original baseline commit for same-worktree handoffs so any out-of-scope
      // commit created by the former owner in this worktree is still caught at reconciliation.
      const sameWorktreeReplaced = replaced.find(
        (prev) =>
          prev.baseCommit !== undefined &&
          foldCase(realpathExistingPrefix(prev.worktreePath), ctx.ignoreCase) ===
            foldCase(ctx.worktreeRoot, ctx.ignoreCase),
      );
      const effectiveBaseCommit = sameWorktreeReplaced?.baseCommit ?? baseCommit;
      const base = {
        id: randomUUID(),
        claimToken: randomBytes(16).toString("hex"),
        fencingToken,
        repoId: ctx.repoId,
        owner,
        ...(stageId ? { stageId } : {}),
        ...(runId ? { runId } : {}),
        ...(attemptClaimId ? { attemptClaimId } : {}),
        ...(effectiveBaseCommit ? { baseCommit: effectiveBaseCommit } : {}),
        worktreePath: ctx.worktreeRoot,
        claimedAt: isoNow,
        updatedAt: isoNow,
        expiresAt: isoExpires,
      };
      const claim: ScopeClaim =
        role === "writer"
          ? {
              ...base,
              role: "writer",
              scope:
                normalizedPaths && normalizedPaths.length > 0
                  ? { kind: "declared", paths: [...normalizedPaths] }
                  : { kind: "undeclared" },
            }
          : {
              ...base,
              role: "read-only",
              ...(normalizedPaths && normalizedPaths.length > 0
                ? { paths: [...normalizedPaths] }
                : {}),
            };

      const nextStore = ScopeStoreSchema.parse({
        version: SCOPE_STORE_VERSION,
        repoId: store.repoId,
        nextFencingToken: fencingToken + 1,
        claims: [...kept, claim],
      });
      await atomicWriteJson(storePath, nextStore);

      return {
        ok: true,
        claim,
        replacedClaims: replaced,
        storePath,
        preservedUncommittedWork: true,
      } satisfies ReassignScopeResult;
    },
    dirname(storePath),
  );
}

/** Parse `git status --porcelain=v1 -z` output, capturing both old and new paths on renames/copies. */
export function parsePorcelainStatusZ(raw: string): string[] {
  const paths: string[] = [];
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);
    if (filePath.length > 0) paths.push(filePath);
    // In porcelain=v1 -z, R (rename) and C (copy) entries follow immediately with the original path.
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const origPath = tokens[i + 1];
      if (origPath && origPath.length > 0) {
        paths.push(origPath);
        i++;
      }
    }
  }
  return paths;
}

function normalizeGitReportedPath(raw: string): PathNormalizeResult {
  if (raw.includes("\0") || raw.trim().length === 0) {
    return { ok: false, code: "INVALID_PATH", message: `invalid git-reported path "${raw}"` };
  }
  // Git always emits `/` path separators in porcelain/diff -z output; keep literal backslashes intact.
  const stripped = raw.replace(/^\/+/, "");
  const segments: string[] = [];
  for (const segment of stripped.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      return {
        ok: false,
        code: "PATH_OUTSIDE_REPO",
        message: `git-reported path "${raw}" contains parent traversal`,
      };
    }
    segments.push(segment);
  }
  return { ok: true, path: segments.length === 0 ? "." : segments.join("/") };
}

/**
 * Collect actual edited paths in a worktree (staged, unstaged, untracked, deletions,
 * renames, plus optional `baseRef..HEAD` committed diff) strictly read-only.
 * Compares Git's repository-relative filenames literally without following live symlinks,
 * so adding or editing an out-of-scope symlink pointing at an in-scope target is caught.
 */
export async function collectWorktreeEditedPaths(
  worktreeDir: string,
  ctx: RepoContext,
  baseRef?: string,
): Promise<
  | { readonly ok: true; readonly paths: readonly string[] }
  | { readonly ok: false; readonly message: string }
> {
  if (!ctx.isGitRepo) {
    return {
      ok: false,
      message: `worktree "${worktreeDir}" is not a git repository (or git is unavailable)`,
    };
  }

  const statusResult = await runReadOnlyGit(ctx.worktreeRoot, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  if (!statusResult.ok) {
    return { ok: false, message: `git status failed: ${statusResult.stderr}` };
  }

  const rawPaths = new Set<string>(parsePorcelainStatusZ(statusResult.stdout));

  if (baseRef && baseRef.trim().length > 0) {
    const trimmedBase = baseRef.trim();
    if (trimmedBase.startsWith("-")) {
      return { ok: false, message: `invalid base revision "${baseRef}"` };
    }
    const resolvedBase = await runReadOnlyGit(ctx.worktreeRoot, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      trimmedBase,
    ]);
    if (!resolvedBase.ok || !/^[0-9a-f]{40,64}$/i.test(resolvedBase.stdout.trim())) {
      return {
        ok: false,
        message: `invalid base revision "${baseRef}": ${resolvedBase.ok ? "not a valid object id" : resolvedBase.stderr}`,
      };
    }
    const verifiedBaseSha = resolvedBase.stdout.trim();
    const headExists = await runReadOnlyGit(ctx.worktreeRoot, ["rev-parse", "--verify", "HEAD"]);
    if (headExists.ok) {
      const diffResult = await runReadOnlyGit(ctx.worktreeRoot, [
        "diff",
        "--name-only",
        "--no-renames",
        "-z",
        verifiedBaseSha,
        "HEAD",
        "--",
      ]);
      if (!diffResult.ok) {
        return { ok: false, message: `git diff against "${baseRef}" failed: ${diffResult.stderr}` };
      }
      for (const token of diffResult.stdout.split("\0")) {
        if (token.length > 0) rawPaths.add(token);
      }
    }
  }

  const seen = new Map<string, string>();
  for (const raw of rawPaths) {
    const norm = normalizeGitReportedPath(raw);
    if (!norm.ok) {
      return { ok: false, message: norm.message };
    }
    const key = foldCase(norm.path, ctx.ignoreCase);
    if (!seen.has(key)) seen.set(key, norm.path);
  }
  return { ok: true, paths: [...seen.values()].sort((a, b) => a.localeCompare(b)) };
}

function findConflictingActiveOwners(
  editedPaths: readonly string[],
  activeWriters: readonly Extract<ScopeClaim, { role: "writer" }>[],
  ignoreCase: boolean,
  excludeClaimToken?: string,
): ReconcileConflictOwner[] {
  const conflicts: ReconcileConflictOwner[] = [];
  for (const claim of activeWriters) {
    if (excludeClaimToken && claim.claimToken === excludeClaimToken) continue;
    if (claim.scope.kind === "undeclared") {
      if (editedPaths.length > 0) {
        conflicts.push({ owner: claim.owner, claimId: claim.id, paths: [...editedPaths] });
      }
      continue;
    }
    const overlaps = findPathOverlaps(editedPaths, claim.scope.paths, ignoreCase);
    if (overlaps.length > 0) {
      conflicts.push({ owner: claim.owner, claimId: claim.id, paths: overlaps });
    }
  }
  return conflicts;
}

/**
 * Reconcile actual edits in a worktree against assigned scope paths before integration.
 * Strictly read-only: uncommitted work is always preserved on disagreement, expiry, or reassignment.
 */
export async function reconcileScopeEdits(options: {
  readonly repoRoot: string;
  readonly worktreeDir?: string;
  readonly storePath?: string;
  readonly owner?: string;
  readonly claimToken?: string;
  readonly expectedRunId?: string;
  readonly expectedStageId?: string;
  readonly expectedAttemptClaimId?: string;
  readonly requireIdentityBinding?: boolean;
  readonly expectedStageRole?: BlueprintStageRole;
  readonly expectedStagePaths?: readonly string[];
  readonly role?: BlueprintStageRole;
  readonly paths?: readonly string[];
  readonly baseRef?: string;
  readonly nowMs?: number;
}): Promise<ReconcileResult> {
  const requestedDir = options.worktreeDir ?? options.repoRoot;
  const requestedCtx = await resolveRepoContext(requestedDir);
  const storePath = await resolveStorePath(requestedCtx, options.storePath);

  const initialStore = storePath
    ? await loadScopeStoreUnlocked(storePath, requestedCtx.repoId)
    : null;
  const initialClaim =
    options.claimToken !== undefined && initialStore
      ? initialStore.claims.find((claim) => claim.claimToken === options.claimToken)
      : undefined;

  // Claim-bound reconciliation binds strictly to the claim's recorded worktree root so a token
  // issued in a dirty worktree cannot pass reconciliation against a clean sibling worktree.
  let ctx = requestedCtx;
  let scanWorktreeDir = requestedDir;
  if (options.claimToken !== undefined && initialClaim) {
    const recordedRoot = realpathExistingPrefix(initialClaim.worktreePath);
    if (
      options.worktreeDir !== undefined &&
      foldCase(requestedCtx.worktreeRoot, requestedCtx.ignoreCase) !==
        foldCase(recordedRoot, requestedCtx.ignoreCase)
    ) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: `worktree "${requestedCtx.worktreeRoot}" does not match the claim's recorded worktree "${recordedRoot}". Uncommitted work was preserved.`,
        assignedPaths:
          initialClaim.role === "writer" && initialClaim.scope.kind === "declared"
            ? initialClaim.scope.paths
            : initialClaim.role === "read-only"
              ? (initialClaim.paths ?? [])
              : [],
        editedPaths: [],
        inScope: [],
        outOfScope: [],
        conflictingOwners: [],
        preservedUncommittedWork: true,
        claim: initialClaim,
      };
    }
    if (
      foldCase(requestedCtx.worktreeRoot, requestedCtx.ignoreCase) !==
      foldCase(recordedRoot, requestedCtx.ignoreCase)
    ) {
      ctx = await resolveRepoContext(recordedRoot);
      scanWorktreeDir = recordedRoot;
    }
  }

  // Claim-bound reconciliation always uses the claim's recorded baseline commit and refuses
  // caller-supplied `--base` overrides that could hide committed out-of-scope edits.
  if (
    options.claimToken !== undefined &&
    options.baseRef !== undefined &&
    initialClaim?.baseCommit
  ) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message:
        "cannot override the recorded baseline commit with --base during claim-bound reconciliation; reserve --base for standalone checks",
      assignedPaths:
        initialClaim.role === "writer" && initialClaim.scope.kind === "declared"
          ? initialClaim.scope.paths
          : initialClaim.role === "read-only"
            ? (initialClaim.paths ?? [])
            : [],
      editedPaths: [],
      inScope: [],
      outOfScope: [],
      conflictingOwners: [],
      preservedUncommittedWork: true,
      claim: initialClaim,
    };
  }

  const effectiveBaseRef =
    options.claimToken !== undefined ? initialClaim?.baseCommit : options.baseRef;

  const edited = await collectWorktreeEditedPaths(scanWorktreeDir, ctx, effectiveBaseRef);
  if (!edited.ok) {
    return {
      ok: false,
      code: "GIT_UNAVAILABLE",
      message: edited.message,
      assignedPaths: [],
      editedPaths: [],
      inScope: [],
      outOfScope: [],
      conflictingOwners: [],
      preservedUncommittedWork: true,
    };
  }
  const editedPaths = edited.paths;

  // Re-read the scope store after scanning git so an expiry or reassignment during the scan
  // cannot produce a stale passing verdict.
  const postScanNowMs = options.nowMs ?? Date.now();
  const store = storePath ? await loadScopeStoreUnlocked(storePath, ctx.repoId) : null;
  const activeClaims = store
    ? store.claims.filter(
        (claim) => claim.repoId === ctx.repoId && isClaimActive(claim, postScanNowMs),
      )
    : [];
  const activeWriters = activeClaims.filter(
    (claim): claim is Extract<ScopeClaim, { role: "writer" }> => claim.role === "writer",
  );
  const matchingClaim =
    options.claimToken !== undefined && store
      ? store.claims.find((claim) => claim.claimToken === options.claimToken)
      : undefined;

  // Mode 1: Claim-bound reconciliation (verifies active ownership + fencing token post-scan).
  if (options.claimToken !== undefined) {
    if (!store) {
      return {
        ok: false,
        code: "CLAIM_NOT_FOUND",
        message: "scope store is unavailable for claim verification",
        assignedPaths: [],
        editedPaths,
        inScope: [],
        outOfScope: editedPaths,
        conflictingOwners: [],
        preservedUncommittedWork: true,
      };
    }

    if (!matchingClaim) {
      const conflicts = findConflictingActiveOwners(editedPaths, activeWriters, ctx.ignoreCase);
      let stagePathOwner: string | undefined;
      if (options.expectedStagePaths && options.expectedStagePaths.length > 0) {
        const normStage = normalizeRepoPaths(options.expectedStagePaths, ctx);
        if (normStage.ok) {
          stagePathOwner = findConflictingActiveOwners(
            normStage.paths,
            activeWriters,
            ctx.ignoreCase,
          )[0]?.owner;
        }
      }
      const stageIdOwner =
        options.expectedStageId !== undefined
          ? activeWriters.find((claim) => claim.stageId === options.expectedStageId)?.owner
          : undefined;
      const worktreeOwner = activeWriters.find(
        (claim) =>
          foldCase(realpathExistingPrefix(claim.worktreePath), ctx.ignoreCase) ===
          foldCase(ctx.worktreeRoot, ctx.ignoreCase),
      )?.owner;
      const currentOwner =
        conflicts[0]?.owner ??
        stageIdOwner ??
        stagePathOwner ??
        worktreeOwner ??
        activeWriters[0]?.owner;
      return {
        ok: false,
        code: currentOwner ? "OWNERSHIP_CHANGED" : "CLAIM_NOT_FOUND",
        currentOwner,
        message: currentOwner
          ? `claim token is no longer active; current owner is "${currentOwner}". Uncommitted work was preserved.`
          : "no active scope claim matches the provided token. Uncommitted work was preserved.",
        assignedPaths: [],
        editedPaths,
        inScope: [],
        outOfScope: editedPaths,
        conflictingOwners: conflicts,
        preservedUncommittedWork: true,
      };
    }

    if (options.owner !== undefined && matchingClaim.owner !== options.owner) {
      return {
        ok: false,
        code: "OWNERSHIP_CHANGED",
        currentOwner: matchingClaim.owner,
        message: `claim is owned by "${matchingClaim.owner}", not "${options.owner}". Uncommitted work was preserved.`,
        assignedPaths:
          matchingClaim.role === "writer" && matchingClaim.scope.kind === "declared"
            ? matchingClaim.scope.paths
            : matchingClaim.role === "read-only"
              ? (matchingClaim.paths ?? [])
              : [],
        editedPaths,
        inScope: [],
        outOfScope: editedPaths,
        conflictingOwners: findConflictingActiveOwners(editedPaths, activeWriters, ctx.ignoreCase),
        preservedUncommittedWork: true,
        claim: matchingClaim,
      };
    }

    const runIdentityMismatch =
      options.expectedRunId !== undefined &&
      (options.requireIdentityBinding
        ? matchingClaim.runId !== options.expectedRunId
        : matchingClaim.runId !== undefined && matchingClaim.runId !== options.expectedRunId);
    const stageIdentityMismatch =
      options.expectedStageId !== undefined &&
      (options.requireIdentityBinding
        ? matchingClaim.stageId !== options.expectedStageId
        : matchingClaim.stageId !== undefined && matchingClaim.stageId !== options.expectedStageId);
    const attemptIdentityMismatch =
      options.expectedAttemptClaimId !== undefined &&
      (options.requireIdentityBinding
        ? matchingClaim.attemptClaimId !== options.expectedAttemptClaimId
        : matchingClaim.attemptClaimId !== undefined &&
          matchingClaim.attemptClaimId !== options.expectedAttemptClaimId);
    if (runIdentityMismatch || stageIdentityMismatch || attemptIdentityMismatch) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: `scope claim ${matchingClaim.id} does not match expected run/stage/attempt identity. Uncommitted work was preserved.`,
        assignedPaths:
          matchingClaim.role === "writer" && matchingClaim.scope.kind === "declared"
            ? matchingClaim.scope.paths
            : matchingClaim.role === "read-only"
              ? (matchingClaim.paths ?? [])
              : [],
        editedPaths,
        inScope: [],
        outOfScope: editedPaths,
        conflictingOwners: findConflictingActiveOwners(editedPaths, activeWriters, ctx.ignoreCase),
        preservedUncommittedWork: true,
        claim: matchingClaim,
      };
    }

    if (!isClaimActive(matchingClaim, postScanNowMs)) {
      const conflicts = findConflictingActiveOwners(editedPaths, activeWriters, ctx.ignoreCase);
      const currentOwner = conflicts[0]?.owner;
      return {
        ok: false,
        code: currentOwner ? "OWNERSHIP_CHANGED" : "CLAIM_EXPIRED",
        currentOwner,
        message: currentOwner
          ? `claim expired and ownership moved to "${currentOwner}". Uncommitted work was preserved.`
          : `claim ${matchingClaim.id} for "${matchingClaim.owner}" has expired. Uncommitted work was preserved.`,
        assignedPaths:
          matchingClaim.role === "writer" && matchingClaim.scope.kind === "declared"
            ? matchingClaim.scope.paths
            : matchingClaim.role === "read-only"
              ? (matchingClaim.paths ?? [])
              : [],
        editedPaths,
        inScope: [],
        outOfScope: editedPaths,
        conflictingOwners: conflicts,
        preservedUncommittedWork: true,
        claim: matchingClaim,
      };
    }

    if (
      options.expectedStageRole !== undefined &&
      matchingClaim.role !== options.expectedStageRole
    ) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        message: `scope claim role "${matchingClaim.role}" does not match stage role "${options.expectedStageRole}". Uncommitted work was preserved.`,
        assignedPaths:
          matchingClaim.role === "writer" && matchingClaim.scope.kind === "declared"
            ? matchingClaim.scope.paths
            : matchingClaim.role === "read-only"
              ? (matchingClaim.paths ?? [])
              : [],
        editedPaths,
        inScope: [],
        outOfScope: editedPaths,
        conflictingOwners: findConflictingActiveOwners(editedPaths, activeWriters, ctx.ignoreCase),
        preservedUncommittedWork: true,
        claim: matchingClaim,
      };
    }

    let stageDeclaredPaths: readonly string[] | undefined;
    if (options.expectedStagePaths && options.expectedStagePaths.length > 0) {
      const normStage = normalizeRepoPaths(options.expectedStagePaths, ctx);
      if (!normStage.ok) {
        return {
          ok: false,
          code: normStage.code,
          message: normStage.message,
          assignedPaths: [],
          editedPaths,
          inScope: [],
          outOfScope: editedPaths,
          conflictingOwners: findConflictingActiveOwners(
            editedPaths,
            activeWriters,
            ctx.ignoreCase,
          ),
          preservedUncommittedWork: true,
          claim: matchingClaim,
        };
      }
      stageDeclaredPaths = normStage.paths;
    }

    const baseVerdict = evaluateEditsAgainstScope({
      role: matchingClaim.role,
      assignedPaths:
        matchingClaim.role === "writer"
          ? matchingClaim.scope.kind === "declared"
            ? matchingClaim.scope.paths
            : null
          : (matchingClaim.paths ?? []),
      editedPaths,
      activeWriters,
      ignoreCase: ctx.ignoreCase,
      excludeClaimToken: matchingClaim.claimToken,
      claim: matchingClaim,
    });
    if (!baseVerdict.ok) return baseVerdict;
    if (stageDeclaredPaths && matchingClaim.role === "writer" && editedPaths.length > 0) {
      const outsideStage = editedPaths.filter(
        (editedPath) => !isPathCovered(editedPath, stageDeclaredPaths, ctx.ignoreCase),
      );
      if (outsideStage.length > 0) {
        return {
          ok: false,
          code: "SCOPE_DISAGREEMENT",
          message: `edits outside stage declared paths (${stageDeclaredPaths.join(", ")}): ${outsideStage.join(", ")}. Uncommitted work was preserved.`,
          assignedPaths: stageDeclaredPaths,
          editedPaths,
          inScope: editedPaths.filter((p) => !outsideStage.includes(p)),
          outOfScope: outsideStage,
          conflictingOwners: [],
          preservedUncommittedWork: true,
          claim: matchingClaim,
        };
      }
    }
    return baseVerdict;
  }

  // Mode 2: Direct standalone reconciliation against explicit role + paths.
  const roleParsed = BlueprintStageRole.safeParse(options.role ?? "writer");
  if (!roleParsed.success) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: `invalid role "${String(options.role)}" (expected "writer" or "read-only")`,
      assignedPaths: [],
      editedPaths,
      inScope: [],
      outOfScope: editedPaths,
      conflictingOwners: [],
      preservedUncommittedWork: true,
    };
  }
  const role = roleParsed.data;

  let assignedPaths: readonly string[] | null = null;
  if (options.paths && options.paths.length > 0) {
    const normalized = normalizeRepoPaths(options.paths, ctx);
    if (!normalized.ok) {
      return {
        ok: false,
        code: normalized.code,
        message: normalized.message,
        assignedPaths: [],
        editedPaths,
        inScope: [],
        outOfScope: editedPaths,
        conflictingOwners: [],
        preservedUncommittedWork: true,
      };
    }
    assignedPaths = normalized.paths;
  } else if (role === "read-only") {
    assignedPaths = [];
  }

  return evaluateEditsAgainstScope({
    role,
    assignedPaths,
    editedPaths,
    activeWriters,
    ignoreCase: ctx.ignoreCase,
  });
}

function evaluateEditsAgainstScope(params: {
  readonly role: BlueprintStageRole;
  readonly assignedPaths: readonly string[] | null;
  readonly editedPaths: readonly string[];
  readonly activeWriters: readonly Extract<ScopeClaim, { role: "writer" }>[];
  readonly ignoreCase: boolean;
  readonly excludeClaimToken?: string;
  readonly claim?: ScopeClaim;
}): ReconcileResult {
  const { role, assignedPaths, editedPaths, activeWriters, ignoreCase, excludeClaimToken, claim } =
    params;
  const conflictingOwners = findConflictingActiveOwners(
    editedPaths,
    activeWriters,
    ignoreCase,
    excludeClaimToken,
  );

  if (role === "read-only") {
    if (editedPaths.length === 0) {
      return {
        ok: true,
        role,
        assignedPaths: assignedPaths ?? [],
        editedPaths: [],
        inScope: [],
        outOfScope: [],
        conflictingOwners: [],
        preservedUncommittedWork: true,
        ...(claim ? { claim } : {}),
      };
    }
    return {
      ok: false,
      code: "READ_ONLY_VIOLATION",
      message: `read-only worker has uncommitted/edited files: ${editedPaths.join(", ")}. Uncommitted work was preserved.`,
      assignedPaths: assignedPaths ?? [],
      editedPaths,
      inScope: [],
      outOfScope: editedPaths,
      conflictingOwners,
      preservedUncommittedWork: true,
      ...(claim ? { claim } : {}),
    };
  }

  if (assignedPaths === null) {
    if (editedPaths.length === 0) {
      return {
        ok: true,
        role,
        assignedPaths: [],
        editedPaths: [],
        inScope: [],
        outOfScope: [],
        conflictingOwners: [],
        preservedUncommittedWork: true,
        ...(claim ? { claim } : {}),
      };
    }
    return {
      ok: false,
      code: "MISSING_SCOPE",
      currentOwner: conflictingOwners[0]?.owner,
      message: `cannot reconcile edits without declared scope paths (${editedPaths.join(", ")}). Uncommitted work was preserved.`,
      assignedPaths: [],
      editedPaths,
      inScope: [],
      outOfScope: editedPaths,
      conflictingOwners,
      preservedUncommittedWork: true,
      ...(claim ? { claim } : {}),
    };
  }

  const inScope: string[] = [];
  const outOfScope: string[] = [];
  for (const editedPath of editedPaths) {
    if (isPathCovered(editedPath, assignedPaths, ignoreCase)) {
      inScope.push(editedPath);
    } else {
      outOfScope.push(editedPath);
    }
  }

  if (outOfScope.length > 0 || conflictingOwners.length > 0) {
    const reasons: string[] = [];
    if (outOfScope.length > 0) {
      reasons.push(`edits outside assigned paths: ${outOfScope.join(", ")}`);
    }
    if (conflictingOwners.length > 0) {
      reasons.push(
        `conflicts with active owner(s): ${conflictingOwners.map((c) => `${c.owner} (${c.paths.join(", ")})`).join("; ")}`,
      );
    }
    return {
      ok: false,
      code: "SCOPE_DISAGREEMENT",
      currentOwner: conflictingOwners[0]?.owner,
      message: `${reasons.join("; ")}. Uncommitted work was preserved.`,
      assignedPaths,
      editedPaths,
      inScope,
      outOfScope,
      conflictingOwners,
      preservedUncommittedWork: true,
      ...(claim ? { claim } : {}),
    };
  }

  return {
    ok: true,
    role,
    assignedPaths,
    editedPaths,
    inScope,
    outOfScope: [],
    conflictingOwners: [],
    preservedUncommittedWork: true,
    ...(claim ? { claim } : {}),
  };
}

/**
 * Scope-aware mission sizing.
 * Preserves the exact 8-field v1 JSON shape whenever no stage is blocked by
 * scope conflicts or missing writer scopes, and degrades cleanly offline.
 */
export async function sizeBlueprintMission(options: {
  readonly blueprint: Blueprint;
  readonly state: BlueprintRunState;
  readonly next: NextAction;
  readonly slots: number;
  readonly repoRoot: string;
  readonly storePath?: string;
  readonly nowMs?: number;
}): Promise<MissionSummary> {
  const { blueprint, state, next, slots, repoRoot, storePath, nowMs } = options;
  const readyIds = new Set(next.kind === "run_stage" ? next.stageIds : []);
  const stages = blueprint.stages.filter((stage) => readyIds.has(stage.id));

  const phase = (): MissionSummary["phase"] => {
    switch (next.kind) {
      case "run_stage":
        if (stages.some((stage) => stage.kind === "approve")) return "approval";
        return slots === 0 ? "capacity" : "ready";
      case "await_approval":
        return "approval";
      case "retry_stage":
        return "retry";
      case "in_progress":
        return "running";
      case "blocked":
      case "completed":
        return next.kind;
    }
  };

  const current = phase();
  const ready = current === "approval" ? 0 : stages.length;
  const completed = blueprint.stages.filter((stage) => {
    const entry = state.stages[stage.id];
    return entry && isStageSatisfied(stage, entry);
  }).length;
  const running = Object.values(state.stages).filter((stage) => stage.status === "running").length;

  const base = {
    version: 1 as const,
    phase: current,
    total: blueprint.stages.length,
    completed,
    running,
    ready,
    slots,
  };

  if (next.kind !== "run_stage" || current === "approval") {
    return { ...base, recommended: 0 };
  }

  const ctx = await resolveRepoContext(repoRoot);
  const activeClaims = await inspectScopeStoreRaw({ repoRoot, storePath, nowMs });
  const activeWriters = activeClaims.filter(
    (claim): claim is Extract<ScopeClaim, { role: "writer" }> => claim.role === "writer",
  );

  // Planning and landing each need one owner, even on a wide frontier.
  const serial = stages.some((stage) => stage.kind === "plan" || stage.kind === "land");
  const admittedWriters: {
    readonly owner: string;
    readonly scope: WriterScopeClaimSpec;
  }[] = [];
  let admittedCount = 0;
  const blocked: MissionBlockedStage[] = [];

  for (const stage of stages) {
    const role = effectiveStageRole(stage);
    if (role === "read-only") {
      admittedCount += 1;
      continue;
    }

    const declaredRaw = "paths" in stage ? stage.paths : undefined;
    let incomingScope: WriterScopeClaimSpec;
    if (declaredRaw && declaredRaw.length > 0) {
      const normalized = normalizeRepoPaths(declaredRaw, ctx);
      if (!normalized.ok) {
        blocked.push({
          stageId: stage.id,
          reason: "invalid_scope",
          owner: stage.id,
          paths: [...declaredRaw],
        });
        continue;
      }
      incomingScope = { kind: "declared", paths: [...normalized.paths] };
    } else {
      incomingScope = { kind: "undeclared" };
    }

    const activeConflict = checkWriterConflicts(incomingScope, activeWriters, ctx.ignoreCase);
    if (activeConflict) {
      blocked.push({
        stageId: stage.id,
        reason: activeConflict.reason,
        owner: activeConflict.currentOwner,
        ...(activeConflict.overlappingPaths.length > 0
          ? { paths: [...activeConflict.overlappingPaths] }
          : {}),
      });
      continue;
    }

    let frontierConflict: MissionBlockedStage | null = null;
    if (incomingScope.kind === "undeclared") {
      const prior = admittedWriters[0];
      if (prior) {
        frontierConflict = {
          stageId: stage.id,
          reason: "missing_scope",
          owner: prior.owner,
        };
      }
    } else {
      for (const prior of admittedWriters) {
        if (prior.scope.kind === "undeclared") {
          frontierConflict = {
            stageId: stage.id,
            reason: "scope_conflict",
            owner: prior.owner,
            paths: ["."],
          };
          break;
        }
        const overlaps = findPathOverlaps(incomingScope.paths, prior.scope.paths, ctx.ignoreCase);
        if (overlaps.length > 0) {
          frontierConflict = {
            stageId: stage.id,
            reason: "scope_conflict",
            owner: prior.owner,
            paths: overlaps,
          };
          break;
        }
      }
    }

    if (frontierConflict) {
      blocked.push(frontierConflict);
      continue;
    }

    admittedWriters.push({ owner: stage.id, scope: incomingScope });
    admittedCount += 1;
  }

  const boundedAdmitted = serial ? Math.min(admittedCount, 1) : admittedCount;
  const recommended = Math.min(boundedAdmitted, slots);

  if (blocked.length === 0) {
    return { ...base, recommended };
  }
  const effectivePhase =
    current === "ready" && boundedAdmitted === 0 ? ("blocked" as const) : current;
  return { ...base, phase: effectivePhase, recommended, blocked };
}
