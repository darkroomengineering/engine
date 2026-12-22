// Run with claude plugin test plugins/engine-jev. Which settings, files, folders
// and plugins let a compaction be sent. The list of ways it could be sent
// wrongly is in ./sending.test.ts.
import { expect, test } from "claude-code/testing";
import {
  ALPHA,
  BETA,
  betaFile,
  both,
  consent,
  enable,
  type File,
  HOME,
  host,
  ID,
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
    const claude = host($, on, {
      loaded,
      files: { [userFile]: layers.user ?? USER, [projectFile]: layers.project, [localFile]: layers.local },
    });
    for (const trigger of TRIGGERS) expect(await claude.compact(trigger)).toMatchObject(sends ? ONCE : NOTHING);
    if (!sends) expect(claude.keyReads).toEqual([]);
  });
}

test("a grant or a key in the shell or user settings sends nothing by itself", async ($, on) => {
  const claude = host($, on, {
    variables: { HOME, TYPESAFE_API_KEY: SHELL_KEY, CC_TYPESAFE_PROJECT: "1" },
    files: { [userFile]: { ...USER, env: { ...keyed, CC_TYPESAFE_PROJECT: "1" } } },
  });
  for (const trigger of TRIGGERS) expect(await claude.compact(trigger)).toMatchObject(NOTHING);
  expect(claude.keyReads).toEqual([]);
});

test("the shell's key is used when settings have none, and no key means native", async ($, on) => {
  const claude = host($, on);
  claude.world.files[userFile] = {};
  expect(await claude.compact()).toMatchObject(ONCE);
  expect(claude.requests[0]?.init.headers).toMatchObject({ authorization: `Bearer ${SHELL_KEY}` });
  claude.world.variables = { HOME };
  expect(await claude.compact()).toMatchObject(NOTHING);
});

for (const event of ["settings.read local", "settings.read project", "settings.read user", "session.root", "state.get", "state.set"]) {
  test(`a host that cannot answer ${event} sends nothing`, async ($, on) => {
    const claude = host($, on, { broken: new Set([event]) });
    expect(await claude.compact()).toMatchObject(NOTHING);
    expect(claude.keyReads).toEqual([]);
  });
}

test("projects: one's grant and denial never reach the other", async ($, on) => {
  const claude = host($, on);
  const { world } = claude;
  expect(await claude.compact()).toMatchObject(ONCE);
  world.root = BETA;
  claude.clear();
  expect(await claude.compact()).toMatchObject(NOTHING);
  world.files[betaFile] = both;
  world.files[projectFile] = undefined;
  claude.clear();
  expect(await claude.compact()).toMatchObject(ONCE);
  world.root = ALPHA;
  claude.clear();
  expect(await claude.compact()).toMatchObject(NOTHING);
});

test("projects: a conversation that was on another folder stays native until it is cleared", async ($, on) => {
  // beta never consented, and what is said there comes to alpha with the session.
  const claude = host($, on, { root: BETA });
  await claude.turn();
  claude.world.root = ALPHA;
  expect(await claude.compact()).toMatchObject(NOTHING);
  await claude.turn();
  expect(await claude.compact("auto")).toMatchObject(NOTHING);
  claude.clear();
  expect(await claude.compact()).toMatchObject(ONCE);
});

test("projects: a turn that starts in one folder and ends in another counts for both", async ($, on) => {
  const claude = host($, on, { root: BETA });
  await claude.turn(() => {
    claude.world.root = ALPHA;
  });
  expect(await claude.compact()).toMatchObject(NOTHING);
});

test("projects: a move during the check sends nothing, though both consented", async ($, on) => {
  const claude = host($, on);
  claude.world.files[betaFile] = both;
  claude.world.onFolderNoted = () => {
    claude.world.root = BETA;
  };
  expect(await claude.compact()).toMatchObject(NOTHING);
  expect(claude.keyReads).toEqual([]);
});

test("projects: a worktree with its own grant still obeys the main tree's local no", async ($, on) => {
  const claude = host($, on, { repo: "/fixtures/repo" });
  expect(await claude.compact()).toMatchObject(ONCE);
  claude.world.files["/fixtures/repo/.claude/settings.local.json"] = consent("0");
  expect(await claude.compact()).toMatchObject(NOTHING);
});

test("projects: the settings folder Claude Code names decides, not the session's", async ($, on) => {
  const claude = host($, on, { configRoot: BETA });
  expect(await claude.compact()).toMatchObject(NOTHING);
  claude.world.files[betaFile] = both;
  expect(await claude.compact()).toMatchObject(ONCE);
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
  { name: "a plugin list of the wrong shape", world: { plugins: ["fast-jev-compaction"] } },
  { name: "no home folder to find user settings in", world: { variables: {} } },
  {
    name: "on in a config folder the env names",
    world: { variables: { HOME, CLAUDE_CONFIG_DIR: "/fixtures/config/.claude" } },
    files: { "/fixtures/config/.claude/settings.json": legacyOn },
  },
];

for (const { name, world, files, sends } of legacy) {
  test(`legacy: ${name}`, async ($, on) => {
    const claude = host($, on, world);
    Object.assign(claude.world.files, files);
    expect(await claude.compact()).toMatchObject(sends ? ONCE : NOTHING);
    if (!sends) expect(claude.keyReads).toEqual([]);
  });
}
