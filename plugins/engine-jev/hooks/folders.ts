// Which folders a conversation has been on. Consent belongs to a project, and a
// conversation that moved here still holds what was said and read elsewhere, so
// only one the plugin watched on a single folder, from its first message, may be
// sent.
//
// The note allows a send as well as stopping one: without it nothing goes out. So
// it says "one" only for a conversation seen to begin empty. It lasts with the
// transcript: a reload or a resume keeps it, and /clear starts over. Someone who
// can edit the transcript file can change it.
//
// The plugin does not see everything. Claude Code unloads it in a project that does
// not enable it, and loads it anew when the session comes back. So the note names
// the newest row the plugin knows, and a new load trusts it only when no row came
// after that one.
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

/** Whether this load of the plugin knows every row since the note. Once it does,
 *  it goes on to see each one join. */
let isCaughtUp = false;

type Row = Pick<SessionMessage, "role" | "text"> & { uuid: string };
const isRow = (row: unknown): row is Row =>
  isRecord(row) && typeof row.text === "string" && typeof row.uuid === "string";

/**
 * Whether `prompt` is the first thing said, given the newest three rows. When a turn
 * starts, Claude Code has already put its prompt in the conversation as the last
 * row, and a conversation /clear began holds that command's row before it. Any other
 * row came earlier: a message, or the output of a local command or a ! command.
 */
function isFirst(rows: readonly Row[], prompt: string): boolean {
  const newest = rows.at(-1);
  if (newest?.role !== "user" || newest.text !== prompt) return false;
  return rows.slice(0, -1).every((row) => row.role === "user" && CLEAR_ROW.test(row.text));
}

/** Whether a saved note says this conversation has been on `root` alone, and nothing
 *  joined it that the note and this load both missed. */
async function isOnlyOn($: Pick<FolderEngine, "session">, note: unknown, root: string): Promise<boolean> {
  if (!isRecord(note) || note.kind !== "one" || note.root !== root || typeof note.last !== "string") return false;
  if (isCaughtUp) return true;
  // Anything but a list means the row is gone, as after a compaction elsewhere.
  const since = await $.session.messages({ after: note.last });
  isCaughtUp = Array.isArray(since) && since.length === 0;
  return isCaughtUp;
}

/**
 * Notes the folder the session is on. `prompt` is the turn's own, given when it
 * starts; only then can a conversation be seen to begin, and the answer is whether
 * it did. A turn or a row that could not be noted makes the next note "several".
 * Throws when the host cannot answer.
 */
export async function noteFolder($: FolderEngine, prompt?: string): Promise<boolean> {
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
    if (!isSet) return false;
  }
  if (isNew) isCaughtUp = true;
  // Only what this note took in: a row may have failed while it was written.
  unnoted -= missing + 1;
  return isNew;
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
    const { isSet } = await $.state!.set({ plugin: "engine-jev", key: "folders" }, { kind: "several" }, {
      ifVersion: version,
      lasts: "transcript",
    });
    if (!isSet) unnoted++;
  } catch {
    unnoted++;
  }
}

/** Whether this conversation is known to have been on `root` alone. It only reads: a
 *  compaction never makes a note. */
export async function isFrom($: { session: FolderEngine["session"]; state?: Pick<NonNullable<FolderEngine["state"]>, "get"> }, root: string): Promise<boolean> {
  const { value } = await $.state!.get({ plugin: "engine-jev", key: "folders" });
  return unnoted === 0 && (await isOnlyOn($, value, root));
}
