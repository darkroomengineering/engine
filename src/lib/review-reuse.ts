// Cross-worktree reuse for independent reviews.
//
// Reuse is off unless the repository opts in from its own local Git config:
// `git config darkroom.reviewReuse public` states that its review findings are
// not private and may be stored on this machine. Any other value, or none,
// means no stored result is read or written and every review runs on its own;
// declining also deletes the repository's stored results. A clone never
// carries local config, so a repository cannot opt itself in.
//
// In an approved repository, two worktrees can ask for the same read-only
// review. A review is identified by every input that can change its findings:
// a digest of the exact bytes Git wrote for the patch, the prompt sent to the
// provider, HEAD and the resolved base, the shared Git directory, the author
// and exclusions, the ordered reviewer chain with each reviewer's model, and a
// digest of the routing code. The digests stay in memory. One process claims
// the key and calls the provider; an identical concurrent request waits for
// that result instead of paying again.
//
// Only a complete successful result whose output passes the review secret
// screen is stored: its findings and attribution. The prompt and patch are not
// stored, though findings can quote them. A stored result is served while it
// is fresh, while the opt-in holds, and only after the caller confirms its
// reviewer is still eligible. A failed, interrupted or killed claimant leaves
// no result, so the next request runs its own review.

import { readFileSync, rmSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ReviewScope } from "./codex.ts";
import { runGit } from "./git.ts";
import { withStateLock, withStateLockSync } from "./hook-runtime.ts";
import { atomicWriteJson } from "./json-io.ts";
import { claudePath, mapConcurrent, sha256 } from "./platform.ts";
import { PRIVATE_KEY_HEADER, redactReviewText } from "./redact.ts";
import { appendRun } from "./run-ledger.ts";
import { z } from "./schema.ts";

export const FAMILIES = ["claude", "codex", "gemini"] as const;
export type Family = (typeof FAMILIES)[number];

/** How long a stored review stays reusable. */
export const REUSE_TTL_MS = 30 * 60_000;
const POLL_MS = 200;
const LOCK_NAME = "independent-review-reuse";
const KEY_RE = /^[0-9a-f]{64}$/;
const HEX_COMMIT_RE = /^[0-9a-f]{40,64}$/;
const STORE_SCAN_CONCURRENCY = 32;
// Libraries that build the prompt, run the provider, or read and redact its
// reply. A change to any of them invalidates stored reviews.
const ROUTING_LIBS = ["claude-bridge.ts", "codex.ts", "process-tree.ts", "redact.ts"];
/** The repo-local Git config key, and the one value that opts in. */
export const REUSE_CONFIG_KEY = "darkroom.reviewReuse";
const REUSE_APPROVED = "public";

const EntrySchema = z.strictObject({
  version: z.literal(2),
  key: z.string().regex(KEY_RE),
  repository: z.string().regex(KEY_RE),
  provider: z.enum(FAMILIES),
  model: z.string().optional(),
  output: z.string().min(1),
  createdAt: z.iso.datetime(),
});
export type ReviewEntry = z.infer<typeof EntrySchema>;

const ClaimSchema = z.strictObject({
  pid: z.number().int().positive(),
  token: z.string().min(1),
  startedAt: z.number(),
});
type Claim = z.infer<typeof ClaimSchema>;

export interface ReviewIdentity {
  repository: string;
  head: string;
  base?: { ref: string; commit: string; mergeBase: string };
  scope: ReviewScope["kind"];
  author: Family;
  excluded: Family[];
  reviewers: { family: Family; model: string }[];
  /** The prompt sent to the provider, after redaction. */
  prompt: string;
  /** Digest of the exact patch bytes Git wrote, before decoding or redaction. */
  snapshot: string;
  policy: string;
}

export interface ReviewResult {
  provider: Family;
  model?: string;
  output: string;
}

export type Acquired =
  | { kind: "reused"; entry: ReviewEntry }
  | { kind: "claimed"; settle: (result: ReviewResult | null) => Promise<void> };

const storeDir = () => claudePath("state", "independent-review");
const entryPath = (key: string) => join(storeDir(), `${key}.json`);
const claimPath = (key: string) => join(storeDir(), `${key}.claim`);

/** The Git facts that bound a review: the directory every worktree shares,
 *  HEAD, and for a base scope the resolved base and merge base. */
export async function repositoryState(
  scope: ReviewScope,
): Promise<Pick<ReviewIdentity, "repository" | "head" | "base">> {
  const git = (...args: string[]) => runGit(args, { throwOnFailure: true });
  const resolveCommonAndHead = async (): Promise<{ repository: string; head: string }> => {
    try {
      const combined = await git(
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "HEAD^{commit}",
      );
      const splitAt = combined.lastIndexOf("\n");
      if (splitAt > 0) {
        const common = combined.slice(0, splitAt);
        const head = combined.slice(splitAt + 1);
        if (HEX_COMMIT_RE.test(head)) {
          return { repository: await realpath(common), head };
        }
      }
    } catch {
      // Fall back when HEAD is unborn or not a commit (or outside a Git repo).
    }
    const common = await git("rev-parse", "--path-format=absolute", "--git-common-dir");
    const [repository, headOut] = await Promise.all([
      realpath(common),
      runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
    ]);
    return { repository, head: headOut || "unborn" };
  };

  if (scope.kind !== "base") {
    return resolveCommonAndHead();
  }

  const [{ repository, head }, commit, mergeBase] = await Promise.all([
    resolveCommonAndHead(),
    git("rev-parse", "--verify", "--end-of-options", `${scope.branch}^{commit}`),
    git("merge-base", scope.branch, "HEAD"),
  ]);
  return { repository, head, base: { ref: scope.branch, commit, mergeBase } };
}

/** Digest of the code that routes and frames a review, so a policy change
 *  never serves a result produced under the old policy. */
export async function policyDigest(sources: string[]): Promise<string> {
  const files = await Promise.all(
    [import.meta.path, ...ROUTING_LIBS.map((lib) => join(import.meta.dir, lib)), ...sources].map(
      (path) => readFile(path, "utf8"),
    ),
  );
  return sha256(files.join("\0"));
}

export function reviewKey(identity: ReviewIdentity): string {
  return sha256(
    JSON.stringify({
      version: 2,
      optIn: REUSE_APPROVED,
      ...identity,
      prompt: sha256(identity.prompt),
    }),
  );
}

/** Whether this repository's own local config opts in. Global, system,
 *  command-line and included config never count, so neither a tracked file nor
 *  the environment can opt a repository in. */
export async function reuseApproved(): Promise<boolean> {
  const value = await runGit(["config", "--local", "--no-includes", "--get", REUSE_CONFIG_KEY]);
  return value === REUSE_APPROVED;
}

/** Output may be stored only when the review secret screen leaves it as is. */
export function storable(output: string): boolean {
  return !PRIVATE_KEY_HEADER.test(output) && redactReviewText(output) === output;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readParsed<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
  try {
    const parsed = schema.safeParse(JSON.parse(await readFile(path, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function isFresh(entry: ReviewEntry, now: number): boolean {
  const age = now - Date.parse(entry.createdAt);
  return age >= 0 && age < REUSE_TTL_MS;
}

async function readFreshEntry(key: string): Promise<ReviewEntry | null> {
  const entry = await readParsed(entryPath(key), EntrySchema);
  return entry && entry.key === key && isFresh(entry, Date.now()) ? entry : null;
}

async function pruneExpired(): Promise<void> {
  const now = Date.now();
  const dir = storeDir();
  const jsonFiles = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".json"));
  await mapConcurrent(jsonFiles, STORE_SCAN_CONCURRENCY, async (name) => {
    const path = join(dir, name);
    const entry = await readParsed(path, EntrySchema);
    if (!entry || !isFresh(entry, now)) await rm(path, { force: true });
  });
}

/** Delete a declined repository's stored results, and any entry this version
 *  cannot read. Leaves the store untouched when it does not exist: a claimant
 *  creates it before claiming, so none can be publishing. Otherwise the scan
 *  runs under the lock, after any publish already in progress. */
async function forgetRepository(repository: string): Promise<void> {
  const dir = storeDir();
  if (!(await readdir(dir).catch(() => null))) return;
  await withStateLock(LOCK_NAME, async () => {
    const jsonFiles = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".json"));
    await mapConcurrent(jsonFiles, STORE_SCAN_CONCURRENCY, async (name) => {
      const path = join(dir, name);
      const entry = await readParsed(path, EntrySchema);
      if (!entry || entry.repository === repository) await rm(path, { force: true });
    });
  });
}

function releaseClaimSync(key: string, token: string): void {
  try {
    const claim = ClaimSchema.safeParse(JSON.parse(readFileSync(claimPath(key), "utf8")));
    if (claim.success && claim.data.token === token) rmSync(claimPath(key), { force: true });
  } catch {
    // Nothing to release.
  }
}

type Step = { kind: "candidate"; entry: ReviewEntry } | { kind: "wait" } | { kind: "claimed" };

/**
 * Serve a fresh eligible result, wait for an identical review in flight, or
 * claim the key. A claimant must call `settle` exactly once: with the result on
 * success, or null on failure. `fresh` skips reuse and coalescing but still
 * stores the new result. A claim older than `claimTtlMs`, or whose process has
 * exited, no longer blocks anyone.
 */
export async function acquireReview(
  key: string,
  repository: string,
  options: { fresh: boolean; claimTtlMs: number; usable: (entry: ReviewEntry) => Promise<boolean> },
): Promise<Acquired> {
  if (!KEY_RE.test(key)) throw new Error("Invalid review key.");
  await mkdir(storeDir(), { recursive: true, mode: 0o700 });
  const token = crypto.randomUUID();
  // Set when the claim is written, so time spent waiting never counts against it.
  let startedAt = Date.now();
  // Only the entry this request found unusable is skipped; a newer one is
  // checked again when it appears.
  let rejected: string | undefined;

  for (;;) {
    const step = await withStateLock<Step>(LOCK_NAME, async () => {
      const entry = options.fresh ? null : await readFreshEntry(key);
      if (entry && entry.createdAt !== rejected) return { kind: "candidate", entry };
      if (options.fresh) {
        startedAt = Date.now();
        return { kind: "claimed" };
      }
      const claim = await readParsed(claimPath(key), ClaimSchema);
      if (claim && isAlive(claim.pid) && Date.now() - claim.startedAt < options.claimTtlMs) {
        return { kind: "wait" };
      }
      startedAt = Date.now();
      const record: Claim = { pid: process.pid, token, startedAt };
      await atomicWriteJson(claimPath(key), record, 0o600);
      return { kind: "claimed" };
    });

    if (step.kind === "wait") {
      await Bun.sleep(POLL_MS);
      continue;
    }
    if (step.kind === "candidate") {
      if (await options.usable(step.entry)) return { kind: "reused", entry: step.entry };
      rejected = step.entry.createdAt;
      continue;
    }
    const claim = { key, repository, token, startedAt, fresh: options.fresh };
    return { kind: "claimed", settle: claimSettler(claim) };
  }
}

/** Whether a finished review may publish. `--fresh` always replaces the stored
 *  result. Any other claimant publishes only while it still holds its claim and
 *  no result newer than its start exists, so a claimant that outlived its claim,
 *  or one overtaken by `--fresh`, never overwrites a newer review. */
async function mayPublish(key: string, token: string, startedAt: number, fresh: boolean) {
  if (fresh) return true;
  const claim = await readParsed(claimPath(key), ClaimSchema);
  if (claim?.token !== token) return false;
  const current = await readFreshEntry(key);
  return !current || Date.parse(current.createdAt) < startedAt;
}

interface Claimed {
  key: string;
  repository: string;
  token: string;
  startedAt: number;
  fresh: boolean;
}

/** Store a finished result only if it may be published, passes the secret
 *  screen, and the repository still opts in at this moment. */
async function publish(claim: Claimed, result: ReviewResult): Promise<void> {
  const { key, repository, token, startedAt, fresh } = claim;
  if (!(await mayPublish(key, token, startedAt, fresh))) return;
  if (!storable(result.output)) {
    console.error("The review output matched a secret pattern, so it was not stored for reuse.");
    return;
  }
  if (!(await reuseApproved())) return;
  const entry: ReviewEntry = {
    version: 2,
    key,
    repository,
    provider: result.provider,
    ...(result.model ? { model: result.model } : {}),
    output: result.output,
    createdAt: new Date().toISOString(),
  };
  await atomicWriteJson(entryPath(key), entry, 0o600);
  await pruneExpired();
}

function claimSettler(claim: Claimed) {
  const { key, token, fresh } = claim;
  // An interrupted claimant releases its claim so a waiting request runs its
  // own review instead of waiting out the claim lifetime.
  const onSignal = (signal: NodeJS.Signals) => {
    // Under the lock, so the release never races a waiter taking over.
    if (!fresh) {
      try {
        withStateLockSync(LOCK_NAME, () => releaseClaimSync(key, token));
      } catch {
        // The claim then expires with this process.
      }
    }
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  if (!fresh) {
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  }
  let settled = false;
  return async (result: ReviewResult | null) => {
    if (settled) return;
    settled = true;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await withStateLock(LOCK_NAME, async () => {
      try {
        if (result) await publish(claim, result);
      } finally {
        if (!fresh) releaseClaimSync(key, token);
      }
    });
  };
}

export interface ReuseRequest {
  scope: ReviewScope;
  fresh: boolean;
  author: Family;
  excluded: Family[];
  reviewers: { family: Family; model: string }[];
  /** The prompt sent to the provider. */
  prompt: string;
  /** In-memory digest of the exact patch bytes, before decoding or redaction. */
  snapshotDigest: string;
  /** Source files whose code shapes the review, hashed into the key. */
  policySources: string[];
  claimTtlMs: number;
  eligible: (provider: Family) => Promise<boolean>;
  run: () => Promise<ReviewResult | null>;
}

type Plan = { kind: "direct" } | { kind: "keyed"; key: string; acquired: Acquired };

/** Decide how to run: directly when the repository does not opt in, else by
 *  key, reusing, waiting or claiming. */
async function planReview(request: ReuseRequest): Promise<Plan> {
  const state = await repositoryState(request.scope);
  const repository = sha256(state.repository);
  if (!(await reuseApproved())) {
    await forgetRepository(repository);
    return { kind: "direct" };
  }
  const { reviewers } = request;
  const key = reviewKey({
    ...state,
    scope: request.scope.kind,
    author: request.author,
    excluded: request.excluded,
    reviewers,
    prompt: request.prompt,
    snapshot: request.snapshotDigest,
    policy: await policyDigest(request.policySources),
  });
  const acquired = await acquireReview(key, repository, {
    fresh: request.fresh,
    claimTtlMs: request.claimTtlMs,
    // Reviewer independence, access and the opt-in are checked again at the
    // moment of reuse; the key alone does not prove the result may be served.
    // The opt-in comes last, closest to serving the result.
    usable: async (entry) =>
      entry.repository === repository &&
      entry.provider !== request.author &&
      !request.excluded.includes(entry.provider) &&
      reviewers.some((r) => r.family === entry.provider && r.model === entry.model) &&
      (await request.eligible(entry.provider)) &&
      (await reuseApproved()),
  });
  return { kind: "keyed", key, acquired };
}

/** Run a review once per identical request across worktrees of an opted-in
 *  repository: serve a fresh stored result, wait for one in flight, or run it
 *  and store it. Otherwise run it directly. `reused` is set when no provider
 *  was called. */
export async function reviewOnce(
  request: ReuseRequest,
): Promise<{ result: ReviewResult | null; reused?: ReviewEntry }> {
  let plan: Plan;
  // Reuse only saves a call; a store that cannot be read or written must never
  // block a review or drop its result.
  try {
    plan = await planReview(request);
  } catch (error) {
    console.error(
      `Review reuse is unavailable (${errorText(error)}); running the review directly.`,
    );
    plan = { kind: "direct" };
  }
  if (plan.kind === "direct") return { result: await runAndRecord(request, undefined) };
  const { acquired } = plan;
  if (acquired.kind === "reused") {
    const { provider, model, output } = acquired.entry;
    return { result: { provider, ...(model ? { model } : {}), output }, reused: acquired.entry };
  }
  let result: ReviewResult | null = null;
  try {
    result = await runAndRecord(request, plan.key);
  } finally {
    await acquired.settle(result).catch((error: unknown) => {
      console.error(`The review result could not be stored for reuse (${errorText(error)}).`);
    });
  }
  return { result };
}

/** Run the review and, when the caller names a Run Ledger run, record one
 *  usage event for the completed review: the provider that answered, and the
 *  wall-clock time of the whole provider chain, failed fallbacks included.
 *  Providers report no token usage here, and a chain where every provider
 *  fails records nothing. A reused review makes no call and records nothing,
 *  so one review is never charged twice. */
async function runAndRecord(
  request: ReuseRequest,
  key: string | undefined,
): Promise<ReviewResult | null> {
  const started = Date.now();
  const result = await request.run();
  const runId = process.env.ENGINE_RUN_LEDGER_RUN_ID?.trim();
  if (!result || !runId) return result;
  // Unique per completed review: a --fresh rerun, even in the same millisecond,
  // counts again.
  const attemptId = `review:${key ?? "unkeyed"}:${crypto.randomUUID()}`;
  const usage = {
    wallClockMs: Date.now() - started,
    models: [{ provider: result.provider, model: result.model ?? "default" }],
  };
  await appendRun(runId, { usage }, undefined, { attemptId, type: "review-usage" }).catch(
    (error: unknown) => {
      console.error(
        `The review usage could not be recorded in the Run Ledger (${errorText(error)}).`,
      );
    },
  );
  return result;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The CLI answer. A reused review keeps its original provider and model and
 *  says it is the same review, so it never counts as a second reviewer. */
export function formatReport(result: ReviewResult, reused?: ReviewEntry): string {
  const model = result.model ? `\nModel: ${result.model}` : "";
  const origin = reused
    ? `\nReused: review ${reused.key.slice(0, 12)} from ${reused.createdAt}. ` +
      "No provider was called; pass --fresh for a new review."
    : "";
  return `Provider: ${result.provider}${model}${origin}\n\n${result.output}`;
}
