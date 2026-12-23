import { Harness, seatOf } from "./audit-routing.ts";
import type { QuotaBand } from "./quota.ts";
import { z } from "./schema.ts";
import { findPathOverlaps, normalizeRepoPaths, type RepoContext } from "./writer-scope.ts";

export type SwarmHarness = z.infer<typeof Harness>;
export type CurrentHost = SwarmHarness | "standalone";
export type SwarmFamily = "claude" | "codex" | "gemini";
export type SwarmQuotaBand = QuotaBand | "unknown";
export type AllowedProviders = "all" | readonly SwarmHarness[];

export interface SwarmPlanOptions {
  /** Authoritative provider allowlist from CLI (`--allow-providers`).
   *  When omitted, routing stays confined to `env.currentHost` (or none in standalone),
   *  and manifest provider fields (`allowedHarnesses`, `allowAllInstalled`) cannot widen it. */
  readonly allowProviders?: AllowedProviders;
}

export const SwarmRole = z.enum([
  "plan",
  "implement",
  "bulk",
  "explore",
  "perf",
  "review",
  "security",
  "test",
]);
export type SwarmRole = z.infer<typeof SwarmRole>;

export const SwarmMode = z.enum(["read", "write"]);
export type SwarmMode = z.infer<typeof SwarmMode>;

export const SwarmCapability = z.enum([
  "read",
  "write",
  "shell",
  "long-context",
  "vision",
  "mcp:browsee",
  "mcp:figma",
  "mcp:linear",
  "mcp:tldr",
]);
export type SwarmCapability = z.infer<typeof SwarmCapability>;

export const SwarmFamilySchema = z.enum(["claude", "codex", "gemini"]);

const SafeLaneId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "lane id must use letters, digits, '.', '_', or '-'");

const SafeModelId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._\-[\]]*$/, "model id contains unsupported characters");

export const DEFAULT_MODE_BY_ROLE: Readonly<Record<SwarmRole, SwarmMode>> = {
  plan: "read",
  implement: "write",
  bulk: "write",
  explore: "read",
  perf: "read",
  review: "read",
  security: "read",
  test: "write",
};

export const NATIVE_AGENT_BY_ROLE: Readonly<Record<SwarmRole, string>> = {
  plan: "planner",
  implement: "implementer",
  bulk: "implementer",
  explore: "explore",
  perf: "explore",
  review: "reviewer",
  security: "security-reviewer",
  test: "tester",
};

/** Antigravity `invoke_subagent` tier hint per swarm role. */
export const AGY_NATIVE_TIER_BY_ROLE: Readonly<Record<SwarmRole, "pro" | "flash" | "flash_lite">> =
  {
    plan: "pro",
    implement: "pro",
    bulk: "flash",
    explore: "flash",
    perf: "pro",
    review: "pro",
    security: "pro",
    test: "flash",
  };

/** Headless capabilities each installed CLI provides without interactive MCP servers. */
export const HEADLESS_CAPABILITIES: Readonly<Record<SwarmHarness, readonly SwarmCapability[]>> = {
  claude: ["read", "write", "shell", "long-context", "vision"],
  codex: ["read", "write", "shell", "long-context", "vision"],
  agy: ["read", "write", "shell", "long-context", "vision"],
};

/** Capabilities a headless CLI actually supports in a given execution mode. */
export function effectiveCapabilities(
  harness: SwarmHarness,
  mode: SwarmMode,
  base: readonly SwarmCapability[],
): readonly SwarmCapability[] {
  if (mode === "write") return base;
  // Read mode never permits writes. Antigravity denies `command(*)` in read
  // mode, and Claude's read allowlist permits only fixed read-only git queries.
  return base.filter((cap) => {
    if (cap === "write") return false;
    if (cap === "shell" && (harness === "agy" || harness === "claude")) return false;
    return true;
  });
}

export interface RoleCandidate {
  readonly harness: SwarmHarness;
  readonly model: string;
  readonly reason: string;
}

/** Ordered best-fit provider/model chain per role across Claude, Codex, and Antigravity. */
export const ROLE_CANDIDATES: Readonly<Record<SwarmRole, readonly RoleCandidate[]>> = {
  plan: [
    {
      harness: "claude",
      model: "claude-fable-5-2",
      reason: "Preferred deep architecture and planning model",
    },
    {
      harness: "codex",
      model: "gpt-6.3-astra",
      reason: "Strong architectural reasoning fallback on Codex",
    },
    {
      harness: "agy",
      model: "gemini-4-neon-high",
      reason: "Long-context architecture reasoning on Antigravity",
    },
  ],
  implement: [
    {
      harness: "codex",
      model: "gpt-6.3-astra",
      reason: "Preferred bounded implementation and verification worker",
    },
    {
      harness: "claude",
      model: "claude-sonnet-5-6",
      reason: "Fast, high-accuracy Claude implementation tier",
    },
    {
      harness: "agy",
      model: "gemini-4-neon-high",
      reason: "Antigravity implementation fallback",
    },
  ],
  bulk: [
    {
      harness: "codex",
      model: "gpt-6.2-sol",
      reason: "Preferred high-throughput mechanical refactor worker",
    },
    {
      harness: "claude",
      model: "claude-sonnet-5-6",
      reason: "Cost-efficient Claude fan-out tier",
    },
    {
      harness: "agy",
      model: "gemini-4-flash",
      reason: "Fast Antigravity bulk execution fallback",
    },
  ],
  explore: [
    {
      harness: "agy",
      model: "gemini-4-neon-high",
      reason: "Preferred wide-context codebase research and synthesis",
    },
    {
      harness: "claude",
      model: "claude-sonnet-5-6",
      reason: "High-volume Claude codebase exploration tier",
    },
    {
      harness: "codex",
      model: "gpt-6.2-sol",
      reason: "Codex read-only codebase inspection fallback",
    },
  ],
  perf: [
    {
      harness: "agy",
      model: "gemini-4-neon-high",
      reason: "Preferred performance, animation, and multimodal specialist",
    },
    {
      harness: "codex",
      model: "gpt-6.2-sol",
      reason: "Codex performance analysis fallback",
    },
    {
      harness: "claude",
      model: "claude-sonnet-5-6",
      reason: "Claude performance analysis fallback",
    },
  ],
  review: [
    {
      harness: "codex",
      model: "gpt-6.3-astra",
      reason: "Preferred independent diff reviewer",
    },
    {
      harness: "agy",
      model: "gemini-4-hydrogen-medium",
      reason: "Independent Gemini reviewer on Antigravity",
    },
    {
      harness: "claude",
      model: "claude-opus-5-6",
      reason: "Independent Claude Opus reviewer",
    },
  ],
  security: [
    {
      harness: "claude",
      model: "claude-opus-5-6",
      reason: "Preferred deep security audit model",
    },
    {
      harness: "codex",
      model: "gpt-6.3-astra",
      reason: "Independent Codex security reviewer",
    },
    {
      harness: "agy",
      model: "gemini-4-neon-high",
      reason: "Independent Antigravity security reviewer",
    },
  ],
  test: [
    {
      harness: "codex",
      model: "gpt-6.3-astra",
      reason: "Preferred isolated test authoring and verification worker",
    },
    {
      harness: "claude",
      model: "claude-sonnet-5-6",
      reason: "Claude test authoring fallback",
    },
    {
      harness: "agy",
      model: "gemini-4-neon-high",
      reason: "Antigravity test authoring fallback",
    },
  ],
};

export const SwarmLaneSpecSchema = z.strictObject({
  id: SafeLaneId,
  role: SwarmRole,
  mode: SwarmMode.optional(),
  prompt: z.string().trim().min(1),
  paths: z.array(z.string().trim().min(1)).optional(),
  verify: z.string().trim().min(1).optional(),
  capabilities: z.array(SwarmCapability).optional(),
  author: SwarmFamilySchema.optional(),
  coAuthors: z.array(SwarmFamilySchema).max(3).optional(),
  pin: z
    .strictObject({
      harness: Harness.optional(),
      model: SafeModelId.optional(),
    })
    .optional(),
  preferNative: z.boolean().optional(),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(15 * 60_000)
    .optional(),
});
export type SwarmLaneSpec = z.infer<typeof SwarmLaneSpecSchema>;

export const SwarmBatchSpecSchema = z
  .strictObject({
    lanes: z.array(SwarmLaneSpecSchema).min(1).max(16),
    allowedHarnesses: z.array(Harness).optional(),
    allowAllInstalled: z.boolean().optional(),
    author: SwarmFamilySchema.optional(),
    maxConcurrency: z.number().int().min(1).max(8).optional(),
    spread: z.boolean().optional(),
  })
  .refine(
    (batch) => new Set(batch.lanes.map((lane) => lane.id)).size === batch.lanes.length,
    "lane ids must be unique",
  );
export type SwarmBatchSpec = z.infer<typeof SwarmBatchSpecSchema>;

export interface HarnessProbeStatus {
  readonly harness: SwarmHarness;
  readonly installed: boolean;
  readonly binaryPath: string | null;
  readonly available: boolean;
  readonly quotaBand: SwarmQuotaBand;
  readonly reason: string;
  readonly capabilities: readonly SwarmCapability[];
}

export interface SwarmEnvironment {
  readonly currentHost: CurrentHost;
  readonly detectedAt: string;
  readonly harnesses: Readonly<Record<SwarmHarness, HarnessProbeStatus>>;
}

export interface BlockedCandidate {
  readonly harness: SwarmHarness;
  readonly model: string;
  readonly reason: string;
}

export type LaneDecision =
  | {
      readonly kind: "cli";
      readonly laneId: string;
      readonly role: SwarmRole;
      readonly mode: SwarmMode;
      readonly harness: SwarmHarness;
      readonly model: string;
      readonly family: SwarmFamily;
      readonly nativeAgent: string;
      readonly reason: string;
      readonly fallbackChain: readonly { readonly harness: SwarmHarness; readonly model: string }[];
      readonly blocked: readonly BlockedCandidate[];
    }
  | {
      readonly kind: "native-subagent";
      readonly laneId: string;
      readonly role: SwarmRole;
      readonly mode: SwarmMode;
      readonly host: SwarmHarness;
      readonly nativeAgent: string;
      readonly model: string;
      readonly reason: string;
      readonly blocked: readonly BlockedCandidate[];
    }
  | {
      readonly kind: "blocked";
      readonly laneId: string;
      readonly role: SwarmRole;
      readonly mode: SwarmMode;
      readonly reason: string;
      readonly blocked: readonly BlockedCandidate[];
    };

export interface ScopeConflictError {
  readonly code: "MISSING_PATHS" | "INVALID_PATH" | "PATH_OVERLAP";
  readonly lanes: readonly string[];
  readonly paths: readonly string[];
  readonly message: string;
}

export interface SwarmPlan {
  readonly ok: boolean;
  readonly currentHost: CurrentHost;
  readonly allowedHarnesses: readonly SwarmHarness[];
  readonly maxConcurrency: number;
  readonly spread: boolean;
  readonly decisions: readonly LaneDecision[];
  readonly scopeErrors: readonly ScopeConflictError[];
}

const INDEPENDENT_ROLES: ReadonlySet<SwarmRole> = new Set(["review", "security"]);

function requiresMcpCapability(capabilities: readonly SwarmCapability[]): SwarmCapability[] {
  return capabilities.filter((cap) => cap.startsWith("mcp:"));
}

function effectiveAllowedHarnesses(
  batch: SwarmBatchSpec,
  env: SwarmEnvironment,
  allowProviders?: AllowedProviders,
): SwarmHarness[] {
  // Without explicit CLI/caller --allow-providers authorization, routing stays
  // confined to the current host regardless of manifest provider requests.
  if (allowProviders === undefined) {
    return env.currentHost !== "standalone" ? [env.currentHost] : [];
  }
  const ceiling: SwarmHarness[] =
    allowProviders === "all" ? ["claude", "codex", "agy"] : [...new Set(allowProviders)];
  // A manifest can only narrow what --allow-providers allows; it can never widen it.
  if (batch.allowedHarnesses !== undefined) {
    const requested = new Set(batch.allowedHarnesses);
    return ceiling.filter((harness) => requested.has(harness));
  }
  if (batch.allowAllInstalled === false) {
    return env.currentHost !== "standalone" && ceiling.includes(env.currentHost)
      ? [env.currentHost]
      : [];
  }
  return ceiling;
}

function quotaWeight(band: SwarmQuotaBand): number {
  switch (band) {
    case "normal":
    case "unknown":
      return 0;
    case "elevated":
      return 1;
    case "critical":
      return 2;
    case "exhausted":
      return 3;
  }
}

function validateWriteScopes(
  lanes: readonly SwarmLaneSpec[],
  repoContext?: RepoContext,
): ScopeConflictError[] {
  const writers = lanes.filter(
    (lane) => (lane.mode ?? DEFAULT_MODE_BY_ROLE[lane.role]) === "write",
  );
  if (writers.length === 0) return [];
  const errors: ScopeConflictError[] = [];
  const normalizedByLane = new Map<string, readonly string[]>();
  const ctx: RepoContext = repoContext ?? {
    isGitRepo: true,
    repoId: "offline",
    worktreeRoot: "/repo",
    gitDir: null,
    commonGitDir: null,
    defaultStorePath: null,
    worktreeRoots: ["/repo"],
    ignoreCase: false,
  };

  for (const lane of writers) {
    const rawPaths = lane.paths ?? [];
    if (writers.length > 1 && rawPaths.length === 0) {
      errors.push({
        code: "MISSING_PATHS",
        lanes: [lane.id],
        paths: [],
        message: `Write lane "${lane.id}" must declare owned paths when ${writers.length} write lanes run in parallel.`,
      });
      continue;
    }
    if (rawPaths.length === 0) continue;
    const normalized = normalizeRepoPaths(rawPaths, ctx);
    if (!normalized.ok) {
      errors.push({
        code: "INVALID_PATH",
        lanes: [lane.id],
        paths: rawPaths,
        message: `Write lane "${lane.id}" has an invalid path: ${normalized.message}`,
      });
      continue;
    }
    normalizedByLane.set(lane.id, normalized.paths);
  }

  const entries = [...normalizedByLane.entries()];
  for (let i = 0; i < entries.length; i++) {
    const [leftId, leftPaths] = entries[i] as [string, readonly string[]];
    for (let j = i + 1; j < entries.length; j++) {
      const [rightId, rightPaths] = entries[j] as [string, readonly string[]];
      const overlaps = findPathOverlaps(leftPaths, rightPaths, ctx.ignoreCase);
      if (overlaps.length > 0) {
        errors.push({
          code: "PATH_OVERLAP",
          lanes: [leftId, rightId],
          paths: overlaps,
          message: `Write lanes "${leftId}" and "${rightId}" overlap on ${overlaps.join(", ")}. Assign disjoint paths before fanning out.`,
        });
      }
    }
  }
  return errors;
}

/** Plan a batch of swarm lanes against the probed CLI environment, data policy,
 *  quota bands, independence rules, and disjoint write scopes. Pure: no I/O. */
export function planSwarmBatch(
  rawBatch: SwarmBatchSpec,
  env: SwarmEnvironment,
  repoContext?: RepoContext,
  options?: SwarmPlanOptions,
): SwarmPlan {
  const batch = SwarmBatchSpecSchema.parse(rawBatch);
  const allowed = effectiveAllowedHarnesses(batch, env, options?.allowProviders);
  const allowedSet = new Set<SwarmHarness>(allowed);
  const spread = batch.spread ?? true;
  const maxConcurrency = batch.maxConcurrency ?? 4;
  const scopeErrors = validateWriteScopes(batch.lanes, repoContext);

  const assignedCount = new Map<SwarmHarness, number>([
    ["claude", 0],
    ["codex", 0],
    ["agy", 0],
  ]);

  const decisions: LaneDecision[] = batch.lanes.map((lane) => {
    const mode = lane.mode ?? DEFAULT_MODE_BY_ROLE[lane.role];
    const nativeAgent = NATIVE_AGENT_BY_ROLE[lane.role];
    const requiredCaps = new Set<SwarmCapability>(lane.capabilities ?? []);
    requiredCaps.add(mode);
    const mcpCaps = requiresMcpCapability([...requiredCaps]);
    const blocked: BlockedCandidate[] = [];

    if (mode === "read" && lane.verify) {
      return {
        kind: "blocked",
        laneId: lane.id,
        role: lane.role,
        mode,
        reason:
          "verify commands are only supported on write lanes (read lanes do not execute host verification).",
        blocked,
      };
    }

    const excludedFamilies = new Set<SwarmFamily>();
    if (INDEPENDENT_ROLES.has(lane.role)) {
      if (batch.author) excludedFamilies.add(batch.author);
      if (lane.author) excludedFamilies.add(lane.author);
      for (const co of lane.coAuthors ?? []) excludedFamilies.add(co);
    }

    // Lanes requiring interactive MCP tools (browsee, figma, linear, tldr) must
    // run on the current host's native subagent rather than an isolated CLI.
    if (mcpCaps.length > 0) {
      if (env.currentHost === "standalone") {
        return {
          kind: "blocked",
          laneId: lane.id,
          role: lane.role,
          mode,
          reason: `Requires host MCP capability (${mcpCaps.join(", ")}) which is unavailable in standalone headless mode.`,
          blocked,
        };
      }
      if (lane.pin?.harness && lane.pin.harness !== env.currentHost) {
        blocked.push({
          harness: lane.pin.harness,
          model: lane.pin.model ?? "",
          reason: `mcp-requires-current-host (${env.currentHost})`,
        });
        return {
          kind: "blocked",
          laneId: lane.id,
          role: lane.role,
          mode,
          reason: `Pinned to ${lane.pin.harness}, which cannot satisfy host MCP capability (${mcpCaps.join(", ")}) on current host ${env.currentHost}.`,
          blocked,
        };
      }
      if (!allowedSet.has(env.currentHost)) {
        return {
          kind: "blocked",
          laneId: lane.id,
          role: lane.role,
          mode,
          reason: `Requires host MCP capability (${mcpCaps.join(", ")}) on ${env.currentHost}, which is excluded by allowedHarnesses.`,
          blocked,
        };
      }
      const hostCandidate = ROLE_CANDIDATES[lane.role].find((c) => c.harness === env.currentHost);
      const model =
        lane.pin?.model ??
        (env.currentHost === "agy"
          ? AGY_NATIVE_TIER_BY_ROLE[lane.role]
          : (hostCandidate?.model ?? "inherit"));
      const modelForFamily =
        lane.pin?.model ??
        (model === "inherit" ? (hostCandidate?.model ?? "") : (hostCandidate?.model ?? model));
      const { family: hostFamily } = seatOf(env.currentHost, modelForFamily);
      if (excludedFamilies.has(hostFamily)) {
        blocked.push({
          harness: env.currentHost,
          model,
          reason: `author-independence (${hostFamily})`,
        });
        return {
          kind: "blocked",
          laneId: lane.id,
          role: lane.role,
          mode,
          reason: `Host ${env.currentHost} (${hostFamily}) is excluded by author independence for ${lane.role} lane requiring ${mcpCaps.join(", ")}.`,
          blocked,
        };
      }
      return {
        kind: "native-subagent",
        laneId: lane.id,
        role: lane.role,
        mode,
        host: env.currentHost,
        nativeAgent,
        model,
        reason: `Uses current host (${env.currentHost}) native subagent because lane requires ${mcpCaps.join(", ")}.`,
        blocked,
      };
    }

    if (mode === "write" && repoContext && !repoContext.isGitRepo) {
      return {
        kind: "blocked",
        laneId: lane.id,
        role: lane.role,
        mode,
        reason: "Write lanes require a Git repository for isolated worktree execution.",
        blocked,
      };
    }

    const baseCandidates: RoleCandidate[] = lane.pin?.harness
      ? [
          {
            harness: lane.pin.harness,
            model:
              lane.pin.model ??
              ROLE_CANDIDATES[lane.role].find((c) => c.harness === lane.pin?.harness)?.model ??
              ROLE_CANDIDATES[lane.role][0]?.model ??
              "claude-sonnet-5-6",
            reason: `Pinned to ${lane.pin.harness}`,
          },
        ]
      : ROLE_CANDIDATES[lane.role].map((candidate) =>
          lane.pin?.model
            ? { ...candidate, model: lane.pin.model, reason: `Pinned model ${lane.pin.model}` }
            : candidate,
        );

    const eligible: Array<RoleCandidate & { family: SwarmFamily; quotaRank: number }> = [];
    for (const candidate of baseCandidates) {
      const { family } = seatOf(candidate.harness, candidate.model);
      const status = env.harnesses[candidate.harness];

      if (lane.pin?.model) {
        // Ensure a pinned model matches the candidate's harness family unless the harness itself was pinned.
        const pinnedFamily = candidate.model.startsWith("claude-")
          ? "claude"
          : candidate.model.startsWith("gpt-")
            ? "codex"
            : candidate.model.startsWith("gemini-")
              ? "gemini"
              : null;
        if (!lane.pin.harness && pinnedFamily && pinnedFamily !== family) {
          blocked.push({
            harness: candidate.harness,
            model: candidate.model,
            reason: "model-harness-mismatch",
          });
          continue;
        }
      }

      if (!allowedSet.has(candidate.harness)) {
        blocked.push({
          harness: candidate.harness,
          model: candidate.model,
          reason: "policy-disallowed",
        });
        continue;
      }
      if (excludedFamilies.has(family)) {
        blocked.push({
          harness: candidate.harness,
          model: candidate.model,
          reason: `author-independence (${family})`,
        });
        continue;
      }
      if (!status.installed) {
        blocked.push({
          harness: candidate.harness,
          model: candidate.model,
          reason: "not-installed",
        });
        continue;
      }
      if (!status.available) {
        blocked.push({
          harness: candidate.harness,
          model: candidate.model,
          reason: status.reason || "unavailable",
        });
        continue;
      }
      if (status.quotaBand === "exhausted") {
        blocked.push({
          harness: candidate.harness,
          model: candidate.model,
          reason: "quota-exhausted",
        });
        continue;
      }
      const modeCaps = effectiveCapabilities(candidate.harness, mode, status.capabilities);
      const missingCap = [...requiredCaps].find((cap) => !modeCaps.includes(cap));
      if (missingCap) {
        blocked.push({
          harness: candidate.harness,
          model: candidate.model,
          reason: `missing-capability (${missingCap})`,
        });
        continue;
      }
      eligible.push({ ...candidate, family, quotaRank: quotaWeight(status.quotaBand) });
    }

    if (eligible.length === 0) {
      const hint =
        allowed.length === 0
          ? "No providers allowed. Pass --allow-providers=all or --allow-providers=claude,codex,agy."
          : `No eligible provider for role "${lane.role}" (${blocked.map((b) => `${b.harness}:${b.reason}`).join(", ") || "none installed"}).`;
      return {
        kind: "blocked",
        laneId: lane.id,
        role: lane.role,
        mode,
        reason: hint,
        blocked,
      };
    }

    // Prefer healthy quota bands first; when spread is enabled and multiple
    // healthy providers are eligible, spread extra lanes across installed CLIs
    // without overriding the first preference on the first lane of a batch.
    const ranked = [...eligible].sort((a, b) => {
      if (a.quotaRank !== b.quotaRank) return a.quotaRank - b.quotaRank;
      if (spread) {
        const countA = assignedCount.get(a.harness) ?? 0;
        const countB = assignedCount.get(b.harness) ?? 0;
        if (countA !== countB) return countA - countB;
      }
      return 0;
    });

    const chosen = ranked[0] as RoleCandidate & { family: SwarmFamily; quotaRank: number };
    assignedCount.set(chosen.harness, (assignedCount.get(chosen.harness) ?? 0) + 1);

    const canUseNative =
      lane.preferNative &&
      env.currentHost === chosen.harness &&
      !(env.currentHost === "agy" && (lane.pin?.model || excludedFamilies.has("gemini")));
    if (canUseNative) {
      return {
        kind: "native-subagent",
        laneId: lane.id,
        role: lane.role,
        mode,
        host: env.currentHost,
        nativeAgent,
        model: env.currentHost === "agy" ? AGY_NATIVE_TIER_BY_ROLE[lane.role] : chosen.model,
        reason: `${chosen.reason} (routed to native ${env.currentHost} subagent).`,
        blocked,
      };
    }

    return {
      kind: "cli",
      laneId: lane.id,
      role: lane.role,
      mode,
      harness: chosen.harness,
      model: chosen.model,
      family: chosen.family,
      nativeAgent,
      reason: chosen.reason,
      fallbackChain: ranked.slice(1).map((c) => ({ harness: c.harness, model: c.model })),
      blocked,
    };
  });

  const hasBlocked = decisions.some((d) => d.kind === "blocked");
  return {
    ok: !hasBlocked && scopeErrors.length === 0,
    currentHost: env.currentHost,
    allowedHarnesses: allowed,
    maxConcurrency,
    spread,
    decisions,
    scopeErrors,
  };
}
