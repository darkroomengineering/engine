// Masks the credentials Claude Code recognizes in what a request is built from:
// message texts and tool inputs. It is best effort, and it only shapes what leaves
// the machine. The conversation that stays is never masked.
import type { SessionMessage } from "claude-code";
import { isRecord } from "./snapshot";

/** The most characters $.session.redact takes in one call. */
const MASK_LIMIT = 100_000;

// The repo's claude-code types predate $.session.redact.
export type MaskEngine = { session: { redact?: (text: string) => Promise<unknown> } };

type MaskCache = Map<string, Promise<string>>;

/** The text, masked in one call. A longer one is refused, not cut: a credential on
 *  the cut, such as a private key over many lines, is recognized in neither part. */
function maskText($: MaskEngine, text: string, cache: MaskCache): Promise<string> {
  if (text.trim().length === 0) return Promise.resolve(text);
  if (text.length > MASK_LIMIT) return Promise.reject(new RangeError("a text is too long to mask"));
  const existing = cache.get(text);
  if (existing !== undefined) return existing;
  const pending = (async () => {
    const masked = await $.session.redact!(text);
    if (typeof masked !== "string") throw new TypeError("the host did not mask a text");
    return masked;
  })();
  cache.set(text, pending);
  return pending;
}

/** The value, or the text `{"name": value}` masks to when the name gives it away. */
async function maskBeside($: MaskEngine, name: string, value: unknown, cache: MaskCache): Promise<unknown> {
  // Non-string primitives (boolean, number, null, undefined) cannot carry string secrets;
  // maskInput still sends the complete JSON object to the host redactor.
  if (value === null || (typeof value !== "string" && typeof value !== "object")) return value;
  const json = JSON.stringify({ [name]: value });
  const masked = await maskText($, json, cache);
  return masked === json ? value : masked;
}

/** The value with every string in it masked on its own, before it goes into JSON,
 *  and every field masked beside its name. A `value` field is masked beside what its
 *  record calls it too, by `name` and by `key`, as in
 *  `{ name: "DB_PASSWORD", value: "..." }`. */
async function maskValue($: MaskEngine, value: unknown, cache: MaskCache): Promise<unknown> {
  if (typeof value === "string") return maskText($, value, cache);
  if (Array.isArray(value)) return Promise.all(value.map((item) => maskValue($, item, cache)));
  return isRecord(value) ? maskRecord($, value, cache) : value;
}

async function maskRecord(
  $: MaskEngine,
  record: Record<string, unknown>,
  cache: MaskCache,
): Promise<Record<string, unknown>> {
  const labels = [record.name, record.key].filter((label) => typeof label === "string");
  const fields = Object.entries(record).map(async ([key, value]) => {
    let item = await maskBeside($, key, await maskValue($, value, cache), cache);
    if (key === "value") for (const label of labels) item = await maskBeside($, label, item, cache);
    return [key, item] as const;
  });
  return Object.fromEntries(await Promise.all(fields));
}

/** A tool input, masked field by field and then as one JSON text, for a secret
 *  only the whole gives away. One the last pass changes stays as that text. */
async function maskInput(
  $: MaskEngine,
  input: Record<string, unknown>,
  cache: MaskCache,
): Promise<Record<string, unknown>> {
  const fields = await maskRecord($, input, cache);
  const json = JSON.stringify(fields);
  const masked = await maskText($, json, cache);
  return masked === json ? fields : { input: masked };
}

/** A copy of the conversation to plan requests from. Tool results are left as they
 *  are: a request carries only their length. Throws when a text cannot be masked. */
export function maskMessages($: MaskEngine, messages: readonly SessionMessage[]): Promise<SessionMessage[]> {
  const cache: MaskCache = new Map();
  return Promise.all(
    messages.map(async (message) => ({
      ...message,
      text: await maskText($, message.text, cache),
      toolUses: await Promise.all(
        message.toolUses.map(async (tool) => ({ ...tool, input: await maskInput($, tool.input, cache) })),
      ),
    })),
  );
}
