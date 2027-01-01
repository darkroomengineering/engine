#!/usr/bin/env bun
// PreToolUse hook (matcher: Bash|Edit|Write) — surfaces up to 3 team-knowledge
// notes whose slug/tags match the tool's command or edited file, once per
// note per session. Reads the TTL-cached index written by
// refresh-knowledge-index.ts; never does network I/O itself.
//
// Fail-open contract: any error (missing cache, unparseable payload, state
// write failure) → exit silently, never block the tool call. Ranking is pure
// and lives in ../lib/knowledge-hint.ts so it's testable without spawning.
//
// Delivery: plain stdout on PreToolUse never reaches the model — the hint is
// emitted via hookSpecificOutput.additionalContext (see hook-runtime.ts).

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { type HookIO, processIO, readState, runHook, writeState } from "../lib/hook-runtime.ts";
import { followsNullaFrom, MAX_SHOWN, repoNamesFrom, scoreNotes } from "../lib/knowledge-hint.ts";
import { type KnowledgeNote, readKnowledgeIndex } from "../lib/knowledge-index.ts";
import { isSafeSessionId } from "../lib/session-ledger.ts";

const HINT_STATE_FILE = "knowledge-hints.json";
const MAX_TRACKED_SESSIONS = 30;
const GIT_TIMEOUT_MS = 500;
const MAX_HAYSTACK_CHARS = 20_000;

interface HintState {
  sessions: Record<string, string[]>;
}

type ToolInput = {
  command?: string;
  file_path?: string;
  new_string?: string;
  content?: string;
};

type Payload = {
  session_id: string;
  cwd?: string;
  tool_name: string;
  tool_input: ToolInput;
};

/** Trimmed stdout of `git -C <cwd> <args>`, or "" on any failure. Async so a
 *  slow git call never blocks the event loop for sibling parallel handlers in
 *  dispatch.ts; bounded tightly with SIGKILL on timeout. */
async function gitOut(cwd: string, args: string[]): Promise<string> {
  try {
    const proc = Bun.spawn(["git", "-C", cwd, ...args], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      timeout: GIT_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const stdout = await new Response(proc.stdout).text();
    const exit = await proc.exited;
    return exit === 0 ? stdout.trim() : "";
  } catch {
    return "";
  }
}

/** Lazily resolve and memoize the git toplevel for `cwd`, or "" outside a repo.
 *  Shared by repo-name and Nulla checks so `rev-parse` runs at most once per
 *  invocation. */
function toplevelResolver(cwd: string): () => Promise<string> {
  let pending: Promise<string> | undefined;
  return () => {
    pending ??= gitOut(cwd, ["rev-parse", "--show-toplevel"]);
    return pending;
  };
}

// The Nulla declaration sits in the first lines of AGENTS.md.
const AGENTS_MD_READ_BYTES = 16_384;

/** The first bytes of a regular file, or "" for anything else. Opened
 *  nonblocking so a FIFO named AGENTS.md cannot stall the hook. */
function readHead(path: string): string {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return "";
    const buf = Buffer.alloc(AGENTS_MD_READ_BYTES);
    const read = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, read).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Build the capped haystack for a tool call — the fields the hint should
 *  search, concatenated. Unknown tool names produce an empty haystack. */
function buildHaystack(toolName: string, input: ToolInput): string {
  switch (toolName) {
    case "Bash":
      return (input.command ?? "").slice(0, MAX_HAYSTACK_CHARS);
    case "Edit": {
      const head = input.file_path ?? "";
      if (head.length >= MAX_HAYSTACK_CHARS) return head.slice(0, MAX_HAYSTACK_CHARS);
      return `${head} ${(input.new_string ?? "").slice(0, MAX_HAYSTACK_CHARS - head.length - 1)}`;
    }
    case "Write": {
      const head = input.file_path ?? "";
      if (head.length >= MAX_HAYSTACK_CHARS) return head.slice(0, MAX_HAYSTACK_CHARS);
      return `${head} ${(input.content ?? "").slice(0, MAX_HAYSTACK_CHARS - head.length - 1)}`;
    }
    default:
      return "";
  }
}

/** Append `notes` to the session's shown-list and prune the map to the
 *  MAX_TRACKED_SESSIONS most recently written sessions (insertion order —
 *  delete then reinsert the current key so it's always last/newest). */
function updateHintState(state: HintState, sessionId: string, notes: KnowledgeNote[]): HintState {
  const sessions = { ...state.sessions };
  const prior = sessions[sessionId] ?? [];
  delete sessions[sessionId];
  const keys = Object.keys(sessions);
  while (keys.length >= MAX_TRACKED_SESSIONS) {
    const oldest = keys.shift();
    if (oldest === undefined) break;
    delete sessions[oldest];
  }
  sessions[sessionId] = [...prior, ...notes.map((n) => n.name)];
  return { sessions };
}

function parseHintState(raw: unknown): HintState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { sessions: {} };
  const rawSessions = (raw as Record<string, unknown>).sessions;
  if (!rawSessions || typeof rawSessions !== "object" || Array.isArray(rawSessions)) {
    return { sessions: {} };
  }
  const sessions: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(rawSessions)) {
    if (!Array.isArray(v) || !v.every((item) => typeof item === "string")) {
      return { sessions: {} };
    }
    sessions[k] = v;
  }
  return { sessions };
}

function formatMessage(notes: KnowledgeNote[]): string {
  const lines = [
    "[team-knowledge] Notes that may apply to this step:",
    ...notes.map((n) => `  - ${n.kind}: ${n.name} — ${n.hook}`),
  ];
  return lines.join("\n");
}

export async function main(io: HookIO = processIO): Promise<void> {
  const input = await io.hookInput<Payload>({
    session_id: "CLAUDE_SESSION_ID",
    tool_name: "TOOL_NAME",
  });

  const toolName = input.tool_name ?? "";
  if (toolName !== "Bash" && toolName !== "Edit" && toolName !== "Write") return;

  const index = await readKnowledgeIndex();
  if (!index || index.notes.length === 0) return;

  const haystack = buildHaystack(toolName, input.tool_input ?? {});
  if (!haystack.trim()) return;

  const sessionId = isSafeSessionId(input.session_id) ? input.session_id : "unknown";

  const state = await readState<unknown>(HINT_STATE_FILE, { sessions: {} });
  const safeState: HintState = parseHintState(state);
  const shown = new Set(safeState.sessions[sessionId] ?? []);

  const qualifying = scoreNotes(index.notes, haystack, shown);
  if (qualifying.length === 0) return;

  const cwd = input.cwd ?? process.cwd();
  const getToplevel = toplevelResolver(cwd);

  // Resolve repo scope and Nulla status asynchronously and lazily — only when
  // a qualifying note actually needs them — so git spawns never block the
  // event loop for sibling parallel handlers in dispatch.ts.
  let repoNames: ReadonlySet<string> = new Set();
  if (qualifying.some(({ note }) => (note.scope?.length ?? 0) > 0)) {
    const [originUrl, toplevel] = await Promise.all([
      gitOut(cwd, ["remote", "get-url", "origin"]),
      getToplevel(),
    ]);
    repoNames = repoNamesFrom(originUrl, toplevel);
  }
  const afterScope = qualifying.filter(
    ({ note }) => !note.scope?.length || note.scope.some((repo) => repoNames.has(repo)),
  );
  if (afterScope.length === 0) return;

  let isNulla = false;
  if (afterScope.some(({ note }) => (note.stack?.length ?? 0) > 0)) {
    const root = (await getToplevel()) || cwd;
    isNulla = followsNullaFrom(readHead(join(root, "AGENTS.md")));
  }

  const matched = afterScope
    .filter(({ note }) => !note.stack?.length || !isNulla)
    .sort((a, b) => b.score - a.score || a.note.name.localeCompare(b.note.name))
    .slice(0, MAX_SHOWN)
    .map(({ note }) => note);
  if (matched.length === 0) return;

  io.context("PreToolUse", formatMessage(matched));

  // Read-modify-write without a lock: two hooks racing on the same session can
  // both miss the other's write, and a note then surfaces twice. Accepted: the
  // cost is one duplicate advisory line, and a lock would add a blocking wait
  // to every Bash/Edit call.
  const next = updateHintState(safeState, sessionId, matched);
  await writeState(HINT_STATE_FILE, next).catch(() => {});
}

if (import.meta.main) await runHook(main);
