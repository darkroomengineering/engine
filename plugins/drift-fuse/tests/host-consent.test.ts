// Run with claude plugin test plugins/drift-fuse. Each case loads a fresh host.
// The test is everything beneath the plugin: it answers settings per source and
// the settings files on disk, holds a TypeSafe key and records what reaches
// http.fetch, so an unattended turn makes the shipped plugin run its own consent
// check and score the turn only when it passes. The same cases run against
// compaction-trigger.
import type { On, SettingsSource } from "claude-code";
import { type Engine, expect, test } from "claude-code/testing";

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

interface World {
  /** The folder the session is on. */
  root: string;
  /** The main working tree of the repository around it, when there is one. */
  repo?: string;
  /** The folder the project's settings are read from, when it is another one. */
  configRoot?: string;
  files: Record<string, File | undefined>;
  /** What the host answers per source; the merge is a shell or user value. */
  loaded: Layers;
}

function host($: Engine, on: On, { root, repo, configRoot, files, loaded }: World) {
  const sent: string[] = [];
  const bodies: string[] = [];
  let cwd = root;
  const said: string[] = [];
  // The shell carries a grant too, which must never count as an approval.
  const env: Record<string, string> = {
    TYPESAFE_API_KEY: "fixture-key",
    CC_TYPESAFE_PROJECT: "1",
  };
  on("env.get", (_$, event) => ({ value: env[event.name] }));
  on("ui.log", (_$, event) => {
    said.push(event.text);
    return { value: undefined };
  });
  on("clock.sleep", () => new Promise<never>(() => {}));
  on("http.fetch", (_$, event) => {
    sent.push(event.url);
    const body = event.init?.body;
    bodies.push(typeof body === "string" ? body : "");
    return { deny: "offline" };
  });
  on("prompt.submit", (_$, event) => ({ text: event.text }));
  on("turn.start", (_$, event) => ({ turnId: event.turnId }));
  on("tool.call", () => ({ result: "ok" }));
  on("turn.complete", (_$, event) => ({ text: event.answer }));
  // Claude Code reports no error for a source it could not load: a file that is
  // unreadable or is not a JSON object answers `{}`, as a missing one does.
  on("settings.read", (_$, event) => {
    const layer = event.source ? loaded[event.source] : { env };
    return { value: typeof layer === "object" ? layer : {} };
  });
  // The repo's claude-code types predate session.info.
  on("session.info" as "session.root", () => ({ value: (configRoot ? { configRoot } : {}) as never }));
  on("session.root", () => ({ value: cwd }));
  on("session.repo", () => ({
    value: repo === undefined ? null : { root: repo, remote: null, internal: false, name: null },
  }));
  on("fs.stat", (_$, event) => {
    const found = files[event.path];
    const isFolder = event.path.endsWith("/.claude");
    const holdsFile = ["settings.json", "settings.local.json"].some(
      (name) => files[`${event.path}/${name}`] !== undefined,
    );
    if (found === undefined && !(isFolder && holdsFile)) {
      return { deny: `stat ${event.path} failed: ENOENT` };
    }
    if (found === "hidden") return { deny: `stat ${event.path} failed: EACCES` };
    const kind = typeof found === "string" ? (KINDS[found] ?? "file") : isFolder ? "dir" : "file";
    return { value: { kind, size: 1, mtimeMs: 0, isLink: found === "dead link", version: 1 } };
  });
  on("fs.read", (_$, event) => {
    const found = files[event.path];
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
    said: () => said.join("\n"),
    /** Moves the session, as `/cd` does. */
    cd: (path: string) => {
      cwd = path;
    },
    bodies: () => bodies.join("\n"),
    /** A person sets the task. */
    async task(text = "refactor the parser and keep the tests green") {
      await $.prompt.submit({ text, origin: { kind: "composer" }, wait: false });
      await $.turn.start({ text: "task", turnId: "t0" });
    },
    /** A person sets the task, then an unattended turn runs. */
    async unattendedTurn() {
      await this.task();
      return this.tick();
    },
    /** A scheduled prompt starts a turn that edits a file. Returns the requests
     *  that turn sent. `during` runs after the edit. */
    async tick(during?: () => void) {
      await this.queue();
      return this.turn(during);
    },
    queue: () =>
      $.prompt.submit({ text: "tick", origin: { kind: "scheduled-trigger" }, wait: false }),
    /** The turn alone, for a prompt that was queued earlier. */
    async turn(during: () => void = () => {}) {
      await $.turn.start({ text: "tick", turnId: "t1" });
      await $.tool.call({ tool: "Edit", file_path: `${cwd}/a.ts`, old_string: "a", new_string: "b" });
      during();
      await $.turn.complete({
        answer: "done",
        durationMs: 0,
        isAborted: false,
        turnId: "t1",
        reason: "answer",
      });
      return sent.splice(0);
    },
  };
}

const SENT = ["https://api.typesafe.ai/v1/systemone"];

// Which settings files hold the grant or the denial, and whether the turn is
// sent. A file with no entry has no file. `loaded` is what the host still
// answers for a source whose file has changed since it was loaded.
const scopes: { name: string; layers: Layers; loaded?: Layers; sends: boolean; says?: string }[] = [
  { name: "project grant alone", layers: { project: grant }, sends: true },
  { name: "local grant alone", layers: { local: grant }, sends: true },
  { name: "no consent anywhere", layers: {}, sends: false },
  {
    name: "project grant with a local denial",
    layers: { project: grant, local: deny },
    sends: false,
  },
  {
    name: "local grant over a project denial",
    layers: { project: deny, local: grant },
    sends: true,
  },
  { name: "user grant only", layers: { user: grant }, sends: false },
  {
    name: "project grant with an unreadable local file",
    layers: { project: grant, local: "unreadable" },
    sends: false,
    says: ".claude/settings.local.json is there but cannot be read as settings",
  },
  {
    name: "unreadable project file, nothing local",
    layers: { project: "unreadable" },
    sends: false,
  },
  {
    name: "local denial with an unreadable project file",
    layers: { local: deny, project: "unreadable" },
    sends: false,
  },
  {
    name: "project grant with broken JSON in the local file",
    layers: { project: grant, local: '{ "env": { "CC_TYPESAFE_PROJECT": "0" ' },
    sends: false,
  },
  {
    name: "project grant with a JSON array in the local file",
    layers: { project: grant, local: "[]" },
    sends: false,
  },
  {
    name: "project grant with a local file in a folder that cannot be searched",
    layers: { project: grant, local: "hidden" },
    sends: false,
  },
  {
    name: "local grant with an unreadable project file",
    layers: { project: "unreadable", local: grant },
    sends: true,
  },
  {
    name: "local file denies, the host still answers its grant",
    layers: { local: deny },
    loaded: { local: grant },
    sends: false,
  },
  {
    name: "local file denies, the host has not loaded it and the project grants",
    layers: { project: grant, local: deny },
    loaded: { project: grant },
    sends: false,
  },
  {
    name: "project file denies, the host still answers its grant",
    layers: { project: deny },
    loaded: { project: grant },
    sends: false,
  },
  {
    name: "project file removed, the host still answers its grant",
    layers: {},
    loaded: { project: grant },
    sends: false,
    says: "CC_TYPESAFE_PROJECT=1 is loaded from .claude/settings.json, but that file does not set it",
  },
  {
    name: "project value removed, the host still answers its grant",
    layers: { project: { env: {} } },
    loaded: { project: grant },
    sends: false,
    says: "CC_TYPESAFE_PROJECT=1 is loaded from .claude/settings.json, but that file does not set it",
  },
  {
    name: "local file removed, the host still answers its grant",
    layers: {},
    loaded: { local: grant },
    sends: false,
    says: "CC_TYPESAFE_PROJECT=1 is loaded from .claude/settings.local.json, but that file does not set it",
  },
  {
    name: "local value removed, the host still answers its grant",
    layers: { local: { env: {} } },
    loaded: { local: grant },
    sends: false,
    says: "CC_TYPESAFE_PROJECT=1 is loaded from .claude/settings.local.json, but that file does not set it",
  },
  {
    name: "project grant with a named pipe as the local file",
    layers: { project: grant, local: "pipe" },
    sends: false,
    says: ".claude/settings.local.json is there but cannot be read as settings",
  },
  {
    name: "project grant with a dead link as the local file",
    layers: { project: grant, local: "dead link" },
    sends: false,
    says: ".claude/settings.local.json is there but cannot be read as settings",
  },
  {
    name: "project grant with a folder as the local file",
    layers: { project: grant, local: "folder" },
    sends: false,
    says: ".claude/settings.local.json is there but cannot be read as settings",
  },
  {
    name: "files grant, the host has loaded neither",
    layers: { project: grant, local: grant },
    loaded: {},
    sends: false,
  },
];

for (const { name, layers, loaded = layers, sends, says } of scopes) {
  test(`scope: ${name}`, async ($, on) => {
    const claude = host($, on, {
      root: "/fixtures/alpha",
      files: {
        "/fixtures/alpha/.claude/settings.local.json": layers.local,
        "/fixtures/alpha/.claude/settings.json": layers.project,
      },
      loaded,
    });
    expect(await claude.unattendedTurn()).toEqual(sends ? SENT : []);
    if (says) expect(claude.said()).toContain(says);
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
  sends: boolean;
}
const places: PlaceCase[] = [
  { name: "a subfolder, no local file", root: "/fixtures/repo/app", sends: true },
  {
    name: "a subfolder, unreadable local file there",
    root: "/fixtures/repo/app",
    files: { "/fixtures/repo/app/.claude/settings.local.json": "unreadable" },
    sends: false,
  },
  {
    name: "a subfolder, unreadable local file at the repository's top",
    root: "/fixtures/repo/app",
    files: { "/fixtures/repo/.claude/settings.local.json": "unreadable" },
    sends: false,
  },
  {
    name: "a worktree, unreadable local file there",
    root: "/fixtures/repo-worktree",
    files: { "/fixtures/repo-worktree/.claude/settings.local.json": "unreadable" },
    sends: false,
  },
  {
    name: "a worktree, unreadable local file in the main working tree",
    root: "/fixtures/repo-worktree",
    files: { "/fixtures/repo/.claude/settings.local.json": "unreadable" },
    sends: false,
  },
  {
    name: "a worktree, denial in the main working tree the host has not loaded",
    root: "/fixtures/repo-worktree",
    files: { "/fixtures/repo/.claude/settings.local.json": deny },
    sends: false,
  },
  {
    name: "a worktree, the main working tree's .claude folder is a dead link",
    root: "/fixtures/repo-worktree",
    files: { "/fixtures/repo/.claude": "dead link" },
    sends: false,
  },
  {
    name: "settings read from another folder, which grants",
    root: "/fixtures/moved",
    configRoot: "/fixtures/repo",
    files: { "/fixtures/repo/.claude/settings.json": grant },
    sends: true,
  },
  {
    name: "settings read from another folder, whose grant is removed",
    root: "/fixtures/moved",
    configRoot: "/fixtures/repo",
    files: { "/fixtures/moved/.claude/settings.json": grant },
    sends: false,
  },
  {
    name: "settings read from another folder, unreadable local file there",
    root: "/fixtures/moved",
    configRoot: "/fixtures/other",
    files: {
      "/fixtures/other/.claude/settings.json": grant,
      "/fixtures/other/.claude/settings.local.json": "unreadable",
    },
    sends: false,
  },
  {
    name: "settings read from another folder, the session's own folder denies",
    root: "/fixtures/moved",
    configRoot: "/fixtures/repo",
    files: {
      "/fixtures/repo/.claude/settings.json": grant,
      "/fixtures/moved/.claude/settings.local.json": deny,
    },
    sends: false,
  },
];

for (const { name, root, configRoot, files = {}, sends } of places) {
  test(`place: ${name}`, async ($, on) => {
    const claude = host($, on, {
      root,
      repo: "/fixtures/repo",
      configRoot,
      files: configRoot ? files : { ...files, [`${root}/.claude/settings.json`]: grant },
      loaded: { project: grant },
    });
    expect(await claude.unattendedTurn()).toEqual(sends ? SENT : []);
  });
}

// One session moves between two projects that both opted in. Text recorded in
// one must not be sent under the other's consent.
const TWO_PROJECTS: World = {
  root: "/fixtures/alpha",
  files: {
    "/fixtures/alpha/.claude/settings.json": grant,
    "/fixtures/beta/.claude/settings.json": grant,
  },
  loaded: { project: grant },
};

test("move: a task typed in one project is not sent from another", async ($, on) => {
  const claude = host($, on, TWO_PROJECTS);
  expect(await claude.unattendedTurn()).toEqual(SENT);
  claude.cd("/fixtures/beta");
  expect(await claude.tick()).toEqual([]);
});

test("move: a turn that ends in another project is not sent", async ($, on) => {
  const claude = host($, on, TWO_PROJECTS);
  await claude.task();
  expect(await claude.tick(() => claude.cd("/fixtures/beta"))).toEqual([]);
});

test("move: a prompt queued before the move is not sent after it", async ($, on) => {
  const claude = host($, on, TWO_PROJECTS);
  await $.prompt.submit({
    text: "refactor the parser and keep the tests green",
    origin: { kind: "composer" },
    wait: false,
  });
  await $.prompt.submit({ text: "tick", origin: { kind: "scheduled-trigger" }, wait: false });
  await $.turn.start({ text: "task", turnId: "t0" });
  claude.cd("/fixtures/beta");
  await $.turn.start({ text: "tick", turnId: "t1" });
  await $.tool.call({ tool: "Edit", file_path: "/fixtures/beta/a.ts", old_string: "a", new_string: "b" });
  await $.turn.complete({
    answer: "done",
    durationMs: 0,
    isAborted: false,
    turnId: "t1",
    reason: "answer",
  });
  expect(claude.bodies()).toBe("");
});

test("move: a task typed after the move is sent without the earlier one", async ($, on) => {
  const claude = host($, on, TWO_PROJECTS);
  await claude.task();
  claude.cd("/fixtures/beta");
  // Short enough to be appended to a task that is still held.
  await claude.task("fix billing");
  expect(await claude.tick()).toEqual(SENT);
  expect(claude.bodies()).toContain("fix billing");
  expect(claude.bodies()).not.toContain("refactor the parser");
  expect(claude.bodies()).not.toContain("/fixtures/alpha");
});

// Coming back does not revive a task the session left, wherever the move was seen.
test("return: a move seen as a turn starts drops the task", async ($, on) => {
  const claude = host($, on, TWO_PROJECTS);
  await claude.task();
  claude.cd("/fixtures/beta");
  await claude.turn();
  claude.cd("/fixtures/alpha");
  expect(await claude.tick()).toEqual([]);
});

test("return: a move seen as a turn ends drops the task", async ($, on) => {
  const claude = host($, on, TWO_PROJECTS);
  await claude.task();
  expect(await claude.tick(() => claude.cd("/fixtures/beta"))).toEqual([]);
  claude.cd("/fixtures/alpha");
  expect(await claude.tick()).toEqual([]);
});

test("return: a prompt queued before the move does not carry the task back", async ($, on) => {
  const claude = host($, on, TWO_PROJECTS);
  await claude.task();
  await claude.queue();
  await claude.queue();
  claude.cd("/fixtures/beta");
  await claude.turn();
  claude.cd("/fixtures/alpha");
  expect(await claude.turn()).toEqual([]);
});

test("return: a task typed after coming back is sent", async ($, on) => {
  const claude = host($, on, TWO_PROJECTS);
  await claude.task();
  claude.cd("/fixtures/beta");
  await claude.turn();
  claude.cd("/fixtures/alpha");
  await claude.task("fix billing");
  expect(await claude.tick()).toEqual(SENT);
  expect(claude.bodies()).not.toContain("refactor the parser");
});
