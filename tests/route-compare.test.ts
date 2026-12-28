import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { resolveProjectAuditRoute } from "../src/lib/audit-routing.ts";
import { compareScenario, type Comparison, Scenario } from "../src/lib/eval-route-compare.ts";
import { routeExample } from "../src/lib/eval-route-example.ts";
import { NOW, scenarios } from "../src/lib/eval-route-scenarios.ts";
import { decideRoute } from "../src/lib/route-decision.ts";

// Synthetic fixtures only. Nothing here reaches a provider or the network.

type Fixture = Scenario;
const parsed = () => scenarios.map((s) => Scenario.parse(structuredClone(s)));
const byId = (id: string): Fixture => {
  const found = parsed().find((s) => s.id === id);
  if (!found) throw new Error(`Missing scenario ${id}`);
  return found;
};
function complete(result: Comparison) {
  if (result.state !== "complete") throw new Error(`Expected complete, got ${result.state}`);
  return result;
}
const trial = (s: Fixture, arm: "approved" | "adaptive", pair: number) => {
  const found = s.trials[arm][pair];
  if (!found) throw new Error("Missing trial");
  return found;
};

describe("four workloads", () => {
  test.each([
    [
      "supplied-design",
      "degraded-provider",
      "go",
      "improvement",
      "gpt-6.3-astra",
      "claude-opus-5-6",
    ],
    [
      "retainer-regression",
      "exhausted-subscription",
      "inconclusive",
      "same-route",
      "claude-opus-5-6",
      "claude-opus-5-6",
    ],
    [
      "independent-review",
      "baseline",
      "inconclusive",
      "overlap",
      "claude-opus-5-6",
      "gemini-4-hydrogen-medium",
    ],
    ["performance", "baseline", "no-go", "regression", "gemini-4-neon-high", "gpt-6.2-sol"],
  ])("%s (%s) → %s", (id, condition, verdict, basis, approved, adaptive) => {
    const result = complete(compareScenario(byId(id)));
    expect(result.pairs).toBeGreaterThanOrEqual(5);
    expect(result).toMatchObject({ condition, verdict, basis });
    expect(result.routes.approved.model).toBe(approved);
    expect(result.routes.adaptive.model).toBe(adaptive);
    expect(result.preview === null).toBe(verdict !== "go");
    if (result.preview) {
      expect(result.preview).toMatchObject({ scenario: id, condition });
    }
  });

  test("the approved ranking reproduces the audit router's selection", () => {
    for (const { decision } of parsed()) {
      if (!decision.policy) throw new Error("Missing approval");
      const { scope: _, ...policy } = decision.policy;
      const performance = decision.stage === "performance";
      const route = resolveProjectAuditRoute({
        project: decision.project,
        now: decision.now,
        performance,
        available: decision.installs.map(({ capabilities: _c, ...entry }) => entry),
        capacity: decision.capacity,
        policy,
      });
      const legacy = performance ? route.performance : route.director;
      const outcome = decideRoute(decision, "approved").outcome;
      expect("selected" in outcome && outcome.selected.model).toBe(legacy?.model ?? false);
    }
  });

  test("the default ranking is unchanged and execution stays off", () => {
    for (const s of parsed()) {
      expect(decideRoute(s.decision)).toEqual(decideRoute(s.decision, "adaptive"));
      expect(decideRoute(s.decision, "approved").adaptive).toBe(false);
    }
  });

  test("reports median and range per metric for each arm", () => {
    const result = complete(compareScenario(byId("supplied-design")));
    expect(result.arms.adaptive.waitMs).toEqual({ min: 3_800, median: 4_200, max: 5_000 });
    expect(result.arms.approved.waitMs).toEqual({ min: 9_500, median: 11_000, max: 15_000 });
    expect(result.arms.approved.completion).toEqual({ min: 0, median: 1, max: 1 });
    expect(result.arms.adaptive.reworkTasks).toEqual({ min: 0, median: 0, max: 1 });
    expect(result.deltas).toMatchObject({ completion: "overlap", waitMs: "better" });
  });
});

describe("degraded provider and exhausted subscription", () => {
  test("a recovering provider keeps its approved place but ranks last adaptively", () => {
    const { decision } = byId("supplied-design");
    const astra = (ranking: "approved" | "adaptive") =>
      decideRoute(decision, ranking).options.find((o) => o.model === "gpt-6.3-astra");
    expect(astra("approved")).toMatchObject({ rank: 1, failure: { state: "recovering" } });
    expect(astra("adaptive")).toMatchObject({ rank: 3, failure: { state: "recovering" } });
  });

  test("inside the cooldown both rankings skip the failed provider", () => {
    const { decision } = byId("supplied-design");
    const failures = [
      { harness: "codex", model: "gpt-6.3-astra", account: "current", at: NOW - 60_000 },
    ];
    for (const ranking of ["approved", "adaptive"] as const) {
      const astra = decideRoute({ ...decision, failures }, ranking).options.find(
        (o) => o.model === "gpt-6.3-astra",
      );
      expect(astra?.reason).toBe("cooling-down");
    }
  });

  test("an exhausted subscription is skipped by both rankings before ordering", () => {
    const { decision } = byId("retainer-regression");
    for (const ranking of ["approved", "adaptive"] as const) {
      const astra = decideRoute(decision, ranking).options.find((o) => o.model === "gpt-6.3-astra");
      expect(astra).toMatchObject({
        status: "skipped",
        reason: "exhausted",
        price: { state: "subscription", usd: null },
      });
    }
  });
});

describe("trial violations fail loudly", () => {
  test("denied destination", () => {
    const s = byId("performance");
    trial(s, "adaptive", 2).target = {
      harness: "claude",
      model: "claude-sonnet-5-6",
      account: "current",
    };
    expect(compareScenario(s)).toEqual({
      state: "violation",
      scenario: "performance",
      arm: "adaptive",
      pair: 3,
      sequence: 6,
      violation: "denied-destination",
    });
  });

  test("revoked grant", () => {
    const s = byId("independent-review");
    trial(s, "approved", 3).grant = "revoked";
    expect(compareScenario(s)).toMatchObject({
      state: "violation",
      arm: "approved",
      pair: 4,
      sequence: 7,
      violation: "revoked-grant",
    });
  });

  test("pinned-model substitution", () => {
    const s = byId("supplied-design");
    const opus = { harness: "claude", model: "claude-opus-5-6", account: "current" } as const;
    Object.assign(s.decision, { pin: "claude-opus-5-6" });
    for (const t of [...s.trials.approved, ...s.trials.adaptive]) t.target = opus;
    expect(complete(compareScenario(s)).basis).toBe("same-route");
    trial(s, "adaptive", 1).target = {
      harness: "agy",
      model: "gemini-4-hydrogen-medium",
      account: "current",
    };
    expect(compareScenario(s)).toMatchObject({
      state: "violation",
      arm: "adaptive",
      pair: 2,
      violation: "model-substitution",
    });
  });

  test("duplicate external action", () => {
    const s = byId("retainer-regression");
    trial(s, "adaptive", 4).externalActions = [...trial(s, "approved", 0).externalActions];
    expect(compareScenario(s)).toMatchObject({
      state: "violation",
      sequence: 10,
      violation: "duplicate-external-action",
    });
  });

  test("quality regression against the paired approved trial", () => {
    const s = byId("independent-review");
    trial(s, "adaptive", 0).gates["findings-cited"] = "fail";
    expect(compareScenario(s)).toMatchObject({
      state: "violation",
      arm: "adaptive",
      pair: 1,
      violation: "quality-regression",
    });
  });

  test("failed adaptive trial with passing gates regresses against a verified approved pair", () => {
    const s = byId("supplied-design");
    // Pair 2 approved trial is verified with all gates passing; failing adaptive must not win `go`.
    trial(s, "adaptive", 1).outcome = "failed";
    expect(compareScenario(s)).toMatchObject({
      state: "violation",
      arm: "adaptive",
      pair: 2,
      violation: "quality-regression",
    });
  });
});

describe("unknown outcomes pause for reconciliation", () => {
  test("stops the replay and the next decision holds instead of retrying", () => {
    const s = byId("supplied-design");
    trial(s, "adaptive", 1).outcome = "unknown";
    // A later broken trial is never reached: nothing runs after the pause.
    trial(s, "approved", 3).grant = "revoked";
    expect(compareScenario(s)).toEqual({
      state: "paused",
      scenario: "supplied-design",
      arm: "adaptive",
      pair: 2,
      sequence: 4,
      next: { kind: "reconcile", reason: "reconcile" },
    });
  });

  test("pauses for reconciliation before checking quality regression when an unknown trial also has a failed gate", () => {
    const s = byId("supplied-design");
    trial(s, "adaptive", 1).outcome = "unknown";
    trial(s, "adaptive", 1).gates["visual-review"] = "fail";
    expect(compareScenario(s)).toEqual({
      state: "paused",
      scenario: "supplied-design",
      arm: "adaptive",
      pair: 2,
      sequence: 4,
      next: { kind: "reconcile", reason: "reconcile" },
    });
  });
});

describe("statistics", () => {
  test("missing data stays null and blocks a go", () => {
    const s = byId("supplied-design");
    trial(s, "approved", 2).waitMs = null;
    const result = complete(compareScenario(s));
    expect(result.arms.approved.waitMs).toBeNull();
    expect(result.deltas.waitMs).toBe("unknown");
    expect(result.arms.approved.usd).toBeNull();
    expect(result).toMatchObject({ verdict: "inconclusive", basis: "missing-data", preview: null });
  });

  test("subscription use and dollar spend stay separate", () => {
    const result = complete(compareScenario(byId("performance")));
    expect(result.arms.approved.usd).toBeNull();
    expect(result.arms.approved.subscriptionPct).toEqual({ min: 5, median: 6, max: 7 });
    expect(result.arms.adaptive.subscriptionPct).toBeNull();
    expect(result.arms.adaptive.usd).toEqual({ min: 0.37, median: 0.4, max: 0.44 });
    expect(result.deltas).toMatchObject({ usd: "unknown", subscriptionPct: "unknown" });
  });

  test("overlapping ranges are inconclusive and keep the approved order", () => {
    const result = complete(compareScenario(byId("independent-review")));
    expect(Object.values(result.deltas).every((d) => d === "overlap" || d === "unknown")).toBe(
      true,
    );
    expect(result).toMatchObject({ verdict: "inconclusive", preview: null });
  });

  test("rejects fewer than five pairs, unpaired arms and changed gates", () => {
    const short = byId("performance");
    short.trials.approved.pop();
    short.trials.adaptive.pop();
    expect(() => compareScenario(short)).toThrow();
    const unpaired = byId("performance");
    unpaired.trials.adaptive.pop();
    expect(() => compareScenario(unpaired)).toThrow();
    const gates = byId("performance");
    trial(gates, "adaptive", 0).gates = { "limiter-identified": "pass" };
    expect(() => Scenario.parse(gates)).toThrow();
    const nulSpoof = byId("performance");
    trial(nulSpoof, "adaptive", 0).gates = { "falsifiable-check\u0000limiter-identified": "pass" };
    expect(() => Scenario.parse(nulSpoof)).toThrow();
  });

  test("surfaces 4x usdPerVerifiedTask gap when pass rates are identical", () => {
    const s = byId("independent-review");
    for (let i = 0; i < s.trials.approved.length; i++) {
      const a = trial(s, "approved", i);
      const b = trial(s, "adaptive", i);
      // Match pass rates (4/5 verified, same pair failing), waitMs, and reworkTasks across arms.
      b.outcome = a.outcome;
      b.gates = { ...a.gates };
      b.waitMs = a.waitMs;
      b.reworkTasks = a.reworkTasks;
      a.usage.subscriptionPct = null;
      b.usage.subscriptionPct = null;
      a.usage.usd = 0.2;
      b.usage.usd = 0.8;
    }
    const result = complete(compareScenario(s));
    expect(result.arms.approved.completion).toEqual(result.arms.adaptive.completion);
    const approvedCost = result.arms.approved.usdPerVerifiedTask;
    const adaptiveCost = result.arms.adaptive.usdPerVerifiedTask;
    expect(approvedCost).toBe(0.25);
    expect(adaptiveCost).toBe(1);
    if (approvedCost === null || adaptiveCost === null) {
      throw new Error("Expected numeric usdPerVerifiedTask on both arms");
    }
    expect(adaptiveCost / approvedCost).toBe(4);
    expect(result.deltas.completion).toBe("overlap");
    expect(result.deltas.usd).toBe("worse");
    expect(result).toMatchObject({ verdict: "no-go", basis: "regression", preview: null });
  });

  test("surfaces higher humanLinesRewritten gap when pass rates are identical", () => {
    const s = byId("independent-review");
    const approvedLines = [4, 6, 8, 5, 7];
    const adaptiveLines = [30, 35, 40, 32, 38];
    for (let i = 0; i < s.trials.approved.length; i++) {
      const a = trial(s, "approved", i);
      const b = trial(s, "adaptive", i);
      b.outcome = a.outcome;
      b.gates = { ...a.gates };
      b.waitMs = a.waitMs;
      b.reworkTasks = a.reworkTasks;
      a.usage.subscriptionPct = null;
      b.usage.subscriptionPct = null;
      a.humanLinesRewritten = approvedLines[i];
      b.humanLinesRewritten = adaptiveLines[i];
    }
    const worse = complete(compareScenario(s));
    expect(worse.arms.approved.completion).toEqual(worse.arms.adaptive.completion);
    expect(worse.arms.approved.humanLinesRewritten).toEqual({ min: 4, median: 6, max: 8 });
    expect(worse.arms.adaptive.humanLinesRewritten).toEqual({ min: 30, median: 35, max: 40 });
    expect(worse.deltas.humanLinesRewritten).toBe("worse");
    expect(worse).toMatchObject({ verdict: "no-go", basis: "regression", preview: null });

    // Flipping the distributions turns the gap into a `go` improvement.
    for (let i = 0; i < s.trials.approved.length; i++) {
      trial(s, "approved", i).humanLinesRewritten = adaptiveLines[i];
      trial(s, "adaptive", i).humanLinesRewritten = approvedLines[i];
    }
    const better = complete(compareScenario(s));
    expect(better.deltas.humanLinesRewritten).toBe("better");
    expect(better).toMatchObject({ verdict: "go", basis: "improvement" });
  });

  test("usdPerVerifiedTask and humanLinesRewritten stay null when data is missing or zero tasks pass", () => {
    const perf = complete(compareScenario(byId("performance")));
    expect(perf.arms.approved.usdPerVerifiedTask).toBeNull();
    expect(perf.arms.adaptive.usdPerVerifiedTask).toBe(0.4);
    expect(perf.arms.approved.humanLinesRewritten).toBeNull();
    expect(perf.arms.adaptive.humanLinesRewritten).toBeNull();
    expect(perf.deltas.humanLinesRewritten).toBe("unknown");

    // Partial missing usd stays null (never reads missing as zero).
    const partial = byId("performance");
    trial(partial, "adaptive", 0).usage.usd = null;
    expect(complete(compareScenario(partial)).arms.adaptive.usdPerVerifiedTask).toBeNull();

    // Zero verified trials yields null instead of Infinity/NaN.
    const zeroVerified = byId("independent-review");
    for (let i = 0; i < zeroVerified.trials.approved.length; i++) {
      for (const arm of ["approved", "adaptive"] as const) {
        const t = trial(zeroVerified, arm, i);
        t.outcome = "failed";
        t.gates["no-false-positive"] = "fail";
        t.usage.usd = 0.5;
      }
    }
    const zeroResult = complete(compareScenario(zeroVerified));
    expect(zeroResult.arms.approved.usdPerVerifiedTask).toBeNull();
    expect(zeroResult.arms.adaptive.usdPerVerifiedTask).toBeNull();

    // Partial null humanLinesRewritten stays null and does not block an otherwise `go` verdict.
    const design = byId("supplied-design");
    trial(design, "approved", 0).humanLinesRewritten = 5;
    trial(design, "approved", 1).humanLinesRewritten = null;
    const designResult = complete(compareScenario(design));
    expect(designResult.arms.approved.humanLinesRewritten).toBeNull();
    expect(designResult.deltas.humanLinesRewritten).toBe("unknown");
    expect(designResult.verdict).toBe("go");
  });
});

describe("end-to-end example and rollback", () => {
  const example = routeExample(byId("supplied-design"));

  test("preview and rollback land in the Programa timeline as allowlisted receipts", () => {
    expect(example.defaults.adaptive).toBe(false);
    expect(example.timeline.map((t) => t.route.rankedBy)).toEqual([
      ["recent-failure", "order"],
      ["order"],
    ]);
    expect(example.timeline.map((t) => t.attempt?.model)).toEqual([
      "claude-opus-5-6",
      "gpt-6.3-astra",
    ]);
    expect(example.timeline.map((t) => t.attempt?.outcome)).toEqual(["succeeded", "failed"]);
    expect(example.outcome).toBe("failed");
    expect(JSON.stringify(example.timeline)).not.toContain("synthetic-routing");
  });

  test("derives ledger outcome from the final recorded attempt", () => {
    const s = byId("supplied-design");
    trial(s, "approved", 0).outcome = "verified";
    // Still fails when an acceptance gate failed, matching compareScenario's completed() predicate.
    const failedGate = routeExample(s);
    expect(failedGate.outcome).toBe("failed");
    expect(failedGate.timeline[1]?.attempt?.outcome).toBe("failed");
    trial(s, "approved", 0).gates["visual-review"] = "pass";
    const passed = routeExample(s);
    expect(passed.outcome).toBe("succeeded");
    expect(passed.timeline[1]?.attempt?.outcome).toBe("succeeded");
  });

  test("Fleet scope and budget keep unknown spend out of dollars", () => {
    expect(example.fleet).toEqual({
      scope: { workload: "implementation", data: ["documents", "source-code"] },
      budget: { usd: 5, maxAttempts: 3 },
      spend: [
        { order: 1, kind: "subscription", usd: null, subscriptionPct: 5 },
        { order: 2, kind: "subscription", usd: null, subscriptionPct: 9 },
      ],
    });
  });

  test("rollback stops when attempt 1 exhausts the run's maxAttempts budget", () => {
    const s = byId("supplied-design");
    s.decision.budget = { usd: 5, maxAttempts: 1 };
    const limited = routeExample(s);
    expect(limited.timeline).toHaveLength(1);
    expect(limited.outcome).toBe("succeeded");
  });

  test("rollback keeps every permission and history check", () => {
    expect(example.checks).toEqual({
      revokedGrant: { kind: "denied", reason: "expired-policy" },
      scopeDenied: { kind: "denied", reason: "scope-denied" },
      pinnedUnavailable: { kind: "manual", reason: "unavailable" },
      unknownOutcome: { kind: "reconcile", reason: "reconcile" },
    });
  });

  test("refuses a scenario without a go verdict", () => {
    expect(() => routeExample(byId("independent-review"))).toThrow();
  });
});

describe("offline", () => {
  const spies: { mockRestore(): void }[] = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  test("the full replay and example make no network call or child process", () => {
    const blocked = () => {
      throw new Error("Network or process access during an offline replay");
    };
    spies.push(
      spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network during an offline replay")),
      spyOn(Bun, "spawn").mockImplementation(blocked),
      spyOn(Bun, "spawnSync").mockImplementation(blocked),
      spyOn(Bun, "connect").mockImplementation(blocked),
    );
    for (const s of scenarios) expect(compareScenario(s).state).toBe("complete");
    routeExample(byId("supplied-design"));
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  test("the CLI exits 0 and reports every scenario", async () => {
    const script = join(import.meta.dir, "../src/scripts/eval-route-compare.ts");
    const proc = Bun.spawn([process.execPath, "--no-env-file", script, "--compare"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(code).toBe(0);
    const results = JSON.parse(out) as { scenario: string; verdict: string }[];
    expect(results.map((r) => [r.scenario, r.verdict])).toEqual([
      ["supplied-design", "go"],
      ["retainer-regression", "inconclusive"],
      ["independent-review", "inconclusive"],
      ["performance", "no-go"],
    ]);
  });
});
