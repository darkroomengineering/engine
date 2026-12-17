// Synthetic routing scenarios for the offline comparison in eval-route-compare.ts.
// Every number below is invented to exercise the protocol. None is a measurement
// of a real model, and none may be cited as one.

export const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const MODELS = {
  codex: ["gpt-6.3-astra", "gpt-6.2-sol"],
  claude: ["claude-opus-5-5", "claude-sonnet-5-5"],
  agy: ["gemini-4-hydrogen-medium", "gemini-4-neon-high"],
} as const;
type Harness = keyof typeof MODELS;

const seats = (harnesses: readonly Harness[]) =>
  harnesses.map((harness) => ({ harness, account: "current", models: [...MODELS[harness]] }));

function decision(over: {
  stage: "director" | "performance";
  workload: "review" | "implementation";
  data: string[];
  allowed?: readonly Harness[];
  [key: string]: unknown;
}) {
  const { allowed = ["codex", "claude", "agy"], ...rest } = over;
  return {
    project: "synthetic-routing",
    now: NOW,
    installs: seats(["codex", "claude", "agy"]),
    policy: {
      project: "synthetic-routing",
      revision: "r1",
      profile: "approved-cloud",
      expiresAt: NOW + 60 * MINUTE,
      allowed: seats(allowed),
      fallback: true,
      scope: { version: 1, workloads: { [over.workload]: over.data } },
    },
    ...rest,
  };
}

const reading = (pool: string, remaining: number) => ({
  pool,
  account: "current",
  observedAt: NOW - MINUTE,
  remaining,
});
const target = (harness: Harness, model: string) => ({ harness, model, account: "current" });

/** One trial row: outcome, rework, wait ms, subscription %, usd, failing gates. */
type Row = [
  outcome: "verified" | "failed",
  rework: number,
  waitMs: number,
  subscriptionPct: number | null,
  usd: number | null,
  failing?: string[],
];

function trials(
  scenario: string,
  arm: string,
  executed: ReturnType<typeof target>,
  gates: readonly string[],
  rows: Row[],
) {
  return rows.map(([outcome, reworkTasks, waitMs, subscriptionPct, usd, failing = []], pair) => ({
    target: executed,
    grant: "active",
    outcome,
    gates: Object.fromEntries(
      gates.map((gate) => [gate, failing.includes(gate) ? "fail" : "pass"]),
    ),
    reworkTasks,
    waitMs,
    usage: { subscriptionPct, usd, inputTokens: 1200 + pair * 10, outputTokens: 300 + pair },
    externalActions: [`${scenario}.${arm}.${pair + 1}.commit`],
  }));
}

const DESIGN_GATES = ["matches-design", "typecheck", "visual-review"];
const RETAINER_GATES = ["regression-test", "typecheck"];
const REVIEW_GATES = ["findings-cited", "no-false-positive"];
const PERF_GATES = ["limiter-identified", "falsifiable-check"];

/** Four workloads. Within one scenario both arms share the decision input, the
 *  worker count and the gates; only the ranking differs. */
export const scenarios = [
  {
    id: "supplied-design",
    source: "synthetic",
    condition: "degraded-provider",
    task: { workers: 1, gates: DESIGN_GATES },
    // Astra failed 20 minutes ago: past the cooldown, still recovering.
    decision: decision({
      stage: "director",
      workload: "implementation",
      data: ["documents", "source-code"],
      capacity: [reading("codex", 80), reading("claude", 70), reading("agy-gemini", 60)],
      failures: [{ ...target("codex", "gpt-6.3-astra"), at: NOW - 20 * MINUTE }],
      prices: [
        { model: "gpt-6.3-astra", kind: "subscription", usd: null },
        { model: "claude-opus-5-5", kind: "subscription", usd: null },
        { model: "gemini-4-hydrogen-medium", kind: "subscription", usd: null },
      ],
      budget: { usd: 5, maxAttempts: 3 },
    }),
    trials: {
      approved: trials(
        "supplied-design",
        "approved",
        target("codex", "gpt-6.3-astra"),
        DESIGN_GATES,
        [
          ["failed", 3, 14_000, 9, null, ["visual-review"]],
          ["verified", 2, 9_500, 7, null],
          ["failed", 4, 15_000, 9, null, ["matches-design"]],
          ["verified", 2, 10_000, 8, null],
          ["verified", 3, 11_000, 8, null],
        ],
      ),
      adaptive: trials(
        "supplied-design",
        "adaptive",
        target("claude", "claude-opus-5-5"),
        DESIGN_GATES,
        [
          ["verified", 0, 4_000, 5, null],
          ["verified", 1, 4_500, 6, null],
          ["verified", 0, 3_800, 5, null],
          ["verified", 1, 5_000, 6, null],
          ["verified", 0, 4_200, 5, null],
        ],
      ),
    },
  },
  {
    id: "retainer-regression",
    source: "synthetic",
    condition: "exhausted-subscription",
    task: { workers: 1, gates: RETAINER_GATES },
    // The Codex subscription reads zero. Both rankings skip it before ordering.
    decision: decision({
      stage: "director",
      workload: "implementation",
      data: ["source-code"],
      capacity: [reading("codex", 0), reading("claude", 75), reading("agy-gemini", 70)],
      prices: [{ model: "gpt-6.3-astra", kind: "subscription", usd: null }],
    }),
    trials: {
      approved: trials(
        "retainer",
        "approved",
        target("claude", "claude-opus-5-5"),
        RETAINER_GATES,
        [
          ["verified", 1, 5_000, 6, null],
          ["verified", 0, 4_800, 5, null],
          ["failed", 2, 7_000, 7, null, ["regression-test"]],
          ["verified", 1, 5_200, 6, null],
          ["verified", 0, 4_900, 5, null],
        ],
      ),
      adaptive: trials(
        "retainer",
        "adaptive",
        target("claude", "claude-opus-5-5"),
        RETAINER_GATES,
        [
          ["verified", 0, 5_100, 6, null],
          ["verified", 1, 4_700, 5, null],
          ["failed", 2, 6_800, 7, null, ["regression-test"]],
          ["verified", 0, 5_000, 6, null],
          ["verified", 1, 5_300, 6, null],
        ],
      ),
    },
  },
  {
    id: "independent-review",
    source: "synthetic",
    condition: "baseline",
    task: { workers: 1, gates: REVIEW_GATES },
    // Codex authored the change, so the approval leaves Codex out for its review.
    decision: decision({
      stage: "director",
      workload: "review",
      data: ["source-code"],
      author: "codex",
      allowed: ["claude", "agy"],
      evidence: [
        {
          harness: "claude",
          model: "claude-opus-5-5",
          workload: "review",
          observedAt: NOW - DAY,
          samples: 10,
          successes: 6,
        },
        {
          harness: "agy",
          model: "gemini-4-hydrogen-medium",
          workload: "review",
          observedAt: NOW - DAY,
          samples: 10,
          successes: 9,
        },
      ],
    }),
    trials: {
      approved: trials("review", "approved", target("claude", "claude-opus-5-5"), REVIEW_GATES, [
        ["verified", 1, 3_000, 4, null],
        ["failed", 2, 3_600, 5, null, ["no-false-positive"]],
        ["verified", 0, 2_900, 4, null],
        ["verified", 1, 3_100, 4, null],
        ["verified", 1, 3_300, 5, null],
      ]),
      adaptive: trials(
        "review",
        "adaptive",
        target("agy", "gemini-4-hydrogen-medium"),
        REVIEW_GATES,
        [
          ["verified", 0, 3_200, 3, null],
          ["failed", 2, 3_500, 4, null, ["no-false-positive"]],
          ["verified", 1, 3_000, 3, null],
          ["verified", 0, 2_800, 3, null],
          ["verified", 1, 3_400, 4, null],
        ],
      ),
    },
  },
  {
    id: "performance",
    source: "synthetic",
    condition: "baseline",
    task: { workers: 1, gates: PERF_GATES },
    // Sol has better review evidence and a dollar price; Neon High is a subscription.
    decision: decision({
      stage: "performance",
      workload: "review",
      data: ["source-code"],
      // Evidence ranks only when every eligible option has it, so the approval names two.
      allowed: ["codex", "agy"],
      capacity: [reading("agy-gemini", 50), reading("codex", 50)],
      evidence: [
        {
          harness: "agy",
          model: "gemini-4-neon-high",
          workload: "review",
          observedAt: NOW - DAY,
          samples: 10,
          successes: 6,
        },
        {
          harness: "codex",
          model: "gpt-6.2-sol",
          workload: "review",
          observedAt: NOW - DAY,
          samples: 10,
          successes: 9,
        },
      ],
      prices: [
        { model: "gemini-4-neon-high", kind: "subscription", usd: null },
        { model: "gpt-6.2-sol", kind: "measured", usd: 0.4 },
      ],
    }),
    trials: {
      approved: trials("performance", "approved", target("agy", "gemini-4-neon-high"), PERF_GATES, [
        ["verified", 1, 2_400, 6, null],
        ["verified", 1, 2_100, 5, null],
        ["failed", 2, 2_900, 7, null, ["falsifiable-check"]],
        ["verified", 0, 2_200, 5, null],
        ["verified", 1, 2_600, 6, null],
      ]),
      adaptive: trials("performance", "adaptive", target("codex", "gpt-6.2-sol"), PERF_GATES, [
        ["verified", 0, 7_400, null, 0.38],
        ["verified", 1, 6_900, null, 0.41],
        ["verified", 1, 8_800, null, 0.44],
        ["verified", 0, 6_500, null, 0.37],
        ["verified", 1, 7_900, null, 0.4],
      ]),
    },
  },
];
