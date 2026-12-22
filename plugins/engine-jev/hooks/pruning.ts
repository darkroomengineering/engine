// What engine-jev asks Jev about a transcript and what it does with the answers.
// Pure: nothing here reads settings, looks up a key or reaches the network.
//
// Adapted from fast-jev-compaction (src/state.ts, src/compact.ts and
// src/request.ts) at commit e3f262a7f4d42bd8dd32ced30d26176f7cb545b0,
// https://github.com/tamaratran/fast-jev-compaction. MIT License, Copyright (c)
// 2025. The full notice is in ../LICENSE-fast-jev-compaction.
//
// The engine runs the questions one batch at a time, so this module hands back a
// plan and takes the answers, where upstream takes a client and sends every
// batch at once.
import type { SessionMessage, ToolResultSummary, ToolUseSummary } from "claude-code";
import { isRecord } from "./snapshot";

export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
export const JEV_MODEL = "jev-latest";

/** Lowest probability that keeps a call or a result. */
const KEEP_THRESHOLD = 0.5;
/** Newest messages that are never touched; the first one never is either. */
const PRESERVE_RECENT = 6;
/** Estimated token ceilings for the state, and for the state plus questions. */
const MAX_STATE_TOKENS = 25_000;
const MAX_REQUEST_TOKENS = 30_000;
/** Tokens the request envelope adds around state and questions. */
const REQUEST_OVERHEAD_TOKENS = 20;
/** Characters kept of a result whose full text is not. */
const RESULT_HEAD_CHARS = 300;
/** Below this share of characters removed, a native summary is worth more. */
export const MIN_REDUCTION = 0.25;

/** Successive caps on the serialised tool input included per call. */
const INPUT_CHARS = [1000, 200, 60] as const;
const TEXT_HEAD = 400;
const TEXT_TAIL = 150;

const STATE_CONTEXT =
  "A coding assistant conversation is being compacted to free context. `history` is the whole conversation so far, oldest first; tool outputs are replaced by a short `result` note and long texts may be abridged. Each question asks whether one tool call, or the full output of that call, still needs to stay in the history verbatim. Whatever is not kept is deleted permanently, but the assistant can always re-run a tool or re-read a file.";

/** A reason to compact natively. Its message is a fixed phrase: it never quotes
 *  the conversation, a reply, a path or a host error. */
export class PruningFailure extends Error {}

/** A tool call paired with its result. `id` is its name in the state (`t1`). */
export type ToolCall = {
  id: string;
  toolUseId: string;
  tool: string;
  input: Record<string, unknown>;
  callIndex: number;
  resultChars: number;
  isError: boolean;
  /** In the first or the newest preserved messages, so never asked about. */
  pinned: boolean;
};

type HistoryEntry = {
  i: number;
  role: SessionMessage["role"];
  text: string;
  /** One object per call, or one line per call once the state has to shrink. */
  tool_calls?: { id: string; tool: string; input: string; result: string }[] | string[];
};

type State = { context: string; goal: string; history: HistoryEntry[] };
type Questions = Record<string, { type: "noul"; instructions: string }>;

/** The requests one compaction needs: the state goes with every batch. */
export type Plan = { state: State; batches: ToolCall[][] };

/** What happens to a call that does not stay whole, by its tool_use_id. */
export type Verdicts = Map<string, "drop_result" | "drop_call">;

const TOKEN_PIECES = /[A-Za-z]+|\d+|[^\sA-Za-z\d]/g;

/**
 * Estimates tokens without a tokenizer: a word costs one token per six letters,
 * a digit half a token, any other symbol nine tenths. Upstream calibrated it to
 * land a little above the count Jev reports.
 */
export function estimateTokens(text: string): number {
  let tokens = 0;
  for (const [piece] of text.matchAll(TOKEN_PIECES)) {
    if (/^\d/.test(piece)) tokens += piece.length / 2;
    else if (/^[A-Za-z]/.test(piece)) tokens += 1 + Math.floor((piece.length - 1) / 6);
    else tokens += 0.9;
  }
  return Math.ceil(tokens);
}

const truncate = (text: string, limit: number): string =>
  text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;

function abridge(text: string): string {
  const omitted = text.length - TEXT_HEAD - TEXT_TAIL;
  return `${text.slice(0, TEXT_HEAD)}\n[… ${omitted} chars omitted …]\n${text.slice(-TEXT_TAIL)}`;
}

const isPinned = (index: number, total: number): boolean => index === 0 || index >= total - PRESERVE_RECENT;

/** Pairs every call with its result. A call without one has nothing to drop. */
export function collectToolCalls(messages: readonly SessionMessage[]): ToolCall[] {
  const results = new Map<string, { index: number; result: ToolResultSummary }>();
  messages.forEach((message, index) => {
    for (const result of message.toolResults ?? []) results.set(result.tool_use_id, { index, result });
  });
  const calls: ToolCall[] = [];
  messages.forEach((message, callIndex) => {
    for (const tool of message.toolUses) {
      const found = results.get(tool.tool_use_id);
      if (!found) continue;
      calls.push({
        id: `t${calls.length + 1}`,
        toolUseId: tool.tool_use_id,
        tool: tool.tool,
        input: tool.input,
        callIndex,
        resultChars: found.result.text.length,
        isError: found.result.isError,
        pinned: isPinned(callIndex, messages.length) || isPinned(found.index, messages.length),
      });
    }
  });
  return calls;
}

/** One call as a single line, for when the structured form is too costly. */
function callLine(call: ToolCall): string {
  const input = Object.entries(call.input)
    .map(([key, value]) => {
      const text = typeof value === "string" ? value : truncate(JSON.stringify({ [key]: value }), 200);
      return `${key}=${text.replace(/\s+/g, " ")}`;
    })
    .join(" ");
  return `${call.id} ${call.tool} ${truncate(input, INPUT_CHARS[2])} → ${call.isError ? "error" : "ok"} ${call.resultChars}ch`;
}

function historyEntries(
  messages: readonly SessionMessage[],
  byMessage: ReadonlyMap<number, ToolCall[]>,
  inputChars: number,
): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  messages.forEach((message, i) => {
    const toolCalls = (byMessage.get(i) ?? []).map((call) => ({
      id: call.id,
      tool: call.tool,
      input: truncate(JSON.stringify(call.input), inputChars),
      result: `${call.isError ? "error" : "ok"}, ${call.resultChars} chars (omitted)`,
    }));
    if (message.text.trim().length === 0 && toolCalls.length === 0) return;
    const entry: HistoryEntry = { i, role: message.role, text: message.text };
    if (toolCalls.length > 0) entry.tool_calls = toolCalls;
    entries.push(entry);
  });
  return entries;
}

/** Folds runs of adjacent call-only entries into one, so the cost of an entry
 *  is paid once per run. The call lines keep their ids. */
function mergeCallRuns(history: readonly HistoryEntry[], total: number): HistoryEntry[] {
  const lines = (entry: HistoryEntry): string[] | undefined => {
    if (isPinned(entry.i, total) || entry.text.length > 0) return undefined;
    return entry.tool_calls?.every((call) => typeof call === "string") ? entry.tool_calls : undefined;
  };
  const merged: HistoryEntry[] = [];
  for (const entry of history) {
    const previous = merged.at(-1);
    const own = lines(entry);
    const before = previous && previous.role === entry.role ? lines(previous) : undefined;
    if (previous && own && before) previous.tool_calls = [...before, ...own];
    else merged.push({ ...entry });
  }
  return merged;
}

/** The last three prompts a person typed, as the task the state names. */
function goalOf(messages: readonly SessionMessage[]): string {
  return messages
    .filter((m) => m.role === "user" && m.text.trim().length > 0 && (m.toolResults ?? []).length === 0)
    .slice(-3)
    .map((m) => truncate(m.text, 500))
    .join("\n");
}

/**
 * The whole conversation as Jev's state, shrunk in stages until it fits: tool
 * inputs are truncated, long texts abridged (oldest first, pinned messages
 * last), old messages collapsed to a note, old calls shortened to one line, old
 * messages without a call left out, then runs of call-only messages folded.
 */
export function fitState(messages: readonly SessionMessage[], calls: readonly ToolCall[]): { state: State; tokens: number } {
  const byMessage = new Map<number, ToolCall[]>();
  for (const call of calls) byMessage.set(call.callIndex, [...(byMessage.get(call.callIndex) ?? []), call]);
  const stateOf = (history: HistoryEntry[]): State => ({ context: STATE_CONTEXT, goal: goalOf(messages), history });
  const cost = (entry: HistoryEntry): number => estimateTokens(JSON.stringify(entry)) + 1;
  const base = estimateTokens(JSON.stringify(stateOf([])));
  const total = (history: readonly HistoryEntry[]): number => history.reduce((sum, entry) => sum + cost(entry), base);

  let history: HistoryEntry[] = [];
  let tokens = 0;
  for (const limit of INPUT_CHARS) {
    history = historyEntries(messages, byMessage, limit);
    tokens = total(history);
    if (tokens <= MAX_STATE_TOKENS) return { state: stateOf(history), tokens };
  }

  const pinned = (entry: HistoryEntry): boolean => isPinned(entry.i, messages.length);
  const old = history.filter((entry) => !pinned(entry));
  /** Shrinks entries one at a time, and says whether the state now fits. */
  const shrink = (entries: readonly HistoryEntry[], change: (entry: HistoryEntry) => void): boolean => {
    for (const entry of entries) {
      const before = cost(entry);
      change(entry);
      tokens += cost(entry) - before;
      if (tokens <= MAX_STATE_TOKENS) return true;
    }
    return false;
  };
  const long = [...old, ...history.filter(pinned)].filter((e) => e.text.length > TEXT_HEAD + TEXT_TAIL + 40);
  const fits =
    shrink(long, (entry) => {
      entry.text = abridge(entry.text);
    }) ||
    shrink(old.filter((entry) => entry.text.length > 0), (entry) => {
      entry.text = `[… ${messages[entry.i]?.text.length ?? 0} chars omitted …]`;
    }) ||
    shrink(old.filter((entry) => entry.tool_calls), (entry) => {
      entry.tool_calls = (byMessage.get(entry.i) ?? []).map(callLine);
    });
  if (fits) return { state: stateOf(history), tokens };

  const left = new Set<HistoryEntry>();
  for (const entry of old) {
    if (entry.tool_calls) continue;
    left.add(entry);
    tokens -= cost(entry);
    if (tokens <= MAX_STATE_TOKENS) return { state: stateOf(history.filter((e) => !left.has(e))), tokens };
  }

  history = mergeCallRuns(history.filter((entry) => !left.has(entry)), messages.length);
  tokens = total(history);
  if (tokens <= MAX_STATE_TOKENS) return { state: stateOf(history), tokens };
  throw new PruningFailure("the conversation is too large to ask about");
}

/** The two questions about one call: does the call stay, does its result. */
function questionsFor(call: ToolCall): Questions {
  return {
    [`call_${call.id}`]: {
      type: "noul",
      instructions: `Tool call ${call.id} (${call.tool}) should stay in the history: knowing this call was made, with its input, still matters for what the assistant does next`,
    },
    [`result_${call.id}`]: {
      type: "noul",
      instructions: `The full output of tool call ${call.id} (${call.tool}, ${call.resultChars} chars) should stay in the history verbatim: the assistant still needs its contents and re-running the tool would not do`,
    },
  };
}

/** What to ask about a transcript, or undefined when no call can be dropped. */
export function planRequests(messages: readonly SessionMessage[]): Plan | undefined {
  const calls = collectToolCalls(messages);
  const candidates = calls.filter((call) => !call.pinned);
  if (candidates.length === 0) return undefined;
  const { state, tokens: stateTokens } = fitState(messages, calls);
  const budget = MAX_REQUEST_TOKENS - stateTokens - REQUEST_OVERHEAD_TOKENS;
  const batches: ToolCall[][] = [];
  let batchTokens = 0;
  for (const call of candidates) {
    const tokens = estimateTokens(JSON.stringify(questionsFor(call)));
    if (tokens > budget) throw new PruningFailure("the conversation leaves no room for questions");
    const batch = batches.at(-1);
    if (batch && batchTokens + tokens <= budget) {
      batch.push(call);
      batchTokens += tokens;
    } else {
      batches.push([call]);
      batchTokens = tokens;
    }
  }
  return { state, batches };
}

/** The request body for one batch. */
export function requestBody(state: State, batch: readonly ToolCall[]): string {
  const questions: Questions = Object.assign({}, ...batch.map(questionsFor));
  return JSON.stringify({ model: JEV_MODEL, state, questions });
}

/** The verdicts one reply gives on its batch. A reply that does not answer every
 *  question with a probability gives none. */
export function readVerdicts(text: string, batch: readonly ToolCall[]): Verdicts {
  const malformed = new PruningFailure("Jev sent a malformed reply");
  let reply: unknown;
  try {
    reply = JSON.parse(text);
  } catch {
    throw malformed;
  }
  const answers = isRecord(reply) ? reply.answers : undefined;
  if (!isRecord(answers)) throw malformed;
  const probability = (name: string): number => {
    const answer = Object.hasOwn(answers, name) ? answers[name] : undefined;
    const noul = isRecord(answer) ? answer.noul : undefined;
    if (typeof noul !== "number" || !(noul >= 0 && noul <= 1)) throw malformed;
    return noul;
  };
  const verdicts: Verdicts = new Map();
  for (const call of batch) {
    const keepCall = probability(`call_${call.id}`);
    const keepResult = probability(`result_${call.id}`);
    if (keepResult >= KEEP_THRESHOLD) continue;
    verdicts.set(call.toolUseId, keepCall >= KEEP_THRESHOLD ? "drop_result" : "drop_call");
  }
  return verdicts;
}

function shortened(text: string, isError: boolean): string {
  if (text.length <= RESULT_HEAD_CHARS + 120) return text;
  return `${text.slice(0, RESULT_HEAD_CHARS)}\n[engine-jev truncated ${text.length - RESULT_HEAD_CHARS} chars of this tool result${isError ? " (error)" : ""}; re-run the tool if needed]`;
}

/**
 * The conversation after the verdicts. A dropped call goes with its result, a
 * dropped result keeps its head and a note, and a message left with nothing goes
 * too. An untouched message, call or result is the engine's own object, handle
 * included; a changed one is built without the handle or the stored `result`, so
 * the engine reads the new content instead of its original.
 */
export function applyVerdicts(messages: readonly SessionMessage[], verdicts: Verdicts): SessionMessage[] {
  const kept: SessionMessage[] = [];
  for (const message of messages) {
    const toolUses = message.toolUses
      .filter((tool) => verdicts.get(tool.tool_use_id) !== "drop_call")
      .map((tool): ToolUseSummary => {
        if (!verdicts.has(tool.tool_use_id) || tool.text === undefined) return tool;
        const text = shortened(tool.text, tool.isError ?? false);
        if (text === tool.text) return tool;
        const { tool_use_id, tool: name, input } = tool;
        return { tool_use_id, tool: name, input, text, ...(tool.isError ? { isError: true as const } : {}) };
      });
    const before = message.toolResults ?? [];
    const toolResults = before
      .filter((result) => verdicts.get(result.tool_use_id) !== "drop_call")
      .map((result): ToolResultSummary => {
        if (!verdicts.has(result.tool_use_id)) return result;
        const text = shortened(result.text, result.isError);
        return text === result.text ? result : { tool_use_id: result.tool_use_id, text, isError: result.isError };
      });
    const untouched =
      toolUses.length === message.toolUses.length &&
      toolResults.length === before.length &&
      toolUses.every((tool, index) => tool === message.toolUses[index]) &&
      toolResults.every((result, index) => result === before[index]);
    if (untouched) kept.push(message);
    else if (message.text.trim().length > 0 || toolUses.length > 0 || toolResults.length > 0) {
      kept.push({
        role: message.role,
        text: message.text,
        toolUses,
        ...(toolResults.length > 0 ? { toolResults } : {}),
      });
    }
  }
  return kept;
}

/** Characters of text, tool input and tool output in a conversation. */
const chars = (messages: readonly SessionMessage[]): number =>
  messages.reduce(
    (sum, message) =>
      sum +
      message.text.length +
      message.toolUses.reduce((n, tool) => n + JSON.stringify(tool.input).length, 0) +
      (message.toolResults ?? []).reduce((n, result) => n + result.text.length, 0),
    0,
  );

/** The share of characters a compaction removed, 0 to 1. */
export function reduction(before: readonly SessionMessage[], after: readonly SessionMessage[]): number {
  const total = chars(before);
  return total === 0 ? 0 : (total - chars(after)) / total;
}
