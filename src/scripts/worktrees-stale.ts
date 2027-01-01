#!/usr/bin/env bun

import { createHash } from "node:crypto";
import { lstat, opendir, readdir, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { readHookInput, readState, writeState } from "../lib/hook-runtime.ts";
import { acquireInstallLock, InstallLockError } from "../lib/install-lock.ts";
import { claudePath, mapConcurrent } from "../lib/platform.ts";

const DAY = 24 * 60 * 60 * 1000;
const GIB = 1024 ** 3;
const DEFAULT_DAYS = 14;
const HINT_BYTES = 5 * GIB;
const CACHE_TTL = 15 * 60 * 1000;
const ROOT_DEPTH = 4;
const MEASURE_CONCURRENCY = 64;
const SCAN_CONCURRENCY = 8;
const BUILD_DIRS = new Set(["node_modules", ".next", "dist", "build", "target", ".turbo"]);
const DISPOSABLE_IGNORED_DIRS = new Set([
  ...BUILD_DIRS,
  "coverage",
  ".cache",
  "out",
  ".vercel",
  ".svelte-kit",
  "DerivedData",
]);
const LOCAL_BRANCH = "refs/heads/";

interface Worktree {
  path: string;
  head: string;
  branch: string | null;
  detached: boolean;
  prunable: boolean;
  locked: boolean;
}

type Reason = "merged" | "upstream gone" | "detached" | "prunable" | "old";

interface StaleWorktree {
  repo: string;
  path: string;
  branch: string | null;
  reason: Reason;
  apparentBytes: number;
  buildOutput: Record<string, number>;
  removed: boolean;
  branchDeleted: boolean;
}

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  LC_ALL: "C",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_ALLOW_PROTOCOL: "",
};
for (const key of [
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_CONFIG",
] as const) {
  delete gitEnv[key];
}

async function run(argv: string[], signal?: AbortSignal, env = gitEnv) {
  signal?.throwIfAborted();
  const proc = Bun.spawn(argv, {
    env,
    signal,
    killSignal: "SIGKILL",
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    proc.stdout.text(),
    proc.stderr.text(),
    proc.exited,
  ]);
  signal?.throwIfAborted();
  return { stdout, stderr: stderr.trim(), exit };
}

function git(path: string, args: string[], signal?: AbortSignal, env = gitEnv) {
  return run(
    ["git", "-C", path, "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
    signal,
    env,
  );
}

function checked(result: Awaited<ReturnType<typeof run>>, operation: string): string {
  if (result.exit !== 0) throw new Error(result.stderr || `${operation} exited ${result.exit}`);
  return result.stdout;
}

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function* findRepos(dir: string, errors: string[], depth = 0): AsyncGenerator<string> {
  try {
    if (await statIfPresent(join(dir, ".git"))) yield dir;
    if (depth === ROOT_DEPTH) return;
    for await (const entry of await opendir(dir)) {
      if (
        entry.isDirectory() &&
        entry.name !== ".git" &&
        entry.name !== ".git-cow" &&
        !BUILD_DIRS.has(entry.name)
      ) {
        yield* findRepos(join(dir, entry.name), errors, depth + 1);
      }
    }
  } catch (error) {
    errors.push(`${JSON.stringify(dir)}: ${errorMessage(error)}`);
  }
}

async function listWorktrees(repo: string, signal?: AbortSignal): Promise<Worktree[]> {
  const out = checked(
    await git(repo, ["worktree", "list", "--porcelain", "-z"], signal),
    "git worktree list",
  );
  return out
    .split("\0\0")
    .filter(Boolean)
    .map((record) => {
      const fields = record.split("\0");
      const value = (key: string) =>
        fields.find((field) => field.startsWith(`${key} `))?.slice(key.length + 1);
      const path = value("worktree");
      if (!path || !isAbsolute(path)) throw new Error("invalid path in git worktree list");
      return {
        path,
        head: value("HEAD") ?? "",
        branch: value("branch") ?? null,
        detached: fields.includes("detached"),
        prunable: fields.includes("prunable") || value("prunable") !== undefined,
        locked: fields.includes("locked") || value("locked") !== undefined,
      };
    });
}

async function defaultRef(repo: string, signal?: AbortSignal): Promise<string | undefined> {
  const originHead = await git(repo, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], signal);
  const originDefault = originHead.stdout.trim();
  const candidates = originDefault.startsWith("refs/remotes/origin/")
    ? [originDefault, LOCAL_BRANCH + originDefault.slice("refs/remotes/origin/".length)]
    : [
        "refs/remotes/origin/main",
        "refs/remotes/origin/master",
        "refs/heads/main",
        "refs/heads/master",
      ];
  const found = await git(repo, ["for-each-ref", "--format=%(refname)", ...candidates], signal);
  if (found.exit !== 0) return undefined;
  const present = new Set(found.stdout.trim().split("\n").filter(Boolean));
  for (const ref of candidates) {
    if (present.has(ref)) return ref;
  }
}

async function mergedBranches(repo: string, base: string | undefined, signal?: AbortSignal) {
  if (!base) return new Set<string>();
  const out = await git(
    repo,
    ["for-each-ref", `--merged=${base}`, "--format=%(refname)", LOCAL_BRANCH],
    signal,
  );
  return new Set(checked(out, "git for-each-ref --merged").trim().split("\n"));
}

async function goneBranches(repo: string, signal?: AbortSignal) {
  const out = await git(
    repo,
    [
      "for-each-ref",
      "--format=%(refname)%09%(upstream)%09%(upstream:remoteref)%09%(upstream:track)",
      LOCAL_BRANCH,
    ],
    signal,
  );
  return new Set(
    checked(out, "git for-each-ref")
      .split("\n")
      .flatMap((line) => {
        const [branch, upstream, remoteRef, track] = line.split("\t");
        return branch &&
          upstream?.startsWith("refs/remotes/") &&
          remoteRef === branch &&
          track === "[gone]"
          ? [branch]
          : [];
      }),
  );
}

async function sparePath(repo: string, signal?: AbortSignal) {
  const config = await git(repo, ["config", "--path", "--get", "cow.base"], signal);
  if (config.exit !== 1) checked(config, "git config cow.base");
  const value = config.stdout.trim().replaceAll("{repo}", () => basename(repo));
  const path = resolve(repo, value || join(".claude", "worktrees", ".git-cow", basename(repo)));
  return (await statIfPresent(path)) ? realpath(path) : path;
}

async function processCwds(signal?: AbortSignal): Promise<string[]> {
  if (process.platform === "linux") {
    const pids = (await readdir("/proc")).filter((name) => /^\d+$/.test(name));
    // Other users' processes and ones that exit mid-scan refuse readlink; skip them.
    const cwds = await Promise.all(pids.map((pid) => readlink(`/proc/${pid}/cwd`).catch(() => "")));
    const paths = cwds.flatMap((path) => (path ? [path, path.replace(/ \(deleted\)$/, "")] : []));
    if (!paths.length) throw new Error("/proc returned no process working directories");
    return paths;
  }
  const result = await run(["lsof", "-nP", "-a", "-d", "cwd", "-F0n"], signal);
  const paths = checked(result, "lsof cwd")
    .split("\0")
    .filter((field) => field.startsWith("n/"))
    .flatMap((field) => {
      const path = field.slice(1);
      // lsof escapes nonprintable bytes even in NUL-delimited output.
      const decoded = path.replace(/(?:\\x[\da-f]{2})+|\\[\\abfnrtv]|\^[@-_?]/gi, (part) => {
        if (part.startsWith("\\x"))
          return Buffer.from(part.replaceAll("\\x", ""), "hex").toString();
        if (part.startsWith("^"))
          return String.fromCharCode(part[1] === "?" ? 127 : part.charCodeAt(1) & 31);
        const escaped = "\\abfnrtv".indexOf(part.charAt(1));
        return "\\\x07\b\f\n\r\t\v".charAt(escaped) || part;
      });
      return [path, decoded, decoded.replace(/ \(deleted\)$/, "")];
    });
  if (!paths.length) throw new Error("lsof returned no process working directories");
  return paths;
}

async function headReachable(repo: string, head: string, signal?: AbortSignal): Promise<boolean> {
  const refs = await git(
    repo,
    ["for-each-ref", "--contains", head, "--count=1", "refs/heads", "refs/tags", "refs/remotes"],
    signal,
  );
  return checked(refs, "git for-each-ref --contains").trim().length > 0;
}

async function staleReason(
  repo: string,
  entry: Worktree,
  merged: Set<string>,
  gone: Set<string>,
  cutoff: number,
  signal?: AbortSignal,
): Promise<Reason | undefined> {
  if (entry.detached && !(await headReachable(repo, entry.head, signal))) return;
  if (entry.prunable) return "prunable";
  if (entry.detached) return "detached";
  if (entry.branch && merged.has(entry.branch)) return "merged";
  if (entry.branch && gone.has(entry.branch)) return "upstream gone";
  const date = await git(repo, ["show", "-s", "--format=%ct", entry.head], signal);
  const seconds = checked(date, "git show").trim();
  if (seconds && Number(seconds) * 1000 < cutoff) return "old";
}

async function cleanPath(entry: Worktree, common: string, cwds: string[], signal?: AbortSignal) {
  const info = await statIfPresent(entry.path);
  if (!info)
    return entry.prunable && !cwds.some((cwd) => within(entry.path, cwd)) ? entry.path : undefined;
  if (!info.isDirectory()) return;
  const path = await realpath(entry.path);
  if (cwds.some((cwd) => within(path, cwd) || within(entry.path, cwd))) return;
  // A prunable record can point at a different checkout that now occupies its path.
  if (entry.prunable) return;
  const top = await git(
    path,
    ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
    signal,
  );
  if (top.exit !== 0 || !top.stdout.startsWith(`${path}\n`)) return;
  if ((await realpath(top.stdout.slice(path.length + 1, -1))) !== common) return;
  const status = await git(
    path,
    [
      "status",
      "--porcelain",
      "-z",
      "--ignored=matching",
      "--untracked-files=normal",
      "--ignore-submodules=none",
    ],
    signal,
  );
  for (const record of checked(status, "git status").split("\0")) {
    if (!record) continue;
    if (!record.startsWith("!! ")) return;
    const directories = record.slice(3).split("/").slice(0, -1);
    if (!directories.some((directory) => DISPOSABLE_IGNORED_DIRS.has(directory))) return;
  }
  return path;
}

interface MeasureBucket {
  bytes: number;
  parent: MeasureBucket | null;
}

type MeasureTask =
  | { kind: "dir"; dir: string; bucket: MeasureBucket }
  | { kind: "stat"; child: string; name: string; bucket: MeasureBucket };

export async function measure(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const info = await statIfPresent(path);
  if (!info) {
    return { apparentBytes: 0, buildOutput: {} as Record<string, number>, nestedCheckout: false };
  }
  if (!info.isDirectory()) {
    return {
      apparentBytes: info.size,
      buildOutput: {} as Record<string, number>,
      nestedCheckout: false,
    };
  }

  const rootBucket: MeasureBucket = { bytes: info.size, parent: null };
  const buildOutputBuckets: Array<[string, MeasureBucket]> = [];
  let nestedCheckout = false;

  const stack: MeasureTask[] = [{ kind: "dir", dir: path, bucket: rootBucket }];
  let inFlight = 0;
  let failure: { error: unknown } | null = null;

  await new Promise<void>((resolveAll, rejectAll) => {
    let settled = false;
    const finish = (err?: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (err !== undefined) rejectAll(err);
      else resolveAll();
    };
    const onAbort = () => {
      failure ??= { error: signal?.reason ?? new DOMException("Aborted", "AbortError") };
      finish(failure.error);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const pump = () => {
      if (failure !== null) {
        if (inFlight === 0) finish(failure.error);
        return;
      }
      while (inFlight < MEASURE_CONCURRENCY && stack.length > 0 && failure === null) {
        const task = stack.pop() as MeasureTask;
        inFlight++;
        void runTask(task);
      }
      if (inFlight === 0 && stack.length === 0) {
        finish();
      }
    };

    const runTask = async (task: MeasureTask) => {
      try {
        if (failure !== null) return;
        signal?.throwIfAborted();
        if (task.kind === "dir") {
          const names = await readdir(task.dir);
          if (failure !== null) return;
          for (let i = names.length - 1; i >= 0; i--) {
            const name = names[i] as string;
            if (name === ".git" && task.dir !== path) nestedCheckout = true;
            stack.push({
              kind: "stat",
              child: join(task.dir, name),
              name,
              bucket: task.bucket,
            });
          }
        } else {
          const childInfo = await statIfPresent(task.child);
          if (failure !== null || !childInfo) return;
          if (childInfo.isDirectory()) {
            if (BUILD_DIRS.has(task.name)) {
              const childBucket: MeasureBucket = { bytes: childInfo.size, parent: task.bucket };
              buildOutputBuckets.push([relative(path, task.child), childBucket]);
              stack.push({ kind: "dir", dir: task.child, bucket: childBucket });
            } else {
              task.bucket.bytes += childInfo.size;
              stack.push({ kind: "dir", dir: task.child, bucket: task.bucket });
            }
          } else {
            task.bucket.bytes += childInfo.size;
          }
        }
      } catch (error) {
        failure ??= { error };
      } finally {
        inFlight--;
        pump();
      }
    };

    pump();
  });

  // Roll up nested build-output buckets deepest-first into their parent bucket.
  // A child directory is only pushed after its parent's bucket exists, so
  // reverse insertion order is guaranteed topological bottom-up.
  for (let i = buildOutputBuckets.length - 1; i >= 0; i--) {
    const [, bucket] = buildOutputBuckets[i] as [string, MeasureBucket];
    if (bucket.parent) bucket.parent.bytes += bucket.bytes;
  }
  buildOutputBuckets.sort(([a], [b]) => a.localeCompare(b));

  return {
    apparentBytes: rootBucket.bytes,
    buildOutput: Object.fromEntries(buildOutputBuckets.map(([key, bucket]) => [key, bucket.bytes])),
    nestedCheckout,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ScanCandidate {
  row: StaleWorktree;
  entry: Worktree;
  base: string | undefined;
}

type WorktreeInspectOutcome =
  | { kind: "skip" }
  | { kind: "match"; candidate: ScanCandidate }
  | { kind: "error"; message: string };

async function inspectRepoWorktrees(
  repo: string,
  linked: Worktree[],
  startDir: string,
  cutoff: number,
  getCwds: () => Promise<string[]>,
  signal?: AbortSignal,
): Promise<{ candidates: ScanCandidate[]; errors: string[] }> {
  const [[base, merged], gone, spare, common] = await Promise.all([
    defaultRef(repo, signal).then(
      async (resolved) => [resolved, await mergedBranches(repo, resolved, signal)] as const,
    ),
    goneBranches(repo, signal),
    sparePath(repo, signal),
    commonDir(repo, signal),
  ]);

  const eligible = linked.filter(
    (entry) =>
      !(
        entry.locked ||
        entry.path === spare ||
        entry.path.split(sep).includes(".git-cow") ||
        within(entry.path, startDir) ||
        linked.some((other) => other !== entry && within(entry.path, other.path))
      ),
  );

  const outcomes = await mapConcurrent(
    eligible,
    SCAN_CONCURRENCY,
    async (entry): Promise<WorktreeInspectOutcome> => {
      try {
        const reason = await staleReason(repo, entry, merged, gone, cutoff, signal);
        if (!reason) return { kind: "skip" };
        const path = await cleanPath(entry, common, await getCwds(), signal);
        if (!path || path === spare) return { kind: "skip" };
        const { apparentBytes, buildOutput, nestedCheckout } = await measure(path, signal);
        if (nestedCheckout) return { kind: "skip" };
        const row: StaleWorktree = {
          repo,
          path: entry.path,
          branch: entry.branch?.slice(LOCAL_BRANCH.length) ?? null,
          reason,
          apparentBytes,
          buildOutput,
          removed: false,
          branchDeleted: false,
        };
        return { kind: "match", candidate: { row, entry, base } };
      } catch (error) {
        signal?.throwIfAborted();
        return { kind: "error", message: `${JSON.stringify(entry.path)}: ${errorMessage(error)}` };
      }
    },
  );

  const candidates: ScanCandidate[] = [];
  const repoErrors: string[] = [];
  for (const outcome of outcomes) {
    if (outcome.kind === "match") candidates.push(outcome.candidate);
    else if (outcome.kind === "error") repoErrors.push(outcome.message);
  }
  return { candidates, errors: repoErrors };
}

export async function* scan(
  repos: Iterable<string> | AsyncIterable<string>,
  cwd: string,
  days: number,
  errors: string[],
  signal?: AbortSignal,
) {
  const seen = new Set<string>();
  const cutoff = Date.now() - days * DAY;
  let cwds: Promise<string[]> | undefined;
  const getCwds = () => (cwds ??= processCwds(signal));
  const startDir = await realpath(cwd);

  const batch: string[] = [];
  async function* flushBatch(): AsyncGenerator<ScanCandidate> {
    if (batch.length === 0) return;
    const starts = batch.splice(0, batch.length);

    type ListOutcome =
      | { kind: "ok"; start: string; main: Worktree; linked: Worktree[] }
      | { kind: "skip" }
      | { kind: "error"; message: string };

    const listed = await mapConcurrent(
      starts,
      SCAN_CONCURRENCY,
      async (start): Promise<ListOutcome> => {
        try {
          const [main, ...linked] = await listWorktrees(start, signal);
          if (!main || !linked.length) return { kind: "skip" };
          return { kind: "ok", start, main, linked };
        } catch (error) {
          signal?.throwIfAborted();
          return { kind: "error", message: `${JSON.stringify(start)}: ${errorMessage(error)}` };
        }
      },
    );

    const uniqueRepos: Array<{ start: string; repo: string; linked: Worktree[] }> = [];
    const listErrors: Array<{ index: number; message: string }> = [];
    for (let i = 0; i < listed.length; i++) {
      const item = listed[i] as ListOutcome;
      if (item.kind === "error") {
        listErrors.push({ index: i, message: item.message });
      } else if (item.kind === "ok" && !seen.has(item.main.path)) {
        seen.add(item.main.path);
        uniqueRepos.push({ start: item.start, repo: item.main.path, linked: item.linked });
      }
    }
    for (const err of listErrors) errors.push(err.message);

    // Single-repo fast path: chunk linked worktrees by SCAN_CONCURRENCY so
    // SessionStart's 5 GiB threshold can stop early without measuring every tree.
    if (uniqueRepos.length === 1) {
      const target = uniqueRepos[0] as { start: string; repo: string; linked: Worktree[] };
      try {
        const [[base, merged], gone, spare, common] = await Promise.all([
          defaultRef(target.repo, signal).then(
            async (resolved) =>
              [resolved, await mergedBranches(target.repo, resolved, signal)] as const,
          ),
          goneBranches(target.repo, signal),
          sparePath(target.repo, signal),
          commonDir(target.repo, signal),
        ]);
        const eligible = target.linked.filter(
          (entry) =>
            !(
              entry.locked ||
              entry.path === spare ||
              entry.path.split(sep).includes(".git-cow") ||
              within(entry.path, startDir) ||
              target.linked.some((other) => other !== entry && within(entry.path, other.path))
            ),
        );
        for (let offset = 0; offset < eligible.length; offset += SCAN_CONCURRENCY) {
          const chunk = eligible.slice(offset, offset + SCAN_CONCURRENCY);
          const outcomes = await mapConcurrent(
            chunk,
            SCAN_CONCURRENCY,
            async (entry): Promise<WorktreeInspectOutcome> => {
              try {
                const reason = await staleReason(target.repo, entry, merged, gone, cutoff, signal);
                if (!reason) return { kind: "skip" };
                const path = await cleanPath(entry, common, await getCwds(), signal);
                if (!path || path === spare) return { kind: "skip" };
                const { apparentBytes, buildOutput, nestedCheckout } = await measure(path, signal);
                if (nestedCheckout) return { kind: "skip" };
                const row: StaleWorktree = {
                  repo: target.repo,
                  path: entry.path,
                  branch: entry.branch?.slice(LOCAL_BRANCH.length) ?? null,
                  reason,
                  apparentBytes,
                  buildOutput,
                  removed: false,
                  branchDeleted: false,
                };
                return { kind: "match", candidate: { row, entry, base } };
              } catch (error) {
                signal?.throwIfAborted();
                return {
                  kind: "error",
                  message: `${JSON.stringify(entry.path)}: ${errorMessage(error)}`,
                };
              }
            },
          );
          for (const outcome of outcomes) {
            if (outcome.kind === "match") yield outcome.candidate;
            else if (outcome.kind === "error") errors.push(outcome.message);
          }
        }
      } catch (error) {
        signal?.throwIfAborted();
        errors.push(`${JSON.stringify(target.start)}: ${errorMessage(error)}`);
      }
      return;
    }

    const repoResults = await mapConcurrent(uniqueRepos, SCAN_CONCURRENCY, async (target) => {
      try {
        return await inspectRepoWorktrees(
          target.repo,
          target.linked,
          startDir,
          cutoff,
          getCwds,
          signal,
        );
      } catch (error) {
        signal?.throwIfAborted();
        return {
          candidates: [] as ScanCandidate[],
          errors: [`${JSON.stringify(target.start)}: ${errorMessage(error)}`],
        };
      }
    });

    for (const result of repoResults) {
      for (const message of result.errors) errors.push(message);
      for (const candidate of result.candidates) yield candidate;
    }
  }

  for await (const start of repos) {
    batch.push(start);
    if (batch.length >= SCAN_CONCURRENCY) {
      yield* flushBatch();
    }
  }
  yield* flushBatch();
}

async function remove(
  row: StaleWorktree,
  entry: Worktree,
  base: string | undefined,
  precomputedCwds?: string[],
  precomputedCommon?: string,
) {
  const [latestList, common, cwds] = await Promise.all([
    listWorktrees(row.repo),
    precomputedCommon ?? commonDir(row.repo),
    precomputedCwds ?? processCwds(),
  ]);
  const latest = latestList.slice(1).find((tree) => tree.path === entry.path);
  if (
    !latest ||
    latest.locked ||
    latest.head !== entry.head ||
    latest.branch !== entry.branch ||
    latest.detached !== entry.detached ||
    latest.prunable !== entry.prunable ||
    !(await cleanPath(latest, common, cwds)) ||
    (latest.detached && !(await headReachable(row.repo, latest.head)))
  )
    throw new Error("worktree changed or became busy during the scan");

  checked(await git(row.repo, ["worktree", "remove", "--", entry.path]), "git worktree remove");
  row.removed = true;
  if (!row.branch || !entry.branch || !base) return;
  if (base === LOCAL_BRANCH + row.branch || base === `refs/remotes/origin/${row.branch}`) return;
  if (!(await mergedBranches(row.repo, base)).has(entry.branch)) return;
  const configuredMerge = await git(row.repo, [
    "config",
    "--get-all",
    `branch.${row.branch}.merge`,
  ]);
  if (configuredMerge.exit !== 1) checked(configuredMerge, "git config branch merge");
  const merge = configuredMerge.stdout.split("\n")[0] || base;
  const remote = `cc-settings-${crypto.randomUUID()}`;
  // Map the branch's first configured merge ref to the default ref for Git's own merge check.
  const settings = {
    [`branch.${row.branch}.remote`]: remote,
    [`branch.${row.branch}.merge`]: merge,
    [`remote.${remote}.url`]: ".",
    [`remote.${remote}.fetch`]: `+${merge}:${base}`,
  };
  const env = { ...gitEnv };
  let index = Number(env.GIT_CONFIG_COUNT ?? 0);
  for (const [key, value] of Object.entries(settings)) {
    // A branch name can contain '=', so supply config keys and values separately.
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
    index++;
  }
  env.GIT_CONFIG_COUNT = String(index);
  checked(await git(row.repo, ["branch", "-d", "--", row.branch], undefined, env), "git branch -d");
  row.branchDeleted = true;
}

export async function removeBatch(
  candidates: ScanCandidate[],
  errors: string[],
  getProcessCwds: () => Promise<string[]> = processCwds,
): Promise<void> {
  if (candidates.length === 0) return;
  let sharedCwds: Promise<string[]> | undefined;
  const commonDirs = new Map<string, Promise<string>>();
  for (const { row, entry, base } of candidates) {
    try {
      sharedCwds ??= getProcessCwds();
      let common = commonDirs.get(row.repo);
      if (!common) {
        common = commonDir(row.repo);
        commonDirs.set(row.repo, common);
      }
      const [cwds, resolvedCommon] = await Promise.all([sharedCwds, common]);
      await remove(row, entry, base, cwds, resolvedCommon);
    } catch (error) {
      errors.push(`${JSON.stringify(row.path)}: ${errorMessage(error)}`);
    }
  }
}

function formatSize(bytes: number): string {
  for (const [unit, factor] of [
    ["GiB", GIB],
    ["MiB", 1024 ** 2],
    ["KiB", 1024],
  ] as const) {
    if (bytes >= factor) return `${(bytes / factor).toFixed(1)} ${unit}`;
  }
  return `${bytes} B`;
}

async function commonDir(dir: string, signal?: AbortSignal) {
  const common = await git(
    dir,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    signal,
  );
  return realpath(checked(common, "git rev-parse --git-common-dir").slice(0, -1));
}

async function sessionCache(dir: string, signal?: AbortSignal) {
  const common = await commonDir(dir, signal);
  const key = createHash("sha256").update(common).digest("hex");
  return `worktrees-stale/${key}.json`;
}

async function cachedHint(cache: string): Promise<boolean | undefined> {
  const value = await readState(cache, { checkedAt: 0, hint: false });
  if (typeof value.checkedAt === "number" && Date.now() - value.checkedAt < CACHE_TTL) {
    return typeof value.hint === "boolean" ? value.hint : undefined;
  }
}

async function refreshSessionCache() {
  const cwd = process.cwd();
  const signal = AbortSignal.timeout(30_000);
  const cache = await sessionCache(cwd, signal);
  const release = await acquireInstallLock(claudePath("tmp", `${cache}.lock`)).catch((error) => {
    if (!(error instanceof InstallLockError)) throw error;
  });
  if (!release) return;
  try {
    if ((await cachedHint(cache)) !== undefined) return;
    let bytes = 0;
    const errors: string[] = [];
    try {
      for await (const { row } of scan([cwd], cwd, DEFAULT_DAYS, errors, signal)) {
        bytes += row.apparentBytes;
        if (bytes > HINT_BYTES) break;
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    const hint = bytes > HINT_BYTES;
    if (hint || (!signal.aborted && !errors.length)) {
      await writeState(cache, { checkedAt: Date.now(), hint });
    }
  } finally {
    await release();
  }
}

async function sessionStart() {
  const { cwd } = await readHookInput<{ cwd: unknown }>();
  const dir = typeof cwd === "string" && isAbsolute(cwd) ? cwd : process.cwd();
  const cache = await sessionCache(dir, AbortSignal.timeout(400));
  const hint = await cachedHint(cache);
  if (hint) {
    console.log(
      JSON.stringify({
        systemMessage:
          'Stale worktrees in this repo exceed 5 GiB apparent size. Run bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/worktrees-stale.ts" here.',
      }),
    );
  } else if (hint === undefined) {
    Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        `--config=${join(import.meta.dir, "..", "bunfig.toml")}`,
        import.meta.path,
        "--refresh-session-cache",
      ],
      { cwd: dir, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
    ).unref();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      root: { type: "string" },
      days: { type: "string", default: String(DEFAULT_DAYS) },
      remove: { type: "boolean" },
      json: { type: "boolean" },
    },
  });
  const days = Number(values.days);
  if (!/^\d+$/.test(values.days) || !Number.isSafeInteger(days)) {
    throw new Error("--days must be a non-negative integer");
  }
  const cwd = process.cwd();
  const root = values.root?.startsWith("~/") ? join(homedir(), values.root.slice(2)) : values.root;
  const rows: StaleWorktree[] = [];
  const errors: string[] = [];
  const candidates = [];
  try {
    for await (const { row, entry, base } of scan(
      root === undefined ? [cwd] : findRepos(resolve(root), errors),
      cwd,
      days,
      errors,
    )) {
      rows.push(row);
      if (values.remove) candidates.push({ row, entry, base });
    }
  } catch (error) {
    errors.push(errorMessage(error));
  }
  await removeBatch(candidates, errors);
  const totalApparentBytes = rows.reduce((total, row) => total + row.apparentBytes, 0);
  if (values.json) {
    console.log(JSON.stringify({ worktrees: rows, totalApparentBytes, errors }));
  } else {
    if (rows.length) {
      console.table(
        rows.map((row) => ({
          worktree: row.path,
          branch: row.branch ?? "(detached)",
          reason: row.reason,
          "apparent size": formatSize(row.apparentBytes),
          "build output (apparent)":
            Object.entries(row.buildOutput)
              .map(([dir, bytes]) => `${dir} ${formatSize(bytes)}`)
              .join(", ") || "—",
          ...(values.remove ? { removed: row.removed, "branch deleted": row.branchDeleted } : {}),
        })),
      );
    }
    console.log(
      `Total reclaimable (apparent size): ${formatSize(totalApparentBytes)}. APFS clones can share disk blocks.`,
    );
    for (const error of errors) console.error(error);
  }
  if (errors.length) process.exitCode = 1;
}

if (import.meta.main) {
  const mode = process.argv[2];
  const hook = mode === "--session-start" || mode === "--refresh-session-cache";
  try {
    if (mode === "--session-start") await sessionStart();
    else if (mode === "--refresh-session-cache") await refreshSessionCache();
    else await main();
  } catch (error) {
    if (!hook) {
      console.error(errorMessage(error));
      process.exitCode = 1;
    }
  }
}
