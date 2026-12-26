import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  claudeManagedAllowedPaths,
  CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
} from "../src/lib/claude-managed-files.ts";
import {
  createHistoricalSourceFixture,
  historicalCommit,
  INSTALL_TIMEOUT_MS,
  installHistoricalClaudeFiles,
  REPO,
  runInstall,
} from "./support/install-e2e.ts";

setDefaultTimeout(INSTALL_TIMEOUT_MS);

describe("install E2E — historical upgrades", () => {
  test("migrate-only preserves a real historical sentinel without inventing ownership", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-migrate-legacy-"));
    const claudeDir = join(home, ".claude");
    const sentinelPath = join(claudeDir, ".cc-settings-version");
    try {
      const { source, version } = await createHistoricalSourceFixture(home);
      await installHistoricalClaudeFiles(home, source, version);
      const legacy = {
        version,
        installed_at: "2025-01-01T00:00:00.000Z",
        repo_path: source,
        profile: "full",
        engine: "native-ts",
        engine_explicit: false,
      };
      await writeFile(sentinelPath, `${JSON.stringify(legacy, null, 2)}\n`);

      const migrate = await runInstall(home, ["--migrate-only"], "claude", {}, source);
      expect(migrate.exitCode, `${migrate.stdout}\n${migrate.stderr}`).toBe(0);
      const migrated = JSON.parse(await readFile(sentinelPath, "utf8")) as Record<string, unknown>;
      expect(migrated.managed_files).toBeUndefined();
      expect(migrated.managed_files_manifest_version).toBeUndefined();

      const full = await runInstall(home, [], "claude", {}, source);
      expect(full.exitCode, `${full.stdout}\n${full.stderr}`).toBe(0);
      const upgraded = JSON.parse(await readFile(sentinelPath, "utf8")) as {
        managed_files: Record<string, string>;
        managed_files_manifest_version: number;
      };
      expect(upgraded.managed_files_manifest_version).toBe(
        CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
      );
      expect(Object.keys(upgraded.managed_files).sort()).toEqual(
        [...(await claudeManagedAllowedPaths(source, "full"))].sort(),
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);

  test.each([false, true])(
    "a real committed no-map install upgrades safely after migrate-only=%s",
    async (migrateOnlyFirst) => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-historical-no-map-"));
      const claudeDir = join(home, ".claude");
      const sentinelPath = join(claudeDir, ".cc-settings-version");
      try {
        const { source, version } = await createHistoricalSourceFixture(home);
        const historical = await installHistoricalClaudeFiles(home, source, version);
        const historicalSkill = join(claudeDir, "skills", "cc", "SKILL.md");
        const historicalSkillBytes = await readFile(historicalSkill);
        const currentSkillBytes = await readFile(join(source, "skills", "cc", "SKILL.md"));
        expect(historicalSkillBytes).not.toEqual(currentSkillBytes);
        const personalAgent = join(claudeDir, "agents", "personal.md");
        const personalSkill = join(claudeDir, "skills", "personal", "SKILL.md");
        await mkdir(dirname(personalSkill), { recursive: true });
        await Promise.all([
          writeFile(personalAgent, "personal agent exact bytes\n"),
          writeFile(personalSkill, "personal skill exact bytes\n"),
          writeFile(
            sentinelPath,
            `${JSON.stringify(
              {
                version,
                installed_at: "2026-01-01T00:00:00.000Z",
                repo_path: source,
                profile: "full",
                engine: "native-ts",
                engine_explicit: false,
                mcp_written: {},
                auto_update: false,
              },
              null,
              2,
            )}\n`,
          ),
        ]);

        if (migrateOnlyFirst) {
          const migrate = await runInstall(home, ["--migrate-only"], "claude", {}, source);
          expect(migrate.exitCode, `${migrate.stdout}\n${migrate.stderr}`).toBe(0);
          const migrated = JSON.parse(await readFile(sentinelPath, "utf8")) as Record<
            string,
            unknown
          >;
          expect(migrated.version).toBe(version);
          expect(migrated.managed_files).toBeUndefined();
          expect(migrated.managed_files_manifest_version).toBeUndefined();
        }

        const legacySentinelBytes = await readFile(sentinelPath);
        const backupsBeforeUpdate = new Set(
          await readdir(join(claudeDir, "backups")).catch(() => []),
        );
        const update = await runInstall(home, [], "claude", {}, source);
        expect(update.exitCode, `${update.stdout}\n${update.stderr}`).toBe(0);
        expect(await readFile(historicalSkill)).toEqual(currentSkillBytes);
        expect(await readFile(personalAgent, "utf8")).toBe("personal agent exact bytes\n");
        expect(await readFile(personalSkill, "utf8")).toBe("personal skill exact bytes\n");
        const upgraded = JSON.parse(await readFile(sentinelPath, "utf8")) as {
          managed_files: Record<string, string>;
          managed_files_manifest_version: number;
        };
        const currentPaths = [...(await claudeManagedAllowedPaths(source, "full"))].sort();
        expect(upgraded.managed_files_manifest_version).toBe(
          CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
        );
        expect(Object.keys(upgraded.managed_files).sort()).toEqual(currentPaths);
        for (const retired of historical.destinations.filter(
          (path) => !currentPaths.includes(path),
        )) {
          expect(existsSync(join(claudeDir, retired)), retired).toBe(false);
        }
        const legacyBackup = (await readdir(join(claudeDir, "backups"))).find(
          (name) => /^backup-.*\.tar\.gz$/.test(name) && !backupsBeforeUpdate.has(name),
        );
        expect(legacyBackup).toBeDefined();
        const legacyBackupId = (legacyBackup as string).replace(/^backup-|\.tar\.gz$/g, "");
        const rollback = await runInstall(
          home,
          [`--rollback=${legacyBackupId}`],
          "claude",
          {},
          source,
        );
        expect(rollback.exitCode, `${rollback.stdout}\n${rollback.stderr}`).toBe(0);
        expect(await readFile(sentinelPath)).toEqual(legacySentinelBytes);
        expect(await readFile(historicalSkill)).toEqual(historicalSkillBytes);
        expect(await readFile(personalAgent, "utf8")).toBe("personal agent exact bytes\n");
        expect(await readFile(personalSkill, "utf8")).toBe("personal skill exact bytes\n");
        const futureUpdate = await runInstall(home, [], "claude", {}, source);
        expect(futureUpdate.exitCode, `${futureUpdate.stdout}\n${futureUpdate.stderr}`).toBe(0);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    240_000,
  );

  test.each(
    (["modified", "deleted"] as const).flatMap((mutation) =>
      (["full", "migrate-only"] as const).map((operation) => [mutation, operation] as const),
    ),
  )(
    "a %s retired historical file blocks %s before mutation",
    async (mutation, operation) => {
      const home = await mkdtemp(join(tmpdir(), `cc-e2e-historical-${mutation}-${operation}-`));
      const claudeDir = join(home, ".claude");
      try {
        const { source, version } = await createHistoricalSourceFixture(home);
        const historical = await installHistoricalClaudeFiles(home, source, version);
        expect(historical.destinations).toContain("rules/retired-legacy.md");
        const sentinel = join(claudeDir, ".cc-settings-version");
        const retired = join(claudeDir, "rules", "retired-legacy.md");
        const personal = join(claudeDir, "agents", "personal.md");
        await Promise.all([
          writeFile(
            sentinel,
            `${JSON.stringify({ version, repo_path: source, profile: "full" }, null, 2)}\n`,
          ),
          writeFile(personal, "personal exact bytes\n"),
        ]);
        if (mutation === "modified") await writeFile(retired, "user changed retired bytes\n");
        else await rm(retired);
        const before = await Promise.all([
          readFile(sentinel),
          readFile(retired).catch(() => null),
          readFile(personal),
        ]);

        const update = await runInstall(
          home,
          operation === "migrate-only" ? ["--migrate-only"] : [],
          "both",
          {},
          source,
        );

        expect(update.exitCode).not.toBe(0);
        expect(`${update.stdout}\n${update.stderr}`).toMatch(
          /destination collision|historical|changed|missing/i,
        );
        expect(
          await Promise.all([
            readFile(sentinel),
            readFile(retired).catch(() => null),
            readFile(personal),
          ]),
        ).toEqual(before);
        expect(existsSync(join(home, ".codex"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    180_000,
  );

  test.each([
    ["unresolved", "0.0.0-unresolved", 0, /does not resolve to exactly one/i],
    // A superseded version raw-matches two commits (intro + the release that
    // removed it); the resolver filters to the single true carrier, so the
    // upgrade proceeds past resolution and fail-closes on the unrestored files.
    ["superseded-but-unrestored", "13.13.0", 2, /Historical Claude managed file is missing/i],
  ] as const)(
    "%s legacy version fails before a combined upgrade mutates either product",
    async (_case, version, expectedCommitCount, expectedError) => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-historical-version-"));
      const claudeDir = join(home, ".claude");
      try {
        expect((await historicalCommit(REPO, version)).length).toBe(expectedCommitCount);
        await mkdir(claudeDir);
        const sentinel = join(claudeDir, ".cc-settings-version");
        const personal = join(claudeDir, "personal.txt");
        const sentinelBytes = `${JSON.stringify({ version, repo_path: REPO, profile: "full" })}\n`;
        await Promise.all([
          writeFile(sentinel, sentinelBytes),
          writeFile(personal, "personal exact bytes\n"),
        ]);

        const update = await runInstall(home, [], "both");

        expect(update.exitCode).not.toBe(0);
        expect(`${update.stdout}\n${update.stderr}`).toMatch(expectedError);
        expect(await readFile(sentinel, "utf8")).toBe(sentinelBytes);
        expect(await readFile(personal, "utf8")).toBe("personal exact bytes\n");
        expect(existsSync(join(home, ".codex"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
