// Which folders a conversation has been on. Consent belongs to a project, and a
// conversation that moved here still holds what was said and read elsewhere, so
// only one the plugin watched on a single folder, from its first message, may be
// sent.
//
// The note allows a send as well as stopping one: without it nothing goes out. So
// it says "one" only for a conversation seen to begin empty. It lasts with the
// transcript: a reload or a resume keeps it, a rewind puts back an older one, and
// /clear starts over. Someone who can edit the transcript file can change it.
//
// The plugin does not see everything. Claude Code unloads it in a project that does
// not enable it, and loads it anew when the session comes back, as a resume in a new
// process does. A resume or a rewind inside a running process loads nothing: it swaps
// the conversation and its note beneath the plugin. So the note names the newest row
// the plugin knows, and unless that is the row this load is at, the note counts only
// when no row came after it. Leaving a conversation forgets that row.
import type { SessionMessage } from "claude-code";
import { isRecord } from "./snapshot";
import type { Folders } from "./state";

type FolderRef = { plugin: "engine-jev"; key: "folders" };

// The repo's claude-code types predate $.state.
export type FolderEngine = {
  session: { root: () => Promise<string>; messages: (range: { last: number } | { after: string }) => Promise<unknown> };
  state?: {
    get: (ref: FolderRef) => Promise<{ value?: unknown; version?: number }>;
    set: (
      ref: FolderRef,
      value: Folders,
      options: { ifVersion?: number; lasts: "transcript" },
    ) => Promise<{ isSet?: boolean }>;
  };
};

/** How many moves the saved note may be missing: one for each turn being noted now,
 *  and one for each turn or row that could not be. While there is any, the note may
 *  name one folder though the conversation was on another. */
let unnoted = 0;

/** The row Claude Code leaves at the start of a conversation /clear began. */
const CLEAR_ROW =
  /^<command-name>\/clear<\/command-name>\s*<command-message>clear<\/command-message>\s*<command-args><\/command-args>\s*$/;

/** The `last` of the "one" note this load stored or checked itself: it has seen each
 *  row join since. Any other note is from another load or another conversation.
 *  Undefined once a row was not accounted for. */
let caughtUpTo: string | undefined;

/** How many times this load has taken up a conversation: one it saw begin, or one
 *  whose rows it had to check. */
let takenUp = 0;

/** Forgets the row this load is at: this process is leaving the conversation, and
 *  another can add to it, without the plugin, before it is resumed here. Not called
 *  when another plugin's session.end hook uses up the time that event has. */
export function leaveConversation(): void {
  caughtUpTo = undefined;
}

type Row = Pick<SessionMessage, "role" | "text"> & { uuid: string };
const isRow = (row: unknown): row is Row =>
  isRecord(row) && typeof row.text === "string" && typeof row.uuid === "string";

/**
 * Whether `prompt` is the first thing said, given the newest three rows. When a turn
 * starts, Claude Code has already put its prompt in the conversation as the last
 * row, and a conversation /clear began holds that command's one row before it. Any
 * other row came earlier: a message, or the output of a local or a ! command.
 */
function isFirst(rows: readonly Row[], prompt: string): boolean {
  const newest = rows.at(-1);
  if (newest?.role !== "user" || newest.text !== prompt) return false;
  const earlier = rows.slice(0, -1);
  return earlier.length <= 1 && earlier.every((row) => row.role === "user" && CLEAR_ROW.test(row.text));
}

/** Whether a saved note says this conversation has been on `root` alone, and nothing
 *  joined it that the note and this load both missed. */
async function isOnlyOn($: Pick<FolderEngine, "session">, note: unknown, root: string): Promise<boolean> {
  if (!isRecord(note) || note.kind !== "one" || note.root !== root || typeof note.last !== "string") return false;
  const { last } = note;
  if (last === caughtUpTo) return true;
  caughtUpTo = undefined;
  // Anything but a list means the row is gone, as after a compaction elsewhere.
  const since = await $.session.messages({ after: last });
  if (!Array.isArray(since) || since.length > 0) return false;
  caughtUpTo = last;
  takenUp++;
  return true;
}

/**
 * Notes the folder the session is on. `prompt` is the turn's own, given when it
 * starts; only then can a conversation be seen to begin. A turn or a row that could
 * not be noted makes the next note "several". Answers how many conversations this
 * load has taken up, so a caller can tell a different one. Throws when the host
 * cannot answer.
 */
export async function noteFolder($: FolderEngine, prompt?: string): Promise<number> {
  let stored: string | undefined;
  try {
    stored = await storeNote($, prompt);
  } finally {
    // Only a stored "one" is known: a note it replaced may come back.
    caughtUpTo = stored;
  }
  return takenUp;
}

/** Stores the note for noteFolder, and answers its `last` when it says "one". */
async function storeNote($: FolderEngine, prompt?: string): Promise<string | undefined> {
  const missing = unnoted;
  unnoted++;
  const root = await $.session.root();
  const { value, version } = await $.state!.get({ plugin: "engine-jev", key: "folders" });
  const newest = await $.session.messages({ last: 3 });
  const rows = Array.isArray(newest) && newest.every(isRow) ? newest : [];
  const last = rows.at(-1)?.uuid;
  const isNew = value === undefined && prompt !== undefined && isFirst(rows, prompt);
  const isOne = last !== undefined && (isNew || (missing === 0 && (await isOnlyOn($, value, root))));
  if (!isRecord(value) || value.kind !== "several") {
    const next: Folders = isOne ? { kind: "one", root, last } : { kind: "several" };
    const { isSet } = await $.state!.set({ plugin: "engine-jev", key: "folders" }, next, {
      ifVersion: version,
      lasts: "transcript",
    });
    if (!isSet) return undefined;
  }
  if (isNew) takenUp++;
  // Only what this note took in: a row may have failed while it was written.
  unnoted -= missing + 1;
  return isOne ? last : undefined;
}

/**
 * Notes that something is joining the conversation: a person can move to another
 * folder between two turns, run a ! command there and come back. It only ever
 * turns "one" into "several", and never makes a first note.
 */
export async function noteRow($: FolderEngine): Promise<void> {
  try {
    const root = await $.session.root();
    const { value, version } = await $.state!.get({ plugin: "engine-jev", key: "folders" });
    if (value === undefined || (isRecord(value) && value.kind === "several")) return;
    if (await isOnlyOn($, value, root)) return;
    // Before the write: the note this replaces may come back.
    caughtUpTo = undefined;
    const { isSet } = await $.state!.set({ plugin: "engine-jev", key: "folders" }, { kind: "several" }, {
      ifVersion: version,
      lasts: "transcript",
    });
    if (!isSet) unnoted++;
  } catch {
    caughtUpTo = undefined;
    unnoted++;
  }
}

/** Whether this conversation is known to have been on `root` alone. It only reads: a
 *  compaction never makes a note. */
export async function isFrom($: { session: FolderEngine["session"]; state?: Pick<NonNullable<FolderEngine["state"]>, "get"> }, root: string): Promise<boolean> {
  const { value } = await $.state!.get({ plugin: "engine-jev", key: "folders" });
  return unnoted === 0 && (await isOnlyOn($, value, root));
}
