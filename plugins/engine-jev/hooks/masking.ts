// Masks the credentials Claude Code recognizes in what a request is built from:
// message texts and tool inputs. It is best effort, and it only shapes what leaves
// the machine. The conversation that stays is never masked.
import type { SessionMessage } from "claude-code";
import { isRecord } from "./snapshot";

/** The most characters $.session.redact takes in one call. */
const MASK_LIMIT = 100_000;

// The repo's claude-code types predate $.session.redact.
export type MaskEngine = { session: { redact?: (text: string) => Promise<unknown> } };

/** The text in pieces the host takes, each ending at a line where one ends. */
function pieces(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > MASK_LIMIT) {
    const end = rest.lastIndexOf("\n", MASK_LIMIT - 1) + 1 || MASK_LIMIT;
    parts.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return [...parts, rest];
}

async function maskText($: MaskEngine, text: string): Promise<string> {
  if (text.trim().length === 0) return text;
  const parts = await Promise.all(pieces(text).map((piece) => $.session.redact!(piece)));
  if (!parts.every((part) => typeof part === "string")) throw new TypeError("the host did not mask a text");
  return parts.join("");
}

/** The value, or the text `{"name": value}` masks to when the name gives it away. */
async function maskBeside($: MaskEngine, name: string, value: unknown): Promise<unknown> {
  const json = JSON.stringify({ [name]: value });
  const masked = await maskText($, json);
  return masked === json ? value : masked;
}

/** The value with every string in it masked on its own, before it goes into JSON,
 *  and every field masked beside its name. A `value` field is masked beside what its
 *  record calls it too, by `name` and by `key`, as in
 *  `{ name: "DB_PASSWORD", value: "..." }`. */
async function maskValue($: MaskEngine, value: unknown): Promise<unknown> {
  if (typeof value === "string") return maskText($, value);
  if (Array.isArray(value)) return Promise.all(value.map((item) => maskValue($, item)));
  return isRecord(value) ? maskRecord($, value) : value;
}

async function maskRecord($: MaskEngine, record: Record<string, unknown>): Promise<Record<string, unknown>> {
  const labels = [record.name, record.key].filter((label) => typeof label === "string");
  const fields = Object.entries(record).map(async ([key, value]) => {
    let item = await maskBeside($, key, await maskValue($, value));
    if (key === "value") for (const label of labels) item = await maskBeside($, label, item);
    return [key, item] as const;
  });
  return Object.fromEntries(await Promise.all(fields));
}

/** A tool input, masked field by field and then as one JSON text, for a secret
 *  only the whole gives away. One the last pass changes stays as that text. */
async function maskInput($: MaskEngine, input: Record<string, unknown>): Promise<Record<string, unknown>> {
  const fields = await maskRecord($, input);
  const json = JSON.stringify(fields);
  const masked = await maskText($, json);
  return masked === json ? fields : { input: masked };
}

/** A copy of the conversation to plan requests from. Tool results are left as they
 *  are: a request carries only their length. Throws when a text cannot be masked. */
export function maskMessages($: MaskEngine, messages: readonly SessionMessage[]): Promise<SessionMessage[]> {
  return Promise.all(
    messages.map(async (message) => ({
      ...message,
      text: await maskText($, message.text),
      toolUses: await Promise.all(
        message.toolUses.map(async (tool) => ({ ...tool, input: await maskInput($, tool.input) })),
      ),
    })),
  );
}
