// Proof-of-work gate tests — pure detection/formatting, plus runGate exercised
// against disposable fixture projects (never this repo's own `bun run test`,
// which would recurse into this suite).

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allGreen,
  detectDeslop,
  detectGates,
  detectReactDoctor,
  extractFailurePackets,
  formatReport,
  resolveGitCommitSha,
  runGate,
  runReproGate,
  sumDeslopFindings,
  tailOutput,
} from "../src/lib/proof-of-work.ts";
import { getRun } from "../src/lib/run-ledger.ts";
import { parseProofArgs } from "../src/scripts/proof.ts";

describe("proof-of-work lib", () => {
  test("detectGates: picks runnable gates, cheapest-first", () => {
    expect(detectGates({ typecheck: "tsc", test: "bun test", lint: "biome check ." })).toEqual([
      "typecheck",
      "test",
      "lint",
    ]);
    expect(detectGates({ test: "bun test" })).toEqual(["test"]);
    expect(detectGates({ build: "x", format: "y" })).toEqual([]);
  });

  test("allGreen: green unless a gate failed (skips ok)", () => {
    expect(
      allGreen([
        { gate: "typecheck", status: "pass" },
        { gate: "lint", status: "skip" },
      ]),
    ).toBe(true);
    expect(allGreen([{ gate: "test", status: "fail" }])).toBe(false);
    expect(allGreen([])).toBe(true);
  });

  test("formatReport: verdict reflects pass/fail", () => {
    expect(formatReport([{ gate: "typecheck", status: "pass" }])).toContain("review-ready ✓");
    expect(formatReport([{ gate: "test", status: "fail" }])).toContain("NOT review-ready");
  });

  test("probe names determine whether failures block", () => {
    const failedTest = { gate: "test", status: "fail", advisory: true } as const;
    const failedProbe = { gate: "deslop", status: "fail" } as const;
    expect(allGreen([failedTest])).toBe(false);
    expect(allGreen([failedProbe])).toBe(true);
    expect(formatReport([failedTest, failedProbe])).toContain("✗ test\n  ℹ deslop (advisory)");
  });

  test("detectReactDoctor: true only when react-doctor is a dependency", () => {
    expect(detectReactDoctor({ "react-doctor": "0.2.16", react: "19" })).toBe(true);
    expect(detectReactDoctor({ react: "19", "react-dom": "19" })).toBe(false);
    expect(detectReactDoctor({})).toBe(false);
  });

  test("allGreen: advisory probes never flip the verdict", () => {
    expect(
      allGreen([
        { gate: "typecheck", status: "pass" },
        { gate: "react-doctor", status: "skip" },
      ]),
    ).toBe(true);
    // even a non-pass advisory status is non-blocking
    expect(allGreen([{ gate: "react-doctor", status: "fail" }])).toBe(true);
  });

  test("formatReport: advisory entries render with ℹ and an (advisory) tag", () => {
    const report = formatReport([
      { gate: "typecheck", status: "pass" },
      { gate: "react-doctor", status: "pass", detail: "score 87/100" },
    ]);
    expect(report).toContain("ℹ react-doctor — score 87/100 (advisory)");
    expect(report).toContain("review-ready ✓");
  });

  test("detectDeslop: true only when deslop-cli is a dependency", () => {
    expect(detectDeslop({ "deslop-cli": "0.0.14", typescript: "6" })).toBe(true);
    // deslop-js (the lib) is not the bin package — only deslop-cli counts
    expect(detectDeslop({ "deslop-js": "0.0.14" })).toBe(false);
    expect(detectDeslop({})).toBe(false);
  });

  test("sumDeslopFindings: sums finding arrays, ignores scalar metadata", () => {
    const report = JSON.stringify({
      unusedFiles: [{ path: "a" }, { path: "b" }],
      unusedExports: [{ name: "x" }],
      circularDependencies: [],
      totalFiles: 120,
      analysisTimeMs: 42,
    });
    expect(sumDeslopFindings(report)).toBe(3);
    expect(sumDeslopFindings("{}")).toBe(0);
    expect(sumDeslopFindings("not json")).toBeNull();
  });

  test("deslop advisory: rendered with (advisory), never blocks the verdict", () => {
    const results = [
      { gate: "typecheck" as const, status: "pass" as const },
      { gate: "deslop" as const, status: "pass" as const, detail: "12 findings" },
    ];
    expect(allGreen(results)).toBe(true);
    expect(formatReport(results)).toContain("ℹ deslop — 12 findings (advisory)");
  });

  test("tailOutput: keeps only the last N non-empty lines, trimmed", () => {
    const text = Array.from({ length: 20 }, (_, i) => `line ${i}  `).join("\n");
    const tail = tailOutput(text, 3);
    expect(tail).toBe("line 17\nline 18\nline 19");
  });

  test("tailOutput: drops blank lines and handles short input unchanged", () => {
    expect(tailOutput("a\n\n\nb\n", 5)).toBe("a\nb");
    expect(tailOutput("", 5)).toBe("");
  });
});

// M20 regression: a failing gate must carry a `detail` tail of its actual
// stdout/stderr output, not a bare pass/fail — otherwise a red proof-of-work
// verdict gives zero clue what broke without a separate manual re-run.
describe("runGate (subprocess)", () => {
  async function makeFixture(scriptBody: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "cc-proof-gate-"));
    await writeFile(join(dir, "fail.js"), scriptBody);
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "fixture", scripts: { typecheck: "bun fail.js" } }),
    );
    return dir;
  }

  test("failing gate captures a tail of its stderr as detail", async () => {
    const dir = await makeFixture(
      `console.log("noise");\nconsole.error("boom: something broke");\nprocess.exit(1);\n`,
    );
    try {
      const result = await runGate("typecheck", dir);
      expect(result.status).toBe("fail");
      expect(result.detail).toContain("boom: something broke");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("passing gate has no detail", async () => {
    const dir = await makeFixture(`process.exit(0);\n`);
    try {
      const result = await runGate("typecheck", dir);
      expect(result.status).toBe("pass");
      expect(result.detail).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("collectFailurePacket attaches a redacted FailurePacket on red gate", async () => {
    const dir = await makeFixture(
      `console.error("fatal: Bearer supersecret_token_999");\nprocess.exit(2);\n`,
    );
    try {
      const result = await runGate("typecheck", dir, {
        collectFailurePacket: true,
        attempt: 1,
        maxAttempts: 2,
      });
      expect(result.status).toBe("fail");
      expect(result.exitCode).toBe(2);
      expect(result.failurePacket).toBeDefined();
      expect(result.failurePacket?.source).toBe("proof-of-work");
      expect(result.failurePacket?.checkName).toBe("typecheck");
      expect(result.failurePacket?.output).toContain("Bearer [redacted]");
      expect(result.failurePacket?.output).not.toContain("supersecret_token_999");
      expect(extractFailurePackets([result])).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("proof.ts CLI preserves default output and supports --json + --state bounded retries", async () => {
    const dir = await makeFixture(`console.error("type error TS2322");\nprocess.exit(1);\n`);
    const proofScript = join(import.meta.dir, "..", "src", "scripts", "proof.ts");
    const statePath = join(dir, "proof-state.json");
    try {
      expect(parseProofArgs([])).toEqual({
        json: false,
        failurePacket: false,
        maxAttempts: 2,
      });
      expect(parseProofArgs(["--json", "--max-attempts", "3"])).toEqual({
        json: true,
        failurePacket: true,
        maxAttempts: 3,
      });

      const defaultRun = Bun.spawnSync([process.execPath, proofScript], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(defaultRun.exitCode).toBe(1);
      expect(defaultRun.stdout.toString()).toContain("NOT review-ready ✗");

      const jsonRun1 = Bun.spawnSync(
        [process.execPath, proofScript, "--json", "--state", statePath],
        { cwd: dir, stdout: "pipe", stderr: "pipe" },
      );
      expect(jsonRun1.exitCode).toBe(1);
      const body1 = JSON.parse(jsonRun1.stdout.toString()) as {
        reviewReady: boolean;
        failurePackets: Array<{ signature: string; attempt: number }>;
        loopState: { status: string };
      };
      expect(body1.reviewReady).toBe(false);
      expect(body1.failurePackets).toHaveLength(1);
      expect(body1.loopState.status).toBe("continue");

      const jsonRun2 = Bun.spawnSync(
        [process.execPath, proofScript, "--json", "--state", statePath],
        { cwd: dir, stdout: "pipe", stderr: "pipe" },
      );
      expect(jsonRun2.exitCode).toBe(1);
      const body2 = JSON.parse(jsonRun2.stdout.toString()) as {
        loopState: { status: string; escalation: { reason: string } };
      };
      expect(body2.loopState.status).toBe("escalate");
      expect(body2.loopState.escalation.reason).toBe("max_attempts_and_repeated_premise");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("red-before-green reproducer gate (--repro + --base)", () => {
  const proofScript = join(import.meta.dir, "..", "src", "scripts", "proof.ts");

  function gitEnv(): Record<string, string | undefined> {
    return {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };
  }

  function gitSync(cwd: string, args: string[]): string {
    const proc = Bun.spawnSync(["git", "-C", cwd, "-c", "commit.gpgsign=false", ...args], {
      env: gitEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString()}`);
    }
    return proc.stdout.toString().trim();
  }

  function worktreeCount(cwd: string): number {
    const out = gitSync(cwd, ["worktree", "list", "--porcelain"]);
    return out.split("\n").filter((line) => line.startsWith("worktree ")).length;
  }

  async function makeGitRepoFixture(): Promise<{
    dir: string;
    baseSha: string;
    headSha: string;
  }> {
    const dir = await mkdtemp(join(tmpdir(), "cc-proof-repro-"));
    gitSync(dir, ["init", "-q"]);
    await writeFile(join(dir, "math.js"), "export function add(a, b) { return a - b; }\n");
    await writeFile(
      join(dir, "repro.js"),
      [
        'import { add } from "./math.js";',
        "if (add(2, 3) !== 5) {",
        '  console.error("expected 5, got " + add(2, 3));',
        "  process.exit(1);",
        "}",
        'console.log("ok");',
        "",
      ].join("\n"),
    );
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: "repro-fixture", type: "module", scripts: { test: "bun repro.js" } }),
    );
    gitSync(dir, ["add", "."]);
    gitSync(dir, ["commit", "-q", "-m", "buggy base"]);
    const baseSha = gitSync(dir, ["rev-parse", "HEAD"]);

    await writeFile(join(dir, "math.js"), "export function add(a, b) { return a + b; }\n");
    gitSync(dir, ["add", "math.js"]);
    gitSync(dir, ["commit", "-q", "-m", "fix add"]);
    const headSha = gitSync(dir, ["rev-parse", "HEAD"]);

    return { dir, baseSha, headSha };
  }

  test("parseProofArgs pairs --repro and --base and rejects either alone", () => {
    expect(parseProofArgs(["--repro", "bun repro.js", "--base", "HEAD~1"])).toEqual({
      json: false,
      failurePacket: false,
      maxAttempts: 2,
      repro: { command: "bun repro.js", baseRef: "HEAD~1" },
    });
    expect(() => parseProofArgs(["--repro", "bun repro.js"])).toThrow("--repro requires --base");
    expect(() => parseProofArgs(["--base", "HEAD~1"])).toThrow("--base requires --repro");
  });

  test("passes when repro fails on base and passes on HEAD, records JSON + ledger, and cleans worktrees", async () => {
    const { dir, baseSha, headSha } = await makeGitRepoFixture();
    const ledgerDir = join(dir, "ledger");
    try {
      expect(await resolveGitCommitSha(dir, "HEAD~1")).toBe(baseSha);
      await expect(resolveGitCommitSha(dir, "nonexistent-ref")).rejects.toThrow("Invalid --base");
      await expect(resolveGitCommitSha(dir, "--upload-pack=evil")).rejects.toThrow(
        "Invalid --base",
      );

      const run = Bun.spawnSync(
        [
          process.execPath,
          proofScript,
          "--repro",
          "bun repro.js",
          "--base",
          "HEAD~1",
          "--json",
          "--ledger",
          "--run-id",
          "repro-pass-run",
          "--ledger-dir",
          ledgerDir,
        ],
        { cwd: dir, env: gitEnv(), stdout: "pipe", stderr: "pipe" },
      );
      expect(run.exitCode).toBe(0);
      const body = JSON.parse(run.stdout.toString()) as {
        reviewReady: boolean;
        repro: {
          command: string;
          baseRevision: string;
          headRevision: string;
          baseExitCode: number;
          headExitCode: number;
          passed: boolean;
        };
        gates: Array<{ gate: string; status: string }>;
      };
      expect(body.reviewReady).toBe(true);
      expect(body.repro).toMatchObject({
        command: "bun repro.js",
        baseRevision: baseSha,
        headRevision: headSha,
        baseExitCode: 1,
        headExitCode: 0,
        passed: true,
      });
      expect(body.gates.find((g) => g.gate === "repro")?.status).toBe("pass");
      expect(worktreeCount(dir)).toBe(1);

      const ledgerEntry = await getRun("repro-pass-run", ledgerDir);
      expect(ledgerEntry).not.toBeNull();
      const reproReceipt = ledgerEntry?.proofReceipts.find((r) => r.gate === "repro");
      expect(reproReceipt?.verdict).toBe("pass");
      expect(reproReceipt?.command).toBe("bun repro.js");
      expect(ledgerEntry?.metadata?.reproBaseRevision).toBe(baseSha);
      expect(ledgerEntry?.metadata?.reproHeadRevision).toBe(headSha);
      expect(ledgerEntry?.metadata?.reproBaseExitCode).toBe(1);
      expect(ledgerEntry?.metadata?.reproHeadExitCode).toBe(0);
      expect(ledgerEntry?.metadata?.reproPassed).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fails loudly when repro already passes on base and cleans up temp worktree", async () => {
    const { dir, baseSha } = await makeGitRepoFixture();
    try {
      const run = Bun.spawnSync(
        [
          process.execPath,
          proofScript,
          "--repro",
          "bun -e 'process.exit(0)'",
          "--base",
          "HEAD~1",
          "--json",
        ],
        { cwd: dir, env: gitEnv(), stdout: "pipe", stderr: "pipe" },
      );
      expect(run.exitCode).toBe(1);
      const body = JSON.parse(run.stdout.toString()) as {
        reviewReady: boolean;
        repro: {
          baseRevision: string;
          baseExitCode: number;
          headExitCode: number | null;
          passed: boolean;
          detail: string;
        };
        failurePackets: Array<{ checkName: string; output: string }>;
      };
      expect(body.reviewReady).toBe(false);
      expect(body.repro.baseRevision).toBe(baseSha);
      expect(body.repro.baseExitCode).toBe(0);
      expect(body.repro.headExitCode).toBeNull();
      expect(body.repro.passed).toBe(false);
      expect(body.repro.detail).toContain("repro passed on base");
      expect(body.failurePackets.some((p) => p.checkName === "repro")).toBe(true);
      expect(worktreeCount(dir)).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects invalid --base ref and cleans up temp worktree on timeout or head failure", async () => {
    const { dir } = await makeGitRepoFixture();
    try {
      const invalid = Bun.spawnSync(
        [process.execPath, proofScript, "--repro", "bun repro.js", "--base", "no-such-ref"],
        { cwd: dir, env: gitEnv(), stdout: "pipe", stderr: "pipe" },
      );
      expect(invalid.exitCode).toBe(1);
      expect(invalid.stderr.toString()).toContain("Invalid --base");
      expect(worktreeCount(dir)).toBe(1);

      const timedOut = await runReproGate({
        command: `${process.execPath} -e "await Bun.sleep(5000)"`,
        baseRef: "HEAD~1",
        cwd: dir,
        timeoutMs: 150,
      });
      expect(timedOut.repro.passed).toBe(false);
      expect(timedOut.repro.detail).toContain("timed out on base");
      expect(worktreeCount(dir)).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("treats missing cwd on base and exit code 127/126 on base as infrastructure failures, never valid red-on-base", async () => {
    const { dir } = await makeGitRepoFixture();
    try {
      // Create a subdirectory that only exists on HEAD (absent on HEAD~1)
      const newSubdir = join(dir, "packages", "new-pkg");
      await mkdir(newSubdir, { recursive: true });
      await writeFile(join(newSubdir, "check.js"), "process.exit(0);\n");
      gitSync(dir, ["add", "."]);
      gitSync(dir, ["commit", "-q", "-m", "add new-pkg"]);

      const missingCwd = await runReproGate({
        command: "bun check.js",
        baseRef: "HEAD~2",
        cwd: newSubdir,
      });
      expect(missingCwd.repro.passed).toBe(false);
      expect(missingCwd.repro.headExitCode).toBeNull();
      expect(missingCwd.gate.status).toBe("fail");
      expect(missingCwd.repro.detail).toContain("does not exist on base");
      expect(worktreeCount(dir)).toBe(1);

      // Exit code 127 (command not found) on base must fail the repro gate instead of running HEAD
      const cmdNotFound = await runReproGate({
        command: "engine_nonexistent_repro_cmd_xyz_12345",
        baseRef: "HEAD~2",
        cwd: dir,
      });
      expect(cmdNotFound.repro.passed).toBe(false);
      expect(cmdNotFound.repro.baseExitCode).toBe(127);
      expect(cmdNotFound.repro.headExitCode).toBeNull();
      expect(cmdNotFound.gate.status).toBe("fail");
      expect(cmdNotFound.repro.detail).toContain("exit 127");
      expect(worktreeCount(dir)).toBe(1);

      // Exit code 126 (not executable / permission denied) on base must also fail the repro gate
      const notExec = await runReproGate({
        command: "exit 126",
        baseRef: "HEAD~2",
        cwd: dir,
      });
      expect(notExec.repro.passed).toBe(false);
      expect(notExec.repro.baseExitCode).toBe(126);
      expect(notExec.repro.headExitCode).toBeNull();
      expect(notExec.gate.status).toBe("fail");
      expect(notExec.repro.detail).toContain("exit 126");
      expect(worktreeCount(dir)).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("redacts secret-like tokens in repro command and omits duplicate reproCommand from ledger metadata", async () => {
    const { dir } = await makeGitRepoFixture();
    const ledgerDir = join(dir, "ledger-redacted");
    try {
      const fakeToken = `${"ghp"}_${"1234567890".repeat(3)}123456`;
      const secretCmd = `API_TOKEN=${fakeToken} bun repro.js`;
      const run = Bun.spawnSync(
        [
          process.execPath,
          proofScript,
          "--repro",
          secretCmd,
          "--base",
          "HEAD~1",
          "--json",
          "--ledger",
          "--run-id",
          "repro-redact-run",
          "--ledger-dir",
          ledgerDir,
        ],
        { cwd: dir, env: gitEnv(), stdout: "pipe", stderr: "pipe" },
      );
      expect(run.exitCode).toBe(0);
      const body = JSON.parse(run.stdout.toString()) as {
        repro: { command: string };
      };
      expect(body.repro.command).not.toContain(fakeToken);

      const ledgerEntry = await getRun("repro-redact-run", ledgerDir);
      expect(ledgerEntry).not.toBeNull();
      const reproReceipt = ledgerEntry?.proofReceipts.find((r) => r.gate === "repro");
      expect(reproReceipt?.command).not.toContain(fakeToken);
      expect(ledgerEntry?.metadata?.reproCommand).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
