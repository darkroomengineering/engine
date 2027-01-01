import { describe, expect, test } from "bun:test";
import {
  buildCodexReport,
  buildReport,
  costOf,
  parseCodexSession,
  parseTranscript,
  projectSlug,
  promptSize,
  threadCost,
  zero,
} from "../src/lib/token-usage.ts";

function line(requestId: string, model: string, usage: Record<string, unknown>): string {
  return JSON.stringify({ type: "assistant", requestId, message: { model, usage } });
}

const usage = {
  input_tokens: 2,
  cache_creation_input_tokens: 1000,
  cache_read_input_tokens: 9000,
  output_tokens: 100,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1000 },
};

describe("parseTranscript", () => {
  test("dedupes the per-content-block lines of one request", () => {
    const text = [
      line("r1", "claude-opus-5-5", usage),
      line("r1", "claude-opus-5-5", usage),
      line("r2", "claude-opus-5-5", usage),
    ].join("\n");
    expect(parseTranscript(text)).toHaveLength(2);
  });

  test("replaces zero usage in place and falls back to message.id only without a requestId", () => {
    const block = (requestId: string | undefined, output: number) =>
      JSON.stringify({
        type: "assistant",
        requestId,
        message: { id: "m1", model: "claude-sonnet-5", usage: { output_tokens: output } },
      });
    const requests = parseTranscript(
      [block("r1", 0), block(undefined, 1), block("r1", 8), block(undefined, 3)].join("\n"),
    );
    expect(requests.map((r) => [r.id, r.tokens.output])).toEqual([
      ["r1", 8],
      ["m1", 3],
    ]);
  });

  test("prices the single largest token observation in either order without blending categories", () => {
    const smaller = line("r1", "claude-opus-5", { input_tokens: 1000 });
    const larger = line("r1", "claude-sonnet-5", {
      cache_read_input_tokens: 800,
      cache_creation: { ephemeral_1h_input_tokens: 200 },
      output_tokens: 100,
    });
    for (const blocks of [
      [smaller, larger],
      [larger, smaller],
    ]) {
      const requests = parseTranscript(blocks.join("\n"));
      expect(threadCost({ kind: "main", requests })).toEqual({
        ...zero(),
        cacheRead: 0.00016,
        write1h: 0.0008,
        output: 0.001,
      });
    }
  });

  test("keeps the first observation when total tokens tie", () => {
    const first = line("r1", "claude-sonnet-5", { input_tokens: 20 });
    const tied = line("r1", "claude-sonnet-5", { output_tokens: 20 });
    expect(parseTranscript([first, tied].join("\n")).map((r) => r.tokens)).toEqual([
      { ...zero(), input: 20 },
    ]);
  });

  test("splits cache writes by TTL and bills untyped writes at 5m", () => {
    const [typed] = parseTranscript(line("r1", "claude-opus-5-5", usage));
    expect(typed?.tokens).toEqual({
      input: 2,
      write5m: 0,
      write1h: 1000,
      cacheRead: 9000,
      output: 100,
    });
    const [legacy] = parseTranscript(
      line("r2", "claude-opus-5", { cache_creation_input_tokens: 500 }),
    );
    expect(legacy?.tokens.write5m).toBe(500);
  });

  test("skips malformed lines, non-assistant entries, and synthetic messages", () => {
    const text = [
      "{not json",
      JSON.stringify({ type: "user" }),
      line("r1", "<synthetic>", usage),
      "",
    ].join("\n");
    expect(parseTranscript(text)).toEqual([]);
  });
});

describe("costOf", () => {
  test("prices each billing type, including the 1h write multiplier", () => {
    const t = { input: 1e6, write5m: 1e6, write1h: 1e6, cacheRead: 1e6, output: 1e6 };
    expect(costOf("claude-opus-5-5", t)).toEqual({
      input: 4,
      write5m: 5,
      write1h: 8,
      cacheRead: 0.2,
      output: 20,
    });
  });

  test("prices the 5.6 models at their published rates", () => {
    const t = { ...zero(), input: 1e6, cacheRead: 1e6, output: 1e6 };
    expect(costOf("claude-opus-5-6", t)).toMatchObject({ input: 4, cacheRead: 0.2, output: 20 });
    expect(costOf("claude-sonnet-5-6", t)).toMatchObject({ input: 2, cacheRead: 0.1, output: 10 });
  });

  test("prices a [1m] model id as its base model and unknown models at zero", () => {
    const t = { ...zero(), output: 1e6 };
    expect(costOf("claude-opus-5-5[1m]", t).output).toBe(20);
    expect(costOf("claude-haiku-4-5-20251001", t).output).toBe(5);
    expect(costOf("gpt-x", t).output).toBe(0);
  });

  test("switches Haiku 5.5 to its long-context rates above a 100K prompt", () => {
    const at = { ...zero(), input: 100_000, output: 1e6 };
    expect(costOf("claude-haiku-5-5", at).output).toBe(0.5);
    const over = { ...zero(), input: 200_000, output: 1000 };
    expect(costOf("claude-haiku-5-5", over).input).toBeCloseTo(0.1);
    expect(costOf("claude-haiku-5-5", over).output).toBeCloseTo(0.0025);
  });
});

describe("buildReport", () => {
  test("separates main and subagent spend and reports cold prefixes", () => {
    const main = parseTranscript(line("m1", "claude-opus-5-5", usage));
    const sub = parseTranscript(
      line("s1", "claude-sonnet-5", { ...usage, cache_read_input_tokens: 0 }),
    );
    const r = buildReport([
      {
        id: "a",
        mtimeMs: 0,
        main: { kind: "main", requests: main },
        subagents: [{ kind: "explore", requests: sub }],
      },
    ]);
    expect(r.requests).toEqual({ main: 1, subagent: 1 });
    expect(r.coldPrefix.main).toBe(promptSize(main[0]?.tokens ?? zero()));
    expect(r.byAgent.explore?.spawns).toBe(1);
    expect(r.unpricedModels).toEqual([]);
  });

  test("breaks subagent requests, tokens and cost down by model", () => {
    const sonnet = parseTranscript(
      [line("s1", "claude-sonnet-5", usage), line("s2", "claude-sonnet-5", usage)].join("\n"),
    );
    const opus = parseTranscript(line("o1", "claude-opus-5-5", usage));
    const r = buildReport([
      {
        id: "a",
        mtimeMs: 0,
        main: { kind: "main", requests: parseTranscript(line("m1", "claude-opus-5-5", usage)) },
        subagents: [
          { kind: "explore", requests: sonnet },
          { kind: "implementer", requests: opus },
        ],
      },
    ]);
    const one = opus[0]?.tokens ?? zero();
    expect(Object.keys(r.bySubagentModel).sort()).toEqual(["claude-opus-5-5", "claude-sonnet-5"]);
    expect(r.bySubagentModel["claude-sonnet-5"]?.requests).toBe(2);
    expect(r.bySubagentModel["claude-sonnet-5"]?.tokens.output).toBe(one.output * 2);
    expect(r.bySubagentModel["claude-opus-5-5"]).toEqual({
      requests: 1,
      tokens: one,
      cost: Object.values(costOf("claude-opus-5-5", one)).reduce((a, b) => a + b, 0),
    });
    expect(JSON.parse(JSON.stringify(r)).bySubagentModel["claude-sonnet-5"].requests).toBe(2);
  });
});

test("projectSlug matches Claude Code's directory naming", () => {
  expect(projectSlug("/Users/frz/Developer/@darkroom/cc-settings")).toBe(
    "-Users-frz-Developer--darkroom-cc-settings",
  );
});

// Codex rollout lines, shaped like the CLI's own logs (fields only, no content).
const codexMeta = (id: string, cwd: string, source: unknown = "exec") =>
  JSON.stringify({ type: "session_meta", payload: { id, cwd, source, base_instructions: "x" } });
const codexTurn = (turnId: unknown, model: string) =>
  JSON.stringify({ type: "turn_context", payload: { turn_id: turnId, model } });
const codexUsage = (input: number, cached: number, output: number, reasoning: number) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  cache_write_input_tokens: 0,
  output_tokens: output,
  reasoning_output_tokens: reasoning,
  total_tokens: input + output,
});
const codexRecord = (responseId: unknown, turnId: unknown, usage: unknown) =>
  JSON.stringify({
    type: "token_usage_record",
    payload: { response_id: responseId, turn_id: turnId, usage, thread_token_usage: usage },
  });
const codexCount = (total: Record<string, number>, last: Record<string, number>) =>
  JSON.stringify({
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { total_token_usage: total, last_token_usage: last, model_context_window: 1000 },
    },
  });

describe("parseCodexSession", () => {
  test("counts token_usage_record per response with the turn's model", () => {
    const s = parseCodexSession(
      [
        codexMeta("t1", "/repo"),
        codexTurn("turn-a", "gpt-6-astra"),
        codexRecord("r1", "turn-a", codexUsage(100, 80, 10, 4)),
        codexCount(codexUsage(100, 80, 10, 4), codexUsage(100, 80, 10, 4)),
        codexTurn("turn-b", "gpt-6-luna"),
        codexRecord("r2", "turn-b", codexUsage(200, 150, 20, 5)),
        codexCount(codexUsage(300, 230, 30, 9), codexUsage(200, 150, 20, 5)),
      ].join("\n"),
    );
    expect(s?.kind).toBe("main");
    expect(s?.cwd).toBe("/repo");
    expect(s?.requests.map((r) => [r.id, r.model, r.tokens.input])).toEqual([
      ["r1", "gpt-6-astra", 100],
      ["r2", "gpt-6-luna", 200],
    ]);
    expect(s?.peakContextShare).toBeCloseTo(0.2);
  });

  test("counts valid usage without coercing malformed turn references into model matches", () => {
    const rows = [
      codexMeta("t1", "/repo"),
      codexTurn("1", "gpt-6-astra"),
      codexTurn("", "gpt-6-luna"),
      ...[1, ["1"], { toString: 1 }, "", undefined, "1"].map((turn, i) =>
        codexRecord(String(i), turn, codexUsage(10, 0, 1, 0)),
      ),
    ];
    const session = parseCodexSession(rows.join("\n"));
    expect(session?.requests.map((r) => r.model)).toEqual([
      "unknown",
      "unknown",
      "unknown",
      "unknown",
      "unknown",
      "gpt-6-astra",
    ]);
  });

  test("rejects malformed responses before ranking or suppressing legacy counts", () => {
    const meta = codexMeta("t1", "/repo");
    const valid = codexRecord("r1", "a", codexUsage(20, 8, 10, 2));
    const large = { input_tokens: 50, output_tokens: 5 };
    const invalid = [
      undefined,
      {},
      { input_tokens: 50 },
      { output_tokens: 50 },
      { ...large, input_tokens: "50" },
      { ...large, output_tokens: true },
      { ...large, output_tokens: -1 },
      { ...large, input_tokens: 50.5 },
      { ...large, cached_input_tokens: null },
      { ...large, cached_input_tokens: 51 },
      { ...large, cache_write_input_tokens: -1 },
      { ...large, reasoning_output_tokens: 6 },
      { ...large, input_tokens: Number.MAX_SAFE_INTEGER },
      { ...large, cache_write_input_tokens: Number.MAX_SAFE_INTEGER },
    ].map((usage) => codexRecord("r1", "a", usage));
    const legacy = codexCount(codexUsage(5000, 0, 100, 0), codexUsage(20, 8, 10, 2));
    const tokens = { input: 20, cached: 8, cacheWrite: 0, output: 10, reasoning: 2 };
    for (const records of [
      [valid, ...invalid],
      [...invalid, valid],
    ]) {
      const session = parseCodexSession([meta, ...records].join("\n"));
      expect(session?.requests).toEqual([{ id: "r1", model: "unknown", tokens }]);
    }
    const fallback = parseCodexSession([meta, legacy, ...invalid].join("\n"));
    expect(fallback?.requests).toEqual([{ id: "t1:0", model: "unknown", tokens }]);
  });

  test("drops non-string response ids, null or array usage and counts past 2^53", () => {
    const ok = codexUsage(10, 0, 1, 0);
    const past = Number.MAX_SAFE_INTEGER + 1;
    const rows = [
      codexMeta("t1", "/repo"),
      ...[1, null, ["r"], { id: "r" }, true].map((id) => codexRecord(id, "a", ok)),
      codexRecord("null", "a", null),
      codexRecord("array", "a", [ok]),
      codexRecord("big-input", "a", { input_tokens: past, output_tokens: 1 }),
      codexRecord("big-output", "a", { input_tokens: 1, output_tokens: past }),
      codexRecord("big-cache-write", "a", { ...ok, cache_write_input_tokens: past }),
      codexRecord("good", "a", ok),
    ];
    const session = parseCodexSession(rows.join("\n"));
    expect(session?.requests.map((r) => r.id)).toEqual(["good"]);
  });

  test("ignores turn_context turn ids that are not non-empty strings", () => {
    const rows = [
      codexMeta("t1", "/repo"),
      ...[1, null, ["a"], { a: 1 }, ""].map((turn) => codexTurn(turn, "gpt-6-luna")),
      codexRecord("r1", "1", codexUsage(10, 0, 1, 0)),
      codexRecord("r2", "", codexUsage(10, 0, 1, 0)),
      codexRecord("r3", "a", codexUsage(10, 0, 1, 0)),
    ];
    const session = parseCodexSession(rows.join("\n"));
    expect(session?.requests.map((r) => [r.id, r.model])).toEqual([
      ["r1", "unknown"],
      ["r2", "unknown"],
      ["r3", "unknown"],
    ]);
  });

  test("keeps zero responses, optional counts and separate cache writes", () => {
    const session = parseCodexSession(
      [
        codexMeta("t1", "/repo"),
        codexCount(codexUsage(5000, 0, 100, 0), codexUsage(20, 8, 10, 2)),
        codexRecord("r1", "a", { input_tokens: 0, output_tokens: 0 }),
        codexRecord("r2", "b", { ...codexUsage(8, 8, 2, 2), cache_write_input_tokens: 3 }),
      ].join("\n"),
    );
    expect(session?.requests.map((r) => r.tokens)).toEqual([
      { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 },
      { input: 8, cached: 8, cacheWrite: 3, output: 2, reasoning: 2 },
    ]);
  });

  test("older rollouts: sums last_token_usage, skips repeats, ignores inherited totals", () => {
    // A forked session starts with the parent's cumulative total (5000); only
    // last_token_usage is this thread's own, and a repeated total bills nothing.
    const s = parseCodexSession(
      [
        codexMeta("t2", "/repo"),
        codexTurn("turn-a", "gpt-5.6-sol"),
        codexCount(codexUsage(5000, 0, 100, 0), codexUsage(100, 50, 10, 2)),
        codexCount(codexUsage(5000, 0, 100, 0), codexUsage(100, 50, 10, 2)),
        codexCount(codexUsage(5200, 0, 120, 0), codexUsage(200, 100, 20, 3)),
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: null } }),
        "not json",
      ].join("\n"),
    );
    expect(s?.requests.map((r) => r.tokens.input)).toEqual([100, 200]);
    expect(s?.requests.every((r) => r.model === "gpt-5.6-sol")).toBe(true);
  });

  test("a subagent rollout is kind subagent; a file without session_meta is skipped", () => {
    const sub = parseCodexSession(
      codexMeta("t3", "/repo", { subagent: { thread_spawn: { parent_thread_id: "t1" } } }),
    );
    expect(sub?.kind).toBe("subagent");
    expect(parseCodexSession(codexTurn("x", "gpt-6-astra"))).toBeUndefined();
  });
});

describe("buildCodexReport", () => {
  test("credits each complete response to its model and session regardless of rollout order", () => {
    const main = parseCodexSession(
      [
        codexMeta("main", "/repo"),
        codexTurn("a", "gpt-6-luna"),
        codexRecord("r1", "a", codexUsage(0, 0, 0, 0)),
        codexRecord("r2", "a", codexUsage(80, 80, 10, 10)),
      ].join("\n"),
    );
    const sub = parseCodexSession(
      [
        codexMeta("sub", "/repo", { subagent: { other: "guardian" } }),
        codexTurn("b", "gpt-6-astra"),
        codexRecord("r1", "b", codexUsage(40, 12, 10, 4)),
        codexRecord("r2", "b", codexUsage(80, 0, 20, 0)),
      ].join("\n"),
    );
    if (!main || !sub) throw new Error("fixture did not parse");
    const tokens = { input: 120, cached: 12, cacheWrite: 0, output: 30, reasoning: 4 };
    for (const sessions of [
      [main, sub],
      [sub, main],
    ]) {
      const report = buildCodexReport(sessions);
      expect(report.sessions).toEqual({ main: 1, subagent: 1 });
      expect(report.requests).toEqual({ main: 0, subagent: 2 });
      expect(report.tokens.subagent).toEqual(tokens);
      expect(report.byModel).toEqual({ "gpt-6-astra": tokens });
    }
  });

  test("keeps the first response on input plus output ties despite cached and reasoning subsets", () => {
    const session = parseCodexSession(
      [
        codexMeta("main", "/repo"),
        codexTurn("a", "gpt-6-luna"),
        codexRecord("r1", "a", codexUsage(80, 0, 20, 0)),
        codexTurn("b", "gpt-6-astra"),
        codexRecord("r1", "b", codexUsage(60, 60, 40, 40)),
      ].join("\n"),
    );
    if (!session) throw new Error("fixture did not parse");
    expect(buildCodexReport([session]).byModel).toEqual({
      "gpt-6-luna": { input: 80, cached: 0, cacheWrite: 0, output: 20, reasoning: 0 },
    });
  });

  test("splits main and subagent, dedupes response ids across rollouts, reports no cost", () => {
    const main = parseCodexSession(
      [
        codexMeta("t1", "/repo"),
        codexTurn("a", "gpt-6-astra"),
        codexRecord("r1", "a", codexUsage(100, 80, 10, 4)),
      ].join("\n"),
    );
    const sub = parseCodexSession(
      [
        codexMeta("t2", "/repo", { subagent: { other: "guardian" } }),
        codexTurn("b", "gpt-6-astra"),
        codexRecord("r1", "b", codexUsage(100, 80, 10, 4)),
        codexRecord("r2", "b", codexUsage(50, 0, 5, 1)),
      ].join("\n"),
    );
    if (!main || !sub) throw new Error("fixture did not parse");
    const r = buildCodexReport([main, sub]);
    expect(r.sessions).toEqual({ main: 1, subagent: 1 });
    expect(r.requests).toEqual({ main: 1, subagent: 1 });
    expect(r.tokens.subagent).toEqual({
      input: 50,
      cached: 0,
      cacheWrite: 0,
      output: 5,
      reasoning: 1,
    });
    expect(r.byModel["gpt-6-astra"]?.input).toBe(150);
    expect(r.cost).toBeNull();
  });
});

describe("prefiltering parity on tricky JSONL inputs", () => {
  test("parseTranscript handles non-standard spacing, escaped quotes, reversed keys past 1 KiB, multi-byte UTF-8, corrupt mid-file & truncated trailing lines", () => {
    const bigPad = "🚀日本語".repeat(400);
    const lines = [
      // Huge non-assistant progress line with nested fake `"type":"assistant"` + `"usage"`
      JSON.stringify({
        type: "progress",
        data: { text: `escaped \\"assistant\\" \\"usage\\" ${bigPad}` },
      }),
      // Non-standard key spacing
      '{ "type" : "assistant" , "requestId" : "r-spaced" , "message" : { "model" : "claude-opus-5-5" , "usage" : { "input_tokens" : 11 , "output_tokens" : 22 , "cache_read_input_tokens" : 33 } } }',
      // Reversed keys where `"message"` (>1 KiB) precedes `"type"`
      `{ "pad" : "${bigPad}" , "message" : { "model" : "claude-sonnet-5-6" , "usage" : { "input_tokens" : 5 , "output_tokens" : 7 } } , "requestId" : "r-late-type" , "type" : "assistant" }`,
      // Mid-file corrupt JSON
      '{"type":"assistant","message":{"usage":{BROKEN',
      // Massive user tool_result with escaped quotes
      JSON.stringify({
        type: "user",
        message: { role: "user", content: `quoted "usage": {"input_tokens": 999} ${bigPad}` },
      }),
      // Valid line after corrupt line
      line("r-after", "claude-haiku-5-5", { input_tokens: 3, output_tokens: 4 }),
      // Truncated trailing line (no newline)
      '{"type":"assistant","requestId":"r-trunc","message":{"model":"claude-opus-5-5","usage":{"input_tokens":10',
    ];
    const parsed = parseTranscript(lines.join("\n"));
    expect(parsed.map((r) => [r.id, r.model, r.tokens.input, r.tokens.output])).toEqual([
      ["r-spaced", "claude-opus-5-5", 11, 22],
      ["r-late-type", "claude-sonnet-5-6", 5, 7],
      ["r-after", "claude-haiku-5-5", 3, 4],
    ]);
  });

  test("parseCodexSession handles non-standard spacing, reversed keys past 1 KiB, multi-byte UTF-8, huge response_item, corrupt mid-file & truncated trailing lines", () => {
    const bigPad = "🔥中文".repeat(500);
    const lines = [
      codexMeta("cx-tricky", "/repo/🚀"),
      // Huge response_item that should be skipped without losing accuracy
      JSON.stringify({
        timestamp: "2026-12-30T10:00:00Z",
        type: "response_item",
        payload: { type: "message", content: `fake "token_usage_record" ${bigPad}` },
      }),
      // Non-token_count event_msg (must be ignored)
      JSON.stringify({
        type: "event_msg",
        payload: { type: "agent_message", text: bigPad },
      }),
      // Spaced turn_context
      '{ "type" : "turn_context" , "payload" : { "turn_id" : "t1" , "model" : "gpt-6-astra" } }',
      // Reversed keys past 1 KiB for token_usage_record
      `{ "pad" : "${bigPad}" , "payload" : { "response_id" : "resp-1" , "turn_id" : "t1" , "usage" : { "input_tokens" : 400 , "cached_input_tokens" : 300 , "output_tokens" : 50 , "reasoning_output_tokens" : 10 } } , "type" : "token_usage_record" }`,
      // Mid-file corrupt JSON
      '{"type":"token_usage_record","payload":{BROKEN',
      // event_msg token_count with spacing (updates peakContextShare)
      '{ "type" : "event_msg" , "payload" : { "type" : "token_count" , "info" : { "model_context_window" : 1000 , "last_token_usage" : { "input_tokens" : 400 , "output_tokens" : 50 } , "total_token_usage" : { "total_tokens" : 450 } } } }',
      // Truncated trailing line
      '{"type":"token_usage_record","payload":{"response_id":"resp-2","turn_id":"t1","usage":{"input_tokens":',
    ];
    const parsed = parseCodexSession(lines.join("\n"));
    expect(parsed?.cwd).toBe("/repo/🚀");
    expect(parsed?.requests).toEqual([
      {
        id: "resp-1",
        model: "gpt-6-astra",
        tokens: { input: 400, cached: 300, cacheWrite: 0, output: 50, reasoning: 10 },
      },
    ]);
    expect(parsed?.peakContextShare).toBeCloseTo(0.4);
  });
});
