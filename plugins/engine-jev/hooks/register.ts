// engine-jev: a function-hook plugin that compacts a conversation by dropping
// the tool calls and results TypeSafe's Jev model says are no longer needed,
// keeping every message a person or Claude wrote word for word. It answers
// session.compact for all four triggers and never requests a compaction itself:
// compaction-trigger owns that.
//
// PRIVACY: a compaction sends the conversation's messages, tool names and tool
// inputs to api.typesafe.ai, with each tool result replaced by its length. That
// happens only while the project's own settings files turn on both this plugin
// and CC_TYPESAFE_PROJECT (see ./consent.ts). The check runs before the key is
// looked up and again before every request. In every other case, and on any
// failure, the event passes on unchanged and Claude Code compacts natively.
// See docs/hooks-reference.md "engine-jev".
//
// The plugin reads no options: a key or a consent stored in one is ignored.
import type { On, Register, SessionMessage } from "claude-code";
import { type ConsentEngine, isRecord, maySend } from "./consent";
import {
  applyVerdicts,
  JEV_ENDPOINT,
  MIN_REDUCTION,
  planRequests,
  PruningFailure,
  readVerdicts,
  reduction,
  requestBody,
  type Verdicts,
} from "./pruning";

/** How long one request may take before the host cancels it. */
export const REQUEST_TIMEOUT_MS = 10_000;

/** The folders this conversation has been on: one, or more than one. */
type Folders = { kind: "one"; root: string } | { kind: "several" };

type FolderRef = { plugin: "engine-jev"; key: "folders" };
type PluginsRef = { plugin: "engine"; key: "plugins" };

// The repo's claude-code types predate $.state and two of $.http.fetch's options.
type SendEngine = Omit<ConsentEngine, "state"> & {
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
  state?: {
    get: (ref: FolderRef | PluginsRef) => Promise<{ value?: unknown; version?: number }>;
    set: (
      ref: FolderRef,
      value: Folders,
      options: { ifVersion?: number; lasts: "transcript" },
    ) => Promise<{ isSet?: boolean }>;
  };
};

/**
 * Notes the folder the session is on and answers it, or undefined when this
 * conversation has been on another one too. Consent belongs to a project, and a
 * conversation that moved here still holds what was said and read elsewhere.
 * The note lasts with the transcript: a reload or a resume keeps it, and /clear
 * starts over. It can only stop a send, never allow one.
 */
async function onlyFolder($: SendEngine): Promise<string | undefined> {
  const root = await $.session.root();
  const { value, version } = await $.state!.get({ plugin: "engine-jev", key: "folders" });
  if (isRecord(value) && value.kind === "one" && value.root === root) return root;
  // A note of any other shape counts as another folder.
  const next: Folders = value === undefined ? { kind: "one", root } : { kind: "several" };
  const { isSet } = await $.state!.set({ plugin: "engine-jev", key: "folders" }, next, {
    ifVersion: version,
    lasts: "transcript",
  });
  return isSet && next.kind === "one" ? root : undefined;
}

/** The folder a send is approved for right now; throws when there is none. */
async function approvedFolder($: SendEngine): Promise<string> {
  const root = await onlyFolder($);
  if (root === undefined) throw new PruningFailure("this conversation has been on more than one folder");
  // Last, so nothing else is awaited between the settings and the request.
  const consent = await maySend($);
  if (consent.kind !== "granted") throw new PruningFailure(consent.reason);
  if (consent.root !== root) throw new PruningFailure("the session moved to another folder");
  return root;
}

/** The TypeSafe key, from the settings and then the process env: a session
 *  started before a key rotation still has the old one in its env. */
async function typesafeKey($: Pick<SendEngine, "settings" | "env">): Promise<string> {
  const settings = await $.settings.read();
  const env = isRecord(settings) && isRecord(settings.env) ? settings.env : {};
  const key = env.TYPESAFE_API_KEY || (await $.env.get("TYPESAFE_API_KEY"));
  if (typeof key !== "string" || key.length === 0) throw new PruningFailure("no TypeSafe key is configured");
  return key;
}

/**
 * The conversation without what Jev lets go. Throws when it must not or cannot
 * be sent, or when too little would go. Batches run one after another, so a
 * consent withdrawn between two of them stops the rest.
 */
async function prune(
  $: SendEngine,
  messages: readonly SessionMessage[],
  signal: AbortSignal,
): Promise<{ messages: SessionMessage[]; requests: number; removed: number }> {
  const root = await approvedFolder($);
  const plan = planRequests(messages);
  if (!plan) throw new PruningFailure("there is no old tool call to drop");
  const key = await typesafeKey($);
  const verdicts: Verdicts = new Map();
  for (const batch of plan.batches) {
    const body = requestBody(plan.state, batch);
    if ((await approvedFolder($)) !== root) throw new PruningFailure("the session moved to another folder");
    // Claude Code has gone on without this hook: nothing would use the answer.
    if (signal.aborted) throw new PruningFailure("the compaction was abandoned");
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
  const pruned = applyVerdicts(messages, verdicts);
  const removed = reduction(messages, pruned);
  if (removed < MIN_REDUCTION) throw new PruningFailure("too little would be dropped");
  return { messages: pruned, requests: plan.batches.length, removed };
}

export const register: Register = (on: On) => {
  // A turn is what puts a folder's content in the conversation, so the folder is
  // noted at both ends of each. A failure here must not hold up the turn; the
  // compaction notes the folder again and sends nothing when it cannot.
  on("turn.start", async ($, event, next) => {
    await onlyFolder($).catch(() => undefined);
    return next(event);
  });
  on("turn.complete", async ($, event, next) => {
    await onlyFolder($).catch(() => undefined);
    return next(event);
  });

  on("session.compact", async ($, event, next) => {
    let pruned: Awaited<ReturnType<typeof prune>>;
    try {
      pruned = await prune($, event.messages, next.signal);
    } catch (error) {
      // Only a PruningFailure's own phrase is logged: a host error can quote a
      // path or a request.
      const why = error instanceof PruningFailure ? error.message : "the check or the request failed or timed out";
      $.ui.log(`engine-jev: native compaction; ${why}`, { to: "debug" });
      return next(event);
    }
    const { messages, requests, removed } = pruned;
    $.ui.log(
      `engine-jev: kept ${messages.length} of ${event.messages.length} messages without a summary, ${Math.round(removed * 100)}% smaller, ${requests} request(s) to Jev`,
    );
    return { messages };
  });
};
