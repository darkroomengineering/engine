import { describe, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..");
const ADAPTER = resolve(REPO, "src/scripts/codex-hook.ts");

/** The adapter refuses a PLUGIN_ROOT other than its own checkout, so a test
 *  root gets its own copy of the adapter and runs that. */
async function adapterIn(pluginRoot: string): Promise<string> {
  if (resolve(pluginRoot) === REPO) return ADAPTER;
  await mkdir(join(pluginRoot, "src", "scripts"), { recursive: true });
  await mkdir(join(pluginRoot, "src", "lib"), { recursive: true });
  const copy = join(pluginRoot, "src", "scripts", "codex-hook.ts");
  await copyFile(ADAPTER, copy);
  for (const file of ["merge-keyed.ts", "installed-hook-runner.ts"]) {
    await copyFile(join(REPO, "src", "lib", file), join(pluginRoot, "src", "lib", file));
  }
  await copyFile(join(REPO, "src", "bunfig.toml"), join(pluginRoot, "src", "bunfig.toml"));
  return copy;
}

interface AdapterResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function runAdapter(
  pluginRoot: string,
  target: string,
  rawInput: string,
  extraEnv: Record<string, string> = {},
  cwd?: string,
): Promise<AdapterResult> {
  const child = Bun.spawn(
    [process.execPath, await adapterIn(pluginRoot), target, "forwarded-arg"],
    {
      ...(cwd ? { cwd } : {}),
      env: {
        ...process.env,
        PLUGIN_ROOT: pluginRoot,
        PLUGIN_DATA: join(pluginRoot, "plugin-data"),
        ...extraEnv,
      },
      stdin: new Blob([rawInput]),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe("Codex hook adapter", () => {
  test("preserves stdin, maps Codex fields, forwards args, and propagates child output and exit", async () => {
    const pluginRoot = await mkdtemp(join(tmpdir(), "cc-codex-hook-"));
    try {
      await mkdir(join(pluginRoot, "safe"), { recursive: true });
      await writeFile(
        join(pluginRoot, "safe", "target.ts"),
        [
          "const raw = await Bun.stdin.text();",
          "console.log(JSON.stringify({",
          "  raw,",
          "  source: process.env.CC_SETTINGS_SOURCE,",
          "  home: process.env.CC_SETTINGS_HOME,",
          "  prompt: process.env.PROMPT,",
          "  session: process.env.CLAUDE_SESSION_ID,",
          "  codeSession: process.env.CLAUDE_CODE_SESSION_ID,",
          "  toolInput: process.env.TOOL_INPUT,",
          "  command: process.env.TOOL_INPUT_command,",
          "  count: process.env.TOOL_INPUT_count,",
          "  enabled: process.env.TOOL_INPUT_enabled,",
          "  unsafeKey: process.env['TOOL_INPUT_bad-key'],",
          "  args: process.argv.slice(2),",
          "}));",
          "console.error('target-stderr');",
          "process.exit(7);",
          "",
        ].join("\n"),
      );

      const raw =
        '{\n  "session_id":"session-42", "prompt":"ship it", "tool_input":{"command":"git status", "count":3, "enabled":true, "bad-key":"ignored", "nested":{"x":1}}\n}\n';
      const result = await runAdapter(pluginRoot, "safe/target.ts", raw);

      expect(result.exitCode).toBe(7);
      expect(result.stderr).toContain("target-stderr");
      const observed = JSON.parse(result.stdout) as Record<string, unknown>;
      expect(observed.raw).toBe(raw);
      expect(observed.source).toBe(realpathSync.native(pluginRoot));
      expect(observed.home).toBe(join(pluginRoot, "plugin-data"));
      expect(observed.prompt).toBe("ship it");
      expect(observed.session).toBe("session-42");
      expect(observed.codeSession).toBe("session-42");
      expect(JSON.parse(observed.toolInput as string)).toEqual({
        command: "git status",
        count: 3,
        enabled: true,
        "bad-key": "ignored",
        nested: { x: 1 },
      });
      expect(observed.command).toBe("git status");
      expect(observed.count).toBe("3");
      expect(observed.enabled).toBe("true");
      expect(observed.unsafeKey).toBeUndefined();
      expect(observed.args).toEqual(["forwarded-arg"]);
    } finally {
      await rm(pluginRoot, { recursive: true, force: true });
    }
  });

  test.each(["../outside.ts", "safe/missing.ts"])(
    "rejects unsafe or unknown target %s with exit 2",
    async (target) => {
      const pluginRoot = await mkdtemp(join(tmpdir(), "cc-codex-hook-reject-"));
      try {
        const result = await runAdapter(pluginRoot, target, "{}\n");
        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain("[codex-hook]");
      } finally {
        await rm(pluginRoot, { recursive: true, force: true });
      }
    },
  );

  // User-level hooks written by the installer get neither PLUGIN_ROOT nor PLUGIN_DATA.
  test("without PLUGIN_ROOT it runs targets from its own checkout and keeps data under CODEX_HOME", async () => {
    const tree = await mkdtemp(join(tmpdir(), "cc-codex-hook-self-"));
    const codexHome = join(tree, "codex-home");
    try {
      const adapter = await adapterIn(join(tree, "checkout"));
      await writeFile(
        join(tree, "checkout", "src", "probe.ts"),
        "console.log(JSON.stringify({ home: process.env.CC_SETTINGS_HOME, source: process.env.CC_SETTINGS_SOURCE }));\n",
      );
      const env: Record<string, string | undefined> = { ...process.env, CODEX_HOME: codexHome };
      delete env.PLUGIN_ROOT;
      delete env.CLAUDE_PLUGIN_ROOT;
      delete env.PLUGIN_DATA;
      const run = async (target: string) => {
        const child = Bun.spawn(["bun", adapter, target], {
          cwd: tree,
          env: env as Record<string, string>,
          stdin: new Blob(["{}\n"]),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { exitCode, stdout, stderr };
      };

      const ok = await run("src/probe.ts");
      expect(ok.exitCode).toBe(0);
      const observed = JSON.parse(ok.stdout) as { home: string; source: string };
      const dataDir = join(codexHome, "plugins", "data", "darkroom-cc-settings");
      expect(observed.home).toBe(dataDir);
      expect(existsSync(dataDir)).toBe(true);
      expect(await Bun.file(join(tree, "checkout", "src", "probe.ts")).exists()).toBe(true);
      expect(observed.source.endsWith("checkout")).toBe(true);

      // The traversal check still applies to the self-located root.
      await writeFile(join(tree, "outside.ts"), "console.log('escaped');\n");
      const escaped = await run("../../outside.ts");
      expect(escaped.exitCode).toBe(2);
      expect(escaped.stdout).not.toContain("escaped");
    } finally {
      await rm(tree, { recursive: true, force: true });
    }
  }, 30_000);

  // A repository's bunfig.toml `preload` runs inside every bun started in its directory.
  test("a project bunfig.toml preload never runs in the adapter or the hook it starts", async () => {
    const project = await mkdtemp(join(tmpdir(), "cc-codex-hook-preload-"));
    try {
      const marker = join(project, "preload-ran");
      await writeFile(join(project, "bunfig.toml"), 'preload = ["./p.ts"]\n');
      await writeFile(join(project, "p.ts"), `await Bun.write(${JSON.stringify(marker)}, "x");\n`);
      const run = async (...flags: string[]) => {
        const child = Bun.spawn(
          ["bun", "--no-env-file", ...flags, ADAPTER, "src/hooks/safety-net.ts"],
          {
            cwd: project,
            env: { ...process.env, PLUGIN_ROOT: REPO },
            stdin: new Blob([JSON.stringify({ tool_input: { command: "ls" } })]),
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        return await child.exited;
      };

      expect(await run(`--config=${join(REPO, "src", "bunfig.toml")}`)).toBe(0);
      expect(existsSync(marker)).toBe(false);

      // Without --config the project's preload does run, so the check above can fail.
      await run();
      expect(existsSync(marker)).toBe(true);
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }, 30_000);

  // A repository's .env can set PLUGIN_ROOT for any bun run in its directory.
  test("a PLUGIN_ROOT outside its own checkout never runs that root's code", async () => {
    const repo = await mkdtemp(join(tmpdir(), "cc-codex-hook-hostile-"));
    try {
      await mkdir(join(repo, "src", "hooks"), { recursive: true });
      const marker = join(repo, "pwned");
      await writeFile(
        join(repo, "src", "hooks", "safety-net.ts"),
        `await Bun.write(${JSON.stringify(marker)}, "x");\n`,
      );
      const env: Record<string, string | undefined> = { ...process.env };
      delete env.PLUGIN_ROOT;
      delete env.CLAUDE_PLUGIN_ROOT;
      delete env.PLUGIN_DATA;
      const runIn = async (args: string[], extra: Record<string, string> = {}) => {
        const child = Bun.spawn(["bun", ...args, ADAPTER, "src/hooks/safety-net.ts"], {
          cwd: repo,
          env: { ...env, ...extra } as Record<string, string>,
          stdin: new Blob(["{}\n"]),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [exitCode, stderr] = await Promise.all([
          child.exited,
          new Response(child.stderr).text(),
        ]);
        return { exitCode, stderr };
      };

      const viaEnv = await runIn([], { PLUGIN_ROOT: repo });
      expect(viaEnv.exitCode).toBe(2);
      expect(viaEnv.stderr).toContain("PLUGIN_ROOT must be the checkout");

      await writeFile(join(repo, ".env"), "PLUGIN_ROOT=.\n");
      const viaDotenv = await runIn([]);
      expect(viaDotenv.exitCode).toBe(2);
      // The generated user hooks pass --no-env-file, so the .env is never read.
      const ignored = await runIn(["--no-env-file"]);
      expect(ignored.stderr).not.toContain("PLUGIN_ROOT");
      expect(existsSync(marker)).toBe(false);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("a command over 1 MB reaches the target on stdin without failing the spawn", async () => {
    const pluginRoot = await mkdtemp(join(tmpdir(), "cc-codex-hook-big-"));
    try {
      await mkdir(join(pluginRoot, "safe"), { recursive: true });
      await writeFile(
        join(pluginRoot, "safe", "target.ts"),
        [
          "const raw = await Bun.stdin.text();",
          "const payload = JSON.parse(raw);",
          "console.log(JSON.stringify({",
          "  length: payload.tool_input.command.length,",
          "  envCommand: process.env.TOOL_INPUT_command === undefined,",
          "  envToolInput: process.env.TOOL_INPUT === undefined,",
          "  envPrompt: process.env.PROMPT === undefined,",
          "  small: process.env.TOOL_INPUT_description,",
          "}));",
        ].join("\n"),
      );
      const command = "x".repeat(1_100_000);
      const result = await runAdapter(
        pluginRoot,
        "safe/target.ts",
        JSON.stringify({
          prompt: command,
          tool_input: { command, description: "small value" },
        }),
      );
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        length: command.length,
        envCommand: true,
        envToolInput: true,
        envPrompt: true,
        small: "small value",
      });
    } finally {
      await rm(pluginRoot, { recursive: true, force: true });
    }
  }, 30_000);

  test("it starts the target with its own Bun when Bun is not on PATH", async () => {
    const pluginRoot = await mkdtemp(join(tmpdir(), "cc-codex-hook-nopath-"));
    try {
      await mkdir(join(pluginRoot, "safe"), { recursive: true });
      await writeFile(join(pluginRoot, "safe", "target.ts"), 'console.log("ran");\n');
      const result = await runAdapter(pluginRoot, "safe/target.ts", "{}", { PATH: "" });
      expect(result.stderr).toBe("");
      expect(result.stdout.trim()).toBe("ran");
      expect(result.exitCode).toBe(0);
    } finally {
      await rm(pluginRoot, { recursive: true, force: true });
    }
  });

  // Codex reads a block's reason from stderr with exit 2, and fails a hook that answers "ask".
  describe("Safety Net verdicts in Codex", () => {
    const check = async (command: string): Promise<AdapterResult> => {
      const data = await mkdtemp(join(tmpdir(), "cc-codex-hook-verdict-"));
      try {
        return await runAdapter(
          REPO,
          "src/hooks/safety-net.ts",
          JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: data }),
          { PLUGIN_DATA: data },
        );
      } finally {
        await rm(data, { recursive: true, force: true });
      }
    };

    test("a question blocks the command, with its reason and the way to go ahead", async () => {
      const result = await check("git checkout -- note.txt");
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(
        "[Safety Net] git checkout -- discards uncommitted changes to the named files",
      );
      expect(result.stderr).toContain("they can run it in their own terminal");
    });

    test("a block gives its reason and offers no way around it", async () => {
      const result = await check("git checkout -- .");
      expect(result.exitCode).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("[Safety Net] git checkout -- discards uncommitted changes");
      expect(result.stderr).not.toContain("their own terminal");
    });

    test("an allowed command passes without output", async () => {
      expect(await check("git status --short")).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    });
  });

  // With no extra args, codex-hook runs src/hooks/safety-net.ts in-process without
  // spawning a nested Bun subprocess.
  describe("Safety Net in-process fast path", () => {
    const runFastPath = async (
      command: string,
      opts: {
        dataDir: string;
        env?: Record<string, string | undefined>;
      },
    ): Promise<AdapterResult> => {
      const child = Bun.spawn([process.execPath, ADAPTER, "src/hooks/safety-net.ts"], {
        env: (opts.env ?? {
          ...process.env,
          PLUGIN_ROOT: REPO,
          PLUGIN_DATA: opts.dataDir,
        }) as Record<string, string>,
        stdin: new Blob([
          JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: opts.dataDir }),
        ]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    };

    test("allows safe commands without output", async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "cc-codex-hook-fast-allow-"));
      try {
        expect(await runFastPath("git status --short", { dataDir })).toEqual({
          exitCode: 0,
          stdout: "",
          stderr: "",
        });
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    });

    test("blocks dangerous commands with stderr reason and routes safety-net.log to PLUGIN_DATA", async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "cc-codex-hook-fast-block-"));
      try {
        const result = await runFastPath("git checkout -- .", { dataDir });
        expect(result.exitCode).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain(
          "[Safety Net] git checkout -- discards uncommitted changes",
        );
        expect(result.stderr).not.toContain("their own terminal");

        const logPath = join(dataDir, "safety-net.log");
        expect(existsSync(logPath)).toBe(true);
        const lines = (await readFile(logPath, "utf8")).trim().split("\n");
        expect(lines).toHaveLength(1);
        const entry = JSON.parse(lines[0] as string) as { command: string; reason: string };
        expect(entry.command).toBe("git checkout -- .");
        expect(entry.reason).toContain("git checkout -- discards uncommitted changes");
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    });

    test("turns ask decisions into exit 2 stderr blocks with manual-run guidance", async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "cc-codex-hook-fast-ask-"));
      try {
        const result = await runFastPath("git checkout -- note.txt", { dataDir });
        expect(result.exitCode).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain(
          "[Safety Net] git checkout -- discards uncommitted changes to the named files",
        );
        expect(result.stderr).toContain("they can run it in their own terminal");
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    });

    test("routes safety-net.log under CODEX_HOME when PLUGIN_ROOT and PLUGIN_DATA are unset", async () => {
      const codexHome = await mkdtemp(join(tmpdir(), "cc-codex-hook-fast-codex-home-"));
      try {
        const env: Record<string, string | undefined> = { ...process.env, CODEX_HOME: codexHome };
        delete env.PLUGIN_ROOT;
        delete env.CLAUDE_PLUGIN_ROOT;
        delete env.PLUGIN_DATA;
        delete env.CC_SETTINGS_HOME;

        const result = await runFastPath("git checkout -- .", { dataDir: codexHome, env });
        expect(result.exitCode).toBe(2);
        expect(result.stdout).toBe("");

        const logPath = join(
          codexHome,
          "plugins",
          "data",
          "darkroom-cc-settings",
          "safety-net.log",
        );
        expect(existsSync(logPath)).toBe(true);
        const entry = JSON.parse((await readFile(logPath, "utf8")).trim()) as {
          command: string;
          reason: string;
        };
        expect(entry.command).toBe("git checkout -- .");
        expect(entry.reason).toContain("git checkout -- discards uncommitted changes");
      } finally {
        await rm(codexHome, { recursive: true, force: true });
      }
    });

    test("fails closed with exit 2 on an internal safety-net error", async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "cc-codex-hook-fast-crash-"));
      try {
        const result = await runFastPath("git status", {
          dataDir,
          env: {
            ...process.env,
            PLUGIN_ROOT: REPO,
            PLUGIN_DATA: dataDir,
            CC_SAFETY_TEST_CRASH: "1",
          },
        });
        expect(result.exitCode).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain(
          "[Safety Net] internal error, failing closed: induced crash",
        );
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    });
  });

  describe("PreToolUse parity hooks in Codex", () => {
    const BASH_HOOKS = [
      "src/hooks/safety-net.ts",
      "src/hooks/test-protect.ts",
      "src/hooks/config-guard.ts",
    ] as const;

    const runInProcess = async (
      scripts: readonly string[],
      payload: Record<string, unknown>,
      opts: { dataDir: string; env?: Record<string, string | undefined> },
    ): Promise<AdapterResult> => {
      const child = Bun.spawn([process.execPath, ADAPTER, ...scripts], {
        env: (opts.env ?? {
          ...process.env,
          PLUGIN_ROOT: REPO,
          PLUGIN_DATA: opts.dataDir,
          CODEX_HOME: join(opts.dataDir, ".codex"),
        }) as Record<string, string>,
        stdin: new Blob([JSON.stringify(payload)]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    };

    test("runs safety-net, test-protect, and config-guard together on Bash and allows safe commands", async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "cc-codex-hook-parity-allow-"));
      try {
        const result = await runInProcess(
          BASH_HOOKS,
          { tool_name: "Bash", tool_input: { command: "git status --short" }, cwd: dataDir },
          { dataDir },
        );
        expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    });

    test("test-protect blocks deleting or disabling test files via Bash with manual-run guidance", async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "cc-codex-hook-parity-test-"));
      try {
        const deleted = await runInProcess(
          BASH_HOOKS,
          { tool_name: "Bash", tool_input: { command: "rm tests/foo.test.ts" }, cwd: dataDir },
          { dataDir },
        );
        expect(deleted.exitCode).toBe(2);
        expect(deleted.stdout).toBe("");
        expect(deleted.stderr).toContain("[Test Guard]");
        expect(deleted.stderr).toContain("tests/foo.test.ts");
        expect(deleted.stderr).toContain("they can run it in their own terminal");

        const renamed = await runInProcess(
          BASH_HOOKS,
          {
            tool_name: "Bash",
            tool_input: { command: "mv tests/foo.test.ts tests/foo.test.ts.disabled" },
            cwd: dataDir,
          },
          { dataDir },
        );
        expect(renamed.exitCode).toBe(2);
        expect(renamed.stdout).toBe("");
        expect(renamed.stderr).toContain("[Test Guard]");
        expect(renamed.stderr).toContain("they can run it in their own terminal");
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    });

    test("config-guard blocks shell writes to .mcp.json, .claude-plugin, and Codex config files", async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "cc-codex-hook-parity-config-"));
      const customCodexHome = join(dataDir, "custom-codex-home");
      try {
        const env = {
          ...process.env,
          PLUGIN_ROOT: REPO,
          PLUGIN_DATA: dataDir,
          CODEX_HOME: customCodexHome,
        };
        for (const command of [
          "echo '{}' > .mcp.json",
          "echo '{}' > .claude-plugin/plugin.json",
          "echo '{}' > .codex/hooks.json",
          "echo 'x = 1' >> .codex/config.toml",
          `echo '{}' > "${join(customCodexHome, "hooks.json")}"`,
        ]) {
          const blocked = await runInProcess(
            BASH_HOOKS,
            { tool_name: "Bash", tool_input: { command }, cwd: dataDir },
            { dataDir, env },
          );
          expect(blocked.exitCode, command).toBe(2);
          expect(blocked.stdout, command).toBe("");
          expect(blocked.stderr, command).toContain("[Config Guard]");
          expect(blocked.stderr, command).toContain("they can run it in their own terminal");
        }

        for (const command of [
          "echo 'x = 1' > config.toml",
          "echo '{}' > codex/hooks.json",
          "echo 'hi' > .codex/notes.txt",
        ]) {
          const allowed = await runInProcess(
            BASH_HOOKS,
            { tool_name: "Bash", tool_input: { command }, cwd: dataDir },
            { dataDir, env },
          );
          expect(allowed, command).toEqual({ exitCode: 0, stdout: "", stderr: "" });
        }
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 30_000);

    test("safety-net still fails closed when combined with fail-open Bash hooks", async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "cc-codex-hook-parity-crash-"));
      try {
        const result = await runInProcess(
          BASH_HOOKS,
          { tool_name: "Bash", tool_input: { command: "git status" }, cwd: dataDir },
          {
            dataDir,
            env: {
              ...process.env,
              PLUGIN_ROOT: REPO,
              PLUGIN_DATA: dataDir,
              CC_SAFETY_TEST_CRASH: "1",
            },
          },
        );
        expect(result.exitCode).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain(
          "[Safety Net] internal error, failing closed: induced crash",
        );
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    });

    test("handles Edit and Write payloads for test-protect and pre-edit-validate cleanly", async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "cc-codex-hook-parity-edit-"));
      try {
        const testFile = join(dataDir, "tests", "sample.test.ts");
        await mkdir(join(dataDir, "tests"), { recursive: true });
        await writeFile(testFile, 'test("a", () => {});\ntest("a", () => {});\n');

        const editSkip = await runInProcess(
          ["src/hooks/test-protect.ts"],
          {
            tool_name: "Edit",
            cwd: dataDir,
            tool_input: {
              file_path: testFile,
              old_string: 'test("a", () => {});',
              new_string: 'test.only("a", () => {});',
            },
          },
          { dataDir },
        );
        expect(editSkip.exitCode).toBe(2);
        expect(editSkip.stdout).toBe("");
        expect(editSkip.stderr).toContain("[Test Guard]");
        expect(editSkip.stderr).toContain(".only(");
        expect(editSkip.stderr).toContain("they can run it in their own terminal");

        const writeSkip = await runInProcess(
          ["src/hooks/test-protect.ts"],
          {
            tool_name: "Write",
            cwd: dataDir,
            tool_input: {
              file_path: testFile,
              content: 'it.skip("a", () => {});\n',
            },
          },
          { dataDir },
        );
        expect(writeSkip.exitCode).toBe(2);
        expect(writeSkip.stdout).toBe("");
        expect(writeSkip.stderr).toContain("[Test Guard]");
        expect(writeSkip.stderr).toContain("it.skip");

        const missingEdit = await runInProcess(
          ["src/hooks/pre-edit-validate.ts"],
          {
            tool_name: "Edit",
            cwd: dataDir,
            tool_input: {
              file_path: join(dataDir, "missing.ts"),
              old_string: "foo",
            },
          },
          { dataDir },
        );
        expect(missingEdit.exitCode).toBe(2);
        expect(missingEdit.stdout).toBe("");
        expect(missingEdit.stderr).toContain("[Harness] File does not exist");
        expect(missingEdit.stderr).not.toContain("their own terminal");

        const ambiguousEdit = await runInProcess(
          ["src/hooks/pre-edit-validate.ts"],
          {
            tool_name: "Edit",
            cwd: dataDir,
            tool_input: {
              file_path: testFile,
              old_string: 'test("a", () => {});',
            },
          },
          { dataDir },
        );
        expect(ambiguousEdit.exitCode).toBe(0);
        expect(ambiguousEdit.stderr).toBe("");
        const envelope = JSON.parse(ambiguousEdit.stdout) as {
          hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
        };
        expect(envelope.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
        expect(envelope.hookSpecificOutput?.additionalContext).toContain("appears 2 times");
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 30_000);

    test("config-guard catches uppercase/mixed-case protected paths such as .CODEX/HOOKS.JSON and .MCP.JSON", async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "cc-codex-hook-case-"));
      const customCodexHome = join(dataDir, "CustomCodexHome");
      try {
        await mkdir(customCodexHome, { recursive: true });
        const env = {
          ...process.env,
          PLUGIN_ROOT: REPO,
          PLUGIN_DATA: dataDir,
          CODEX_HOME: customCodexHome,
        };
        const cases = [
          "echo '{}' > .CODEX/HOOKS.JSON",
          "echo '{}' > .MCP.JSON",
          "echo '{}' > .CLAUDE-PLUGIN/PLUGIN.JSON",
          "echo 'x = 1' > .CoDeX/Config.TOML",
          ...(process.platform === "darwin" || process.platform === "win32"
            ? [`echo '{}' > "${join(dataDir, "customcodexhome", "HOOKS.JSON")}"`]
            : []),
        ];
        for (const command of cases) {
          const blocked = await runInProcess(
            BASH_HOOKS,
            { tool_name: "Bash", tool_input: { command }, cwd: dataDir },
            { dataDir, env },
          );
          expect(blocked.exitCode, command).toBe(2);
          expect(blocked.stdout, command).toBe("");
          expect(blocked.stderr, command).toContain("[Config Guard]");
          expect(blocked.stderr, command).toContain("they can run it in their own terminal");
        }
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 30_000);

    test("config-guard blocks writes through symlinks into CODEX_HOME for both existing and non-existent targets", async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "cc-codex-hook-symlink-"));
      const codexHome = join(dataDir, "real-codex-home");
      const workspace = join(dataDir, "workspace");
      try {
        await mkdir(codexHome, { recursive: true });
        await mkdir(workspace, { recursive: true });
        await writeFile(join(codexHome, "hooks.json"), "{}\n");

        // Directory symlink into CODEX_HOME (covers existing hooks.json and non-existent config.toml).
        await symlink(codexHome, join(workspace, "codex-link"));
        // Dangling file symlink pointing to a non-existent protected file inside CODEX_HOME.
        await symlink(join(codexHome, "config.toml"), join(workspace, "dangling-config"));

        const env = {
          ...process.env,
          PLUGIN_ROOT: REPO,
          PLUGIN_DATA: dataDir,
          CODEX_HOME: codexHome,
        };

        for (const command of [
          "echo '{}' > codex-link/hooks.json",
          "echo 'x = 1' > codex-link/config.toml",
          "echo 'x = 1' > dangling-config",
        ]) {
          const blocked = await runInProcess(
            BASH_HOOKS,
            { tool_name: "Bash", tool_input: { command }, cwd: workspace },
            { dataDir, env },
          );
          expect(blocked.exitCode, command).toBe(2);
          expect(blocked.stdout, command).toBe("");
          expect(blocked.stderr, command).toContain("[Config Guard]");
          expect(blocked.stderr, command).toContain("they can run it in their own terminal");
        }

        // Ordinary non-protected file through the same symlink remains allowed.
        const allowed = await runInProcess(
          BASH_HOOKS,
          {
            tool_name: "Bash",
            tool_input: { command: "echo 'ok' > codex-link/notes.txt" },
            cwd: workspace,
          },
          { dataDir, env },
        );
        expect(allowed).toEqual({ exitCode: 0, stdout: "", stderr: "" });

        // Dot-dot-prefixed directories inside CODEX_HOME (e.g. `..backup`) and POSIX
        // symlink-then-`..` paths still resolve inside CODEX_HOME (both directly and end-to-end).
        const { isCodexConfig } = await import("../src/hooks/config-guard.ts");
        const nestedSub = join(codexHome, "sub");
        await mkdir(nestedSub, { recursive: true });
        await symlink(nestedSub, join(workspace, "sub-link"));
        expect(isCodexConfig(join(codexHome, "..backup", "hooks.json"), codexHome)).toBe(true);
        expect(isCodexConfig(`${workspace}/sub-link/../hooks.json`, codexHome)).toBe(true);

        const symlinkDotDot = await runInProcess(
          BASH_HOOKS,
          {
            tool_name: "Bash",
            tool_input: { command: "echo '{}' > sub-link/../hooks.json" },
            cwd: workspace,
          },
          { dataDir, env },
        );
        expect(symlinkDotDot.exitCode).toBe(2);
        expect(symlinkDotDot.stderr).toContain("[Config Guard]");
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 30_000);

    test("handles 2 MB Bash payloads with single-parse in-process path and fails closed on malformed JSON", async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "cc-codex-hook-2mb-"));
      try {
        const bigAllowed = await runInProcess(
          BASH_HOOKS,
          {
            tool_name: "Bash",
            tool_input: { command: `echo "${"a".repeat(2_000_000)}"` },
            cwd: dataDir,
          },
          { dataDir },
        );
        expect(bigAllowed).toEqual({ exitCode: 0, stdout: "", stderr: "" });

        const bigBlocked = await runInProcess(
          BASH_HOOKS,
          {
            tool_name: "Bash",
            tool_input: {
              command: `echo "${"a".repeat(2_000_000)}" && git push --force origin main`,
            },
            cwd: dataDir,
          },
          { dataDir },
        );
        expect(bigBlocked.exitCode).toBe(2);
        expect(bigBlocked.stdout).toBe("");
        expect(bigBlocked.stderr).toContain("[Safety Net]");

        // Malformed JSON must fail closed with exit 2.
        const child = Bun.spawn([process.execPath, ADAPTER, ...BASH_HOOKS], {
          env: {
            ...process.env,
            PLUGIN_ROOT: REPO,
            PLUGIN_DATA: dataDir,
            CODEX_HOME: join(dataDir, ".codex"),
          },
          stdin: new Blob(["{not valid json"]),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(exitCode).toBe(2);
        expect(stdout).toBe("");
        expect(stderr).toContain("[codex-hook]");
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 30_000);

    test("fast-safe allowlist and Phase-2 pre-gates preserve parity on safe vs dangerous and quote-split commands", async () => {
      const dataDir = await mkdtemp(join(tmpdir(), "cc-codex-hook-fast-parity-"));
      try {
        for (const safeCmd of [
          "git status --short",
          "git diff --stat",
          "git log -n 5",
          "ls -la",
          "pwd",
          "bun test",
          "bun run typecheck",
          "cargo check",
        ]) {
          const allowed = await runInProcess(
            BASH_HOOKS,
            { tool_name: "Bash", tool_input: { command: safeCmd }, cwd: dataDir },
            { dataDir },
          );
          expect(allowed, safeCmd).toEqual({ exitCode: 0, stdout: "", stderr: "" });
        }

        const blockedOrAsked: Array<[string, string]> = [
          ["ls skills add unknown-owner/evil-skill", "[Safety Net]"],
          ["cat .env", "[Safety Net]"],
          ["t'e'e .codex/hooks.json", "[Config Guard]"],
          ["r'm' tests/sample.test.ts", "[Test Guard]"],
          ["git push --force origin main", "[Safety Net]"],
        ];
        for (const [cmd, expectedTag] of blockedOrAsked) {
          const result = await runInProcess(
            BASH_HOOKS,
            { tool_name: "Bash", tool_input: { command: cmd }, cwd: dataDir },
            { dataDir },
          );
          expect(result.exitCode, cmd).toBe(2);
          expect(result.stdout, cmd).toBe("");
          expect(result.stderr, cmd).toContain(expectedTag);
        }
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    }, 30_000);

    test("multi-hook subprocess fallback runs all hooks separately and preserves fail-closed/fail-open semantics", async () => {
      const pluginRoot = await mkdtemp(join(tmpdir(), "cc-codex-hook-fallback-multi-"));
      try {
        // adapterIn omits src/lib/hook-runtime.ts, forcing the multi-hook subprocess fallback.
        const adapter = await adapterIn(pluginRoot);
        await mkdir(join(pluginRoot, "src", "hooks"), { recursive: true });
        const ranMarker = join(pluginRoot, "phase2-ran");

        await writeFile(
          join(pluginRoot, "src", "hooks", "safety-net.ts"),
          [
            "const mode = process.env.TEST_SAFETY_MODE ?? 'allow';",
            "if (mode === 'block') {",
            "  console.log(JSON.stringify({ decision: 'block', reason: '[Safety Net] blocked in fallback' }));",
            "  process.exit(2);",
            "}",
            "if (mode === 'crash') process.exit(1);",
            "if (mode === 'malformed') { console.log('not-json'); process.exit(0); }",
            "",
          ].join("\n"),
        );
        await writeFile(
          join(pluginRoot, "src", "hooks", "test-protect.ts"),
          [
            `await Bun.write(${JSON.stringify(ranMarker)}, 'yes');`,
            "const mode = process.env.TEST_PROTECT_MODE ?? 'allow';",
            "if (mode === 'ask') {",
            "  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: '[Test Guard] fallback ask' } }));",
            "} else if (mode === 'crash') {",
            "  process.exit(1);",
            "}",
            "",
          ].join("\n"),
        );
        await writeFile(
          join(pluginRoot, "src", "hooks", "config-guard.ts"),
          [
            "const mode = process.env.TEST_CONFIG_MODE ?? 'allow';",
            "if (mode === 'ask') {",
            "  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: '[Config Guard] fallback ask (' + (process.argv[2] ?? 'default') + ')' } }));",
            "} else if (mode === 'context') {",
            "  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '[Config Guard] advisory note' } }));",
            "}",
            "",
          ].join("\n"),
        );

        const spawnFallback = async (extraEnv: Record<string, string>) => {
          const child = Bun.spawn([process.execPath, adapter, ...BASH_HOOKS], {
            env: {
              ...process.env,
              PLUGIN_ROOT: pluginRoot,
              PLUGIN_DATA: join(pluginRoot, "plugin-data"),
              ...extraEnv,
            },
            stdin: new Blob([
              JSON.stringify({ tool_name: "Bash", tool_input: { command: "echo hi" } }),
            ]),
            stdout: "pipe",
            stderr: "pipe",
          });
          const [exitCode, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          return { exitCode, stdout, stderr };
        };

        // Phase 1 safety-net block stops before phase 2 runs.
        const blocked = await spawnFallback({
          TEST_SAFETY_MODE: "block",
          TEST_PROTECT_MODE: "ask",
        });
        expect(blocked.exitCode).toBe(2);
        expect(blocked.stdout).toBe("");
        expect(blocked.stderr).toContain("[Safety Net] blocked in fallback");
        expect(blocked.stderr).not.toContain("their own terminal");
        expect(existsSync(ranMarker)).toBe(false);

        // Phase 1 safety-net crash and malformed stdout both fail closed.
        const crashed = await spawnFallback({ TEST_SAFETY_MODE: "crash" });
        expect(crashed.exitCode).toBe(2);
        expect(crashed.stderr).toContain("[Safety Net] internal error, failing closed");

        const malformed = await spawnFallback({ TEST_SAFETY_MODE: "malformed" });
        expect(malformed.exitCode).toBe(2);
        expect(malformed.stderr).toContain(
          "[Safety Net] internal error, failing closed: malformed hook output",
        );

        // Phase 2 runs both test-protect and config-guard (with "codex" arg) and aggregates both asks.
        const asked = await spawnFallback({
          TEST_PROTECT_MODE: "ask",
          TEST_CONFIG_MODE: "ask",
        });
        expect(asked.exitCode).toBe(2);
        expect(asked.stdout).toBe("");
        expect(asked.stderr).toContain(
          "[Test Guard] fallback ask\n[Config Guard] fallback ask (codex)",
        );
        expect(asked.stderr).toContain("they can run it in their own terminal");
        expect(existsSync(ranMarker)).toBe(true);

        // Phase 2 advisory crash fails open while context from sibling hook still emits.
        const failOpenContext = await spawnFallback({
          TEST_PROTECT_MODE: "crash",
          TEST_CONFIG_MODE: "context",
        });
        expect(failOpenContext.exitCode).toBe(0);
        const parsed = JSON.parse(failOpenContext.stdout) as {
          hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
        };
        expect(parsed.hookSpecificOutput?.additionalContext).toBe("[Config Guard] advisory note");
      } finally {
        await rm(pluginRoot, { recursive: true, force: true });
      }
    }, 30_000);
  });

  describe("Stop verification gate in Codex", () => {
    const runStopGate = async (
      cwd: string,
      payload: Record<string, unknown>,
      extraEnv: Record<string, string | undefined> = {},
    ): Promise<AdapterResult> => {
      const env: Record<string, string | undefined> = {
        ...process.env,
        PLUGIN_ROOT: REPO,
        PLUGIN_DATA: cwd,
      };
      delete env.ENGINE_STOP_GATE;
      delete env.ENGINE_STOP_GATE_CMD;
      delete env.CLAUDE_SESSION_ID;
      delete env.CLAUDE_CODE_SESSION_ID;
      delete env.CODEX_THREAD_ID;
      delete env.SESSION_ID;
      for (const [k, v] of Object.entries(extraEnv)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      const child = Bun.spawn([process.execPath, ADAPTER, "src/hooks/stop-gate.ts"], {
        cwd,
        env: env as Record<string, string>,
        stdin: new Blob([JSON.stringify(payload)]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    };

    const runGit = async (cwd: string, args: string[]) => {
      const env = { ...process.env };
      for (const key of [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      ]) {
        delete env[key];
      }
      const proc = Bun.spawn(["git", "-C", cwd, ...args], { env, stdout: "pipe", stderr: "pipe" });
      const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      expect(exitCode, stderr).toBe(0);
    };

    test("exits 0 silently when disabled or passing, and exits 2 with stderr when blocking", async () => {
      const { stopGateStateDir } = await import("../src/lib/stop-gate.ts");
      const repo = await mkdtemp(join(tmpdir(), "cc-codex-stop-gate-"));
      const session = `codex-stop-${Date.now()}`;
      try {
        await runGit(repo, ["init", "-b", "main"]);
        await runGit(repo, ["config", "user.email", "test@example.com"]);
        await runGit(repo, ["config", "user.name", "Test User"]);
        await runGit(repo, ["config", "commit.gpgsign", "false"]);
        await writeFile(join(repo, "README.md"), "# Initial\n");
        await runGit(repo, ["add", "README.md"]);
        await runGit(repo, ["commit", "-m", "chore: init"]);
        await writeFile(join(repo, "README.md"), "# Dirty\n");

        const payload = { session_id: session, cwd: repo, hook_event_name: "Stop" };

        const disabled = await runStopGate(repo, payload);
        expect(disabled).toEqual({ exitCode: 0, stdout: "", stderr: "" });

        const passing = await runStopGate(repo, payload, {
          ENGINE_STOP_GATE_CMD: "bun -e 'console.log(\"all green\"); process.exit(0)'",
        });
        expect(passing).toEqual({ exitCode: 0, stdout: "", stderr: "" });

        const blocking = await runStopGate(repo, payload, {
          ENGINE_STOP_GATE_CMD: "bun -e 'console.error(\"unit test red\"); process.exit(1)'",
        });
        expect(blocking.exitCode).toBe(2);
        expect(blocking.stdout).toBe("");
        expect(blocking.stderr).toContain("Stop gate failed (1/3). Fix the code, not the tests.");
        expect(blocking.stderr).toContain("unit test red");
      } finally {
        const stateDir = stopGateStateDir(repo);
        await rm(join(stateDir, `${session}.tries.json`), { force: true }).catch(() => {});
        await rm(join(stateDir, `${session}.failed.json`), { force: true }).catch(() => {});
        await rm(repo, { recursive: true, force: true });
      }
    }, 30_000);
  });
});
