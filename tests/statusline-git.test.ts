// Unit tests for buildGitStatus (src/hooks/statusline.ts) — single-spawn
// `git status --porcelain=v2 --branch --untracked-files=no` parsing across
// clean, staged, unstaged, untracked-only, ahead/behind, detached HEAD,
// unborn branch, and non-repo directories.

import { afterAll, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildGitStatus } from "../src/hooks/statusline.ts";
import { git, makeRepo } from "./support/git.ts";
import { cleanup, sandbox } from "./support/tmp.ts";

const dirs: string[] = [];
async function track<T extends string>(dir: T): Promise<T> {
  dirs.push(dir);
  return dir;
}
afterAll(() => cleanup(...dirs));

function stripAnsi(text: string | null): string | null {
  if (text === null) return null;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 0x1b && text[i + 1] === "[") {
      const end = text.indexOf("m", i + 2);
      if (end !== -1) {
        i = end;
        continue;
      }
    }
    out += text[i];
  }
  return out;
}

describe("buildGitStatus", () => {
  test("non-repo directory returns null segment and inRepo=false", async () => {
    const dir = await track(await sandbox("cc-statusline-git-nonrepo"));
    expect(await buildGitStatus(dir)).toEqual({ segment: null, inRepo: false });
  });

  test("non-existent path returns null segment and inRepo=false", async () => {
    const dir = await track(await sandbox("cc-statusline-git-missing"));
    expect(await buildGitStatus(join(dir, "does-not-exist"))).toEqual({
      segment: null,
      inRepo: false,
    });
  });

  test("clean repository shows branch name without dirty marker", async () => {
    const repo = await track(await makeRepo("cc-statusline-git-clean"));
    await git(repo, ["checkout", "-q", "-B", "main"]);
    const result = await buildGitStatus(repo);
    expect(result.inRepo).toBe(true);
    expect(stripAnsi(result.segment)).toBe("main");
  });

  test("unstaged modification adds dirty marker", async () => {
    const repo = await track(
      await makeRepo("cc-statusline-git-unstaged", { uncommittedChange: "changed\n" }),
    );
    await git(repo, ["checkout", "-q", "-B", "main"]);
    const result = await buildGitStatus(repo);
    expect(result.inRepo).toBe(true);
    expect(stripAnsi(result.segment)).toBe("main✱");
  });

  test("staged modification adds dirty marker", async () => {
    const repo = await track(await makeRepo("cc-statusline-git-staged"));
    await git(repo, ["checkout", "-q", "-B", "main"]);
    await writeFile(join(repo, "staged.txt"), "new\n");
    await git(repo, ["add", "staged.txt"]);
    const result = await buildGitStatus(repo);
    expect(result.inRepo).toBe(true);
    expect(stripAnsi(result.segment)).toBe("main✱");
  });

  test("untracked files alone keep the working tree clean", async () => {
    const repo = await track(await makeRepo("cc-statusline-git-untracked"));
    await git(repo, ["checkout", "-q", "-B", "main"]);
    await writeFile(join(repo, "untracked.txt"), "scratch\n");
    const result = await buildGitStatus(repo);
    expect(result.inRepo).toBe(true);
    expect(stripAnsi(result.segment)).toBe("main");
  });

  test("detached HEAD returns null segment and inRepo=true", async () => {
    const repo = await track(await makeRepo("cc-statusline-git-detached"));
    await git(repo, ["checkout", "-q", "--detach"]);
    expect(await buildGitStatus(repo)).toEqual({ segment: null, inRepo: true });
  });

  test("unborn branch shows branch name and ignores untracked files", async () => {
    const repo = await track(await sandbox("cc-statusline-git-unborn"));
    await git(repo, ["init", "-q", "-b", "main"]);
    await writeFile(join(repo, "untracked.txt"), "scratch\n");
    const clean = await buildGitStatus(repo);
    expect(clean.inRepo).toBe(true);
    expect(stripAnsi(clean.segment)).toBe("main");

    await git(repo, ["add", "untracked.txt"]);
    const staged = await buildGitStatus(repo);
    expect(staged.inRepo).toBe(true);
    expect(stripAnsi(staged.segment)).toBe("main✱");
  });

  test("ahead, behind, and diverged branches render ↑ and ↓ indicators", async () => {
    const bare = await track(await sandbox("cc-statusline-git-bare"));
    await git(bare, ["init", "-q", "--bare", "-b", "main"]);

    const repoA = await track(await makeRepo("cc-statusline-git-a"));
    await git(repoA, ["checkout", "-q", "-B", "main"]);
    await git(repoA, ["remote", "add", "origin", bare]);
    await git(repoA, ["push", "-q", "-u", "origin", "main"]);

    // In sync with upstream -> no arrows.
    expect(stripAnsi((await buildGitStatus(repoA)).segment)).toBe("main");

    // Local commit ahead of upstream -> ↑.
    await writeFile(join(repoA, "ahead.txt"), "1\n");
    await git(repoA, ["add", "ahead.txt"]);
    await git(repoA, ["commit", "-q", "-m", "ahead"]);
    expect(stripAnsi((await buildGitStatus(repoA)).segment)).toBe("main↑");

    // Clone a second working tree to push a diverging commit to upstream.
    const repoB = await track(await sandbox("cc-statusline-git-b"));
    await git(repoB, ["clone", "-q", bare, "."]);
    await git(repoB, ["config", "user.email", "t@example.com"]);
    await git(repoB, ["config", "user.name", "Test"]);
    await writeFile(join(repoB, "remote.txt"), "2\n");
    await git(repoB, ["add", "remote.txt"]);
    await git(repoB, ["commit", "-q", "-m", "remote"]);
    await git(repoB, ["push", "-q", "origin", "main"]);

    // Fetch in repoA -> diverged (1 ahead, 1 behind) -> ↑↓.
    await git(repoA, ["fetch", "-q", "origin"]);
    expect(stripAnsi((await buildGitStatus(repoA)).segment)).toBe("main↑↓");

    // Reset repoA to initial commit -> behind only -> ↓.
    await git(repoA, ["reset", "-q", "--hard", "HEAD~1"]);
    expect(stripAnsi((await buildGitStatus(repoA)).segment)).toBe("main↓");
  });

  test("bare repository falls back to symbolic-ref and reports branch and inRepo=true", async () => {
    const bare = await track(await sandbox("cc-statusline-git-bare-fallback"));
    await git(bare, ["init", "-q", "--bare", "-b", "main"]);
    const result = await buildGitStatus(bare);
    expect(result.inRepo).toBe(true);
    expect(stripAnsi(result.segment)).toBe("main");

    // Detached HEAD in a bare repo -> null segment, inRepo=true.
    await writeFile(join(bare, "HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
    expect(await buildGitStatus(bare)).toEqual({ segment: null, inRepo: true });
  });
});
