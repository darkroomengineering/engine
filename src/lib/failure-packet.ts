// Bounded verification failure packets and self-correction state machine.
//
// Packages failing verification commands, CI checks, and fleet worker runs into
// secret-redacted, byte-capped FailurePackets with deterministic signatures,
// and drives an explicit tagged-union loop (idle -> continue -> change_approach
// -> escalate | resolved) enforcing the 2-iteration premise rule before handing
// off to a human gate.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  DEFAULT_DIFF_BYTE_CAP,
  DEFAULT_MAX_AFFECTED_FILES,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_OUTPUT_BYTE_CAP,
  DEFAULT_SAME_PREMISE_LIMIT,
  type EscalationHistoryEntry,
  type EscalationPayload,
  EscalationPayloadSchema,
  type EscalationReason,
  type FailurePacket,
  FailurePacketSchema,
  type FailureSource,
  type VerificationLoopState,
  VerificationLoopStateSchema,
} from "../schemas/failure-packet.ts";
import { computeSignatureKey, sanitizeSample } from "./problem-signature.ts";
import { PRIVATE_KEY_HEADER, redactSecrets } from "./redact.ts";
import { scrubProjectSubprocessEnv } from "./tsc.ts";

export {
  DEFAULT_DIFF_BYTE_CAP,
  DEFAULT_MAX_AFFECTED_FILES,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_OUTPUT_BYTE_CAP,
  DEFAULT_SAME_PREMISE_LIMIT,
  type EscalationHistoryEntry,
  type EscalationPayload,
  type EscalationReason,
  type FailurePacket,
  type FailureSource,
  type VerificationLoopState,
};

export interface CapUtf8Result {
  text: string;
  bytes: number;
  truncated: boolean;
}

export interface BuildFailurePacketInput {
  command: string;
  checkName?: string;
  source?: FailureSource;
  exitCode: number;
  stdout?: string;
  stderr?: string;
  output?: string;
  affectedFiles?: readonly string[];
  diff?: string;
  attempt?: number;
  maxAttempts?: number;
  outputByteCap?: number;
  diffByteCap?: number;
  maxAffectedFiles?: number;
  timestamp?: string;
}

export type VerificationLoopEvent = { type: "failure"; packet: FailurePacket } | { type: "pass" };

export interface LoopOptions {
  maxAttempts?: number;
  samePremiseLimit?: number;
}

export interface GitFailureContext {
  affectedFiles: string[];
  diffHunk: string;
}

export interface RunCommandPacketOptions {
  argv?: readonly string[];
  command?: string;
  checkName?: string;
  source?: FailureSource;
  cwd?: string;
  attempt?: number;
  maxAttempts?: number;
  outputByteCap?: number;
  diffByteCap?: number;
  collectGit?: boolean;
  baseRef?: string;
}

export type RunCommandPacketResult =
  { ok: true; exitCode: 0; stdout: string; stderr: string } | { ok: false; packet: FailurePacket };

// Keep LF and HT for readable logs/diffs; strip NUL and other C0/DEL control bytes.
// eslint-disable-next-line no-control-regex -- intentionally stripping control bytes from untrusted subprocess output
const NON_PRINTABLE_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gi;
const DURATION_RE = /\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi;
const TRUNCATION_BANNER_RE = /^\[\.\.\. truncated \d+ bytes \.\.\.\]$/;
const PRIVATE_KEY_FOOTER_RE = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/;

// Extra margin retained beyond the byte cap before redaction so secrets (including
// multi-line PEM blocks) straddling the cap boundary sit completely inside the
// redacted window before final truncation.
const REDACT_MARGIN_BYTES = 16_384;
const LINE_ALIGN_SCAN_CHARS = 4_096;
const SIGNATURE_SIGNAL_LINES = 20;
const MAX_PEM_LOOKBACK_CHARS = 65_536;

interface BoundedWindow {
  window: string;
  preDroppedBytes: number;
}

function countNonEmptyLines(text: string, start: number, end: number): number {
  let count = 0;
  let lineHasNonWs = false;
  for (let i = start; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0a) {
      if (lineHasNonWs) {
        count++;
        lineHasNonWs = false;
      }
    } else if (code !== 0x20 && code !== 0x09 && code !== 0x0d) {
      lineHasNonWs = true;
    }
  }
  if (lineHasNonWs) count++;
  return count;
}

function scanBackNonEmptyLines(text: string, fromIndex: number, needed: number): number {
  let count = 0;
  let lineHasNonWs = false;
  let i = fromIndex;
  while (i > 0 && count < needed) {
    i--;
    const code = text.charCodeAt(i);
    if (code === 0x0a) {
      if (lineHasNonWs) {
        count++;
        lineHasNonWs = false;
        if (count >= needed) return i + 1;
      }
    } else if (code !== 0x20 && code !== 0x09 && code !== 0x0d) {
      lineHasNonWs = true;
    }
  }
  return 0;
}

function findTailWindow(text: string, minChars: number, minNonEmptyLines: number): BoundedWindow {
  if (text.length <= minChars) return { window: text, preDroppedBytes: 0 };
  const trimmedEnd = text.trimEnd();
  if (trimmedEnd.length <= minChars) return { window: trimmedEnd, preDroppedBytes: 0 };

  let cut = trimmedEnd.length - minChars;

  if (minNonEmptyLines > 0) {
    const existingLines = countNonEmptyLines(trimmedEnd, cut, trimmedEnd.length);
    if (existingLines < minNonEmptyLines) {
      cut = scanBackNonEmptyLines(trimmedEnd, cut, minNonEmptyLines - existingLines);
    }
  }

  if (cut > 0) {
    const backLimit = Math.max(0, cut - LINE_ALIGN_SCAN_CHARS);
    const nl = trimmedEnd.lastIndexOf("\n", cut - 1);
    if (nl >= backLimit) {
      cut = nl + 1;
    } else {
      const code = trimmedEnd.charCodeAt(cut);
      if (code >= 0xdc00 && code <= 0xdfff) cut--;
    }
  }

  let prefix = "";
  if (cut > 0) {
    // Forward `indexOf` uses SIMD memmem (~0.4ms on 10 MiB), whereas `lastIndexOf`
    // falls back to a scalar reverse scan (~20ms on 10 MiB).
    let lastBegin = -1;
    let scanPos = 0;
    while (scanPos < cut) {
      const hit = trimmedEnd.indexOf("-----BEGIN ", scanPos);
      if (hit === -1 || hit >= cut) break;
      lastBegin = hit;
      scanPos = hit + 11;
    }
    if (lastBegin !== -1) {
      const headerEnd = trimmedEnd.indexOf("\n", lastBegin);
      const headerLine =
        headerEnd === -1 ? trimmedEnd.slice(lastBegin) : trimmedEnd.slice(lastBegin, headerEnd);
      if (PRIVATE_KEY_HEADER.test(headerLine)) {
        const nextEnd = trimmedEnd.indexOf("-----END ", lastBegin + headerLine.length);
        const closedBeforeCut =
          nextEnd !== -1 &&
          nextEnd < cut &&
          PRIVATE_KEY_FOOTER_RE.test(
            trimmedEnd.slice(nextEnd, Math.min(trimmedEnd.length, nextEnd + 64)),
          );
        if (!closedBeforeCut) {
          if (cut - lastBegin <= MAX_PEM_LOOKBACK_CHARS) {
            cut = lastBegin;
          } else {
            prefix = `${["-----BEGIN", "PRIVATE KEY-----"].join(" ")}\n`;
          }
        }
      }
    }
  }

  if (cut === 0) return { window: trimmedEnd, preDroppedBytes: 0 };
  const sliced = trimmedEnd.slice(cut);
  const firstNonWs = trimmedEnd.search(/\S/);
  if (firstNonWs === -1 || firstNonWs >= cut) {
    return { window: prefix ? `${prefix}${sliced}` : sliced, preDroppedBytes: 0 };
  }
  const preDroppedBytes = Math.max(
    0,
    Buffer.byteLength(trimmedEnd, "utf8") - Buffer.byteLength(sliced, "utf8"),
  );
  return { window: prefix ? `${prefix}${sliced}` : sliced, preDroppedBytes };
}

function findHeadWindow(text: string, minChars: number): BoundedWindow {
  if (text.length <= minChars) return { window: text, preDroppedBytes: 0 };
  const trimmedStart = text.trimStart();
  if (trimmedStart.length <= minChars) return { window: trimmedStart, preDroppedBytes: 0 };

  let cut = minChars;
  const nextNl = trimmedStart.indexOf("\n", cut);
  if (nextNl !== -1 && nextNl - cut <= LINE_ALIGN_SCAN_CHARS) {
    cut = nextNl + 1;
  } else {
    const prev = trimmedStart.charCodeAt(cut - 1);
    if (prev >= 0xd800 && prev <= 0xdbff && cut < trimmedStart.length) cut++;
  }

  if (cut >= trimmedStart.length) return { window: trimmedStart, preDroppedBytes: 0 };
  const trimmedBoth = trimmedStart.trimEnd();
  if (trimmedBoth.length <= cut) return { window: trimmedBoth, preDroppedBytes: 0 };

  const sliced = trimmedBoth.slice(0, cut);
  const preDroppedBytes = Math.max(
    0,
    Buffer.byteLength(trimmedBoth, "utf8") - Buffer.byteLength(sliced, "utf8"),
  );
  return { window: sliced, preDroppedBytes };
}

function isContinuationByte(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) return buf.subarray(0, 0);
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  if (isContinuationByte(buf[end])) {
    while (end > 0 && isContinuationByte(buf[end - 1])) {
      end--;
    }
    if (end > 0) end--;
  }
  return buf.subarray(0, end);
}

function sliceUtf8Tail(buf: Buffer, maxBytes: number): Buffer {
  if (maxBytes <= 0) return buf.subarray(buf.length);
  if (buf.length <= maxBytes) return buf;
  let start = buf.length - maxBytes;
  while (start < buf.length && isContinuationByte(buf[start])) {
    start++;
  }
  return buf.subarray(start);
}

function capUtf8BytesWithOffset(
  text: string,
  maxBytes: number,
  mode: "head" | "tail" = "tail",
  extraDroppedBytes = 0,
): CapUtf8Result {
  const cap = Math.max(0, Math.floor(maxBytes));
  const raw = Buffer.from(text, "utf8");
  const priorDropped = Math.max(0, Math.floor(extraDroppedBytes));
  if (raw.length <= cap && priorDropped === 0) {
    return { text, bytes: raw.length, truncated: false };
  }
  if (cap === 0) {
    return { text: "", bytes: 0, truncated: true };
  }

  // Reserve room for the truncation marker when it fits comfortably inside the budget.
  const estimateMarker = `[... truncated ${raw.length + priorDropped} bytes ...]`;
  const markerWithNewline = mode === "tail" ? `${estimateMarker}\n` : `\n${estimateMarker}`;
  const markerBytes = Buffer.byteLength(markerWithNewline, "utf8");

  if (cap <= markerBytes) {
    const sliced = mode === "tail" ? sliceUtf8Tail(raw, cap) : sliceUtf8Head(raw, cap);
    const out = sliced.toString("utf8");
    return { text: out, bytes: Buffer.byteLength(out, "utf8"), truncated: true };
  }

  const contentBudget = cap - markerBytes;
  const sliced =
    mode === "tail" ? sliceUtf8Tail(raw, contentBudget) : sliceUtf8Head(raw, contentBudget);
  const droppedBytes = priorDropped + (raw.length - sliced.length);
  const marker = `[... truncated ${droppedBytes} bytes ...]`;
  const combined =
    mode === "tail"
      ? `${marker}\n${sliced.toString("utf8")}`
      : `${sliced.toString("utf8")}\n${marker}`;

  const combinedBuf = Buffer.from(combined, "utf8");
  if (combinedBuf.length <= cap) {
    return { text: combined, bytes: combinedBuf.length, truncated: true };
  }

  // Defensive fallback if droppedBytes ever used more digits than raw.length (unreachable, but keeps cap strict).
  const fallback = mode === "tail" ? sliceUtf8Tail(raw, cap) : sliceUtf8Head(raw, cap);
  const out = fallback.toString("utf8");
  return { text: out, bytes: Buffer.byteLength(out, "utf8"), truncated: true };
}

/** Cap a string to at most `maxBytes` UTF-8 bytes without splitting multi-byte
 *  characters. Tail mode keeps the end of command/test output; head mode keeps
 *  the start of unified diffs. */
export function capUtf8Bytes(
  text: string,
  maxBytes: number,
  mode: "head" | "tail" = "tail",
): CapUtf8Result {
  return capUtf8BytesWithOffset(text, maxBytes, mode, 0);
}

/** Strip ANSI escape sequences, normalize line endings, drop non-printable
 *  control bytes, and redact secrets before trimming. */
export function sanitizeOutputText(text: string): string {
  const noAnsi = Bun.stripANSI(text);
  const normalized = noAnsi.replace(/\r\n?/g, "\n").replace(NON_PRINTABLE_CONTROL_RE, "");
  const redacted = redactSecrets(normalized);
  return redacted
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

function collectDiffHeaderFiles(
  diff: string,
  needle: string,
  pattern: RegExp,
  files: Set<string>,
  sanitizePath: boolean,
): void {
  let pos = 0;
  while (pos < diff.length) {
    const hit = diff.indexOf(needle, pos);
    if (hit === -1) break;
    const atLineStart = hit === 0 || diff.charCodeAt(hit - 1) === 0x0a;
    let lineEnd = diff.indexOf("\n", hit + needle.length);
    if (lineEnd === -1) lineEnd = diff.length;
    if (atLineStart) {
      let line = diff.slice(hit, lineEnd);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (sanitizePath) line = sanitizeOutputText(line);
      const match = pattern.exec(line);
      if (match?.[1]) {
        const cleaned = match[1].trim();
        if (cleaned) files.add(cleaned);
      }
    }
    pos = lineEnd + 1;
  }
}

const DIFF_GIT_HEADER_RE = /^diff --git a\/.+ b\/(.+)$/;
const DIFF_PLUS_HEADER_RE = /^\+\+\+ b\/(.+)$/;

/** Extract unique relative file paths from a unified git diff. */
export function extractAffectedFilesFromDiff(diff: string, sanitizePaths = false): string[] {
  if (!diff) return [];
  const files = new Set<string>();
  collectDiffHeaderFiles(diff, "diff --git a/", DIFF_GIT_HEADER_RE, files, sanitizePaths);
  collectDiffHeaderFiles(diff, "+++ b/", DIFF_PLUS_HEADER_RE, files, sanitizePaths);
  return [...files].filter(Boolean).sort();
}

function computeFailureSignatureFromClean(
  identity: string,
  exitCode: number,
  clean: string,
): string {
  const signalLines = clean
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !TRUNCATION_BANNER_RE.test(line))
    .slice(-SIGNATURE_SIGNAL_LINES)
    .join("\n");
  const normalizedSignal = signalLines
    .replace(ISO_TIMESTAMP_RE, "<ts>")
    .replace(DURATION_RE, "<dur>");
  return computeSignatureKey(identity, `exit=${exitCode}\n${normalizedSignal}`);
}

/** Derive a deterministic 12-hex-char failure signature via problem-signature.ts.
 *  Volatile timestamps and sub-second durations are normalized before hashing so
 *  repeated identical test/check failures collapse to the same signature. */
export function computeFailureSignature(input: {
  command: string;
  checkName?: string;
  exitCode: number;
  output: string;
}): string {
  const identity = sanitizeSample(input.checkName ?? input.command);
  const { window } = findTailWindow(
    input.output,
    DEFAULT_OUTPUT_BYTE_CAP + REDACT_MARGIN_BYTES,
    SIGNATURE_SIGNAL_LINES,
  );
  return computeFailureSignatureFromClean(identity, input.exitCode, sanitizeOutputText(window));
}

function normalizeAffectedFiles(
  explicit: readonly string[] | undefined,
  rawDiff: string,
  maxFiles: number,
  sanitizeDiffPaths: boolean,
): string[] {
  const raw =
    explicit && explicit.length > 0
      ? [...explicit]
      : extractAffectedFilesFromDiff(rawDiff, sanitizeDiffPaths);
  const deduped = [...new Set(raw.map((file) => file.trim()).filter(Boolean))].sort();
  return deduped.slice(0, Math.max(0, maxFiles));
}

function buildFailurePacketInternal(
  input: BuildFailurePacketInput,
  diffAlreadySanitized: boolean,
): FailurePacket {
  const outputByteCap = input.outputByteCap ?? DEFAULT_OUTPUT_BYTE_CAP;
  const diffByteCap = input.diffByteCap ?? DEFAULT_DIFF_BYTE_CAP;
  const maxAffectedFiles = input.maxAffectedFiles ?? DEFAULT_MAX_AFFECTED_FILES;
  const attempt = input.attempt ?? 1;
  const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

  const redactedCommand = sanitizeSample(input.command);
  const redactedCheckName = input.checkName ? sanitizeSample(input.checkName) : undefined;

  const rawCombinedOutput =
    input.output !== undefined
      ? input.output
      : [input.stdout ?? "", input.stderr ?? ""].filter((part) => part.length > 0).join("\n");

  // Take a line-aligned tail window with a generous redaction margin (plus at least
  // 20 non-empty lines for the signature) BEFORE sanitizing, then redact BEFORE
  // final byte-capping so no partial credential survives truncation.
  const outputWindow = findTailWindow(
    rawCombinedOutput,
    Math.max(0, Math.floor(outputByteCap)) + REDACT_MARGIN_BYTES,
    SIGNATURE_SIGNAL_LINES,
  );
  const sanitizedOutput = sanitizeOutputText(outputWindow.window);
  const cappedOutput = capUtf8BytesWithOffset(
    sanitizedOutput,
    outputByteCap,
    "tail",
    outputWindow.preDroppedBytes,
  );

  const rawDiff = input.diff ?? "";
  let cappedDiff: CapUtf8Result;
  if (!rawDiff) {
    cappedDiff = { text: "", bytes: 0, truncated: false };
  } else if (diffAlreadySanitized) {
    cappedDiff = capUtf8BytesWithOffset(rawDiff, diffByteCap, "head", 0);
  } else {
    const diffWindow = findHeadWindow(
      rawDiff,
      Math.max(0, Math.floor(diffByteCap)) + REDACT_MARGIN_BYTES,
    );
    const sanitizedDiff = sanitizeOutputText(diffWindow.window);
    cappedDiff = capUtf8BytesWithOffset(
      sanitizedDiff,
      diffByteCap,
      "head",
      diffWindow.preDroppedBytes,
    );
  }

  const affectedFiles = normalizeAffectedFiles(
    input.affectedFiles,
    rawDiff,
    maxAffectedFiles,
    !diffAlreadySanitized,
  );

  const signature = computeFailureSignatureFromClean(
    redactedCheckName ?? redactedCommand,
    input.exitCode,
    sanitizedOutput,
  );

  const packet: FailurePacket = {
    schemaVersion: 1,
    command: redactedCommand,
    ...(redactedCheckName ? { checkName: redactedCheckName } : {}),
    ...(input.source ? { source: input.source } : {}),
    exitCode: input.exitCode,
    output: cappedOutput.text,
    outputBytes: cappedOutput.bytes,
    outputTruncated: cappedOutput.truncated,
    affectedFiles,
    diffHunk: cappedDiff.text,
    diffBytes: cappedDiff.bytes,
    diffTruncated: cappedDiff.truncated,
    attempt,
    maxAttempts,
    signature,
    timestamp: input.timestamp ?? new Date().toISOString(),
  };

  return FailurePacketSchema.parse(packet);
}

/** Build a schema-validated, secret-redacted, byte-capped FailurePacket. */
export function buildFailurePacket(input: BuildFailurePacketInput): FailurePacket {
  return buildFailurePacketInternal(input, false);
}

async function runGit(
  cwd: string,
  args: readonly string[],
): Promise<{ ok: boolean; stdout: string }> {
  try {
    const proc = Bun.spawn(["git", ...args], {
      cwd,
      env: scrubProjectSubprocessEnv(),
      stdout: "pipe",
      stderr: "ignore",
    });
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return { ok: exitCode === 0, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

/** Collect affected files and a bounded, redacted diff hunk from a git working
 *  tree. Fails open (empty context) outside a git repo. */
export async function collectGitFailureContext(
  cwd: string,
  opts: { baseRef?: string; diffByteCap?: number; maxFiles?: number } = {},
): Promise<GitFailureContext> {
  const diffByteCap = opts.diffByteCap ?? DEFAULT_DIFF_BYTE_CAP;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_AFFECTED_FILES;

  const inside = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return { affectedFiles: [], diffHunk: "" };
  }

  const files = new Set<string>();
  const status = await runGit(cwd, ["status", "--porcelain"]);
  if (status.ok) {
    for (const line of status.stdout.split("\n")) {
      if (line.length < 4) continue;
      const entry = line.slice(3).trim();
      const arrow = entry.lastIndexOf(" -> ");
      const path = arrow >= 0 ? entry.slice(arrow + 4) : entry;
      if (path) files.add(path);
    }
  }

  let rawDiff = "";
  if (opts.baseRef) {
    const againstBase = await runGit(cwd, ["diff", "--no-color", opts.baseRef]);
    if (againstBase.ok) rawDiff = againstBase.stdout;
  } else {
    const hasHead = await runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    if (hasHead.ok) {
      const againstHead = await runGit(cwd, ["diff", "--no-color", "HEAD"]);
      if (againstHead.ok) rawDiff = againstHead.stdout;
    } else {
      const [unstaged, staged] = await Promise.all([
        runGit(cwd, ["diff", "--no-color"]),
        runGit(cwd, ["diff", "--no-color", "--cached"]),
      ]);
      rawDiff = [staged.stdout, unstaged.stdout].filter(Boolean).join("\n");
    }
  }

  for (const diffFile of extractAffectedFilesFromDiff(rawDiff, true)) {
    files.add(diffFile);
  }

  let diffHunk = "";
  if (rawDiff) {
    const diffWindow = findHeadWindow(
      rawDiff,
      Math.max(0, Math.floor(diffByteCap)) + REDACT_MARGIN_BYTES,
    );
    const sanitizedDiff = sanitizeOutputText(diffWindow.window);
    diffHunk = capUtf8BytesWithOffset(
      sanitizedDiff,
      diffByteCap,
      "head",
      diffWindow.preDroppedBytes,
    ).text;
  }

  return {
    affectedFiles: [...files].sort().slice(0, Math.max(0, maxFiles)),
    diffHunk,
  };
}

function validateLoopOptions(opts: LoopOptions = {}): {
  maxAttempts: number;
  samePremiseLimit: number;
} {
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const samePremiseLimit = opts.samePremiseLimit ?? DEFAULT_SAME_PREMISE_LIMIT;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`maxAttempts must be a positive integer (received ${maxAttempts})`);
  }
  if (!Number.isInteger(samePremiseLimit) || samePremiseLimit < 2) {
    throw new Error(`samePremiseLimit must be an integer >= 2 (received ${samePremiseLimit})`);
  }
  return { maxAttempts, samePremiseLimit };
}

/** Initialize an idle bounded verification loop state machine. */
export function createVerificationLoop(opts: LoopOptions = {}): VerificationLoopState {
  const { maxAttempts, samePremiseLimit } = validateLoopOptions(opts);
  return {
    status: "idle",
    maxAttempts,
    samePremiseLimit,
    packets: [],
  };
}

function summarizePacketOutput(output: string): string {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !TRUNCATION_BANNER_RE.test(line));
  const last = lines.slice(-2).join(" | ");
  return sanitizeSample(last).slice(0, 200);
}

/** Construct a structured human-gate escalation payload from the failed packets. */
export function buildEscalationPayload(input: {
  reason: EscalationReason;
  packets: readonly FailurePacket[];
  maxAttempts: number;
  repeatedSignatureCount: number;
}): EscalationPayload {
  const latest = input.packets.at(-1);
  if (!latest) {
    throw new Error("Cannot build an escalation payload without at least one failure packet");
  }

  const allFiles = [...new Set(input.packets.flatMap((packet) => packet.affectedFiles))].sort();

  const label = latest.checkName ?? latest.command;
  const summary =
    input.reason === "max_attempts_and_repeated_premise"
      ? `${label} failed ${latest.attempt}/${input.maxAttempts} attempts with the same failure premise (${latest.signature}, seen ${input.repeatedSignatureCount}x).`
      : input.reason === "repeated_premise"
        ? `${label} repeated failure premise ${latest.signature} (${input.repeatedSignatureCount}x) after approach change; stopping before further retries.`
        : `${label} exhausted the retry cap (${latest.attempt}/${input.maxAttempts} attempts).`;

  const recommendedAction =
    input.reason === "max_attempts_reached"
      ? "Review the failing output and bounded diff below, confirm whether requirements or test expectations changed, and guide the next fix."
      : "The same failure premise repeated across attempts. Inspect the underlying assumption, environment, or contract directly before retrying.";

  const history: EscalationHistoryEntry[] = input.packets.map((packet) => ({
    attempt: packet.attempt,
    exitCode: packet.exitCode,
    signature: packet.signature,
    command: packet.command,
    ...(packet.checkName ? { checkName: packet.checkName } : {}),
    outputExcerpt: summarizePacketOutput(packet.output),
  }));

  const payload: EscalationPayload = {
    schemaVersion: 1,
    reason: input.reason,
    summary,
    command: latest.command,
    ...(latest.checkName ? { checkName: latest.checkName } : {}),
    signature: latest.signature,
    attempts: latest.attempt,
    maxAttempts: input.maxAttempts,
    repeatedSignatureCount: input.repeatedSignatureCount,
    affectedFiles: allFiles,
    latestPacket: latest,
    history,
    recommendedAction,
  };

  return EscalationPayloadSchema.parse(payload);
}

/** Pure reducer for the bounded verification self-correction loop.
 *  Enforces both the attempt cap (default 2) and the 2-iteration same-premise
 *  rule: a second identical failure with remaining budget yields `change_approach`;
 *  exhausting the cap or repeating the premise again yields `escalate`. */
export function transitionVerificationLoop(
  state: VerificationLoopState,
  event: VerificationLoopEvent,
): VerificationLoopState {
  if (event.type === "pass") {
    return {
      status: "resolved",
      maxAttempts: state.maxAttempts,
      samePremiseLimit: state.samePremiseLimit,
      attempts: state.packets.length,
      packets: [...state.packets],
    };
  }

  // Once escalated to a human gate, never silently downgrade back to retrying.
  if (state.status === "escalate") {
    return state;
  }

  const nextAttempt = Math.max(event.packet.attempt, state.packets.length + 1);
  const normalizedPacket = FailurePacketSchema.parse({
    ...event.packet,
    attempt: nextAttempt,
    maxAttempts: state.maxAttempts,
  });

  const packets = [...state.packets, normalizedPacket];
  const repeatedSignatureCount = packets.filter(
    (packet) => packet.signature === normalizedPacket.signature,
  ).length;

  const hitAttemptCap = nextAttempt >= state.maxAttempts;
  const hitSamePremiseLimit = repeatedSignatureCount >= state.samePremiseLimit;
  const persistedPastApproachChange = repeatedSignatureCount > state.samePremiseLimit;

  if (hitAttemptCap || persistedPastApproachChange) {
    const reason: EscalationReason =
      hitAttemptCap && hitSamePremiseLimit
        ? "max_attempts_and_repeated_premise"
        : hitAttemptCap
          ? "max_attempts_reached"
          : "repeated_premise";

    const escalation = buildEscalationPayload({
      reason,
      packets,
      maxAttempts: state.maxAttempts,
      repeatedSignatureCount,
    });

    return {
      status: "escalate",
      maxAttempts: state.maxAttempts,
      samePremiseLimit: state.samePremiseLimit,
      attempt: nextAttempt,
      repeatedSignatureCount,
      signature: normalizedPacket.signature,
      latestPacket: normalizedPacket,
      packets,
      escalation,
    };
  }

  const remainingAttempts = state.maxAttempts - nextAttempt;

  if (hitSamePremiseLimit) {
    return {
      status: "change_approach",
      maxAttempts: state.maxAttempts,
      samePremiseLimit: state.samePremiseLimit,
      attempt: nextAttempt,
      remainingAttempts,
      repeatedSignatureCount,
      signature: normalizedPacket.signature,
      latestPacket: normalizedPacket,
      packets,
      reason: `Failure signature ${normalizedPacket.signature} repeated ${repeatedSignatureCount} times; stop retrying the same premise, test it directly, and change approach (${remainingAttempts} attempt(s) remaining).`,
    };
  }

  return {
    status: "continue",
    maxAttempts: state.maxAttempts,
    samePremiseLimit: state.samePremiseLimit,
    attempt: nextAttempt,
    remainingAttempts,
    latestPacket: normalizedPacket,
    packets,
    reason: `Attempt ${nextAttempt}/${state.maxAttempts} failed (signature ${normalizedPacket.signature}); apply a targeted fix and re-verify (${remainingAttempts} attempt(s) remaining).`,
  };
}

/** Replay a sequence of failure packets through the bounded verification loop. */
export function evaluateFailureHistory(
  packets: readonly FailurePacket[],
  opts: LoopOptions = {},
): VerificationLoopState {
  let state = createVerificationLoop(opts);
  for (const packet of packets) {
    state = transitionVerificationLoop(state, { type: "failure", packet });
  }
  return state;
}

/** Load persisted loop state from disk, returning an idle loop when the file
 *  does not yet exist. Applies option overrides only when initializing fresh. */
export async function loadLoopState(
  path: string,
  opts: LoopOptions = {},
): Promise<VerificationLoopState> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = VerificationLoopStateSchema.parse(JSON.parse(raw));
    if (opts.maxAttempts !== undefined && parsed.maxAttempts !== opts.maxAttempts) {
      const { maxAttempts, samePremiseLimit } = validateLoopOptions({
        maxAttempts: opts.maxAttempts,
        samePremiseLimit: opts.samePremiseLimit ?? parsed.samePremiseLimit,
      });
      if (parsed.status === "resolved") {
        return { ...parsed, maxAttempts, samePremiseLimit };
      }
      return evaluateFailureHistory(parsed.packets, { maxAttempts, samePremiseLimit });
    }
    return parsed;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return createVerificationLoop(opts);
    }
    throw err;
  }
}

/** Persist loop state as formatted JSON, creating parent directories if needed. */
export async function saveLoopState(path: string, state: VerificationLoopState): Promise<void> {
  const validated = VerificationLoopStateSchema.parse(state);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(validated, null, 2)}\n`, "utf8");
}

/** Format a concise human-readable summary of a single FailurePacket. */
export function formatFailurePacket(packet: FailurePacket): string {
  const label = packet.checkName ? `${packet.checkName} (${packet.command})` : packet.command;
  const lines = [
    `Failure packet [${packet.signature}] — attempt ${packet.attempt}/${packet.maxAttempts}`,
    `  Check: ${label}`,
    `  Exit code: ${packet.exitCode}`,
    `  Affected files: ${packet.affectedFiles.length > 0 ? packet.affectedFiles.join(", ") : "(none)"}`,
    `  Output: ${packet.outputBytes}B${packet.outputTruncated ? " (truncated)" : ""}`,
  ];
  if (packet.diffBytes > 0) {
    lines.push(`  Diff hunk: ${packet.diffBytes}B${packet.diffTruncated ? " (truncated)" : ""}`);
  }
  if (packet.output) {
    lines.push("", "Output:", packet.output);
  }
  return lines.join("\n");
}

/** Format a human-gate EscalationPayload as a clear Markdown handoff block. */
export function formatEscalationSummary(payload: EscalationPayload): string {
  const label = payload.checkName ? `${payload.checkName} (${payload.command})` : payload.command;
  const lines = [
    "## Escalation: Human Gate Required",
    "",
    `- **Reason:** ${payload.reason}`,
    `- **Summary:** ${payload.summary}`,
    `- **Check:** ${label}`,
    `- **Exit code:** ${payload.latestPacket.exitCode}`,
    `- **Failure signature:** \`${payload.signature}\` (seen ${payload.repeatedSignatureCount}x)`,
    `- **Attempts:** ${payload.attempts}/${payload.maxAttempts}`,
    `- **Affected files:** ${payload.affectedFiles.length > 0 ? payload.affectedFiles.join(", ") : "(none detected)"}`,
    `- **Recommended action:** ${payload.recommendedAction}`,
    "",
    "### Attempt History",
    ...payload.history.map(
      (entry) =>
        `- Attempt ${entry.attempt}: exit ${entry.exitCode}, sig \`${entry.signature}\`${entry.outputExcerpt ? ` — ${entry.outputExcerpt}` : ""}`,
    ),
  ];

  if (payload.latestPacket.output) {
    lines.push(
      "",
      `### Redacted Output (${payload.latestPacket.outputBytes}B${payload.latestPacket.outputTruncated ? ", truncated" : ""})`,
      "```text",
      payload.latestPacket.output,
      "```",
    );
  }

  if (payload.latestPacket.diffHunk) {
    lines.push(
      "",
      `### Bounded Diff (${payload.latestPacket.diffBytes}B${payload.latestPacket.diffTruncated ? ", truncated" : ""})`,
      "```diff",
      payload.latestPacket.diffHunk,
      "```",
    );
  }

  return lines.join("\n");
}

/** Execute a verification command and return a packaged FailurePacket on non-zero exit. */
export async function runCommandWithFailurePacket(
  opts: RunCommandPacketOptions,
): Promise<RunCommandPacketResult> {
  const cwd = opts.cwd ?? process.cwd();
  const argv = opts.argv ? [...opts.argv] : undefined;
  const shellCommand = opts.command;
  const commandLabel = shellCommand ?? (argv ? argv.join(" ") : "");
  const windowsShell = process.platform === "win32" && !argv?.length;
  let spawnArgs: string[];
  if (argv && argv.length > 0) {
    spawnArgs = argv;
  } else if (shellCommand) {
    // cmd /s removes the outer pair. Preserve all inner quotes verbatim.
    spawnArgs = windowsShell
      ? ["cmd", "/d", "/s", "/c", `"${shellCommand}"`]
      : ["sh", "-c", shellCommand];
  } else {
    throw new Error("runCommandWithFailurePacket requires either argv or command");
  }

  const proc = Bun.spawn(spawnArgs, {
    windowsVerbatimArguments: windowsShell,
    cwd,
    env: scrubProjectSubprocessEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (exitCode === 0) {
    return { ok: true, exitCode: 0, stdout, stderr };
  }

  const gitContext =
    opts.collectGit === false
      ? { affectedFiles: [], diffHunk: "" }
      : await collectGitFailureContext(cwd, {
          baseRef: opts.baseRef,
          diffByteCap: opts.diffByteCap,
        });

  const packet = buildFailurePacketInternal(
    {
      command: commandLabel,
      checkName: opts.checkName,
      source: opts.source ?? "command",
      exitCode,
      stdout,
      stderr,
      affectedFiles: gitContext.affectedFiles,
      diff: gitContext.diffHunk,
      attempt: opts.attempt,
      maxAttempts: opts.maxAttempts,
      outputByteCap: opts.outputByteCap,
      diffByteCap: opts.diffByteCap,
    },
    true,
  );

  return { ok: false, packet };
}
