// Run with claude plugin test plugins/engine-jev. Credentials the host can
// recognize are masked before a request is built. ./host.ts masks SECRET-...
import type { SessionMessage } from "claude-code";
import { expect, test } from "claude-code/testing";
import { begin, NOTHING, ONCE, row, transcript } from "./host";

/** A conversation whose second message and first old call hold secrets. */
function secrets(input: Record<string, unknown>, text = "use SECRET-text please"): SessionMessage[] {
  const messages = transcript();
  messages.splice(1, 0, row(text));
  const [use] = messages[2]?.toolUses ?? [];
  if (!use) throw new Error("expected a tool call");
  use.input = input;
  return messages;
}

test("masking: secrets in texts and tool inputs stay here, and the kept conversation is untouched", async ($, on) => {
  const claude = await begin($, on);
  const messages = secrets({ command: "curl -H SECRET-flat", edits: [{ new_string: "a\nSECRET-nested", n: 1 }] });
  const { sent, result } = await claude.compact("manual", messages);
  expect(sent).toBe(1);
  const [request] = claude.requests;
  expect(request?.body).toContain("use [REDACTED] please");
  expect(request?.body).toContain("curl -H [REDACTED]");
  expect(request?.body).not.toContain("SECRET");
  // Nested text is masked as itself, not only inside JSON.
  expect(claude.masked).toContain("a\nSECRET-nested");
  // Non-string primitives do not trigger standalone maskBeside IPC calls.
  expect(claude.masked).not.toContain('{"n":1}');
  expect(result.messages?.[1]).toEqual(messages[1]);
});

test("masking: a secret only its field name gives away is masked with the name beside it", async ($, on) => {
  const claude = await begin($, on, { mask: (text) => text.replace(/("password":")[^"]+"/g, "$1[REDACTED]\"") });
  const messages = secrets({ password: "hunter2-flat", login: { password: "hunter2-nested" } });
  expect(await claude.compact("manual", messages)).toMatchObject(ONCE);
  expect(claude.requests[0]?.body).toContain("[REDACTED]");
  expect(claude.requests[0]?.body).not.toContain("hunter2");
});

// As on the real host: a secret beside its name is seen, one in a field called
// "value" is not.
const besideName = (text: string) => text.replace(/("DB_PASSWORD":\s*")[^"]+"/g, '$1[REDACTED]"');
for (const input of [
  { name: "DB_PASSWORD", value: "hunter2" },
  { value: "hunter2", key: "DB_PASSWORD" },
  { variables: [{ name: "DB_PASSWORD", value: "hunter2" }] },
  { name: "prod", key: "DB_PASSWORD", value: "hunter2" },
  { name: "DB_PASSWORD", key: "prod", value: "hunter2" },
  { name: 7, key: "DB_PASSWORD", value: "hunter2" },
]) {
  test(`masking: ${JSON.stringify(input)} is masked by the name beside it`, async ($, on) => {
    const claude = await begin($, on, { mask: besideName });
    expect(await claude.compact("manual", secrets(input))).toMatchObject(ONCE);
    expect(claude.requests[0]?.body).toContain("[REDACTED]");
    expect(claude.requests[0]?.body).not.toContain("hunter2");
  });
}

test("masking: a secret only the whole input gives away is masked", async ($, on) => {
  const mask = (text: string) => text.replace(/("flag":"--password","text":")[^"]+"/g, '$1[REDACTED]"');
  const claude = await begin($, on, { mask });
  expect(await claude.compact("manual", secrets({ flag: "--password", text: "hunter2" }))).toMatchObject(ONCE);
  expect(claude.requests[0]?.body).toContain("[REDACTED]");
  expect(claude.requests[0]?.body).not.toContain("hunter2");
});

test("masking: a text that cannot be masked sends nothing", async ($, on) => {
  const claude = await begin($, on, { mask: (text) => (text.includes("SECRET") ? undefined : text) });
  expect(await claude.compact("manual", secrets({}))).toMatchObject(NOTHING);
  expect(await claude.compact("manual", secrets({ command: "SECRET-x" }, "plain"))).toMatchObject(NOTHING);
  expect(claude.keyReads).toEqual([]);
  expect(await claude.compact()).toMatchObject(ONCE);
});

test("masking: a host that cannot mask sends nothing", async ($, on) => {
  const claude = await begin($, on);
  claude.world.broken.add("session.redact");
  expect(await claude.compact()).toMatchObject(NOTHING);
  expect(claude.keyReads).toEqual([]);
});

// A credential cut in two is recognized in neither half, wherever the cut is: a
// private key runs over many lines.
const LIMIT = 100_000;
const BLOCK = `-----BEGIN FIXTURE-----\n${"PRIVATE-line\n".repeat(20)}-----END FIXTURE-----\n`;
const maskBlock = (text: string) => text.replace(/-----BEGIN FIXTURE-----[^]*?-----END FIXTURE-----/g, "[REDACTED]");
const over = {
  "in one long line": `${"x".repeat(LIMIT - 5)}SECRET-token ${"x".repeat(50)}`,
  "over several lines": `${"word\n".repeat(LIMIT / 5 - 10)}${BLOCK}`,
};
for (const [name, text] of Object.entries(over)) {
  test(`masking: a text too long to mask at once, with a credential where it would be cut ${name}, sends nothing`, async ($, on) => {
    const mask = (part: string) => maskBlock(part).replace(/SECRET-\w+/g, "[REDACTED]");
    const claude = await begin($, on, { mask });
    expect(await claude.compact("manual", secrets({}, text))).toMatchObject(NOTHING);
    expect(await claude.compact("manual", secrets({ content: text }, "plain"))).toMatchObject(NOTHING);
    expect(claude.keyReads).toEqual([]);
  });
}

test("masking: a text as long as can be masked at once is sent", async ($, on) => {
  const claude = await begin($, on);
  const text = `SECRET-token ${"x".repeat(LIMIT)}`.slice(0, LIMIT);
  // It outweighs what is dropped, so only the request counts here.
  expect((await claude.compact("manual", secrets({}, text))).sent).toBe(1);
  expect(claude.masked).toContain(text);
});
