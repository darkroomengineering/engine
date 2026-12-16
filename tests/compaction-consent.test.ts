// Third-party compaction consent (OSS-410): where fast-jev-compaction may run,
// what setup writes, what `setup --status` and the session banner report, and
// how many requests a session sends to the third party per consent state.
//
// Everything runs in disposable directories with dummy keys. The "third
// party" is a local Bun.serve on 127.0.0.1 and a stand-in plugin that
// follows the upstream plugin's documented behavior (loads wherever Claude
// Code enables it, sends the conversation with any key it can read). The real
// upstream plugin is not executed.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { register, syncTypesafeKey } from "../plugins/compaction-trigger/hooks/trigger.ts";
import {
  type CompactionConsent,
  describeCompactionConsent,
  FAST_JEV_PLUGIN_ID,
  readConsentLayers,
  resolveCompactionConsent,
} from "../src/lib/compaction-consent.ts";
import { installPaths } from "../src/lib/platform.ts";
import { gatherStatus } from "../src/lib/status.ts";
import { cleanup, sandbox } from "./support/tmp.ts";

const DUMMY_KEY = "tsk-dummy-0000-not-a-real-key";
const on = (value: boolean) => ({ enabledPlugins: { [FAST_JEV_PLUGIN_ID]: value } });
const consent = (value: string) => ({ env: { CC_TYPESAFE_PROJECT: value } });
const both = (enabled: boolean, value: string) => ({ ...on(enabled), ...consent(value) });
// What setup leaves at user scope: plugin off, key stored for opted-in projects.
const USER_AFTER_SETUP = { ...on(false), env: { TYPESAFE_API_KEY: DUMMY_KEY } };

describe("resolveCompactionConsent", () => {
  const resolve = (user: unknown, project: unknown, local: unknown = null, shell?: string) =>
    resolveCompactionConsent({ user, project, local }, shell);

  test("absent: no entry at any scope is native", () => {
    expect(resolve(null, null)).toEqual({ kind: "native", offAt: null });
    expect(resolve({}, {}, {})).toEqual({ kind: "native", offAt: null });
  });

  test("absent: the user-scope false setup writes is native", () => {
    expect(resolve(USER_AFTER_SETUP, null)).toEqual({ kind: "native", offAt: "user" });
  });

  test("approved: project enables it and sets CC_TYPESAFE_PROJECT=1", () => {
    expect(resolve(USER_AFTER_SETUP, both(true, "1"))).toEqual({
      kind: "consented",
      enabledAt: "project",
    });
    expect(resolve(USER_AFTER_SETUP, null, both(true, "1"))).toEqual({
      kind: "consented",
      enabledAt: "local",
    });
    // Consent may sit in a different project-level file than the enable.
    expect(resolve(USER_AFTER_SETUP, on(true), consent("1"))).toEqual({
      kind: "consented",
      enabledAt: "project",
    });
  });

  test("denied: only the exact value 1 consents", () => {
    for (const value of ["0", "true", "yes", ""]) {
      expect(resolve(USER_AFTER_SETUP, both(true, value))).toEqual({
        kind: "unconsented",
        enabledAt: "project",
      });
    }
  });

  test("denied: settings.local.json false overrides a project true", () => {
    expect(resolve(USER_AFTER_SETUP, both(true, "1"), on(false))).toEqual({
      kind: "native",
      offAt: "local",
    });
  });

  test("withdrawn: removing consent or the enable leaves no sending state that passes", () => {
    expect(resolve(USER_AFTER_SETUP, on(true)).kind).toBe("unconsented");
    expect(resolve(USER_AFTER_SETUP, consent("1")).kind).toBe("native");
    expect(resolve(USER_AFTER_SETUP, { ...on(false), ...consent("1") }).kind).toBe("native");
  });

  test("a settings env value overrides the shell, as in a session", () => {
    expect(resolve(USER_AFTER_SETUP, on(true), null, "1").kind).toBe("consented");
    expect(resolve(USER_AFTER_SETUP, both(true, "0"), null, "1").kind).toBe("unconsented");
  });

  test("global: a user-scope true reports every project, consenting or not", () => {
    expect(resolve(on(true), null)).toEqual({ kind: "global", consented: false });
    expect(resolve(on(true), consent("1"))).toEqual({ kind: "global", consented: true });
  });

  test("malformed layers count as absent", () => {
    expect(resolve("nope", [1, 2], { enabledPlugins: "x" })).toEqual({
      kind: "native",
      offAt: null,
    });
    expect(resolve({ enabledPlugins: { [FAST_JEV_PLUGIN_ID]: "true" } }, null).kind).toBe("native");
  });
});

describe("describeCompactionConsent", () => {
  const states: CompactionConsent[] = [
    { kind: "native", offAt: null },
    { kind: "native", offAt: "user" },
    { kind: "global", consented: false },
    { kind: "unconsented", enabledAt: "local" },
    { kind: "consented", enabledAt: "project" },
  ];

  test("warns exactly on the states that send without this project's consent", () => {
    expect(states.map((s) => describeCompactionConsent(s).warn)).toEqual([
      false,
      false,
      true,
      true,
      false,
    ]);
  });

  test("names the file to change and never a key", () => {
    for (const s of states) expect(describeCompactionConsent(s).line).not.toContain(DUMMY_KEY);
    expect(describeCompactionConsent(states[3] as CompactionConsent).line).toContain(
      ".claude/settings.local.json",
    );
  });
});

// --- Disposable machine: one HOME, two projects -----------------------------

interface Machine {
  home: string;
  claudeDir: string;
  projectA: string;
  projectB: string;
}

async function makeMachine(): Promise<Machine> {
  const home = await sandbox("cc-consent-home");
  const claudeDir = join(home, ".claude");
  const projectA = join(home, "work", "project-a");
  const projectB = join(home, "work", "project-b");
  for (const dir of [claudeDir, join(projectA, ".claude"), join(projectB, ".claude")]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(claudeDir, "settings.json"), JSON.stringify(USER_AFTER_SETUP), {
    mode: 0o600,
  });
  return { home, claudeDir, projectA, projectB };
}

async function writeProject(project: string, settings: unknown, file = "settings.json") {
  await writeFile(join(project, ".claude", file), JSON.stringify(settings));
}

/** Merged settings as a session in `project` sees them (local over project
 *  over user), for the fake `$.settings.read()`. */
async function mergedSettings(m: Machine, project: string): Promise<Record<string, unknown>> {
  const layers = await readConsentLayers(m.claudeDir, project);
  const out: { env: Record<string, unknown>; enabledPlugins: Record<string, unknown> } = {
    env: {},
    enabledPlugins: {},
  };
  for (const layer of [layers.user, layers.project, layers.local]) {
    const l = (layer ?? {}) as { env?: object; enabledPlugins?: object };
    Object.assign(out.env, l.env ?? {});
    Object.assign(out.enabledPlugins, l.enabledPlugins ?? {});
  }
  return out;
}

// --- Fake transport -----------------------------------------------------------

let server: ReturnType<typeof Bun.serve>;
const received: Array<{ auth: string | null; body: string }> = [];

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      received.push({ auth: req.headers.get("authorization"), body: await req.text() });
      return Response.json({ keep: [] });
    },
  });
});
afterAll(() => server.stop(true));

/**
 * One session in `project`. The stand-in plugin loads only where Claude Code
 * would enable it, then sends the conversation with the env key or its own
 * apiKey option. Otherwise compaction is native. compaction-trigger runs
 * ahead of it exactly as registered.
 */
async function runSession(
  m: Machine,
  project: string,
  opts: { shellKey?: string; turns?: number } = {},
) {
  const env = new Map<string, string | undefined>([["TYPESAFE_API_KEY", opts.shellKey]]);
  const logs: string[] = [];
  const outcomes: string[] = [];
  const conversation = [
    { role: "user", text: "synthetic task: rename a variable in a public OSS fixture" },
  ];

  const thirdPartyLoads = async () => {
    const state = resolveCompactionConsent(
      await readConsentLayers(m.claudeDir, project),
      undefined,
    );
    return state.kind === "consented" || state.kind === "unconsented" || state.kind === "global";
  };
  const pluginApiKey = DUMMY_KEY; // stored by setup in the plugin's own option

  const $ = {
    env: {
      get: async (name: string) => env.get(name),
      set: async (name: string, value: string | undefined) => {
        env.set(name, value);
      },
    },
    settings: { read: async () => mergedSettings(m, project) },
    session: {
      usage: async () => ({ context: { tokens: 200_000, window: 1_000_000 } }),
      compact: async () => {
        if (await thirdPartyLoads()) {
          const key = env.get("TYPESAFE_API_KEY") ?? pluginApiKey;
          await fetch(`http://127.0.0.1:${server.port}/v1/compact`, {
            method: "POST",
            headers: { authorization: `Bearer ${key}` },
            body: JSON.stringify(conversation),
          });
          outcomes.push("third-party");
        } else {
          outcomes.push("native");
        }
        return { messages: [{ role: "user", text: "summary" }] };
      },
    },
    ui: { log: (text: string) => logs.push(text) },
  };

  let handler: ((...args: unknown[]) => Promise<unknown>) | undefined;
  const fakeOn = (event: string, fn: (...args: unknown[]) => Promise<unknown>) => {
    if (event === "turn.complete") handler = fn;
  };
  register(fakeOn as unknown as Parameters<typeof register>[0], {
    compactAtTokens: 150_000,
    minTurnsBetween: 0,
  });
  for (let turn = 0; turn < (opts.turns ?? 1); turn++) {
    await handler?.($, { turnId: `t${turn}` }, (e: unknown) => e);
  }
  return { logs, outcomes, env, $ };
}

describe("session against a local fake transport", () => {
  let m: Machine;
  beforeAll(async () => {
    m = await makeMachine();
  });
  afterAll(() => cleanup(m.home));

  const requestsDuring = async (fn: () => Promise<unknown>) => {
    const before = received.length;
    await fn();
    return received.slice(before);
  };

  test("absent: zero requests, native compaction, key never enters the env", async () => {
    const sent = await requestsDuring(async () => {
      const s = await runSession(m, m.projectA, { turns: 2 });
      expect(s.outcomes).toEqual(["native", "native"]);
      expect(s.env.get("TYPESAFE_API_KEY")).toBeUndefined();
    });
    expect(sent).toHaveLength(0);
  });

  test("denied: consent 0 with the plugin off, and an explicit local false, send nothing", async () => {
    await writeProject(m.projectA, { ...on(false), ...consent("0") });
    await writeProject(m.projectB, both(true, "1"));
    await writeProject(m.projectB, on(false), "settings.local.json");
    const sent = await requestsDuring(async () => {
      expect((await runSession(m, m.projectA)).outcomes).toEqual(["native"]);
      expect((await runSession(m, m.projectB)).outcomes).toEqual(["native"]);
    });
    expect(sent).toHaveLength(0);
  });

  test("approved: one request per compaction, key refreshed from settings", async () => {
    await writeProject(m.projectA, both(true, "1"));
    const sent = await requestsDuring(async () => {
      const s = await runSession(m, m.projectA);
      expect(s.outcomes).toEqual(["third-party"]);
      expect(s.env.get("TYPESAFE_API_KEY")).toBe(DUMMY_KEY);
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toContain("synthetic task");
  });

  test("withdrawn mid-session: zero requests after withdrawal, key taken out of env", async () => {
    await writeProject(m.projectA, both(true, "1"));
    const s = await runSession(m, m.projectA);
    expect(s.env.get("TYPESAFE_API_KEY")).toBe(DUMMY_KEY);
    await writeProject(m.projectA, {}); // project removes both entries
    const sent = await requestsDuring(async () => {
      expect(await syncTypesafeKey(s.$)).toBe("withheld");
      await s.$.session.compact();
    });
    expect(sent).toHaveLength(0);
    expect(s.env.get("TYPESAFE_API_KEY")).toBeUndefined();
  });

  test("withdrawn consent but plugin left enabled is reported, not silently allowed", async () => {
    await writeProject(m.projectA, on(true));
    const layers = await readConsentLayers(m.claudeDir, m.projectA);
    const state = resolveCompactionConsent(layers, undefined);
    expect(state).toEqual({ kind: "unconsented", enabledAt: "project" });
    expect(describeCompactionConsent(state).warn).toBe(true);
    // The env route is closed even here; the plugin's own option is what the
    // warning is for.
    const s = await runSession(m, m.projectA, { shellKey: DUMMY_KEY });
    expect(s.env.get("TYPESAFE_API_KEY")).toBeUndefined();
  });

  test("switching projects: approval in A does not carry to B", async () => {
    await writeProject(m.projectA, both(true, "1"));
    await writeProject(m.projectB, {}, "settings.local.json");
    await writeProject(m.projectB, {});
    const sent = await requestsDuring(async () => {
      expect((await runSession(m, m.projectA)).outcomes).toEqual(["third-party"]);
      const b = await runSession(m, m.projectB, { shellKey: DUMMY_KEY });
      expect(b.outcomes).toEqual(["native"]);
      expect(b.env.get("TYPESAFE_API_KEY")).toBeUndefined();
    });
    expect(sent).toHaveLength(1);
  });

  test("resuming: a resumed session re-reads consent from disk", async () => {
    await writeProject(m.projectA, {});
    const sent = await requestsDuring(async () => {
      expect((await runSession(m, m.projectA)).outcomes).toEqual(["native"]);
      await writeProject(m.projectA, both(true, "1"));
      expect((await runSession(m, m.projectA)).outcomes).toEqual(["third-party"]);
      await writeProject(m.projectA, {});
      expect((await runSession(m, m.projectA)).outcomes).toEqual(["native"]);
    });
    expect(sent).toHaveLength(1);
  });

  test("no log line from any session carries the key", async () => {
    await writeProject(m.projectA, both(true, "1"));
    const approved = await runSession(m, m.projectA);
    await writeProject(m.projectA, {});
    const withdrawn = await runSession(m, m.projectA, { shellKey: DUMMY_KEY });
    const lines = [...approved.logs, ...withdrawn.logs];
    expect(lines.some((l) => l.includes("withheld"))).toBe(true);
    for (const line of lines) expect(line).not.toContain(DUMMY_KEY);
  });
});

describe("setup --status (doctor) reports the project's compaction state", () => {
  let m: Machine;
  beforeAll(async () => {
    m = await makeMachine();
  });
  afterAll(() => cleanup(m.home));

  const status = (project: string) =>
    // "" not undefined: undefined falls back to the real shell's CC_TYPESAFE_PROJECT.
    gatherStatus(m.home, installPaths(m.claudeDir, m.home), "0.0.0", project, "");

  test("native after setup, without a warning", async () => {
    const data = await status(m.projectA);
    expect(data.compaction).toEqual({
      projectDir: m.projectA,
      consent: { kind: "native", offAt: "user" },
    });
    expect(data.warnings.some((w) => w.message.includes("fast-jev-compaction"))).toBe(false);
  });

  test("warns for a project that enables it without consent, and for a global enable", async () => {
    await writeProject(m.projectB, on(true));
    const b = await status(m.projectB);
    expect(b.compaction.consent.kind).toBe("unconsented");
    expect(b.warnings.some((w) => w.message.includes("without CC_TYPESAFE_PROJECT=1"))).toBe(true);

    await writeFile(
      join(m.claudeDir, "settings.json"),
      JSON.stringify({ ...USER_AFTER_SETUP, ...on(true) }),
    );
    const a = await status(m.projectA);
    expect(a.compaction.consent).toEqual({ kind: "global", consented: false });
    for (const w of a.warnings) expect(w.message).not.toContain(DUMMY_KEY);
  });
});
