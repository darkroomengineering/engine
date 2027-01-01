#!/usr/bin/env bun
// `bun run escalate:stats` — aggregate the fired-vs-acted telemetry for both
// advisories that record it: model-escalation (escalate-model.ts fires,
// escalate-acted.ts records acted) and delegation (delegation-detector.ts
// fires, escalate-acted.ts records acted). The headline numbers above the
// "By advisory" section are the escalate advisory's own, unchanged in
// meaning from before delegation telemetry existed. Read by humans and by
// /retro (skills/retro/SKILL.md) to decide whether either advisory's
// act-rate justifies a harder escalation.
//
// Correlation rule: computeStats (escalate-telemetry.ts) is the source of
// truth for pairing fired/acted lines and for the honesty guarantee that
// makes act-rate structurally <= 100% — see the comment there. This script
// only filters by --days and renders; it does not re-implement correlation.
//
// Malformed lines are skipped (parseTelemetryLine returns null for them),
// never fatal. A missing log prints "no telemetry yet" and exits 0. Any
// other read error (permissions, the log path being a directory, etc.) is
// a real failure, not "no telemetry yet" — see readTelemetryLog below.

import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import {
  computeStats,
  type EscalateStats,
  parseTelemetryLine,
  TELEMETRY_LOG,
  type TelemetryEvent,
} from "../lib/escalate-telemetry.ts";

const USAGE = "Usage: escalate-stats [--days N]  (N must be a positive integer)";
const DAY_MS = 24 * 60 * 60_000;
// Tolerate up to 24h of out-of-order concurrent appends when scanning backward.
const BACKWARD_SLACK_MS = DAY_MS;
const INITIAL_CHUNK_BYTES = 64 * 1024;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const EMPTY_BUFFER = Buffer.alloc(0);

const FAST_PREFIXES = [
  '{"t":"',
  '{"kind":"fired","t":"',
  '{"kind":"acted","t":"',
  '{"kind":"fired","advisory":"delegation","t":"',
  '{"kind":"acted","advisory":"delegation","t":"',
  '{"kind":"fired","advisory":"escalate","t":"',
  '{"kind":"acted","advisory":"escalate","t":"',
] as const;

/** Parse argv into a day-window filter. `null` days means lifetime (no flag
 *  given). Returns "invalid" for any malformed invocation so main() can print
 *  usage and exit 1 without guessing. */
export function parseArgs(argv: string[]): { days: number | null } | "invalid" {
  if (argv.length === 0) return { days: null };
  if (argv.length === 2 && argv[0] === "--days") {
    const raw = argv[1];
    if (raw !== undefined && /^\d+$/.test(raw)) {
      const days = Number(raw);
      if (days > 0) return { days };
    }
  }
  return "invalid";
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** True for canonical `YYYY-MM-DDTHH:mm:ss.sssZ` (as emitted by Date#toISOString),
 *  where ASCII string comparison matches epoch-ms order without calling Date.parse. */
function isCanonicalIsoUtc(s: string): boolean {
  if (s.length !== 24) return false;
  if (
    s.charCodeAt(4) !== 45 ||
    s.charCodeAt(7) !== 45 ||
    s.charCodeAt(10) !== 84 ||
    s.charCodeAt(13) !== 58 ||
    s.charCodeAt(16) !== 58 ||
    s.charCodeAt(19) !== 46 ||
    s.charCodeAt(23) !== 90
  ) {
    return false;
  }
  if (
    !isDigit(s.charCodeAt(0)) ||
    !isDigit(s.charCodeAt(1)) ||
    !isDigit(s.charCodeAt(2)) ||
    !isDigit(s.charCodeAt(3)) ||
    !isDigit(s.charCodeAt(5)) ||
    !isDigit(s.charCodeAt(6)) ||
    !isDigit(s.charCodeAt(8)) ||
    !isDigit(s.charCodeAt(9)) ||
    !isDigit(s.charCodeAt(11)) ||
    !isDigit(s.charCodeAt(12)) ||
    !isDigit(s.charCodeAt(14)) ||
    !isDigit(s.charCodeAt(15)) ||
    !isDigit(s.charCodeAt(17)) ||
    !isDigit(s.charCodeAt(18)) ||
    !isDigit(s.charCodeAt(20)) ||
    !isDigit(s.charCodeAt(21)) ||
    !isDigit(s.charCodeAt(22))
  ) {
    return false;
  }
  const month = (s.charCodeAt(5) - 48) * 10 + (s.charCodeAt(6) - 48);
  const day = (s.charCodeAt(8) - 48) * 10 + (s.charCodeAt(9) - 48);
  const hour = (s.charCodeAt(11) - 48) * 10 + (s.charCodeAt(12) - 48);
  const min = (s.charCodeAt(14) - 48) * 10 + (s.charCodeAt(15) - 48);
  const sec = (s.charCodeAt(17) - 48) * 10 + (s.charCodeAt(18) - 48);
  return month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour <= 23 && min <= 59 && sec <= 59;
}

/** Extract top-level `"t"` raw string without `JSON.parse` for standard
 *  telemetry line prefixes. Returns null on non-standard key ordering or
 *  escaped values so the caller falls back to full JSON parsing. */
function quickExtractTimestampRaw(line: string): string | null {
  for (const prefix of FAST_PREFIXES) {
    if (!line.startsWith(prefix)) continue;
    const start = prefix.length;
    const end = line.indexOf('"', start);
    if (end === -1) return null;
    const raw = line.slice(start, end);
    return raw.includes("\\") ? null : raw;
  }
  return null;
}

function readExactSync(fd: number, buf: Buffer, pos: number, len: number): void {
  let offset = 0;
  while (offset < len) {
    const bytesRead = readSync(fd, buf, offset, len - offset, pos + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
}

/** Scan all lines in `text` via `indexOf("\n")` without intermediate array
 *  allocations. */
function parseAllLines(text: string): TelemetryEvent[] {
  const events: TelemetryEvent[] = [];
  const len = text.length;
  let start = 0;
  while (start < len) {
    let end = text.indexOf("\n", start);
    if (end === -1) end = len;
    const line = text.slice(start, end).trim();
    start = end + 1;
    if (!line) continue;
    const event = parseTelemetryLine(line);
    if (event !== null) events.push(event);
  }
  return events;
}

/** Read telemetry events for a bounded day window from EOF backward in
 *  geometric chunks (64 KiB -> 256 KiB -> 1 MiB -> ...). Splits on raw `0x0A`
 *  bytes before UTF-8 decoding so multi-byte characters spanning chunk
 *  boundaries are never corrupted, and stops once a verified event is older
 *  than `cutoff - 24h` slack. Returns events in forward file order. */
function readWindowedEventsSync(fd: number, fileSize: number, cutoff: number): TelemetryEvent[] {
  if (fileSize === 0) return [];
  const stopThreshold = cutoff - BACKWARD_SLACK_MS;
  const cutoffIso = new Date(cutoff).toISOString();
  const stopIso = new Date(stopThreshold).toISOString();
  const chunksRev: TelemetryEvent[][] = [];

  let pos = fileSize;
  let chunkSize = INITIAL_CHUNK_BYTES;
  let carry: Buffer = EMPTY_BUFFER;
  let stopped = false;

  while (pos > 0 && !stopped) {
    const toRead = Math.min(chunkSize, pos);
    const readStart = pos - toRead;
    const buf = Buffer.allocUnsafe(toRead);
    readExactSync(fd, buf, readStart, toRead);
    pos = readStart;
    if (chunkSize < MAX_CHUNK_BYTES) {
      chunkSize = Math.min(MAX_CHUNK_BYTES, chunkSize * 4);
    }

    const firstNl = buf.indexOf(0x0a);
    if (readStart > 0 && firstNl === -1) {
      carry = carry.length > 0 ? Buffer.concat([buf, carry]) : buf;
      continue;
    }

    const nextCarry = readStart > 0 ? Buffer.from(buf.subarray(0, firstNl)) : EMPTY_BUFFER;
    const completeStart = readStart > 0 ? firstNl + 1 : 0;
    const lastNl = buf.lastIndexOf(0x0a);

    const chunkEvents: TelemetryEvent[] = [];
    // Track whether the first verified valid event in this chunk (closest to
    // readStart) is older than stopThreshold. Never stop mid-chunk so
    // out-of-order lines within a chunk (including small files) are scanned whole.
    const chunkState: { firstValid: "none" | "old" | "recent" } = { firstValid: "none" };

    const classifyTimestamp = (raw: string): "old-stop" | "old-slack" | "recent" | "invalid" => {
      if (isCanonicalIsoUtc(raw)) {
        if (raw < stopIso) return "old-stop";
        if (raw < cutoffIso) return "old-slack";
        return "recent";
      }
      const ts = Date.parse(raw);
      if (Number.isNaN(ts)) return "invalid";
      if (ts < stopThreshold) return "old-stop";
      if (ts < cutoff) return "old-slack";
      return "recent";
    };

    const processLine = (rawLine: string): void => {
      const line = rawLine.trim();
      if (!line) return;
      const quickRaw = quickExtractTimestampRaw(line);
      if (quickRaw !== null) {
        const cls = classifyTimestamp(quickRaw);
        if (cls === "old-stop" || cls === "old-slack") {
          if (chunkState.firstValid === "none" && readStart > 0) {
            // Verify one line at the top of the chunk so a corrupt line with
            // an old timestamp prefix can never halt backward reading early.
            const event = parseTelemetryLine(line);
            if (event !== null) {
              const verified = event.t === quickRaw ? cls : classifyTimestamp(event.t);
              if (verified === "old-stop") chunkState.firstValid = "old";
              else if (verified !== "invalid") {
                chunkState.firstValid = "recent";
                if (verified === "recent") chunkEvents.push(event);
              }
            }
          }
          return;
        }
        if (cls === "recent") {
          const event = parseTelemetryLine(line);
          if (event !== null) {
            const verified = event.t === quickRaw ? "recent" : classifyTimestamp(event.t);
            if (verified === "recent") {
              if (chunkState.firstValid === "none") chunkState.firstValid = "recent";
              chunkEvents.push(event);
            } else if (verified === "old-stop" && chunkState.firstValid === "none") {
              chunkState.firstValid = "old";
            } else if (verified === "old-slack" && chunkState.firstValid === "none") {
              chunkState.firstValid = "recent";
            }
          }
          return;
        }
      }
      const event = parseTelemetryLine(line);
      if (event === null) return;
      const cls = classifyTimestamp(event.t);
      if (cls === "invalid") return;
      if (chunkState.firstValid === "none") {
        chunkState.firstValid = cls === "old-stop" ? "old" : "recent";
      }
      if (cls === "recent") chunkEvents.push(event);
    };

    if (lastNl >= completeStart) {
      const mainText = buf.subarray(completeStart, lastNl).toString("utf8");
      const mainLen = mainText.length;
      let start = 0;
      while (start < mainLen) {
        let end = mainText.indexOf("\n", start);
        if (end === -1) end = mainLen;
        processLine(mainText.slice(start, end));
        start = end + 1;
      }
      const tailBuf = buf.subarray(lastNl + 1);
      if (tailBuf.length > 0 || carry.length > 0) {
        const tailLine =
          carry.length === 0
            ? tailBuf.toString("utf8")
            : tailBuf.length === 0
              ? carry.toString("utf8")
              : Buffer.concat([tailBuf, carry]).toString("utf8");
        processLine(tailLine);
      }
    } else {
      const tailBuf = buf.subarray(completeStart);
      if (tailBuf.length > 0 || carry.length > 0) {
        const tailLine =
          carry.length === 0
            ? tailBuf.toString("utf8")
            : tailBuf.length === 0
              ? carry.toString("utf8")
              : Buffer.concat([tailBuf, carry]).toString("utf8");
        processLine(tailLine);
      }
    }

    if (chunkEvents.length > 0) chunksRev.push(chunkEvents);
    if (readStart > 0 && chunkState.firstValid === "old") {
      stopped = true;
    }
    carry = nextCarry;
  }

  const events: TelemetryEvent[] = [];
  for (let i = chunksRev.length - 1; i >= 0; i--) {
    const chunk = chunksRev[i];
    if (!chunk) continue;
    for (const event of chunk) events.push(event);
  }
  return events;
}

/** Read the telemetry log, distinguishing "never written yet" (ENOENT — the
 *  common, benign case) from genuine read failures (EACCES, EISDIR, etc.,
 *  which propagate as errors). */
export async function readTelemetryEvents(
  logPath: string,
  days: number | null,
  nowMs: number = Date.now(),
): Promise<{ kind: "ok"; events: TelemetryEvent[] } | { kind: "missing" }> {
  if (days === null) {
    let text: string;
    try {
      text = readFileSync(logPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
      throw err;
    }
    return { kind: "ok", events: parseAllLines(text) };
  }

  let fd: number;
  try {
    fd = openSync(logPath, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    throw err;
  }
  try {
    const info = fstatSync(fd);
    if (info.isDirectory()) {
      throw Object.assign(new Error("EISDIR: illegal operation on a directory, read"), {
        code: "EISDIR",
      });
    }
    const cutoff = nowMs - days * DAY_MS;
    const events = readWindowedEventsSync(fd, info.size, cutoff);
    return { kind: "ok", events };
  } finally {
    closeSync(fd);
  }
}

export function formatStatsReport(stats: EscalateStats, windowLabel: string): string {
  const latency =
    stats.medianActedLatencyMs === null
      ? "n/a"
      : `${Math.round(stats.medianActedLatencyMs / 1000)}s`;

  const lines: string[] = [
    `=== Escalate advisory: fired vs acted (${windowLabel}) ===`,
    `Fired: ${stats.firedTotal}`,
    `Acted: ${stats.actedTotal}`,
    `Act rate: ${stats.actRate.toFixed(1)}%`,
    // "fire→completion": PostToolUse observes an Agent call on COMPLETION, not
    // spawn, so this includes the whole subagent runtime — see
    // ACTED_WINDOW_MS's comment in escalate-telemetry.ts and the recording
    // path in escalate-acted.ts. Never read this as time-to-decision.
    `Median acted latency (fire→completion): ${latency}`,
    "",
    "By variant (fired):",
    ...Object.entries(stats.byVariant).map(([variant, count]) => `  ${variant}: ${count}`),
    "",
    "By model (acted):",
    ...Object.entries(stats.byModel).map(([model, count]) => `  ${model}: ${count}`),
    "",
    "By advisory (fired / acted / act-rate):",
    `  escalate: fired ${stats.firedTotal}, acted ${stats.actedTotal}, act-rate ${stats.actRate.toFixed(1)}%`,
    `  delegation: fired ${stats.delegation.firedTotal}, acted ${stats.delegation.actedTotal}, act-rate ${stats.delegation.actRate.toFixed(1)}%`,
  ];
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args === "invalid") {
    console.error(USAGE);
    process.exit(1);
  }

  let read: { kind: "ok"; events: TelemetryEvent[] } | { kind: "missing" };
  try {
    read = await readTelemetryEvents(TELEMETRY_LOG, args.days);
  } catch (err) {
    console.error(`Failed to read telemetry log at ${TELEMETRY_LOG}: ${(err as Error).message}`);
    process.exit(1);
  }
  if (read.kind === "missing") {
    console.log("No telemetry yet — neither advisory has fired in this environment.");
    return;
  }

  const windowLabel = args.days === null ? "all time" : `last ${args.days} days`;
  if (read.events.length === 0) {
    console.log(
      `No telemetry yet — neither advisory has fired in this environment (${windowLabel}).`,
    );
    return;
  }

  const stats = computeStats(read.events);
  console.log(formatStatsReport(stats, windowLabel));
}

if (import.meta.main) await main();
