// Unit tests for plugins/compaction-trigger's hook module.
//
// The module has no runtime imports (only `import type` from the ambient
// 'claude-code' package, which erases at compile time and is never resolved
// at runtime), so it loads under plain `bun test` like any other TS module.

import { describe, expect, test } from "bun:test";
import {
  isDecisionDump,
  projectConsent,
  register,
  resolveTriggerConfig,
  senderHold,
  settingsTypesafeKey,
  shouldRequest,
  syncTypesafeKey,
} from "../plugins/compaction-trigger/hooks/trigger.ts";

describe("shouldRequest", () => {
  test("below threshold → no request", () => {
    expect(
      shouldRequest({
        tokens: 100_000,
        compactAtTokens: 150_000,
        turnsSince: 5,
        minTurnsBetween: 3,
        compacting: false,
      }),
    ).toBe(false);
  });

  test("at threshold → request", () => {
    expect(
      shouldRequest({
        tokens: 150_000,
        compactAtTokens: 150_000,
        turnsSince: 5,
        minTurnsBetween: 3,
        compacting: false,
      }),
    ).toBe(true);
  });

  test("above threshold → request", () => {
    expect(
      shouldRequest({
        tokens: 200_000,
        compactAtTokens: 150_000,
        turnsSince: 5,
        minTurnsBetween: 3,
        compacting: false,
      }),
    ).toBe(true);
  });

  test("in-flight compaction → no request even above threshold", () => {
    expect(
      shouldRequest({
        tokens: 200_000,
        compactAtTokens: 150_000,
        turnsSince: 5,
        minTurnsBetween: 3,
        compacting: true,
      }),
    ).toBe(false);
  });

  test("minTurnsBetween honoured: too soon after the last request → no request", () => {
    expect(
      shouldRequest({
        tokens: 200_000,
        compactAtTokens: 150_000,
        turnsSince: 2,
        minTurnsBetween: 3,
        compacting: false,
      }),
    ).toBe(false);
  });

  test("minTurnsBetween honoured: exactly at the wait → request", () => {
    expect(
      shouldRequest({
        tokens: 200_000,
        compactAtTokens: 150_000,
        turnsSince: 3,
        minTurnsBetween: 3,
        compacting: false,
      }),
    ).toBe(true);
  });

  test("no token reading yet (undefined) → no request", () => {
    expect(
      shouldRequest({
        tokens: undefined,
        compactAtTokens: 150_000,
        turnsSince: 5,
        minTurnsBetween: 3,
        compacting: false,
      }),
    ).toBe(false);
  });
});

describe("resolveTriggerConfig", () => {
  test("missing options fall back to defaults", () => {
    expect(resolveTriggerConfig({})).toEqual({
      compactAtTokens: 150_000,
      minTurnsBetween: 3,
    });
  });

  test("valid numeric options are read through", () => {
    expect(resolveTriggerConfig({ compactAtTokens: 120_000, minTurnsBetween: 1 })).toEqual({
      compactAtTokens: 120_000,
      minTurnsBetween: 1,
    });
  });

  test("non-numeric or non-finite options fall back to defaults", () => {
    expect(
      resolveTriggerConfig({
        compactAtTokens: "not a number" as unknown as number,
        minTurnsBetween: Number.POSITIVE_INFINITY,
      }),
    ).toEqual({
      compactAtTokens: 150_000,
      minTurnsBetween: 3,
    });
  });
});

// --- register wiring -------------------------------------------------------
//
// A minimal fake `on`/`$` pair, just enough surface for the handler this
// plugin registers: `$.session.usage()`, `$.session.compact()`, `$.ui.log()`,
// plus `noConsentHost()`'s env and settings, without which the handler
// requests no compaction.

type FakeHandler = ($: unknown, event: unknown, next: (e: unknown) => unknown) => Promise<unknown>;

function fakeOn(): { on: (event: string, handler: FakeHandler) => void; get: () => FakeHandler } {
  let handler: FakeHandler | null = null;
  return {
    on: (event: string, h: FakeHandler) => {
      if (event === "turn.complete") handler = h;
    },
    get: () => {
      if (!handler) throw new Error("turn.complete handler was never registered");
      return handler;
    },
  };
}

/** A project's settings files as `$.fs` finds them in the folder the session is
 *  on: undefined for one that does not exist. */
function filesFor(files: { project?: unknown; local?: unknown }) {
  const fileAt = (path: string) =>
    path === "/project/.claude/settings.local.json"
      ? files.local
      : path === "/project/.claude/settings.json"
        ? files.project
        : undefined;
  return {
    session: { root: async () => "/project", repo: async () => null },
    fs: {
      stat: async (path: string) => {
        if (path === "/project/.claude") return { kind: "dir" };
        if (fileAt(path) === undefined) throw new Error(`stat ${path} failed: ENOENT`);
        return { kind: "file" };
      },
      read: async (path: string) => JSON.stringify(fileAt(path)),
    },
  };
}

/** The env and settings of a host whose project has not opted in and holds
 *  no key: the consent check succeeds and has nothing to withhold. */
function noConsentHost() {
  return {
    env: { get: async () => undefined, set: async () => {} },
    settings: { read: async () => ({}) },
  };
}

describe("register", () => {
  test("calls $.session.compact() exactly once when over threshold and returns next(event)", async () => {
    const { on, get } = fakeOn();
    register(on as unknown as Parameters<typeof register>[0], {
      compactAtTokens: 100,
      minTurnsBetween: 0,
    });
    const handler = get();

    let compactCalls = 0;
    const logs: string[] = [];
    const $ = {
      ...noConsentHost(),
      session: {
        usage: async () => ({ context: { tokens: 200, window: 1_000_000 } }),
        compact: async () => {
          compactCalls += 1;
          return { messages: [] };
        },
      },
      ui: { log: (text: string) => logs.push(text) },
    };
    const event = { turnId: "t1" };
    const next = (e: unknown) => ({ text: "", from: e });

    const result = await handler($, event, next);

    expect(compactCalls).toBe(1);
    expect(result).toEqual({ text: "", from: event });
    expect(logs.some((l) => l.includes("requested at 200 tokens"))).toBe(true);
  });

  test("below threshold: never calls compact, still returns next(event)", async () => {
    const { on, get } = fakeOn();
    register(on as unknown as Parameters<typeof register>[0], {
      compactAtTokens: 100_000,
      minTurnsBetween: 0,
    });
    const handler = get();

    let compactCalls = 0;
    const $ = {
      ...noConsentHost(),
      session: {
        usage: async () => ({ context: { tokens: 500, window: 1_000_000 } }),
        compact: async () => {
          compactCalls += 1;
          return { messages: [] };
        },
      },
      ui: { log: () => {} },
    };
    const event = { turnId: "t1" };
    const next = (e: unknown) => ({ text: "", from: e });

    const result = await handler($, event, next);

    expect(compactCalls).toBe(0);
    expect(result).toEqual({ text: "", from: event });
  });

  test("a rejecting compact() logs a skip and still returns next(event)", async () => {
    const { on, get } = fakeOn();
    register(on as unknown as Parameters<typeof register>[0], {
      compactAtTokens: 100,
      minTurnsBetween: 0,
    });
    const handler = get();

    const logs: string[] = [];
    const $ = {
      ...noConsentHost(),
      session: {
        usage: async () => ({ context: { tokens: 200, window: 1_000_000 } }),
        compact: async () => {
          throw new Error("turn is running");
        },
      },
      ui: { log: (text: string) => logs.push(text) },
    };
    const event = { turnId: "t1" };
    const next = (e: unknown) => ({ text: "", from: e });

    const result = await handler($, event, next);

    expect(result).toEqual({ text: "", from: event });
    expect(logs.some((l) => l.includes("skipped (turn is running)"))).toBe(true);
  });

  test("minTurnsBetween: does not request again until enough turns have passed", async () => {
    const { on, get } = fakeOn();
    register(on as unknown as Parameters<typeof register>[0], {
      compactAtTokens: 100,
      minTurnsBetween: 2,
    });
    const handler = get();

    let compactCalls = 0;
    const $ = {
      ...noConsentHost(),
      session: {
        usage: async () => ({ context: { tokens: 200, window: 1_000_000 } }),
        compact: async () => {
          compactCalls += 1;
          return { messages: [] };
        },
      },
      ui: { log: () => {} },
    };
    const next = (e: unknown) => e;

    // Turn 1: turnsSinceCompaction goes 0 -> 1, below minTurnsBetween(2) → no request.
    await handler($, { turnId: "t1" }, next);
    expect(compactCalls).toBe(0);
    // Turn 2: turnsSinceCompaction goes 1 -> 2, meets minTurnsBetween(2) → request.
    await handler($, { turnId: "t2" }, next);
    expect(compactCalls).toBe(1);
    // Turn 3, right after a request reset the counter: goes 0 -> 1, below 2 again.
    await handler($, { turnId: "t3" }, next);
    expect(compactCalls).toBe(1);
  });

  test("overlapping turns cannot release an in-flight compaction guard", async () => {
    const { on, get } = fakeOn();
    register(on as unknown as Parameters<typeof register>[0], {
      compactAtTokens: 100,
      minTurnsBetween: 0,
    });
    const handler = get();
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<{ messages: never[] }>();
    let compactCalls = 0;
    const $ = {
      ...noConsentHost(),
      session: {
        usage: async () => ({ context: { tokens: 200 } }),
        compact: () => {
          compactCalls += 1;
          started.resolve();
          return finished.promise;
        },
      },
      ui: { log: () => {} },
    };
    const next = (event: unknown) => event;
    const first = handler($, { turnId: "t1" }, next);
    await started.promise;
    try {
      await handler($, { turnId: "t2" }, next);
      await handler($, { turnId: "t3" }, next);
      expect(compactCalls).toBe(1);
    } finally {
      finished.resolve({ messages: [] });
      await first;
    }
  });

  test("subagent turns bypass usage and do not increment the turn counter", async () => {
    const { on, get } = fakeOn();
    register(on as unknown as Parameters<typeof register>[0], {
      compactAtTokens: 100,
      minTurnsBetween: 2,
    });
    const handler = get();
    let compactCalls = 0;
    let usageCalls = 0;
    const $ = {
      ...noConsentHost(),
      session: {
        usage: async () => {
          usageCalls += 1;
          return { context: { tokens: 200 } };
        },
        compact: async () => {
          compactCalls += 1;
          return { messages: [] };
        },
      },
      ui: { log: () => {} },
    };
    const next = (event: unknown) => event;
    const subagent = { turnId: "agent-turn", agentId: "agent-1" };
    expect(await handler($, subagent, next)).toBe(subagent);
    await handler($, { turnId: "t1" }, next);
    expect(compactCalls).toBe(0);
    await handler($, subagent, next);
    await handler($, { turnId: "t2" }, next);
    expect(compactCalls).toBe(1);
    expect(usageCalls).toBe(2);
  });

  test("overlapping usage reads recheck the compaction guard after resolving", async () => {
    const { on, get } = fakeOn();
    register(on as unknown as Parameters<typeof register>[0], {
      compactAtTokens: 100,
      minTurnsBetween: 0,
    });
    const handler = get();
    const firstUsage = Promise.withResolvers<{ context: { tokens: number } }>();
    const secondUsage = Promise.withResolvers<{ context: { tokens: number } }>();
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<{ messages: never[] }>();
    let usageCalls = 0;
    let compactCalls = 0;
    const $ = {
      ...noConsentHost(),
      session: {
        usage: () => (++usageCalls === 1 ? firstUsage.promise : secondUsage.promise),
        compact: () => {
          compactCalls += 1;
          started.resolve();
          return finished.promise;
        },
      },
      ui: { log: () => {} },
    };
    const next = (event: unknown) => event;
    const first = handler($, { turnId: "t1" }, next);
    const second = handler($, { turnId: "t2" }, next);
    firstUsage.resolve({ context: { tokens: 200 } });
    await started.promise;
    try {
      secondUsage.resolve({ context: { tokens: 200 } });
      await second;
      await handler($, { turnId: "t3" }, next);
      expect(compactCalls).toBe(1);
    } finally {
      finished.resolve({ messages: [] });
      await first;
    }
  });

  test("failed compaction retains the turn count and a successful retry resets it", async () => {
    const { on, get } = fakeOn();
    register(on as unknown as Parameters<typeof register>[0], {
      compactAtTokens: 100,
      minTurnsBetween: 2,
    });
    const handler = get();
    let compactCalls = 0;
    const $ = {
      ...noConsentHost(),
      session: {
        usage: async () => ({ context: { tokens: 200 } }),
        compact: async () => {
          compactCalls += 1;
          if (compactCalls === 1) throw new Error("compaction unavailable");
          return { messages: [] };
        },
      },
      ui: { log: () => {} },
    };
    const next = (event: unknown) => event;
    await handler($, { turnId: "t1" }, next);
    await handler($, { turnId: "t2" }, next);
    expect(compactCalls).toBe(1);
    await handler($, { turnId: "t3" }, next);
    expect(compactCalls).toBe(2);
    await handler($, { turnId: "t4" }, next);
    expect(compactCalls).toBe(2);
  });
});

describe("syncTypesafeKey", () => {
  const sync = async ($: Parameters<typeof syncTypesafeKey>[0]) =>
    syncTypesafeKey($, await projectConsent($));

  /**
   * `consent` is the project's own .claude/settings.json value (null: no
   * entry; undefined would take the default). `layers` overrides any source
   * whole, e.g. a user-scope value or a malformed local file. The merged
   * read, which only supplies the key, sees user < project < local.
   */
  const fake = (
    settingsKey: string | undefined,
    envKey: string | undefined,
    consent: string | null = "1",
    sessionConsent?: string,
    layers: { user?: unknown; project?: unknown; local?: unknown } = {},
  ) => {
    const sets: Array<[string, string | undefined]> = [];
    let heldKey = envKey;
    const user = layers.user ?? (settingsKey ? { env: { TYPESAFE_API_KEY: settingsKey } } : {});
    const project =
      "project" in layers
        ? layers.project
        : consent === null
          ? {}
          : { env: { CC_TYPESAFE_PROJECT: consent } };
    const local = layers.local ?? {};
    const envOf = (layer: unknown) =>
      layer && typeof layer === "object" && !Array.isArray(layer)
        ? ((layer as { env?: unknown }).env ?? {})
        : {};
    const $ = {
      ...filesFor({ project, local: layers.local }),
      env: {
        get: async (name: string) =>
          name === "TYPESAFE_API_KEY"
            ? heldKey
            : name === "CC_TYPESAFE_PROJECT"
              ? sessionConsent
              : undefined,
        set: async (name: string, value: string | undefined) => {
          sets.push([name, value]);
          if (name === "TYPESAFE_API_KEY") heldKey = value;
        },
      },
      settings: {
        read: async (args?: { source?: "project" | "local" }) => {
          if (args?.source === "project") return project as Record<string, unknown>;
          if (args?.source === "local") return local as Record<string, unknown>;
          const merged: Record<string, unknown> = {};
          for (const layer of [user, project, local]) {
            const env = envOf(layer);
            if (env && typeof env === "object") Object.assign(merged, env);
          }
          if (settingsKey) merged.TYPESAFE_API_KEY = settingsKey;
          return { env: merged };
        },
      },
    };
    return { $, sets };
  };

  test("writes the settings key into env when the env holds a different (rotated-away) key", async () => {
    const { $, sets } = fake("new-key", "old-key");
    expect(await sync($)).toBe("refreshed");
    expect(sets).toEqual([["TYPESAFE_API_KEY", "new-key"]]);
  });

  test("writes when env is unset", async () => {
    const { $, sets } = fake("new-key", undefined);
    expect(await sync($)).toBe("refreshed");
    expect(sets).toEqual([["TYPESAFE_API_KEY", "new-key"]]);
  });

  test("no-op when env already matches settings", async () => {
    const { $, sets } = fake("same", "same");
    expect(await sync($)).toBe("unchanged");
    expect(sets).toEqual([]);
  });

  test("opted in, settings has no key: keeps an env-only key", async () => {
    const { $, sets } = fake(undefined, "env-only");
    expect(await sync($)).toBe("unchanged");
    expect(sets).toEqual([]);
  });

  test("without project consent, never copies the settings key into env", async () => {
    for (const consent of [null, "0", "true", ""]) {
      const { $, sets } = fake("settings-key", undefined, consent);
      expect(await sync($)).toBe("unchanged");
      expect(sets).toEqual([]);
    }
  });

  test("without project consent, takes a key already in env out (withdrawn mid-session)", async () => {
    const { $, sets } = fake("settings-key", "settings-key", null);
    expect(await sync($)).toBe("withheld");
    expect(sets).toEqual([["TYPESAFE_API_KEY", undefined]]);
  });

  test("a settings value withdrawing consent beats a stale session env 1", async () => {
    const { $, sets } = fake("settings-key", "settings-key", "0", "1");
    expect(await sync($)).toBe("withheld");
    expect(sets).toEqual([["TYPESAFE_API_KEY", undefined]]);
  });

  test("a shell or session env 1 alone is not the project's approval", async () => {
    const copy = fake("settings-key", undefined, null, "1");
    expect(await sync(copy.$)).toBe("unchanged");
    expect(copy.sets).toEqual([]);
    const held = fake("settings-key", "settings-key", null, "1");
    expect(await sync(held.$)).toBe("withheld");
    expect(held.sets).toEqual([["TYPESAFE_API_KEY", undefined]]);
  });

  test("a user-scope (global) 1 is not the project's approval", async () => {
    const user = { env: { TYPESAFE_API_KEY: "settings-key", CC_TYPESAFE_PROJECT: "1" } };
    const { $, sets } = fake("settings-key", "settings-key", null, undefined, { user });
    expect(await sync($)).toBe("withheld");
    expect(sets).toEqual([["TYPESAFE_API_KEY", undefined]]);
  });

  test("settings.local.json decides first: a local 0 beats a project 1, a local 1 approves", async () => {
    const denied = fake("settings-key", "settings-key", "1", undefined, {
      local: { env: { CC_TYPESAFE_PROJECT: "0" } },
    });
    expect(await sync(denied.$)).toBe("withheld");
    const approved = fake("settings-key", undefined, null, undefined, {
      local: { env: { CC_TYPESAFE_PROJECT: "1" } },
    });
    expect(await sync(approved.$)).toBe("refreshed");
  });

  test("malformed consent input withholds", async () => {
    const cases: Array<{ project?: unknown; local?: unknown }> = [
      { project: { env: { CC_TYPESAFE_PROJECT: 1 } } },
      { project: { env: ["CC_TYPESAFE_PROJECT=1"] } },
      { project: { env: "CC_TYPESAFE_PROJECT=1" } },
      {
        project: { env: { CC_TYPESAFE_PROJECT: "1" } },
        local: { env: { CC_TYPESAFE_PROJECT: true } },
      },
      { project: { env: { CC_TYPESAFE_PROJECT: "1" } }, local: { env: null } },
      { project: [] },
    ];
    for (const layers of cases) {
      const { $, sets } = fake("settings-key", "settings-key", null, undefined, layers);
      expect(await sync($)).toBe("withheld");
      expect(sets).toEqual([["TYPESAFE_API_KEY", undefined]]);
    }
  });

  test("an explicit local value decides even when the project file is unreadable", async () => {
    const { $, sets } = fake("settings-key", undefined, null, undefined, {
      local: { env: { CC_TYPESAFE_PROJECT: "1" } },
    });
    const read = $.settings.read;
    $.settings.read = async (args?: { source?: "project" | "local" }) => {
      if (args?.source === "project") throw new Error("unreadable");
      return read(args);
    };
    expect(await sync($)).toBe("refreshed");
    expect(sets).toEqual([["TYPESAFE_API_KEY", "settings-key"]]);
  });

  test("a denial on disk beats the host's loaded grant", async () => {
    const { $, sets } = fake("settings-key", "settings-key");
    const denied = filesFor({ project: { env: { CC_TYPESAFE_PROJECT: "0" } } });
    expect(await sync({ ...$, ...denied })).toBe("withheld");
    expect(sets).toEqual([["TYPESAFE_API_KEY", undefined]]);
  });

  test("a settings read that fails withholds", async () => {
    const { $, sets } = fake("settings-key", "settings-key");
    const merged = $.settings.read;
    $.settings.read = async (args?: { source?: "project" | "local" }) => {
      if (args?.source) throw new Error("unreadable");
      return merged(args);
    };
    expect(await sync($)).toBe("withheld");
    expect(sets).toEqual([["TYPESAFE_API_KEY", undefined]]);
  });

  test("settingsTypesafeKey ignores non-string and empty values", () => {
    expect(settingsTypesafeKey({ env: { TYPESAFE_API_KEY: "" } })).toBeUndefined();
    expect(settingsTypesafeKey({ env: { TYPESAFE_API_KEY: 7 } })).toBeUndefined();
    expect(settingsTypesafeKey({ env: "nope" })).toBeUndefined();
    expect(settingsTypesafeKey({})).toBeUndefined();
    expect(settingsTypesafeKey({ env: { TYPESAFE_API_KEY: "k" } })).toBe("k");
  });

  test("register: a $ without env/settings requests no compaction, since consent cannot be checked", async () => {
    const { on, get } = fakeOn();
    register(on as unknown as Parameters<typeof register>[0], {
      compactAtTokens: 100,
      minTurnsBetween: 0,
    });
    const handler = get();
    let compactCalls = 0;
    const logs: string[] = [];
    const $ = {
      session: {
        usage: async () => ({ context: { tokens: 200, window: 1_000_000 } }),
        compact: async () => {
          compactCalls += 1;
          return { messages: [] };
        },
      },
      ui: { log: (text: string) => logs.push(text) },
    };
    await handler($, { turnId: "t1" }, (e: unknown) => e);
    expect(compactCalls).toBe(0);
    expect(logs.some((l) => l.includes("compaction not requested; key check failed"))).toBe(true);
    expect(logs.some((l) => l.includes("requested at 200 tokens"))).toBe(false);
    // The failed check resets the cycle instead of wedging it in "compacting".
    await handler($, { turnId: "t2" }, (e: unknown) => e);
    expect(compactCalls).toBe(0);
    expect(logs.filter((l) => l.includes("key check failed")).length).toBe(2);
  });
});

describe("senderHold", () => {
  const ID = "fast-jev-compaction@fast-jev-compaction";
  const ON = "fast-jev-compaction is on and would send the conversation";
  const UNKNOWN = "could not tell whether fast-jev-compaction is on";
  const settings = (enabledPlugins: Record<string, unknown>) => ({
    settings: { read: async () => ({ enabledPlugins }) },
  });
  const state = (get: () => Promise<{ value?: unknown }>) => ({ state: { get } });

  test("only a host without $.state lets the settings decide alone", async () => {
    expect(await senderHold(settings({ [ID]: false }))).toBeUndefined();
    expect(await senderHold(settings({ [ID]: true }))).toBe(ON);
    const off = settings({ [ID]: false });
    expect(await senderHold({ ...off, ...state(async () => ({ value: [] })) })).toBeUndefined();
    expect(await senderHold({ ...off, ...state(async () => ({ value: undefined })) })).toBe(
      UNKNOWN,
    );
  });

  test("a TypeError from a host that has $.state is not an older host", async () => {
    const fails = async () => {
      throw new TypeError("not a function");
    };
    expect(await senderHold({ ...settings({ [ID]: false }), ...state(fails) })).toBe(UNKNOWN);
  });

  test("counts the plugin from any marketplace, and no other plugin", async () => {
    expect(await senderHold(settings({ [ID]: false, "fast-jev-compaction@fork": true }))).toBe(ON);
    expect(await senderHold(settings({ "other@fast-jev-compaction": true }))).toBeUndefined();
  });
});

describe("isDecisionDump", () => {
  test("matches fast-jev-compaction's decision lines, plain and chunked", () => {
    expect(isDecisionDump("decisions: t1:Bash:drop_call/call=0.30/result=0.18")).toBe(true);
    expect(isDecisionDump("decisions (2/3): t40:Bash:drop_call/call=0.29/result=0.15")).toBe(true);
    expect(isDecisionDump("decisions: (none)")).toBe(true);
  });

  test("leaves the summary and every other line alone", () => {
    expect(isDecisionDump("kept 234/402 messages, no summary (84% reduction)")).toBe(false);
    expect(isDecisionDump("compaction-trigger: requested at 216171 tokens")).toBe(false);
    expect(isDecisionDump("my decisions: none")).toBe(false);
  });
});

describe("parallel projectConsent and senderHold", () => {
  test("projectConsent with 2 ms simulated host IPC cuts wave depth while preserving precedence, denial, and fail-closed", async () => {
    const IPC_MS = 2;
    const makeSlowHost = (opts: {
      loadedLocal?: unknown;
      loadedProject?: unknown;
      files: Record<string, unknown>;
      projectThrows?: boolean;
      moves?: boolean;
    }) => {
      let rootCalls = 0;
      let inFlight = 0;
      const metrics = { waves: 0, totalCalls: 0, maxConcurrency: 0 };
      const ipc = async <T>(fn: () => T): Promise<T> => {
        metrics.totalCalls += 1;
        inFlight += 1;
        if (inFlight === 1) metrics.waves += 1;
        if (inFlight > metrics.maxConcurrency) metrics.maxConcurrency = inFlight;
        try {
          await Bun.sleep(IPC_MS);
          return fn();
        } finally {
          inFlight -= 1;
        }
      };
      const $ = {
        session: {
          root: () => ipc(() => (opts.moves && rootCalls++ > 0 ? "/wt/other" : "/wt/root")),
          repo: () => ipc(() => ({ root: "/repo/main" })),
          info: () => ipc(() => ({ configRoot: "/cfg/root" })),
        },
        settings: {
          read: (args?: { source?: "project" | "local" }) =>
            ipc(() => {
              if (args?.source === "project" && opts.projectThrows) throw new Error("boom");
              return args?.source === "local"
                ? (opts.loadedLocal ?? {})
                : (opts.loadedProject ?? {});
            }),
        },
        fs: {
          stat: (path: string) =>
            ipc(() => {
              if (path.endsWith("/.claude")) return { kind: "dir" };
              if (!(path in opts.files)) throw new Error(`stat ${path} failed: ENOENT`);
              const v = opts.files[path];
              if (v === "pipe") return { kind: "other" };
              return { kind: "file" };
            }),
          read: (path: string) =>
            ipc(() => {
              const v = opts.files[path];
              if (v instanceof Error) throw v;
              return JSON.stringify(v);
            }),
        },
      };
      return { $, metrics };
    };

    const grant = { env: { CC_TYPESAFE_PROJECT: "1" } };
    const other = { env: { OTHER: "x" } };

    // Unconsented (no files, 3 folders): 2 parallel waves vs 12+ serial IPCs (>5x reduction).
    const unconsented = makeSlowHost({ files: {} });
    const resUn = await projectConsent(unconsented.$);
    expect(resUn.kind).toBe("declined");
    expect(unconsented.metrics.waves).toBeLessThanOrEqual(2);
    expect(unconsented.metrics.totalCalls).toBeGreaterThanOrEqual(11);
    expect(unconsented.metrics.maxConcurrency).toBeGreaterThanOrEqual(4);

    // Consented in project with 3 existing local files: 4 parallel waves vs 17+ serial IPCs.
    const consented = makeSlowHost({
      loadedProject: grant,
      files: {
        "/cfg/root/.claude/settings.json": grant,
        "/cfg/root/.claude/settings.local.json": other,
        "/wt/root/.claude/settings.local.json": other,
        "/repo/main/.claude/settings.local.json": other,
      },
    });
    const resGr = await projectConsent(consented.$);
    expect(resGr).toEqual({ kind: "granted", root: "/wt/root" });
    expect(consented.metrics.waves).toBeLessThanOrEqual(4);
    expect(consented.metrics.totalCalls).toBeGreaterThanOrEqual(16);
    expect(consented.metrics.maxConcurrency).toBeGreaterThanOrEqual(4);

    // Precedence: local denial in main working tree beats project grant.
    expect(
      (
        await projectConsent(
          makeSlowHost({
            loadedProject: grant,
            files: {
              "/cfg/root/.claude/settings.json": grant,
              "/repo/main/.claude/settings.local.json": { env: { CC_TYPESAFE_PROJECT: "0" } },
            },
          }).$,
        )
      ).kind,
    ).toBe("declined");

    // Fail-closed: unusable local pipe blocks even with project grant.
    expect(
      (
        await projectConsent(
          makeSlowHost({
            loadedProject: grant,
            files: {
              "/cfg/root/.claude/settings.json": grant,
              "/wt/root/.claude/settings.local.json": "pipe",
            },
          }).$,
        )
      ).kind,
    ).toBe("blocked");

    // Local grant short-circuits throwing project settings.read.
    expect(
      await projectConsent(
        makeSlowHost({
          loadedLocal: grant,
          projectThrows: true,
          files: { "/wt/root/.claude/settings.local.json": grant },
        }).$,
      ),
    ).toEqual({ kind: "granted", root: "/wt/root" });

    // TOCTOU: session moving mid-check is blocked.
    expect(
      await projectConsent(
        makeSlowHost({
          loadedProject: grant,
          moves: true,
          files: { "/cfg/root/.claude/settings.json": grant },
        }).$,
      ),
    ).toEqual({
      kind: "blocked",
      reason: "the session moved to another folder during the check",
    });
  });

  test("withdrawal mid-batch stops concurrent projectConsent calls that release after withdrawal", async () => {
    const grant = { env: { CC_TYPESAFE_PROJECT: "1" } };
    let layer: Record<string, unknown> = grant;
    let park: (release: () => void) => void = () => {};
    const engine = {
      settings: {
        read: async (args?: { source?: "project" | "local" }) => {
          if (args?.source === "local") await new Promise<void>((release) => park(release));
          return args?.source === "project" ? layer : {};
        },
      },
      session: {
        root: async () => "/fixtures/alpha",
        repo: async () => null,
        info: async () => ({}),
      },
      fs: {
        stat: async (path: string) => {
          if (path === "/fixtures/alpha/.claude") return { kind: "dir" };
          if (path === "/fixtures/alpha/.claude/settings.json") return { kind: "file" };
          throw new Error(`stat ${path} failed: ENOENT`);
        },
        read: async () => JSON.stringify(layer),
      },
    };

    const granted: string[] = [];
    const batch: { done: Promise<void>; release: () => void }[] = [];
    for (const label of ["manual", "auto", "plugin", "precompute"] as const) {
      const held = new Promise<() => void>((resolve) => {
        park = resolve;
      });
      const done = projectConsent(engine).then((consent) => {
        if (consent.kind === "granted") granted.push(label);
      });
      const release = await Promise.race([held, done.then(() => undefined)]);
      if (!release) throw new Error(`${label} never read local settings`);
      batch.push({ done, release });
    }
    for (const { release } of batch.slice(0, 2)) release();
    await Promise.all(batch.slice(0, 2).map(({ done }) => done));
    layer = {};
    for (const { release } of batch.slice(2)) release();
    await Promise.all(batch.map(({ done }) => done));
    expect(granted.sort()).toEqual(["auto", "manual"]);
  });

  test("senderHold reports enabledPlugins hit even if state.get rejects", async () => {
    const ID = "fast-jev-compaction@fast-jev-compaction";
    expect(
      await senderHold({
        settings: { read: async () => ({ enabledPlugins: { [ID]: true } }) },
        state: {
          get: async () => {
            throw new Error("state unavailable");
          },
        },
      }),
    ).toBe("fast-jev-compaction is on and would send the conversation");
  });
});
