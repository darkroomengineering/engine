import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sha256 } from "../src/lib/platform.ts";
import { repositoryState } from "../src/lib/review-reuse.ts";
import { envWithoutPath } from "./support/portable-process.ts";

const LIB = resolve(import.meta.dir, "../src/lib/review-reuse.ts");

async function git(cwd: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn(
    [
      "git",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.org",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    {
      cwd,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exit !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trim();
}

async function runDriver(home: string, cwd: string, code: string): Promise<string> {
  const driver = join(home, `driver-${crypto.randomUUID()}.ts`);
  await writeFile(driver, code);
  try {
    const proc = Bun.spawn([process.execPath, "--no-env-file", driver], {
      cwd,
      env: {
        ...envWithoutPath(),
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        CC_SETTINGS_HOME: home,
        ENGINE_RUN_LEDGER_RUN_ID: undefined,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exit !== 0) throw new Error(`driver exited ${exit}: ${stderr}`);
    return stdout.trim();
  } finally {
    await rm(driver, { force: true });
  }
}

describe("review-reuse unit parity", () => {
  test("pruneExpired handles 200 mixed live, expired, corrupt, and non-json entries", async () => {
    const home = await mkdtemp(join(tmpdir(), "review-reuse-prune-"));
    const repo = join(home, "repo");
    const store = join(home, "state", "independent-review");
    try {
      await mkdir(repo, { recursive: true });
      await mkdir(store, { recursive: true });
      await git(repo, "init", "-q", "-b", "main");
      await writeFile(join(repo, "a.ts"), "export const a = 1;\n");
      await git(repo, "add", ".");
      await git(repo, "commit", "-qm", "init");
      await git(repo, "config", "--local", "darkroom.reviewReuse", "public");

      const repoHash = sha256(await realpath(join(repo, ".git")));
      const freshIso = new Date().toISOString();
      const expiredIso = new Date(Date.now() - 45 * 60_000).toISOString();

      const expectedLive = new Set<string>();
      for (let i = 0; i < 200; i++) {
        const key = sha256(`prune-entry-${i}`);
        const name = `${key}.json`;
        if (i < 60) {
          // Live valid entries
          expectedLive.add(name);
          await writeFile(
            join(store, name),
            JSON.stringify({
              version: 2,
              key,
              repository: repoHash,
              provider: "gemini",
              output: `finding ${i}`,
              createdAt: freshIso,
            }),
          );
        } else if (i < 160) {
          // Expired valid entries
          await writeFile(
            join(store, name),
            JSON.stringify({
              version: 2,
              key,
              repository: repoHash,
              provider: "gemini",
              output: `expired ${i}`,
              createdAt: expiredIso,
            }),
          );
        } else if (i < 185) {
          // Corrupt JSON
          await writeFile(join(store, name), "{not valid json");
        } else {
          // Invalid schema version
          await writeFile(join(store, name), JSON.stringify({ version: 1, key }));
        }
      }
      // Non-.json file must be untouched
      await writeFile(
        join(store, "keep.claim"),
        JSON.stringify({ pid: 999999, token: "t", startedAt: 0 }),
      );

      const newKey = sha256("newly-published-review");
      expectedLive.add(`${newKey}.json`);

      await runDriver(
        home,
        repo,
        `import { acquireReview } from ${JSON.stringify(LIB)};
const acquired = await acquireReview(${JSON.stringify(newKey)}, ${JSON.stringify(repoHash)}, {
  fresh: true,
  claimTtlMs: 60_000,
  usable: async () => true,
});
if (acquired.kind !== "claimed") throw new Error("expected claimed");
await acquired.settle({ provider: "gemini", model: "synthetic", output: "clean finding" });
`,
      );

      const remaining = (await readdir(store)).sort();
      const remainingJson = remaining.filter((n) => n.endsWith(".json"));
      expect(remainingJson).toEqual([...expectedLive].sort());
      expect(remaining).toContain("keep.claim");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  test("forgetRepository deletes 200 matching and corrupt entries while preserving other repositories", async () => {
    const home = await mkdtemp(join(tmpdir(), "review-reuse-forget-"));
    const repo = join(home, "repo");
    const store = join(home, "state", "independent-review");
    try {
      await mkdir(repo, { recursive: true });
      await mkdir(store, { recursive: true });
      await git(repo, "init", "-q", "-b", "main");
      await writeFile(join(repo, "a.ts"), "export const a = 1;\n");
      await git(repo, "add", ".");
      await git(repo, "commit", "-qm", "init");
      // Intentionally NOT opted in -> reviewOnce calls forgetRepository

      const thisRepoHash = sha256(await realpath(join(repo, ".git")));
      const otherRepoHash = sha256("/some/other/repo/.git");
      const freshIso = new Date().toISOString();

      const expectedOther = new Set<string>();
      for (let i = 0; i < 200; i++) {
        const key = sha256(`forget-entry-${i}`);
        const name = `${key}.json`;
        if (i < 70) {
          expectedOther.add(name);
          await writeFile(
            join(store, name),
            JSON.stringify({
              version: 2,
              key,
              repository: otherRepoHash,
              provider: "gemini",
              output: `other ${i}`,
              createdAt: freshIso,
            }),
          );
        } else if (i < 170) {
          await writeFile(
            join(store, name),
            JSON.stringify({
              version: 2,
              key,
              repository: thisRepoHash,
              provider: "gemini",
              output: `declined ${i}`,
              createdAt: freshIso,
            }),
          );
        } else {
          await writeFile(join(store, name), "corrupt{{");
        }
      }
      await writeFile(join(store, "unrelated.note"), "keep");

      await runDriver(
        home,
        repo,
        `import { reviewOnce } from ${JSON.stringify(LIB)};
const res = await reviewOnce({
  scope: { kind: "staged" },
  fresh: false,
  author: "codex",
  excluded: ["claude"],
  reviewers: [{ family: "gemini", model: "synthetic" }],
  prompt: "p",
  snapshotDigest: "a".repeat(64),
  policySources: [],
  claimTtlMs: 60_000,
  eligible: async () => true,
  run: async () => ({ provider: "gemini", model: "synthetic", output: "direct" }),
});
if (res.reused) throw new Error("should not reuse");
`,
      );

      const remaining = (await readdir(store)).sort();
      const remainingJson = remaining.filter((n) => n.endsWith(".json"));
      expect(remainingJson).toEqual([...expectedOther].sort());
      expect(remaining).toContain("unrelated.note");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  test("repositoryState matches git facts across normal, base, detached HEAD, unborn, and error cases", async () => {
    const base = await mkdtemp(join(tmpdir(), "review-reuse-state-"));
    const repo = join(base, "repo");
    const unborn = join(base, "unborn");
    const nonGit = join(base, "not-a-repo");
    const savedCwd = process.cwd();
    try {
      await mkdir(repo, { recursive: true });
      await mkdir(unborn, { recursive: true });
      await mkdir(nonGit, { recursive: true });

      await git(repo, "init", "-q", "-b", "main");
      await writeFile(join(repo, "a.ts"), "export const a = 1;\n");
      await git(repo, "add", ".");
      await git(repo, "commit", "-qm", "base");
      const baseCommit = await git(repo, "rev-parse", "HEAD");
      await git(repo, "checkout", "-qb", "feature");
      await writeFile(join(repo, "a.ts"), "export const a = 2;\n");
      await git(repo, "commit", "-qam", "feature");
      const headCommit = await git(repo, "rev-parse", "HEAD");
      const expectedRepo = await realpath(join(repo, ".git"));

      process.chdir(repo);
      expect(await repositoryState({ kind: "staged" })).toEqual({
        repository: expectedRepo,
        head: headCommit,
      });
      expect(await repositoryState({ kind: "base", branch: "main" })).toEqual({
        repository: expectedRepo,
        head: headCommit,
        base: { ref: "main", commit: baseCommit, mergeBase: baseCommit },
      });

      // Detached HEAD
      await git(repo, "checkout", "-q", "--detach", headCommit);
      expect(await repositoryState({ kind: "staged" })).toEqual({
        repository: expectedRepo,
        head: headCommit,
      });
      expect(await repositoryState({ kind: "base", branch: "main" })).toEqual({
        repository: expectedRepo,
        head: headCommit,
        base: { ref: "main", commit: baseCommit, mergeBase: baseCommit },
      });

      // Invalid / flag-like base branch must throw
      await expect(repositoryState({ kind: "base", branch: "no-such-branch" })).rejects.toThrow();
      await expect(repositoryState({ kind: "base", branch: "--all" })).rejects.toThrow();

      // Unborn repository (no commits yet)
      await git(unborn, "init", "-q", "-b", "main");
      const expectedUnborn = await realpath(join(unborn, ".git"));
      process.chdir(unborn);
      expect(await repositoryState({ kind: "staged" })).toEqual({
        repository: expectedUnborn,
        head: "unborn",
      });
      await expect(repositoryState({ kind: "base", branch: "main" })).rejects.toThrow();

      // Outside a Git repository
      process.chdir(nonGit);
      await expect(repositoryState({ kind: "staged" })).rejects.toThrow();
    } finally {
      process.chdir(savedCwd);
      await rm(base, { recursive: true, force: true });
    }
  }, 30_000);
});
