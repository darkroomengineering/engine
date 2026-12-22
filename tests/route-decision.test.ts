import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  exportRouteDecision,
  RouteDecisionExport,
  routeDecisionPatch,
} from "../src/lib/route-decision-export.ts";
import {
  decideRoute,
  EVIDENCE_STALE_MS,
  FAILURE_COOLDOWN_MS,
  type RouteDecision,
} from "../src/lib/route-decision.ts";
import { REASONS } from "../src/lib/route-reasons.ts";
import { RunLedgerPatchSchema } from "../src/schemas/run-ledger.ts";

// Synthetic fixtures only. Nothing here reaches a provider or the network.
const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const MODELS = {
  codex: ["gpt-6.3-astra", "gpt-6.2-sol"],
  claude: ["claude-opus-5-6", "claude-sonnet-5-6"],
  agy: ["gemini-4-hydrogen-medium", "gemini-4-neon-high", "claude-opus-5-5-medium"],
} as const;
type Harness = keyof typeof MODELS;

const seats = (harnesses: readonly Harness[], account = "current") =>
  harnesses.map((harness) => ({ harness, account, models: [...MODELS[harness]] }));
const ALL: Harness[] = ["codex", "claude", "agy"];
const SCOPE = { version: 1, workloads: { review: ["source-code"] } };

function input(over: Record<string, unknown> = {}, policy: Record<string, unknown> = {}) {
  return {
    project: "synthetic",
    now: NOW,
    stage: "director",
    workload: "review",
    data: ["source-code"],
    installs: seats(ALL),
    policy: {
      project: "synthetic",
      revision: "r1",
      profile: "approved-cloud",
      expiresAt: NOW + 60 * MINUTE,
      allowed: seats(ALL),
      fallback: true,
      scope: SCOPE,
      ...policy,
    },
    ...over,
  };
}

const option = (decision: RouteDecision, model: string) =>
  decision.options.find((entry) => entry.model === model);
const selected = (decision: RouteDecision) =>
  "selected" in decision.outcome ? decision.outcome.selected.model : null;

describe("install combinations", () => {
  test.each([
    [[], null, null],
    [["claude"], "claude-opus-5-6", "claude-sonnet-5-6"],
    [["codex"], "gpt-6.3-astra", "gpt-6.2-sol"],
    [["agy"], "gemini-4-hydrogen-medium", "gemini-4-neon-high"],
    [["claude", "codex"], "gpt-6.3-astra", "gpt-6.2-sol"],
    [["claude", "agy"], "claude-opus-5-6", "gemini-4-neon-high"],
    [["codex", "agy"], "gpt-6.3-astra", "gemini-4-neon-high"],
    [["codex", "claude", "agy"], "gpt-6.3-astra", "gemini-4-neon-high"],
  ] as const)(
    "%j installed keeps both roles on their approved order",
    (installed, director, performance) => {
      const installs = seats(installed);
      const lead = decideRoute(input({ installs }));
      const specialist = decideRoute(input({ installs, stage: "performance" }));
      expect(selected(lead)).toBe(director);
      expect(selected(specialist)).toBe(performance);
      if (!director) expect(lead.outcome).toEqual({ kind: "manual", reason: "no-eligible" });
      expect(lead.adaptive).toBe(false);
    },
  );

  test("local-only operation has no planner and selects nothing", () => {
    const decision = decideRoute(input({}, { profile: "local-only" }));
    expect(decision.outcome).toEqual({ kind: "denied", reason: "no-local-planner" });
    expect(decision.options.every((entry) => entry.status === "skipped")).toBe(true);
  });
});

describe("inputs stay distinguishable", () => {
  test("unavailable, exhausted, stale and unknown capacity", () => {
    const decision = decideRoute(
      input({
        installs: seats(["claude", "agy"]),
        capacity: [
          { pool: "claude", account: "current", observedAt: NOW - MINUTE, remaining: 0 },
          { pool: "agy-gemini", account: "current", observedAt: NOW - 30 * MINUTE, remaining: 0 },
        ],
      }),
    );
    expect(option(decision, "gpt-6.3-astra")?.capacity.state).toBe("unavailable");
    expect(option(decision, "gpt-6.3-astra")?.reason).toBe("unavailable");
    expect(option(decision, "claude-opus-5-6")?.capacity).toEqual({
      state: "exhausted",
      remaining: 0,
      ageMs: MINUTE,
    });
    expect(option(decision, "claude-opus-5-6")?.reason).toBe("exhausted");
    expect(option(decision, "gemini-4-hydrogen-medium")?.capacity.state).toBe("stale");
    expect(option(decision, "claude-opus-5-5-medium")?.capacity).toEqual({
      state: "unknown",
      remaining: null,
      ageMs: null,
    });
    expect(selected(decision)).toBe("gemini-4-hydrogen-medium");
  });

  test("unknown price is never zero or free", () => {
    const prices = [
      { model: "gpt-6.3-astra", kind: "measured", usd: 0.4 },
      { model: "claude-opus-5-6", kind: "subscription", usd: null },
      { model: "gemini-4-hydrogen-medium", kind: "free", usd: 0 },
    ];
    const decision = decideRoute(input({ prices }));
    expect(option(decision, "gpt-6.3-astra")?.price).toEqual({ state: "measured", usd: 0.4 });
    expect(option(decision, "claude-opus-5-6")?.price).toEqual({
      state: "subscription",
      usd: null,
    });
    expect(option(decision, "gemini-4-hydrogen-medium")?.price).toEqual({ state: "free", usd: 0 });
    expect(option(decision, "claude-opus-5-5-medium")?.price).toEqual({
      state: "unknown",
      usd: null,
    });

    const bounded = decideRoute(input({ prices, budget: { usd: 0.1 } }));
    expect(option(bounded, "gpt-6.3-astra")?.reason).toBe("over-budget");
    expect(option(bounded, "claude-opus-5-5-medium")?.reason).toBe("price-unknown");
    expect(selected(bounded)).toBe("claude-opus-5-6");
    const attempts = decideRoute(input({ prices, budget: { usd: 0.1, maxAttempts: 1 } }));
    expect(option(attempts, "claude-opus-5-5-medium")?.status).toBe("eligible");
  });

  test("fresh, stale, insufficient and unknown evidence", () => {
    const evidence = [
      {
        harness: "codex",
        model: "gpt-6.3-astra",
        workload: "review",
        observedAt: NOW - MINUTE,
        samples: 8,
        successes: 6,
      },
      {
        harness: "claude",
        model: "claude-opus-5-6",
        workload: "review",
        observedAt: NOW - 8 * 24 * 60 * MINUTE,
        samples: 9,
        successes: 9,
      },
      {
        harness: "agy",
        model: "gemini-4-hydrogen-medium",
        workload: "review",
        observedAt: NOW - MINUTE,
        samples: 2,
        successes: 2,
      },
      {
        harness: "agy",
        model: "claude-opus-5-5-medium",
        workload: "implementation",
        observedAt: NOW,
        samples: 9,
        successes: 9,
      },
    ];
    const decision = decideRoute(input({ evidence }));
    expect(option(decision, "gpt-6.3-astra")?.evidence.state).toBe("fresh");
    expect(option(decision, "claude-opus-5-6")?.evidence.state).toBe("stale");
    expect(option(decision, "gemini-4-hydrogen-medium")?.evidence.state).toBe("insufficient");
    expect(option(decision, "claude-opus-5-5-medium")?.evidence.state).toBe("unknown");
    expect(decision.rankedBy).toEqual(["order"]);
    expect(selected(decision)).toBe("gpt-6.3-astra");
  });
});

describe("project permission", () => {
  test("a project denial overrides pins, approvals and dispatch records", () => {
    for (const policy of [{ profile: "disabled" }, { expiresAt: NOW }, { project: "other" }]) {
      const decision = decideRoute(
        input(
          {
            pin: "gpt-6.3-astra",
            requireApproval: true,
            previous: {
              state: "interrupted",
              harness: "codex",
              model: "gpt-6.3-astra",
              account: "current",
              reconciliation: "unknown",
            },
          },
          policy,
        ),
      );
      expect(decision.outcome.kind).toBe("denied");
      expect(
        decision.options.every(
          (entry) => entry.status === "skipped" && entry.reason === decision.outcome.reason,
        ),
      ).toBe(true);
    }
    expect(decideRoute(input({ policy: undefined })).outcome).toEqual({
      kind: "denied",
      reason: "missing-policy",
    });
  });

  test.each([
    ["different workload", { workload: "implementation" }, {}, "scope-denied"],
    ["additional data", { data: ["source-code", "documents"] }, {}, "scope-denied"],
    [
      "another workload has the data",
      { data: ["documents"] },
      {
        scope: { version: 1, workloads: { review: ["source-code"], summarization: ["documents"] } },
      },
      "scope-denied",
    ],
    ["unversioned", {}, { scope: { material: "code" } }, "scope-invalid"],
    [
      "unrecognized version",
      {},
      { scope: { version: 2, workloads: { review: ["source-code"] } } },
      "scope-invalid",
    ],
    [
      "mixed known and unknown workloads",
      {},
      { scope: { version: 1, workloads: { review: ["source-code"], publish: ["documents"] } } },
      "scope-invalid",
    ],
    ["empty", {}, { scope: {} }, "scope-invalid"],
    ["empty grant", {}, { scope: { version: 1, workloads: {} } }, "scope-invalid"],
    ["missing", {}, { scope: undefined }, "scope-invalid"],
  ] as const)("scope rejects %s on an approved seat", (_name, request, policy, reason) => {
    const decision = decideRoute(input({ ...request }, { ...policy }));
    expect(decision.outcome).toEqual({ kind: "denied", reason });
    expect(selected(decision)).toBeNull();
  });

  test("a matching scope allows the same seat", () => {
    expect(selected(decideRoute(input()))).toBe("gpt-6.3-astra");
  });

  test("independence, capability and fallback filter before ranking", () => {
    expect(option(decideRoute(input({ author: "codex" })), "gpt-6.3-astra")?.reason).toBe("author");
    const independent = decideRoute(input({ author: "codex", coAuthors: ["claude"] }));
    expect(selected(independent)).toBe("gemini-4-hydrogen-medium");
    expect(option(independent, "claude-opus-5-5-medium")?.reason).toBe("co-author");

    expect(option(decideRoute(input({ capabilities: ["vision"] })), "gpt-6.3-astra")?.reason).toBe(
      "capability-unknown",
    );
    const tools = seats(ALL).map((entry) => ({ ...entry, capabilities: ["tools"] }));
    const missing = decideRoute(input({ installs: tools, capabilities: ["vision"] }));
    expect(option(missing, "gpt-6.3-astra")?.reason).toBe("missing-capability");
    expect(missing.outcome.kind).toBe("manual");

    const strict = decideRoute(input({ installs: seats(["claude"]) }, { fallback: false }));
    expect(option(strict, "gpt-6.3-astra")?.reason).toBe("unavailable");
    expect(option(strict, "claude-opus-5-6")?.reason).toBe("fallback-off");
    expect(strict.outcome).toEqual({ kind: "manual", reason: "no-eligible" });
  });
});

describe("ranking", () => {
  const failed = (ageMs: number) => [
    { harness: "codex", model: "gpt-6.3-astra", account: "current", at: NOW - ageMs },
  ];

  test("a failing option cools down, recovers in rank, then fully returns", () => {
    const cooling = decideRoute(input({ failures: failed(5 * MINUTE) }));
    expect(option(cooling, "gpt-6.3-astra")?.reason).toBe("cooling-down");
    expect(option(cooling, "gpt-6.3-astra")?.failure).toEqual({
      state: "cooling-down",
      ageMs: 5 * MINUTE,
      retryInMs: FAILURE_COOLDOWN_MS - 5 * MINUTE,
    });
    expect(selected(cooling)).toBe("claude-opus-5-6");

    const recovering = decideRoute(input({ failures: failed(30 * MINUTE) }));
    expect(option(recovering, "gpt-6.3-astra")?.status).toBe("eligible");
    expect(selected(recovering)).toBe("claude-opus-5-6");
    expect(recovering.rankedBy).toContain("recent-failure");

    expect(selected(decideRoute(input({ failures: failed(61 * MINUTE) })))).toBe("gpt-6.3-astra");
  });

  test("comparative evidence, headroom and price reorder only with complete data", () => {
    const installs = seats(["codex", "claude"]);
    const evidence = [
      {
        harness: "codex",
        model: "gpt-6.3-astra",
        workload: "review",
        observedAt: NOW,
        samples: 10,
        successes: 6,
      },
      {
        harness: "claude",
        model: "claude-opus-5-6",
        workload: "review",
        observedAt: NOW,
        samples: 10,
        successes: 9,
      },
    ];
    const ranked = decideRoute(input({ installs, evidence }));
    expect(selected(ranked)).toBe("claude-opus-5-6");
    expect(ranked.rankedBy).toEqual(["evidence"]);

    const capacity = [
      { pool: "codex", account: "current", observedAt: NOW, remaining: 15 },
      { pool: "claude", account: "current", observedAt: NOW, remaining: 90 },
    ];
    expect(selected(decideRoute(input({ installs, capacity })))).toBe("claude-opus-5-6");
    // Without a reading for both, headroom does not apply: a fresh reading keeps priority.
    const partial = decideRoute(input({ installs, capacity: capacity.slice(0, 1) }));
    expect(selected(partial)).toBe("gpt-6.3-astra");
    expect(partial.rankedBy).toEqual(["capacity"]);
    const close = [
      { pool: "codex", account: "current", observedAt: NOW, remaining: 61 },
      { pool: "claude", account: "current", observedAt: NOW, remaining: 79 },
    ];
    expect(selected(decideRoute(input({ installs, capacity: close })))).toBe("gpt-6.3-astra");

    const prices = [
      { model: "gpt-6.3-astra", kind: "estimated", usd: 0.5 },
      { model: "claude-opus-5-6", kind: "estimated", usd: 0.2 },
    ];
    expect(selected(decideRoute(input({ installs, prices })))).toBe("claude-opus-5-6");
    expect(selected(decideRoute(input({ installs, prices: prices.slice(0, 1) })))).toBe(
      "gpt-6.3-astra",
    );
  });

  test("the same inputs and clock yield the same decision", () => {
    const raw = input({
      capacity: [
        { pool: "agy-gemini", account: "current", observedAt: NOW - MINUTE, remaining: 50 },
      ],
      failures: failed(20 * MINUTE),
      prices: [{ model: "claude-opus-5-6", kind: "measured", usd: 0.3 }],
    });
    const first = JSON.stringify(decideRoute(raw));
    for (let i = 0; i < 5; i++)
      expect(JSON.stringify(decideRoute(structuredClone(raw)))).toBe(first);
    expect(JSON.stringify(decideRoute({ ...raw, now: NOW + 30 * MINUTE }))).not.toBe(first);
  });

  test("every option explains itself with a bounded reason", () => {
    const decision = decideRoute(
      input({ failures: failed(MINUTE), installs: seats(["codex", "agy"]) }),
    );
    for (const entry of decision.options) {
      expect(entry.detail).toBe(REASONS[entry.reason]);
      expect(entry.detail.length).toBeLessThanOrEqual(120);
    }
    const ranks = decision.options.flatMap((entry) => (entry.rank === null ? [] : [entry.rank]));
    expect(ranks).toEqual(ranks.map((_, index) => index + 1));
  });
});

describe("pins, approvals and dispatch", () => {
  test("a pinned model is never silently substituted", () => {
    const pin = "claude-opus-5-6";
    const failures = [{ harness: "claude", model: pin, account: "current", at: NOW - MINUTE }];
    const decision = decideRoute(input({ pin, failures }));
    expect(decision.outcome).toEqual({ kind: "manual", reason: "cooling-down" });
    expect(option(decision, "gpt-6.3-astra")?.reason).toBe("not-pinned");
    expect(selected(decideRoute(input({ pin })))).toBe(pin);
    expect(decideRoute(input({ pin }, { fallback: false })).outcome.reason).toBe("pinned");
    expect(decideRoute(input({ pin: "gpt-6.2-sol" })).outcome).toEqual({
      kind: "manual",
      reason: "unsupported",
    });
  });

  test("an approval requirement survives a failed first choice", () => {
    const failures = [
      { harness: "codex", model: "gpt-6.3-astra", account: "current", at: NOW - MINUTE },
    ];
    const decision = decideRoute(input({ requireApproval: true, failures }));
    expect(decision.outcome.kind).toBe("needs-approval");
    expect(selected(decision)).toBe("claude-opus-5-6");
  });

  test("a rejected alternative is skipped and the next approved option is offered", () => {
    const previous = {
      state: "rejected",
      harness: "codex",
      model: "gpt-6.3-astra",
      account: "current",
    };
    const decision = decideRoute(input({ previous }));
    expect(option(decision, "gpt-6.3-astra")?.reason).toBe("rejected");
    expect(selected(decision)).toBe("claude-opus-5-6");
  });

  test("an interrupted dispatch needs reconciliation before anything is chosen", () => {
    const previous = {
      state: "interrupted",
      harness: "codex",
      model: "gpt-6.3-astra",
      account: "current",
    };
    const unknown = decideRoute(input({ previous: { ...previous, reconciliation: "unknown" } }));
    expect(unknown.outcome).toEqual({ kind: "reconcile", reason: "reconcile" });
    expect(unknown.options.some((entry) => entry.status !== "skipped")).toBe(false);
    const ran = decideRoute(input({ previous: { ...previous, reconciliation: "executed" } }));
    expect(ran.outcome.kind).toBe("already-dispatched");
    const idle = decideRoute(input({ previous: { ...previous, reconciliation: "not-executed" } }));
    expect(selected(idle)).toBe("gpt-6.3-astra");
  });
});

describe("safe export", () => {
  test("exports only allowlisted decision fields", () => {
    const named = [
      { harness: "claude", account: "alice@client.example", models: ["claude-opus-5-6"] },
    ];
    const decision = decideRoute(
      input(
        { project: "client-secret-project", installs: named },
        { project: "client-secret-project", revision: "rev-private", allowed: named },
      ),
    );
    const exported = exportRouteDecision(decision);
    const text = JSON.stringify(exported);
    for (const secret of ["client-secret-project", "rev-private", "alice@client.example"])
      expect(text).not.toContain(secret);
    expect(exported.options.find((entry) => entry.model === "claude-opus-5-6")?.seat).toBe("named");
    const { metadata } = RunLedgerPatchSchema.parse(routeDecisionPatch(decision, 1));
    expect(Object.keys(metadata ?? {})).toEqual(["engineRouteV1.1"]);
  });

  test("rejects private or unlisted fields", () => {
    const exported = exportRouteDecision(decideRoute(input()));
    const [first] = exported.options;
    expect(() => RouteDecisionExport.parse({ ...exported, prompt: "secret" })).toThrow();
    expect(() => RouteDecisionExport.parse({ ...exported, project: "synthetic" })).toThrow();
    expect(() =>
      RouteDecisionExport.parse({ ...exported, options: [{ ...first, account: "current" }] }),
    ).toThrow();
    expect(() =>
      RouteDecisionExport.parse({
        ...exported,
        options: [{ ...first, model: "/Users/me/diff.patch" }],
      }),
    ).toThrow();
    expect(() => RouteDecisionExport.parse({ ...exported, reason: "free text" })).toThrow();
    expect(() => routeDecisionPatch(decideRoute(input()), 0)).toThrow();
  });
});

describe("CLI", () => {
  async function decide(raw: unknown) {
    const script = join(import.meta.dir, "..", "src", "scripts", "audit-route.ts");
    const proc = Bun.spawn([process.execPath, "--no-env-file", script, "--decide"], {
      stdin: new Blob([JSON.stringify(raw)]),
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: "" },
    });
    return Promise.all([proc.exited, proc.stdout.text()]);
  }

  test("previews offline with no provider CLI on PATH", async () => {
    const [code, stdout] = await decide(input());
    expect(code).toBe(0);
    expect(JSON.parse(stdout).outcome.selected.model).toBe("gpt-6.3-astra");
    const [denied, report] = await decide(input({ workload: "implementation" }));
    expect(denied).toBe(2);
    expect(JSON.parse(report).outcome).toEqual({ kind: "denied", reason: "scope-denied" });
    const rawWithoutScope = input();
    const { scope: _omitted, ...policyWithoutScope } = rawWithoutScope.policy as Record<
      string,
      unknown
    >;
    const [missingScopeCode, missingScopeOut] = await decide({
      ...rawWithoutScope,
      policy: policyWithoutScope,
    });
    expect(missingScopeCode).toBe(2);
    expect(JSON.parse(missingScopeOut).outcome).toEqual({
      kind: "denied",
      reason: "scope-invalid",
    });
  });

  test("validates price uniqueness, positive amounts, 7-day evidence boundary, and unapproved pins", () => {
    expect(() =>
      decideRoute(
        input({
          prices: [
            { model: "gpt-6.3-astra", kind: "estimated", usd: 0.2 },
            { model: "gpt-6.3-astra", kind: "estimated", usd: 5 },
          ],
        }),
      ),
    ).toThrow(/Duplicate price/i);
    expect(() =>
      decideRoute(input({ prices: [{ model: "gpt-6.3-astra", kind: "measured", usd: 0 }] })),
    ).toThrow();
    expect(() =>
      decideRoute(input({ prices: [{ model: "gpt-6.3-astra", kind: "estimated", usd: 0 }] })),
    ).toThrow();

    const atSevenDays = decideRoute(
      input({
        evidence: [
          {
            harness: "codex",
            model: "gpt-6.3-astra",
            workload: "review",
            observedAt: NOW - EVIDENCE_STALE_MS,
            samples: 10,
            successes: 10,
          },
        ],
      }),
    );
    expect(option(atSevenDays, "gpt-6.3-astra")?.evidence.state).toBe("stale");

    const unapprovedPin = decideRoute(
      input({ pin: "claude-opus-5-6", installs: seats(["codex"]) }, { allowed: seats(["codex"]) }),
    );
    expect(unapprovedPin.outcome).toEqual({ kind: "manual", reason: "denied" });

    expect(() =>
      decideRoute(
        input({
          installs: [
            { harness: "codex", account: "current", models: ["gpt-6.3-astra"] },
            {
              harness: "codex",
              account: "current",
              models: ["gpt-6.3-astra"],
              capabilities: ["tools"],
            },
          ],
        }),
      ),
    ).toThrow(/Duplicate install/i);

    const multiAccountPin = decideRoute(
      input(
        {
          pin: "gpt-6.3-astra",
          installs: [
            { harness: "codex", account: "alpha", models: ["gpt-6.3-astra"] },
            { harness: "codex", account: "zeta", models: ["gpt-6.3-astra"] },
          ],
          capacity: [{ pool: "codex", account: "zeta", observedAt: NOW, remaining: 0 }],
        },
        { allowed: [{ harness: "codex", account: "zeta", models: ["gpt-6.3-astra"] }] },
      ),
    );
    expect(multiAccountPin.outcome).toEqual({ kind: "manual", reason: "exhausted" });

    const exhaustedAttempts = decideRoute(
      input({
        installs: seats(["codex"]),
        prices: [{ model: "gpt-6.3-astra", kind: "measured", usd: 0.5 }],
        budget: { usd: 5, maxAttempts: 2, attemptsUsed: 2 },
      }),
    );
    expect(option(exhaustedAttempts, "gpt-6.3-astra")?.reason).toBe("attempts-exhausted");
    expect(exhaustedAttempts.outcome).toEqual({ kind: "manual", reason: "no-eligible" });

    expect(() =>
      decideRoute(
        input({
          evidence: [
            {
              harness: "codex",
              model: "gpt-6.3-astra",
              workload: "review",
              observedAt: NOW,
              samples: 10,
              successes: 9,
            },
            {
              harness: "codex",
              model: "gpt-6.3-astra",
              workload: "review",
              observedAt: NOW,
              samples: 10,
              successes: 2,
            },
          ],
        }),
      ),
    ).toThrow(/Duplicate evidence/i);
  });
});
