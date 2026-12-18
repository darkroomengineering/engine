import { describe, expect, test } from "bun:test";
import { detectCurrentHost } from "../src/lib/swarm-probe.ts";
import {
  HEADLESS_CAPABILITIES,
  planSwarmBatch,
  type SwarmEnvironment,
  type SwarmHarness,
} from "../src/lib/swarm-routing.ts";

function makeEnv(
  overrides: {
    currentHost?: SwarmEnvironment["currentHost"];
    harnesses?: Partial<Record<SwarmHarness, Partial<SwarmEnvironment["harnesses"][SwarmHarness]>>>;
  } = {},
): SwarmEnvironment {
  const base = (harness: SwarmHarness) => ({
    harness,
    installed: true,
    binaryPath: `/usr/local/bin/${harness}`,
    available: true,
    quotaBand: "normal" as const,
    reason: "ready",
    capabilities: HEADLESS_CAPABILITIES[harness],
    ...overrides.harnesses?.[harness],
  });
  return {
    currentHost: overrides.currentHost ?? "claude",
    detectedAt: "2026-12-18T17:00:00.000Z",
    harnesses: {
      claude: base("claude"),
      codex: base("codex"),
      agy: base("agy"),
    },
  };
}

describe("detectCurrentHost", () => {
  test("identifies claude, agy, codex, and standalone hosts from environment", () => {
    expect(detectCurrentHost({ CLAUDECODE: "1" })).toBe("claude");
    expect(detectCurrentHost({ ANTIGRAVITY_AGENT: "1" })).toBe("agy");
    expect(detectCurrentHost({ CODEX_THREAD_ID: "t-1" })).toBe("codex");
    expect(detectCurrentHost({})).toBe("standalone");
  });
});

describe("planSwarmBatch — role routing and fallback", () => {
  test("selects best-fit provider/model for each role when all CLIs are installed and allowed", () => {
    const plan = planSwarmBatch(
      {
        allowAllInstalled: true,
        spread: false,
        lanes: [
          { id: "p", role: "plan", prompt: "Design architecture" },
          { id: "i", role: "implement", paths: ["src/a"], prompt: "Build feature" },
          { id: "e", role: "explore", prompt: "Map call graph" },
          { id: "pf", role: "perf", prompt: "Profile frames" },
          { id: "s", role: "security", prompt: "Audit auth" },
          { id: "r", role: "review", prompt: "Review diff" },
        ],
      },
      makeEnv(),
    );

    expect(plan.ok).toBe(true);
    const byId = new Map(plan.decisions.map((d) => [d.laneId, d]));
    expect(byId.get("p")).toMatchObject({
      kind: "cli",
      harness: "claude",
      model: "claude-fable-5-2",
    });
    expect(byId.get("i")).toMatchObject({ kind: "cli", harness: "codex", model: "gpt-6.3-astra" });
    expect(byId.get("e")).toMatchObject({
      kind: "cli",
      harness: "agy",
      model: "gemini-4-neon-high",
    });
    expect(byId.get("pf")).toMatchObject({
      kind: "cli",
      harness: "agy",
      model: "gemini-4-neon-high",
    });
    expect(byId.get("s")).toMatchObject({
      kind: "cli",
      harness: "claude",
      model: "claude-opus-5-5",
    });
    expect(byId.get("r")).toMatchObject({ kind: "cli", harness: "codex", model: "gpt-6.3-astra" });
  });

  test("falls back cleanly when preferred CLIs are missing or exhausted", () => {
    const env = makeEnv({
      harnesses: {
        codex: { installed: false, available: false, binaryPath: null, reason: "not found" },
        claude: { quotaBand: "exhausted" },
      },
    });
    const plan = planSwarmBatch(
      {
        allowAllInstalled: true,
        lanes: [
          { id: "impl", role: "implement", paths: ["src/a"], prompt: "Implement A" },
          { id: "plan", role: "plan", prompt: "Plan B" },
        ],
      },
      env,
    );

    expect(plan.ok).toBe(true);
    for (const d of plan.decisions) {
      expect(d.kind).toBe("cli");
      if (d.kind === "cli") expect(d.harness).toBe("agy");
    }
  });

  test("deprioritizes critical quota band behind normal harnesses", () => {
    const env = makeEnv({ harnesses: { claude: { quotaBand: "critical" } } });
    const plan = planSwarmBatch(
      {
        allowAllInstalled: true,
        spread: false,
        lanes: [{ id: "sec", role: "security", prompt: "Audit endpoints" }],
      },
      env,
    );
    expect(plan.ok).toBe(true);
    expect(plan.decisions[0]).toMatchObject({
      kind: "cli",
      harness: "codex",
      model: "gpt-6.3-astra",
    });
  });

  test("spreads repeated same-role lanes across healthy installed harnesses when spread is enabled", () => {
    const plan = planSwarmBatch(
      {
        allowAllInstalled: true,
        spread: true,
        lanes: [
          { id: "a", role: "implement", paths: ["src/a"], prompt: "Task A" },
          { id: "b", role: "implement", paths: ["src/b"], prompt: "Task B" },
          { id: "c", role: "implement", paths: ["src/c"], prompt: "Task C" },
        ],
      },
      makeEnv(),
    );
    expect(plan.ok).toBe(true);
    const harnesses = plan.decisions.map((d) => (d.kind === "cli" ? d.harness : null));
    expect(new Set(harnesses)).toEqual(new Set(["codex", "claude", "agy"]));
  });

  test("enforces author independence on review and security lanes", () => {
    const plan = planSwarmBatch(
      {
        allowAllInstalled: true,
        author: "codex",
        lanes: [
          { id: "rev", role: "review", prompt: "Review Codex diff" },
          {
            id: "pinned-same",
            role: "review",
            pin: { harness: "codex" },
            prompt: "Should refuse author family",
          },
        ],
      },
      makeEnv(),
    );

    expect(plan.ok).toBe(false);
    expect(plan.decisions[0]).toMatchObject({ kind: "cli", harness: "agy" });
    expect(plan.decisions[1]).toMatchObject({ kind: "blocked" });
  });
});

describe("planSwarmBatch — policy, MCP capabilities, and write-scope fencing", () => {
  test("confines dispatch to currentHost by default so client repos never leak cross-provider", () => {
    const plan = planSwarmBatch(
      {
        lanes: [{ id: "perf", role: "perf", prompt: "Analyze layout thrash" }],
      },
      makeEnv({ currentHost: "claude" }),
    );
    expect(plan.ok).toBe(true);
    expect(plan.allowedHarnesses).toEqual(["claude"]);
    expect(plan.decisions[0]).toMatchObject({ kind: "cli", harness: "claude" });
  });

  test("blocks standalone planning when no providers are explicitly allowed", () => {
    const plan = planSwarmBatch(
      {
        lanes: [{ id: "e", role: "explore", prompt: "Explore" }],
      },
      makeEnv({ currentHost: "standalone" }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.decisions[0]).toMatchObject({ kind: "blocked" });
  });

  test("routes lanes requiring host MCP tools to native-subagent", () => {
    const plan = planSwarmBatch(
      {
        allowAllInstalled: true,
        lanes: [
          {
            id: "qa",
            role: "test",
            mode: "read",
            capabilities: ["mcp:browsee"],
            prompt: "Inspect localhost UI",
          },
        ],
      },
      makeEnv({ currentHost: "agy" }),
    );
    expect(plan.ok).toBe(true);
    expect(plan.decisions[0]).toMatchObject({
      kind: "native-subagent",
      host: "agy",
      nativeAgent: "tester",
      model: "flash",
    });
  });

  test("enforces author independence even when an MCP-required review lane targets the current host", () => {
    const plan = planSwarmBatch(
      {
        allowAllInstalled: true,
        author: "claude",
        lanes: [
          {
            id: "rev-mcp",
            role: "review",
            capabilities: ["mcp:tldr"],
            prompt: "Review Claude diff using tldr",
          },
        ],
      },
      makeEnv({ currentHost: "claude" }),
    );
    expect(plan.ok).toBe(false);
    expect(plan.decisions[0]).toMatchObject({ kind: "blocked" });
    expect(plan.decisions[0]?.blocked[0]?.reason).toContain("author-independence");
  });

  test("rejects verify commands on read-only lanes", () => {
    const plan = planSwarmBatch(
      {
        allowAllInstalled: true,
        lanes: [
          {
            id: "read-verify",
            role: "explore",
            prompt: "Inspect code",
            verify: "bun run typecheck",
          },
        ],
      },
      makeEnv(),
    );
    expect(plan.ok).toBe(false);
    expect(plan.decisions[0]).toMatchObject({ kind: "blocked" });
    expect(plan.decisions[0]?.reason).toContain("write lanes");
  });

  test("rejects incompatible harness pins and checks pinned model family for MCP lanes", () => {
    const wrongHarnessPlan = planSwarmBatch(
      {
        allowAllInstalled: true,
        lanes: [
          {
            id: "mcp-pinned",
            role: "explore",
            capabilities: ["mcp:tldr"],
            pin: { harness: "codex" },
            prompt: "Use tldr",
          },
        ],
      },
      makeEnv({ currentHost: "claude" }),
    );
    expect(wrongHarnessPlan.ok).toBe(false);
    expect(wrongHarnessPlan.decisions[0]).toMatchObject({ kind: "blocked" });
    expect(wrongHarnessPlan.decisions[0]?.reason).toContain("Pinned to codex");

    const pinnedModelIndependence = planSwarmBatch(
      {
        allowAllInstalled: true,
        author: "claude",
        lanes: [
          {
            id: "rev-mcp-pinned",
            role: "review",
            capabilities: ["mcp:tldr"],
            pin: { model: "claude-opus-5-5" },
            prompt: "Review Claude diff",
          },
        ],
      },
      makeEnv({ currentHost: "agy" }),
    );
    expect(pinnedModelIndependence.ok).toBe(false);
    expect(pinnedModelIndependence.decisions[0]).toMatchObject({ kind: "blocked" });
    expect(pinnedModelIndependence.decisions[0]?.blocked[0]?.reason).toContain(
      "author-independence (claude)",
    );
  });

  test("filters headless capabilities by execution mode so read-mode shell routes only to codex", () => {
    const plan = planSwarmBatch(
      {
        allowAllInstalled: true,
        lanes: [
          {
            id: "shell-read",
            role: "perf",
            capabilities: ["shell"],
            prompt: "Run read-only benchmark",
          },
        ],
      },
      makeEnv(),
    );
    expect(plan.ok).toBe(true);
    expect(plan.decisions[0]).toMatchObject({ kind: "cli", harness: "codex" });

    const agyOnlyPlan = planSwarmBatch(
      {
        allowedHarnesses: ["agy"],
        lanes: [
          {
            id: "shell-read-agy",
            role: "perf",
            capabilities: ["shell"],
            prompt: "Run read-only benchmark",
          },
        ],
      },
      makeEnv({ currentHost: "agy" }),
    );
    expect(agyOnlyPlan.ok).toBe(false);
    expect(agyOnlyPlan.decisions[0]).toMatchObject({ kind: "blocked" });
    expect(agyOnlyPlan.decisions[0]?.blocked[0]?.reason).toContain("missing-capability (shell)");
  });

  test("unions batch.author and lane.author so lane metadata cannot weaken reviewer independence", () => {
    const plan = planSwarmBatch(
      {
        allowAllInstalled: true,
        author: "codex",
        lanes: [
          {
            id: "rev-override",
            role: "review",
            author: "claude",
            prompt: "Review diff",
          },
        ],
      },
      makeEnv(),
    );
    expect(plan.ok).toBe(true);
    expect(plan.decisions[0]).toMatchObject({ kind: "cli", harness: "agy", family: "gemini" });
  });

  test("blocks CLI write lanes during planning when repository is not a Git repository", () => {
    const plan = planSwarmBatch(
      {
        allowAllInstalled: true,
        lanes: [{ id: "w1", role: "implement", paths: ["src/api"], prompt: "Edit api" }],
      },
      makeEnv(),
      {
        isGitRepo: false,
        repoId: "non-git",
        worktreeRoot: "/tmp/not-a-git-repo",
        gitDir: null,
        commonGitDir: null,
        defaultStorePath: null,
        worktreeRoots: ["/tmp/not-a-git-repo"],
        ignoreCase: false,
      },
    );
    expect(plan.ok).toBe(false);
    expect(plan.decisions[0]).toMatchObject({ kind: "blocked" });
    expect(plan.decisions[0]?.reason).toContain("Git repository");
  });

  test("rejects overlapping write paths, missing paths, and traversal escapes before spawning", () => {
    const overlapPlan = planSwarmBatch(
      {
        allowAllInstalled: true,
        lanes: [
          { id: "w1", role: "implement", paths: ["src/api"], prompt: "Edit api" },
          { id: "w2", role: "implement", paths: ["src/api/users.ts"], prompt: "Edit users" },
        ],
      },
      makeEnv(),
    );
    expect(overlapPlan.ok).toBe(false);
    expect(overlapPlan.scopeErrors[0]?.code).toBe("PATH_OVERLAP");

    const missingPathPlan = planSwarmBatch(
      {
        allowAllInstalled: true,
        lanes: [
          { id: "w1", role: "implement", paths: ["src/a"], prompt: "Edit a" },
          { id: "w2", role: "implement", prompt: "Edit b without paths" },
        ],
      },
      makeEnv(),
    );
    expect(missingPathPlan.ok).toBe(false);
    expect(missingPathPlan.scopeErrors[0]?.code).toBe("MISSING_PATHS");

    const escapePlan = planSwarmBatch(
      {
        allowAllInstalled: true,
        lanes: [{ id: "w1", role: "implement", paths: ["../outside"], prompt: "Escape" }],
      },
      makeEnv(),
    );
    expect(escapePlan.ok).toBe(false);
    expect(escapePlan.scopeErrors[0]?.code).toBe("INVALID_PATH");
  });
});
