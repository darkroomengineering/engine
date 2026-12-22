// plugins/engine-jev without a host: its consent check gives the same answer as
// the copies in compaction-trigger and drift-fuse, its options grant nothing,
// and a pruned conversation keeps every message whole. What it sends, and when,
// is tested against Claude Code's own host in plugins/engine-jev/tests/ (run
// `claude plugin test plugins/engine-jev`; CI does not).

import { describe, expect, test } from "bun:test";
import { projectConsent as triggerConsent } from "../plugins/compaction-trigger/hooks/trigger.ts";
import { projectConsent as fuseConsent } from "../plugins/drift-fuse/hooks/fuse.ts";
import { projectConsent } from "../plugins/engine-jev/hooks/consent.ts";
import {
  applyVerdicts,
  collectToolCalls,
  estimateTokens,
  fitState,
  planRequests,
  requestBody,
  type Verdicts,
} from "../plugins/engine-jev/hooks/pruning.ts";
import { register } from "../plugins/engine-jev/hooks/register.ts";

const ROOT = "/fixtures/project";
const grant = { env: { CC_TYPESAFE_PROJECT: "1" } };
const deny = { env: { CC_TYPESAFE_PROJECT: "0" } };

/** What a settings file can be on disk: its text, or something unreadable. */
const FILES = {
  missing: undefined,
  empty: "{}",
  grant: JSON.stringify(grant),
  deny: JSON.stringify(deny),
  "wrong value type": JSON.stringify({ env: { CC_TYPESAFE_PROJECT: 1 } }),
  "wrong env type": JSON.stringify({ env: [] }),
  "not an object": "[]",
  "broken JSON": "{",
  unreadable: { kind: "file" },
  folder: { kind: "dir" },
  "dead link": { kind: "other" },
  hidden: { kind: "refused" },
} as const;
type FileName = keyof typeof FILES;
const fileNames = Object.keys(FILES) as FileName[];
/** What Claude Code has loaded for that file's source. */
const LOADED = { nothing: {}, grant, deny } as const;
const loadedNames = Object.keys(LOADED) as (keyof typeof LOADED)[];

interface Case {
  local: FileName;
  project: FileName;
  loadedLocal: keyof typeof LOADED;
  loadedProject: keyof typeof LOADED;
}

function engine(c: Case, extra: { configRoot?: string; repo?: string; moves?: boolean } = {}) {
  const files = new Map<string, (typeof FILES)[FileName]>([
    [`${ROOT}/.claude/settings.local.json`, FILES[c.local]],
    [`${ROOT}/.claude/settings.json`, FILES[c.project]],
  ]);
  let asked = 0;
  return {
    settings: {
      read: async (args?: { source?: string }) =>
        LOADED[args?.source === "local" ? c.loadedLocal : c.loadedProject],
    },
    session: {
      root: async () => (extra.moves && asked++ > 0 ? "/fixtures/elsewhere" : ROOT),
      repo: async () => (extra.repo ? { root: extra.repo } : null),
      info: async () => (extra.configRoot ? { configRoot: extra.configRoot } : {}),
    },
    fs: {
      stat: async (path: string) => {
        if (path.endsWith("/.claude")) return { kind: "dir" };
        const file = files.get(path);
        if (file === undefined) throw new Error(`stat ${path} failed: ENOENT`);
        if (typeof file === "string") return { kind: "file" };
        if (file.kind === "refused") throw new Error(`stat ${path} failed: EACCES`);
        return { kind: file.kind };
      },
      read: async (path: string) => {
        const file = files.get(path);
        if (typeof file !== "string") throw new Error(`read ${path} failed: EACCES`);
        return file;
      },
    },
    env: { get: async () => undefined, set: async () => {} },
  };
}

const cases: Case[] = fileNames.flatMap((local) =>
  fileNames.flatMap((project) =>
    loadedNames.flatMap((loadedLocal) =>
      loadedNames.map((loadedProject) => ({ local, project, loadedLocal, loadedProject })),
    ),
  ),
);

describe("projectConsent answers alike in all three plugins", () => {
  /** The decision without its wording, which each plugin phrases itself. */
  const decide = async (check: typeof projectConsent, $: ReturnType<typeof engine>) => {
    const { kind, ...rest } = await check($);
    return kind === "granted" ? { kind, ...rest } : { kind };
  };

  for (const [name, extra] of Object.entries({
    "one folder": {},
    "settings read from another folder": { configRoot: "/fixtures/config" },
    "a worktree": { repo: "/fixtures/main" },
    "a session that moves": { moves: true },
  })) {
    test(`${name}, over ${cases.length} states of the files and loaded settings`, async () => {
      let granted = 0;
      for (const c of cases) {
        const own = await decide(projectConsent, engine(c, extra));
        expect(await decide(triggerConsent, engine(c, extra)), JSON.stringify(c)).toEqual(own);
        expect(await decide(fuseConsent, engine(c, extra)), JSON.stringify(c)).toEqual(own);
        if (own.kind === "granted") granted++;
      }
      // Both answers occur, so agreement is not three checks that always refuse.
      if (name === "one folder" || name === "a worktree") expect(granted).toBeGreaterThan(0);
      if (name === "a session that moves") expect(granted).toBe(0);
    });
  }
});

test("a key and a grant stored in plugin options are never read", async () => {
  const options = {
    apiKey: "option-fixture-key",
    TYPESAFE_API_KEY: "option-fixture-key",
    CC_TYPESAFE_PROJECT: "1",
    enabled: true,
  };
  const read: string[] = [];
  const watched = new Proxy(options, {
    get(target, key) {
      read.push(String(key));
      return Reflect.get(target, key);
    },
  });
  await register((() => ({ catch() {} })) as unknown as Parameters<typeof register>[0], watched);
  expect(read).toEqual([]);
});

type Message = Parameters<typeof applyVerdicts>[0][number];

function conversation(calls: number, resultChars = 2000): Message[] {
  const messages: Message[] = [{ role: "user", text: "fix it", toolUses: [], handle: "first" }];
  for (let i = 0; i < calls; i++) {
    const tool_use_id = `toolu_${i}`;
    const text = "r".repeat(resultChars);
    messages.push(
      {
        role: "assistant",
        text: i === 0 ? "reading" : "",
        toolUses: [
          { tool_use_id, tool: "Read", input: { file_path: `${i}.ts` }, text, result: { text } },
        ],
        handle: `call ${i}`,
      },
      {
        role: "user",
        text: "",
        toolUses: [],
        toolResults: [{ tool_use_id, text, isError: false, result: { text } }],
        handle: `result ${i}`,
      },
    );
  }
  for (let i = 0; i < 6; i++) {
    messages.push({ role: "assistant", text: `recent ${i}`, toolUses: [], handle: `recent ${i}` });
  }
  return messages;
}

describe("applyVerdicts", () => {
  test("no verdict returns every message as the engine's own object", () => {
    const messages = conversation(3);
    const kept = applyVerdicts(messages, new Map());
    expect(kept).toHaveLength(messages.length);
    for (const [i, message] of kept.entries()) expect(message).toBe(messages[i] as Message);
  });

  test("a dropped call goes with its result, and text beside it stays", () => {
    const messages = conversation(2);
    const verdicts: Verdicts = new Map([
      ["toolu_0", "drop_call"],
      ["toolu_1", "drop_call"],
    ]);
    const kept = applyVerdicts(messages, verdicts);
    expect(kept.map((m) => m.text)).toEqual([
      "fix it",
      "reading",
      ...messages.slice(-6).map((m) => m.text),
    ]);
    expect(kept[1]).toEqual({ role: "assistant", text: "reading", toolUses: [] });
  });

  test("a dropped result keeps its head and a note, without the handle or the stored result", () => {
    const messages = conversation(1);
    const kept = applyVerdicts(messages, new Map([["toolu_0", "drop_result"]]));
    const text = `${"r".repeat(300)}\n[engine-jev truncated 1700 chars of this tool result; re-run the tool if needed]`;
    expect(kept[1]).toEqual({
      role: "assistant",
      text: "reading",
      toolUses: [{ tool_use_id: "toolu_0", tool: "Read", input: { file_path: "0.ts" }, text }],
    });
    expect(kept[2]).toEqual({
      role: "user",
      text: "",
      toolUses: [],
      toolResults: [{ tool_use_id: "toolu_0", text, isError: false }],
    });
  });

  test("a result too short to shorten is left alone", () => {
    const messages = conversation(1, 100);
    const kept = applyVerdicts(messages, new Map([["toolu_0", "drop_result"]]));
    expect(kept[2]).toBe(messages[2] as Message);
  });
});

describe("planRequests", () => {
  test("asks nothing about the first message, the newest six or a call without a result", () => {
    const call = (id: string): Message => ({
      role: "assistant",
      text: "",
      toolUses: [{ tool_use_id: id, tool: "Bash", input: { command: "ls" } }],
    });
    const result = (id: string): Message => ({
      role: "user",
      text: "",
      toolUses: [],
      toolResults: [{ tool_use_id: id, text: "out", isError: false }],
    });
    const messages = [
      call("first"),
      result("first"),
      call("open"),
      call("old"),
      result("old"),
      ...["a", "b", "c"].flatMap((id) => [call(id), result(id)]),
    ];
    const plan = planRequests(messages);
    expect(plan?.batches.flat().map((c) => c.toolUseId)).toEqual(["old"]);
    expect(planRequests(messages.slice(0, 3))).toBeUndefined();
  });

  test("every old call is asked about once, in requests under the token ceiling", () => {
    const plan = planRequests(conversation(600));
    if (!plan) throw new Error("expected a plan");
    const asked = plan.batches.flat().map((c) => c.toolUseId);
    // The last call's result is not among the newest six messages.
    expect(asked).toHaveLength(600);
    expect(new Set(asked).size).toBe(600);
    expect(plan.batches.length).toBeGreaterThan(1);
    for (const batch of plan.batches) {
      expect(estimateTokens(requestBody(plan.state, batch))).toBeLessThanOrEqual(30_000);
    }
  });

  test("a long conversation is shortened until its state fits", () => {
    const words = "a long paragraph about the parser and its many edge cases ".repeat(40);
    const messages = conversation(200).flatMap((m, i): Message[] => [
      m,
      { role: i % 2 ? "user" : "assistant", text: `${i} ${words}`, toolUses: [] },
    ]);
    const { state, tokens } = fitState(messages, collectToolCalls(messages));
    expect(tokens).toBeLessThanOrEqual(25_000);
    expect(JSON.stringify(state)).toContain("chars omitted");
  });

  test("one that cannot be shortened enough is refused with a fixed phrase", () => {
    expect(() => planRequests(conversation(5000))).toThrow("too large to ask about");
  });
});
