// Cold prompt-cache detection for src/hooks/cache-cold.ts.
//
// After the prompt cache expires, the next request in a large session writes
// the whole context to the cache again at the cache-write rate. The hook
// payload carries no cache state, so it is derived from the transcript: the
// newest main-thread assistant entry gives the time of the last cache use, the
// context size (input + cache read + cache write tokens), the model, and the
// TTL tier it wrote. Only the transcript tail is read; transcripts reach
// hundreds of MB.

import { type FileHandle, open } from "node:fs/promises";
import { formatAge } from "./review-queue.ts";
import { costOf, total, zero } from "./token-usage.ts";

/** Smallest context worth a warning. Below it a cold re-send costs cents. */
export const COLD_RESEND_MIN_TOKENS = 100_000;

/** Bytes read from the end of the transcript. One large tool result can push
 *  the last assistant entry out of this window; the hook then stays silent. */
export const TAIL_BYTES = 4 * 1024 * 1024;

const INITIAL_CHUNK_BYTES = 64 * 1024;
const MAX_CHUNK_BYTES = 4 * 1024 * 1024;

const BUF_ASSISTANT = Buffer.from('"assistant"');
const BUF_USAGE = Buffer.from('"usage"');
const BUF_COMPACT = Buffer.from('"compact_boundary"');
const BUF_UNICODE_ESC = Buffer.from("\\u");

export const CACHE_TTL_MS = { "5m": 5 * 60_000, "1h": 60 * 60_000 } as const;
export type CacheTtl = keyof typeof CACHE_TTL_MS;

export interface LastUsage {
  /** Epoch ms of the assistant entry. */
  ts: number;
  model: string;
  /** Prompt tokens of that request: input + cache read + cache write. */
  tokens: number;
  /** "5m" only when the request wrote 5-minute cache entries and no 1-hour
   *  ones; otherwise the 1-hour TTL Claude Code uses for the main thread. */
  ttl: CacheTtl;
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function record(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function parseLine(line: string): Record<string, unknown> | undefined {
  try {
    return record(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** A main-thread assistant entry with real usage, or null. Synthetic entries
 *  (model `<synthetic>`: aborted turns, API errors) carry a fresh timestamp but
 *  no request, so they must not count as a cache use. */
export function parseUsageLine(line: string): LastUsage | null {
  if ((!line.includes('"assistant"') || !line.includes('"usage"')) && !line.includes("\\u")) {
    return null;
  }
  const entry = parseLine(line);
  if (entry?.type !== "assistant" || entry.isSidechain === true) return null;
  const message = record(entry.message);
  const usage = record(message?.usage);
  const model = typeof message?.model === "string" ? message.model : "";
  const ts = Date.parse(typeof entry.timestamp === "string" ? entry.timestamp : "");
  if (!usage || !model || model.startsWith("<") || !Number.isFinite(ts)) return null;
  const tokens =
    num(usage.input_tokens) +
    num(usage.cache_read_input_tokens) +
    num(usage.cache_creation_input_tokens);
  if (tokens === 0) return null;
  const tiers = record(usage.cache_creation);
  const only5m =
    num(tiers?.ephemeral_5m_input_tokens) > 0 && num(tiers?.ephemeral_1h_input_tokens) === 0;
  return { ts, model, tokens, ttl: only5m ? "5m" : "1h" };
}

/** /compact and auto-compaction write this entry and no usage; the usage
 *  before it describes a context that no longer exists. */
function isCompactBoundary(line: string): boolean {
  if (!line.includes('"compact_boundary"') && !line.includes("\\u")) return false;
  const entry = parseLine(line);
  return entry?.type === "system" && entry.subtype === "compact_boundary";
}

type LineHit = { kind: "usage"; usage: LastUsage } | { kind: "compact" };

function inspectLineBuf(lineBuf: Buffer): LineHit | null {
  if (lineBuf.length === 0) return null;
  const hasUnicodeEscape = lineBuf.includes(BUF_UNICODE_ESC);
  const maybeCompact = hasUnicodeEscape || lineBuf.includes(BUF_COMPACT);
  const maybeUsage =
    hasUnicodeEscape || (lineBuf.includes(BUF_USAGE) && lineBuf.includes(BUF_ASSISTANT));
  if (!maybeCompact && !maybeUsage) return null;
  const line = lineBuf.toString("utf8");
  if (maybeCompact && isCompactBoundary(line)) return { kind: "compact" };
  if (maybeUsage) {
    const usage = parseUsageLine(line);
    if (usage) return { kind: "usage", usage };
  }
  return null;
}

async function readRange(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buf, offset, length - offset, position + offset);
    if (bytesRead === 0) return buf.subarray(0, offset);
    offset += bytesRead;
  }
  return buf;
}

/** The newest usable assistant usage in the transcript's last `tailBytes`.
 *  Null when the file is missing or unreadable, when none is in the window, or
 *  when a compaction is newer than it. Reads backwards in geometric chunks
 *  (64 KiB → 256 KiB → 1 MiB → 4 MiB) and stops on the newest match. */
export async function readLastUsage(
  path: string,
  tailBytes: number = TAIL_BYTES,
): Promise<LastUsage | null> {
  if (tailBytes <= 0) return null;
  try {
    const file = await open(path, "r");
    try {
      const { size } = await file.stat();
      if (size === 0) return null;
      const windowStart = Math.max(0, size - tailBytes);
      const partialFirst = windowStart > 0;
      let cursor = size;
      let chunkSize = INITIAL_CHUNK_BYTES;
      let carry: Buffer | null = null;

      while (cursor > windowStart) {
        const readLen = Math.min(chunkSize, cursor - windowStart);
        const chunkStart = cursor - readLen;
        const chunk = await readRange(file, chunkStart, readLen);
        cursor = chunkStart;
        chunkSize = Math.min(chunkSize * 4, MAX_CHUNK_BYTES);
        if (chunk.length === 0) continue;

        const lastNl = chunk.lastIndexOf(0x0a);
        if (lastNl === -1) {
          carry = carry ? Buffer.concat([chunk, carry]) : chunk;
          continue;
        }

        const tail = chunk.subarray(lastNl + 1);
        const newestLine =
          carry && carry.length > 0
            ? tail.length > 0
              ? Buffer.concat([tail, carry])
              : carry
            : tail;
        carry = null;
        if (newestLine.length > 0) {
          const hit = inspectLineBuf(newestLine);
          if (hit) return hit.kind === "usage" ? hit.usage : null;
        }

        let lineEnd = lastNl;
        while (lineEnd > 0) {
          const prevNl = chunk.lastIndexOf(0x0a, lineEnd - 1);
          if (prevNl === -1) break;
          if (lineEnd > prevNl + 1) {
            const hit = inspectLineBuf(chunk.subarray(prevNl + 1, lineEnd));
            if (hit) return hit.kind === "usage" ? hit.usage : null;
          }
          lineEnd = prevNl;
        }

        if (lineEnd > 0) {
          carry = Buffer.from(chunk.subarray(0, lineEnd));
        }
      }

      // The first line of a mid-file window is cut; never parse it.
      if (!partialFirst && carry && carry.length > 0) {
        const hit = inspectLineBuf(carry);
        if (hit) return hit.kind === "usage" ? hit.usage : null;
      }
      return null;
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

export interface ColdResend {
  idleMs: number;
  ttl: CacheTtl;
  tokens: number;
  /** API-list-price estimate of re-writing the context; undefined for a model
   *  token-usage.ts has no price for. */
  usd?: number;
}

/** The re-send a prompt submitted at `now` pays, or null when the cache is
 *  still warm or the context is under `minTokens`. */
export function coldResend(
  last: LastUsage,
  now: number,
  minTokens: number = COLD_RESEND_MIN_TOKENS,
): ColdResend | null {
  const idleMs = now - last.ts;
  if (idleMs <= CACHE_TTL_MS[last.ttl] || last.tokens < minTokens) return null;
  const tokens = { ...zero(), [last.ttl === "1h" ? "write1h" : "write5m"]: last.tokens };
  const usd = total(costOf(last.model, tokens));
  return { idleMs, ttl: last.ttl, tokens: last.tokens, ...(usd > 0 && { usd }) };
}

function formatTokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}k`;
}

function formatUsd(usd: number | undefined): string {
  return usd === undefined ? "" : `, est. $${usd.toFixed(2)} at API list price`;
}

const TTL_LABEL: Record<CacheTtl, string> = { "5m": "5-minute", "1h": "1-hour" };

/** The user-facing warning for a cold re-send. */
export function coldResendMessage(c: ColdResend): string {
  return (
    `[Cache] ${formatAge(c.idleMs)} since the last reply, past the ${TTL_LABEL[c.ttl]} ` +
    `prompt-cache TTL (assumed from the session's cache writes), so this message re-sends ` +
    `${formatTokens(c.tokens)} tokens of context uncached${formatUsd(c.usd)}. ` +
    "If the earlier context is stale, /handoff then /clear starts the next task lighter."
  );
}

/** Resume and fork fields of the SessionStart payload (Claude Code 2.1.251+). */
export interface ResumeCachePayload {
  prompt_cache_likely_expired?: unknown;
  context_tokens?: unknown;
  seconds_since_last_response?: unknown;
  estimated_cache_write_usd?: unknown;
}

/** The user-facing warning for a resume whose prompt cache expired with a large
 *  context, from Claude Code's own staleness and cost fields; null otherwise. */
export function resumeColdMessage(
  p: ResumeCachePayload,
  minTokens: number = COLD_RESEND_MIN_TOKENS,
): string | null {
  const {
    prompt_cache_likely_expired: expired,
    context_tokens: tokens,
    seconds_since_last_response: idle,
    estimated_cache_write_usd: usd,
  } = p;
  if (expired !== true || typeof tokens !== "number" || tokens < minTokens) return null;
  const idleText = typeof idle === "number" ? ` after ${formatAge(idle * 1000)} idle` : "";
  const usdText = typeof usd === "number" ? `, est. $${usd.toFixed(2)} by Claude Code` : "";
  return (
    `[Cache] Resumed${idleText}; the prompt cache has expired, so your first message re-sends ` +
    `${formatTokens(tokens)} tokens of context uncached${usdText}. ` +
    "If the earlier context is stale, /handoff then /clear starts the next task lighter."
  );
}
