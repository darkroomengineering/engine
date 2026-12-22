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
export const USER = { enabledPlugins: { [LEGACY]: false }, env: keyed };

/** This Mac's hardware id, and the hash of it a record holds. */
export const MACHINE = "00000000-1111-4222-8333-444444444444";
const MACHINE_HASH = "6bda766231cc1a705b966314dba71fdc54fe8bdf733b151a364ed87884feff74";
/** Each folder's file id and creation time, as /usr/bin/stat prints them. */
const FOLDERS = { [ALPHA]: "11 101", [BETA]: "22 202", [HOME]: "33 303" };

/** What a touch leaves in the plugin's store for a folder. */
export function touched(path: string, stat = "11 101") {
  const [fileId, createdAt] = stat.split(" ");
  const destination = "https://api.typesafe.ai/v1/systemone";
  return { version: 1, path, fileId, createdAt, machine: MACHINE_HASH, destination };
}
export const recordKey = (path: string) => `confirmed:${path}`;

/** The row /clear leaves at the start of the new conversation. */
const CLEAR_ROW: SessionMessage = {
  role: "user",
  text: "<command-name>/clear</command-name>\n            <command-message>clear</command-message>\n            <command-args></command-args>",
  toolUses: [],
};
export const row = (text: string): SessionMessage => ({ role: "user", text, toolUses: [] });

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

const OFFER = /can send|asks to send/;

/** A conversation and its note, as the transcript keeps them. */
type Left = { rows: SessionMessage[]; note: unknown };

const ids = new WeakMap<SessionMessage, string>();
let nextId = 0;
/** The id Claude Code gives a row of the conversation. */
export function rowId(message: SessionMessage): string {
  const id = ids.get(message) ?? `row-${nextId++}`;
  ids.set(message, id);
  return id;
}

type Ran = { exitCode: number; stdout: string };
/** What the sensor's script prints when a finger was accepted for `nonce`. */
export const accepted = (nonce: string): Ran => ({ exitCode: 0, stdout: `{"nonce":"${nonce}","ok":true}\n` });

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
  /** The organization's data rules; undefined leaves the field out: not known. */
  dataRules: unknown;
  /** The main conversation, as the host lists it. */
  conversation: SessionMessage[];
  /** The plugin's note about folders, as an earlier load of it left one. */
  note?: unknown;
  /** Files by path. */
  files: Record<string, File | undefined>;
  /** Where a path lands when it is a link; null when the host does not say. */
  links: Record<string, string | null>;
  /** What Claude Code has loaded for a source, when it is not what is on disk. */
  loaded: Partial<Record<SettingsSource, Settings>>;
  /** The process env. */
  variables: Record<string, string | undefined | Promise<string>>;
  /** The session's loaded plugins; undefined when the host cannot say. */
  plugins: unknown;
  /** The plugin's own store. */
  store: Record<string, unknown>;
  /** The folders there are, each with its file id and creation time. */
  folders: Record<string, string | undefined>;
  /** Its hardware id; undefined on a machine that has no such program. */
  machine?: string;
  /** The Touch ID dialog, given its text and nonce. No test meets one unawares. */
  touch: (text: string, nonce: string) => Ran | "reject" | Promise<Ran | "reject">;
  /** Calls that fail, by event name. "state.set, told" answers that nothing was
   *  saved, as for a stale version, where "state.set" rejects. */
  broken: Set<string>;
  /** Whether another plugin's hook uses up the time session.end has. */
  isEndCut: boolean;
  /** Runs once the plugin has heard of a swap, just before it happens. */
  onSwap?: () => Promise<void>;
  /** Runs when request `n` (from 1) arrives, and answers it. */
  reply: (n: number, body: string) => Reply | undefined | Promise<Reply | undefined>;
  /** Masks a text, or answers undefined when it cannot. */
  mask: (text: string) => string | undefined;
  /** Runs when the key is looked up. */
  onKeyRead?: () => void;
  /** Runs before each call the plugin makes to the host is answered. */
  onCall?: (event: string) => void;
}

export function host($: Engine, on: On, start: Partial<World> = {}) {
  const world: World = {
    root: ALPHA,
    dataRules: [],
    conversation: [],
    files: { [userFile]: USER, [projectFile]: both },
    links: {},
    loaded: {},
    variables: { HOME, TYPESAFE_API_KEY: SHELL_KEY },
    plugins: [{ name: "engine-jev", scope: "project", state: "enabled" }],
    store: { [recordKey(ALPHA)]: touched(ALPHA), [recordKey(BETA)]: touched(BETA, "22 202") },
    folders: { ...FOLDERS },
    machine: MACHINE,
    touch: () => {
      throw new Error("no test expected a Touch ID dialog here");
    },
    broken: new Set(),
    isEndCut: false,
    reply: () => undefined,
    mask: (text) => text.replace(/SECRET-\w+/g, "[REDACTED]"),
    ...start,
  };
  // Tests share what they start from, and the plugin writes to its store.
  world.store = { ...world.store };
  const requests: { url: string; init: Record<string, unknown>; body: string }[] = [];
  const keyReads: string[] = [];
  // A check reads every source twice. A third read of user settings in one
  // compaction is the key lookup.
  let userReads = 0;
  const dialogs: { argv: readonly string[]; init: object }[] = [];
  const commands: object[] = [];
  const said: { text: string; isTranscript: boolean }[] = [];
  const masked: string[] = [];
  const native: object[] = [];
  let state: { value?: unknown; version: number } = { version: 0 };
  if (start.note !== undefined) state = { value: start.note, version: 1 };
  // A kept value joins the transcript once per turn, at its end. What a rewind or a
  // resume puts back is the one that joined last by then.
  let kept = start.note;
  const keptAt = new Map<SessionMessage, unknown>();
  /** Puts a conversation and its note in place, as the engine does: the plugin
   *  stays loaded, and no row joins. */
  const putBack = (rows: SessionMessage[], note: unknown) => {
    world.conversation = [...rows];
    kept = note;
    state = { value: note, version: state.version + 1 };
  };

  /** Swaps the conversation for another and answers the one it left. Claude Code
   *  raises session.load, then session.end beneath it, but no end for a rewind. */
  let bind = async () => {};
  const swap = async (reason: "clear" | "resume" | "rewind", rows: SessionMessage[], note: unknown): Promise<Left> => {
    const left = { rows: world.conversation, note: kept };
    bind = async () => {
      // Cut at its time limit, session.end never reaches the plugin.
      if (reason !== "rewind" && !world.isEndCut)
        await $.session.end({ reason, sessionId: "session", resume: { id: "session" } } as never);
      await world.onSwap?.();
      putBack(rows, note);
    };
    const { load: swapTo } = $.session as unknown as { load: (event: object) => Promise<unknown> };
    await swapTo({ id: "session" });
    return left;
  };

  const fails = (event: string) => {
    world.onCall?.(event);
    return world.broken.has(event) ? { deny: `${event} refused at ${ALPHA}` } : undefined;
  };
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
    said.push({ text: event.text, isTranscript: event.to !== "debug" });
    return { value: undefined };
  });
  on("env.get", async (_$, event) => {
    const failed = fails("env.get");
    if (failed) return failed;
    if (event.name === "TYPESAFE_API_KEY") keyReads.push("env");
    return { value: await world.variables[event.name] };
  });
  // The merged read is where a project's key would replace the user's.
  on("settings.read", (_$, event) => {
    const failed = fails(`settings.read ${event.source ?? "merged"}`);
    if (failed) return failed;
    if (event.source === "user" && ++userReads === 3) {
      keyReads.push("user settings");
      world.onKeyRead?.();
    }
    if (event.source) return { value: load(event.source) };
    keyReads.push("merged settings");
    const merged = {};
    for (const source of ["user", "project", "local"] as const) Object.assign(merged, load(source).env);
    return { value: { env: merged } };
  });
  on("session.root", () => fails("session.root") ?? { value: world.root });
  on("session.repo", () =>
    fails("session.repo") ?? {
      value: world.repo ? { root: world.repo, remote: null, internal: false, name: null } : null,
    },
  );
  // A read of part of the conversation carries each row's id. One that goes on from
  // a row Claude Code does not have is denied.
  on("session.messages", (_$, event) => {
    const failed = fails("session.messages");
    if (failed) return failed;
    const { last, after } = event as { last?: number; after?: string };
    if (last === undefined && after === undefined) return { value: [...world.conversation] };
    const rows = world.conversation.map((message) => ({ ...message, uuid: rowId(message) }));
    if (after === undefined) return { value: rows.slice(-(last ?? 0)) };
    const at = rows.findIndex((message) => message.uuid === after);
    return at < 0 ? { deny: "no such row" } : { value: rows.slice(at + 1) };
  });
  // The repo's claude-code types predate session.info, session.redact and $.state.
  on("session.info" as "session.root", () => {
    const failed = fails("session.info");
    if (failed) return failed;
    const { configRoot, dataRules } = world;
    const info = { ...(configRoot ? { configRoot } : {}), ...(dataRules === undefined ? {} : { dataRules }) };
    return { value: info as never };
  });
  on("session.redact" as "session.root", (_$, event) => {
    const { text } = event as unknown as { text: string };
    const failed = fails("session.redact");
    if (failed) return failed;
    if (text.length > 100_000) return { deny: "takes a text of at most 100000 characters" };
    masked.push(text);
    const value = world.mask(text);
    return value === undefined ? { deny: "could not be masked" } : { value: value as never };
  });
  on("state.get" as "session.root", (_$, event) => {
    const { plugin } = event as unknown as { plugin: string };
    if (plugin === "engine") return fails("state.get engine") ?? { value: { value: world.plugins, version: 1 } as never };
    return fails("state.get") ?? { value: { ...state } as never };
  });
  on("state.set" as "session.root", (_$, event) => {
    const { value, ifVersion } = event as unknown as { value: unknown; ifVersion?: number };
    const failed = fails("state.set");
    if (failed) return failed;
    const isStale = ifVersion !== undefined && ifVersion !== state.version;
    if (isStale || world.broken.has("state.set, told")) {
      return { value: { isSet: false, version: state.version } as never };
    }
    state = { value, version: state.version + 1 };
    return { value: { isSet: true, version: state.version } as never };
  });
  on("fs.stat", (_$, event) => {
    const failed = fails("fs.stat");
    if (failed) return failed;
    if (event.path === "/usr/bin/osascript" && world.machine === undefined) return { deny: `stat ${event.path} failed: ENOENT` };
    const file = event.path === "/usr/bin/osascript" ? "a program" : world.files[event.path];
    const landsAt = world.links[event.path] ?? event.path;
    const isFolder =
      world.folders[landsAt] !== undefined ||
      event.path.endsWith("/.claude") &&
      Object.entries(world.files).some(([path, at]) => at !== undefined && path.startsWith(`${event.path}/`));
    if (file === undefined && !isFolder) return { deny: `stat ${event.path} failed: ENOENT` };
    if (file === "hidden") return { deny: `stat ${event.path} failed: EACCES` };
    const kind = typeof file === "string" ? (KINDS[file] ?? "file") : file === undefined ? "dir" : "file";
    // Asked to resolve, Claude Code adds where the path lands, unless it is nowhere.
    const target = event.path in world.links ? world.links[event.path] : event.path;
    const { resolve } = event as { resolve?: boolean };
    const landing = resolve && file !== "dead link" && target ? { realPath: target } : {};
    return { value: { kind, size: 1, mtimeMs: 0, isLink: file === "dead link" || event.path in world.links, ...landing } };
  });
  on("fs.read", (_$, event) => {
    world.onCall?.("fs.read");
    const file = world.files[event.path];
    if (file === undefined) return { deny: `read ${event.path} failed: ENOENT` };
    if (file === "unreadable") return { deny: `read ${event.path} failed: EACCES` };
    return { value: typeof file === "string" ? file : JSON.stringify(file) };
  });
  on("store.get", (_$, event) => fails("store.get") ?? { value: world.store[event.key] });
  on("store.set", (_$, event) => {
    const failed = fails("store.set");
    if (failed) return failed;
    world.store[event.key] = event.value;
    return { value: undefined };
  });
  on("store.delete", (_$, event) => {
    const failed = fails("store.delete");
    if (failed) return failed;
    delete world.store[event.key];
    return { value: undefined };
  });
  on("command.register", (_$, event) => {
    commands.push({ ...event });
    return fails("command.register") ?? { value: { command: event.name } as never };
  });
  // Only these three programs, by their full path, with nothing from the env.
  on("process.run", async (_$, { argv, init }) => {
    const [env, clear, program = "", ...args] = argv;
    expect([env, clear]).toEqual(["/usr/bin/env", "-i"]);
    expect(init?.cwd).toBe("/");
    expect(init?.env).toBeUndefined();
    expect(init?.timeoutMs).toBeGreaterThan(0);
    const failed = fails(`process.run ${program}`);
    if (failed) return failed;
    const print = (stdout: string, exitCode = 0) => ({ value: { exitCode, stdout, stderr: "" } });
    if (program === "/usr/bin/stat") {
      expect(args.slice(0, -1)).toEqual(["-f", "%i %B"]);
      const folder = world.folders[args.at(-1) ?? ""];
      return folder === undefined ? print("", 1) : print(`${folder}\n`);
    }
    if (program === "/usr/sbin/ioreg") {
      return world.machine === undefined ? { deny: "no such program" } : print(`{\n  "IOPlatformUUID" = "${world.machine}"\n}\n`);
    }
    expect(program).toBe("/usr/bin/osascript");
    dialogs.push({ argv, init: { ...init } });
    const ran = await world.touch(argv.at(-2) ?? "", argv.at(-1) ?? "");
    return ran === "reject" ? { deny: "timed out" } : print(ran.stdout, ran.exitCode);
  });
  on("session.start", (_$, { cwd }) => ({ cwd }));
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
  on("session.end", (_$, event) => ({ sessionId: event.sessionId }));
  on("session.load" as "session.root", async () => {
    await bind();
    // Only the engine may answer an id, so a test that swaps says it skipped.
    return { skip: "swapped" } as never;
  });
  on("session.compact", (_$, event) => {
    native.push({ ...event });
    return { skip: "native" };
  });

  /** Raises session.append for a row, which comes before the row is stored. */
  const raise = async (message: SessionMessage, door: string, agentId?: string) => {
    const { append } = $.session as unknown as { append: (event: object) => Promise<unknown> };
    await append({
      message: { type: message.role, role: message.role, content: [{ type: "text", text: message.text }] },
      door,
      origin: { kind: "unclassified" },
      uuid: rowId(message),
      ...(agentId ? { agentId } : {}),
    });
  };
  const transcriptLines = () => said.filter((line) => line.isTranscript).map((line) => line.text);

  return {
    world,
    requests,
    /** The Touch ID dialogs raised so far. */
    dialogs,
    /** The commands the plugin registered. */
    commands,
    /** `/engine-jev <args>`, by default as the person's Enter. Answers its text. */
    async type(args: string, origin: object = { kind: "composer" }) {
      const { run } = $.command as unknown as { run: (event: object) => Promise<{ text?: string }> };
      const { text = "" } = await run({ command: "engine-jev", args, origin, presentation: { columns: 80 } });
      for (const { text: line } of said) expect(line).not.toMatch(/PRIVATE|fixture|refused at/);
      expect(text).not.toMatch(/PRIVATE|fixture|refused at/);
      return text;
    },
    keyReads,
    /** Every text the plugin asked the host to mask. */
    masked,
    /** The transcript lines about what was sent. */
    told: () => transcriptLines().filter((text) => !OFFER.test(text)),
    /** The transcript lines that say, ahead of any send, that there can be one. */
    offers: () => transcriptLines().filter((text) => OFFER.test(text)),
    /** Something other than a prompt joins the conversation, such as a ! command:
     *  Claude Code raises session.append for it, and need not start a turn. */
    async append(text: string, agentId?: string) {
      const message = row(text);
      await raise(message, "command", agentId);
      if (!agentId) world.conversation.push(message);
    },
    /** The plugin's note about folders, as the host keeps it. */
    note: () => state.value,
    /** /clear: a new conversation, in the same session. */
    clear: () => swap("clear", [CLEAR_ROW], undefined),
    /** /resume inside this process. `joined` is what another process added to the
     *  conversation since this one left it. */
    resume: (to: Left, joined: SessionMessage[] = []) => swap("resume", [...to.rows, ...joined], to.note),
    /** /rewind to just before the newest prompt. */
    async rewind() {
      const at = world.conversation.findLastIndex((message) => keptAt.has(message));
      const prompt = world.conversation[at];
      if (!prompt) throw new Error("no prompt to rewind to");
      await swap("rewind", world.conversation.slice(0, at), keptAt.get(prompt));
    },
    /** "Summarize from here" on the newest prompt: the summary takes the place of
     *  what follows, behind the rows that stay. No session.load comes with it. */
    async summarize() {
      const summary = row("PRIVATE summary");
      await raise(summary, "compaction");
      const at = world.conversation.findLastIndex((message) => keptAt.has(message));
      world.conversation = [...world.conversation.slice(0, at), summary];
    },
    /** One turn. The prompt is in the conversation before turn.start runs. */
    async turn(during?: () => void) {
      const prompt = row("PRIVATE prompt");
      keptAt.set(prompt, kept);
      await raise(prompt, "prompt");
      world.conversation.push(prompt);
      await $.turn.start({ text: "PRIVATE prompt", turnId: "t" });
      during?.();
      const answer: SessionMessage = { role: "assistant", text: "PRIVATE answer", toolUses: [] };
      await raise(answer, "response");
      world.conversation.push(answer);
      await $.turn.complete({ answer: "", durationMs: 0, isAborted: false, turnId: "t", reason: "answer" });
      kept = state.value;
    },
    /** One compaction: how many requests it made, and whether it ended native. */
    async compact(trigger: (typeof TRIGGERS)[number] = "manual", messages = transcript(), agentId?: string) {
      const before = requests.length;
      const nativeBefore = native.length;
      userReads = 0;
      const toldBefore = this.told().length;
      const event = { trigger, messages, ...(agentId ? { agentId } : {}) };
      const result = await $.session.compact(event);
      // No line ever quotes the conversation, a folder, a key or a host error.
      for (const { text } of said) expect(text).not.toMatch(/PRIVATE|fixture|recent \d|src\/|toolu_|refused at/);
      const passed = native.slice(nativeBefore);
      // Native means the event went on exactly as it came, once.
      if (passed.length > 0) expect(passed).toEqual([event]);
      expect(result.skip).toBe(passed.length > 0 ? "native" : undefined);
      const sent = requests.length - before;
      // A send always leaves one line for the person, naming where it went. No
      // send leaves none.
      const lines = this.told().slice(toldBefore);
      expect(lines).toHaveLength(sent > 0 ? 1 : 0);
      for (const line of lines) expect(line).toMatch(/api\.typesafe\.ai/);
      return { sent, native: passed.length > 0, result };
    },
  };
}

/** A host whose first turn has ended: the conversation began empty, on the folder
 *  `start` names, with the plugin loaded. */
export async function begin($: Engine, on: On, start: Partial<World> = {}) {
  const claude = host($, on, start);
  await claude.turn();
  return claude;
}

export const NOTHING = { sent: 0, native: true };
export const ONCE = { sent: 1, native: false };
