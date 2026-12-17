// Runtime policy gating tests for Core vs Darkroom layer (OSS-250 / #360).
// Covers settings composition, dispatch handler filtering, safety-net policy
// gating, visual-proof house-voice gating, session-start awareness gating, and
// package-manager-neutral docs install reminders.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { type Handler, runHandlers } from "../src/hooks/dispatch.ts";
import { verdict } from "../src/hooks/visual-proof.ts";
import { composeSettings } from "../src/lib/compose-settings.ts";
import {
  DARKROOM_ENV_KEYS,
  DARKROOM_HOOK_HANDLERS,
  DARKROOM_PERMISSION_ALLOW_RULES,
  DARKROOM_PERMISSION_ASK_RULES,
} from "../src/lib/darkroom-layer.ts";
import type { HookIO } from "../src/lib/hook-runtime.ts";
import { Settings } from "../src/schemas/settings.ts";
import { GIT_ISOLATION_ENV } from "./support/git.ts";

setDefaultTimeout(30_000);

const REPO = resolve(import.meta.dir, "..");
const SAFETY_NET = resolve(REPO, "src", "hooks", "safety-net.ts");
const SESSION_START = resolve(REPO, "src", "scripts", "session-start.ts");
const CHECK_DOCS = resolve(REPO, "src", "scripts", "check-docs-before-install.ts");

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const prior = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prior.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prior) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("composeSettings — Core vs Darkroom", () => {
  test("darkroom: false strips Darkroom-only keys while preserving Core config and schema validity", async () => {
    const core = await composeSettings(REPO, { darkroom: false });
    expect(Settings.safeParse(core).success).toBe(true);

    expect(core).not.toHaveProperty("outputStyle");
    expect(core).not.toHaveProperty("attribution");

    const env = core.env as Record<string, unknown>;
    for (const key of DARKROOM_ENV_KEYS) {
      expect(env).not.toHaveProperty(key);
    }

    const mcp = core.mcpServers as Record<string, unknown>;
    expect(mcp).not.toHaveProperty("figma");
    expect(mcp).toHaveProperty("context7");
    expect(mcp).toHaveProperty("tldr");

    expect(core).toHaveProperty("hooks");

    const perms = core.permissions as { allow: string[]; ask: string[]; deny: string[] };
    for (const rule of DARKROOM_PERMISSION_ALLOW_RULES) {
      expect(perms.allow).not.toContain(rule);
    }
    for (const rule of DARKROOM_PERMISSION_ASK_RULES) {
      expect(perms.ask).not.toContain(rule);
    }
    expect(perms.allow).toContain("Bash(git status:*)");
    expect(perms.ask).toContain("Bash(git branch -D:*)");
    expect(perms.deny.length).toBeGreaterThan(0);
  });

  test("darkroom: true preserves Figma MCP, outputStyle, attribution, env, and permissions", async () => {
    const full = await composeSettings(REPO, { darkroom: true });
    expect(Settings.safeParse(full).success).toBe(true);

    expect(full.outputStyle).toBe("Darkroom");
    expect(full).toHaveProperty("attribution");

    const env = full.env as Record<string, unknown>;
    for (const key of DARKROOM_ENV_KEYS) {
      expect(env).toHaveProperty(key);
    }

    const mcp = full.mcpServers as Record<string, unknown>;
    expect(mcp).toHaveProperty("figma");
    expect(mcp).toHaveProperty("context7");
    expect(mcp).toHaveProperty("tldr");

    const perms = full.permissions as { allow: string[]; ask: string[] };
    for (const rule of DARKROOM_PERMISSION_ALLOW_RULES) {
      expect(perms.allow).toContain(rule);
    }
    for (const rule of DARKROOM_PERMISSION_ASK_RULES) {
      expect(perms.ask).toContain(rule);
    }
  });
});

describe("safety-net — Core vs Darkroom gating", () => {
  async function runSafetyNet(
    command: string,
    env: Record<string, string | undefined>,
    cwd?: string,
  ): Promise<{ exit: number; stdout: string }> {
    const workdir = cwd ?? (await makeTempDir("cc-sn-cwd-"));
    const proc = Bun.spawn([process.execPath, SAFETY_NET], {
      cwd: tmpdir(),
      stdin: new Blob([
        JSON.stringify({ cwd: workdir, tool_name: "Bash", tool_input: { command } }),
      ]),
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        CC_SAFETY_GH_LOGIN: "cc-test-user",
        ...env,
      },
    });
    const stdout = await new Response(proc.stdout).text();
    const exit = await proc.exited;
    return { exit, stdout };
  }

  test("CC_DARKROOM=0 allows package managers, AI attribution, and non-darkroom gh writes", async () => {
    const env = { CC_DARKROOM: "0" };

    expect(await runSafetyNet("npm install foo", env)).toEqual({ exit: 0, stdout: "" });
    expect(await runSafetyNet("pnpm add foo", env)).toEqual({ exit: 0, stdout: "" });
    expect(await runSafetyNet("yarn add foo", env)).toEqual({ exit: 0, stdout: "" });
    expect(await runSafetyNet("npx cowsay hi", env)).toEqual({ exit: 0, stdout: "" });

    expect(await runSafetyNet('git commit -m "feat: x\n\nCo-Authored-By: Claude"', env)).toEqual({
      exit: 0,
      stdout: "",
    });

    expect(await runSafetyNet('gh issue comment 1 -R some-other-org/repo -b "hi"', env)).toEqual({
      exit: 0,
      stdout: "",
    });
  });

  test("CC_DARKROOM=0 still blocks generic destructive and secret-exposure commands", async () => {
    const env = { CC_DARKROOM: "0" };

    for (const cmd of [
      "rm -rf /",
      "git push --force origin main",
      "cat .env",
      "op read op://v/i/k",
      "gh auth token",
    ]) {
      const res = await runSafetyNet(cmd, env);
      expect([cmd, res.exit]).toEqual([cmd, 2]);
      expect(JSON.parse(res.stdout).decision).toBe("block");
    }
  });

  test("CC_DARKROOM=0 does not allowlist Library/Caches/shipit for rm -rf", async () => {
    // On Linux, tmpdir() is /tmp (which safety-net allows unconditionally), so
    // create the fake home under homedir() when tmpdir() lives in /tmp.
    const baseDir = tmpdir() === "/tmp" || tmpdir().startsWith("/tmp/") ? homedir() : tmpdir();
    const fakeHome = await mkdtemp(join(baseDir, ".cc-sn-home-"));
    tempDirs.push(fakeHome);
    const shipTarget = join(fakeHome, "Library", "Caches", "shipit", "demo");
    await mkdir(shipTarget, { recursive: true });

    // Bash treats backslashes as escapes. Exercise the layer policy with shell separators.
    const command = `rm -rf "${shipTarget.split(sep).join("/")}"`;
    const coreRes = await runSafetyNet(command, {
      CC_DARKROOM: "0",
      HOME: fakeHome,
      USERPROFILE: fakeHome,
    });
    expect(coreRes.exit).toBe(2);

    const studio = {
      CC_DARKROOM: "1",
      HOME: fakeHome,
      USERPROFILE: fakeHome,
    };
    const darkroomRes = await runSafetyNet(command, studio);
    expect(darkroomRes).toEqual({ exit: 0, stdout: "" });
    if (sep === "\\") {
      const unresolved = await runSafetyNet(`rm -rf "${shipTarget}"`, studio);
      expect(unresolved.exit).toBe(2);
      expect(JSON.parse(unresolved.stdout).reason).toContain("unresolved target path");
    }
  });

  test("CC_DARKROOM=1 enforces Darkroom-specific policies", async () => {
    const env = { CC_DARKROOM: "1" };

    for (const cmd of [
      "npm install foo",
      'git commit -m "feat: x\n\nCo-Authored-By: Claude"',
      'gh issue comment 1 -R some-other-org/repo -b "hi"',
    ]) {
      const res = await runSafetyNet(cmd, env);
      expect([cmd, res.exit]).toEqual([cmd, 2]);
      expect(JSON.parse(res.stdout).decision).toBe("block");
    }
  });
});

describe("visual-proof — Core vs Darkroom gating", () => {
  function git(cwd: string, ...args: string[]): void {
    const r = Bun.spawnSync(["git", "-C", cwd, ...args], {
      env: { ...process.env, ...GIT_ISOLATION_ENV },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  }

  async function makeGitRepo(files: string[]): Promise<string> {
    const dir = await makeTempDir("cc-vp-repo-");
    git(dir, "init", "-q", "-b", "main");
    await writeFile(join(dir, "README.md"), "base\n");
    git(dir, "add", "--", "README.md");
    git(
      dir,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-q",
      "-m",
      "chore: init",
    );
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    for (const rel of files) {
      const full = join(dir, rel);
      await mkdir(join(full, ".."), { recursive: true });
      await writeFile(full, `${rel}\n`);
      git(dir, "add", "--", rel);
      git(
        dir,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-q",
        "-m",
        `feat: add ${rel}`,
      );
    }
    return dir;
  }

  test("CC_DARKROOM=0 allows em dashes and filler phrases in PR bodies while still enforcing --body-file and screenshot checks", async () => {
    const logicRepo = await makeGitRepo(["src/util.ts"]);
    const designRepo = await makeGitRepo(["src/Button.tsx"]);
    const bodyDir = await makeTempDir("cc-vp-body-");
    const bodyFile = join(bodyDir, "pr.md");
    await writeFile(bodyFile, "Summary \u2014 let us delve into the change.\n");

    await withEnv({ CC_DARKROOM: "0" }, async () => {
      // Em dash + filler phrase allowed in Core when no design files changed.
      expect(await verdict(`gh pr create --body-file "${bodyFile}"`, logicRepo)).toBeNull();

      // --body-file requirement stays active in Core.
      expect(await verdict('gh pr create --body "plain body"', logicRepo)).toContain("--body-file");

      // UI screenshot proof stays active in Core even when em dashes are allowed.
      expect(await verdict(`gh pr create --body-file "${bodyFile}"`, designRepo)).toContain(
        "[Visual Proof]",
      );
    });

    await withEnv({ CC_DARKROOM: "1" }, async () => {
      // House-voice em dash check active in Darkroom mode.
      expect(await verdict(`gh pr create --body-file "${bodyFile}"`, logicRepo)).toContain(
        "em dash",
      );
    });
  });
});

describe("dispatch — Core vs Darkroom handler filtering", () => {
  function fake(name: string, ran: string[]): Handler {
    return {
      name,
      load: async () => ({
        main: async (_io: HookIO) => {
          ran.push(name);
        },
      }),
    };
  }

  test("CC_DARKROOM=0 skips Darkroom handlers while running Core handlers", async () => {
    const ran: string[] = [];
    const handlers: Handler[] = [
      fake("safety-net", ran),
      fake("freeze-guard", ran),
      ...DARKROOM_HOOK_HANDLERS.map((name) => fake(name, ran)),
      fake("tool-cadence", ran),
    ];
    const raw = JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } });

    await withEnv({ CC_DARKROOM: "0" }, async () => {
      await runHandlers(raw, handlers);
    });
    expect(ran).toEqual(["safety-net", "freeze-guard", "tool-cadence"]);

    ran.length = 0;
    await withEnv({ CC_DARKROOM: "1" }, async () => {
      await runHandlers(raw, handlers);
    });
    expect(ran).toEqual(["safety-net", "freeze-guard", ...DARKROOM_HOOK_HANDLERS, "tool-cadence"]);
  });
});

describe("session-start — Core vs Darkroom gating", () => {
  test("CC_DARKROOM=0 skips Fleet awareness and linear-map cleanup while keeping PROJECT CONTEXT", async () => {
    const fakeHome = await makeTempDir("cc-ss-home-");
    const fleetCfg = join(fakeHome, ".config", "fleet");
    const fleetBin = join(fakeHome, ".local", "share", "fleet", "bin");
    const claudeTmp = join(fakeHome, ".claude", "tmp");
    await mkdir(fleetCfg, { recursive: true });
    await mkdir(fleetBin, { recursive: true });
    await mkdir(claudeTmp, { recursive: true });
    await writeFile(join(fleetCfg, "fleet.env"), "TEST=1\n");
    await writeFile(join(fleetBin, "fleet-run.ts"), "// stub\n");
    const linearMap = join(claudeTmp, "linear-map.json");
    await writeFile(linearMap, "{}");

    const proc = Bun.spawn([process.execPath, SESSION_START], {
      cwd: REPO,
      stdin: new Blob([JSON.stringify({})]),
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        CC_DARKROOM: "0",
      },
    });
    const stdout = await new Response(proc.stdout).text();
    const exit = await proc.exited;

    expect(exit).toBe(0);
    expect(stdout).not.toContain("Fleet: installed");
    expect(stdout).not.toContain("1Password:");
    expect(stdout).not.toContain("Linear:");
    expect(stdout).toContain("PROJECT CONTEXT");
    expect(existsSync(linearMap)).toBe(true);
  });
});

describe("check-docs-before-install — neutral package manager support", () => {
  async function runCheckDocs(command: string): Promise<string> {
    const proc = Bun.spawn([process.execPath, CHECK_DOCS], {
      stdin: new Blob([JSON.stringify({ tool_name: "Bash", tool_input: { command } })]),
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(proc.stdout).text();
    await proc.exited;
    return stdout;
  }

  test("fires for pnpm install and yarn add with package-manager-neutral wording", async () => {
    for (const cmd of ["pnpm install zod", "yarn add zod", "npm install zod"]) {
      const stdout = await runCheckDocs(cmd);
      const parsed = JSON.parse(stdout) as {
        hookSpecificOutput: { additionalContext: string };
      };
      expect(parsed.hookSpecificOutput.additionalContext).toContain("Installing 'zod'");
      expect(parsed.hookSpecificOutput.additionalContext).not.toContain("bun info");
    }
  });
});
