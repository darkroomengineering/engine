// The Touch ID confirmation of a folder. ./host.ts stands in for the sensor and the
// other two programs: no dialog is ever raised here.
//
// Every way a folder could count as confirmed when nobody touched the sensor for it:
//
//   1. no record, a damaged one, or one for something else     "record"
//   2. a dialog nobody typed the command for                    "asking"
//   3. a yes given before the project asks to send              "asking"
//   4. a dialog that shows another folder than the one saved    "the dialog", "shown"
//   5. an answer that is not the sensor's own yes               "answers"
//   6. a folder swapped while the dialog is up                  "swapped"
//   7. a withdrawal that leaves the record                      "off"
import { expect, test } from "claude-code/testing";
import { MAX_SHOWN, SCRIPT, shown } from "../hooks/touchid";
import {
  accepted,
  ALPHA,
  begin,
  BETA,
  both,
  consent,
  enable,
  HOME,
  host,
  LEGACY,
  localFile,
  LONG,
  NOTHING,
  ONCE,
  projectFile,
  recordKey,
  touched,
  transcript,
  TRIGGERS,
  USER,
  userFile,
  type World,
} from "./host";

const NONE = { store: {} };
const yes: World["touch"] = (_text, nonce) => accepted(nonce);
const only = (value: unknown): Partial<World> => ({ store: { [recordKey(ALPHA)]: value } });

const records: { name: string; start: Partial<World> }[] = [
  { name: "none", start: NONE },
  { name: "another folder's", start: { store: { [recordKey(BETA)]: touched(BETA, "22 202") } } },
  { name: "another folder's, under this one's key", start: only(touched(BETA, "22 202")) },
  { name: "an unknown version", start: only({ ...touched(ALPHA), version: 2 }) },
  { name: "another file id: the folder was replaced", start: only(touched(ALPHA, "12 101")) },
  { name: "another creation time", start: only(touched(ALPHA, "11 102")) },
  { name: "another Mac's", start: only({ ...touched(ALPHA), machine: "0".repeat(64) }) },
  { name: "another destination", start: only({ ...touched(ALPHA), destination: "https://example.com/" }) },
  { name: "one with a field too many", start: only({ ...touched(ALPHA), extra: 1 }) },
  { name: "one with a field missing", start: only({ ...touched(ALPHA), createdAt: undefined }) },
  ...[true, "yes", 1, null, [], {}].map((value) => ({ name: JSON.stringify(value), start: only(value) })),
  { name: "a store that cannot be read", start: { broken: new Set(["store.get"]) } },
  { name: "a folder whose id cannot be read", start: { broken: new Set(["process.run /usr/bin/stat"]) } },
  { name: "a Mac whose id cannot be read", start: { broken: new Set(["process.run /usr/sbin/ioreg"]) } },
  { name: "Linux or Windows", start: { machine: undefined } },
];
for (const { name, start } of records) {
  test(`record: ${name} sends nothing`, async ($, on) => {
    const claude = await begin($, on, start);
    for (const trigger of TRIGGERS) expect(await claude.compact(trigger)).toMatchObject(NOTHING);
    expect(claude.keyReads).toEqual([]);
    expect(claude.dialogs).toEqual([]);
  });
}

test("record: the one for this folder sends", async ($, on) => {
  const claude = await begin($, on, only(touched(ALPHA)));
  expect(await claude.compact()).toMatchObject(ONCE);
});

test("record: a link to a confirmed folder sends nothing", async ($, on) => {
  const link = "/fixtures/link";
  const files = { [userFile]: USER, [`${link}/.claude/settings.json`]: both };
  const claude = await begin($, on, { root: link, links: { [link]: ALPHA }, files, touch: yes });
  expect(await claude.compact()).toMatchObject(NOTHING);
  await claude.type("on");
  expect(claude.dialogs).toEqual([]);
  expect(await claude.compact()).toMatchObject(NOTHING);
});

const losses: { name: string; change: (world: World) => void }[] = [
  { name: "the record is deleted", change: (world) => void (world.store = {}) },
  { name: "the store breaks", change: (world) => void world.broken.add("store.get") },
  { name: "the folder is replaced", change: (world) => void (world.folders[ALPHA] = "99 909") },
];
for (const { name, change } of losses) {
  test(`record: ${name} between two requests, and the rest stay`, async ($, on) => {
    const claude = await begin($, on);
    claude.world.reply = (n) => {
      if (n === 1) change(claude.world);
      return undefined;
    };
    expect(await claude.compact("auto", transcript(LONG))).toMatchObject({ sent: 1, native: true });
    expect(await claude.compact()).toMatchObject(NOTHING);
  });
}

test("asking: the command is for this terminal alone, and starting a session asks nothing", async ($, on) => {
  const claude = host($, on, NONE);
  await $.session.start({ cwd: ALPHA, surface: null, isInteractive: true });
  expect(claude.commands).toMatchObject([{ name: "engine-jev", isTerminalOnly: true }]);
  expect(claude.dialogs).toEqual([]);
});

test("asking: a name that is taken does not stop the session", async ($, on) => {
  host($, on, { broken: new Set(["command.register"]) });
  await $.session.start({ cwd: ALPHA, surface: null, isInteractive: true });
});

test("asking: one typed command, one touch, then it sends, in this session and the next", async ($, on) => {
  const claude = await begin($, on, { ...NONE, touch: yes });
  expect(await claude.compact()).toMatchObject(NOTHING);
  const said = await claude.type("on");
  // Claude Code puts the plugin's name before it.
  expect(said).not.toMatch(/^engine-jev/);
  expect(claude.dialogs).toHaveLength(1);
  expect(claude.world.store).toEqual({ [recordKey(ALPHA)]: touched(ALPHA) });
  expect(said).toContain("api.typesafe.ai");
  expect(said).toContain("does not stop code you have already trusted");
  expect(await claude.compact()).toMatchObject(ONCE);
  await claude.clear();
  await claude.turn();
  expect(await claude.compact()).toMatchObject(ONCE);
  // Asked again, it has nothing to ask.
  await claude.type("on");
  expect(claude.dialogs).toHaveLength(1);
});

test("asking: a turn or a compaction only says how, once per conversation", async ($, on) => {
  const claude = await begin($, on, { ...NONE, touch: yes });
  await claude.turn();
  await claude.compact();
  expect(claude.offers()).toEqual([expect.stringMatching(/asks to send.*api\.typesafe\.ai.*\/engine-jev on.*Touch ID/)]);
  await claude.type("on");
  await claude.turn();
  // The command has said so already.
  expect(claude.offers()).toHaveLength(1);
  await claude.clear();
  await claude.turn();
  expect(claude.offers()).toEqual([expect.anything(), expect.stringContaining("can send this conversation")]);
  expect(claude.dialogs).toHaveLength(1);
});

test("asking: nothing is said where there is no Touch ID or no key", async ($, on) => {
  const claude = await begin($, on, { machine: undefined });
  claude.world.machine = "00000000-1111-4222-8333-444444444444";
  claude.world.store = {};
  claude.world.files[userFile] = { ...USER, env: {} };
  await claude.turn();
  expect(claude.offers()).toEqual([]);
});

for (const origin of [
  { kind: "plugin", name: "other" },
  { kind: "plugin", name: "other", asUser: true },
  ...["bridge", "sdk", "scheduled-trigger", "task-notification", "peer", "channel", "unclassified"].map((kind) => ({ kind })),
]) {
  test(`asking: not from ${JSON.stringify(origin)}`, async ($, on) => {
    const claude = await begin($, on, { ...NONE, touch: yes });
    await claude.type("on", origin);
    expect(claude.dialogs).toEqual([]);
    expect(claude.world.store).toEqual({});
  });
}

// A project's settings can set a variable, though not take one away.
for (const name of ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]) {
  for (const value of ["192.0.2.1 1 2", ""]) {
    test(`asking: not over SSH, ${name}=${JSON.stringify(value)}`, async ($, on) => {
      const claude = await begin($, on, { ...NONE, touch: yes, variables: { HOME, [name]: value } });
      expect(await claude.type("on")).toContain("SSH");
      expect(claude.dialogs).toEqual([]);
    });
  }
}

const early: { name: string; start: Partial<World> }[] = [
  { name: "the plugin is not on in the project", start: { files: { [userFile]: USER, [projectFile]: consent("1") } } },
  { name: "the project has no consent", start: { files: { [userFile]: USER, [projectFile]: enable(true) } } },
  { name: "a local no", start: { files: { [userFile]: USER, [projectFile]: both, [localFile]: consent("0") } } },
  { name: "a data rule applies", start: { dataRules: ["zdr"] } },
  { name: "the older sender is on", start: { loaded: { user: { ...USER, enabledPlugins: { [LEGACY]: true } } } } },
  { name: "there is no key", start: { files: { [userFile]: { ...USER, env: {} }, [projectFile]: both } } },
  { name: "the conversation was on several folders", start: { note: { kind: "several" } } },
  { name: "the env cannot be read", start: { broken: new Set(["env.get"]) } },
];
for (const { name, start } of early) {
  test(`asking: not while something else stops a send: ${name}`, async ($, on) => {
    const claude = await begin($, on, { ...NONE, touch: yes, ...start });
    expect(await claude.type("on")).toMatch(/^Not confirmed: .*Nothing changed/);
    expect(claude.dialogs).toEqual([]);
    expect(claude.world.store).toEqual({});
  });
}

test("asking: before the first message it says to send one first", async ($, on) => {
  const claude = host($, on, { ...NONE, touch: yes });
  expect(await claude.type("on")).toContain("send a message first");
  expect(claude.dialogs).toEqual([]);
});

test("asking: another word, or none, only explains", async ($, on) => {
  const claude = await begin($, on, { ...NONE, touch: yes });
  for (const args of ["", "ON", "on please", "yes", "status"]) {
    expect(await claude.type(args)).toMatch(/\/engine-jev on.*\/engine-jev off/);
  }
  expect(claude.dialogs).toEqual([]);
});

test("the dialog: a fixed script, with the text and the nonce as arguments", async ($, on) => {
  const claude = await begin($, on, { ...NONE, touch: (_text, nonce) => ({ exitCode: 0, stdout: `{"nonce":"${nonce}","ok":false}\n` }) });
  await claude.type("on");
  await claude.type("on");
  const [first, second] = claude.dialogs.map(({ argv }) => argv);
  const text = first?.at(-2) ?? "";
  expect(first?.slice(0, -2)).toEqual(["/usr/bin/env", "-i", "/usr/bin/osascript", "-l", "JavaScript", "-e", SCRIPT]);
  expect(text).toContain(`"${ALPHA}"`);
  expect(text).toContain("api.typesafe.ai");
  expect(text).toMatch(/messages.*replies.*tool/);
  expect(second?.at(-1)).not.toBe(first?.at(-1));
  // Fingerprint only, never a reused one, and no password button.
  expect(SCRIPT).toContain("evaluatePolicyLocalizedReasonReply(1,");
  expect(SCRIPT).toContain("touchIDAuthenticationAllowableReuseDuration = 0");
  expect(SCRIPT).toContain('localizedFallbackTitle = ""');
  expect(SCRIPT).not.toContain("Library(");
});

const answers: { name: string; touch: World["touch"] }[] = [
  { name: "cancelled", touch: (_t, nonce) => ({ exitCode: 0, stdout: `{"nonce":"${nonce}","ok":false}\n` }) },
  { name: "timed out", touch: () => "reject" },
  { name: "another nonce", touch: () => accepted("00000000-0000-4000-8000-000000000000") },
  { name: "a yes with exit 1", touch: (_t, nonce) => ({ ...accepted(nonce), exitCode: 1 }) },
  { name: "nothing", touch: () => ({ exitCode: 0, stdout: "" }) },
  { name: "a yes after something else", touch: (_t, nonce) => ({ exitCode: 0, stdout: `x\n${accepted(nonce).stdout}` }) },
  { name: "a yes before something else", touch: (_t, nonce) => ({ exitCode: 0, stdout: `${accepted(nonce).stdout}x` }) },
  { name: "a yes spelt another way", touch: (_t, nonce) => ({ exitCode: 0, stdout: `{"ok":true,"nonce":"${nonce}"}\n` }) },
  { name: "ok as text", touch: (_t, nonce) => ({ exitCode: 0, stdout: `{"nonce":"${nonce}","ok":"true"}\n` }) },
];
for (const { name, touch } of answers) {
  test(`answers: ${name} is a no, and is not asked again`, async ($, on) => {
    const claude = await begin($, on, { ...NONE, touch });
    expect(await claude.type("on")).toContain("Nothing changed");
    await claude.turn();
    expect(await claude.compact()).toMatchObject(NOTHING);
    expect(claude.world.store).toEqual({});
    expect(claude.dialogs).toHaveLength(1);
  });
}

const swaps: { name: string; change: (world: World) => void }[] = [
  { name: "the folder is replaced", change: (world) => void (world.folders[ALPHA] = "99 909") },
  { name: "the folder is gone", change: (world) => void (world.folders[ALPHA] = undefined) },
  { name: "the folder becomes a link", change: (world) => void (world.links[ALPHA] = BETA) },
  { name: "the project withdraws its consent", change: (world) => void (world.files[localFile] = consent("0")) },
  { name: "the session moves", change: (world) => void (world.root = BETA) },
];
for (const { name, change } of swaps) {
  test(`swapped: ${name} while the dialog is up`, async ($, on) => {
    const claude = await begin($, on, NONE);
    claude.world.touch = (_text, nonce) => {
      change(claude.world);
      return accepted(nonce);
    };
    expect(await claude.type("on")).toContain("Nothing changed");
    expect(claude.dialogs).toHaveLength(1);
    expect(claude.world.store).toEqual({});
  });
}

test("swapped: a confirmation that cannot be saved is a no", async ($, on) => {
  const claude = await begin($, on, { ...NONE, touch: yes, broken: new Set(["store.set"]) });
  expect(await claude.type("on")).toContain("Nothing changed");
  expect(await claude.compact()).toMatchObject(NOTHING);
});

test("off: deletes the record and names the no that a restored record cannot undo", async ($, on) => {
  const claude = await begin($, on);
  const said = await claude.type("off");
  expect(said).toContain('"CC_TYPESAFE_PROJECT": "0"');
  expect(said).toContain("settings.local.json");
  expect(Object.keys(claude.world.store)).toEqual([recordKey(BETA)]);
  expect(await claude.compact()).toMatchObject(NOTHING);
  expect(claude.dialogs).toEqual([]);
});

test("off: says so when the record may still be there", async ($, on) => {
  const claude = await begin($, on, { broken: new Set(["store.delete"]) });
  const said = await claude.type("off");
  expect(said).toContain("could not");
  expect(said).toContain('"CC_TYPESAFE_PROJECT": "0"');
});

const at = (root: string): Partial<World> => ({
  ...NONE,
  root,
  touch: yes,
  folders: { [root]: "44 404", [HOME]: "33 303" },
  files: { [userFile]: USER, [`${root}/.claude/settings.json`]: both },
});
// Without quotes the longest path is two shorter than what the dialog shows.
const longest = `/fixtures/${"a".repeat(MAX_SHOWN - "/fixtures/".length)}`;
for (const [name, root, count] of [
  ["the longest path that is shown", longest, 1],
  ["one more letter", `${longest}a`, 0],
  ["a short path that is long once spelt out", `/fixtures/${"\u00e9".repeat(MAX_SHOWN / 6)}`, 0],
  ["the folder above home", "/fixtures", 0],
  ["a path by file id", "/.vol/1/2", 0],
] as const) {
  test(`shown: ${name} is ${count ? "asked about" : "refused"}`, async ($, on) => {
    const claude = await begin($, on, at(root));
    await claude.type("on");
    expect(claude.dialogs).toHaveLength(count);
    if (count) expect(claude.dialogs[0]?.argv.at(-2)).toContain(`"${root}"`);
  });
}

test("shown: every path reads as plain ASCII, and no two read the same", async () => {
  const paths = [
    "/a b", "/a  b", "/a   b", "/a\\b", "/a\\\\b", '/a"b', "/a\\u{62}", "/ab", "/a\nb", "/a\rb", "/a\tb", "/a\u00a0b",
    "/a\u202eb", "/a\u200bb", "/caf\u00e9", "/cafe\u0301", "/\u0430b", "/\u{1f600}", "/\ud800", "/a\u{20}\u2003b", "/a\\u{20} b",
  ];
  const seen = paths.map(shown);
  for (const text of seen) expect(text).toMatch(/^"[\x20-\x7e]*"$/);
  for (const text of seen) expect(text).not.toContain("  ");
  expect(new Set(seen).size).toBe(paths.length);
  expect(shown("/Users/me/my app")).toBe('"/Users/me/my app"');
  expect(shown("/caf\u00e9")).toBe('"/caf\\u{e9}"');
});
