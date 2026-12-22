// Run with claude plugin test plugins/engine-jev. A conversation is sent only
// when the plugin watched it from its first message, on one folder. ./host.ts is
// the fake Claude Code beneath the plugin.
import { expect, test } from "claude-code/testing";
import {
  ALPHA,
  begin,
  BETA,
  betaFile,
  both,
  host,
  NOTHING,
  ONCE,
  projectFile,
  row,
  rowId,
  transcript,
  TRIGGERS,
} from "./host";

test("folders: a conversation nobody noted is never sent, and compacting does not note it", async ($, on) => {
  const claude = host($, on);
  for (const trigger of TRIGGERS) expect(await claude.compact(trigger)).toMatchObject(NOTHING);
  expect(claude.note()).toBeUndefined();
  expect(claude.keyReads).toEqual([]);
});

const EARLIER = {
  "a second /clear": [
    row("<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>"),
    row("<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>"),
  ],
  "a prompt": [row("PRIVATE from beta")],
  "the same prompt": [row("PRIVATE prompt")],
  "a whole conversation": transcript(),
  "a local command's output": [row("<command-name>/context</command-name>"), row("PRIVATE listing")],
  "a shell command": [row("<bash-input>cat notes</bash-input>")],
  "a /clear with text after it": [
    row("<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args>PRIVATE</command-args>"),
  ],
};
for (const [name, earlier] of Object.entries(EARLIER)) {
  test(`folders: a conversation that already holds ${name} is never sent`, async ($, on) => {
    // It began where the plugin was not loaded, so there is no note.
    const claude = host($, on, { conversation: [...earlier] });
    await claude.turn();
    expect(claude.note()).toEqual({ kind: "several" });
    await claude.turn();
    for (const trigger of TRIGGERS) expect(await claude.compact(trigger)).toMatchObject(NOTHING);
    await claude.clear();
    await claude.turn();
    expect(await claude.compact()).toMatchObject(ONCE);
  });
}

test("folders: a list of messages without the new prompt is not an empty conversation", async ($, on) => {
  const claude = host($, on);
  await $.turn.start({ text: "PRIVATE prompt", turnId: "t" });
  expect(claude.note()).toEqual({ kind: "several" });
  await claude.clear();
  claude.world.conversation = [row("PRIVATE from beta")];
  await $.turn.start({ text: "PRIVATE prompt", turnId: "t" });
  expect(claude.note()).toEqual({ kind: "several" });
});

test("folders: a turn that ends without a note from its start counts as several", async ($, on) => {
  const claude = host($, on);
  await $.turn.complete({ answer: "", durationMs: 0, isAborted: false, turnId: "t", reason: "answer" });
  expect(claude.note()).toEqual({ kind: "several" });
});

test("folders: a subagent's turns are not the conversation's", async ($, on) => {
  const claude = host($, on, { conversation: [row("PRIVATE prompt")] });
  const start = { text: "PRIVATE prompt", turnId: "a", agentId: "agent-1" };
  await $.turn.start(start);
  await $.turn.complete({
    answer: "", durationMs: 0, isAborted: false, turnId: "a", reason: "answer", agentId: "agent-1",
  });
  expect(claude.note()).toBeUndefined();
});

test("folders: a conversation that was on another folder stays native until it is cleared", async ($, on) => {
  // beta never consented, and what is said there comes to alpha with the session.
  const claude = await begin($, on, { root: BETA });
  claude.world.root = ALPHA;
  expect(await claude.compact()).toMatchObject(NOTHING);
  await claude.turn();
  expect(await claude.compact("auto")).toMatchObject(NOTHING);
  await claude.clear();
  // Cleared, and nothing said yet: there is still no note to send on.
  expect(await claude.compact()).toMatchObject(NOTHING);
  await claude.turn();
  expect(await claude.compact()).toMatchObject(ONCE);
});

test("folders: a turn that starts in one folder and ends in another counts for both", async ($, on) => {
  const claude = host($, on, { root: BETA });
  await claude.turn(() => {
    claude.world.root = ALPHA;
  });
  expect(await claude.compact()).toMatchObject(NOTHING);
});

// The note says alpha, and what was said in beta must not leave when noting it
// failed, on either side or both.
for (const event of ["session.root", "state.get", "state.set", "state.set, told", "session.messages"]) {
  test(`folders: a failed ${event} while the first turn is noted never ends in a send`, async ($, on) => {
    const claude = host($, on, { root: BETA, broken: new Set([event]) });
    claude.world.files[betaFile] = both;
    await claude.turn();
    claude.world.broken.clear();
    expect(await claude.compact()).toMatchObject(NOTHING);
    claude.world.root = ALPHA;
    expect(await claude.compact()).toMatchObject(NOTHING);
    await claude.turn();
    expect(await claude.compact()).toMatchObject(NOTHING);
  });
}

for (const event of ["session.root", "state.get", "state.set", "state.set, told"]) {
  test(`folders: a failed ${event} in another folder never ends in a send back here`, async ($, on) => {
    const claude = await begin($, on);
    expect(await claude.compact()).toMatchObject(ONCE);
    claude.world.root = BETA;
    claude.world.broken.add(event);
    await claude.turn();
    claude.world.broken.clear();
    claude.world.root = ALPHA;
    expect(await claude.compact()).toMatchObject(NOTHING);
    await claude.turn();
    expect(claude.note()).toEqual({ kind: "several" });
    expect(await claude.compact()).toMatchObject(NOTHING);
    await claude.clear();
    await claude.turn();
    expect(await claude.compact()).toMatchObject(ONCE);
  });
}

test("folders: another project's consent does not carry a conversation over", async ($, on) => {
  const claude = await begin($, on, { files: { [projectFile]: both, [betaFile]: both } });
  claude.world.root = BETA;
  expect(await claude.compact()).toMatchObject(NOTHING);
});

// Between two turns a person can move away, run a ! command there and come back.
for (const later of ["a prompt", "nothing"]) {
  test(`folders: a ! command run in another folder between turns counts, with ${later} after it`, async ($, on) => {
    const claude = await begin($, on);
    expect(await claude.compact()).toMatchObject(ONCE);
    claude.world.root = BETA;
    await claude.append("<bash-stdout>PRIVATE from beta</bash-stdout>");
    claude.world.root = ALPHA;
    expect(claude.note()).toEqual({ kind: "several" });
    if (later === "a prompt") await claude.turn();
    expect(await claude.compact()).toMatchObject(NOTHING);
  });
}

test("folders: what joins on the same folder, or from a subagent elsewhere, changes nothing", async ($, on) => {
  const claude = await begin($, on);
  await claude.append("<bash-stdout>PRIVATE from alpha</bash-stdout>");
  claude.world.root = BETA;
  await claude.append("PRIVATE from an agent", "agent-1");
  claude.world.root = ALPHA;
  expect(claude.note()).toMatchObject({ kind: "one", root: ALPHA });
  expect(await claude.compact()).toMatchObject(ONCE);
});

test("folders: what joins before the first turn makes no note", async ($, on) => {
  const claude = host($, on);
  await claude.append("<bash-stdout>PRIVATE</bash-stdout>");
  expect(claude.note()).toBeUndefined();
  await claude.turn();
  expect(claude.note()).toEqual({ kind: "several" });
});

for (const event of ["session.root", "state.get", "state.set", "state.set, told"]) {
  test(`folders: a failed ${event} as something joins elsewhere never ends in a send back here`, async ($, on) => {
    const claude = await begin($, on);
    claude.world.root = BETA;
    claude.world.broken.add(event);
    await claude.append("<bash-stdout>PRIVATE from beta</bash-stdout>");
    claude.world.broken.clear();
    claude.world.root = ALPHA;
    expect(await claude.compact()).toMatchObject(NOTHING);
    await claude.turn();
    expect(claude.note()).toEqual({ kind: "several" });
    expect(await claude.compact()).toMatchObject(NOTHING);
  });
}

// A project that does not enable the plugin unloads it, and coming back loads it
// anew. A resume in a new process loads it anew too. It saw nothing of what joined in
// between; only the note an earlier load left, and the conversation, can tell. Each
// case here is a fresh load. A resume inside one process loads nothing: see "swap".
const seen = [row("PRIVATE prompt"), row("PRIVATE answer")];
const elsewhere = row("<bash-stdout>PRIVATE from beta</bash-stdout>");
const noted = (last?: unknown) => ({ kind: "one", root: ALPHA, last });
const last = rowId(seen[1] ?? elsewhere);
const FIRST_EVENTS = {
  "a compaction": async () => {},
  "a row": (claude: ReturnType<typeof host>) => claude.append("<command-name>/cd</command-name>"),
  "a turn": (claude: ReturnType<typeof host>) => claude.turn(),
};
const loads: { name: string; conversation: typeof seen; note: unknown; broken?: string; sends?: true }[] = [
  { name: "nothing joined since the note", conversation: seen, note: noted(last), sends: true },
  { name: "something joined since the note", conversation: [...seen, elsewhere], note: noted(last) },
  { name: "the noted row is gone", conversation: [elsewhere], note: noted(last) },
  { name: "the note names no row", conversation: seen, note: noted() },
  { name: "the note names a row of the wrong type", conversation: seen, note: noted(7) },
  { name: "the rows cannot be read", conversation: seen, note: noted(last), broken: "session.messages" },
];
for (const { name, conversation, note, broken, sends } of loads) {
  for (const [first, happens] of Object.entries(FIRST_EVENTS)) {
    test(`folders: loaded again when ${name}, and ${first} comes first`, async ($, on) => {
      const claude = host($, on, { conversation: [...conversation], note });
      if (broken) claude.world.broken.add(broken);
      await happens(claude);
      expect(await claude.compact()).toMatchObject(sends ? ONCE : NOTHING);
      claude.world.broken.clear();
      await claude.turn();
      // A compaction that could not read the rows lost nothing: the next row to join
      // finds that none did before it. A row or a turn that could not is a gap.
      const isLater = sends || (broken && first === "a compaction");
      expect(await claude.compact()).toMatchObject(isLater ? ONCE : NOTHING);
    });
  }
}

test("folders: each turn's end moves the note on, so the next load can tell what it missed", async ($, on) => {
  const claude = await begin($, on);
  for (let i = 0; i < 2; i++) {
    const newest = claude.world.conversation.at(-1);
    expect(claude.note()).toEqual({ kind: "one", root: ALPHA, last: newest && rowId(newest) });
    await claude.turn();
  }
});

// One load of the plugin outlives a conversation: /clear, /resume and /rewind swap
// the conversation and its note beneath it. The transcript's own note can be older
// than what the plugin last knew.
type Claude = ReturnType<typeof host>;
const swaps: { name: string; swap: (claude: Claude) => Promise<void> }[] = [
  {
    name: "a /clear, a turn and a resume",
    async swap(claude) {
      const left = await claude.clear();
      await claude.turn();
      expect(await claude.compact()).toMatchObject(ONCE);
      await claude.resume(left);
    },
  },
  {
    name: "a /clear without a turn and a resume",
    async swap(claude) {
      await claude.resume(await claude.clear());
    },
  },
  {
    name: "two resumes, with a /clear and a turn only before the first",
    async swap(claude) {
      const left = await claude.clear();
      await claude.turn();
      await claude.resume(left);
      await claude.resume(await claude.clear());
    },
  },
  {
    name: "a turn and a rewind to its prompt",
    async swap(claude) {
      await claude.turn();
      await claude.rewind();
    },
  },
];

const FROM_BETA = "<bash-stdout>PRIVATE from beta</bash-stdout>";
for (const { name, swap } of swaps) {
  test(`swap: ${name}, after a ! command in a folder that enables the plugin, sends nothing`, async ($, on) => {
    const claude = await begin($, on);
    claude.world.root = BETA;
    await claude.append(FROM_BETA);
    claude.world.root = ALPHA;
    await swap(claude);
    // The transcript never got the plugin's "several".
    expect(claude.note()).toMatchObject({ kind: "one", root: ALPHA });
    expect(await claude.compact()).toMatchObject(NOTHING);
    await claude.turn();
    expect(await claude.compact()).toMatchObject(NOTHING);
  });

  test(`swap: ${name}, after a ! command in a folder that does not enable the plugin, sends nothing`, async ($, on) => {
    // Coming back loaded the plugin anew, with beta's row already there.
    const claude = host($, on, { conversation: [...seen, row(FROM_BETA)], note: noted(last) });
    await claude.append("<command-name>/cd</command-name>");
    await swap(claude);
    expect(claude.note()).toMatchObject({ kind: "one", root: ALPHA });
    expect(await claude.compact()).toMatchObject(NOTHING);
    await claude.turn();
    expect(await claude.compact()).toMatchObject(NOTHING);
  });

  test(`swap: ${name}, with nothing from elsewhere, still sends`, async ($, on) => {
    const claude = await begin($, on);
    await swap(claude);
    expect(await claude.compact()).toMatchObject(ONCE);
    await claude.turn();
    expect(await claude.compact()).toMatchObject(ONCE);
  });
}

for (const event of ["state.set", "state.set, told"]) {
  test(`swap: a failed ${event} in another folder is not forgotten with the next conversation`, async ($, on) => {
    const claude = await begin($, on);
    claude.world.root = BETA;
    claude.world.broken.add(event);
    await claude.append(FROM_BETA);
    claude.world.broken.clear();
    claude.world.root = ALPHA;
    const left = await claude.clear();
    await claude.turn();
    // That turn settles the failure for the new conversation alone.
    expect(await claude.compact()).toMatchObject(ONCE);
    await claude.resume(left);
    expect(await claude.compact()).toMatchObject(NOTHING);
  });
}

test("swap: a conversation another process added to, resumed after a turn in the next one, sends nothing", async ($, on) => {
  const claude = await begin($, on);
  const left = await claude.clear();
  await claude.turn();
  await claude.resume(left, [row(FROM_BETA)]);
  expect(await claude.compact()).toMatchObject(NOTHING);
});

// The other process ran without the plugin, so it left the note as it was.
const next = [row("PRIVATE prompt"), row("PRIVATE answer")];
const leaves = {
  "a /clear": (claude: Claude) => claude.clear(),
  "a /resume of another conversation": (claude: Claude) =>
    claude.resume({ rows: next, note: noted(rowId(next[1] ?? elsewhere)) }),
};
for (const [name, leave] of Object.entries(leaves)) {
  for (const joined of [[row(FROM_BETA)], []]) {
    const [what, expected] = joined.length > 0 ? ["with rows from another process, sends nothing", NOTHING] : ["untouched, still sends", ONCE];
    for (const isEndCut of [false, true]) {
      test(`swap: left with ${name} and no turn${isEndCut ? ", session.end cut at its time limit" : ""}, then resumed ${what}`, async ($, on) => {
        const claude = await begin($, on, { isEndCut });
        await claude.resume(await leave(claude), joined);
        expect(await claude.compact()).toMatchObject(expected);
        await claude.turn();
        expect(await claude.compact()).toMatchObject(expected);
      });
    }
  }
}

for (const isEndCut of [false, true]) {
  test(`swap: left after a local command${isEndCut ? ", session.end cut at its time limit" : ""}, then resumed untouched, sends nothing`, async ($, on) => {
    const claude = await begin($, on, { isEndCut });
    await claude.append("<command-name>/context</command-name>");
    expect(await claude.compact()).toMatchObject(ONCE);
    await claude.resume(await claude.clear());
    expect(await claude.compact()).toMatchObject(NOTHING);
  });
}

// The one resumed is the one on screen, or a /branch copy of it, which keeps its ids.
for (const isEndCut of [false, true]) {
  test(`swap: a row joins just before the same conversation${isEndCut ? ", session.end cut at its time limit," : ""} is resumed with rows from another process, which sends nothing`, async ($, on) => {
    const claude = await begin($, on, { isEndCut });
    claude.world.onSwap = () => claude.append("<bash-stdout>PRIVATE from alpha</bash-stdout>");
    await claude.resume({ rows: claude.world.conversation, note: claude.note() }, [row(FROM_BETA)]);
    expect(await claude.compact()).toMatchObject(NOTHING);
  });
}

test("swap: a rewind to a prompt that followed a local command, with a compaction right after it, sends nothing", async ($, on) => {
  const claude = await begin($, on);
  await claude.append("<command-name>/context</command-name>");
  await claude.turn();
  expect(await claude.compact()).toMatchObject(ONCE);
  await claude.rewind();
  expect(await claude.compact()).toMatchObject(NOTHING);
});

test("swap: a swap refused after a local command leaves the conversation native", async ($, on) => {
  const claude = await begin($, on);
  await claude.append("<command-name>/context</command-name>");
  expect(await claude.compact()).toMatchObject(ONCE);
  // Nothing is set to be swapped in, so this one is refused.
  await ($.session as unknown as { load: (event: object) => Promise<unknown> }).load({ id: "session" });
  expect(await claude.compact()).toMatchObject(NOTHING);
  await claude.turn();
  expect(await claude.compact()).toMatchObject(NOTHING);
});

test("summary: one made in another folder, by \"Summarize from here\", stands after the noted row and is never sent", async ($, on) => {
  const claude = host($, on, { conversation: [...seen, row("PRIVATE summary of beta")], note: noted(last) });
  expect(await claude.compact()).toMatchObject(NOTHING);
  await claude.turn();
  expect(await claude.compact()).toMatchObject(NOTHING);
});

for (const isTurnFirst of [false, true]) {
  test(`summary: after "Summarize from here" in this folder it still sends, and once left and resumed ${isTurnFirst ? "after a turn, too" : "without a turn, sends nothing"}`, async ($, on) => {
    const claude = await begin($, on);
    await claude.turn();
    await claude.summarize();
    expect(await claude.compact()).toMatchObject(ONCE);
    if (isTurnFirst) await claude.turn();
    await claude.resume(await claude.clear());
    expect(await claude.compact()).toMatchObject(isTurnFirst ? ONCE : NOTHING);
  });
}

test("folders: a conversation resumed and compacted before a turn can send without the line that says so first", async ($, on) => {
  const claude = host($, on, { conversation: [...seen], note: noted(last) });
  expect(await claude.compact()).toMatchObject(ONCE);
  expect(claude.offers()).toEqual([]);
  expect(claude.told()).toHaveLength(1);
});

test("swap: two rows in a row on the same folder change nothing, and the second is known without a read", async ($, on) => {
  const claude = host($, on, { conversation: [...seen], note: noted(last) });
  await claude.append("<bash-stdout>PRIVATE from alpha</bash-stdout>");
  claude.world.broken.add("session.messages");
  await claude.append("<bash-stdout>PRIVATE from alpha</bash-stdout>");
  expect(claude.note()).toEqual(noted(last));
  expect(await claude.compact()).toMatchObject(ONCE);
});
