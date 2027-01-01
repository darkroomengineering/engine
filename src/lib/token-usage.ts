// Price-weighted token usage from Claude Code transcripts
// (~/.claude/projects/<slug>/<session>.jsonl plus <session>/subagents/*.jsonl),
// and unpriced token counts from Codex CLI rollouts (see the Codex section).
// Pure parsing and aggregation; src/scripts/token-report.ts does the I/O.
//
// A Claude response can repeat across content blocks with partial usage.
// Keep the largest observation for each requestId (message.id as fallback).

/** USD per million tokens. Cache writes bill at 1.25x input (5-minute TTL)
 *  or 2x input (1-hour TTL). Source: the bundled claude-api skill's model
 *  table (cached 2026-06-24); Fable 5.1 and later, and the 5.5 and 5.6
 *  Opus and Sonnet models publish their own cache read rates; the rest use the
 *  standard 0.1x. Figures are API-equivalent:
 *  on a subscription they measure share of the usage limit, not a bill. */
interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** Rates for a request whose prompt exceeds `above` tokens. */
  longContext?: { above: number; input: number; output: number; cacheRead: number };
}

const PRICES: Record<string, ModelPrice> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  "claude-fable-5-1": { input: 10, output: 50, cacheRead: 0.25 },
  "claude-fable-5": { input: 10, output: 50, cacheRead: 1 },
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  // cacheRead est.: 0.1x input; the 2.1.293 changelog lists only input and output.
  "claude-haiku-5-5": {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    longContext: { above: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05 },
  },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1 },
};

export const BILLING_TYPES = ["input", "write5m", "write1h", "cacheRead", "output"] as const;
export type BillingType = (typeof BILLING_TYPES)[number];
export type Breakdown = Record<BillingType, number>;

export interface RequestUsage {
  id: string;
  model: string;
  tokens: Breakdown;
}

export interface Thread {
  /** "main", or the subagent's agentType from its meta.json. */
  kind: string;
  requests: RequestUsage[];
}

export interface SessionUsage {
  id: string;
  mtimeMs: number;
  main: Thread;
  subagents: Thread[];
}

export function zero(): Breakdown {
  return { input: 0, write5m: 0, write1h: 0, cacheRead: 0, output: 0 };
}

export function add(a: Breakdown, b: Breakdown): Breakdown {
  const out = zero();
  for (const k of BILLING_TYPES) out[k] = a[k] + b[k];
  return out;
}

/** Strip a `[1m]` window suffix and a `-YYYYMMDD` snapshot date so variants
 *  price as their base model. */
export function priceFor(model: string): ModelPrice | undefined {
  return PRICES[model.replace(/\[.*\]$/, "").replace(/-\d{8}$/, "")];
}

export function costOf(model: string, t: Breakdown): Breakdown {
  const base = priceFor(model);
  const out = zero();
  if (!base) return out;
  const lc = base.longContext;
  const p = lc && promptSize(t) > lc.above ? lc : base;
  const m = 1e6;
  out.input = (t.input * p.input) / m;
  out.write5m = (t.write5m * p.input * 1.25) / m;
  out.write1h = (t.write1h * p.input * 2) / m;
  out.cacheRead = (t.cacheRead * p.cacheRead) / m;
  out.output = (t.output * p.output) / m;
  return out;
}

export function total(b: Breakdown): number {
  return BILLING_TYPES.reduce((s, k) => s + b[k], 0);
}

/** Tokens the model saw on one request: the full prompt, cached or not. */
export function promptSize(t: Breakdown): number {
  return t.input + t.write5m + t.write1h + t.cacheRead;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
}

/** Read the top-level `"type"` string value if it appears at brace depth 1
 *  within the first `maxScan` chars of `text[start..end)` (before any large
 *  nested payload). Returns undefined whenever syntax is unusual or `"type"`
 *  lies past `maxScan`, letting callers fall back to substring checks + JSON.parse. */
function peekTopLevelType(
  text: string,
  start: number,
  end: number,
  maxScan = 1024,
): string | undefined {
  const limit = Math.min(end, start + maxScan);
  let i = start;
  while (i < limit && text.charCodeAt(i) <= 32) i++;
  if (i >= limit || text.charCodeAt(i) !== 123 /* { */) return undefined;
  i++;
  let depth = 1;
  while (i < limit) {
    const c = text.charCodeAt(i);
    if (c <= 32 || c === 44 /* , */) {
      i++;
      continue;
    }
    if (depth === 1 && c === 34 /* " */) {
      const keyStart = i + 1;
      i++;
      let hasEscape = false;
      while (i < limit) {
        const kc = text.charCodeAt(i);
        if (kc === 92 /* \ */) {
          hasEscape = true;
          i += 2;
          continue;
        }
        if (kc === 34 /* " */) break;
        i++;
      }
      if (i >= limit) return undefined;
      const keyLen = i - keyStart;
      i++; // past closing "
      while (i < limit && text.charCodeAt(i) <= 32) i++;
      if (i >= limit || text.charCodeAt(i) !== 58 /* : */) return undefined;
      i++; // past :
      while (i < limit && text.charCodeAt(i) <= 32) i++;
      if (i >= limit) return undefined;
      if (
        !hasEscape &&
        keyLen === 4 &&
        text.charCodeAt(keyStart) === 116 && // t
        text.charCodeAt(keyStart + 1) === 121 && // y
        text.charCodeAt(keyStart + 2) === 112 && // p
        text.charCodeAt(keyStart + 3) === 101 // e
      ) {
        if (text.charCodeAt(i) !== 34 /* " */) return undefined;
        const valStart = i + 1;
        i++;
        while (i < limit) {
          const vc = text.charCodeAt(i);
          if (vc === 92 /* \ */) return undefined;
          if (vc === 34 /* " */) return text.slice(valStart, i);
          i++;
        }
        return undefined;
      }
      const vc = text.charCodeAt(i);
      if (vc === 34 /* " */) {
        i++;
        while (i < limit) {
          const sc = text.charCodeAt(i);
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
          const pc = text.charCodeAt(i);
          if (pc === 44 || pc === 125 || pc <= 32) break;
          i++;
        }
      }
    } else if (c === 34 /* " */) {
      i++;
      while (i < limit) {
        const sc = text.charCodeAt(i);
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
      if (depth === 0) return undefined;
    } else {
      i++;
    }
  }
  return undefined;
}

/** One transcript's assistant requests, deduped, in order. Malformed lines
 *  and `<synthetic>` placeholder messages are skipped. */
export function parseTranscript(text: string): RequestUsage[] {
  const requests = new Map<string, RequestUsage>();
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    const nl = text.indexOf("\n", pos);
    const end = nl === -1 ? len : nl;
    if (end > pos) {
      const topType = peekTopLevelType(text, pos, end);
      if (topType === undefined || topType === "assistant") {
        const line = text.slice(pos, end);
        if ((topType === "assistant" || line.includes('"assistant"')) && line.includes('"usage"')) {
          let entry: Record<string, unknown> | undefined;
          try {
            entry = obj(JSON.parse(line));
          } catch {
            entry = undefined;
          }
          if (entry?.type === "assistant") {
            const message = obj(entry.message);
            const usage = obj(message?.usage);
            const model = typeof message?.model === "string" ? message.model : "";
            const id =
              usage && model && model !== "<synthetic>"
                ? String(entry.requestId ?? message?.id ?? "")
                : "";
            if (usage && id) {
              const creation = obj(usage.cache_creation);
              const write5m = num(creation?.ephemeral_5m_input_tokens);
              const write1h = num(creation?.ephemeral_1h_input_tokens);
              // Older transcripts carry only the total; bill it at the 5-minute rate.
              const untyped = Math.max(
                0,
                num(usage.cache_creation_input_tokens) - write5m - write1h,
              );
              const tokens = {
                input: num(usage.input_tokens),
                write5m: write5m + untyped,
                write1h,
                cacheRead: num(usage.cache_read_input_tokens),
                output: num(usage.output_tokens),
              };
              const previous = requests.get(id);
              if (!previous || total(tokens) > total(previous.tokens)) {
                requests.set(id, { id, model, tokens });
              }
            }
          }
        }
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  return [...requests.values()];
}

export function threadCost(t: Thread): Breakdown {
  return t.requests.reduce((acc, r) => add(acc, costOf(r.model, r.tokens)), zero());
}

export function threadTokens(t: Thread): Breakdown {
  return t.requests.reduce((acc, r) => add(acc, r.tokens), zero());
}

/** Share of prompt tokens served from cache. */
export function cacheHitRate(t: Breakdown): number {
  const prompt = promptSize(t);
  return prompt === 0 ? 0 : t.cacheRead / prompt;
}

export interface Report {
  sessions: number;
  requests: { main: number; subagent: number };
  cost: { main: Breakdown; subagent: Breakdown };
  tokens: { main: Breakdown; subagent: Breakdown };
  /** Median prompt size of each thread's first request (the static prefix). */
  coldPrefix: { main: number; subagent: number };
  /** Median requests per session. */
  requestsPerSession: number;
  byModel: Record<string, number>;
  bySubagentModel: Record<string, { requests: number; tokens: Breakdown; cost: number }>;
  byAgent: Record<string, { spawns: number; requests: number; cost: number; coldPrefix: number }>;
  unpricedModels: string[];
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] ?? 0) : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2;
}

export function buildReport(sessions: SessionUsage[]): Report {
  const report: Report = {
    sessions: sessions.length,
    requests: { main: 0, subagent: 0 },
    cost: { main: zero(), subagent: zero() },
    tokens: { main: zero(), subagent: zero() },
    coldPrefix: { main: 0, subagent: 0 },
    requestsPerSession: 0,
    byModel: {},
    bySubagentModel: {},
    byAgent: {},
    unpricedModels: [],
  };
  const unpriced = new Set<string>();
  const mainCold: number[] = [];
  const subCold: number[] = [];
  const agentCold: Record<string, number[]> = {};
  const perSession: number[] = [];

  const tally = (t: Thread) => {
    for (const r of t.requests) {
      if (!priceFor(r.model)) unpriced.add(r.model);
      const c = total(costOf(r.model, r.tokens));
      report.byModel[r.model] = (report.byModel[r.model] ?? 0) + c;
    }
  };

  for (const s of sessions) {
    const main = s.main;
    tally(main);
    report.requests.main += main.requests.length;
    report.cost.main = add(report.cost.main, threadCost(main));
    report.tokens.main = add(report.tokens.main, threadTokens(main));
    const first = main.requests[0];
    if (first) mainCold.push(promptSize(first.tokens));
    let sessionRequests = main.requests.length;
    for (const sub of s.subagents) {
      tally(sub);
      for (const request of sub.requests) {
        const model = report.bySubagentModel[request.model] ?? {
          requests: 0,
          tokens: zero(),
          cost: 0,
        };
        model.requests++;
        model.tokens = add(model.tokens, request.tokens);
        model.cost += total(costOf(request.model, request.tokens));
        report.bySubagentModel[request.model] = model;
      }
      sessionRequests += sub.requests.length;
      report.requests.subagent += sub.requests.length;
      const cost = threadCost(sub);
      report.cost.subagent = add(report.cost.subagent, cost);
      report.tokens.subagent = add(report.tokens.subagent, threadTokens(sub));
      const agent = report.byAgent[sub.kind] ?? { spawns: 0, requests: 0, cost: 0, coldPrefix: 0 };
      report.byAgent[sub.kind] = agent;
      agent.spawns++;
      agent.requests += sub.requests.length;
      agent.cost += total(cost);
      const subFirst = sub.requests[0];
      if (subFirst) {
        subCold.push(promptSize(subFirst.tokens));
        const cold = agentCold[sub.kind] ?? [];
        cold.push(promptSize(subFirst.tokens));
        agentCold[sub.kind] = cold;
      }
    }
    perSession.push(sessionRequests);
  }
  report.coldPrefix = { main: median(mainCold), subagent: median(subCold) };
  report.requestsPerSession = median(perSession);
  for (const [kind, cold] of Object.entries(agentCold)) {
    const agent = report.byAgent[kind];
    if (agent) agent.coldPrefix = median(cold);
  }
  report.unpricedModels = [...unpriced].sort();
  return report;
}

// ── Codex CLI sessions ───────────────────────────────────────────────────────
//
// Codex writes one rollout per thread under $CODEX_HOME/sessions/YYYY/MM/DD/ and
// archived_sessions/. Line 1 is the thread's own session_meta (subagent rollouts
// carry a second, parent meta later). Current CLIs log, per model response, a
// `token_usage_record` with a unique response_id and that response's `usage`;
// its turn_id resolves to the `turn_context` that names the model. Older
// rollouts have only `event_msg` token_count events: `info.total_token_usage`
// is cumulative and carries a forked or resumed parent's history, and an event
// repeats when nothing new was billed, so those are counted by summing
// `info.last_token_usage` over events whose total changed. OpenAI counts
// cached_input_tokens inside input_tokens and reasoning_output_tokens inside
// output_tokens.

export interface CodexTokens {
  /** All prompt tokens, cached included. */
  input: number;
  cached: number;
  cacheWrite: number;
  /** All output tokens, reasoning included. */
  output: number;
  reasoning: number;
}

export interface CodexRequest {
  id: string;
  model: string;
  tokens: CodexTokens;
}

export interface CodexSession {
  id: string;
  cwd: string;
  /** "subagent" for threads Codex spawned (subagents, guardian reviews), else "main". */
  kind: "main" | "subagent";
  requests: CodexRequest[];
  /** Largest single-request prompt over the model's context window, 0 when unknown. */
  peakContextShare: number;
}

export function codexZero(): CodexTokens {
  return { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 };
}

function addCodex(a: CodexTokens, b: CodexTokens): CodexTokens {
  return {
    input: a.input + b.input,
    cached: a.cached + b.cached,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
  };
}

function codexTokens(u: Record<string, unknown> | undefined): CodexTokens {
  return {
    input: num(u?.input_tokens),
    cached: num(u?.cached_input_tokens),
    cacheWrite: num(u?.cache_write_input_tokens),
    output: num(u?.output_tokens),
    reasoning: num(u?.reasoning_output_tokens),
  };
}

// An invalid response must neither outrank a complete one nor suppress legacy counts.
function codexResponseTokens(usage: Record<string, unknown> | undefined): CodexTokens | undefined {
  const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  if (!usage || !count(usage.input_tokens) || !count(usage.output_tokens)) return;
  for (const key of [
    "cached_input_tokens",
    "cache_write_input_tokens",
    "reasoning_output_tokens",
  ]) {
    if (key in usage && !count(usage[key])) return;
  }
  const tokens = codexTokens(usage);
  if (
    tokens.cached > tokens.input ||
    tokens.reasoning > tokens.output ||
    !Number.isSafeInteger(tokens.input + tokens.output + tokens.cacheWrite)
  )
    return;
  return tokens;
}

/** The thread id, cwd, and kind from a rollout's first line; undefined when the
 *  line is not a session_meta. */
export function parseCodexMeta(
  firstLine: string,
): Pick<CodexSession, "id" | "cwd" | "kind"> | undefined {
  let entry: Record<string, unknown> | undefined;
  try {
    entry = obj(JSON.parse(firstLine));
  } catch {
    return undefined;
  }
  const meta = obj(entry?.payload);
  if (entry?.type !== "session_meta" || !meta) return undefined;
  const id = typeof meta.id === "string" ? meta.id : "";
  if (!id) return undefined;
  return {
    id,
    cwd: typeof meta.cwd === "string" ? meta.cwd : "",
    kind: obj(meta.source) ? "subagent" : "main",
  };
}

export function parseCodexSession(text: string): CodexSession | undefined {
  const firstNl = text.indexOf("\n");
  const firstLineText = firstNl === -1 ? text : text.slice(0, firstNl);
  const meta = parseCodexMeta(firstLineText);
  if (!meta) return undefined;
  const turnModel = new Map<string, string>();
  const records: { id: string; turnId: string; tokens: CodexTokens }[] = [];
  const counted: CodexRequest[] = [];
  let model = "";
  let window = 0;
  let peak = 0;
  let lastTotal = -1;

  let pos = firstNl === -1 ? text.length : firstNl + 1;
  const len = text.length;
  while (pos < len) {
    const nl = text.indexOf("\n", pos);
    const end = nl === -1 ? len : nl;
    if (end > pos) {
      const topType = peekTopLevelType(text, pos, end);
      if (
        topType === undefined ||
        topType === "turn_context" ||
        topType === "token_usage_record" ||
        topType === "event_msg"
      ) {
        const line = text.slice(pos, end);
        let shouldParse = false;
        if (topType === "turn_context") shouldParse = line.includes('"model"');
        else if (topType === "token_usage_record") shouldParse = line.includes('"usage"');
        else if (topType === "event_msg") shouldParse = line.includes('"token_count"');
        else {
          shouldParse =
            line.includes('"turn_context"') ||
            line.includes('"token_usage_record"') ||
            (line.includes('"event_msg"') && line.includes('"token_count"'));
        }
        if (shouldParse) {
          let entry: Record<string, unknown> | undefined;
          try {
            entry = obj(JSON.parse(line));
          } catch {
            entry = undefined;
          }
          const payload = obj(entry?.payload);
          if (payload) {
            if (entry?.type === "turn_context" && typeof payload.model === "string") {
              model = payload.model;
              if (typeof payload.turn_id === "string" && payload.turn_id)
                turnModel.set(payload.turn_id, model);
            } else if (entry?.type === "token_usage_record") {
              const id = typeof payload.response_id === "string" ? payload.response_id : "";
              const tokens = codexResponseTokens(obj(payload.usage));
              const turnId = typeof payload.turn_id === "string" ? payload.turn_id : "";
              if (id && tokens) records.push({ id, turnId, tokens });
            } else if (entry?.type === "event_msg" && payload.type === "token_count") {
              const info = obj(payload.info);
              if (info) {
                window = num(info.model_context_window) || window;
                const last = codexTokens(obj(info.last_token_usage));
                if (window > 0) peak = Math.max(peak, last.input / window);
                const totalNow = num(obj(info.total_token_usage)?.total_tokens);
                if (totalNow !== lastTotal) {
                  lastTotal = totalNow;
                  counted.push({
                    id: `${meta.id}:${counted.length}`,
                    model: model || "unknown",
                    tokens: last,
                  });
                }
              }
            }
          }
        }
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
  const requests =
    records.length > 0
      ? records.map((r) => ({
          id: r.id,
          model: turnModel.get(r.turnId) ?? "unknown",
          tokens: r.tokens,
        }))
      : counted;
  return { ...meta, requests, peakContextShare: peak };
}

export interface CodexReport {
  sessions: { main: number; subagent: number };
  requests: { main: number; subagent: number };
  tokens: { main: CodexTokens; subagent: CodexTokens };
  byModel: Record<string, CodexTokens>;
  /** Median of each session's peak prompt over its context window. */
  peakContextShare: number;
  /** No OpenAI price is confirmed for these models, so Codex reports tokens only. */
  cost: null;
}

export function buildCodexReport(sessions: CodexSession[]): CodexReport {
  const report: CodexReport = {
    sessions: { main: 0, subagent: 0 },
    requests: { main: 0, subagent: 0 },
    tokens: { main: codexZero(), subagent: codexZero() },
    byModel: {},
    peakContextShare: 0,
    cost: null,
  };
  const responses = new Map<string, { kind: CodexSession["kind"]; request: CodexRequest }>();
  const peaks: number[] = [];
  for (const s of sessions) {
    report.sessions[s.kind]++;
    if (s.peakContextShare > 0) peaks.push(s.peakContextShare);
    for (const r of s.requests) {
      const previous = responses.get(r.id)?.request.tokens;
      if (!previous || r.tokens.input + r.tokens.output > previous.input + previous.output) {
        responses.set(r.id, { kind: s.kind, request: r });
      }
    }
  }
  for (const { kind, request } of responses.values()) {
    const { model, tokens } = request;
    report.requests[kind]++;
    report.tokens[kind] = addCodex(report.tokens[kind], tokens);
    report.byModel[model] = addCodex(report.byModel[model] ?? codexZero(), tokens);
  }
  report.peakContextShare = median(peaks);
  return report;
}

/** Claude Code's project directory name for a working directory. */
export function projectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}
