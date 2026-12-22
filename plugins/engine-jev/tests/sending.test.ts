// Run with claude plugin test plugins/engine-jev. Each case loads a fresh host.
// ./host.ts is the fake Claude Code beneath the plugin.
//
// Every way this plugin could send when it must not, and the cases that cover it:
//
//   1. a trigger that skips the check               "sends once", "scope"
//   2. a grant from user settings, the shell or a   "scope", "a grant or a key"
//      plugin option                                (options: tests/engine-jev.test.ts)
//   3. one field standing in for the other, or a    "scope"
//      shared yes over a local no
//   4. a file that is missing, unreadable, broken   "scope"
//      or of the wrong type read as a yes
//   5. a loaded grant that outlived its file, or a  "scope"
//      file grant that was never loaded
//   6. a grant that ends between the first check    "withdrawal"
//      and a request, or between two batches
//   7. another project's grant, or a session that   "projects"
//      moved, during a compaction or before it
//   8. the legacy plugin on, or not known to be off "legacy"
//   9. a send after Claude Code gave up on the hook "abandoned"
//  10. a redirect carrying the body elsewhere       "sends once", "failures"
//  11. a retry after a failure                      "failures"
//  12. text, paths or keys in the log               every case, in host.ts
//
// "scope", "a grant or a key", "projects" and "legacy" are in ./consent.test.ts.
import { expect, type Plugin, test } from "claude-code/testing";
import {
  BETA,
  betaFile,
  both,
  consent,
  dropAll,
  enable,
  HOME,
  host,
  KEY,
  LEGACY,
  localFile,
  LONG,
  NOTHING,
  ONCE,
  projectFile,
  transcript,
  TRIGGERS,
  type World,
} from "./host";

for (const trigger of TRIGGERS) {
  test(`sends once: ${trigger} with full consent`, async ($, on) => {
    const claude = host($, on);
    const messages = transcript();
    const { sent, native, result } = await claude.compact(trigger, messages);
    expect({ sent, native }).toEqual(ONCE);
    const [request] = claude.requests;
    expect(request?.url).toBe("https://api.typesafe.ai/v1/systemone");
    expect(request?.init.method).toBe("POST");
    expect(request?.init.headers).toEqual({ authorization: `Bearer ${KEY}`, "content-type": "application/json" });
    // The host cancels a slow request and never follows a redirect.
    expect(request?.init.timeoutMs).toBe(10_000);
    expect(request?.init.redirect).toBe("manual");
    // Results leave as a length, not as text.
    expect(request?.body).toContain("PRIVATE fix the parser");
    expect(request?.body).not.toContain("xxxx");
    expect(result.messages?.map((m) => m.text)).toEqual(["PRIVATE fix the parser", ...messages.slice(-6).map((m) => m.text)]);
    expect(claude.said.join()).toContain("kept 7 of 13 messages");
  });
}

test("sends once per batch of a long conversation, one after another", async ($, on) => {
  let open = 0;
  let most = 0;
  const claude = host($, on, {
    reply: async () => {
      most = Math.max(most, ++open);
      await Promise.resolve();
      open--;
      return undefined;
    },
  });
  const { sent, native } = await claude.compact("auto", transcript(LONG));
  expect(sent).toBeGreaterThan(1);
  expect(native).toBe(false);
  expect(most).toBe(1);
});

test("repeated turns never request a compaction", async ($, on) => {
  const claude = host($, on);
  for (let i = 0; i < 5; i++) await claude.turn();
  expect(claude.requests).toHaveLength(0);
  expect((await claude.compact()).sent).toBe(1);
});

// What changes while the first of several requests is out. The rest stay unsent.
const changes: { name: string; change: (world: World) => void }[] = [
  {
    name: "a local consent 0",
    change: (world) => {
      world.files[localFile] = consent("0");
    },
  },
  {
    name: "a local plugin false",
    change: (world) => {
      world.files[localFile] = enable(false);
    },
  },
  {
    name: "the project file is deleted, still loaded",
    change: (world) => {
      world.loaded.project = both;
      world.files[projectFile] = undefined;
    },
  },
  {
    name: "the project file breaks",
    change: (world) => {
      world.files[projectFile] = "{";
    },
  },
  {
    name: "Claude Code reloads without the grant",
    change: (world) => {
      world.loaded.project = {};
    },
  },
  {
    name: "the session moves to a project that consented",
    change: (world) => {
      world.files[betaFile] = both;
      world.root = BETA;
    },
  },
  {
    name: "the session moves to one that did not",
    change: (world) => {
      world.root = BETA;
    },
  },
  {
    name: "the legacy plugin is turned on",
    change: (world) => {
      world.loaded.user = { enabledPlugins: { [LEGACY]: true } };
    },
  },
];

for (const { name, change } of changes) {
  test(`withdrawal between batches: ${name}`, async ($, on) => {
    const claude = host($, on);
    claude.world.reply = (n) => {
      if (n === 1) change(claude.world);
      return undefined;
    };
    expect(await claude.compact("auto", transcript(LONG))).toMatchObject({ sent: 1, native: true });
    expect(await claude.compact("manual")).toMatchObject(NOTHING);
  });
}

test("withdrawal between the key lookup and the first request sends nothing", async ($, on) => {
  const claude = host($, on);
  claude.world.onKeyRead = () => {
    claude.world.files[localFile] = consent("0");
  };
  expect(await claude.compact()).toMatchObject(NOTHING);
  expect(claude.keyReads).toEqual(["settings"]);
});

const answering = (value: unknown) => (_n: number, body: string) => ({
  text: JSON.stringify({
    answers: Object.fromEntries(Object.keys(JSON.parse(body).questions).map((name) => [name, value])),
  }),
});
const failures: { name: string; reply: World["reply"] }[] = [
  { name: "a transport error or a timeout", reply: () => "reject" },
  { name: "401", reply: () => ({ status: 401, text: `PRIVATE echo of ${KEY}` }) },
  { name: "500 with a valid body", reply: (_n, body) => ({ status: 500, text: dropAll(body) }) },
  { name: "a redirect", reply: () => ({ status: 307, text: "" }) },
  { name: "text that is not JSON", reply: () => ({ text: "PRIVATE <html>" }) },
  { name: "no answers", reply: () => ({ text: "{}" }) },
  { name: "null", reply: () => ({ text: "null" }) },
  { name: "a missing answer", reply: () => ({ text: JSON.stringify({ answers: { call_t1: { noul: 0 } } }) }) },
  { name: "an answer of the wrong type", reply: answering({ noul: "0" }) },
  { name: "a probability out of range", reply: answering({ noul: 7 }) },
];

for (const { name, reply } of failures) {
  test(`failures: ${name} compacts natively after one request`, async ($, on) => {
    const claude = host($, on, { reply });
    expect(await claude.compact("auto", transcript(LONG))).toMatchObject({ sent: 1, native: true });
    // The session goes on: the next compaction works.
    claude.world.reply = () => undefined;
    expect(await claude.compact()).toMatchObject(ONCE);
  });
}

test("failures: a later batch failing leaves the conversation whole", async ($, on) => {
  const claude = host($, on, { reply: (n) => (n === 2 ? "reject" : undefined) });
  expect(await claude.compact("auto", transcript(LONG))).toMatchObject({ sent: 2, native: true });
});

test("failures: Jev keeping everything compacts natively", async ($, on) => {
  const claude = host($, on, { reply: answering({ noul: 1 }) });
  expect(await claude.compact()).toMatchObject({ sent: 1, native: true });
});

test("nothing to drop sends nothing", async ($, on) => {
  const claude = host($, on);
  expect(await claude.compact("manual", transcript(0))).toMatchObject(NOTHING);
  expect(claude.keyReads).toEqual([]);
});

// Answers the compaction itself as soon as the first request is out, so Claude
// Code abandons what runs beneath it. FIRST_REQUEST is the test's signal.
const impatient: Plugin = {
  name: "impatient",
  tier: "prepend",
  register(on) {
    on("session.compact", async ($, event, next) => {
      next(event).catch(() => undefined);
      await $.env.get("FIRST_REQUEST");
      return { skip: "answered above" };
    });
  },
};

test("abandoned: no batch follows once Claude Code has gone on", { plugins: [impatient] }, async ($, on) => {
  let arrived = (_value: string) => {};
  let release = () => {};
  const first = new Promise<string>((resolve) => {
    arrived = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const claude = host($, on, {
    variables: { HOME, FIRST_REQUEST: first },
    reply: async (n) => {
      if (n === 1) {
        arrived("1");
        await held;
      }
      return undefined;
    },
  });
  const result = await $.session.compact({ trigger: "auto", messages: transcript(LONG) });
  expect(result.skip).toBe("answered above");
  release();
  // The hook may linger after its dispatch ends: give a second request time.
  for (let i = 0; i < 20; i++) await claude.turn();
  expect(claude.requests).toHaveLength(1);
});
