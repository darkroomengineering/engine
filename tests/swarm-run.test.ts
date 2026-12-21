import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  cleanupSwarmWorktrees,
  executeSwarmBatch,
  SWARM_DEPTH_ENV,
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
});
