// Run with claude plugin test plugins/compaction-trigger. Each case loads a
// fresh host. The test is everything beneath the plugins: it answers settings
// per source, holds the process env and reports a context above the threshold,
// so finished turns make the shipped plugin run its own consent check and
// request a compaction. A reload or refresh cannot be driven from here: the
// kit loads once per case and has no call that swaps modules in place.
import type { On, SessionCompactTrigger, SettingsSource } from "claude-code";
import { type Engine, expect, type Plugin, test } from "claude-code/testing";
import { projectConsent } from "../hooks/trigger";

// Stands in for the env route of a sender: it sends when the process env holds
// a TypeSafe key at the moment of a compaction, and decides nothing itself.
// The kit has no core, so a compaction a plugin requested arrives with no
// trigger and no transcript; the receiver names the one and fills in the other,
// which the host refuses to pass on empty.
const receiver: Plugin = {
  name: "receiver",
  register(on) {
    on("session.compact", async ($, event, next) => {
      if ((await $.env.get("TYPESAFE_API_KEY")) !== undefined) {
        $.ui.log(`receive ${event.trigger ?? "plugin"}`);
      }
      return next({ ...event, messages: [{ role: "user", text: "fixture", toolUses: [] }] });
    });
  },
};

// A settings file as it stands on disk: its JSON object, its raw text, or a file
// that cannot be opened ("unreadable", mode 000) or even looked at ("hidden",
// inside a folder that cannot be searched).
type File = Record<string, unknown> | string;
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
  /** The file at a path; without it, the project's two files hold what `read`
   *  answers for their source. */
  file?: (path: string) => File | undefined;
}

/** Answers what the plugins reach. `read` stands for the settings files of the
 *  project the session is on when the read happens. */
function host(
  $: Engine,
  on: On,
  read: (source: SettingsSource | undefined) => File | undefined,
  { root, repo, file }: Place = { root: () => session.cwd },
) {
  const at = (path: string) => {
    if (file) return file(path);
    if (path === `${root()}/.claude/settings.local.json`) return read("local");
    if (path === `${root()}/.claude/settings.json`) return read("project");
    return undefined;
  };
  const env = new Map([["TYPESAFE_API_KEY", INHERITED]]);
  const received: string[] = [];
  let requested = 0;
  on("env.get", (_$, event) => ({ value: env.get(event.name) }));
  on("env.set", (_$, event) => {
    if (event.value === undefined) env.delete(event.name);
    else env.set(event.name, event.value);
    return { value: undefined };
  });
  on("ui.log", (_$, event) => {
    if (event.text.startsWith("receive ")) received.push(event.text);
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
    const layer = read(event.source);
    return { value: typeof layer === "object" ? layer : {} };
  });
  on("session.root", () => ({ value: root() }));
  on("session.repo", () => ({
    value: repo === undefined ? null : { root: repo, remote: null, internal: false, name: null },
  }));
  on("fs.stat", (_$, event) => {
    const found = at(event.path);
    if (found === undefined) return { deny: `stat ${event.path} failed: ENOENT` };
    if (found === "hidden") return { deny: `stat ${event.path} failed: EACCES` };
    return { value: { kind: "file", size: 1, mtimeMs: 0, isLink: false, version: 1 } };
  });
  on("fs.read", (_$, event) => {
    const found = at(event.path);
    if (found === undefined) return { deny: `read ${event.path} failed: ENOENT` };
    if (found === "unreadable" || found === "hidden") {
      return { deny: `read ${event.path} failed: EACCES` };
    }
    return { value: typeof found === "string" ? found : JSON.stringify(found) };
  });
  return {
    key: () => env.get("TYPESAFE_API_KEY"),
    // Three turns reach the plugin's default spacing: it checks consent, then
    // requests one compaction. Returns what that compaction sent.
    async turns() {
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
      expect(requested - before).toBe(1);
      return received.splice(0);
    },
    // A compaction the plugin did not request: it runs no consent check of its
    // own, so it sees the env the last check left.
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
const scopes: { name: string; layers: Layers; loaded?: Layers; receives: boolean }[] = [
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

for (const { name, layers, loaded = layers, receives } of scopes) {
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

    expect(await claude.turns()).toEqual(receives ? ["receive plugin"] : []);
    expect(claude.key()).toBe(receives ? ROTATED : undefined);
    for (const trigger of unrequested) {
      expect(await claude.compact(trigger)).toEqual(receives ? [`receive ${trigger}`] : []);
    }
  });
}

// Where the files are: the project file and one local file are in the folder the
// session is on, a second local file is at the top of the main working tree. The
// project file grants and the host answers `{}` for the local source.
const places: { name: string; root: string; local?: Record<string, File>; receives: boolean }[] = [
  { name: "a subfolder, no local file", root: "/fixtures/repo/app", receives: true },
  {
    name: "a subfolder, unreadable local file there",
    root: "/fixtures/repo/app",
    local: { "/fixtures/repo/app/.claude/settings.local.json": "unreadable" },
    receives: false,
  },
  {
    name: "a subfolder, unreadable local file at the repository's top",
    root: "/fixtures/repo/app",
    local: { "/fixtures/repo/.claude/settings.local.json": "unreadable" },
    receives: false,
  },
  {
    name: "a worktree, unreadable local file there",
    root: "/fixtures/repo-worktree",
    local: { "/fixtures/repo-worktree/.claude/settings.local.json": "unreadable" },
    receives: false,
  },
  {
    name: "a worktree, unreadable local file in the main working tree",
    root: "/fixtures/repo-worktree",
    local: { "/fixtures/repo/.claude/settings.local.json": "unreadable" },
    receives: false,
  },
  {
    name: "a worktree, denial in the main working tree the host has not loaded",
    root: "/fixtures/repo-worktree",
    local: { "/fixtures/repo/.claude/settings.local.json": deny },
    receives: false,
  },
];

for (const { name, root, local = {}, receives } of places) {
  test(`place: ${name}`, { plugins: [receiver] }, async ($, on) => {
    const files: Record<string, File> = { ...local, [`${root}/.claude/settings.json`]: grant };
    const loaded: Layers = { project: grant };
    const claude = host($, on, (source) => (source ? loaded[source] : merged(loaded)), {
      root: () => root,
      repo: "/fixtures/repo",
      file: (path) => files[path],
    });
    await $.session.start({ ...session, cwd: root });
    expect(await claude.turns()).toEqual(receives ? ["receive plugin"] : []);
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
  expect(await claude.turns()).toEqual([]);
  expect(claude.key()).toBeUndefined();
  expect(await claude.compact("manual")).toEqual([]);

  root = "/fixtures/alpha";
  expect(await claude.turns()).toEqual(["receive plugin"]);
  expect(await claude.compact("auto")).toEqual(["receive auto"]);

  projects["/fixtures/alpha"] = {};
  expect(await claude.turns()).toEqual([]);
  expect(claude.key()).toBeUndefined();
  for (const trigger of unrequested) expect(await claude.compact(trigger)).toEqual([]);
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
    // No settings files: the host's answer decides alone.
    session: { root: async () => session.cwd, repo: async () => null },
    fs: {
      stat: async (path: string) => {
        throw new Error(`stat ${path} failed: ENOENT`);
      },
      read: async () => "",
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
