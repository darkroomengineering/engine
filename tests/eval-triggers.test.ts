import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import {
  checkTriggersAsync,
  DEFAULT_CONCURRENCY,
  type PromptRunner,
  type RunResult,
} from "../src/scripts/eval-triggers.ts";

const ROOT = resolve(import.meta.dir, "..");
const EVAL_TRIGGERS = resolve(ROOT, "src", "scripts", "eval-triggers.ts");

function makeFixtureRoot(should: string[], nearMiss: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "cc-eval-triggers-test-"));
  mkdirSync(join(root, "evals", "triggers"), { recursive: true });
  writeFileSync(
    join(root, "evals", "triggers", "demo.json"),
    JSON.stringify({
      should,
      near_miss: nearMiss,
      min_recall: 0.75,
      max_false_trigger: 0.25,
    }),
  );
  return root;
}

describe("eval-triggers — bounded async concurrency", () => {
  test("preserves exact deterministic log and grading order when tasks complete out of order", async () => {
    const should = ["s0", "s1", "s2", "s3"];
    const nearMiss = ["n0", "n1", "n2", "n3"];
    const root = makeFixtureRoot(should, nearMiss);
    try {
      let inFlight = 0;
      let peakInFlight = 0;
      const runIndex = new Map<string, number>();

      const makeRunner =
        (): PromptRunner =>
        async ({ kind, prompt }) => {
          const count = (runIndex.get(prompt) ?? 0) + 1;
          runIndex.set(prompt, count);
          inFlight++;
          if (inFlight > peakInFlight) peakInFlight = inFlight;
          // Invert completion latency so later tasks consistently finish first.
          const idx = Number(prompt.slice(1));
          await Bun.sleep((4 - idx) * 12 + (kind === "should" ? 6 : 0));
          inFlight--;
          const triggered = kind === "should" ? idx !== 3 : idx === 3;
          return {
            loaded: true,
            triggered,
            called: triggered ? ["demo"] : [],
            costUsd: 0.05,
          };
        };

      const serialLogs: string[] = [];
      const serialOutcome = await checkTriggersAsync({
        skill: "demo",
        runs: 2,
        maxCost: 10,
        model: "m",
        concurrency: 1,
        root,
        log: (line) => serialLogs.push(line),
        runPrompt: makeRunner(),
      });

      inFlight = 0;
      peakInFlight = 0;
      runIndex.clear();
      const parallelLogs: string[] = [];
      const parallelOutcome = await checkTriggersAsync({
        skill: "demo",
        runs: 2,
        maxCost: 10,
        model: "m",
        concurrency: 4,
        root,
        log: (line) => parallelLogs.push(line),
        runPrompt: makeRunner(),
      });

      expect(peakInFlight).toBe(4);
      expect(parallelOutcome).toEqual(serialOutcome);
      expect(parallelOutcome.status).toBe("pass");
      expect(parallelOutcome.costUsd).toBeCloseTo(0.8);
      expect(parallelLogs).toEqual(serialLogs);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("enforces cost ceiling and stops scheduling new tasks once spent >= maxCost", async () => {
    const root = makeFixtureRoot(["s0", "s1", "s2", "s3"], ["n0", "n1", "n2", "n3"]);
    try {
      let launched = 0;
      const outcome = await checkTriggersAsync({
        skill: "demo",
        runs: 2,
        maxCost: 0.25,
        model: "m",
        concurrency: 2,
        root,
        log: () => {},
        runPrompt: async (): Promise<RunResult> => {
          launched++;
          await Bun.sleep(10);
          return { loaded: true, triggered: true, called: ["demo"], costUsd: 0.1 };
        },
      });
      expect(outcome.status).toBe("skipped");
      expect(outcome.reason).toContain("cost ceiling");
      expect(launched).toBeLessThan(16);
      expect(outcome.costUsd).toBeGreaterThanOrEqual(0.25);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("aborts cleanly when claude -p reports skill not loaded", async () => {
    const root = makeFixtureRoot(["s0", "s1", "s2"], ["n0", "n1", "n2"]);
    try {
      let calls = 0;
      const outcome = await checkTriggersAsync({
        skill: "demo",
        runs: 2,
        maxCost: 5,
        model: "m",
        concurrency: 2,
        root,
        log: () => {},
        runPrompt: async (): Promise<RunResult> => {
          calls++;
          await Bun.sleep(5);
          return { loaded: false, triggered: false, called: [], costUsd: 0.01 };
        },
      });
      expect(outcome.status).toBe("skipped");
      expect(outcome.reason).toContain("did not list demo");
      expect(calls).toBeLessThan(12);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("tracks errored runs (costUsd: null) in deterministic order and skips scoring", async () => {
    const root = makeFixtureRoot(["s0", "s1"], ["n0", "n1"]);
    try {
      const logs: string[] = [];
      const outcome = await checkTriggersAsync({
        skill: "demo",
        runs: 1,
        maxCost: 5,
        model: "m",
        concurrency: DEFAULT_CONCURRENCY,
        root,
        log: (line) => logs.push(line),
        runPrompt: async ({ prompt }): Promise<RunResult> => {
          await Bun.sleep(prompt === "s0" ? 25 : 5);
          if (prompt === "n0") {
            return { loaded: true, triggered: false, called: [], costUsd: null };
          }
          return { loaded: true, triggered: prompt.startsWith("s"), called: [], costUsd: 0.05 };
        },
      });
      expect(outcome.status).toBe("skipped");
      expect(outcome.reason).toContain("1 run(s) errored");
      expect(logs[0]).toContain("s0");
      expect(logs[1]).toContain("error  near_miss  n0");
      expect(logs[2]).toContain("s1");
      expect(logs[3]).toContain("n1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "CLI --concurrency validates input and runs faster concurrently with stub claude",
    async () => {
      const bad = Bun.spawnSync(["bun", EVAL_TRIGGERS, "fix", "--concurrency", "0"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(bad.exitCode).toBe(2);
      expect(new TextDecoder().decode(bad.stderr)).toContain("--concurrency");

      const dir = mkdtempSync(join(tmpdir(), "cc-eval-triggers-cli-"));
      try {
        const installed = join(dir, "home", ".claude", "skills", "fix");
        mkdirSync(installed, { recursive: true });
        writeFileSync(
          join(installed, "SKILL.md"),
          readFileSync(join(ROOT, "skills", "fix", "SKILL.md"), "utf8"),
        );
        const stubBin = join(dir, "bin");
        mkdirSync(stubBin, { recursive: true });
        writeFileSync(
          join(stubBin, "claude"),
          `#!/bin/sh
echo '{"type":"system","subtype":"init","skills":["fix"]}'
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Skill","input":{"skill":"fix"}}]}}'
echo '{"type":"result","total_cost_usd":0.01}'
`,
        );
        chmodSync(join(stubBin, "claude"), 0o755);

        const env = {
          ...process.env,
          HOME: join(dir, "home"),
          PATH: `${stubBin}${delimiter}${process.env.PATH ?? ""}`,
        };

        const serial = Bun.spawnSync(
          ["bun", EVAL_TRIGGERS, "fix", "--runs", "1", "--concurrency", "1"],
          { env, stdout: "pipe", stderr: "pipe" },
        );
        const parallel = Bun.spawnSync(
          ["bun", EVAL_TRIGGERS, "fix", "--runs", "1", "--concurrency", "6"],
          { env, stdout: "pipe", stderr: "pipe" },
        );
        expect(parallel.exitCode).toBe(serial.exitCode);
        expect(new TextDecoder().decode(parallel.stderr)).toBe(
          new TextDecoder().decode(serial.stderr),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
