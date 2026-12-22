// Run with claude plugin test plugins/engine-jev. A conversation is sent only
// when the plugin watched it from its first message, on one folder. ./host.ts is
// the fake Claude Code beneath the plugin.
import { expect, test } from "claude-code/testing";
import { ALPHA, begin, BETA, betaFile, both, host, NOTHING, ONCE, projectFile, row, transcript, TRIGGERS } from "./host";

test("folders: a conversation nobody noted is never sent, and compacting does not note it", async ($, on) => {
  const claude = host($, on);
  for (const trigger of TRIGGERS) expect(await claude.compact(trigger)).toMatchObject(NOTHING);
  expect(claude.note()).toBeUndefined();
  expect(claude.keyReads).toEqual([]);
});

const EARLIER = {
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
    claude.clear();
    await claude.turn();
    expect(await claude.compact()).toMatchObject(ONCE);
  });
}

test("folders: a list of messages without the new prompt is not an empty conversation", async ($, on) => {
  const claude = host($, on);
  await $.turn.start({ text: "PRIVATE prompt", turnId: "t" });
  expect(claude.note()).toEqual({ kind: "several" });
  claude.clear();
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
  claude.clear();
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
    claude.clear();
    await claude.turn();
    expect(await claude.compact()).toMatchObject(ONCE);
  });
}

test("folders: another project's consent does not carry a conversation over", async ($, on) => {
  const claude = await begin($, on, { files: { [projectFile]: both, [betaFile]: both } });
  claude.world.root = BETA;
  expect(await claude.compact()).toMatchObject(NOTHING);
});
