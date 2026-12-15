import { SQL } from "bun";
import { isPlainObject } from "./merge-keyed.ts";

export const DARKROOM_PG_CONN_STRING_ENV = "DARKROOM_PG_CONN_STRING";

export type LedgerProfile = "approved-cloud" | "restricted" | "local-only" | "ai-disabled";
export type ApprovableLedgerProfile = Exclude<LedgerProfile, "ai-disabled">;
export type EngineProfile = "approved-cloud" | "restricted" | "local-only" | "disabled";
export type EffectiveStatus = "approved" | "denied";
export type RecordStatus = "approved" | "revoked" | "missing" | "unavailable";

export type LedgerDeniedReason =
  | "invalid_project_id"
  | "database_unavailable"
  | "replica_read_rejected"
  | "no_approval_record"
  | "revoked"
  | "corrupt_record"
  | "not_yet_effective"
  | "expired";

export type LedgerApprovalErrorCode =
  | LedgerDeniedReason
  | "project_mismatch"
  | "invalid_expected_revision"
  | "revision_mismatch"
  | "profile_mismatch"
  | "private_dispatch_disabled"
  | "destination_not_allowed"
  | "seat_not_allowed";

export interface LedgerPolicyRow {
  in_recovery: unknown;
  db_now: unknown;
  project_id?: unknown;
  revision?: unknown;
  status?: unknown;
  profile?: unknown;
  allowed_destinations?: unknown;
  allowed_seats?: unknown;
  permitted_scope?: unknown;
  consent_reference?: unknown;
  approved_by_actor_id?: unknown;
  approved_by_linear_user_id?: unknown;
  revoked_by_actor_id?: unknown;
  revoked_by_linear_user_id?: unknown;
  revocation_reason?: unknown;
  effective_at?: unknown;
  expires_at?: unknown;
  revoked_at?: unknown;
  created_at?: unknown;
}

export interface LedgerPolicySnapshot {
  projectId: string;
  revision: number;
  effectiveStatus: EffectiveStatus;
  recordStatus: RecordStatus;
  profile: LedgerProfile;
  engineProfile: EngineProfile;
  evaluatedAt: string;
  evaluatedAtMs: number;
  allowedDestinations: readonly string[];
  allowedSeats: readonly string[];
  permittedScope: Readonly<Record<string, unknown>>;
  consentReference: string | null;
  approvedByActorId: string | null;
  approvedByLinearUserId: string | null;
  revokedByActorId: string | null;
  revokedByLinearUserId: string | null;
  revocationReason: string | null;
  effectiveAt: string | null;
  effectiveAtMs: number | null;
  expiresAt: string | null;
  expiresAtMs: number | null;
  revokedAt: string | null;
  createdAt: string | null;
  deniedReason: LedgerDeniedReason | null;
  dispatchEnabled: boolean;
}

export type LedgerRowQuery = (projectId: string) => Promise<LedgerPolicyRow | null>;

export interface ReadProcessingApprovalOptions {
  env?: Record<string, string | undefined>;
  queryRow?: LedgerRowQuery;
  now?: () => number;
  queryTimeoutMs?: number;
}

export interface EvaluateLedgerRowOptions {
  fallbackNowMs?: number;
}

export interface RouteTargetRequirement {
  family: string;
  harness?: string;
  model?: string;
  seat?: string;
}

export interface LedgerApprovalRequirements {
  projectId: string;
  expectedRevision: number | string;
  requiredProfile?: ApprovableLedgerProfile;
  allowPrivateDispatch?: boolean;
  requiredDestinations?: readonly string[];
  requiredSeats?: readonly string[];
  routeTargets?: readonly RouteTargetRequirement[];
}

const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const POSITIVE_INT_STRING_RE = /^[1-9][0-9]*$/;
const ISO_TIMESTAMP_WITH_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|z|([+-])(\d{2})(?::?(\d{2}))?)$/;

const APPROVABLE_PROFILES = new Set<string>(["approved-cloud", "restricted", "local-only"]);

const MAX_CONSENT_REFERENCE_LEN = 512;
const MAX_REASON_LEN = 512;
const MAX_LIST_ITEMS = 64;
const MAX_ITEM_LEN = 128;
const MAX_SCOPE_KEYS = 32;
const MAX_SCOPE_KEY_LEN = 64;
const MAX_SCOPE_JSON_BYTES = 8192;
const MAX_SCOPE_DEPTH = 32;

const PG_CONNECTION_TIMEOUT_SEC = 5;
const PG_IDLE_TIMEOUT_SEC = 1;
const PG_MAX_LIFETIME_SEC = 10;
const PG_QUERY_TIMEOUT_MS = 5_000;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const STRICT_TLS_SSLMODES = new Set(["require", "verify-ca", "verify-full"]);
const INSECURE_SSLMODES = new Set(["disable", "allow", "prefer"]);

function safeErrorMessage(code: LedgerApprovalErrorCode): string {
  switch (code) {
    case "invalid_project_id":
      return "A canonical lowercase Linear project UUID is required for ledger verification.";
    case "database_unavailable":
      return "Authoritative approval ledger is unavailable. Stopping before provider dispatch.";
    case "replica_read_rejected":
      return "Approval ledger read hit a recovery replica; primary PostgreSQL is required.";
    case "no_approval_record":
      return "No processing approval record exists for this project.";
    case "revoked":
      return "Project processing approval has been revoked.";
    case "corrupt_record":
      return "Project processing approval record failed integrity validation.";
    case "not_yet_effective":
      return "Project processing approval is not yet effective.";
    case "expired":
      return "Project processing approval has expired.";
    case "project_mismatch":
      return "Approval snapshot project does not match the requested project.";
    case "invalid_expected_revision":
      return "Expected approval revision must be a positive integer.";
    case "revision_mismatch":
      return "Approval revision does not match the expected revision.";
    case "profile_mismatch":
      return "Approval profile does not satisfy the required audit profile.";
    case "private_dispatch_disabled":
      return "Private client AI dispatch is disabled for this approval profile.";
    case "destination_not_allowed":
      return "Requested destination is not permitted by the active approval.";
    case "seat_not_allowed":
      return "Requested seat is not permitted by the active approval.";
  }
}

export class ProcessingApprovalError extends Error {
  readonly code: LedgerApprovalErrorCode;

  constructor(code: LedgerApprovalErrorCode) {
    super(safeErrorMessage(code));
    this.name = "ProcessingApprovalError";
    this.code = code;
  }
}

export function isCanonicalProjectId(value: unknown): value is string {
  return typeof value === "string" && CANONICAL_UUID_RE.test(value);
}

export function normalizeLedgerProfile(profile: LedgerProfile): EngineProfile {
  return profile === "ai-disabled" ? "disabled" : profile;
}

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function validateSingleLineText(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string" || hasControlChars(value)) return null;
  const cleaned = value.trim();
  if (!cleaned || cleaned.length > maxLen) return null;
  return cleaned;
}

function optionalSanitizedText(value: unknown, maxLen: number): string | null {
  return validateSingleLineText(value, maxLen);
}

export function findLedgerConnStringEnv(env: Record<string, string | undefined>): {
  present: boolean;
  value: string | undefined;
} {
  let present = false;
  let value: string | undefined;
  let conflicted = false;
  for (const [key, entry] of Object.entries(env)) {
    if (key.toUpperCase() !== DARKROOM_PG_CONN_STRING_ENV) continue;
    if (entry === undefined) continue;
    if (present && value !== entry) {
      conflicted = true;
    }
    present = true;
    if (value === undefined || key === DARKROOM_PG_CONN_STRING_ENV) {
      value = entry;
    }
  }
  return { present, value: conflicted ? undefined : value };
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, "").toLowerCase();
  return LOOPBACK_HOSTS.has(normalized);
}

export function validatePostgresDsnForLedger(
  dsn: string,
): { ok: true; passTlsOption: boolean } | { ok: false } {
  let parsed: URL;
  try {
    parsed = new URL(dsn);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    return { ok: false };
  }

  const hostParams: string[] = [];
  const sslmodes: string[] = [];
  for (const [key, value] of parsed.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey === "sslmode") sslmodes.push(value.trim().toLowerCase());
    if (lowerKey === "host") hostParams.push(value.trim());
  }

  const authorityHost = parsed.hostname;
  let allLoopback = true;
  if (authorityHost) {
    if (authorityHost.includes(",") || !isLoopbackHost(authorityHost)) {
      allLoopback = false;
    }
  } else if (hostParams.length === 0) {
    return { ok: false };
  }
  for (const rawHost of hostParams) {
    if (!rawHost) {
      allLoopback = false;
      continue;
    }
    for (const part of rawHost.split(",")) {
      const candidate = part.trim();
      if (!candidate.startsWith("/") && !isLoopbackHost(candidate)) {
        allLoopback = false;
      }
    }
  }

  if (sslmodes.length > 1) {
    return { ok: false };
  }

  if (allLoopback) {
    if (sslmodes.length === 1) {
      const mode = sslmodes[0] ?? "";
      if (!STRICT_TLS_SSLMODES.has(mode) && !INSECURE_SSLMODES.has(mode)) {
        return { ok: false };
      }
    }
    return { ok: true, passTlsOption: false };
  }

  if (sslmodes.length === 0) {
    return { ok: true, passTlsOption: true };
  }
  const mode = sslmodes[0] ?? "";
  if (INSECURE_SSLMODES.has(mode) || !STRICT_TLS_SSLMODES.has(mode)) {
    return { ok: false };
  }
  return { ok: true, passTlsOption: false };
}

function parseStoredTimestamp(value: unknown): { iso: string; ms: number } | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) return null;
    return { iso: value.toISOString(), ms };
  }
  if (typeof value !== "string") return null;
  const match = ISO_TIMESTAMP_WITH_TZ_RE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ?? "";
  const tzToken = match[8];
  const tzSign = match[9];
  const tzHour = match[10] ? Number(match[10]) : 0;
  const tzMinute = match[11] ? Number(match[11]) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    tzHour > 23 ||
    tzMinute > 59
  ) {
    return null;
  }

  // Verify calendar date did not roll over (for example, Feb 30 -> Mar 2).
  const checkUtc = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    checkUtc.getUTCFullYear() !== year ||
    checkUtc.getUTCMonth() !== month - 1 ||
    checkUtc.getUTCDate() !== day
  ) {
    return null;
  }

  const subMs = fraction ? Math.floor(Number(fraction.slice(0, 3).padEnd(3, "0"))) : 0;
  let offsetMinutes = 0;
  if (tzToken && tzToken !== "Z" && tzToken !== "z") {
    const total = tzHour * 60 + tzMinute;
    offsetMinutes = tzSign === "-" ? -total : total;
  }
  const ms = Date.UTC(year, month - 1, day, hour, minute, second, subMs) - offsetMinutes * 60_000;
  if (!Number.isFinite(ms)) return null;
  return { iso: new Date(ms).toISOString(), ms };
}

function validateApprovableProfile(value: unknown): ApprovableLedgerProfile | null {
  if (typeof value !== "string" || !APPROVABLE_PROFILES.has(value)) return null;
  return value as ApprovableLedgerProfile;
}

function validateTokenList(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.length > MAX_LIST_ITEMS) return null;
  const cleaned = new Set<string>();
  for (const item of value) {
    const token = validateSingleLineText(item, MAX_ITEM_LEN);
    if (token === null) return null;
    cleaned.add(token);
  }
  return Object.freeze([...cleaned].sort());
}

function isStrictJsonValue(value: unknown, seen: Set<object>, depth: number): boolean {
  if (depth > MAX_SCOPE_DEPTH) return false;
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        if (!(index in value)) return false;
        if (!isStrictJsonValue(value[index], seen, depth + 1)) return false;
      }
      return true;
    }
    if (!isPlainObject(value)) return false;
    for (const child of Object.values(value)) {
      if (!isStrictJsonValue(child, seen, depth + 1)) return false;
    }
    return true;
  } finally {
    seen.delete(value);
  }
}

function validatePermittedScope(value: unknown): Readonly<Record<string, unknown>> | null {
  if (!isPlainObject(value)) return null;
  const entries = Object.entries(value);
  if (entries.length > MAX_SCOPE_KEYS) return null;

  const normalized = new Map<string, unknown>();
  const seen = new Set<object>([value]);
  for (const [rawKey, rawValue] of entries) {
    const key = validateSingleLineText(rawKey, MAX_SCOPE_KEY_LEN);
    if (key === null || normalized.has(key)) return null;
    if (!isStrictJsonValue(rawValue, seen, 1)) return null;
    normalized.set(key, rawValue);
  }

  const ordered: Record<string, unknown> = {};
  for (const key of [...normalized.keys()].sort()) {
    Object.defineProperty(ordered, key, {
      value: normalized.get(key),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  let encoded: string;
  try {
    encoded = JSON.stringify(ordered);
  } catch {
    return null;
  }
  if (Buffer.byteLength(encoded, "utf8") > MAX_SCOPE_JSON_BYTES) return null;

  const parsed: unknown = JSON.parse(encoded);
  if (!isPlainObject(parsed)) return null;
  return Object.freeze(parsed);
}

function normalizeFallbackNowMs(fallbackNowMs?: number): number {
  const candidate = fallbackNowMs ?? Date.now();
  return Number.isFinite(candidate) ? Math.trunc(candidate) : Date.now();
}

interface DeniedSnapshotExtras {
  recordStatus?: RecordStatus;
  revision?: number;
  consentReference?: string | null;
  approvedByActorId?: string | null;
  approvedByLinearUserId?: string | null;
  revokedByActorId?: string | null;
  revokedByLinearUserId?: string | null;
  revocationReason?: string | null;
  effectiveAt?: { iso: string; ms: number } | null;
  expiresAt?: { iso: string; ms: number } | null;
  revokedAt?: { iso: string; ms: number } | null;
  createdAt?: { iso: string; ms: number } | null;
}

function deniedSnapshot(
  projectId: string,
  evaluatedAt: { iso: string; ms: number },
  deniedReason: LedgerDeniedReason,
  extras: DeniedSnapshotExtras = {},
): LedgerPolicySnapshot {
  return Object.freeze({
    projectId,
    revision: extras.revision ?? 0,
    effectiveStatus: "denied",
    recordStatus: extras.recordStatus ?? "unavailable",
    profile: "ai-disabled",
    engineProfile: normalizeLedgerProfile("ai-disabled"),
    evaluatedAt: evaluatedAt.iso,
    evaluatedAtMs: evaluatedAt.ms,
    allowedDestinations: Object.freeze([]),
    allowedSeats: Object.freeze([]),
    permittedScope: Object.freeze({}),
    consentReference: extras.consentReference ?? null,
    approvedByActorId: extras.approvedByActorId ?? null,
    approvedByLinearUserId: extras.approvedByLinearUserId ?? null,
    revokedByActorId: extras.revokedByActorId ?? null,
    revokedByLinearUserId: extras.revokedByLinearUserId ?? null,
    revocationReason: extras.revocationReason ?? null,
    effectiveAt: extras.effectiveAt?.iso ?? null,
    effectiveAtMs: extras.effectiveAt?.ms ?? null,
    expiresAt: extras.expiresAt?.iso ?? null,
    expiresAtMs: extras.expiresAt?.ms ?? null,
    revokedAt: extras.revokedAt?.iso ?? null,
    createdAt: extras.createdAt?.iso ?? null,
    deniedReason,
    dispatchEnabled: false,
  });
}

function fallbackTimestamp(fallbackNowMs?: number): { iso: string; ms: number } {
  const ms = normalizeFallbackNowMs(fallbackNowMs);
  return { iso: new Date(ms).toISOString(), ms };
}

export function evaluateLedgerPolicyRow(
  projectId: string,
  row: LedgerPolicyRow | null | undefined,
  options: EvaluateLedgerRowOptions = {},
): LedgerPolicySnapshot {
  const fallbackAt = fallbackTimestamp(options.fallbackNowMs);

  if (!isCanonicalProjectId(projectId)) {
    return deniedSnapshot(
      typeof projectId === "string" ? projectId : "",
      fallbackAt,
      "invalid_project_id",
      {
        recordStatus: "unavailable",
        revision: 0,
      },
    );
  }

  if (row === null || row === undefined) {
    return deniedSnapshot(projectId, fallbackAt, "database_unavailable", {
      recordStatus: "unavailable",
      revision: 0,
    });
  }

  if (!isPlainObject(row)) {
    return deniedSnapshot(projectId, fallbackAt, "corrupt_record", {
      recordStatus: "unavailable",
      revision: 0,
    });
  }

  const dbNow = parseStoredTimestamp(row.db_now);
  if (dbNow === null) {
    return deniedSnapshot(projectId, fallbackAt, "corrupt_record", {
      recordStatus: "unavailable",
      revision: 0,
    });
  }

  if (row.in_recovery !== false) {
    return deniedSnapshot(projectId, dbNow, "replica_read_rejected", {
      recordStatus: "unavailable",
      revision: 0,
    });
  }

  if (row.revision === null || row.revision === undefined) {
    if (row.project_id != null || row.status != null || row.profile != null) {
      return deniedSnapshot(projectId, dbNow, "corrupt_record", {
        recordStatus: "unavailable",
        revision: 0,
      });
    }
    return deniedSnapshot(projectId, dbNow, "no_approval_record", {
      recordStatus: "missing",
      revision: 0,
    });
  }

  const revision = row.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
    return deniedSnapshot(projectId, dbNow, "corrupt_record", {
      recordStatus: "unavailable",
      revision: 0,
    });
  }

  if (row.project_id !== undefined && row.project_id !== projectId) {
    return deniedSnapshot(projectId, dbNow, "corrupt_record", {
      recordStatus: "unavailable",
      revision,
    });
  }

  const status = row.status;
  const createdAt = parseStoredTimestamp(row.created_at);
  const effectiveAt = parseStoredTimestamp(row.effective_at);
  const expiresAt = parseStoredTimestamp(row.expires_at);
  const revokedAt = parseStoredTimestamp(row.revoked_at);
  const approvedByActorId = optionalSanitizedText(
    row.approved_by_actor_id,
    MAX_CONSENT_REFERENCE_LEN,
  );
  const approvedByLinearUserId = optionalSanitizedText(
    row.approved_by_linear_user_id,
    MAX_REASON_LEN,
  );
  const revokedByActorId = optionalSanitizedText(row.revoked_by_actor_id, MAX_REASON_LEN);
  const revokedByLinearUserId = optionalSanitizedText(
    row.revoked_by_linear_user_id,
    MAX_REASON_LEN,
  );
  const revocationReason = optionalSanitizedText(row.revocation_reason, MAX_REASON_LEN);

  if (status === "revoked") {
    return deniedSnapshot(projectId, dbNow, "revoked", {
      recordStatus: "revoked",
      revision,
      revokedByActorId,
      revokedByLinearUserId,
      revocationReason,
      revokedAt,
      createdAt,
    });
  }

  if (status !== "approved") {
    return deniedSnapshot(projectId, dbNow, "corrupt_record", {
      recordStatus: "unavailable",
      revision,
      createdAt,
    });
  }

  const validProfile = validateApprovableProfile(row.profile);
  const validConsent = validateSingleLineText(row.consent_reference, MAX_CONSENT_REFERENCE_LEN);
  const validDestinations = validateTokenList(row.allowed_destinations);
  const validSeats = validateTokenList(row.allowed_seats);
  const validScope = validatePermittedScope(row.permitted_scope);
  const validActorId = validateSingleLineText(approvedByActorId, MAX_CONSENT_REFERENCE_LEN);

  if (
    validProfile === null ||
    validConsent === null ||
    validDestinations === null ||
    validSeats === null ||
    validScope === null ||
    effectiveAt === null ||
    expiresAt === null ||
    expiresAt.ms <= effectiveAt.ms ||
    validActorId === null ||
    row.revoked_at != null ||
    row.revoked_by_actor_id != null ||
    row.revoked_by_linear_user_id != null
  ) {
    return deniedSnapshot(projectId, dbNow, "corrupt_record", {
      recordStatus: "unavailable",
      revision,
      createdAt,
    });
  }

  if (dbNow.ms < effectiveAt.ms) {
    return deniedSnapshot(projectId, dbNow, "not_yet_effective", {
      recordStatus: "approved",
      revision,
      consentReference: validConsent,
      approvedByActorId: validActorId,
      approvedByLinearUserId,
      effectiveAt,
      expiresAt,
      createdAt,
    });
  }

  if (dbNow.ms >= expiresAt.ms) {
    return deniedSnapshot(projectId, dbNow, "expired", {
      recordStatus: "approved",
      revision,
      consentReference: validConsent,
      approvedByActorId: validActorId,
      approvedByLinearUserId,
      effectiveAt,
      expiresAt,
      createdAt,
    });
  }

  return Object.freeze({
    projectId,
    revision,
    effectiveStatus: "approved",
    recordStatus: "approved",
    profile: validProfile,
    engineProfile: normalizeLedgerProfile(validProfile),
    evaluatedAt: dbNow.iso,
    evaluatedAtMs: dbNow.ms,
    allowedDestinations: validDestinations,
    allowedSeats: validSeats,
    permittedScope: validScope,
    consentReference: validConsent,
    approvedByActorId: validActorId,
    approvedByLinearUserId,
    revokedByActorId: null,
    revokedByLinearUserId: null,
    revocationReason: null,
    effectiveAt: effectiveAt.iso,
    effectiveAtMs: effectiveAt.ms,
    expiresAt: expiresAt.iso,
    expiresAtMs: expiresAt.ms,
    revokedAt: null,
    createdAt: createdAt?.iso ?? null,
    deniedReason: null,
    dispatchEnabled: validProfile === "approved-cloud" || validProfile === "restricted",
  });
}

async function queryPrimaryLedgerRow(
  dsn: string,
  projectId: string,
  queryTimeoutMs: number,
): Promise<LedgerPolicyRow | null> {
  const dsnCheck = validatePostgresDsnForLedger(dsn);
  if (!dsnCheck.ok) return null;

  let sql: SQL | undefined;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Fresh single-connection client per read; never cache connections or snapshots.
    sql = new SQL({
      url: dsn,
      ...(dsnCheck.passTlsOption ? { tls: true } : {}),
      max: 1,
      connectionTimeout: PG_CONNECTION_TIMEOUT_SEC,
      idleTimeout: PG_IDLE_TIMEOUT_SEC,
      maxLifetime: PG_MAX_LIFETIME_SEC,
    });
    const queryPromise = sql.begin("ISOLATION LEVEL REPEATABLE READ, READ ONLY", async (tx) => {
      return await tx<LedgerPolicyRow[]>`
        SELECT
          pg_is_in_recovery() AS in_recovery,
          clock_timestamp() AS db_now,
          a.project_id, a.revision, a.status, a.profile,
          a.allowed_destinations, a.allowed_seats, a.permitted_scope,
          a.consent_reference, a.approved_by_actor_id, a.approved_by_linear_user_id,
          a.revoked_by_actor_id, a.revoked_by_linear_user_id, a.revocation_reason,
          a.effective_at, a.expires_at, a.revoked_at, a.created_at
        FROM (SELECT 1) AS _probe
        LEFT JOIN LATERAL (
          SELECT project_id, revision, status, profile,
                 allowed_destinations, allowed_seats, permitted_scope,
                 consent_reference, approved_by_actor_id, approved_by_linear_user_id,
                 revoked_by_actor_id, revoked_by_linear_user_id, revocation_reason,
                 effective_at, expires_at, revoked_at, created_at
          FROM project_processing_approvals
          WHERE project_id = ${projectId}
          ORDER BY revision DESC
          LIMIT 1
        ) AS a ON TRUE
      `;
    });
    queryPromise.catch(() => {});
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("query_timeout"));
      }, queryTimeoutMs);
    });
    const rows = await Promise.race([queryPromise, timeoutPromise]);
    if (!Array.isArray(rows) || rows.length !== 1) return null;
    return rows[0] ?? null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (sql) {
      try {
        await sql.close(timedOut ? { timeout: 0 } : undefined);
      } catch {
        // Never leak connection close errors or DSN details.
      }
    }
  }
}

export async function readProjectProcessingApproval(
  projectId: string,
  options: ReadProcessingApprovalOptions = {},
): Promise<LedgerPolicySnapshot> {
  const fallbackNowMs = normalizeFallbackNowMs(options.now?.());
  const fallbackAt = fallbackTimestamp(fallbackNowMs);

  if (!isCanonicalProjectId(projectId)) {
    return deniedSnapshot(
      typeof projectId === "string" ? projectId : "",
      fallbackAt,
      "invalid_project_id",
      {
        recordStatus: "unavailable",
        revision: 0,
      },
    );
  }

  const queryTimeoutMs =
    typeof options.queryTimeoutMs === "number" &&
    Number.isFinite(options.queryTimeoutMs) &&
    options.queryTimeoutMs > 0
      ? options.queryTimeoutMs
      : PG_QUERY_TIMEOUT_MS;

  let row: LedgerPolicyRow | null;
  try {
    if (options.queryRow) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const queryPromise = options.queryRow(projectId);
        queryPromise.catch(() => {});
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("query_timeout")), queryTimeoutMs);
        });
        row = await Promise.race([queryPromise, timeoutPromise]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    } else {
      const env = options.env ?? process.env;
      const { value } = findLedgerConnStringEnv(env);
      const dsn = value?.trim();
      if (!dsn) {
        return deniedSnapshot(projectId, fallbackAt, "database_unavailable", {
          recordStatus: "unavailable",
          revision: 0,
        });
      }
      row = await queryPrimaryLedgerRow(dsn, projectId, queryTimeoutMs);
    }
  } catch {
    return deniedSnapshot(projectId, fallbackAt, "database_unavailable", {
      recordStatus: "unavailable",
      revision: 0,
    });
  }

  return evaluateLedgerPolicyRow(projectId, row, { fallbackNowMs });
}

function parseExpectedRevision(value: number | string): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 1 ? value : null;
  }
  if (typeof value === "string" && POSITIVE_INT_STRING_RE.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
  }
  return null;
}

export function verifyLedgerApprovalForAudit(
  snapshot: LedgerPolicySnapshot,
  requirements: LedgerApprovalRequirements,
): LedgerPolicySnapshot {
  if (!isCanonicalProjectId(requirements.projectId)) {
    throw new ProcessingApprovalError("invalid_project_id");
  }

  const expectedRevision = parseExpectedRevision(requirements.expectedRevision);
  if (expectedRevision === null) {
    throw new ProcessingApprovalError("invalid_expected_revision");
  }

  if (snapshot.effectiveStatus !== "approved") {
    throw new ProcessingApprovalError(snapshot.deniedReason ?? "corrupt_record");
  }

  if (
    snapshot.recordStatus !== "approved" ||
    !APPROVABLE_PROFILES.has(snapshot.profile) ||
    !Number.isSafeInteger(snapshot.revision) ||
    snapshot.revision < 1
  ) {
    throw new ProcessingApprovalError("corrupt_record");
  }

  if (snapshot.projectId !== requirements.projectId) {
    throw new ProcessingApprovalError("project_mismatch");
  }

  if (snapshot.revision !== expectedRevision) {
    throw new ProcessingApprovalError("revision_mismatch");
  }

  const allowPrivateDispatch = requirements.allowPrivateDispatch === true;
  if (requirements.requiredProfile !== undefined) {
    if (snapshot.profile !== requirements.requiredProfile) {
      throw new ProcessingApprovalError("profile_mismatch");
    }
    if (snapshot.profile !== "approved-cloud" && !allowPrivateDispatch) {
      throw new ProcessingApprovalError("private_dispatch_disabled");
    }
  } else if (snapshot.profile !== "approved-cloud" && !allowPrivateDispatch) {
    throw new ProcessingApprovalError("private_dispatch_disabled");
  }

  if (snapshot.profile === "restricted") {
    if (snapshot.allowedDestinations.length === 0) {
      throw new ProcessingApprovalError("destination_not_allowed");
    }
    if (snapshot.allowedSeats.length === 0) {
      throw new ProcessingApprovalError("seat_not_allowed");
    }
  }

  if (requirements.requiredDestinations && requirements.requiredDestinations.length > 0) {
    const allowed = new Set(snapshot.allowedDestinations);
    for (const destination of requirements.requiredDestinations) {
      const token = validateSingleLineText(destination, MAX_ITEM_LEN);
      if (token === null || token !== destination || !allowed.has(token)) {
        throw new ProcessingApprovalError("destination_not_allowed");
      }
    }
  } else if (
    requirements.routeTargets &&
    requirements.routeTargets.length > 0 &&
    (snapshot.allowedDestinations.length > 0 || snapshot.profile === "restricted")
  ) {
    const allowed = new Set(snapshot.allowedDestinations);
    for (const target of requirements.routeTargets) {
      const candidates = [target.family];
      if (target.model) candidates.push(`${target.family}:${target.model}`);
      if (target.harness) {
        candidates.push(target.harness);
        if (target.model) candidates.push(`${target.harness}:${target.model}`);
      }
      if (!candidates.some((candidate) => allowed.has(candidate))) {
        throw new ProcessingApprovalError("destination_not_allowed");
      }
    }
  }

  if (requirements.requiredSeats && requirements.requiredSeats.length > 0) {
    const allowed = new Set(snapshot.allowedSeats);
    for (const seat of requirements.requiredSeats) {
      const token = validateSingleLineText(seat, MAX_ITEM_LEN);
      if (token === null || token !== seat || !allowed.has(token)) {
        throw new ProcessingApprovalError("seat_not_allowed");
      }
    }
  } else if (
    requirements.routeTargets &&
    requirements.routeTargets.length > 0 &&
    (snapshot.allowedSeats.length > 0 || snapshot.profile === "restricted")
  ) {
    const allowed = new Set(snapshot.allowedSeats);
    for (const target of requirements.routeTargets) {
      if (!target.seat) continue;
      if (!allowed.has(target.seat)) {
        throw new ProcessingApprovalError("seat_not_allowed");
      }
    }
  }

  return snapshot;
}
