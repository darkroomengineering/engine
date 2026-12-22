// Run with claude plugin test plugins/drift-fuse. Each case loads a fresh host.
// The test is everything beneath the plugin: it answers settings per source and
// the settings files on disk, holds a TypeSafe key and records what reaches
// http.fetch, so an unattended turn makes the shipped plugin run its own consent
// check and score the turn only when it passes. The same cases run against
// compaction-trigger.
import type { On, SettingsSource } from "claude-code";
import { type Engine, expect, test } from "claude-code/testing";

// A settings file as it stands on disk: its JSON object, its raw text, or a file
// that cannot be opened ("unreadable", mode 000) or even looked at ("hidden",
// inside a folder that cannot be searched).
type File = Record<string, unknown> | string;
type Layers = Partial<Record<SettingsSource, File>>;

const grant = { env: { CC_TYPESAFE_PROJECT: "1" } };
const deny = { env: { CC_TYPESAFE_PROJECT: "0" } };

interface World {
  /** The folder the session is on. */
  root: string;
  /** The main working tree of the repository around it, when there is one. */
  repo?: string;
  files: Record<string, File | undefined>;
  /** What the host answers per source; the merge is a shell or user value. */
  loaded: Layers;
}

function host($: Engine, on: On, { root, repo, files, loaded }: World) {
  const sent: string[] = [];
  // The shell carries a grant too, which must never count as an approval.
  const env: Record<string, string> = {
    TYPESAFE_API_KEY: "fixture-key",
    CC_TYPESAFE_PROJECT: "1",
  };
  on("env.get", (_$, event) => ({ value: env[event.name] }));
  on("ui.log", () => ({ value: undefined }));
  on("clock.sleep", () => new Promise<never>(() => {}));
  on("http.fetch", (_$, event) => {
    sent.push(event.url);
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
  on("session.root", () => ({ value: root }));
  on("session.repo", () => ({
    value: repo === undefined ? null : { root: repo, remote: null, internal: false, name: null },
  }));
  on("fs.stat", (_$, event) => {
    const found = files[event.path];
    if (found === undefined) return { deny: `stat ${event.path} failed: ENOENT` };
    if (found === "hidden") return { deny: `stat ${event.path} failed: EACCES` };
    return { value: { kind: "file", size: 1, mtimeMs: 0, isLink: false, version: 1 } };
  });
  on("fs.read", (_$, event) => {
    const found = files[event.path];
    if (found === undefined) return { deny: `read ${event.path} failed: ENOENT` };
    if (found === "unreadable" || found === "hidden") {
      return { deny: `read ${event.path} failed: EACCES` };
    }
    return { value: typeof found === "string" ? found : JSON.stringify(found) };
  });
  return {
    /** A person sets the task, then a scheduled prompt starts a turn that edits
     *  a file. Returns the requests that turn sent. */
    async unattendedTurn() {
      await $.prompt.submit({
        text: "refactor the parser and keep the tests green",
        origin: { kind: "composer" },
        wait: false,
      });
      await $.turn.start({ text: "task", turnId: "t0" });
      await $.prompt.submit({ text: "tick", origin: { kind: "scheduled-trigger" }, wait: false });
      await $.turn.start({ text: "tick", turnId: "t1" });
      await $.tool.call({ tool: "Edit", file_path: "/a.ts", old_string: "a", new_string: "b" });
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
const scopes: { name: string; layers: Layers; loaded?: Layers; sends: boolean }[] = [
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
    name: "files grant, the host has loaded neither",
    layers: { project: grant, local: grant },
    loaded: {},
    sends: false,
  },
];

for (const { name, layers, loaded = layers, sends } of scopes) {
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
  });
}

// Where the files are: the project file and one local file are in the folder the
// session is on, a second local file is at the top of the main working tree. The
// project file grants and the host answers `{}` for the local source.
const places: { name: string; root: string; local?: Record<string, File>; sends: boolean }[] = [
  { name: "a subfolder, no local file", root: "/fixtures/repo/app", sends: true },
  {
    name: "a subfolder, unreadable local file there",
    root: "/fixtures/repo/app",
    local: { "/fixtures/repo/app/.claude/settings.local.json": "unreadable" },
    sends: false,
  },
  {
    name: "a subfolder, unreadable local file at the repository's top",
    root: "/fixtures/repo/app",
    local: { "/fixtures/repo/.claude/settings.local.json": "unreadable" },
    sends: false,
  },
  {
    name: "a worktree, unreadable local file there",
    root: "/fixtures/repo-worktree",
    local: { "/fixtures/repo-worktree/.claude/settings.local.json": "unreadable" },
    sends: false,
  },
  {
    name: "a worktree, unreadable local file in the main working tree",
    root: "/fixtures/repo-worktree",
    local: { "/fixtures/repo/.claude/settings.local.json": "unreadable" },
    sends: false,
  },
  {
    name: "a worktree, denial in the main working tree the host has not loaded",
    root: "/fixtures/repo-worktree",
    local: { "/fixtures/repo/.claude/settings.local.json": deny },
    sends: false,
  },
];

for (const { name, root, local = {}, sends } of places) {
  test(`place: ${name}`, async ($, on) => {
    const claude = host($, on, {
      root,
      repo: "/fixtures/repo",
      files: { ...local, [`${root}/.claude/settings.json`]: grant },
      loaded: { project: grant },
    });
    expect(await claude.unattendedTurn()).toEqual(sends ? SENT : []);
  });
}
