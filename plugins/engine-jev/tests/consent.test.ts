// Run with claude plugin test plugins/engine-jev. Which settings, files, folders
// and plugins let a compaction be sent. The list of ways it could be sent
// wrongly is in ./sending.test.ts.
import { expect, test } from "claude-code/testing";
import {
  ALPHA,
  begin,
  BETA,
  betaFile,
  both,
  consent,
  enable,
  type File,
  HOME,
  ID,
  KEY,
  keyed,
  LEGACY,
  localFile,
  NOTHING,
  ONCE,
  projectFile,
  SHELL_KEY,
  TRIGGERS,
  USER,
  userFile,
  type World,
} from "./host";

// Which files hold what. A layer with no entry has no file. `loaded` is what
// Claude Code still answers for a source whose file differs.
const scopes: {
  name: string;
  layers: { user?: File; project?: File; local?: File };
  loaded?: World["loaded"];
  sends?: true;
}[] = [
  { name: "both in project", layers: { project: both }, sends: true },
  { name: "both in local", layers: { local: both }, sends: true },
  { name: "enabled in project, consent in local", layers: { project: enable(true), local: consent("1") }, sends: true },
  { name: "consent in project, enabled in local", layers: { project: consent("1"), local: enable(true) }, sends: true },
  {
    name: "local yes over a project no, for each",
    layers: { project: { ...consent("0"), ...enable(false) }, local: both },
    sends: true,
  },
  // An install writes this false: it says the plugin is off by default, not no.
  { name: "both in project, the plugin false in user settings", layers: { user: { ...USER, enabledPlugins: { [ID]: false } }, project: both }, sends: true },
  { name: "consent 0 in user settings", layers: { user: { ...USER, ...consent("0") }, project: both } },
  { name: "consent 0 in the user file, not loaded yet", layers: { user: { ...USER, ...consent("0") }, project: both }, loaded: { user: USER } },
  { name: "consent 0 in loaded user settings, gone from the file", layers: { project: both }, loaded: { user: consent("0") } },
  ...(["flag", "policy"] as const).flatMap((source) => [
    { name: `consent 0 in ${source} settings`, layers: { project: both }, loaded: { [source]: consent("0") } },
    { name: `a consent of the wrong type in ${source} settings`, layers: { project: both }, loaded: { [source]: consent(true) } },
    { name: `the plugin false in ${source} settings`, layers: { project: both }, loaded: { [source]: enable(false) } },
    { name: `both only in ${source} settings`, layers: {}, loaded: { [source]: both } },
  ]),
  { name: "no files", layers: {} },
  { name: "empty files", layers: { project: {}, local: {} } },
  { name: "consent without the plugin", layers: { project: consent("1") } },
  { name: "the plugin without consent", layers: { project: enable(true) } },
  {
    name: "another marketplace's copy enabled",
    layers: { project: { ...consent("1"), enabledPlugins: { "engine-jev@fork": true } } },
  },
  { name: "local consent 0 over a shared yes", layers: { project: both, local: consent("0") } },
  { name: "local plugin false over a shared yes", layers: { project: both, local: enable(false) } },
  { name: "both only in user settings", layers: { user: { ...USER, ...both } } },
  { name: "consent only in user settings", layers: { user: { ...USER, ...consent("1") }, project: enable(true) } },
  {
    name: "the plugin only in user settings",
    layers: { user: { ...USER, enabledPlugins: { [LEGACY]: false, [ID]: true } }, project: consent("1") },
  },
  ...[1, true, "true", "yes", "", " 1", "01", null, ["1"]].map((value) => ({
    name: `consent ${JSON.stringify(value)}`,
    layers: { project: { ...both, ...consent(value) } },
  })),
  ...["true", 1, null, ["1.0.0"], {}].map((value) => ({
    name: `plugin ${JSON.stringify(value)}`,
    layers: { project: { ...both, ...enable(value) } },
  })),
  { name: "env is not an object", layers: { project: { ...both, env: "CC_TYPESAFE_PROJECT=1" } } },
  { name: "enabledPlugins is a list", layers: { project: { ...both, enabledPlugins: [ID] } } },
  ...["unreadable", "hidden", "folder", "pipe", "dead link", "", "[]", "null", '{ "env": { "CC_TYPESAFE_PROJECT": "0" '].flatMap(
    (file) => [
      { name: `shared yes with a local file that is ${JSON.stringify(file)}`, layers: { project: both, local: file } },
      { name: `project file that is ${JSON.stringify(file)}`, layers: { project: file }, loaded: { project: both } },
      { name: `user file that is ${JSON.stringify(file)}`, layers: { user: file, project: both } },
    ],
  ),
  { name: "files gone, still loaded", layers: {}, loaded: { project: both } },
  { name: "values gone from the file, still loaded", layers: { project: {} }, loaded: { project: both } },
  { name: "local file gone, still loaded", layers: {}, loaded: { local: both } },
  { name: "file denies, a yes still loaded", layers: { project: consent("0") }, loaded: { project: both } },
  { name: "local denies on disk, not loaded yet", layers: { project: both, local: consent("0") }, loaded: { local: {} } },
  { name: "files grant, nothing loaded yet", layers: { project: both, local: both }, loaded: { project: {}, local: {} } },
];

for (const { name, layers, loaded = {}, sends } of scopes) {
  test(`scope: ${name}`, async ($, on) => {
    const claude = await begin($, on, {
      loaded,
      files: { [userFile]: layers.user ?? USER, [projectFile]: layers.project, [localFile]: layers.local },
    });
    for (const trigger of TRIGGERS) expect(await claude.compact(trigger)).toMatchObject(sends ? ONCE : NOTHING);
    if (!sends) expect(claude.keyReads).toEqual([]);
  });
}

test("a grant or a key in the shell or user settings sends nothing by itself", async ($, on) => {
  const claude = await begin($, on, {
    variables: { HOME, TYPESAFE_API_KEY: SHELL_KEY, CC_TYPESAFE_PROJECT: "1" },
    files: { [userFile]: { ...USER, env: { ...keyed, CC_TYPESAFE_PROJECT: "1" } } },
  });
  for (const trigger of TRIGGERS) expect(await claude.compact(trigger)).toMatchObject(NOTHING);
  expect(claude.keyReads).toEqual([]);
});

test("key: only the one in user settings is used", async ($, on) => {
  const claude = await begin($, on);
  expect(await claude.compact()).toMatchObject(ONCE);
  expect(claude.requests[0]?.init.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
  expect(claude.keyReads).toEqual(["user settings"]);
});

// The env can hold a key another project's settings put there: Claude Code
// writes settings into it, and a move to another folder leaves them.
for (const env of [undefined, {}, { TYPESAFE_API_KEY: "" }, { TYPESAFE_API_KEY: 7 }, { typesafe_api_key: KEY }]) {
  test(`key: one in the shell is never used, with ${JSON.stringify(env) ?? "no env"} in user settings`, async ($, on) => {
    const claude = await begin($, on);
    claude.world.files[userFile] = { ...USER, env };
    expect(claude.world.variables.TYPESAFE_API_KEY).toBe(SHELL_KEY);
    expect(await claude.compact()).toMatchObject(NOTHING);
    expect(claude.keyReads).toEqual(["user settings"]);
  });
}

for (const name of ["typesafe_api_key", "Typesafe_Api_Key"]) {
  test(`key: ${name} in project settings sends nothing, because Windows ignores case`, async ($, on) => {
    const own = { ...both, env: { CC_TYPESAFE_PROJECT: "1", [name]: "project-fixture-key" } };
    const claude = await begin($, on, { files: { [userFile]: USER, [projectFile]: own } });
    expect(await claude.compact()).toMatchObject(NOTHING);
    claude.world.files = { [userFile]: USER, [projectFile]: both, [localFile]: { env: { [name]: "" } } };
    expect(await claude.compact()).toMatchObject(NOTHING);
  });
}

// A key a repository commits would choose whose TypeSafe account gets the
// conversation. An empty or malformed one still shows the project meddling.
for (const value of ["project-fixture-key", "", null, 7]) {
  const own = { ...both, env: { CC_TYPESAFE_PROJECT: "1", TYPESAFE_API_KEY: value } };
  const places: { at: string; world: Partial<World> }[] = [
    { at: "the project file", world: { files: { [userFile]: USER, [projectFile]: own } } },
    { at: "the local file", world: { files: { [userFile]: USER, [projectFile]: both, [localFile]: own } } },
    { at: "loaded project settings", world: { loaded: { project: own } } },
    { at: "loaded local settings", world: { loaded: { local: { env: { TYPESAFE_API_KEY: value } } } } },
    {
      at: "the project file, not loaded yet",
      world: { files: { [userFile]: USER, [projectFile]: own }, loaded: { project: both } },
    },
  ];
  for (const { at, world } of places) {
    test(`key: ${JSON.stringify(value)} in ${at} sends nothing`, async ($, on) => {
      const claude = await begin($, on, world);
      for (const trigger of TRIGGERS) expect(await claude.compact(trigger)).toMatchObject(NOTHING);
      expect(claude.keyReads).toEqual([]);
    });
  }
}

test("key: one in the main tree's local settings sends nothing from a worktree", async ($, on) => {
  const claude = await begin($, on, { repo: "/fixtures/repo" });
  claude.world.files["/fixtures/repo/.claude/settings.local.json"] = { env: keyed };
  expect(await claude.compact()).toMatchObject(NOTHING);
});

const UNKNOWN = [undefined, null, "", "none", {}, 0, false];
for (const dataRules of [["hipaa"], ["zdr"], ["a-rule-from-next-year"], ["hipaa", "zdr"], [""], ...UNKNOWN]) {
  test(`data rules: ${JSON.stringify(dataRules) ?? "a missing field"} sends nothing`, async ($, on) => {
    const claude = await begin($, on, { dataRules });
    for (const trigger of TRIGGERS) expect(await claude.compact(trigger)).toMatchObject(NOTHING);
    expect(claude.keyReads).toEqual([]);
    claude.world.dataRules = [];
    expect(await claude.compact()).toMatchObject(ONCE);
  });
}

// Every host call the check makes. The conversation began well, so only the
// failing call stands between it and a send.
for (const event of [
  ...["user", "project", "local", "flag", "policy"].map((source) => `settings.read ${source}`),
  ...["session.root", "session.repo", "session.info", "env.get", "fs.stat", "state.get", "state.get engine"],
]) {
  test(`a host that cannot answer ${event} sends nothing`, async ($, on) => {
    const claude = await begin($, on);
    claude.world.broken.add(event);
    expect(await claude.compact()).toMatchObject(NOTHING);
    expect(claude.keyReads).toEqual([]);
    claude.world.broken.clear();
    expect(await claude.compact()).toMatchObject(ONCE);
  });
}

/** Runs one compaction for every host call it makes, changing something just
 *  before that call is answered. Ends once a compaction outlives the change. */
async function sweep(claude: Awaited<ReturnType<typeof begin>>, reset: () => void, change: () => void) {
  const results: { sent: number; native: boolean }[] = [];
  for (let at = 1; ; at++) {
    reset();
    let calls = 0;
    claude.world.onCall = () => {
      if (++calls === at) change();
    };
    const { sent, native } = await claude.compact();
    claude.world.onCall = undefined;
    if (calls < at) return results;
    results.push({ sent, native });
  }
}

const swaps: { name: string; from: World["files"]; to: World["files"] }[] = [
  {
    name: "enabled without consent becomes consent without the plugin",
    from: { [projectFile]: enable(true) },
    to: { [projectFile]: { ...consent("1"), ...enable(false) } },
  },
  {
    name: "consent without the plugin becomes enabled without consent",
    from: { [projectFile]: consent("1") },
    to: { [projectFile]: { ...consent("0"), ...enable(true) } },
  },
  {
    name: "a grant beside the legacy plugin becomes neither",
    from: { [projectFile]: both, [userFile]: { enabledPlugins: { [LEGACY]: true } } },
    to: { [projectFile]: enable(true), [userFile]: USER },
  },
  {
    name: "the grants swap files",
    from: { [projectFile]: enable(true), [localFile]: { env: {} } },
    to: { [projectFile]: {}, [localFile]: consent("1") },
  },
];

for (const { name, from, to } of swaps) {
  test(`one set of reads: ${name}, at any point of the check`, async ($, on) => {
    const claude = await begin($, on);
    const set = (files: World["files"]) => () => {
      Object.assign(claude.world.files, { [userFile]: USER, [localFile]: undefined }, files);
    };
    const results = await sweep(claude, set(from), set(to));
    expect(results.length).toBeGreaterThan(10);
    for (const result of results) expect(result).toEqual(NOTHING);
  });
}

test("one set of reads: a move to another folder that consented, at any point of the check", async ($, on) => {
  const claude = await begin($, on);
  claude.world.files[betaFile] = both;
  const at = (root: string) => () => {
    claude.world.root = root;
  };
  const results = await sweep(claude, at(ALPHA), at(BETA));
  expect(results.length).toBeGreaterThan(10);
  for (const result of results) expect(result).toEqual(NOTHING);
});

test("one set of reads: a data rule that arrives at any point of the check", async ($, on) => {
  const claude = await begin($, on);
  const rules = (dataRules: unknown) => () => {
    claude.world.dataRules = dataRules;
  };
  const results = await sweep(claude, rules([]), rules(["zdr"]));
  expect(results.length).toBeGreaterThan(10);
  // The folder is the very last thing asked for. Nothing is asked after it that
  // could still notice.
  for (const result of results.slice(0, -1)) expect(result).toEqual(NOTHING);
});

// Each answer changes for one call alone, and is back to what it was by the next.
for (const [what, event, flash] of [
  ["data rule", "session.info", (world: World, isOn: boolean) => { world.dataRules = isOn ? ["zdr"] : []; }],
  ["move to a folder that consented", "session.root", (world: World, isOn: boolean) => { world.root = isOn ? BETA : ALPHA; }],
] as const) {
  test(`one set of reads: a ${what} seen in a single answer of the check sends nothing`, async ($, on) => {
    const claude = await begin($, on);
    claude.world.files[betaFile] = both;
    let calls = 0;
    claude.world.onCall = (name) => void (name === event && calls++);
    expect(await claude.compact()).toMatchObject(ONCE);
    const asked = calls;
    expect(asked).toBeGreaterThan(5);
    for (let at = 1; at <= asked; at++) {
      calls = 0;
      claude.world.onCall = (name) => flash(claude.world, name === event && ++calls === at);
      expect(await claude.compact(), `answer ${at}`).toMatchObject(NOTHING);
      flash(claude.world, false);
    }
  });
}

test("projects: one's grant and denial never reach the other", async ($, on) => {
  const claude = await begin($, on);
  const { world } = claude;
  expect(await claude.compact()).toMatchObject(ONCE);
  world.root = BETA;
  await claude.clear();
  await claude.turn();
  expect(await claude.compact()).toMatchObject(NOTHING);
  world.files[betaFile] = both;
  world.files[projectFile] = undefined;
  await claude.clear();
  await claude.turn();
  expect(await claude.compact()).toMatchObject(ONCE);
  world.root = ALPHA;
  await claude.clear();
  await claude.turn();
  expect(await claude.compact()).toMatchObject(NOTHING);
});

test("projects: a worktree with its own grant still obeys the main tree's local no", async ($, on) => {
  const claude = await begin($, on, { repo: "/fixtures/repo" });
  expect(await claude.compact()).toMatchObject(ONCE);
  claude.world.files["/fixtures/repo/.claude/settings.local.json"] = consent("0");
  expect(await claude.compact()).toMatchObject(NOTHING);
});

test("projects: the settings folder Claude Code names decides, not the session's", async ($, on) => {
  const claude = await begin($, on, { configRoot: BETA });
  expect(await claude.compact()).toMatchObject(NOTHING);
  claude.world.files[betaFile] = both;
  expect(await claude.compact()).toMatchObject(ONCE);
});

// User settings must not pass for the project's own.
test("user file: a session on the home folder never sends", async ($, on) => {
  const claude = await begin($, on, { root: HOME, files: { [userFile]: { ...USER, ...both } } });
  for (const trigger of TRIGGERS) expect(await claude.compact(trigger)).toMatchObject(NOTHING);
  // Not even with the grants in the local file beside it: one of the two would do.
  claude.world.files[userFile] = { ...USER, ...enable(true) };
  claude.world.files[`${HOME}/.claude/settings.local.json`] = consent("1");
  expect(await claude.compact()).toMatchObject(NOTHING);
  expect(claude.keyReads).toEqual([]);
});

for (const file of [projectFile, localFile]) {
  const name = file.split("/").at(-1);
  test(`user file: ${name} that is a link to it, or lands nowhere known, sends nothing`, async ($, on) => {
    const claude = await begin($, on, { files: { [userFile]: USER, [file]: both } });
    expect(await claude.compact()).toMatchObject(ONCE);
    claude.world.links[file] = userFile;
    expect(await claude.compact()).toMatchObject(NOTHING);
    claude.world.links[file] = null;
    expect(await claude.compact()).toMatchObject(NOTHING);
    // A link to a file of its own is the project's.
    claude.world.links[file] = "/fixtures/shared/settings.json";
    expect(await claude.compact()).toMatchObject(ONCE);
  });
}

test("user file: a user file that is itself a link is compared by where it lands", async ($, on) => {
  const claude = await begin($, on, { links: { [userFile]: "/fixtures/dotfiles/settings.json" } });
  expect(await claude.compact()).toMatchObject(ONCE);
  claude.world.links[projectFile] = "/fixtures/dotfiles/settings.json";
  expect(await claude.compact()).toMatchObject(NOTHING);
  claude.world.links = { [userFile]: null };
  expect(await claude.compact()).toMatchObject(NOTHING);
});

const legacyOn = { enabledPlugins: { [LEGACY]: true } };
const loadedLegacy = (state: string) => ({ plugins: [{ name: "fast-jev-compaction", scope: "user", state }] });
const legacy: { name: string; world?: Partial<World>; files?: World["files"]; sends?: true }[] = [
  { name: "no entry anywhere", files: { [userFile]: { env: keyed } }, sends: true },
  { name: "installed and disabled", world: loadedLegacy("disabled"), sends: true },
  ...(["user", "project", "local", "flag", "policy"] as const).map((source) => ({
    name: `on in ${source} settings`,
    world: { loaded: { [source]: { ...both, enabledPlugins: { [ID]: true, [LEGACY]: true } } } },
  })),
  {
    name: "on in user settings, off in local",
    files: { [userFile]: legacyOn, [localFile]: { enabledPlugins: { [LEGACY]: false } } },
  },
  { name: "on in the user file, not loaded yet", world: { loaded: { user: USER } }, files: { [userFile]: legacyOn } },
  { name: "on by a version list", files: { [userFile]: { enabledPlugins: { [LEGACY]: ["0.3.0"] } } } },
  { name: "on from another marketplace", files: { [userFile]: { enabledPlugins: { "fast-jev-compaction@fork": true } } } },
  { name: "malformed entries", files: { [userFile]: { enabledPlugins: "yes" } } },
  { name: "unreadable project file under a local grant", files: { [localFile]: both, [projectFile]: "unreadable" } },
  { name: "off in settings, still loaded", world: loadedLegacy("enabled") },
  { name: "loaded with an error", world: loadedLegacy("failed") },
  { name: "a host that cannot list its plugins", world: { plugins: undefined } },
  ...[
    ["fast-jev-compaction"],
    [{}],
    [{ name: "engine-jev" }],
    [{ state: "disabled" }],
    [{ name: 7, state: "enabled" }],
    [{ name: "engine-jev", state: true }],
    [{ name: "engine-jev", state: "enabled" }, null],
    { name: "engine-jev", state: "enabled" },
  ].map((plugins) => ({ name: `a plugin list of the wrong shape: ${JSON.stringify(plugins)}`, world: { plugins } })),
  { name: "no home folder to find user settings in", world: { variables: {} } },
  {
    name: "on in a config folder the env names",
    world: { variables: { HOME, CLAUDE_CONFIG_DIR: "/fixtures/config/.claude" } },
    files: { "/fixtures/config/.claude/settings.json": legacyOn },
  },
];

for (const { name, world, files, sends } of legacy) {
  test(`legacy: ${name}`, async ($, on) => {
    const claude = await begin($, on, world);
    Object.assign(claude.world.files, files);
    expect(await claude.compact()).toMatchObject(sends ? ONCE : NOTHING);
    if (!sends) expect(claude.keyReads).toEqual([]);
  });
}
