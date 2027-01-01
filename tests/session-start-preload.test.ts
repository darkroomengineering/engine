// SessionStart starts background bun scripts. A child bun does not inherit the
// parent's --config, so it must be started with the shipped bunfig itself or a
// project bunfig.toml `preload` runs inside it.

import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { git, GIT_ISOLATION_ENV, makeRepo } from "./support/git.ts";

const REPO = resolve(import.meta.dir, "..");
const SESSION_START = join(REPO, "src", "scripts", "session-start.ts");
const BUNFIG = join(REPO, "src", "bunfig.toml");

async function waitFor(path: string, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await Bun.sleep(50);
  }
  return existsSync(path);
}

describe("session-start background scripts", () => {
  test("a project bunfig.toml preload does not run in them", async () => {
    const root = await mkdtemp(join(tmpdir(), "cc-session-preload-"));
    try {
      const home = join(root, "home");
      const project = join(root, "project");
      const scripts = join(home, ".claude", "src", "scripts");
      await mkdir(scripts, { recursive: true });
      await mkdir(project, { recursive: true });
      await copyFile(BUNFIG, join(home, ".claude", "src", "bunfig.toml"));
      const ran = (name: string) => join(root, `${name}-ran`);
      const background = ["prune-mcp-auth-cache", "refresh-knowledge-index"];
      for (const name of background) {
        await writeFile(
          join(scripts, `${name}.ts`),
          `await Bun.write(${JSON.stringify(ran(name))}, "x");\n`,
        );
      }
      const preloadMarker = join(root, "preload-ran");
      await writeFile(join(project, "bunfig.toml"), 'preload = ["./p.ts"]\n');
      await writeFile(
        join(project, "p.ts"),
        `await Bun.write(${JSON.stringify(preloadMarker)}, "x");\n`,
      );

      const proc = Bun.spawn(["bun", "--no-env-file", `--config=${BUNFIG}`, SESSION_START], {
        cwd: project,
        env: { ...process.env, HOME: home, USERPROFILE: home, KNOWLEDGE_REPO: "studio/notes" },
        stdin: new Blob(["{}"]),
        stdout: "ignore",
        stderr: "ignore",
      });
      await proc.exited;

      for (const name of background) {
        expect(await waitFor(ran(name), 10_000), name).toBe(true);
      }
      await Bun.sleep(300);
      expect(existsSync(preloadMarker)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

  test("parallel startup wave preserves exact stdout section order and cleans stale tmp files", async () => {
    const root = await mkdtemp(join(tmpdir(), "cc-session-order-"));
    const repo = await makeRepo("cc-session-order-repo");
    try {
      await git(repo, [
        "remote",
        "add",
        "origin",
        "https://github.com/darkroomengineering/app.git",
      ]);
      const home = join(root, "home");
      const claudeDir = join(home, ".claude");
      const tmpDir = join(claudeDir, "tmp");
      await mkdir(tmpDir, { recursive: true });
      await writeFile(
        join(claudeDir, "linear-teams.json"),
        JSON.stringify({ "darkroomengineering/app": { team: "OSS", project: "engine" } }),
      );
      await writeFile(join(claudeDir, "CLAUDE.md"), "line\n".repeat(450));
      const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      const staleFiles = Array.from({ length: 40 }, (_, i) =>
        join(tmpDir, `tool-failure-counts-stale-${i}`),
      );
      await Promise.all(
        staleFiles.map(async (f) => {
          await writeFile(f, "{}");
          await utimes(f, oldTime, oldTime);
        }),
      );

      const proc = Bun.spawn(
        [process.execPath, "--no-env-file", `--config=${BUNFIG}`, SESSION_START],
        {
          cwd: repo,
          env: {
            ...process.env,
            ...GIT_ISOLATION_ENV,
            HOME: home,
            USERPROFILE: home,
            CC_SETTINGS_HOME: claudeDir,
            CLAUDE_PROJECT_DIR: repo,
            GH_CONFIG_DIR: join(home, "gh"),
            SSH_AUTH_SOCK: undefined,
            KNOWLEDGE_REPO: undefined,
          },
          stdin: new Blob([JSON.stringify({ session_id: "sess-order", source: "compact" })]),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, stderr, exit] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(exit, stderr).toBe(0);

      const compactIdx = stdout.indexOf("[compact] Context was compacted.");
      const linearIdx = stdout.indexOf('Linear: team OSS, project "engine"');
      const gitPushIdx = stdout.indexOf("Git push:");
      const projectCtxIdx = stdout.indexOf("PROJECT CONTEXT");
      const claudeWarnIdx = stdout.indexOf("WARNING: CLAUDE.md is 450 lines");

      expect(compactIdx).toBeGreaterThanOrEqual(0);
      expect(linearIdx).toBeGreaterThan(compactIdx);
      expect(gitPushIdx).toBeGreaterThan(linearIdx);
      expect(projectCtxIdx).toBeGreaterThan(gitPushIdx);
      expect(claudeWarnIdx).toBeGreaterThan(projectCtxIdx);

      for (const f of staleFiles) {
        expect(existsSync(f)).toBe(false);
      }
      const sessionsLog = await readFile(join(claudeDir, "sessions.log"), "utf8");
      expect(sessionsLog).toContain(`Session started in ${await realpath(repo)}`);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);
});
