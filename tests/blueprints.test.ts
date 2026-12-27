import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { claimStageAttempt, settleStageAttempt } from "../src/lib/blueprint-attempts.ts";
import {
  assertNoBypassFlags,
  createBlueprintRun,
  discoverBlueprints,
  evaluateBlueprintRun,
  loadBlueprintFile,
  loadRunState,
  parseBlueprintText,
  runStageChecks,
  saveRunState,
  selectBlueprint,
  transitionBlueprintRun,
} from "../src/lib/blueprints.ts";
import { type Blueprint, BlueprintSchema } from "../src/schemas/blueprint.ts";

const ROOT = resolve(import.meta.dir, "..");
const CLI_SCRIPT = resolve(ROOT, "src", "scripts", "blueprints.ts");

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "engine-blueprints-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Claim, run and settle one attempt in memory, as run-checks does under its lock.
async function runChecksInMemory(
  blueprint: Blueprint,
  state: ReturnType<typeof createBlueprintRun>,
  stageId: string,
): Promise<ReturnType<typeof createBlueprintRun>> {
  const now = "2026-12-14T18:01:00Z";
  const claim = {
    id: "in-memory-claim",
    owner: { pid: process.pid, host: hostname() },
    revision: null,
    claimedAt: now,
  };
  const claimed = claimStageAttempt(blueprint, state, stageId, claim, now);
  if (claimed.kind !== "claimed") throw new Error(`claim ${claimed.kind}`);
  const stage = blueprint.stages.find((item) => item.id === stageId);
  if (!stage) throw new Error(`unknown stage ${stageId}`);
  const results = await runStageChecks(blueprint, stage, { cwd: ROOT });
  const settled = settleStageAttempt(
    blueprint,
    claimed.state,
    claimed.state,
    stageId,
    claim.id,
    results,
    now,
  );
  if (settled.kind !== "settled") throw new Error(`settle ${settled.kind}`);
  return settled.state;
}

async function runCli(
  args: readonly string[],
  cwd: string = ROOT,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", CLI_SCRIPT, ...args], {
    cwd,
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

const VALID_BLUEPRINT_YAML = `
version: 1
name: sample-feature
description: Sample YAML feature blueprint.
skills:
  - build
  - land
defaults:
  maxRetries: 2
  timeoutSeconds: 60
stages:
  - id: plan
    kind: plan
    title: Plan work
  - id: implement
    kind: implement
    needs:
      - plan
    maxRetries: 1
  - id: verify
    kind: verify
    needs:
      - implement
    maxRetries: 1
    checks:
      - id: pass-check
        command: "true"
  - id: approve-pr
    kind: approve
    needs:
      - verify
    prompt: Approve PR before landing
    approvers:
      - alice
      - bob
    requireReason: true
  - id: land
    kind: land
    needs:
      - approve-pr
`;

const VALID_BLUEPRINT_JSON = JSON.stringify(
  {
    version: 1,
    name: "sample-bugfix",
    description: "Sample JSON bugfix blueprint.",
    skills: ["build"],
    stages: [
      { id: "reproduce", kind: "plan", maxRetries: 0 },
      { id: "fix", kind: "implement", maxRetries: 2 },
      {
        id: "verify",
        kind: "verify",
        checks: [{ id: "check", command: "true" }],
      },
      {
        id: "approve-fix",
        kind: "approve",
        prompt: "Approve bugfix",
      },
      { id: "land", kind: "land" },
    ],
  },
  null,
  2,
);

function mustParseBlueprint(text: string, format: "json" | "yaml"): Blueprint {
  const result = parseBlueprintText(text, format);
  if (!result.ok) {
    throw new Error(`expected valid blueprint, got:\n${result.errors.join("\n")}`);
  }
  return result.blueprint;
}

describe("Blueprint parsing (JSON and YAML)", () => {
  test("parses valid YAML blueprint using Bun.YAML", () => {
    const result = parseBlueprintText(VALID_BLUEPRINT_YAML, "yaml");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.blueprint.name).toBe("sample-feature");
    expect(result.blueprint.stages.map((s) => s.id)).toEqual([
      "plan",
      "implement",
      "verify",
      "approve-pr",
      "land",
    ]);
    expect(result.hash).toMatch(/^[a-f0-9]{64}$/);
  });

  test("parses valid JSON blueprint", () => {
    const result = parseBlueprintText(VALID_BLUEPRINT_JSON, "json");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.blueprint.name).toBe("sample-bugfix");
    expect(result.blueprint.stages.length).toBe(5);
  });

  test("fails loudly on malformed JSON and YAML syntax", () => {
    const badJson = parseBlueprintText("{ broken json", "json");
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.errors[0]).toContain("JSON parse error");

    const badYaml = parseBlueprintText("version: 1\nstages: [unclosed", "yaml");
    expect(badYaml.ok).toBe(false);
    if (!badYaml.ok) expect(badYaml.errors[0]).toContain("YAML parse error");

    const empty = parseBlueprintText("   ", "yaml");
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.errors[0]).toContain("empty");
  });

  test("fails loudly on unsupported file extension", async () => {
    const res = await loadBlueprintFile("/tmp/workflow.toml");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors[0]).toContain("unsupported blueprint file extension");
  });
});

describe("Blueprint schema validation & graph invariants", () => {
  test("rejects wrong schema version", () => {
    const res = BlueprintSchema.safeParse({
      version: 2,
      name: "bad-version",
      description: "Wrong version",
      stages: [{ id: "plan", kind: "plan" }],
    });
    expect(res.success).toBe(false);
  });

  test("rejects verify stage with empty or missing checks", () => {
    const missing = BlueprintSchema.safeParse({
      version: 1,
      name: "no-checks",
      description: "Verify without checks",
      stages: [{ id: "verify", kind: "verify" }],
    });
    expect(missing.success).toBe(false);

    const empty = BlueprintSchema.safeParse({
      version: 1,
      name: "empty-checks",
      description: "Verify with empty checks",
      stages: [{ id: "verify", kind: "verify", checks: [] }],
    });
    expect(empty.success).toBe(false);
  });

  test("structurally rejects bypass or auto-approve fields on approve stages", () => {
    for (const extra of [
      { skip: true },
      { allowSkip: true },
      { autoApprove: true },
      { bypass: true },
      { maxRetries: 1 },
    ]) {
      const res = BlueprintSchema.safeParse({
        version: 1,
        name: "bad-approve",
        description: "Attempted bypass field",
        stages: [
          {
            id: "approve-pr",
            kind: "approve",
            prompt: "Approve?",
            ...extra,
          },
        ],
      });
      expect(res.success).toBe(false);
    }
  });

  test("accepts optional stage role and paths and rejects traversal or approval-stage scopes", async () => {
    const valid = parseBlueprintText(
      JSON.stringify({
        version: 1,
        name: "scoped-feature",
        description: "Scoped parallel work",
        stages: [
          {
            id: "impl-a",
            kind: "implement",
            needs: [],
            role: "writer",
            paths: ["src/lib/a.ts", "tests/a.test.ts"],
          },
          {
            id: "rev-a",
            kind: "review",
            needs: [],
            role: "read-only",
            paths: ["src/lib/a.ts"],
          },
          {
            id: "verify-a",
            kind: "verify",
            needs: ["impl-a"],
            role: "read-only",
            checks: [{ id: "ok", command: "true" }],
          },
        ],
      }),
      "json",
    );
    expect(valid.ok).toBe(true);

    for (const badPath of [
      "../outside.ts",
      "src/../../outside.ts",
      "src/lib/../a.ts",
      "/etc/passwd",
      "C:\\temp\\a.ts",
      "\\\\server\\share\\file.ts",
    ]) {
      const bad = parseBlueprintText(
        JSON.stringify({
          version: 1,
          name: "bad-scope",
          description: "Escaping path",
          stages: [{ id: "impl", kind: "implement", paths: [badPath] }],
        }),
        "json",
      );
      expect(bad.ok).toBe(false);
    }

    // Emitted JSON Schema pattern must reject the exact same invalid paths and accept valid ones.
    const schemaJson = JSON.parse(
      await readFile(resolve(import.meta.dir, "../schemas/blueprint.schema.json"), "utf8"),
    ) as {
      properties: {
        stages: {
          items: { anyOf: Array<{ properties?: { paths?: { items?: { pattern?: string } } } }> };
        };
      };
    };
    const pathPatterns = schemaJson.properties.stages.items.anyOf
      .map((variant) => variant.properties?.paths?.items?.pattern)
      .filter((p): p is string => typeof p === "string");
    expect(pathPatterns.length).toBeGreaterThanOrEqual(2);
    for (const pattern of pathPatterns) {
      const re = new RegExp(pattern);
      for (const goodPath of [".", "./", "src/lib/a.ts", "src/lib/", ".github/workflows/ci.yml"]) {
        expect(re.test(goodPath)).toBe(true);
      }
      for (const badPath of [
        "../outside.ts",
        "src/../../outside.ts",
        "src/lib/../a.ts",
        "/etc/passwd",
        "C:\\temp\\a.ts",
        "\\\\server\\share\\file.ts",
        "   ",
        "src/\0a.ts",
      ]) {
        expect(re.test(badPath)).toBe(false);
      }
    }

    const approveWithPaths = parseBlueprintText(
      JSON.stringify({
        version: 1,
        name: "bad-approve-scope",
        description: "Approve stage must not accept role or paths",
        stages: [
          { id: "gate", kind: "approve", prompt: "Review", role: "read-only", paths: ["src"] },
        ],
      }),
      "json",
    );
    expect(approveWithPaths.ok).toBe(false);
  });

  test("rejects duplicate stage IDs and duplicate check IDs", () => {
    const dupStages = parseBlueprintText(
      JSON.stringify({
        version: 1,
        name: "dup-stages",
        description: "Duplicate stage IDs",
        stages: [
          { id: "plan", kind: "plan" },
          { id: "plan", kind: "implement" },
        ],
      }),
      "json",
    );
    expect(dupStages.ok).toBe(false);
    if (!dupStages.ok) {
      expect(dupStages.errors.some((e) => e.includes('duplicate stage id "plan"'))).toBe(true);
    }

    const dupChecks = parseBlueprintText(
      JSON.stringify({
        version: 1,
        name: "dup-checks",
        description: "Duplicate check IDs",
        stages: [
          {
            id: "verify",
            kind: "verify",
            checks: [
              { id: "lint", command: "bun run lint" },
              { id: "lint", command: "bun run lint" },
            ],
          },
        ],
      }),
      "json",
    );
    expect(dupChecks.ok).toBe(false);
    if (!dupChecks.ok) {
      expect(dupChecks.errors.some((e) => e.includes('duplicate check id "lint"'))).toBe(true);
    }
  });

  test("rejects unknown stage references, self-dependencies, and duplicate needs", () => {
    const unknownRef = parseBlueprintText(
      JSON.stringify({
        version: 1,
        name: "unknown-ref",
        description: "Unknown needs ref",
        stages: [
          { id: "plan", kind: "plan" },
          { id: "implement", kind: "implement", needs: ["ghost-stage"] },
        ],
      }),
      "json",
    );
    expect(unknownRef.ok).toBe(false);
    if (!unknownRef.ok) {
      expect(
        unknownRef.errors.some((e) => e.includes('unknown stage reference "ghost-stage"')),
      ).toBe(true);
    }

    const selfDep = parseBlueprintText(
      JSON.stringify({
        version: 1,
        name: "self-dep",
        description: "Self dependency",
        stages: [{ id: "plan", kind: "plan", needs: ["plan"] }],
      }),
      "json",
    );
    expect(selfDep.ok).toBe(false);
    if (!selfDep.ok) {
      expect(selfDep.errors.some((e) => e.includes("cannot depend on itself"))).toBe(true);
    }

    const dupNeed = parseBlueprintText(
      JSON.stringify({
        version: 1,
        name: "dup-need",
        description: "Duplicate needs ref",
        stages: [
          { id: "plan", kind: "plan" },
          { id: "implement", kind: "implement", needs: ["plan", "plan"] },
        ],
      }),
      "json",
    );
    expect(dupNeed.ok).toBe(false);
    if (!dupNeed.ok) {
      expect(dupNeed.errors.some((e) => e.includes('duplicate stage dependency "plan"'))).toBe(
        true,
      );
    }
  });

  test("rejects multi-stage dependency cycles with actionable cycle path", () => {
    const cyclic = parseBlueprintText(
      JSON.stringify({
        version: 1,
        name: "cyclic-dag",
        description: "Has a cycle",
        stages: [
          { id: "plan", kind: "plan", needs: ["review"] },
          { id: "implement", kind: "implement", needs: ["plan"] },
          { id: "review", kind: "review", needs: ["implement"] },
        ],
      }),
      "json",
    );
    expect(cyclic.ok).toBe(false);
    if (!cyclic.ok) {
      expect(cyclic.errors.some((e) => e.includes("stage dependency cycle detected:"))).toBe(true);
    }
  });
});

describe("Repository discovery and selection", () => {
  test("discovers .engine/blueprints/*.{yaml,json} and root engine.blueprints.json", async () => {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, ".engine", "blueprints"), { recursive: true });
      await writeFile(join(dir, ".engine", "blueprints", "feature.yaml"), VALID_BLUEPRINT_YAML);
      await writeFile(
        join(dir, "engine.blueprints.json"),
        JSON.stringify({
          version: 1,
          default: "sample-bugfix",
          blueprints: [JSON.parse(VALID_BLUEPRINT_JSON)],
        }),
      );

      const discovered = await discoverBlueprints(dir);
      expect(discovered.errors).toEqual([]);
      expect(discovered.blueprints.map((b) => b.blueprint.name).sort()).toEqual([
        "sample-bugfix",
        "sample-feature",
      ]);
      expect(discovered.defaultBlueprintName).toBe("sample-bugfix");

      const bySkill = await selectBlueprint(dir, { skill: "land" });
      expect(bySkill.ok).toBe(true);
      if (bySkill.ok) expect(bySkill.blueprint.name).toBe("sample-feature");

      const byDefault = await selectBlueprint(dir, { skill: "build" });
      expect(byDefault.ok).toBe(true);
      if (byDefault.ok) expect(byDefault.blueprint.name).toBe("sample-bugfix");
    });
  });

  test("fails loudly when any discovered blueprint is invalid or duplicated", async () => {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, ".engine", "blueprints"), { recursive: true });
      await writeFile(join(dir, ".engine", "blueprints", "a.yaml"), VALID_BLUEPRINT_YAML);
      await writeFile(join(dir, ".engine", "blueprints", "b.yaml"), VALID_BLUEPRINT_YAML);
      await writeFile(join(dir, ".engine", "blueprints", "broken.json"), "{ invalid");

      const discovered = await discoverBlueprints(dir);
      expect(discovered.errors.length).toBe(2);
      expect(
        discovered.errors.some((e) =>
          e.errors.some((msg) => msg.includes('duplicate blueprint name "sample-feature"')),
        ),
      ).toBe(true);
      expect(
        discovered.errors.some((e) => e.errors.some((msg) => msg.includes("JSON parse error"))),
      ).toBe(true);

      const selected = await selectBlueprint(dir, { name: "sample-feature" });
      expect(selected.ok).toBe(false);
    });
  });
});

describe("State machine preconditions, parallel DAGs, and drift protection", () => {
  test("enforces stage preconditions and prevents out-of-order starts", () => {
    const bp = mustParseBlueprint(VALID_BLUEPRINT_YAML, "yaml");
    const run = createBlueprintRun(bp, { runId: "run-1", now: "2026-12-14T18:00:00Z" });

    const initialEval = evaluateBlueprintRun(bp, run);
    expect(initialEval.ok).toBe(true);
    if (initialEval.ok) {
      expect(initialEval.next).toEqual({ kind: "run_stage", stageIds: ["plan"] });
    }

    const tooEarly = transitionBlueprintRun(bp, run, {
      type: "start_stage",
      stageId: "implement",
    });
    expect(tooEarly.ok).toBe(false);
    if (!tooEarly.ok) {
      expect(tooEarly.code).toBe("PRECONDITION_UNMET");
      expect(tooEarly.message).toContain("plan (pending)");
    }
  });

  test("reports parallel ready stages in fan-out DAG blueprints", () => {
    const bp = mustParseBlueprint(
      JSON.stringify({
        version: 1,
        name: "fanout-dag",
        description: "Parallel implementation streams.",
        stages: [
          { id: "plan", kind: "plan", needs: [] },
          { id: "frontend", kind: "implement", needs: ["plan"] },
          { id: "backend", kind: "implement", needs: ["plan"] },
          {
            id: "verify",
            kind: "verify",
            needs: ["frontend", "backend"],
            checks: [{ id: "ok", command: "true" }],
          },
        ],
      }),
      "json",
    );

    let state = createBlueprintRun(bp, { runId: "dag-1", now: "2026-12-14T18:00:00Z" });
    const s1 = transitionBlueprintRun(bp, state, { type: "start_stage", stageId: "plan" });
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;
    const s2 = transitionBlueprintRun(bp, s1.state, { type: "complete_stage", stageId: "plan" });
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;
    state = s2.state;

    const evaluated = evaluateBlueprintRun(bp, state);
    expect(evaluated.ok).toBe(true);
    if (evaluated.ok) {
      expect(evaluated.next).toEqual({ kind: "run_stage", stageIds: ["frontend", "backend"] });
    }
  });

  test("detects blueprint drift mid-run and refuses further transitions", () => {
    const bp1 = mustParseBlueprint(VALID_BLUEPRINT_JSON, "json");
    const run = createBlueprintRun(bp1, { runId: "drift-1" });

    const modified = { ...bp1, description: "Tampered description" };
    const evalDrift = evaluateBlueprintRun(modified, run);
    expect(evalDrift.ok).toBe(false);
    if (!evalDrift.ok) expect(evalDrift.code).toBe("BLUEPRINT_DRIFT");

    const transDrift = transitionBlueprintRun(modified, run, {
      type: "start_stage",
      stageId: "reproduce",
    });
    expect(transDrift.ok).toBe(false);
    if (!transDrift.ok) expect(transDrift.code).toBe("BLUEPRINT_DRIFT");
  });
});

describe("Retry cap enforcement and hard verification gates", () => {
  test("enforces maxRetries cap and transitions to exhausted when cap is hit", () => {
    const bp = mustParseBlueprint(VALID_BLUEPRINT_YAML, "yaml");
    let state = createBlueprintRun(bp, { runId: "retry-1", now: "2026-12-14T18:00:00Z" });

    // Complete plan first
    const pStart = transitionBlueprintRun(bp, state, { type: "start_stage", stageId: "plan" });
    expect(pStart.ok).toBe(true);
    if (!pStart.ok) return;
    const pDone = transitionBlueprintRun(bp, pStart.state, {
      type: "complete_stage",
      stageId: "plan",
    });
    expect(pDone.ok).toBe(true);
    if (!pDone.ok) return;
    state = pDone.state;

    // `implement` has maxRetries: 1 => maxAttempts = 2
    const imp1 = transitionBlueprintRun(bp, state, { type: "start_stage", stageId: "implement" });
    expect(imp1.ok).toBe(true);
    if (!imp1.ok) return;
    const fail1 = transitionBlueprintRun(bp, imp1.state, {
      type: "fail_stage",
      stageId: "implement",
      error: "compile failed",
    });
    expect(fail1.ok).toBe(true);
    if (!fail1.ok) return;
    expect(fail1.state.stages.implement?.status).toBe("retry_waiting");

    const evalRetry = evaluateBlueprintRun(bp, fail1.state);
    expect(evalRetry.ok).toBe(true);
    if (evalRetry.ok) {
      expect(evalRetry.next).toEqual({
        kind: "retry_stage",
        stageId: "implement",
        attempt: 2,
        maxAttempts: 2,
      });
    }

    // Attempt 2 fails -> exhausted (blocked)
    const imp2 = transitionBlueprintRun(bp, fail1.state, {
      type: "start_stage",
      stageId: "implement",
    });
    expect(imp2.ok).toBe(true);
    if (!imp2.ok) return;
    const fail2 = transitionBlueprintRun(bp, imp2.state, {
      type: "fail_stage",
      stageId: "implement",
      error: "still broken",
    });
    expect(fail2.ok).toBe(true);
    if (!fail2.ok) return;
    expect(fail2.state.stages.implement?.status).toBe("exhausted");
    expect(fail2.state.lifecycle.phase).toBe("blocked");

    // Attempt 3 is structurally refused
    const imp3 = transitionBlueprintRun(bp, fail2.state, {
      type: "start_stage",
      stageId: "implement",
    });
    expect(imp3.ok).toBe(false);
    if (!imp3.ok) expect(imp3.code).toBe("RUN_BLOCKED");
  });

  test("refuses completing a verify stage without passing results for every declared check", async () => {
    const bp = mustParseBlueprint(
      JSON.stringify({
        version: 1,
        name: "verify-hard-gate",
        description: "Hard check gate.",
        stages: [
          {
            id: "verify",
            kind: "verify",
            maxRetries: 0,
            checks: [
              { id: "pass-one", command: "true" },
              { id: "fail-one", command: "exit 1" },
            ],
          },
        ],
      }),
      "json",
    );

    const run = createBlueprintRun(bp, { runId: "verify-1" });
    const started = transitionBlueprintRun(bp, run, { type: "start_stage", stageId: "verify" });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    // Missing check results -> refused
    const incomplete = transitionBlueprintRun(bp, started.state, {
      type: "complete_stage",
      stageId: "verify",
    });
    expect(incomplete.ok).toBe(false);
    if (!incomplete.ok) expect(incomplete.code).toBe("CHECKS_INCOMPLETE");

    // Failing check result -> refused
    const failingResult = transitionBlueprintRun(bp, started.state, {
      type: "complete_stage",
      stageId: "verify",
      checkResults: [
        {
          id: "pass-one",
          command: "true",
          exitCode: 0,
          durationMs: 1,
          timedOut: false,
          stdout: "",
          stderr: "",
        },
        {
          id: "fail-one",
          command: "exit 1",
          exitCode: 1,
          durationMs: 1,
          timedOut: false,
          stdout: "",
          stderr: "boom",
        },
      ],
    });
    expect(failingResult.ok).toBe(false);
    if (!failingResult.ok) expect(failingResult.code).toBe("CHECK_FAILED");

    // Real check execution fails and hits maxRetries: 0 cap -> exhausted
    const executed = await runChecksInMemory(bp, run, "verify");
    expect(executed.stages.verify?.status).toBe("exhausted");
    expect(executed.lifecycle.phase).toBe("blocked");
  }, 15_000);
});

describe("Mandatory human approval gate non-bypassability", () => {
  async function reachApprovalGate(): Promise<{
    blueprint: Blueprint;
    state: ReturnType<typeof createBlueprintRun>;
    token: string;
  }> {
    const blueprint = mustParseBlueprint(VALID_BLUEPRINT_YAML, "yaml");
    let state = createBlueprintRun(blueprint, {
      runId: "approve-run-1",
      now: "2026-12-14T18:00:00Z",
    });

    for (const stageId of ["plan", "implement"]) {
      const s = transitionBlueprintRun(blueprint, state, { type: "start_stage", stageId });
      if (!s.ok) throw new Error(s.message);
      const c = transitionBlueprintRun(blueprint, s.state, { type: "complete_stage", stageId });
      if (!c.ok) throw new Error(c.message);
      state = c.state;
    }

    state = await runChecksInMemory(blueprint, state, "verify");

    const entered = transitionBlueprintRun(
      blueprint,
      state,
      { type: "start_stage", stageId: "approve-pr" },
      "2026-12-14T18:05:00Z",
    );
    if (!entered.ok) throw new Error(entered.message);
    const gate = entered.state.stages["approve-pr"];
    if (gate?.status !== "awaiting_approval") {
      throw new Error(`expected awaiting_approval, got ${gate?.status}`);
    }
    return { blueprint, state: entered.state, token: gate.approvalToken };
  }

  test("mission omits approval details and counts approved stages on completion", async () => {
    await withTempDir(async (dir) => {
      const { state, token } = await reachApprovalGate();
      const path = join(dir, "state.json");
      await writeFile(join(dir, "engine.blueprints.yaml"), VALID_BLUEPRINT_YAML);
      await saveRunState(path, state);
      const mission = ["mission", "--state", path, "--slots", "5", "--json"];
      const paused = await runCli(mission, dir);
      expect(paused.exitCode).toBe(2);
      expect(JSON.parse(paused.stdout)).toEqual({
        version: 1,
        phase: "approval",
        total: 5,
        completed: 3,
        running: 0,
        ready: 0,
        slots: 5,
        recommended: 0,
      });
      for (const args of [
        [
          "approve",
          "--stage",
          "approve-pr",
          "--decision",
          "approved",
          "--approver",
          "alice",
          "--token",
          token,
          "--reason",
          "Checked",
        ],
        ["start", "--stage", "land"],
        ["complete", "--stage", "land"],
      ]) {
        const result = await runCli([...args, "--state", path], dir);
        expect(result.exitCode, result.stderr).toBe(0);
      }
      expect(JSON.parse((await runCli(mission, dir)).stdout)).toMatchObject({
        phase: "completed",
        completed: 5,
        recommended: 0,
      });
    });
  }, 15_000);

  test("refuses skip_stage, complete_stage, fail_stage, and downstream start while awaiting approval", async () => {
    const { blueprint, state } = await reachApprovalGate();

    const skipApprove = transitionBlueprintRun(blueprint, state, {
      type: "skip_stage",
      stageId: "approve-pr",
    });
    expect(skipApprove.ok).toBe(false);
    if (!skipApprove.ok) expect(skipApprove.code).toBe("APPROVAL_GATE_NON_BYPASSABLE");

    const completeApprove = transitionBlueprintRun(blueprint, state, {
      type: "complete_stage",
      stageId: "approve-pr",
    });
    expect(completeApprove.ok).toBe(false);
    if (!completeApprove.ok) expect(completeApprove.code).toBe("APPROVAL_GATE_NON_BYPASSABLE");

    const failApprove = transitionBlueprintRun(blueprint, state, {
      type: "fail_stage",
      stageId: "approve-pr",
      error: "nope",
    });
    expect(failApprove.ok).toBe(false);
    if (!failApprove.ok) expect(failApprove.code).toBe("APPROVAL_GATE_NON_BYPASSABLE");

    const startLandEarly = transitionBlueprintRun(blueprint, state, {
      type: "start_stage",
      stageId: "land",
    });
    expect(startLandEarly.ok).toBe(false);
    if (!startLandEarly.ok) expect(startLandEarly.code).toBe("APPROVAL_GATE_NON_BYPASSABLE");
  }, 15_000);

  test("enforces token match, human source, approver allow-list, and required reason", async () => {
    const { blueprint, state, token } = await reachApprovalGate();

    // Wrong token
    const badToken = transitionBlueprintRun(blueprint, state, {
      type: "record_approval",
      stageId: "approve-pr",
      decision: "approved",
      approver: "alice",
      token: "0000000000000000",
      reason: "LGTM",
    });
    expect(badToken.ok).toBe(false);
    if (!badToken.ok) expect(badToken.code).toBe("APPROVAL_TOKEN_MISMATCH");

    // Non-human source
    const botSource = transitionBlueprintRun(blueprint, state, {
      type: "record_approval",
      stageId: "approve-pr",
      decision: "approved",
      approver: "alice",
      token,
      reason: "LGTM",
      source: "agent",
    });
    expect(botSource.ok).toBe(false);
    if (!botSource.ok) expect(botSource.code).toBe("APPROVAL_SOURCE_INVALID");

    // Reserved automated approver
    for (const badApprover of ["", "   ", "auto", "bot", "agent", "ci", "claude", "system"]) {
      const autoApprover = transitionBlueprintRun(blueprint, state, {
        type: "record_approval",
        stageId: "approve-pr",
        decision: "approved",
        approver: badApprover,
        token,
        reason: "LGTM",
      });
      expect(autoApprover.ok).toBe(false);
      if (!autoApprover.ok) expect(autoApprover.code).toBe("APPROVAL_APPROVER_INVALID");
    }

    // Unauthorized human approver
    const unauthorized = transitionBlueprintRun(blueprint, state, {
      type: "record_approval",
      stageId: "approve-pr",
      decision: "approved",
      approver: "mallory",
      token,
      reason: "LGTM",
    });
    expect(unauthorized.ok).toBe(false);
    if (!unauthorized.ok) expect(unauthorized.code).toBe("APPROVAL_APPROVER_UNAUTHORIZED");

    // Missing required reason
    const noReason = transitionBlueprintRun(blueprint, state, {
      type: "record_approval",
      stageId: "approve-pr",
      decision: "approved",
      approver: "alice",
      token,
    });
    expect(noReason.ok).toBe(false);
    if (!noReason.ok) expect(noReason.code).toBe("APPROVAL_REASON_REQUIRED");

    // Rejection blocks run permanently
    const rejected = transitionBlueprintRun(blueprint, state, {
      type: "record_approval",
      stageId: "approve-pr",
      decision: "rejected",
      approver: "bob",
      token,
      reason: "Missing migration guard",
    });
    expect(rejected.ok).toBe(true);
    if (rejected.ok) {
      expect(rejected.state.stages["approve-pr"]?.status).toBe("rejected");
      expect(rejected.state.lifecycle.phase).toBe("blocked");
      const landBlocked = transitionBlueprintRun(blueprint, rejected.state, {
        type: "start_stage",
        stageId: "land",
      });
      expect(landBlocked.ok).toBe(false);
      if (!landBlocked.ok) expect(landBlocked.code).toBe("RUN_BLOCKED");
    }

    // Valid approval unlocks `land` and completes run
    const approved = transitionBlueprintRun(blueprint, state, {
      type: "record_approval",
      stageId: "approve-pr",
      decision: "approved",
      approver: "alice",
      token,
      reason: "Checked diff and green tests",
    });
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;
    expect(approved.state.stages["approve-pr"]?.status).toBe("approved");

    const landStart = transitionBlueprintRun(blueprint, approved.state, {
      type: "start_stage",
      stageId: "land",
    });
    expect(landStart.ok).toBe(true);
    if (!landStart.ok) return;
    const landDone = transitionBlueprintRun(blueprint, landStart.state, {
      type: "complete_stage",
      stageId: "land",
    });
    expect(landDone.ok).toBe(true);
    if (!landDone.ok) return;
    expect(landDone.state.lifecycle.phase).toBe("completed");
  }, 15_000);

  test("rejects bypass flags in CLI argument guard", () => {
    for (const flag of [
      "--skip-approval",
      "--skip-gate",
      "--auto-approve",
      "--bypass",
      "--force",
      "--yes",
      "-y",
    ]) {
      expect(assertNoBypassFlags(["start", "--stage", "approve-pr", flag])).not.toBeNull();
    }
    expect(assertNoBypassFlags(["start", "--stage", "plan", "--json"])).toBeNull();
  });
});

describe("CLI end-to-end workflow and run-state persistence", () => {
  for (const decision of ["approved", "rejected"] as const) {
    test(`run-checks preserves a concurrent ${decision} decision`, async () => {
      await withTempDir(async (dir) => {
        const state = join(dir, "state.json");
        const blueprint = join(dir, "parallel.json");
        await writeFile(
          blueprint,
          JSON.stringify({
            version: 1,
            name: "parallel",
            description: "Review while verification runs.",
            skills: ["build"],
            stages: [
              {
                id: "verify",
                kind: "verify",
                needs: [],
                checks: [{ id: "check", command: "bun decide.ts" }],
              },
              {
                id: "review",
                kind: "approve",
                needs: [],
                prompt: "Approve?",
                approvers: ["alice"],
              },
              { id: "land", kind: "land", needs: ["verify", "review"] },
            ],
          }),
        );
        const args = ["--repo", dir, "--blueprint", blueprint, "--state", state, "--json"];
        expect((await runCli(["init", ...args], dir)).exitCode).toBe(0);
        await runCli(["start", ...args, "--stage", "verify"], dir);
        const gate = await runCli(["start", ...args, "--stage", "review"], dir);
        const token = JSON.parse(gate.stdout).state.stages.review.approvalToken;
        const approval = [
          "approve",
          ...args,
          "--stage",
          "review",
          "--decision",
          decision,
          "--approver",
          "alice",
          "--token",
          token,
          "--reason",
          "reviewed",
        ];
        // Invoke a second writer inside the check so the interleaving needs no timer.
        await writeFile(
          join(dir, "decide.ts"),
          `Bun.spawnSync(${JSON.stringify(["bun", CLI_SCRIPT, ...approval])});`,
        );
        const checks = await runCli(["run-checks", ...args, "--stage", "verify"], dir);
        const saved = await loadRunState(state);
        if (!saved.ok) throw new Error(saved.errors.join("\n"));
        expect(saved.state.stages.review?.status).toBe(decision);
        expect(
          saved.state.history.filter((entry) => entry.event === "record_approval"),
        ).toHaveLength(1);
        expect(checks.exitCode).toBe(1);
        expect(JSON.parse(checks.stderr).code).toBe("STATE_CONFLICT");
        expect((await runCli(approval, dir)).exitCode).toBe(1);
        expect((await runCli(["init", ...args], dir)).exitCode).toBe(1);
        expect(await loadRunState(state)).toEqual(saved);
        if (decision === "rejected") {
          expect(saved.state.lifecycle.phase).toBe("blocked");
          expect((await runCli(["start", ...args, "--stage", "land"], dir)).exitCode).toBe(1);
        } else {
          // Contract: the check may have acted before the approval landed, so
          // the attempt pauses instead of rerunning. Restarted runners refuse
          // until a person records the outcome with `fail`, which spends the
          // attempt from the budget (none left here, so verify is exhausted).
          for (let restart = 0; restart < 2; restart++) {
            const again = await runCli(["run-checks", ...args, "--stage", "verify"], dir);
            expect(again.exitCode).toBe(1);
            expect(JSON.parse(again.stderr).code).toBe("STATE_CONFLICT");
            expect(await loadRunState(state)).toEqual(saved);
          }
          const reconciled = await runCli(
            ["fail", ...args, "--stage", "verify", "--error", "check acted during approval"],
            dir,
          );
          expect(JSON.parse(reconciled.stdout).state.stages.verify.status).toBe("exhausted");
          expect((await runCli(["run-checks", ...args, "--stage", "verify"], dir)).exitCode).toBe(
            1,
          );
          expect((await runCli(["start", ...args, "--stage", "land"], dir)).exitCode).toBe(1);
        }
      });
    }, 15_000);
  }

  test("mission prioritizes gates and serializes shared decisions", async () => {
    await withTempDir(async (dir) => {
      for (const kind of ["approve", "land", "plan"]) {
        const state = join(dir, `${kind}.json`);
        const first =
          kind === "approve"
            ? { id: "gate", kind, prompt: "Human decision" }
            : { id: "owner", kind };
        await writeFile(
          join(dir, "engine.blueprints.json"),
          JSON.stringify({
            version: 1,
            name: "pilot",
            description: "Two roots",
            stages: [first, { id: "review", kind: "review", needs: [] }],
          }),
        );
        const init = await runCli(["init", "--blueprint", "pilot", "--state", state], dir);
        expect(init.exitCode, init.stderr).toBe(0);
        const result = await runCli(["mission", "--state", state, "--slots", "5", "--json"], dir);
        expect(result.exitCode).toBe(kind === "approve" ? 2 : 0);
        expect(JSON.parse(result.stdout)).toMatchObject(
          kind === "approve"
            ? { phase: "approval", ready: 0, recommended: 0 }
            : { phase: "ready", ready: 2, recommended: 1 },
        );
      }
    });
  });

  test("mission caps parallel work by free slots without changing the run", async () => {
    await withTempDir(async (dir) => {
      const state = join(dir, "run.json");
      const shared = ["--state", state, "--json"];
      await writeFile(
        join(dir, "engine.blueprints.json"),
        JSON.stringify({
          version: 1,
          name: "pilot",
          description: "Review the same revision on two platforms.",
          stages: [
            { id: "setup", kind: "plan" },
            { id: "mac", kind: "review", needs: ["setup"], maxRetries: 1 },
            { id: "windows", kind: "review", needs: ["setup"] },
            { id: "release", kind: "land", needs: ["mac", "windows"] },
          ],
        }),
      );
      const invoke = async (...args: string[]) => {
        const result = await runCli([...args, ...shared], dir);
        expect(result.exitCode, result.stderr).toBe(0);
        return JSON.parse(result.stdout);
      };
      await invoke("init", "--blueprint", "pilot");
      expect(await invoke("mission", "--slots", "10")).toMatchObject({ ready: 1, recommended: 1 });
      await invoke("start", "--stage", "setup");
      expect(await invoke("mission", "--slots", "10")).toMatchObject({
        phase: "running",
        running: 1,
        recommended: 0,
      });
      await invoke("complete", "--stage", "setup");
      const before = await readFile(state, "utf8");
      for (const slots of [0, 1, 3, 5, 10, 100]) {
        expect(await invoke("mission", "--slots", String(slots))).toEqual({
          version: 1,
          phase: slots ? "ready" : "capacity",
          total: 4,
          completed: 1,
          running: 0,
          ready: 2,
          slots,
          recommended: Math.min(slots, 2),
        });
      }
      for (const args of [[], ["--slots", "101"], ["--slots", "1.5"], ["--slots", "-1"]]) {
        const result = await runCli(["mission", ...args, ...shared], dir);
        expect(result.exitCode).toBe(1);
        expect(result.stdout).toBe("");
      }
      expect(await readFile(state, "utf8")).toBe(before);
      for (const phase of ["retry", "blocked"]) {
        await invoke("start", "--stage", "mac");
        await runCli(["fail", "--stage", "mac", "--error", "details", ...shared], dir);
        const result = await runCli(["mission", "--slots", "5", ...shared], dir);
        expect(result.exitCode).toBe(phase === "blocked" ? 1 : 0);
        expect(JSON.parse(result.stdout)).toMatchObject({ phase, recommended: 0 });
        expect(result.stdout).not.toContain("details");
      }
    });
  }, 30000);

  test("drives full blueprint lifecycle via CLI including exit code 2 at approval gate", async () => {
    await withTempDir(async (dir) => {
      await mkdir(join(dir, ".engine", "blueprints"), { recursive: true });
      const bpPath = join(dir, ".engine", "blueprints", "sample.yaml");
      await writeFile(bpPath, VALID_BLUEPRINT_YAML);
      const statePath = join(dir, ".engine", "runs", "test-run.json");

      const disc = await runCli(["discover", "--repo", dir, "--json"], dir);
      expect(disc.exitCode).toBe(0);
      expect(JSON.parse(disc.stdout).blueprints.length).toBe(1);

      const val = await runCli(["validate", bpPath, "--json"], dir);
      expect(val.exitCode).toBe(0);

      const init = await runCli(
        ["init", "--repo", dir, "--blueprint", "sample-feature", "--state", statePath, "--json"],
        dir,
      );
      expect(init.exitCode).toBe(0);

      // Refuses forbidden bypass flags
      const bypass = await runCli(
        ["start", "--repo", dir, "--state", statePath, "--stage", "approve-pr", "--skip-approval"],
        dir,
      );
      expect(bypass.exitCode).toBe(1);
      expect(bypass.stderr).toContain("refused forbidden bypass flag");

      // Advance plan -> implement -> verify
      for (const stage of ["plan", "implement"]) {
        expect(
          (await runCli(["start", "--repo", dir, "--state", statePath, "--stage", stage], dir))
            .exitCode,
        ).toBe(0);
        expect(
          (await runCli(["complete", "--repo", dir, "--state", statePath, "--stage", stage], dir))
            .exitCode,
        ).toBe(0);
      }

      const verifyRes = await runCli(
        ["run-checks", "--repo", dir, "--state", statePath, "--stage", "verify", "--json"],
        dir,
      );
      expect(verifyRes.exitCode).toBe(0);

      // Enter approval gate -> exit code 2
      const gateRes = await runCli(
        ["start", "--repo", dir, "--state", statePath, "--stage", "approve-pr", "--json"],
        dir,
      );
      expect(gateRes.exitCode).toBe(2);
      const gateJson = JSON.parse(gateRes.stdout) as {
        next: { kind: string; approvalToken: string };
      };
      expect(gateJson.next.kind).toBe("await_approval");
      const token = gateJson.next.approvalToken;
      expect(token).toMatch(/^[a-f0-9]{16}$/);

      // Status also exits 2 while awaiting approval
      const statusPaused = await runCli(["status", "--repo", dir, "--state", statePath], dir);
      expect(statusPaused.exitCode).toBe(2);

      // Approve with token, then land
      const approved = await runCli(
        [
          "approve",
          "--repo",
          dir,
          "--state",
          statePath,
          "--stage",
          "approve-pr",
          "--decision",
          "approved",
          "--approver",
          "alice",
          "--token",
          token,
          "--reason",
          "All checks verified",
        ],
        dir,
      );
      expect(approved.exitCode).toBe(0);

      expect(
        (await runCli(["start", "--repo", dir, "--state", statePath, "--stage", "land"], dir))
          .exitCode,
      ).toBe(0);
      expect(
        (await runCli(["complete", "--repo", dir, "--state", statePath, "--stage", "land"], dir))
          .exitCode,
      ).toBe(0);

      const finalState = await loadRunState(statePath);
      expect(finalState.ok).toBe(true);
      if (finalState.ok) {
        expect(finalState.state.lifecycle.phase).toBe("completed");
      }

      // Corrupt state file fails loudly on reload
      await writeFile(statePath, JSON.stringify({ broken: true }));
      const corrupt = await loadRunState(statePath);
      expect(corrupt.ok).toBe(false);

      // Atomic save roundtrip
      if (finalState.ok) {
        await saveRunState(statePath, finalState.state);
        const reloaded = await loadRunState(statePath);
        expect(reloaded.ok).toBe(true);
      }
    });
  }, 15_000);
});

describe("Documented reference templates in docs/blueprints.md", () => {
  async function extractTemplates(): Promise<
    Map<string, { format: "json" | "yaml"; body: string }>
  > {
    const markdown = await readFile(resolve(ROOT, "docs", "blueprints.md"), "utf8");
    const found = new Map<string, { format: "json" | "yaml"; body: string }>();
    const pattern =
      /<!--\s*blueprint-template:\s*([a-z0-9-]+)\s*-->\s*```(yaml|json)\r?\n([\s\S]*?)```/g;
    for (const match of markdown.matchAll(pattern)) {
      const name = match[1];
      const format = match[2];
      const body = match[3];
      if (name && (format === "yaml" || format === "json") && body) {
        found.set(name, { format, body });
      }
    }
    return found;
  }

  test("all 3 reference templates (feature-pr, bugfix, release) validate cleanly against BlueprintSchema", async () => {
    const templates = await extractTemplates();
    expect([...templates.keys()].sort()).toEqual(["bugfix", "feature-pr", "release"]);

    for (const [templateName, { format, body }] of templates) {
      const parsed = parseBlueprintText(body, format, `docs/blueprints.md#${templateName}`);
      if (!parsed.ok) {
        throw new Error(
          `reference template "${templateName}" failed validation:\n${parsed.errors.join("\n")}`,
        );
      }
      expect(parsed.blueprint.name).toBe(templateName);
      expect(parsed.blueprint.stages.some((s) => s.kind === "verify")).toBe(true);
      expect(parsed.blueprint.stages.some((s) => s.kind === "approve")).toBe(true);
      expect(parsed.blueprint.stages.some((s) => s.kind === "land")).toBe(true);
    }
  });

  test("release reference template enforces named approver and required reason", async () => {
    const templates = await extractTemplates();
    const releaseTpl = templates.get("release");
    expect(releaseTpl).toBeDefined();
    if (!releaseTpl) return;

    const bp = mustParseBlueprint(releaseTpl.body, releaseTpl.format);
    const approveStage = bp.stages.find((s) => s.kind === "approve");
    expect(approveStage?.kind).toBe("approve");
    if (approveStage?.kind !== "approve") return;
    expect(approveStage.requireReason).toBe(true);
    expect(approveStage.approvers).toEqual(["release-owner", "tech-lead"]);
  });
});

describe("FailurePacket, persistent deadEnds, and SAME_FAILURE_TWICE early halt", () => {
  test("same failure signature repeating twice halts stage early even with maxRetries: 5", async () => {
    await withTempDir(async (dir) => {
      const bpPath = join(dir, "loop.json");
      const statePath = join(dir, "state.json");
      await writeFile(
        join(dir, "fail-same.js"),
        'console.error("assertion failed: Bearer secret_tok_abc123 expected 42");\nprocess.exit(1);\n',
      );
      await writeFile(
        bpPath,
        JSON.stringify({
          version: 1,
          name: "loop-halt",
          description: "Early halt on repeated identical failure signature.",
          stages: [
            {
              id: "verify",
              kind: "verify",
              maxRetries: 5,
              checks: [{ id: "unit", command: "bun fail-same.js" }],
            },
          ],
        }),
      );

      expect(
        (await runCli(["init", "--repo", dir, "--blueprint", bpPath, "--state", statePath], dir))
          .exitCode,
      ).toBe(0);

      // Attempt 1 fails -> retry_waiting with 1 redacted deadEnd and FAILED/SAW/DEAD ENDS output
      const run1 = await runCli(
        [
          "run-checks",
          "--repo",
          dir,
          "--blueprint",
          bpPath,
          "--state",
          statePath,
          "--stage",
          "verify",
        ],
        dir,
      );
      expect(run1.exitCode).toBe(1);
      expect(run1.stdout).toContain("FAILED: unit");
      expect(run1.stdout).toContain("SAW:");
      expect(run1.stdout).toContain("Bearer [redacted]");
      expect(run1.stdout).not.toContain("secret_tok_abc123");
      expect(run1.stdout).toContain("DEAD ENDS (1):");

      const after1 = await loadRunState(statePath);
      expect(after1.ok).toBe(true);
      if (!after1.ok) return;
      const st1 = after1.state.stages.verify;
      expect(st1?.status).toBe("retry_waiting");
      if (st1?.status !== "retry_waiting") return;
      expect(st1.attempts).toBe(1);
      expect(st1.maxAttempts).toBe(6);
      expect(st1.deadEnds).toHaveLength(1);
      expect(st1.deadEnds?.[0]?.checkId).toBe("unit");
      expect(st1.deadEnds?.[0]?.summary).not.toContain("secret_tok_abc123");

      // Attempt 2 fails with the exact same signature -> immediately exhausted with SAME_FAILURE_TWICE
      const run2 = await runCli(
        [
          "run-checks",
          "--repo",
          dir,
          "--blueprint",
          bpPath,
          "--state",
          statePath,
          "--stage",
          "verify",
          "--json",
        ],
        dir,
      );
      expect(run2.exitCode).toBe(1);
      const body2 = JSON.parse(run2.stdout) as {
        ok: boolean;
        code: string;
        haltReason: string | null;
        failurePackets: Array<{ signature: string; output: string; attempt: number }>;
        deadEnds: Array<{
          attempt: number;
          checkId: string;
          signatureKey: string;
          summary: string;
        }>;
        state: {
          lifecycle: { phase: string; reason?: string };
          stages: {
            verify: { status: string; attempts: number; maxAttempts: number; haltReason?: string };
          };
        };
      };
      expect(body2.ok).toBe(false);
      expect(body2.code).toBe("SAME_FAILURE_TWICE");
      expect(body2.haltReason).toBe("same_failure_twice");
      expect(body2.failurePackets).toHaveLength(1);
      expect(body2.failurePackets[0]?.output).not.toContain("secret_tok_abc123");
      expect(body2.deadEnds).toHaveLength(2);
      expect(body2.deadEnds[0]?.signatureKey).toBe(body2.deadEnds[1]?.signatureKey);
      expect(body2.state.stages.verify.status).toBe("exhausted");
      expect(body2.state.stages.verify.attempts).toBe(2);
      expect(body2.state.stages.verify.maxAttempts).toBe(6);
      expect(body2.state.stages.verify.haltReason).toBe("same_failure_twice");
      expect(body2.state.lifecycle.phase).toBe("blocked");
      expect(body2.state.lifecycle.reason).toContain("SAME_FAILURE_TWICE");

      // Attempt 3 is refused because the run is blocked
      const run3 = await runCli(
        [
          "run-checks",
          "--repo",
          dir,
          "--blueprint",
          bpPath,
          "--state",
          statePath,
          "--stage",
          "verify",
          "--json",
        ],
        dir,
      );
      expect(run3.exitCode).toBe(1);
      expect(JSON.parse(run3.stderr).code).toBe("RUN_BLOCKED");
    });
  }, 20_000);

  test("distinct failure signatures keep retrying up to maxRetries and persist deadEnds across reloads", async () => {
    await withTempDir(async (dir) => {
      const bpPath = join(dir, "distinct.json");
      const statePath = join(dir, "state.json");
      const counterPath = join(dir, "attempt.txt");
      await writeFile(
        join(dir, "fail-distinct.js"),
        [
          'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
          `const p = ${JSON.stringify(counterPath)};`,
          'const n = existsSync(p) ? Number(readFileSync(p, "utf8")) + 1 : 1;',
          "writeFileSync(p, String(n));",
          'const msgs = ["syntax error in alpha", "type mismatch in beta", "missing import in gamma"];',
          'console.error(msgs[n - 1] ?? "other failure " + n);',
          "process.exit(1);",
          "",
        ].join("\n"),
      );
      await writeFile(
        bpPath,
        JSON.stringify({
          version: 1,
          name: "distinct-retries",
          description: "Distinct failures continue retrying until maxRetries.",
          stages: [
            {
              id: "verify",
              kind: "verify",
              maxRetries: 2,
              checks: [{ id: "unit", command: "bun fail-distinct.js" }],
            },
          ],
        }),
      );

      expect(
        (await runCli(["init", "--repo", dir, "--blueprint", bpPath, "--state", statePath], dir))
          .exitCode,
      ).toBe(0);

      const args = [
        "run-checks",
        "--repo",
        dir,
        "--blueprint",
        bpPath,
        "--state",
        statePath,
        "--stage",
        "verify",
        "--json",
      ];

      const r1 = JSON.parse((await runCli(args, dir)).stdout) as {
        haltReason: string | null;
        deadEnds: Array<{ attempt: number; signatureKey: string }>;
        state: { stages: { verify: { status: string } } };
      };
      expect(r1.state.stages.verify.status).toBe("retry_waiting");
      expect(r1.haltReason).toBeNull();
      expect(r1.deadEnds).toHaveLength(1);

      const r2 = JSON.parse((await runCli(args, dir)).stdout) as {
        haltReason: string | null;
        deadEnds: Array<{ attempt: number; signatureKey: string }>;
        state: { stages: { verify: { status: string } } };
      };
      expect(r2.state.stages.verify.status).toBe("retry_waiting");
      expect(r2.haltReason).toBeNull();
      expect(r2.deadEnds).toHaveLength(2);
      expect(r2.deadEnds[0]?.signatureKey).not.toBe(r2.deadEnds[1]?.signatureKey);

      const r3 = JSON.parse((await runCli(args, dir)).stdout) as {
        haltReason: string | null;
        deadEnds: Array<{ attempt: number; signatureKey: string }>;
        state: { stages: { verify: { status: string; attempts: number } } };
      };
      expect(r3.state.stages.verify.status).toBe("exhausted");
      expect(r3.state.stages.verify.attempts).toBe(3);
      expect(r3.haltReason).toBeNull();
      expect(r3.deadEnds).toHaveLength(3);

      const reloaded = await loadRunState(statePath);
      expect(reloaded.ok).toBe(true);
      if (reloaded.ok && reloaded.state.stages.verify?.status === "exhausted") {
        expect(reloaded.state.stages.verify.deadEnds).toHaveLength(3);
        expect(reloaded.state.stages.verify.haltReason).toBeUndefined();
      }
    });
  }, 20_000);

  test("caps persisted deadEnds at 20 entries in state machine", () => {
    const bp = BlueprintSchema.parse({
      version: 1,
      name: "cap-dead-ends",
      description: "Verifies bounded deadEnds list cap.",
      stages: [
        {
          id: "verify",
          kind: "verify",
          maxRetries: 20,
          sameFailureLimit: 20,
          checks: [
            { id: "c1", command: "false" },
            { id: "c2", command: "false" },
          ],
        },
      ],
    });
    let state = createBlueprintRun(bp, { runId: "cap-run" });
    for (let attempt = 1; attempt <= 12; attempt++) {
      const started = transitionBlueprintRun(bp, state, { type: "start_stage", stageId: "verify" });
      if (!started.ok) throw new Error(started.message);
      const failed = transitionBlueprintRun(bp, started.state, {
        type: "fail_stage",
        stageId: "verify",
        error: `attempt ${attempt}`,
        checkResults: [
          {
            id: "c1",
            command: "false",
            exitCode: 1,
            durationMs: 1,
            timedOut: false,
            stdout: "",
            stderr: `distinct failure alpha-${attempt}`,
          },
          {
            id: "c2",
            command: "false",
            exitCode: 1,
            durationMs: 1,
            timedOut: false,
            stdout: "",
            stderr: `distinct failure beta-${attempt}`,
          },
        ],
      });
      if (!failed.ok) throw new Error(failed.message);
      state = failed.state;
    }
    const st = state.stages.verify;
    expect(st?.status).toBe("retry_waiting");
    if (st?.status === "retry_waiting") {
      expect(st.deadEnds).toHaveLength(20);
      expect(st.deadEnds?.[0]?.attempt).toBe(3);
      expect(st.deadEnds?.[19]?.attempt).toBe(12);
    }
  });

  test("tracks consecutiveSameFailureCount independently of 20-entry deadEnds cap (2 checks/attempt, sameFailureLimit: 12)", () => {
    const bp = BlueprintSchema.parse({
      version: 1,
      name: "high-limit-multi-check",
      description:
        "Verifies sameFailureLimit: 12 halts at attempt 12 even with 2 failing checks per attempt.",
      stages: [
        {
          id: "verify",
          kind: "verify",
          maxRetries: 20,
          sameFailureLimit: 12,
          checks: [
            { id: "c1", command: "false" },
            { id: "c2", command: "false" },
          ],
        },
      ],
    });
    let state = createBlueprintRun(bp, { runId: "streak-run" });
    for (let attempt = 1; attempt <= 12; attempt++) {
      const started = transitionBlueprintRun(bp, state, { type: "start_stage", stageId: "verify" });
      if (!started.ok) throw new Error(started.message);
      const failed = transitionBlueprintRun(bp, started.state, {
        type: "fail_stage",
        stageId: "verify",
        error: `attempt ${attempt}`,
        checkResults: [
          {
            id: "c1",
            command: "false",
            exitCode: 1,
            durationMs: 1,
            timedOut: false,
            stdout: "",
            stderr: "same failure alpha",
          },
          {
            id: "c2",
            command: "false",
            exitCode: 1,
            durationMs: 1,
            timedOut: false,
            stdout: "",
            stderr: "same failure beta",
          },
        ],
      });
      if (!failed.ok) throw new Error(failed.message);
      state = failed.state;
      const st = state.stages.verify;
      if (attempt < 12) {
        expect(st?.status).toBe("retry_waiting");
        if (st?.status === "retry_waiting") {
          expect(st.consecutiveSameFailureCount).toBe(attempt);
          expect(st.deadEnds?.length).toBeLessThanOrEqual(20);
        }
      } else {
        expect(st?.status).toBe("exhausted");
        if (st?.status === "exhausted") {
          expect(st.attempts).toBe(12);
          expect(st.haltReason).toBe("same_failure_twice");
          expect(st.consecutiveSameFailureCount).toBe(12);
          expect(st.deadEnds).toHaveLength(20);
        }
        expect(state.lifecycle.phase).toBe("blocked");
        if (state.lifecycle.phase === "blocked") {
          expect(state.lifecycle.reason).toContain("SAME_FAILURE_TWICE");
        }
      }
    }
  });
});

describe("Blueprint requireRedOnBase reproducer check enforcement", () => {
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

  test("enforces red-on-base -> green-on-head, refuses missing --base, and fails green-on-base", async () => {
    await withTempDir(async (dir) => {
      gitSync(dir, ["init", "-q"]);
      await writeFile(join(dir, "impl.js"), "export const fixed = false;\n");
      await writeFile(
        join(dir, "repro-test.js"),
        'import { fixed } from "./impl.js";\nif (!fixed) { console.error("bug reproduced"); process.exit(1); }\n',
      );
      await writeFile(join(dir, "always-green.js"), "process.exit(0);\n");
      gitSync(dir, ["add", "."]);
      gitSync(dir, ["commit", "-q", "-m", "buggy base"]);

      await writeFile(join(dir, "impl.js"), "export const fixed = true;\n");
      gitSync(dir, ["add", "impl.js"]);
      gitSync(dir, ["commit", "-q", "-m", "apply fix"]);

      const bpPath = join(dir, "repro-bp.json");
      const statePath = join(dir, "repro-state.json");
      await writeFile(
        bpPath,
        JSON.stringify({
          version: 1,
          name: "bugfix-repro",
          description: "Requires red-on-base reproducer before green-on-head.",
          stages: [
            {
              id: "verify",
              kind: "verify",
              maxRetries: 2,
              checks: [{ id: "repro", command: "bun repro-test.js", requireRedOnBase: true }],
            },
          ],
        }),
      );

      expect(
        (await runCli(["init", "--repo", dir, "--blueprint", bpPath, "--state", statePath], dir))
          .exitCode,
      ).toBe(0);

      // Missing --base is refused before claiming an attempt
      const missingBase = await runCli(
        [
          "run-checks",
          "--repo",
          dir,
          "--blueprint",
          bpPath,
          "--state",
          statePath,
          "--stage",
          "verify",
          "--json",
        ],
        dir,
      );
      expect(missingBase.exitCode).toBe(1);
      expect(JSON.parse(missingBase.stderr).code).toBe("PRECONDITION_UNMET");
      expect(JSON.parse(missingBase.stderr).message).toContain("--base");
      const stillPending = await loadRunState(statePath);
      expect(stillPending.ok && stillPending.state.stages.verify?.status).toBe("pending");

      // Invalid --base ref is refused cleanly before claiming
      const badBase = await runCli(
        [
          "run-checks",
          "--repo",
          dir,
          "--blueprint",
          bpPath,
          "--state",
          statePath,
          "--stage",
          "verify",
          "--base",
          "nonexistent-sha",
          "--json",
        ],
        dir,
      );
      expect(badBase.exitCode).toBe(1);
      expect(JSON.parse(badBase.stderr).code).toBe("PRECONDITION_UNMET");

      // Valid --base HEAD~1: fails on base, passes on HEAD -> completed
      const passed = await runCli(
        [
          "run-checks",
          "--repo",
          dir,
          "--blueprint",
          bpPath,
          "--state",
          statePath,
          "--stage",
          "verify",
          "--base",
          "HEAD~1",
          "--json",
        ],
        dir,
      );
      expect(passed.exitCode).toBe(0);
      const passedBody = JSON.parse(passed.stdout) as {
        ok: boolean;
        state: { stages: { verify: { status: string } } };
      };
      expect(passedBody.ok).toBe(true);
      expect(passedBody.state.stages.verify.status).toBe("completed");
      expect(worktreeCount(dir)).toBe(1);

      // Check that passes on base is treated as a failed check with clear message
      const greenBpPath = join(dir, "green-on-base.json");
      const greenStatePath = join(dir, "green-state.json");
      await writeFile(
        greenBpPath,
        JSON.stringify({
          version: 1,
          name: "green-on-base",
          description: "Fails when requireRedOnBase check passes on base.",
          stages: [
            {
              id: "verify",
              kind: "verify",
              maxRetries: 1,
              checks: [{ id: "bad-repro", command: "bun always-green.js", requireRedOnBase: true }],
            },
          ],
        }),
      );
      expect(
        (
          await runCli(
            ["init", "--repo", dir, "--blueprint", greenBpPath, "--state", greenStatePath],
            dir,
          )
        ).exitCode,
      ).toBe(0);
      const greenFail = await runCli(
        [
          "run-checks",
          "--repo",
          dir,
          "--blueprint",
          greenBpPath,
          "--state",
          greenStatePath,
          "--stage",
          "verify",
          "--base",
          "HEAD~1",
          "--json",
        ],
        dir,
      );
      expect(greenFail.exitCode).toBe(1);
      const greenBody = JSON.parse(greenFail.stdout) as {
        ok: boolean;
        checkResults: Array<{ id: string; exitCode: number; stderr: string }>;
        failurePackets: Array<{ checkName: string; output: string }>;
        deadEnds: Array<{ checkId: string; summary: string }>;
      };
      expect(greenBody.ok).toBe(false);
      expect(greenBody.checkResults[0]?.exitCode).toBe(1);
      expect(greenBody.checkResults[0]?.stderr).toContain("repro passed on base");
      expect(greenBody.failurePackets[0]?.checkName).toBe("bad-repro");
      expect(greenBody.deadEnds[0]?.summary).toContain("repro passed on base");
      expect(worktreeCount(dir)).toBe(1);
    });
  }, 20_000);
});
