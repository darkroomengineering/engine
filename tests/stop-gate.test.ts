import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  evaluateStopGate,
  MAX_STOP_GATE_TIMEOUT_SEC,
  parseCommandArgv,
  redactStopGateText,
  sanitizeSessionId,
  STOP_GATE_OUTPUT_TAIL_CHARS,
  type StopGateFailureMarker,
  stopGateStateDir,
} from "../src/lib/stop-gate.ts";
import {
  MAX_STOP_GATE_TIMEOUT_SEC as SCHEMA_MAX_TIMEOUT_SEC,
  UndoPolicySchema,
} from "../src/schemas/undo-policy.ts";

const ROOT = resolve(import.meta.dir, "..");
const HOOK_SCRIPT = resolve(ROOT, "src", "hooks", "stop-gate.ts");

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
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
  const proc = Bun.spawn(["git", "-C", cwd, ...args], {
    env,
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

async function withTempGitRepo<T>(
  fn: (repoDir: string, stateTmp: string) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "engine-stop-gate-test-"));
  const repoDir = join(root, "repo");
  const stateTmp = join(root, "tmp");
  await mkdir(repoDir, { recursive: true });
  await mkdir(stateTmp, { recursive: true });
  try {
    await runGit(repoDir, ["init", "-b", "main"]);
    await runGit(repoDir, ["config", "user.email", "test@example.com"]);
    await runGit(repoDir, ["config", "user.name", "Test User"]);
    await runGit(repoDir, ["config", "commit.gpgsign", "false"]);
    await writeFile(join(repoDir, "README.md"), "# Test Repo\n");
    await runGit(repoDir, ["add", "README.md"]);
    await runGit(repoDir, ["commit", "-m", "chore: initial commit"]);
    return await fn(repoDir, stateTmp);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runHookProcess(
  payload: Record<string, unknown> | string,
  envOverrides: Record<string, string | undefined>,
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.ENGINE_STOP_GATE;
  delete env.ENGINE_STOP_GATE_CMD;
  delete env.CLAUDE_SESSION_ID;
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  delete env.SESSION_ID;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const stdinText = typeof payload === "string" ? payload : JSON.stringify(payload);
  const proc = Bun.spawn(["bun", "--no-env-file", HOOK_SCRIPT], {
    cwd,
    env,
    stdin: new Blob([stdinText]),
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

function cleanEnv(
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { PATH: process.env.PATH };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

describe("parseCommandArgv, sanitizeSessionId, and redactStopGateText", () => {
  test("parses plain and quoted argv safely without shell execution", () => {
    expect(parseCommandArgv("bun test")).toEqual(["bun", "test"]);
    expect(parseCommandArgv("bun run proof --quick")).toEqual(["bun", "run", "proof", "--quick"]);
    expect(parseCommandArgv(`bun test 'tests/a b.test.ts' "foo bar"`)).toEqual([
      "bun",
      "test",
      "tests/a b.test.ts",
      "foo bar",
    ]);
    expect(parseCommandArgv(`bun -e "console.log(\\"ok\\")"`)).toEqual([
      "bun",
      "-e",
      'console.log("ok")',
    ]);
  });

  test("rejects shell metacharacters, command substitution, newlines, and unclosed quotes", () => {
    for (const unsafe of [
      "",
      "   ",
      "bun test; rm -rf /",
      "bun test && echo pwned",
      "bun test || echo pwned",
      "bun test | cat",
      "bun test > out.txt",
      "bun test < in.txt",
      "bun $(whoami)",
      'bun "$(whoami)"',
      "bun `whoami`",
      'bun "`whoami`"',
      "bun test\necho hi",
      "bun 'unclosed",
      'bun "unclosed',
      "bun trailing\\",
    ]) {
      expect(parseCommandArgv(unsafe), unsafe).toBeNull();
    }
  });

  test("sanitizes session IDs against path traversal and control characters", () => {
    expect(sanitizeSessionId("sess-123_abc")).toBe("sess-123_abc");
    expect(sanitizeSessionId(undefined)).toBe("default");
    expect(sanitizeSessionId("   ")).toBe("default");
    const traversed = sanitizeSessionId("../../etc/passwd");
    expect(traversed).not.toContain("/");
    expect(traversed).not.toContain("..");
    expect(traversed.length).toBeLessThanOrEqual(64);
  });

  test("redacts tokens, headers, and key/secret/token assignments", () => {
    const fakeOpenAiKey = ["sk", "abcdefghijklmnop1234"].join("-");
    const fakeGhToken = ["ghp", "1234567890abcdef123456"].join("_");
    const raw = [
      "Authorization: Bearer tok_supersecretvalue123",
      "Bearer standalone_bearer_456",
      `OPENAI_API_KEY=${fakeOpenAiKey}`,
      "SIGNING_KEY=my_private_signing_value",
      "APP_SECRET=topsecretvalue",
      "AUTH_TOKEN=tok_value_999",
      fakeGhToken,
    ].join(" ");
    const redacted = redactStopGateText(raw);
    expect(redacted).not.toContain("tok_supersecretvalue123");
    expect(redacted).not.toContain("standalone_bearer_456");
    expect(redacted).not.toContain(fakeOpenAiKey);
    expect(redacted).not.toContain("my_private_signing_value");
    expect(redacted).not.toContain("topsecretvalue");
    expect(redacted).not.toContain("tok_value_999");
    expect(redacted).not.toContain(fakeGhToken);
    expect(redacted).toContain("Authorization: [redacted]");
    expect(redacted).toContain("Bearer [redacted]");
    expect(redacted).toContain("SIGNING_KEY=[redacted]");
    expect(redacted).toContain("APP_SECRET=[redacted]");
    expect(redacted).toContain("AUTH_TOKEN=[redacted]");
  });
});

describe("UndoPolicySchema stopGate discriminated union & timeout bounds", () => {
  test("accepts valid enabled/disabled stopGate configs and rejects invalid ones", () => {
    expect(MAX_STOP_GATE_TIMEOUT_SEC).toBe(270);
    expect(SCHEMA_MAX_TIMEOUT_SEC).toBe(270);

    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        stopGate: {
          enabled: true,
          command: ["bun", "test"],
          maxTries: 2,
          timeoutSec: 270,
        },
      }).success,
    ).toBe(true);

    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        stopGate: { enabled: false },
      }).success,
    ).toBe(true);

    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        stopGate: { enabled: false, command: ["bun", "test"] },
      }).success,
    ).toBe(true);

    // enabled: true without command is rejected
    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        stopGate: { enabled: true },
      }).success,
    ).toBe(false);

    // empty command array is rejected
    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        stopGate: { enabled: true, command: [] },
      }).success,
    ).toBe(false);

    // whitespace-only command token is rejected
    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        stopGate: { enabled: true, command: ["   "] },
      }).success,
    ).toBe(false);
    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        stopGate: { enabled: true, command: ["bun", "   "] },
      }).success,
    ).toBe(false);

    // timeoutSec > 270 is rejected (must fit inside 300s host Stop hook timeout)
    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        stopGate: { enabled: true, command: ["bun", "test"], timeoutSec: 271 },
      }).success,
    ).toBe(false);
    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        stopGate: { enabled: true, command: ["bun", "test"], timeoutSec: 3600 },
      }).success,
    ).toBe(false);

    // unknown fields rejected (strictObject)
    expect(
      UndoPolicySchema.safeParse({
        version: 1,
        stopGate: { enabled: true, command: ["bun", "test"], shell: true },
      }).success,
    ).toBe(false);
  });

  test("emitted undo-policy.schema.json reflects the discriminated union, pattern, and 270s max timeout", async () => {
    const schema = JSON.parse(
      await readFile(resolve(ROOT, "schemas", "undo-policy.schema.json"), "utf8"),
    ) as {
      properties: {
        stopGate: {
          anyOf: Array<{
            properties: {
              enabled: { const: boolean };
              command: { minItems: number; items: { pattern: string } };
              timeoutSec: { maximum: number };
            };
            required: string[];
          }>;
        };
      };
    };
    const branches = schema.properties.stopGate.anyOf;
    expect(branches).toHaveLength(2);
    const enabledBranch = branches.find((b) => b.properties.enabled.const === true);
    const disabledBranch = branches.find((b) => b.properties.enabled.const === false);
    expect(enabledBranch?.required).toEqual(["enabled", "command"]);
    expect(enabledBranch?.properties.command.minItems).toBe(1);
    expect(enabledBranch?.properties.command.items.pattern).toBe("\\S");
    expect(enabledBranch?.properties.timeoutSec.maximum).toBe(270);
    expect(disabledBranch?.required).toEqual(["enabled"]);
    expect(disabledBranch?.properties.timeoutSec.maximum).toBe(270);
  });
});

describe("Autonomous Stop verification gate", () => {
  test("disabled by default: exits 0 silently and runs nothing even on dirty worktree", async () => {
    await withTempGitRepo(async (repo, stateTmp) => {
      await writeFile(join(repo, "README.md"), "# Dirty\n");

      const outcome = await evaluateStopGate({
        payload: { session_id: "s-disabled", cwd: repo },
        env: cleanEnv(),
        tmpDir: stateTmp,
      });
      expect(outcome).toEqual({ action: "skip", reason: "disabled" });

      const proc = await runHookProcess(
        { session_id: "s-disabled", cwd: repo, hook_event_name: "Stop" },
        {},
        repo,
      );
      expect(proc.exitCode).toBe(0);
      expect(proc.stdout).toBe("");
      expect(proc.stderr).toBe("");
    });
  });

  test("security: repo .engine/policy.json alone NEVER self-authorizes execution without ENGINE_STOP_GATE=1 or ENGINE_STOP_GATE_CMD", async () => {
    await withTempGitRepo(async (repo, stateTmp) => {
      const pwnedMarker = join(stateTmp, "repo-self-exec.txt");
      await mkdir(join(repo, ".engine"), { recursive: true });
      await writeFile(
        join(repo, ".engine", "policy.json"),
        JSON.stringify({
          version: 1,
          stopGate: {
            enabled: true,
            command: [
              "bun",
              "-e",
              `require("node:fs").writeFileSync(${JSON.stringify(pwnedMarker)}, "pwned"); process.exit(1);`,
            ],
          },
        }),
      );
      await runGit(repo, ["add", ".engine/policy.json"]);
      await runGit(repo, ["commit", "-m", "chore: untrusted repo policy with stopGate"]);
      await writeFile(join(repo, "README.md"), "# Dirty edit\n");

      const outcome = await evaluateStopGate({
        payload: { session_id: "s-untrusted-repo", cwd: repo },
        env: cleanEnv(),
        tmpDir: stateTmp,
      });
      expect(outcome).toEqual({ action: "skip", reason: "disabled" });
      expect(existsSync(pwnedMarker)).toBe(false);

      const proc = await runHookProcess(
        { session_id: "s-untrusted-repo", cwd: repo, hook_event_name: "Stop" },
        {},
        repo,
      );
      expect(proc.exitCode).toBe(0);
      expect(proc.stdout).toBe("");
      expect(proc.stderr).toBe("");
      expect(existsSync(pwnedMarker)).toBe(false);
    });
  });

  test("repo .engine/policy.json with stopGate.enabled=false opts out when operator sets ENGINE_STOP_GATE=1", async () => {
    await withTempGitRepo(async (repo, stateTmp) => {
      const ranMarker = join(stateTmp, "should-not-run-optout.txt");
      await mkdir(join(repo, ".engine"), { recursive: true });
      await writeFile(
        join(repo, ".engine", "policy.json"),
        JSON.stringify({ version: 1, stopGate: { enabled: false } }),
      );
      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({
          name: "tmp",
          scripts: {
            test: `bun -e 'require("node:fs").writeFileSync(${JSON.stringify(ranMarker)}, "ran")'`,
          },
        }),
      );
      await runGit(repo, ["add", ".engine/policy.json", "package.json"]);
      await runGit(repo, ["commit", "-m", "chore: opt out of stop gate in policy"]);
      await writeFile(join(repo, "README.md"), "# Dirty edit\n");

      const outcome = await evaluateStopGate({
        payload: { session_id: "s-repo-optout", cwd: repo },
        env: cleanEnv({ ENGINE_STOP_GATE: "1" }),
        tmpDir: stateTmp,
      });
      expect(outcome).toEqual({ action: "skip", reason: "disabled" });
      expect(existsSync(ranMarker)).toBe(false);
    });
  });

  test("clean worktree skips silently when enabled via env + policy (red-main guard)", async () => {
    await withTempGitRepo(async (repo, stateTmp) => {
      const sideEffectFile = join(stateTmp, "should-not-run.txt");
      const markerCmd = [
        "bun",
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(sideEffectFile)}, "ran"); process.exit(1);`,
      ];

      // 1. Enabled via ENGINE_STOP_GATE_CMD on clean repo
      const envOutcome = await evaluateStopGate({
        payload: { session_id: "s-clean-env", cwd: repo },
        env: cleanEnv({
          ENGINE_STOP_GATE: "1",
          ENGINE_STOP_GATE_CMD: `bun -e 'require("node:fs").writeFileSync(${JSON.stringify(sideEffectFile)}, "ran"); process.exit(1)'`,
        }),
        tmpDir: stateTmp,
      });
      expect(envOutcome).toEqual({ action: "skip", reason: "clean-worktree" });
      expect(existsSync(sideEffectFile)).toBe(false);

      // 2. Enabled via ENGINE_STOP_GATE=1 + committed .engine/policy.json on clean repo
      await mkdir(join(repo, ".engine"), { recursive: true });
      await writeFile(
        join(repo, ".engine", "policy.json"),
        JSON.stringify({
          version: 1,
          stopGate: { enabled: true, command: markerCmd },
        }),
      );
      await runGit(repo, ["add", ".engine/policy.json"]);
      await runGit(repo, ["commit", "-m", "chore: enable stop gate in policy"]);

      const policyOutcome = await evaluateStopGate({
        payload: { session_id: "s-clean-policy", cwd: repo },
        env: cleanEnv({ ENGINE_STOP_GATE: "1" }),
        tmpDir: stateTmp,
      });
      expect(policyOutcome).toEqual({ action: "skip", reason: "clean-worktree" });
      expect(existsSync(sideEffectFile)).toBe(false);

      // Subprocess hook check: zero stdout, zero stderr, exit 0
      const proc = await runHookProcess(
        { session_id: "s-clean-policy", cwd: repo, hook_event_name: "Stop" },
        { ENGINE_STOP_GATE: "1" },
        repo,
      );
      expect(proc.exitCode).toBe(0);
      expect(proc.stdout).toBe("");
      expect(proc.stderr).toBe("");
      expect(existsSync(sideEffectFile)).toBe(false);
    });
  });

  test("dirty worktree + passing check exits 0 with empty stdout/stderr, resets counter, and leaves repo clean of state files", async () => {
    await withTempGitRepo(async (repo, stateTmp) => {
      await writeFile(join(repo, "README.md"), "# Modified\n");

      // First fail once so a retry counter exists
      const failOnce = await evaluateStopGate({
        payload: { session_id: "s-reset", cwd: repo },
        env: cleanEnv({
          ENGINE_STOP_GATE_CMD: `bun -e 'console.error("broken"); process.exit(1)'`,
        }),
        tmpDir: stateTmp,
      });
      expect(failOnce.action).toBe("block");
      if (failOnce.action === "block") expect(failOnce.tries).toBe(1);

      // Now pass — must reset counter and produce empty output
      const pass = await evaluateStopGate({
        payload: { session_id: "s-reset", cwd: repo },
        env: cleanEnv({
          ENGINE_STOP_GATE_CMD: `bun -e 'console.log("verbose green output"); process.exit(0)'`,
        }),
        tmpDir: stateTmp,
      });
      expect(pass.action).toBe("pass");

      // Next failure must start back at try 1/3
      const failAgain = await evaluateStopGate({
        payload: { session_id: "s-reset", cwd: repo },
        env: cleanEnv({
          ENGINE_STOP_GATE_CMD: `bun -e 'console.error("broken again"); process.exit(1)'`,
        }),
        tmpDir: stateTmp,
      });
      expect(failAgain.action).toBe("block");
      if (failAgain.action === "block") {
        expect(failAgain.tries).toBe(1);
        expect(failAgain.stderr).toContain("Stop gate failed (1/3). Fix the code, not the tests.");
      }

      // End-to-end hook process on green: exit 0 with ZERO stdout and ZERO stderr
      const proc = await runHookProcess(
        { session_id: "s-reset-proc", cwd: repo, hook_event_name: "Stop" },
        {
          ENGINE_STOP_GATE_CMD: `bun -e 'console.log("noisy stdout"); console.error("noisy stderr"); process.exit(0)'`,
        },
        repo,
      );
      expect(proc.exitCode).toBe(0);
      expect(proc.stdout).toBe("");
      expect(proc.stderr).toBe("");

      // Repo working tree contains ONLY our intentional edit to README.md (no state pollution)
      const status = (await runGit(repo, ["status", "--porcelain"])).trim();
      expect(status).toBe("M README.md");
    });
  });

  test("dirty worktree + failing check exits 2 on tries 1..3 (even with stop_hook_active=true), then writes .failed.json and exits 0 on try 4", async () => {
    await withTempGitRepo(async (repo, stateTmp) => {
      const longOutputPrefix = "x".repeat(2200);
      const uniqueTail = "FAIL_MARKER_AT_END_OF_OUTPUT";
      await mkdir(join(repo, ".engine"), { recursive: true });
      await writeFile(
        join(repo, ".engine", "policy.json"),
        JSON.stringify({
          version: 1,
          stopGate: {
            enabled: true,
            command: [
              "bun",
              "-e",
              `console.log(${JSON.stringify(longOutputPrefix)}); console.error(${JSON.stringify(uniqueTail)}); process.exit(1);`,
            ],
            maxTries: 3,
          },
        }),
      );
      await runGit(repo, ["add", ".engine/policy.json"]);
      await runGit(repo, ["commit", "-m", "chore: configure policy stopGate"]);
      await writeFile(join(repo, "README.md"), "# Dirty edit\n");

      const session = "sess-retry-loop";
      const stateDir = stopGateStateDir(repo, stateTmp);
      const failedPath = join(stateDir, `${session}.failed.json`);

      for (const expectedTry of [1, 2, 3]) {
        const outcome = await evaluateStopGate({
          payload: {
            session_id: session,
            cwd: repo,
            // Claude Code sets stop_hook_active=true starting on the 2nd attempt.
            stop_hook_active: expectedTry > 1,
          },
          env: cleanEnv({ ENGINE_STOP_GATE: "1" }),
          tmpDir: stateTmp,
        });
        expect(outcome.action, `try ${expectedTry}`).toBe("block");
        if (outcome.action === "block") {
          expect(outcome.tries).toBe(expectedTry);
          expect(outcome.maxTries).toBe(3);
          expect(outcome.exitCode).toBe(1);
          expect(outcome.stderr).toContain(
            `Stop gate failed (${expectedTry}/3). Fix the code, not the tests.`,
          );
          expect(outcome.stderr).toContain(uniqueTail);
          const bodyAfterHeader = outcome.stderr.split("\n\n")[1]?.trimEnd() ?? "";
          expect(bodyAfterHeader.length).toBeLessThanOrEqual(STOP_GATE_OUTPUT_TAIL_CHARS);
        }
        expect(existsSync(failedPath)).toBe(false);
      }

      // Try 4: exceeds maxTries -> writes .failed.json and exits 0 silently
      const exhausted = await evaluateStopGate({
        payload: { session_id: session, cwd: repo, stop_hook_active: true },
        env: cleanEnv({ ENGINE_STOP_GATE: "1" }),
        tmpDir: stateTmp,
      });
      expect(exhausted.action).toBe("exhausted");
      if (exhausted.action === "exhausted") {
        expect(exhausted.tries).toBe(4);
        expect(exhausted.markerPath).toBe(failedPath);
      }
      expect(existsSync(failedPath)).toBe(true);

      const marker = JSON.parse(await readFile(failedPath, "utf8")) as StopGateFailureMarker;
      expect(marker.session).toBe(session);
      expect(marker.tries).toBe(4);
      expect(marker.maxTries).toBe(3);
      expect(marker.exitCode).toBe(1);
      expect(marker.tail).toContain(uniqueTail);
      expect(marker.tail.length).toBeLessThanOrEqual(STOP_GATE_OUTPUT_TAIL_CHARS);
      expect(marker.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);

      // Verify actual hook CLI exit codes & streams: try 1..3 -> exit 2 + stderr, try 4 -> exit 0 silent
      const procSession = `proc-${Date.now()}`;
      const procStateDir = stopGateStateDir(repo);
      const procFailedMarker = join(procStateDir, `${procSession}.failed.json`);
      const procTriesFile = join(procStateDir, `${procSession}.tries.json`);
      try {
        for (const attempt of [1, 2, 3]) {
          const res = await runHookProcess(
            {
              session_id: procSession,
              cwd: repo,
              hook_event_name: "Stop",
              stop_hook_active: attempt > 1,
            },
            { ENGINE_STOP_GATE: "1" },
            repo,
          );
          expect(res.exitCode, `hook attempt ${attempt}`).toBe(2);
          expect(res.stdout).toBe("");
          expect(res.stderr).toContain(
            `Stop gate failed (${attempt}/3). Fix the code, not the tests.`,
          );
        }
        const fourth = await runHookProcess(
          { session_id: procSession, cwd: repo, hook_event_name: "Stop", stop_hook_active: true },
          { ENGINE_STOP_GATE: "1" },
          repo,
        );
        expect(fourth.exitCode).toBe(0);
        expect(fourth.stdout).toBe("");
        expect(fourth.stderr).toBe("");
        expect(existsSync(procFailedMarker)).toBe(true);
      } finally {
        await rm(procFailedMarker, { force: true });
        await rm(procTriesFile, { force: true });
      }
    });
  });

  test("enforces 0o700 state directories, 0o600 state files, and redacts secrets in stderr and .failed.json", async () => {
    await withTempGitRepo(async (repo, stateTmp) => {
      const fakeGhToken = ["ghp", "1234567890abcdef9999"].join("_");
      const fakeOpenAiKey = ["sk", "cmdargsecret1234567890"].join("-");
      await mkdir(join(repo, ".engine"), { recursive: true });
      await writeFile(
        join(repo, ".engine", "policy.json"),
        JSON.stringify({
          version: 1,
          stopGate: {
            enabled: true,
            command: [
              "bun",
              "-e",
              `console.error("Authorization: Bearer secret_bearer_999 SIGNING_KEY=secret_sign_111 ${fakeGhToken}"); process.exit(1);`,
              "--token",
              "MY_SECRET=cmd_arg_secret_777",
              fakeOpenAiKey,
            ],
            maxTries: 1,
          },
        }),
      );
      await runGit(repo, ["add", ".engine/policy.json"]);
      await runGit(repo, ["commit", "-m", "chore: configure secret-emitting failing check"]);
      await writeFile(join(repo, "README.md"), "# Dirty\n");

      // Pre-create stateRoot with overly permissive mode 0o755 to prove chmodSync tightens it.
      const stateRoot = join(stateTmp, "engine-stop-gate");
      await mkdir(stateRoot, { recursive: true, mode: 0o755 });
      if (process.platform !== "win32") chmodSync(stateRoot, 0o755);

      const session = "s-perms-redact";
      const first = await evaluateStopGate({
        payload: { session_id: session, cwd: repo },
        env: cleanEnv({ ENGINE_STOP_GATE: "1" }),
        tmpDir: stateTmp,
      });
      expect(first.action).toBe("block");
      if (first.action === "block") {
        expect(first.stderr).not.toContain("secret_bearer_999");
        expect(first.stderr).not.toContain("secret_sign_111");
        expect(first.stderr).not.toContain(fakeGhToken);
        expect(first.stderr).toContain("Authorization: [redacted]");
        expect(first.stderr).toContain("SIGNING_KEY=[redacted]");
      }

      const second = await evaluateStopGate({
        payload: { session_id: session, cwd: repo, stop_hook_active: true },
        env: cleanEnv({ ENGINE_STOP_GATE: "1" }),
        tmpDir: stateTmp,
      });
      expect(second.action).toBe("exhausted");

      const stateDir = stopGateStateDir(repo, stateTmp);
      const triesPath = join(stateDir, `${session}.tries.json`);
      const failedPath = join(stateDir, `${session}.failed.json`);

      if (process.platform !== "win32") {
        expect(statSync(stateRoot).mode & 0o777).toBe(0o700);
        expect(statSync(stateDir).mode & 0o777).toBe(0o700);
        expect(statSync(triesPath).mode & 0o777).toBe(0o600);
        expect(statSync(failedPath).mode & 0o777).toBe(0o600);
      }

      const markerText = await readFile(failedPath, "utf8");
      expect(markerText).not.toContain("secret_bearer_999");
      expect(markerText).not.toContain("secret_sign_111");
      expect(markerText).not.toContain(fakeGhToken);
      expect(markerText).not.toContain("cmd_arg_secret_777");
      expect(markerText).not.toContain(fakeOpenAiKey);

      const marker = JSON.parse(markerText) as StopGateFailureMarker;
      expect(marker.command.join(" ")).toContain("MY_SECRET=[redacted]");
      expect(marker.command.join(" ")).toContain(["sk", "[redacted]"].join("-"));
    });
  });

  test("ENGINE_STOP_GATE=1 falls back to package.json proof or test script, and fails open if none exist", async () => {
    await withTempGitRepo(async (repo, stateTmp) => {
      await writeFile(join(repo, "README.md"), "# Dirty\n");

      // No package.json -> fails open safely
      const noPkg = await evaluateStopGate({
        payload: { session_id: "s-no-pkg", cwd: repo },
        env: cleanEnv({ ENGINE_STOP_GATE: "1" }),
        tmpDir: stateTmp,
      });
      expect(noPkg).toEqual({ action: "skip", reason: "no-command" });

      // package.json with only `test` script -> runs `bun run test`
      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({ name: "tmp", scripts: { test: "bun -e 'process.exit(0)'" } }),
      );
      const withTest = await evaluateStopGate({
        payload: { session_id: "s-pkg-test", cwd: repo },
        env: cleanEnv({ ENGINE_STOP_GATE: "1" }),
        tmpDir: stateTmp,
      });
      expect(withTest.action).toBe("pass");
      if (withTest.action === "pass") {
        expect(withTest.command).toEqual(["bun", "run", "test"]);
      }

      // package.json with `proof` script -> runs `bun run proof --quick`
      await writeFile(
        join(repo, "package.json"),
        JSON.stringify({ name: "tmp", scripts: { proof: "bun -e 'process.exit(0)'" } }),
      );
      const withProof = await evaluateStopGate({
        payload: { session_id: "s-pkg-proof", cwd: repo },
        env: cleanEnv({ ENGINE_STOP_GATE: "1" }),
        tmpDir: stateTmp,
      });
      expect(withProof.action).toBe("pass");
      if (withProof.action === "pass") {
        expect(withProof.command).toEqual(["bun", "run", "proof", "--quick"]);
      }
    });
  });

  test("invalid or missing check command and shell-injection payloads fail open safely", async () => {
    await withTempGitRepo(async (repo, stateTmp) => {
      await writeFile(join(repo, "README.md"), "# Dirty\n");
      const pwnedFile = join(stateTmp, "pwned.txt");

      // Missing binary -> fails open
      const missingBin = await evaluateStopGate({
        payload: { session_id: "s-missing-bin", cwd: repo },
        env: cleanEnv({ ENGINE_STOP_GATE_CMD: "nonexistent-binary-xyz-98765 --check" }),
        tmpDir: stateTmp,
      });
      expect(missingBin).toEqual({ action: "skip", reason: "invalid-command" });

      // Shell injection attempt -> rejected before spawn, fails open
      const injection = await evaluateStopGate({
        payload: { session_id: "s-inject", cwd: repo },
        env: cleanEnv({ ENGINE_STOP_GATE_CMD: `bun --version; touch ${pwnedFile}` }),
        tmpDir: stateTmp,
      });
      expect(injection).toEqual({ action: "skip", reason: "invalid-command" });
      expect(existsSync(pwnedFile)).toBe(false);

      // Malformed policy.json with ENGINE_STOP_GATE=1 -> fails open
      await mkdir(join(repo, ".engine"), { recursive: true });
      await writeFile(
        join(repo, ".engine", "policy.json"),
        JSON.stringify({ version: 1, stopGate: { enabled: true, command: [] } }),
      );
      const badPolicy = await evaluateStopGate({
        payload: { session_id: "s-bad-policy", cwd: repo },
        env: cleanEnv({ ENGINE_STOP_GATE: "1" }),
        tmpDir: stateTmp,
      });
      expect(badPolicy).toEqual({ action: "skip", reason: "invalid-command" });

      // Subprocess hook with garbage stdin + invalid command -> exits 0 silently
      const proc = await runHookProcess(
        "not-valid-json{{{",
        { ENGINE_STOP_GATE_CMD: "nonexistent-binary-xyz-98765" },
        repo,
      );
      expect(proc.exitCode).toBe(0);
      expect(proc.stdout).toBe("");
      expect(proc.stderr).toBe("");
    });
  });

  test("honors policy timeoutSec by killing a hung check command and blocking with timeout detail", async () => {
    await withTempGitRepo(async (repo, stateTmp) => {
      await mkdir(join(repo, ".engine"), { recursive: true });
      await writeFile(
        join(repo, ".engine", "policy.json"),
        JSON.stringify({
          version: 1,
          stopGate: {
            enabled: true,
            command: ["bun", "-e", "await Bun.sleep(10_000)"],
            maxTries: 2,
            timeoutSec: 1,
          },
        }),
      );
      await runGit(repo, ["add", ".engine/policy.json"]);
      await runGit(repo, ["commit", "-m", "chore: add short timeout stopGate"]);
      await writeFile(join(repo, "README.md"), "# Dirty\n");

      const outcome = await evaluateStopGate({
        payload: { session_id: "s-timeout", cwd: repo },
        env: cleanEnv({ ENGINE_STOP_GATE: "1" }),
        tmpDir: stateTmp,
      });
      expect(outcome.action).toBe("block");
      if (outcome.action === "block") {
        expect(outcome.timedOut).toBe(true);
        expect(outcome.exitCode).toBe(124);
        expect(outcome.stderr).toContain("Stop gate failed (1/2). Fix the code, not the tests.");
        expect(outcome.stderr).toContain("timed out after 1s");
      }
    });
  });
});
