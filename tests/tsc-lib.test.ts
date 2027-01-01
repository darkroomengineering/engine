import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sha256 } from "../src/lib/platform.ts";
import {
  findLocalTsc,
  runCoalescedTsc,
  runTsc,
  scrubProjectSubprocessEnv,
} from "../src/lib/tsc.ts";
import { spawnCapture } from "./support/proc.ts";

/** A throwaway project with one deliberately broken file. */
function brokenProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "cc-tsclib-"));
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["*.ts"] }),
  );
  writeFileSync(join(dir, "a.ts"), 'export const x: number = "nope";\n');
  return dir;
}

describe("runTsc", () => {
  test("reports type errors and exits non-zero", async () => {
    const dir = brokenProject();
    try {
      const r = await runTsc({ cwd: dir });
      expect(r.exitCode).not.toBe(0);
      expect(r.combined).toContain("TS2322");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 130_000);

  // Regression: `--pretty` colourises even when piped, splitting the header as
  // `error<ESC>[0m<ESC>[90m TS2322`. The cache-retry matcher expects
  // `error TS####`, so without stripping ANSI it can never fire on the
  // pre-commit path — an unusable cache would block the commit instead of
  // falling back to a cold run.
  test("pretty output still carries a matchable diagnostic once ANSI is stripped", async () => {
    const dir = brokenProject();
    try {
      const r = await runTsc({ cwd: dir, pretty: true });
      expect(r.exitCode).not.toBe(0);
      // Raw pretty output does NOT contain the adjacent form the matcher wants.
      expect(/error TS\d+/.test(r.combined)).toBe(false);
      // Stripped, it does — this is what the retry check operates on.
      const stripped = Bun.stripANSI(r.combined);
      expect(/error TS\d+/.test(stripped)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 130_000);

  test("incremental:false still reports the same errors", async () => {
    const dir = brokenProject();
    try {
      const r = await runTsc({ cwd: dir, incremental: false });
      expect(r.exitCode).not.toBe(0);
      expect(r.combined).toContain("TS2322");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 130_000);

  // The project's own compiler is project-controlled code: it must not see the
  // hook payload (tool input, session ids, cc-settings paths) in its environment.
  test("the project's compiler receives no hook payload variables", async () => {
    const dir = brokenProject();
    const observed = join(dir, "observed.json");
    const payload = ["TOOL_INPUT", "SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CC_SETTINGS_SOURCE"];
    const saved = Object.fromEntries(payload.map((n) => [n, process.env[n]]));
    try {
      mkdirSync(join(dir, "node_modules", "typescript", "bin"), { recursive: true });
      writeFileSync(
        join(dir, "node_modules", "typescript", "bin", "tsc"),
        `await Bun.write(process.env.OBSERVED_PATH, JSON.stringify(process.env));\nprocess.exit(1);\n`,
      );
      for (const n of payload) process.env[n] = "secret";
      process.env.OBSERVED_PATH = observed;
      await runTsc({ cwd: dir, incremental: false });
      const env = JSON.parse(readFileSync(observed, "utf8")) as Record<string, string>;
      for (const n of payload) expect(env[n], n).toBeUndefined();
      expect(env.OBSERVED_PATH).toBe(observed);
      // Windows reports the variable as `Path`.
      const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
      expect(pathKey && typeof env[pathKey]).toBe("string");
    } finally {
      for (const n of payload) {
        if (saved[n] === undefined) delete process.env[n];
        else process.env[n] = saved[n];
      }
      delete process.env.OBSERVED_PATH;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 130_000);

  // The cache must never turn a broken project into a silent pass: run twice
  // against the same cwd and assert the warm run still reports the error.
  test("warm cache does not produce a false clean", async () => {
    const dir = brokenProject();
    try {
      const cold = await runTsc({ cwd: dir });
      const warm = await runTsc({ cwd: dir });
      expect(cold.combined).toContain("TS2322");
      expect(warm.combined).toContain("TS2322");
      expect(warm.exitCode).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 130_000);
});

describe("findLocalTsc (monorepo hoisting)", () => {
  test("nested monorepo subpackage discovers hoisted parent node_modules/typescript/bin/tsc", () => {
    const root = mkdtempSync(join(tmpdir(), "cc-tsc-mono-"));
    try {
      mkdirSync(join(root, ".git"), { recursive: true });
      const hoisted = join(root, "node_modules", "typescript", "bin", "tsc");
      mkdirSync(join(root, "node_modules", "typescript", "bin"), { recursive: true });
      writeFileSync(hoisted, "#!/usr/bin/env bun\n");
      const subpkg = join(root, "packages", "web");
      mkdirSync(subpkg, { recursive: true });

      expect(findLocalTsc(subpkg)).toBe(resolve(hoisted));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("subpackage local tsc takes precedence over hoisted root tsc", () => {
    const root = mkdtempSync(join(tmpdir(), "cc-tsc-mono-local-"));
    try {
      mkdirSync(join(root, ".git"), { recursive: true });
      const hoisted = join(root, "node_modules", "typescript", "bin", "tsc");
      mkdirSync(join(root, "node_modules", "typescript", "bin"), { recursive: true });
      writeFileSync(hoisted, "#!/usr/bin/env bun\n");
      const subpkg = join(root, "packages", "web");
      const subTsc = join(subpkg, "node_modules", "typescript", "bin", "tsc");
      mkdirSync(join(subpkg, "node_modules", "typescript", "bin"), { recursive: true });
      writeFileSync(subTsc, "#!/usr/bin/env bun\n");

      expect(findLocalTsc(subpkg)).toBe(resolve(subTsc));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("stops walking up at the .git repository boundary", () => {
    const outer = mkdtempSync(join(tmpdir(), "cc-tsc-boundary-"));
    try {
      const outerTsc = join(outer, "node_modules", "typescript", "bin", "tsc");
      mkdirSync(join(outer, "node_modules", "typescript", "bin"), { recursive: true });
      writeFileSync(outerTsc, "#!/usr/bin/env bun\n");
      const repo = join(outer, "repo");
      mkdirSync(join(repo, ".git"), { recursive: true });
      const subpkg = join(repo, "packages", "api");
      mkdirSync(subpkg, { recursive: true });

      // Must NOT resolve to outerTsc outside the repo's .git boundary.
      expect(findLocalTsc(subpkg)).not.toBe(resolve(outerTsc));
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  test("runTsc from a nested subpackage invokes the hoisted parent tsc binary", async () => {
    const root = mkdtempSync(join(tmpdir(), "cc-tsc-mono-run-"));
    try {
      mkdirSync(join(root, ".git"), { recursive: true });
      const hoisted = join(root, "node_modules", "typescript", "bin", "tsc");
      mkdirSync(join(root, "node_modules", "typescript", "bin"), { recursive: true });
      writeFileSync(hoisted, 'console.log("HOISTED_TSC_OK");\nprocess.exit(0);\n');
      const subpkg = join(root, "packages", "app");
      mkdirSync(subpkg, { recursive: true });

      const r = await runTsc({ cwd: subpkg, incremental: false });
      expect(r.exitCode).toBe(0);
      expect(r.combined).toContain("HOISTED_TSC_OK");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("runCoalescedTsc", () => {
  test("concurrent callers coalesce into a single owner with one follow-up pass", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "cc-tsc-coalesce-"));
    const prevHome = process.env.CC_SETTINGS_HOME;
    process.env.CC_SETTINGS_HOME = sandbox;
    try {
      let active = 0;
      let maxActive = 0;
      let invocations = 0;
      const runner = async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        invocations++;
        await Bun.sleep(60);
        active--;
        return { combined: "src/b.ts(1,1): error TS2322\n", exitCode: 1 };
      };

      const cwd = join(sandbox, "project");
      mkdirSync(cwd, { recursive: true });

      const p1 = runCoalescedTsc({ cwd, filePath: join(cwd, "src/a.ts"), runner });
      await Bun.sleep(10);
      const [r1, r2, r3, r4] = await Promise.all([
        p1,
        runCoalescedTsc({ cwd, filePath: join(cwd, "src/b.ts"), runner }),
        runCoalescedTsc({ cwd, filePath: join(cwd, "src/c.ts"), runner }),
        runCoalescedTsc({ cwd, filePath: join(cwd, "src/d.ts"), runner }),
      ]);

      expect(maxActive).toBe(1);
      expect(r1.ran).toBe(true);
      expect(r1.passes).toBe(2);
      expect(invocations).toBe(2);
      expect(r1.filePaths.sort()).toEqual([
        join(cwd, "src/a.ts"),
        join(cwd, "src/b.ts"),
        join(cwd, "src/c.ts"),
        join(cwd, "src/d.ts"),
      ]);
      for (const waiter of [r2, r3, r4]) {
        expect(waiter.ran).toBe(false);
        expect(waiter.passes).toBe(0);
      }
    } finally {
      if (prevHome === undefined) delete process.env.CC_SETTINGS_HOME;
      else process.env.CC_SETTINGS_HOME = prevHome;
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("reclaims a stale dead-PID lock immediately", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "cc-tsc-stale-pid-"));
    const prevHome = process.env.CC_SETTINGS_HOME;
    process.env.CC_SETTINGS_HOME = sandbox;
    try {
      const cwd = join(sandbox, "project");
      mkdirSync(cwd, { recursive: true });
      const cacheDir = join(sandbox, "tmp", "tsc-cache");
      mkdirSync(cacheDir, { recursive: true });
      const key = sha256(resolve(cwd)).slice(0, 16);
      writeFileSync(
        join(cacheDir, `${key}.lock`),
        JSON.stringify({ pid: 999_999_999, startedAt: Date.now(), token: "dead-owner" }),
      );

      let calls = 0;
      const outcome = await runCoalescedTsc({
        cwd,
        filePath: join(cwd, "a.ts"),
        runner: async () => {
          calls++;
          return { combined: "", exitCode: 0 };
        },
      });
      expect(outcome.ran).toBe(true);
      expect(outcome.passes).toBe(1);
      expect(calls).toBe(1);
    } finally {
      if (prevHome === undefined) delete process.env.CC_SETTINGS_HOME;
      else process.env.CC_SETTINGS_HOME = prevHome;
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("reclaims a TTL-expired lock even when the recorded PID is alive", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "cc-tsc-stale-ttl-"));
    const prevHome = process.env.CC_SETTINGS_HOME;
    process.env.CC_SETTINGS_HOME = sandbox;
    try {
      const cwd = join(sandbox, "project");
      mkdirSync(cwd, { recursive: true });
      const cacheDir = join(sandbox, "tmp", "tsc-cache");
      mkdirSync(cacheDir, { recursive: true });
      const key = sha256(resolve(cwd)).slice(0, 16);
      writeFileSync(
        join(cacheDir, `${key}.lock`),
        JSON.stringify({ pid: process.pid, startedAt: Date.now() - 10_000, token: "hung-owner" }),
      );

      const outcome = await runCoalescedTsc({
        cwd,
        filePath: join(cwd, "a.ts"),
        lockTtlMs: 500,
        runner: async () => ({ combined: "", exitCode: 0 }),
      });
      expect(outcome.ran).toBe(true);
      expect(outcome.passes).toBe(1);
    } finally {
      if (prevHome === undefined) delete process.env.CC_SETTINGS_HOME;
      else process.env.CC_SETTINGS_HOME = prevHome;
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("caps follow-up passes at maxPasses under continuous contention", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "cc-tsc-cap-"));
    const prevHome = process.env.CC_SETTINGS_HOME;
    process.env.CC_SETTINGS_HOME = sandbox;
    try {
      const cwd = join(sandbox, "project");
      mkdirSync(cwd, { recursive: true });
      const key = sha256(resolve(cwd)).slice(0, 16);
      const pendingPath = join(sandbox, "tmp", "tsc-cache", `${key}.pending`);

      let calls = 0;
      const outcome = await runCoalescedTsc({
        cwd,
        filePath: join(cwd, "a.ts"),
        maxPasses: 2,
        runner: async () => {
          calls++;
          // Simulate another edit arriving during every pass.
          writeFileSync(pendingPath, `${join(cwd, `f${calls}.ts`)}\n`);
          return { combined: "", exitCode: 0 };
        },
      });
      expect(outcome.ran).toBe(true);
      expect(outcome.passes).toBe(2);
      expect(calls).toBe(2);
    } finally {
      if (prevHome === undefined) delete process.env.CC_SETTINGS_HOME;
      else process.env.CC_SETTINGS_HOME = prevHome;
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test("concurrent post-edit-tsc.ts processes serialize without tearing and surface errors", async () => {
    const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "cc-post-edit-burst-")));
    const project = join(sandbox, "proj");
    const home = join(sandbox, "home");
    const script = resolve(import.meta.dir, "..", "src", "scripts", "post-edit-tsc.ts");
    try {
      mkdirSync(project, { recursive: true });
      mkdirSync(home, { recursive: true });
      writeFileSync(
        join(project, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ["*.ts"] }),
      );
      writeFileSync(join(project, "ok1.ts"), "export const a = 1;\n");
      writeFileSync(join(project, "ok2.ts"), "export const b = 2;\n");
      writeFileSync(join(project, "bad.ts"), 'export const x: number = "nope";\n');

      const files = ["ok1.ts", "ok2.ts", "bad.ts", "ok1.ts"].map((f) => join(project, f));
      const results = await Promise.all(
        files.map((file_path) =>
          spawnCapture(["bun", script], {
            cwd: project,
            env: { CC_SETTINGS_HOME: home, HOME: home, USERPROFILE: home },
            stdin: JSON.stringify({ tool_input: { file_path } }),
          }),
        ),
      );
      for (const r of results) expect(r.exit).toBe(0);
      const outputs = results.map((r) => r.stdout).filter((s) => s.trim().length > 0);
      expect(outputs.length).toBeGreaterThanOrEqual(1);
      expect(outputs.some((s) => s.includes("TS2322") && s.includes("bad.ts"))).toBe(true);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  }, 130_000);
});

describe("scrubProjectSubprocessEnv", () => {
  test("drops the hook payload variables a project subprocess must not see", () => {
    const names = [
      "TOOL_INPUT",
      "TOOL_INPUT_command",
      "PROMPT",
      "SESSION_ID",
      "OTHER_SESSION_ID",
      "TRANSCRIPT_PATH",
      "CLAUDE_TRANSCRIPT_PATH",
      "HOOK_INPUT",
      "HOOK_EVENT_NAME",
      "CLAUDE_HOOK_EVENT",
      "PLUGIN_ROOT",
      "PLUGIN_DATA",
      "CC_SETTINGS_HOME",
      "CC_SETTINGS_SOURCE",
    ];
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
    try {
      for (const n of names) process.env[n] = "secret";
      process.env.SAFE_PROOF_ENV = "ordinary-value";
      const env = scrubProjectSubprocessEnv();
      for (const n of names) expect(env[n], n).toBeUndefined();
      expect(env.SAFE_PROOF_ENV).toBe("ordinary-value");
    } finally {
      for (const n of names) {
        if (saved[n] === undefined) delete process.env[n];
        else process.env[n] = saved[n];
      }
      delete process.env.SAFE_PROOF_ENV;
    }
  });
});
