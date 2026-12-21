import { describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import {
  independentReviewEnv,
  measurementEnv,
  stripSensitiveEnv,
} from "../src/lib/process-tree.ts";
import {
  DARKROOM_PG_CONN_STRING_ENV,
  evaluateLedgerPolicyRow,
  findLedgerConnStringEnv,
  isCanonicalProjectId,
  type LedgerApprovalErrorCode,
  type LedgerPolicyRow,
  normalizeLedgerProfile,
  ProcessingApprovalError,
  readProjectProcessingApproval,
  validatePostgresDsnForLedger,
  verifyLedgerApprovalForAudit,
} from "../src/lib/processing-approval.ts";
import { runPrivateAudit } from "../src/scripts/audit-route.ts";

const PROJECT_ID = "11111111-2222-4333-8444-5555555555ab";
const OTHER_PROJECT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

const DB_NOW = new Date("2026-12-14T12:00:00.000Z");
const EFFECTIVE_AT = new Date("2026-12-14T11:00:00.000Z");
const EXPIRES_AT = new Date("2026-12-14T14:00:00.000Z");
const CREATED_AT = new Date("2026-12-14T10:55:00.000Z");

function approvedRow(overrides: Partial<LedgerPolicyRow> = {}): LedgerPolicyRow {
  return {
    in_recovery: false,
    db_now: DB_NOW,
    project_id: PROJECT_ID,
    revision: 3,
    status: "approved",
    profile: "approved-cloud",
    allowed_destinations: ["codex", "anthropic-ent", "codex"],
    allowed_seats: ["current", "claude-code"],
    permitted_scope: { retention: "zero", material: "public-evidence" },
    consent_reference: "gdrive://consent-inc-2479",
    approved_by_actor_id: "tm_lead_01",
    approved_by_linear_user_id: "lin_user_01",
    revoked_by_actor_id: null,
    revoked_by_linear_user_id: null,
    revocation_reason: null,
    effective_at: EFFECTIVE_AT,
    expires_at: EXPIRES_AT,
    revoked_at: null,
    created_at: CREATED_AT,
    ...overrides,
  };
}

describe("processing-approval ledger evaluator", () => {
  test("normalizes ledger profiles to Engine profiles cleanly", () => {
    expect(normalizeLedgerProfile("ai-disabled")).toBe("disabled");
    expect(normalizeLedgerProfile("approved-cloud")).toBe("approved-cloud");
    expect(normalizeLedgerProfile("restricted")).toBe("restricted");
    expect(normalizeLedgerProfile("local-only")).toBe("local-only");
  });

  test("branch 1: non-canonical projectId fails closed without querying the database", async () => {
    for (const badId of [
      "",
      "demo",
      PROJECT_ID.toUpperCase(),
      `${PROJECT_ID} `,
      ` ${PROJECT_ID}`,
      "11111111222243338444555555555555",
      "11111111-2222-4333-8444-55555555555g",
    ]) {
      expect(isCanonicalProjectId(badId)).toBe(false);
      let queried = false;
      const snapshot = await readProjectProcessingApproval(badId, {
        queryRow: async () => {
          queried = true;
          return approvedRow();
        },
      });
      expect(queried).toBe(false);
      expect(snapshot.effectiveStatus).toBe("denied");
      expect(snapshot.recordStatus).toBe("unavailable");
      expect(snapshot.profile).toBe("ai-disabled");
      expect(snapshot.engineProfile).toBe("disabled");
      expect(snapshot.deniedReason).toBe("invalid_project_id");
      expect(snapshot.allowedDestinations).toEqual([]);
      expect(snapshot.allowedSeats).toEqual([]);
      expect(snapshot.permittedScope).toEqual({});
      expect(snapshot.dispatchEnabled).toBe(false);
    }
  });

  test("branch 2: missing DSN, query errors, connection failures, and empty rows fail closed without leaking DSN or PG errors", async () => {
    const missing = await readProjectProcessingApproval(PROJECT_ID, { env: {} });
    expect(missing.effectiveStatus).toBe("denied");
    expect(missing.deniedReason).toBe("database_unavailable");
    expect(missing.profile).toBe("ai-disabled");
    expect(missing.engineProfile).toBe("disabled");
    expect(missing.dispatchEnabled).toBe(false);

    const blank = await readProjectProcessingApproval(PROJECT_ID, {
      env: { [DARKROOM_PG_CONN_STRING_ENV]: "   " },
    });
    expect(blank.deniedReason).toBe("database_unavailable");

    const canaryDsn = "postgres://canary_user:super_secret_pg_pass_99@127.0.0.1:1/ledger_db";
    const queryFailure = await readProjectProcessingApproval(PROJECT_ID, {
      queryRow: async () => {
        throw new Error(`connection failed for ${canaryDsn}`);
      },
    });
    expect(queryFailure.effectiveStatus).toBe("denied");
    expect(queryFailure.deniedReason).toBe("database_unavailable");
    expect(JSON.stringify(queryFailure)).not.toContain("canary_user");
    expect(JSON.stringify(queryFailure)).not.toContain("super_secret_pg_pass_99");

    const emptyRow = await readProjectProcessingApproval(PROJECT_ID, {
      queryRow: async () => null,
    });
    expect(emptyRow.effectiveStatus).toBe("denied");
    expect(emptyRow.deniedReason).toBe("database_unavailable");

    const badConn = await readProjectProcessingApproval(PROJECT_ID, {
      env: { [DARKROOM_PG_CONN_STRING_ENV]: canaryDsn },
    });
    expect(badConn.effectiveStatus).toBe("denied");
    expect(badConn.deniedReason).toBe("database_unavailable");
    expect(JSON.stringify(badConn)).not.toContain("canary_user");
    expect(JSON.stringify(badConn)).not.toContain("super_secret_pg_pass_99");

    let caught: unknown;
    try {
      verifyLedgerApprovalForAudit(badConn, { projectId: PROJECT_ID, expectedRevision: 1 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProcessingApprovalError);
    expect((caught as ProcessingApprovalError).code).toBe("database_unavailable");
    expect((caught as ProcessingApprovalError).message).not.toContain("canary_user");
    expect((caught as ProcessingApprovalError).message).not.toContain("super_secret_pg_pass_99");
  });

  test("branch 3: invalid db_now fails closed as corrupt_record", () => {
    for (const badNow of [
      null,
      undefined,
      "2026-12-14T12:00:00", // naive timestamp without timezone
      "2026-02-30T12:00:00Z", // invalid calendar date
      "not-a-timestamp",
      new Date(Number.NaN),
      1_700_000_000_000,
    ]) {
      const snapshot = evaluateLedgerPolicyRow(PROJECT_ID, approvedRow({ db_now: badNow }));
      expect(snapshot.effectiveStatus).toBe("denied");
      expect(snapshot.deniedReason).toBe("corrupt_record");
      expect(snapshot.profile).toBe("ai-disabled");
      expect(snapshot.engineProfile).toBe("disabled");
      expect(snapshot.allowedDestinations).toEqual([]);
      expect(snapshot.allowedSeats).toEqual([]);
      expect(snapshot.permittedScope).toEqual({});
      expect(snapshot.dispatchEnabled).toBe(false);
    }
  });

  test("branch 4: replica reads (in_recovery !== false) fail closed as replica_read_rejected", () => {
    for (const recovery of [true, null, undefined, "false", 0]) {
      const snapshot = evaluateLedgerPolicyRow(PROJECT_ID, approvedRow({ in_recovery: recovery }));
      expect(snapshot.effectiveStatus).toBe("denied");
      expect(snapshot.recordStatus).toBe("unavailable");
      expect(snapshot.deniedReason).toBe("replica_read_rejected");
      expect(snapshot.evaluatedAt).toBe(DB_NOW.toISOString());
      expect(snapshot.profile).toBe("ai-disabled");
      expect(snapshot.engineProfile).toBe("disabled");
      expect(snapshot.dispatchEnabled).toBe(false);
    }
  });

  test("branch 5: missing approval record (revision === null) fails closed as no_approval_record", () => {
    const snapshot = evaluateLedgerPolicyRow(PROJECT_ID, {
      in_recovery: false,
      db_now: DB_NOW,
      project_id: null,
      revision: null,
      status: null,
      profile: null,
    });
    expect(snapshot.effectiveStatus).toBe("denied");
    expect(snapshot.recordStatus).toBe("missing");
    expect(snapshot.revision).toBe(0);
    expect(snapshot.deniedReason).toBe("no_approval_record");
    expect(snapshot.profile).toBe("ai-disabled");
    expect(snapshot.engineProfile).toBe("disabled");
    expect(snapshot.evaluatedAt).toBe(DB_NOW.toISOString());
    expect(snapshot.dispatchEnabled).toBe(false);

    const corruptNullRevision = evaluateLedgerPolicyRow(PROJECT_ID, {
      in_recovery: false,
      db_now: DB_NOW,
      project_id: PROJECT_ID,
      revision: null,
      status: "approved",
      profile: "approved-cloud",
    });
    expect(corruptNullRevision.deniedReason).toBe("corrupt_record");
  });

  test("branch 6: revoked row fails closed as revoked with empty grants", () => {
    const revokedAt = new Date("2026-12-14T11:30:00.000Z");
    const snapshot = evaluateLedgerPolicyRow(PROJECT_ID, {
      in_recovery: false,
      db_now: DB_NOW,
      project_id: PROJECT_ID,
      revision: 4,
      status: "revoked",
      profile: "ai-disabled",
      allowed_destinations: [],
      allowed_seats: [],
      permitted_scope: {},
      consent_reference: null,
      approved_by_actor_id: null,
      approved_by_linear_user_id: null,
      revoked_by_actor_id: "tm_lead_01",
      revoked_by_linear_user_id: "lin_user_01",
      revocation_reason: "Client withdrew consent",
      effective_at: null,
      expires_at: null,
      revoked_at: revokedAt,
      created_at: revokedAt,
    });
    expect(snapshot.effectiveStatus).toBe("denied");
    expect(snapshot.recordStatus).toBe("revoked");
    expect(snapshot.revision).toBe(4);
    expect(snapshot.profile).toBe("ai-disabled");
    expect(snapshot.engineProfile).toBe("disabled");
    expect(snapshot.deniedReason).toBe("revoked");
    expect(snapshot.revokedByActorId).toBe("tm_lead_01");
    expect(snapshot.revocationReason).toBe("Client withdrew consent");
    expect(snapshot.revokedAt).toBe(revokedAt.toISOString());
    expect(snapshot.allowedDestinations).toEqual([]);
    expect(snapshot.allowedSeats).toEqual([]);
    expect(snapshot.permittedScope).toEqual({});
    expect(snapshot.dispatchEnabled).toBe(false);
  });

  test("branch 7: corrupt approved rows fail closed as corrupt_record", () => {
    const hugeScope = { payload: "x".repeat(9000) };
    const tooManyKeys = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`k${i}`, i]));
    const cases: Partial<LedgerPolicyRow>[] = [
      { status: "pending" },
      { status: null },
      { revision: 0 },
      { revision: -2 },
      { revision: 1.5 },
      { revision: "3" },
      { project_id: OTHER_PROJECT_ID },
      { profile: "ai-disabled" },
      { profile: "public-unrestricted" },
      { consent_reference: "" },
      { consent_reference: "   " },
      { consent_reference: "consent\nline2" },
      { consent_reference: "consent\u2028line2" },
      { consent_reference: "c".repeat(513) },
      { allowed_destinations: "codex" },
      { allowed_destinations: null },
      { allowed_destinations: [""] },
      { allowed_destinations: ["bad\x00dest"] },
      { allowed_destinations: Array.from({ length: 65 }, (_, i) => `d${i}`) },
      { allowed_seats: { seat: "current" } },
      { allowed_seats: ["s".repeat(129)] },
      { permitted_scope: ["not-an-object"] },
      { permitted_scope: null },
      { permitted_scope: { a: Number.NaN } },
      { permitted_scope: { a: Number.POSITIVE_INFINITY } },
      { permitted_scope: { a: undefined } },
      { permitted_scope: { " a": 1, "a ": 2 } },
      { permitted_scope: tooManyKeys },
      { permitted_scope: hugeScope },
      { effective_at: null },
      { expires_at: null },
      { expires_at: EFFECTIVE_AT },
      { expires_at: new Date(EFFECTIVE_AT.getTime() - 1) },
      { approved_by_actor_id: null },
      { approved_by_actor_id: "   " },
      { approved_by_actor_id: "actor\nspoof" },
      { revoked_at: DB_NOW },
      { revoked_at: "corrupt-non-null" },
      { revoked_by_actor_id: "tm_lead_01" },
      { revoked_by_linear_user_id: "lin_user_01" },
    ];

    for (const override of cases) {
      const snapshot = evaluateLedgerPolicyRow(PROJECT_ID, approvedRow(override));
      expect(snapshot.effectiveStatus).toBe("denied");
      expect(snapshot.recordStatus).toBe("unavailable");
      expect(snapshot.deniedReason).toBe("corrupt_record");
      expect(snapshot.profile).toBe("ai-disabled");
      expect(snapshot.engineProfile).toBe("disabled");
      expect(snapshot.allowedDestinations).toEqual([]);
      expect(snapshot.allowedSeats).toEqual([]);
      expect(snapshot.permittedScope).toEqual({});
      expect(snapshot.dispatchEnabled).toBe(false);
    }
  });

  test("branch 8 & 9: db_now governs effective_at and expires_at independently of host clock", async () => {
    // Host clock is inside [EFFECTIVE_AT, EXPIRES_AT), but db_now is before effective_at.
    const notYet = await readProjectProcessingApproval(PROJECT_ID, {
      now: () => DB_NOW.getTime(),
      queryRow: async () =>
        approvedRow({
          db_now: new Date(EFFECTIVE_AT.getTime() - 1),
        }),
    });
    expect(notYet.effectiveStatus).toBe("denied");
    expect(notYet.recordStatus).toBe("approved");
    expect(notYet.deniedReason).toBe("not_yet_effective");
    expect(notYet.profile).toBe("ai-disabled");
    expect(notYet.engineProfile).toBe("disabled");
    expect(notYet.allowedDestinations).toEqual([]);
    expect(notYet.allowedSeats).toEqual([]);
    expect(notYet.permittedScope).toEqual({});

    // Host clock is inside validity window, but db_now is at exact expires_at boundary.
    const exactExpiry = await readProjectProcessingApproval(PROJECT_ID, {
      now: () => DB_NOW.getTime(),
      queryRow: async () =>
        approvedRow({
          db_now: EXPIRES_AT,
        }),
    });
    expect(exactExpiry.effectiveStatus).toBe("denied");
    expect(exactExpiry.recordStatus).toBe("approved");
    expect(exactExpiry.deniedReason).toBe("expired");
    expect(exactExpiry.profile).toBe("ai-disabled");
    expect(exactExpiry.engineProfile).toBe("disabled");

    // Host clock is far in the future past expires_at, but db_now is inside validity window.
    const dbAuthoritative = await readProjectProcessingApproval(PROJECT_ID, {
      now: () => EXPIRES_AT.getTime() + 86_400_000,
      queryRow: async () =>
        approvedRow({
          db_now: EFFECTIVE_AT,
        }),
    });
    expect(dbAuthoritative.effectiveStatus).toBe("approved");
    expect(dbAuthoritative.recordStatus).toBe("approved");
    expect(dbAuthoritative.evaluatedAt).toBe(EFFECTIVE_AT.toISOString());
    expect(dbAuthoritative.dispatchEnabled).toBe(true);
  });

  test("branch 10: valid approved row normalizes grants and enables dispatch", () => {
    const snapshot = evaluateLedgerPolicyRow(
      PROJECT_ID,
      approvedRow({
        allowed_destinations: [" codex ", "anthropic-ent", "codex"],
        allowed_seats: ["current", " claude-code ", "current"],
        permitted_scope: { z: 1, " a ": "ok" },
      }),
    );
    expect(snapshot.effectiveStatus).toBe("approved");
    expect(snapshot.recordStatus).toBe("approved");
    expect(snapshot.profile).toBe("approved-cloud");
    expect(snapshot.engineProfile).toBe("approved-cloud");
    expect(snapshot.revision).toBe(3);
    expect(snapshot.allowedDestinations).toEqual(["anthropic-ent", "codex"]);
    expect(snapshot.allowedSeats).toEqual(["claude-code", "current"]);
    expect(snapshot.permittedScope).toEqual({ a: "ok", z: 1 });
    expect(snapshot.evaluatedAt).toBe(DB_NOW.toISOString());
    expect(snapshot.deniedReason).toBeNull();
    expect(snapshot.dispatchEnabled).toBe(true);

    const localOnly = evaluateLedgerPolicyRow(PROJECT_ID, approvedRow({ profile: "local-only" }));
    expect(localOnly.effectiveStatus).toBe("approved");
    expect(localOnly.profile).toBe("local-only");
    expect(localOnly.dispatchEnabled).toBe(false);
  });

  test("verifyLedgerApprovalForAudit enforces projectId, revision, profile, private gate, and grants", () => {
    const cloud = evaluateLedgerPolicyRow(PROJECT_ID, approvedRow());
    expect(
      verifyLedgerApprovalForAudit(cloud, {
        projectId: PROJECT_ID,
        expectedRevision: 3,
        requiredDestinations: ["codex"],
        requiredSeats: ["current"],
      }),
    ).toBe(cloud);
    expect(
      verifyLedgerApprovalForAudit(cloud, {
        projectId: PROJECT_ID,
        expectedRevision: "3",
      }),
    ).toBe(cloud);

    const expectCode = (fn: () => unknown, code: LedgerApprovalErrorCode) => {
      let caught: unknown;
      try {
        fn();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProcessingApprovalError);
      expect((caught as ProcessingApprovalError).code).toBe(code);
    };

    expectCode(
      () => verifyLedgerApprovalForAudit(cloud, { projectId: "demo", expectedRevision: 3 }),
      "invalid_project_id",
    );
    expectCode(
      () =>
        verifyLedgerApprovalForAudit(cloud, { projectId: OTHER_PROJECT_ID, expectedRevision: 3 }),
      "project_mismatch",
    );
    for (const badRev of [0, -1, 1.5, "03", "r3", "3 ", ""]) {
      expectCode(
        () =>
          verifyLedgerApprovalForAudit(cloud, { projectId: PROJECT_ID, expectedRevision: badRev }),
        "invalid_expected_revision",
      );
    }
    expectCode(
      () => verifyLedgerApprovalForAudit(cloud, { projectId: PROJECT_ID, expectedRevision: 4 }),
      "revision_mismatch",
    );
    expectCode(
      () =>
        verifyLedgerApprovalForAudit(cloud, {
          projectId: PROJECT_ID,
          expectedRevision: 3,
          requiredDestinations: ["gemini"],
        }),
      "destination_not_allowed",
    );
    expectCode(
      () =>
        verifyLedgerApprovalForAudit(cloud, {
          projectId: PROJECT_ID,
          expectedRevision: 3,
          requiredDestinations: [" codex "],
        }),
      "destination_not_allowed",
    );
    expectCode(
      () =>
        verifyLedgerApprovalForAudit(cloud, {
          projectId: PROJECT_ID,
          expectedRevision: 3,
          requiredSeats: ["studio-named"],
        }),
      "seat_not_allowed",
    );

    // Private profiles stay blocked unless allowPrivateDispatch is explicitly true.
    const restricted = evaluateLedgerPolicyRow(PROJECT_ID, approvedRow({ profile: "restricted" }));
    expectCode(
      () =>
        verifyLedgerApprovalForAudit(restricted, { projectId: PROJECT_ID, expectedRevision: 3 }),
      "private_dispatch_disabled",
    );
    expectCode(
      () =>
        verifyLedgerApprovalForAudit(restricted, {
          projectId: PROJECT_ID,
          expectedRevision: 3,
          requiredProfile: "restricted",
        }),
      "private_dispatch_disabled",
    );
    expectCode(
      () =>
        verifyLedgerApprovalForAudit(restricted, {
          projectId: PROJECT_ID,
          expectedRevision: 3,
          requiredProfile: "approved-cloud",
          allowPrivateDispatch: true,
        }),
      "profile_mismatch",
    );
    expect(
      verifyLedgerApprovalForAudit(restricted, {
        projectId: PROJECT_ID,
        expectedRevision: 3,
        requiredProfile: "restricted",
        allowPrivateDispatch: true,
      }),
    ).toBe(restricted);

    // Restricted profiles must never pass with empty destinations or empty seats.
    const restrictedNoDest = evaluateLedgerPolicyRow(
      PROJECT_ID,
      approvedRow({ profile: "restricted", allowed_destinations: [] }),
    );
    expectCode(
      () =>
        verifyLedgerApprovalForAudit(restrictedNoDest, {
          projectId: PROJECT_ID,
          expectedRevision: 3,
          requiredProfile: "restricted",
          allowPrivateDispatch: true,
        }),
      "destination_not_allowed",
    );
    const restrictedNoSeats = evaluateLedgerPolicyRow(
      PROJECT_ID,
      approvedRow({ profile: "restricted", allowed_seats: [] }),
    );
    expectCode(
      () =>
        verifyLedgerApprovalForAudit(restrictedNoSeats, {
          projectId: PROJECT_ID,
          expectedRevision: 3,
          requiredProfile: "restricted",
          allowPrivateDispatch: true,
        }),
      "seat_not_allowed",
    );

    // Route-derived targets support family, family:model, harness, and harness:model matching.
    const modelPinned = evaluateLedgerPolicyRow(
      PROJECT_ID,
      approvedRow({
        allowed_destinations: ["codex:gpt-6.3-astra", "agy:gemini-4-neon-high"],
        allowed_seats: ["current"],
      }),
    );
    expect(
      verifyLedgerApprovalForAudit(modelPinned, {
        projectId: PROJECT_ID,
        expectedRevision: 3,
        routeTargets: [
          { family: "codex", harness: "codex", model: "gpt-6.3-astra", seat: "current" },
          { family: "gemini", harness: "agy", model: "gemini-4-neon-high", seat: "current" },
        ],
      }),
    ).toBe(modelPinned);
    expectCode(
      () =>
        verifyLedgerApprovalForAudit(modelPinned, {
          projectId: PROJECT_ID,
          expectedRevision: 3,
          routeTargets: [
            { family: "codex", harness: "codex", model: "gpt-6.2-sol", seat: "current" },
          ],
        }),
      "destination_not_allowed",
    );
    expectCode(
      () =>
        verifyLedgerApprovalForAudit(modelPinned, {
          projectId: PROJECT_ID,
          expectedRevision: 3,
          routeTargets: [
            { family: "codex", harness: "codex", model: "gpt-6.3-astra", seat: "other-seat" },
          ],
        }),
      "seat_not_allowed",
    );

    const revoked = evaluateLedgerPolicyRow(
      PROJECT_ID,
      approvedRow({
        status: "revoked",
        profile: "ai-disabled",
        revoked_by_actor_id: "tm_lead_01",
        revoked_at: DB_NOW,
      }),
    );
    expectCode(
      () => verifyLedgerApprovalForAudit(revoked, { projectId: PROJECT_ID, expectedRevision: 3 }),
      "revoked",
    );
  });

  test("sanitizes optional free-text fields against control characters and excessive length", () => {
    const approvedWithControl = evaluateLedgerPolicyRow(
      PROJECT_ID,
      approvedRow({
        approved_by_linear_user_id: "lin_user\ninjected",
      }),
    );
    expect(approvedWithControl.effectiveStatus).toBe("approved");
    expect(approvedWithControl.approvedByLinearUserId).toBeNull();

    const approvedWithLong = evaluateLedgerPolicyRow(
      PROJECT_ID,
      approvedRow({
        approved_by_linear_user_id: "u".repeat(513),
      }),
    );
    expect(approvedWithLong.approvedByLinearUserId).toBeNull();

    const revokedWithControl = evaluateLedgerPolicyRow(PROJECT_ID, {
      in_recovery: false,
      db_now: DB_NOW,
      project_id: PROJECT_ID,
      revision: 5,
      status: "revoked",
      profile: "ai-disabled",
      revoked_by_actor_id: "actor\x00spoof",
      revoked_by_linear_user_id: "lin\u2028spoof",
      revocation_reason: "reason\r\nforged-log-line",
      revoked_at: DB_NOW,
      created_at: DB_NOW,
    });
    expect(revokedWithControl.deniedReason).toBe("revoked");
    expect(revokedWithControl.revokedByActorId).toBeNull();
    expect(revokedWithControl.revokedByLinearUserId).toBeNull();
    expect(revokedWithControl.revocationReason).toBeNull();
  });

  test("enforces TLS on non-loopback PostgreSQL hosts and bounds query timeouts", async () => {
    expect(validatePostgresDsnForLedger("postgres://postgres@localhost:5432/postgres")).toEqual({
      ok: true,
      passTlsOption: false,
    });
    expect(validatePostgresDsnForLedger("postgres://postgres@127.0.0.1:5432/postgres")).toEqual({
      ok: true,
      passTlsOption: false,
    });
    expect(validatePostgresDsnForLedger("postgres://postgres@[::1]:5432/postgres")).toEqual({
      ok: true,
      passTlsOption: false,
    });
    expect(validatePostgresDsnForLedger("postgres://user:pass@db.internal:5432/darkroom")).toEqual({
      ok: true,
      passTlsOption: true,
    });
    expect(
      validatePostgresDsnForLedger(
        "postgres://user:pass@db.internal:5432/darkroom?sslmode=verify-full",
      ),
    ).toEqual({
      ok: true,
      passTlsOption: false,
    });
    expect(
      validatePostgresDsnForLedger(
        "postgres://user:pass@db.internal:5432/darkroom?sslmode=require",
      ),
    ).toEqual({
      ok: true,
      passTlsOption: false,
    });

    for (const rejected of [
      "postgres://user:pass@db.internal:5432/darkroom?sslmode=disable",
      "postgres://user:pass@db.internal:5432/darkroom?sslmode=allow",
      "postgres://user:pass@db.internal:5432/darkroom?sslmode=prefer",
      "postgres://user:pass@db.internal:5432/darkroom?SSLMODE=disable",
      "postgres://user:pass@db.internal:5432/darkroom?sslmode=require&sslmode=disable",
      "postgres://user:pass@db.internal:5432/darkroom?sslmode=require&SSLMODE=require",
      "postgres://user:pass@localhost:5432/darkroom?host=remote.example&sslmode=disable",
      "http://db.internal:5432/darkroom",
      "not-a-url",
    ]) {
      expect(validatePostgresDsnForLedger(rejected)).toEqual({ ok: false });
    }

    const canaryDsn = "postgres://tls_user:tls_secret_99@db.internal:5432/darkroom?sslmode=disable";
    const rejectedSnap = await readProjectProcessingApproval(PROJECT_ID, {
      env: { [DARKROOM_PG_CONN_STRING_ENV]: canaryDsn },
    });
    expect(rejectedSnap.effectiveStatus).toBe("denied");
    expect(rejectedSnap.deniedReason).toBe("database_unavailable");
    expect(JSON.stringify(rejectedSnap)).not.toContain("tls_secret_99");

    // Hanging query fails closed promptly on timeout.
    const timedOut = await readProjectProcessingApproval(PROJECT_ID, {
      queryTimeoutMs: 25,
      queryRow: () => new Promise(() => {}),
    });
    expect(timedOut.effectiveStatus).toBe("denied");
    expect(timedOut.deniedReason).toBe("database_unavailable");
  });

  test("findLedgerConnStringEnv detects DARKROOM_PG_CONN_STRING case-insensitively and flags empty/conflicting values", () => {
    expect(findLedgerConnStringEnv({})).toEqual({ present: false, value: undefined });
    expect(findLedgerConnStringEnv({ DARKROOM_PG_CONN_STRING: undefined })).toEqual({
      present: false,
      value: undefined,
    });
    expect(findLedgerConnStringEnv({ DARKROOM_PG_CONN_STRING: "" })).toEqual({
      present: true,
      value: "",
    });
    expect(findLedgerConnStringEnv({ darkroom_pg_conn_string: "   " })).toEqual({
      present: true,
      value: "   ",
    });
    expect(
      findLedgerConnStringEnv({
        DARKROOM_PG_CONN_STRING: "postgres://a@127.0.0.1/db",
        darkroom_pg_conn_string: "postgres://b@127.0.0.1/db",
      }),
    ).toEqual({
      present: true,
      value: undefined,
    });
  });
});

describe("subprocess env hardening", () => {
  test("strips DARKROOM_PG_CONN_STRING from stripSensitiveEnv, measurementEnv, and independentReviewEnv", () => {
    const dsn = "postgres://secret_user:secret_pass@db.internal:5432/darkroom";
    const base = {
      KEEP: "yes",
      [DARKROOM_PG_CONN_STRING_ENV]: dsn,
      darkroom_pg_conn_string: dsn,
    };
    const stripped = stripSensitiveEnv(base);
    expect(stripped).toEqual({ KEEP: "yes" });
    expect(Object.hasOwn(stripped, DARKROOM_PG_CONN_STRING_ENV)).toBe(false);
    expect(Object.hasOwn(stripped, "darkroom_pg_conn_string")).toBe(false);

    const measured = measurementEnv(base);
    expect(measured.KEEP).toBe("yes");
    expect(measured.PROGRAMA_CLAUDE_HOOKS_DISABLED).toBe("1");
    expect(Object.hasOwn(measured, DARKROOM_PG_CONN_STRING_ENV)).toBe(false);
    expect(Object.hasOwn(measured, "darkroom_pg_conn_string")).toBe(false);
    expect(base[DARKROOM_PG_CONN_STRING_ENV]).toBe(dsn);

    const previous = process.env[DARKROOM_PG_CONN_STRING_ENV];
    process.env[DARKROOM_PG_CONN_STRING_ENV] = dsn;
    try {
      const reviewEnv = independentReviewEnv();
      expect(reviewEnv.CC_SETTINGS_INDEPENDENT_REVIEW).toBe("1");
      expect(reviewEnv.PROGRAMA_CLAUDE_HOOKS_DISABLED).toBe("1");
      expect(Object.hasOwn(reviewEnv, DARKROOM_PG_CONN_STRING_ENV)).toBe(false);
      expect(JSON.stringify(reviewEnv)).not.toContain("secret_pass");
    } finally {
      if (previous === undefined) delete process.env[DARKROOM_PG_CONN_STRING_ENV];
      else process.env[DARKROOM_PG_CONN_STRING_ENV] = previous;
    }
  });
});

// Authoritative migration SQL from darkroom-os#1072
// (schema/migrations/2026-12-13-project-processing-approvals.sql).
const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS project_processing_approvals (
    project_id TEXT NOT NULL
        CHECK (project_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
    revision INTEGER NOT NULL CHECK (revision >= 1),
    status TEXT NOT NULL CHECK (status IN ('approved', 'revoked')),
    profile TEXT NOT NULL CHECK (
        profile IN ('approved-cloud', 'restricted', 'local-only', 'ai-disabled')
    ),
    allowed_destinations JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(allowed_destinations) = 'array'),
    allowed_seats JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(allowed_seats) = 'array'),
    permitted_scope JSONB NOT NULL DEFAULT '{}'::jsonb
        CHECK (jsonb_typeof(permitted_scope) = 'object'),
    consent_reference TEXT,
    approved_by_actor_id TEXT,
    approved_by_linear_user_id TEXT,
    revoked_by_actor_id TEXT,
    revoked_by_linear_user_id TEXT,
    revocation_reason TEXT,
    effective_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (project_id, revision),
    CONSTRAINT ppa_approved_state_check CHECK (
        status <> 'approved' OR (
            profile <> 'ai-disabled'
            AND consent_reference IS NOT NULL
            AND btrim(consent_reference) <> ''
            AND effective_at IS NOT NULL
            AND expires_at IS NOT NULL
            AND expires_at > effective_at
            AND approved_by_actor_id IS NOT NULL
            AND btrim(approved_by_actor_id) <> ''
            AND revoked_by_actor_id IS NULL
            AND revoked_by_linear_user_id IS NULL
            AND revoked_at IS NULL
        )
    ),
    CONSTRAINT ppa_revoked_state_check CHECK (
        status <> 'revoked' OR (
            profile = 'ai-disabled'
            AND allowed_destinations = '[]'::jsonb
            AND allowed_seats = '[]'::jsonb
            AND permitted_scope = '{}'::jsonb
            AND consent_reference IS NULL
            AND effective_at IS NULL
            AND expires_at IS NULL
            AND revoked_by_actor_id IS NOT NULL
            AND btrim(revoked_by_actor_id) <> ''
            AND revoked_at IS NOT NULL
            AND approved_by_actor_id IS NULL
            AND approved_by_linear_user_id IS NULL
        )
    )
);
CREATE INDEX IF NOT EXISTS idx_ppa_project_latest
    ON project_processing_approvals (project_id, revision DESC);
`;

function findPgBinDir(): string | null {
  for (const dir of [
    "/opt/homebrew/opt/postgresql@16/bin",
    "/usr/local/opt/postgresql@16/bin",
    "/opt/homebrew/bin",
    "/usr/lib/postgresql/16/bin",
  ]) {
    if (existsSync(join(dir, "initdb")) && existsSync(join(dir, "pg_ctl"))) {
      return dir;
    }
  }
  return null;
}

async function freeLocalPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate local port")));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

interface LivePgHarness {
  dsn: string;
  schemaName: string | null;
  cleanup: () => Promise<void>;
}

interface InitializedDisposableCluster {
  pgBin: string;
  dir: string;
  dataDir: string;
}

function probeDisposableCluster(): InitializedDisposableCluster | null {
  const pgBin = findPgBinDir();
  if (!pgBin) return null;
  const dir = mkdtempSync(join(tmpdir(), "engine-pg16-ledger-"));
  const dataDir = join(dir, "data");
  const init = Bun.spawnSync(
    [
      join(pgBin, "initdb"),
      "-D",
      dataDir,
      "-U",
      "postgres",
      "--auth=trust",
      "--no-sync",
      "--locale=C",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (init.exitCode !== 0) {
    rmSync(dir, { recursive: true, force: true });
    return null;
  }
  return { pgBin, dir, dataDir };
}

const EXTERNAL_POSTGRES_DSN = process.env.TEST_POSTGRES_DSN?.trim() || null;
const DISPOSABLE_CLUSTER = EXTERNAL_POSTGRES_DSN ? null : probeDisposableCluster();
const LIVE_PG_REACHABLE = Boolean(EXTERNAL_POSTGRES_DSN || DISPOSABLE_CLUSTER);

async function startDisposablePg(): Promise<LivePgHarness> {
  if (EXTERNAL_POSTGRES_DSN) {
    const schemaName = `inc2479_engine_${randomBytes(6).toString("hex")}`;
    const bootstrap = new SQL({ url: EXTERNAL_POSTGRES_DSN, max: 1 });
    try {
      await bootstrap.unsafe(`CREATE SCHEMA ${schemaName}`);
    } finally {
      await bootstrap.close().catch(() => {});
    }
    const scopedUrl = new URL(EXTERNAL_POSTGRES_DSN);
    scopedUrl.searchParams.set("options", `-csearch_path=${schemaName}`);
    return {
      dsn: scopedUrl.toString(),
      schemaName,
      cleanup: async () => {
        const teardown = new SQL({ url: EXTERNAL_POSTGRES_DSN, max: 1 });
        try {
          await teardown.unsafe(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`);
        } finally {
          await teardown.close().catch(() => {});
        }
      },
    };
  }

  if (!DISPOSABLE_CLUSTER) {
    throw new Error("Live PostgreSQL cluster is unavailable");
  }
  const { pgBin, dir, dataDir } = DISPOSABLE_CLUSTER;

  let port: number;
  try {
    port = await freeLocalPort();
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }

  const start = Bun.spawnSync(
    [
      join(pgBin, "pg_ctl"),
      "-D",
      dataDir,
      "-l",
      join(dir, "pg.log"),
      "-o",
      `-k ${dir} -h 127.0.0.1 -p ${port}`,
      "start",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (start.exitCode !== 0) {
    await rm(dir, { recursive: true, force: true });
    throw new Error("Could not start disposable PostgreSQL 16 cluster");
  }

  return {
    dsn: `postgres://postgres@127.0.0.1:${port}/postgres`,
    schemaName: null,
    cleanup: async () => {
      Bun.spawnSync([join(pgBin, "pg_ctl"), "-D", dataDir, "-m", "immediate", "stop"], {
        stdout: "ignore",
        stderr: "ignore",
      });
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe("live PostgreSQL 16 integration", () => {
  test.skipIf(!LIVE_PG_REACHABLE)(
    "reads live project_processing_approvals through Bun.SQL when PostgreSQL is reachable",
    async () => {
      const harness = await startDisposablePg();
      const liveProjectId = "22222222-3333-4444-8555-666666666666";
      const admin = new SQL({ url: harness.dsn, max: 1 });
      try {
        if (harness.schemaName) {
          await admin.unsafe(`SET search_path TO ${harness.schemaName}`);
        }
        await admin.unsafe(MIGRATION_SQL);

        const env = { [DARKROOM_PG_CONN_STRING_ENV]: harness.dsn };

        // 1. Missing record fails closed.
        const missing = await readProjectProcessingApproval(liveProjectId, { env });
        expect(missing.effectiveStatus).toBe("denied");
        expect(missing.recordStatus).toBe("missing");
        expect(missing.deniedReason).toBe("no_approval_record");
        expect(missing.revision).toBe(0);

        // 2. Approved revision 1 reads cleanly with normalized grants.
        await admin`
          INSERT INTO project_processing_approvals (
            project_id, revision, status, profile,
            allowed_destinations, allowed_seats, permitted_scope,
            consent_reference, approved_by_actor_id, approved_by_linear_user_id,
            effective_at, expires_at
          )
          VALUES (
            ${liveProjectId}, 1, 'approved', 'approved-cloud',
            '["codex","claude"]'::jsonb, '["current"]'::jsonb, '{"material":"public"}'::jsonb,
            'gdrive://live-pg-consent', 'tm_lead_01', 'lin_user_01',
            NOW() - INTERVAL '5 minutes', NOW() + INTERVAL '1 hour'
          )
        `;
        const rev1 = await readProjectProcessingApproval(liveProjectId, { env });
        expect(rev1.effectiveStatus).toBe("approved");
        expect(rev1.recordStatus).toBe("approved");
        expect(rev1.revision).toBe(1);
        expect(rev1.profile).toBe("approved-cloud");
        expect(rev1.engineProfile).toBe("approved-cloud");
        expect(rev1.allowedDestinations).toEqual(["claude", "codex"]);
        expect(rev1.allowedSeats).toEqual(["current"]);
        expect(rev1.permittedScope).toEqual({ material: "public" });
        expect(rev1.dispatchEnabled).toBe(true);

        // 3. Immediate revocation at revision 2 overrides revision 1 on the next read.
        await admin`
          INSERT INTO project_processing_approvals (
            project_id, revision, status, profile,
            allowed_destinations, allowed_seats, permitted_scope,
            revoked_by_actor_id, revoked_by_linear_user_id, revocation_reason, revoked_at
          )
          VALUES (
            ${liveProjectId}, 2, 'revoked', 'ai-disabled',
            '[]'::jsonb, '[]'::jsonb, '{}'::jsonb,
            'tm_lead_01', 'lin_user_01', 'immediate stop', NOW()
          )
        `;
        const rev2 = await readProjectProcessingApproval(liveProjectId, { env });
        expect(rev2.effectiveStatus).toBe("denied");
        expect(rev2.recordStatus).toBe("revoked");
        expect(rev2.revision).toBe(2);
        expect(rev2.deniedReason).toBe("revoked");
        expect(rev2.profile).toBe("ai-disabled");
        expect(rev2.engineProfile).toBe("disabled");
        expect(rev2.allowedDestinations).toEqual([]);
        expect(rev2.allowedSeats).toEqual([]);
        expect(rev2.dispatchEnabled).toBe(false);

        // 4. Restricted approval at revision 3 enables runPrivateAudit end-to-end,
        // and revision 4 revocation immediately blocks the next run.
        await admin`
          INSERT INTO project_processing_approvals (
            project_id, revision, status, profile,
            allowed_destinations, allowed_seats, permitted_scope,
            consent_reference, approved_by_actor_id, approved_by_linear_user_id,
            effective_at, expires_at
          )
          VALUES (
            ${liveProjectId}, 3, 'approved', 'restricted',
            '["claude"]'::jsonb, '["current"]'::jsonb, '{"material":"private-client"}'::jsonb,
            'gdrive://live-pg-private-consent', 'tm_lead_01', 'lin_user_01',
            NOW() - INTERVAL '5 minutes', NOW() + INTERVAL '1 hour'
          )
        `;
        const privatePacket = "Synthetic private client trace fixture.";
        const privateSettings = {
          project: liveProjectId,
          performance: false,
          available: [{ harness: "claude", account: "current", models: ["claude-opus-5-6"] }],
          policy: {
            project: liveProjectId,
            revision: "3",
            profile: "restricted",
            expiresAt: Date.now() + 900_000,
            allowed: [{ harness: "claude", account: "current", models: ["claude-opus-5-6"] }],
          },
          evidenceSha256: Bun.SHA256.hash(privatePacket, "hex"),
        };
        const probeAccount = async (provider: "claude" | "codex" | "gemini", key: Buffer) => ({
          status: "verified" as const,
          provider,
          observedAt: Date.now(),
          fingerprint: createHmac("sha256", key).update(`${provider}:live-test`).digest("hex"),
        });
        const liveResult = await runPrivateAudit(
          liveProjectId,
          "3",
          async () => privateSettings,
          async () => privatePacket,
          async (_provider, _model, _prompt, beforeSend) => {
            await beforeSend();
            return "live-private-report";
          },
          probeAccount,
          Date.now,
          { env },
        );
        expect(liveResult.report).toBe("live-private-report");

        await admin`
          INSERT INTO project_processing_approvals (
            project_id, revision, status, profile,
            allowed_destinations, allowed_seats, permitted_scope,
            revoked_by_actor_id, revoked_by_linear_user_id, revocation_reason, revoked_at
          )
          VALUES (
            ${liveProjectId}, 4, 'revoked', 'ai-disabled',
            '[]'::jsonb, '[]'::jsonb, '{}'::jsonb,
            'tm_lead_01', 'lin_user_01', 'revoked after live run', NOW()
          )
        `;
        let revokedCaught: unknown;
        try {
          await runPrivateAudit(
            liveProjectId,
            "3",
            async () => privateSettings,
            async () => privatePacket,
            async () => "should-not-run",
            probeAccount,
            Date.now,
            { env },
          );
        } catch (error) {
          revokedCaught = error;
        }
        expect(revokedCaught).toBeInstanceOf(ProcessingApprovalError);
        expect((revokedCaught as ProcessingApprovalError).code).toBe("revoked");
      } finally {
        await admin.close().catch(() => {});
        await harness.cleanup();
      }
    },
  );
});
