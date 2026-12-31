import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  attemptId,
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
  verifyWindowsCheckCompletion,
} from "../src/lib/blueprints.ts";
import {
  type AttemptClaim,
  type Blueprint,
  type BlueprintRunState,
  BlueprintSchema,
  type CheckRunResult,
  StageIdSchema,
} from "../src/schemas/blueprint.ts";
import { ATTEMPT_ID_RE } from "../src/schemas/run-ledger.ts";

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

  // Claim verify, approve the gate meanwhile, then settle verify's results.
  function settleAcrossApproval(results: readonly CheckRunResult[]) {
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
    return settleStageAttempt(
      blueprint,
      decided.state,
      first.state,
      "verify",
      "claim-one",
      results,
      LATER,
    );
  }

  function conflictedState(results: readonly CheckRunResult[]): BlueprintRunState {
    const settled = settleAcrossApproval(results);
    if (settled.kind !== "conflict") throw new Error(settled.kind);
    return settled.state;
  }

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

  test("a concurrent decision is kept and the attempt pauses with its claim", () => {
    const settled = settleAcrossApproval(PASSED);
    expect(settled.kind).toBe("conflict");
    if (settled.kind !== "conflict") return;
    expect(settled.state.stages.review?.status).toBe("approved");
    // The checks may have acted, so the claim stays, marked for reconciliation.
    expect(settled.state.stages.verify).toEqual({
      status: "running",
      attempt: 1,
      startedAt: NOW,
      claim: {
        ...claimFor("claim-one"),
        conflict: {
          at: LATER,
          reason:
            "run state changed while checks ran; results not recorded (count passed); effects may have happened",
        },
      },
    });
    expect(settled.state.history.at(-1)?.event).toBe("attempt_conflict");
  });

  test("a paused attempt refuses every claim, whether its owner lives or not", () => {
    const paused = conflictedState(PASSED);
    const again = claimStageAttempt(blueprint, paused, "verify", claimFor("claim-two"), LATER);
    expect(again.kind).toBe("conflicted");
    if (again.kind === "conflicted") expect(again.claim.id).toBe("claim-one");
    // A local owner that has exited and a claim made years ago still refuse.
    const verify = paused.stages.verify;
    if (verify?.status !== "running" || !verify.claim) throw new Error("verify not paused");
    const ancient: BlueprintRunState = {
      ...paused,
      stages: {
        ...paused.stages,
        verify: {
          ...verify,
          startedAt: "2000-01-01T00:00:00.000Z",
          claim: {
            ...verify.claim,
            owner: { pid: 2 ** 22 + 1, host: hostname() },
            claimedAt: "2000-01-01T00:00:00.000Z",
          },
        },
      },
    };
    const stillPaused = claimStageAttempt(
      blueprint,
      ancient,
      "verify",
      claimFor("claim-three"),
      LATER,
    );
    expect(stillPaused.kind).toBe("conflicted");
  });

  test("a check past its time limit cannot authorize a rerun across a conflict", () => {
    const timedOut = PASSED.map((res) => ({ ...res, exitCode: 137, timedOut: true }));
    const paused = conflictedState(timedOut);
    const verify = paused.stages.verify;
    expect(verify?.status === "running" && verify.claim?.conflict?.reason).toContain(
      "count exited 137 after its time limit",
    );
    expect(claimStageAttempt(blueprint, paused, "verify", claimFor("claim-two"), LATER).kind).toBe(
      "conflicted",
    );
  });

  test("fail reconciles a paused attempt and spends it from the retry budget", () => {
    const paused = conflictedState(PASSED);
    const reconciled = transitionBlueprintRun(
      blueprint,
      paused,
      { type: "fail_stage", stageId: "verify", error: "count wrote once; not rerun" },
      LATER,
    );
    if (!reconciled.ok) throw new Error(reconciled.message);
    // maxRetries 0: the paused attempt was the only one, so none is refunded.
    expect(reconciled.state.stages.verify).toMatchObject({ status: "exhausted", attempts: 1 });
    expect(
      claimStageAttempt(blueprint, reconciled.state, "verify", claimFor("claim-two"), LATER),
    ).toMatchObject({ kind: "refused" });

    const roomy = blueprintWith(1);
    const second = transitionBlueprintRun(
      roomy,
      {
        ...paused,
        blueprintHash: createBlueprintRun(roomy, { runId: "x", now: NOW }).blueprintHash,
      },
      { type: "fail_stage", stageId: "verify", error: "count wrote once; retry" },
      LATER,
    );
    if (!second.ok) throw new Error(second.message);
    expect(second.state.stages.verify).toMatchObject({ status: "retry_waiting", attempts: 1 });
    const retried = claimStageAttempt(roomy, second.state, "verify", claimFor("claim-two"), LATER);
    expect(retried.kind === "claimed" && retried.attempt).toBe(2);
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

  test("a stage that blocked the run meanwhile pauses the other attempt", () => {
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
    expect(settled.state.stages["verify-a"]).toMatchObject({
      status: "running",
      attempt: 1,
      startedAt: NOW,
      claim: { id: "claim-a", conflict: { at: LATER } },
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

  test("attempt ids keep valid stage ids and bound long ones stably", () => {
    const claimId = "0123abcd-0123-4abc-8def-0123456789ab";
    expect(attemptId("verify", 2, claimId)).toBe(`verify:2:${claimId}`);
    const long = Array.from({ length: 40 }, (_, i) => `step${i}`).join("-");
    const other = `${long}-x`;
    expect(StageIdSchema.safeParse(long).success).toBe(true);
    const bounded = attemptId(long, 21, claimId);
    expect(ATTEMPT_ID_RE.test(bounded)).toBe(true);
    expect(bounded).toBe(attemptId(long, 21, claimId));
    expect(bounded).not.toBe(attemptId(other, 21, claimId));
    expect(bounded.startsWith(`${long.slice(0, 32)}.`)).toBe(true);
    expect(bounded.endsWith(`:21:${claimId}`)).toBe(true);
    // The shortened stage part has a "." no kebab-case stage id can contain.
    expect(StageIdSchema.safeParse(bounded.split(":")[0]).success).toBe(false);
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

// The fixture owns its crash. Never signal a PID read from a file: the test
// can observe an empty file before the writer finishes, and Number("") is 0.
function checkScript(effect: "before-barrier" | "after-barrier"): string {
  const append = 'appendFileSync("counter", "x\\n");';
  return [
    'import { appendFileSync, existsSync, writeFileSync } from "node:fs";',
    effect === "before-barrier" ? append : "",
    'writeFileSync("attempt-id", process.env.ENGINE_RUN_ATTEMPT_ID ?? "");',
    'writeFileSync("check.ready", "");',
    'while (!existsSync("go")) {',
    '  if (existsSync("crash")) process.kill(process.pid, "SIGKILL");',
    "  await Bun.sleep(10);",
    "}",
    effect === "after-barrier" ? append : "",
  ].join("\n");
}

async function waitForFile(path: string): Promise<void> {
  const until = Date.now() + 10_000;
  while (!existsSync(path)) {
    if (Date.now() > until) throw new Error(`missing test fixture: ${path}`);
    await Bun.sleep(10);
  }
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

// The verify claim once its check process is registered and the check runs.
async function runningClaim(dir: string): Promise<AttemptClaim> {
  await waitForFile(join(dir, "check.ready"));
  const loaded = await loadRunState(join(dir, "state.json"));
  const stage = loaded.ok ? loaded.state.stages.verify : undefined;
  const claim = stage?.status === "running" ? stage.claim : undefined;
  if (!claim?.checkPid) throw new Error("the running check is not registered on its claim");
  return claim;
}

// Simulate a crash of the runner and its check, then wait until every process
// the claim names is gone. On Windows the registered gate outlives the check
// by a moment.
async function killRunner(dir: string, runner: ReturnType<typeof spawnCli>): Promise<void> {
  const claim = await runningClaim(dir);
  runner.proc.kill("SIGKILL");
  await writeFile(join(dir, "crash"), "");
  await runner.result;
  while (ownerActivity(claim) !== "gone") await Bun.sleep(10);
  await rm(join(dir, "crash"));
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
      const verify = ["run-checks", ...args, "--stage", "verify", "--json"];
      const runner = spawnCli(verify, dir);
      const claim = await runningClaim(dir);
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

  test("an approval during the check pauses the attempt until a person reconciles it", async () => {
    await withTempDir(async (dir) => {
      const args = await setup(dir, 1, "before-barrier");
      const json = [...args, "--json"];
      const statePath = join(dir, "state.json");
      const runner = spawnCli(["run-checks", ...json, "--stage", "verify"], dir);
      await waitForFile(join(dir, "check.ready"));
      expect(await counterLines(dir)).toBe(1);

      // A person approves the gate while the check is still running.
      const gate = await runCli(["start", ...json, "--stage", "review"], dir);
      // Exit 2 means the gate now awaits a decision.
      expect(gate.exitCode, gate.stderr).toBe(2);
      const token = JSON.parse(gate.stdout).state.stages.review.approvalToken;
      const approval = await runCli(
        [
          "approve",
          ...json,
          "--stage",
          "review",
          "--decision",
          "approved",
          "--approver",
          "alice",
          "--token",
          token,
          "--reason",
          "reviewed",
        ],
        dir,
      );
      expect(approval.exitCode, approval.stderr).toBe(0);
      await writeFile(join(dir, "go"), "");

      const first = await runner.result;
      expect(first.exitCode).toBe(1);
      expect(JSON.parse(first.stderr).code).toBe("STATE_CONFLICT");
      const paused = await loadRunState(statePath);
      if (!paused.ok) throw new Error(paused.errors.join("\n"));
      expect(paused.state.stages.review?.status).toBe("approved");
      expect(paused.state.stages.verify).toMatchObject({
        status: "running",
        attempt: 1,
        claim: { conflict: { reason: expect.stringContaining("effects may have happened") } },
      });

      // Restarted runners refuse, even with the owner gone, and change nothing.
      for (let restart = 0; restart < 2; restart++) {
        const again = await runCli(["run-checks", ...json, "--stage", "verify"], dir);
        expect(again.exitCode).toBe(1);
        expect(JSON.parse(again.stderr).code).toBe("STATE_CONFLICT");
        expect(await counterLines(dir)).toBe(1);
        expect(await loadRunState(statePath)).toEqual(paused);
      }

      // `complete` cannot close it: the paused checks' results were discarded.
      const completed = await runCli(["complete", ...json, "--stage", "verify"], dir);
      expect(completed.exitCode).toBe(1);
      expect(JSON.parse(completed.stderr).code).toBe("CHECKS_INCOMPLETE");
      expect(await loadRunState(statePath)).toEqual(paused);

      // A person records what the paused attempt did; that spends attempt 1.
      const reconciled = await runCli(
        ["fail", ...json, "--stage", "verify", "--error", "counter written once; retrying"],
        dir,
      );
      expect(reconciled.exitCode, reconciled.stderr).toBe(0);
      expect(JSON.parse(reconciled.stdout).state.stages.verify).toMatchObject({
        status: "retry_waiting",
        attempts: 1,
      });

      // The one remaining attempt runs the check exactly once more.
      const retried = await runCli(["run-checks", ...json, "--stage", "verify"], dir);
      expect(retried.exitCode, retried.stderr).toBe(0);
      expect(await counterLines(dir)).toBe(2);
      const done = await loadRunState(statePath);
      if (!done.ok) throw new Error(done.errors.join("\n"));
      expect(done.state.stages.verify).toMatchObject({ status: "completed", attempts: 2 });
      expect(done.state.stages.review?.status).toBe("approved");
      expect(done.state.history.filter((entry) => entry.event === "record_approval")).toHaveLength(
        1,
      );
    });
  }, 30_000);
});

// The Windows check gate. Its inner argv is portable here, so every OS runs it.
describe("the runtime check gate", () => {
  test("a numeric exit alone cannot settle an interrupted Windows check", () => {
    const nonce = "test-nonce";
    const owner = "\ntest-nonce:exit:7\n";
    const gate = "\ntest-nonce:gate:7\n";
    for (const stderr of ["", owner, gate, `${owner}\nother:gate:7\n`, owner + gate.slice(0, -1)]) {
      expect(() => verifyWindowsCheckCompletion(stderr, nonce, 7)).toThrow("completion");
    }
    expect(() => verifyWindowsCheckCompletion(owner + gate, nonce, 1)).toThrow("completion");
    expect(() => verifyWindowsCheckCompletion("", nonce, 0)).toThrow("completion");
    const output = "ordinary data\r\n[engine] check killed at its time limit\n";
    expect(verifyWindowsCheckCompletion(output + owner + gate, nonce, 7)).toEqual({
      stderr: output,
      timedOut: false,
    });
    expect(
      verifyWindowsCheckCompletion("\ntest-nonce:exit:0\n\ntest-nonce:gate:0\n", nonce, 0),
    ).toEqual({
      stderr: "",
      timedOut: false,
    });
    const timeout = "\ntest-nonce:timeout:1\n\ntest-nonce:gate:1\n";
    expect(verifyWindowsCheckCompletion(`partial${timeout}`, nonce, 1)).toEqual({
      stderr: "partial",
      timedOut: true,
    });
  });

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

const windows = process.platform === "win32";
describe(windows ? "Windows check lifetime" : "POSIX check lifetime", () => {
  function pair(command: string, timeoutSeconds: number): Blueprint {
    return BlueprintSchema.parse({
      version: 1,
      name: "lifetime",
      description: "Two checks on the same claimed attempt",
      stages: [
        {
          id: "verify",
          kind: "verify",
          checks: [
            { id: "first", command, timeoutSeconds },
            { id: "second", command: "echo next>>counter" },
          ],
        },
      ],
    });
  }

  test.if(windows)(
    "stderr text cannot turn an exit 7 into a timeout",
    async () => {
      await withTempDir(async (dir) => {
        const stderr = "ordinary output\r\n[engine] check killed at its time limit\n";
        await writeFile(
          join(dir, "ordinary.ts"),
          `await Bun.write(Bun.stderr, ${JSON.stringify(stderr)}); process.exit(7);`,
        );
        const bp = pair("bun ordinary.ts", 3);
        const results = await runStageChecks(bp, firstStage(bp), { cwd: dir });
        expect(results[0]).toMatchObject({ exitCode: 7, timedOut: false, stdout: "", stderr });
        expect(results[1]).toMatchObject({ exitCode: 0, timedOut: false, stderr: "" });
        expect(await counterLines(dir)).toBe(1);
      });
    },
    20_000,
  );

  test(
    "an exited shell with an inherited pipe fails at the deadline before its child can act",
    async () => {
      await withTempDir(async (dir) => {
        if (windows) {
          await writeFile(
            join(dir, "late.ts"),
            'import { writeFileSync } from "node:fs";\nconsole.log("started");\nawait Bun.sleep(2000);\nwriteFileSync("counter", "late");',
          );
        }
        const bp = pair(
          windows
            ? 'start "" /b bun late.ts'
            : "echo started; (sleep 2; echo late >> counter) & exit 0",
          1,
        );
        const start = Date.now();
        const results = await runStageChecks(bp, firstStage(bp), { cwd: dir });
        expect(results[0]?.stdout).toContain("started");
        expect(results).toHaveLength(1);
        expect(results[0]?.timedOut).toBe(true);
        expect(results[0]?.exitCode).not.toBe(0);
        expect(Date.now() - start).toBeLessThan(windows ? 10_000 : 5000);
        await Bun.sleep(windows ? 2200 : Math.max(0, 2300 - (Date.now() - start)));
        expect(await counterLines(dir)).toBe(0);
      });
    },
    windows ? 15_000 : 10_000,
  );

  test.skipIf(windows)(
    "an interrupted check does not launch the next command",
    async () => {
      await withTempDir(async (dir) => {
        const bp = pair("kill -TERM $$", 3);
        const results = await runStageChecks(bp, firstStage(bp), { cwd: dir });
        expect(results).toHaveLength(1);
        expect(results[0]?.exitCode).not.toBe(0);
        expect(results[0]?.timedOut).toBe(false);
        expect(await counterLines(dir)).toBe(0);
      });
    },
    10_000,
  );

  test("a clean background child finishes before the next check runs once", async () => {
    await withTempDir(async (dir) => {
      if (windows) {
        await writeFile(
          join(dir, "first.ts"),
          'import { appendFileSync } from "node:fs";\nawait Bun.sleep(300);\nappendFileSync("counter", "first\\n");',
        );
      }
      const bp = pair(
        windows
          ? 'start "" /b bun first.ts >NUL 2>&1'
          : "(sleep 0.3; echo first >> counter) >/dev/null 2>&1 & exit 0",
        3,
      );
      const results = await runStageChecks(bp, firstStage(bp), { cwd: dir });
      expect(results.map((result) => result.exitCode)).toEqual([0, 0]);
      const lines = await readFile(join(dir, "counter"), "utf8");
      expect(windows ? lines.replaceAll("\r\n", "\n") : lines).toBe("first\nnext\n");
    });
  }, 10_000);

  test("when the CLI dies the check stays claimed until background work reaches the limit", async () => {
    await withTempDir(async (dir) => {
      const path = join(dir, "lifetime.json");
      if (windows) {
        await writeFile(
          join(dir, "wait.ts"),
          'import { existsSync, writeFileSync } from "node:fs";\nwhile (!existsSync("release")) await Bun.sleep(50);\nwriteFileSync("exited", "done");',
        );
      }
      const bp = pair(
        windows
          ? 'start "" /b bun child.ts >NUL 2>&1 && bun wait.ts'
          : "bun child.ts >/dev/null 2>&1 & while [ ! -f release ]; do sleep 0.05; done; echo done > exited; exit 0",
        3,
      );
      await writeFile(path, JSON.stringify(bp));
      await writeFile(
        join(dir, "child.ts"),
        [
          'import { writeFileSync } from "node:fs";',
          'writeFileSync("check.ready", "");',
          "await Bun.sleep(3800);",
          'writeFileSync("counter", "late\\n");',
        ].join("\n"),
      );
      const args = [
        "--repo",
        dir,
        "--blueprint",
        path,
        "--state",
        join(dir, "state.json"),
        "--json",
      ];
      expect((await runCli(["init", ...args], dir)).exitCode).toBe(0);
      const stage = [...args, "--stage", "verify"];
      const runner = spawnCli(["run-checks", ...stage], dir);
      try {
        const claim = await runningClaim(dir);
        const started = Date.now();
        runner.proc.kill("SIGKILL");
        await runner.result;
        await writeFile(join(dir, "release"), "");
        await waitForFile(join(dir, "exited"));
        for (const operation of [["run-checks"], ["complete"], ["fail", "--error", "manual"]]) {
          const held = await runCli([...operation, ...stage], dir);
          expect(JSON.parse(held.stderr).code).toBe("STAGE_CLAIMED");
        }
        await Bun.sleep(Math.max(0, 4200 - (Date.now() - started)));
        expect(ownerActivity(claim)).toBe("gone");
        expect(await counterLines(dir)).toBe(0);
        const abandoned = await runCli(["run-checks", ...stage], dir);
        expect(JSON.parse(abandoned.stderr).code).toBe("ATTEMPT_ABANDONED");
        expect(await counterLines(dir)).toBe(0);
      } finally {
        await writeFile(join(dir, "release"), "");
      }
    });
  }, 15_000);

  function firstStage(blueprint: Blueprint) {
    const stage = blueprint.stages[0];
    if (!stage) throw new Error("no stage");
    return stage;
  }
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
