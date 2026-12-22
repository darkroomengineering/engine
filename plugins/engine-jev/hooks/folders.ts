// Which folders a conversation has been on. Consent belongs to a project, and a
// conversation that moved here still holds what was said and read elsewhere, so
// only one the plugin watched on a single folder, from its first message, may be
// sent.
//
// The note allows a send as well as stopping one: without it nothing goes out. So
// it says "one" only for a conversation seen to begin empty. It lasts with the
// transcript: a reload or a resume keeps it, and /clear starts over. Someone who
// can edit the transcript file can change it.
import type { SessionMessage } from "claude-code";
import { isRecord } from "./snapshot";
import type { Folders } from "./state";

type FolderRef = { plugin: "engine-jev"; key: "folders" };

// The repo's claude-code types predate $.state.
export type FolderEngine = {
  session: { root: () => Promise<string>; messages: () => Promise<unknown> };
  state?: {
    get: (ref: FolderRef) => Promise<{ value?: unknown; version?: number }>;
    set: (
      ref: FolderRef,
      value: Folders,
      options: { ifVersion?: number; lasts: "transcript" },
    ) => Promise<{ isSet?: boolean }>;
  };
};

/** Set while a turn is being noted, and left set when that fails: the saved note
 *  may then name one folder though the conversation was on another. */
let isUnnoted = false;

/** The row Claude Code leaves at the start of a conversation /clear began. */
const CLEAR_ROW =
  /^<command-name>\/clear<\/command-name>\s*<command-message>clear<\/command-message>\s*<command-args><\/command-args>\s*$/;

const isRow = (row: unknown): row is Pick<SessionMessage, "role" | "text"> =>
  isRecord(row) && typeof row.text === "string";

/**
 * Whether `prompt` is the first thing said. When a turn starts, Claude Code has
 * already put its prompt in the conversation as the last row, and a conversation
 * /clear began holds that command's row before it. Any other row came earlier:
 * a message, or the output of a local command or a ! command.
 */
function isFirst(messages: unknown, prompt: string): boolean {
  if (!Array.isArray(messages) || !messages.every(isRow)) return false;
  const last = messages.at(-1);
  if (last?.role !== "user" || last.text !== prompt) return false;
  return messages.slice(0, -1).every((row) => row.role === "user" && CLEAR_ROW.test(row.text));
}

/**
 * Notes the folder the session is on. `prompt` is the turn's own, given when it
 * starts; only then can a conversation be seen to begin. A turn that could not be
 * noted makes the next note "several". Throws when the host cannot answer.
 */
export async function noteFolder($: FolderEngine, prompt?: string): Promise<void> {
  const wasUnnoted = isUnnoted;
  isUnnoted = true;
  const root = await $.session.root();
  const { value, version } = await $.state!.get({ plugin: "engine-jev", key: "folders" });
  const { kind, root: noted } = isRecord(value) ? value : {};
  const isSame = kind === "several" || (kind === "one" && noted === root && !wasUnnoted);
  const isNew = value === undefined && prompt !== undefined && isFirst(await $.session.messages(), prompt);
  if (!isSame) {
    const next: Folders = isNew ? { kind: "one", root } : { kind: "several" };
    const { isSet } = await $.state!.set({ plugin: "engine-jev", key: "folders" }, next, {
      ifVersion: version,
      lasts: "transcript",
    });
    if (!isSet) return;
  }
  isUnnoted = false;
}

/** The one folder this conversation has been on, or undefined when it has been on
 *  several or that is not known. It only reads: a compaction never makes a note. */
export async function onlyFolder($: { state?: Pick<NonNullable<FolderEngine["state"]>, "get"> }): Promise<string | undefined> {
  const { value } = await $.state!.get({ plugin: "engine-jev", key: "folders" });
  if (isUnnoted || !isRecord(value) || value.kind !== "one") return undefined;
  return typeof value.root === "string" ? value.root : undefined;
}
