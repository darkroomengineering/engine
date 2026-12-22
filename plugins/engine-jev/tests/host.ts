// The fake Claude Code the tests in this folder run the plugin on. It is
// everything beneath the plugin: the settings Claude Code has loaded, the files on
// disk, the env, the session's folder and state, and the network. No request
// leaves the process; every transcript and key is made up.
import type { On, SessionMessage, SettingsSource } from "claude-code";
import { type Engine, expect } from "claude-code/testing";

export const ID = "engine-jev@cc-settings";
export const LEGACY = "fast-jev-compaction@fast-jev-compaction";
export const KEY = "settings-fixture-key";
export const SHELL_KEY = "shell-fixture-key";
export const ALPHA = "/fixtures/alpha";
export const BETA = "/fixtures/beta";
export const HOME = "/fixtures/home";
export const TRIGGERS = ["manual", "auto", "plugin", "precompute"] as const;

export const userFile = `${HOME}/.claude/settings.json`;
export const projectFile = `${ALPHA}/.claude/settings.json`;
export const localFile = `${ALPHA}/.claude/settings.local.json`;
export const betaFile = `${BETA}/.claude/settings.json`;

type Settings = Record<string, unknown>;
/** A file on disk: its JSON object, its raw text, or one of these names. */
export type File = Settings | string;
const KINDS: Record<string, "dir" | "other"> = { "dead link": "other", pipe: "other", folder: "dir" };

export const consent = (value: unknown) => ({ env: { CC_TYPESAFE_PROJECT: value } });
export const enable = (value: unknown) => ({ enabledPlugins: { [ID]: value } });
export const both = { ...consent("1"), ...enable(true) };
export const keyed = { TYPESAFE_API_KEY: KEY };
/** What setup leaves in ~/.claude/settings.json: a key, the legacy plugin off. */
export const USER = { env: keyed, enabledPlugins: { [LEGACY]: false } };

/** A conversation with `calls` old tool calls and nothing else worth dropping. */
export function transcript(calls = 3): SessionMessage[] {
  const messages: SessionMessage[] = [{ role: "user", text: "PRIVATE fix the parser", toolUses: [] }];
  for (let i = 0; i < calls; i++) {
    const tool_use_id = `toolu_${i}`;
    const text = `PRIVATE ${"x".repeat(2000)}`;
    messages.push(
      { role: "assistant", text: "", toolUses: [{ tool_use_id, tool: "Read", input: { file_path: `src/${i}.ts` }, text }] },
      { role: "user", text: "", toolUses: [], toolResults: [{ tool_use_id, text, isError: false }] },
    );
  }
  for (let i = 0; i < 6; i++) messages.push({ role: i % 2 ? "user" : "assistant", text: `recent ${i}`, toolUses: [] });
  return messages;
}

/** Enough calls that their questions do not fit one request. */
export const LONG = 600;

type Reply = { status?: number; text?: string } | "reject";
/** Jev letting everything go. */
export function dropAll(body: string): string {
  const { questions } = JSON.parse(body) as { questions: Record<string, unknown> };
  return JSON.stringify({ answers: Object.fromEntries(Object.keys(questions).map((name) => [name, { noul: 0 }])) });
}

export interface World {
  /** The session's folder. */
  root: string;
  repo?: string;
  configRoot?: string;
  /** Files by path. */
  files: Record<string, File | undefined>;
  /** What Claude Code has loaded for a source, when it is not what is on disk. */
  loaded: Partial<Record<SettingsSource, Settings>>;
  /** The process env. */
  variables: Record<string, string | undefined | Promise<string>>;
  /** The session's loaded plugins; undefined when the host cannot say. */
  plugins: unknown;
  /** Calls that fail, by event name. */
  broken: Set<string>;
  /** Runs when request `n` (from 1) arrives, and answers it. */
  reply: (n: number, body: string) => Reply | undefined | Promise<Reply | undefined>;
  /** Runs when the key is looked up in the settings. */
  onKeyRead?: () => void;
  /** Runs once the plugin has noted the session's folder. */
  onFolderNoted?: () => void;
}

export function host($: Engine, on: On, start: Partial<World> = {}) {
  const world: World = {
    root: ALPHA,
    files: { [userFile]: USER, [projectFile]: both },
    loaded: {},
    variables: { HOME, TYPESAFE_API_KEY: SHELL_KEY },
    plugins: [{ name: "engine-jev", scope: "project", state: "enabled" }],
    broken: new Set(),
    reply: () => undefined,
    ...start,
  };
  const requests: { url: string; init: Record<string, unknown>; body: string }[] = [];
  const keyReads: string[] = [];
  const said: string[] = [];
  const native: { trigger: string; messages: readonly SessionMessage[] }[] = [];
  let state: { value?: unknown; version: number } = { version: 0 };

  const fails = (event: string) => (world.broken.has(event) ? { deny: `${event} refused at ${ALPHA}` } : undefined);
  const load = (source: SettingsSource): Settings => {
    const paths: Partial<Record<SettingsSource, string>> = {
      user: userFile,
      project: `${world.configRoot ?? world.root}/.claude/settings.json`,
      local: `${world.root}/.claude/settings.local.json`,
    };
    const file = world.files[paths[source] ?? ""];
    // Claude Code answers `{}` for a file it could not load, as for a missing one.
    return world.loaded[source] ?? (typeof file === "object" ? file : {});
  };

  on("ui.log", (_$, event) => {
    said.push(event.text);
    return { value: undefined };
  });
  on("env.get", async (_$, event) => {
    if (event.name === "TYPESAFE_API_KEY") keyReads.push("env");
    return { value: await world.variables[event.name] };
  });
  // The merged read is where a user or shell value would reach the plugin, and
  // where the key is looked up.
  on("settings.read", (_$, event) => {
    const failed = fails(`settings.read ${event.source ?? "merged"}`);
    if (failed) return failed;
    if (event.source) return { value: load(event.source) };
    keyReads.push("settings");
    world.onKeyRead?.();
    const merged = {};
    for (const source of ["user", "project", "local"] as const) Object.assign(merged, load(source).env);
    return { value: { env: merged } };
  });
  on("session.root", () => fails("session.root") ?? { value: world.root });
  on("session.repo", () => ({
    value: world.repo ? { root: world.repo, remote: null, internal: false, name: null } : null,
  }));
  // The repo's claude-code types predate session.info and $.state.
  on("session.info" as "session.root", () => ({
    value: (world.configRoot ? { configRoot: world.configRoot } : {}) as never,
  }));
  on("state.get" as "session.root", (_$, event) => {
    const { plugin } = event as unknown as { plugin: string };
    if (plugin === "engine") return { value: { value: world.plugins, version: 1 } as never };
    return fails("state.get") ?? { value: { ...state } as never };
  });
  on("state.set" as "session.root", (_$, event) => {
    const { value } = event as unknown as { value: unknown };
    const failed = fails("state.set");
    if (failed) return failed;
    state = { value, version: state.version + 1 };
    world.onFolderNoted?.();
    return { value: { isSet: true, version: state.version } as never };
  });
  on("fs.stat", (_$, event) => {
    const file = world.files[event.path];
    const isFolder =
      event.path.endsWith("/.claude") &&
      Object.entries(world.files).some(([path, at]) => at !== undefined && path.startsWith(`${event.path}/`));
    if (file === undefined && !isFolder) return { deny: `stat ${event.path} failed: ENOENT` };
    if (file === "hidden") return { deny: `stat ${event.path} failed: EACCES` };
    const kind = typeof file === "string" ? (KINDS[file] ?? "file") : file === undefined ? "dir" : "file";
    return { value: { kind, size: 1, mtimeMs: 0, isLink: file === "dead link" } };
  });
  on("fs.read", (_$, event) => {
    const file = world.files[event.path];
    if (file === undefined) return { deny: `read ${event.path} failed: ENOENT` };
    if (file === "unreadable") return { deny: `read ${event.path} failed: EACCES` };
    return { value: typeof file === "string" ? file : JSON.stringify(file) };
  });
  on("http.fetch", async (_$, event) => {
    const body = String(event.init?.body);
    requests.push({ url: event.url, init: { ...event.init }, body });
    const reply = (await world.reply(requests.length, body)) ?? {};
    if (reply === "reject") return { deny: `fetch ${event.url} timed out with ${body}` };
    const { status = 200, text = dropAll(body) } = reply;
    return { value: { status, ok: status >= 200 && status < 300, headers: {}, text } };
  });
  on("turn.start", (_$, event) => ({ turnId: event.turnId }));
  on("turn.complete", (_$, event) => ({ text: event.answer }));
  on("session.compact", (_$, event) => {
    native.push({ trigger: event.trigger, messages: event.messages });
    return { skip: "native" };
  });

  return {
    world,
    requests,
    keyReads,
    said,
    /** /clear: a new conversation, in the same session. */
    clear() {
      state = { version: 0 };
    },
    async turn(during?: () => void) {
      await $.turn.start({ text: "PRIVATE", turnId: "t" });
      during?.();
      await $.turn.complete({ answer: "", durationMs: 0, isAborted: false, turnId: "t", reason: "answer" });
    },
    /** One compaction: how many requests it made, and whether it ended native. */
    async compact(trigger: (typeof TRIGGERS)[number] = "manual", messages = transcript()) {
      const before = requests.length;
      const nativeBefore = native.length;
      const result = await $.session.compact({ trigger, messages });
      // No line ever quotes the conversation, a folder, a key or a host error.
      for (const line of said) expect(line).not.toMatch(/PRIVATE|fixture|recent \d|src\/|toolu_|refused at/);
      const passed = native.slice(nativeBefore);
      // Native means the event went on exactly as it came, once.
      if (passed.length > 0) expect(passed).toEqual([{ trigger, messages }]);
      expect(result.skip).toBe(passed.length > 0 ? "native" : undefined);
      return { sent: requests.length - before, native: passed.length > 0, result };
    },
  };
}

export const NOTHING = { sent: 0, native: true };
export const ONCE = { sent: 1, native: false };
