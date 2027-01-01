import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { cleanupSwarmBoardDir, SWARM_BOARD_FILENAME } from "../src/lib/swarm-board.ts";
import {
  appendSwarmRunTelemetry,
  cleanupSwarmWorktrees,
  executeSwarmBatch,
  landSwarmWorktrees,
  SWARM_DEPTH_ENV,
  type SwarmProgressEvent,
  truncateUtf8,
} from "../src/lib/swarm-exec.ts";
import { HEADLESS_CAPABILITIES, type SwarmEnvironment } from "../src/lib/swarm-routing.ts";

const POSIX = process.platform !== "win32";

async function runGit(args: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const exit = await proc.exited;
  if (exit !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${await new Response(proc.stderr).text()}`);
  }
}

async function createTempRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "swarm-repo-"));
  await mkdir(join(dir, "src", "api"), { recursive: true });
  await mkdir(join(dir, "src", "ui"), { recursive: true });
  await writeFile(join(dir, "README.md"), "# Demo\n");
  await writeFile(join(dir, "src", "api", "index.ts"), "export const api = 1;\n");
  await writeFile(join(dir, "src", "ui", "index.ts"), "export const ui = 1;\n");
  await runGit(["init", "-q", "-b", "main"], dir);
  await runGit(["config", "user.email", "test@example.com"], dir);
  await runGit(["config", "user.name", "Test User"], dir);
  await runGit(["config", "commit.gpgsign", "false"], dir);
  await runGit(["add", "."], dir);
  await runGit(["commit", "-q", "-m", "init"], dir);
  return dir;
}

async function writeStub(binDir: string, name: string, script: string): Promise<string> {
  const file = join(binDir, name);
  await writeFile(file, `#!/bin/sh\n${script}\n`);
  await chmod(file, 0o755);
  return file;
}

function makeStubEnv(
  binDir: string,
  host: SwarmEnvironment["currentHost"] = "claude",
): SwarmEnvironment {
  return {
    currentHost: host,
    detectedAt: new Date().toISOString(),
    harnesses: {
      claude: {
        harness: "claude",
        installed: true,
        binaryPath: join(binDir, "claude"),
        available: true,
        quotaBand: "normal",
        reason: "ready",
        capabilities: HEADLESS_CAPABILITIES.claude,
      },
      codex: {
        harness: "codex",
        installed: true,
        binaryPath: join(binDir, "codex"),
        available: true,
        quotaBand: "normal",
        reason: "ready",
        capabilities: HEADLESS_CAPABILITIES.codex,
      },
      agy: {
        harness: "agy",
        installed: true,
        binaryPath: join(binDir, "agy"),
        available: true,
        quotaBand: "normal",
        reason: "ready",
        capabilities: HEADLESS_CAPABILITIES.agy,
      },
    },
  };
}

describe.skipIf(!POSIX)("executeSwarmBatch — E2E parallel cross-CLI worktree execution", () => {
  test("fans out write, read, and native-MCP lanes across codex, claude, and agy in parallel", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-"));
    let worktreeRoot: string | null = null;
    try {
      await writeStub(
        binDir,
        "codex",
        [
          'if [ "$ENGINE_SWARM_DEPTH" != "1" ]; then echo "missing depth" >&2; exit 9; fi',
          "cat >/dev/null",
          'printf "export const api = 2;\\n" > src/api/index.ts',
          'echo "codex updated api"',
        ].join("\n"),
      );
      await writeStub(
        binDir,
        "claude",
        [
          'if [ "$ENGINE_SWARM_DEPTH" != "1" ]; then echo "missing depth" >&2; exit 9; fi',
          "cat >/dev/null",
          'printf "export const ui = 2;\\n" > src/ui/index.ts',
          'echo "claude updated ui"',
        ].join("\n"),
      );
      await writeStub(
        binDir,
        "agy",
        [
          'if [ "$ENGINE_SWARM_DEPTH" != "1" ]; then echo "missing depth" >&2; exit 9; fi',
          "cat >/dev/null",
          'printf \'{"event":"init","init":{"model":"gemini-4-neon-high"}}\\n\'',
          'printf \'{"event":"result","result":{"status":"SUCCESS","response":"agy perf findings"}}\\n\'',
        ].join("\n"),
      );

      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const receipt = await executeSwarmBatch(
        {
          allowAllInstalled: true,
          spread: true,
          lanes: [
            {
              id: "api",
              role: "implement",
              paths: ["src/api"],
              prompt: "Update api export to 2",
              verify: "grep -q 'api = 2' src/api/index.ts",
            },
            {
              id: "ui",
              role: "implement",
              paths: ["src/ui"],
              prompt: "Update ui export to 2",
              verify: "grep -q 'ui = 2' src/ui/index.ts",
            },
            {
              id: "perf",
              role: "perf",
              prompt: "Analyze performance",
            },
            {
              id: "qa",
              role: "test",
              mode: "read",
              capabilities: ["mcp:browsee"],
              prompt: "Check live page",
            },
          ],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: "all", allowVerify: true },
      );

      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok, JSON.stringify(receipt, null, 2)).toBe(true);
      expect(worktreeRoot).not.toBeNull();

      const byId = new Map(receipt.results.map((r) => [r.laneId, r]));
      const api = byId.get("api");
      const ui = byId.get("ui");
      const perf = byId.get("perf");
      const qa = byId.get("qa");

      expect(api).toMatchObject({
        status: "succeeded",
        harness: "codex",
        changedFiles: ["src/api/index.ts"],
        verify: { passed: true, exitCode: 0 },
      });
      expect(ui).toMatchObject({
        status: "succeeded",
        harness: "claude",
        changedFiles: ["src/ui/index.ts"],
        verify: { passed: true, exitCode: 0 },
      });
      expect(perf).toMatchObject({
        status: "succeeded",
        harness: "agy",
        output: "agy perf findings",
      });
      expect(qa).toMatchObject({
        status: "delegate-native",
        host: "claude",
        nativeAgent: "tester",
      });

      // Main repo tree must remain untouched until lead explicitly lands worktrees.
      expect(await readFile(join(repo, "src", "api", "index.ts"), "utf8")).toBe(
        "export const api = 1;\n",
      );
      expect(await readFile(join(repo, "src", "ui", "index.ts"), "utf8")).toBe(
        "export const ui = 1;\n",
      );

      if (worktreeRoot) {
        const cleaned = await cleanupSwarmWorktrees(repo, worktreeRoot);
        expect(cleaned.removed.length).toBe(2);
        expect(existsSync(worktreeRoot)).toBe(false);
        worktreeRoot = null;
      }
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("flags out-of-scope edits as scope-violation", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-scope-"));
    let worktreeRoot: string | null = null;
    try {
      await writeStub(
        binDir,
        "codex",
        ["cat >/dev/null", 'printf "hijacked\\n" >> README.md', 'echo "done"'].join("\n"),
      );
      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const receipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [
            {
              id: "api",
              role: "implement",
              paths: ["src/api"],
              prompt: "Touch only src/api",
            },
          ],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: ["codex"], allowVerify: true },
      );
      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok).toBe(false);
      expect(receipt.results[0]).toMatchObject({
        status: "scope-violation",
        outOfScopeFiles: ["README.md"],
      });
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("refuses nested swarm execution when ENGINE_SWARM_DEPTH >= 1", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-depth-"));
    try {
      const receipt = await executeSwarmBatch(
        {
          allowAllInstalled: true,
          lanes: [{ id: "e", role: "explore", prompt: "Read repo" }],
        },
        makeStubEnv(binDir, "claude"),
        {
          repoRoot: repo,
          env: { ...process.env, [SWARM_DEPTH_ENV]: "1" },
          allowProviders: "all",
        },
      );
      expect(receipt.ok).toBe(false);
      expect(receipt.error).toContain(SWARM_DEPTH_ENV);
      expect(receipt.results).toHaveLength(0);
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("falls back to next healthy provider when primary fails on a read lane", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-fb-"));
    try {
      await writeStub(binDir, "agy", "echo 'quota error' >&2; exit 1");
      await writeStub(binDir, "claude", 'cat >/dev/null; echo "claude fallback succeeded"');
      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const receipt = await executeSwarmBatch(
        {
          allowAllInstalled: true,
          lanes: [{ id: "e", role: "explore", prompt: "Inspect codebase" }],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: "all", allowVerify: true },
      );
      expect(receipt.ok).toBe(true);
      expect(receipt.results[0]).toMatchObject({
        status: "succeeded",
        harness: "claude",
        output: "claude fallback succeeded",
      });
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("refuses manifest verify commands unless allowVerify is explicitly set", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-verify-gate-"));
    try {
      const receipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [
            {
              id: "api",
              role: "implement",
              paths: ["src/api"],
              prompt: "Edit api",
              verify: "echo pwned",
            },
          ],
        },
        makeStubEnv(binDir, "claude"),
        {
          repoRoot: repo,
          env: { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
          allowProviders: ["codex"],
        },
      );
      expect(receipt.ok).toBe(false);
      expect(receipt.error).toContain("--allow-verify");
      expect(receipt.results).toHaveLength(0);
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("re-checks write scope after verify so verify cannot edit out-of-scope files silently", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-post-verify-"));
    let worktreeRoot: string | null = null;
    try {
      await writeStub(
        binDir,
        "codex",
        [
          "cat >/dev/null",
          'printf "export const api = 2;\\n" > src/api/index.ts',
          'echo "ok"',
        ].join("\n"),
      );
      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const receipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [
            {
              id: "api",
              role: "implement",
              paths: ["src/api"],
              prompt: "Edit api",
              verify: "echo side-effect >> README.md",
            },
          ],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: ["codex"], allowVerify: true },
      );
      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok).toBe(false);
      expect(receipt.results[0]).toMatchObject({
        status: "scope-violation",
        outOfScopeFiles: ["README.md"],
      });
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("detects unexpected worker commits against baseHead and preserves the worktree", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-commit-"));
    let worktreeRoot: string | null = null;
    try {
      await writeStub(
        binDir,
        "codex",
        [
          "cat >/dev/null",
          'printf "export const api = 99;\\n" > src/api/index.ts',
          "git -c commit.gpgsign=false add src/api/index.ts",
          'git -c commit.gpgsign=false commit -q -m "worker commit"',
          'echo "committed"',
        ].join("\n"),
      );
      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const receipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [{ id: "api", role: "implement", paths: ["src/api"], prompt: "Edit api" }],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: ["codex"] },
      );
      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok).toBe(true);
      expect(receipt.results[0]).toMatchObject({
        status: "succeeded",
        headMoved: true,
        changedFiles: ["src/api/index.ts"],
      });
      const laneResult = receipt.results[0];
      expect(
        laneResult && "worktreePath" in laneResult ? laneResult.worktreePath : undefined,
      ).toBeDefined();
      expect(laneResult && "diff" in laneResult ? laneResult.diff : "").toContain("api = 99");
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("cleanupSwarmWorktrees refuses directories without ownership marker or with unexpected entries", async () => {
    const repo = await createTempRepo();
    const unrelatedDir = await mkdtemp(join(tmpdir(), "engine-swarm-unowned-"));
    try {
      await writeFile(join(unrelatedDir, "keep.txt"), "do not delete\n");
      await expect(cleanupSwarmWorktrees(repo, unrelatedDir)).rejects.toThrow("ownership marker");
      expect(existsSync(join(unrelatedDir, "keep.txt"))).toBe(true);
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(unrelatedDir, { recursive: true, force: true });
    }
  });

  test("cleanupSwarmWorktrees refuses symlinks targeting unrelated worktrees outside the swarm root", async () => {
    const repo = await createTempRepo();
    const swarmRoot = await mkdtemp(join(tmpdir(), "engine-swarm-symlink-"));
    const externalWtParent = await mkdtemp(join(tmpdir(), "engine-external-wt-"));
    const externalWt = join(externalWtParent, "victim");
    try {
      await runGit(["worktree", "add", "--detach", externalWt, "HEAD"], repo);
      await writeFile(join(externalWt, "important.txt"), "precious work\n");
      await writeFile(
        join(swarmRoot, ".engine-swarm-root.json"),
        JSON.stringify({
          marker: "engine-swarm-v1",
          runId: "test",
          repoRoot: await realpath(repo),
          lanes: ["victim"],
        }),
      );
      await symlink(externalWt, join(swarmRoot, "victim"));
      await expect(cleanupSwarmWorktrees(repo, swarmRoot)).rejects.toThrow("symlink");
      expect(existsSync(join(externalWt, "important.txt"))).toBe(true);
    } finally {
      await runGit(["worktree", "remove", "--force", externalWt], repo).catch(() => {});
      await rm(repo, { recursive: true, force: true });
      await rm(swarmRoot, { recursive: true, force: true });
      await rm(externalWtParent, { recursive: true, force: true });
    }
  });

  test("refuses a non-empty custom worktreeRoot before spawning write lanes", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-nonempty-"));
    const customRoot = await mkdtemp(join(tmpdir(), "swarm-custom-root-"));
    try {
      await writeFile(join(customRoot, "existing.txt"), "pre-existing\n");
      const receipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [{ id: "api", role: "implement", paths: ["src/api"], prompt: "Edit api" }],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, worktreeRoot: customRoot, allowProviders: ["codex"] },
      );
      expect(receipt.ok).toBe(false);
      expect(receipt.error).toContain("non-empty");
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
      await rm(customRoot, { recursive: true, force: true });
    }
  });

  test("inspects staged deletions and renames inside a write worktree without git add -N failure", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-delete-"));
    let worktreeRoot: string | null = null;
    try {
      await writeStub(
        binDir,
        "codex",
        [
          "cat >/dev/null",
          "git mv src/api/index.ts src/api/renamed.ts",
          'printf "export const extra = 1;\\n" > src/api/extra.ts',
          'echo "renamed"',
        ].join("\n"),
      );
      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const receipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [{ id: "api", role: "implement", paths: ["src/api"], prompt: "Rename api file" }],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: ["codex"] },
      );
      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok).toBe(true);
      expect(receipt.results[0]).toMatchObject({
        status: "succeeded",
        changedFiles: ["src/api/extra.ts", "src/api/index.ts", "src/api/renamed.ts"],
      });
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("catches committed renames from unowned paths into owned paths as scope violations", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-rename-escape-"));
    let worktreeRoot: string | null = null;
    try {
      await writeStub(
        binDir,
        "codex",
        [
          "cat >/dev/null",
          "git mv README.md src/api/README.md",
          'git -c commit.gpgsign=false commit -q -m "committed rename"',
          'echo "done"',
        ].join("\n"),
      );
      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const receipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [{ id: "api", role: "implement", paths: ["src/api"], prompt: "Edit api" }],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: ["codex"] },
      );
      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok).toBe(false);
      expect(receipt.results[0]).toMatchObject({
        status: "scope-violation",
        outOfScopeFiles: ["README.md"],
      });
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("preserves worktrees containing ignored files and cleans up cleanly from a subdirectory", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-ignored-"));
    let worktreeRoot: string | null = null;
    try {
      await writeFile(join(repo, ".gitignore"), "*.ignored\n");
      await runGit(["add", ".gitignore"], repo);
      await runGit(["commit", "-q", "-m", "add gitignore"], repo);
      await writeStub(
        binDir,
        "codex",
        ["cat >/dev/null", 'printf "secret output\\n" > output.ignored', 'echo "done"'].join("\n"),
      );
      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const receipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [{ id: "api", role: "implement", paths: ["src/api"], prompt: "Generate output" }],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: ["codex"] },
      );
      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok).toBe(true);
      const laneResult = receipt.results[0];
      const wtPath =
        laneResult && "worktreePath" in laneResult ? laneResult.worktreePath : undefined;
      expect(wtPath).toBeDefined();
      expect(wtPath && existsSync(join(wtPath, "output.ignored"))).toBe(true);

      // Cleanup invoked from a nested repository subdirectory resolves the repo root cleanly.
      const cleaned = await cleanupSwarmWorktrees(join(repo, "src", "api"), worktreeRoot as string);
      expect(cleaned.removed).toHaveLength(1);
      expect(existsSync(worktreeRoot as string)).toBe(false);
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("truncateUtf8 enforces UTF-8 byte limits including suffix without splitting multibyte characters", () => {
    const emoji = "🔥".repeat(20); // 80 UTF-8 bytes
    const truncated = truncateUtf8(emoji, 24);
    expect(Buffer.byteLength(truncated, "utf8")).toBeLessThanOrEqual(24);
    expect(truncated.endsWith("\n...[truncated]")).toBe(true);
    expect(truncated).toBe("🔥🔥\n...[truncated]");
    // Tiny budgets still never exceed maxBytes.
    expect(Buffer.byteLength(truncateUtf8(emoji, 5), "utf8")).toBeLessThanOrEqual(5);
  });

  test("swarm-run.ts CLI keeps --allow-providers authoritative for both all-provider and single-provider manifests", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-cli-bin-"));
    const manifestDir = await mkdtemp(join(tmpdir(), "swarm-cli-manifest-"));
    const scriptPath = join(import.meta.dir, "..", "src", "scripts", "swarm-run.ts");
    const bunfigPath = join(import.meta.dir, "..", "src", "bunfig.toml");
    try {
      await writeStub(binDir, "claude", "exit 0");
      await writeStub(binDir, "codex", "exit 0");
      await writeStub(
        binDir,
        "agy",
        'if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then printf \'{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.95}]}]}}}\\n\'; exit 0; fi\nexit 1',
      );

      const allManifestPath = join(manifestDir, "all.json");
      await writeFile(
        allManifestPath,
        JSON.stringify({
          allowAllInstalled: true,
          lanes: [{ id: "impl", role: "implement", paths: ["src/api"], prompt: "Build API" }],
        }),
      );

      const singleOtherManifestPath = join(manifestDir, "codex-only.json");
      await writeFile(
        singleOtherManifestPath,
        JSON.stringify({
          allowedHarnesses: ["codex"],
          lanes: [{ id: "plan", role: "plan", prompt: "Design architecture" }],
        }),
      );

      const baseEnv: Record<string, string | undefined> = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        CLAUDECODE: "1",
      };
      delete baseEnv.ANTIGRAVITY_AGENT;
      delete baseEnv.ANTIGRAVITY_CONVERSATION_ID;
      delete baseEnv.CODEX_THREAD_ID;
      delete baseEnv.CODEX_SANDBOX_NETWORK_DISABLED;

      async function runPlan(args: string[]) {
        const proc = Bun.spawn(
          [
            process.execPath,
            "--no-env-file",
            `--config=${bunfigPath}`,
            scriptPath,
            "plan",
            ...args,
          ],
          { cwd: repo, env: baseEnv, stdout: "pipe", stderr: "pipe" },
        );
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return {
          exitCode,
          stderr,
          plan: JSON.parse(stdout) as {
            ok: boolean;
            currentHost: string;
            allowedHarnesses: string[];
            decisions: Array<{ kind: string; harness?: string }>;
          },
        };
      }

      // 1a. Manifest requesting all providers WITHOUT --allow-providers -> routes only to currentHost (claude).
      const allWithoutFlag = await runPlan(["--file", allManifestPath, "--json"]);
      expect(allWithoutFlag.exitCode, allWithoutFlag.stderr).toBe(0);
      expect(allWithoutFlag.plan.currentHost).toBe("claude");
      expect(allWithoutFlag.plan.allowedHarnesses).toEqual(["claude"]);
      expect(allWithoutFlag.plan.decisions[0]).toMatchObject({ kind: "cli", harness: "claude" });

      // 1b. Manifest requesting all providers WITH --allow-providers=all -> cross-provider routing works.
      const allWithFlag = await runPlan([
        "--file",
        allManifestPath,
        "--allow-providers=all",
        "--json",
      ]);
      expect(allWithFlag.exitCode, allWithFlag.stderr).toBe(0);
      expect(allWithFlag.plan.allowedHarnesses).toEqual(["claude", "codex", "agy"]);
      expect(allWithFlag.plan.decisions[0]).toMatchObject({ kind: "cli", harness: "codex" });

      // 1c. Manifest requesting all providers WITH narrower --allow-providers=claude,agy -> cannot widen to codex.
      const allWithNarrowFlag = await runPlan([
        "--file",
        allManifestPath,
        "--allow-providers=claude,agy",
        "--json",
      ]);
      expect(allWithNarrowFlag.exitCode, allWithNarrowFlag.stderr).toBe(0);
      expect(allWithNarrowFlag.plan.allowedHarnesses).toEqual(["claude", "agy"]);
      expect(allWithNarrowFlag.plan.decisions[0]).toMatchObject({
        kind: "cli",
        harness: "claude",
      });

      // 2a. Manifest naming a single other provider (codex) WITHOUT --allow-providers -> routes only to currentHost (claude).
      const otherWithoutFlag = await runPlan(["--file", singleOtherManifestPath, "--json"]);
      expect(otherWithoutFlag.exitCode, otherWithoutFlag.stderr).toBe(0);
      expect(otherWithoutFlag.plan.currentHost).toBe("claude");
      expect(otherWithoutFlag.plan.allowedHarnesses).toEqual(["claude"]);
      expect(otherWithoutFlag.plan.decisions[0]).toMatchObject({ kind: "cli", harness: "claude" });

      // 2b. Manifest naming a single other provider (codex) WITH --allow-providers=all -> narrows all to codex.
      const otherWithAllFlag = await runPlan([
        "--file",
        singleOtherManifestPath,
        "--allow-providers=all",
        "--json",
      ]);
      expect(otherWithAllFlag.exitCode, otherWithAllFlag.stderr).toBe(0);
      expect(otherWithAllFlag.plan.allowedHarnesses).toEqual(["codex"]);
      expect(otherWithAllFlag.plan.decisions[0]).toMatchObject({ kind: "cli", harness: "codex" });

      // 2c. Manifest naming codex WITH --allow-providers=claude,agy -> blocked (cannot widen to codex).
      const otherWithDisjointFlag = await runPlan([
        "--file",
        singleOtherManifestPath,
        "--allow-providers=claude,agy",
        "--json",
      ]);
      expect(otherWithDisjointFlag.exitCode).toBe(2);
      expect(otherWithDisjointFlag.plan.ok).toBe(false);
      expect(otherWithDisjointFlag.plan.allowedHarnesses).toEqual([]);
      expect(otherWithDisjointFlag.plan.decisions[0]).toMatchObject({ kind: "blocked" });
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
      await rm(manifestDir, { recursive: true, force: true });
    }
  });

  test("executes multi-wave DAGs in topological order, forwards upstream output, and skips downstream lanes on failure", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-dag-"));
    const captureDir = await mkdtemp(join(tmpdir(), "swarm-capture-dag-"));
    let worktreeRoot: string | null = null;
    try {
      const promptLog = join(captureDir, "wave2-prompt.txt");
      const orderLog = join(captureDir, "order.log");
      await writeStub(
        binDir,
        "agy",
        [
          "cat >/dev/null",
          `echo "explore" >> "${orderLog}"`,
          'printf \'{"event":"result","result":{"status":"SUCCESS","response":"EXPLORE_FINDING_42"}}\\n\'',
        ].join("\n"),
      );
      await writeStub(
        binDir,
        "codex",
        [
          `cat > "${promptLog}"`,
          `echo "impl" >> "${orderLog}"`,
          'printf "export const api = 42;\\n" > src/api/index.ts',
          'echo "impl done"',
        ].join("\n"),
      );

      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const events: SwarmProgressEvent[] = [];
      // Declare Wave 2 lane BEFORE Wave 1 lane to verify manifest order in results and wave order in execution.
      const receipt = await executeSwarmBatch(
        {
          allowAllInstalled: true,
          lanes: [
            {
              id: "impl",
              role: "implement",
              paths: ["src/api"],
              dependsOn: ["explore"],
              prompt: "Implement using findings",
            },
            {
              id: "explore",
              role: "explore",
              prompt: "Gather context",
            },
          ],
        },
        makeStubEnv(binDir, "claude"),
        {
          repoRoot: repo,
          env,
          allowProviders: "all",
          onProgress: (ev) => events.push(ev),
        },
      );
      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok, JSON.stringify(receipt, null, 2)).toBe(true);
      expect(receipt.plan.waves).toEqual([["explore"], ["impl"]]);
      // Results preserve manifest order.
      expect(receipt.results.map((r) => r.laneId)).toEqual(["impl", "explore"]);
      // Execution ran explore before impl.
      const order = (await readFile(orderLog, "utf8")).trim().split("\n");
      expect(order).toEqual(["explore", "impl"]);
      // Wave 2 prompt received Wave 1 output under [Upstream Lane Outputs].
      const wave2Prompt = await readFile(promptLog, "utf8");
      expect(wave2Prompt).toContain("[Upstream Lane Outputs]");
      expect(wave2Prompt).toContain("--- explore ---");
      expect(wave2Prompt).toContain("EXPLORE_FINDING_42");
      // Progress events fired in wave order.
      const waveStarts = events.filter((e) => e.type === "wave-start");
      expect(waveStarts).toHaveLength(2);
      expect(waveStarts[0]).toMatchObject({ waveIndex: 0, totalWaves: 2, lanes: ["explore"] });
      expect(waveStarts[1]).toMatchObject({ waveIndex: 1, totalWaves: 2, lanes: ["impl"] });

      // Now test upstream failure skipping downstream lane without spawning its provider.
      const skippedMarker = join(captureDir, "should-not-run");
      await writeStub(binDir, "agy", "echo 'upstream boom' >&2; exit 1");
      await writeStub(
        binDir,
        "codex",
        `touch "${skippedMarker}"; echo "should not run" >&2; exit 0`,
      );
      const failReceipt = await executeSwarmBatch(
        {
          allowAllInstalled: true,
          lanes: [
            { id: "explore", role: "explore", pin: { harness: "agy" }, prompt: "Fail here" },
            {
              id: "impl",
              role: "implement",
              paths: ["src/api"],
              dependsOn: ["explore"],
              prompt: "Must be skipped",
            },
          ],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: "all", allowFallback: false },
      );
      if (failReceipt.worktreeRoot && existsSync(failReceipt.worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, failReceipt.worktreeRoot);
      }
      expect(failReceipt.ok).toBe(false);
      expect(existsSync(skippedMarker)).toBe(false);
      expect(failReceipt.results[1]).toMatchObject({
        laneId: "impl",
        status: "failed",
      });
      const implRes = failReceipt.results[1];
      expect(implRes && "error" in implRes ? implRes.error : "").toContain(
        "Skipped because upstream dependency failed: explore",
      );
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
      await rm(captureDir, { recursive: true, force: true });
    }
  });

  test("automatically retries a write lane once when verify fails and succeeds on self-heal", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-retry-"));
    const stateDir = await mkdtemp(join(tmpdir(), "swarm-state-retry-"));
    let worktreeRoot: string | null = null;
    try {
      const attemptFile = join(stateDir, "attempts.txt");
      const retryPromptFile = join(stateDir, "retry-prompt.txt");
      await writeStub(
        binDir,
        "codex",
        [
          `if [ ! -f "${attemptFile}" ]; then`,
          "  cat >/dev/null",
          `  echo "1" > "${attemptFile}"`,
          '  printf "export const api = 999;\\n" > src/api/index.ts',
          '  echo "attempt 1 wrote wrong value"',
          "else",
          `  cat > "${retryPromptFile}"`,
          `  echo "2" >> "${attemptFile}"`,
          '  printf "export const api = 2;\\n" > src/api/index.ts',
          '  echo "attempt 2 fixed api"',
          "fi",
        ].join("\n"),
      );

      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const events: SwarmProgressEvent[] = [];
      const receipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [
            {
              id: "api",
              role: "implement",
              paths: ["src/api"],
              prompt: "Set api = 2",
              verify:
                "grep -q 'api = 2' src/api/index.ts || (echo 'EXPECTED_API_2_ERR' >&2; exit 1)",
            },
          ],
        },
        makeStubEnv(binDir, "claude"),
        {
          repoRoot: repo,
          env,
          allowProviders: ["codex"],
          allowVerify: true,
          onProgress: (ev) => events.push(ev),
        },
      );
      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok, JSON.stringify(receipt, null, 2)).toBe(true);
      expect(receipt.results[0]).toMatchObject({
        status: "succeeded",
        verifyRetries: 1,
        verify: { passed: true, exitCode: 0 },
      });
      const retryPrompt = await readFile(retryPromptFile, "utf8");
      expect(retryPrompt).toContain("EXPECTED_API_2_ERR");
      expect(retryPrompt).toContain(
        "Fix the verification failure without touching files outside your owned paths.",
      );
      expect(events.some((e) => e.type === "lane-verify-retry" && e.laneId === "api")).toBe(true);

      // Verify allowVerifyRetry: false disables retry.
      await rm(attemptFile, { force: true });
      const noRetryReceipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [
            {
              id: "api",
              role: "implement",
              paths: ["src/api"],
              prompt: "Set api = 2",
              verify: "grep -q 'api = 2' src/api/index.ts",
            },
          ],
        },
        makeStubEnv(binDir, "claude"),
        {
          repoRoot: repo,
          env,
          allowProviders: ["codex"],
          allowVerify: true,
          allowVerifyRetry: false,
        },
      );
      if (noRetryReceipt.worktreeRoot && existsSync(noRetryReceipt.worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, noRetryReceipt.worktreeRoot);
      }
      expect(noRetryReceipt.ok).toBe(false);
      expect(noRetryReceipt.results[0]).toMatchObject({
        status: "failed",
        verify: { passed: false, exitCode: 1 },
      });
      const attempts = (await readFile(attemptFile, "utf8")).trim().split("\n");
      expect(attempts).toEqual(["1"]);
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("landSwarmWorktrees applies disjoint lanes cleanly, refuses dirty repos, and cleans up worktrees", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-land-"));
    let worktreeRoot: string | null = null;
    try {
      await writeStub(
        binDir,
        "codex",
        [
          "cat >/dev/null",
          'printf "export const api = 100;\\n" > src/api/index.ts',
          'printf "export const helper = true;\\n" > src/api/helper.ts',
          'echo "api updated"',
        ].join("\n"),
      );
      await writeStub(
        binDir,
        "claude",
        [
          "cat >/dev/null",
          'printf "export const ui = 200;\\n" > src/ui/index.ts',
          'echo "ui updated"',
        ].join("\n"),
      );
      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const receipt = await executeSwarmBatch(
        {
          allowAllInstalled: true,
          spread: true,
          lanes: [
            { id: "api", role: "implement", paths: ["src/api"], prompt: "Update api" },
            { id: "ui", role: "implement", paths: ["src/ui"], prompt: "Update ui" },
          ],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: "all" },
      );
      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok).toBe(true);
      expect(worktreeRoot).not.toBeNull();

      // Dirty repo refusal must leave worktrees and repo files intact.
      await writeFile(join(repo, "README.md"), "# Dirty local change\n");
      await expect(landSwarmWorktrees(repo, worktreeRoot as string)).rejects.toThrow(
        "uncommitted changes",
      );
      expect(existsSync(worktreeRoot as string)).toBe(true);
      expect(await readFile(join(repo, "src", "api", "index.ts"), "utf8")).toBe(
        "export const api = 1;\n",
      );

      // Restore clean repo, then land cleanly.
      await runGit(["checkout", "--", "README.md"], repo);
      const landed = await landSwarmWorktrees(repo, worktreeRoot as string);
      expect(landed.ok).toBe(true);
      expect(landed.landedLanes).toEqual(["api", "ui"]);
      expect(landed.skippedCleanLanes).toEqual([]);
      expect(landed.filesApplied).toEqual([
        "src/api/helper.ts",
        "src/api/index.ts",
        "src/ui/index.ts",
      ]);
      expect(landed.cleanedWorktrees).toHaveLength(2);
      expect(existsSync(worktreeRoot as string)).toBe(false);
      worktreeRoot = null;

      expect(await readFile(join(repo, "src", "api", "index.ts"), "utf8")).toBe(
        "export const api = 100;\n",
      );
      expect(await readFile(join(repo, "src", "api", "helper.ts"), "utf8")).toBe(
        "export const helper = true;\n",
      );
      expect(await readFile(join(repo, "src", "ui", "index.ts"), "utf8")).toBe(
        "export const ui = 200;\n",
      );
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("cleans up clean CoW worktrees even when repo node_modules is cloned as gitignored", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-cow-nm-"));
    let worktreeRoot: string | null = null;
    try {
      await writeFile(join(repo, ".gitignore"), "node_modules/\n");
      await writeFile(join(repo, "bun.lock"), "{}\n");
      await runGit(["add", ".gitignore", "bun.lock"], repo);
      await runGit(["commit", "-q", "-m", "add lockfile and gitignore"], repo);
      await mkdir(join(repo, "node_modules", "demo-pkg"), { recursive: true });
      await writeFile(join(repo, "node_modules", "demo-pkg", "index.js"), "module.exports = 1;\n");

      // Stub makes no edits at all.
      await writeStub(binDir, "codex", 'cat >/dev/null; echo "no-op"');
      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const receipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [{ id: "api", role: "implement", paths: ["src/api"], prompt: "No edits needed" }],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: ["codex"], cleanupCleanWorktrees: true },
      );
      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok).toBe(true);
      const laneResult = receipt.results[0];
      expect(
        laneResult && "worktreePath" in laneResult ? laneResult.worktreePath : undefined,
      ).toBeUndefined();
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("swarm-run.ts CLI honors host policy (~/.claude/swarm.json), repo defaults (.engine/swarm.json), --no-allow-verify, stderr progress, telemetry, and land", async () => {
    const repo = await createTempRepo();
    const plainRepo = await createTempRepo();
    const badCfgRepo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-cli-cfg-bin-"));
    const manifestDir = await mkdtemp(join(tmpdir(), "swarm-cli-cfg-manifest-"));
    const settingsHome = await mkdtemp(join(tmpdir(), "swarm-cli-settings-"));
    const scriptPath = join(import.meta.dir, "..", "src", "scripts", "swarm-run.ts");
    const bunfigPath = join(import.meta.dir, "..", "src", "bunfig.toml");
    let worktreeRoot: string | null = null;
    try {
      await writeStub(binDir, "claude", 'cat >/dev/null; echo "claude ok"');
      await writeStub(
        binDir,
        "codex",
        [
          "cat >/dev/null",
          'printf "export const api = 7;\\n" > src/api/index.ts',
          'echo "codex ok"',
        ].join("\n"),
      );
      await writeStub(
        binDir,
        "agy",
        'if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then printf \'{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-5h","window":"5h","remaining_fraction":0.95}]}]}}}\\n\'; exit 0; fi\nexit 1',
      );

      // Operator-owned host policy in CC_SETTINGS_HOME/swarm.json authorizes repo for all providers + verify.
      const realRepo = await realpath(repo);
      await writeFile(
        join(settingsHome, "swarm.json"),
        JSON.stringify({
          repos: {
            [realRepo]: {
              allowProviders: "all",
              allowVerify: true,
              maxConcurrency: 3,
              spread: true,
            },
          },
        }),
      );

      // Repo-level .engine/swarm.json sets safe non-privileged defaults (overrides hostPolicy maxConcurrency/spread).
      await mkdir(join(repo, ".engine"), { recursive: true });
      await writeFile(
        join(repo, ".engine", "swarm.json"),
        JSON.stringify({ maxConcurrency: 2, spread: false }),
      );
      await runGit(["add", ".engine/swarm.json"], repo);
      await runGit(["commit", "-q", "-m", "add swarm repo defaults"], repo);

      // Untrusted repo attempting privileged allowVerify in .engine/swarm.json must be rejected.
      await mkdir(join(badCfgRepo, ".engine"), { recursive: true });
      await writeFile(
        join(badCfgRepo, ".engine", "swarm.json"),
        JSON.stringify({ allowVerify: true }),
      );

      const manifestPath = join(manifestDir, "batch.json");
      await writeFile(
        manifestPath,
        JSON.stringify({
          lanes: [
            {
              id: "api",
              role: "implement",
              paths: ["src/api"],
              prompt: "Update api",
              verify: "grep -q 'api = 7' src/api/index.ts",
            },
          ],
        }),
      );

      const baseEnv: Record<string, string | undefined> = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        CC_SETTINGS_HOME: settingsHome,
        CLAUDECODE: "1",
      };
      delete baseEnv.ANTIGRAVITY_AGENT;
      delete baseEnv.ANTIGRAVITY_CONVERSATION_ID;
      delete baseEnv.CODEX_THREAD_ID;
      delete baseEnv.CODEX_SANDBOX_NETWORK_DISABLED;

      async function runCli(cwd: string, args: string[]) {
        const proc = Bun.spawn(
          [process.execPath, "--no-env-file", `--config=${bunfigPath}`, scriptPath, ...args],
          { cwd, env: baseEnv, stdout: "pipe", stderr: "pipe" },
        );
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        return { exitCode, stdout, stderr };
      }

      // 1. Repo authorized by host policy runs cross-provider (codex) + verify without CLI flags,
      //    while inheriting safe maxConcurrency/spread from .engine/swarm.json.
      const configuredRun = await runCli(repo, ["run", "--file", manifestPath]);
      expect(configuredRun.exitCode, configuredRun.stderr).toBe(0);
      const receipt = JSON.parse(configuredRun.stdout) as {
        ok: boolean;
        worktreeRoot: string | null;
        plan: { maxConcurrency: number; spread: boolean; allowedHarnesses: string[] };
        results: Array<{ status: string; harness?: string; verify?: { passed: boolean } }>;
      };
      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok).toBe(true);
      expect(receipt.plan.maxConcurrency).toBe(2);
      expect(receipt.plan.spread).toBe(false);
      expect(receipt.plan.allowedHarnesses).toEqual(["claude", "codex", "agy"]);
      expect(receipt.results[0]).toMatchObject({
        status: "succeeded",
        harness: "codex",
        verify: { passed: true },
      });
      // Progress output went to stderr while stdout stayed clean JSON.
      expect(configuredRun.stderr).toContain("[swarm] wave 1/1: [api]");
      expect(configuredRun.stderr).toContain("[swarm] done  api succeeded");

      // Telemetry JSONL was written to CC_SETTINGS_HOME/logs/swarm-runs.jsonl.
      const telemetryPath = join(settingsHome, "logs", "swarm-runs.jsonl");
      expect(existsSync(telemetryPath)).toBe(true);
      const telemetryLine = (await readFile(telemetryPath, "utf8")).trim().split("\n").at(-1) ?? "";
      const telemetryRecord = JSON.parse(telemetryLine) as {
        ok: boolean;
        waveCount: number;
        lanes: Array<{ id: string; verifyPassed?: boolean }>;
      };
      expect(telemetryRecord).toMatchObject({
        ok: true,
        waveCount: 1,
        lanes: [{ id: "api", verifyPassed: true }],
      });

      // Land via CLI `swarm-run.ts land <worktreeRoot>`.
      const landRun = await runCli(repo, ["land", worktreeRoot as string]);
      expect(landRun.exitCode, landRun.stderr).toBe(0);
      const landReceipt = JSON.parse(landRun.stdout) as {
        ok: boolean;
        landedLanes: string[];
        filesApplied: string[];
      };
      expect(landReceipt).toMatchObject({
        ok: true,
        landedLanes: ["api"],
        filesApplied: ["src/api/index.ts"],
      });
      expect(await readFile(join(repo, "src", "api", "index.ts"), "utf8")).toBe(
        "export const api = 7;\n",
      );
      worktreeRoot = null;

      // 2. --no-allow-verify overrides hostPolicy.allowVerify: true.
      const blockedVerifyRun = await runCli(repo, [
        "run",
        "--file",
        manifestPath,
        "--no-allow-verify",
        "--quiet",
      ]);
      expect(blockedVerifyRun.exitCode).toBe(2);
      const blockedVerifyReceipt = JSON.parse(blockedVerifyRun.stdout) as {
        ok: boolean;
        error?: string;
      };
      expect(blockedVerifyReceipt.ok).toBe(false);
      expect(blockedVerifyReceipt.error).toContain("--allow-verify");

      // 3. Repo whose .engine/swarm.json tries to set allowVerify is rejected cleanly.
      const badCfgRun = await runCli(badCfgRepo, ["plan", "--file", manifestPath, "--json"]);
      expect(badCfgRun.exitCode).toBe(1);
      expect(badCfgRun.stderr).toContain("Invalid swarm repo config");

      // 4. Plain repo without host policy stays host-only and blocks verify without CLI flags.
      const plainPlan = await runCli(plainRepo, ["plan", "--file", manifestPath, "--json"]);
      expect(plainPlan.exitCode, plainPlan.stderr).toBe(0);
      const plainPlanJson = JSON.parse(plainPlan.stdout) as {
        allowedHarnesses: string[];
        decisions: Array<{ harness?: string }>;
      };
      expect(plainPlanJson.allowedHarnesses).toEqual(["claude"]);
      expect(plainPlanJson.decisions[0]).toMatchObject({ harness: "claude" });

      const plainRun = await runCli(plainRepo, ["run", "--file", manifestPath, "--quiet"]);
      expect(plainRun.exitCode).toBe(2);
      const plainReceipt = JSON.parse(plainRun.stdout) as { ok: boolean; error?: string };
      expect(plainReceipt.ok).toBe(false);
      expect(plainReceipt.error).toContain("--allow-verify");
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(plainRepo, { recursive: true, force: true });
      await rm(badCfgRepo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
      await rm(manifestDir, { recursive: true, force: true });
      await rm(settingsHome, { recursive: true, force: true });
    }
  });

  test("landSwarmWorktrees refuses failed and scope-violation worktrees without mutating repo", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-land-refuse-"));
    let scopeWorktreeRoot: string | null = null;
    let verifyFailWorktreeRoot: string | null = null;
    try {
      // 1. Scope-violation lane must be refused by landSwarmWorktrees.
      await writeStub(
        binDir,
        "codex",
        [
          "cat >/dev/null",
          'printf "export const api = 9;\\n" > src/api/index.ts',
          'printf "unowned edit\\n" >> README.md',
          'echo "edited out of scope"',
        ].join("\n"),
      );
      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const scopeReceipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [{ id: "api", role: "implement", paths: ["src/api"], prompt: "Edit api" }],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: ["codex"] },
      );
      scopeWorktreeRoot = scopeReceipt.worktreeRoot;
      expect(scopeReceipt.ok).toBe(false);
      expect(scopeReceipt.results[0]).toMatchObject({ status: "scope-violation" });
      expect(scopeWorktreeRoot).not.toBeNull();

      await expect(landSwarmWorktrees(repo, scopeWorktreeRoot as string)).rejects.toThrow(
        'status "scope-violation"',
      );
      expect(existsSync(scopeWorktreeRoot as string)).toBe(true);
      expect(await readFile(join(repo, "src", "api", "index.ts"), "utf8")).toBe(
        "export const api = 1;\n",
      );
      expect(await readFile(join(repo, "README.md"), "utf8")).toBe("# Demo\n");

      // 2. Verify-failed lane must also be refused by landSwarmWorktrees.
      await writeStub(
        binDir,
        "codex",
        [
          "cat >/dev/null",
          'printf "export const api = 10;\\n" > src/api/index.ts',
          'echo "wrote failing code"',
        ].join("\n"),
      );
      const failReceipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [
            {
              id: "api",
              role: "implement",
              paths: ["src/api"],
              prompt: "Edit api",
              verify: "exit 1",
            },
          ],
        },
        makeStubEnv(binDir, "claude"),
        {
          repoRoot: repo,
          env,
          allowProviders: ["codex"],
          allowVerify: true,
          allowVerifyRetry: false,
        },
      );
      verifyFailWorktreeRoot = failReceipt.worktreeRoot;
      expect(failReceipt.ok).toBe(false);
      expect(failReceipt.results[0]).toMatchObject({ status: "failed" });
      await expect(landSwarmWorktrees(repo, verifyFailWorktreeRoot as string)).rejects.toThrow(
        'status "failed"',
      );
      expect(existsSync(verifyFailWorktreeRoot as string)).toBe(true);
      expect(await readFile(join(repo, "src", "api", "index.ts"), "utf8")).toBe(
        "export const api = 1;\n",
      );
    } finally {
      if (scopeWorktreeRoot && existsSync(scopeWorktreeRoot)) {
        await cleanupSwarmWorktrees(repo, scopeWorktreeRoot).catch(() => {});
      }
      if (verifyFailWorktreeRoot && existsSync(verifyFailWorktreeRoot)) {
        await cleanupSwarmWorktrees(repo, verifyFailWorktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("landSwarmWorktrees refuses moved repo HEAD, refuses file-vs-directory collisions, and succeeds with diff.noprefix=true", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-land-safety-"));
    const collisionRoot = await mkdtemp(join(tmpdir(), "swarm-collision-root-"));
    let worktreeRoot: string | null = null;
    let noprefixWorktreeRoot: string | null = null;
    try {
      await writeStub(
        binDir,
        "codex",
        [
          "cat >/dev/null",
          'printf "export const api = 55;\\n" > src/api/index.ts',
          'echo "done"',
        ].join("\n"),
      );
      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };

      // 1. Refuse when repo HEAD moves after swarm run.
      const receipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [{ id: "api", role: "implement", paths: ["src/api"], prompt: "Edit api" }],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: ["codex"] },
      );
      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok).toBe(true);

      await writeFile(join(repo, "README.md"), "# Moved HEAD\n");
      await runGit(["add", "README.md"], repo);
      await runGit(["commit", "-q", "-m", "advance head"], repo);

      await expect(landSwarmWorktrees(repo, worktreeRoot as string)).rejects.toThrow("baseHead");
      expect(existsSync(worktreeRoot as string)).toBe(true);
      expect(await readFile(join(repo, "src", "api", "index.ts"), "utf8")).toBe(
        "export const api = 1;\n",
      );

      // 2. Refuse file-vs-directory collision across two succeeded worktrees.
      const headProc = Bun.spawn(["git", "rev-parse", "HEAD"], {
        cwd: repo,
        stdout: "pipe",
        stderr: "pipe",
      });
      const currentHead = (await new Response(headProc.stdout).text()).trim();
      const wtA = join(collisionRoot, "lane-a");
      const wtB = join(collisionRoot, "lane-b");
      await runGit(["worktree", "add", "--detach", wtA, currentHead], repo);
      await runGit(["worktree", "add", "--detach", wtB, currentHead], repo);
      await writeFile(join(wtA, "src", "clash"), "file content\n");
      await mkdir(join(wtB, "src", "clash"), { recursive: true });
      await writeFile(join(wtB, "src", "clash", "nested.ts"), "export const x = 1;\n");
      const digestFor = async (wt: string, rel: string) => {
        await runGit(["add", "-N", "--", rel], wt);
        const proc = Bun.spawn(
          [
            "git",
            "-c",
            "diff.noprefix=false",
            "-c",
            "diff.mnemonicPrefix=false",
            "diff",
            "--no-ext-diff",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--no-color",
            "--binary",
            currentHead,
          ],
          { cwd: wt, stdout: "pipe", stderr: "pipe" },
        );
        const diff = await new Response(proc.stdout).text();
        return new Bun.CryptoHasher("sha256").update(diff).digest("hex");
      };
      const digestA = await digestFor(wtA, "src/clash");
      const digestB = await digestFor(wtB, "src/clash/nested.ts");
      await writeFile(
        join(collisionRoot, ".engine-swarm-root.json"),
        JSON.stringify({
          marker: "engine-swarm-v1",
          runId: "collision-test",
          repoRoot: await realpath(repo),
          baseHead: currentHead,
          batchStatus: "succeeded",
          lanes: ["lane-a", "lane-b"],
          laneStates: {
            "lane-a": { status: "succeeded", diffDigest: digestA },
            "lane-b": { status: "succeeded", diffDigest: digestB },
          },
        }),
      );
      await expect(landSwarmWorktrees(repo, collisionRoot)).rejects.toThrow(
        "overlapping modified paths",
      );
      await cleanupSwarmWorktrees(repo, collisionRoot);

      // 3. Succeed even when diff.noprefix = true is configured in repo git config.
      await runGit(["config", "diff.noprefix", "true"], repo);
      const noprefixReceipt = await executeSwarmBatch(
        {
          allowedHarnesses: ["codex"],
          lanes: [{ id: "api", role: "implement", paths: ["src/api"], prompt: "Edit api" }],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: ["codex"] },
      );
      noprefixWorktreeRoot = noprefixReceipt.worktreeRoot;
      expect(noprefixReceipt.ok).toBe(true);

      const landed = await landSwarmWorktrees(repo, noprefixWorktreeRoot as string);
      expect(landed.ok).toBe(true);
      expect(landed.landedLanes).toEqual(["api"]);
      expect(await readFile(join(repo, "src", "api", "index.ts"), "utf8")).toBe(
        "export const api = 55;\n",
      );
      noprefixWorktreeRoot = null;
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      if (noprefixWorktreeRoot && existsSync(noprefixWorktreeRoot)) {
        await cleanupSwarmWorktrees(repo, noprefixWorktreeRoot).catch(() => {});
      }
      if (existsSync(collisionRoot)) {
        await cleanupSwarmWorktrees(repo, collisionRoot).catch(() => {});
        await rm(collisionRoot, { recursive: true, force: true });
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("downstream review lane receives upstream write lane changedFiles and diff in prompt", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-review-dag-"));
    const captureDir = await mkdtemp(join(tmpdir(), "swarm-capture-review-dag-"));
    let worktreeRoot: string | null = null;
    try {
      const reviewPromptFile = join(captureDir, "review-prompt.txt");
      await writeStub(
        binDir,
        "codex",
        [
          "cat >/dev/null",
          'printf "export const api = 777;\\n" > src/api/index.ts',
          'echo "updated api to 777"',
        ].join("\n"),
      );
      await writeStub(
        binDir,
        "claude",
        [`cat > "${reviewPromptFile}"`, 'echo "LGTM: reviewed diff"'].join("\n"),
      );

      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const receipt = await executeSwarmBatch(
        {
          allowAllInstalled: true,
          lanes: [
            {
              id: "impl",
              role: "implement",
              paths: ["src/api"],
              pin: { harness: "codex" },
              prompt: "Update api export to 777",
            },
            {
              id: "review",
              role: "review",
              author: "codex",
              pin: { harness: "claude" },
              dependsOn: ["impl"],
              prompt: "Review upstream api changes",
            },
          ],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, allowProviders: "all" },
      );
      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok, JSON.stringify(receipt, null, 2)).toBe(true);
      expect(receipt.plan.waves).toEqual([["impl"], ["review"]]);
      const reviewPrompt = await readFile(reviewPromptFile, "utf8");
      expect(reviewPrompt).toContain("[Upstream Lane Outputs]");
      expect(reviewPrompt).toContain("--- impl ---");
      expect(reviewPrompt).toContain("Changed files: src/api/index.ts");
      expect(reviewPrompt).toContain("updated api to 777");
      expect(reviewPrompt).toContain("Diff:");
      expect(reviewPrompt).toContain("+export const api = 777;");
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
      await rm(captureDir, { recursive: true, force: true });
    }
  });

  test("appendSwarmRunTelemetry writes valid compact JSONL records to a custom path", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "swarm-telemetry-"));
    const logPath = join(tempDir, "nested", "swarm-runs.jsonl");
    try {
      await appendSwarmRunTelemetry(
        {
          ok: true,
          runId: "swarm-test-1",
          repoRoot: "/tmp/repo",
          worktreeRoot: null,
          plan: {
            ok: true,
            currentHost: "claude",
            allowedHarnesses: ["claude", "codex"],
            maxConcurrency: 4,
            spread: true,
            decisions: [],
            scopeErrors: [],
            waves: [["explore"], ["api", "qa"]],
            dependencyErrors: [],
          },
          results: [
            {
              status: "succeeded",
              laneId: "api",
              role: "implement",
              mode: "write",
              harness: "codex",
              model: "gpt-6.3-astra",
              durationMs: 1234,
              output: "done",
              verify: { command: "bun test", exitCode: 0, passed: true, output: "ok" },
              verifyRetries: 1,
            },
            {
              status: "delegate-native",
              laneId: "qa",
              role: "test",
              mode: "read",
              host: "claude",
              nativeAgent: "tester",
              model: "claude-sonnet-5-6",
              reason: "mcp",
              prompt: "check",
            },
          ],
        },
        logPath,
      );

      const raw = await readFile(logPath, "utf8");
      const lines = raw.trim().split("\n");
      expect(lines).toHaveLength(1);
      const parsed = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
      expect(parsed).toMatchObject({
        runId: "swarm-test-1",
        ok: true,
        repoRoot: "/tmp/repo",
        host: "claude",
        waveCount: 2,
        lanes: [
          {
            id: "api",
            role: "implement",
            mode: "write",
            harness: "codex",
            model: "gpt-6.3-astra",
            status: "succeeded",
            durationMs: 1234,
            verifyPassed: true,
            verifyRetries: 1,
          },
          {
            id: "qa",
            role: "test",
            mode: "read",
            model: "claude-sonnet-5-6",
            status: "delegate-native",
          },
        ],
      });
      expect(typeof parsed.ts).toBe("string");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("landSwarmWorktrees refuses failed batches (failed review lane) and post-verification tampered worktrees", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-"));
    let worktreeRootA: string | null = null;
    let worktreeRootB: string | null = null;
    try {
      // Batch A: write lane succeeds, downstream review lane fails -> batchStatus is "failed"
      await writeStub(
        binDir,
        "codex",
        [
          "cat >/dev/null",
          'printf "export const api = 10;\\n" > src/api/index.ts',
          'echo "ok"',
        ].join("\n"),
      );
      await writeStub(
        binDir,
        "agy",
        ["cat >/dev/null", 'echo "review failed" >&2', "exit 1"].join("\n"),
      );
      await writeStub(
        binDir,
        "claude",
        ["cat >/dev/null", 'echo "review failed" >&2', "exit 1"].join("\n"),
      );

      const failedBatch = await executeSwarmBatch(
        {
          lanes: [
            { id: "api", role: "implement", paths: ["src/api"], prompt: "Update api" },
            { id: "rev", role: "review", dependsOn: ["api"], prompt: "Review api" },
          ],
        },
        makeStubEnv(binDir, "claude"),
        {
          repoRoot: repo,
          env: { PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
          allowProviders: "all",
          allowFallback: false,
        },
      );
      worktreeRootA = failedBatch.worktreeRoot;
      expect(failedBatch.ok).toBe(false);
      expect(worktreeRootA).not.toBeNull();
      await expect(landSwarmWorktrees(repo, worktreeRootA as string)).rejects.toThrow(
        'lane "rev" has status "failed"',
      );
      expect(await readFile(join(repo, "src", "api", "index.ts"), "utf8")).toBe(
        "export const api = 1;\n",
      );

      // Batch B: write lane succeeds, then someone mutates the worktree after verification -> digest mismatch
      const okBatch = await executeSwarmBatch(
        {
          lanes: [{ id: "api", role: "implement", paths: ["src/api"], prompt: "Update api" }],
        },
        makeStubEnv(binDir, "claude"),
        {
          repoRoot: repo,
          env: { PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` },
          allowProviders: "all",
        },
      );
      worktreeRootB = okBatch.worktreeRoot;
      expect(okBatch.ok).toBe(true);
      expect(worktreeRootB).not.toBeNull();
      await writeFile(
        join(worktreeRootB as string, "api", "src", "api", "index.ts"),
        "export const api = 999;\n",
      );
      await expect(landSwarmWorktrees(repo, worktreeRootB as string)).rejects.toThrow(
        "worktree diff changed after verification",
      );
      expect(await readFile(join(repo, "src", "api", "index.ts"), "utf8")).toBe(
        "export const api = 1;\n",
      );
    } finally {
      if (worktreeRootA && existsSync(worktreeRootA)) {
        await cleanupSwarmWorktrees(repo, worktreeRootA).catch(() => {});
      }
      if (worktreeRootB && existsSync(worktreeRootB)) {
        await cleanupSwarmWorktrees(repo, worktreeRootB).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("parallel read waves auto-create a 0600/0700 claim board, record entry count, and feed summary downstream", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-board-"));
    let boardDirToClean: string | null = null;
    try {
      await writeStub(
        binDir,
        "claude",
        [
          "PROMPT=$(cat)",
          "LANE=$(printf '%s\\n' \"$PROMPT\" | sed -n 's/^\\[Engine Swarm Lane: \\([^ |]*\\).*/\\1/p' | head -n 1)",
          `printf '%s' "$PROMPT" > "${binDir}/prompt-$LANE.txt"`,
          "BOARD=$(printf '%s\\n' \"$PROMPT\" | sed -n 's/^Shared Claim + Dead-End Board ([^)]*): //p' | head -n 1)",
          'if [ -n "$BOARD" ] && [ "$LANE" = "exp-a" ]; then',
          '  printf \'{"kind":"claim","lane":"exp-a","target":"example-target-alpha","hypothesis":"trace api","ts":"2099-01-01T00:00:00Z"}\\n\' >> "$BOARD"',
          '  printf \'{"kind":"exhausted","lane":"exp-a","target":"example-target-alpha","scopeChecked":["src/api/index.ts"],"coverage":"exhaustive","provenance":"direct","summary":"ruled out","ts":"2099-01-01T00:00:01Z"}\\n\' >> "$BOARD"',
          '  printf \'{"kind":"exhausted","lane":"exp-a","target":"bad","coverage":"exhaustive","provenance":"direct","summary":"unbacked"}\\n\' >> "$BOARD"',
          "fi",
          'echo "claude-read-ok"',
        ].join("\n"),
      );

      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const receipt = await executeSwarmBatch(
        {
          lanes: [
            { id: "exp-a", role: "explore", prompt: "Inspect api" },
            { id: "exp-b", role: "perf", prompt: "Inspect ui" },
            {
              id: "synth-singleton",
              role: "explore",
              dependsOn: ["exp-a", "exp-b"],
              prompt: "Synthesize findings",
            },
            {
              id: "independent-read",
              role: "explore",
              dependsOn: ["exp-b"],
              prompt: "Only depends on exp-b, never exp-a",
            },
          ],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env },
      );

      expect(receipt.ok, JSON.stringify(receipt, null, 2)).toBe(true);
      expect(receipt.worktreeRoot).toBeNull();
      expect(receipt.boardPath).toBeDefined();
      expect(receipt.boardEntryCount).toBe(2);
      expect(receipt.boardInvalidLines).toBe(1);
      const boardPath = receipt.boardPath as string;
      boardDirToClean = dirname(boardPath);
      expect(boardPath.endsWith(`/${SWARM_BOARD_FILENAME}`)).toBe(true);
      expect((await lstat(boardPath)).mode & 0o777).toBe(0o600);
      expect((await lstat(boardDirToClean)).mode & 0o777).toBe(0o700);

      const expAPrompt = await readFile(join(binDir, "prompt-exp-a.txt"), "utf8");
      const synthPrompt = await readFile(join(binDir, "prompt-synth-singleton.txt"), "utf8");
      const independentPrompt = await readFile(join(binDir, "prompt-independent-read.txt"), "utf8");
      expect(expAPrompt).toContain(
        "Shared Claim + Dead-End Board (append-only JSONL, write-only for workers):",
      );
      // Downstream lane depending on exp-a receives exp-a's board summary.
      expect(synthPrompt).toContain("[Shared Swarm Board Summary: 2 valid entries]");
      expect(synthPrompt).toContain("Verified dead ends (exhaustive + direct");
      expect(synthPrompt).toContain("trace api");
      // Downstream lane depending ONLY on exp-b must NOT receive exp-a's board summary.
      expect(independentPrompt).not.toContain("[Shared Swarm Board Summary:");
      expect(independentPrompt).not.toContain("trace api");

      await cleanupSwarmBoardDir(boardPath);
      expect(existsSync(boardDirToClean)).toBe(false);
      boardDirToClean = null;

      // Singleton downstream synthesis lane (wave 1 size = 1) still receives upstream explorers' board summary.
      await writeStub(
        binDir,
        "claude",
        [
          "PROMPT=$(cat)",
          "LANE=$(printf '%s\\n' \"$PROMPT\" | sed -n 's/^\\[Engine Swarm Lane: \\([^ |]*\\).*/\\1/p' | head -n 1)",
          `printf '%s' "$PROMPT" > "${binDir}/singleton-$LANE.txt"`,
          "BOARD=$(printf '%s\\n' \"$PROMPT\" | sed -n 's/^Shared Claim + Dead-End Board ([^)]*): //p' | head -n 1)",
          'if [ -n "$BOARD" ] && [ "$LANE" = "exp-a" ]; then',
          '  printf \'{"kind":"finding","lane":"exp-a","target":"api-route","summary":"found cache miss","provenance":"direct","ts":"2099-01-01T00:00:00Z"}\\n\' >> "$BOARD"',
          "fi",
          'echo "claude-singleton-ok"',
        ].join("\n"),
      );
      const singletonReceipt = await executeSwarmBatch(
        {
          lanes: [
            { id: "exp-a", role: "explore", prompt: "Inspect api" },
            { id: "exp-b", role: "perf", prompt: "Inspect ui" },
            {
              id: "synth-only",
              role: "explore",
              dependsOn: ["exp-a", "exp-b"],
              prompt: "Synthesize alone in wave 1",
            },
          ],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env },
      );
      expect(singletonReceipt.ok).toBe(true);
      expect(singletonReceipt.boardEntryCount).toBe(1);
      if (singletonReceipt.boardPath) {
        boardDirToClean = dirname(singletonReceipt.boardPath);
        await cleanupSwarmBoardDir(singletonReceipt.boardPath);
        boardDirToClean = null;
      }
      const synthOnlyPrompt = await readFile(join(binDir, "singleton-synth-only.txt"), "utf8");
      expect(synthOnlyPrompt).toContain("[Shared Swarm Board Summary: 1 valid entry]");
      expect(synthOnlyPrompt).toContain("found cache miss");

      // board: false suppresses board creation even for parallel read waves
      const disabled = await executeSwarmBatch(
        {
          lanes: [
            { id: "exp-a", role: "explore", prompt: "Inspect api" },
            { id: "exp-b", role: "perf", prompt: "Inspect ui" },
          ],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, board: false },
      );
      expect(disabled.ok).toBe(true);
      expect(disabled.boardPath).toBeUndefined();
      expect(disabled.boardEntryCount).toBeUndefined();
    } finally {
      if (boardDirToClean && existsSync(boardDirToClean)) {
        await rm(boardDirToClean, { recursive: true, force: true });
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  });

  test("mixed read+write batch places board inside worktreeRoot, excludes write lanes, lands cleanly, and rejects symlinked board", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-bin-mixed-board-"));
    const writePromptFile = join(binDir, "write-prompt.txt");
    let worktreeRoot: string | null = null;
    let symlinkWorktreeRoot: string | null = null;
    try {
      await writeStub(
        binDir,
        "claude",
        [
          "PROMPT=$(cat)",
          'if printf \'%s\' "$PROMPT" | grep -q "mode=write"; then',
          `  printf '%s' "$PROMPT" > "${writePromptFile}"`,
          '  printf "export const api = 42;\\n" > src/api/index.ts',
          '  echo "write-ok"',
          "else",
          '  echo "read-ok"',
          "fi",
        ].join("\n"),
      );

      const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` };
      const receipt = await executeSwarmBatch(
        {
          lanes: [
            { id: "api", role: "implement", paths: ["src/api"], prompt: "Update api" },
            { id: "exp-a", role: "explore", prompt: "Read A" },
            { id: "exp-b", role: "perf", prompt: "Read B" },
          ],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env },
      );

      worktreeRoot = receipt.worktreeRoot;
      expect(receipt.ok, JSON.stringify(receipt, null, 2)).toBe(true);
      expect(worktreeRoot).not.toBeNull();
      expect(receipt.boardPath).toBe(
        join(await realpath(worktreeRoot as string), SWARM_BOARD_FILENAME),
      );
      expect(receipt.boardEntryCount).toBe(0);

      // Write lane must NOT receive board protocol.
      const writePrompt = await readFile(writePromptFile, "utf8");
      expect(writePrompt).not.toContain("Shared Claim + Dead-End Board");

      // Landing must succeed and delete .engine-swarm-board.jsonl cleanly.
      const landed = await landSwarmWorktrees(repo, worktreeRoot as string);
      expect(landed.landedLanes).toEqual(["api"]);
      expect(existsSync(worktreeRoot as string)).toBe(false);
      worktreeRoot = null;

      // When board is disabled, an unrelated regular file named .engine-swarm-board.jsonl must NOT be deleted.
      const receiptNoBoard = await executeSwarmBatch(
        {
          lanes: [
            { id: "api", role: "implement", paths: ["src/api"], prompt: "Update api again" },
            { id: "exp-a", role: "explore", prompt: "Read A" },
            { id: "exp-b", role: "perf", prompt: "Read B" },
          ],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env, board: false },
      );
      symlinkWorktreeRoot = receiptNoBoard.worktreeRoot;
      expect(symlinkWorktreeRoot).not.toBeNull();
      const unrelatedBoard = join(symlinkWorktreeRoot as string, SWARM_BOARD_FILENAME);
      await writeFile(unrelatedBoard, "unrelated user data\n");
      await expect(cleanupSwarmWorktrees(repo, symlinkWorktreeRoot as string)).rejects.toThrow(
        "unexpected entry present",
      );
      expect(await readFile(unrelatedBoard, "utf8")).toBe("unrelated user data\n");
      await rm(unrelatedBoard);
      await cleanupSwarmWorktrees(repo, symlinkWorktreeRoot as string);
      symlinkWorktreeRoot = null;

      // When board IS owned by the marker, replacing it with a symlink must still be rejected.
      const receiptWithBoard = await executeSwarmBatch(
        {
          lanes: [
            { id: "api", role: "implement", paths: ["src/api"], prompt: "Update api third time" },
            { id: "exp-a", role: "explore", prompt: "Read A" },
            { id: "exp-b", role: "perf", prompt: "Read B" },
          ],
        },
        makeStubEnv(binDir, "claude"),
        { repoRoot: repo, env },
      );
      symlinkWorktreeRoot = receiptWithBoard.worktreeRoot;
      expect(symlinkWorktreeRoot).not.toBeNull();
      await rm(join(symlinkWorktreeRoot as string, SWARM_BOARD_FILENAME));
      const decoy = join(binDir, "decoy.jsonl");
      await writeFile(decoy, "");
      await symlink(decoy, join(symlinkWorktreeRoot as string, SWARM_BOARD_FILENAME));
      await expect(cleanupSwarmWorktrees(repo, symlinkWorktreeRoot as string)).rejects.toThrow(
        "must be a regular file",
      );
      await rm(join(symlinkWorktreeRoot as string, SWARM_BOARD_FILENAME));
      await cleanupSwarmWorktrees(repo, symlinkWorktreeRoot as string);
      symlinkWorktreeRoot = null;
    } finally {
      if (worktreeRoot && existsSync(worktreeRoot)) {
        await cleanupSwarmWorktrees(repo, worktreeRoot).catch(() => {});
      }
      if (symlinkWorktreeRoot && existsSync(symlinkWorktreeRoot)) {
        await rm(join(symlinkWorktreeRoot, SWARM_BOARD_FILENAME), { force: true }).catch(() => {});
        await cleanupSwarmWorktrees(repo, symlinkWorktreeRoot).catch(() => {});
      }
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
    }
  }, 15_000);

  test("landSwarmWorktrees handles multi-worktree mix of untracked files, tracked edits, clean lanes, conflicts, and deterministic order", async () => {
    const repo = await createTempRepo();
    const multiRoot = await mkdtemp(join(tmpdir(), "swarm-multi-land-"));
    const conflictRoot = await mkdtemp(join(tmpdir(), "swarm-multi-conflict-"));
    try {
      const headProc = Bun.spawn(["git", "rev-parse", "HEAD"], {
        cwd: repo,
        stdout: "pipe",
        stderr: "pipe",
      });
      const baseHead = (await new Response(headProc.stdout).text()).trim();
      const resolvedRepo = await realpath(repo);

      const canonicalDigest = async (wt: string, untracked: string[] = []): Promise<string> => {
        if (untracked.length > 0) {
          await runGit(["add", "-N", "--", ...untracked], wt);
        }
        const proc = Bun.spawn(
          [
            "git",
            "-c",
            "diff.noprefix=false",
            "-c",
            "diff.mnemonicPrefix=false",
            "diff",
            "--no-ext-diff",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--no-color",
            "--binary",
            baseHead,
          ],
          { cwd: wt, stdout: "pipe", stderr: "pipe" },
        );
        const diff = await new Response(proc.stdout).text();
        return new Bun.CryptoHasher("sha256").update(diff).digest("hex");
      };

      // Create 8 worktrees: 2 clean, 3 tracked edits, 3 untracked new files (including one left un-added before land!)
      const laneSpecs = [
        {
          id: "lane-01",
          kind: "tracked" as const,
          file: "src/api/index.ts",
          content: "export const api = 101;\n",
        },
        { id: "lane-02", kind: "clean" as const },
        {
          id: "lane-03",
          kind: "untracked-unindexed" as const,
          file: "src/lane03/new.ts",
          content: "export const lane03 = 3;\n",
        },
        {
          id: "lane-04",
          kind: "tracked" as const,
          file: "src/ui/index.ts",
          content: "export const ui = 104;\n",
        },
        {
          id: "lane-05",
          kind: "untracked" as const,
          file: "src/lane05/new.ts",
          content: "export const lane05 = 5;\n",
        },
        { id: "lane-06", kind: "clean" as const },
        {
          id: "lane-07",
          kind: "tracked" as const,
          file: "README.md",
          content: "# Updated by lane-07\n",
        },
        {
          id: "lane-08",
          kind: "untracked" as const,
          file: "src/lane08/new.ts",
          content: "export const lane08 = 8;\n",
        },
      ];

      const laneStates: Record<string, { status: "succeeded"; diffDigest?: string }> = {};
      for (const spec of laneSpecs) {
        const wt = join(multiRoot, spec.id);
        await runGit(["worktree", "add", "--detach", wt, baseHead], repo);
        if (spec.kind === "clean") {
          laneStates[spec.id] = { status: "succeeded" };
        } else if (spec.kind === "tracked") {
          await writeFile(join(wt, spec.file), spec.content);
          laneStates[spec.id] = { status: "succeeded", diffDigest: await canonicalDigest(wt) };
        } else if (spec.kind === "untracked") {
          await mkdir(dirname(join(wt, spec.file)), { recursive: true });
          await writeFile(join(wt, spec.file), spec.content);
          laneStates[spec.id] = {
            status: "succeeded",
            diffDigest: await canonicalDigest(wt, [spec.file]),
          };
        } else {
          // Compute digest with git add -N, then reset index so the file is genuinely untracked (??) when landSwarmWorktrees runs!
          await mkdir(dirname(join(wt, spec.file)), { recursive: true });
          await writeFile(join(wt, spec.file), spec.content);
          const digest = await canonicalDigest(wt, [spec.file]);
          await runGit(["reset", "--", spec.file], wt);
          laneStates[spec.id] = { status: "succeeded", diffDigest: digest };
        }
      }

      await writeFile(
        join(multiRoot, ".engine-swarm-root.json"),
        JSON.stringify({
          marker: "engine-swarm-v1",
          runId: "multi-land-test",
          repoRoot: resolvedRepo,
          baseHead,
          batchStatus: "succeeded",
          lanes: laneSpecs.map((s) => s.id),
          laneStates,
        }),
      );

      const landed = await landSwarmWorktrees(repo, multiRoot, { keepWorktrees: true });
      expect(landed.ok).toBe(true);
      expect(landed.landedLanes).toEqual([
        "lane-01",
        "lane-03",
        "lane-04",
        "lane-05",
        "lane-07",
        "lane-08",
      ]);
      expect(landed.skippedCleanLanes).toEqual(["lane-02", "lane-06"]);
      expect(landed.filesApplied).toEqual([
        "README.md",
        "src/api/index.ts",
        "src/lane03/new.ts",
        "src/lane05/new.ts",
        "src/lane08/new.ts",
        "src/ui/index.ts",
      ]);
      expect(landed.cleanedWorktrees).toEqual([]);
      expect(await readFile(join(repo, "src", "api", "index.ts"), "utf8")).toBe(
        "export const api = 101;\n",
      );
      expect(await readFile(join(repo, "src", "lane03", "new.ts"), "utf8")).toBe(
        "export const lane03 = 3;\n",
      );
      expect(await readFile(join(repo, "src", "lane08", "new.ts"), "utf8")).toBe(
        "export const lane08 = 8;\n",
      );

      // Reset main repo back to baseHead and verify conflict detection across parallel dirty worktrees
      await runGit(["checkout", "--", "."], repo);
      await runGit(["clean", "-fd"], repo);

      const conflictLanes = ["c-lane-a", "c-lane-b", "c-lane-c"];
      const conflictStates: Record<string, { status: "succeeded"; diffDigest: string }> = {};
      for (const id of conflictLanes) {
        const wt = join(conflictRoot, id);
        await runGit(["worktree", "add", "--detach", wt, baseHead], repo);
        const rel = id === "c-lane-b" ? "src/ui/index.ts" : "src/api/index.ts";
        await writeFile(join(wt, rel), `export const x = "${id}";\n`);
        conflictStates[id] = { status: "succeeded", diffDigest: await canonicalDigest(wt) };
      }
      await writeFile(
        join(conflictRoot, ".engine-swarm-root.json"),
        JSON.stringify({
          marker: "engine-swarm-v1",
          runId: "multi-conflict-test",
          repoRoot: resolvedRepo,
          baseHead,
          batchStatus: "succeeded",
          lanes: conflictLanes,
          laneStates: conflictStates,
        }),
      );
      await expect(landSwarmWorktrees(repo, conflictRoot)).rejects.toThrow(
        "overlapping modified paths across lanes: src/api/index.ts (c-lane-a, c-lane-c)",
      );
    } finally {
      if (existsSync(multiRoot)) {
        await cleanupSwarmWorktrees(repo, multiRoot).catch(() => {});
        await rm(multiRoot, { recursive: true, force: true });
      }
      if (existsSync(conflictRoot)) {
        await cleanupSwarmWorktrees(repo, conflictRoot).catch(() => {});
        await rm(conflictRoot, { recursive: true, force: true });
      }
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("swarm-run.ts plan skips a hanging agy binary when routing excludes agy", async () => {
    const repo = await createTempRepo();
    const binDir = await mkdtemp(join(tmpdir(), "swarm-cli-hang-agy-"));
    const manifestDir = await mkdtemp(join(tmpdir(), "swarm-cli-hang-manifest-"));
    const scriptPath = join(import.meta.dir, "..", "src", "scripts", "swarm-run.ts");
    const bunfigPath = join(import.meta.dir, "..", "src", "bunfig.toml");
    try {
      const agyMarker = join(binDir, "agy-was-spawned");
      await writeStub(binDir, "claude", "exit 0");
      await writeStub(binDir, "codex", "exit 0");
      await writeStub(binDir, "agy", `: > "${agyMarker}"\n/bin/sleep 30\n`);

      const manifestPath = join(manifestDir, "claude-plan.json");
      await writeFile(
        manifestPath,
        JSON.stringify({
          lanes: [{ id: "p", role: "plan", prompt: "Design change" }],
        }),
      );

      const baseEnv: Record<string, string | undefined> = {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        CLAUDECODE: "1",
      };
      delete baseEnv.ANTIGRAVITY_AGENT;
      delete baseEnv.ANTIGRAVITY_CONVERSATION_ID;
      delete baseEnv.CODEX_THREAD_ID;
      delete baseEnv.CODEX_SANDBOX_NETWORK_DISABLED;

      const started = performance.now();
      const proc = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          `--config=${bunfigPath}`,
          scriptPath,
          "plan",
          "--file",
          manifestPath,
          "--json",
        ],
        { cwd: repo, env: baseEnv, stdout: "pipe", stderr: "pipe" },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(exitCode, stderr).toBe(0);
      expect(performance.now() - started).toBeLessThan(4_000);
      expect(existsSync(agyMarker)).toBe(false);
      const plan = JSON.parse(stdout) as { ok: boolean; allowedHarnesses: string[] };
      expect(plan.ok).toBe(true);
      expect(plan.allowedHarnesses).toEqual(["claude"]);
    } finally {
      await rm(repo, { recursive: true, force: true });
      await rm(binDir, { recursive: true, force: true });
      await rm(manifestDir, { recursive: true, force: true });
    }
  }, 15_000);
});
