// Combined real-plugin host tests (real compaction-trigger + real engine-jev
// loaded together in one host) and explicit rollback regression tests.
//
// Runs in CI under `bun test` without requiring the Claude Code binary.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { register as registerTrigger } from "../plugins/compaction-trigger/hooks/trigger.ts";
import { planRequests, requestBody } from "../plugins/engine-jev/hooks/pruning.ts";
import { register as registerEngineJev } from "../plugins/engine-jev/hooks/register.ts";
import {
  describeCompactionConsent,
  ENGINE_JEV_PLUGIN_ID,
  FAST_JEV_PLUGIN_ID,
  readConsentLayers,
  resolveCompactionConsent,
} from "../src/lib/compaction-consent.ts";
import { composeSettings } from "../src/lib/compose-settings.ts";
import { sanitizeStagedSettingsForRollback } from "../src/lib/install-cmds.ts";
import { installPaths } from "../src/lib/platform.ts";
import { mergeSettings } from "../src/lib/settings-merge.ts";
import { gatherStatus } from "../src/lib/status.ts";
import { confirmedFolder } from "./support/engine-jev.ts";
import { runInstall } from "./support/install-e2e.ts";
import { cleanup, sandbox } from "./support/tmp.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const DUMMY_KEY = "tsk-dummy-combined-0000";
const ROOT = "/fixtures/combined-project";
const HOME = "/fixtures/home";

type HookFn = ($: unknown, event: unknown, next: NextFn) => Promise<unknown>;
type NextFn = ((event: unknown) => Promise<unknown>) & { signal?: AbortSignal };

function makeTranscript(calls = 3) {
  const messages: Array<Record<string, unknown>> = [
    { role: "user", text: "fix the parser", toolUses: [] },
  ];
  for (let i = 0; i < calls; i++) {
    const tool_use_id = `toolu_${i}`;
    const text = "x".repeat(2000);
    messages.push(
      {
        role: "assistant",
        text: "",
        toolUses: [{ tool_use_id, tool: "Read", input: { file_path: `src/${i}.ts` }, text }],
      },
      {
        role: "user",
        text: "",
        toolUses: [],
        toolResults: [{ tool_use_id, text, isError: false }],
      },
    );
  }
  for (let i = 0; i < 6; i++) {
    messages.push({ role: i % 2 ? "user" : "assistant", text: `recent ${i}`, toolUses: [] });
  }
  return messages;
}

/** In-process host loading BOTH real compaction-trigger and real engine-jev. */
function createCombinedHost(opts: {
  userSettings: Record<string, unknown>;
  projectSettings?: Record<string, unknown>;
  localSettings?: Record<string, unknown>;
  loadedPlugins?: Array<{ name: string; scope: string; state: string }>;
  tokens?: number;
}) {
  const world = {
    user: opts.userSettings,
    project: opts.projectSettings as Record<string, unknown> | undefined,
    local: opts.localSettings as Record<string, unknown> | undefined,
    loadedPlugins: opts.loadedPlugins ?? [
      { name: "compaction-trigger", scope: "user", state: "enabled" },
      { name: "engine-jev", scope: "project", state: "enabled" },
    ],
    tokens: opts.tokens ?? 100_000,
    compactMessages: makeTranscript(3),
    conversation: [] as Array<Record<string, unknown>>,
    env: new Map<string, string | undefined>([
      ["HOME", HOME],
      ["TYPESAFE_API_KEY", "stale-shell-key"],
    ]),
  };

  const hooks = new Map<string, HookFn[]>();
  const addHook = (event: string, fn: HookFn) => {
    const list = hooks.get(event) ?? [];
    list.push(fn);
    hooks.set(event, list);
  };
  const on = (event: string, filterOrFn: unknown, maybeFn?: unknown) => {
    const fn = (typeof filterOrFn === "function" ? filterOrFn : maybeFn) as HookFn;
    addHook(event, fn);
  };

  const requests: Array<{ url: string; body: string; auth?: string }> = [];
  const logs: string[] = [];
  let nativeCompactions = 0;
  let pluginState: { value?: unknown; version: number } = { version: 0 };
  let rowCounter = 0;
  const rowIds = new WeakMap<object, string>();
  const uuidFor = (m: object) => {
    let id = rowIds.get(m);
    if (!id) {
      id = `row-${rowCounter++}`;
      rowIds.set(m, id);
    }
    return id;
  };

  const confirmation = confirmedFolder(ROOT);
  const storeRecords = new Map<string, unknown>();
  let storeSeeded = false;
  const ensureStoreSeeded = async () => {
    if (storeSeeded) return;
    storeSeeded = true;
    const record = await confirmation.store.get(`confirmed:${ROOT}`);
    if (record !== undefined) storeRecords.set(`confirmed:${ROOT}`, record);
  };

  const filesMap = (): Record<string, Record<string, unknown> | undefined> => ({
    [`${HOME}/.claude/settings.json`]: world.user,
    [`${ROOT}/.claude/settings.json`]: world.project,
    [`${ROOT}/.claude/settings.local.json`]: world.local,
  });

  const dispatch = async (
    event: string,
    payload: unknown,
    bottom: (e: unknown) => Promise<unknown>,
  ): Promise<unknown> => {
    const chain = hooks.get(event) ?? [];
    const run = (idx: number): NextFn => {
      const fn = (async (ev: unknown) => {
        if (idx >= chain.length) return bottom(ev);
        return chain[idx]?.($, ev, run(idx + 1));
      }) as NextFn;
      fn.signal = new AbortController().signal;
      return fn;
    };
    return run(0)(payload);
  };

  const $ = {
    env: {
      get: async (name: string) => world.env.get(name),
      set: async (name: string, value: string | undefined) => {
        if (value === undefined) world.env.delete(name);
        else world.env.set(name, value);
      },
    },
    settings: {
      read: async (args?: { source?: "user" | "project" | "local" | "flag" | "policy" }) => {
        if (args?.source === "user") return world.user;
        if (args?.source === "project") return world.project ?? {};
        if (args?.source === "local") return world.local ?? {};
        if (args?.source === "flag" || args?.source === "policy") return {};
        const mergedEnv: Record<string, unknown> = {};
        const mergedPlugins: Record<string, unknown> = {};
        for (const layer of [world.user, world.project, world.local]) {
          if (!layer) continue;
          if (layer.env && typeof layer.env === "object") Object.assign(mergedEnv, layer.env);
          if (layer.enabledPlugins && typeof layer.enabledPlugins === "object") {
            Object.assign(mergedPlugins, layer.enabledPlugins);
          }
        }
        return { env: mergedEnv, enabledPlugins: mergedPlugins };
      },
    },
    fs: {
      stat: async (path: string) => {
        if (path === ROOT || path.endsWith("/.claude")) return { kind: "dir", realPath: path };
        if (path === "/usr/bin/osascript") return { kind: "file", realPath: path };
        if (filesMap()[path] === undefined) throw new Error(`stat ${path} failed: ENOENT`);
        return { kind: "file", realPath: path };
      },
      read: async (path: string) => {
        const found = filesMap()[path];
        if (found === undefined) throw new Error(`read ${path} failed: ENOENT`);
        return JSON.stringify(found);
      },
    },
    session: {
      root: async () => ROOT,
      repo: async () => null,
      info: async () => ({ dataRules: [] }),
      usage: async () => ({ context: { tokens: world.tokens, window: 1_000_000 } }),
      messages: async (args?: { last?: number; after?: string }) => {
        const rows = world.conversation.map((m) => ({ ...m, uuid: uuidFor(m) }));
        if (!args || (args.last === undefined && args.after === undefined)) return rows;
        if (args.after === undefined) return rows.slice(-(args.last ?? 0));
        const at = rows.findIndex((r) => r.uuid === args.after);
        if (at < 0) throw new Error("no such row");
        return rows.slice(at + 1);
      },
      redact: async (text: string) => text,
      compact: async (ev?: { trigger?: string; messages?: Array<Record<string, unknown>> }) =>
        dispatch(
          "session.compact",
          {
            trigger: ev?.trigger ?? "plugin",
            messages: ev?.messages ?? world.compactMessages,
          },
          async () => {
            nativeCompactions++;
            return { skip: "native" };
          },
        ),
    },
    state: {
      get: async (ref: { plugin?: string; key?: string }) => {
        if (ref.plugin === "engine") return { value: world.loadedPlugins, version: 1 };
        return { ...pluginState };
      },
      set: async (
        _ref: { plugin?: string; key?: string },
        value: unknown,
        options?: { ifVersion?: number; lasts?: string },
      ) => {
        if (options?.ifVersion !== undefined && options.ifVersion !== pluginState.version) {
          return { isSet: false, version: pluginState.version };
        }
        pluginState = { value, version: pluginState.version + 1 };
        return { isSet: true, version: pluginState.version };
      },
    },
    store: {
      get: async (key: string) => {
        await ensureStoreSeeded();
        return storeRecords.get(key);
      },
      set: async (key: string, value: unknown) => {
        await ensureStoreSeeded();
        storeRecords.set(key, value);
      },
      delete: async (key: string) => {
        await ensureStoreSeeded();
        storeRecords.delete(key);
      },
    },
    process: confirmation.process,
    command: { register: async () => undefined },
    ui: { log: (text: string) => logs.push(text) },
    http: {
      fetch: async (url: string, init: { body: string; headers: Record<string, string> }) => {
        requests.push({ url, body: init.body, auth: init.headers.authorization });
        const { questions } = JSON.parse(init.body) as { questions: Record<string, unknown> };
        const answers = Object.fromEntries(
          Object.keys(questions).map((name) => [name, { noul: 0 }]),
        );
        return { status: 200, ok: true, text: JSON.stringify({ answers }) };
      },
    },
  };

  // Load BOTH real plugins into the same host.
  registerTrigger(on as unknown as Parameters<typeof registerTrigger>[0], {
    compactAtTokens: 150_000,
    minTurnsBetween: 0,
  });
  registerEngineJev(on as unknown as Parameters<typeof registerEngineJev>[0], {});

  const turn = async (text = "user prompt") => {
    const prompt = { role: "user", text, toolUses: [] };
    await dispatch("session.append", { uuid: uuidFor(prompt) }, async () => undefined);
    world.conversation.push(prompt);
    await dispatch("turn.start", { text, turnId: "t" }, async () => undefined);
    const answer = { role: "assistant", text: "assistant answer", toolUses: [] };
    await dispatch("session.append", { uuid: uuidFor(answer) }, async () => undefined);
    world.conversation.push(answer);
    await dispatch("turn.complete", { answer: "", turnId: "t" }, async () => undefined);
  };

  const runCommand = async (args: string, origin: { kind: string } = { kind: "composer" }) => {
    const result = (await dispatch(
      "command.run",
      { command: "engine-jev", args, origin, presentation: { columns: 80 } },
      async () => ({ text: "" }),
    )) as { text?: string };
    return result.text ?? "";
  };

  const endSession = async () => {
    await dispatch("session.end", { sessionId: "session" }, async () => undefined);
  };

  return {
    world,
    $,
    requests,
    logs,
    nativeCompactions: () => nativeCompactions,
    runCommand,
    turn,
    endSession,
  };
}

describe("combined real plugins: compaction-trigger + engine-jev in one host", () => {
  const USER_SAFE = {
    enabledPlugins: { [FAST_JEV_PLUGIN_ID]: false, [ENGINE_JEV_PLUGIN_ID]: false },
    env: { TYPESAFE_API_KEY: DUMMY_KEY },
  };
  const APPROVED = {
    enabledPlugins: { [ENGINE_JEV_PLUGIN_ID]: true },
    env: { CC_TYPESAFE_PROJECT: "1" },
  };

  test("one authorized sender per batch across single-batch and multi-batch compactions", async () => {
    const h = createCombinedHost({ userSettings: USER_SAFE, projectSettings: APPROVED });
    try {
      await h.turn();
      expect(h.requests).toHaveLength(0);

      // Cross the token threshold with a prunable transcript.
      h.world.compactMessages = makeTranscript(3);
      h.world.tokens = 180_000;
      await h.turn();
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0]?.auth).toBe(`Bearer ${DUMMY_KEY}`);
      expect(h.nativeCompactions()).toBe(0);

      // Multi-batch transcript: exact expected batch count and every question sent exactly once (zero duplicates).
      const longMessages = makeTranscript(600);
      const expectedPlan = planRequests(
        longMessages as unknown as Parameters<typeof planRequests>[0],
      );
      expect(expectedPlan).not.toBeUndefined();
      const expectedBatches = expectedPlan?.batches.length ?? 0;
      expect(expectedBatches).toBeGreaterThan(1);

      const before = h.requests.length;
      h.world.compactMessages = longMessages;
      await h.turn();
      const multiBatchRequests = h.requests.slice(before);
      expect(multiBatchRequests).toHaveLength(expectedBatches);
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
      const plannedQuestions =
        expectedPlan?.batches.reduce(
          (n, b) =>
            n +
            Object.keys(
              (
                JSON.parse(requestBody(expectedPlan.state, b)) as {
                  questions: Record<string, unknown>;
                }
              ).questions,
            ).length,
          0,
        ) ?? 0;
      expect(totalQuestions).toBe(plannedQuestions);
      expect(h.nativeCompactions()).toBe(0);
    } finally {
      await h.endSession();
    }
  });

  test("zero sends when legacy fast-jev-compaction is also loaded", async () => {
    const h = createCombinedHost({
      userSettings: USER_SAFE,
      projectSettings: APPROVED,
      loadedPlugins: [
        { name: "compaction-trigger", scope: "user", state: "enabled" },
        { name: "engine-jev", scope: "project", state: "enabled" },
        { name: "fast-jev-compaction", scope: "project", state: "enabled" },
      ],
    });
    try {
      await h.turn();
      h.world.compactMessages = makeTranscript(3);
      h.world.tokens = 180_000;
      await h.turn();
      // engine-jev refuses to send while fast-jev-compaction is loaded.
      expect(h.requests).toHaveLength(0);

      // Without consent + legacy loaded, compaction-trigger also suppresses the request.
      const nativeBefore = h.nativeCompactions();
      h.world.project = { enabledPlugins: { [ENGINE_JEV_PLUGIN_ID]: true } };
      await h.turn();
      expect(h.requests).toHaveLength(0);
      expect(h.nativeCompactions()).toBe(nativeBefore);
      expect(h.logs.some((l) => l.includes("compaction not requested"))).toBe(true);
    } finally {
      await h.endSession();
    }
  });

  test("zero sends after local withdrawal and rollback (both-off + CC_TYPESAFE_PROJECT=0)", async () => {
    const h = createCombinedHost({ userSettings: USER_SAFE, projectSettings: APPROVED });
    try {
      await h.turn();
      h.world.compactMessages = makeTranscript(3);
      h.world.tokens = 180_000;
      await h.turn();
      expect(h.requests).toHaveLength(1);

      // Apply full rollback: both plugins false + CC_TYPESAFE_PROJECT="0" + real `/engine-jev off` command.run hook.
      h.world.local = {
        enabledPlugins: { [ENGINE_JEV_PLUGIN_ID]: false, [FAST_JEV_PLUGIN_ID]: false },
        env: { CC_TYPESAFE_PROJECT: "0" },
      };
      const offReply = await h.runCommand("off");
      expect(offReply).toContain("no confirmation now");

      const before = h.requests.length;
      await h.turn();
      expect(h.requests).toHaveLength(before);
      expect(h.world.env.get("TYPESAFE_API_KEY")).toBeUndefined();
      expect(h.nativeCompactions()).toBeGreaterThan(0);

      // Manual compaction also stays native with zero sends.
      const manualNativeBefore = h.nativeCompactions();
      await h.$.session.compact({ trigger: "manual", messages: makeTranscript(3) });
      expect(h.requests).toHaveLength(before);
      expect(h.nativeCompactions()).toBe(manualNativeBefore + 1);
    } finally {
      await h.endSession();
    }
  });

  test("each rollback control stops sends independently: plugin false, CC_TYPESAFE_PROJECT=0, and /engine-jev off", async () => {
    // 1. Disabling engine-jev alone (while CC_TYPESAFE_PROJECT="1" and Touch ID remain) stops sends.
    {
      const h = createCombinedHost({ userSettings: USER_SAFE, projectSettings: APPROVED });
      try {
        await h.turn();
        h.world.compactMessages = makeTranscript(3);
        h.world.tokens = 180_000;
        await h.turn();
        expect(h.requests).toHaveLength(1);
        h.world.local = { enabledPlugins: { [ENGINE_JEV_PLUGIN_ID]: false } };
        await h.turn();
        expect(h.requests).toHaveLength(1);
        expect(h.nativeCompactions()).toBeGreaterThan(0);
      } finally {
        await h.endSession();
      }
    }

    // 2. Setting CC_TYPESAFE_PROJECT="0" alone (while engine-jev: true and Touch ID remain) stops sends & strips key.
    {
      const h = createCombinedHost({ userSettings: USER_SAFE, projectSettings: APPROVED });
      try {
        await h.turn();
        h.world.compactMessages = makeTranscript(3);
        h.world.tokens = 180_000;
        await h.turn();
        expect(h.requests).toHaveLength(1);
        h.world.local = { env: { CC_TYPESAFE_PROJECT: "0" } };
        await h.turn();
        expect(h.requests).toHaveLength(1);
        expect(h.world.env.get("TYPESAFE_API_KEY")).toBeUndefined();
        expect(h.nativeCompactions()).toBeGreaterThan(0);
      } finally {
        await h.endSession();
      }
    }

    // 3. Running real `/engine-jev off` alone (while settings still approve) deletes Touch ID confirmation and stops sends.
    {
      const h = createCombinedHost({ userSettings: USER_SAFE, projectSettings: APPROVED });
      try {
        await h.turn();
        h.world.compactMessages = makeTranscript(3);
        h.world.tokens = 180_000;
        await h.turn();
        expect(h.requests).toHaveLength(1);
        const offReply = await h.runCommand("off");
        expect(offReply).toContain("no confirmation now");
        await h.turn();
        expect(h.requests).toHaveLength(1);
        expect(h.nativeCompactions()).toBeGreaterThan(0);
      } finally {
        await h.endSession();
      }
    }
  });
});

describe("rollback regression tests", () => {
  let home: string;
  let claudeDir: string;
  let projectDir: string;

  beforeAll(async () => {
    home = await sandbox("compaction-rollback");
    claudeDir = join(home, ".claude");
    projectDir = join(home, "work", "app");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(join(projectDir, ".claude"), { recursive: true });
  });

  afterAll(() => cleanup(home));

  test("local both-off + revoked CC_TYPESAFE_PROJECT resolves to native with zero status warnings", async () => {
    await writeFile(
      join(claudeDir, "settings.json"),
      JSON.stringify({
        enabledPlugins: {
          [FAST_JEV_PLUGIN_ID]: false,
          [ENGINE_JEV_PLUGIN_ID]: false,
        },
        env: { TYPESAFE_API_KEY: DUMMY_KEY },
      }),
    );
    // Committed project settings had both enabled + consent; local rollback overrides all of them.
    await writeFile(
      join(projectDir, ".claude", "settings.json"),
      JSON.stringify({
        enabledPlugins: {
          [FAST_JEV_PLUGIN_ID]: true,
          [ENGINE_JEV_PLUGIN_ID]: true,
        },
        env: { CC_TYPESAFE_PROJECT: "1" },
      }),
    );
    await writeFile(
      join(projectDir, ".claude", "settings.local.json"),
      JSON.stringify({
        enabledPlugins: {
          [FAST_JEV_PLUGIN_ID]: false,
          [ENGINE_JEV_PLUGIN_ID]: false,
        },
        env: { CC_TYPESAFE_PROJECT: "0" },
      }),
    );

    const layers = await readConsentLayers(claudeDir, projectDir);
    const consent = resolveCompactionConsent(layers);
    expect(consent).toEqual({ kind: "native", offAt: "local" });
    expect(describeCompactionConsent(consent).warn).toBe(false);

    const status = await gatherStatus(
      REPO_ROOT,
      installPaths(claudeDir, home),
      "0.0.0",
      projectDir,
    );
    expect(status.compaction.consent).toEqual({ kind: "native", offAt: "local" });
    expect(
      status.warnings.some((w) => /fast-jev|engine-jev|restart required/i.test(w.message)),
    ).toBe(false);
  });

  test("settings merge against composed config/10-core.json never re-enables either sender", async () => {
    const composed = await composeSettings(REPO_ROOT);
    const { mcpServers: _mcp, ...teamSettings } = composed;
    const settingsPath = join(claudeDir, "merge-check-settings.json");
    await writeFile(
      settingsPath,
      JSON.stringify({
        enabledPlugins: {
          [FAST_JEV_PLUGIN_ID]: true,
          [ENGINE_JEV_PLUGIN_ID]: ["0.2.0"],
          "my-plugin@local": true,
        },
      }),
    );
    await mergeSettings(settingsPath, teamSettings as Record<string, unknown>, settingsPath, {
      interactive: false,
      sourceDir: REPO_ROOT,
    });
    const merged = JSON.parse(await readFile(settingsPath, "utf8")) as {
      enabledPlugins: Record<string, unknown>;
    };
    expect(merged.enabledPlugins[FAST_JEV_PLUGIN_ID]).toBe(false);
    expect(merged.enabledPlugins[ENGINE_JEV_PLUGIN_ID]).toBe(false);
    expect(merged.enabledPlugins["my-plugin@local"]).toBe(true);
  });

  test("sanitizeStagedSettingsForRollback clamps staged settings before publish and fails closed on corrupt JSON", async () => {
    const stagedDir = join(home, "staged-rollback");
    await mkdir(stagedDir, { recursive: true });
    const stagedPath = join(stagedDir, "settings.json");

    await writeFile(
      stagedPath,
      JSON.stringify({
        model: "claude-opus-5-6",
        enabledPlugins: {
          [FAST_JEV_PLUGIN_ID]: true,
          "fast-jev-compaction@other": ["1.0.0"],
          [ENGINE_JEV_PLUGIN_ID]: true,
          "my-plugin@local": true,
        },
      }),
    );
    const result = await sanitizeStagedSettingsForRollback(stagedPath);
    expect(result.clamped.sort()).toEqual(
      [ENGINE_JEV_PLUGIN_ID, FAST_JEV_PLUGIN_ID, "fast-jev-compaction@other"].sort(),
    );
    const onDisk = JSON.parse(await readFile(stagedPath, "utf8")) as {
      model: string;
      enabledPlugins: Record<string, unknown>;
    };
    expect(onDisk.model).toBe("claude-opus-5-6");
    expect(onDisk.enabledPlugins).toEqual({
      [FAST_JEV_PLUGIN_ID]: false,
      "fast-jev-compaction@other": false,
      [ENGINE_JEV_PLUGIN_ID]: false,
      "my-plugin@local": true,
    });

    // Corrupt JSON, non-object JSON, malformed enabledPlugins, or missing file all fail closed.
    for (const bad of ["{ broken", "[]", "null", JSON.stringify({ enabledPlugins: [] })]) {
      await writeFile(stagedPath, bad);
      await expect(sanitizeStagedSettingsForRollback(stagedPath)).rejects.toThrow(
        /Refusing to restore/,
      );
    }
    await expect(
      sanitizeStagedSettingsForRollback(join(stagedDir, "missing.json")),
    ).rejects.toThrow(/Refusing to restore unreadable settings\.json/);
  });

  test("setup --rollback clamps user-scope enablement even when the backup itself had senders enabled", async () => {
    const rbHome = await sandbox("compaction-setup-rollback");
    try {
      const first = await runInstall(rbHome, ["--no-darkroom"], "claude", { CC_RSRC: "0" });
      expect(first.exitCode, `${first.stdout}\n${first.stderr}`).toBe(0);

      const userSettingsPath = join(rbHome, ".claude", "settings.json");
      const afterFirst = JSON.parse(await readFile(userSettingsPath, "utf8")) as Record<
        string,
        unknown
      >;
      expect((afterFirst.enabledPlugins as Record<string, unknown>)[FAST_JEV_PLUGIN_ID]).toBe(
        false,
      );
      expect((afterFirst.enabledPlugins as Record<string, unknown>)[ENGINE_JEV_PLUGIN_ID]).toBe(
        false,
      );

      // Put canonical AND non-canonical user-scope sender enablement into settings.json
      // BEFORE the second install creates the backup, so the backup archive itself
      // contains all three enabled at user scope.
      afterFirst.enabledPlugins = {
        ...(afterFirst.enabledPlugins as Record<string, unknown>),
        [FAST_JEV_PLUGIN_ID]: true,
        "fast-jev-compaction@other": true,
        [ENGINE_JEV_PLUGIN_ID]: true,
      };
      await writeFile(userSettingsPath, JSON.stringify(afterFirst));

      // Second install snapshots the enabled settings into the backup and clamps live settings.
      const second = await runInstall(rbHome, ["--no-darkroom"], "claude", { CC_RSRC: "0" });
      expect(second.exitCode, `${second.stdout}\n${second.stderr}`).toBe(0);
      const afterSecond = JSON.parse(await readFile(userSettingsPath, "utf8")) as {
        enabledPlugins: Record<string, unknown>;
      };
      expect(afterSecond.enabledPlugins[FAST_JEV_PLUGIN_ID]).toBe(false);
      expect(afterSecond.enabledPlugins["fast-jev-compaction@other"]).toBe(false);
      expect(afterSecond.enabledPlugins[ENGINE_JEV_PLUGIN_ID]).toBe(false);

      // Rollback restores that backup (which had all 3 enabled) and MUST clamp all 3 to false.
      const rolledBack = await runInstall(rbHome, ["--rollback"], "claude", { CC_RSRC: "0" });
      expect(rolledBack.exitCode, `${rolledBack.stdout}\n${rolledBack.stderr}`).toBe(0);

      const restored = JSON.parse(await readFile(userSettingsPath, "utf8")) as {
        enabledPlugins: Record<string, unknown>;
      };
      expect(restored.enabledPlugins[FAST_JEV_PLUGIN_ID]).toBe(false);
      expect(restored.enabledPlugins["fast-jev-compaction@other"]).toBe(false);
      expect(restored.enabledPlugins[ENGINE_JEV_PLUGIN_ID]).toBe(false);
    } finally {
      await cleanup(rbHome);
    }
  }, 60_000);
});
