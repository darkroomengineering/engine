import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  opendir,
  readdir,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { measure, removeBatch, scan } from "../src/scripts/worktrees-stale.ts";

const SCRIPT = join(import.meta.dir, "../src/scripts/worktrees-stale.ts");
let root: string;
let repo: string;
let home: string;

async function git(cwd: string, args: string[], date?: string) {
  const result =
    await Bun.$`git -C ${cwd} -c user.name=Test -c user.email=test@example.com -c commit.gpgsign=false -c core.hooksPath=/dev/null ${args}`
      .env({ ...process.env, ...(date && { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date }) })
      .quiet();
  return result.text().trim();
}

async function run(
  args: string[],
  cwd = repo,
  input?: Record<string, unknown>,
  bunArgs: string[] = [],
) {
  const proc = Bun.spawn([process.execPath, ...bunArgs, SCRIPT, ...args], {
    cwd,
    env: { ...process.env, HOME: home, USERPROFILE: home, CC_SETTINGS_HOME: join(home, ".claude") },
    stdin: input ? new Blob([JSON.stringify(input)]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    proc.stdout.text(),
    proc.stderr.text(),
    proc.exited,
  ]);
  return { stdout, stderr, exit };
}

async function report(args: string[] = [], cwd = repo) {
  const { stdout, stderr, exit } = await run(["--json", ...args], cwd);
  expect(exit, stderr || stdout).toBe(0);
  const parsed = JSON.parse(stdout);
  expect(parsed.errors).toEqual([]);
  return parsed;
}

async function add(name: string, ...args: string[]) {
  const path = join(root, name);
  await git(repo, ["worktree", "add", ...args, path]);
  return path;
}

async function trackOwnBranch(name: string) {
  await git(repo, ["config", `branch.${name}.remote`, "origin"]);
  await git(repo, ["config", `branch.${name}.merge`, `refs/heads/${name}`]);
}

describe.skipIf(process.platform === "win32")("stale worktrees (lsof)", () => {
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "cc-worktrees-stale-")));
    repo = join(root, "group", "repo");
    home = join(root, "home");
    await mkdir(home);
    await mkdir(repo, { recursive: true });
    await git(repo, ["init", "-b", "trunk"]);
    await writeFile(join(repo, ".gitignore"), "node_modules/\nbuild/\nworktrees/\n");
    await git(repo, ["add", ".gitignore"]);
    await git(repo, ["commit", "-m", "base"]);
    await git(repo, ["remote", "add", "origin", "file:///not-fetched"]);
    await git(repo, ["update-ref", "refs/remotes/origin/trunk", "HEAD"]);
    await git(repo, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk"]);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("reports merged worktrees and sizes through the current repo and --root", async () => {
    const merged = await add("merged with spaces", "-b", "merged");
    await writeFile(join(merged, "source"), "tracked");
    await git(merged, ["add", "source"]);
    await git(merged, ["commit", "-m", "topic"]);
    await git(repo, ["update-ref", "refs/remotes/origin/trunk", "merged"]);
    await mkdir(join(merged, "packages", "web", "node_modules"), { recursive: true });
    await writeFile(join(merged, "packages", "web", "node_modules", "artifact"), "x".repeat(4096));
    const { worktrees, totalApparentBytes } = await report();
    expect(worktrees).toEqual([
      expect.objectContaining({
        path: merged,
        branch: "merged",
        reason: "merged",
        apparentBytes: totalApparentBytes,
        buildOutput: { [join("packages", "web", "node_modules")]: expect.any(Number) },
      }),
    ]);
    expect(
      worktrees[0].buildOutput[join("packages", "web", "node_modules")],
    ).toBeGreaterThanOrEqual(4096);
    expect(await report(["--root", root], root)).toEqual(await report());
    expect((await run([])).stdout).toContain("Total reclaimable (apparent size)");
  }, 30_000);

  test("reports detached worktrees only when a persistent ref contains their HEAD", async () => {
    const unreachable = await add("unreachable", "--detach");
    await git(
      unreachable,
      ["commit", "--allow-empty", "-m", "only on detached HEAD"],
      "2000-01-01T00:00:00Z",
    );
    const reachable = await add("reachable", "--detach");

    expect((await report()).worktrees).toEqual([
      expect.objectContaining({ path: reachable, reason: "detached" }),
    ]);
  }, 30_000);

  test("keeps ignored dotenv files and removes worktrees with only disposable ignored paths", async () => {
    await writeFile(join(repo, ".git", "info", "exclude"), ".env\n");
    const protectedPath = await add("dotenv", "-b", "dotenv");
    const dotenv = join(protectedPath, ".env");
    await writeFile(dotenv, "LOCAL_SETTING=keep\n");
    const disposable = await add("dependencies", "-b", "dependencies");
    await mkdir(join(disposable, "node_modules"));
    await writeFile(join(disposable, "node_modules", "artifact"), "cache\n");

    expect((await report()).worktrees).toEqual([expect.objectContaining({ path: disposable })]);
    expect((await report(["--remove"])).worktrees).toEqual([
      expect.objectContaining({ path: disposable, removed: true }),
    ]);
    expect(existsSync(dotenv)).toBe(true);
    expect(existsSync(disposable)).toBe(false);
  }, 30_000);

  test("removes clean stale worktrees and only deletes branches merged into the default ref", async () => {
    const merged = await add("merged", "-b", "merged=topic");
    await git(merged, ["commit", "--allow-empty", "-m", "remote-merged"]);
    await trackOwnBranch("merged=topic");
    await git(repo, ["update-ref", "refs/remotes/origin/trunk", "merged=topic"]);
    const dirty = await add("dirty", "-b", "dirty");
    await writeFile(join(dirty, ".gitignore"), "edited\n");
    const untracked = await add("untracked", "-b", "untracked");
    await git(untracked, ["config", "status.showUntrackedFiles", "no"]);
    await writeFile(join(untracked, "untracked"), "keep");
    const busy = await add("busy", "-b", "busy");
    await mkdir(join(busy, "build", "cwd\nwith unicode é"), { recursive: true });
    const detached = await add("detached", "--detach");
    const prunable = await add("prunable", "-b", "prunable");
    await rm(prunable, { recursive: true });
    const stale = await add("old", "-b", "old");
    await git(stale, ["commit", "--allow-empty", "-m", "unmerged"], "2000-01-01T00:00:00Z");
    const current = await add("current", "-b", "current");
    await git(current, ["commit", "--allow-empty", "-m", "recent"]);
    const locked = await add("locked", "--detach", "--lock");
    const gone = await add("gone", "-b", "gone");
    await git(gone, ["commit", "--allow-empty", "-m", "remote removed"]);
    await trackOwnBranch("gone");
    const spare = await add("spare", "--detach");
    await git(repo, ["config", "cow.base", spare]);
    const nested = await add("nested", "--detach");
    const nestedRepo = join(nested, "build", "checkout");
    await mkdir(nestedRepo, { recursive: true });
    await git(nestedRepo, ["init"]);

    const proc = Bun.spawn(["sleep", "120"], { cwd: join(busy, "build", "cwd\nwith unicode é") });
    try {
      const scanned = await report(["--days", "99999"]);
      expect(scanned.worktrees).not.toContainEqual(expect.objectContaining({ path: stale }));
      const { worktrees } = await report(["--remove", "--root", root], root);
      expect(worktrees).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: merged, removed: true, branchDeleted: true }),
          expect.objectContaining({ path: prunable, removed: true, branchDeleted: true }),
          expect.objectContaining({ path: detached, removed: true, branchDeleted: false }),
          expect.objectContaining({ path: stale, removed: true, branchDeleted: false }),
          expect.objectContaining({
            path: gone,
            reason: "upstream gone",
            removed: true,
            branchDeleted: false,
          }),
        ]),
      );
      expect(worktrees).toHaveLength(5);
      for (const path of [merged, detached, stale, gone]) expect(existsSync(path)).toBe(false);
      for (const path of [repo, dirty, untracked, busy, current, locked, spare, nestedRepo]) {
        expect(existsSync(path)).toBe(true);
      }
      const branches = (
        await git(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"])
      ).split("\n");
      expect(branches).toEqual(["busy", "current", "dirty", "gone", "old", "trunk", "untracked"]);
    } finally {
      proc.kill();
      await proc.exited;
    }
  }, 75_000);

  test("SessionStart hints above 5 GiB apparent size in the payload repo", async () => {
    const stale = await add("large", "-b", "large");
    await mkdir(join(stale, "build"));
    const artifact = join(stale, "build", "sparse");
    await writeFile(artifact, "");
    await truncate(artifact, 5 * 1024 ** 3);
    const cold = await run(["--session-start"], root, { cwd: repo });
    expect(cold).toEqual({ exit: 0, stdout: "", stderr: "" });
    let hint = "";
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !hint) {
      await Bun.sleep(250);
      hint = (await run(["--session-start"], root, { cwd: repo })).stdout;
    }
    expect(hint.trim().split("\n")).toHaveLength(1);
    const { systemMessage } = JSON.parse(hint);
    expect(systemMessage).toContain(
      'bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/worktrees-stale.ts"',
    );
    expect(systemMessage).not.toContain("bun run worktrees:stale");
    expect(existsSync(stale)).toBe(true);
  }, 25_000);

  test.each(["abort", "error"])(
    "SessionStart leaves no negative cache after a scan %s",
    async (failure) => {
      await add("stale", "-b", "stale");
      const preload = join(root, "fail-scan.ts");
      await writeFile(
        preload,
        `
      const failure = ${JSON.stringify(failure)};
      const controller = new AbortController();
      AbortSignal.timeout = () => controller.signal;
      const spawn = Bun.spawn;
      Bun.spawn = (args, options) => {
        if (!args.includes("worktree") || !args.includes("list")) return spawn(args, options);
        console.log("interrupting worktree scan");
        if (failure === "error") return spawn([process.execPath, "-e", "process.exit(1)"], options);
        const proc = spawn(args, options);
        controller.abort();
        return proc;
      };
        `,
      );

      expect(
        await run(["--refresh-session-cache"], repo, undefined, ["--preload", preload]),
      ).toEqual({
        exit: 0,
        stdout: "interrupting worktree scan\n",
        stderr: "",
      });
      const cache = join(home, ".claude", "tmp", "worktrees-stale");
      expect((await readdir(cache)).filter((name) => name.endsWith(".json"))).toEqual([]);
    },
    30_000,
  );

  test("measure() matches sequential byte-count oracle across nested dirs, symlinks, unreadable files, and nested .git", async () => {
    const target = join(root, "measure-fixture");
    await mkdir(join(target, "packages", "web", "node_modules", "pkg", "dist"), {
      recursive: true,
    });
    await mkdir(join(target, "src"), { recursive: true });
    await writeFile(join(target, "src", "index.ts"), "export const x = 1;\n");
    await writeFile(
      join(target, "packages", "web", "node_modules", "pkg", "index.js"),
      "a".repeat(2048),
    );
    await writeFile(
      join(target, "packages", "web", "node_modules", "pkg", "dist", "bundle.js"),
      "b".repeat(4096),
    );
    const unreadable = join(target, "src", "secret.bin");
    await writeFile(unreadable, "c".repeat(512));
    await chmod(unreadable, 0o000);
    // Symlinks to both a file and a directory (must NOT be followed).
    await symlink(join(target, "src", "index.ts"), join(target, "link-file"));
    await symlink(join(target, "packages"), join(target, "link-dir"));

    const buildDirs = new Set(["node_modules", ".next", "dist", "build", "target", ".turbo"]);
    async function sequentialOracle(base: string) {
      const buildOutput = new Map<string, number>();
      let nestedCheckout = false;
      async function walk(dir: string, dirBytes: number): Promise<number> {
        let bytes = dirBytes;
        for await (const entry of await opendir(dir)) {
          if (entry.name === ".git" && dir !== base) nestedCheckout = true;
          const child = join(dir, entry.name);
          const info = await lstat(child);
          const childBytes = info.isDirectory() ? await walk(child, info.size) : info.size;
          bytes += childBytes;
          if (info.isDirectory() && buildDirs.has(entry.name)) {
            buildOutput.set(relative(base, child), childBytes);
          }
        }
        return bytes;
      }
      const rootInfo = await lstat(base);
      return {
        apparentBytes: await walk(base, rootInfo.size),
        buildOutput: Object.fromEntries(
          [...buildOutput.entries()].sort(([a], [b]) => a.localeCompare(b)),
        ),
        nestedCheckout,
      };
    }

    try {
      const expected = await sequentialOracle(target);
      const actual = await measure(target);
      expect(actual).toEqual(expected);

      // Adding a nested .git file sets nestedCheckout=true.
      await writeFile(join(target, "src", ".git"), "gitdir: ../fake\n");
      const withNested = await measure(target);
      expect(withNested.nestedCheckout).toBe(true);
    } finally {
      await chmod(unreadable, 0o644).catch(() => {});
    }
  });

  test("measure() respects AbortSignal cleanly (pre-aborted and mid-walk)", async () => {
    const preAborted = new AbortController();
    preAborted.abort(new Error("pre-aborted"));
    await expect(measure(repo, preAborted.signal)).rejects.toThrow("pre-aborted");

    const tree = join(root, "abort-tree");
    await mkdir(tree, { recursive: true });
    for (let d = 0; d < 20; d++) {
      const sub = join(tree, `dir-${d}`);
      await mkdir(sub, { recursive: true });
      for (let f = 0; f < 50; f++) {
        await writeFile(join(sub, `f-${f}.txt`), "x");
      }
    }
    const mid = new AbortController();
    const promise = measure(tree, mid.signal);
    mid.abort(new Error("mid-walk abort"));
    await expect(promise).rejects.toThrow("mid-walk abort");
  });

  test("measure() handles a 5,000+ file directory tree accurately and quickly", async () => {
    const big = join(root, "big-tree");
    const dirs = 50;
    const filesPerDir = 105; // 5,250 files total
    await Promise.all(
      Array.from({ length: dirs }, async (_, d) => {
        const sub = d === 0 ? join(big, "node_modules", "pkg-0") : join(big, `pkg-${d}`);
        await mkdir(sub, { recursive: true });
        await Promise.all(
          Array.from({ length: filesPerDir }, (_, f) =>
            writeFile(join(sub, `file-${f}.js`), "0123456789"),
          ),
        );
      }),
    );

    const started = performance.now();
    const result = await measure(big);
    const elapsed = performance.now() - started;

    expect(result.nestedCheckout).toBe(false);
    expect(result.apparentBytes).toBeGreaterThanOrEqual(dirs * filesPerDir * 10);
    expect(result.buildOutput.node_modules).toBeGreaterThanOrEqual(filesPerDir * 10);
    expect(elapsed).toBeLessThan(10_000);
  }, 30_000);

  test("removeBatch() hoists processCwds() once across multiple removed worktrees", async () => {
    const wt1 = await add("batch-1", "-b", "batch-1");
    const wt2 = await add("batch-2", "-b", "batch-2");
    const wt3 = await add("batch-3", "-b", "batch-3");

    const scanErrors: string[] = [];
    const candidates = [];
    for await (const item of scan([repo], repo, 14, scanErrors)) {
      candidates.push(item);
    }
    expect(scanErrors).toEqual([]);
    expect(candidates).toHaveLength(3);

    let cwdCalls = 0;
    const removeErrors: string[] = [];
    await removeBatch(candidates, removeErrors, async () => {
      cwdCalls++;
      return [root];
    });
    expect(removeErrors).toEqual([]);
    expect(cwdCalls).toBe(1);
    expect(candidates.every((c) => c.row.removed)).toBe(true);
    for (const p of [wt1, wt2, wt3]) expect(existsSync(p)).toBe(false);
  }, 30_000);
});
