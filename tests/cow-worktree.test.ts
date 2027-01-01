import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { constants, existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { cloneFile, createCowWorktree } from "../src/lib/cow-worktree.ts";

setDefaultTimeout(30_000);

const canClone = process.platform === "darwin" || process.platform === "linux";

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await Bun.$`git -C ${cwd} ${args}`.quiet()).text().trim();
}

async function fixtureCopy(sources: string[], destination: string, recursive: boolean) {
  if (recursive) {
    for (const source of sources)
      await cp(source, destination, { recursive, verbatimSymlinks: true });
    return;
  }
  for (const source of sources) await copyFile(source, join(destination, basename(source)));
}

describe.skipIf(!canClone)("copy-on-write checkout", () => {
  let temp: string;
  let root: string;
  let path: string;

  async function commit() {
    await git(root, "add", ".");
    await git(
      root,
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "fixture",
    );
  }

  beforeEach(async () => {
    temp = await realpath(await mkdtemp(join(tmpdir(), "cow-worktree-")));
    root = join(temp, "repo");
    path = join(temp, "checkout");
    await mkdir(root);
    await git(root, "init", "-q", "--template=");
    await writeFile(join(root, ".gitignore"), "node_modules/\n");
    await writeFile(join(root, "tracked.txt"), "commit\n");
    await writeFile(join(root, "bun.lock"), "root lock\n");
    await mkdir(join(root, "packages", "app"), { recursive: true });
    await writeFile(join(root, "packages", "app", "yarn.lock"), "workspace lock\n");
    await commit();
  });

  afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
  });

  async function seedDeps(dir: string) {
    const modules = join(root, dir, "node_modules");
    await mkdir(modules);
    await writeFile(join(modules, "dep.js"), "cached\n");
  }

  test("creates a clean checkout using the host cloner when the filesystem supports it", async () => {
    await seedDeps(".");
    await seedDeps("packages/app");
    const supported = await copyFile(
      join(root, "tracked.txt"),
      join(temp, "probe"),
      constants.COPYFILE_FICLONE_FORCE,
    ).then(
      () => true,
      () => false,
    );
    await createCowWorktree(root, path, ["--detach", path, "HEAD"]);
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("commit\n");
    expect(await git(path, "status", "--short")).toBe("");
    for (const dir of [".", "packages/app"]) {
      const dep = join(path, dir, "node_modules", "dep.js");
      expect(existsSync(dep)).toBe(supported);
      if (supported) expect(await readFile(dep, "utf8")).toBe("cached\n");
    }
  });

  test("replaces content cloned after the source changes and skips a dirty source", async () => {
    await writeFile(join(root, "dirty.txt"), "original\n");
    await commit();
    await writeFile(join(root, "dirty.txt"), "dirty\n");
    const copied: string[] = [];
    let cleanInode: number | undefined;
    await createCowWorktree(
      root,
      path,
      ["--detach", path, "HEAD"],
      async (sources, destination, recursive) => {
        copied.push(...sources);
        if (sources.includes(join(root, "tracked.txt"))) {
          await writeFile(join(root, "tracked.txt"), "wrong!\n");
        }
        await fixtureCopy(sources, destination, recursive);
        if (sources.includes(join(root, ".gitignore"))) {
          cleanInode = (await lstat(join(destination, ".gitignore"))).ino;
        }
      },
    );
    expect(copied).toContain(join(root, "tracked.txt"));
    expect(copied).not.toContain(join(root, "dirty.txt"));
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("commit\n");
    expect(await readFile(join(path, "dirty.txt"), "utf8")).toBe("original\n");
    expect(cleanInode).toBe((await lstat(join(path, ".gitignore"))).ino);
    expect(await git(path, "status", "--short")).toBe("");
  });

  test("retries a failed batch with a plain checkout on the requested branch", async () => {
    const missing = join(temp, "missing");
    await git(root, "worktree", "add", "--detach", missing, "HEAD");
    await rm(missing, { recursive: true });
    let attempts = 0;
    await createCowWorktree(root, path, ["-b", "worktree-retry", path, "HEAD"], async (...args) => {
      attempts++;
      await fixtureCopy(...args);
      if (attempts === 2) throw new Error("injected clone failure");
    });
    expect(attempts).toBe(2);
    expect(await git(path, "branch", "--show-current")).toBe("worktree-retry");
    expect(await git(path, "status", "--short")).toBe("");
    const registered = await git(root, "worktree", "list", "--porcelain");
    expect(registered).toContain(`worktree ${missing}\n`);
    expect(registered.match(/^worktree /gm)).toHaveLength(3);
  });

  test("clones matching workspace dependencies and skips a root with any lockfile mismatch", async () => {
    await seedDeps(".");
    await seedDeps("packages/app");
    await writeFile(join(root, "package-lock.json"), "different root lock\n");
    await createCowWorktree(root, path, ["--detach", path, "HEAD"], fixtureCopy);
    expect(existsSync(join(path, "node_modules"))).toBe(false);
    expect(await readFile(join(path, "packages", "app", "node_modules", "dep.js"), "utf8")).toBe(
      "cached\n",
    );
  });

  test("lets Git write tracked symlinks and skips a linked dependency directory", async () => {
    const outside = join(temp, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "dep.js"), "outside\n");
    await symlink("tracked.txt", join(root, "tracked-link"));
    await commit();
    await symlink(outside, join(root, "node_modules"));
    const copied: string[] = [];
    await createCowWorktree(root, path, ["--detach", path, "HEAD"], async (...args) => {
      copied.push(...args[0]);
      await fixtureCopy(...args);
    });
    expect(copied).not.toContain(join(root, "tracked-link"));
    expect(copied).not.toContain(join(root, "node_modules"));
    expect((await lstat(join(path, "tracked-link"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(path, "tracked-link"))).toBe("tracked.txt");
    expect(existsSync(join(path, "node_modules"))).toBe(false);
    expect(await git(path, "status", "--short")).toBe("");
  });

  test("preserves nested directories, executable bit (0o755), and read-only (0o444) files", async () => {
    const supported = await copyFile(
      join(root, "tracked.txt"),
      join(temp, "probe-modes"),
      constants.COPYFILE_FICLONE_FORCE,
    ).then(
      () => true,
      () => false,
    );
    await mkdir(join(root, "a", "b", "c", "d"), { recursive: true });
    await writeFile(join(root, "a", "b", "c", "d", "deep.txt"), "deep\n");
    await mkdir(join(root, "bin"), { recursive: true });
    await writeFile(join(root, "bin", "run.sh"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(root, "docs", "readonly.txt"), "frozen\n");
    await commit();
    await chmod(join(root, "docs", "readonly.txt"), 0o444);

    try {
      await createCowWorktree(root, path, ["--detach", path, "HEAD"]);
      expect(await readFile(join(path, "a", "b", "c", "d", "deep.txt"), "utf8")).toBe("deep\n");
      expect(await readFile(join(path, "bin", "run.sh"), "utf8")).toBe("#!/bin/sh\necho ok\n");
      expect(await readFile(join(path, "docs", "readonly.txt"), "utf8")).toBe("frozen\n");
      expect((await lstat(join(path, "bin", "run.sh"))).mode & 0o777).toBe(0o755);
      if (supported) {
        expect((await lstat(join(path, "docs", "readonly.txt"))).mode & 0o777).toBe(0o444);
      }
      expect(await git(path, "status", "--short")).toBe("");
    } finally {
      await chmod(join(root, "docs", "readonly.txt"), 0o644).catch(() => {});
      await chmod(join(path, "docs", "readonly.txt"), 0o644).catch(() => {});
    }
  });

  test("rejects symlinks escaping repo root and preserves relative and broken tracked symlinks", async () => {
    const outside = join(temp, "outside-escape");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "inner.txt"), "outside-secret\n");
    await writeFile(join(outside, "target.txt"), "escape-secret\n");

    await mkdir(join(root, "nested"), { recursive: true });
    await writeFile(join(root, "nested", "inner.txt"), "committed-inner\n");
    await mkdir(join(root, "links"), { recursive: true });
    await symlink("../tracked.txt", join(root, "links", "relative"));
    await symlink("does-not-exist", join(root, "links", "broken"));
    await commit();

    // Replace tracked directory with a symlink escaping the repo root.
    await rm(join(root, "nested"), { recursive: true, force: true });
    await symlink(outside, join(root, "nested"));

    const copied: string[] = [];
    await createCowWorktree(root, path, ["--detach", path, "HEAD"], async (...args) => {
      copied.push(...args[0]);
      await fixtureCopy(...args);
    });

    // The symlinked directory escaping root must be skipped by localFile validation.
    expect(copied).not.toContain(join(root, "nested", "inner.txt"));
    expect((await lstat(join(path, "nested"))).isDirectory()).toBe(true);
    expect((await lstat(join(path, "nested"))).isSymbolicLink()).toBe(false);
    expect(await readFile(join(path, "nested", "inner.txt"), "utf8")).toBe("committed-inner\n");
    expect(await readFile(join(outside, "inner.txt"), "utf8")).toBe("outside-secret\n");

    // Relative and broken tracked symlinks are preserved verbatim.
    expect((await lstat(join(path, "links", "relative"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(path, "links", "relative"))).toBe("../tracked.txt");
    expect((await lstat(join(path, "links", "broken"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(path, "links", "broken"))).toBe("does-not-exist");
    expect(await git(path, "status", "--short")).toBe("");
  });

  test("falls back cleanly when host CoW returns ENOTSUP and skips node_modules", async () => {
    await seedDeps(".");
    await createCowWorktree(root, path, ["--detach", path, "HEAD"], async () => {
      const error = new Error("Operation not supported") as NodeJS.ErrnoException;
      error.code = "ENOTSUP";
      throw error;
    });
    expect(await readFile(join(path, "tracked.txt"), "utf8")).toBe("commit\n");
    expect(existsSync(join(path, "node_modules"))).toBe(false);
    expect(await git(path, "status", "--short")).toBe("");
  });

  test("recovers cleanly when a tracked file is deleted before or during cloning", async () => {
    await writeFile(join(root, "vanish-before.txt"), "before\n");
    await writeFile(join(root, "vanish-during.txt"), "during\n");
    await commit();

    // Deleted before createCowWorktree runs: excluded by status + localFile, restored by Git.
    await unlink(join(root, "vanish-before.txt"));
    await createCowWorktree(root, path, ["--detach", path, "HEAD"]);
    expect(await readFile(join(path, "vanish-before.txt"), "utf8")).toBe("before\n");
    expect(await readFile(join(path, "vanish-during.txt"), "utf8")).toBe("during\n");
    expect(await git(path, "status", "--short")).toBe("");

    // Also test deletion race directly inside cloneFile (source disappears between lstat and copy).
    const dstMissing = join(temp, "missing-dest.txt");
    await cloneFile(join(temp, "does-not-exist.txt"), dstMissing);
    expect(existsSync(dstMissing)).toBe(false);

    const raceSrc = join(temp, "race-src.txt");
    const raceDst = join(temp, "race-dst.txt");
    await writeFile(raceSrc, "ephemeral\n");
    await cloneFile(raceSrc, raceDst, async (src) => {
      await unlink(src);
      const error = new Error("ENOENT") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    });
    expect(existsSync(raceDst)).toBe(false);
  });

  test("cloneFile preserves symlinks verbatim, modes, existing destinations, and non-CoW fallbacks", async () => {
    const srcDir = join(temp, "cf-src");
    const dstDir = join(temp, "cf-dst");
    await mkdir(srcDir, { recursive: true });
    await mkdir(dstDir, { recursive: true });

    // Executable (0o755) and read-only (0o444) files
    const execSrc = join(srcDir, "tool.sh");
    const roSrc = join(srcDir, "const.txt");
    await writeFile(execSrc, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(roSrc, "immutable\n", { mode: 0o444 });
    try {
      await cloneFile(execSrc, join(dstDir, "tool.sh"));
      await cloneFile(roSrc, join(dstDir, "const.txt"));
      expect((await lstat(join(dstDir, "tool.sh"))).mode & 0o777).toBe(0o755);
      expect((await lstat(join(dstDir, "const.txt"))).mode & 0o777).toBe(0o444);

      // Overwriting an existing read-only destination succeeds by unlinking first.
      await cloneFile(execSrc, join(dstDir, "const.txt"));
      expect(await readFile(join(dstDir, "const.txt"), "utf8")).toBe("#!/bin/sh\nexit 0\n");

      // Overwriting an existing destination symlink does NOT follow the link to the outside target.
      const outside = join(temp, "outside-target.txt");
      await writeFile(outside, "untouched\n");
      const dstLink = join(dstDir, "existing-link");
      await symlink(outside, dstLink);
      await cloneFile(execSrc, dstLink);
      expect((await lstat(dstLink)).isSymbolicLink()).toBe(false);
      expect(await readFile(outside, "utf8")).toBe("untouched\n");

      // Relative and broken source symlinks are preserved verbatim without dereferencing.
      const relSym = join(srcDir, "rel-sym");
      const brokenSym = join(srcDir, "broken-sym");
      await symlink("../const.txt", relSym);
      await symlink("missing-target", brokenSym);
      await cloneFile(relSym, join(dstDir, "rel-sym"));
      await cloneFile(brokenSym, join(dstDir, "broken-sym"));
      expect((await lstat(join(dstDir, "rel-sym"))).isSymbolicLink()).toBe(true);
      expect(await readlink(join(dstDir, "rel-sym"))).toBe("../const.txt");
      expect((await lstat(join(dstDir, "broken-sym"))).isSymbolicLink()).toBe(true);
      expect(await readlink(join(dstDir, "broken-sym"))).toBe("missing-target");

      // Non-CoW fallback for EXDEV, ENOTSUP, ENOSYS, EOPNOTSUPP preserves content and mode.
      for (const code of ["EXDEV", "ENOTSUP", "ENOSYS", "EOPNOTSUPP"]) {
        const out = join(dstDir, `fallback-${code}.sh`);
        let calls = 0;
        await cloneFile(execSrc, out, async (src, dst, mode) => {
          calls++;
          if (mode !== undefined && (mode & constants.COPYFILE_FICLONE) !== 0) {
            const error = new Error(code) as NodeJS.ErrnoException;
            error.code = code;
            throw error;
          }
          await copyFile(src, dst, mode);
        });
        expect(calls).toBe(2);
        expect(await readFile(out, "utf8")).toBe("#!/bin/sh\nexit 0\n");
        expect((await lstat(out)).mode & 0o777).toBe(0o755);
      }

      // Missing destination parent directory still surfaces ENOENT (does not silently swallow).
      await expect(cloneFile(execSrc, join(dstDir, "no-such-dir", "tool.sh"))).rejects.toThrow();
    } finally {
      await chmod(roSrc, 0o644).catch(() => {});
      await chmod(join(dstDir, "const.txt"), 0o644).catch(() => {});
    }
  });

  test("stress test: 500 dirs / 2,000 files synthetic repo maintains exact tree, content, mode, and symlink parity", async () => {
    const dirCount = 500;
    const fileCount = 2000;
    const dirs: string[] = [];
    for (let d = 0; d < dirCount; d++) {
      const relDir = join("tree", `g${String(Math.floor(d / 25)).padStart(2, "0")}`, `d${d}`);
      dirs.push(relDir);
      await mkdir(join(root, relDir), { recursive: true });
    }

    const expectedFiles: { rel: string; content: string; exec: boolean }[] = [];
    for (let start = 0; start < fileCount; start += 64) {
      const end = Math.min(start + 64, fileCount);
      const jobs: Promise<void>[] = [];
      for (let i = start; i < end; i++) {
        const relDir = dirs[i % dirs.length] ?? "tree/g00/d0";
        const exec = i % 100 === 0;
        const rel = join(relDir, `f-${i}.${exec ? "sh" : "txt"}`);
        const content = `file-${i}-in-${relDir}\n`;
        expectedFiles.push({ rel, content, exec });
        jobs.push(writeFile(join(root, rel), content, { mode: exec ? 0o755 : 0o644 }));
      }
      await Promise.all(jobs);
    }
    await symlink("tree/g00/d0/f-0.sh", join(root, "stress-rel-link"));
    await symlink("nonexistent/target", join(root, "stress-broken-link"));
    await commit();

    await createCowWorktree(root, path, ["--detach", path, "HEAD"]);
    expect(await git(path, "status", "--short")).toBe("");

    // Walk full worktree file tree (excluding .git) and verify exact parity with root.
    async function walk(base: string, rel = ""): Promise<string[]> {
      const out: string[] = [];
      const entries = await readdir(join(base, rel), { withFileTypes: true });
      for (const item of entries) {
        if (item.name === ".git") continue;
        const next = rel ? join(rel, item.name) : item.name;
        if (item.isDirectory()) {
          out.push(...(await walk(base, next)));
        } else {
          out.push(next);
        }
      }
      return out;
    }

    const [rootTree, wtTree] = await Promise.all([walk(root), walk(path)]);
    expect(wtTree.sort()).toEqual(rootTree.sort());

    // Verify all 2,000 files for content and executable mode parity.
    for (let start = 0; start < expectedFiles.length; start += 64) {
      const slice = expectedFiles.slice(start, start + 64);
      await Promise.all(
        slice.map(async ({ rel, content, exec }) => {
          const full = join(path, rel);
          const st = await lstat(full);
          expect(st.isFile()).toBe(true);
          if (exec) expect(st.mode & 0o111).not.toBe(0);
          expect(await readFile(full, "utf8")).toBe(content);
        }),
      );
    }

    expect((await lstat(join(path, "stress-rel-link"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(path, "stress-rel-link"))).toBe("tree/g00/d0/f-0.sh");
    expect((await lstat(join(path, "stress-broken-link"))).isSymbolicLink()).toBe(true);
    expect(await readlink(join(path, "stress-broken-link"))).toBe("nonexistent/target");
  });
});
