import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  claimStageAttempt,
  ownerActivity,
  settleStageAttempt,
} from "../src/lib/blueprint-attempts.ts";
import {
  createBlueprintRun,
  loadRunState,
  runStageChecks,
  runtimeGatedArgv,
  saveRunState,
  transitionBlueprintRun,
} from "../src/lib/blueprints.ts";
import {
  type AttemptClaim,
  type Blueprint,
  BlueprintSchema,
  type CheckRunResult,
} from "../src/schemas/blueprint.ts";

const ROOT = resolve(import.meta.dir, "..");
const CLI_SCRIPT = resolve(ROOT, "src", "scripts", "blueprints.ts");
const NOW = "2026-12-16T15:00:00.000Z";
const LATER = "2026-12-16T15:01:00.000Z";

function blueprintWith(maxRetries: number): Blueprint {
  return BlueprintSchema.parse({
    version: 1,
    name: "counter",
    description: "One synthetic check that appends to a counter file.",
    stages: [
      {
        id: "verify",
        kind: "verify",
        needs: [],
        maxRetries,
        checks: [{ id: "count", command: "bun check.ts" }],
      },
      { id: "review", kind: "approve", needs: [], prompt: "Approve?", approvers: ["alice"] },
    ],
  });
}

// Two independent check stages, each with its own counter, plus an approval gate.
const TWO_STAGES: Blueprint = BlueprintSchema.parse({
  version: 1,
  name: "two-counters",
  description: "Two independent check stages that may run in parallel.",
  stages: [
    { id: "verify-a", kind: "verify", needs: [], checks: [{ id: "a", command: "bun check-a.ts" }] },
    { id: "verify-b", kind: "verify", needs: [], checks: [{ id: "b", command: "bun check-b.ts" }] },
    { id: "review", kind: "approve", needs: [], prompt: "Approve?", approvers: ["alice"] },
  ],
});

function passed(id: string): CheckRunResult[] {
  return [
    {
      id,
      command: `bun check-${id}.ts`,
      exitCode: 0,
      durationMs: 1,
      timedOut: false,
      stdout: "",
      stderr: "",
    },
  ];
}

function claimFor(id: string, owner: AttemptClaim["owner"] = { pid: 1, host: "a" }): AttemptClaim {
  return { id, owner, revision: null, claimedAt: NOW };
}

const PASSED: readonly CheckRunResult[] = [
  {
    id: "count",
    command: "bun check.ts",
    exitCode: 0,
    durationMs: 1,
    timedOut: false,
    stdout: "",
    stderr: "",
  },
];

describe("attempt claims (pure)", () => {
  const blueprint = blueprintWith(0);
  const fresh = () => createBlueprintRun(blueprint, { runId: "claims", now: NOW });

  test("a second claimer sees the owner instead of a ready stage", () => {
    const first = claimStageAttempt(blueprint, fresh(), "verify", claimFor("claim-one"), NOW);
    expect(first.kind).toBe("claimed");
    if (first.kind !== "claimed") return;
    expect(first.attempt).toBe(1);
    const second = claimStageAttempt(blueprint, first.state, "verify", claimFor("claim-two"), NOW);
    expect(second).toEqual({ kind: "held", claim: claimFor("claim-one"), attempt: 1 });
  });

  test("results for a claim that is no longer current are not recorded", () => {
    const first = claimStageAttempt(blueprint, fresh(), "verify", claimFor("claim-one"), NOW);
    if (first.kind !== "claimed") throw new Error(first.kind);
    const reconciled = transitionBlueprintRun(
      blueprint,
      first.state,
      { type: "fail_stage", stageId: "verify", error: "runner exited" },
      LATER,
    );
    if (!reconciled.ok) throw new Error(reconciled.message);
    expect(
      settleStageAttempt(
        blueprint,
        reconciled.state,
        first.state,
        "verify",
        "claim-one",
        PASSED,
        LATER,
      ),
    ).toEqual({ kind: "stale" });
    expect(
      settleStageAttempt(blueprint, first.state, first.state, "verify", "claim-x", PASSED, LATER),
    ).toEqual({ kind: "stale" });
  });

  test("a concurrent decision is kept and the claim is released", () => {
    const first = claimStageAttempt(blueprint, fresh(), "verify", claimFor("claim-one"), NOW);
    if (first.kind !== "claimed") throw new Error(first.kind);
    const gate = transitionBlueprintRun(
      blueprint,
      first.state,
      { type: "start_stage", stageId: "review" },
      NOW,
    );
    if (!gate.ok) throw new Error(gate.message);
    const token =
      gate.state.stages.review?.status === "awaiting_approval"
        ? gate.state.stages.review.approvalToken
        : "";
    const decided = transitionBlueprintRun(
      blueprint,
      gate.state,
      {
        type: "record_approval",
        stageId: "review",
        decision: "approved",
        approver: "alice",
        token,
      },
      NOW,
    );
    if (!decided.ok) throw new Error(decided.message);
    const settled = settleStageAttempt(
      blueprint,
      decided.state,
      first.state,
      "verify",
      "claim-one",
      PASSED,
      LATER,
    );
    expect(settled.kind).toBe("conflict");
    if (settled.kind !== "conflict") return;
    expect(settled.state.stages.review?.status).toBe("approved");
    expect(settled.state.stages.verify).toEqual({ status: "running", attempt: 1, startedAt: NOW });
  });

  test("independent check stages settle against each other's attempts", () => {
    const run = createBlueprintRun(TWO_STAGES, { runId: "two", now: NOW });
    const a = claimStageAttempt(TWO_STAGES, run, "verify-a", claimFor("claim-a"), NOW);
    if (a.kind !== "claimed") throw new Error(a.kind);
    const b = claimStageAttempt(TWO_STAGES, a.state, "verify-b", claimFor("claim-b"), NOW);
    if (b.kind !== "claimed") throw new Error(b.kind);

    // A settles while B still holds its claim, then B settles on top of A.
    const settledA = settleStageAttempt(
      TWO_STAGES,
      b.state,
      a.state,
      "verify-a",
      "claim-a",
      passed("a"),
      LATER,
    );
    if (settledA.kind !== "settled") throw new Error(settledA.kind);
    expect(settledA.state.stages["verify-b"]).toMatchObject({
      status: "running",
      claim: { id: "claim-b" },
    });
    const settledB = settleStageAttempt(
      TWO_STAGES,
      settledA.state,
      b.state,
      "verify-b",
      "claim-b",
      passed("b"),
      LATER,
    );
    if (settledB.kind !== "settled") throw new Error(settledB.kind);
    expect(settledB.state.stages["verify-a"]).toMatchObject({ status: "completed", attempts: 1 });
    expect(settledB.state.stages["verify-b"]).toMatchObject({ status: "completed", attempts: 1 });
  });

  test("a stage that blocked the run meanwhile releases the other claim", () => {
    const run = createBlueprintRun(TWO_STAGES, { runId: "two", now: NOW });
    const a = claimStageAttempt(TWO_STAGES, run, "verify-a", claimFor("claim-a"), NOW);
    if (a.kind !== "claimed") throw new Error(a.kind);
    const b = claimStageAttempt(TWO_STAGES, a.state, "verify-b", claimFor("claim-b"), NOW);
    if (b.kind !== "claimed") throw new Error(b.kind);
    const exhausted = transitionBlueprintRun(
      TWO_STAGES,
      b.state,
      { type: "fail_stage", stageId: "verify-b", error: "boom" },
      LATER,
    );
    if (!exhausted.ok) throw new Error(exhausted.message);
    expect(exhausted.state.lifecycle.phase).toBe("blocked");
    const settled = settleStageAttempt(
      TWO_STAGES,
      exhausted.state,
      a.state,
      "verify-a",
      "claim-a",
      passed("a"),
      LATER,
    );
    expect(settled.kind).toBe("conflict");
    if (settled.kind !== "conflict") return;
    expect(settled.state.stages["verify-a"]).toEqual({
      status: "running",
      attempt: 1,
      startedAt: NOW,
    });
    expect(settled.state.stages["verify-b"]?.status).toBe("exhausted");
  });

  test("a claim cannot start an attempt past the retry cap", () => {
    const first = claimStageAttempt(blueprint, fresh(), "verify", claimFor("claim-one"), NOW);
    if (first.kind !== "claimed") throw new Error(first.kind);
    const failed = transitionBlueprintRun(
      blueprint,
      first.state,
      { type: "fail_stage", stageId: "verify", error: "boom" },
      LATER,
    );
    if (!failed.ok) throw new Error(failed.message);
    const again = claimStageAttempt(
      blueprint,
      failed.state,
      "verify",
      claimFor("claim-two"),
      LATER,
    );
    expect(again.kind).toBe("refused");
    if (again.kind === "refused") expect(again.code).toBe("RUN_BLOCKED");
  });

  test("owner activity depends on the process, never on elapsed time", async () => {
    const host = hostname();
    expect(ownerActivity(claimFor("self", { pid: process.pid, host }))).toBe("alive");
    const exited = Bun.spawn(["bun", "--version"], { stdout: "ignore" });
    await exited.exited;
    expect(ownerActivity(claimFor("exited", { pid: exited.pid, host }))).toBe("gone");
    expect(ownerActivity(claimFor("remote", { pid: process.pid, host: `${host}-other` }))).toBe(
      "unverifiable",
    );
  });
});

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "engine-attempts-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function spawnCli(args: readonly string[], cwd: string) {
  const proc = Bun.spawn(["bun", CLI_SCRIPT, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const result: Promise<CliResult> = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([stdout, stderr, exitCode]) => ({ exitCode, stdout, stderr }));
  return { proc, result };
}

function runCli(args: readonly string[], cwd: string): Promise<CliResult> {
  return spawnCli(args, cwd).result;
}

// The check records its pid and attempt id, then holds at a barrier until the
// test creates `go`. `effect` places the counter append before or after it.
function checkScript(effect: "before-barrier" | "after-barrier"): string {
  const append = 'appendFileSync("counter", "x\\n");';
  return [
    'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
    effect === "before-barrier" ? append : "",
    'writeFileSync("attempt-id", process.env.ENGINE_RUN_ATTEMPT_ID ?? "");',
    'writeFileSync("check.pid", String(process.pid));',
    'while (!existsSync("go")) await Bun.sleep(10);',
    effect === "after-barrier" ? append : "",
  ].join("\n");
}

async function waitForFile(path: string): Promise<void> {
  while (!existsSync(path)) await Bun.sleep(10);
}

async function counterLines(dir: string): Promise<number> {
  const path = join(dir, "counter");
  if (!existsSync(path)) return 0;
  return (await readFile(path, "utf8")).split("\n").filter(Boolean).length;
}

// One check per stage: claim marker, then hold at the shared barrier, then the effect.
function stageScript(name: string): string {
  return [
    'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
    `writeFileSync("started-${name}", "");`,
    'while (!existsSync("go")) await Bun.sleep(10);',
    `appendFileSync("counter-${name}", "x\\n");`,
  ].join("\n");
}

async function setup(
  dir: string,
  maxRetries: number,
  effect: "before-barrier" | "after-barrier",
): Promise<string[]> {
  const blueprint = join(dir, "counter.json");
  await writeFile(blueprint, JSON.stringify(blueprintWith(maxRetries)));
  await writeFile(join(dir, "check.ts"), checkScript(effect));
  const args = ["--repo", dir, "--blueprint", blueprint, "--state", join(dir, "state.json")];
  expect((await runCli(["init", ...args, "--json"], dir)).exitCode).toBe(0);
  return args;
}

// Simulate a crash of the runner and its check, then reap both.
async function killRunner(dir: string, runner: ReturnType<typeof spawnCli>): Promise<void> {
  await waitForFile(join(dir, "check.pid"));
  const checkPid = Number(await readFile(join(dir, "check.pid"), "utf8"));
  runner.proc.kill("SIGKILL");
  process.kill(checkPid, "SIGKILL");
  await runner.result;
  while (ownerActivity(claimFor("check", { pid: checkPid, host: hostname() })) !== "gone") {
    await Bun.sleep(10);
  }
}

describe("run-checks claims an attempt before executing", () => {
  test("a check never runs when its pid cannot be registered", async () => {
    await withTempDir(async (dir) => {
      const blueprint = blueprintWith(0);
      const stage = blueprint.stages.find((item) => item.id === "verify");
      if (!stage) throw new Error("no verify stage");
      await writeFile(
        join(dir, "check.ts"),
        'import { appendFileSync } from "node:fs";\nappendFileSync("counter", "x\\n");',
      );
      const refused = runStageChecks(blueprint, stage, {
        cwd: dir,
        onSpawn: async () => {
          throw new Error("registration failed");
        },
      });
      await expect(refused).rejects.toThrow("registration failed");
      expect(await counterLines(dir)).toBe(0);
      const results = await runStageChecks(blueprint, stage, { cwd: dir });
      expect(results.map((res) => res.exitCode)).toEqual([0]);
      expect(await counterLines(dir)).toBe(1);
    });
  });

  test("a person reconciles a claim from another host; run-checks never reruns it", async () => {
    await withTempDir(async (dir) => {
      const args = await setup(dir, 1, "before-barrier");
      await writeFile(join(dir, "go"), "");
      const statePath = join(dir, "state.json");
      const loaded = await loadRunState(statePath);
      if (!loaded.ok) throw new Error(loaded.errors.join("\n"));
      const claimed = claimStageAttempt(
        blueprintWith(1),
        loaded.state,
        "verify",
        claimFor("remote-claim", { pid: process.pid, host: `${hostname()}-elsewhere` }),
        NOW,
      );
      if (claimed.kind !== "claimed") throw new Error(claimed.kind);
      await saveRunState(statePath, claimed.state);

      const verify = ["run-checks", ...args, "--stage", "verify", "--json"];
      const refused = await runCli(verify, dir);
      expect(refused.exitCode).toBe(1);
      expect(JSON.parse(refused.stderr).code).toBe("STAGE_CLAIMED");
      expect(await counterLines(dir)).toBe(0);

      const reconciled = await runCli(
        ["fail", ...args, "--stage", "verify", "--error", "remote host retired, no effect found"],
        dir,
      );
      expect(reconciled.exitCode).toBe(0);
      expect((await runCli(verify, dir)).exitCode).toBe(0);
      expect(await counterLines(dir)).toBe(1);
    });
  }, 30_000);

  test("two racing runners execute the check once", async () => {
    await withTempDir(async (dir) => {
      const args = await setup(dir, 0, "before-barrier");
      const verify = ["run-checks", ...args, "--stage", "verify", "--json"];
      const runners = [spawnCli(verify, dir), spawnCli(verify, dir)];

      // The owner cannot exit before `go` exists, so the first exit is the contender.
      const first = await Promise.race(runners.map((r, i) => r.result.then((res) => ({ res, i }))));
      expect(first.res.exitCode).toBe(1);
      const refusal = JSON.parse(first.res.stderr);
      expect(refusal.code).toBe("STAGE_CLAIMED");
      expect(refusal.claim.owner.pid).toBe(runners[1 - first.i]?.proc.pid);

      await waitForFile(join(dir, "attempt-id"));
      const running = await loadRunState(join(dir, "state.json"));
      if (!running.ok) throw new Error(running.errors.join("\n"));
      const verifyState = running.state.stages.verify;
      if (verifyState?.status !== "running" || !verifyState.claim) throw new Error("no claim");
      expect(await readFile(join(dir, "attempt-id"), "utf8")).toBe(
        `verify:1:${verifyState.claim.id}`,
      );

      // A person cannot reclaim the attempt while its runner is alive.
      const manual = await runCli(
        ["fail", ...args, "--stage", "verify", "--error", "taking over", "--json"],
        dir,
      );
      expect(manual.exitCode).toBe(1);
      expect(JSON.parse(manual.stderr).code).toBe("STAGE_CLAIMED");

      await writeFile(join(dir, "go"), "");
      const owner = await runners[1 - first.i]?.result;
      expect(owner?.exitCode).toBe(0);
      expect(await counterLines(dir)).toBe(1);

      const saved = await loadRunState(join(dir, "state.json"));
      if (!saved.ok) throw new Error(saved.errors.join("\n"));
      expect(saved.state.stages.verify).toMatchObject({ status: "completed", attempts: 1 });
      expect(saved.state.history.filter((entry) => entry.event === "claim_attempt")).toHaveLength(
        1,
      );
    });
  }, 30_000);

  test("two independent stages run concurrently and both results persist", async () => {
    await withTempDir(async (dir) => {
      const blueprint = join(dir, "two.json");
      await writeFile(blueprint, JSON.stringify(TWO_STAGES));
      for (const name of ["a", "b"])
        await writeFile(join(dir, `check-${name}.ts`), stageScript(name));
      const args = ["--repo", dir, "--blueprint", blueprint, "--state", join(dir, "state.json")];
      expect((await runCli(["init", ...args], dir)).exitCode).toBe(0);

      const runners = ["a", "b"].map((name) =>
        spawnCli(["run-checks", ...args, "--stage", `verify-${name}`, "--json"], dir),
      );
      // Both checks are running, so both claims are saved, before either settles.
      await waitForFile(join(dir, "started-a"));
      await waitForFile(join(dir, "started-b"));
      await writeFile(join(dir, "go"), "");
      const results = await Promise.all(runners.map((runner) => runner.result));
      expect(results.map((res) => [res.exitCode, res.stderr])).toEqual([
        [0, ""],
        [0, ""],
      ]);

      for (const name of ["a", "b"]) {
        expect(await readFile(join(dir, `counter-${name}`), "utf8")).toBe("x\n");
      }
      const saved = await loadRunState(join(dir, "state.json"));
      if (!saved.ok) throw new Error(saved.errors.join("\n"));
      for (const name of ["a", "b"]) {
        expect(saved.state.stages[`verify-${name}`]).toMatchObject({
          status: "completed",
          attempts: 1,
          checkResults: [{ id: name, exitCode: 0 }],
        });
      }
    });
  }, 30_000);

  test("a runner killed before the effect is reconciled and retried once", async () => {
    await withTempDir(async (dir) => {
      const args = await setup(dir, 1, "after-barrier");
      const verify = ["run-checks", ...args, "--stage", "verify", "--json"];
      await killRunner(dir, spawnCli(verify, dir));
      await writeFile(join(dir, "go"), "");
      expect(await counterLines(dir)).toBe(0);

      const restarted = await runCli(verify, dir);
      expect(restarted.exitCode).toBe(1);
      expect(JSON.parse(restarted.stderr).code).toBe("ATTEMPT_ABANDONED");
      expect(await counterLines(dir)).toBe(0);

      const reconciled = await runCli(
        ["fail", ...args, "--stage", "verify", "--error", "runner killed before the effect"],
        dir,
      );
      expect(reconciled.exitCode).toBe(0);
      expect((await runCli(verify, dir)).exitCode).toBe(0);
      expect(await counterLines(dir)).toBe(1);

      const saved = await loadRunState(join(dir, "state.json"));
      if (!saved.ok) throw new Error(saved.errors.join("\n"));
      expect(saved.state.stages.verify).toMatchObject({ status: "completed", attempts: 2 });
    });
  }, 30_000);

  test("a check that outlives its killed runner keeps the attempt claimed", async () => {
    await withTempDir(async (dir) => {
      const args = await setup(dir, 0, "after-barrier");
      const statePath = join(dir, "state.json");
      const verify = ["run-checks", ...args, "--stage", "verify", "--json"];
      const runner = spawnCli(verify, dir);
      let claim: AttemptClaim | undefined;
      while (!claim?.checkPid) {
        const loaded = await loadRunState(statePath);
        const stage = loaded.ok ? loaded.state.stages.verify : undefined;
        claim = stage?.status === "running" ? stage.claim : undefined;
        if (!claim?.checkPid) await Bun.sleep(10);
      }
      runner.proc.kill("SIGKILL");
      await runner.result;

      // Only the runner died; its check can still act, so nothing may reclaim it.
      const during = await runCli(verify, dir);
      expect(during.exitCode).toBe(1);
      expect(JSON.parse(during.stderr).code).toBe("STAGE_CLAIMED");
      const manual = await runCli(
        ["fail", ...args, "--stage", "verify", "--error", "runner died", "--json"],
        dir,
      );
      expect(manual.exitCode).toBe(1);
      expect(JSON.parse(manual.stderr).code).toBe("STAGE_CLAIMED");

      await writeFile(join(dir, "go"), "");
      while (ownerActivity(claim) !== "gone") await Bun.sleep(10);
      expect(await counterLines(dir)).toBe(1);
      const after = await runCli(verify, dir);
      expect(after.exitCode).toBe(1);
      expect(JSON.parse(after.stderr).code).toBe("ATTEMPT_ABANDONED");
      expect(await counterLines(dir)).toBe(1);
    });
  }, 30_000);

  test("a runner killed after the effect is never rerun on restart", async () => {
    await withTempDir(async (dir) => {
      const args = await setup(dir, 0, "before-barrier");
      const verify = ["run-checks", ...args, "--stage", "verify", "--json"];
      await killRunner(dir, spawnCli(verify, dir));
      await writeFile(join(dir, "go"), "");
      expect(await counterLines(dir)).toBe(1);

      for (let restart = 0; restart < 2; restart++) {
        const again = await runCli(verify, dir);
        expect(again.exitCode).toBe(1);
        expect(JSON.parse(again.stderr).code).toBe("ATTEMPT_ABANDONED");
      }
      expect(await counterLines(dir)).toBe(1);

      // With no retries left, reconciling the attempt blocks the run.
      expect(
        (
          await runCli(
            ["fail", ...args, "--stage", "verify", "--error", "effect applied, result lost"],
            dir,
          )
        ).exitCode,
      ).toBe(1);
      const blocked = await runCli(verify, dir);
      expect(blocked.exitCode).toBe(1);
      expect(JSON.parse(blocked.stderr).code).toBe("RUN_BLOCKED");
      expect(await counterLines(dir)).toBe(1);
    });
  }, 30_000);
});

// The Windows check gate. Its inner argv is portable here, so every OS runs it.
describe("the runtime check gate", () => {
  function spawnGate(
    dir: string,
    timeoutMs = 30_000,
    inner: readonly string[] = [process.execPath, join(dir, "check.ts")],
  ) {
    return Bun.spawn(runtimeGatedArgv(inner, timeoutMs), {
      cwd: dir,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  }

  test("runs nothing, project preload included, when stdin closes before the line", async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
      await writeFile(
        join(dir, "preload.ts"),
        'import { writeFileSync } from "node:fs";\nwriteFileSync("preloaded", "");',
      );
      await writeFile(
        join(dir, "check.ts"),
        'import { appendFileSync } from "node:fs";\nappendFileSync("counter", "x\\n");',
      );
      const gate = spawnGate(dir);
      await gate.stdin.end();
      expect(await gate.exited).not.toBe(0);
      expect(existsSync(join(dir, "preloaded"))).toBe(false);
      expect(await counterLines(dir)).toBe(0);
    });
  }, 30_000);

  test("after the line, runs the check once and passes its output and exit code", async () => {
    await withTempDir(async (dir) => {
      await writeFile(
        join(dir, "check.ts"),
        'import { appendFileSync } from "node:fs";\nappendFileSync("counter", "x\\n");\nconsole.log("checked");\nprocess.exit(7);',
      );
      const gate = spawnGate(dir);
      gate.stdin.write("\n");
      await gate.stdin.end();
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(gate.stdout).text(),
        new Response(gate.stderr).text(),
        gate.exited,
      ]);
      expect(exitCode).toBe(7);
      expect(stdout).toContain("checked");
      expect(stderr).not.toContain("time limit");
      expect(await counterLines(dir)).toBe(1);
    });
  }, 30_000);

  test("kills a check that passes its time limit before it acts", async () => {
    await withTempDir(async (dir) => {
      await writeFile(
        join(dir, "check.ts"),
        [
          'import { appendFileSync, writeFileSync } from "node:fs";',
          'writeFileSync("check.pid", String(process.pid));',
          "await Bun.sleep(30_000);",
          'appendFileSync("counter", "x\\n");',
        ].join("\n"),
      );
      const gate = spawnGate(dir, 1_000);
      gate.stdin.write("\n");
      await gate.stdin.end();
      const [stderr, exitCode] = await Promise.all([new Response(gate.stderr).text(), gate.exited]);
      expect(exitCode).not.toBe(0);
      expect(stderr.trimEnd().endsWith("[engine] check killed at its time limit")).toBe(true);
      const checkPid = Number(await readFile(join(dir, "check.pid"), "utf8"));
      expect(ownerActivity(claimFor("check", { pid: checkPid, host: hostname() }))).toBe("gone");
      expect(await counterLines(dir)).toBe(0);
    });
  }, 30_000);

  test("kills a check its shell forked, with the shell, at the time limit", async () => {
    await withTempDir(async (dir) => {
      await writeFile(
        join(dir, "check.ts"),
        [
          'import { appendFileSync, writeFileSync } from "node:fs";',
          'writeFileSync("check.pid", String(process.pid));',
          "await Bun.sleep(30_000);",
          'appendFileSync("counter", "x\\n");',
        ].join("\n"),
      );
      // cmd never execs its command; `&& exit` keeps sh from doing so either.
      const inner =
        process.platform === "win32"
          ? ["cmd", "/c", "bun check.ts"]
          : ["sh", "-c", "bun check.ts && exit 0"];
      const started = Date.now();
      const gate = spawnGate(dir, 1_000, inner);
      gate.stdin.write("\n");
      await gate.stdin.end();
      const [stderr, exitCode] = await Promise.all([new Response(gate.stderr).text(), gate.exited]);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(exitCode).not.toBe(0);
      expect(stderr.trimEnd().endsWith("[engine] check killed at its time limit")).toBe(true);
      const checkPid = Number(await readFile(join(dir, "check.pid"), "utf8"));
      expect(ownerActivity(claimFor("check", { pid: checkPid, host: hostname() }))).toBe("gone");
      expect(await counterLines(dir)).toBe(0);
    });
  }, 30_000);
});

describe("check time limits", () => {
  function limitedBlueprint(command: string): Blueprint {
    return BlueprintSchema.parse({
      version: 1,
      name: "limited",
      description: "One synthetic check with a one-second limit.",
      stages: [
        {
          id: "verify",
          kind: "verify",
          needs: [],
          checks: [{ id: "limited", command, timeoutSeconds: 1 }],
        },
      ],
    });
  }

  async function runLimited(
    dir: string,
    body: string,
    command = "bun limited.ts",
  ): Promise<CheckRunResult> {
    await writeFile(join(dir, "limited.ts"), body);
    const blueprint = limitedBlueprint(command);
    const stage = blueprint.stages[0];
    if (!stage) throw new Error("no stage");
    const [result] = await runStageChecks(blueprint, stage, { cwd: dir });
    if (!result) throw new Error("no result");
    return result;
  }

  test("a check that fails on its own is not reported as timed out", async () => {
    await withTempDir(async (dir) => {
      const result = await runLimited(dir, "process.exit(7);");
      expect(result.exitCode).toBe(7);
      expect(result.timedOut).toBe(false);
    });
  }, 30_000);

  test("a check past its limit is killed before it acts and reported as timed out", async () => {
    await withTempDir(async (dir) => {
      const result = await runLimited(
        dir,
        'import { appendFileSync } from "node:fs";\nawait Bun.sleep(30_000);\nappendFileSync("counter", "x\\n");',
      );
      expect(result.exitCode).not.toBe(0);
      expect(result.timedOut).toBe(true);
      expect(await counterLines(dir)).toBe(0);
    });
  }, 30_000);

  // `&& exit` keeps every shell (bash, dash, cmd) from exec'ing the command in
  // place, so the check runs as a child of the registered pid, as dash does
  // for plain commands on Linux CI.
  test("a check its shell forked is killed with the shell at the limit", async () => {
    await withTempDir(async (dir) => {
      const started = Date.now();
      const result = await runLimited(
        dir,
        'import { appendFileSync } from "node:fs";\nawait Bun.sleep(30_000);\nappendFileSync("counter", "x\\n");',
        "bun limited.ts && exit 0",
      );
      expect(result.exitCode).not.toBe(0);
      expect(result.timedOut).toBe(true);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(await counterLines(dir)).toBe(0);
    });
  }, 30_000);
});
