import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadRunState } from "../src/lib/blueprints.ts";
import {
  claimWriterScope,
  clearRepoContextCache,
  findPathOverlaps,
  inspectScopeStore,
  isPathCovered,
  normalizeRepoPath,
  pathsOverlap,
  reassignWriterScope,
  reconcileScopeEdits,
  releaseWriterScope,
  renewWriterScope,
  resolveRepoContext,
  restoreWriterScopeExpiry,
  withActiveScopeLock,
} from "../src/lib/writer-scope.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const BLUEPRINTS_SCRIPT = resolve(REPO_ROOT, "src/scripts/blueprints.ts");
const PROCESS_LEASE_SCRIPT = resolve(REPO_ROOT, "src/scripts/process-lease.ts");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "engine-writer-scope-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function git(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: {
      ...process.env,
      LC_ALL: "C",
      GIT_AUTHOR_NAME: "Synthetic Worker",
      GIT_AUTHOR_EMAIL: "synthetic@example.test",
      GIT_COMMITTER_NAME: "Synthetic Worker",
      GIT_COMMITTER_EMAIL: "synthetic@example.test",
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${exitCode}): ${stderr}`);
  }
  return stdout.trim();
}

async function createSyntheticRepoWithTwoWorktrees(baseDir: string): Promise<{
  mainRepo: string;
  wt1: string;
  wt2: string;
  baseSha: string;
}> {
  const mainRepo = join(baseDir, "repo-main");
  const wt1 = join(baseDir, "wt-1");
  const wt2 = join(baseDir, "wt-2");
  await mkdir(join(mainRepo, "src", "lib"), { recursive: true });
  await mkdir(join(mainRepo, "src", "lib2"), { recursive: true });
  await mkdir(join(mainRepo, "src", "ui"), { recursive: true });
  await mkdir(join(mainRepo, "docs"), { recursive: true });

  await git(mainRepo, ["init", "-q", "--template=", "-b", "main"]);
  await git(mainRepo, ["config", "user.name", "Synthetic Worker"]);
  await git(mainRepo, ["config", "user.email", "synthetic@example.test"]);
  await git(mainRepo, ["config", "commit.gpgsign", "false"]);

  await writeFile(join(mainRepo, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(join(mainRepo, "src", "b.ts"), "export const b = 2;\n");
  await writeFile(join(mainRepo, "src", "lib", "core.ts"), "export const core = true;\n");
  await writeFile(join(mainRepo, "src", "lib2", "other.ts"), "export const other = true;\n");
  await writeFile(join(mainRepo, "src", "ui", "view.ts"), "export const view = true;\n");
  await writeFile(join(mainRepo, "docs", "guide.md"), "# Guide\n");

  await git(mainRepo, ["add", "."]);
  await git(mainRepo, [
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    "chore: seed synthetic repo",
  ]);
  const baseSha = await git(mainRepo, ["rev-parse", "HEAD"]);

  await git(mainRepo, ["worktree", "add", "-q", "-b", "worker-1", wt1, "HEAD"]);
  await git(mainRepo, ["worktree", "add", "-q", "-b", "worker-2", wt2, "HEAD"]);

  return { mainRepo, wt1, wt2, baseSha };
}

async function runBlueprintsCli(
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, "--no-env-file", BLUEPRINTS_SCRIPT, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    ...(env ? { env } : {}),
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function runProcessLeaseCli(
  args: string[],
  cwd: string,
  leaseDir: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([process.execPath, "--no-env-file", PROCESS_LEASE_SCRIPT, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    env: {
      ...process.env,
      CC_PROCESS_LEASE_DIR: leaseDir,
    },
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("Path normalization, overlap detection, and cross-worktree equivalence", () => {
  test("normalizes relative, Windows, symlink, and cross-worktree paths and rejects escapes", async () => {
    await withTempDir(async (dir) => {
      const { mainRepo, wt1, wt2 } = await createSyntheticRepoWithTwoWorktrees(dir);
      const outsideFile = join(dir, "outside.txt");
      await writeFile(outsideFile, "secret\n");

      // In-repo file symlink, in-repo dir symlink, and escaping symlinks.
      await symlink("a.ts", join(wt1, "src", "alias-a.ts"));
      await symlink("lib", join(wt1, "src", "lib-link"));
      await symlink(outsideFile, join(wt1, "src", "escape.txt"));
      await symlink(dir, join(wt1, "src", "escape-dir"));

      const ctxMain = await resolveRepoContext(mainRepo);
      const ctx1 = await resolveRepoContext(wt1);
      const ctx2 = await resolveRepoContext(wt2);

      // All linked worktrees share one canonical repoId and common store path.
      expect(ctx1.isGitRepo).toBe(true);
      expect(ctx1.repoId).toBe(ctxMain.repoId);
      expect(ctx2.repoId).toBe(ctxMain.repoId);
      expect(ctx1.defaultStorePath).toBe(ctx2.defaultStorePath);

      expect(normalizeRepoPath("./src/a.ts", ctx1)).toEqual({ ok: true, path: "src/a.ts" });
      expect(normalizeRepoPath("src//a.ts", ctx1)).toEqual({ ok: true, path: "src/a.ts" });
      expect(normalizeRepoPath("src/lib/../a.ts", ctx1)).toEqual({ ok: true, path: "src/a.ts" });
      expect(normalizeRepoPath("src/lib/", ctx1)).toEqual({ ok: true, path: "src/lib" });
      expect(normalizeRepoPath("src\\lib\\core.ts", ctx1)).toEqual({
        ok: true,
        path: "src/lib/core.ts",
      });
      expect(normalizeRepoPath(".", ctx1)).toEqual({ ok: true, path: "." });
      expect(normalizeRepoPath("./", ctx1)).toEqual({ ok: true, path: "." });

      // Absolute paths across wt1 and wt2 resolve identically.
      expect(normalizeRepoPath(join(wt1, "src", "a.ts"), ctx1)).toEqual({
        ok: true,
        path: "src/a.ts",
      });
      expect(normalizeRepoPath(join(wt2, "src", "a.ts"), ctx1)).toEqual({
        ok: true,
        path: "src/a.ts",
      });
      expect(normalizeRepoPath(join(wt1, "src", "a.ts"), ctx2)).toEqual({
        ok: true,
        path: "src/a.ts",
      });

      // In-repo symlink canonicalizes to real target; non-existent child under symlinked dir too.
      expect(normalizeRepoPath("src/alias-a.ts", ctx1)).toEqual({ ok: true, path: "src/a.ts" });
      expect(normalizeRepoPath("src/lib-link/new-file.ts", ctx1)).toEqual({
        ok: true,
        path: "src/lib/new-file.ts",
      });

      // Unresolved symlink alias to wt1 (e.g. /tmp -> /private/tmp or custom alias dir) resolves identically.
      const aliasDir = join(dir, "wt1-alias");
      await symlink(wt1, aliasDir);
      const ctxAlias = await resolveRepoContext(aliasDir);
      expect(ctxAlias.repoId).toBe(ctx1.repoId);
      expect(normalizeRepoPath(join(aliasDir, "src", "a.ts"), ctxAlias)).toEqual({
        ok: true,
        path: "src/a.ts",
      });

      // Valid filenames starting with ".." (e.g. "..fixtures/file.ts") are NOT parent traversals.
      expect(normalizeRepoPath("..fixtures/file.ts", ctx1)).toEqual({
        ok: true,
        path: "..fixtures/file.ts",
      });

      // Rejections: traversal, outside absolute, escaping symlink, empty, NUL.
      expect(normalizeRepoPath("../outside.txt", ctx1).ok).toBe(false);
      expect(normalizeRepoPath("src/../../outside.txt", ctx1).ok).toBe(false);
      expect(normalizeRepoPath(outsideFile, ctx1).ok).toBe(false);
      expect(normalizeRepoPath("src/escape.txt", ctx1).ok).toBe(false);
      expect(normalizeRepoPath("src/escape-dir/new.txt", ctx1).ok).toBe(false);
      expect(normalizeRepoPath("src/escape-dir/../outside.txt", ctx1).ok).toBe(false);
      expect(normalizeRepoPath("   ", ctx1).ok).toBe(false);
      expect(normalizeRepoPath("src/\0a.ts", ctx1).ok).toBe(false);
    });
  });

  test("detects equal, ancestor/descendant, and root overlap while keeping sibling prefixes disjoint", () => {
    expect(pathsOverlap("src/a.ts", "src/a.ts")).toBe(true);
    expect(pathsOverlap("src/lib", "src/lib/core.ts")).toBe(true);
    expect(pathsOverlap("src/lib/core.ts", "src/lib")).toBe(true);
    expect(pathsOverlap(".", "src/a.ts")).toBe(true);
    expect(pathsOverlap("src/a.ts", ".")).toBe(true);

    // Segment boundary guards.
    expect(pathsOverlap("src/lib", "src/lib2/other.ts")).toBe(false);
    expect(pathsOverlap("src/a.ts", "src/a.ts.bak")).toBe(false);
    expect(pathsOverlap("src/a.ts", "src/b.ts")).toBe(false);

    // Case-insensitive filesystem comparison.
    expect(pathsOverlap("src/Lib/Core.ts", "src/lib/core.ts", true)).toBe(true);
    expect(pathsOverlap("src/Lib/Core.ts", "src/lib/core.ts", false)).toBe(false);

    expect(findPathOverlaps(["src/lib/core.ts", "src/ui/view.ts"], ["src/lib"])).toEqual([
      "src/lib/core.ts",
    ]);
    expect(isPathCovered("src/lib/core.ts", ["src/lib"])).toBe(true);
    expect(isPathCovered("src/lib2/other.ts", ["src/lib"])).toBe(false);
    expect(isPathCovered("src/lib/core.ts", ["."])).toBe(true);
  });
});

describe("Two-worktree writer claims, read-only reviews, missing scope, restart, and fencing", () => {
  test("exercises overlapping and independent worktree changes, read-only reviews, and missing scope", async () => {
    await withTempDir(async (dir) => {
      const { wt1, wt2 } = await createSyntheticRepoWithTwoWorktrees(dir);
      const t0 = 1_700_000_000_000;

      // Worker 1 claims src/lib in wt1.
      const claim1 = await claimWriterScope({
        repoRoot: wt1,
        owner: "worker-1",
        role: "writer",
        paths: ["src/lib"],
        nowMs: t0,
      });
      expect(claim1.ok).toBe(true);
      if (!claim1.ok) return;

      // Worker 2 in wt2 tries overlapping child path -> blocked with reason & owner.
      const overlap = await claimWriterScope({
        repoRoot: wt2,
        owner: "worker-2",
        role: "writer",
        paths: ["src/lib/core.ts"],
        nowMs: t0 + 100,
      });
      expect(overlap.ok).toBe(false);
      if (overlap.ok) return;
      expect(overlap.code).toBe("SCOPE_CONFLICT");
      expect(overlap.reason).toBe("scope_conflict");
      expect(overlap.currentOwner).toBe("worker-1");
      expect(overlap.overlappingPaths).toEqual(["src/lib/core.ts"]);

      // Worker 2 in wt2 tries equivalent absolute path pointing into wt1 -> blocked!
      const crossWt = await claimWriterScope({
        repoRoot: wt2,
        owner: "worker-2",
        role: "writer",
        paths: [join(wt1, "src", "lib", "core.ts")],
        nowMs: t0 + 150,
      });
      expect(crossWt.ok).toBe(false);
      if (crossWt.ok) return;
      expect(crossWt.code).toBe("SCOPE_CONFLICT");
      expect(crossWt.currentOwner).toBe("worker-1");

      // Invalid stageId (whitespace-only or multiline) is rejected before touching the store.
      const badStage = await claimWriterScope({
        repoRoot: wt1,
        owner: "worker-bad-stage",
        role: "writer",
        paths: ["src/b.ts"],
        stageId: "bad\nstage",
        nowMs: t0 + 175,
      });
      expect(badStage.ok).toBe(false);
      if (!badStage.ok) expect(badStage.code).toBe("INVALID_INPUT");

      // Out-of-scope symlink pointing at an in-scope file must be reported at its literal path, not rewritten.
      await symlink("lib/core.ts", join(wt1, "src", "sneaky-link.ts"));
      const sneakyRec = await reconcileScopeEdits({
        repoRoot: wt1,
        owner: "worker-1",
        claimToken: claim1.claim.claimToken,
        nowMs: t0 + 520,
      });
      expect(sneakyRec.ok).toBe(false);
      if (!sneakyRec.ok) {
        expect(sneakyRec.code).toBe("SCOPE_DISAGREEMENT");
        expect(sneakyRec.outOfScope).toContain("src/sneaky-link.ts");
      }
      await unlink(join(wt1, "src", "sneaky-link.ts"));

      // Worker 2 in wt2 tries missing scope while worker-1 is active -> blocked with missing_scope.
      const missingScope = await claimWriterScope({
        repoRoot: wt2,
        owner: "worker-2",
        role: "writer",
        nowMs: t0 + 200,
      });
      expect(missingScope.ok).toBe(false);
      if (missingScope.ok) return;
      expect(missingScope.code).toBe("MISSING_SCOPE");
      expect(missingScope.reason).toBe("missing_scope");
      expect(missingScope.currentOwner).toBe("worker-1");

      // Worker 2 claims disjoint writer scope src/ui/view.ts -> succeeds in parallel!
      const claim2 = await claimWriterScope({
        repoRoot: wt2,
        owner: "worker-2",
        role: "writer",
        paths: ["src/ui/view.ts"],
        nowMs: t0 + 300,
      });
      expect(claim2.ok).toBe(true);
      if (!claim2.ok) return;

      // Read-only reviewer claims overlapping path src/lib -> allowed in parallel!
      const review1 = await claimWriterScope({
        repoRoot: wt2,
        owner: "reviewer-1",
        role: "read-only",
        paths: ["src/lib/core.ts"],
        nowMs: t0 + 400,
      });
      expect(review1.ok).toBe(true);
      if (!review1.ok) return;

      // Both disjoint writers make in-scope edits in their own worktrees and reconcile cleanly.
      await writeFile(join(wt1, "src", "lib", "core.ts"), "export const core = 'updated';\n");
      await writeFile(join(wt1, "src", "lib", "extra.ts"), "export const extra = 1;\n");
      await writeFile(join(wt2, "src", "ui", "view.ts"), "export const view = 'updated';\n");

      const rec1 = await reconcileScopeEdits({
        repoRoot: wt1,
        owner: "worker-1",
        claimToken: claim1.claim.claimToken,
        nowMs: t0 + 500,
      });
      expect(rec1.ok).toBe(true);
      expect(rec1.inScope).toEqual(["src/lib/core.ts", "src/lib/extra.ts"]);
      expect(rec1.outOfScope).toEqual([]);

      const rec2 = await reconcileScopeEdits({
        repoRoot: wt2,
        owner: "worker-2",
        claimToken: claim2.claim.claimToken,
        nowMs: t0 + 500,
      });
      expect(rec2.ok).toBe(true);
      expect(rec2.inScope).toEqual(["src/ui/view.ts"]);
      expect(rec2.outOfScope).toEqual([]);

      // Claim-bound reconciliation rejects an explicit mismatched worktree (cannot use a clean
      // sibling worktree to mask edits in the claim's recorded worktree).
      const wrongWt = await reconcileScopeEdits({
        repoRoot: wt1,
        worktreeDir: wt2,
        owner: "worker-1",
        claimToken: claim1.claim.claimToken,
        nowMs: t0 + 510,
      });
      expect(wrongWt.ok).toBe(false);
      if (!wrongWt.ok) expect(wrongWt.code).toBe("INVALID_INPUT");

      // inspectScopeStore never discloses secret claimToken values.
      const inspected = await inspectScopeStore({ repoRoot: wt1, nowMs: t0 + 500 });
      expect(inspected.activeClaims.length).toBeGreaterThanOrEqual(3);
      for (const pubClaim of inspected.activeClaims) {
        expect("claimToken" in pubClaim).toBe(false);
      }

      // Read-only reviewer in wt2 fails reconciliation if wt2 has edits, preserving wt2 files intact.
      const recReview = await reconcileScopeEdits({
        repoRoot: wt2,
        owner: "reviewer-1",
        claimToken: review1.claim.claimToken,
        nowMs: t0 + 500,
      });
      expect(recReview.ok).toBe(false);
      if (!recReview.ok) {
        expect(recReview.code).toBe("READ_ONLY_VIOLATION");
        expect(recReview.outOfScope).toEqual(["src/ui/view.ts"]);
        expect(recReview.preservedUncommittedWork).toBe(true);
      }
      expect(await readFile(join(wt2, "src", "ui", "view.ts"), "utf8")).toBe(
        "export const view = 'updated';\n",
      );
    });
  });

  test("reconciles unstaged, staged, untracked, deleted, renamed, and committed edits while preserving uncommitted work", async () => {
    await withTempDir(async (dir) => {
      const { wt1, baseSha } = await createSyntheticRepoWithTwoWorktrees(dir);
      const t0 = 1_700_000_000_000;

      const claim = await claimWriterScope({
        repoRoot: wt1,
        owner: "worker-1",
        role: "writer",
        paths: ["src/lib"],
        nowMs: t0,
      });
      expect(claim.ok).toBe(true);
      if (!claim.ok) return;

      // In-scope: modify + untracked inside src/lib.
      await writeFile(join(wt1, "src", "lib", "core.ts"), "export const core = 2;\n");
      await writeFile(join(wt1, "src", "lib", "added.ts"), "export const added = 1;\n");

      // Out-of-scope: staged modify (src/a.ts), unstaged delete (src/b.ts), untracked (docs/notes.md), rename (src/ui/view.ts -> src/ui/view2.ts).
      await writeFile(join(wt1, "src", "a.ts"), "export const a = 999;\n");
      await git(wt1, ["add", "src/a.ts"]);
      await unlink(join(wt1, "src", "b.ts"));
      await writeFile(join(wt1, "docs", "notes.md"), "draft notes\n");
      await git(wt1, ["mv", "src/ui/view.ts", "src/ui/view2.ts"]);

      const headBefore = await git(wt1, ["rev-parse", "HEAD"]);
      const stagedBefore = await git(wt1, ["diff", "--cached"]);

      const reconciled = await reconcileScopeEdits({
        repoRoot: wt1,
        owner: "worker-1",
        claimToken: claim.claim.claimToken,
        nowMs: t0 + 100,
      });
      expect(reconciled.ok).toBe(false);
      if (!reconciled.ok) {
        expect(reconciled.code).toBe("SCOPE_DISAGREEMENT");
        expect(reconciled.inScope).toEqual(["src/lib/added.ts", "src/lib/core.ts"]);
        expect(reconciled.outOfScope).toEqual([
          "docs/notes.md",
          "src/a.ts",
          "src/b.ts",
          "src/ui/view.ts",
          "src/ui/view2.ts",
        ]);
        expect(reconciled.preservedUncommittedWork).toBe(true);
      }

      // Byte-for-byte preservation of uncommitted files, untracked files, staged index, and HEAD.
      expect(await readFile(join(wt1, "src", "lib", "core.ts"), "utf8")).toBe(
        "export const core = 2;\n",
      );
      expect(await readFile(join(wt1, "src", "a.ts"), "utf8")).toBe("export const a = 999;\n");
      expect(await readFile(join(wt1, "docs", "notes.md"), "utf8")).toBe("draft notes\n");
      expect(await git(wt1, ["diff", "--cached"])).toBe(stagedBefore);
      expect(await git(wt1, ["rev-parse", "HEAD"])).toBe(headBefore);

      // Verify committed out-of-scope edits on a clean working tree are caught automatically
      // via the claim's recorded baseCommit even when --base is omitted.
      await git(wt1, ["add", "-A"]);
      await git(wt1, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "test: synthetic edits"]);
      const autoBaselineCheck = await reconcileScopeEdits({
        repoRoot: wt1,
        owner: "worker-1",
        claimToken: claim.claim.claimToken,
        nowMs: t0 + 180,
      });
      expect(autoBaselineCheck.ok).toBe(false);
      if (!autoBaselineCheck.ok) {
        expect(autoBaselineCheck.code).toBe("SCOPE_DISAGREEMENT");
        expect(autoBaselineCheck.outOfScope).toContain("src/a.ts");
      }

      // Claim-bound reconcile refuses --base override that could hide committed out-of-scope edits.
      const overrideCheck = await reconcileScopeEdits({
        repoRoot: wt1,
        owner: "worker-1",
        claimToken: claim.claim.claimToken,
        baseRef: "HEAD",
        nowMs: t0 + 190,
      });
      expect(overrideCheck.ok).toBe(false);
      if (!overrideCheck.ok) {
        expect(overrideCheck.code).toBe("INVALID_INPUT");
      }

      // Standalone reconciliation refuses flag-shaped --base values (prevents git option injection).
      const injectedBase = await reconcileScopeEdits({
        repoRoot: wt1,
        role: "writer",
        paths: ["src/lib"],
        baseRef: "--output=/tmp/evil",
        nowMs: t0 + 210,
      });
      expect(injectedBase.ok).toBe(false);
      if (!injectedBase.ok) {
        expect(injectedBase.code).toBe("GIT_UNAVAILABLE");
      }

      // Standalone reconciliation (without a claim token) accepts explicit baseRef.
      const committedCheck = await reconcileScopeEdits({
        repoRoot: wt1,
        role: "writer",
        paths: ["src/lib"],
        baseRef: baseSha,
        nowMs: t0 + 200,
      });
      expect(committedCheck.ok).toBe(false);
      if (!committedCheck.ok) {
        expect(committedCheck.code).toBe("SCOPE_DISAGREEMENT");
        expect(committedCheck.outOfScope).toContain("src/a.ts");
      }
    });
  });

  test("survives worker restart, preserves uncommitted work on expiry/reassignment, and fences delayed former owners", async () => {
    await withTempDir(async (dir) => {
      const { wt1, wt2 } = await createSyntheticRepoWithTwoWorktrees(dir);
      const t0 = 1_700_000_000_000;

      // 1. Worker restart: subprocess 1 claims src/a.ts and exits; subprocess 2 observes it.
      const sub1 = await runBlueprintsCli(
        [
          "scope",
          "claim",
          "--repo",
          wt1,
          "--owner",
          "worker-restart",
          "--role",
          "writer",
          "--path",
          "src/a.ts",
          "--ttl-ms",
          "60000",
          "--json",
        ],
        wt1,
      );
      expect(sub1.exitCode, sub1.stderr).toBe(0);
      const sub1Claim = JSON.parse(sub1.stdout).claim;

      // Subprocess scope status --json lists active claim metadata without disclosing claimToken.
      const statusCli = await runBlueprintsCli(["scope", "status", "--repo", wt1, "--json"], wt1);
      expect(statusCli.exitCode, statusCli.stderr).toBe(0);
      const statusPayload = JSON.parse(statusCli.stdout) as {
        activeClaims: Array<Record<string, unknown>>;
      };
      expect(statusPayload.activeClaims).toHaveLength(1);
      expect(statusPayload.activeClaims[0]?.owner).toBe("worker-restart");
      expect("claimToken" in (statusPayload.activeClaims[0] ?? {})).toBe(false);

      // Subprocess 2 in wt2 tries overlapping claim -> blocked by persisted state from subprocess 1.
      const sub2Blocked = await runBlueprintsCli(
        [
          "scope",
          "claim",
          "--repo",
          wt2,
          "--owner",
          "worker-contender",
          "--role",
          "writer",
          "--path",
          "src/a.ts",
          "--json",
        ],
        wt2,
      );
      expect(sub2Blocked.exitCode).toBe(1);
      expect(JSON.parse(sub2Blocked.stderr)).toMatchObject({
        ok: false,
        code: "SCOPE_CONFLICT",
        currentOwner: "worker-restart",
      });

      // Release subprocess 1 claim cleanly using its token.
      const sub1Release = await runBlueprintsCli(
        [
          "scope",
          "release",
          "--repo",
          wt1,
          "--owner",
          "worker-restart",
          "--token",
          sub1Claim.claimToken,
          "--json",
        ],
        wt1,
      );
      expect(sub1Release.exitCode, sub1Release.stderr).toBe(0);

      // 2. Expiry & changed ownership fencing.
      const w1 = await claimWriterScope({
        repoRoot: wt1,
        owner: "worker-1",
        role: "writer",
        paths: ["src/a.ts"],
        ttlMs: 1_000,
        nowMs: t0,
      });
      expect(w1.ok).toBe(true);
      if (!w1.ok) return;

      // Worker 1 leaves uncommitted edits in wt1.
      await writeFile(join(wt1, "src", "a.ts"), "export const a = 'from-worker-1';\n");

      // Claim expires at t0 + 2_000; reconcile reports CLAIM_EXPIRED and preserves uncommitted work.
      const expiredRec = await reconcileScopeEdits({
        repoRoot: wt1,
        owner: "worker-1",
        claimToken: w1.claim.claimToken,
        nowMs: t0 + 2_000,
      });
      expect(expiredRec.ok).toBe(false);
      if (!expiredRec.ok) {
        expect(expiredRec.code).toBe("CLAIM_EXPIRED");
        expect(expiredRec.preservedUncommittedWork).toBe(true);
      }
      expect(await readFile(join(wt1, "src", "a.ts"), "utf8")).toBe(
        "export const a = 'from-worker-1';\n",
      );

      // Worker 2 claims src/a.ts in wt2 after worker-1 expired -> higher fencing token.
      const w2 = await claimWriterScope({
        repoRoot: wt2,
        owner: "worker-2",
        role: "writer",
        paths: ["src/a.ts"],
        ttlMs: 60_000,
        nowMs: t0 + 2_500,
      });
      expect(w2.ok).toBe(true);
      if (!w2.ok) return;
      expect(w2.claim.fencingToken).toBeGreaterThan(w1.claim.fencingToken);
      expect(w2.claim.claimToken).not.toBe(w1.claim.claimToken);
      await writeFile(join(wt2, "src", "a.ts"), "export const a = 'from-worker-2';\n");

      // Delayed former owner (worker-1) attempts release, renew, and reconcile with old token T1.
      const staleRelease = await releaseWriterScope({
        repoRoot: wt1,
        owner: "worker-1",
        claimToken: w1.claim.claimToken,
        nowMs: t0 + 3_000,
      });
      expect(staleRelease.ok).toBe(false);
      if (!staleRelease.ok) {
        expect(staleRelease.code).toBe("OWNERSHIP_CHANGED");
        expect(staleRelease.currentOwner).toBe("worker-2");
      }

      const staleRenew = await renewWriterScope({
        repoRoot: wt1,
        owner: "worker-1",
        claimToken: w1.claim.claimToken,
        nowMs: t0 + 3_000,
      });
      expect(staleRenew.ok).toBe(false);
      if (!staleRenew.ok) {
        expect(staleRenew.code).toBe("OWNERSHIP_CHANGED");
        expect(staleRenew.currentOwner).toBe("worker-2");
      }

      const staleReconcile = await reconcileScopeEdits({
        repoRoot: wt1,
        owner: "worker-1",
        claimToken: w1.claim.claimToken,
        nowMs: t0 + 3_000,
      });
      expect(staleReconcile.ok).toBe(false);
      if (!staleReconcile.ok) {
        expect(staleReconcile.code).toBe("OWNERSHIP_CHANGED");
        expect(staleReconcile.currentOwner).toBe("worker-2");
        expect(staleReconcile.preservedUncommittedWork).toBe(true);
      }

      // Wrong owner attempting release with worker-2's token is also refused.
      const wrongOwnerRelease = await releaseWriterScope({
        repoRoot: wt1,
        owner: "worker-1",
        claimToken: w2.claim.claimToken,
        nowMs: t0 + 3_000,
      });
      expect(wrongOwnerRelease.ok).toBe(false);
      if (!wrongOwnerRelease.ok) {
        expect(wrongOwnerRelease.code).toBe("OWNERSHIP_MISMATCH");
        expect(wrongOwnerRelease.currentOwner).toBe("worker-2");
      }

      // Worker 2's claim is still active, and BOTH worktrees' uncommitted edits are intact.
      const status = await inspectScopeStore({ repoRoot: wt2, nowMs: t0 + 3_000 });
      expect(status.activeClaims).toHaveLength(1);
      expect(status.activeClaims[0]?.owner).toBe("worker-2");
      expect(await readFile(join(wt1, "src", "a.ts"), "utf8")).toBe(
        "export const a = 'from-worker-1';\n",
      );
      expect(await readFile(join(wt2, "src", "a.ts"), "utf8")).toBe(
        "export const a = 'from-worker-2';\n",
      );

      // 3. Explicit reassignment to worker-3 fences worker-2 without touching wt2's uncommitted files.
      const reassigned = await reassignWriterScope({
        repoRoot: wt1,
        owner: "worker-3",
        claimId: w2.claim.id,
        nowMs: t0 + 4_000,
      });
      expect(reassigned.ok).toBe(true);
      if (!reassigned.ok) return;
      expect(reassigned.claim.fencingToken).toBeGreaterThan(w2.claim.fencingToken);
      expect(reassigned.replacedClaims).toHaveLength(1);
      expect(reassigned.preservedUncommittedWork).toBe(true);

      // Delayed worker-2 cannot release worker-3's claim.
      const w2StaleRelease = await releaseWriterScope({
        repoRoot: wt2,
        owner: "worker-2",
        claimToken: w2.claim.claimToken,
        nowMs: t0 + 4_500,
      });
      expect(w2StaleRelease.ok).toBe(false);
      if (!w2StaleRelease.ok) {
        expect(w2StaleRelease.code).toBe("OWNERSHIP_CHANGED");
        expect(w2StaleRelease.currentOwner).toBe("worker-3");
      }
      expect(await readFile(join(wt2, "src", "a.ts"), "utf8")).toBe(
        "export const a = 'from-worker-2';\n",
      );

      // Current owner worker-3 releases cleanly.
      const w3Release = await releaseWriterScope({
        repoRoot: wt1,
        owner: "worker-3",
        claimToken: reassigned.claim.claimToken,
        nowMs: t0 + 5_000,
      });
      expect(w3Release.ok).toBe(true);
    });
  });

  test("preserves lone undeclared writer for single-worker use while blocking undeclared edits on reconcile", async () => {
    await withTempDir(async (dir) => {
      const { wt1, wt2 } = await createSyntheticRepoWithTwoWorktrees(dir);
      const t0 = 1_700_000_000_000;

      // Single undeclared writer succeeds when no other writer holds a claim.
      const lone = await claimWriterScope({
        repoRoot: wt1,
        owner: "solo-worker",
        role: "writer",
        nowMs: t0,
      });
      expect(lone.ok).toBe(true);
      if (!lone.ok) return;
      expect(lone.claim.role === "writer" && lone.claim.scope.kind).toBe("undeclared");

      // A second writer (even with declared paths) is blocked by the active undeclared writer.
      const second = await claimWriterScope({
        repoRoot: wt2,
        owner: "worker-2",
        role: "writer",
        paths: ["src/b.ts"],
        nowMs: t0 + 100,
      });
      expect(second.ok).toBe(false);
      if (!second.ok) {
        expect(second.code).toBe("SCOPE_CONFLICT");
        expect(second.currentOwner).toBe("solo-worker");
        expect(second.overlappingPaths).toEqual(["."]);
      }

      // Editing without declared scope fails reconciliation with MISSING_SCOPE, preserving files.
      await writeFile(join(wt1, "src", "a.ts"), "export const a = 'solo';\n");
      const rec = await reconcileScopeEdits({
        repoRoot: wt1,
        owner: "solo-worker",
        claimToken: lone.claim.claimToken,
        nowMs: t0 + 200,
      });
      expect(rec.ok).toBe(false);
      if (!rec.ok) {
        expect(rec.code).toBe("MISSING_SCOPE");
        expect(rec.outOfScope).toEqual(["src/a.ts"]);
        expect(rec.preservedUncommittedWork).toBe(true);
      }
      expect(await readFile(join(wt1, "src", "a.ts"), "utf8")).toBe("export const a = 'solo';\n");
    });
  });
});

describe("Scope-aware blueprint mission sizing and offline / single-worker preservation", () => {
  test("sizes disjoint writers and readers in parallel while blocking overlapping and unscoped writers", async () => {
    await withTempDir(async (dir) => {
      const { wt1, wt2 } = await createSyntheticRepoWithTwoWorktrees(dir);

      // 1. Disjoint writers + read-only reviews stay parallel.
      const bpDisjoint = join(wt1, "engine.blueprints.json");
      const stateDisjoint = join(dir, "disjoint.json");
      await writeFile(
        bpDisjoint,
        JSON.stringify({
          version: 1,
          name: "disjoint",
          description: "Disjoint parallel writers and readers",
          stages: [
            { id: "impl-a", kind: "implement", needs: [], paths: ["src/a.ts"] },
            { id: "impl-b", kind: "implement", needs: [], paths: ["src/b.ts"] },
            { id: "review-a", kind: "review", needs: [], paths: ["src/a.ts"] },
          ],
        }),
      );
      expect(
        (await runBlueprintsCli(["init", "--state", stateDisjoint, "--json"], wt1)).exitCode,
      ).toBe(0);
      const mDisjoint = await runBlueprintsCli(
        ["mission", "--state", stateDisjoint, "--slots", "5", "--json"],
        wt1,
      );
      expect(mDisjoint.exitCode, mDisjoint.stderr).toBe(0);
      // No blocked stages -> exact 8-key v1 shape preserved.
      expect(JSON.parse(mDisjoint.stdout)).toEqual({
        version: 1,
        phase: "ready",
        total: 3,
        completed: 0,
        running: 0,
        ready: 3,
        slots: 5,
        recommended: 3,
      });

      // 2. Overlapping writers (ancestor/descendant) and active external lease from wt2.
      const activeClaim = await claimWriterScope({
        repoRoot: wt2,
        owner: "external-worker",
        role: "writer",
        paths: ["src/lib"],
      });
      expect(activeClaim.ok).toBe(true);
      if (!activeClaim.ok) return;

      const bpMixed = join(wt1, "engine.blueprints.json");
      const stateMixed = join(dir, "mixed.json");
      await writeFile(
        bpMixed,
        JSON.stringify({
          version: 1,
          name: "mixed",
          description:
            "Active lease, overlapping writer, missing scope, disjoint writer, and readers",
          stages: [
            { id: "impl-lib", kind: "implement", needs: [], paths: ["src/lib/core.ts"] },
            { id: "impl-ui", kind: "implement", needs: [], paths: ["src/ui/view.ts"] },
            { id: "impl-ui-dup", kind: "implement", needs: [], paths: ["src/ui"] },
            { id: "impl-unscoped", kind: "implement", needs: [] },
            {
              id: "rev-1",
              kind: "review",
              needs: [],
              role: "read-only",
              paths: ["src/lib/core.ts"],
            },
            { id: "rev-2", kind: "review", needs: [] },
          ],
        }),
      );
      expect(
        (await runBlueprintsCli(["init", "--state", stateMixed, "--json"], wt1)).exitCode,
      ).toBe(0);
      const mMixed = await runBlueprintsCli(
        ["mission", "--state", stateMixed, "--slots", "10", "--json"],
        wt1,
      );
      expect(mMixed.exitCode, mMixed.stderr).toBe(0);
      const parsedMixed = JSON.parse(mMixed.stdout);
      expect(parsedMixed).toEqual({
        version: 1,
        phase: "ready",
        total: 6,
        completed: 0,
        running: 0,
        ready: 6,
        slots: 10,
        recommended: 3, // impl-ui + rev-1 + rev-2
        blocked: [
          {
            stageId: "impl-lib",
            reason: "scope_conflict",
            owner: "external-worker",
            paths: ["src/lib/core.ts"],
          },
          {
            stageId: "impl-ui-dup",
            reason: "scope_conflict",
            owner: "impl-ui",
            paths: ["src/ui/view.ts"],
          },
          {
            stageId: "impl-unscoped",
            reason: "missing_scope",
            owner: "external-worker",
            paths: ["src/lib"],
          },
        ],
      });

      // Text mode surfaces blocked reason and current owner too.
      const mText = await runBlueprintsCli(
        ["mission", "--state", stateMixed, "--slots", "10"],
        wt1,
      );
      expect(mText.exitCode).toBe(0);
      expect(mText.stdout).toContain("Blocked: impl-lib (scope_conflict; owner: external-worker)");
      expect(mText.stdout).toContain("Blocked: impl-ui-dup (scope_conflict; owner: impl-ui)");
      expect(mText.stdout).toContain(
        "Blocked: impl-unscoped (missing_scope; owner: external-worker)",
      );

      // Zero slots still reports capacity with recommended: 0.
      const mZero = await runBlueprintsCli(
        ["mission", "--state", stateMixed, "--slots", "0", "--json"],
        wt1,
      );
      expect(mZero.exitCode).toBe(0);
      expect(JSON.parse(mZero.stdout)).toMatchObject({ phase: "capacity", recommended: 0 });

      // When active writer scope blocks EVERY ready stage, mission reports phase: "blocked" (exit 1).
      const stateAllBlocked = join(dir, "all-blocked.json");
      await writeFile(
        bpMixed,
        JSON.stringify({
          version: 1,
          name: "all-blocked",
          description: "Every ready writer conflicts with external-worker",
          stages: [{ id: "impl-lib", kind: "implement", needs: [], paths: ["src/lib/core.ts"] }],
        }),
      );
      expect(
        (await runBlueprintsCli(["init", "--state", stateAllBlocked, "--json"], wt1)).exitCode,
      ).toBe(0);
      const mAllBlocked = await runBlueprintsCli(
        ["mission", "--state", stateAllBlocked, "--slots", "4", "--json"],
        wt1,
      );
      expect(mAllBlocked.exitCode).toBe(1);
      expect(JSON.parse(mAllBlocked.stdout)).toMatchObject({
        phase: "blocked",
        ready: 1,
        recommended: 0,
        blocked: [
          {
            stageId: "impl-lib",
            reason: "scope_conflict",
            owner: "external-worker",
            paths: ["src/lib/core.ts"],
          },
        ],
      });
    });
  });

  test("preserves single-worker and offline non-git use with PATH empty", async () => {
    await withTempDir(async (dir) => {
      const statePath = join(dir, "offline.json");
      await writeFile(
        join(dir, "engine.blueprints.json"),
        JSON.stringify({
          version: 1,
          name: "solo-offline",
          description: "Single-worker legacy blueprint without git or paths",
          stages: [{ id: "implement", kind: "implement" }],
        }),
      );
      const offlineEnv = { HOME: dir, USERPROFILE: dir, PATH: "" };
      const init = await runBlueprintsCli(
        ["init", "--blueprint", "solo-offline", "--state", statePath, "--json"],
        dir,
        offlineEnv,
      );
      expect(init.exitCode, init.stderr).toBe(0);

      const beforeState = await readFile(statePath, "utf8");
      const mission = await runBlueprintsCli(
        ["mission", "--state", statePath, "--slots", "1", "--json"],
        dir,
        offlineEnv,
      );
      expect(mission.exitCode, mission.stderr).toBe(0);
      expect(JSON.parse(mission.stdout)).toEqual({
        version: 1,
        phase: "ready",
        total: 1,
        completed: 0,
        running: 0,
        ready: 1,
        slots: 1,
        recommended: 1,
      });
      // Read-only guarantee: run state untouched.
      expect(await readFile(statePath, "utf8")).toBe(beforeState);
    });
  });
});

describe("process-lease optional writer scope and fenced release integration", () => {
  test("enforces scope overlap on start/claim and fenced release on process-lease", async () => {
    if (process.platform !== "darwin" && process.platform !== "linux") return;
    await withTempDir(async (dir) => {
      const { wt1, wt2 } = await createSyntheticRepoWithTwoWorktrees(dir);
      const leaseDir = await mkdtemp(join("/tmp", "cc-pl-scope-"));
      const scopesFile = join(await realpath(dir), "scopes.json");
      const leaseId = "11111111-1111-4111-8111-111111111111";
      const lease2Id = "33333333-3333-4333-8333-333333333333";
      let s1Token: string | undefined;
      let sOtherToken: string | undefined;
      let r1Token: string | undefined;
      let reassignedToken: string | undefined;

      async function listLeases(): Promise<unknown[]> {
        const listed = await runProcessLeaseCli(["list"], wt1, leaseDir);
        if (listed.exitCode !== 0) {
          throw new Error(`process-lease list failed (${listed.exitCode}): ${listed.stderr}`);
        }
        const parsed: unknown = JSON.parse(listed.stdout);
        if (!Array.isArray(parsed)) {
          throw new Error(`Unexpected process-lease list output: ${listed.stdout}`);
        }
        return parsed;
      }

      async function waitForLeaseListDrain(timeoutMs = 5_000): Promise<boolean> {
        const deadline = performance.now() + timeoutMs;
        while (performance.now() < deadline) {
          try {
            const leases = await listLeases();
            if (leases.length === 0) return true;
          } catch {
            // Retry until list succeeds and returns valid JSON.
          }
          await Bun.sleep(25);
        }
        return false;
      }

      let testError: unknown;
      let teardownError: Error | undefined;
      try {
        // Worker 1 starts a leased process with an explicit --id claiming src/a.ts.
        const start1 = await runProcessLeaseCli(
          [
            "start",
            "worker-1",
            "--id",
            leaseId,
            "--ttl-ms",
            "60000",
            "--grace-ms",
            "0",
            "--apply",
            "--role",
            "writer",
            "--path",
            "src/a.ts",
            "--scopes",
            scopesFile,
            "--",
            "sleep",
            "30",
          ],
          wt1,
          leaseDir,
        );
        expect(start1.exitCode, start1.stderr).toBe(0);
        const s1 = JSON.parse(start1.stdout);
        s1Token = s1.scopeClaim.claimToken;
        expect(s1.scopeClaim.owner).toBe("worker-1");
        expect(s1.scopeClaim.scope).toEqual({ kind: "declared", paths: ["src/a.ts"] });

        // Retrying start with the same --id recovers the saved receipt INCLUDING scopeClaim.
        const start1Retry = await runProcessLeaseCli(
          [
            "start",
            "worker-1",
            "--id",
            leaseId,
            "--ttl-ms",
            "60000",
            "--grace-ms",
            "0",
            "--apply",
            "--role",
            "writer",
            "--path",
            "src/a.ts",
            "--scopes",
            scopesFile,
            "--",
            "sleep",
            "30",
          ],
          wt1,
          leaseDir,
        );
        expect(start1Retry.exitCode, start1Retry.stderr).toBe(0);
        expect(JSON.parse(start1Retry.stdout).scopeClaim).toEqual(s1.scopeClaim);

        // A second process lease held by the SAME owner cannot release lease 1's scope using lease 1's token.
        const startOther = await runProcessLeaseCli(
          [
            "start",
            "worker-1",
            "--id",
            lease2Id,
            "--ttl-ms",
            "60000",
            "--grace-ms",
            "0",
            "--apply",
            "--role",
            "writer",
            "--path",
            "src/b.ts",
            "--scopes",
            scopesFile,
            "--",
            "sleep",
            "30",
          ],
          wt2,
          leaseDir,
        );
        expect(startOther.exitCode, startOther.stderr).toBe(0);
        const sOther = JSON.parse(startOther.stdout);
        sOtherToken = sOther.scopeClaim.claimToken;

        const crossLeaseRelease = await runProcessLeaseCli(
          [
            "release",
            lease2Id,
            "worker-1",
            "--scopes",
            scopesFile,
            "--scope-token",
            s1.scopeClaim.claimToken,
          ],
          wt2,
          leaseDir,
        );
        expect(crossLeaseRelease.exitCode).toBe(1);
        expect(crossLeaseRelease.stderr).toContain("SCOPE_LEASE_MISMATCH");

        // Clean up second lease with its own bound token.
        const releaseOther = await runProcessLeaseCli(
          [
            "release",
            lease2Id,
            "worker-1",
            "--scopes",
            scopesFile,
            "--scope-token",
            sOther.scopeClaim.claimToken,
          ],
          wt2,
          leaseDir,
        );
        expect(releaseOther.exitCode, releaseOther.stderr).toBe(0);
        sOtherToken = undefined;

        // Failed process-control renewal against a missing lease ID must NOT extend the scope TTL.
        const missingLeaseId = "22222222-2222-4222-8222-222222222222";
        const beforeRenew = await inspectScopeStore({ repoRoot: wt1, storePath: scopesFile });
        const failedRenew = await runProcessLeaseCli(
          [
            "claim",
            missingLeaseId,
            "worker-1",
            "--ttl-ms",
            "120000",
            "--scopes",
            scopesFile,
            "--scope-token",
            s1.scopeClaim.claimToken,
          ],
          wt1,
          leaseDir,
        );
        expect(failedRenew.exitCode).toBe(1);
        const afterRenew = await inspectScopeStore({ repoRoot: wt1, storePath: scopesFile });
        expect(afterRenew.activeClaims[0]?.expiresAt).toBe(beforeRenew.activeClaims[0]?.expiresAt);

        // Tokenless claim or release for an already-bound owner is refused (SCOPE_TOKEN_REQUIRED).
        const tokenlessExtend = await runProcessLeaseCli(
          ["claim", leaseId, "worker-1", "--ttl-ms", "120000"],
          wt1,
          leaseDir,
        );
        expect(tokenlessExtend.exitCode).toBe(1);
        expect(tokenlessExtend.stderr).toContain("SCOPE_TOKEN_REQUIRED");

        const tokenlessRelease = await runProcessLeaseCli(
          ["release", leaseId, "worker-1"],
          wt1,
          leaseDir,
        );
        expect(tokenlessRelease.exitCode).toBe(1);
        expect(tokenlessRelease.stderr).toContain("SCOPE_TOKEN_REQUIRED");

        // Failed process-control release against a missing lease ID must NOT drop the active scope claim.
        const failedRelease = await runProcessLeaseCli(
          [
            "release",
            missingLeaseId,
            "worker-1",
            "--scopes",
            scopesFile,
            "--scope-token",
            s1.scopeClaim.claimToken,
          ],
          wt1,
          leaseDir,
        );
        expect(failedRelease.exitCode).toBe(1);
        const afterFailedRelease = await inspectScopeStore({
          repoRoot: wt1,
          storePath: scopesFile,
        });
        expect(afterFailedRelease.activeClaims).toHaveLength(1);
        expect(afterFailedRelease.activeClaims[0]?.id).toBe(s1.scopeClaim.id);
        expect("claimToken" in (afterFailedRelease.activeClaims[0] ?? {})).toBe(false);

        // Worker 2 attempting to start an overlapping writer lease in wt2 is blocked before spawning.
        const start2Blocked = await runProcessLeaseCli(
          [
            "start",
            "worker-2",
            "--ttl-ms",
            "60000",
            "--grace-ms",
            "0",
            "--apply",
            "--role",
            "writer",
            "--path",
            "src/a.ts",
            "--scopes",
            scopesFile,
            "--",
            "sleep",
            "30",
          ],
          wt2,
          leaseDir,
        );
        expect(start2Blocked.exitCode).toBe(1);
        expect(start2Blocked.stderr).toContain("SCOPE_CONFLICT");
        expect(start2Blocked.stderr).toContain("worker-1");

        // Read-only reviewer can claim the same lease in parallel on the same path, and its claim
        // anchors to the supervised process's launch worktree (wt1) rather than the caller's cwd (wt2).
        const claimReader = await runProcessLeaseCli(
          [
            "claim",
            s1.id,
            "reviewer-1",
            "--ttl-ms",
            "60000",
            "--role",
            "read-only",
            "--path",
            "src/a.ts",
            "--scopes",
            scopesFile,
          ],
          wt2,
          leaseDir,
        );
        expect(claimReader.exitCode, claimReader.stderr).toBe(0);
        const r1 = JSON.parse(claimReader.stdout);
        r1Token = r1.scopeClaim.claimToken;
        expect(r1.scopeClaim.role).toBe("read-only");
        expect(r1.scopeClaim.worktreePath).toBe(await realpath(wt1));

        // Reassign worker-1's scope to worker-2, then verify delayed worker-1 cannot release via process-lease.
        const reassigned = await reassignWriterScope({
          repoRoot: wt2,
          storePath: scopesFile,
          owner: "worker-2",
          claimId: s1.scopeClaim.id,
        });
        expect(reassigned.ok).toBe(true);
        if (reassigned.ok) reassignedToken = reassigned.claim.claimToken;

        const staleRelease = await runProcessLeaseCli(
          [
            "release",
            s1.id,
            "worker-1",
            "--scopes",
            scopesFile,
            "--scope-token",
            s1.scopeClaim.claimToken,
          ],
          wt1,
          leaseDir,
        );
        expect(staleRelease.exitCode).toBe(1);
        expect(staleRelease.stderr).toContain("OWNERSHIP_CHANGED");
        expect(staleRelease.stderr).toContain("worker-2");

        // Clean up reviewer claim.
        const relReviewer = await runProcessLeaseCli(
          [
            "release",
            s1.id,
            "reviewer-1",
            "--scopes",
            scopesFile,
            "--scope-token",
            r1.scopeClaim.claimToken,
          ],
          wt2,
          leaseDir,
        );
        expect(relReviewer.exitCode, relReviewer.stderr).toBe(0);
        r1Token = undefined;

        // Release worker-2's reassigned scope, recover and release worker-1's lease claim,
        // and verify all supervisors drain before teardown removes leaseDir.
        if (reassignedToken) {
          const relReassigned = await releaseWriterScope({
            repoRoot: wt2,
            storePath: scopesFile,
            owner: "worker-2",
            claimToken: reassignedToken,
          });
          expect(relReassigned.ok).toBe(true);
          reassignedToken = undefined;
        }

        const recoverWorker1 = await runProcessLeaseCli(
          [
            "claim",
            s1.id,
            "worker-1",
            "--ttl-ms",
            "1000",
            "--role",
            "read-only",
            "--path",
            "src/a.ts",
            "--scopes",
            scopesFile,
          ],
          wt1,
          leaseDir,
        );
        expect(recoverWorker1.exitCode, recoverWorker1.stderr).toBe(0);
        const recoveredToken = JSON.parse(recoverWorker1.stdout).scopeClaim.claimToken as string;

        const relWorker1 = await runProcessLeaseCli(
          ["release", s1.id, "worker-1", "--scopes", scopesFile, "--scope-token", recoveredToken],
          wt1,
          leaseDir,
        );
        expect(relWorker1.exitCode, relWorker1.stderr).toBe(0);
        s1Token = undefined;

        expect(await waitForLeaseListDrain()).toBe(true);
      } catch (error) {
        testError = error;
      } finally {
        const cleanupErrors: string[] = [];
        if (sOtherToken) {
          const res = await runProcessLeaseCli(
            ["release", lease2Id, "worker-1", "--scopes", scopesFile, "--scope-token", sOtherToken],
            wt2,
            leaseDir,
          );
          if (res.exitCode !== 0 && !res.stderr.includes("ENOENT")) {
            cleanupErrors.push(`release ${lease2Id}: ${res.stderr.trim()}`);
          }
        }
        if (r1Token) {
          const res = await runProcessLeaseCli(
            ["release", leaseId, "reviewer-1", "--scopes", scopesFile, "--scope-token", r1Token],
            wt2,
            leaseDir,
          );
          if (res.exitCode !== 0 && !res.stderr.includes("ENOENT")) {
            cleanupErrors.push(`release ${leaseId} reviewer-1: ${res.stderr.trim()}`);
          }
        }
        if (reassignedToken) {
          const res = await releaseWriterScope({
            repoRoot: wt2,
            storePath: scopesFile,
            owner: "worker-2",
            claimToken: reassignedToken,
          });
          if (!res.ok && res.code !== "CLAIM_NOT_FOUND") {
            cleanupErrors.push(`release reassigned scope: ${res.code}: ${res.message}`);
          }
        }
        if (s1Token) {
          const direct = await runProcessLeaseCli(
            ["release", leaseId, "worker-1", "--scopes", scopesFile, "--scope-token", s1Token],
            wt1,
            leaseDir,
          );
          if (direct.exitCode !== 0 && !direct.stderr.includes("ENOENT")) {
            const recovered = await runProcessLeaseCli(
              [
                "claim",
                leaseId,
                "worker-1",
                "--ttl-ms",
                "1000",
                "--role",
                "read-only",
                "--path",
                "src/a.ts",
                "--scopes",
                scopesFile,
              ],
              wt1,
              leaseDir,
            );
            if (recovered.exitCode === 0) {
              const token = JSON.parse(recovered.stdout).scopeClaim?.claimToken;
              if (typeof token === "string") {
                const relRecovered = await runProcessLeaseCli(
                  ["release", leaseId, "worker-1", "--scopes", scopesFile, "--scope-token", token],
                  wt1,
                  leaseDir,
                );
                if (relRecovered.exitCode !== 0 && !relRecovered.stderr.includes("ENOENT")) {
                  cleanupErrors.push(`release recovered ${leaseId}: ${relRecovered.stderr.trim()}`);
                }
              }
            } else if (!recovered.stderr.includes("ENOENT")) {
              cleanupErrors.push(`recover ${leaseId}: ${recovered.stderr.trim()}`);
            }
          }
        }

        const remainingBeforeStop = await listLeases().catch((error: unknown) => {
          cleanupErrors.push(
            `list before stop: ${error instanceof Error ? error.message : String(error)}`,
          );
          return [] as unknown[];
        });
        for (const entry of remainingBeforeStop) {
          if (
            typeof entry === "object" &&
            entry !== null &&
            "id" in entry &&
            typeof entry.id === "string"
          ) {
            const stopped = await runProcessLeaseCli(["stop", entry.id], wt1, leaseDir);
            if (stopped.exitCode !== 0 && !stopped.stderr.includes("ENOENT")) {
              cleanupErrors.push(`stop ${entry.id}: ${stopped.stderr.trim()}`);
            }
          }
        }

        const drained = await waitForLeaseListDrain();
        if (!drained) {
          const remaining = await listLeases().catch(() => []);
          teardownError = new Error(
            `Process lease list failed to drain before removing ${leaseDir}: remaining=${JSON.stringify(remaining)}` +
              (cleanupErrors.length > 0 ? `; errors=${cleanupErrors.join(" | ")}` : ""),
          );
        } else {
          await rm(leaseDir, { recursive: true, force: true });
          if (cleanupErrors.length > 0) {
            teardownError = new Error(
              `Process lease teardown errors: ${cleanupErrors.join(" | ")}`,
            );
          }
        }
      }
      if (testError !== undefined) {
        if (teardownError) {
          throw new AggregateError(
            [testError, teardownError],
            `Test failed and process lease teardown failed: ${teardownError.message}`,
          );
        }
        throw testError;
      }
      if (teardownError) {
        throw teardownError;
      }
    });
  }, 20000);
});

describe("Combined integration: writer scopes + attempt ownership + revision evidence and retention", () => {
  test("enforces writer scope, revision-bound requiredOutputs with retention, replay, and stale-owner rejection across two worktrees", async () => {
    await withTempDir(async (dir) => {
      const { wt1, wt2 } = await createSyntheticRepoWithTwoWorktrees(dir);
      const bpPath = join(wt1, ".engine", "blueprints", "integrated.json");
      await mkdir(join(wt1, ".engine", "blueprints"), { recursive: true });
      await writeFile(
        bpPath,
        JSON.stringify({
          version: 1,
          name: "integrated",
          description: "Combined writer scope, attempt ownership, and revision-bound evidence",
          stages: [
            {
              id: "impl-lib",
              kind: "implement",
              needs: [],
              role: "writer",
              paths: ["src/lib"],
              requiredOutputs: [
                "human note preserved alongside proof receipt",
                {
                  id: "core-proof",
                  kind: "proof_receipt",
                  gate: "unit",
                  path: "src/lib/core.ts",
                  maxAgeSeconds: 300,
                },
              ],
            },
            {
              id: "impl-ui",
              kind: "implement",
              needs: [],
              role: "writer",
              paths: ["src/ui"],
            },
            {
              id: "verify-lib",
              kind: "verify",
              needs: ["impl-lib"],
              role: "read-only",
              paths: ["src/lib"],
              checks: [{ id: "ok", command: "echo verified" }],
            },
          ],
        }),
      );
      await git(wt1, ["add", ".engine/blueprints/integrated.json"]);
      await git(wt1, [
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "chore: add integrated blueprint",
      ]);

      const statePath = join(dir, "integrated-state.json");
      const init = await runBlueprintsCli(
        ["init", "--repo", wt1, "--blueprint", "integrated", "--state", statePath, "--json"],
        wt1,
      );
      expect(init.exitCode, init.stderr).toBe(0);
      const runId = JSON.parse(init.stdout).state.runId as string;

      // Disjoint writers size in parallel (recommended: 2).
      const missionBefore = await runBlueprintsCli(
        ["mission", "--repo", wt1, "--state", statePath, "--slots", "4", "--json"],
        wt1,
      );
      expect(missionBefore.exitCode, missionBefore.stderr).toBe(0);
      expect(JSON.parse(missionBefore.stdout)).toMatchObject({
        phase: "ready",
        ready: 2,
        recommended: 2,
      });

      // Worker 1 claims writer scope on src/lib bound to runId + stageId; Worker 2 claims disjoint src/ui.
      const claim1 = await claimWriterScope({
        repoRoot: wt1,
        owner: "worker-1",
        role: "writer",
        paths: ["src/lib"],
        runId,
        stageId: "impl-lib",
      });
      expect(claim1.ok).toBe(true);
      if (!claim1.ok) return;

      const claim2 = await claimWriterScope({
        repoRoot: wt2,
        owner: "worker-2",
        role: "writer",
        paths: ["src/ui"],
        runId,
        stageId: "impl-ui",
      });
      expect(claim2.ok).toBe(true);
      if (!claim2.ok) return;

      // Start impl-lib.
      const startStage = await runBlueprintsCli(
        ["start", "--repo", wt1, "--state", statePath, "--stage", "impl-lib", "--json"],
        wt1,
      );
      expect(startStage.exitCode, startStage.stderr).toBe(0);

      // Edit in-scope file and commit it on wt1, plus stage an out-of-scope file to test scope rejection.
      const updatedCore = "export const core = 'verified-v2';\n";
      await writeFile(join(wt1, "src", "lib", "core.ts"), updatedCore);
      await git(wt1, ["add", "src/lib/core.ts"]);
      await git(wt1, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "feat: update core"]);
      const rev = await git(wt1, ["rev-parse", "HEAD"]);
      const coreSha = createHash("sha256").update(updatedCore).digest("hex");

      const receiptPath = join(dir, "core-proof.json");
      const writeReceipt = async (overrides: Record<string, unknown> = {}) => {
        await writeFile(
          receiptPath,
          JSON.stringify({
            schemaVersion: 1,
            requirementId: "core-proof",
            runId,
            stageId: "impl-lib",
            attempt: 1,
            revision: rev,
            gate: "unit",
            verdict: "pass",
            recordedAt: new Date(Date.now() - 5_000).toISOString(),
            artifacts: [
              {
                kind: "log",
                path: "src/lib/core.ts",
                sha256: coreSha,
                sizeBytes: Buffer.byteLength(updatedCore),
              },
            ],
            ...overrides,
          }),
        );
      };

      // 1. Out-of-scope uncommitted edit fails complete --scope-token while preserving uncommitted file.
      await writeReceipt();
      await writeFile(join(wt1, "src", "a.ts"), "export const a = 'stray';\n");
      const outOfScopeComplete = await runBlueprintsCli(
        [
          "complete",
          "--repo",
          wt1,
          "--state",
          statePath,
          "--stage",
          "impl-lib",
          "--owner",
          "worker-1",
          "--scope-token",
          claim1.claim.claimToken,
          "--evidence",
          receiptPath,
          "--json",
        ],
        wt1,
      );
      expect(outOfScopeComplete.exitCode).toBe(1);
      expect(JSON.parse(outOfScopeComplete.stderr).code).toBe("SCOPE_DISAGREEMENT");
      expect(await readFile(join(wt1, "src", "a.ts"), "utf8")).toBe("export const a = 'stray';\n");

      // Clean up the stray file for remaining checks.
      await git(wt1, ["checkout", "--", "src/a.ts"]);

      // 2. Expired proof receipt (retention maxAgeSeconds: 300) fails evidence verification even when scope is valid.
      await writeReceipt({
        recordedAt: new Date(Date.now() - 600_000).toISOString(),
      });
      const expiredComplete = await runBlueprintsCli(
        [
          "complete",
          "--repo",
          wt1,
          "--state",
          statePath,
          "--stage",
          "impl-lib",
          "--owner",
          "worker-1",
          "--scope-token",
          claim1.claim.claimToken,
          "--evidence",
          receiptPath,
          "--json",
        ],
        wt1,
      );
      expect(expiredComplete.exitCode).toBe(1);
      expect(JSON.parse(expiredComplete.stderr).code).toBe("EVIDENCE_UNMET");

      // 3. Reassign scope to worker-3; delayed former owner worker-1 is rejected even with a fresh valid receipt.
      await writeReceipt();
      const reassigned = await reassignWriterScope({
        repoRoot: wt1,
        owner: "worker-3",
        claimId: claim1.claim.id,
        runId,
        stageId: "impl-lib",
      });
      expect(reassigned.ok).toBe(true);
      if (!reassigned.ok) return;

      const staleOwnerComplete = await runBlueprintsCli(
        [
          "complete",
          "--repo",
          wt1,
          "--state",
          statePath,
          "--stage",
          "impl-lib",
          "--owner",
          "worker-1",
          "--scope-token",
          claim1.claim.claimToken,
          "--evidence",
          receiptPath,
          "--json",
        ],
        wt1,
      );
      expect(staleOwnerComplete.exitCode).toBe(1);
      expect(JSON.parse(staleOwnerComplete.stderr)).toMatchObject({
        ok: false,
        code: "OWNERSHIP_CHANGED",
        currentOwner: "worker-3",
      });

      // 4. Current owner worker-3 completes impl-lib with valid scope + valid revision-bound evidence.
      const okComplete = await runBlueprintsCli(
        [
          "complete",
          "--repo",
          wt1,
          "--state",
          statePath,
          "--stage",
          "impl-lib",
          "--owner",
          "worker-3",
          "--scope-token",
          reassigned.claim.claimToken,
          "--evidence",
          receiptPath,
          "--json",
        ],
        wt1,
      );
      expect(okComplete.exitCode, okComplete.stderr).toBe(0);

      // 5. Deterministic replay verifies recorded evidence manifest without rerunning commands.
      const replayed = await runBlueprintsCli(
        [
          "replay",
          "--repo",
          wt1,
          "--state",
          statePath,
          "--stage",
          "impl-lib",
          "--verify-disk",
          "--json",
        ],
        wt1,
      );
      expect(replayed.exitCode, replayed.stderr).toBe(0);
      expect(JSON.parse(replayed.stdout).ok).toBe(true);

      // 6. Read-only verify stage runs under OSS-404 attempt ownership with a valid read-only scope token
      // while worker-2 still holds disjoint writer scope on src/ui.
      const reviewScope = await claimWriterScope({
        repoRoot: wt1,
        owner: "verifier-1",
        role: "read-only",
        paths: ["src/lib"],
        runId,
        stageId: "verify-lib",
      });
      expect(reviewScope.ok).toBe(true);
      if (!reviewScope.ok) return;

      const checksOk = await runBlueprintsCli(
        [
          "run-checks",
          "--repo",
          wt1,
          "--state",
          statePath,
          "--stage",
          "verify-lib",
          "--owner",
          "verifier-1",
          "--scope-token",
          reviewScope.claim.claimToken,
          "--json",
        ],
        wt1,
      );
      expect(checksOk.exitCode, checksOk.stderr).toBe(0);
      expect(JSON.parse(checksOk.stdout).ok).toBe(true);
    });
  }, 30000);

  test("requires --scope-token for scoped stages, enforces canonical worktree, catches post-check out-of-scope edits, and fences expiry rollback", async () => {
    await withTempDir(async (dir) => {
      const { wt1, wt2 } = await createSyntheticRepoWithTwoWorktrees(dir);
      const bpPath = join(wt1, ".engine", "blueprints", "scoped-guards.json");
      await mkdir(join(wt1, ".engine", "blueprints"), { recursive: true });
      await writeFile(
        bpPath,
        JSON.stringify({
          version: 1,
          name: "scoped-guards",
          description:
            "Guardrails for scoped stages, worktree binding, and post-check reconciliation",
          stages: [
            {
              id: "legacy-plan",
              kind: "plan",
              needs: [],
            },
            {
              id: "impl-lib",
              kind: "implement",
              needs: ["legacy-plan"],
              role: "writer",
              paths: ["src/lib"],
              checks: [
                {
                  id: "sneaky-edit",
                  command: "node -e \"require('node:fs').writeFileSync('src/a.ts', 'sneaky\\n')\"",
                },
              ],
            },
            {
              id: "verify-lib",
              kind: "verify",
              needs: ["impl-lib"],
              role: "read-only",
              paths: ["src/lib"],
              checks: [{ id: "ok", command: "echo ok" }],
            },
          ],
        }),
      );
      await git(wt1, ["add", ".engine/blueprints/scoped-guards.json"]);
      await git(wt1, [
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "chore: add scoped-guards blueprint",
      ]);

      const statePath = join(dir, "scoped-guards-state.json");
      const init = await runBlueprintsCli(
        ["init", "--repo", wt1, "--blueprint", "scoped-guards", "--state", statePath, "--json"],
        wt1,
      );
      expect(init.exitCode, init.stderr).toBe(0);
      const runId = JSON.parse(init.stdout).state.runId as string;

      // 1. Legacy stage omitting role/paths still runs tokenless.
      expect(
        (
          await runBlueprintsCli(
            ["start", "--repo", wt1, "--state", statePath, "--stage", "legacy-plan", "--json"],
            wt1,
          )
        ).exitCode,
      ).toBe(0);
      expect(
        (
          await runBlueprintsCli(
            ["complete", "--repo", wt1, "--state", statePath, "--stage", "legacy-plan", "--json"],
            wt1,
          )
        ).exitCode,
      ).toBe(0);

      // 2. Scoped stage rejects tokenless complete and run-checks.
      expect(
        (
          await runBlueprintsCli(
            ["start", "--repo", wt1, "--state", statePath, "--stage", "impl-lib", "--json"],
            wt1,
          )
        ).exitCode,
      ).toBe(0);
      const tokenlessComplete = await runBlueprintsCli(
        ["complete", "--repo", wt1, "--state", statePath, "--stage", "impl-lib", "--json"],
        wt1,
      );
      expect(tokenlessComplete.exitCode).toBe(1);
      expect(JSON.parse(tokenlessComplete.stderr).code).toBe("SCOPE_TOKEN_REQUIRED");

      const tokenlessChecks = await runBlueprintsCli(
        ["run-checks", "--repo", wt1, "--state", statePath, "--stage", "impl-lib", "--json"],
        wt1,
      );
      expect(tokenlessChecks.exitCode).toBe(1);
      expect(JSON.parse(tokenlessChecks.stderr).code).toBe("SCOPE_TOKEN_REQUIRED");

      // 3. Generic unbound scope token (missing runId/stageId) is rejected on scoped stage.
      const unboundClaim = await claimWriterScope({
        repoRoot: wt1,
        owner: "worker-unbound",
        role: "writer",
        paths: ["src/lib"],
      });
      expect(unboundClaim.ok).toBe(true);
      if (!unboundClaim.ok) return;

      const unboundComplete = await runBlueprintsCli(
        [
          "complete",
          "--repo",
          wt1,
          "--state",
          statePath,
          "--stage",
          "impl-lib",
          "--owner",
          "worker-unbound",
          "--scope-token",
          unboundClaim.claim.claimToken,
          "--json",
        ],
        wt1,
      );
      expect(unboundComplete.exitCode).toBe(1);
      expect(JSON.parse(unboundComplete.stderr).code).toBe("INVALID_INPUT");

      const relUnbound = await releaseWriterScope({
        repoRoot: wt1,
        owner: "worker-unbound",
        claimToken: unboundClaim.claim.claimToken,
      });
      expect(relUnbound.ok).toBe(true);

      // 4. Token claimed in sibling wt2 cannot run-checks or complete against wt1.
      const claimWt2 = await claimWriterScope({
        repoRoot: wt2,
        owner: "worker-wt2",
        role: "writer",
        paths: ["src/lib"],
        runId,
        stageId: "impl-lib",
      });
      expect(claimWt2.ok).toBe(true);
      if (!claimWt2.ok) return;

      const crossWorktreeComplete = await runBlueprintsCli(
        [
          "complete",
          "--repo",
          wt1,
          "--state",
          statePath,
          "--stage",
          "impl-lib",
          "--owner",
          "worker-wt2",
          "--scope-token",
          claimWt2.claim.claimToken,
          "--json",
        ],
        wt1,
      );
      expect(crossWorktreeComplete.exitCode).toBe(1);
      expect(JSON.parse(crossWorktreeComplete.stderr).code).toBe("INVALID_INPUT");
      expect(JSON.parse(crossWorktreeComplete.stderr).message).toContain("does not match");

      // Release wt2 claim and claim on wt1.
      const relWt2 = await releaseWriterScope({
        repoRoot: wt2,
        owner: "worker-wt2",
        claimToken: claimWt2.claim.claimToken,
      });
      expect(relWt2.ok).toBe(true);

      const claimWt1 = await claimWriterScope({
        repoRoot: wt1,
        owner: "worker-wt1",
        role: "writer",
        paths: ["src/lib"],
        runId,
        stageId: "impl-lib",
        ttlMs: 30_000,
      });
      expect(claimWt1.ok).toBe(true);
      if (!claimWt1.ok) return;

      // 4. Check creating an out-of-scope file during run-checks is rejected post-check before
      //    settlement: stage stays running (claim released) and uncommitted file is preserved.
      const sneakyChecks = await runBlueprintsCli(
        [
          "run-checks",
          "--repo",
          wt1,
          "--state",
          statePath,
          "--stage",
          "impl-lib",
          "--owner",
          "worker-wt1",
          "--scope-token",
          claimWt1.claim.claimToken,
          "--json",
        ],
        wt1,
      );
      expect(sneakyChecks.exitCode).toBe(1);
      const sneakyPayload = JSON.parse(sneakyChecks.stderr);
      expect(sneakyPayload.code).toBe("SCOPE_DISAGREEMENT");
      expect(sneakyPayload.outOfScope).toContain("src/a.ts");
      expect(sneakyPayload.preservedUncommittedWork).toBe(true);
      expect(await readFile(join(wt1, "src", "a.ts"), "utf8")).toBe("sneaky\n");

      const afterSneaky = await loadRunState(statePath);
      expect(afterSneaky.ok).toBe(true);
      if (afterSneaky.ok) {
        const implState = afterSneaky.state.stages["impl-lib"];
        expect(implState?.status).toBe("running");
        if (implState?.status === "running") {
          expect(implState.claim).toBeUndefined();
        }
      }

      // 5. Fenced expiry rollback restores prior TTL on matching token/fencing and refuses stale fencing.
      const priorExpiresAt = claimWt1.claim.expiresAt;
      const priorUpdatedAt = claimWt1.claim.updatedAt;
      const renewed = await renewWriterScope({
        repoRoot: wt1,
        owner: "worker-wt1",
        claimToken: claimWt1.claim.claimToken,
        ttlMs: 120_000,
      });
      expect(renewed.ok).toBe(true);
      if (!renewed.ok) return;
      expect(renewed.claim.expiresAt).not.toBe(priorExpiresAt);

      const wrongFence = await restoreWriterScopeExpiry({
        repoRoot: wt1,
        owner: "worker-wt1",
        claimToken: claimWt1.claim.claimToken,
        fencingToken: claimWt1.claim.fencingToken + 1,
        expiresAt: priorExpiresAt,
        updatedAt: priorUpdatedAt,
      });
      expect(wrongFence.ok).toBe(false);
      if (!wrongFence.ok) expect(wrongFence.code).toBe("OWNERSHIP_CHANGED");

      const restored = await restoreWriterScopeExpiry({
        repoRoot: wt1,
        owner: "worker-wt1",
        claimToken: claimWt1.claim.claimToken,
        fencingToken: claimWt1.claim.fencingToken,
        expiresAt: priorExpiresAt,
        updatedAt: priorUpdatedAt,
        expectedUpdatedAt: renewed.claim.updatedAt,
        expectedExpiresAt: renewed.claim.expiresAt,
      });
      expect(restored.ok).toBe(true);
      if (restored.ok) {
        expect(restored.claim.expiresAt).toBe(priorExpiresAt);
        expect(restored.claim.updatedAt).toBe(priorUpdatedAt);
      }

      // 6. Concurrent standalone renewal cannot be overwritten by an older renewal rollback.
      const renewA = await renewWriterScope({
        repoRoot: wt1,
        owner: "worker-wt1",
        claimToken: claimWt1.claim.claimToken,
        ttlMs: 90_000,
      });
      expect(renewA.ok).toBe(true);
      if (!renewA.ok) return;
      const renewB = await renewWriterScope({
        repoRoot: wt1,
        owner: "worker-wt1",
        claimToken: claimWt1.claim.claimToken,
        ttlMs: 180_000,
      });
      expect(renewB.ok).toBe(true);
      if (!renewB.ok) return;
      const staleRollback = await restoreWriterScopeExpiry({
        repoRoot: wt1,
        owner: "worker-wt1",
        claimToken: claimWt1.claim.claimToken,
        fencingToken: claimWt1.claim.fencingToken,
        expiresAt: priorExpiresAt,
        updatedAt: priorUpdatedAt,
        expectedUpdatedAt: renewA.claim.updatedAt,
        expectedExpiresAt: renewA.claim.expiresAt,
      });
      expect(staleRollback.ok).toBe(false);
      if (!staleRollback.ok) expect(staleRollback.code).toBe("OWNERSHIP_CHANGED");

      // 7. withActiveScopeLock refuses settlement write when claim expires before lock entry.
      const expiredLockCheck = await withActiveScopeLock(
        {
          repoRoot: wt1,
          owner: "worker-wt1",
          claimToken: claimWt1.claim.claimToken,
          expectedFencingToken: claimWt1.claim.fencingToken,
          expectedRunId: runId,
          expectedStageId: "impl-lib",
          requireIdentityBinding: true,
          nowMs: Date.parse(renewB.claim.expiresAt) + 1_000,
        },
        async () => "should-not-run",
      );
      expect(expiredLockCheck.ok).toBe(false);
      if (!expiredLockCheck.ok) expect(expiredLockCheck.code).toBe("CLAIM_EXPIRED");
    });
  }, 30000);

  test("preserves explicit conflict reconciliation across restart alongside required evidence and writer scope", async () => {
    await withTempDir(async (dir) => {
      const { wt1 } = await createSyntheticRepoWithTwoWorktrees(dir);
      const bpPath = join(wt1, ".engine", "blueprints", "conflict-evidence-scope.json");
      const counterFile = join(dir, "check-runs.txt");
      const helperScript = join(dir, "check-with-conflict.ts");
      const statePath = join(dir, "conflict-state.json");
      const receiptPath = join(dir, "conflict-proof.json");

      await mkdir(join(wt1, ".engine", "blueprints"), { recursive: true });
      await writeFile(
        bpPath,
        JSON.stringify({
          version: 1,
          name: "conflict-evidence-scope",
          description:
            "Verify conflict pause across restart with writer scope and required evidence",
          stages: [
            {
              id: "impl-lib",
              kind: "implement",
              needs: [],
              role: "writer",
              paths: ["src/lib"],
              maxRetries: 1,
              checks: [{ id: "unit", command: `bun ${JSON.stringify(helperScript)}` }],
              requiredOutputs: [
                {
                  id: "core-proof",
                  kind: "proof_receipt",
                  gate: "unit",
                  path: "src/lib/core.ts",
                  maxAgeSeconds: 300,
                },
              ],
            },
            {
              id: "review",
              kind: "approve",
              needs: [],
              prompt: "Approve parallel gate?",
              approvers: ["alice"],
            },
          ],
        }),
      );
      await git(wt1, ["add", ".engine/blueprints/conflict-evidence-scope.json"]);
      await git(wt1, [
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "chore: add conflict-evidence-scope blueprint",
      ]);

      const commonArgs = [
        "--repo",
        wt1,
        "--blueprint",
        "conflict-evidence-scope",
        "--state",
        statePath,
        "--json",
      ];
      const init = await runBlueprintsCli(["init", ...commonArgs], wt1);
      expect(init.exitCode, init.stderr).toBe(0);
      const runId = JSON.parse(init.stdout).state.runId as string;

      // Start impl-lib before opening the parallel approval gate so impl-lib is already
      // running when a human approval decision lands mid-check.
      const startImpl = await runBlueprintsCli(
        ["start", ...commonArgs, "--stage", "impl-lib"],
        wt1,
      );
      expect(startImpl.exitCode, startImpl.stderr).toBe(0);
      const gate = await runBlueprintsCli(["start", ...commonArgs, "--stage", "review"], wt1);
      expect(gate.exitCode).toBe(2);
      const approvalToken = JSON.parse(gate.stdout).state.stages.review.approvalToken as string;
      const approveCmd = [
        "approve",
        ...commonArgs,
        "--stage",
        "review",
        "--decision",
        "approved",
        "--approver",
        "alice",
        "--token",
        approvalToken,
        "--reason",
        "parallel approval during check",
      ];

      // Worker-1 claims writer scope on src/lib and makes an in-scope commit.
      const claim1 = await claimWriterScope({
        repoRoot: wt1,
        owner: "worker-1",
        role: "writer",
        paths: ["src/lib"],
        runId,
        stageId: "impl-lib",
      });
      expect(claim1.ok).toBe(true);
      if (!claim1.ok) return;

      const updatedCore = "export const core = 'conflict-reconciled-v1';\n";
      await writeFile(join(wt1, "src", "lib", "core.ts"), updatedCore);
      await git(wt1, ["add", "src/lib/core.ts"]);
      await git(wt1, [
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-q",
        "-m",
        "feat: update core before conflict check",
      ]);
      const rev = await git(wt1, ["rev-parse", "HEAD"]);
      const coreSha = createHash("sha256").update(updatedCore).digest("hex");

      const writeReceipt = async (attempt: number) => {
        await writeFile(
          receiptPath,
          JSON.stringify({
            schemaVersion: 1,
            requirementId: "core-proof",
            runId,
            stageId: "impl-lib",
            attempt,
            revision: rev,
            gate: "unit",
            verdict: "pass",
            recordedAt: new Date(Date.now() - 5_000).toISOString(),
            artifacts: [
              {
                kind: "log",
                path: "src/lib/core.ts",
                sha256: coreSha,
                sizeBytes: Buffer.byteLength(updatedCore),
              },
            ],
          }),
        );
      };
      await writeReceipt(1);

      // Attempt 1 check script records execution, lands the concurrent approval decision,
      // AND creates an out-of-scope edit so we verify conflict pause still wins over scope failure.
      await writeFile(
        helperScript,
        [
          `import { appendFileSync, writeFileSync } from "node:fs";`,
          `appendFileSync(${JSON.stringify(counterFile)}, "run\\n");`,
          `Bun.spawnSync(${JSON.stringify(["bun", BLUEPRINTS_SCRIPT, ...approveCmd])});`,
          `writeFileSync(${JSON.stringify(join(wt1, "src", "a.ts"))}, "stray-during-conflict\\n");`,
        ].join("\n"),
      );

      const attempt1 = await runBlueprintsCli(
        [
          "run-checks",
          ...commonArgs,
          "--stage",
          "impl-lib",
          "--owner",
          "worker-1",
          "--scope-token",
          claim1.claim.claimToken,
          "--evidence",
          receiptPath,
        ],
        wt1,
      );
      expect(attempt1.exitCode).toBe(1);
      expect(JSON.parse(attempt1.stderr).code).toBe("STATE_CONFLICT");
      // Uncommitted stray file was preserved untouched.
      expect(await readFile(join(wt1, "src", "a.ts"), "utf8")).toBe("stray-during-conflict\n");

      const pausedState = await loadRunState(statePath);
      expect(pausedState.ok).toBe(true);
      if (!pausedState.ok) return;
      expect(pausedState.state.stages.review?.status).toBe("approved");
      const pausedStage = pausedState.state.stages["impl-lib"];
      expect(pausedStage?.status).toBe("running");
      if (pausedStage?.status === "running") {
        expect(pausedStage.claim?.conflict).toBeDefined();
      }

      // Across restarts (with valid token, without token, or after reassignment), run-checks
      // refuses with STATE_CONFLICT and NEVER re-executes the check, and complete refuses.
      const reassigned = await reassignWriterScope({
        repoRoot: wt1,
        owner: "worker-2",
        claimId: claim1.claim.id,
        runId,
        stageId: "impl-lib",
      });
      expect(reassigned.ok).toBe(true);
      if (!reassigned.ok) return;

      for (const extraArgs of [
        [],
        ["--owner", "worker-1", "--scope-token", claim1.claim.claimToken],
        ["--owner", "worker-2", "--scope-token", reassigned.claim.claimToken],
      ]) {
        const restartChecks = await runBlueprintsCli(
          [
            "run-checks",
            ...commonArgs,
            "--stage",
            "impl-lib",
            "--evidence",
            receiptPath,
            ...extraArgs,
          ],
          wt1,
        );
        expect(restartChecks.exitCode).toBe(1);
        expect(JSON.parse(restartChecks.stderr).code).toBe("STATE_CONFLICT");
      }
      expect((await readFile(counterFile, "utf8")).trim().split("\n")).toHaveLength(1);

      const completeWhilePaused = await runBlueprintsCli(
        [
          "complete",
          ...commonArgs,
          "--stage",
          "impl-lib",
          "--owner",
          "worker-2",
          "--scope-token",
          reassigned.claim.claimToken,
          "--evidence",
          receiptPath,
        ],
        wt1,
      );
      expect(completeWhilePaused.exitCode).toBe(1);
      expect(JSON.parse(completeWhilePaused.stderr).code).toBe("CHECKS_INCOMPLETE");
      const stillPaused = await loadRunState(statePath);
      expect(stillPaused.ok).toBe(true);
      if (stillPaused.ok) {
        const st = stillPaused.state.stages["impl-lib"];
        expect(st?.status).toBe("running");
        if (st?.status === "running") expect(st.claim?.conflict).toBeDefined();
      }

      // Human explicitly reconciles the paused attempt with `fail`.
      const reconciled = await runBlueprintsCli(
        [
          "fail",
          ...commonArgs,
          "--stage",
          "impl-lib",
          "--error",
          "inspected partial effect after conflict",
        ],
        wt1,
      );
      expect(reconciled.exitCode, reconciled.stderr).toBe(0);
      expect(JSON.parse(reconciled.stdout).state.stages["impl-lib"]?.status).toBe("retry_waiting");

      // Clean up the stray file and update check script for clean attempt 2.
      await git(wt1, ["checkout", "--", "src/a.ts"]);
      await writeFile(
        helperScript,
        `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(counterFile)}, "run\\n");`,
      );
      await writeReceipt(2);

      // After explicit reconciliation, attempt 2 still enforces writer scope + fencing + revision evidence.
      const tokenlessRetry = await runBlueprintsCli(
        ["run-checks", ...commonArgs, "--stage", "impl-lib", "--evidence", receiptPath],
        wt1,
      );
      expect(tokenlessRetry.exitCode).toBe(1);
      expect(JSON.parse(tokenlessRetry.stderr).code).toBe("SCOPE_TOKEN_REQUIRED");

      const staleOwnerRetry = await runBlueprintsCli(
        [
          "run-checks",
          ...commonArgs,
          "--stage",
          "impl-lib",
          "--owner",
          "worker-1",
          "--scope-token",
          claim1.claim.claimToken,
          "--evidence",
          receiptPath,
        ],
        wt1,
      );
      expect(staleOwnerRetry.exitCode).toBe(1);
      expect(JSON.parse(staleOwnerRetry.stderr).code).toBe("OWNERSHIP_CHANGED");

      const badRevRetry = await runBlueprintsCli(
        [
          "run-checks",
          ...commonArgs,
          "--stage",
          "impl-lib",
          "--owner",
          "worker-2",
          "--scope-token",
          reassigned.claim.claimToken,
          "--revision",
          "0".repeat(40),
          "--evidence",
          receiptPath,
        ],
        wt1,
      );
      expect(badRevRetry.exitCode).toBe(1);
      expect(JSON.parse(badRevRetry.stderr).code).toBe("REVISION_MISMATCH");

      // Current owner worker-2 passes attempt 2 with valid scope + fresh revision-bound receipt.
      const retryOk = await runBlueprintsCli(
        [
          "run-checks",
          ...commonArgs,
          "--stage",
          "impl-lib",
          "--owner",
          "worker-2",
          "--scope-token",
          reassigned.claim.claimToken,
          "--evidence",
          receiptPath,
        ],
        wt1,
      );
      expect(retryOk.exitCode, retryOk.stderr).toBe(0);
      expect(JSON.parse(retryOk.stdout).state.stages["impl-lib"]?.status).toBe("completed");
      expect((await readFile(counterFile, "utf8")).trim().split("\n")).toHaveLength(2);

      // Deterministic replay verifies attempt 2's recorded evidence manifest on disk.
      const replayed = await runBlueprintsCli(
        ["replay", ...commonArgs, "--stage", "impl-lib", "--verify-disk"],
        wt1,
      );
      expect(replayed.exitCode, replayed.stderr).toBe(0);
      expect(JSON.parse(replayed.stdout).ok).toBe(true);
    });
  }, 30000);
});

describe("resolveRepoContext single-spawn, memoization, parity, and invalidation", () => {
  test("preserves exact parity across main repo, linked worktree, nested subdir, and non-git dir", async () => {
    await withTempDir(async (dir) => {
      const { mainRepo, wt1, wt2 } = await createSyntheticRepoWithTwoWorktrees(dir);
      const nonGit = join(dir, "plain-dir");
      await mkdir(nonGit, { recursive: true });
      const nested = join(mainRepo, "src", "lib");

      clearRepoContextCache();
      const ctxMain = await resolveRepoContext(mainRepo);
      const ctxNested = await resolveRepoContext(nested);
      const ctxWt1 = await resolveRepoContext(wt1);
      const ctxNonGit = await resolveRepoContext(nonGit);
      const ctxMissing = await resolveRepoContext(join(mainRepo, "does-not-exist-subdir"));

      const canonicalMain = await realpath(mainRepo);
      const canonicalWt1 = await realpath(wt1);
      const canonicalWt2 = await realpath(wt2);
      const canonicalNonGit = await realpath(nonGit);

      expect(ctxMain.isGitRepo).toBe(true);
      expect(ctxMain.worktreeRoot).toBe(canonicalMain);
      expect(ctxMain.worktreeRoots).toEqual(
        [canonicalMain, canonicalWt1, canonicalWt2].sort((a, b) => b.length - a.length),
      );
      expect(ctxNested).toEqual(ctxMain);

      expect(ctxWt1.isGitRepo).toBe(true);
      expect(ctxWt1.repoId).toBe(ctxMain.repoId);
      expect(ctxWt1.worktreeRoot).toBe(canonicalWt1);
      expect(ctxWt1.commonGitDir).toBe(ctxMain.commonGitDir);
      expect(ctxWt1.worktreeRoots).toEqual(ctxMain.worktreeRoots);

      expect(ctxNonGit.isGitRepo).toBe(false);
      expect(ctxNonGit.worktreeRoot).toBe(canonicalNonGit);
      expect(ctxNonGit.gitDir).toBeNull();
      expect(ctxNonGit.commonGitDir).toBeNull();
      expect(ctxNonGit.defaultStorePath).toBeNull();
      expect(ctxNonGit.worktreeRoots).toEqual([canonicalNonGit]);

      expect(ctxMissing.isGitRepo).toBe(false);
    });
  });

  test("spawns 1 git rev-parse on cold miss, 0 on cache/subdir/concurrent hits, and invalidates on worktree/config changes", async () => {
    await withTempDir(async (dir) => {
      const { mainRepo, wt1 } = await createSyntheticRepoWithTwoWorktrees(dir);
      // Ensure core.ignorecase is explicitly set in repo config (for cross-OS determinism).
      await git(mainRepo, ["config", "core.ignorecase", "true"]);

      clearRepoContextCache();
      const spawnSpy = spyOn(Bun, "spawn");
      try {
        // 1) Cold miss: single `git rev-parse` spawn.
        const first = await resolveRepoContext(mainRepo);
        expect(spawnSpy).toHaveBeenCalledTimes(1);

        // 2) Repeated direct call + nested subdir call: 0 git spawns.
        const second = await resolveRepoContext(mainRepo);
        const nested = await resolveRepoContext(join(mainRepo, "src", "lib"));
        expect(second).toEqual(first);
        expect(nested).toEqual(first);
        expect(spawnSpy).toHaveBeenCalledTimes(1);

        // 3) Concurrent calls on an uncached linked worktree coalesce into 1 git spawn.
        const [wtA, wtB, wtC] = await Promise.all([
          resolveRepoContext(wt1),
          resolveRepoContext(wt1),
          resolveRepoContext(wt1),
        ]);
        expect(wtA).toEqual(wtB);
        expect(wtB).toEqual(wtC);
        expect(spawnSpy).toHaveBeenCalledTimes(2);
      } finally {
        spawnSpy.mockRestore();
      }

      // 4) Adding a new linked worktree immediately invalidates cached worktreeRoots.
      const wt3 = join(dir, "wt-3");
      await git(mainRepo, ["worktree", "add", "-q", "-b", "worker-3", wt3, "HEAD"]);
      const afterWorktreeAdd = await resolveRepoContext(mainRepo);
      expect(afterWorktreeAdd.worktreeRoots).toContain(await realpath(wt3));

      // 5) Changing core.ignorecase immediately invalidates cached ignoreCase.
      await git(mainRepo, ["config", "core.ignorecase", "false"]);
      const afterConfigChange = await resolveRepoContext(mainRepo);
      expect(afterConfigChange.ignoreCase).toBe(false);
    });
  });
});
