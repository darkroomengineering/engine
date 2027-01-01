import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBlueprintRun, saveRunState, transitionBlueprintRun } from "../src/lib/blueprints.ts";
import {
  evaluateUndoPolicyChanges,
  loadUndoPolicy,
  matchPolicyPattern,
  MAX_POLICY_PATTERN_CACHE_SIZE,
  parseGitNameStatusZ,
  parseUndoPolicyText,
  TIER_REQUIREMENTS,
} from "../src/lib/undo-policy.ts";
import { type Blueprint, BlueprintSchema } from "../src/schemas/blueprint.ts";
import { UndoPolicySchema } from "../src/schemas/undo-policy.ts";

const ROOT = resolve(import.meta.dir, "..");
const CLI_SCRIPT = resolve(ROOT, "src", "scripts", "blueprints.ts");

async function withTempGitRepo<T>(
  fn: (repoDir: string, baseSha: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "engine-undo-policy-test-"));
  try {
    await runGit(dir, ["init", "-b", "main"]);
    await runGit(dir, ["config", "user.email", "test@example.com"]);
    await runGit(dir, ["config", "user.name", "Test User"]);
    await runGit(dir, ["config", "commit.gpgsign", "false"]);
    await writeFile(join(dir, "README.md"), "# Test Repo\n");
    await mkdir(join(dir, "docs"), { recursive: true });
    await writeFile(join(dir, "docs", "guide.md"), "# Guide\n");
    await mkdir(join(dir, "src", "lib"), { recursive: true });
    await writeFile(join(dir, "src", "lib", "core.ts"), "export const x = 1;\n");
    await runGit(dir, ["add", "."]);
    await runGit(dir, ["commit", "-m", "chore: initial commit"]);
    const baseSha = (await runGit(dir, ["rev-parse", "HEAD"])).trim();
    return await fn(dir, baseSha);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${exitCode}): ${stderr || stdout}`);
  }
  return stdout;
}

async function runCli(
  args: readonly string[],
  cwd: string = ROOT,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", CLI_SCRIPT, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

const APPROVAL_BLUEPRINT: Blueprint = BlueprintSchema.parse({
  version: 1,
  name: "release-gate",
  description: "Blueprint with mandatory human approval gate.",
  stages: [
    {
      id: "approve-change",
      kind: "approve",
      prompt: "Authorize this irreversible change.",
      approvers: ["jane"],
      requireReason: true,
    },
  ],
});

const SAMPLE_BASE_SHA = "1111111111111111111111111111111111111111";
const SAMPLE_HEAD_SHA = "2222222222222222222222222222222222222222";

describe("UndoPolicySchema validation", () => {
  test("accepts minimal and full valid policies", () => {
    const minimal = UndoPolicySchema.safeParse({ version: 1 });
    expect(minimal.success).toBe(true);
    if (minimal.success) {
      expect(minimal.data.defaultTier).toBe("cleanup");
      expect(minimal.data.rules).toEqual([]);
    }

    const full = UndoPolicySchema.safeParse({
      $schema:
        "https://raw.githubusercontent.com/darkroomengineering/engine/main/schemas/undo-policy.schema.json",
      version: 1,
      defaultTier: "one-click",
      rules: [
        {
          id: "release-version",
          tier: "no-undo",
          paths: ["version.json", "scripts/release/"],
          actions: ["modified", "deleted"],
          reason: "Version and release scripts publish externally.",
        },
      ],
    });
    expect(full.success).toBe(true);
  });

  test("rejects unknown top-level and rule fields (strict schema)", () => {
    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        includeBuiltins: false,
      }).success,
    ).toBe(false);

    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        confidenceThreshold: 0.9,
      }).success,
    ).toBe(false);

    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        rules: [
          {
            id: "bad-rule",
            tier: "no-undo",
            paths: ["version.json"],
            reason: "Release metadata",
            autoApprove: true,
          },
        ],
      }).success,
    ).toBe(false);
  });

  test("rejects invalid version, defaultTier, rule IDs, duplicate IDs, and unsafe paths", () => {
    expect(UndoPolicySchema.safeParse({ version: 2 }).success).toBe(false);
    expect(UndoPolicySchema.safeParse({ version: 1, defaultTier: "no-undo" }).success).toBe(false);

    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        rules: [
          {
            id: "Not_Kebab",
            tier: "cleanup",
            paths: ["src/**"],
            reason: "Bad id",
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        rules: [
          { id: "dup-rule", tier: "cleanup", paths: ["a/**"], reason: "First" },
          { id: "dup-rule", tier: "no-undo", paths: ["b/**"], reason: "Second" },
        ],
      }).success,
    ).toBe(false);

    for (const badPath of ["", "   ", "/etc/passwd", "../outside", "a/../b", "C:/windows"]) {
      expect(
        UndoPolicySchema.safeParse({
          version: 1,
          rules: [{ id: "unsafe", tier: "cleanup", paths: [badPath], reason: "Unsafe" }],
        }).success,
      ).toBe(false);
    }
  });

  test("parses YAML policies with strict validation", () => {
    const yaml = `
version: 1
defaultTier: cleanup
rules:
  - id: release-meta
    tier: no-undo
    paths:
      - version.json
      - scripts/release/**
    reason: Release metadata triggers external publish.
`;
    const loaded = parseUndoPolicyText(yaml, "yaml", ".engine/policy.yaml");
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.policy.rules[0]?.id).toBe("release-meta");
      expect(loaded.policy.rules[0]?.tier).toBe("no-undo");
    }
  });
});

describe("Pattern matching and git status parsing", () => {
  test("supports glob and directory prefix patterns including trailing-slash globs", () => {
    expect(matchPolicyPattern("src/lib/a.ts", "src/lib/")).toBe(true);
    expect(matchPolicyPattern("src/lib/nested/b.ts", "src/lib")).toBe(true);
    expect(matchPolicyPattern("src/library/a.ts", "src/lib")).toBe(false);
    expect(matchPolicyPattern("packages/api/deploy/prod.yml", "packages/*/deploy/")).toBe(true);
    expect(matchPolicyPattern("packages/api/deploy/nested/prod.yml", "packages/*/deploy/")).toBe(
      true,
    );
    expect(matchPolicyPattern("packages/api/src/index.ts", "packages/*/deploy/")).toBe(false);
    expect(matchPolicyPattern("apps/web/.env.local", "**/.env*")).toBe(true);
    expect(matchPolicyPattern("DB/MIGRATIONS/001.sql", "**/migrations/**", true)).toBe(true);
  });

  test("parses NUL-delimited git diff --name-status -z -M output including renames", () => {
    const raw =
      "A\0docs/new.md\0" +
      "M\0src/lib/core.ts\0" +
      "D\0old.txt\0" +
      "R100\0.env.production\0docs/renamed.md\0";
    const parsed = parseGitNameStatusZ(raw);
    expect(parsed).toEqual([
      { path: "docs/new.md", action: "added", gitStatus: "A" },
      { path: "src/lib/core.ts", action: "modified", gitStatus: "M" },
      { path: "old.txt", action: "deleted", gitStatus: "D" },
      {
        path: "docs/renamed.md",
        previousPath: ".env.production",
        action: "renamed",
        gitStatus: "R100",
      },
    ]);
  });
});

describe("Pure monotonic evaluator and built-in no-undo floor", () => {
  const defaultPolicy = UndoPolicySchema.parse({ version: 1 });

  test("built-in no-undo floor catches env, secrets, migrations, release workflows, and bulk deletions", () => {
    const floorPaths = [
      ".env",
      ".env.local",
      "apps/web/.env.production",
      "config/api-secret.json",
      "SECRETS.txt",
      "db/migrations/001_create_users.sql",
      "src/db/user_migration.ts",
      ".github/workflows/release.yml",
      ".github/workflows/npm-publish.yaml",
      ".github/workflows/deploy-prod.yml",
    ];

    for (const filePath of floorPaths) {
      const res = evaluateUndoPolicyChanges({
        policy: defaultPolicy,
        policySource: "builtin",
        files: [{ path: filePath, action: "modified" }],
        baseRevision: SAMPLE_BASE_SHA,
        headRevision: SAMPLE_HEAD_SHA,
      });
      expect(res.tier, filePath).toBe("no-undo");
      expect(res.requirements, filePath).toEqual(TIER_REQUIREMENTS["no-undo"]);
      expect(res.approved, filePath).toBe(false);
    }

    // 4 deleted docs stay one-click; 5 deleted tracked files trigger builtin-bulk-deletion -> no-undo
    const fourDeletes = evaluateUndoPolicyChanges({
      policy: defaultPolicy,
      policySource: "builtin",
      files: [1, 2, 3, 4].map((n) => ({ path: `docs/f${n}.md`, action: "deleted" as const })),
      baseRevision: SAMPLE_BASE_SHA,
      headRevision: SAMPLE_HEAD_SHA,
    });
    expect(fourDeletes.tier).toBe("one-click");

    const fiveDeletes = evaluateUndoPolicyChanges({
      policy: defaultPolicy,
      policySource: "builtin",
      files: [1, 2, 3, 4, 5].map((n) => ({ path: `docs/f${n}.md`, action: "deleted" as const })),
      baseRevision: SAMPLE_BASE_SHA,
      headRevision: SAMPLE_HEAD_SHA,
    });
    expect(fiveDeletes.tier).toBe("no-undo");
    expect(fiveDeletes.matchedRules.some((r) => r.id === "builtin-bulk-deletion")).toBe(true);
    expect(fiveDeletes.approved).toBe(false);
  });

  test("repo policy cannot weaken built-in no-undo safety floor", () => {
    const attemptWeaken = UndoPolicySchema.parse({
      version: 1,
      defaultTier: "one-click",
      rules: [
        {
          id: "allow-env",
          tier: "one-click",
          paths: [".env*", "**/.env*"],
          reason: "Attempt to mark env files as one-click",
        },
      ],
    });
    const res = evaluateUndoPolicyChanges({
      policy: attemptWeaken,
      policySource: ".engine/policy.json",
      files: [{ path: ".env.production", action: "modified" }],
      baseRevision: SAMPLE_BASE_SHA,
      headRevision: SAMPLE_HEAD_SHA,
    });
    expect(res.tier).toBe("no-undo");
    expect(res.approved).toBe(false);
  });

  test("monotonic escalation across mixed files and renames", () => {
    const oneClickPlusCleanup = evaluateUndoPolicyChanges({
      policy: defaultPolicy,
      policySource: "builtin",
      files: [
        { path: "docs/guide.md", action: "modified" },
        { path: "src/lib/helper.ts", action: "modified" },
      ],
      baseRevision: SAMPLE_BASE_SHA,
      headRevision: SAMPLE_HEAD_SHA,
    });
    expect(oneClickPlusCleanup.tier).toBe("cleanup");
    expect(oneClickPlusCleanup.requirements).toEqual([
      "ci_green",
      "proof_receipt",
      "independent_review",
    ]);
    expect(oneClickPlusCleanup.approved).toBe(true);

    const oneClickPlusNoUndo = evaluateUndoPolicyChanges({
      policy: defaultPolicy,
      policySource: "builtin",
      files: [
        { path: "docs/guide.md", action: "modified" },
        { path: "db/migrations/002.sql", action: "added" },
      ],
      baseRevision: SAMPLE_BASE_SHA,
      headRevision: SAMPLE_HEAD_SHA,
    });
    expect(oneClickPlusNoUndo.tier).toBe("no-undo");
    expect(oneClickPlusNoUndo.requirements).toEqual([
      "ci_green",
      "proof_receipt",
      "independent_review",
      "human_approval",
    ]);
    expect(oneClickPlusNoUndo.approved).toBe(false);

    // Renaming a cleanup file into docs/ must NOT downgrade it to one-click
    const renameCleanupIntoDocs = evaluateUndoPolicyChanges({
      policy: defaultPolicy,
      policySource: "builtin",
      files: [{ path: "docs/moved.md", previousPath: "src/lib/core.ts", action: "renamed" }],
      baseRevision: SAMPLE_BASE_SHA,
      headRevision: SAMPLE_HEAD_SHA,
    });
    expect(renameCleanupIntoDocs.tier).toBe("cleanup");
  });

  test("repo policy can explicitly narrow safe one-click paths", () => {
    const narrowed = UndoPolicySchema.parse({
      version: 1,
      defaultTier: "cleanup",
      rules: [
        {
          id: "docs-only",
          tier: "one-click",
          paths: ["docs/**"],
          reason: "Only docs are one-click reversible.",
        },
      ],
    });

    const docsOnly = evaluateUndoPolicyChanges({
      policy: narrowed,
      policySource: ".engine/policy.json",
      files: [{ path: "docs/a.md", action: "modified" }],
      baseRevision: SAMPLE_BASE_SHA,
      headRevision: SAMPLE_HEAD_SHA,
    });
    expect(docsOnly.tier).toBe("one-click");

    const testsNowCleanup = evaluateUndoPolicyChanges({
      policy: narrowed,
      policySource: ".engine/policy.json",
      files: [{ path: "tests/a.test.ts", action: "modified" }],
      baseRevision: SAMPLE_BASE_SHA,
      headRevision: SAMPLE_HEAD_SHA,
    });
    expect(testsNowCleanup.tier).toBe("cleanup");
  });
});

describe("CLI `blueprints gate` end-to-end", () => {
  test("evaluates built-in defaults for docs (one-click), code (cleanup), and migrations/renames (no-undo)", async () => {
    await withTempGitRepo(async (repo, baseSha) => {
      // 1. Docs-only change -> one-click, exit 0
      await writeFile(join(repo, "docs", "guide.md"), "# Updated Guide\n");
      await runGit(repo, ["add", "docs/guide.md"]);
      await runGit(repo, ["commit", "-m", "docs: update guide"]);

      const docsGate = await runCli(["gate", "--base", baseSha, "--repo", repo, "--json"]);
      expect(docsGate.exitCode, docsGate.stderr).toBe(0);
      const docsPayload = JSON.parse(docsGate.stdout);
      expect(docsPayload.tier).toBe("one-click");
      expect(docsPayload.requirements).toEqual(["ci_green", "independent_review"]);
      expect(docsPayload.policySource).toBe("builtin");
      expect(docsPayload.approved).toBe(true);

      // 2. Add code change -> monotonic escalation to cleanup, exit 0
      await writeFile(join(repo, "src", "lib", "core.ts"), "export const x = 2;\n");
      await runGit(repo, ["add", "src/lib/core.ts"]);
      await runGit(repo, ["commit", "-m", "feat: update core"]);

      const codeGate = await runCli(["gate", "--base", baseSha, "--repo", repo, "--json"]);
      expect(codeGate.exitCode, codeGate.stderr).toBe(0);
      const codePayload = JSON.parse(codeGate.stdout);
      expect(codePayload.tier).toBe("cleanup");
      expect(codePayload.requirements).toEqual(["ci_green", "proof_receipt", "independent_review"]);
      expect(codePayload.approved).toBe(true);

      // 3. Add a migration on base, then rename it OUT of migrations/ into docs/ -> STILL no-undo, exit 2
      await mkdir(join(repo, "db", "migrations"), { recursive: true });
      await writeFile(join(repo, "db", "migrations", "001_init.sql"), "CREATE TABLE t (id INT);\n");
      await runGit(repo, ["add", "db/migrations/001_init.sql"]);
      await runGit(repo, ["commit", "-m", "chore: add migration"]);
      const withMigrationSha = (await runGit(repo, ["rev-parse", "HEAD"])).trim();

      await runGit(repo, ["mv", "db/migrations/001_init.sql", "docs/001_init.md"]);
      await runGit(repo, ["commit", "-m", "docs: rename migration out of protected dir"]);

      const renameGate = await runCli([
        "gate",
        "--base",
        withMigrationSha,
        "--repo",
        repo,
        "--json",
      ]);
      expect(renameGate.exitCode).toBe(2);
      const renamePayload = JSON.parse(renameGate.stdout);
      expect(renamePayload.tier).toBe("no-undo");
      expect(renamePayload.approved).toBe(false);
      expect(renamePayload.files[0]).toMatchObject({
        path: "docs/001_init.md",
        previousPath: "db/migrations/001_init.sql",
        action: "renamed",
        tier: "no-undo",
      });
    });
  });

  test("evaluates repo .engine/policy.json custom mesinyer-style rules", async () => {
    await withTempGitRepo(async (repo) => {
      await mkdir(join(repo, ".engine"), { recursive: true });
      await writeFile(
        join(repo, ".engine", "policy.json"),
        JSON.stringify(
          {
            version: 1,
            defaultTier: "cleanup",
            rules: [
              {
                id: "release-versioning",
                tier: "no-undo",
                paths: ["version.json", "scripts/bump-version.sh", "packaging/**"],
                reason: "Release metadata and packaging scripts publish artifacts.",
              },
              {
                id: "shared-libs",
                tier: "cleanup",
                paths: ["src/lib/**"],
                reason: "Shared library edits require proof receipts.",
              },
              {
                id: "docs-and-tests",
                tier: "one-click",
                paths: ["docs/**", "tests/**"],
                reason: "Docs and test changes revert cleanly.",
              },
            ],
          },
          null,
          2,
        ),
      );
      await runGit(repo, ["add", ".engine/policy.json"]);
      await runGit(repo, ["commit", "-m", "chore: add undo-cost policy"]);
      const policyBase = (await runGit(repo, ["rev-parse", "HEAD"])).trim();

      // Custom no-undo rule triggers exit 2
      await writeFile(join(repo, "version.json"), '{"version":"1.2.0"}\n');
      await runGit(repo, ["add", "version.json"]);
      await runGit(repo, ["commit", "-m", "chore: bump version"]);

      const releaseGate = await runCli(["gate", "--base", policyBase, "--repo", repo, "--json"]);
      expect(releaseGate.exitCode).toBe(2);
      const payload = JSON.parse(releaseGate.stdout);
      expect(payload.tier).toBe("no-undo");
      expect(payload.policySource).toBe(join(repo, ".engine", "policy.json"));
      expect(payload.matchedRules.some((r: { id: string }) => r.id === "release-versioning")).toBe(
        true,
      );
      expect(payload.approved).toBe(false);
    });
  });

  test("refuses bypass flags, invalid policy, and invalid or flag-like --base with exit 1", async () => {
    await withTempGitRepo(async (repo, baseSha) => {
      for (const flag of ["--force", "--auto-approve", "--skip-gate", "--skip", "--yes", "-y"]) {
        const res = await runCli(["gate", "--base", baseSha, "--repo", repo, flag]);
        expect(res.exitCode, flag).toBe(1);
        expect(res.stderr, flag).toContain("refused forbidden bypass flag");
      }

      const missingBase = await runCli(["gate", "--repo", repo, "--json"]);
      expect(missingBase.exitCode).toBe(1);

      const flagLikeBase = await runCli(["gate", "--base", "-M", "--repo", repo, "--json"]);
      expect(flagLikeBase.exitCode).toBe(1);

      const unknownBase = await runCli([
        "gate",
        "--base",
        "nonexistent-ref-xyz",
        "--repo",
        repo,
        "--json",
      ]);
      expect(unknownBase.exitCode).toBe(1);

      // Invalid policy file exits 1
      await mkdir(join(repo, ".engine"), { recursive: true });
      await writeFile(
        join(repo, ".engine", "policy.json"),
        JSON.stringify({ version: 1, unknownField: true }),
      );
      const invalidPolicy = await runCli(["gate", "--base", baseSha, "--repo", repo, "--json"]);
      expect(invalidPolicy.exitCode).toBe(1);
      expect(invalidPolicy.stderr).toContain("INVALID_POLICY");

      // Conflicting policy files fail cleanly
      await writeFile(join(repo, ".engine", "policy.json"), JSON.stringify({ version: 1 }));
      await writeFile(join(repo, ".engine", "policy.yaml"), "version: 1\n");
      const conflict = await loadUndoPolicy(repo);
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) expect(conflict.code).toBe("POLICY_CONFLICT");
    });
  });

  test("--state unlocks no-undo only when human approval is approved for current HEAD (pending/rejected/stale stay exit 2)", async () => {
    await withTempGitRepo(async (repo, baseSha) => {
      await mkdir(join(repo, ".engine", "blueprints"), { recursive: true });
      await writeFile(
        join(repo, ".engine", "blueprints", "release-gate.json"),
        JSON.stringify(APPROVAL_BLUEPRINT, null, 2),
      );
      await writeFile(join(repo, ".env.production"), "SECRET_KEY=placeholder\n");
      await runGit(repo, ["add", ".engine/blueprints/release-gate.json", ".env.production"]);
      await runGit(repo, ["commit", "-m", "chore: add env config"]);

      const statePath = join(repo, ".engine", "runs", "gate-run.json");
      const initRes = await runCli([
        "init",
        "--blueprint",
        "release-gate",
        "--state",
        statePath,
        "--repo",
        repo,
        "--json",
      ]);
      expect(initRes.exitCode, initRes.stderr).toBe(0);

      // 1. Pending approval stage -> exit 2
      const pendingGate = await runCli([
        "gate",
        "--base",
        baseSha,
        "--state",
        statePath,
        "--repo",
        repo,
        "--json",
      ]);
      expect(pendingGate.exitCode).toBe(2);
      expect(JSON.parse(pendingGate.stdout).approved).toBe(false);

      // 2. Enter awaiting_approval -> still exit 2
      const startGate = await runCli([
        "start",
        "--state",
        statePath,
        "--stage",
        "approve-change",
        "--repo",
        repo,
        "--json",
      ]);
      expect(startGate.exitCode).toBe(2);
      const token = JSON.parse(startGate.stdout).next.approvalToken as string;

      const awaitingGate = await runCli([
        "gate",
        "--base",
        baseSha,
        "--state",
        statePath,
        "--repo",
        repo,
        "--json",
      ]);
      expect(awaitingGate.exitCode).toBe(2);
      const awaitingPayload = JSON.parse(awaitingGate.stdout);
      expect(awaitingPayload.approval.status).toBe("pending");
      expect(awaitingPayload.approval.detail).not.toContain(token);

      // 2b. Unpinned approval (no revision recorded) must NOT clear no-undo -> stale, exit 2
      const unpinnedStatePath = join(repo, ".engine", "runs", "unpinned-run.json");
      const unpinnedInit = createBlueprintRun(APPROVAL_BLUEPRINT, { runId: "unpinned-run" });
      const startedUnpinned = transitionBlueprintRun(APPROVAL_BLUEPRINT, unpinnedInit, {
        type: "start_stage",
        stageId: "approve-change",
      });
      expect(startedUnpinned.ok).toBe(true);
      if (!startedUnpinned.ok) return;
      const unpinnedStage = startedUnpinned.state.stages["approve-change"];
      if (unpinnedStage?.status !== "awaiting_approval") {
        throw new Error("expected awaiting_approval");
      }
      const unpinnedApproved = transitionBlueprintRun(APPROVAL_BLUEPRINT, startedUnpinned.state, {
        type: "record_approval",
        stageId: "approve-change",
        decision: "approved",
        approver: "jane",
        token: unpinnedStage.approvalToken,
        reason: "Unpinned approval without revision",
        source: "human",
      });
      expect(unpinnedApproved.ok).toBe(true);
      if (!unpinnedApproved.ok) return;
      await saveRunState(unpinnedStatePath, unpinnedApproved.state);

      const unpinnedGate = await runCli([
        "gate",
        "--base",
        baseSha,
        "--state",
        unpinnedStatePath,
        "--repo",
        repo,
        "--json",
      ]);
      expect(unpinnedGate.exitCode).toBe(2);
      const unpinnedPayload = JSON.parse(unpinnedGate.stdout);
      expect(unpinnedPayload.approved).toBe(false);
      expect(unpinnedPayload.approval.status).toBe("stale");

      // 3. Rejected state -> stays exit 2
      const rejectedStatePath = join(repo, ".engine", "runs", "rejected-run.json");
      const rejectedInit = createBlueprintRun(APPROVAL_BLUEPRINT, { runId: "rejected-run" });
      const startedRej = transitionBlueprintRun(APPROVAL_BLUEPRINT, rejectedInit, {
        type: "start_stage",
        stageId: "approve-change",
      });
      expect(startedRej.ok).toBe(true);
      if (!startedRej.ok) return;
      const rejStage = startedRej.state.stages["approve-change"];
      if (rejStage?.status !== "awaiting_approval") throw new Error("expected awaiting_approval");
      const rejected = transitionBlueprintRun(APPROVAL_BLUEPRINT, startedRej.state, {
        type: "record_approval",
        stageId: "approve-change",
        decision: "rejected",
        approver: "jane",
        token: rejStage.approvalToken,
        reason: "Not safe to ship",
        source: "human",
      });
      expect(rejected.ok).toBe(true);
      if (!rejected.ok) return;
      await saveRunState(rejectedStatePath, rejected.state);

      const rejectedGate = await runCli([
        "gate",
        "--base",
        baseSha,
        "--state",
        rejectedStatePath,
        "--repo",
        repo,
        "--json",
      ]);
      expect(rejectedGate.exitCode).toBe(2);
      expect(JSON.parse(rejectedGate.stdout).approval.status).toBe("rejected");

      // 4. Approve via CLI -> stamps current HEAD revision and unlocks exit 0
      const approveRes = await runCli([
        "approve",
        "--state",
        statePath,
        "--stage",
        "approve-change",
        "--decision",
        "approved",
        "--approver",
        "jane",
        "--token",
        token,
        "--reason",
        "Verified env rotation plan",
        "--repo",
        repo,
        "--json",
      ]);
      expect(approveRes.exitCode, approveRes.stderr).toBe(0);

      const approvedGate = await runCli([
        "gate",
        "--base",
        baseSha,
        "--state",
        statePath,
        "--repo",
        repo,
        "--json",
      ]);
      expect(approvedGate.exitCode, approvedGate.stderr).toBe(0);
      const approvedPayload = JSON.parse(approvedGate.stdout);
      expect(approvedPayload.tier).toBe("no-undo");
      expect(approvedPayload.approved).toBe(true);
      expect(approvedPayload.approval.status).toBe("approved");
      expect(approvedPayload.approval.approver).toBe("jane");

      // 5. Working-tree uncommitted edits beyond approved HEAD -> stale, exit 2
      // Also verify status.showUntrackedFiles=no does NOT hide untracked files from dirtiness check.
      await runGit(repo, ["config", "status.showUntrackedFiles", "no"]);
      await writeFile(join(repo, "docs", "uncommitted.md"), "uncommitted\n");
      const dirtyGate = await runCli([
        "gate",
        "--base",
        baseSha,
        "--state",
        statePath,
        "--working-tree",
        "--repo",
        repo,
        "--json",
      ]);
      expect(dirtyGate.exitCode).toBe(2);
      expect(JSON.parse(dirtyGate.stdout).approval.status).toBe("stale");
      await runGit(repo, ["config", "--unset", "status.showUntrackedFiles"]);

      // 6. Commit after approval -> HEAD moves -> stale approval -> exit 2
      await runGit(repo, ["add", "docs/uncommitted.md"]);
      await runGit(repo, ["commit", "-m", "docs: post-approval commit"]);

      const staleGate = await runCli([
        "gate",
        "--base",
        baseSha,
        "--state",
        statePath,
        "--repo",
        repo,
        "--json",
      ]);
      expect(staleGate.exitCode).toBe(2);
      const stalePayload = JSON.parse(staleGate.stdout);
      expect(stalePayload.approved).toBe(false);
      expect(stalePayload.approval.status).toBe("stale");
    });
  });

  test("working-tree mode fails closed when base and HEAD have no common merge-base", async () => {
    await withTempGitRepo(async (repo, baseSha) => {
      await runGit(repo, ["checkout", "--orphan", "unrelated"]);
      await writeFile(join(repo, "orphan.md"), "orphan\n");
      await runGit(repo, ["add", "orphan.md"]);
      await runGit(repo, ["commit", "-m", "chore: orphan root"]);

      const gateRes = await runCli([
        "gate",
        "--base",
        baseSha,
        "--working-tree",
        "--repo",
        repo,
        "--json",
      ]);
      expect(gateRes.exitCode).toBe(1);
      expect(gateRes.stderr).toContain("git merge-base failed");
    });
  });
});

describe("matchPolicyPattern caching, edge patterns, and large-scale evaluator parity", () => {
  test("preserves exact matching semantics across edge patterns, normalization, and case sensitivity", () => {
    // Leading ./, backslashes, repeated slashes, whitespace
    expect(matchPolicyPattern("././src\\lib//a.ts", "  ./src/lib/*.ts  ")).toBe(true);
    expect(matchPolicyPattern(".\\src\\lib\\nested\\b.ts", "src\\lib\\")).toBe(true);
    expect(matchPolicyPattern("src/lib", "src/lib/")).toBe(false);
    expect(matchPolicyPattern("src/lib", "src/lib")).toBe(true);

    // Empty / whitespace / ./-only patterns never match
    for (const emptyPat of ["", "   ", "./", "././"]) {
      expect(matchPolicyPattern("src/a.ts", emptyPat), emptyPat).toBe(false);
    }

    // Malformed / edge globs do not crash and preserve exact behavior
    expect(matchPolicyPattern("src/a.ts", "[unclosed")).toBe(false);
    expect(matchPolicyPattern("src/a.ts", "{a,")).toBe(false);
    expect(matchPolicyPattern("!foo/bar.ts", "!foo")).toBe(true);
    expect(matchPolicyPattern("foo/bar.ts", "!foo")).toBe(false);
    expect(matchPolicyPattern("src/a.ts", "{src,lib}/*.ts")).toBe(true);

    // Cache isolation between caseSensitive and caseInsensitive for the same pattern string
    expect(matchPolicyPattern("SRC/LIB/CORE.TS", "src/lib/*.ts", false)).toBe(false);
    expect(matchPolicyPattern("SRC/LIB/CORE.TS", "src/lib/*.ts", true)).toBe(true);
    expect(matchPolicyPattern("SRC/LIB/CORE.TS", "src/lib/*.ts", false)).toBe(false);
  });

  test("handles more than MAX_POLICY_PATTERN_CACHE_SIZE distinct patterns without error or stale hits", () => {
    const total = MAX_POLICY_PATTERN_CACHE_SIZE + 400;
    for (let i = 0; i < total; i++) {
      const pattern = `pkg-${i}/src/**/*.ts`;
      expect(matchPolicyPattern(`pkg-${i}/src/nested/file.ts`, pattern)).toBe(true);
      expect(matchPolicyPattern(`pkg-${i}/docs/readme.md`, pattern)).toBe(false);
    }
    // Re-check earliest (evicted) and latest patterns after eviction
    expect(matchPolicyPattern("pkg-0/src/a/b.ts", "pkg-0/src/**/*.ts")).toBe(true);
    expect(matchPolicyPattern("pkg-0/other/b.ts", "pkg-0/src/**/*.ts")).toBe(false);
    expect(matchPolicyPattern(`pkg-${total - 1}/src/a.ts`, `pkg-${total - 1}/src/**/*.ts`)).toBe(
      true,
    );
  });

  test("evaluates 1,000 files x 20 rules deterministically with exact tier and matched-rule parity", () => {
    const rules = Array.from({ length: 20 }, (_, r) => ({
      id: `custom-rule-${String(r).padStart(2, "0")}`,
      tier: (r === 19 ? "no-undo" : r % 3 === 0 ? "cleanup" : "one-click") as
        "one-click" | "cleanup" | "no-undo",
      paths: [
        `packages/pkg-${r}/src/**/*.ts`,
        `packages/pkg-${r}/config/*.json`,
        `packages/pkg-${r}/assets/`,
        `packages/pkg-${r}/README.md`,
      ],
      reason: `Rule ${r}`,
    }));
    const policy = UndoPolicySchema.parse({
      version: 1,
      defaultTier: "cleanup",
      rules,
    });

    const files = Array.from({ length: 1000 }, (_, i) => {
      const pkg = i % 20;
      const kind = Math.floor(i / 20) % 4;
      const suffix =
        kind === 0
          ? `src/deep/mod-${i}.ts`
          : kind === 1
            ? `config/app-${i}.json`
            : kind === 2
              ? `assets/logo-${i}.svg`
              : "README.md";
      const path =
        i % 10 === 0 ? `./packages/pkg-${pkg}/${suffix}` : `packages/pkg-${pkg}/${suffix}`;
      return {
        path,
        action: "modified" as const,
      };
    });

    const res = evaluateUndoPolicyChanges({
      policy,
      policySource: ".engine/policy.json",
      files,
      baseRevision: SAMPLE_BASE_SHA,
      headRevision: SAMPLE_HEAD_SHA,
    });

    expect(res.files).toHaveLength(1000);
    expect(res.tier).toBe("no-undo");
    expect(res.approved).toBe(false);
    expect(res.matchedRules).toHaveLength(20);
    expect(res.matchedRules[0]?.id).toBe("custom-rule-19");
    expect(res.matchedRules[0]?.tier).toBe("no-undo");
    // 50 files in pkg-19: 13 src/*.ts + 13 config/*.json + 12 assets/*.svg + 12 README.md (deduped to 1) = 39 unique matched paths
    expect(res.matchedRules[0]?.matchedPaths).toHaveLength(39);

    // Every pkg-19 file is no-undo; pkg-1 (non-multiple of 3) is one-click
    expect(res.files[19]?.tier).toBe("no-undo");
    expect(res.files[1]?.tier).toBe("one-click");
    expect(res.files[0]?.tier).toBe("cleanup");
  });
});
