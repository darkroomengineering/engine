// Combined host tests for compaction-trigger + engine-jev in one Claude Code
// plugin host (run with `claude plugin test plugins/engine-jev`).
//
// Authoritative in-process test loading both real plugin modules
// (`plugins/compaction-trigger/hooks/trigger.ts` + `plugins/engine-jev/hooks/register.ts`)
// lives in `tests/compaction-rollback.test.ts` (run in CI via `bun test`).
// This file runs the real `plugins/engine-jev` plugin inside Claude Code's
// plugin host alongside a self-contained `compaction-trigger` companion
// (the testing kit serializes inline plugins without outer module bindings).
//
// Verifies:
//   1. One authorized sender per compaction batch (exact batch count and zero
//      duplicate questions/sends across single-batch and multi-batch runs).
//   2. Zero sends from engine-jev when legacy fast-jev-compaction is also
//      loaded, and zero compaction requests when unconsented + legacy loaded.
//   3. Zero sends after local rollback/withdrawal (both senders false,
//      CC_TYPESAFE_PROJECT="0", and real `/engine-jev off` command.run hook).
import { expect, type Plugin, test } from "claude-code/testing";
import { planRequests, requestBody } from "../hooks/pruning";
import {
  begin,
  consent,
  enable,
  ID,
  KEY,
  LEGACY,
  localFile,
  LONG,
  projectFile,
  transcript,
  USER,
  userFile,
} from "./host";

// Self-contained companion mirroring plugins/compaction-trigger's turn.complete
// trigger + key sync + legacy sender hold. The testing kit serializes inline
// plugins without outer module bindings.
const compactionTrigger: Plugin = {
  name: "compaction-trigger",
  register(on) {
    let compacting = false;
    const isLegacy = (id: unknown): boolean => String(id).split("@")[0] === "fast-jev-compaction";
    const isRecord = (v: unknown): v is Record<string, unknown> =>
      typeof v === "object" && v !== null && !Array.isArray(v);
    const consentIn = (settings: unknown): "granted" | "refused" | "none" => {
      if (!isRecord(settings)) return "refused";
      if (settings.env === undefined) return "none";
      if (!isRecord(settings.env)) return "refused";
      if (!("CC_TYPESAFE_PROJECT" in settings.env)) return "none";
      return settings.env.CC_TYPESAFE_PROJECT === "1" ? "granted" : "refused";
    };

    on("turn.complete", async ($, event, next) => {
      if (event.agentId || compacting) return next(event);
      const { context } = await $.session.usage();
      if (typeof context.tokens !== "number" || context.tokens < 150_000) return next(event);
      compacting = true;
      try {
        let granted = false;
        for (const source of ["local", "project"] as const) {
          const loaded = consentIn(await $.settings.read({ source }));
          if (loaded === "refused") {
            granted = false;
            break;
          }
          if (loaded === "granted") {
            granted = true;
            break;
          }
        }
        if (!granted) {
          if ((await $.env.get("TYPESAFE_API_KEY")) !== undefined) {
            await $.env.set("TYPESAFE_API_KEY", undefined);
          }
          const merged = await $.settings.read();
          const enabledPlugins = isRecord(merged) && isRecord(merged.enabledPlugins) ? merged.enabledPlugins : {};
          const legacyInSettings = Object.entries(enabledPlugins).some(([id, v]) => isLegacy(id) && v !== false);
          const loaded = (
            await (
              $ as unknown as {
                state: { get: (ref: { plugin: string; key: string }) => Promise<{ value?: unknown }> };
              }
            ).state.get({ plugin: "engine", key: "plugins" })
          ).value;
          const legacyLoaded =
            Array.isArray(loaded) &&
            loaded.some((p) => isRecord(p) && isLegacy(p.name) && p.state !== "disabled");
          if (legacyInSettings || legacyLoaded) {
            $.ui.log("compaction-trigger: compaction not requested; fast-jev-compaction is on");
            return next(event);
          }
        } else {
          const merged = await $.settings.read();
          const key = isRecord(merged) && isRecord(merged.env) ? merged.env.TYPESAFE_API_KEY : undefined;
          if (typeof key === "string" && key.length > 0) {
            await $.env.set("TYPESAFE_API_KEY", key);
          }
        }
        await $.session.compact();
      } finally {
        compacting = false;
      }
      return next(event);
    });
  },
};

// In real Claude Code, core populates `trigger: "plugin"` and `messages` when a
// plugin calls `$.session.compact()`. In the kit there is no core, so this
// prepend hook fills a synthetic prunable transcript without disturbing the
// host's tracked conversation rows.
const compactBridge: Plugin = {
  name: "compact-bridge",
  tier: "prepend",
  register(on) {
    on("session.compact", async ($, event, next) => {
      if (event.messages && event.messages.length > 0) return next(event);
      const countRaw = await $.env.get("COMBINED_TRANSCRIPT_CALLS");
      const calls = Number(countRaw ?? "3");
      const messages: Array<{
        role: "user" | "assistant";
        text: string;
        toolUses: Array<{ tool_use_id: string; tool: string; input: Record<string, unknown>; text: string }>;
        toolResults?: Array<{ tool_use_id: string; text: string; isError: boolean }>;
      }> = [{ role: "user", text: "PRIVATE fix the parser", toolUses: [] }];
      for (let i = 0; i < calls; i++) {
        const tool_use_id = `toolu_${i}`;
        const text = `PRIVATE ${"x".repeat(2000)}`;
        messages.push(
          {
            role: "assistant",
            text: "",
            toolUses: [{ tool_use_id, tool: "Read", input: { file_path: `src/${i}.ts` }, text }],
          },
          { role: "user", text: "", toolUses: [], toolResults: [{ tool_use_id, text, isError: false }] },
        );
      }
      for (let i = 0; i < 6; i++) {
        messages.push({ role: i % 2 ? "user" : "assistant", text: `recent ${i}`, toolUses: [] });
      }
      return next({ ...event, messages });
    });
  },
};

const COMBINED = { plugins: [compactBridge, compactionTrigger] } as const;

test("combined host: compaction-trigger triggers engine-jev for one authorized send per batch", COMBINED, async ($, on) => {
  let tokens = 100_000;
  on("session.usage", () => ({ value: { context: { tokens, window: 1_000_000 }, rateLimits: [] } }));
  on("env.set", (_$, event) => {
    if (event.value === undefined) delete claude.world.variables[event.name];
    else claude.world.variables[event.name] = event.value;
    return { value: undefined };
  });

  const claude = await begin($, on);
  expect(claude.requests).toHaveLength(0);

  // Cross the token threshold with a single-batch prunable transcript.
  claude.world.variables.COMBINED_TRANSCRIPT_CALLS = "3";
  tokens = 180_000;
  await claude.turn();
  expect(claude.requests).toHaveLength(1);
  expect(claude.requests[0]?.init.headers).toEqual({
    authorization: `Bearer ${KEY}`,
    "content-type": "application/json",
  });
  expect(claude.told()).toHaveLength(1);

  // Multi-batch transcript: exact expected batch count, every planned question sent once (zero duplicates).
  const expectedPlan = planRequests(transcript(LONG));
  expect(expectedPlan).not.toBeUndefined();
  const expectedBatchCount = expectedPlan?.batches.length ?? 0;
  expect(expectedBatchCount).toBeGreaterThan(1);

  claude.world.variables.COMBINED_TRANSCRIPT_CALLS = String(LONG);
  const beforeLong = claude.requests.length;
  await claude.turn();
  const multiBatchRequests = claude.requests.slice(beforeLong);
  expect(multiBatchRequests).toHaveLength(expectedBatchCount);
  const seenQuestions = new Set<string>();
  let totalQuestions = 0;
  for (const req of multiBatchRequests) {
    const parsed = JSON.parse(req.body) as { questions: Record<string, unknown> };
    for (const qid of Object.keys(parsed.questions)) {
      expect(seenQuestions.has(qid)).toBe(false);
      seenQuestions.add(qid);
      totalQuestions++;
    }
  }
  const plannedQuestionCount =
    expectedPlan?.batches.reduce(
      (n, b) =>
        n + Object.keys((JSON.parse(requestBody(expectedPlan.state, b)) as { questions: Record<string, unknown> }).questions).length,
      0,
    ) ?? 0;
  expect(totalQuestions).toBe(plannedQuestionCount);
  expect(claude.told()).toHaveLength(2);
});

test("combined host: zero sends when legacy fast-jev-compaction is also loaded", COMBINED, async ($, on) => {
  let tokens = 100_000;
  let compactDispatches = 0;
  on("session.usage", () => ({ value: { context: { tokens, window: 1_000_000 }, rateLimits: [] } }));
  on("env.set", (_$, event) => {
    if (event.value === undefined) delete claude.world.variables[event.name];
    else claude.world.variables[event.name] = event.value;
    return { value: undefined };
  });

  const claude = await begin($, on, {
    plugins: [
      { name: "engine-jev", scope: "project", state: "enabled" },
      { name: "fast-jev-compaction", scope: "project", state: "enabled" },
    ],
  });
  claude.world.variables.COMBINED_TRANSCRIPT_CALLS = "3";
  tokens = 180_000;
  await claude.turn();
  // Even with project consent, engine-jev blocks whenever fast-jev-compaction is loaded.
  expect(claude.requests).toHaveLength(0);
  expect(claude.told()).toHaveLength(0);

  // Without project consent + legacy loaded, compaction-trigger also suppresses
  // the compaction request completely (zero requests and zero sends).
  claude.world.files[projectFile] = enable(true);
  claude.world.onCall = (event) => {
    if (event === "session.compact") compactDispatches++;
  };
  await claude.turn();
  expect(compactDispatches).toBe(0);
  expect(claude.requests).toHaveLength(0);
  expect(claude.told().some((l) => l.includes("compaction not requested"))).toBe(true);
  expect(claude.told().filter((l) => l.includes("api.typesafe.ai"))).toHaveLength(0);
  expect(claude.world.variables.TYPESAFE_API_KEY).toBeUndefined();
});

test("combined host: zero sends after withdrawal and rollback", COMBINED, async ($, on) => {
  let tokens = 100_000;
  on("session.usage", () => ({ value: { context: { tokens, window: 1_000_000 }, rateLimits: [] } }));
  on("env.set", (_$, event) => {
    if (event.value === undefined) delete claude.world.variables[event.name];
    else claude.world.variables[event.name] = event.value;
    return { value: undefined };
  });

  const claude = await begin($, on, {
    files: {
      [userFile]: { ...USER, enabledPlugins: { [LEGACY]: false, [ID]: false } },
      [localFile]: {
        enabledPlugins: { [ID]: true, [LEGACY]: false },
        ...consent("1"),
      },
    },
  });
  claude.world.variables.COMBINED_TRANSCRIPT_CALLS = "3";
  tokens = 180_000;
  await claude.turn();
  expect(claude.requests).toHaveLength(1);

  // Rollback: both senders off locally + CC_TYPESAFE_PROJECT="0" + real `/engine-jev off` command.run hook.
  claude.world.files[localFile] = {
    enabledPlugins: { [ID]: false, [LEGACY]: false },
    ...consent("0"),
  };
  const offReply = await claude.type("off");
  expect(offReply).toContain("no confirmation now");

  const beforeRollback = claude.requests.length;
  await claude.turn();
  expect(claude.requests).toHaveLength(beforeRollback);
  expect(claude.world.variables.TYPESAFE_API_KEY).toBeUndefined();

  // Manual compaction also stays native with zero sends.
  const manual = await claude.compact("manual", transcript(3));
  expect(manual.sent).toBe(0);
  expect(manual.native).toBe(true);

  // Re-enabling engine-jev alone without consent or Touch ID still sends nothing.
  claude.world.files[localFile] = enable(true);
  await claude.turn();
  expect(claude.requests).toHaveLength(beforeRollback);
});
