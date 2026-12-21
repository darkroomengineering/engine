import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectCurrentHost,
  parseAgyUsageQuotaBand,
  probeSwarmEnvironment,
} from "../src/lib/swarm-probe.ts";
import {
  HEADLESS_CAPABILITIES,
  planSwarmBatch,
  type SwarmEnvironment,
  type SwarmHarness,
} from "../src/lib/swarm-routing.ts";

const POSIX = process.platform !== "win32";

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
      undefined,
      { allowProviders: "all" },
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
      model: "claude-opus-5-6",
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
      undefined,
      { allowProviders: "all" },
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
      undefined,
      { allowProviders: "all" },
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
      undefined,
      { allowProviders: "all" },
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
      undefined,
      { allowProviders: "all" },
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
      undefined,
      { allowProviders: "all" },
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
      undefined,
      { allowProviders: "all" },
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
      undefined,
      { allowProviders: "all" },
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
      undefined,
      { allowProviders: "all" },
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
            pin: { model: "claude-opus-5-6" },
            prompt: "Review Claude diff",
          },
        ],
      },
      makeEnv({ currentHost: "agy" }),
      undefined,
      { allowProviders: "all" },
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
      undefined,
      { allowProviders: "all" },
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
      undefined,
      { allowProviders: "all" },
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
      { allowProviders: "all" },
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
      undefined,
      { allowProviders: "all" },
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
      undefined,
      { allowProviders: "all" },
    );
    expect(missingPathPlan.ok).toBe(false);
    expect(missingPathPlan.scopeErrors[0]?.code).toBe("MISSING_PATHS");

    const escapePlan = planSwarmBatch(
      {
        allowAllInstalled: true,
        lanes: [{ id: "w1", role: "implement", paths: ["../outside"], prompt: "Escape" }],
      },
      makeEnv(),
      undefined,
      { allowProviders: "all" },
    );
    expect(escapePlan.ok).toBe(false);
    expect(escapePlan.scopeErrors[0]?.code).toBe("INVALID_PATH");
  });

  test("keeps CLI provider selection authoritative: manifest requesting all providers stays on currentHost without allowProviders and never widens a narrower list", () => {
    const manifestAll = {
      allowAllInstalled: true,
      lanes: [
        { id: "impl", role: "implement" as const, paths: ["src/a"], prompt: "Build feature" },
      ],
    };

    const withoutFlag = planSwarmBatch(manifestAll, makeEnv({ currentHost: "claude" }));
    expect(withoutFlag.ok).toBe(true);
    expect(withoutFlag.allowedHarnesses).toEqual(["claude"]);
    expect(withoutFlag.decisions[0]).toMatchObject({ kind: "cli", harness: "claude" });

    const standaloneWithoutFlag = planSwarmBatch(
      manifestAll,
      makeEnv({ currentHost: "standalone" }),
    );
    expect(standaloneWithoutFlag.ok).toBe(false);
    expect(standaloneWithoutFlag.allowedHarnesses).toEqual([]);

    const withAllFlag = planSwarmBatch(manifestAll, makeEnv({ currentHost: "claude" }), undefined, {
      allowProviders: "all",
    });
    expect(withAllFlag.ok).toBe(true);
    expect(withAllFlag.allowedHarnesses).toEqual(["claude", "codex", "agy"]);
    expect(withAllFlag.decisions[0]).toMatchObject({ kind: "cli", harness: "codex" });

    const withNarrowFlag = planSwarmBatch(
      manifestAll,
      makeEnv({ currentHost: "claude" }),
      undefined,
      { allowProviders: ["claude", "agy"] },
    );
    expect(withNarrowFlag.ok).toBe(true);
    expect(withNarrowFlag.allowedHarnesses).toEqual(["claude", "agy"]);
    expect(withNarrowFlag.decisions[0]).toMatchObject({ kind: "cli", harness: "claude" });
  });

  test("keeps CLI provider selection authoritative: manifest naming a single other provider stays on currentHost without allowProviders and only narrows when allowed", () => {
    const manifestCodex = {
      allowedHarnesses: ["codex" as const],
      lanes: [{ id: "plan", role: "plan" as const, prompt: "Design architecture" }],
    };

    const withoutFlag = planSwarmBatch(manifestCodex, makeEnv({ currentHost: "claude" }));
    expect(withoutFlag.ok).toBe(true);
    expect(withoutFlag.allowedHarnesses).toEqual(["claude"]);
    expect(withoutFlag.decisions[0]).toMatchObject({ kind: "cli", harness: "claude" });

    const standaloneWithoutFlag = planSwarmBatch(
      manifestCodex,
      makeEnv({ currentHost: "standalone" }),
    );
    expect(standaloneWithoutFlag.ok).toBe(false);
    expect(standaloneWithoutFlag.allowedHarnesses).toEqual([]);

    const withAllFlag = planSwarmBatch(
      manifestCodex,
      makeEnv({ currentHost: "claude" }),
      undefined,
      { allowProviders: "all" },
    );
    expect(withAllFlag.ok).toBe(true);
    expect(withAllFlag.allowedHarnesses).toEqual(["codex"]);
    expect(withAllFlag.decisions[0]).toMatchObject({ kind: "cli", harness: "codex" });

    const withExcludingFlag = planSwarmBatch(
      manifestCodex,
      makeEnv({ currentHost: "claude" }),
      undefined,
      { allowProviders: ["claude", "agy"] },
    );
    expect(withExcludingFlag.ok).toBe(false);
    expect(withExcludingFlag.allowedHarnesses).toEqual([]);
    expect(withExcludingFlag.decisions[0]).toMatchObject({ kind: "blocked" });
  });

  test("routes normally when a provider quota band is unknown while still deprioritizing critical and excluding exhausted", () => {
    const unknownEnv = makeEnv({
      harnesses: {
        agy: { quotaBand: "unknown" },
        claude: { quotaBand: "critical" },
      },
    });
    const plan = planSwarmBatch(
      {
        spread: false,
        lanes: [{ id: "exp", role: "explore", prompt: "Inspect repo" }],
      },
      unknownEnv,
      undefined,
      { allowProviders: "all" },
    );
    expect(plan.ok).toBe(true);
    expect(plan.decisions[0]).toMatchObject({ kind: "cli", harness: "agy" });
  });
});

describe("probeAgy — verified quota measurement and unknown fallback", () => {
  test("parseAgyUsageQuotaBand maps verified Gemini buckets and ignores 3P buckets", () => {
    const makePayload = (geminiWeekly: number, gemini5h: number, thirdPartyWeekly = 0.01) =>
      JSON.stringify({
        status: "SUCCESS",
        num_turns: 0,
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: geminiWeekly },
                  { id: "gemini-5h", window: "5h", remaining_fraction: gemini5h },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: thirdPartyWeekly },
                  { id: "3p-5h", window: "5h", remaining_fraction: 0 },
                ],
              },
            ],
          },
        },
      });

    expect(parseAgyUsageQuotaBand(makePayload(0.71, 0.98))).toBe("normal");
    expect(parseAgyUsageQuotaBand(makePayload(0.71, 0.35))).toBe("elevated");
    expect(parseAgyUsageQuotaBand(makePayload(0.1, 0.9))).toBe("critical");
    expect(parseAgyUsageQuotaBand(makePayload(0.8, 0.02))).toBe("exhausted");
  });

  test("parseAgyUsageQuotaBand ignores another provider's buckets inside a mixed group", () => {
    const mixedGroup = (buckets: readonly Record<string, unknown>[]) =>
      JSON.stringify({
        status: "SUCCESS",
        command: { name: "usage", data: { groups: [{ name: "All models", buckets }] } },
      });
    const exhaustedThirdParty = [
      { id: "3p-weekly", window: "weekly", remaining_fraction: 0 },
      { id: "3p-5h", window: "5h", remaining_fraction: 0 },
    ];

    expect(
      parseAgyUsageQuotaBand(
        mixedGroup([
          { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.71 },
          { id: "gemini-5h", window: "5h", remaining_fraction: 0.98 },
          ...exhaustedThirdParty,
        ]),
      ),
    ).toBe("normal");
    // Unnamed buckets count only when the group itself is Gemini's.
    expect(
      parseAgyUsageQuotaBand(
        mixedGroup([
          { id: "gemini-5h", window: "5h", remaining_fraction: 0.98 },
          { window: "weekly", remaining_fraction: 0 },
        ]),
      ),
    ).toBe("normal");
  });

  test("parseAgyUsageQuotaBand returns unknown whenever usage data is missing, failed, or invalid", () => {
    expect(parseAgyUsageQuotaBand("")).toBe("unknown");
    expect(parseAgyUsageQuotaBand("not json")).toBe("unknown");
    expect(parseAgyUsageQuotaBand(JSON.stringify({ status: "ERROR" }))).toBe("unknown");
    expect(
      parseAgyUsageQuotaBand(
        JSON.stringify({
          status: "SUCCESS",
          command: { name: "usage", data: { groups: [] } },
        }),
      ),
    ).toBe("unknown");
    expect(
      parseAgyUsageQuotaBand(
        JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Claude and GPT models",
                  buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 0.9 }],
                },
              ],
            },
          },
        }),
      ),
    ).toBe("unknown");
    expect(
      parseAgyUsageQuotaBand(
        JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    { id: "gemini-weekly", window: "weekly", remaining_fraction: 1.5 },
                    { id: "gemini-5h", window: "5h", remaining_fraction: -0.1 },
                  ],
                },
              ],
            },
          },
        }),
      ),
    ).toBe("unknown");
  });

  test.skipIf(!POSIX)(
    "probeSwarmEnvironment reports unknown when agy usage is unavailable and verified bands when agy usage --json succeeds",
    async () => {
      const binDir = await mkdtemp(join(tmpdir(), "swarm-probe-agy-"));
      try {
        const agyPath = join(binDir, "agy");

        // 1. Failing usage command must NEVER report a measured "normal" quota.
        await writeFile(
          agyPath,
          '#!/bin/sh\nif [ "$1" = "usage" ] && [ "$2" = "--json" ]; then echo "offline" >&2; exit 1; fi\nexit 99\n',
        );
        await chmod(agyPath, 0o755);
        const unavailableEnv = await probeSwarmEnvironment({ env: { PATH: binDir } });
        expect(unavailableEnv.harnesses.agy.installed).toBe(true);
        expect(unavailableEnv.harnesses.agy.available).toBe(true);
        expect(unavailableEnv.harnesses.agy.quotaBand).toBe("unknown");
        expect(unavailableEnv.harnesses.agy.quotaBand).not.toBe("normal");
        expect(unavailableEnv.harnesses.agy.reason).toBe("ready (quota unknown)");

        // 2. Malformed/empty output must report "unknown".
        await writeFile(agyPath, "#!/bin/sh\nexit 0\n");
        await chmod(agyPath, 0o755);
        const emptyEnv = await probeSwarmEnvironment({ env: { PATH: binDir } });
        expect(emptyEnv.harnesses.agy.quotaBand).toBe("unknown");

        // 3. Timed-out usage command must report "unknown".
        // PATH holds only the stub, so the script names /bin/sleep and writes the
        // markers with a shell builtin. The start marker proves the usage command
        // ran; a finish marker after the timeout means the probe stopped waiting
        // without stopping the command.
        const startedMarker = join(binDir, "usage-started");
        const finishedMarker = join(binDir, "usage-finished");
        await writeFile(
          agyPath,
          `#!/bin/sh\nif [ "$1" = "usage" ] && [ "$2" = "--json" ]; then\n  : > "${startedMarker}"\n  /bin/sleep 1\n  : > "${finishedMarker}"\nfi\n`,
        );
        await chmod(agyPath, 0o755);
        const timeoutStartedAt = performance.now();
        const timedOutEnv = await probeSwarmEnvironment({
          env: { PATH: binDir },
          agyUsageTimeoutMs: 150,
        });
        expect(timedOutEnv.harnesses.agy.quotaBand).toBe("unknown");
        expect(performance.now() - timeoutStartedAt).toBeLessThan(1_000);
        expect(await Bun.file(startedMarker).exists()).toBe(true);
        await Bun.sleep(1_500);
        expect(await Bun.file(finishedMarker).exists()).toBe(false);

        // 4. Verified `agy usage --json` measurement (without spawning any model) reports measured band.
        const measuredPayload = JSON.stringify({
          status: "SUCCESS",
          num_turns: 0,
          usage: { total_tokens: 0 },
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.12 },
                    { id: "gemini-5h", window: "5h", remaining_fraction: 0.9 },
                  ],
                },
              ],
            },
          },
        });
        await writeFile(
          agyPath,
          `#!/bin/sh\nif [ "$1" != "usage" ] || [ "$2" != "--json" ]; then exit 42; fi\nprintf '%s\\n' '${measuredPayload}'\n`,
        );
        await chmod(agyPath, 0o755);
        const measuredEnv = await probeSwarmEnvironment({ env: { PATH: binDir } });
        expect(measuredEnv.harnesses.agy.installed).toBe(true);
        expect(measuredEnv.harnesses.agy.available).toBe(true);
        expect(measuredEnv.harnesses.agy.quotaBand).toBe("critical");
        expect(measuredEnv.harnesses.agy.reason).toBe("ready (quota critical)");

        // 5. Missing binary reports "unknown" (never "normal").
        const missingDir = await mkdtemp(join(tmpdir(), "swarm-probe-empty-"));
        try {
          const missingEnv = await probeSwarmEnvironment({ env: { PATH: missingDir } });
          expect(missingEnv.harnesses.agy.installed).toBe(false);
          expect(missingEnv.harnesses.agy.quotaBand).toBe("unknown");
        } finally {
          await rm(missingDir, { recursive: true, force: true });
        }
      } finally {
        await rm(binDir, { recursive: true, force: true });
      }
    },
  );
});
