import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  detectCurrentHost,
  parseAgyUsageQuotaBand,
  probeSwarmEnvironment,
} from "../src/lib/swarm-probe.ts";
import {
  HEADLESS_CAPABILITIES,
  loadSwarmHostPolicy,
  loadSwarmRepoConfig,
  planExecutionWaves,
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

  test.skipIf(!POSIX)(
    "probeSwarmEnvironment skips excluded harnesses without spawning slow/hanging agy",
    async () => {
      const binDir = await mkdtemp(join(tmpdir(), "swarm-probe-skip-agy-"));
      try {
        const invokedMarker = join(binDir, "agy-invoked");
        const agyPath = join(binDir, "agy");
        const claudePath = join(binDir, "claude");
        await writeFile(claudePath, "#!/bin/sh\nexit 0\n");
        await chmod(claudePath, 0o755);
        await writeFile(agyPath, `#!/bin/sh\n: > "${invokedMarker}"\n/bin/sleep 30\n`);
        await chmod(agyPath, 0o755);

        const startedAt = performance.now();
        const env = await probeSwarmEnvironment({
          env: { PATH: binDir, CLAUDECODE: "1" },
          harnesses: ["claude"],
        });
        expect(performance.now() - startedAt).toBeLessThan(1_000);
        expect(env.harnesses.claude.available).toBe(true);
        expect(env.harnesses.agy.installed).toBe(false);
        expect(env.harnesses.agy.available).toBe(false);
        expect(env.harnesses.agy.quotaBand).toBe("unknown");
        expect(env.harnesses.agy.reason).toContain("skipped");
        expect(await Bun.file(invokedMarker).exists()).toBe(false);
      } finally {
        await rm(binDir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(!POSIX)(
    "probeSwarmEnvironment caches verified agy quota bands within TTL and refreshes on expiry",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "swarm-probe-agy-cache-"));
      try {
        const binDir = join(root, "bin");
        const homeDir = join(root, "home");
        await mkdir(binDir, { recursive: true });
        await mkdir(homeDir, { recursive: true });
        const countFile = join(root, "calls.log");
        const agyPath = join(binDir, "agy");
        const payload = JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.9 }],
                },
              ],
            },
          },
        });
        await writeFile(
          agyPath,
          `#!/bin/sh\necho x >> "${countFile}"\nprintf '%s\\n' '${payload}'\n`,
        );
        await chmod(agyPath, 0o755);

        const baseEnv = { PATH: binDir, HOME: homeDir };
        const t0 = 1_700_000_000_000;
        const first = await probeSwarmEnvironment({
          env: baseEnv,
          harnesses: ["agy"],
          now: t0,
          agyUsageCacheTtlMs: 30_000,
        });
        expect(first.harnesses.agy.quotaBand).toBe("normal");
        expect((await Bun.file(countFile).text()).trim().split("\n")).toHaveLength(1);

        // Within 30s TTL -> hits disk cache without spawning agy again.
        const second = await probeSwarmEnvironment({
          env: baseEnv,
          harnesses: ["agy"],
          now: t0 + 10_000,
          agyUsageCacheTtlMs: 30_000,
        });
        expect(second.harnesses.agy.quotaBand).toBe("normal");
        expect((await Bun.file(countFile).text()).trim().split("\n")).toHaveLength(1);

        // Past 30s TTL -> refreshes live.
        const third = await probeSwarmEnvironment({
          env: baseEnv,
          harnesses: ["agy"],
          now: t0 + 31_000,
          agyUsageCacheTtlMs: 30_000,
        });
        expect(third.harnesses.agy.quotaBand).toBe("normal");
        expect((await Bun.file(countFile).text()).trim().split("\n")).toHaveLength(2);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("planExecutionWaves & planSwarmBatch — DAG dependency waves", () => {
  test("flat batch with no dependsOn produces a single wave in manifest order", () => {
    const plan = planSwarmBatch(
      {
        lanes: [
          { id: "alpha", role: "explore", prompt: "Explore alpha" },
          { id: "beta", role: "plan", prompt: "Plan beta" },
          { id: "gamma", role: "perf", prompt: "Profile gamma" },
        ],
      },
      makeEnv(),
      undefined,
      { allowProviders: "all" },
    );

    expect(plan.ok).toBe(true);
    expect(plan.dependencyErrors).toEqual([]);
    expect(plan.waves).toEqual([["alpha", "beta", "gamma"]]);
  });

  test("multi-stage DAG partitions into topological waves preserving manifest order", () => {
    const plan = planSwarmBatch(
      {
        lanes: [
          { id: "explore", role: "explore", prompt: "Map repo" },
          {
            id: "implement-a",
            role: "implement",
            paths: ["src/a"],
            dependsOn: ["explore"],
            prompt: "Implement A",
          },
          {
            id: "implement-b",
            role: "implement",
            paths: ["src/b"],
            dependsOn: ["explore"],
            prompt: "Implement B",
          },
          {
            id: "review",
            role: "review",
            dependsOn: ["implement-a", "implement-b"],
            prompt: "Review A and B",
          },
        ],
      },
      makeEnv(),
      undefined,
      { allowProviders: "all" },
    );

    expect(plan.ok).toBe(true);
    expect(plan.dependencyErrors).toEqual([]);
    expect(plan.waves).toEqual([["explore"], ["implement-a", "implement-b"], ["review"]]);
  });

  test("preserves manifest order inside waves even when lanes are listed out of topological order and deduplicates dependsOn", () => {
    const result = planExecutionWaves([
      { id: "review", role: "review", dependsOn: ["b", "a", "a"], prompt: "Review" },
      { id: "b", role: "implement", dependsOn: ["explore"], prompt: "Build B" },
      { id: "a", role: "implement", dependsOn: ["explore", "explore"], prompt: "Build A" },
      { id: "explore", role: "explore", prompt: "Explore" },
    ]);

    expect(result.errors).toEqual([]);
    expect(result.waves).toEqual([["explore"], ["b", "a"], ["review"]]);
  });

  test("places lane with transitive dependencies after its latest upstream wave", () => {
    const result = planExecutionWaves([
      { id: "a", role: "explore", prompt: "A" },
      { id: "b", role: "plan", dependsOn: ["a"], prompt: "B" },
      { id: "c", role: "review", dependsOn: ["a", "b"], prompt: "C" },
    ]);

    expect(result.errors).toEqual([]);
    expect(result.waves).toEqual([["a"], ["b"], ["c"]]);
  });

  test("rejects self-dependency with SELF_DEPENDENCY and sets plan.ok = false", () => {
    const plan = planSwarmBatch(
      {
        lanes: [{ id: "self", role: "explore", dependsOn: ["self"], prompt: "Loop on self" }],
      },
      makeEnv(),
      undefined,
      { allowProviders: "all" },
    );

    expect(plan.ok).toBe(false);
    expect(plan.waves).toEqual([]);
    expect(plan.dependencyErrors).toHaveLength(1);
    expect(plan.dependencyErrors[0]?.code).toBe("SELF_DEPENDENCY");
    expect(plan.dependencyErrors[0]?.lanes).toEqual(["self"]);
  });

  test("rejects unknown dependency with UNKNOWN_DEPENDENCY and sets plan.ok = false", () => {
    const plan = planSwarmBatch(
      {
        lanes: [
          { id: "child", role: "explore", dependsOn: ["ghost"], prompt: "Depends on missing lane" },
        ],
      },
      makeEnv(),
      undefined,
      { allowProviders: "all" },
    );

    expect(plan.ok).toBe(false);
    expect(plan.waves).toEqual([]);
    expect(plan.dependencyErrors).toHaveLength(1);
    expect(plan.dependencyErrors[0]?.code).toBe("UNKNOWN_DEPENDENCY");
    expect(plan.dependencyErrors[0]?.lanes).toEqual(["child"]);
    expect(plan.dependencyErrors[0]?.message).toContain("ghost");
  });

  test("rejects 2-node and 3-node cycles with DEPENDENCY_CYCLE and sets plan.ok = false", () => {
    const twoNodePlan = planSwarmBatch(
      {
        lanes: [
          { id: "a", role: "explore", dependsOn: ["b"], prompt: "A" },
          { id: "b", role: "explore", dependsOn: ["a"], prompt: "B" },
        ],
      },
      makeEnv(),
      undefined,
      { allowProviders: "all" },
    );

    expect(twoNodePlan.ok).toBe(false);
    expect(twoNodePlan.waves).toEqual([]);
    expect(twoNodePlan.dependencyErrors).toHaveLength(1);
    expect(twoNodePlan.dependencyErrors[0]?.code).toBe("DEPENDENCY_CYCLE");
    expect(twoNodePlan.dependencyErrors[0]?.lanes).toEqual(["a", "b"]);

    const threeNodePlan = planSwarmBatch(
      {
        lanes: [
          { id: "root", role: "explore", prompt: "Root" },
          { id: "x", role: "explore", dependsOn: ["root", "z"], prompt: "X" },
          { id: "y", role: "explore", dependsOn: ["x"], prompt: "Y" },
          { id: "z", role: "explore", dependsOn: ["y"], prompt: "Z" },
        ],
      },
      makeEnv(),
      undefined,
      { allowProviders: "all" },
    );

    expect(threeNodePlan.ok).toBe(false);
    expect(threeNodePlan.waves).toEqual([]);
    expect(threeNodePlan.dependencyErrors).toHaveLength(1);
    expect(threeNodePlan.dependencyErrors[0]?.code).toBe("DEPENDENCY_CYCLE");
    expect(threeNodePlan.dependencyErrors[0]?.lanes).toEqual(["x", "y", "z"]);
  });

  test("rejects write-after-write dependsOn with UNSUPPORTED_DEPENDENCY", () => {
    const plan = planSwarmBatch(
      {
        lanes: [
          { id: "impl-a", role: "implement", paths: ["src/a"], prompt: "Implement A" },
          {
            id: "impl-b",
            role: "implement",
            paths: ["src/b"],
            dependsOn: ["impl-a"],
            prompt: "Implement B using A",
          },
        ],
      },
      makeEnv(),
      undefined,
      { allowProviders: "all" },
    );

    expect(plan.ok).toBe(false);
    expect(plan.waves).toEqual([]);
    expect(plan.dependencyErrors).toHaveLength(1);
    expect(plan.dependencyErrors[0]?.code).toBe("UNSUPPORTED_DEPENDENCY");
    expect(plan.dependencyErrors[0]?.lanes).toEqual(["impl-b", "impl-a"]);
    expect(plan.dependencyErrors[0]?.message).toContain("unlanded write lane");
  });

  test("rejects CLI lane depending on a native-subagent lane with UNSUPPORTED_DEPENDENCY", () => {
    const plan = planSwarmBatch(
      {
        lanes: [
          {
            id: "qa-mcp",
            role: "explore",
            capabilities: ["mcp:browsee"],
            prompt: "Inspect browser state",
          },
          {
            id: "fix-ui",
            role: "implement",
            paths: ["src/ui"],
            dependsOn: ["qa-mcp"],
            prompt: "Fix UI based on QA findings",
          },
        ],
      },
      makeEnv({ currentHost: "agy" }),
      undefined,
      { allowProviders: "all" },
    );

    expect(plan.decisions[0]?.kind).toBe("native-subagent");
    expect(plan.decisions[1]?.kind).toBe("cli");
    expect(plan.ok).toBe(false);
    expect(plan.waves).toEqual([]);
    expect(plan.dependencyErrors).toHaveLength(1);
    expect(plan.dependencyErrors[0]?.code).toBe("UNSUPPORTED_DEPENDENCY");
    expect(plan.dependencyErrors[0]?.lanes).toEqual(["fix-ui", "qa-mcp"]);
    expect(plan.dependencyErrors[0]?.message).toContain("native-subagent");
  });

  test("rejects transitive write -> read -> write dependencies with UNSUPPORTED_DEPENDENCY", () => {
    const plan = planSwarmBatch(
      {
        lanes: [
          { id: "api", role: "implement", paths: ["src/api"], prompt: "Implement API" },
          {
            id: "review-api",
            role: "explore",
            dependsOn: ["api"],
            prompt: "Summarize API diff",
          },
          {
            id: "ui",
            role: "implement",
            paths: ["src/ui"],
            dependsOn: ["review-api"],
            prompt: "Build UI",
          },
        ],
      },
      makeEnv({ currentHost: "claude" }),
      undefined,
      { allowProviders: "all" },
    );

    expect(plan.ok).toBe(false);
    expect(plan.waves).toEqual([]);
    expect(plan.dependencyErrors).toHaveLength(1);
    expect(plan.dependencyErrors[0]?.code).toBe("UNSUPPORTED_DEPENDENCY");
    expect(plan.dependencyErrors[0]?.lanes).toEqual(["ui", "api"]);
  });
});

describe("loadSwarmRepoConfig", () => {
  test("returns null when .engine/swarm.json does not exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "swarm-repo-cfg-missing-"));
    try {
      expect(await loadSwarmRepoConfig(dir)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("parses valid safe-only .engine/swarm.json fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "swarm-repo-cfg-valid-"));
    try {
      await mkdir(join(dir, ".engine"), { recursive: true });
      await writeFile(
        join(dir, ".engine", "swarm.json"),
        JSON.stringify({
          maxConcurrency: 6,
          spread: false,
        }),
      );
      expect(await loadSwarmRepoConfig(dir)).toEqual({
        maxConcurrency: 6,
        spread: false,
      });

      await writeFile(join(dir, ".engine", "swarm.json"), JSON.stringify({}));
      expect(await loadSwarmRepoConfig(dir)).toEqual({});
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects privileged policy keys, invalid JSON, unknown keys, and invalid bounds", async () => {
    const dir = await mkdtemp(join(tmpdir(), "swarm-repo-cfg-invalid-"));
    try {
      await mkdir(join(dir, ".engine"), { recursive: true });
      const configPath = join(dir, ".engine", "swarm.json");

      await writeFile(configPath, "{ not valid json");
      await expect(loadSwarmRepoConfig(dir)).rejects.toThrow("Invalid JSON");

      await writeFile(configPath, JSON.stringify({ allowProviders: "all" }));
      await expect(loadSwarmRepoConfig(dir)).rejects.toThrow("Invalid swarm repo config");

      await writeFile(configPath, JSON.stringify({ allowVerify: true }));
      await expect(loadSwarmRepoConfig(dir)).rejects.toThrow("Invalid swarm repo config");

      await writeFile(configPath, JSON.stringify({ maxConcurrency: 4, unknownFlag: true }));
      await expect(loadSwarmRepoConfig(dir)).rejects.toThrow("Invalid swarm repo config");

      await writeFile(configPath, JSON.stringify({ maxConcurrency: 12 }));
      await expect(loadSwarmRepoConfig(dir)).rejects.toThrow("Invalid swarm repo config");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!POSIX)(
    "rejects symlinks for both .engine directory and swarm.json file",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "swarm-repo-cfg-symlink-"));
      try {
        const outsideDir = join(root, "outside");
        await mkdir(outsideDir, { recursive: true });
        const outsideFile = join(outsideDir, "swarm.json");
        await writeFile(outsideFile, JSON.stringify({ maxConcurrency: 2 }));

        // 1. .engine is a symlink to an outside directory
        const repoWithDirLink = join(root, "repo-dir-link");
        await mkdir(repoWithDirLink, { recursive: true });
        await symlink(outsideDir, join(repoWithDirLink, ".engine"));
        await expect(loadSwarmRepoConfig(repoWithDirLink)).rejects.toThrow("symlink");

        // 2. .engine/swarm.json is a symlink to an outside file
        const repoWithFileLink = join(root, "repo-file-link");
        await mkdir(join(repoWithFileLink, ".engine"), { recursive: true });
        await symlink(outsideFile, join(repoWithFileLink, ".engine", "swarm.json"));
        await expect(loadSwarmRepoConfig(repoWithFileLink)).rejects.toThrow("symlink");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

describe("loadSwarmHostPolicy", () => {
  test("returns null when host config file does not exist or nothing matches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "swarm-host-cfg-missing-"));
    try {
      const missingConfig = join(dir, "swarm.json");
      expect(await loadSwarmHostPolicy(dir, missingConfig)).toBeNull();

      const emptyConfig = join(dir, "empty.json");
      await writeFile(
        emptyConfig,
        JSON.stringify({ repos: { "/unrelated/path": { spread: false } } }),
      );
      expect(await loadSwarmHostPolicy(dir, emptyConfig)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("matches exact repo, longest parent prefix, ignores sibling prefix, and merges over defaults", async () => {
    const root = await mkdtemp(join(tmpdir(), "swarm-host-cfg-match-"));
    try {
      const orgDir = join(root, "org");
      const teamDir = join(orgDir, "team");
      const repoDir = join(teamDir, "service");
      const siblingDir = join(root, "org-other");
      await mkdir(repoDir, { recursive: true });
      await mkdir(siblingDir, { recursive: true });

      const configPath = join(root, "host-swarm.json");
      await writeFile(
        configPath,
        JSON.stringify({
          defaults: {
            allowProviders: ["claude"],
            maxConcurrency: 3,
            spread: true,
          },
          repos: {
            [orgDir]: {
              allowProviders: ["claude", "codex"],
              allowVerify: false,
            },
            [teamDir]: {
              allowProviders: "all",
              allowVerify: true,
            },
          },
        }),
      );

      // Longest matching prefix (teamDir) wins over orgDir and merges over defaults
      expect(await loadSwarmHostPolicy(repoDir, configPath)).toEqual({
        allowProviders: "all",
        allowVerify: true,
        maxConcurrency: 3,
        spread: true,
      });

      // Exact repo match on orgDir
      expect(await loadSwarmHostPolicy(orgDir, configPath)).toEqual({
        allowProviders: ["claude", "codex"],
        allowVerify: false,
        maxConcurrency: 3,
        spread: true,
      });

      // Sibling path `/org-other` must NOT match `/org`; falls back to defaults only
      expect(await loadSwarmHostPolicy(siblingDir, configPath)).toEqual({
        allowProviders: ["claude"],
        maxConcurrency: 3,
        spread: true,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("throws on invalid JSON, invalid schema, or symlink host config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "swarm-host-cfg-invalid-"));
    try {
      const badJsonPath = join(dir, "bad.json");
      await writeFile(badJsonPath, "{ broken");
      await expect(loadSwarmHostPolicy(dir, badJsonPath)).rejects.toThrow("Invalid JSON");

      const badSchemaPath = join(dir, "bad-schema.json");
      await writeFile(badSchemaPath, JSON.stringify({ defaults: { allowProviders: [] } }));
      await expect(loadSwarmHostPolicy(dir, badSchemaPath)).rejects.toThrow(
        "Invalid swarm host config",
      );

      const unknownKeyPath = join(dir, "unknown.json");
      await writeFile(unknownKeyPath, JSON.stringify({ extra: true }));
      await expect(loadSwarmHostPolicy(dir, unknownKeyPath)).rejects.toThrow(
        "Invalid swarm host config",
      );

      if (POSIX) {
        const realFile = join(dir, "real.json");
        const linkFile = join(dir, "link.json");
        await writeFile(realFile, JSON.stringify({ defaults: { allowProviders: "all" } }));
        await symlink(realFile, linkFile);
        await expect(loadSwarmHostPolicy(dir, linkFile)).rejects.toThrow("symlink");
      }

      const relKeyPath = join(dir, "relative-key.json");
      await writeFile(
        relKeyPath,
        JSON.stringify({ repos: { ".": { allowProviders: "all", allowVerify: true } } }),
      );
      await expect(loadSwarmHostPolicy(dir, relKeyPath)).rejects.toThrow(
        "must be an absolute path",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
