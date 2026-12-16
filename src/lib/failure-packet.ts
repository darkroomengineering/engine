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
import { redactSecrets } from "./redact.ts";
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
  | { ok: true; exitCode: 0; stdout: string; stderr: string }
  | { ok: false; packet: FailurePacket };

// Keep LF and HT for readable logs/diffs; strip NUL and other C0/DEL control bytes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally stripping control bytes from untrusted subprocess output
const NON_PRINTABLE_CONTROL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/gi;
const DURATION_RE = /\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi;
const TRUNCATION_BANNER_RE = /^\[\.\.\. truncated \d+ bytes \.\.\.\]$/;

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

/** Cap a string to at most `maxBytes` UTF-8 bytes without splitting multi-byte
 *  characters. Tail mode keeps the end of command/test output; head mode keeps
 *  the start of unified diffs. */
export function capUtf8Bytes(
  text: string,
  maxBytes: number,
  mode: "head" | "tail" = "tail",
): CapUtf8Result {
  const cap = Math.max(0, Math.floor(maxBytes));
  const raw = Buffer.from(text, "utf8");
  if (raw.length <= cap) {
    return { text, bytes: raw.length, truncated: false };
  }
  if (cap === 0) {
    return { text: "", bytes: 0, truncated: true };
  }

  // Reserve room for the truncation marker when it fits comfortably inside the budget.
  const estimateMarker = `[... truncated ${raw.length} bytes ...]`;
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
  const droppedBytes = raw.length - sliced.length;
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

/** Extract unique relative file paths from a unified git diff. */
export function extractAffectedFilesFromDiff(diff: string): string[] {
  const files = new Set<string>();
  for (const line of diff.split("\n")) {
    const header = /^diff --git a\/.+ b\/(.+)$/.exec(line);
    if (header?.[1]) {
      files.add(header[1].trim());
      continue;
    }
    const plus = /^\+\+\+ b\/(.+)$/.exec(line);
    if (plus?.[1]) {
      files.add(plus[1].trim());
    }
  }
  return [...files].filter(Boolean).sort();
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
  const clean = sanitizeOutputText(input.output);
  const signalLines = clean
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !TRUNCATION_BANNER_RE.test(line))
    .slice(-20)
    .join("\n");
  const normalizedSignal = signalLines
    .replace(ISO_TIMESTAMP_RE, "<ts>")
    .replace(DURATION_RE, "<dur>");
  return computeSignatureKey(identity, `exit=${input.exitCode}\n${normalizedSignal}`);
}

function normalizeAffectedFiles(
  explicit: readonly string[] | undefined,
  diff: string,
  maxFiles: number,
): string[] {
  const raw = explicit && explicit.length > 0 ? [...explicit] : extractAffectedFilesFromDiff(diff);
  const deduped = [...new Set(raw.map((file) => file.trim()).filter(Boolean))].sort();
  return deduped.slice(0, Math.max(0, maxFiles));
}

/** Build a schema-validated, secret-redacted, byte-capped FailurePacket. */
export function buildFailurePacket(input: BuildFailurePacketInput): FailurePacket {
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

  // Always redact secrets BEFORE byte-capping so no partial credential survives truncation.
  const sanitizedOutput = sanitizeOutputText(rawCombinedOutput);
  const cappedOutput = capUtf8Bytes(sanitizedOutput, outputByteCap, "tail");

  const sanitizedDiff = input.diff ? sanitizeOutputText(input.diff) : "";
  const cappedDiff = capUtf8Bytes(sanitizedDiff, diffByteCap, "head");

  const affectedFiles = normalizeAffectedFiles(
    input.affectedFiles,
    sanitizedDiff,
    maxAffectedFiles,
  );

  const signature = computeFailureSignature({
    command: redactedCommand,
    checkName: redactedCheckName,
    exitCode: input.exitCode,
    output: sanitizedOutput,
  });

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

  for (const diffFile of extractAffectedFilesFromDiff(rawDiff)) {
    files.add(diffFile);
  }

  const sanitizedDiff = rawDiff ? sanitizeOutputText(rawDiff) : "";
  const cappedDiff = capUtf8Bytes(sanitizedDiff, diffByteCap, "head");

  return {
    affectedFiles: [...files].sort().slice(0, Math.max(0, maxFiles)),
    diffHunk: cappedDiff.text,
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

  const packet = buildFailurePacket({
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
  });

  return { ok: false, packet };
}
