// engine-jev: a function-hook plugin that compacts a conversation by dropping
// the tool calls and results TypeSafe's Jev model says are no longer needed,
// keeping every message a person or Claude wrote word for word. It answers
// session.compact for all four triggers and never requests a compaction itself:
// compaction-trigger owns that.
//
// PRIVACY: a compaction sends the conversation's messages, tool names and tool
// inputs to api.typesafe.ai, with each tool result replaced by its length and the
// credentials Claude Code recognizes masked. That happens only while the project's
// own settings files turn on both this plugin and CC_TYPESAFE_PROJECT and nothing
// else forbids it (see ./consent.ts), for the main conversation, when it has been
// on this folder alone (see ./folders.ts). The check runs before the key is looked
// up and again before every request. In every other case, and on any failure, the
// event passes on unchanged and Claude Code compacts natively. Every compaction
// that sent something says so in the transcript, and so does the first turn from
// which one could. See docs/hooks-reference.md "engine-jev".
//
// The plugin reads no options: a key or a consent stored in one is ignored.
import type { On, Register, SessionMessage } from "claude-code";
import { maySend } from "./consent";
import { type FolderEngine, isFrom, leaveConversation, noteFolder, noteRow } from "./folders";
import { type MaskEngine, maskMessages } from "./masking";
import {
  applyVerdicts,
  JEV_ENDPOINT,
  MIN_REDUCTION,
  type Plan,
  planRequests,
  PruningFailure,
  readVerdicts,
  reduction,
  requestBody,
  type Verdicts,
} from "./pruning";
import { type ConsentEngine, isRecord } from "./snapshot";

/** How long one request may take before the host cancels it. */
export const REQUEST_TIMEOUT_MS = 10_000;

// The repo's claude-code types predate two of $.http.fetch's options.
type SendEngine = Omit<ConsentEngine, "state" | "session"> &
  MaskEngine & {
    session: ConsentEngine["session"] & FolderEngine["session"];
    http: {
      fetch: (
        url: string,
        init: {
          method: string;
          headers: Record<string, string>;
          body: string;
          timeoutMs: number;
          redirect: "manual";
        },
      ) => Promise<{ status: number; ok: boolean; text: string }>;
    };
    state?: { get: NonNullable<FolderEngine["state"]>["get"] & NonNullable<ConsentEngine["state"]>["get"] };
  };

/** Returns when a send is approved right now, and throws when it is not. A person who
 *  removes or replaces their key means the one in use to stop, so a send with `key`
 *  needs user settings to hold it still. */
async function approve($: SendEngine, key?: string): Promise<void> {
  const root = await $.session.root();
  if (!(await isFrom($, root))) throw new PruningFailure("this conversation is not known to be from this folder alone");
  // Last, so nothing else is awaited between the settings and the request.
  const consent = await maySend($);
  if (consent.kind !== "granted") throw new PruningFailure(consent.reason);
  if (consent.root !== root) throw new PruningFailure("the session moved to another folder");
  if (key !== undefined && consent.userKey !== key) throw new PruningFailure("the key in user settings was removed or changed");
}

/** The TypeSafe key, from the user's settings alone. Merged settings can hold a
 *  project's key in its place, and so can the process env: Claude Code writes
 *  settings into it, and those of a folder the session has left stay there. */
async function typesafeKey($: Pick<SendEngine, "settings">): Promise<string> {
  const settings = await $.settings.read({ source: "user" });
  const key = isRecord(settings) && isRecord(settings.env) ? settings.env.TYPESAFE_API_KEY : undefined;
  if (typeof key !== "string" || key.length === 0) throw new PruningFailure("user settings hold no TypeSafe key");
  return key;
}

/** What Jev is asked about, with credentials masked. */
async function plan($: MaskEngine, messages: readonly SessionMessage[]): Promise<Plan> {
  const masked = await maskMessages($, messages).catch(() => undefined);
  if (!masked) throw new PruningFailure("the conversation could not be masked");
  const planned = planRequests(masked);
  if (!planned) throw new PruningFailure("there is no old tool call to drop");
  return planned;
}

/** How many requests a compaction has made, kept when it fails. */
type Tally = { requests: number };

/**
 * The conversation without what Jev lets go. Throws when it must not or cannot
 * be sent, or when too little would go. Batches run one after another, so a
 * consent or a key withdrawn between two of them stops the rest.
 */
async function prune(
  $: SendEngine,
  messages: readonly SessionMessage[],
  signal: AbortSignal,
  tally: Tally,
): Promise<{ messages: SessionMessage[]; removed: number }> {
  await approve($);
  const { state, batches } = await plan($, messages);
  const key = await typesafeKey($);
  const verdicts: Verdicts = new Map();
  for (const batch of batches) {
    const body = requestBody(state, batch);
    await approve($, key);
    // Claude Code has gone on without this hook: nothing would use the answer.
    if (signal.aborted) throw new PruningFailure("Claude Code stopped waiting for it");
    tally.requests++;
    // The only network call in this plugin. Nothing may be awaited between the
    // check above and here. A redirect would carry the conversation elsewhere.
    const reply = await $.http.fetch(JEV_ENDPOINT, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body,
      timeoutMs: REQUEST_TIMEOUT_MS,
      redirect: "manual",
    });
    if (!reply.ok) throw new PruningFailure(`Jev answered with status ${reply.status}`);
    for (const [id, verdict] of readVerdicts(reply.text, batch)) verdicts.set(id, verdict);
  }
  // The verdicts apply to the conversation itself, not to its masked copy.
  const pruned = applyVerdicts(messages, verdicts);
  const removed = reduction(messages, pruned);
  if (removed < MIN_REDUCTION) throw new PruningFailure("too little would be dropped");
  return { messages: pruned, removed };
}

/** Whether an event belongs to a subagent. Its transcript is its own, perhaps from
 *  another folder, and the session's consent says nothing about it. The repo's
 *  claude-code types predate the field on these events. */
const isSubagent = (event: object): boolean => "agentId" in event && event.agentId !== undefined;

// The repo's claude-code types predate these two events.
type OnNewer = (
  name: "session.append" | "session.load",
  hook: ($: FolderEngine, event: object, next: (event: object) => Promise<unknown>) => Promise<unknown>,
) => unknown;

/** Whether a send would be approved right now. */
const canSend = ($: SendEngine): Promise<boolean> =>
  approve($).then(
    () => true,
    () => false,
  );

const OFFER =
  'engine-jev: this project can send this conversation to api.typesafe.ai when it compacts. To turn that off for yourself, set "CC_TYPESAFE_PROJECT": "0" under "env" in .claude/settings.local.json';

export const register: Register = (on: On) => {
  /** The conversation whose person has been told it can be sent, as noteFolder
   *  counts them. A reload tells them again. */
  let toldIn = 0;

  // A turn is what puts a folder's content in the conversation, so the folder is
  // noted at both ends of each. A failure must not hold up the turn; noteFolder
  // remembers it, and nothing is sent until the conversation is cleared.
  on("turn.start", async ($, event, next) => {
    if (isSubagent(event)) return next(event);
    const conversation = await noteFolder($, event.text).catch(() => toldIn);
    // Asked again each turn until it can: consent or the organization's answer may
    // arrive after the first.
    if (conversation !== toldIn && (await canSend($))) {
      toldIn = conversation;
      $.ui.log(OFFER);
    }
    return next(event);
  });
  on("turn.complete", async ($, event, next) => {
    if (!isSubagent(event)) await noteFolder($).catch(() => undefined);
    return next(event);
  });

  // What joins between turns, such as a ! command, can come from another folder.
  (on as unknown as OnNewer)("session.append", async ($, event, next) => {
    if (!isSubagent(event)) await noteRow($);
    return next(event);
  });

  // Claude Code can cut session.end short before this plugin's hook runs. A row that
  // joins between the first reset and the swap is taken for the newest, so a second
  // one follows the swap.
  (on as unknown as OnNewer)("session.load", async (_$, event, next) => {
    leaveConversation();
    try {
      return await next(event);
    } finally {
      leaveConversation();
    }
  });
  on("session.end", async (_$, event, next) => {
    leaveConversation();
    return next(event);
  });

  on("session.compact", async ($, event, next) => {
    if (isSubagent(event)) return next(event);
    const tally: Tally = { requests: 0 };
    const sent = () => `engine-jev: sent ${tally.requests} request(s) to api.typesafe.ai`;
    try {
      const { messages, removed } = await prune($, event.messages, next.signal, tally);
      $.ui.log(
        `${sent()}; kept ${messages.length} of ${event.messages.length} messages without a summary, ${Math.round(removed * 100)}% smaller`,
      );
      return { messages };
    } catch (error) {
      // Only a PruningFailure's own phrase is logged: a host error can quote a
      // path or a request.
      const why = error instanceof PruningFailure ? error.message : "the check or the request failed or timed out";
      // What left the machine is told in the transcript, however it ended.
      if (tally.requests > 0) $.ui.log(`${sent()}, but Claude Code compacts natively: ${why}`);
      else $.ui.log(`engine-jev: native compaction; ${why}`, { to: "debug" });
      return next(event);
    }
  });
};
