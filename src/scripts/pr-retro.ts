#!/usr/bin/env bun
// `/retro prs` helper: the counting half of the PR friction retro
// (skills/retro/references/prs.md). `collect` pulls merged PRs, review data
// and PR-less commits into a JSON bundle and marks the deterministic facts
// (bot, dependency bump, fix:, revert). Classification is model judgment and
// happens outside this script; `tally` reads the classified items back and does
// every count, percentage and line sum, so the report never carries a number
// a model estimated. Read-only on the target repo: gh reads, and git reads
// against a checkout or a blobless clone under ~/.claude/tmp.

import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const USAGE = `Usage:
  pr-retro collect [--repo owner/name] [--limit N | --since YYYY-MM-DD [--until YYYY-MM-DD]] [--path checkout] [--out dir]
  pr-retro tally --out dir [--no-save]`;

export const LOCKFILE =
  /(^|\/)(bun\.lockb?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|Gemfile\.lock|poetry\.lock|composer\.lock)$/;
const DEP_FILE = /(^|\/)(package\.json|\.npmrc|\.nvmrc|\.node-version)$/;
const BOT = /\[bot\]$|^app\/|^(dependabot|renovate|github-actions)$/i;
const COPILOT = /copilot/i;
const BODY_LIMIT = 6000;
const GITHUB_REST_API = "https://api.github.com";
const GITHUB_GRAPHQL_API = "https://api.github.com/graphql";
const HTTP_TIMEOUT_MS = 30_000;
const TOKEN_TIMEOUT_MS = 15_000;
const SUBPROCESS_TIMEOUT_MS = 60_000;
const CLONE_TIMEOUT_MS = 180_000;
export const GRAPHQL_BATCH_SIZE = 30;
const GRAPHQL_PAGE_SIZE = 100;
const REST_PAGE_SIZE = 100;
const MAX_REST_PAGES = 100;

export interface FileStat {
  path: string;
  additions: number;
  deletions: number;
}

export type Corrective = "fix" | "revert" | "candidate" | "no";
export type Skip = "bot" | "dep-bump" | null;

export interface ReviewFinding {
  author: string;
  path: string | null;
  body: string;
}

export interface PrRecord {
  number: number;
  title: string;
  author: string;
  mergedAt: string;
  labels: string[];
  additions: number;
  deletions: number;
  lines: number;
  files: FileStat[];
  type: string | null;
  corrective: Corrective;
  skip: Skip;
  body: string;
  bodyTruncated: boolean;
  reviews: {
    count: number;
    copilot: boolean;
    findings: ReviewFinding[];
    suppressed: number;
  } | null;
}

export interface CommitRecord {
  sha: string;
  subject: string;
  date: string;
  lines: number;
  files: string[];
  corrective: Corrective;
  skip: Skip;
}

/** Changed lines with generated lockfiles left out; they swamp a bump's real cost. */
export function linesWithoutLockfiles(files: FileStat[]): number {
  return files
    .filter((f) => !LOCKFILE.test(f.path))
    .reduce((n, f) => n + f.additions + f.deletions, 0);
}

export function conventionalType(title: string): string | null {
  const m = /^([a-z]+)(\([^)]*\))?!?:/i.exec(title.trim());
  return m?.[1] ? m[1].toLowerCase() : null;
}

export function isRevert(title: string): boolean {
  return /^revert\b|^revert(\([^)]*\))?:/i.test(title.trim());
}

/** A bump that touches only manifests and lockfiles, whoever opened it. */
export function isDependencyBump(title: string, files: FileStat[]): boolean {
  if (files.length === 0) return false;
  const onlyDeps = files.every((f) => LOCKFILE.test(f.path) || DEP_FILE.test(f.path));
  return onlyDeps && /\b(deps?|bump|upgrade|update)\b/i.test(title);
}

export function skipReason(author: string, title: string, files: FileStat[]): Skip {
  if (BOT.test(author)) return "bot";
  if (isDependencyBump(title, files)) return "dep-bump";
  return null;
}

export function correctiveKind(title: string): Corrective {
  if (isRevert(title)) return "revert";
  const type = conventionalType(title);
  if (type === "fix" || type === "hotfix") return "fix";
  if (type === "feat") return "no";
  // chore/refactor/test/style/perf/ci/build/docs and unprefixed titles may repair
  // earlier work; the classifier decides, and the table says it was judgment.
  return "candidate";
}

// --- gh / git / GitHub API --------------------------------------------------

export async function sh(
  cmd: string[],
  cwd?: string,
  timeoutMs = SUBPROCESS_TIMEOUT_MS,
): Promise<string> {
  const proc = Bun.spawn(cmd, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    if (proc.killed && proc.signalCode === "SIGKILL") {
      throw new Error(`${cmd.slice(0, 3).join(" ")} timed out after ${timeoutMs}ms`);
    }
    throw new Error(`${cmd.slice(0, 3).join(" ")} failed: ${err.trim()}`);
  }
  return out;
}

async function currentRepo(): Promise<string> {
  return (
    await sh(["gh", "repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"])
  ).trim();
}

export interface CheckoutResult {
  path: string;
  fetched: boolean;
}

export async function checkoutFor(
  repo: string,
  path: string | undefined,
  scratch: string,
  detectedRepo?: string,
): Promise<CheckoutResult> {
  if (path) return { path, fetched: false };
  if (detectedRepo) {
    if (detectedRepo.toLowerCase() === repo.toLowerCase()) {
      return { path: process.cwd(), fetched: false };
    }
  } else {
    try {
      const here = await currentRepo();
      if (here.toLowerCase() === repo.toLowerCase()) {
        return { path: process.cwd(), fetched: false };
      }
    } catch {}
  }
  const clone = join(scratch, "clone");
  if (existsSync(join(clone, ".git"))) {
    await sh(["git", "-C", clone, "fetch", "--quiet", "origin"]);
  } else {
    await sh(
      [
        "git",
        "clone",
        "--quiet",
        "--filter=blob:none",
        "--no-checkout",
        `https://github.com/${repo}.git`,
        clone,
      ],
      undefined,
      CLONE_TIMEOUT_MS,
    );
  }
  return { path: clone, fetched: true };
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i] as T);
      }
    }),
  );
  return out;
}

export interface RawReview {
  user?: { login?: string } | null;
  body?: string | null;
}
export interface RawComment {
  user?: { login?: string } | null;
  body?: string | null;
  path?: string | null;
  in_reply_to_id?: number | null;
}

export interface GraphqlActor {
  __typename?: string | null;
  login?: string | null;
}

export interface GraphqlReviewNode {
  author?: GraphqlActor | null;
  body?: string | null;
}

export interface GraphqlThreadCommentNode {
  author?: GraphqlActor | null;
  body?: string | null;
  path?: string | null;
}

export interface GraphqlReviewThreadNode {
  path?: string | null;
  comments?: {
    nodes?: (GraphqlThreadCommentNode | null)[] | null;
  } | null;
}

export interface GraphqlPrNode {
  reviews?: {
    pageInfo?: { hasNextPage?: boolean } | null;
    nodes?: (GraphqlReviewNode | null)[] | null;
  } | null;
  reviewThreads?: {
    pageInfo?: { hasNextPage?: boolean } | null;
    nodes?: (GraphqlReviewThreadNode | null)[] | null;
  } | null;
}

export function resolveGithubEndpoints(env: NodeJS.ProcessEnv = process.env): {
  host: string;
  restBase: string;
  graphqlUrl: string;
} {
  const rawHost = env.GH_HOST?.trim() ?? "";
  const host = rawHost.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (!host || host.toLowerCase() === "github.com") {
    return { host: "github.com", restBase: GITHUB_REST_API, graphqlUrl: GITHUB_GRAPHQL_API };
  }
  return {
    host,
    restBase: `https://${host}/api/v3`,
    graphqlUrl: `https://${host}/api/graphql`,
  };
}

export interface ResolveTokenOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  hasGh?: () => boolean;
  runGhAuthToken?: (host: string, timeoutMs: number) => Promise<string | null>;
}

async function runGhAuthTokenDefault(host: string, timeoutMs: number): Promise<string | null> {
  const cmd =
    host === "github.com" ? ["gh", "auth", "token"] : ["gh", "auth", "token", "--hostname", host];
  try {
    const token = (await sh(cmd, undefined, timeoutMs)).trim();
    return token || null;
  } catch {
    return null;
  }
}

export async function resolveGithubToken(
  options: ResolveTokenOptions = {},
): Promise<string | null> {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? TOKEN_TIMEOUT_MS;
  const { host } = resolveGithubEndpoints(env);
  const envToken = (
    host === "github.com"
      ? (env.GH_TOKEN ?? env.GITHUB_TOKEN ?? "")
      : (env.GH_ENTERPRISE_TOKEN ?? env.GITHUB_ENTERPRISE_TOKEN ?? "")
  ).trim();
  if (envToken) return envToken;
  const hasGh = options.hasGh ?? (() => Boolean(Bun.which("gh")));
  if (!hasGh()) return null;
  const runToken = options.runGhAuthToken ?? runGhAuthTokenDefault;
  return runToken(host, timeoutMs);
}

function countSuppressed(bodies: Iterable<string | null | undefined>): number {
  let suppressed = 0;
  for (const body of bodies) {
    const m = /comments? suppressed[^\d]*(\d+)|(\d+)\s+comments? suppressed/i.exec(body ?? "");
    if (m) suppressed += Number(m[1] ?? m[2]);
  }
  return suppressed;
}

function normalizeGraphqlLogin(actor: GraphqlActor | null | undefined): string | undefined {
  const login = actor?.login;
  if (!login) return undefined;
  if (actor?.__typename === "Bot" && !login.endsWith("[bot]")) {
    return `${login}[bot]`;
  }
  return login;
}

export function summarizeRestReviews(
  reviews: RawReview[],
  comments: RawComment[],
  prAuthor: string,
): NonNullable<PrRecord["reviews"]> {
  const findings: ReviewFinding[] = comments
    .filter((c) => !c.in_reply_to_id && c.user?.login !== prAuthor)
    .map((c) => ({
      author: c.user?.login ?? "unknown",
      path: c.path ?? null,
      body: (c.body ?? "").slice(0, 600),
    }));
  return {
    count: reviews.length,
    copilot: reviews.some((r) => COPILOT.test(r.user?.login ?? "")),
    findings,
    suppressed: countSuppressed(reviews.map((r) => r.body)),
  };
}

export function buildReviewsGraphqlQuery(prNumbers: number[]): string {
  const selections = prNumbers.map((n) => {
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new Error(`invalid PR number: ${n}`);
    }
    return `pr_${n}: pullRequest(number: ${n}) {
      reviews(first: ${GRAPHQL_PAGE_SIZE}) {
        pageInfo { hasNextPage }
        nodes {
          author { __typename login }
          body
        }
      }
      reviewThreads(first: ${GRAPHQL_PAGE_SIZE}) {
        pageInfo { hasNextPage }
        nodes {
          path
          comments(first: 1) {
            nodes {
              author { __typename login }
              body
              path
            }
          }
        }
      }
    }`;
  });
  return `query($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      ${selections.join("\n")}
    }
  }`;
}

export type GraphqlPrParseResult =
  | { needsRestFallback: true }
  | { needsRestFallback: false; reviews: NonNullable<PrRecord["reviews"]> };

export function parseGraphqlPrReviews(
  node: GraphqlPrNode | null | undefined,
  prAuthor: string,
): GraphqlPrParseResult {
  if (!node?.reviews || !node.reviewThreads) {
    return { needsRestFallback: true };
  }
  if (
    node.reviews.pageInfo?.hasNextPage === true ||
    node.reviewThreads.pageInfo?.hasNextPage === true
  ) {
    return { needsRestFallback: true };
  }
  const reviewNodes = (node.reviews.nodes ?? []).filter((r): r is GraphqlReviewNode => r !== null);
  const threadNodes = (node.reviewThreads.nodes ?? []).filter(
    (t): t is GraphqlReviewThreadNode => t !== null,
  );
  const findings: ReviewFinding[] = [];
  for (const thread of threadNodes) {
    const root = thread.comments?.nodes?.[0];
    if (!root) continue;
    const login = normalizeGraphqlLogin(root.author);
    if (login === prAuthor) continue;
    findings.push({
      author: login ?? "unknown",
      path: root.path ?? thread.path ?? null,
      body: (root.body ?? "").slice(0, 600),
    });
  }
  return {
    needsRestFallback: false,
    reviews: {
      count: reviewNodes.length,
      copilot: reviewNodes.some((r) => COPILOT.test(normalizeGraphqlLogin(r.author) ?? "")),
      findings,
      suppressed: countSuppressed(reviewNodes.map((r) => r.body)),
    },
  };
}

export function parseNextLink(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const m = /<([^>]+)>\s*;\s*rel="next"/i.exec(part);
    if (m?.[1]) return m[1];
  }
  return null;
}

function isTimeoutOrAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === "TimeoutError" || err.name === "AbortError";
}

async function fetchRestPaginated<T>(
  initialUrl: string,
  restOrigin: string,
  headers: Record<string, string>,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<T[]> {
  const all: T[] = [];
  let url: string | null = initialUrl;
  let pages = 0;
  while (url) {
    if (++pages > MAX_REST_PAGES) {
      throw new Error(`REST pagination exceeded ${MAX_REST_PAGES} pages for ${initialUrl}`);
    }
    const parsedUrl = new URL(url, restOrigin);
    if (parsedUrl.origin !== restOrigin) {
      throw new Error(`refusing cross-origin pagination link: ${parsedUrl.origin}`);
    }
    const res = await fetchImpl(parsedUrl.toString(), {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`GitHub REST HTTP ${res.status} for ${parsedUrl.pathname}`);
    }
    const page = (await res.json()) as unknown;
    if (!Array.isArray(page)) {
      throw new Error(`unexpected GitHub REST payload for ${parsedUrl.pathname}`);
    }
    all.push(...(page as T[]));
    url = parseNextLink(res.headers.get("link"));
  }
  return all;
}

export interface PrReviewTarget {
  number: number;
  author: string;
}

export interface FetchReviewsOptions {
  token?: string | null;
  restBase?: string;
  graphqlUrl?: string;
  batchSize?: number;
  timeoutMs?: number;
  concurrency?: number;
  fetchImpl?: typeof fetch;
  resolveToken?: () => Promise<string | null>;
}

export async function fetchReviewsForPrs(
  repo: string,
  targets: PrReviewTarget[],
  options: FetchReviewsOptions = {},
): Promise<NonNullable<PrRecord["reviews"]>[]> {
  if (targets.length === 0) return [];
  const [owner, name] = repo.split("/");
  if (!owner || !name) throw new Error(`invalid repo slug: ${repo}`);

  const defaults = resolveGithubEndpoints();
  const restBase = (options.restBase ?? defaults.restBase).replace(/\/+$/, "");
  const restOrigin = new URL(restBase).origin;
  const graphqlUrl = options.graphqlUrl ?? defaults.graphqlUrl;
  const batchSize = Math.max(1, options.batchSize ?? GRAPHQL_BATCH_SIZE);
  const timeoutMs = options.timeoutMs ?? HTTP_TIMEOUT_MS;
  const concurrency = Math.max(1, options.concurrency ?? 8);
  const fetchImpl = options.fetchImpl ?? fetch;
  const token =
    options.token !== undefined
      ? options.token
      : await (options.resolveToken ?? resolveGithubToken)();

  const restHeaders: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "engine-pr-retro",
    "x-github-api-version": "2022-11-28",
  };
  if (token) restHeaders.authorization = `Bearer ${token}`;

  const fetchOneRest = async (
    target: PrReviewTarget,
  ): Promise<NonNullable<PrRecord["reviews"]>> => {
    const [reviews, comments] = await Promise.all([
      fetchRestPaginated<RawReview>(
        `${restBase}/repos/${repo}/pulls/${target.number}/reviews?per_page=${REST_PAGE_SIZE}`,
        restOrigin,
        restHeaders,
        timeoutMs,
        fetchImpl,
      ),
      fetchRestPaginated<RawComment>(
        `${restBase}/repos/${repo}/pulls/${target.number}/comments?per_page=${REST_PAGE_SIZE}`,
        restOrigin,
        restHeaders,
        timeoutMs,
        fetchImpl,
      ),
    ]);
    return summarizeRestReviews(reviews, comments, target.author);
  };

  if (!token) {
    return mapLimit(targets, concurrency, fetchOneRest);
  }

  const graphqlHeaders: Record<string, string> = {
    accept: "application/vnd.github+json",
    "content-type": "application/json",
    "user-agent": "engine-pr-retro",
    authorization: `Bearer ${token}`,
  };

  const results: NonNullable<PrRecord["reviews"]>[] = new Array(targets.length);
  const chunks: { start: number; items: PrReviewTarget[] }[] = [];
  for (let i = 0; i < targets.length; i += batchSize) {
    chunks.push({ start: i, items: targets.slice(i, i + batchSize) });
  }

  await mapLimit(chunks, Math.min(4, chunks.length), async (chunk) => {
    const query = buildReviewsGraphqlQuery(chunk.items.map((t) => t.number));
    let repoData: Record<string, GraphqlPrNode | null> | null = null;
    try {
      const res = await fetchImpl(graphqlUrl, {
        method: "POST",
        headers: graphqlHeaders,
        body: JSON.stringify({ query, variables: { owner, name } }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const body = (await res.json()) as {
          data?: { repository?: Record<string, GraphqlPrNode | null> | null } | null;
        };
        if (body.data?.repository && typeof body.data.repository === "object") {
          repoData = body.data.repository;
        }
      }
    } catch (err) {
      if (isTimeoutOrAbortError(err)) throw err;
    }

    if (!repoData) {
      const fallback = await mapLimit(chunk.items, concurrency, fetchOneRest);
      for (let j = 0; j < fallback.length; j++) {
        results[chunk.start + j] = fallback[j] as NonNullable<PrRecord["reviews"]>;
      }
      return;
    }

    const overflow: { offset: number; target: PrReviewTarget }[] = [];
    for (let j = 0; j < chunk.items.length; j++) {
      const target = chunk.items[j] as PrReviewTarget;
      const parsed = parseGraphqlPrReviews(repoData[`pr_${target.number}`], target.author);
      if (parsed.needsRestFallback) {
        overflow.push({ offset: j, target });
      } else {
        results[chunk.start + j] = parsed.reviews;
      }
    }

    if (overflow.length > 0) {
      const fallback = await mapLimit(overflow, concurrency, (entry) => fetchOneRest(entry.target));
      for (let k = 0; k < overflow.length; k++) {
        const entry = overflow[k] as { offset: number; target: PrReviewTarget };
        results[chunk.start + entry.offset] = fallback[k] as NonNullable<PrRecord["reviews"]>;
      }
    }
  });

  return results;
}

interface RawPr {
  number: number;
  title: string;
  body: string;
  author: { login: string };
  mergedAt: string;
  labels: { name: string }[];
  additions: number;
  deletions: number;
  files: FileStat[];
}

async function collect(args: Map<string, string>): Promise<void> {
  const explicitRepo = args.get("repo");
  const repo = explicitRepo ?? (await currentRepo());
  const slug = repo.replace("/", "__");
  const date = new Date().toISOString().slice(0, 10);
  const scratch = join(homedir(), ".claude", "tmp", "pr-retro", slug);
  const out = args.get("out") ?? join(scratch, date);
  await mkdir(out, { recursive: true });

  const since = args.get("since");
  const until = args.get("until");
  const limit = Number(args.get("limit") ?? (since ? 1000 : 150));
  if (!Number.isInteger(limit) || limit < 1) throw new Error(USAGE);
  const listCmd = [
    "gh",
    "pr",
    "list",
    "-R",
    repo,
    "--state",
    "merged",
    "--limit",
    String(limit),
    "--json",
    "number,title,body,author,files,mergedAt,labels,additions,deletions",
  ];
  if (since) listCmd.push("--search", `merged:${since}..${until ?? "*"}`);
  const raw = (JSON.parse(await sh(listCmd)) as RawPr[]).sort((a, b) => a.number - b.number);
  if (raw.length === 0) throw new Error(`no merged PRs in ${repo} for this window`);

  const prs: PrRecord[] = raw.map((p) => {
    const files = (p.files ?? []).map((f) => ({
      path: f.path,
      additions: f.additions,
      deletions: f.deletions,
    }));
    const skip = skipReason(p.author.login, p.title, files);
    return {
      number: p.number,
      title: p.title,
      author: p.author.login,
      mergedAt: p.mergedAt,
      labels: p.labels.map((l) => l.name),
      additions: p.additions,
      deletions: p.deletions,
      lines: linesWithoutLockfiles(files),
      files,
      type: conventionalType(p.title),
      corrective: skip ? "no" : correctiveKind(p.title),
      skip,
      body: (p.body ?? "").slice(0, BODY_LIMIT),
      bodyTruncated: (p.body ?? "").length > BODY_LIMIT,
      reviews: null,
    };
  });

  const human = prs.filter((p) => !p.skip);
  const reviews = await fetchReviewsForPrs(
    repo,
    human.map((p) => ({ number: p.number, author: p.author })),
  );
  human.forEach((p, i) => {
    p.reviews = reviews[i] ?? null;
  });

  const first = prs[0] as PrRecord;
  const last = prs.at(-1) as PrRecord;
  const checkoutInfo = await checkoutFor(
    repo,
    args.get("path"),
    scratch,
    explicitRepo ? undefined : repo,
  );
  const checkout = checkoutInfo.path;
  if (!checkoutInfo.fetched) {
    await sh(["git", "-C", checkout, "fetch", "--quiet", "origin"]).catch(() => {});
  }
  const startIso = since ?? prs.map((p) => p.mergedAt).sort()[0];
  // A date-only --until means midnight to git; the PR search includes the whole day.
  const endIso =
    (until && /^\d{4}-\d{2}-\d{2}$/.test(until) ? `${until}T23:59:59` : until) ??
    prs
      .map((p) => p.mergedAt)
      .sort()
      .at(-1);
  const log = await sh([
    "git",
    "-C",
    checkout,
    "log",
    "origin/HEAD",
    "--no-merges",
    `--since=${startIso}`,
    ...(endIso ? [`--until=${endIso}`] : []),
    "--format=@@%H|%aI|%s",
    "--numstat",
  ]);
  const commits: CommitRecord[] = [];
  for (const block of log.split("@@").filter(Boolean)) {
    const [head, ...rest] = block.trim().split("\n");
    const [sha, dateIso, ...subj] = (head ?? "").split("|");
    const subject = subj.join("|");
    if (/\(#\d+\)\s*$/.test(subject) || /^Merge /.test(subject)) continue;
    const files = rest.map((l) => l.split("\t")).filter((c) => c.length === 3);
    const stats = files.map(([a, d, path]) => ({
      path: path ?? "",
      additions: Number(a) || 0,
      deletions: Number(d) || 0,
    }));
    commits.push({
      sha: sha ?? "",
      subject,
      date: dateIso ?? "",
      lines: linesWithoutLockfiles(stats),
      files: stats.map((s) => s.path),
      skip: isDependencyBump(subject, stats) ? "dep-bump" : null,
      corrective: isDependencyBump(subject, stats) ? "no" : correctiveKind(subject),
    });
  }

  const reviewed = human.filter((p) => (p.reviews?.count ?? 0) > 0);
  const copilotPrs = human.filter((p) => p.reviews?.copilot).map((p) => p.number);
  const counts = {
    merged: prs.length,
    skippedBot: prs.filter((p) => p.skip === "bot").length,
    skippedDepBump: prs.filter((p) => p.skip === "dep-bump").length,
    considered: human.length,
    fixPrs: human.filter((p) => p.corrective === "fix").length,
    revertPrs: human.filter((p) => p.corrective === "revert").length,
    candidatePrs: human.filter((p) => p.corrective === "candidate").length,
    featPrs: human.filter((p) => p.corrective === "no").length,
    reviewFindings: human.reduce((n, p) => n + (p.reviews?.findings.length ?? 0), 0),
    suppressedReviewComments: human.reduce((n, p) => n + (p.reviews?.suppressed ?? 0), 0),
    reviewedPrs: reviewed.length,
    unreviewedPrs: human.length - reviewed.length,
    copilotReviewedPrs: copilotPrs.length,
    lastCopilotReviewedPr: copilotPrs.at(-1) ?? null,
    prlessCommits: commits.length,
    prlessSkippedDepBump: commits.filter((c) => c.skip).length,
    prlessFixCommits: commits.filter((c) => c.corrective === "fix" || c.corrective === "revert")
      .length,
    prlessCandidateCommits: commits.filter((c) => c.corrective === "candidate").length,
  };
  const bundle = {
    repo,
    checkout,
    generatedAt: new Date().toISOString(),
    window: {
      limit: since ? null : limit,
      since: since ?? null,
      until: until ?? null,
      firstPr: first.number,
      lastPr: last.number,
      firstMergedAt: startIso,
      lastMergedAt: endIso,
    },
    counts,
    prs,
    commits,
  };
  await writeFile(join(out, "collect.json"), `${JSON.stringify(bundle, null, 2)}\n`);
  console.log(JSON.stringify({ out, repo, window: bundle.window, counts }, null, 2));
}

// --- tally ------------------------------------------------------------------

export interface Item {
  id: string;
  source: "pr" | "review" | "commit";
  pr: number | null;
  sha: string | null;
  title: string;
  corrective: boolean;
  bucket: string;
  reason: string;
  quirk: boolean;
  bundled: boolean;
  evidence: "diff" | "title-body";
  files?: string[];
}

export interface BucketRow {
  bucket: string;
  count: number;
  pct: number;
  lines: number;
  linesPct: number;
  quirks: number;
}

/** Lines an item cost: its own files when a bundled PR was split, else the whole PR. Review findings carry 0. */
export function itemLines(
  item: Item,
  prs: Map<number, PrRecord>,
  commits: Map<string, CommitRecord>,
): number {
  if (item.source === "review") return 0;
  if (item.source === "commit") return commits.get(item.sha ?? "")?.lines ?? 0;
  const pr = prs.get(item.pr ?? -1);
  if (!pr) return 0;
  if (!item.files?.length) return pr.lines;
  const wanted = new Set(item.files);
  return linesWithoutLockfiles(pr.files.filter((f) => wanted.has(f.path)));
}

const pct = (n: number, d: number) => (d === 0 ? 0 : Math.round((n / d) * 1000) / 10);

export function tallyItems(
  items: Item[],
  lines: (i: Item) => number,
): { rows: BucketRow[]; total: number; totalLines: number } {
  let total = 0;
  let totalLines = 0;
  const by = new Map<string, { count: number; lines: number; quirks: number }>();
  for (const i of items) {
    if (!i.corrective) continue;
    total++;
    const l = lines(i);
    totalLines += l;
    let acc = by.get(i.bucket);
    if (!acc) {
      acc = { count: 0, lines: 0, quirks: 0 };
      by.set(i.bucket, acc);
    }
    acc.count++;
    acc.lines += l;
    if (i.quirk) acc.quirks++;
  }
  const rows: BucketRow[] = [];
  for (const [bucket, acc] of by) {
    rows.push({
      bucket,
      count: acc.count,
      pct: pct(acc.count, total),
      lines: acc.lines,
      linesPct: pct(acc.lines, totalLines),
      quirks: acc.quirks,
    });
  }
  rows.sort((a, b) => b.count - a.count || b.lines - a.lines);
  return { rows, total, totalLines };
}

export interface TopBucketItem {
  id: string;
  pr: number | null;
  sha: string | null;
  title: string;
  lines: number;
}

export function buildTallyBreakdown(
  items: Item[],
  prs: Map<number, PrRecord>,
  commits: Map<string, CommitRecord>,
): {
  rows: BucketRow[];
  total: number;
  totalLines: number;
  top: Record<string, TopBucketItem[]>;
  corrective: Item[];
  lineCountOf: Map<Item, number>;
} {
  const lineCountOf = new Map<Item, number>();
  const corrective: Item[] = [];
  const byBucket = new Map<string, Item[]>();
  const lines = (i: Item): number => {
    let n = lineCountOf.get(i);
    if (n === undefined) {
      n = itemLines(i, prs, commits);
      lineCountOf.set(i, n);
    }
    return n;
  };
  const { rows, total, totalLines } = tallyItems(items, lines);
  for (const i of items) {
    if (!i.corrective) continue;
    corrective.push(i);
    let list = byBucket.get(i.bucket);
    if (!list) {
      list = [];
      byBucket.set(i.bucket, list);
    }
    list.push(i);
  }
  const top: Record<string, TopBucketItem[]> = {};
  for (const r of rows) {
    const list = byBucket.get(r.bucket) ?? [];
    list.sort((a, b) => (lineCountOf.get(b) ?? 0) - (lineCountOf.get(a) ?? 0));
    top[r.bucket] = list.slice(0, 5).map((i) => ({
      id: i.id,
      pr: i.pr,
      sha: i.sha,
      title: i.title,
      lines: lineCountOf.get(i) ?? 0,
    }));
  }
  return { rows, total, totalLines, top, corrective, lineCountOf };
}

async function readItems(dir: string): Promise<Item[]> {
  const items: Item[] = [];
  for (const name of (await readdir(dir)).filter((n) => n.endsWith(".jsonl")).sort()) {
    for (const line of (await readFile(join(dir, name), "utf8")).split("\n")) {
      if (line.trim()) items.push(JSON.parse(line) as Item);
    }
  }
  return items;
}

async function tally(args: Map<string, string>): Promise<void> {
  const out = args.get("out");
  if (!out) throw new Error(USAGE);
  const bundle = JSON.parse(await readFile(join(out, "collect.json"), "utf8")) as {
    repo: string;
    window: Record<string, unknown>;
    counts: Record<string, number | null>;
    prs: PrRecord[];
    commits: CommitRecord[];
  };
  const buckets = JSON.parse(await readFile(join(out, "buckets.json"), "utf8")) as {
    buckets: string[];
  };
  const items = await readItems(join(out, "classified"));
  const problems: string[] = [];
  const seen = new Set<string>();
  const validBuckets = new Set(buckets.buckets);
  for (const i of items) {
    if (seen.has(i.id)) problems.push(`duplicate item id ${i.id}`);
    seen.add(i.id);
    if (i.corrective && !validBuckets.has(i.bucket))
      problems.push(`${i.id}: unknown bucket "${i.bucket}"`);
    if (i.evidence !== "diff" && i.evidence !== "title-body")
      problems.push(`${i.id}: evidence must be "diff" or "title-body"`);
  }
  // Every fix, revert and candidate must come back judged, or the counts silently shrink.
  const covered = new Set(items.filter((i) => i.source === "pr").map((i) => i.pr));
  for (const p of bundle.prs)
    if (!p.skip && p.corrective !== "no" && !covered.has(p.number))
      problems.push(`#${p.number} (${p.corrective}) has no classified item`);
  const coveredShas = new Set(items.filter((i) => i.source === "commit").map((i) => i.sha));
  for (const c of bundle.commits)
    if (!c.skip && c.corrective !== "no" && !coveredShas.has(c.sha))
      problems.push(`${c.sha.slice(0, 7)} (${c.corrective}) has no classified item`);
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }

  const prs = new Map(bundle.prs.map((p) => [p.number, p]));
  const commits = new Map(bundle.commits.map((c) => [c.sha, c]));
  const { rows, total, totalLines, top, corrective, lineCountOf } = buildTallyBreakdown(
    items,
    prs,
    commits,
  );
  const prItems = corrective.filter((i) => i.source === "pr");
  const summary = {
    repo: bundle.repo,
    window: bundle.window,
    counts: {
      ...bundle.counts,
      classifiedItems: items.length,
      correctiveItems: total,
      correctiveFromPrs: prItems.length,
      correctiveFromReviews: corrective.filter((i) => i.source === "review").length,
      correctiveFromCommits: corrective.filter((i) => i.source === "commit").length,
      candidatesRejected: items.filter((i) => !i.corrective).length,
      bundledPrs: new Set(prItems.filter((i) => i.bundled).map((i) => i.pr)).size,
      readDiff: items.filter((i) => i.evidence === "diff").length,
      readTitleBodyOnly: items.filter((i) => i.evidence !== "diff").length,
      quirkItems: corrective.filter((i) => i.quirk).length,
      correctiveLines: totalLines,
    },
    buckets: rows,
    top,
  };

  const md = [
    "| Item | Source | Title | Bucket | Reason | Quirk | Lines | Bundled | Evidence |",
    "|---|---|---|---|---|---|---|---|---|",
    ...corrective
      .sort((a, b) => (a.pr ?? 0) - (b.pr ?? 0))
      .map(
        (i) =>
          `| ${i.pr ? `#${i.pr}` : (i.sha ?? "").slice(0, 7)} | ${i.source} | ${cell(i.title)} | ${i.bucket} | ${cell(i.reason)} | ${i.quirk ? "yes" : "no"} | ${lineCountOf.get(i) ?? 0} | ${i.bundled ? "yes" : "no"} | ${i.evidence} |`,
      ),
  ].join("\n");
  await writeFile(join(out, "table.md"), `${md}\n`);
  await writeFile(join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);

  const store = join(homedir(), ".claude", "retros", bundle.repo.replace("/", "__"));
  let previous: unknown = null;
  if (existsSync(store)) {
    const snaps = (await readdir(store)).filter((n) => /^prs-.*\.json$/.test(n)).sort();
    const last = snaps.at(-1);
    if (last) previous = JSON.parse(await readFile(join(store, last), "utf8"));
  }
  if (args.get("no-save") === undefined) {
    await mkdir(store, { recursive: true });
    const snapshot = {
      date: new Date().toISOString().slice(0, 10),
      window: bundle.window,
      correctiveItems: total,
      buckets: Object.fromEntries(
        rows.map((r) => [r.bucket, { pct: r.pct, linesPct: r.linesPct, count: r.count }]),
      ),
    };
    await writeFile(
      join(store, `prs-${snapshot.date}.json`),
      `${JSON.stringify(snapshot, null, 2)}\n`,
    );
  }
  console.log(JSON.stringify({ ...summary, previous, table: join(out, "table.md") }, null, 2));
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

function parseArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (!a.startsWith("--")) throw new Error(USAGE);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) args.set(a.slice(2), "");
    else {
      args.set(a.slice(2), next);
      i++;
    }
  }
  return args;
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    const args = parseArgs(rest);
    if (cmd === "collect") await collect(args);
    else if (cmd === "tally") await tally(args);
    else throw new Error(USAGE);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
