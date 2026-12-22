// Run with claude plugin test plugins/compaction-trigger. Each case loads a
// fresh host. The test is everything beneath the plugins: it answers settings
// per source, holds the process env and reports a context above the threshold,
// so finished turns make the shipped plugin run its own consent check and
// request a compaction. A reload or refresh cannot be driven from here: the
// kit loads once per case and has no call that swaps modules in place.
import type { On, SessionCompactTrigger, SettingsSource } from "claude-code";
import { type Engine, expect, type Plugin, test } from "claude-code/testing";
import { projectConsent } from "../hooks/trigger";

const SENDER = "fast-jev-compaction@fast-jev-compaction";

// Stands in for fast-jev-compaction. Where the merged settings enable it, it
// sends each compaction with the TypeSafe key in the process env or, without
// one, the key in those settings; it decides nothing itself.
// The kit has no core, so a compaction a plugin requested arrives with no
// trigger and no transcript; the receiver names the one and fills in the other,
// which the host refuses to pass on empty.
const receiver: Plugin = {
  name: "receiver",
  register(on) {
    on("session.compact", async ($, event, next) => {
      const settings = (await $.settings.read()) as {
        env?: Record<string, unknown>;
        enabledPlugins?: Record<string, unknown>;
      };
      // Spelled out: the kit loads this function without the module around it.
      if (settings.enabledPlugins?.["fast-jev-compaction@fast-jev-compaction"]) {
        const trigger = event.trigger ?? "plugin";
        if ((await $.env.get("TYPESAFE_API_KEY")) !== undefined) $.ui.log(`receive ${trigger}`);
        else if (settings.env?.TYPESAFE_API_KEY) $.ui.log(`receive ${trigger} with the settings key`);
      }
      return next({ ...event, messages: [{ role: "user", text: "fixture", toolUses: [] }] });
    });
  },
};

// A settings file as it stands on disk: its JSON object, its raw text, or one of
// the names below. A .claude folder can be a "dead link" too.
//   "unreadable"  cannot be opened (mode 000)
//   "hidden"      cannot be looked at, in a folder that cannot be searched
//   "dead link"   a symbolic link to nothing, which the host's stat calls `other`
//   "folder"      a directory where the file should be
//   "pipe"        a named pipe; a read answers here, and hangs on a real one
type File = Record<string, unknown> | string;
const KINDS: Record<string, "dir" | "other"> = { "dead link": "other", folder: "dir", pipe: "other" };
type Layers = Partial<Record<SettingsSource, File>>;

const grant = { env: { CC_TYPESAFE_PROJECT: "1" } };
const deny = { env: { CC_TYPESAFE_PROJECT: "0" } };

// The key the process inherited, and the one the settings hold now.
const INHERITED = "inherited-fixture-key";
const ROTATED = "rotated-fixture-key";

// The merged read is what a shell or user-scope value reaches. It carries the
// settings key, and must never count as an approval.
function merged(layers: Layers): File {
  const env: Record<string, unknown> = { TYPESAFE_API_KEY: ROTATED };
  for (const layer of [layers.user, layers.project, layers.local]) {
    if (typeof layer === "object" && typeof layer.env === "object") {
      Object.assign(env, layer.env);
    }
  }
  return { env };
}

interface Place {
  /** The folder the session is on. */
  root: () => string;
  /** The main working tree of the repository around it, when there is one. */
  repo?: string;
  /** The folder the project's settings are read from, when it is another one. */
  configRoot?: string;
  /** The file at a path; without it, the project's two files hold what `read`
   *  answers for their source. */
  file?: (path: string) => File | undefined;
  /** `enabledPlugins` in the merged settings; the sender is on without it. */
  enabledPlugins?: unknown;
  /** The merged settings cannot be read. */
  mergedFails?: boolean;
  /** The plugins the session has loaded; "unlisted" when the host cannot say. */
  loadedPlugins?: { name: string; scope: string; state: string }[] | "unlisted";
  /** Writes to the process env are answered with a refusal. */
  envHeld?: boolean;
}

/** Answers what the plugins reach. `read` stands for the settings files of the
 *  project the session is on when the read happens. */
function host(
  $: Engine,
  on: On,
  read: (source: SettingsSource | undefined) => File | undefined,
  {
    root,
    repo,
    configRoot,
    file,
    enabledPlugins = { [SENDER]: true },
    mergedFails = false,
    loadedPlugins = [],
    envHeld = false,
  }: Place = { root: () => session.cwd },
) {
  const at = (path: string) => {
    if (file) return file(path);
    if (path === `${root()}/.claude/settings.local.json`) return read("local");
    if (path === `${root()}/.claude/settings.json`) return read("project");
    return undefined;
  };
  const env = new Map([["TYPESAFE_API_KEY", INHERITED]]);
  const received: string[] = [];
  const said: string[] = [];
  let requested = 0;
  on("env.get", (_$, event) => ({ value: env.get(event.name) }));
  on("env.set", (_$, event) => {
    if (envHeld) return { value: { deny: "held" } as never };
    if (event.value === undefined) env.delete(event.name);
    else env.set(event.name, event.value);
    return { value: undefined };
  });
  on("ui.log", (_$, event) => {
    if (event.text.startsWith("receive ")) received.push(event.text);
    else said.push(event.text);
    return { value: undefined };
  });
  on("session.start", (_$, event) => ({ cwd: event.cwd }));
  on("session.usage", () => ({
    value: { context: { tokens: 200_000, window: 1_000_000 }, rateLimits: [] },
  }));
  on("turn.complete", (_$, event) => ({ text: event.answer }));
  on("session.compact", (_$, event) => {
    // Every compaction the test dispatches names its trigger; the plugin's
    // request is the one without.
    if (event.trigger === undefined) requested++;
    return { skip: "offline" };
  });
  // Claude Code reports no error for a source it could not load: a file that is
  // unreadable or is not a JSON object answers `{}`, as a missing one does.
  on("settings.read", (_$, event) => {
    if (!event.source && mergedFails) return { deny: "settings unavailable" };
    const layer = read(event.source);
    const value = typeof layer === "object" ? layer : {};
    return { value: event.source ? value : { ...value, enabledPlugins } };
  });
  // The repo's claude-code types predate $.state.
  on("state.get" as "session.root", () => ({
    value: (loadedPlugins === "unlisted"
      ? { value: undefined, version: 0 }
      : { value: loadedPlugins, version: 1 }) as never,
  }));
  // The repo's claude-code types predate session.info.
  on("session.info" as "session.root", () => ({ value: (configRoot ? { configRoot } : {}) as never }));
  on("session.root", () => ({ value: root() }));
  on("session.repo", () => ({
    value: repo === undefined ? null : { root: repo, remote: null, internal: false, name: null },
  }));
  on("fs.stat", (_$, event) => {
    const found = at(event.path);
    const isFolder = event.path.endsWith("/.claude");
    const holdsFile = ["settings.json", "settings.local.json"].some(
      (name) => at(`${event.path}/${name}`) !== undefined,
    );
    if (found === undefined && !(isFolder && holdsFile)) {
      return { deny: `stat ${event.path} failed: ENOENT` };
    }
    if (found === "hidden") return { deny: `stat ${event.path} failed: EACCES` };
    const kind = typeof found === "string" ? (KINDS[found] ?? "file") : isFolder ? "dir" : "file";
    return { value: { kind, size: 1, mtimeMs: 0, isLink: found === "dead link", version: 1 } };
  });
  on("fs.read", (_$, event) => {
    const found = at(event.path);
    if (found === undefined) return { deny: `read ${event.path} failed: ENOENT` };
    if (found === "unreadable" || found === "hidden") {
      return { deny: `read ${event.path} failed: EACCES` };
    }
    if (found === "dead link") return { deny: `read ${event.path} failed: ENOENT` };
    if (found === "folder") return { deny: `read ${event.path} failed: EISDIR` };
    if (found === "pipe") return { value: "{}" };
    return { value: typeof found === "string" ? found : JSON.stringify(found) };
  });
  return {
    key: () => env.get("TYPESAFE_API_KEY"),
    said: () => said.join("\n"),
    // Three turns reach the plugin's default spacing: it checks consent, then
    // requests one compaction, or none when that would send without consent.
    // Returns what was sent.
    async turns({ requests }: { requests: 0 | 1 } = { requests: 1 }) {
      const before = requested;
      for (let turn = 0; turn < 3; turn++) {
        await $.turn.complete({
          answer: "",
          durationMs: 0,
          isAborted: false,
          turnId: `turn-${turn}`,
          reason: "answer",
        });
      }
      expect(requested - before).toBe(requests);
      return received.splice(0);
    },
    // A compaction the plugin did not request: it runs no consent check of its
    // own, so the sender finds the env the last check left and the settings key.
    async compact(trigger: SessionCompactTrigger) {
      const result = await $.session.compact({ trigger, messages: [] });
      // Only the innermost hook answers "offline", so the dispatch got past the
      // receiver and an empty list means it did not send.
      expect(result.skip).toBe("offline");
      return received.splice(0);
    },
  };
}

const session = { cwd: "/fixtures/alpha", surface: null, isInteractive: false };
const unrequested = ["manual", "auto", "precompute"] as const;

// Scope coverage: which settings files hold the grant or the denial, and what
// the receiver sees. A file with no entry has no file. `loaded` is what the host
// still answers for a source whose file has changed since it was loaded.
const scopes: { name: string; layers: Layers; loaded?: Layers; receives: boolean; says?: string }[] = [
  { name: "project grant alone", layers: { project: grant }, receives: true },
  { name: "local grant alone", layers: { local: grant }, receives: true },
  { name: "no consent anywhere", layers: {}, receives: false },
  {
    name: "project grant with a local denial",
    layers: { project: grant, local: deny },
    receives: false,
  },
  {
    name: "local grant over a project denial",
    layers: { project: deny, local: grant },
    receives: true,
  },
  { name: "user grant only", layers: { user: grant }, receives: false },
  {
    name: "user grant with a project denial",
    layers: { user: grant, project: deny },
    receives: false,
  },
  {
    name: "project grant with an unreadable local file",
    layers: { project: grant, local: "unreadable" },
    receives: false,
    says: ".claude/settings.local.json is there but cannot be read as settings",
  },
  {
    name: "unreadable project file, nothing local",
    layers: { project: "unreadable" },
    receives: false,
  },
  {
    name: "local denial with an unreadable project file",
    layers: { local: deny, project: "unreadable" },
    receives: false,
  },
  {
    name: "project grant with broken JSON in the local file",
    layers: { project: grant, local: '{ "env": { "CC_TYPESAFE_PROJECT": "0" ' },
    receives: false,
  },
  {
    name: "project grant with a JSON array in the local file",
    layers: { project: grant, local: "[]" },
    receives: false,
  },
  {
    name: "project grant with a local file in a folder that cannot be searched",
    layers: { project: grant, local: "hidden" },
    receives: false,
  },
  {
    name: "local grant with an unreadable project file",
    layers: { project: "unreadable", local: grant },
    receives: true,
  },
  {
    name: "local file denies, the host still answers its grant",
    layers: { local: deny },
    loaded: { local: grant },
    receives: false,
  },
  {
    name: "local file denies, the host has not loaded it and the project grants",
    layers: { project: grant, local: deny },
    loaded: { project: grant },
    receives: false,
  },
  {
    name: "project file denies, the host still answers its grant",
    layers: { project: deny },
    loaded: { project: grant },
    receives: false,
  },
  {
    name: "files grant, the host has loaded neither",
    layers: { project: grant, local: grant },
    loaded: {},
    receives: false,
  },
  {
    name: "project file removed, the host still answers its grant",
    layers: {},
    loaded: { project: grant },
    receives: false,
    says: "CC_TYPESAFE_PROJECT=1 is loaded from .claude/settings.json, but that file does not set it",
  },
  {
    name: "project value removed, the host still answers its grant",
    layers: { project: { env: {} } },
    loaded: { project: grant },
    receives: false,
    says: "CC_TYPESAFE_PROJECT=1 is loaded from .claude/settings.json, but that file does not set it",
  },
  {
    name: "local file removed, the host still answers its grant",
    layers: {},
    loaded: { local: grant },
    receives: false,
    says: "CC_TYPESAFE_PROJECT=1 is loaded from .claude/settings.local.json, but that file does not set it",
  },
  {
    name: "local value removed, the host still answers its grant",
    layers: { local: { env: {} } },
    loaded: { local: grant },
    receives: false,
    says: "CC_TYPESAFE_PROJECT=1 is loaded from .claude/settings.local.json, but that file does not set it",
  },
  {
    name: "project grant with a named pipe as the local file",
    layers: { project: grant, local: "pipe" },
    receives: false,
    says: ".claude/settings.local.json is there but cannot be read as settings",
  },
  {
    name: "project grant with a dead link as the local file",
    layers: { project: grant, local: "dead link" },
    receives: false,
    says: ".claude/settings.local.json is there but cannot be read as settings",
  },
  {
    name: "project grant with a folder as the local file",
    layers: { project: grant, local: "folder" },
    receives: false,
    says: ".claude/settings.local.json is there but cannot be read as settings",
  },
  {
    name: "a value other than the string 1",
    layers: { project: { env: { CC_TYPESAFE_PROJECT: true } } },
    receives: false,
  },
  {
    name: "malformed env block",
    layers: { project: { env: "1" } },
    receives: false,
  },
];

// What an unrequested compaction sends with the sender on. Without consent it
// still sends, with the key in the settings: compaction-trigger cannot stop it.
const uncovered = (trigger: string, consented: boolean) => [
  consented ? `receive ${trigger}` : `receive ${trigger} with the settings key`,
];

for (const { name, layers, loaded = layers, receives, says } of scopes) {
  test(`scope: ${name}`, { plugins: [receiver] }, async ($, on) => {
    const paths: Record<string, File | undefined> = {
      "/fixtures/alpha/.claude/settings.local.json": layers.local,
      "/fixtures/alpha/.claude/settings.json": layers.project,
    };
    const claude = host($, on, (source) => (source ? loaded[source] : merged(loaded)), {
      root: () => session.cwd,
      file: (path) => paths[path],
    });
    await $.session.start(session);

    expect(await claude.turns({ requests: receives ? 1 : 0 })).toEqual(
      receives ? ["receive plugin"] : [],
    );
    expect(claude.key()).toBe(receives ? ROTATED : undefined);
    if (says) expect(claude.said()).toContain(says);
    for (const trigger of unrequested) {
      expect(await claude.compact(trigger)).toEqual(uncovered(trigger, receives));
    }
  });

  test(`scope, sender off: ${name}`, { plugins: [receiver] }, async ($, on) => {
    const paths: Record<string, File | undefined> = {
      "/fixtures/alpha/.claude/settings.local.json": layers.local,
      "/fixtures/alpha/.claude/settings.json": layers.project,
    };
    const claude = host($, on, (source) => (source ? loaded[source] : merged(loaded)), {
      root: () => session.cwd,
      file: (path) => paths[path],
      enabledPlugins: { [SENDER]: false },
    });
    await $.session.start(session);

    // Native compaction goes on, and the key still leaves the env.
    expect(await claude.turns({ requests: 1 })).toEqual([]);
    expect(claude.key()).toBe(receives ? ROTATED : undefined);
    for (const trigger of unrequested) expect(await claude.compact(trigger)).toEqual([]);
  });
}

// Whether an unconsented project's compaction may be requested depends on
// whether something would send it. Anything but a clear no holds it back.
const senders: { name: string; place: Partial<Place>; requests: 0 | 1; says?: string }[] = [
  {
    name: "enabled",
    place: {},
    requests: 0,
    says: "compaction not requested; fast-jev-compaction is on and would send the conversation, and this project has not set CC_TYPESAFE_PROJECT=1",
  },
  { name: "enabled by a version list", place: { enabledPlugins: { [SENDER]: ["1.0.0"] } }, requests: 0 },
  {
    name: "enabled from another marketplace",
    place: { enabledPlugins: { [SENDER]: false, "fast-jev-compaction@a-fork": true } },
    requests: 0,
  },
  {
    name: "off in settings, in a session whose plugins the host cannot list",
    place: { enabledPlugins: { [SENDER]: false }, loadedPlugins: "unlisted" },
    requests: 0,
    says: "could not tell whether fast-jev-compaction is on",
  },
  { name: "no entry", place: { enabledPlugins: {} }, requests: 1 },
  {
    name: "malformed plugin entries",
    place: { enabledPlugins: "yes" },
    requests: 0,
    says: "compaction not requested; could not tell whether fast-jev-compaction is on, and this project has not set CC_TYPESAFE_PROJECT=1",
  },
  {
    name: "settings that cannot be read",
    place: { mergedFails: true },
    requests: 0,
    says: "compaction not requested",
  },
  {
    name: "turned off in settings, still loaded in the session",
    place: {
      enabledPlugins: { [SENDER]: false },
      loadedPlugins: [{ name: "fast-jev-compaction", scope: "project", state: "enabled" }],
    },
    requests: 0,
  },
  {
    name: "off in settings and in the session",
    place: {
      enabledPlugins: { [SENDER]: false },
      loadedPlugins: [
        { name: "fast-jev-compaction", scope: "user", state: "disabled" },
        { name: "compaction-trigger", scope: "user", state: "enabled" },
      ],
    },
    requests: 1,
  },
  {
    name: "off, but the key cannot be taken out of the env",
    place: { enabledPlugins: { [SENDER]: false }, envHeld: true },
    requests: 0,
    says: "compaction not requested; TYPESAFE_API_KEY could not be taken out of the session",
  },
];

for (const { name, place, requests, says } of senders) {
  test(`no consent, sender ${name}`, { plugins: [receiver] }, async ($, on) => {
    const claude = host($, on, (source) => (source ? {} : merged({})), {
      root: () => session.cwd,
      ...place,
    });
    await $.session.start(session);
    expect(await claude.turns({ requests })).toEqual([]);
    expect(claude.key()).toBe(place.envHeld ? INHERITED : undefined);
    if (says) expect(claude.said()).toContain(says);
    expect(claude.said()).not.toContain(ROTATED);
    expect(claude.said()).not.toContain(INHERITED);
  });
}

// Where the files are: the project file and one local file are in the folder the
// session is on, a second local file is at the top of the main working tree. The
// host answers a project grant and `{}` for the local source. Unless `files`
// names a project file, the one in the session's folder grants.
interface PlaceCase {
  name: string;
  root: string;
  configRoot?: string;
  files?: Record<string, File>;
  receives: boolean;
}
const places: PlaceCase[] = [
  { name: "a subfolder, no local file", root: "/fixtures/repo/app", receives: true },
  {
    name: "a subfolder, unreadable local file there",
    root: "/fixtures/repo/app",
    files: { "/fixtures/repo/app/.claude/settings.local.json": "unreadable" },
    receives: false,
  },
  {
    name: "a subfolder, unreadable local file at the repository's top",
    root: "/fixtures/repo/app",
    files: { "/fixtures/repo/.claude/settings.local.json": "unreadable" },
    receives: false,
  },
  {
    name: "a worktree, unreadable local file there",
    root: "/fixtures/repo-worktree",
    files: { "/fixtures/repo-worktree/.claude/settings.local.json": "unreadable" },
    receives: false,
  },
  {
    name: "a worktree, unreadable local file in the main working tree",
    root: "/fixtures/repo-worktree",
    files: { "/fixtures/repo/.claude/settings.local.json": "unreadable" },
    receives: false,
  },
  {
    name: "a worktree, denial in the main working tree the host has not loaded",
    root: "/fixtures/repo-worktree",
    files: { "/fixtures/repo/.claude/settings.local.json": deny },
    receives: false,
  },
  {
    name: "a worktree, the main working tree's .claude folder is a dead link",
    root: "/fixtures/repo-worktree",
    files: { "/fixtures/repo/.claude": "dead link" },
    receives: false,
  },
  {
    name: "settings read from another folder, which grants",
    root: "/fixtures/moved",
    configRoot: "/fixtures/repo",
    files: { "/fixtures/repo/.claude/settings.json": grant },
    receives: true,
  },
  {
    name: "settings read from another folder, whose grant is removed",
    root: "/fixtures/moved",
    configRoot: "/fixtures/repo",
    files: { "/fixtures/moved/.claude/settings.json": grant },
    receives: false,
  },
  {
    name: "settings read from another folder, unreadable local file there",
    root: "/fixtures/moved",
    configRoot: "/fixtures/other",
    files: {
      "/fixtures/other/.claude/settings.json": grant,
      "/fixtures/other/.claude/settings.local.json": "unreadable",
    },
    receives: false,
  },
  {
    name: "settings read from another folder, the session's own folder denies",
    root: "/fixtures/moved",
    configRoot: "/fixtures/repo",
    files: {
      "/fixtures/repo/.claude/settings.json": grant,
      "/fixtures/moved/.claude/settings.local.json": deny,
    },
    receives: false,
  },
];

for (const { name, root, configRoot, files = {}, receives } of places) {
  test(`place: ${name}`, { plugins: [receiver] }, async ($, on) => {
    const own = `${root}/.claude/settings.json`;
    const onDisk = configRoot ? files : { ...files, [own]: grant };
    const loaded: Layers = { project: grant };
    const claude = host($, on, (source) => (source ? loaded[source] : merged(loaded)), {
      root: () => root,
      repo: "/fixtures/repo",
      configRoot,
      file: (path) => onDisk[path],
    });
    await $.session.start({ ...session, cwd: root });
    expect(await claude.turns({ requests: receives ? 1 : 0 })).toEqual(
      receives ? ["receive plugin"] : [],
    );
    expect(claude.key()).toBe(receives ? ROTATED : undefined);
  });
}

// Withdrawal and isolation: consent is read at each of the plugin's
// compactions, so a change reaches the next one with no reload, and one
// project's approval never carries into another. The kit has no core to move a
// session, so the test is the host: moving the session changes which project's
// files every later read answers from, and the process env stays.
test("withdrawal reaches the next compaction without a reload", { plugins: [receiver] }, async ($, on) => {
  const projects: Record<string, Layers> = {
    "/fixtures/alpha": { project: grant },
    "/fixtures/beta": {},
  };
  let root = session.cwd;
  const claude = host(
    $,
    on,
    (source) => (source ? projects[root]?.[source] : merged(projects[root] ?? {})),
    { root: () => root },
  );
  await $.session.start(session);

  expect(await claude.turns()).toEqual(["receive plugin"]);
  expect(await claude.compact("manual")).toEqual(["receive manual"]);

  // beta never consented. alpha's key is still in the env when the session
  // moves there, and beta's next compaction must not be sent with it.
  root = "/fixtures/beta";
  expect(claude.key()).toBe(ROTATED);
  expect(await claude.turns({ requests: 0 })).toEqual([]);
  expect(claude.key()).toBeUndefined();
  expect(await claude.compact("manual")).toEqual(uncovered("manual", false));

  root = "/fixtures/alpha";
  expect(await claude.turns()).toEqual(["receive plugin"]);
  expect(await claude.compact("auto")).toEqual(["receive auto"]);

  projects["/fixtures/alpha"] = {};
  expect(await claude.turns({ requests: 0 })).toEqual([]);
  expect(claude.key()).toBeUndefined();
  for (const trigger of unrequested) {
    expect(await claude.compact(trigger)).toEqual(uncovered(trigger, false));
  }
});

// The plugin runs one compaction at a time, so overlapping decisions are driven
// through its exported consent reader. Each trigger only labels one decision.
test("withdrawal mid-batch stops the compactions that read after it", async () => {
  let layer: Record<string, unknown> = grant;
  let park: (release: () => void) => void = () => {};
  const engine = {
    env: { get: async () => undefined, set: async () => {} },
    settings: {
      read: async (args?: { source?: "project" | "local" }) => {
        // Hold the first read of each decision until the test releases it.
        if (args?.source === "local") await new Promise<void>((release) => park(release));
        return args?.source === "project" ? layer : {};
      },
    },
    // The project file holds what the host answers for it; there is no local one.
    session: { root: async () => session.cwd, repo: async () => null, info: async () => ({}) },
    fs: {
      stat: async (path: string) => {
        if (path === `${session.cwd}/.claude`) return { kind: "dir" };
        if (path === `${session.cwd}/.claude/settings.json`) return { kind: "file" };
        throw new Error(`stat ${path} failed: ENOENT`);
      },
      read: async () => JSON.stringify(layer),
    },
  };

  const sent: string[] = [];
  const batch: { done: Promise<void>; release: () => void }[] = [];
  for (const trigger of ["manual", "auto", "plugin", "precompute"] as const) {
    // One at a time, each waiting until its read is held, so every release
    // belongs to a known decision.
    const held = new Promise<() => void>((resolve) => {
      park = resolve;
    });
    const done = projectConsent(engine).then((consent) => {
      if (consent.kind === "granted") sent.push(`receive ${trigger}`);
    });
    // A decision that ends without reading fails here instead of hanging.
    const release = await Promise.race([held, done.then(() => undefined)]);
    if (!release) throw new Error(`the ${trigger} decision never read the local settings`);
    batch.push({ done, release });
  }
  // The first two read the grant. The project then withdraws; the rest read it.
  for (const { release } of batch.slice(0, 2)) release();
  await Promise.all(batch.slice(0, 2).map(({ done }) => done));
  layer = {};
  for (const { release } of batch.slice(2)) release();
  await Promise.all(batch.map(({ done }) => done));
  expect(sent.sort()).toEqual(["receive auto", "receive manual"]);
});

test("repeated session.start, as a reload raises it, keeps one receive per compaction", { plugins: [receiver] }, async ($, on) => {
  const layers: Layers = { project: grant };
  const claude = host($, on, (source) => (source ? layers[source] : merged(layers)));
  for (let load = 0; load < 3; load++) await $.session.start(session);
  expect(await claude.turns()).toEqual(["receive plugin"]);
  expect(await claude.compact("manual")).toEqual(["receive manual"]);
});
