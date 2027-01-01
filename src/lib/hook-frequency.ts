// Hook firing frequency from Claude Code transcripts, mapped onto the hook
// entries in config/40-hooks.json. Pure parsing and aggregation;
// src/scripts/hook-report.ts and src/scripts/hook-bench.ts do the I/O.
//
// Transcripts record what the model did, not what Claude Code fired, so every
// firing count here is derived: a hook fires once per transcript event its
// event name and matcher select. Events without a transcript record
// (Notification, CwdChanged, Task*, StopFailure, PreModelSwitch,
// PostToolBatch) map to null and are reported as not countable.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseShellCommand, scanShell, shellWords, splitPipes } from "./hook-command.ts";

// ── Hook entries ─────────────────────────────────────────────────────────────

export interface HookEntry {
  /** Script basename plus any trailing argument, e.g. "swarm-log start". */
  id: string;
  event: string;
  matcher: string | null;
  /** Permission-rule filter, e.g. "Bash(git push*)", or null. */
  filter: string | null;
  command: string;
  async: boolean;
  timeout: number | null;
  /** `"block"` when a hook that cannot start or times out blocks the action. */
  onFailure: string | null;
}

interface RawHook {
  type?: string;
  command?: string;
  if?: string;
  async?: boolean;
  timeout?: number;
  onFailure?: string;
}

interface RawGroup {
  matcher?: string;
  hooks?: RawHook[];
}

/** Flatten the `hooks` block of a settings fragment into one entry per
 *  command hook, in file order. */
export function flattenHooks(config: unknown): HookEntry[] {
  const hooks = (config as { hooks?: Record<string, RawGroup[]> } | null)?.hooks ?? {};
  const out: HookEntry[] = [];
  for (const [event, groups] of Object.entries(hooks)) {
    for (const group of groups) {
      for (const h of group.hooks ?? []) {
        if (h.type !== "command" || !h.command) continue;
        const m = h.command.match(/\/([\w-]+)\.ts"?(?:\s+(.*))?$/);
        out.push({
          id: m ? [m[1], m[2]].filter(Boolean).join(" ") : h.command,
          event,
          matcher: group.matcher ?? null,
          filter: h.if ?? null,
          command: h.command,
          async: h.async === true,
          timeout: h.timeout ?? null,
          onFailure: h.onFailure ?? null,
        });
      }
    }
  }
  return out;
}

export async function loadHookEntries(path: string): Promise<HookEntry[]> {
  return flattenHooks(JSON.parse(await readFile(path, "utf8")));
}

/** `config/40-hooks.json` in a checkout. An install under ~/.claude has no
 *  `config/`, so it reads the composed `settings.json`, which has the same
 *  `hooks` shape and holds the hooks that actually run. */
export function hooksConfigPath(root: string): string {
  const repo = join(root, "config", "40-hooks.json");
  return existsSync(repo) ? repo : join(root, "settings.json");
}

const MAX_MATCHER_CACHE = 4096;
const MAX_BASH_CACHE = 16_384;

type ToolMatcher =
  | { kind: "exact"; value: string }
  | { kind: "set"; values: Set<string> }
  | { kind: "regex"; regex: RegExp }
  | { kind: "invalid" };

const SIMPLE_TOOL_LIST_RE = /^[A-Za-z0-9_]+(?:\|[A-Za-z0-9_]+)*$/;
const toolMatcherCache = new Map<string, ToolMatcher>();

function compileToolMatcher(matcher: string): ToolMatcher {
  const cached = toolMatcherCache.get(matcher);
  if (cached !== undefined) return cached;
  let compiled: ToolMatcher;
  if (SIMPLE_TOOL_LIST_RE.test(matcher)) {
    compiled = matcher.includes("|")
      ? { kind: "set", values: new Set(matcher.split("|")) }
      : { kind: "exact", value: matcher };
  } else {
    try {
      compiled = { kind: "regex", regex: new RegExp(`^(?:${matcher})$`) };
    } catch {
      compiled = { kind: "invalid" };
    }
  }
  if (toolMatcherCache.size >= MAX_MATCHER_CACHE) toolMatcherCache.clear();
  toolMatcherCache.set(matcher, compiled);
  return compiled;
}

/** Claude Code matchers are regexes tested against the whole tool name. */
export function matchesTool(matcher: string | null, tool: string): boolean {
  if (matcher === null || matcher === "" || matcher === "*") return true;
  const compiled = compileToolMatcher(matcher);
  switch (compiled.kind) {
    case "exact":
      return tool === compiled.value;
    case "set":
      return compiled.values.has(tool);
    case "regex":
      return compiled.regex.test(tool);
    case "invalid":
      return false;
  }
}

function bashPatternSource(glob: string): { source: string; matchesExpansion: boolean } {
  const barePrefix = glob.endsWith(" *") && glob.indexOf("*") === glob.length - 1;
  const prefix = barePrefix ? glob.slice(0, -2) : glob;
  const body = prefix.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return {
    source: `${body}${barePrefix ? "(?: .*)?" : ""}`,
    matchesExpansion: /\s/.test(prefix),
  };
}

interface CompiledFilter {
  nonBashTools: Set<string>;
  bashRegex: RegExp | null;
  bashMatchesExpansion: boolean;
}

const filterCache = new Map<string, CompiledFilter>();

function compileFilter(filter: string): CompiledFilter {
  const cached = filterCache.get(filter);
  if (cached !== undefined) return cached;
  const nonBashTools = new Set<string>();
  const bashSources: string[] = [];
  let bashMatchesExpansion = false;
  for (const rule of filter.matchAll(/(\w+)\(([^)]*)\)/g)) {
    const ruleTool = rule[1] ?? "";
    if (ruleTool === "Bash") {
      const p = bashPatternSource(rule[2] ?? "");
      bashSources.push(p.source);
      if (p.matchesExpansion) bashMatchesExpansion = true;
    } else if (ruleTool) {
      nonBashTools.add(ruleTool);
    }
  }
  const bashRegex =
    bashSources.length === 0
      ? null
      : bashSources.length === 1
        ? new RegExp(`^${bashSources[0]}$`, "s")
        : new RegExp(`^(?:${bashSources.join("|")})$`, "s");
  const compiled: CompiledFilter = { nonBashTools, bashRegex, bashMatchesExpansion };
  if (filterCache.size >= MAX_MATCHER_CACHE) filterCache.clear();
  filterCache.set(filter, compiled);
  return compiled;
}

interface AnalyzedBashCommand {
  unparsed: boolean;
  normalized: string[];
  stages: string[];
  hasExpansion: boolean | null;
}

const bashCommandCache = new Map<string, AnalyzedBashCommand>();

function analyzeBashCommand(command: string): AnalyzedBashCommand {
  const cached = bashCommandCache.get(command);
  if (cached !== undefined) return cached;
  const scan = scanShell(command, { resolveCommandLookups: false });
  let analyzed: AnalyzedBashCommand;
  if (scan.unterminated || scan.readings) {
    analyzed = { unparsed: true, normalized: [], stages: [], hasExpansion: false };
  } else {
    const normalized: string[] = [];
    const stages: string[] = [];
    for (const { clean } of scan.segments) {
      for (const stage of splitPipes(clean)) {
        const { lead } = parseShellCommand(stage);
        normalized.push(lead.words.join(" "));
        stages.push(stage);
      }
    }
    analyzed = { unparsed: false, normalized, stages, hasExpansion: null };
  }
  if (bashCommandCache.size >= MAX_BASH_CACHE) bashCommandCache.clear();
  bashCommandCache.set(command, analyzed);
  return analyzed;
}

function commandHasExpansion(analyzed: AnalyzedBashCommand): boolean {
  if (analyzed.hasExpansion !== null) return analyzed.hasExpansion;
  let found = false;
  for (const stage of analyzed.stages) {
    // shellWords only marks expansion=true on an unescaped `$`.
    if (!stage.includes("$")) continue;
    const expanded: boolean[] = [];
    shellWords(stage, undefined, expanded);
    if (expanded.some(Boolean)) {
      found = true;
      break;
    }
  }
  analyzed.hasExpansion = found;
  return found;
}

function matchesCompiledBashFilter(compiled: CompiledFilter, command: string): boolean {
  const regex = compiled.bashRegex;
  if (regex === null) return false;
  const analyzed = analyzeBashCommand(command);
  if (analyzed.unparsed) return true;
  for (const norm of analyzed.normalized) {
    if (regex.test(norm)) return true;
  }
  if (!compiled.bashMatchesExpansion) return false;
  return commandHasExpansion(analyzed);
}

/** Estimate `if` firings. Claude Code checks Bash subcommands individually
 *  and runs the hook when it cannot split the command. */
export function matchesFilter(filter: string | null, tool: string, command: string): boolean {
  if (filter === null) return true;
  const compiled = compileFilter(filter);
  if (tool !== "Bash") return compiled.nonBashTools.has(tool);
  return matchesCompiledBashFilter(compiled, command);
}

// ── Transcript counts ────────────────────────────────────────────────────────

export interface ToolCall {
  tool: string;
  /** Bash command text, "" for other tools. */
  command: string;
  failed: boolean;
}

const STEERING_CONTEXT = [
  ["quota-steer", "UserPromptSubmit", /^\[quota:(?:elevated|critical|exhausted)\]/m],
  [
    "tool-cadence",
    "PostToolUse",
    /^(?:Review queue: \d+ agent results unreviewed|You committed \d+ agents' work ~\d+s after the first spawn)/m,
  ],
  ["promote-memory", "PostToolUse", /^Saved a `(?:project|feedback)` learning locally \(/m],
  ["knowledge-hint", "PreToolUse", /^\[team-knowledge\] Notes that may apply to this step:/m],
] as const;

export const STEERING_HANDLERS = [...STEERING_CONTEXT.map(([id]) => id), "ask-gate"] as const;
type SteeringHandler = (typeof STEERING_HANDLERS)[number];

export interface SessionCounts {
  id: string;
  calls: ToolCall[];
  prompts: number;
  /** Completed turns: Stop hook firings (stop_hook_summary), falling back to
   *  turn_duration records. */
  turns: number;
  compactions: number;
  subagentSpawns: number;
  /** Sum of turn_duration records, milliseconds: time the model was working. */
  activeMs: number;
  /** First to last transcript timestamp, milliseconds, idle time included. */
  spanMs: number;
  stopHooks: { command: string; durationMs: number }[];
  /** Per Stop firing: the slowest hook's durationMs. */
  stopWallMs: number[];
  steeringOutputs: Partial<Record<SteeringHandler, number>>;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
}

function blocks(content: unknown): Record<string, unknown>[] {
  return Array.isArray(content)
    ? content.map(obj).filter((b): b is Record<string, unknown> => b !== undefined)
    : [];
}

export function emptyCounts(id: string): SessionCounts {
  return {
    id,
    calls: [],
    prompts: 0,
    turns: 0,
    compactions: 0,
    subagentSpawns: 0,
    activeMs: 0,
    spanMs: 0,
    stopHooks: [],
    stopWallMs: [],
    steeringOutputs: {},
  };
}

function countSteeringOutput(attachment: Record<string, unknown>, into: SessionCounts): void {
  const bump = (id: SteeringHandler) => {
    into.steeringOutputs[id] = (into.steeringOutputs[id] ?? 0) + 1;
  };
  if (attachment.type === "hook_additional_context" && Array.isArray(attachment.content)) {
    for (const [id, event, signature] of STEERING_CONTEXT) {
      if (
        attachment.hookEvent === event &&
        attachment.content.some((text) => typeof text === "string" && signature.test(text))
      )
        bump(id);
    }
  } else if (attachment.type === "hook_blocking_error" && attachment.hookEvent === "Stop") {
    const reason = obj(attachment.blockingError)?.blockingError;
    if (
      typeof reason === "string" &&
      reason.startsWith("Your turn ends with a question in prose.")
    ) {
      bump("ask-gate");
    }
  }
}

const IS_ERROR_TRUE_RE = /^"is_error"\s*:\s*true(?![\w$])/;
const TOOL_RESULT_HEAD_RE = /^\{[^{}]*"content"\s*:\s*\[\s*\{[^{}]*"type"\s*:\s*"tool_result"/;
const TIMESTAMP_VALUE_RE = /^"timestamp"\s*:\s*"([^"\\]+)"/;

function hasIsErrorTrue(line: string): boolean {
  let idx = line.indexOf('"is_error"');
  while (idx !== -1) {
    if (IS_ERROR_TRUE_RE.test(line.slice(idx, idx + 32))) return true;
    idx = line.indexOf('"is_error"', idx + 10);
  }
  return false;
}

interface LineHead {
  type: string | undefined;
  messageOffset: number;
}

/** Scan top-level JSON keys within the first `maxScan` chars of a JSONL line to
 *  read `"type"` (and `"message"` offset for `"user"` lines) at brace depth 1.
 *  Returns `{ type: undefined, messageOffset: -1 }` whenever syntax is unusual
 *  or the keys lie past `maxScan`, letting the caller fall back to JSON.parse. */
function peekLineHead(line: string, maxScan = 1024): LineHead {
  const limit = Math.min(line.length, maxScan);
  let i = 0;
  while (i < limit && line.charCodeAt(i) <= 32) i++;
  if (i >= limit || line.charCodeAt(i) !== 123 /* { */) {
    return { type: undefined, messageOffset: -1 };
  }
  i++;
  let depth = 1;
  let type: string | undefined;
  let messageOffset = -1;
  while (i < limit) {
    const c = line.charCodeAt(i);
    if (c <= 32 || c === 44 /* , */) {
      i++;
      continue;
    }
    if (depth === 1 && c === 34 /* " */) {
      const keyStart = i + 1;
      i++;
      let hasEscape = false;
      while (i < limit) {
        const kc = line.charCodeAt(i);
        if (kc === 92 /* \ */) {
          hasEscape = true;
          i += 2;
          continue;
        }
        if (kc === 34 /* " */) break;
        i++;
      }
      if (i >= limit) break;
      const keyLen = i - keyStart;
      i++; // past closing "
      while (i < limit && line.charCodeAt(i) <= 32) i++;
      if (i >= limit || line.charCodeAt(i) !== 58 /* : */) break;
      i++; // past :
      while (i < limit && line.charCodeAt(i) <= 32) i++;
      if (i >= limit) break;

      if (
        !hasEscape &&
        keyLen === 4 &&
        line.charCodeAt(keyStart) === 116 && // t
        line.charCodeAt(keyStart + 1) === 121 && // y
        line.charCodeAt(keyStart + 2) === 112 && // p
        line.charCodeAt(keyStart + 3) === 101 // e
      ) {
        if (line.charCodeAt(i) !== 34 /* " */) return { type: undefined, messageOffset: -1 };
        const valStart = i + 1;
        i++;
        while (i < limit) {
          const vc = line.charCodeAt(i);
          if (vc === 92 /* \ */) return { type: undefined, messageOffset: -1 };
          if (vc === 34 /* " */) {
            type = line.slice(valStart, i);
            i++;
            break;
          }
          i++;
        }
        if (type === undefined) break;
        if (type !== "user" || messageOffset !== -1) return { type, messageOffset };
        continue;
      }

      const isMessage =
        !hasEscape &&
        keyLen === 7 &&
        line.charCodeAt(keyStart) === 109 && // m
        line.charCodeAt(keyStart + 1) === 101 && // e
        line.charCodeAt(keyStart + 2) === 115 && // s
        line.charCodeAt(keyStart + 3) === 115 && // s
        line.charCodeAt(keyStart + 4) === 97 && // a
        line.charCodeAt(keyStart + 5) === 103 && // g
        line.charCodeAt(keyStart + 6) === 101; // e

      const vc = line.charCodeAt(i);
      if (isMessage && vc === 123 /* { */) {
        messageOffset = i;
        if (type === "user") return { type, messageOffset };
      }

      if (vc === 34 /* " */) {
        i++;
        while (i < limit) {
          const sc = line.charCodeAt(i);
          if (sc === 92) {
            i += 2;
            continue;
          }
          if (sc === 34) {
            i++;
            break;
          }
          i++;
        }
      } else if (vc === 123 /* { */ || vc === 91 /* [ */) {
        depth++;
        i++;
      } else {
        while (i < limit) {
          const pc = line.charCodeAt(i);
          if (pc === 44 || pc === 125 || pc <= 32) break;
          i++;
        }
      }
    } else if (c === 34 /* " */) {
      i++;
      while (i < limit) {
        const sc = line.charCodeAt(i);
        if (sc === 92) {
          i += 2;
          continue;
        }
        if (sc === 34) {
          i++;
          break;
        }
        i++;
      }
    } else if (c === 123 /* { */ || c === 91 /* [ */) {
      depth++;
      i++;
    } else if (c === 125 /* } */ || c === 93 /* ] */) {
      depth--;
      i++;
      if (depth === 0) break;
    } else {
      i++;
    }
  }
  return { type, messageOffset };
}

function parseLineTimestamp(line: string): number | null {
  let entry: Record<string, unknown> | undefined;
  try {
    entry = obj(JSON.parse(line));
  } catch {
    return null;
  }
  if (typeof entry?.timestamp !== "string") return null;
  const t = Date.parse(entry.timestamp);
  return Number.isFinite(t) ? t : null;
}

/** Seed `[first, last]` from guaranteed valid JSON lines near the start and end
 *  of `text` so middle lines whose timestamps fall inside `[first, last]` can
 *  safely skip JSON.parse when they affect no other counters. */
function seedTimestampBounds(text: string): { first: number; last: number } {
  let first = Number.POSITIVE_INFINITY;
  let last = Number.NEGATIVE_INFINITY;

  // Forward probe from the start of the transcript.
  let pos = 0;
  for (let attempts = 0; attempts < 8 && pos < text.length; attempts++) {
    const idx = text.indexOf('"timestamp"', pos);
    if (idx === -1) break;
    const lineStart = text.lastIndexOf("\n", idx) + 1;
    const nl = text.indexOf("\n", idx);
    const lineEnd = nl === -1 ? text.length : nl;
    const t = parseLineTimestamp(text.slice(lineStart, lineEnd));
    if (t !== null) {
      first = Math.min(first, t);
      last = Math.max(last, t);
      break;
    }
    if (nl === -1) break;
    pos = nl + 1;
  }

  // Backward probe from the end of the transcript.
  let endPos = text.length;
  for (let attempts = 0; attempts < 8 && endPos > 0; attempts++) {
    const idx = text.lastIndexOf('"timestamp"', endPos - 1);
    if (idx === -1) break;
    const lineStart = text.lastIndexOf("\n", idx) + 1;
    const nl = text.indexOf("\n", idx);
    const lineEnd = nl === -1 ? text.length : nl;
    const t = parseLineTimestamp(text.slice(lineStart, lineEnd));
    if (t !== null) {
      first = Math.min(first, t);
      last = Math.max(last, t);
      break;
    }
    endPos = lineStart;
  }

  return { first, last };
}

function timestampWithinBounds(line: string, first: number, last: number): boolean {
  const tsIdx = line.indexOf('"timestamp"');
  if (tsIdx === -1) return true;
  if (first > last) return false;
  if (line.indexOf('"timestamp"', tsIdx + 11) !== -1) return false;
  const m = TIMESTAMP_VALUE_RE.exec(line.slice(tsIdx, tsIdx + 64));
  if (!m) return false;
  const t = Date.parse(m[1] as string);
  return Number.isFinite(t) && t >= first && t <= last;
}

/** Fold one transcript (main or subagent thread) into `into`. Tool calls and
 *  failures count for every thread because hooks fire inside subagents too;
 *  prompts, turns, compactions and Stop timings come from the main thread
 *  only. Tool calls dedupe by tool_use id (one transcript line per content
 *  block repeats the request). */
export function countTranscript(text: string, into: SessionCounts, main: boolean): void {
  sessionIndexCache.delete(into);
  const seen = new Set<string>();
  const byId = new Map<string, ToolCall>();
  const seeded = main
    ? seedTimestampBounds(text)
    : { first: Number.POSITIVE_INFINITY, last: Number.NEGATIVE_INFINITY };
  let first = seeded.first;
  let last = seeded.last;
  let turnDurations = 0;
  let stopSummaries = 0;

  let pos = 0;
  const len = text.length;
  while (pos < len) {
    const nl = text.indexOf("\n", pos);
    const end = nl === -1 ? len : nl;
    if (end > pos) {
      const line = text.slice(pos, end);
      const { type: topType, messageOffset } = peekLineHead(line);

      let needsParse = false;
      if (topType !== undefined) {
        if (topType === "assistant") {
          needsParse = line.includes('"tool_use"');
        } else if (topType === "user") {
          const hasToolResult = line.includes('"tool_result"');
          if (byId.size > 0 && hasToolResult && hasIsErrorTrue(line)) {
            needsParse = true;
          } else if (main) {
            needsParse =
              !hasToolResult ||
              messageOffset === -1 ||
              !TOOL_RESULT_HEAD_RE.test(line.slice(messageOffset, messageOffset + 512));
          }
        } else if (topType === "attachment") {
          needsParse =
            line.includes('"hook_additional_context"') || line.includes('"hook_blocking_error"');
        } else if (main && topType === "system") {
          needsParse =
            line.includes('"compact_boundary"') ||
            line.includes('"turn_duration"') ||
            line.includes('"stop_hook_summary"');
        }
      } else {
        // Fallback when top-level `"type"` was not found within the head scan.
        needsParse =
          line.includes('"tool_use"') ||
          (line.includes('"user"') &&
            (main || (byId.size > 0 && line.includes('"tool_result"') && hasIsErrorTrue(line)))) ||
          (line.includes('"attachment"') &&
            (line.includes('"hook_additional_context"') ||
              line.includes('"hook_blocking_error"'))) ||
          (main &&
            line.includes('"system"') &&
            (line.includes('"compact_boundary"') ||
              line.includes('"turn_duration"') ||
              line.includes('"stop_hook_summary"')));
      }

      if (needsParse || (main && !timestampWithinBounds(line, first, last))) {
        let entry: Record<string, unknown> | undefined;
        try {
          entry = obj(JSON.parse(line));
        } catch {
          entry = undefined;
        }
        if (entry) {
          if (main && typeof entry.timestamp === "string") {
            const t = Date.parse(entry.timestamp);
            if (Number.isFinite(t)) {
              if (t < first) first = t;
              if (t > last) last = t;
            }
          }
          const message = obj(entry.message);
          if (entry.type === "assistant") {
            for (const b of blocks(message?.content)) {
              if (b.type !== "tool_use" || typeof b.name !== "string") continue;
              const id = String(b.id ?? "");
              if (id && seen.has(id)) continue;
              if (id) seen.add(id);
              const cmd = b.name === "Bash" ? obj(b.input)?.command : undefined;
              const call: ToolCall = {
                tool: b.name,
                command: typeof cmd === "string" ? cmd : "",
                failed: false,
              };
              into.calls.push(call);
              if (id) byId.set(id, call);
              if (b.name === "Agent" || b.name === "Task") into.subagentSpawns++;
            }
          } else if (entry.type === "user") {
            const content = message?.content;
            const parts = blocks(content);
            for (const b of parts) {
              if (b.type !== "tool_result" || b.is_error !== true) continue;
              const call = byId.get(String(b.tool_use_id ?? ""));
              if (call) call.failed = true;
            }
            if (main) {
              const isPrompt =
                entry.isMeta !== true &&
                entry.isSidechain !== true &&
                obj(entry.origin)?.kind !== "system" &&
                (typeof content === "string"
                  ? content.length > 0
                  : parts.length > 0 &&
                    parts.some((b) => b.type === "text") &&
                    !parts.some((b) => b.type === "tool_result"));
              if (isPrompt) into.prompts++;
            }
          } else if (entry.type === "attachment") {
            const attachment = obj(entry.attachment);
            if (attachment) countSteeringOutput(attachment, into);
          } else if (main && entry.type === "system") {
            if (entry.subtype === "compact_boundary") into.compactions++;
            else if (entry.subtype === "turn_duration") {
              turnDurations++;
              if (typeof entry.durationMs === "number") into.activeMs += entry.durationMs;
            } else if (entry.subtype === "stop_hook_summary") {
              stopSummaries++;
              let wall = 0;
              for (const info of Array.isArray(entry.hookInfos) ? entry.hookInfos : []) {
                const h = obj(info);
                if (typeof h?.command !== "string" || typeof h.durationMs !== "number") continue;
                into.stopHooks.push({ command: h.command, durationMs: h.durationMs });
                wall = Math.max(wall, h.durationMs);
              }
              into.stopWallMs.push(wall);
            }
          }
        }
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  if (main) {
    into.turns = stopSummaries || turnDurations;
    if (last >= first) into.spanMs = last - first;
  }
}

// ── Firing counts ────────────────────────────────────────────────────────────

interface ToolBucket {
  total: number;
  succeeded: number;
  failed: number;
}

interface BashCommandBucket {
  total: number;
  succeeded: number;
}

interface SessionCallIndex {
  callsRef: ToolCall[];
  callsLen: number;
  totalCalls: number;
  succeededCalls: number;
  failedCalls: number;
  byTool: Map<string, ToolBucket>;
  bashCommands: Map<string, BashCommandBucket>;
}

const sessionIndexCache = new WeakMap<SessionCounts, SessionCallIndex>();

function getSessionIndex(s: SessionCounts): SessionCallIndex {
  const cached = sessionIndexCache.get(s);
  if (cached && cached.callsRef === s.calls && cached.callsLen === s.calls.length) {
    return cached;
  }
  const byTool = new Map<string, ToolBucket>();
  const bashCommands = new Map<string, BashCommandBucket>();
  let totalCalls = 0;
  let succeededCalls = 0;
  let failedCalls = 0;
  for (const c of s.calls) {
    totalCalls++;
    const succeeded = !c.failed;
    if (succeeded) succeededCalls++;
    else failedCalls++;
    let bucket = byTool.get(c.tool);
    if (!bucket) {
      bucket = { total: 0, succeeded: 0, failed: 0 };
      byTool.set(c.tool, bucket);
    }
    bucket.total++;
    if (succeeded) bucket.succeeded++;
    else bucket.failed++;
    if (c.tool === "Bash") {
      let cmdBucket = bashCommands.get(c.command);
      if (!cmdBucket) {
        cmdBucket = { total: 0, succeeded: 0 };
        bashCommands.set(c.command, cmdBucket);
      }
      cmdBucket.total++;
      if (succeeded) cmdBucket.succeeded++;
    }
  }
  const index: SessionCallIndex = {
    callsRef: s.calls,
    callsLen: s.calls.length,
    totalCalls,
    succeededCalls,
    failedCalls,
    byTool,
    bashCommands,
  };
  sessionIndexCache.set(s, index);
  return index;
}

function countToolEvent(
  event: "PreToolUse" | "PostToolUse" | "PostToolUseFailure",
  matcher: string | null,
  filter: string | null,
  s: SessionCounts,
  onlyTool: string | null,
): number {
  const index = getSessionIndex(s);
  if (index.totalCalls === 0) return 0;

  if (event === "PostToolUseFailure") {
    if (index.failedCalls === 0) return 0;
    if (onlyTool !== null) {
      if (!matchesTool(matcher, onlyTool)) return 0;
      return index.byTool.get(onlyTool)?.failed ?? 0;
    }
    if (matcher === null || matcher === "" || matcher === "*") return index.failedCalls;
    let sum = 0;
    for (const [tool, bucket] of index.byTool) {
      if (bucket.failed > 0 && matchesTool(matcher, tool)) sum += bucket.failed;
    }
    return sum;
  }

  const isPre = event === "PreToolUse";
  if (!isPre && index.succeededCalls === 0) return 0;

  if (filter === null) {
    if (onlyTool !== null) {
      if (!matchesTool(matcher, onlyTool)) return 0;
      const bucket = index.byTool.get(onlyTool);
      return bucket ? (isPre ? bucket.total : bucket.succeeded) : 0;
    }
    if (matcher === null || matcher === "" || matcher === "*") {
      return isPre ? index.totalCalls : index.succeededCalls;
    }
    let sum = 0;
    for (const [tool, bucket] of index.byTool) {
      if (matchesTool(matcher, tool)) sum += isPre ? bucket.total : bucket.succeeded;
    }
    return sum;
  }

  const compiled = compileFilter(filter);
  let sum = 0;
  if (onlyTool !== null) {
    if (!matchesTool(matcher, onlyTool)) return 0;
    if (onlyTool !== "Bash") {
      if (!compiled.nonBashTools.has(onlyTool)) return 0;
      const bucket = index.byTool.get(onlyTool);
      return bucket ? (isPre ? bucket.total : bucket.succeeded) : 0;
    }
    if (compiled.bashRegex === null) return 0;
    for (const [cmd, counts] of index.bashCommands) {
      const n = isPre ? counts.total : counts.succeeded;
      if (n > 0 && matchesCompiledBashFilter(compiled, cmd)) sum += n;
    }
    return sum;
  }

  for (const tool of compiled.nonBashTools) {
    const bucket = index.byTool.get(tool);
    if (bucket && matchesTool(matcher, tool)) {
      sum += isPre ? bucket.total : bucket.succeeded;
    }
  }
  if (compiled.bashRegex !== null && index.bashCommands.size > 0 && matchesTool(matcher, "Bash")) {
    for (const [cmd, counts] of index.bashCommands) {
      const n = isPre ? counts.total : counts.succeeded;
      if (n > 0 && matchesCompiledBashFilter(compiled, cmd)) sum += n;
    }
  }
  return sum;
}

/** Firings of `entry` in one session, or null when the transcript has no
 *  record of the entry's event. A failed tool call fires PostToolUseFailure
 *  instead of PostToolUse. */
export function firingsFor(entry: HookEntry, s: SessionCounts): number | null {
  switch (entry.event) {
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure":
      return countToolEvent(entry.event, entry.matcher, entry.filter, s, null);
    case "UserPromptSubmit":
      return s.prompts;
    case "Stop":
      return s.turns;
    case "PreCompact":
    case "PostCompact":
      return s.compactions;
    case "SessionStart":
    case "SessionEnd":
      return 1;
    case "SubagentStart":
    case "SubagentStop":
      return s.subagentSpawns;
    default:
      return null;
  }
}

/** Firings of `entry` scoped to a single tool name, without cloning `s.calls`. */
export function firingsForTool(entry: HookEntry, s: SessionCounts, tool: string): number | null {
  switch (entry.event) {
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure":
      return countToolEvent(entry.event, entry.matcher, entry.filter, s, tool);
    default:
      return firingsFor(entry, s);
  }
}

// ── Statistics ───────────────────────────────────────────────────────────────

/** Nearest-rank percentile of `values` (p in 0..100); 0 for an empty list. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[rank - 1] ?? 0;
}

export const median = (values: number[]): number => percentile(values, 50);
