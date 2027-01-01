import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  countTranscript,
  emptyCounts,
  firingsFor,
  firingsForTool,
  flattenHooks,
  loadHookEntries,
  matchesFilter,
  matchesTool,
  median,
  percentile,
  type SessionCounts,
} from "../src/lib/hook-frequency.ts";
import { stopRows } from "../src/scripts/hook-report.ts";

const config = {
  hooks: {
    PreToolUse: [
      {
        matcher: "Edit|Write",
        hooks: [{ type: "command", command: 'bun "$HOME/.claude/src/hooks/freeze-guard.ts"' }],
      },
      {
        matcher: "Bash",
        hooks: [
          {
            type: "command",
            if: "Bash(gh*pr create*) Bash(gh*pr ready*)",
            command: 'bun "$HOME/.claude/src/hooks/pre-pr-proof.ts"',
          },
        ],
      },
    ],
    PostToolUse: [
      {
        matcher: "Write|Edit",
        hooks: [{ type: "command", command: 'bun "$HOME/.claude/src/scripts/post-edit.ts"' }],
      },
    ],
    UserPromptSubmit: [
      { hooks: [{ type: "command", command: 'bun "$HOME/.claude/src/hooks/quota-steer.ts"' }] },
    ],
    SubagentStart: [
      {
        hooks: [
          {
            type: "command",
            command: 'bun "$HOME/.claude/src/scripts/swarm-log.ts" start',
            async: true,
          },
        ],
      },
    ],
    Notification: [
      { hooks: [{ type: "command", command: 'bun "$HOME/.claude/src/scripts/notify.ts"' }] },
    ],
  },
};

const use = (id: string, name: string, input: Record<string, unknown> = {}) =>
  JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name, input }] },
  });
const result = (id: string, isError: boolean) =>
  JSON.stringify({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: "x" }],
    },
  });
const prompt = (text: string) =>
  JSON.stringify({ type: "user", message: { role: "user", content: text } });

const transcript = [
  prompt("fix it"),
  use("t1", "Edit"),
  use("t1", "Edit"), // repeated line for the same content block
  result("t1", false),
  use("t2", "Write"),
  result("t2", true),
  use("t3", "Bash", { command: "gh pr create --fill" }),
  result("t3", false),
  use("t4", "Bash", { command: "ls" }),
  result("t4", false),
  use("t5", "Agent"),
  JSON.stringify({ type: "user", isMeta: true, message: { content: "meta" } }),
  JSON.stringify({ type: "system", subtype: "compact_boundary" }),
  JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 1000 }),
  JSON.stringify({
    type: "system",
    subtype: "stop_hook_summary",
    hookInfos: [
      { command: "a", durationMs: 40 },
      { command: "b", durationMs: 90 },
    ],
  }),
  "{not json",
].join("\n");

describe("flattenHooks", () => {
  test("derives ids from the script name and trailing argument", () => {
    const ids = flattenHooks(config).map((e) => e.id);
    expect(ids).toEqual([
      "freeze-guard",
      "pre-pr-proof",
      "post-edit",
      "quota-steer",
      "swarm-log start",
      "notify",
    ]);
    expect(flattenHooks(config).find((e) => e.id === "swarm-log start")?.async).toBe(true);
  });
});

describe("matchers", () => {
  test("match the whole tool name", () => {
    expect(matchesTool("Edit", "Edit")).toBe(true);
    expect(matchesTool("Edit", "MultiEdit")).toBe(false);
    expect(matchesTool("Write|Edit", "Write")).toBe(true);
    expect(matchesTool(null, "Anything")).toBe(true);
  });

  test("if filters glob the Bash command and keep the rule's tool", () => {
    const f = "Bash(gh*pr create*) Bash(gh*pr ready*)";
    expect(matchesFilter(f, "Bash", "gh pr create --fill")).toBe(true);
    expect(matchesFilter(f, "Bash", "gh pr ready 12")).toBe(true);
    expect(matchesFilter(f, "Bash", "gh pr view")).toBe(false);
    expect(matchesFilter(f, "Edit", "")).toBe(false);
    expect(matchesFilter(null, "Edit", "")).toBe(true);
  });

  test("Bash filters match subcommands past leading assignments", () => {
    const filter = "Bash(git *)";
    expect(matchesFilter(filter, "Bash", "FOO=1 git status")).toBe(true);
    expect(matchesFilter(filter, "Bash", "ls && GIT_TRACE=1 git push")).toBe(true);
    expect(matchesFilter(filter, "Bash", "git status | cat")).toBe(true);
    expect(matchesFilter(filter, "Bash", "echo 'ls && git push'")).toBe(false);
    expect(matchesFilter(filter, "Bash", "ls")).toBe(false);
    expect(matchesFilter(filter, "Bash", "echo 'unclosed")).toBe(true);
  });

  test("a single trailing wildcard also matches the bare prefix", () => {
    expect(matchesFilter("Bash(git *)", "Bash", "git")).toBe(true);
    expect(matchesFilter("Bash(git *)", "Bash", "gitk")).toBe(false);
    expect(matchesFilter("Bash(git log *)", "Bash", "git log")).toBe(true);
    expect(matchesFilter("Bash(* --help *)", "Bash", "git --help")).toBe(false);
  });

  test("Bash filters check commands inside substitutions", () => {
    expect(matchesFilter("Bash(git *)", "Bash", 'echo "$(git)"')).toBe(true);
    expect(matchesFilter("Bash(git *)", "Bash", "echo `git status`")).toBe(true);
    expect(matchesFilter("Bash(git *)", "Bash", "echo $(date)")).toBe(false);
    expect(matchesFilter("Bash(git *)", "Bash", "echo '$(git)'")).toBe(false);
    expect(matchesFilter("Bash(git *)", "Bash", "$(command -v git) status")).toBe(false);
  });

  test("Bash filters specifying arguments fire on unresolved expansions", () => {
    const filter = "Bash(git push *)";
    expect(matchesFilter(filter, "Bash", "echo $(date)")).toBe(true);
    expect(matchesFilter(filter, "Bash", "echo `date`")).toBe(true);
    expect(matchesFilter(filter, "Bash", 'echo "$CMD"')).toBe(true);
    expect(matchesFilter(filter, "Bash", "$(command -v date)")).toBe(true);
    expect(matchesFilter(filter, "Bash", "echo '$(date)'")).toBe(false);
    expect(matchesFilter(filter, "Bash", "echo '$CMD'")).toBe(false);
  });
});

describe("countTranscript and firingsFor", () => {
  const s = emptyCounts("s1");
  countTranscript(transcript, s, true);
  const by = (id: string) => {
    const e = flattenHooks(config).find((h) => h.id === id);
    if (!e) throw new Error(id);
    return firingsFor(e, s);
  };

  test("counts deduped tool calls, prompts, compactions, turns and spawns", () => {
    expect(s.calls.map((c) => c.tool)).toEqual(["Edit", "Write", "Bash", "Bash", "Agent"]);
    expect(s.prompts).toBe(1);
    expect(s.compactions).toBe(1);
    expect(s.turns).toBe(1);
    expect(s.subagentSpawns).toBe(1);
    expect(s.activeMs).toBe(1000);
    expect(s.stopHooks).toEqual([
      { command: "a", durationMs: 40 },
      { command: "b", durationMs: 90 },
    ]);
    expect(s.stopWallMs).toEqual([90]);
  });

  test("maps matchers to firings", () => {
    expect(by("freeze-guard")).toBe(2); // Edit + Write
    expect(by("pre-pr-proof")).toBe(1); // only the gh pr create call
    expect(by("quota-steer")).toBe(1);
    expect(by("swarm-log start")).toBe(1);
  });

  test("a failed call fires no PostToolUse, and an event without a record is null", () => {
    expect(by("post-edit")).toBe(1); // the failed Write is excluded
    expect(by("notify")).toBeNull();
  });

  test("counts steering output once from each transcript attachment", () => {
    const context = (hookEvent: string, ...content: string[]) => ({
      type: "hook_additional_context",
      hookEvent,
      content,
    });
    const quota = "[quota:critical] Quota is nearly spent.";
    const attachments = [
      context("UserPromptSubmit", quota),
      context("PreToolUse", "[team-knowledge] Notes that may apply to this step:\n- note"),
      context(
        "PostToolUse",
        "Review queue: 3 agent results unreviewed.\nSaved a `project` learning locally (example).",
        "You committed 3 agents' work ~10s after the first spawn.",
      ),
      { type: "hook_success", hookEvent: "UserPromptSubmit", stdout: quota },
      context("PreToolUse", quota),
      {
        type: "hook_blocking_error",
        hookEvent: "Stop",
        blockingError: { blockingError: "Your turn ends with a question in prose. Use the tool." },
      },
    ];
    const counts = emptyCounts("steering");
    countTranscript(transcript, counts, true);
    countTranscript(
      attachments
        .map((attachment) => JSON.stringify({ type: "attachment", attachment }))
        .join("\n"),
      counts,
      false,
    );
    expect(counts.steeringOutputs).toEqual({
      "quota-steer": 1,
      "tool-cadence": 1,
      "promote-memory": 1,
      "knowledge-hint": 1,
      "ask-gate": 1,
    });
  });
});

describe("percentile", () => {
  test("uses nearest rank", () => {
    expect(median([5, 1, 3])).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
    expect(percentile([], 50)).toBe(0);
  });
});

describe("prefiltering parity, edge cases, and scale", () => {
  test("handles non-standard spacing, escaped quotes, reversed keys, multi-byte UTF-8, corrupt & truncated lines, and out-of-order timestamps", () => {
    const bigPad = "x".repeat(1500);
    const lines = [
      // Valid first timestamp
      '  { "type" : "progress" , "timestamp" : "2026-07-01T10:00:00.000Z" , "data" : { "note" : "🚀 日本語 \\"tool_use\\"" } }',
      // Corrupt line with an extreme timestamp that MUST be ignored
      '{not json "timestamp":"1999-01-01T00:00:00.000Z"',
      // User prompt mentioning literal "tool_result" and escaped quotes
      JSON.stringify({
        type: "user",
        timestamp: "2026-07-01T10:01:00.000Z",
        message: { role: "user", content: 'Fix "tool_result" with "is_error":true 🚀' },
      }),
      // Assistant tool_use with non-standard spacing and reversed keys past 1 KiB
      `{ "pad" : "${bigPad}" , "message" : { "content" : [ { "type" : "tool_use" , "id" : "u1" , "name" : "Bash" , "input" : { "command" : "git status" } } ] } , "type" : "assistant" , "timestamp" : "2026-07-01T10:02:00.000Z" }`,
      // Successful tool_result (is_error: false) — should NOT fail u1 or count as prompt
      `{ "type" : "user" , "timestamp" : "2026-07-01T10:03:00.000Z" , "message" : { "role" : "user" , "content" : [ { "type" : "tool_result" , "tool_use_id" : "u1" , "is_error" : false , "content" : "${bigPad}" } ] } }`,
      // Second tool_use that fails
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-07-01T10:04:00.000Z",
        message: { content: [{ type: "tool_use", id: "u2", name: "Edit", input: {} }] },
      }),
      // Error tool_result with spaced `"is_error" : true`
      `{ "type" : "user" , "timestamp" : "2026-07-01T10:05:00.000Z" , "message" : { "role" : "user" , "content" : [ { "type" : "tool_result" , "tool_use_id" : "u2" , "is_error" : true , "content" : "boom" } ] } }`,
      // Out-of-order earlier timestamp on a progress line (MUST lower firstTs!)
      JSON.stringify({
        type: "progress",
        timestamp: "2026-07-01T09:50:00.000Z",
        data: { text: bigPad },
      }),
      // Out-of-order later timestamp on a progress line (MUST raise lastTs!)
      JSON.stringify({
        type: "progress",
        timestamp: "2026-07-01T10:30:00.000Z",
        data: { text: bigPad },
      }),
      // System turn_duration + stop_hook_summary with spaces
      '{ "type" : "system" , "subtype" : "turn_duration" , "durationMs" : 2500 , "timestamp" : "2026-07-01T10:10:00.000Z" }',
      // Mid-file corrupt JSON
      '{"type":"assistant","message":BROKEN',
      // Truncated trailing line (no closing brace or newline)
      '{"type":"user","timestamp":"2099-01-01T00:00:00.000Z","message":{"content":"truncated',
    ];
    const s = emptyCounts("tricky");
    countTranscript(lines.join("\n"), s, true);
    expect(s.prompts).toBe(1);
    expect(s.calls).toEqual([
      { tool: "Bash", command: "git status", failed: false },
      { tool: "Edit", command: "", failed: true },
    ]);
    expect(s.turns).toBe(1);
    expect(s.activeMs).toBe(2500);
    // 09:50:00Z -> 10:30:00Z = 40 minutes = 2,400,000 ms
    expect(s.spanMs).toBe(40 * 60 * 1000);
  });

  test("firingsFor and firingsForTool match naive semantics across 32 real hooks x 100 sessions x 2,000 calls", async () => {
    const entries = await loadHookEntries(resolve(import.meta.dir, "../config/40-hooks.json"));
    const tools = ["Read", "Edit", "Write", "Bash", "Grep", "Glob", "Agent"];
    const bashCmds = [
      "git status",
      "git diff --stat",
      "bun test",
      "bun add zod",
      "ls -la",
      'echo "$FOO"',
      "FOO=1 git push origin main",
      "echo 'unclosed",
    ];
    const sessions: SessionCounts[] = [];
    for (let si = 0; si < 100; si++) {
      const s = emptyCounts(`s-${si}`);
      s.prompts = 5 + (si % 7);
      s.turns = 10 + (si % 5);
      s.compactions = si % 3;
      s.subagentSpawns = si % 4;
      for (let ci = 0; ci < 2000; ci++) {
        const tool = tools[(si + ci) % tools.length] as string;
        const command = tool === "Bash" ? (bashCmds[(si + ci) % bashCmds.length] as string) : "";
        s.calls.push({ tool, command, failed: ci % 29 === 0 });
      }
      sessions.push(s);
    }

    // Verify exact parity on a sample of sessions against direct per-call evaluation
    for (const entry of entries) {
      for (const s of [sessions[0], sessions[50], sessions[99]]) {
        if (!s) continue;
        const actual = firingsFor(entry, s);
        if (
          entry.event === "PreToolUse" ||
          entry.event === "PostToolUse" ||
          entry.event === "PostToolUseFailure"
        ) {
          const expected = s.calls.filter((c) => {
            if (entry.event === "PostToolUse" && c.failed) return false;
            if (entry.event === "PostToolUseFailure" && !c.failed) return false;
            if (!matchesTool(entry.matcher, c.tool)) return false;
            if (
              entry.event !== "PostToolUseFailure" &&
              !matchesFilter(entry.filter, c.tool, c.command)
            ) {
              return false;
            }
            return true;
          }).length;
          expect(actual).toBe(expected);

          // Sum of per-tool firingsForTool must equal total firingsFor
          let toolSum = 0;
          for (const tool of tools) {
            toolSum += firingsForTool(entry, s, tool) ?? 0;
          }
          expect(toolSum).toBe(expected);
        }
      }
    }

    // Exercise all 100 sessions x all 32 hooks
    let totalFirings = 0;
    for (const entry of entries) {
      for (const s of sessions) {
        totalFirings += firingsFor(entry, s) ?? 0;
      }
    }
    expect(totalFirings).toBeGreaterThan(0);
  });

  test("stopRows aggregates 15,000 Stop firings accurately without quadratic blowup", () => {
    const s = emptyCounts("stops");
    for (let i = 1; i <= 15_000; i++) {
      s.stopHooks.push({
        command: i % 3 === 0 ? "ask-gate.ts" : "stop-gate.ts",
        durationMs: i % 1000,
      });
    }
    const rows = stopRows([s]);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.command).toBe("stop-gate.ts");
    expect(rows[0]?.n).toBe(10_000);
    expect(rows[1]?.command).toBe("ask-gate.ts");
    expect(rows[1]?.n).toBe(5_000);
    expect(rows[0]?.p50).toBe(499);
    expect(rows[0]?.p95).toBe(949);
  });
});
