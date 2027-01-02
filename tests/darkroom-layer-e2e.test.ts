// End-to-end verification of the Core vs opt-in Darkroom layer (--darkroom /
// --no-darkroom) across all three install targets: Claude Code, Codex, and
// Antigravity.
//
// Verifies:
// 1. Fresh Core install (`--target=all`, no flag) omits all Darkroom files,
//    MCP servers, output styles, settings keys, and rules while installing Core.
// 2. Fresh Darkroom install (`--target=all --darkroom`) installs every Darkroom
//    layer artifact on all three targets and stamps `darkroom: true`.
// 3. Toggling `--darkroom` -> `--no-darkroom` strips all Darkroom artifacts on
//    all three targets and stamps `darkroom: false`; a subsequent bare
//    reinstall preserves `darkroom: false`.
// 4. Pre-split upgrades (Claude <= v91, Codex <= v75, Antigravity release
//    without `darkroom`) and bare reinstalls after `--darkroom` preserve
//    `darkroom: true` across all three targets.
// 5. Uninstall and rollback succeed cleanly for both Core and Darkroom installs.
// 6. Conflicting CLI flags (`--light --darkroom`, `--darkroom --no-darkroom`)
//    exit non-zero without mutating disk.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { claudeManagedManifestPaths } from "../src/lib/claude-managed-file-manifests.ts";
import { runtimePathsForVersion } from "../src/lib/codex-runtime-manifests.ts";
import {
  CLAUDE_PRE_SPLIT_MAX_MANIFEST_VERSION,
  CODEX_PRE_SPLIT_MAX_MANIFEST_VERSION,
  DARKROOM_PERMISSION_ALLOW_RULES,
  DARKROOM_PERMISSION_ASK_RULES,
  resolveDarkroomOption,
} from "../src/lib/darkroom-layer.ts";
import { INSTALL_TIMEOUT_MS, runInstall } from "./support/install-e2e.ts";

setDefaultTimeout(INSTALL_TIMEOUT_MS);

/**
 * Strip directories containing `agy` from PATH so Antigravity installs in
 * deterministic offline global-config mode (`~/.gemini/config/*`) instead of
 * invoking a host `agy` binary.
 */
function envWithoutAgy(): Record<string, string> {
  const agyNames = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  const filteredPath = (process.env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => dir.length > 0 && !agyNames.some((name) => existsSync(join(dir, name))))
    .join(delimiter);
  return {
    PATH: filteredPath,
    CC_SETTINGS_SKIP_AGY_CLI: "1",
  };
}

async function readJson<T = Record<string, unknown>>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

describe("Darkroom layer E2E — Claude Code, Codex, and Antigravity", () => {
  test("fresh Core install (--target=all, no flag) omits Darkroom artifacts across all 3 targets", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-core-all-"));
    const claudeDir = join(home, ".claude");
    const codexDir = join(home, ".codex");
    const codexSource = join(codexDir, "darkroom", "source");
    const geminiDir = join(home, ".gemini");
    const geminiConfig = join(geminiDir, "config");

    try {
      const result = await runInstall(home, [], "all", envWithoutAgy());
      expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);

      // --- Claude Code ---
      const claudeSentinel = await readJson<{ darkroom?: boolean }>(
        join(claudeDir, ".cc-settings-version"),
      );
      expect(claudeSentinel.darkroom).toBe(false);

      const claudeMd = await readFile(join(claudeDir, "CLAUDE.md"), "utf8");
      expect(claudeMd).not.toContain("@darkroom/");

      for (const absent of [
        "darkroom",
        "darkroom/AGENTS.md",
        "darkroom/CLAUDE.md",
        "agents/linear.md",
        "output-styles/darkroom.md",
        "skills/1password",
        "skills/case-study",
        "skills/component",
        "skills/dr-init",
        "skills/fleet",
        "skills/share-learning",
        "skills/stories",
        "rules/releases.md",
        "rules/writing.md",
        "profiles/webgl.md",
      ]) {
        expect(existsSync(join(claudeDir, absent)), `Claude Core must omit ${absent}`).toBe(false);
      }
      for (const present of [
        "AGENTS.md",
        "agents/implementer.md",
        "skills/fix/SKILL.md",
        "rules/security.md",
      ]) {
        expect(existsSync(join(claudeDir, present)), `Claude Core must ship ${present}`).toBe(true);
      }

      const claudeJson = await readJson<{ mcpServers?: Record<string, unknown> }>(
        join(home, ".claude.json"),
      );
      expect(claudeJson.mcpServers?.figma).toBeUndefined();
      expect(claudeJson.mcpServers?.context7).toBeDefined();

      const claudeSettings = await readJson<{
        outputStyle?: string;
        attribution?: unknown;
        permissions?: { allow?: string[]; ask?: string[] };
      }>(join(claudeDir, "settings.json"));
      expect(claudeSettings.outputStyle).not.toBe("Darkroom");
      expect(claudeSettings.attribution).toBeUndefined();
      for (const rule of DARKROOM_PERMISSION_ALLOW_RULES) {
        expect(claudeSettings.permissions?.allow ?? []).not.toContain(rule);
      }
      for (const rule of DARKROOM_PERMISSION_ASK_RULES) {
        expect(claudeSettings.permissions?.ask ?? []).not.toContain(rule);
      }

      // --- Codex ---
      const codexSentinel = await readJson<{ darkroom?: boolean }>(
        join(codexDir, ".cc-settings-version"),
      );
      expect(codexSentinel.darkroom).toBe(false);

      const codexAgentsMd = await readFile(join(codexDir, "AGENTS.md"), "utf8");
      expect(codexAgentsMd).not.toContain("## Tech Stack");
      expect(codexAgentsMd).not.toContain("# Darkroom Engineering Standards");

      for (const absent of [
        "mcp.json",
        ".mcp.json",
        "darkroom/AGENTS.md",
        "skills/fleet",
        "skills/1password",
        "skills/share-learning",
      ]) {
        expect(existsSync(join(codexSource, absent)), `Codex Core must omit ${absent}`).toBe(false);
      }
      expect(existsSync(join(codexSource, "plugin.json"))).toBe(true);
      expect(existsSync(join(codexSource, "skills", "fix", "SKILL.md"))).toBe(true);
      expect(existsSync(join(codexDir, "agents", "linear.toml"))).toBe(false);
      expect(existsSync(join(codexDir, "agents", "implementer.toml"))).toBe(true);
      expect(existsSync(join(codexDir, "agents", "linear.toml"))).toBe(false);

      // --- Antigravity ---
      const agRelease = await readJson<{ darkroom?: boolean }>(
        join(geminiDir, "cc-settings", "installed.json"),
      );
      expect(agRelease.darkroom).toBe(false);

      for (const absent of [
        "rules/darkroom-org.md",
        "agents/linear.md",
        "skills/fleet",
        "skills/1password",
        "skills/share-learning",
      ]) {
        expect(existsSync(join(geminiConfig, absent)), `Antigravity Core must omit ${absent}`).toBe(
          false,
        );
      }
      expect(existsSync(join(geminiConfig, "rules", "darkroom-agents.md"))).toBe(true);
      expect(existsSync(join(geminiConfig, "agents", "implementer.md"))).toBe(true);
      expect(existsSync(join(geminiConfig, "skills", "fix", "SKILL.md"))).toBe(true);

      const agMcp = await readJson<{ mcpServers?: Record<string, unknown> }>(
        join(geminiConfig, "mcp_config.json"),
      );
      expect(agMcp.mcpServers?.figma).toBeUndefined();
      expect(agMcp.mcpServers?.context7).toBeDefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);

  test("fresh Darkroom install (--target=all --darkroom) installs Darkroom layer across all 3 targets", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-darkroom-all-"));
    const claudeDir = join(home, ".claude");
    const codexDir = join(home, ".codex");
    const codexSource = join(codexDir, "darkroom", "source");
    const geminiDir = join(home, ".gemini");
    const geminiConfig = join(geminiDir, "config");

    try {
      const result = await runInstall(home, ["--darkroom"], "all", envWithoutAgy());
      expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);

      // --- Claude Code ---
      const claudeSentinel = await readJson<{ darkroom?: boolean }>(
        join(claudeDir, ".cc-settings-version"),
      );
      expect(claudeSentinel.darkroom).toBe(true);

      const claudeMd = await readFile(join(claudeDir, "CLAUDE.md"), "utf8");
      const darkroomAgentsIdx = claudeMd.indexOf("@darkroom/AGENTS.md");
      const darkroomClaudeIdx = claudeMd.indexOf("@darkroom/CLAUDE.md");
      const personalIdx = claudeMd.indexOf("@personal.md");
      expect(darkroomAgentsIdx).toBeGreaterThanOrEqual(0);
      expect(darkroomClaudeIdx).toBeGreaterThan(darkroomAgentsIdx);
      expect(personalIdx).toBeGreaterThan(darkroomClaudeIdx);

      for (const present of [
        "darkroom/AGENTS.md",
        "darkroom/CLAUDE.md",
        "agents/linear.md",
        "output-styles/darkroom.md",
        "skills/fleet/SKILL.md",
        "skills/1password/SKILL.md",
        "skills/share-learning/SKILL.md",
        "rules/releases.md",
        "rules/writing.md",
        "profiles/webgl.md",
      ]) {
        expect(existsSync(join(claudeDir, present)), `Claude --darkroom must ship ${present}`).toBe(
          true,
        );
      }

      const claudeJson = await readJson<{ mcpServers?: Record<string, unknown> }>(
        join(home, ".claude.json"),
      );
      expect(claudeJson.mcpServers?.figma).toBeDefined();

      const claudeSettings = await readJson<{
        outputStyle?: string;
        attribution?: unknown;
      }>(join(claudeDir, "settings.json"));
      expect(claudeSettings.outputStyle).toBe("Darkroom");
      expect(claudeSettings.attribution).toBeDefined();

      // --- Codex ---
      const codexSentinel = await readJson<{ darkroom?: boolean }>(
        join(codexDir, ".cc-settings-version"),
      );
      expect(codexSentinel.darkroom).toBe(true);

      const codexAgentsMd = await readFile(join(codexDir, "AGENTS.md"), "utf8");
      expect(codexAgentsMd).toContain("## Tech Stack");

      for (const present of [
        "mcp.json",
        ".mcp.json",
        "darkroom/AGENTS.md",
        "skills/fleet/SKILL.md",
      ]) {
        expect(
          existsSync(join(codexSource, present)),
          `Codex --darkroom must ship ${present}`,
        ).toBe(true);
      }
      expect(existsSync(join(codexDir, "agents", "linear.toml"))).toBe(true);

      // --- Antigravity ---
      const agRelease = await readJson<{ darkroom?: boolean }>(
        join(geminiDir, "cc-settings", "installed.json"),
      );
      expect(agRelease.darkroom).toBe(true);

      for (const present of [
        "rules/darkroom-org.md",
        "agents/linear.md",
        "skills/fleet/SKILL.md",
      ]) {
        expect(
          existsSync(join(geminiConfig, present)),
          `Antigravity --darkroom must ship ${present}`,
        ).toBe(true);
      }
      const agMcp = await readJson<{ mcpServers?: Record<string, unknown> }>(
        join(geminiConfig, "mcp_config.json"),
      );
      expect(agMcp.mcpServers?.figma).toBeDefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);

  test("toggling --darkroom -> --no-darkroom strips Darkroom layer and bare reinstall preserves false", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-darkroom-toggle-"));
    const claudeDir = join(home, ".claude");
    const codexDir = join(home, ".codex");
    const codexSource = join(codexDir, "darkroom", "source");
    const geminiDir = join(home, ".gemini");
    const geminiConfig = join(geminiDir, "config");
    const env = envWithoutAgy();

    try {
      // 1. Install with --darkroom
      const darkroomInstall = await runInstall(home, ["--darkroom"], "all", env);
      expect(darkroomInstall.exitCode, `${darkroomInstall.stdout}\n${darkroomInstall.stderr}`).toBe(
        0,
      );
      expect(existsSync(join(claudeDir, "darkroom", "AGENTS.md"))).toBe(true);
      expect(existsSync(join(codexSource, "mcp.json"))).toBe(true);
      expect(existsSync(join(geminiConfig, "rules", "darkroom-org.md"))).toBe(true);

      // 2. Toggle off with --no-darkroom
      const toggleOff = await runInstall(home, ["--no-darkroom"], "all", env);
      expect(toggleOff.exitCode, `${toggleOff.stdout}\n${toggleOff.stderr}`).toBe(0);

      // Claude stripped
      expect(
        (await readJson<{ darkroom?: boolean }>(join(claudeDir, ".cc-settings-version"))).darkroom,
      ).toBe(false);
      expect(await readFile(join(claudeDir, "CLAUDE.md"), "utf8")).not.toContain("@darkroom/");
      for (const removed of [
        "darkroom",
        "agents/linear.md",
        "output-styles/darkroom.md",
        "skills/fleet",
        "skills/1password",
        "skills/share-learning",
        "rules/releases.md",
        "rules/writing.md",
        "profiles/webgl.md",
      ]) {
        expect(existsSync(join(claudeDir, removed)), `Claude must strip ${removed}`).toBe(false);
      }
      const claudeJson = await readJson<{ mcpServers?: Record<string, unknown> }>(
        join(home, ".claude.json"),
      );
      expect(claudeJson.mcpServers?.figma).toBeUndefined();
      const claudeSettings = await readJson<{ outputStyle?: string; attribution?: unknown }>(
        join(claudeDir, "settings.json"),
      );
      expect(claudeSettings.outputStyle).not.toBe("Darkroom");
      expect(claudeSettings.attribution).toBeUndefined();

      // Codex stripped
      expect(
        (await readJson<{ darkroom?: boolean }>(join(codexDir, ".cc-settings-version"))).darkroom,
      ).toBe(false);
      expect(await readFile(join(codexDir, "AGENTS.md"), "utf8")).not.toContain("## Tech Stack");
      for (const removed of [
        "mcp.json",
        ".mcp.json",
        "darkroom/AGENTS.md",
        "skills/fleet",
        "skills/1password",
      ]) {
        expect(existsSync(join(codexSource, removed)), `Codex must strip ${removed}`).toBe(false);
      }
      expect(existsSync(join(codexDir, "agents", "linear.toml"))).toBe(false);

      // Antigravity stripped
      expect(
        (await readJson<{ darkroom?: boolean }>(join(geminiDir, "cc-settings", "installed.json")))
          .darkroom,
      ).toBe(false);
      for (const removed of ["rules/darkroom-org.md", "agents/linear.md", "skills/fleet"]) {
        expect(existsSync(join(geminiConfig, removed)), `Antigravity must strip ${removed}`).toBe(
          false,
        );
      }
      const agMcp = await readJson<{ mcpServers?: Record<string, unknown> }>(
        join(geminiConfig, "mcp_config.json"),
      );
      expect(agMcp.mcpServers?.figma).toBeUndefined();

      // 3. Bare reinstall after --no-darkroom preserves darkroom: false
      const bareReinstall = await runInstall(home, [], "all", env);
      expect(bareReinstall.exitCode, `${bareReinstall.stdout}\n${bareReinstall.stderr}`).toBe(0);
      expect(
        (await readJson<{ darkroom?: boolean }>(join(claudeDir, ".cc-settings-version"))).darkroom,
      ).toBe(false);
      expect(
        (await readJson<{ darkroom?: boolean }>(join(codexDir, ".cc-settings-version"))).darkroom,
      ).toBe(false);
      expect(
        (await readJson<{ darkroom?: boolean }>(join(geminiDir, "cc-settings", "installed.json")))
          .darkroom,
      ).toBe(false);
      expect(existsSync(join(claudeDir, "output-styles", "darkroom.md"))).toBe(false);
      expect(existsSync(join(codexSource, "mcp.json"))).toBe(false);
      expect(existsSync(join(geminiConfig, "rules", "darkroom-org.md"))).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 240_000);

  test("pre-split sentinels and bare reinstall after --darkroom preserve darkroom: true", async () => {
    // Unit-level precedence check for pre-split sentinel resolution.
    expect(resolveDarkroomOption(undefined, [{ darkroom: undefined, isPreSplit: true }])).toBe(
      true,
    );
    expect(resolveDarkroomOption(undefined, [{ darkroom: false, isPreSplit: false }])).toBe(false);
    expect(resolveDarkroomOption(false, [{ darkroom: undefined, isPreSplit: true }])).toBe(false);
    expect(resolveDarkroomOption(true, [{ darkroom: false, isPreSplit: false }])).toBe(true);

    const home = await mkdtemp(join(tmpdir(), "cc-e2e-darkroom-presplit-"));
    const claudeDir = join(home, ".claude");
    const codexDir = join(home, ".codex");
    const codexSource = join(codexDir, "darkroom", "source");
    const geminiDir = join(home, ".gemini");
    const geminiConfig = join(geminiDir, "config");
    const env = envWithoutAgy();

    try {
      // 1. Install with --darkroom, then verify bare reinstall preserves darkroom: true.
      expect((await runInstall(home, ["--darkroom"], "all", env)).exitCode).toBe(0);
      const bareAfterDarkroom = await runInstall(home, [], "all", env);
      expect(
        bareAfterDarkroom.exitCode,
        `${bareAfterDarkroom.stdout}\n${bareAfterDarkroom.stderr}`,
      ).toBe(0);
      expect(
        (await readJson<{ darkroom?: boolean }>(join(claudeDir, ".cc-settings-version"))).darkroom,
      ).toBe(true);
      expect(
        (await readJson<{ darkroom?: boolean }>(join(codexDir, ".cc-settings-version"))).darkroom,
      ).toBe(true);
      expect(
        (await readJson<{ darkroom?: boolean }>(join(geminiDir, "cc-settings", "installed.json")))
          .darkroom,
      ).toBe(true);

      // 2. Downgrade all 3 sentinels to pre-split shape (no `darkroom` field;
      //    Claude manifest <= 91, Codex manifest <= 75, Antigravity no `darkroom`)
      //    and remove only the files newly added in the split release so ownership
      //    validation sees an exact pre-split install.
      const claudeSentinelPath = join(claudeDir, ".cc-settings-version");
      const claudeSentinel = await readJson<
        Record<string, unknown> & { managed_files: Record<string, string> }
      >(claudeSentinelPath);
      const v91ClaudePaths = new Set([
        ...claudeManagedManifestPaths(
          CLAUDE_PRE_SPLIT_MAX_MANIFEST_VERSION,
          "full",
          "pre-split-fixture",
          true,
        ),
        ".cc-settings-hooks-fingerprint",
        ".cc-settings-src-manifest",
        ".cc-settings-baseline.json",
      ]);
      const removeWithEmptyParents = async (root: string, rel: string) => {
        const target = join(root, rel);
        await rm(target, { force: true });
        for (let dir = dirname(target); dir !== root && dir.startsWith(root); dir = dirname(dir)) {
          try {
            await rmdir(dir);
          } catch {
            break;
          }
        }
      };

      for (const rel of Object.keys(claudeSentinel.managed_files)) {
        if (v91ClaudePaths.has(rel)) continue;
        delete claudeSentinel.managed_files[rel];
        await removeWithEmptyParents(claudeDir, rel);
      }
      await rm(join(claudeDir, "darkroom"), { recursive: true, force: true });
      delete claudeSentinel.darkroom;
      claudeSentinel.managed_files_manifest_version = CLAUDE_PRE_SPLIT_MAX_MANIFEST_VERSION;
      await writeFile(claudeSentinelPath, `${JSON.stringify(claudeSentinel, null, 2)}\n`);

      const codexSentinelPath = join(codexDir, ".cc-settings-version");
      const codexSentinel = await readJson<
        Record<string, unknown> & { managed_source_hashes: Record<string, string> }
      >(codexSentinelPath);
      const v75RuntimePaths = runtimePathsForVersion(
        CODEX_PRE_SPLIT_MAX_MANIFEST_VERSION,
        "pre-split-fixture",
        true,
      );
      const v75RuntimeSet = new Set(v75RuntimePaths);
      for (const rel of Object.keys(codexSentinel.managed_source_hashes)) {
        if (!v75RuntimeSet.has(rel)) {
          await removeWithEmptyParents(codexSource, rel);
        }
      }
      await rm(join(codexSource, "darkroom"), { recursive: true, force: true });
      codexSentinel.managed_source_hashes = Object.fromEntries(
        v75RuntimePaths
          .filter((rel) => rel in codexSentinel.managed_source_hashes)
          .map((rel) => [rel, codexSentinel.managed_source_hashes[rel] as string]),
      );
      delete codexSentinel.darkroom;
      codexSentinel.runtime_manifest_version = CODEX_PRE_SPLIT_MAX_MANIFEST_VERSION;
      await writeFile(codexSentinelPath, `${JSON.stringify(codexSentinel, null, 2)}\n`);

      const agSentinelPath = join(geminiDir, "cc-settings", "installed.json");
      const agSentinel = await readJson<Record<string, unknown>>(agSentinelPath);
      delete agSentinel.darkroom;
      await writeFile(agSentinelPath, `${JSON.stringify(agSentinel, null, 2)}\n`);

      // 3. Bare upgrade across all 3 targets must preserve darkroom: true!
      const preSplitUpgrade = await runInstall(home, [], "all", env);
      expect(preSplitUpgrade.exitCode, `${preSplitUpgrade.stdout}\n${preSplitUpgrade.stderr}`).toBe(
        0,
      );

      expect((await readJson<{ darkroom?: boolean }>(claudeSentinelPath)).darkroom).toBe(true);
      expect(existsSync(join(claudeDir, "darkroom", "AGENTS.md"))).toBe(true);
      expect(existsSync(join(claudeDir, "output-styles", "darkroom.md"))).toBe(true);

      expect((await readJson<{ darkroom?: boolean }>(codexSentinelPath)).darkroom).toBe(true);
      expect(existsSync(join(codexSource, "mcp.json"))).toBe(true);
      expect(existsSync(join(codexSource, "darkroom", "AGENTS.md"))).toBe(true);

      expect((await readJson<{ darkroom?: boolean }>(agSentinelPath)).darkroom).toBe(true);
      expect(existsSync(join(geminiConfig, "rules", "darkroom-org.md"))).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 240_000);

  test.each([
    ["Core", [] as string[]],
    ["Darkroom", ["--darkroom"]],
  ] as const)(
    "rollback and uninstall succeed cleanly after %s install (--target=all)",
    async (_label, flags) => {
      const home = await mkdtemp(join(tmpdir(), `cc-e2e-darkroom-lifecycle-${_label}-`));
      const env = envWithoutAgy();
      try {
        const first = await runInstall(home, [...flags], "all", env);
        expect(first.exitCode, `${first.stdout}\n${first.stderr}`).toBe(0);

        const second = await runInstall(home, [...flags], "all", env);
        expect(second.exitCode, `${second.stdout}\n${second.stderr}`).toBe(0);

        const rollback = await runInstall(home, ["--rollback"], "all", env);
        expect(rollback.exitCode, `${rollback.stdout}\n${rollback.stderr}`).toBe(0);
        expect(existsSync(join(home, ".claude", ".cc-settings-version"))).toBe(true);
        expect(existsSync(join(home, ".codex", ".cc-settings-version"))).toBe(true);
        expect(existsSync(join(home, ".gemini", "cc-settings", "installed.json"))).toBe(true);

        const uninstall = await runInstall(home, ["--uninstall"], "all", env);
        expect(uninstall.exitCode, `${uninstall.stdout}\n${uninstall.stderr}`).toBe(0);
        expect(existsSync(join(home, ".claude", ".cc-settings-version"))).toBe(false);
        expect(existsSync(join(home, ".codex", ".cc-settings-version"))).toBe(false);
        expect(existsSync(join(home, ".gemini", "cc-settings", "installed.json"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    240_000,
  );

  test("bare combined upgrade preserves per-target layer choice and user files under ~/.claude/darkroom", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-e2e-darkroom-pertarget-"));
    const claudeDir = join(home, ".claude");
    const codexDir = join(home, ".codex");
    const env = envWithoutAgy();
    try {
      expect((await runInstall(home, ["--darkroom"], "claude", env)).exitCode).toBe(0);
      expect((await runInstall(home, ["--no-darkroom"], "codex", env)).exitCode).toBe(0);

      const userNote = join(claudeDir, "darkroom", "my-notes.md");
      await writeFile(userNote, "keep my custom note\n", "utf8");

      // Bare combined reinstall must keep Claude on Darkroom and Codex on Core.
      const bareBoth = await runInstall(home, [], "both", env);
      expect(bareBoth.exitCode, `${bareBoth.stdout}\n${bareBoth.stderr}`).toBe(0);
      expect(
        (await readJson<{ darkroom?: boolean }>(join(claudeDir, ".cc-settings-version"))).darkroom,
      ).toBe(true);
      expect(
        (await readJson<{ darkroom?: boolean }>(join(codexDir, ".cc-settings-version"))).darkroom,
      ).toBe(false);
      expect(existsSync(join(codexDir, "darkroom", "source", "mcp.json"))).toBe(false);
      expect(await readFile(userNote, "utf8")).toBe("keep my custom note\n");

      // Toggling Claude to --no-darkroom removes only Engine-owned files in ~/.claude/darkroom.
      const optOut = await runInstall(home, ["--no-darkroom"], "claude", env);
      expect(optOut.exitCode, `${optOut.stdout}\n${optOut.stderr}`).toBe(0);
      expect(existsSync(join(claudeDir, "darkroom", "AGENTS.md"))).toBe(false);
      expect(existsSync(join(claudeDir, "darkroom", "CLAUDE.md"))).toBe(false);
      expect(await readFile(userNote, "utf8")).toBe("keep my custom note\n");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 180_000);

  test.each([
    ["--light --darkroom", ["--light", "--darkroom"], /--light and --darkroom cannot be combined/i],
    [
      "--darkroom --no-darkroom",
      ["--darkroom", "--no-darkroom"],
      /--darkroom and --no-darkroom cannot be combined/i,
    ],
    [
      "--migrate-only --darkroom",
      ["--migrate-only", "--darkroom"],
      /--migrate-only updates settings only/i,
    ],
    [
      "--migrate-only --no-darkroom",
      ["--migrate-only", "--no-darkroom"],
      /--migrate-only updates settings only/i,
    ],
  ] as const)(
    "CLI validation rejects conflicting flags (%s) before mutating disk",
    async (_label, flags, pattern) => {
      const home = await mkdtemp(join(tmpdir(), "cc-e2e-darkroom-cli-"));
      try {
        const result = await runInstall(home, [...flags], "all", envWithoutAgy());
        expect(result.exitCode).not.toBe(0);
        expect(`${result.stdout}\n${result.stderr}`).toMatch(pattern);
        expect(existsSync(join(home, ".claude"))).toBe(false);
        expect(existsSync(join(home, ".codex"))).toBe(false);
        expect(existsSync(join(home, ".gemini"))).toBe(false);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
