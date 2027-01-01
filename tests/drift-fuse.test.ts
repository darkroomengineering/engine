// Unit tests for plugins/drift-fuse's hook module. The module has no runtime
// imports (only `import type` from the ambient 'claude-code' package), so it
// loads under plain `bun test`; the engine is a fake `$` with the five nouns
// the plugin calls.

import { describe, expect, test } from "bun:test";
import {
  describeToolCall,
  foldTurn,
  nextContract,
  parseOnTask,
  projectConsent,
  redirectLine,
  register,
  resolveFuseConfig,
  scoringRequest,
  scoringState,
} from "../plugins/drift-fuse/hooks/fuse.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test doubles for the engine surface
type Any = any;

const CONFIG = {
  driftBelow: 0.35,
  tripAfter: 2,
  onTrip: "redirect" as const,
  scope: "unattended" as const,
};

describe("resolveFuseConfig", () => {
  test("defaults", () => {
    expect(resolveFuseConfig({})).toEqual(CONFIG);
  });
  test("reads valid options and ignores bad ones", () => {
    expect(
      resolveFuseConfig({ driftBelow: 0.5, tripAfter: 3.7, onTrip: "pause", scope: "bogus" }),
    ).toEqual({
      driftBelow: 0.5,
      tripAfter: 3,
      onTrip: "pause",
      scope: "unattended",
    });
  });
});

describe("nextContract", () => {
  test("a typed task replaces the contract", () => {
    expect(nextContract("old task", "fix the login redirect on the settings page")).toBe(
      "fix the login redirect on the settings page",
    );
  });
  test("short prompts and slash commands append; pasted tool output changes nothing", () => {
    expect(nextContract("old task", "fix billing")).toBe("old task\nthen: fix billing");
    expect(nextContract("old task", "/audit perf")).toBe("old task\nthen: /audit perf");
    expect(nextContract("", "ok")).toBe("ok");
    expect(nextContract("old task", "<bash-input>ls</bash-input>")).toBe("old task");
  });
  test("the contract is capped, keeping the newest text", () => {
    const c = nextContract("x".repeat(1990), "fix billing now");
    expect(c.length).toBe(2000);
    expect(c.endsWith("then: fix billing now")).toBe(true);
  });
});

describe("describeToolCall", () => {
  test("edits, writes and bash are described; reads are not", () => {
    expect(
      describeToolCall({
        tool: "Edit",
        file_path: "/a/b.ts",
        old_string: "x",
        new_string: "y",
      } as Any),
    ).toBe("Edit /a/b.ts");
    expect(describeToolCall({ tool: "Write", file_path: "/a/c.ts", content: "" } as Any)).toBe(
      "Write /a/c.ts",
    );
    expect(
      describeToolCall({ tool: "Bash", command: "bun   test\n  tests/x.test.ts" } as Any),
    ).toBe("Bash: bun test tests/x.test.ts");
    expect(describeToolCall({ tool: "Read", file_path: "/a/b.ts" } as Any)).toBeUndefined();
  });
  test("bash commands are cut to 120 characters", () => {
    const line = describeToolCall({ tool: "Bash", command: "x".repeat(500) } as Any);
    expect(line?.length).toBe("Bash: ".length + 120);
  });
});

describe("scoring", () => {
  test("state carries the task, the actions and the answer head", () => {
    const state = scoringState("task text", { actions: ["Edit /a"], toolCalls: 3 }, "answer");
    expect(state).toEqual({ task: "task text", actions: "Edit /a", answer: "answer" });
    const readOnly = scoringState("task", { actions: [], toolCalls: 2 }, "a");
    expect(readOnly.actions).toBe("(2 read-only tool calls)");
  });
  test("request is one noul question with criteria", () => {
    const body = JSON.parse(scoringRequest({ task: "t", actions: "a", answer: "x" }));
    expect(body.model).toBe("jev-latest");
    expect(body.questions.on_task.type).toBe("noul");
    expect(body.questions.on_task.criteria.true).toBeTruthy();
  });
  test("parseOnTask reads a probability and rejects anything else", () => {
    expect(
      parseOnTask(JSON.stringify({ answers: { on_task: { type: "noul", noul: 0.82 } } })),
    ).toBe(0.82);
    expect(parseOnTask(JSON.stringify({ answers: { on_task: { noul: 1.5 } } }))).toBeNull();
    expect(parseOnTask("not json")).toBeNull();
  });
});

describe("foldTurn", () => {
  test("two drift turns trip with their own actions; an on-task turn clears strikes", () => {
    let s = foldTurn({ kind: "armed", strikes: 0 }, 0.1, ["a"], CONFIG);
    expect(s).toEqual({ kind: "armed", strikes: 1 });
    s = foldTurn(s, 0.9, ["b"], CONFIG);
    expect(s).toEqual({ kind: "armed", strikes: 0 });
    s = foldTurn(foldTurn(s, 0.2, ["c"], CONFIG), 0.3, ["d"], CONFIG);
    expect(s).toEqual({ kind: "tripped", strikesAtTrip: 2, actionsAtTrip: ["d"] });
  });
  test("a tripped fuse keeps the trip's data through later turns until a prompt resets it", () => {
    const tripped = { kind: "tripped", strikesAtTrip: 2, actionsAtTrip: ["d"] } as const;
    expect(foldTurn(tripped, 0.9, ["e"], CONFIG)).toEqual(tripped);
    expect(foldTurn(tripped, 0.1, ["e"], CONFIG)).toEqual(tripped);
  });
});

describe("redirectLine", () => {
  test("names the task head and the last actions", () => {
    const line = redirectLine("refactor   the\nparser", 2, ["Edit /a", "Bash: rm x"]);
    expect(line).toContain('("refactor the parser")');
    expect(line).toContain("Last turn: Edit /a; Bash: rm x.");
    expect(line).toContain("last 2 turns");
  });
});

// --- register wiring -------------------------------------------------------

type Handler = ($: Any, event: Any, next: (e: Any) => Any) => Any;

function hook(handlers: Map<string, Handler>, event: string): Handler {
  const handler = handlers.get(event);
  if (!handler) throw new Error(`no handler registered for ${event}`);
  return handler;
}

function fakeOn(): { on: Any; handlers: Map<string, Handler> } {
  const handlers = new Map<string, Handler>();
  return { on: (event: string, h: Handler) => handlers.set(event, h), handlers };
}

/** One project's settings files by source: the JSON value each holds, an Error
 *  for one that cannot be read, nothing for one that does not exist. */
interface Layers {
  local?: unknown;
  project?: unknown;
  user?: unknown;
}

const CONSENTED: Layers = { project: { env: { CC_TYPESAFE_PROJECT: "1" } } };

/** What `$.settings.read({ source })` answers. Claude Code reports no error for
 *  a file it could not load: one that is unreadable or is not a JSON object
 *  answers `{}`, as a missing one does. */
function layerFor(layers: Layers, source: string | undefined): unknown {
  const value =
    source === "local" ? layers.local : source === "project" ? layers.project : layers.user;
  const loads = value && typeof value === "object" && !Array.isArray(value);
  return loads && !(value instanceof Error) ? value : {};
}

/** The same files as `$.fs` finds them in the folder the session is on. */
function filesFor(layers: () => Layers) {
  const fileAt = (path: string) =>
    path === "/project/.claude/settings.local.json"
      ? layers().local
      : path === "/project/.claude/settings.json"
        ? layers().project
        : undefined;
  return {
    session: { root: async () => "/project", repo: async () => null },
    fs: {
      stat: async (path: string) => {
        if (path === "/project/.claude") return { kind: "dir" };
        if (fileAt(path) === undefined) throw new Error(`stat ${path} failed: ENOENT`);
        return { kind: "file" };
      },
      read: async (path: string) => {
        const value = fileAt(path);
        if (value instanceof Error) throw value;
        return JSON.stringify(value);
      },
    },
  };
}

/** A fake engine: Jev answers `onTask` (or fails when null); the clock never
 *  wakes, so the timeout branch stays out of the race. No real transport:
 *  `http.fetch` only records the body. `layers` is mutable, so a test can
 *  withdraw consent or switch projects between turns. */
function fakeEngine(onTask: number | null, key: string | undefined, layers: Layers = CONSENTED) {
  const logs: { text: string; to?: string }[] = [];
  const bodies: string[] = [];
  const reads: (string | undefined)[] = [];
  const state = { layers };
  const $ = {
    ...filesFor(() => state.layers),
    env: {
      // The shell value of CC_TYPESAFE_PROJECT is "1" in every fake: it must
      // never count as a project's approval.
      get: async (name: string) =>
        name === "TYPESAFE_API_KEY" ? key : name === "CC_TYPESAFE_PROJECT" ? "1" : undefined,
    },
    settings: {
      read: async (args?: { source?: string }) => {
        reads.push(args?.source);
        if (args?.source === undefined) {
          // The merge: user-level env included, as the engine reports it.
          const merged: Record<string, unknown> = {};
          for (const s of ["user", "project", "local"]) {
            const l = layerFor(state.layers, s);
            if (l && typeof l === "object") Object.assign(merged, l);
          }
          return merged;
        }
        return layerFor(state.layers, args.source);
      },
    },
    http: {
      fetch: async (_url: string, init?: { body?: string }) => {
        bodies.push(init?.body ?? "");
        if (onTask === null) throw new Error("network");
        return { ok: true, text: JSON.stringify({ answers: { on_task: { noul: onTask } } }) };
      },
    },
    clock: { sleep: () => new Promise<void>(() => {}) },
    ui: { log: (text: string, opts?: { to?: string }) => logs.push({ text, to: opts?.to }) },
  };
  return { $, logs, bodies, reads, state };
}

const passthrough = (e: Any) => e;

async function runTurn(
  h: Map<string, Handler>,
  $: Any,
  origin: Any,
  tools: Any[],
  answer = "done",
) {
  const submitted = await hook(h, "prompt.submit")(
    $,
    { text: "loop tick", origin, wait: false },
    passthrough,
  );
  await hook(h, "turn.start")($, { text: "loop tick", turnId: "t" }, passthrough);
  for (const t of tools) await hook(h, "tool.call")($, t, passthrough);
  await hook(h, "turn.complete")(
    $,
    { answer, durationMs: 1, isAborted: false, turnId: "t" },
    passthrough,
  );
  return submitted;
}

/** The person's task prompt and its (unscored) turn, as the engine delivers them. */
async function startTask(h: Map<string, Handler>, $: Any) {
  await hook(h, "prompt.submit")($, TASK, passthrough);
  await hook(h, "turn.start")($, { text: TASK.text, turnId: "t0" }, passthrough);
  await hook(h, "turn.complete")(
    $,
    { answer: "ok", durationMs: 1, isAborted: false, turnId: "t0" },
    passthrough,
  );
}

const TASK = {
  text: "fix the flaky login test in tests/login.test.ts",
  origin: { kind: "composer" },
  wait: false,
};
const EDIT = { tool: "Edit", file_path: "/repo/src/billing.ts", old_string: "a", new_string: "b" };
const SCHEDULED = { kind: "scheduled-trigger" };

describe("register", () => {
  test("two off-task unattended turns trip the fuse and the next machine prompt is redirected", async () => {
    const { on, handlers } = fakeOn();
    register(on, {});
    const { $, logs, bodies } = fakeEngine(0.1, "k");
    await hook(handlers, "prompt.submit")($, TASK, passthrough);
    await hook(handlers, "turn.start")($, { text: TASK.text, turnId: "t0" }, passthrough);
    await hook(handlers, "turn.complete")(
      $,
      { answer: "on it", durationMs: 1, isAborted: false, turnId: "t0" },
      passthrough,
    );
    // The person's own turn is not scored under the default scope.
    expect(bodies).toHaveLength(0);

    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(bodies).toHaveLength(2);
    expect(JSON.parse(bodies[0] ?? "").state.task).toBe(TASK.text);
    expect(JSON.parse(bodies[0] ?? "").state.actions).toBe("Edit /repo/src/billing.ts");
    expect(logs.some((l) => l.text.startsWith("drift-fuse: tripped after 2"))).toBe(true);

    const third = await hook(handlers, "prompt.submit")(
      $,
      { text: "tick", origin: SCHEDULED, wait: false },
      passthrough,
    );
    expect(third.context).toHaveLength(1);
    expect(third.context[0]).toContain("drift-fuse: the last 2 turns drifted");
    expect(third.context[0]).toContain("Last turn: Edit /repo/src/billing.ts.");
    // One redirect per trip.
    const fourth = await hook(handlers, "prompt.submit")(
      $,
      { text: "tick", origin: SCHEDULED, wait: false },
      passthrough,
    );
    expect(fourth.context).toBeUndefined();
  });

  test("onTrip pause drops the machine prompt; a person's prompt always passes and resets", async () => {
    const { on, handlers } = fakeOn();
    register(on, { onTrip: "pause" });
    const { $, logs } = fakeEngine(0.05, "k");
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    const dropped = await hook(handlers, "prompt.submit")(
      $,
      { text: "tick", origin: SCHEDULED, wait: false },
      passthrough,
    );
    expect(dropped.drop).toContain("drift-fuse");
    expect(
      logs.some((l) => l.text.startsWith("drift-fuse: paused a scheduled-trigger prompt")),
    ).toBe(true);

    // Trip again, then the person types: passes untouched, and the fuse is reset.
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    const typed = {
      text: "actually, rewrite billing.ts instead",
      origin: { kind: "composer" },
      wait: false,
    };
    const passed = await hook(handlers, "prompt.submit")($, typed, passthrough);
    expect(passed).toBe(typed);
    const next = await hook(handlers, "prompt.submit")(
      $,
      { text: "tick", origin: SCHEDULED, wait: false },
      passthrough,
    );
    expect(next.drop).toBeUndefined();
  });

  test("a paused prompt starts no turn, so the next turn keeps its own origin", async () => {
    const { on, handlers } = fakeOn();
    register(on, { onTrip: "pause" });
    const { $, logs } = fakeEngine(0.05, "k");
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    const dropped = await hook(handlers, "prompt.submit")(
      $,
      { text: "tick", origin: SCHEDULED, wait: false },
      passthrough,
    );
    expect(dropped.drop).toContain("drift-fuse");

    // A stale queue slot would shift every later turn onto the previous
    // prompt's origin, leaving this machine turn unscored.
    await runTurn(handlers, $, { kind: "composer" }, [EDIT]);
    const before = logs.length;
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(logs.slice(before).some((l) => l.text.includes("off-task turn 1/"))).toBe(true);
  });

  test("a prompt dropped further down the chain takes no queue slot", async () => {
    const { on, handlers } = fakeOn();
    register(on, {});
    const { $, logs } = fakeEngine(0.05, "k");
    await startTask(handlers, $);
    await hook(handlers, "prompt.submit")(
      $,
      { text: "tick", origin: SCHEDULED, wait: false },
      async () => ({ drop: "blocked by another plugin" }),
    );

    await runTurn(handlers, $, { kind: "composer" }, [EDIT]);
    const before = logs.length;
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(logs.slice(before).some((l) => l.text.includes("off-task turn 1/"))).toBe(true);
  });

  test("an on-task turn between two drifts keeps the fuse closed", async () => {
    const { on, handlers } = fakeOn();
    register(on, {});
    let onTask = 0.1;
    const { $, logs } = fakeEngine(0.1, "k");
    $.http.fetch = async () => ({
      ok: true,
      text: JSON.stringify({ answers: { on_task: { noul: onTask } } }),
    });
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    onTask = 0.9;
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    onTask = 0.1;
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(logs.some((l) => l.text.includes("tripped"))).toBe(false);
  });

  test("without a key, on a Jev failure, on subagent turns, or with no tool calls, nothing is scored", async () => {
    for (const [key, onTask] of [
      [undefined, 0.1],
      ["k", null],
    ] as const) {
      const { on, handlers } = fakeOn();
      register(on, {});
      const { $, logs } = fakeEngine(onTask, key);
      await startTask(handlers, $);
      await runTurn(handlers, $, SCHEDULED, [EDIT]);
      await runTurn(handlers, $, SCHEDULED, [EDIT]);
      expect(logs.filter((l) => l.text.includes("tripped"))).toHaveLength(0);
    }
    const { on, handlers } = fakeOn();
    register(on, {});
    const { $, bodies } = fakeEngine(0.1, "k");
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [{ ...EDIT, agentId: "sub" }]);
    await hook(handlers, "turn.complete")(
      $,
      { answer: "x", durationMs: 1, isAborted: false, turnId: "s", agentId: "sub" },
      passthrough,
    );
    expect(bodies).toHaveLength(0);
  });

  test("a project that has not opted in sends nothing, key or not", async () => {
    const { on, handlers } = fakeOn();
    register(on, {});
    // The shell and ~/.claude/settings.json both say "1"; the project is silent.
    const { $, logs, bodies } = fakeEngine(0.1, "k", {
      user: { env: { CC_TYPESAFE_PROJECT: "1" } },
    });
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(bodies).toHaveLength(0);
    expect(logs.filter((l) => l.text.includes("tripped"))).toHaveLength(0);
  });

  test("a withdrawal stops the next scoring attempt, and a resume restarts it", async () => {
    const { on, handlers } = fakeOn();
    register(on, { tripAfter: 5 });
    const { $, bodies, state } = fakeEngine(0.9, "k");
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(bodies).toHaveLength(1);

    // Withdrawn individually with a local "0" over the committed "1".
    state.layers = { ...CONSENTED, local: { env: { CC_TYPESAFE_PROJECT: "0" } } };
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(bodies).toHaveLength(1);

    // Withdrawn team-wide: the committed value removed.
    state.layers = {};
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(bodies).toHaveLength(1);

    state.layers = CONSENTED;
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(bodies).toHaveLength(2);
  });

  test("switching to an unrelated project stops scoring there and resumes on return", async () => {
    const { on, handlers } = fakeOn();
    register(on, { tripAfter: 5 });
    const projectA = CONSENTED;
    const projectB: Layers = { project: { env: { OTHER: "x" } } };
    const { $, bodies, state } = fakeEngine(0.9, "k", projectA);
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(bodies).toHaveLength(1);
    state.layers = projectB;
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(bodies).toHaveLength(1);
    state.layers = projectA;
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(bodies).toHaveLength(2);
  });

  test("consent is read per source on every scoring attempt, never from the merge", async () => {
    const { on, handlers } = fakeOn();
    register(on, {});
    const { $, reads } = fakeEngine(0.9, "k", { local: { env: { CC_TYPESAFE_PROJECT: "1" } } });
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    // Check before key lookup and again at dispatch on each turn.
    expect(reads.filter((s) => s === "local")).toHaveLength(4);
    expect(reads.filter((s) => s === "project")).toHaveLength(0);
  });

  test("withdrawal during key lookup stops the pending request", async () => {
    const { on, handlers } = fakeOn();
    register(on, {});
    const { $, bodies, state } = fakeEngine(0.9, "k");
    const get = $.env.get;
    $.env.get = async (name: string) => {
      if (name === "TYPESAFE_API_KEY") {
        state.layers = { ...CONSENTED, local: { env: { CC_TYPESAFE_PROJECT: "0" } } };
      }
      return get(name);
    };
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(state.layers.local).toEqual({ env: { CC_TYPESAFE_PROJECT: "0" } });
    expect(bodies).toHaveLength(0);
  });

  test("an allowed project scores with the key, and no log line carries the key", async () => {
    const secret = "ts-SECRET-key-value";
    const { on, handlers } = fakeOn();
    register(on, {});
    const { $, bodies, logs } = fakeEngine(0.1, undefined, {
      project: { env: { CC_TYPESAFE_PROJECT: "1", TYPESAFE_API_KEY: secret } },
    });
    const headers: Record<string, string>[] = [];
    const fetch = $.http.fetch;
    $.http.fetch = async (url, init?: { headers?: Record<string, string>; body?: string }) => {
      headers.push(init?.headers ?? {});
      return fetch(url, init);
    };
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(bodies).toHaveLength(2);
    expect(headers[0]?.authorization).toBe(`Bearer ${secret}`);
    expect(bodies.some((b) => b.includes(secret))).toBe(false);
    expect(logs.some((l) => l.text.startsWith("drift-fuse: tripped"))).toBe(true);
    expect(logs.some((l) => l.text.includes(secret))).toBe(false);
  });

  test("an unreadable local file sends nothing and logs no key", async () => {
    const { on, handlers } = fakeOn();
    register(on, {});
    const { $, bodies, logs } = fakeEngine(0.1, "ts-SECRET", {
      local: new Error("EACCES"),
      project: { env: { CC_TYPESAFE_PROJECT: "1" } },
    });
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(bodies).toHaveLength(0);
    expect(logs.some((l) => l.text.includes("ts-SECRET"))).toBe(false);
  });
});

describe("projectConsent", () => {
  const optedIn = async ($: Parameters<typeof projectConsent>[0]) =>
    (await projectConsent($)).kind === "granted";
  /** `loaded` is what the host still answers when the files have changed. */
  const hostFor = (layers: Layers, loaded = layers) => ({
    ...filesFor(() => layers),
    settings: { read: async (args?: { source?: string }) => layerFor(loaded, args?.source) },
  });
  const optIn = (layers: Layers) => optedIn(hostFor(layers));

  test.each([
    ["absent everywhere", {}, false],
    ["project 1", { project: { env: { CC_TYPESAFE_PROJECT: "1" } } }, true],
    ["local 1", { local: { env: { CC_TYPESAFE_PROJECT: "1" } } }, true],
    [
      "project 1, local 0: local decides",
      {
        project: { env: { CC_TYPESAFE_PROJECT: "1" } },
        local: { env: { CC_TYPESAFE_PROJECT: "0" } },
      },
      false,
    ],
    [
      "project 0, local 1: local override approves",
      {
        project: { env: { CC_TYPESAFE_PROJECT: "0" } },
        local: { env: { CC_TYPESAFE_PROJECT: "1" } },
      },
      true,
    ],
    [
      "local env without the key falls through to project",
      { local: { env: { OTHER: "x" } }, project: { env: { CC_TYPESAFE_PROJECT: "1" } } },
      true,
    ],
    [
      "user 1 only (~/.claude/settings.json)",
      { user: { env: { CC_TYPESAFE_PROJECT: "1" } } },
      false,
    ],
    ["numeric 1", { project: { env: { CC_TYPESAFE_PROJECT: 1 } } }, false],
    ["string true", { project: { env: { CC_TYPESAFE_PROJECT: "true" } } }, false],
    [
      "local env is an array",
      { local: { env: [] }, project: { env: { CC_TYPESAFE_PROJECT: "1" } } },
      false,
    ],
    [
      "local env is a string",
      { local: { env: "x" }, project: { env: { CC_TYPESAFE_PROJECT: "1" } } },
      false,
    ],
    [
      "local env is null",
      { local: { env: null }, project: { env: { CC_TYPESAFE_PROJECT: "1" } } },
      false,
    ],
    [
      "local layer is not an object",
      { local: [1], project: { env: { CC_TYPESAFE_PROJECT: "1" } } },
      false,
    ],
    [
      "local unreadable",
      { local: new Error("x"), project: { env: { CC_TYPESAFE_PROJECT: "1" } } },
      false,
    ],
    ["project unreadable", { project: new Error("x") }, false],
    ["local file contains null", { local: null, ...CONSENTED }, false],
    [
      "local decides before an unreadable project",
      { local: { env: { CC_TYPESAFE_PROJECT: "1" } }, project: new Error("x") },
      true,
    ],
  ] as const)("%s", async (_name, layers, expected) => {
    expect(await optIn(layers)).toBe(expected);
  });

  test("a denial on disk beats the host's loaded grant; a grant on disk adds nothing", async () => {
    const denied = { env: { CC_TYPESAFE_PROJECT: "0" } };
    const granted = { env: { CC_TYPESAFE_PROJECT: "1" } };
    expect(await optedIn(hostFor({ local: denied }, { local: granted }))).toBe(false);
    expect(await optedIn(hostFor({ project: denied }, { project: granted }))).toBe(false);
    expect(await optedIn(hostFor({ local: denied, ...CONSENTED }, CONSENTED))).toBe(false);
    expect(await optedIn(hostFor({ local: granted, ...CONSENTED }, {}))).toBe(false);
  });

  test("a call that fails withholds", async () => {
    const works = hostFor(CONSENTED);
    const fails = async () => {
      throw new Error("unavailable");
    };
    expect(await optedIn(works)).toBe(true);
    for (const $ of [
      { ...works, settings: { read: fails } },
      { ...works, session: { ...works.session, root: fails } },
      { ...works, session: { ...works.session, repo: fails } },
      // Not clearly "not found", so the file may be there.
      { ...works, fs: { ...works.fs, stat: fails } },
    ]) {
      expect(await optedIn($)).toBe(false);
    }
  });

  test("a session that moves while it is being checked is refused", async () => {
    const works = hostFor(CONSENTED);
    const at = await works.session.root();
    const roots = [at, "/elsewhere"];
    const moved = { ...works.session, root: async () => roots.shift() ?? "/elsewhere" };
    expect(await projectConsent({ ...works, session: moved })).toEqual({
      kind: "blocked",
      reason: "the session moved to another folder during the check",
    });
    expect(await projectConsent(works)).toEqual({ kind: "granted", root: at });
  });

  test("a failed host call is blocked, and its message stays out of the reason", async () => {
    const works = hostFor(CONSENTED);
    const fails = async () => {
      throw new Error("private text");
    };
    for (const $ of [
      { ...works, settings: { read: fails } },
      { ...works, session: { ...works.session, root: fails } },
      { ...works, session: { ...works.session, info: fails } },
    ]) {
      expect(await projectConsent($)).toEqual({
        kind: "blocked",
        reason: "Claude Code could not answer the consent check",
      });
    }
  });

  test("a host without session.info uses the session's folder; a TypeError from one that has it blocks", async () => {
    const works = hostFor(CONSENTED);
    expect("info" in works.session).toBe(false);
    expect((await projectConsent(works)).kind).toBe("granted");
    const info = async () => {
      throw new TypeError("not a function");
    };
    expect(await projectConsent({ ...works, session: { ...works.session, info } })).toEqual({
      kind: "blocked",
      reason: "Claude Code could not answer the consent check",
    });
  });

  test("a project that never opted in is declined, not blocked", async () => {
    for (const layers of [{}, { project: { env: { CC_TYPESAFE_PROJECT: "0" } } }]) {
      expect(await projectConsent(hostFor(layers))).toEqual({
        kind: "declined",
        reason: "this project has not set CC_TYPESAFE_PROJECT=1",
      });
    }
  });

  test("ignores CC_TYPESAFE_PROJECT in the process env", async () => {
    let envRead = false;
    const $ = {
      ...filesFor(() => ({})),
      env: {
        get: async () => {
          envRead = true;
          return "1";
        },
      },
      settings: { read: async () => ({}) },
    };
    expect(await optedIn($)).toBe(false);
    expect(envRead).toBe(false);
  });
});

describe("a session that moves", () => {
  test("a trip in one project does not redirect a prompt in another", async () => {
    const { on, handlers } = fakeOn();
    register(on, {});
    const { $ } = fakeEngine(0.1, "k");
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    $.session.root = async () => "/elsewhere";
    const prompt = { text: "tick", origin: SCHEDULED, wait: false };
    expect(await hook(handlers, "prompt.submit")($, prompt, passthrough)).toBe(prompt);
  });

  test("a prompt queued in one project is not scored in another that opted in", async () => {
    const { on, handlers } = fakeOn();
    register(on, {});
    const { $, bodies } = fakeEngine(0.1, "k");
    await startTask(handlers, $);
    const tick = { text: "tick", origin: SCHEDULED, wait: false };
    await handlers.get("prompt.submit")?.($, tick, passthrough);
    // The other project holds the same grant in its own files.
    const { stat, read } = $.fs;
    const moved = (path: string) => path.replace("/elsewhere", "/project");
    $.session.root = async () => "/elsewhere";
    $.fs = { stat: (path) => stat(moved(path)), read: (path) => read(moved(path)) };
    expect((await projectConsent($)).kind).toBe("granted");
    await handlers.get("turn.start")?.($, { text: "tick", turnId: "t1" }, passthrough);
    await handlers.get("tool.call")?.($, EDIT, passthrough);
    const end = { answer: "done", durationMs: 1, isAborted: false, turnId: "t1" };
    await handlers.get("turn.complete")?.($, end, passthrough);
    expect(bodies).toHaveLength(0);
  });

  test("coming back after a turn elsewhere finds the fuse armed", async () => {
    const { on, handlers } = fakeOn();
    register(on, {});
    const { $ } = fakeEngine(0.1, "k");
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    const root = $.session.root;
    $.session.root = async () => "/elsewhere";
    await handlers.get("turn.start")?.($, { text: "tick", turnId: "t9" }, passthrough);
    $.session.root = root;
    const prompt = { text: "tick", origin: SCHEDULED, wait: false };
    expect(await handlers.get("prompt.submit")?.($, prompt, passthrough)).toBe(prompt);
  });

  test("when the folder cannot be read, prompts and turns go on and nothing is scored", async () => {
    const { on, handlers } = fakeOn();
    register(on, {});
    const { $, bodies } = fakeEngine(0.1, "k");
    const root = $.session.root;
    $.session.root = async () => {
      throw new Error("unavailable");
    };
    expect(await hook(handlers, "prompt.submit")($, TASK, passthrough)).toBe(TASK);
    await hook(handlers, "turn.start")($, { text: TASK.text, turnId: "t0" }, passthrough);
    // Readable again by the time the turn ends; the task's folder stays unknown.
    $.session.root = root;
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(bodies).toHaveLength(0);
  });
});

describe("queued prompts", () => {
  test("a person's prompt queued mid-turn discards that turn's score", async () => {
    const { on, handlers } = fakeOn();
    register(on, { tripAfter: 1 });
    const { $, logs, bodies } = fakeEngine(0.1, "k");
    await startTask(handlers, $);
    await hook(handlers, "prompt.submit")(
      $,
      { text: "tick", origin: SCHEDULED, wait: false },
      passthrough,
    );
    await hook(handlers, "turn.start")($, { text: "tick", turnId: "t1" }, passthrough);
    await hook(handlers, "tool.call")($, EDIT, passthrough);
    // Typed while t1 runs: the contract moves on before t1 is scored.
    await hook(handlers, "prompt.submit")(
      $,
      {
        text: "now rewrite billing.ts from scratch",
        origin: { kind: "composer" },
        wait: false,
        turnId: "t1",
      },
      passthrough,
    );
    await hook(handlers, "turn.complete")(
      $,
      { answer: "done", durationMs: 1, isAborted: false, turnId: "t1" },
      passthrough,
    );
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0] ?? "").state.task).toBe(TASK.text);
    expect(logs.some((l) => l.text.includes("tripped"))).toBe(false);
  });

  test("scope all scores the person's own turns", async () => {
    const { on, handlers } = fakeOn();
    register(on, { scope: "all" });
    const { $, bodies } = fakeEngine(0.9, "k");
    await hook(handlers, "prompt.submit")($, TASK, passthrough);
    await hook(handlers, "turn.start")($, { text: TASK.text, turnId: "t0" }, passthrough);
    await hook(handlers, "tool.call")($, EDIT, passthrough);
    await hook(handlers, "turn.complete")(
      $,
      { answer: "done", durationMs: 1, isAborted: false, turnId: "t0" },
      passthrough,
    );
    expect(bodies).toHaveLength(1);
  });

  test("an on-task turn queued before the trip does not rewrite the redirect's data", async () => {
    const { on, handlers } = fakeOn();
    register(on, {});
    let onTask = 0.1;
    const { $ } = fakeEngine(0.1, "k");
    $.http.fetch = async () => ({
      ok: true,
      text: JSON.stringify({ answers: { on_task: { noul: onTask } } }),
    });
    await startTask(handlers, $);
    await runTurn(handlers, $, SCHEDULED, [EDIT]);
    // A notification queued while turn 2 runs; the fuse is not tripped yet.
    await hook(handlers, "prompt.submit")(
      $,
      { text: "n", origin: { kind: "task-notification" }, wait: false },
      passthrough,
    );
    await hook(handlers, "prompt.submit")(
      $,
      { text: "t", origin: SCHEDULED, wait: false },
      passthrough,
    );
    await hook(handlers, "turn.start")($, { text: "t", turnId: "t2" }, passthrough);
    await hook(handlers, "tool.call")($, EDIT, passthrough);
    await hook(handlers, "turn.complete")(
      $,
      { answer: "x", durationMs: 1, isAborted: false, turnId: "t2" },
      passthrough,
    );
    onTask = 0.9;
    await hook(handlers, "turn.start")($, { text: "n", turnId: "t3" }, passthrough);
    await hook(handlers, "tool.call")($, { tool: "Bash", command: "ls" }, passthrough);
    await hook(handlers, "turn.complete")(
      $,
      { answer: "y", durationMs: 1, isAborted: false, turnId: "t3" },
      passthrough,
    );
    const redirected = await hook(handlers, "prompt.submit")(
      $,
      { text: "tick", origin: SCHEDULED, wait: false },
      passthrough,
    );
    expect(redirected.context[0]).toContain("the last 2 turns drifted");
    expect(redirected.context[0]).toContain("Edit /repo/src/billing.ts");
    expect(redirected.context[0]).not.toContain("Bash");
  });

  test("a peer message delivered into a running turn does not change who owns a queued person prompt", async () => {
    const { on, handlers } = fakeOn();
    register(on, {});
    const { $, bodies } = fakeEngine(0.1, "k");
    await startTask(handlers, $);
    await hook(handlers, "prompt.submit")(
      $,
      { text: "a", origin: SCHEDULED, wait: false },
      passthrough,
    );
    await hook(handlers, "turn.start")($, { text: "a", turnId: "ta" }, passthrough);
    // The person queues B; a peer message is delivered into A (turnId set).
    await hook(handlers, "prompt.submit")(
      $,
      { text: "b", origin: { kind: "composer" }, wait: false, turnId: "ta" },
      passthrough,
    );
    await hook(handlers, "prompt.submit")(
      $,
      { text: "p", origin: { kind: "task-notification" }, wait: false, turnId: "ta" },
      passthrough,
    );
    await hook(handlers, "turn.complete")(
      $,
      { answer: "x", durationMs: 1, isAborted: false, turnId: "ta" },
      passthrough,
    );
    await hook(handlers, "turn.start")($, { text: "b", turnId: "tb" }, passthrough);
    await hook(handlers, "tool.call")($, EDIT, passthrough);
    await hook(handlers, "turn.complete")(
      $,
      { answer: "y", durationMs: 1, isAborted: false, turnId: "tb" },
      passthrough,
    );
    expect(bodies).toHaveLength(0);
  });
});

describe("detached turn.complete scoring and parallel projectConsent", () => {
  test("500 ms delayed http.fetch does not block turn.complete (<5 ms) while next non-person prompt awaits and trips", async () => {
    const { on, handlers } = fakeOn();
    register(on, { tripAfter: 2, onTrip: "redirect" });
    const { $, logs } = fakeEngine(0.1, "k");
    let fetchCalls = 0;
    $.http.fetch = async () => {
      fetchCalls += 1;
      await Bun.sleep(500);
      return { ok: true, text: JSON.stringify({ answers: { on_task: { noul: 0.1 } } }) };
    };

    await startTask(handlers, $);

    // Turn 1: turn.complete must return immediately without awaiting the 500 ms fetch.
    await hook(handlers, "prompt.submit")(
      $,
      { text: "tick 1", origin: SCHEDULED, wait: false },
      passthrough,
    );
    await hook(handlers, "turn.start")($, { text: "tick 1", turnId: "t1" }, passthrough);
    await hook(handlers, "tool.call")($, EDIT, passthrough);
    const t1Start = performance.now();
    await hook(handlers, "turn.complete")(
      $,
      { answer: "done 1", durationMs: 1, isAborted: false, turnId: "t1" },
      passthrough,
    );
    const t1Ms = performance.now() - t1Start;
    expect(t1Ms).toBeLessThan(5);

    // Turn 2: prompt.submit drains turn 1's score, then turn 2's turn.complete
    // again returns immediately without waiting for its 500 ms fetch.
    const secondPrompt = await hook(handlers, "prompt.submit")(
      $,
      { text: "tick 2", origin: SCHEDULED, wait: false },
      passthrough,
    );
    expect(secondPrompt.context).toBeUndefined();
    await hook(handlers, "turn.start")($, { text: "tick 2", turnId: "t2" }, passthrough);
    await hook(handlers, "tool.call")($, EDIT, passthrough);
    const t2Start = performance.now();
    await hook(handlers, "turn.complete")(
      $,
      { answer: "done 2", durationMs: 1, isAborted: false, turnId: "t2" },
      passthrough,
    );
    const t2Ms = performance.now() - t2Start;
    expect(t2Ms).toBeLessThan(5);

    // Next non-person prompt.submit awaits turn 2's completed score and trips identically.
    const thirdPrompt = await hook(handlers, "prompt.submit")(
      $,
      { text: "tick 3", origin: SCHEDULED, wait: false },
      passthrough,
    );
    expect(fetchCalls).toBe(2);
    expect(thirdPrompt.context).toHaveLength(1);
    expect(thirdPrompt.context[0]).toContain("drift-fuse: the last 2 turns drifted");
    expect(logs.some((l) => l.text.startsWith("drift-fuse: tripped after 2"))).toBe(true);
  });

  test("dropped/timed-out and failing fetches never block turn.complete or cause unhandled rejections", async () => {
    const { on, handlers } = fakeOn();
    register(on, { tripAfter: 1 });
    const { $ } = fakeEngine(0.1, "k");

    // Case 1: fetch hangs forever, bounded by $.clock.sleep(2500) -> accelerated via mock clock.
    const sleepSeen: number[] = [];
    $.http.fetch = () => new Promise<never>(() => {});
    $.clock.sleep = async (ms: number) => {
      sleepSeen.push(ms);
      await Bun.sleep(40);
    };

    await startTask(handlers, $);
    await hook(handlers, "prompt.submit")(
      $,
      { text: "tick", origin: SCHEDULED, wait: false },
      passthrough,
    );
    await hook(handlers, "turn.start")($, { text: "tick", turnId: "t1" }, passthrough);
    await hook(handlers, "tool.call")($, EDIT, passthrough);
    const tStart = performance.now();
    await hook(handlers, "turn.complete")(
      $,
      { answer: "done", durationMs: 1, isAborted: false, turnId: "t1" },
      passthrough,
    );
    expect(performance.now() - tStart).toBeLessThan(5);

    const afterTimeout = await hook(handlers, "prompt.submit")(
      $,
      { text: "tick 2", origin: SCHEDULED, wait: false },
      passthrough,
    );
    expect(sleepSeen).toEqual([2500]);
    expect(afterTimeout.context).toBeUndefined();

    // Case 2: delayed network rejection.
    $.http.fetch = async () => {
      await Bun.sleep(40);
      throw new Error("connection reset");
    };
    $.clock.sleep = () => new Promise<void>(() => {});
    await hook(handlers, "turn.start")($, { text: "tick 2", turnId: "t2" }, passthrough);
    await hook(handlers, "tool.call")($, EDIT, passthrough);
    const tFailStart = performance.now();
    await hook(handlers, "turn.complete")(
      $,
      { answer: "done", durationMs: 1, isAborted: false, turnId: "t2" },
      passthrough,
    );
    expect(performance.now() - tFailStart).toBeLessThan(5);

    const afterReject = await hook(handlers, "prompt.submit")(
      $,
      { text: "tick 3", origin: SCHEDULED, wait: false },
      passthrough,
    );
    expect(afterReject.context).toBeUndefined();
  });

  test("generation cancellation: human prompt while score is in flight discards stale score and never trips new task", async () => {
    const { on, handlers } = fakeOn();
    register(on, { tripAfter: 1, onTrip: "pause" });
    const { $, logs } = fakeEngine(0.05, "k");

    const deferred = Promise.withResolvers<{ ok: boolean; text: string }>();
    let fetchStarted = false;
    $.http.fetch = () => {
      fetchStarted = true;
      return deferred.promise;
    };

    await startTask(handlers, $);
    await hook(handlers, "prompt.submit")(
      $,
      { text: "tick", origin: SCHEDULED, wait: false },
      passthrough,
    );
    await hook(handlers, "turn.start")($, { text: "tick", turnId: "t1" }, passthrough);
    await hook(handlers, "tool.call")($, EDIT, passthrough);
    const completeStart = performance.now();
    await hook(handlers, "turn.complete")(
      $,
      { answer: "done", durationMs: 1, isAborted: false, turnId: "t1" },
      passthrough,
    );
    expect(performance.now() - completeStart).toBeLessThan(5);
    expect(fetchStarted).toBe(true);

    // Person interrupts while the score is still in flight: must not block.
    const humanPrompt = {
      text: "switch to implementing the billing export instead",
      origin: { kind: "composer" },
      wait: false,
    };
    const humanStart = performance.now();
    const humanResult = await hook(handlers, "prompt.submit")($, humanPrompt, passthrough);
    expect(performance.now() - humanStart).toBeLessThan(5);
    expect(humanResult).toBe(humanPrompt);

    // Stale score resolves with heavy drift after the person moved on.
    deferred.resolve({ ok: true, text: JSON.stringify({ answers: { on_task: { noul: 0.01 } } }) });
    await Bun.sleep(10);

    // Subsequent autonomous prompt under the new task must NOT be paused/tripped.
    const nextAuto = await hook(handlers, "prompt.submit")(
      $,
      { text: "tick under new task", origin: SCHEDULED, wait: false },
      passthrough,
    );
    expect(nextAuto.drop).toBeUndefined();
    expect(nextAuto.context).toBeUndefined();
    expect(logs.some((l) => l.text.includes("tripped"))).toBe(false);
  });

  test("out-of-order async fetch completions fold in strict turn order", async () => {
    const { on, handlers } = fakeOn();
    register(on, { tripAfter: 2, onTrip: "redirect" });
    const { $ } = fakeEngine(0.1, "k");

    const score1 = Promise.withResolvers<{ ok: boolean; text: string }>();
    const score2 = Promise.withResolvers<{ ok: boolean; text: string }>();
    let n = 0;
    $.http.fetch = () => (++n === 1 ? score1.promise : score2.promise);

    await startTask(handlers, $);
    // Queue two autonomous prompts before either turn scores.
    await hook(handlers, "prompt.submit")(
      $,
      { text: "tick 1", origin: SCHEDULED, wait: false },
      passthrough,
    );
    await hook(handlers, "prompt.submit")(
      $,
      { text: "tick 2", origin: SCHEDULED, wait: false },
      passthrough,
    );

    // Turn 1 completes (will resolve as drift 0.1 LAST).
    await hook(handlers, "turn.start")($, { text: "tick 1", turnId: "t1" }, passthrough);
    await hook(handlers, "tool.call")($, EDIT, passthrough);
    await hook(handlers, "turn.complete")(
      $,
      { answer: "d1", durationMs: 1, isAborted: false, turnId: "t1" },
      passthrough,
    );

    // Turn 2 completes (will resolve as on-task 0.9 FIRST).
    await hook(handlers, "turn.start")($, { text: "tick 2", turnId: "t2" }, passthrough);
    await hook(handlers, "tool.call")($, EDIT, passthrough);
    await hook(handlers, "turn.complete")(
      $,
      { answer: "d2", durationMs: 1, isAborted: false, turnId: "t2" },
      passthrough,
    );

    // Resolve turn 2 (on-task) BEFORE turn 1 (drift). Strict turn order means
    // turn 1 folds first (1 strike) and turn 2 folds second (clears strikes to 0).
    score2.resolve({ ok: true, text: JSON.stringify({ answers: { on_task: { noul: 0.95 } } }) });
    await Bun.sleep(5);
    score1.resolve({ ok: true, text: JSON.stringify({ answers: { on_task: { noul: 0.05 } } }) });

    // Wait for both scores to fold via next prompt, then one more drift turn
    // must only be strike 1/2 (not trip!).
    $.http.fetch = async () => ({
      ok: true,
      text: JSON.stringify({ answers: { on_task: { noul: 0.05 } } }),
    });
    const p3 = await runTurn(handlers, $, SCHEDULED, [EDIT]);
    expect(p3.context).toBeUndefined();
    const p4 = await hook(handlers, "prompt.submit")(
      $,
      { text: "tick 4", origin: SCHEDULED, wait: false },
      passthrough,
    );
    expect(p4.context).toBeUndefined();
  });

  test("parallel projectConsent with 2 ms simulated host IPC cuts wave depth while preserving precedence and fail-closed", async () => {
    const IPC_MS = 2;
    const makeSlowHost = (opts: {
      loadedLocal?: unknown;
      loadedProject?: unknown;
      files: Record<string, unknown>;
      projectThrows?: boolean;
      moves?: boolean;
    }) => {
      let rootCalls = 0;
      let inFlight = 0;
      const metrics = { waves: 0, totalCalls: 0, maxConcurrency: 0 };
      const ipc = async <T>(fn: () => T): Promise<T> => {
        metrics.totalCalls += 1;
        inFlight += 1;
        if (inFlight === 1) metrics.waves += 1;
        if (inFlight > metrics.maxConcurrency) metrics.maxConcurrency = inFlight;
        try {
          await Bun.sleep(IPC_MS);
          return fn();
        } finally {
          inFlight -= 1;
        }
      };
      const $ = {
        session: {
          root: () => ipc(() => (opts.moves && rootCalls++ > 0 ? "/wt/other" : "/wt/root")),
          repo: () => ipc(() => ({ root: "/repo/main" })),
          info: () => ipc(() => ({ configRoot: "/cfg/root" })),
        },
        settings: {
          read: (args?: { source?: "project" | "local" }) =>
            ipc(() => {
              if (args?.source === "project" && opts.projectThrows) throw new Error("boom");
              return args?.source === "local"
                ? (opts.loadedLocal ?? {})
                : (opts.loadedProject ?? {});
            }),
        },
        fs: {
          stat: (path: string) =>
            ipc(() => {
              if (path.endsWith("/.claude")) return { kind: "dir" };
              if (!(path in opts.files)) throw new Error(`stat ${path} failed: ENOENT`);
              const v = opts.files[path];
              if (v === "pipe") return { kind: "other" };
              return { kind: "file" };
            }),
          read: (path: string) =>
            ipc(() => {
              const v = opts.files[path];
              if (v instanceof Error) throw v;
              return JSON.stringify(v);
            }),
        },
      };
      return { $, metrics };
    };

    // Unconsented (no files, 3 folders): 2 parallel waves vs 12+ serial IPCs (>5x reduction).
    const unconsented = makeSlowHost({ files: {} });
    const resUn = await projectConsent(unconsented.$);
    expect(resUn.kind).toBe("declined");
    expect(unconsented.metrics.waves).toBeLessThanOrEqual(2);
    expect(unconsented.metrics.totalCalls).toBeGreaterThanOrEqual(11);
    expect(unconsented.metrics.maxConcurrency).toBeGreaterThanOrEqual(4);

    // Consented in project with 3 existing local files (unrelated env): 4 parallel waves
    // vs 17+ serial IPCs (>4x reduction, information-theoretic minimum with stat-before-read + TOCTOU).
    const grant = { env: { CC_TYPESAFE_PROJECT: "1" } };
    const other = { env: { OTHER: "x" } };
    const consented = makeSlowHost({
      loadedProject: grant,
      files: {
        "/cfg/root/.claude/settings.json": grant,
        "/cfg/root/.claude/settings.local.json": other,
        "/wt/root/.claude/settings.local.json": other,
        "/repo/main/.claude/settings.local.json": other,
      },
    });
    const resGr = await projectConsent(consented.$);
    expect(resGr).toEqual({ kind: "granted", root: "/wt/root" });
    expect(consented.metrics.waves).toBeLessThanOrEqual(4);
    expect(consented.metrics.totalCalls).toBeGreaterThanOrEqual(16);
    expect(consented.metrics.maxConcurrency).toBeGreaterThanOrEqual(4);

    // Precedence: local denial in repo main beats project grant.
    const denied = makeSlowHost({
      loadedProject: grant,
      files: {
        "/cfg/root/.claude/settings.json": grant,
        "/repo/main/.claude/settings.local.json": { env: { CC_TYPESAFE_PROJECT: "0" } },
      },
    });
    expect((await projectConsent(denied.$)).kind).toBe("declined");

    // Fail-closed: unusable local pipe beats project grant.
    const pipe = makeSlowHost({
      loadedProject: grant,
      files: {
        "/cfg/root/.claude/settings.json": grant,
        "/wt/root/.claude/settings.local.json": "pipe",
      },
    });
    expect((await projectConsent(pipe.$)).kind).toBe("blocked");

    // Local grant short-circuits throwing project settings.read.
    const localGrant = makeSlowHost({
      loadedLocal: grant,
      projectThrows: true,
      files: { "/wt/root/.claude/settings.local.json": grant },
    });
    expect(await projectConsent(localGrant.$)).toEqual({ kind: "granted", root: "/wt/root" });

    // TOCTOU: session moving during check is blocked.
    const moved = makeSlowHost({
      loadedProject: grant,
      moves: true,
      files: { "/cfg/root/.claude/settings.json": grant },
    });
    expect(await projectConsent(moved.$)).toEqual({
      kind: "blocked",
      reason: "the session moved to another folder during the check",
    });
  });
});
