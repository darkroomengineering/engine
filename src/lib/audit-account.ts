import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isPlainObject } from "./merge-keyed.ts";
import { isWindows, whichCommand } from "./platform.ts";
import {
  independentReviewEnv,
  settlesWithin,
  stopTimedOutProvider,
  stripSensitiveEnv,
} from "./process-tree.ts";

export type Family = "claude" | "codex" | "gemini";

export type ProviderAccountEvidence =
  | { status: "verified"; provider: Family; fingerprint: string; observedAt: number }
  | { status: "unauthenticated"; provider: Family }
  | { status: "not-installed"; provider: Family }
  | { status: "unverifiable"; provider: Family; limitation: string };

export type AuditAccountErrorCode =
  "not-installed" | "unauthenticated" | "unverifiable" | "account-changed" | "stale-evidence";

export const ACCOUNT_EVIDENCE_FRESHNESS_MS = 10_000;
export const ACCOUNT_EVIDENCE_MAX_FUTURE_SKEW_MS = 5_000;

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const MAX_PROBE_BYTES = 64 * 1024;
const FINGERPRINT_DOMAIN = "engine-audit-account-v1";

const PROVIDER_BIN: Readonly<Record<Family, string>> = {
  claude: "claude",
  codex: "codex",
  gemini: "agy",
};

function unverifiableLimitation(provider: Family): string {
  return `The installed ${PROVIDER_BIN[provider]} CLI cannot prove which account is signed in.`;
}

function safeErrorMessage(code: AuditAccountErrorCode, provider: Family): string {
  const bin = PROVIDER_BIN[provider];
  switch (code) {
    case "not-installed":
      return `The ${bin} CLI is not installed on PATH. Local --preview-public and --explain remain available.`;
    case "unauthenticated":
      return `The ${bin} CLI is installed, but no account is signed in. Sign in and retry, or use --preview-public and --explain locally.`;
    case "unverifiable":
      return `${unverifiableLimitation(provider)} Executable availability alone cannot verify account identity; local --preview-public and --explain remain available.`;
    case "account-changed":
      return `The active ${bin} account changed before launch. Stopping handoff before sending evidence.`;
    case "stale-evidence":
      return `Account identity evidence for ${bin} is stale or has an invalid timestamp. Stopping handoff before launch.`;
  }
}

export class AuditAccountError extends Error {
  readonly code: AuditAccountErrorCode;
  readonly provider: Family;

  constructor(code: AuditAccountErrorCode, provider: Family) {
    super(safeErrorMessage(code, provider));
    this.name = "AuditAccountError";
    this.code = code;
    this.provider = provider;
  }
}

function fingerprintIdentity(provider: Family, canonicalIdentity: string, key: Buffer): string {
  return createHmac("sha256", key)
    .update(`${FINGERPRINT_DOMAIN}\0${provider}\0${canonicalIdentity}`)
    .digest("hex");
}

function fingerprintsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function assertVerifiedAccountEvidence(
  provider: Family,
  evidence: ProviderAccountEvidence,
  now: number,
  expectedFingerprint?: string,
): string {
  if (evidence.provider !== provider) {
    throw new AuditAccountError("unverifiable", provider);
  }
  if (evidence.status === "not-installed") {
    throw new AuditAccountError("not-installed", provider);
  }
  if (evidence.status === "unauthenticated") {
    throw new AuditAccountError("unauthenticated", provider);
  }
  if (evidence.status === "unverifiable") {
    throw new AuditAccountError("unverifiable", provider);
  }
  if (!evidence.fingerprint.trim()) {
    throw new AuditAccountError("unverifiable", provider);
  }
  if (
    !Number.isFinite(evidence.observedAt) ||
    !Number.isFinite(now) ||
    now - evidence.observedAt > ACCOUNT_EVIDENCE_FRESHNESS_MS ||
    evidence.observedAt > now + ACCOUNT_EVIDENCE_MAX_FUTURE_SKEW_MS
  ) {
    throw new AuditAccountError("stale-evidence", provider);
  }
  if (
    expectedFingerprint !== undefined &&
    !fingerprintsEqual(evidence.fingerprint, expectedFingerprint)
  ) {
    throw new AuditAccountError("account-changed", provider);
  }
  return evidence.fingerprint;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractFields(
  source: Record<string, unknown>,
  keys: readonly string[],
  fallback?: Record<string, unknown>,
): Map<string, string> {
  const fields = new Map<string, string>();
  for (const key of keys) {
    const value = nonEmptyString(source[key]) ?? (fallback ? nonEmptyString(fallback[key]) : null);
    if (value !== null) fields.set(key, value);
  }
  return fields;
}

function canonicalizeFields(fields: Map<string, string>): string {
  const sorted = [...fields.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(sorted);
}

function verifiedEvidence(
  provider: Family,
  fields: Map<string, string>,
  key: Buffer,
  now: () => number,
): ProviderAccountEvidence {
  const canonical = canonicalizeFields(fields);
  const fingerprint = fingerprintIdentity(provider, canonical, key);
  return { status: "verified", provider, fingerprint, observedAt: now() };
}

function unverifiableEvidence(provider: Family): ProviderAccountEvidence {
  return { status: "unverifiable", provider, limitation: unverifiableLimitation(provider) };
}

function collectBoundedText(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  onLimit: () => void,
) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;
  let exceeded = false;
  const done = (async () => {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        totalBytes += chunk.value.byteLength;
        if (totalBytes > maxBytes) {
          exceeded = true;
          onLimit();
          reader.cancel().catch(() => {});
          break;
        }
        text += decoder.decode(chunk.value, { stream: true });
      }
      if (!exceeded) text += decoder.decode();
    } catch {
      // Stream cancelled on timeout or cap.
    }
  })();
  return {
    done,
    text: () => text,
    exceeded: () => exceeded,
    cancel: () => {
      reader.cancel().catch(() => {});
    },
  };
}

interface BoundedProbeResult {
  exit: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  exceeded: boolean;
  notInstalled: boolean;
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function runBoundedProbe(
  argv: string[],
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<BoundedProbeResult> {
  const startedAt = Date.now();
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(argv, {
      env: stripSensitiveEnv(env),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    return {
      exit: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      exceeded: false,
      notInstalled: isEnoent(error),
    };
  }
  let limitHit = false;
  let resolveLimit: (() => void) | undefined;
  const limitSignal = new Promise<void>((resolve) => {
    resolveLimit = resolve;
  });
  const onLimit = () => {
    if (limitHit) return;
    limitHit = true;
    resolveLimit?.();
  };
  const stdout = collectBoundedText(proc.stdout, MAX_PROBE_BYTES, onLimit);
  const stderr = collectBoundedText(proc.stderr, MAX_PROBE_BYTES, onLimit);
  const finished = Promise.all([proc.exited, stdout.done, stderr.done]);
  const settled = await settlesWithin(Promise.race([finished, limitSignal]), timeoutMs);
  if (!settled || limitHit) {
    const timedOut = !limitHit && proc.exitCode === null && proc.signalCode === null;
    await stopTimedOutProvider(proc, finished, startedAt);
    stdout.cancel();
    stderr.cancel();
    return {
      exit: proc.exitCode,
      stdout: stdout.text(),
      stderr: stderr.text(),
      timedOut,
      exceeded: limitHit,
      notInstalled: false,
    };
  }
  const [exit] = await finished;
  return {
    exit,
    stdout: stdout.text(),
    stderr: stderr.text(),
    timedOut: false,
    exceeded: false,
    notInstalled: false,
  };
}

const CLAUDE_USER_KEYS = ["accountId", "email", "userId"] as const;
const CLAUDE_CONTEXT_KEYS = ["orgId", "organizationId"] as const;

async function probeClaude(
  bin: string,
  key: Buffer,
  timeoutMs: number,
  now: () => number,
): Promise<ProviderAccountEvidence> {
  const result = await runBoundedProbe(
    [bin, "auth", "status", "--json"],
    independentReviewEnv(),
    timeoutMs,
  );
  if (result.notInstalled) return { status: "not-installed", provider: "claude" };
  if (result.timedOut || result.exceeded) return unverifiableEvidence("claude");
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout.trim());
  } catch {
    return unverifiableEvidence("claude");
  }
  if (!isPlainObject(parsed) || typeof parsed.loggedIn !== "boolean") {
    return unverifiableEvidence("claude");
  }
  if (!parsed.loggedIn) {
    return { status: "unauthenticated", provider: "claude" };
  }
  if (result.exit !== 0) {
    return unverifiableEvidence("claude");
  }
  const nested = isPlainObject(parsed.account) ? parsed.account : undefined;
  const fields = extractFields(parsed, CLAUDE_USER_KEYS, nested);
  if (fields.size === 0) return unverifiableEvidence("claude");
  for (const [contextKey, value] of extractFields(parsed, CLAUDE_CONTEXT_KEYS, nested)) {
    fields.set(contextKey, value);
  }
  return verifiedEvidence("claude", fields, key, now);
}

const CODEX_USER_KEYS = ["accountId", "email", "subject", "userId"] as const;
const CODEX_CONTEXT_KEYS = ["orgId", "organizationId", "planType", "type"] as const;

function parseCodexAccountResponse(
  message: Record<string, unknown>,
  key: Buffer,
  now: () => number,
): ProviderAccountEvidence {
  if (message.error !== undefined || !isPlainObject(message.result)) {
    return unverifiableEvidence("codex");
  }
  const { account } = message.result;
  if (account === null) {
    return { status: "unauthenticated", provider: "codex" };
  }
  if (!isPlainObject(account)) {
    return unverifiableEvidence("codex");
  }
  const fields = extractFields(account, CODEX_USER_KEYS);
  if (fields.size === 0) return unverifiableEvidence("codex");
  for (const [contextKey, value] of extractFields(account, CODEX_CONTEXT_KEYS)) {
    fields.set(contextKey, value);
  }
  return verifiedEvidence("codex", fields, key, now);
}

async function probeCodex(
  bin: string,
  key: Buffer,
  timeoutMs: number,
  now: () => number,
): Promise<ProviderAccountEvidence> {
  const startedAt = Date.now();
  let proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
  try {
    proc = Bun.spawn([bin, "app-server"], {
      env: independentReviewEnv(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
  } catch (error) {
    if (isEnoent(error)) return { status: "not-installed", provider: "codex" };
    return unverifiableEvidence("codex");
  }

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();

  async function writeMessage(payload: Record<string, unknown>): Promise<void> {
    void proc.stdin.write(`${JSON.stringify(payload)}\n`);
    await proc.stdin.flush();
  }

  async function exchange(): Promise<ProviderAccountEvidence> {
    try {
      await writeMessage({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: { clientInfo: { name: "engine-audit", version: "1.0.0" } },
      });

      let stage: "await-init" | "await-account" = "await-init";
      let totalBytes = 0;
      let buffer = "";

      const handleLine = async (rawLine: string): Promise<ProviderAccountEvidence | null> => {
        const line = rawLine.trim();
        if (!line) return null;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return unverifiableEvidence("codex");
        }
        if (!isPlainObject(parsed)) return unverifiableEvidence("codex");

        if (stage === "await-init") {
          if (parsed.id !== 0) return null;
          if (parsed.error !== undefined) return unverifiableEvidence("codex");
          stage = "await-account";
          await writeMessage({ jsonrpc: "2.0", method: "initialized" });
          await writeMessage({
            jsonrpc: "2.0",
            id: 1,
            method: "account/read",
            params: { refreshToken: false },
          });
          return null;
        }

        if (parsed.id !== 1) return null;
        return parseCodexAccountResponse(parsed, key, now);
      };

      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        totalBytes += chunk.value.byteLength;
        if (totalBytes > MAX_PROBE_BYTES) return unverifiableEvidence("codex");
        buffer += decoder.decode(chunk.value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          const outcome = await handleLine(line);
          if (outcome) return outcome;
          newline = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) {
        const outcome = await handleLine(buffer);
        if (outcome) return outcome;
      }
      return unverifiableEvidence("codex");
    } catch {
      return unverifiableEvidence("codex");
    }
  }

  const pending = exchange();
  try {
    if (await settlesWithin(pending, timeoutMs)) {
      return await pending;
    }
    return unverifiableEvidence("codex");
  } finally {
    try {
      void proc.stdin.end();
    } catch {
      // Stdin may already be closed.
    }
    reader.cancel().catch(() => {});
    await stopTimedOutProvider(proc, proc.exited, startedAt);
  }
}

const GEMINI_USER_KEYS = ["accountId", "email", "userId"] as const;
const GEMINI_CONTEXT_KEYS = ["orgId", "organizationId", "projectId"] as const;

const GEMINI_SIGNED_OUT_STATUSES = new Set([
  "logged_out",
  "not_logged_in",
  "signed_out",
  "not_signed_in",
  "not_authenticated",
  "unauthenticated",
]);

const GEMINI_SIGNED_IN_STATUSES = new Set(["logged_in", "signed_in", "authenticated"]);

const GEMINI_SIGNED_OUT_RE =
  /\b(?:not logged in|logged out|not signed in|signed out|not authenticated|unauthenticated)\b/i;

const GEMINI_SIGNED_IN_RE = /\b(?:logged[ -]?in|signed[ -]?in|authenticated)\b/i;
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const GEMINI_KV_USER_KEY_MAP: Readonly<Record<string, string>> = {
  email: "email",
  accountid: "accountId",
  userid: "userId",
};

const GEMINI_KV_CONTEXT_KEY_MAP: Readonly<Record<string, string>> = {
  orgid: "orgId",
  organizationid: "organizationId",
  projectid: "projectId",
};

function normalizeStatusValue(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

function parseGeminiJson(
  exit: number | null,
  parsed: Record<string, unknown>,
  key: Buffer,
  now: () => number,
): ProviderAccountEvidence {
  const status = typeof parsed.status === "string" ? normalizeStatusValue(parsed.status) : null;
  if (
    parsed.loggedIn === false ||
    parsed.authenticated === false ||
    (status !== null && GEMINI_SIGNED_OUT_STATUSES.has(status))
  ) {
    return { status: "unauthenticated", provider: "gemini" };
  }
  if (exit !== 0) return unverifiableEvidence("gemini");
  const signedIn =
    parsed.loggedIn === true ||
    parsed.authenticated === true ||
    (status !== null && GEMINI_SIGNED_IN_STATUSES.has(status));
  if (!signedIn) return unverifiableEvidence("gemini");
  const nested = isPlainObject(parsed.account) ? parsed.account : undefined;
  const fields = extractFields(parsed, GEMINI_USER_KEYS, nested);
  if (fields.size === 0) return unverifiableEvidence("gemini");
  for (const [contextKey, value] of extractFields(parsed, GEMINI_CONTEXT_KEYS, nested)) {
    fields.set(contextKey, value);
  }
  return verifiedEvidence("gemini", fields, key, now);
}

function parseGeminiKeyValue(
  exit: number | null,
  stdout: string,
  stderr: string,
  key: Buffer,
  now: () => number,
): ProviderAccountEvidence {
  const combined = `${stdout}\n${stderr}`;
  let sawSignedOut = GEMINI_SIGNED_OUT_RE.test(combined);
  let sawSignedIn = false;
  const userFields = new Map<string, string>();
  const contextFields = new Map<string, string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (GEMINI_SIGNED_OUT_RE.test(line)) {
      sawSignedOut = true;
    } else if (GEMINI_SIGNED_IN_RE.test(line)) {
      sawSignedIn = true;
    }
    const kv = line.match(/^([A-Za-z][A-Za-z0-9 _-]{0,40})\s*[:=]\s*(.+)$/);
    if (!kv) continue;
    const rawKey = kv[1]?.trim() ?? "";
    const rawValue = kv[2]?.trim() ?? "";
    const compactKey = rawKey.toLowerCase().replace(/[\s_-]+/g, "");
    const lowerValue = rawValue.toLowerCase();
    if (compactKey === "loggedin" || compactKey === "authenticated") {
      if (lowerValue === "false") sawSignedOut = true;
      else if (lowerValue === "true") sawSignedIn = true;
      continue;
    }
    if (compactKey === "status") {
      const normalizedStatus = normalizeStatusValue(rawValue);
      if (GEMINI_SIGNED_OUT_STATUSES.has(normalizedStatus)) sawSignedOut = true;
      else if (GEMINI_SIGNED_IN_STATUSES.has(normalizedStatus)) sawSignedIn = true;
      continue;
    }
    if (compactKey === "loggedinas" || compactKey === "signedinas") {
      if (SIMPLE_EMAIL_RE.test(rawValue) && !userFields.has("email")) {
        userFields.set("email", rawValue);
      }
      continue;
    }
    const userKey = GEMINI_KV_USER_KEY_MAP[compactKey];
    if (userKey && rawValue.length > 0 && !userFields.has(userKey)) {
      userFields.set(userKey, rawValue);
      continue;
    }
    const contextKey = GEMINI_KV_CONTEXT_KEY_MAP[compactKey];
    if (contextKey && rawValue.length > 0 && !contextFields.has(contextKey)) {
      contextFields.set(contextKey, rawValue);
    }
  }

  if (sawSignedOut) return { status: "unauthenticated", provider: "gemini" };
  if (exit !== 0 || !sawSignedIn || userFields.size === 0) {
    return unverifiableEvidence("gemini");
  }
  for (const [contextKey, value] of contextFields) {
    userFields.set(contextKey, value);
  }
  return verifiedEvidence("gemini", userFields, key, now);
}

async function probeGemini(
  bin: string,
  key: Buffer,
  timeoutMs: number,
  now: () => number,
): Promise<ProviderAccountEvidence> {
  const env: Record<string, string | undefined> = {
    ...independentReviewEnv(),
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    BROWSER: isWindows() ? "cmd /c exit 1" : "false",
  };
  const result = await runBoundedProbe([bin, "login", "--status"], env, timeoutMs);
  if (result.notInstalled) return { status: "not-installed", provider: "gemini" };
  if (result.timedOut || result.exceeded) return unverifiableEvidence("gemini");

  const trimmed = result.stdout.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainObject(parsed)) {
        return parseGeminiJson(result.exit, parsed, key, now);
      }
    } catch {
      return unverifiableEvidence("gemini");
    }
  }
  return parseGeminiKeyValue(result.exit, result.stdout, result.stderr, key, now);
}

export interface ProbeProviderAccountOptions {
  key?: Buffer;
  timeoutMs?: number;
  now?: () => number;
}

export async function probeProviderAccount(
  provider: Family,
  options: ProbeProviderAccountOptions = {},
): Promise<ProviderAccountEvidence> {
  const bin = whichCommand(PROVIDER_BIN[provider]);
  if (!bin) return { status: "not-installed", provider };
  const key = options.key ?? randomBytes(32);
  const timeoutMs =
    options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  switch (provider) {
    case "claude":
      return probeClaude(bin, key, timeoutMs, now);
    case "codex":
      return probeCodex(bin, key, timeoutMs, now);
    case "gemini":
      return probeGemini(bin, key, timeoutMs, now);
  }
}
