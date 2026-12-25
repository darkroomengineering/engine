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
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  projectConsent,
  register,
  syncTypesafeKey,
} from "../plugins/compaction-trigger/hooks/trigger.ts";
import {
  type CompactionConsent,
  describeCompactionConsent,
  FAST_JEV_PLUGIN_ID,
  MALFORMED,
  readConsentLayers,
  resolveCompactionConsent,
} from "../src/lib/compaction-consent.ts";
import { installPaths } from "../src/lib/platform.ts";
import { gatherStatus } from "../src/lib/status.ts";
import { cleanup, sandbox } from "./support/tmp.ts";

const DUMMY_KEY = "tsk-dummy-0000-not-a-real-key";
// The key setup stores in the plugin's own apiKey option. Distinct from
// DUMMY_KEY (Engine's settings route) so a request shows which route sent it.
const PLUGIN_OPTION_KEY = "tsk-dummy-1111-plugin-option";
const on = (value: boolean) => ({ enabledPlugins: { [FAST_JEV_PLUGIN_ID]: value } });
const consent = (value: string) => ({ env: { CC_TYPESAFE_PROJECT: value } });
const both = (enabled: boolean, value: string) => ({ ...on(enabled), ...consent(value) });
// What setup leaves at user scope: plugin off, key stored for opted-in projects.
const USER_AFTER_SETUP = { ...on(false), env: { TYPESAFE_API_KEY: DUMMY_KEY } };

describe("resolveCompactionConsent", () => {
  const resolve = (user: unknown, project: unknown, local: unknown = null) =>
    resolveCompactionConsent({ user, project, local });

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

  test("a stale user-scope 1 is not this project's approval", () => {
    const staleUser = { ...USER_AFTER_SETUP, ...consent("1") };
    expect(resolve(staleUser, on(true)).kind).toBe("unconsented");
    expect(resolve(staleUser, null, on(true)).kind).toBe("unconsented");
    expect(resolve({ ...on(true), ...consent("1") }, null)).toEqual({
      kind: "global",
      consented: false,
    });
  });

  test("settings.local.json decides first: a local 0 beats a project 1, a local 1 approves", () => {
    expect(resolve(USER_AFTER_SETUP, both(true, "1"), consent("0")).kind).toBe("unconsented");
    expect(resolve(USER_AFTER_SETUP, both(true, "0"), consent("1"))).toEqual({
      kind: "consented",
      enabledAt: "project",
    });
  });

  test("malformed consent input withholds", () => {
    const enabledWith = (env: unknown) => ({ ...on(true), env });
    for (const project of [
      enabledWith({ CC_TYPESAFE_PROJECT: 1 }),
      enabledWith({ CC_TYPESAFE_PROJECT: true }),
      enabledWith(["CC_TYPESAFE_PROJECT=1"]),
      enabledWith("CC_TYPESAFE_PROJECT=1"),
      enabledWith(null),
    ]) {
      expect(resolve(USER_AFTER_SETUP, project).kind).toBe("unconsented");
    }
    // A local file that does not parse could hold a denial: it withholds
    // rather than letting the project's approval through.
    expect(resolve(USER_AFTER_SETUP, both(true, "1"), MALFORMED).kind).toBe("unconsented");
    expect(resolve(USER_AFTER_SETUP, MALFORMED, both(true, "1")).kind).toBe("consented");
    // Same in a session: the hook never reads the unreadable project file.
    expect(resolve(USER_AFTER_SETUP, [1, 2], both(true, "1")).kind).toBe("consented");
    expect(resolve(USER_AFTER_SETUP, both(true, "1"), [1, 2]).kind).toBe("unconsented");
  });

  test("global: a user-scope true reports every project, consenting or not", () => {
    expect(resolve(on(true), null)).toEqual({ kind: "global", consented: false });
    expect(resolve(on(true), consent("1"))).toEqual({ kind: "global", consented: true });
  });

  test("malformed layers or invalid sender values fail closed to unknown", () => {
    expect(resolve("nope", [1, 2], { enabledPlugins: "x" })).toEqual({
      kind: "unknown",
      because: "unreadable file",
    });
    expect(resolve({ enabledPlugins: { [FAST_JEV_PLUGIN_ID]: "true" } }, null)).toEqual({
      kind: "unknown",
      because: "unreadable file",
    });
    expect(resolve({ enabledPlugins: { "engine-jev@cc-settings": 1 } }, null)).toEqual({
      kind: "unknown",
      because: "unreadable file",
    });
    expect(resolve({ enabledPlugins: [] }, null)).toEqual({
      kind: "unknown",
      because: "unreadable file",
    });
  });
});

describe("describeCompactionConsent", () => {
  const states: CompactionConsent[] = [
    { kind: "native", offAt: null },
    { kind: "native", offAt: "user" },
    { kind: "global", consented: false },
    { kind: "unconsented", enabledAt: "local" },
    { kind: "consented", enabledAt: "project" },
    { kind: "restart-required", reason: "overlap", enabledAt: "project" },
    { kind: "restart-required", reason: "legacy-loaded" },
    { kind: "unknown", because: "unreadable file" },
    { kind: "engine-jev", enabledAt: "project" },
  ];

  test("warns on every legacy active, unconsented, global, restart-required, and unknown state", () => {
    expect(states.map((s) => describeCompactionConsent(s).warn)).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
  });

  test("names the file to change, migration/restart guidance, and never a key", () => {
    for (const s of states) expect(describeCompactionConsent(s).line).not.toContain(DUMMY_KEY);
    expect(describeCompactionConsent(states[3] as CompactionConsent).line).toContain(
      ".claude/settings.local.json",
    );
    const legacyActive = describeCompactionConsent(states[4] as CompactionConsent);
    expect(legacyActive.line).toContain("legacy");
    expect(legacyActive.line).toContain("fast-jev-compaction");
    expect(legacyActive.line).toContain("engine-jev@cc-settings");
    expect(legacyActive.line).toContain("/reload-plugins");
    const overlap = describeCompactionConsent(states[5] as CompactionConsent);
    expect(overlap.line).toContain("restart required");
    expect(overlap.line).toContain("engine-jev@cc-settings");
    expect(overlap.line).toContain("/reload-plugins");
    const loaded = describeCompactionConsent(states[6] as CompactionConsent);
    expect(loaded.line).toContain("restart required");
    expect(loaded.line).toContain("/reload-plugins");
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

/** Settings as a session in `project` sees them, for the fake
 *  `$.settings.read()`: one source with `{ source }`, or the merge (local over
 *  project over user). Claude Code reports no error for a file it could not
 *  load: it answers `{}`, as for a missing one. */
async function sessionSettings(
  m: Machine,
  project: string,
  args?: { source?: "project" | "local" },
): Promise<Record<string, unknown>> {
  const layers = await readConsentLayers(m.claudeDir, project);
  if (args?.source) {
    const layer = layers[args.source];
    return (layer === MALFORMED ? {} : (layer ?? {})) as Record<string, unknown>;
  }
  const out: { env: Record<string, unknown>; enabledPlugins: Record<string, unknown> } = {
    env: {},
    enabledPlugins: {},
  };
  for (const layer of [layers.user, layers.project, layers.local]) {
    const l = (layer === MALFORMED ? {} : (layer ?? {})) as {
      env?: object;
      enabledPlugins?: object;
    };
    Object.assign(out.env, l.env ?? {});
    Object.assign(out.enabledPlugins, l.enabledPlugins ?? {});
  }
  return out;
}

/** `$.fs` over the real files. A refusal ends in its errno, as Claude Code's does,
 *  and a link to nothing is there, with the kind `other`. */
const refuse = (path: string) => (error: NodeJS.ErrnoException) => {
  throw new Error(`${path} failed: ${error.code}`);
};
const realFiles = {
  stat: async (path: string) => {
    const found = await stat(path).catch(() => lstat(path).catch(refuse(path)));
    return { kind: found.isFile() ? "file" : found.isDirectory() ? "dir" : "other" };
  },
  read: (path: string) => readFile(path, "utf8").catch(refuse(path)),
};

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
  opts: {
    shellKey?: string;
    shellConsent?: string;
    turns?: number;
    /** Runs once, while the key is being synced. Returns where the session is then. */
    duringSync?: () => Promise<string>;
  } = {},
) {
  let at = project;
  let duringSync = opts.duringSync;
  const env = new Map<string, string | undefined>([
    ["TYPESAFE_API_KEY", opts.shellKey],
    ["CC_TYPESAFE_PROJECT", opts.shellConsent],
  ]);
  const logs: string[] = [];
  const outcomes: string[] = [];
  const conversation = [
    { role: "user", text: "synthetic task: rename a variable in a public OSS fixture" },
  ];

  const thirdPartyLoads = async () => {
    const state = resolveCompactionConsent(await readConsentLayers(m.claudeDir, at));
    return state.kind === "consented" || state.kind === "unconsented" || state.kind === "global";
  };
  const pluginApiKey = PLUGIN_OPTION_KEY; // stored by setup in the plugin's own option

  const $ = {
    env: {
      get: async (name: string) => env.get(name),
      set: async (name: string, value: string | undefined) => {
        env.set(name, value);
      },
    },
    settings: {
      read: async (args?: { source?: "project" | "local" }) => {
        const settings = await sessionSettings(m, at, args);
        if (!args?.source && duringSync) {
          const change = duringSync;
          duringSync = undefined;
          at = await change();
        }
        return settings;
      },
    },
    fs: realFiles,
    session: {
      root: async () => at,
      repo: async () => null,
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
      expect(await syncTypesafeKey(s.$, await projectConsent(s.$))).toBe("withheld");
      await s.$.session.compact();
    });
    expect(sent).toHaveLength(0);
    expect(s.env.get("TYPESAFE_API_KEY")).toBeUndefined();
  });

  test("a local file that cannot be loaded keeps the key out despite the project's grant", async () => {
    const local = join(m.projectA, ".claude", "settings.local.json");
    await writeProject(m.projectA, both(true, "1"));
    const keyAfterSession = async () =>
      (await runSession(m, m.projectA, { shellKey: DUMMY_KEY })).env.get("TYPESAFE_API_KEY");
    expect(await keyAfterSession()).toBe(DUMMY_KEY);
    for (const text of ['{ "env": { "CC_TYPESAFE_PROJECT": "0" ', "[]", ""]) {
      await writeFile(local, text);
      expect(await keyAfterSession()).toBeUndefined();
    }
    // Where mode 000 does not stop the read (Windows, root), the denial does.
    await writeFile(local, JSON.stringify(consent("0")));
    await chmod(local, 0o000);
    expect(await keyAfterSession()).toBeUndefined();
    await rm(local, { force: true });
    expect(await keyAfterSession()).toBe(DUMMY_KEY);
  });

  test.skipIf(process.platform === "win32")(
    "a dead link or a folder in place of the local file, or of .claude, keeps the key out",
    async () => {
      const folder = join(m.projectA, ".claude");
      const local = join(folder, "settings.local.json");
      await writeProject(m.projectA, both(true, "1"));
      const keyAfterSession = async () =>
        (await runSession(m, m.projectA, { shellKey: DUMMY_KEY })).env.get("TYPESAFE_API_KEY");
      expect(await keyAfterSession()).toBe(DUMMY_KEY);
      await symlink(join(m.projectA, "gone"), local);
      expect(await keyAfterSession()).toBeUndefined();
      await rm(local);
      await mkdir(local);
      expect(await keyAfterSession()).toBeUndefined();
      await rm(local, { recursive: true });
      expect(await keyAfterSession()).toBe(DUMMY_KEY);

      await rm(folder, { recursive: true });
      await symlink(join(m.projectA, "gone"), folder);
      try {
        const { $ } = await runSession(m, m.projectA);
        expect(await projectConsent($)).toEqual({
          kind: "blocked",
          reason: ".claude/settings.local.json is there but cannot be read as settings",
        });
      } finally {
        await rm(folder);
        await mkdir(folder);
      }
    },
  );

  test("withdrawn consent but plugin left enabled is reported, not silently allowed", async () => {
    await writeProject(m.projectA, on(true));
    const layers = await readConsentLayers(m.claudeDir, m.projectA);
    const state = resolveCompactionConsent(layers);
    expect(state).toEqual({ kind: "unconsented", enabledAt: "project" });
    expect(describeCompactionConsent(state).warn).toBe(true);
    // The env route is closed even here; the plugin's own option is what the
    // warning is for.
    const s = await runSession(m, m.projectA, { shellKey: DUMMY_KEY });
    expect(s.env.get("TYPESAFE_API_KEY")).toBeUndefined();
  });

  test("enabled without consent, with a key in settings: no compaction is requested", async () => {
    await writeProject(m.projectA, on(true));
    const sent = await requestsDuring(async () => {
      const s = await runSession(m, m.projectA, { shellKey: DUMMY_KEY, turns: 2 });
      expect((await s.$.settings.read()).env).toEqual({ TYPESAFE_API_KEY: DUMMY_KEY });
      expect(s.outcomes).toEqual([]);
      expect(s.logs.some((l) => l.includes("compaction not requested"))).toBe(true);
    });
    expect(sent).toHaveLength(0);
  });

  describe("a change while the key is synced takes the key out and sends nothing", () => {
    // `change` runs between the first consent check and the request.
    const sessionWith = async (duringSync: () => Promise<string>) => {
      await writeProject(m.projectA, both(true, "1"));
      let s: Awaited<ReturnType<typeof runSession>> | undefined;
      const sent = await requestsDuring(async () => {
        s = await runSession(m, m.projectA, { duringSync });
      });
      expect(sent).toHaveLength(0);
      expect(s?.env.get("TYPESAFE_API_KEY")).toBeUndefined();
      return s?.outcomes;
    };

    test("consent withdrawn, plugin still on: not requested", async () => {
      const change = async () => {
        await writeProject(m.projectA, on(true));
        return m.projectA;
      };
      expect(await sessionWith(change)).toEqual([]);
    });

    test("consent and plugin both withdrawn: native compaction goes on", async () => {
      const change = async () => {
        await writeProject(m.projectA, {});
        return m.projectA;
      };
      expect(await sessionWith(change)).toEqual(["native"]);
    });

    test("moved to another project that opted in too: not requested", async () => {
      await writeProject(m.projectB, both(true, "1"));
      await writeProject(m.projectB, {}, "settings.local.json");
      expect(await sessionWith(async () => m.projectB)).toEqual([]);
    });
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
    for (const line of lines) {
      expect(line).not.toContain(DUMMY_KEY);
      expect(line).not.toContain(PLUGIN_OPTION_KEY);
    }
  });

  // Requests that carry Engine's key (settings env, copied in by
  // compaction-trigger). A request with PLUGIN_OPTION_KEY is the upstream
  // plugin using its own stored option, which Engine cannot gate (OSS-412).
  const viaEngine = (sent: Array<{ auth: string | null }>) =>
    sent.filter((r) => r.auth === `Bearer ${DUMMY_KEY}`);

  test("stale global: a user-scope 1 approves no project", async () => {
    const userSettings = join(m.claudeDir, "settings.json");
    await writeFile(userSettings, JSON.stringify({ ...USER_AFTER_SETUP, ...consent("1") }));
    try {
      await writeProject(m.projectA, on(true));
      await writeProject(m.projectB, {});
      const a = await runSession(m, m.projectA, { shellKey: DUMMY_KEY });
      expect(a.env.get("TYPESAFE_API_KEY")).toBeUndefined();
      const state = resolveCompactionConsent(await readConsentLayers(m.claudeDir, m.projectA));
      expect(state).toEqual({ kind: "unconsented", enabledAt: "project" });
      const sent = await requestsDuring(async () => {
        await a.$.session.compact();
        expect((await runSession(m, m.projectB, { shellKey: DUMMY_KEY })).outcomes).toEqual([
          "native",
        ]);
      });
      expect(viaEngine(sent)).toHaveLength(0);
      // The upstream limit, stated rather than hidden: the enabled plugin
      // still sends with its own option key. Status warns on this state.
      expect(sent.map((r) => r.auth)).toEqual([`Bearer ${PLUGIN_OPTION_KEY}`]);
    } finally {
      await writeFile(userSettings, JSON.stringify(USER_AFTER_SETUP), { mode: 0o600 });
    }
  });

  test("stale shell: an inherited CC_TYPESAFE_PROJECT=1 approves no project", async () => {
    await writeProject(m.projectA, on(true));
    const sent = await requestsDuring(async () => {
      const s = await runSession(m, m.projectA, { shellKey: DUMMY_KEY, shellConsent: "1" });
      expect(s.env.get("TYPESAFE_API_KEY")).toBeUndefined();
      expect(s.logs.some((l) => l.includes("withheld"))).toBe(true);
    });
    expect(viaEngine(sent)).toHaveLength(0);
    await writeProject(m.projectA, {});
    const none = await requestsDuring(() =>
      runSession(m, m.projectA, { shellKey: DUMMY_KEY, shellConsent: "1" }),
    );
    expect(none).toHaveLength(0);
  });

  test("switching projects with a stale shell 1: only the approving project gets Engine's key", async () => {
    await writeProject(m.projectA, both(true, "1"));
    await writeProject(m.projectB, on(true));
    await writeProject(m.projectB, {}, "settings.local.json");
    const sent = await requestsDuring(async () => {
      const a = await runSession(m, m.projectA, { shellConsent: "1" });
      expect(a.env.get("TYPESAFE_API_KEY")).toBe(DUMMY_KEY);
      const b = await runSession(m, m.projectB, { shellKey: DUMMY_KEY, shellConsent: "1" });
      expect(b.env.get("TYPESAFE_API_KEY")).toBeUndefined();
    });
    expect(viaEngine(sent)).toHaveLength(1);
  });

  test("a local settings file holding null or another non-object withholds, never reads as missing", async () => {
    await writeProject(m.projectA, both(true, "1"));
    try {
      for (const contents of ["null", "[]", '"1"', "7"]) {
        await writeFile(join(m.projectA, ".claude", "settings.local.json"), contents);
        const layers = await readConsentLayers(m.claudeDir, m.projectA);
        expect(layers.local).toBe(MALFORMED);
        expect(resolveCompactionConsent(layers).kind).toBe("unconsented");
      }
    } finally {
      await writeProject(m.projectA, {}, "settings.local.json");
    }
  });

  test("a local settings file that does not parse withholds the project's approval", async () => {
    await writeProject(m.projectA, both(true, "1"));
    await writeFile(join(m.projectA, ".claude", "settings.local.json"), "{ not json");
    try {
      const layers = await readConsentLayers(m.claudeDir, m.projectA);
      expect(layers.local).toBe(MALFORMED);
      expect(resolveCompactionConsent(layers).kind).toBe("unconsented");
      const sent = await requestsDuring(async () => {
        const s = await runSession(m, m.projectA, { shellKey: DUMMY_KEY });
        expect(s.env.get("TYPESAFE_API_KEY")).toBeUndefined();
      });
      expect(viaEngine(sent)).toHaveLength(0);
    } finally {
      await writeProject(m.projectA, {}, "settings.local.json");
    }
  });

  // Mode 000 and symlinks need POSIX; root reads through mode 000.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a local settings file that is there but cannot be read withholds the project's approval",
    async () => {
      const local = join(m.projectA, ".claude", "settings.local.json");
      await writeProject(m.projectA, both(true, "1"));
      const stateNow = async () =>
        resolveCompactionConsent(await readConsentLayers(m.claudeDir, m.projectA)).kind;
      await rm(local, { force: true });
      expect(await stateNow()).toBe("consented");
      await writeFile(local, "{}");
      await chmod(local, 0o000);
      expect(await stateNow()).toBe("unconsented");
      await rm(local, { force: true });
      await symlink(join(m.home, "gone.json"), local);
      expect(await stateNow()).toBe("unconsented");
      await rm(local, { force: true });
    },
  );

  test.skipIf(process.platform === "win32")(
    "a .claude folder that is a dead link reads as malformed, not missing",
    async () => {
      const folder = join(m.projectA, ".claude");
      await rm(folder, { recursive: true });
      expect(await readConsentLayers(m.claudeDir, m.projectA)).toMatchObject({
        local: null,
        project: null,
      });
      await symlink(join(m.home, "gone"), folder);
      try {
        expect(await readConsentLayers(m.claudeDir, m.projectA)).toMatchObject({
          local: MALFORMED,
          project: MALFORMED,
        });
      } finally {
        await rm(folder);
        await mkdir(folder);
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a named pipe in place of the local file is malformed, and nothing waits on it",
    async () => {
      const local = join(m.projectA, ".claude", "settings.local.json");
      await writeProject(m.projectA, both(true, "1"));
      await rm(local, { force: true });
      expect(Bun.spawnSync(["mkfifo", local]).exitCode).toBe(0);
      try {
        const layers = await Promise.race([
          readConsentLayers(m.claudeDir, m.projectA),
          Bun.sleep(1000).then(() => "still waiting on the pipe" as const),
        ]);
        expect(layers).toMatchObject({ local: MALFORMED });
      } finally {
        // Opening both ends lets a read that did wait finish.
        await (await open(local, "r+")).close();
        await rm(local);
      }
    },
  );
});

describe("setup --status (doctor) reports the project's compaction state", () => {
  let m: Machine;
  beforeAll(async () => {
    m = await makeMachine();
  });
  afterAll(() => cleanup(m.home));

  const status = (project: string) =>
    gatherStatus(m.home, installPaths(m.claudeDir, m.home), "0.0.0", project);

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
