// plugins/engine-jev without Claude Code: its consent check gives the same answer
// as the copies in compaction-trigger and drift-fuse, its registered handlers send
// only on a fresh check, its options grant nothing, and a pruned conversation
// keeps every message whole. Every rule about what it sends, and when, is tested
// on Claude Code's own host in plugins/engine-jev/tests/ (run
// `claude plugin test plugins/engine-jev`; CI has no Claude Code to run it with).

import { describe, expect, test } from "bun:test";
import { projectConsent as triggerConsent } from "../plugins/compaction-trigger/hooks/trigger.ts";
import { projectConsent as fuseConsent } from "../plugins/drift-fuse/hooks/fuse.ts";
import manifest from "../plugins/engine-jev/.claude-plugin/plugin.json";
import { lookUpFolder } from "../plugins/engine-jev/hooks/confirmation.ts";
import { CONSENT, maySend, projectSays } from "../plugins/engine-jev/hooks/consent.ts";
import { maskMessages } from "../plugins/engine-jev/hooks/masking.ts";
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
import { takeSnapshot } from "../plugins/engine-jev/hooks/snapshot.ts";
import { confirmedFolder } from "./support/engine-jev.ts";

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
    state: { get: async () => ({ value: [] }) },
    ...confirmedFolder(ROOT),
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
  /** engine-jev's answer about CC_TYPESAFE_PROJECT alone. */
  const projectConsent = async ($: ReturnType<typeof engine>) =>
    projectSays(await takeSnapshot($), CONSENT);
  /** The decision without its wording, which each plugin phrases itself. */
  const decide = async (
    check: typeof triggerConsent | typeof projectConsent,
    $: ReturnType<typeof engine>,
  ) => {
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

const PLUGIN = "engine-jev@cc-settings";
const HOME_FILE = "/fixtures/home/.claude/settings.json";
const PROJECT_FILE = `${ROOT}/.claude/settings.json`;
const approved = { env: { CC_TYPESAFE_PROJECT: "1" }, enabledPlugins: { [PLUGIN]: true } };

/**
 * A fake Claude Code whose settings are its files. `onCall` runs before each call
 * is answered, with its name and first argument.
 */
function fakeHost(project: object, onCall: (name: string, arg: unknown) => void = () => {}) {
  const files: Record<string, object> = {
    [HOME_FILE]: { env: { TYPESAFE_API_KEY: "user-fixture-key" } },
    [PROJECT_FILE]: project,
  };
  const sources: Record<string, string> = { user: HOME_FILE, project: PROJECT_FILE };
  const variables: Record<string, string> = {
    HOME: "/fixtures/home",
    TYPESAFE_API_KEY: "shell-fixture-key",
  };
  const requests: { url: string; body: string; headers: object }[] = [];
  const lines: string[] = [];
  const conversation: { role: string; text: string; toolUses: never[] }[] = [];
  let note: { value?: unknown; version: number } = { version: 0 };
  const answer =
    <A extends unknown[], T>(name: string, give: (...args: A) => T) =>
    async (...args: A): Promise<T> => {
      onCall(name, args[0]);
      return give(...args);
    };
  const missing = (path: string): never => {
    throw new Error(`stat ${path} failed: ENOENT`);
  };
  const $ = {
    ...confirmedFolder(ROOT),
    settings: {
      read: answer(
        "settings.read",
        (args: { source: string }) => files[sources[args.source] ?? ""] ?? {},
      ),
    },
    session: {
      root: answer("session.root", () => ROOT),
      repo: answer("session.repo", () => null),
      info: answer("session.info", () => ({ dataRules: [] })),
      messages: answer("session.messages", ({ last = 0 }: { last?: number }) =>
        conversation.map((row, i) => ({ ...row, uuid: `row-${i}` })).slice(-last),
      ),
      redact: answer("session.redact", (text: string) => text),
    },
    fs: {
      stat: answer("fs.stat", (path: string) => {
        if (path === ROOT || path.endsWith("/.claude")) return { kind: "dir", realPath: path };
        return files[path] ? { kind: "file", realPath: path } : missing(path);
      }),
      read: answer("fs.read", (path: string) => JSON.stringify(files[path])),
    },
    env: { get: answer("env.get", (name: string) => variables[name]) },
    state: {
      get: answer("state.get", ({ plugin }: { plugin: string }) =>
        plugin === "engine"
          ? { value: [{ name: "engine-jev", state: "enabled" }], version: 1 }
          : note,
      ),
      set: answer("state.set", (_ref: unknown, value: unknown) => {
        note = { value, version: note.version + 1 };
        return { isSet: true, version: note.version };
      }),
    },
    http: {
      fetch: answer(
        "http.fetch",
        (url: string, { body, headers }: { body: string; headers: object }) => {
          requests.push({ url, body, headers });
          const { questions } = JSON.parse(body) as { questions: object };
          const answers = Object.fromEntries(
            Object.keys(questions).map((name) => [name, { noul: 0 }]),
          );
          return { status: 200, ok: true, text: JSON.stringify({ answers }) };
        },
      ),
    },
    ui: {
      log: (text: string, options?: { to?: string }) => void (options?.to || lines.push(text)),
    },
  };
  return { $, files, requests, lines, conversation };
}

/** The handlers the plugin registers, called the way Claude Code calls them. */
async function registered(options: object = {}) {
  type Handler = ($: unknown, event: object, next: unknown) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  const on = (name: string, handler: Handler) => {
    handlers.set(name, handler);
    return { catch() {} };
  };
  await register(on as unknown as Parameters<typeof register>[0], options);
  return async (host: ReturnType<typeof fakeHost>, name: string, event: object) => {
    const next = Object.assign(async () => "native", { signal: new AbortController().signal });
    const handler = handlers.get(name);
    if (!handler) throw new Error(`no handler for ${name}`);
    return handler(host.$, event, next);
  };
}

/** A first turn, then one compaction of an old conversation. */
async function compactOnce(host: ReturnType<typeof fakeHost>, options?: object) {
  const call = await registered(options);
  host.conversation.push({ role: "user", text: "fix it", toolUses: [] });
  await call(host, "turn.start", { text: "fix it", turnId: "t" });
  return call(host, "session.compact", { trigger: "manual", messages: conversation(3) });
}

describe("the registered session.compact handler", () => {
  test("sends once with full approval, and says so", async () => {
    const host = fakeHost(approved);
    expect(await compactOnce(host)).toMatchObject({ messages: expect.any(Array) });
    expect(host.requests).toMatchObject([
      {
        url: "https://api.typesafe.ai/v1/systemone",
        headers: { authorization: "Bearer user-fixture-key" },
      },
    ]);
    expect(host.lines).toEqual([
      expect.stringContaining("can send this conversation to api.typesafe.ai"),
      expect.stringContaining("sent 1 request(s) to api.typesafe.ai"),
    ]);
  });

  test("sends nothing without approval", async () => {
    for (const project of [{}, grant, { enabledPlugins: approved.enabledPlugins }]) {
      const host = fakeHost(project);
      expect(await compactOnce(host)).toBe("native");
      expect(host.requests).toEqual([]);
      expect(host.lines).toEqual([]);
    }
  });

  // The first check has passed by then, so only the one before the request is
  // left to notice.
  for (const at of ["masking", "the key lookup"]) {
    test(`sends nothing when approval ends during ${at}`, async () => {
      let isMasking = false;
      const host = fakeHost(approved, (call, arg) => {
        if (call === "session.redact") isMasking = true;
        // The first read of user settings after masking is the key lookup.
        const isKey = isMasking && (arg as { source?: string } | undefined)?.source === "user";
        if (at === "masking" ? isMasking : isKey) host.files[PROJECT_FILE] = deny;
      });
      expect(await compactOnce(host)).toBe("native");
      expect(host.files[PROJECT_FILE]).toBe(deny);
      expect(host.requests).toEqual([]);
    });
  }

  test("sends nothing after a row joined from another folder", async () => {
    const host = fakeHost(approved);
    const call = await registered();
    host.conversation.push({ role: "user", text: "fix it", toolUses: [] });
    await call(host, "turn.start", { text: "fix it", turnId: "t" });
    host.$.session.root = async () => "/fixtures/elsewhere";
    await call(host, "session.append", { door: "command" });
    host.$.session.root = async () => ROOT;
    const compact = { trigger: "manual", messages: conversation(3) };
    expect(await call(host, "session.compact", compact)).toBe("native");
    expect(host.requests).toEqual([]);
  });

  test("reads no option, and one that holds a key and a grant approves nothing", async () => {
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
    const unapproved = fakeHost({});
    expect(await compactOnce(unapproved, watched)).toBe("native");
    expect(unapproved.requests).toEqual([]);
    // The approved path runs every line that could use an option.
    expect(await compactOnce(fakeHost(approved), watched)).toMatchObject({
      messages: expect.any(Array),
    });
    expect(read).toEqual([]);
  });
});

test("installing the plugin leaves it off", () => {
  expect(manifest.defaultEnabled).toBe(false);
});

// Neither state approves a send, so no mix of the two may: a check that read the
// plugin's setting before the change and the consent after it would.
for (const [name, before, after] of [
  [
    "enabled, then approved",
    { enabledPlugins: { [PLUGIN]: true } },
    { ...grant, enabledPlugins: { [PLUGIN]: false } },
  ],
  ["approved, then enabled", grant, { ...deny, enabledPlugins: { [PLUGIN]: true } }],
] as const) {
  test(`one check never mixes two states of the settings: ${name}`, async () => {
    let changes = 0;
    for (let at = 1; changes === at - 1; at++) {
      let calls = 0;
      const host = fakeHost(before, () => {
        if (++calls !== at) return;
        host.files[PROJECT_FILE] = after;
        changes++;
      });
      expect((await maySend(host.$)).kind, `changed at call ${at}`).not.toBe("granted");
    }
    expect(changes).toBeGreaterThan(10);
  });
}

test("a host that answers something other than text masks nothing, so planning fails", async () => {
  const redact = async () => ({ deny: "no" });
  await expect(maskMessages({ session: { redact } }, conversation(1))).rejects.toThrow();
  await expect(maskMessages({ session: {} }, conversation(1))).rejects.toThrow();
});

test("maskMessages skips maskBeside IPC calls on non-string primitives while still redacting secrets", async () => {
  const seen: string[] = [];
  const redact = async (text: string) => {
    seen.push(text);
    return text
      .replace(/SECRET-\w+/g, "[REDACTED]")
      .replace(/("password":")[^"]+"/g, '$1[REDACTED]"');
  };
  const messages: Message[] = [
    {
      role: "assistant",
      text: "",
      toolUses: [
        {
          tool_use_id: "toolu_prim",
          tool: "Read",
          input: {
            file_path: "src/a.ts",
            password: "hunter2",
            offset: 10,
            limit: 200,
            replace_all: false,
            quiet: true,
            extra: null,
            unset: undefined,
          },
        },
      ],
    },
  ];
  const masked = await maskMessages({ session: { redact } }, messages);
  const input = masked[0]?.toolUses[0]?.input as Record<string, unknown>;
  expect(JSON.stringify(input)).not.toContain("hunter2");
  expect(JSON.stringify(input)).toContain("[REDACTED]");
  // None of the non-string primitives should trigger a standalone maskBeside IPC call.
  for (const key of ["offset", "limit", "replace_all", "quiet", "extra", "unset"]) {
    expect(seen.some((s) => s.startsWith(`{"${key}":`))).toBe(false);
  }
  // 2 string values + 2 maskBeside for strings + 1 whole-input pass = 5 IPC calls (down from 11).
  expect(seen.length).toBe(5);
});

test("lookUpFolder caches IOPlatformUUID per process host, isolates distinct hosts, and never caches failures", async () => {
  let ioregCalls = 0;
  let shouldFail = true;
  const hostA = {
    fs: { stat: async (path: string) => ({ kind: "dir", realPath: path }) },
    store: { get: async () => undefined },
    process: {
      run: async ([, , program = ""]: readonly string[]) => {
        if (program === "/usr/bin/stat") return { exitCode: 0, stdout: "11 101\n" };
        if (program === "/usr/sbin/ioreg") {
          ioregCalls++;
          if (shouldFail) return { exitCode: 1, stdout: "" };
          return {
            exitCode: 0,
            stdout: '"IOPlatformUUID" = "00000000-1111-4222-8333-444444444444"\n',
          };
        }
        throw new Error(`unexpected program ${program}`);
      },
    },
  };

  // Failure is NOT cached.
  await expect(lookUpFolder(hostA, "/fixtures/a")).rejects.toThrow();
  expect(ioregCalls).toBe(1);

  // Subsequent success is cached per hostA.process.
  shouldFail = false;
  const first = await lookUpFolder(hostA, "/fixtures/a");
  const second = await lookUpFolder(hostA, "/fixtures/a");
  expect(first).toEqual(second);
  expect(ioregCalls).toBe(2);

  // Distinct process host with a different hardware UUID is never polluted by hostA's cache.
  const hostB = {
    ...hostA,
    process: {
      run: async ([, , program = ""]: readonly string[]) => {
        if (program === "/usr/bin/stat") return { exitCode: 0, stdout: "11 101\n" };
        return {
          exitCode: 0,
          stdout: '"IOPlatformUUID" = "99999999-1111-4222-8333-444444444444"\n',
        };
      },
    },
  };
  const fromB = await lookUpFolder(hostB, "/fixtures/a");
  expect(fromB.machine).not.toBe(first.machine);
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

describe("estimateTokens parity", () => {
  const REFERENCE_TOKEN_PIECES = /[A-Za-z]+|\d+|[^\sA-Za-z\d]/g;
  function referenceEstimateTokens(text: string): number {
    let tokens = 0;
    for (const [piece] of text.matchAll(REFERENCE_TOKEN_PIECES)) {
      if (/^\d/.test(piece)) tokens += piece.length / 2;
      else if (/^[A-Za-z]/.test(piece)) tokens += 1 + Math.floor((piece.length - 1) / 6);
      else tokens += 0.9;
    }
    return Math.ceil(tokens);
  }

  test("matches reference regex on every UTF-16 code unit (0x0000..0xFFFF)", () => {
    for (let code = 0; code <= 0xffff; code++) {
      const ch = String.fromCharCode(code);
      expect(estimateTokens(ch)).toBe(referenceEstimateTokens(ch));
    }
  });

  test("matches reference regex on edge cases, Unicode, emoji, surrogates, and large JSON", () => {
    const samples = [
      "",
      "   \t\n\r\v\f\u00a0\u1680\u2000\u200a\u2028\u2029\u202f\u205f\u3000\ufeff",
      "..........", // 10 punctuation symbols: IEEE 754 0.9 * 10 boundary
      "!@#$%^&*()_+-=[]{}|;':\",./<>?",
      "0 12 123 1234 12345 12345678901234567890",
      "a ab abcdef abcdefg abcdefghijkl abcdefghijklm supercalifragilisticexpialidocious",
      "Hello, 世界! 🚀👨‍👩‍👧‍👦 café naïve résumé — … \uD800\uDC00 \uD83D",
      "foo123bar456_baz-qux.json:42:10 -> [ok] 9999ch",
      JSON.stringify(
        Array.from({ length: 400 }, (_, i) => ({
          i,
          role: i % 2 === 0 ? "assistant" : "user",
          text: `Message #${i}: Café 🚀 — path/to/file_${i}.ts (${"abcdef".repeat(12)})`,
          tool_calls: [
            {
              id: `t${i + 1}`,
              tool: "Edit",
              input: JSON.stringify({ file_path: `src/mod-${i}.ts`, line: i * 17, ok: true }),
              result: `ok, ${i * 31} chars (omitted)`,
            },
          ],
        })),
      ),
    ];
    for (const sample of samples) {
      expect(estimateTokens(sample)).toBe(referenceEstimateTokens(sample));
    }
  });
});

describe("fitState large-session parity across all shrink stages", () => {
  function buildLargeSession(
    callPairs: number,
    opts: { inputLen?: number; textLen?: number; interleaveTextOnly?: boolean } = {},
  ): Message[] {
    const inputLen = opts.inputLen ?? 400;
    const textLen = opts.textLen ?? 800;
    const messages: Message[] = [
      { role: "user", text: "Refactor the parser and keep tests passing.", toolUses: [] },
    ];
    for (let i = 0; i < callPairs; i++) {
      const tool_use_id = `toolu_large_${i}`;
      const resultText = `out_${i}_${"z".repeat(1200)}`;
      messages.push(
        {
          role: "assistant",
          text:
            i % 3 === 0 ? `Step ${i}: ${"analysis token ".repeat(Math.ceil(textLen / 15))}` : "",
          toolUses: [
            {
              tool_use_id,
              tool: i % 2 === 0 ? "Read" : "Grep",
              input: {
                file_path: `src/module_${i}.ts`,
                payload: "p".repeat(inputLen),
                nested: { n: i, flags: ["a", "b"] },
              },
              text: resultText,
            },
          ],
        },
        {
          role: "user",
          text: "",
          toolUses: [],
          toolResults: [{ tool_use_id, text: resultText, isError: i % 11 === 0 }],
        },
      );
      if (opts.interleaveTextOnly) {
        messages.push({
          role: i % 2 === 0 ? "user" : "assistant",
          text: `Note ${i}: ${"discussion words ".repeat(Math.ceil(textLen / 17))}`,
          toolUses: [],
        });
      }
    }
    for (let i = 0; i < 6; i++) {
      messages.push({
        role: i % 2 === 0 ? "assistant" : "user",
        text: `recent-${i}`,
        toolUses: [],
      });
    }
    return messages;
  }

  test("240+ messages / 120+ tool calls fits under ceiling with exact recomputed token count", () => {
    const messages = buildLargeSession(120, {
      inputLen: 900,
      textLen: 900,
      interleaveTextOnly: true,
    });
    expect(messages.length).toBeGreaterThanOrEqual(240);
    const calls = collectToolCalls(messages);
    expect(calls.length).toBe(120);

    const { state, tokens } = fitState(messages, calls);
    expect(tokens).toBeLessThanOrEqual(25_000);
    const base = estimateTokens(
      JSON.stringify({ context: state.context, goal: state.goal, history: [] }),
    );
    const recomputed = state.history.reduce(
      (sum, entry) => sum + estimateTokens(JSON.stringify(entry)) + 1,
      base,
    );
    expect(tokens).toBe(recomputed);
  });

  test("tight budget exercises call-line shrinking, dropping old text-only entries, and call-run merging", () => {
    // 650 adjacent call-only messages with no text forces INPUT_CHARS shrink -> callLine -> mergeCallRuns.
    const messages = buildLargeSession(650, {
      inputLen: 350,
      textLen: 0,
      interleaveTextOnly: false,
    });
    // Clear text on intermediate assistant messages so runs of call-only messages merge.
    for (let i = 1; i < messages.length - 6; i++) {
      const m = messages[i];
      if (m && m.toolUses.length > 0) m.text = "";
    }
    const calls = collectToolCalls(messages);
    const { state, tokens } = fitState(messages, calls);
    expect(tokens).toBeLessThanOrEqual(25_000);
    const mergedEntry = state.history.find(
      (e) =>
        Array.isArray(e.tool_calls) &&
        e.tool_calls.length > 1 &&
        typeof e.tool_calls[0] === "string",
    );
    expect(mergedEntry).toBeDefined();
    expect(mergedEntry?.tool_calls?.length).toBeGreaterThan(10);
    const base = estimateTokens(
      JSON.stringify({ context: state.context, goal: state.goal, history: [] }),
    );
    const recomputed = state.history.reduce(
      (sum, entry) => sum + estimateTokens(JSON.stringify(entry)) + 1,
      base,
    );
    expect(tokens).toBe(recomputed);
  });
});
