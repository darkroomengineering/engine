import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { computeSignatureKey } from "../src/lib/problem-signature.ts";
import { RunLedgerDamagedError } from "../src/lib/run-ledger-replay.ts";
import {
  appendRun,
  createRunId,
  estimateModelCostUsd,
  formatRunDetail,
  formatRunList,
  formatRunSummary,
  getRun,
  isSafeRunId,
  ledgerJsonlPath,
  listRuns,
  proofReceiptsFromGateResults,
  recordRun,
  redactLedgerMetadata,
  redactLedgerString,
  replayLedger,
  runEntriesDir,
  runEntryPath,
  summarizeRuns,
} from "../src/lib/run-ledger.ts";
import {
  RunLedgerEntrySchema,
  RunLedgerEventSchema,
  RunLedgerSnapshotSchema,
} from "../src/schemas/run-ledger.ts";

const ROOT = resolve(import.meta.dir, "..");
const RUN_LEDGER_CLI = resolve(ROOT, "src/scripts/run-ledger.ts");
const PROOF_CLI = resolve(ROOT, "src/scripts/proof.ts");

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function runScript(
  script: string,
  args: string[],
  opts?: { cwd?: string; env?: Record<string, string | undefined>; stdin?: string },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("ENGINE_RUN_LEDGER")) env[k] = v;
  }
  if (opts?.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  const proc = Bun.spawn(["bun", script, ...args], {
    cwd: opts?.cwd ?? ROOT,
    env,
    stdin: opts?.stdin !== undefined ? new Response(opts.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("RunLedgerEntrySchema validation", () => {
  test("parses a full entry and applies defaults for optional arrays and schemaVersion", () => {
    const parsed = RunLedgerEntrySchema.parse({
      runId: "oss-397-run-1",
      createdAt: "2026-12-14T17:00:00Z",
      updatedAt: "2026-12-14T17:05:00Z",
      trigger: {
        kind: "issue",
        ref: "OSS-397",
        url: "https://linear.app/darkroomengineering/issue/OSS-397",
      },
      branch: "feat/oss-397-run-ledger",
      outcome: "succeeded",
    });
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.steps).toEqual([]);
    expect(parsed.proofReceipts).toEqual([]);
    expect(parsed.artifacts).toEqual([]);
  });

  test("rejects unsafe runIds, unknown fields, invalid verdicts, and pathless artifacts", () => {
    const base = {
      runId: "valid-run",
      createdAt: "2026-12-14T17:00:00Z",
      updatedAt: "2026-12-14T17:00:00Z",
      trigger: { kind: "manual" as const },
      outcome: "in_progress" as const,
    };

    expect(RunLedgerEntrySchema.safeParse({ ...base, runId: "../escape" }).success).toBe(false);
    expect(RunLedgerEntrySchema.safeParse({ ...base, runId: ".hidden" }).success).toBe(false);
    expect(RunLedgerEntrySchema.safeParse({ ...base, runId: "a/b" }).success).toBe(false);
    expect(RunLedgerEntrySchema.safeParse({ ...base, extraKey: true }).success).toBe(false);
    expect(
      RunLedgerEntrySchema.safeParse({
        ...base,
        proofReceipts: [{ gate: "test", verdict: "maybe" }],
      }).success,
    ).toBe(false);
    expect(
      RunLedgerEntrySchema.safeParse({
        ...base,
        artifacts: [{ kind: "report", summary: "missing path and uri" }],
      }).success,
    ).toBe(false);
    expect(
      RunLedgerEntrySchema.safeParse({
        ...base,
        usage: { inputTokens: -1, outputTokens: 0, cachedTokens: 0 },
      }).success,
    ).toBe(false);

    expect(isSafeRunId(["sk", "ABCDEFGHIJKLMNOP123456"].join("-"))).toBe(false);
    expect(isSafeRunId(["ghp", "1234567890abcdefghij"].join("_"))).toBe(false);
    expect(isSafeRunId("run-20261214-abcd1234")).toBe(true);
  });

  test("emitted schemas/run-ledger.schema.json carries canonical $id and title", async () => {
    const raw = await readFile(resolve(ROOT, "schemas/run-ledger.schema.json"), "utf8");
    const schema = JSON.parse(raw) as { $id?: string; title?: string };
    expect(schema.$id).toBe(
      "https://raw.githubusercontent.com/darkroomengineering/engine/main/schemas/run-ledger.schema.json",
    );
    expect(schema.title).toBe("Engine per-run telemetry ledger entry");
  });
});

describe("secret and sensitive-value redaction across every field", () => {
  // Construct synthetic test fixtures via join() so secret scanners never flag
  // test literals while exercising the exact runtime token patterns.
  const PEM_BEGIN_RSA = ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ");
  const PEM_END_RSA = ["-----END", "RSA PRIVATE KEY-----"].join(" ");
  const PEM_BEGIN_GENERIC = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
  const PEM_END_GENERIC = ["-----END", "PRIVATE KEY-----"].join(" ");
  const SECRETS = {
    openai: ["sk", "proj", "ABCDEFGHIJKLMNOP1234567890"].join("-"),
    ghClassic: ["ghp", "1234567890abcdefghijklmnop"].join("_"),
    ghFine: ["github_pat", "Z".repeat(30)].join("_"),
    aws: ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
    slack: ["xoxb", "1234567890", "abcdefghijkl"].join("-"),
    bearer: "eyJhbGciOiJSUzI1NiJ9.supersecretpayload.sig",
    urlPass: "superSecretBasicPass99",
    envSecret: "my_top_secret_env_val",
    rawMetaSecret: "unprefixed-raw-credential-42",
    pemBody: "MIIEpAIBAAKCAQEAtotallyFakePrivateKeyMaterial",
  };

  test("redactLedgerString covers redact.ts tokens, PEM keys, and URL credentials", () => {
    const pem = `${PEM_BEGIN_RSA}\n${SECRETS.pemBody}\n${PEM_END_RSA}`;
    expect(redactLedgerString(pem)).toBe("[redacted-private-key]");
    expect(redactLedgerString(`https://alice:${SECRETS.urlPass}@github.com/org/repo`)).toBe(
      "https://alice:[redacted]@github.com/org/repo",
    );
    expect(redactLedgerString(`Bearer ${SECRETS.bearer}`)).toBe("Bearer [redacted]");
    expect(redactLedgerString(`API_KEY=${SECRETS.envSecret} ok`)).toBe("API_KEY=[redacted] ok");
  });

  test("redactLedgerMetadata masks values for sensitive key names unconditionally", () => {
    const redacted = redactLedgerMetadata({
      apiKey: SECRETS.rawMetaSecret,
      auth_token: SECRETS.rawMetaSecret,
      dbPassword: SECRETS.rawMetaSecret,
      cookieHeader: SECRETS.rawMetaSecret,
      safeNote: `contains ${SECRETS.ghClassic}`,
      retries: 2,
      cached: true,
    });
    expect(redacted.apiKey).toBe("[redacted]");
    expect(redacted.auth_token).toBe("[redacted]");
    expect(redacted.dbPassword).toBe("[redacted]");
    expect(redacted.cookieHeader).toBe("[redacted]");
    expect(redacted.safeNote).not.toContain(SECRETS.ghClassic);
    expect(redacted.retries).toBe(2);
    expect(redacted.cached).toBe(true);
  });

  test("recordRun redacts secrets across every persisted field on disk (JSON and JSONL)", async () => {
    const dir = await makeTempDir("run-ledger-redact-");
    const entry = await recordRun(
      {
        runId: "redact-all-fields",
        trigger: {
          kind: "issue",
          ref: `OSS-397 ${SECRETS.openai}`,
          url: `https://bot:${SECRETS.urlPass}@linear.app/issue/OSS-397?token=${SECRETS.envSecret}`,
          actor: `Authorization: ${SECRETS.bearer}`,
        },
        repo: `engine-${SECRETS.aws}`,
        branch: `feat/${SECRETS.ghClassic}`,
        worktree: `/tmp/wt/${SECRETS.slack}`,
        prUrl: `https://user:${SECRETS.urlPass}@github.com/darkroomengineering/engine/pull/999`,
        steps: [
          {
            name: `step ${SECRETS.ghFine}`,
            status: "failed",
            detail: `${PEM_BEGIN_GENERIC}\n${SECRETS.pemBody}\n${PEM_END_GENERIC}`,
          },
        ],
        proofReceipts: [
          {
            gate: `gate-${SECRETS.aws}`,
            verdict: "fail",
            command: `OPENAI_API_KEY=${SECRETS.openai} bun test`,
            detail: `failed with Bearer ${SECRETS.bearer}`,
          },
        ],
        artifacts: [
          {
            kind: "log",
            path: `/tmp/${SECRETS.ghClassic}.log`,
            uri: `https://ci:${SECRETS.urlPass}@artifacts.example.com/run.log?secret=${SECRETS.envSecret}`,
            summary: `password=${SECRETS.envSecret} leaked`,
          },
        ],
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          cachedTokens: 25,
          models: [
            {
              provider: `anthropic-${SECRETS.slack}`,
              model: `claude-opus-5-5-${SECRETS.openai}`,
              inputTokens: 100,
              outputTokens: 50,
              cachedTokens: 25,
            },
          ],
        },
        outcome: "failed",
        summary: `Failed using ${SECRETS.ghFine}`,
        sessionId: `sess-${SECRETS.aws}`,
        metadata: {
          clientSecret: SECRETS.rawMetaSecret,
          note: `key=${SECRETS.openai}`,
        },
      },
      dir,
    );

    const diskJson = await readFile(runEntryPath(entry.runId, dir), "utf8");
    const diskJsonl = await readFile(ledgerJsonlPath(dir), "utf8");
    const combined = `${JSON.stringify(entry)}\n${diskJson}\n${diskJsonl}`;

    for (const [name, secret] of Object.entries(SECRETS)) {
      expect(combined, `secret "${name}" leaked`).not.toContain(secret);
    }
    expect(entry.metadata?.clientSecret).toBe("[redacted]");
    expect(entry.steps[0]?.detail).toBe("[redacted-private-key]");
  });

  test("recordRun rejects a secret-bearing runId", async () => {
    const dir = await makeTempDir("run-ledger-bad-id-");
    await expect(
      recordRun(
        {
          runId: ["sk", "ABCDEFGHIJKLMNOP123456"].join("-"),
          trigger: { kind: "manual" },
          outcome: "in_progress",
        },
        dir,
      ),
    ).rejects.toThrow(/Invalid or unsafe runId/);
  });
});

describe("atomic writes, incremental appends, and concurrency", () => {
  test("appendRun merges steps, proofReceipts, artifacts, usage, metadata, and outcome", async () => {
    const dir = await makeTempDir("run-ledger-merge-");
    await recordRun(
      {
        runId: "merge-1",
        createdAt: "2026-12-14T10:00:00Z",
        updatedAt: "2026-12-14T10:00:00Z",
        trigger: { kind: "issue", ref: "OSS-397" },
        branch: "feat/oss-397-run-ledger",
        steps: [{ name: "plan", status: "succeeded", durationMs: 1200 }],
        usage: {
          inputTokens: 1000,
          outputTokens: 200,
          cachedTokens: 400,
          wallClockMs: 1200,
          costUsd: 0.01,
          models: [
            {
              provider: "anthropic",
              model: "claude-opus-5-5",
              inputTokens: 1000,
              outputTokens: 200,
              cachedTokens: 400,
              costUsd: 0.01,
            },
          ],
        },
        outcome: "in_progress",
        metadata: { phase: "plan" },
      },
      dir,
    );

    const updated = await appendRun(
      "merge-1",
      {
        prUrl: "https://github.com/darkroomengineering/engine/pull/510",
        steps: [{ name: "verify", status: "succeeded", durationMs: 3400 }],
        proofReceipts: [{ gate: "typecheck", verdict: "pass", command: "bun run typecheck" }],
        artifacts: [{ kind: "report", path: "reports/proof.md", summary: "green" }],
        usage: {
          inputTokens: 2500,
          outputTokens: 500,
          cachedTokens: 1600,
          wallClockMs: 3400,
          costUsd: 0.03,
          models: [
            {
              provider: "anthropic",
              model: "claude-opus-5-5",
              inputTokens: 2000,
              outputTokens: 400,
              cachedTokens: 1600,
              costUsd: 0.025,
            },
            {
              provider: "openai",
              model: "gpt-6.2-sol",
              inputTokens: 500,
              outputTokens: 100,
              cachedTokens: 0,
              costUsd: 0.005,
            },
          ],
        },
        outcome: "succeeded",
        metadata: { reviewer: "codex" },
      },
      dir,
    );

    expect(updated.createdAt).toBe("2026-12-14T10:00:00Z");
    expect(updated.prUrl).toBe("https://github.com/darkroomengineering/engine/pull/510");
    expect(updated.steps).toHaveLength(2);
    expect(updated.proofReceipts).toHaveLength(1);
    expect(updated.artifacts).toHaveLength(1);
    expect(updated.outcome).toBe("succeeded");
    expect(updated.metadata).toEqual({ phase: "plan", reviewer: "codex" });
    expect(updated.usage?.inputTokens).toBe(3500);
    expect(updated.usage?.outputTokens).toBe(700);
    expect(updated.usage?.cachedTokens).toBe(2000);
    expect(updated.usage?.wallClockMs).toBe(4600);
    expect(updated.usage?.costUsd).toBeCloseTo(0.04, 6);
    expect(updated.usage?.models).toHaveLength(2);
    expect(updated.usage?.models[0]?.inputTokens).toBe(3000);

    const rawLines = (await readFile(ledgerJsonlPath(dir), "utf8")).split("\n").filter(Boolean);
    expect(rawLines).toHaveLength(2);
    expect(RunLedgerSnapshotSchema.safeParse(JSON.parse(rawLines[0] ?? "")).success).toBe(true);
    expect(RunLedgerEventSchema.safeParse(JSON.parse(rawLines[1] ?? "")).success).toBe(true);
    const state = await replayLedger(dir);
    expect(state.runs.size).toBe(1);
    expect(state.runs.get("merge-1")).toEqual(updated);
  });

  test("handles 20 concurrent in-process appends to the same runId without corruption or lost updates", async () => {
    const dir = await makeTempDir("run-ledger-concurrent-inproc-");
    const runId = createRunId("conc");

    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        appendRun(
          runId,
          {
            trigger: { kind: "schedule", ref: "nightly" },
            steps: [{ name: `step-${i}`, status: "succeeded", durationMs: 10 }],
            proofReceipts: [{ gate: `gate-${i}`, verdict: "pass" }],
            usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, wallClockMs: 10 },
          },
          dir,
        ),
      ),
    );

    const final = await getRun(runId, dir);
    expect(final).not.toBeNull();
    expect(final?.steps).toHaveLength(20);
    expect(final?.proofReceipts).toHaveLength(20);
    expect(final?.usage?.inputTokens).toBe(200);
    expect(final?.usage?.outputTokens).toBe(100);
    expect(final?.usage?.wallClockMs).toBe(200);

    const rawLines = (await readFile(ledgerJsonlPath(dir), "utf8")).split("\n").filter(Boolean);
    expect(rawLines).toHaveLength(20);
    for (const line of rawLines) {
      expect(RunLedgerEventSchema.safeParse(JSON.parse(line)).success).toBe(true);
    }
  });

  test("handles concurrent multi-process CLI appends without corruption or lost updates", async () => {
    const dir = await makeTempDir("run-ledger-concurrent-proc-");
    const workers = 6;
    const results = await Promise.all(
      Array.from({ length: workers }, (_, i) =>
        runScript(RUN_LEDGER_CLI, [
          "append",
          "--dir",
          dir,
          "--run-id",
          "multi-proc-run",
          "--step-name",
          `worker-${i}`,
          "--step-status",
          "succeeded",
          "--receipt-gate",
          `gate-${i}`,
          "--receipt-verdict",
          "pass",
        ]),
      ),
    );

    for (const r of results) {
      expect(r.exitCode, r.stderr).toBe(0);
    }
    const final = await getRun("multi-proc-run", dir);
    expect(final?.steps).toHaveLength(workers);
    expect(final?.proofReceipts).toHaveLength(workers);

    const state = await replayLedger(dir);
    expect(state.events.size).toBe(workers);
  });

  test("listRuns skips an unreadable cache file and ignores an interrupted final write", async () => {
    const dir = await makeTempDir("run-ledger-corrupt-");
    await recordRun({ runId: "good-1", trigger: { kind: "manual" }, outcome: "succeeded" }, dir);
    await writeFile(join(runEntriesDir(dir), "broken.json"), "{truncated json");
    await writeFile(
      ledgerJsonlPath(dir),
      `${await readFile(ledgerJsonlPath(dir), "utf8")}{"record":"event","schemaVer`,
    );

    const listed = await listRuns(dir);
    expect(listed.map((r) => r.runId)).toEqual(["good-1"]);
  });

  test("listRuns and getRun fail loudly on an unreadable interior record", async () => {
    const dir = await makeTempDir("run-ledger-damaged-");
    await recordRun({ runId: "good-1", trigger: { kind: "manual" }, outcome: "succeeded" }, dir);
    await writeFile(
      ledgerJsonlPath(dir),
      `${await readFile(ledgerJsonlPath(dir), "utf8")}{not valid json\n{"runId":"bad"}\n`,
    );

    await expect(listRuns(dir)).rejects.toBeInstanceOf(RunLedgerDamagedError);
    await expect(getRun("good-1", dir)).rejects.toThrow(/damaged at line 2/);
    await expect(appendRun("good-1", { outcome: "failed" }, dir)).rejects.toBeInstanceOf(
      RunLedgerDamagedError,
    );
  });
});

describe("queries, rollup summaries, token-usage and proof-of-work helpers", () => {
  test("listRuns filters by trigger, outcome, branch, repo, since, and limit", async () => {
    const dir = await makeTempDir("run-ledger-query-");
    await recordRun(
      {
        runId: "r-old",
        createdAt: "2026-12-01T10:00:00Z",
        updatedAt: "2026-12-01T10:05:00Z",
        trigger: { kind: "issue", ref: "OSS-1" },
        repo: "engine",
        branch: "feat/old",
        outcome: "failed",
      },
      dir,
    );
    await recordRun(
      {
        runId: "r-mid",
        createdAt: "2026-12-10T10:00:00Z",
        updatedAt: "2026-12-10T10:05:00Z",
        trigger: { kind: "pr", ref: "#42" },
        repo: "engine",
        branch: "feat/mid",
        outcome: "succeeded",
      },
      dir,
    );
    await recordRun(
      {
        runId: "r-new",
        createdAt: "2026-12-14T10:00:00Z",
        updatedAt: "2026-12-14T10:05:00Z",
        trigger: { kind: "issue", ref: "OSS-397" },
        repo: "programa",
        branch: "feat/oss-397",
        outcome: "succeeded",
      },
      dir,
    );

    expect((await listRuns(dir)).map((r) => r.runId)).toEqual(["r-new", "r-mid", "r-old"]);
    expect((await listRuns(dir, { trigger: "issue" })).map((r) => r.runId)).toEqual([
      "r-new",
      "r-old",
    ]);
    expect(
      (await listRuns(dir, { outcome: "succeeded", repo: "engine" })).map((r) => r.runId),
    ).toEqual(["r-mid"]);
    expect((await listRuns(dir, { branch: "feat/oss-397" })).map((r) => r.runId)).toEqual([
      "r-new",
    ]);
    expect((await listRuns(dir, { since: "2026-12-05" })).map((r) => r.runId)).toEqual([
      "r-new",
      "r-mid",
    ]);
    expect((await listRuns(dir, { limit: 2 })).map((r) => r.runId)).toEqual(["r-new", "r-mid"]);
  });

  test("summarizeRuns aggregates outcomes, triggers, proof receipts, artifacts, steps, and model usage", async () => {
    const dir = await makeTempDir("run-ledger-summary-");
    await recordRun(
      {
        runId: "sum-1",
        createdAt: "2026-12-12T08:00:00Z",
        updatedAt: "2026-12-12T08:10:00Z",
        trigger: { kind: "issue", ref: "OSS-397" },
        steps: [
          { name: "implement", status: "succeeded", durationMs: 5000 },
          { name: "proof", status: "succeeded", durationMs: 2000 },
        ],
        proofReceipts: [
          { gate: "typecheck", verdict: "pass" },
          { gate: "test", verdict: "pass" },
          { gate: "deslop", verdict: "cannot_tell" },
        ],
        artifacts: [
          { kind: "diff", path: "out.patch" },
          { kind: "screenshot", uri: "https://example.com/shot.png" },
        ],
        usage: {
          inputTokens: 10_000,
          outputTokens: 2_000,
          cachedTokens: 5_000,
          wallClockMs: 7_000,
          costUsd: 0.12,
          models: [
            {
              provider: "anthropic",
              model: "claude-opus-5-5",
              inputTokens: 10_000,
              outputTokens: 2_000,
              cachedTokens: 5_000,
              costUsd: 0.12,
            },
          ],
        },
        outcome: "succeeded",
      },
      dir,
    );
    await recordRun(
      {
        runId: "sum-2",
        createdAt: "2026-12-14T12:00:00Z",
        updatedAt: "2026-12-14T12:20:00Z",
        trigger: { kind: "pr", ref: "#510" },
        steps: [{ name: "proof", status: "failed", durationMs: 3000 }],
        proofReceipts: [
          { gate: "typecheck", verdict: "pass" },
          { gate: "test", verdict: "fail", detail: "1 assertion failed" },
        ],
        artifacts: [{ kind: "log", path: "test.log" }],
        usage: {
          inputTokens: 4_000,
          outputTokens: 1_000,
          cachedTokens: 1_000,
          wallClockMs: 3_000,
          costUsd: 0.04,
          models: [
            {
              provider: "anthropic",
              model: "claude-opus-5-5",
              inputTokens: 3_000,
              outputTokens: 500,
              cachedTokens: 1_000,
              costUsd: 0.03,
            },
            {
              provider: "openai",
              model: "gpt-6.2-sol",
              inputTokens: 1_000,
              outputTokens: 500,
              cachedTokens: 0,
              costUsd: 0.01,
            },
          ],
        },
        outcome: "escalated",
      },
      dir,
    );

    const runs = await listRuns(dir);
    const summary = summarizeRuns(runs);

    expect(summary.totalRuns).toBe(2);
    expect(summary.byOutcome).toEqual({
      succeeded: 1,
      failed: 0,
      escalated: 1,
      cancelled: 0,
      in_progress: 0,
    });
    expect(summary.byTrigger).toEqual({ issue: 1, pr: 1, manual: 0, schedule: 0 });
    expect(summary.proofReceipts.total).toBe(5);
    expect(summary.proofReceipts.pass).toBe(3);
    expect(summary.proofReceipts.fail).toBe(1);
    expect(summary.proofReceipts.cannot_tell).toBe(1);
    expect(summary.proofReceipts.byGate.typecheck).toEqual({ pass: 2, fail: 0, cannot_tell: 0 });
    expect(summary.proofReceipts.byGate.test).toEqual({ pass: 1, fail: 1, cannot_tell: 0 });
    expect(summary.artifacts.total).toBe(3);
    expect(summary.artifacts.byKind.diff).toBe(1);
    expect(summary.artifacts.byKind.screenshot).toBe(1);
    expect(summary.artifacts.byKind.log).toBe(1);
    expect(summary.steps).toEqual({ total: 3, succeeded: 2, failed: 1 });
    expect(summary.usage.inputTokens).toBe(14_000);
    expect(summary.usage.outputTokens).toBe(3_000);
    expect(summary.usage.cachedTokens).toBe(6_000);
    expect(summary.usage.totalWallClockMs).toBe(10_000);
    expect(summary.usage.totalCostUsd).toBeCloseTo(0.16, 6);
    expect(summary.usage.costedRuns).toBe(2);
    expect(summary.usage.byProviderModel["anthropic/claude-opus-5-5"]?.runs).toBe(2);
    expect(summary.usage.byProviderModel["anthropic/claude-opus-5-5"]?.inputTokens).toBe(13_000);
    expect(summary.usage.byProviderModel["openai/gpt-6.2-sol"]?.runs).toBe(1);
    expect(summary.window).toEqual({
      earliest: "2026-12-12T08:00:00Z",
      latest: "2026-12-14T12:20:00Z",
    });

    const rendered = formatRunSummary(summary, "last 7d");
    expect(rendered).toContain("Run Ledger Summary (last 7d)");
    expect(rendered).toContain("anthropic/claude-opus-5-5");
    expect(rendered).toContain("typecheck: 2 pass, 0 fail, 0 cannot_tell");

    expect(formatRunList(runs)).toContain("sum-2");
    const newest = runs[0];
    expect(newest).toBeDefined();
    if (newest) expect(formatRunDetail(newest)).toContain("Run: sum-2");
    expect(formatRunSummary(summarizeRuns([]))).toContain("No run ledger entries found");
    expect(formatRunList([])).toBe("No runs recorded.");
  });

  test("estimateModelCostUsd uses token-usage.ts rates and returns undefined for unpriced models", () => {
    const cost = estimateModelCostUsd("claude-opus-5-5", {
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      cachedTokens: 1_000_000,
    });
    // opus-5-5: input $4/M, output $20/M, cacheRead $0.2/M → 4 + 10 + 0.2 = 14.2
    expect(cost).toBeCloseTo(14.2, 6);
    expect(
      estimateModelCostUsd("unpriced-local-model", { inputTokens: 100, outputTokens: 50 }),
    ).toBeUndefined();
  });

  test("proofReceiptsFromGateResults maps statuses and redacts secrets in details", () => {
    const fakeKey = ["sk", "1234567890abcdef"].join("-");
    const receipts = proofReceiptsFromGateResults(
      [
        { gate: "typecheck", status: "pass" },
        { gate: "test", status: "fail", detail: `OPENAI_API_KEY=${fakeKey} failed` },
        { gate: "deslop", status: "skip", detail: "unavailable" },
      ],
      "2026-12-14T17:00:00Z",
    );
    expect(receipts[0]).toEqual({
      gate: "typecheck",
      verdict: "pass",
      command: "bun run typecheck",
      recordedAt: "2026-12-14T17:00:00Z",
    });
    expect(receipts[1]?.verdict).toBe("fail");
    expect(receipts[1]?.detail).toBe("OPENAI_API_KEY=[redacted] failed");
    expect(receipts[2]?.verdict).toBe("cannot_tell");
  });
});

describe("CLI end-to-end: src/scripts/run-ledger.ts and src/scripts/proof.ts", () => {
  test("run-ledger CLI supports record, append (flags & stdin), get, list, and summary (--json & text)", async () => {
    const dir = await makeTempDir("run-ledger-cli-");

    const rec = await runScript(RUN_LEDGER_CLI, [
      "record",
      "--dir",
      dir,
      "--run-id",
      "cli-run-1",
      "--trigger",
      "issue",
      "--trigger-ref",
      "OSS-397",
      "--branch",
      "feat/oss-397-run-ledger",
      "--outcome",
      "in_progress",
      "--meta",
      "token=should-hide",
      "--json",
    ]);
    expect(rec.exitCode, rec.stderr).toBe(0);
    const recJson = JSON.parse(rec.stdout);
    expect(recJson.runId).toBe("cli-run-1");
    expect(recJson.metadata.token).toBe("[redacted]");

    const app = await runScript(
      RUN_LEDGER_CLI,
      [
        "append",
        "--dir",
        dir,
        "--run-id",
        "cli-run-1",
        "--input",
        "-",
        "--artifact-kind",
        "report",
        "--artifact-path",
        "reports/summary.md",
        "--artifact-summary",
        "CLI report",
        "--outcome",
        "succeeded",
      ],
      {
        stdin: JSON.stringify({
          proofReceipts: [{ gate: "lint", verdict: "pass", command: "bun run lint" }],
          usage: {
            inputTokens: 500,
            outputTokens: 120,
            cachedTokens: 200,
            wallClockMs: 1500,
            costUsd: 0.005,
            models: [
              {
                provider: "anthropic",
                model: "claude-sonnet-5-5",
                inputTokens: 500,
                outputTokens: 120,
                cachedTokens: 200,
                costUsd: 0.005,
              },
            ],
          },
        }),
      },
    );
    expect(app.exitCode, app.stderr).toBe(0);

    const got = await runScript(RUN_LEDGER_CLI, ["get", "cli-run-1", "--dir", dir, "--json"]);
    expect(got.exitCode, got.stderr).toBe(0);
    const gotJson = JSON.parse(got.stdout);
    expect(gotJson.outcome).toBe("succeeded");
    expect(gotJson.proofReceipts).toHaveLength(1);
    expect(gotJson.artifacts).toHaveLength(1);
    expect(gotJson.usage.inputTokens).toBe(500);

    const missing = await runScript(RUN_LEDGER_CLI, ["get", "does-not-exist", "--dir", dir]);
    expect(missing.exitCode).toBe(1);

    const listed = await runScript(RUN_LEDGER_CLI, [
      "list",
      "--dir",
      dir,
      "--trigger",
      "issue",
      "--outcome",
      "succeeded",
      "--json",
    ]);
    expect(listed.exitCode, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout)).toHaveLength(1);

    const sumJson = await runScript(RUN_LEDGER_CLI, ["summary", "--dir", dir, "--json"]);
    expect(sumJson.exitCode, sumJson.stderr).toBe(0);
    const parsedSummary = JSON.parse(sumJson.stdout);
    expect(parsedSummary.totalRuns).toBe(1);
    expect(parsedSummary.proofReceipts.pass).toBe(1);
    expect(parsedSummary.artifacts.byKind.report).toBe(1);

    const sumText = await runScript(RUN_LEDGER_CLI, ["summary", "--dir", dir]);
    expect(sumText.exitCode, sumText.stderr).toBe(0);
    expect(sumText.stdout).toContain("Run Ledger Summary");
    expect(sumText.stdout).toContain("anthropic/claude-sonnet-5-5");
  });

  test("proof.ts records opt-in ledger entries, redacts failing details, and keeps default mode silent", async () => {
    const fixture = await makeTempDir("proof-ledger-fixture-");
    const ledgerDir = await makeTempDir("proof-ledger-store-");

    const fakeGhToken = ["ghp", "1234567890abcdefghijklmnop"].join("_");
    await writeFile(join(fixture, "pass.js"), "process.exit(0);\n");
    await writeFile(
      join(fixture, "fail.js"),
      `console.error("fail with ${fakeGhToken}"); process.exit(1);\n`,
    );
    await writeFile(
      join(fixture, "package.json"),
      JSON.stringify({ name: "proof-fixture", scripts: { typecheck: "bun pass.js" } }),
    );

    // 1. Default invocation: no ledger flags/env → writes nothing to ledgerDir
    const plain = await runScript(PROOF_CLI, [], {
      cwd: fixture,
      env: { ENGINE_RUN_LEDGER_DIR: ledgerDir },
    });
    expect(plain.exitCode, plain.stderr).toBe(0);
    expect(await listRuns(ledgerDir)).toHaveLength(0);

    // 2. Opt-in --ledger on passing fixture → creates succeeded run with pass receipt
    const passRun = await runScript(
      PROOF_CLI,
      [
        "--ledger",
        "--run-id",
        "proof-pass-1",
        "--ledger-dir",
        ledgerDir,
        "--trigger",
        "issue",
        "--trigger-ref",
        "OSS-397",
      ],
      { cwd: fixture },
    );
    expect(passRun.exitCode, passRun.stderr).toBe(0);
    const passEntry = await getRun("proof-pass-1", ledgerDir);
    expect(passEntry?.outcome).toBe("succeeded");
    expect(passEntry?.trigger).toEqual({ kind: "issue", ref: "OSS-397" });
    expect(passEntry?.proofReceipts).toHaveLength(1);
    expect(passEntry?.proofReceipts[0]?.verdict).toBe("pass");

    // 3. Opt-in via env on failing fixture with secret in stderr → exits 1, records redacted fail receipt
    await writeFile(
      join(fixture, "package.json"),
      JSON.stringify({ name: "proof-fixture", scripts: { typecheck: "bun fail.js" } }),
    );
    const failRun = await runScript(PROOF_CLI, [], {
      cwd: fixture,
      env: {
        ENGINE_RUN_LEDGER: "1",
        ENGINE_RUN_LEDGER_RUN_ID: "proof-fail-1",
        ENGINE_RUN_LEDGER_DIR: ledgerDir,
      },
    });
    expect(failRun.exitCode).toBe(1);
    const failEntry = await getRun("proof-fail-1", ledgerDir);
    expect(failEntry?.outcome).toBe("failed");
    expect(failEntry?.proofReceipts[0]?.verdict).toBe("fail");
    expect(failEntry?.proofReceipts[0]?.detail).toContain("[redacted]");
    expect(failEntry?.proofReceipts[0]?.detail).not.toContain(fakeGhToken);

    // 4. Appending proof.ts to an existing in_progress run preserves in_progress outcome
    await recordRun(
      { runId: "parent-run-1", trigger: { kind: "pr", ref: "#505" }, outcome: "in_progress" },
      ledgerDir,
    );
    await writeFile(
      join(fixture, "package.json"),
      JSON.stringify({ name: "proof-fixture", scripts: { typecheck: "bun pass.js" } }),
    );
    const appRun = await runScript(
      PROOF_CLI,
      ["--run-id", "parent-run-1", "--ledger-dir", ledgerDir],
      { cwd: fixture },
    );
    expect(appRun.exitCode, appRun.stderr).toBe(0);
    const parentEntry = await getRun("parent-run-1", ledgerDir);
    expect(parentEntry?.outcome).toBe("in_progress");
    expect(parentEntry?.proofReceipts).toHaveLength(1);
    expect(parentEntry?.steps[0]?.name).toBe("proof-of-work");
  });
});

describe("Level 7 recurring failure tracking, redaction, backward compatibility, and CLI", () => {
  test("replays legacy ledger entries written without a failures field", async () => {
    const dir = await makeTempDir("run-ledger-legacy-no-failures-");
    const legacyEntry = {
      schemaVersion: 1,
      runId: "legacy-entry-1",
      createdAt: "2026-12-01T10:00:00Z",
      updatedAt: "2026-12-01T10:05:00Z",
      trigger: { kind: "manual" },
      steps: [{ name: "test", status: "succeeded" }],
      proofReceipts: [],
      artifacts: [],
      outcome: "succeeded",
    };
    await mkdir(runEntriesDir(dir), { recursive: true });
    await writeFile(ledgerJsonlPath(dir), `${JSON.stringify(legacyEntry)}\n`);
    await writeFile(runEntryPath("legacy-entry-1", dir), `${JSON.stringify(legacyEntry)}\n`);

    const loaded = await getRun("legacy-entry-1", dir);
    expect(loaded).not.toBeNull();
    expect(loaded?.failures).toEqual([]);

    const summary = summarizeRuns(await listRuns(dir));
    expect(summary.recurringFailures).toEqual([]);
  });

  test("redacts secrets in failure summaries, commands, check names, and affected files", async () => {
    const dir = await makeTempDir("run-ledger-failure-redact-");
    const fakeGh = ["ghp", "1234567890abcdefghijklmnop"].join("_");
    const fakeOpenAi = ["sk", "proj", "ABCDEFGHIJKLMNOP1234567890"].join("-");

    await recordRun(
      {
        runId: "fail-redact-1",
        trigger: { kind: "manual" },
        outcome: "failed",
        failures: [
          {
            signature: "112233445566",
            checkName: `check-${fakeGh}`,
            command: `OPENAI_API_KEY=${fakeOpenAi} bun test`,
            summary: `auth failed with ${fakeGh}`,
            affectedFiles: [`src/${fakeOpenAi}.ts`],
          },
        ],
      },
      dir,
    );

    const updated = await appendRun(
      "fail-redact-1",
      {
        failures: [
          {
            signature: "aabbccddeeff",
            command: `curl https://bot:secretPass99@example.com/api`,
            summary: `token=${fakeGh}`,
          },
        ],
      },
      dir,
    );

    const diskJson = await readFile(runEntryPath("fail-redact-1", dir), "utf8");
    const diskJsonl = await readFile(ledgerJsonlPath(dir), "utf8");
    const combined = `${JSON.stringify(updated)}\n${diskJson}\n${diskJsonl}`;
    expect(combined).not.toContain(fakeGh);
    expect(combined).not.toContain(fakeOpenAi);
    expect(combined).not.toContain("secretPass99");
    expect(updated.failures).toHaveLength(2);
  });

  test("summarizeRuns rolls up recurring failures across >= 2 runs, ignores single-run failures, and deduplicates matching proofReceipts", async () => {
    const dir = await makeTempDir("run-ledger-recurring-");
    const receiptDetail = "TS2345 in /tmp/wt1/src/foo.ts:12:4";
    const receiptDetailRun2 = "TS2345 in /tmp/wt2/src/foo.ts:99:1";
    const expectedReceiptSig = computeSignatureKey("lint", receiptDetail);
    expect(computeSignatureKey("lint", receiptDetailRun2)).toBe(expectedReceiptSig);

    // Run 1: explicit failure sig-A (twice), explicit failure sig-only-once, and unbacked lint receipt failure
    await recordRun(
      {
        runId: "run-01",
        createdAt: "2026-12-20T10:00:00Z",
        updatedAt: "2026-12-20T10:10:00Z",
        trigger: { kind: "pr", ref: "#101" },
        outcome: "failed",
        failures: [
          {
            signature: "aaaaaaaaaaaa",
            checkName: "typecheck",
            command: "bun run typecheck",
            summary: "first failure detail",
            affectedFiles: ["src/b.ts", "src/a.ts"],
            recordedAt: "2026-12-20T10:02:00Z",
          },
          {
            signature: "aaaaaaaaaaaa",
            checkName: "typecheck",
            summary: "second attempt in run 1",
            affectedFiles: ["src/a.ts"],
            recordedAt: "2026-12-20T10:05:00Z",
          },
          {
            signature: "999999999999",
            checkName: "one-off",
            summary: "only happened in one run (twice)",
            recordedAt: "2026-12-20T10:06:00Z",
          },
          {
            signature: "999999999999",
            checkName: "one-off",
            summary: "still only one run",
            recordedAt: "2026-12-20T10:07:00Z",
          },
        ],
        proofReceipts: [
          // Should NOT be double-counted because detail references explicit failure signature "aaaaaaaaaaaa"
          {
            gate: "typecheck",
            verdict: "fail",
            detail: "typecheck failed [aaaaaaaaaaaa] in run 1",
          },
          // Distinct unbacked failure on the SAME gate MUST NOT be suppressed by checkName alone
          {
            gate: "typecheck",
            verdict: "fail",
            detail: "distinct typecheck timeout",
            recordedAt: "2026-12-20T10:07:30Z",
          },
          // Should be aggregated because no explicit failure covers "lint"
          {
            gate: "lint",
            verdict: "fail",
            detail: receiptDetail,
            recordedAt: "2026-12-20T10:08:00Z",
          },
        ],
      },
      dir,
    );

    // Run 2: explicit failure sig-A + unbacked lint receipt failure + same distinct typecheck timeout
    await recordRun(
      {
        runId: "run-02",
        createdAt: "2026-12-21T10:00:00Z",
        updatedAt: "2026-12-21T10:15:00Z",
        trigger: { kind: "pr", ref: "#102" },
        outcome: "failed",
        failures: [
          {
            signature: "aaaaaaaaaaaa",
            checkName: "typecheck",
            summary: "latest typecheck detail",
            affectedFiles: ["src/c.ts", "src/a.ts"],
            recordedAt: "2026-12-21T12:12:00+02:00",
          },
        ],
        proofReceipts: [
          {
            gate: "typecheck",
            verdict: "fail",
            detail: "typecheck failed [aaaaaaaaaaaa] in run 2",
          },
          {
            gate: "typecheck",
            verdict: "fail",
            detail: "distinct typecheck timeout",
            recordedAt: "2026-12-21T10:13:00Z",
          },
          {
            gate: "lint",
            verdict: "fail",
            detail: receiptDetailRun2,
            recordedAt: "2026-12-21T10:14:00Z",
          },
        ],
      },
      dir,
    );

    // Run 3: explicit failure sig-A again (so sig-A has 3 runs vs lint's 2 runs)
    await recordRun(
      {
        runId: "run-03",
        createdAt: "2026-12-22T10:00:00Z",
        updatedAt: "2026-12-22T10:20:00Z",
        trigger: { kind: "issue", ref: "OSS-500" },
        outcome: "escalated",
        failures: [
          {
            signature: "aaaaaaaaaaaa",
            checkName: "typecheck",
            summary: "newest failure in run 3",
            affectedFiles: ["src/a.ts"],
            recordedAt: "2026-12-22T10:18:00Z",
          },
        ],
      },
      dir,
    );

    const expectedTypecheckTimeoutSig = computeSignatureKey(
      "typecheck",
      "distinct typecheck timeout",
    );
    const twoRunExpected = [
      {
        signature: expectedReceiptSig,
        source: "proof_receipt" as const,
        label: "lint",
        runCount: 2,
        totalOccurrences: 2,
        runIds: ["run-01", "run-02"],
        affectedFiles: [],
        latestDetail: receiptDetailRun2,
        firstSeenAt: "2026-12-20T10:08:00Z",
        lastSeenAt: "2026-12-21T10:14:00Z",
      },
      {
        signature: expectedTypecheckTimeoutSig,
        source: "proof_receipt" as const,
        label: "typecheck",
        runCount: 2,
        totalOccurrences: 2,
        runIds: ["run-01", "run-02"],
        affectedFiles: [],
        latestDetail: "distinct typecheck timeout",
        firstSeenAt: "2026-12-20T10:07:30Z",
        lastSeenAt: "2026-12-21T10:13:00Z",
      },
    ].sort((a, b) => a.signature.localeCompare(b.signature));

    const summary = summarizeRuns(await listRuns(dir));
    expect(summary.recurringFailures).toEqual([
      {
        signature: "aaaaaaaaaaaa",
        source: "failure",
        label: "typecheck",
        runCount: 3,
        totalOccurrences: 4,
        runIds: ["run-01", "run-02", "run-03"],
        affectedFiles: ["src/a.ts", "src/b.ts", "src/c.ts"],
        latestDetail: "newest failure in run 3",
        firstSeenAt: "2026-12-20T10:02:00Z",
        lastSeenAt: "2026-12-22T10:18:00Z",
      },
      ...twoRunExpected,
    ]);

    const rendered = formatRunSummary(summary, "last 7d");
    expect(rendered).toContain("Recurring failures (>= 2 runs):");
    expect(rendered).toContain("[aaaaaaaaaaaa] typecheck: 3 runs (4 occurrences)");
    expect(rendered).toContain(`[${expectedReceiptSig}] lint: 2 runs (2 occurrences)`);
    expect(rendered).toContain("/harvest");
    expect(rendered).toContain("owning_layer");
  });

  test("CLI supports --failure and shorthand --failure-sig flags on record/append and prints recurringFailures in summary", async () => {
    const dir = await makeTempDir("run-ledger-cli-failures-");

    const rec = await runScript(RUN_LEDGER_CLI, [
      "record",
      "--dir",
      dir,
      "--run-id",
      "cli-fail-1",
      "--outcome",
      "failed",
      "--failure-sig",
      "deadbeef0001",
      "--failure-check",
      "schemas",
      "--failure-summary",
      "stale schema json",
      "--json",
    ]);
    expect(rec.exitCode, rec.stderr).toBe(0);
    expect(JSON.parse(rec.stdout).failures).toEqual([
      { signature: "deadbeef0001", checkName: "schemas", summary: "stale schema json" },
    ]);

    const app = await runScript(RUN_LEDGER_CLI, [
      "append",
      "--dir",
      dir,
      "--run-id",
      "cli-fail-2",
      "--outcome",
      "failed",
      "--failure",
      JSON.stringify({
        signature: "deadbeef0001",
        checkName: "schemas",
        summary: "schema drifted again",
        affectedFiles: ["schemas/never-list.schema.json"],
      }),
      "--json",
    ]);
    expect(app.exitCode, app.stderr).toBe(0);
    expect(JSON.parse(app.stdout).failures).toHaveLength(1);

    const badShort = await runScript(RUN_LEDGER_CLI, [
      "append",
      "--dir",
      dir,
      "--run-id",
      "cli-fail-2",
      "--failure-check",
      "schemas",
    ]);
    expect(badShort.exitCode).toBe(1);
    expect(badShort.stderr).toContain("--failure-sig");

    const emptySig = await runScript(RUN_LEDGER_CLI, [
      "append",
      "--dir",
      dir,
      "--run-id",
      "cli-fail-2",
      "--failure-sig",
      "",
    ]);
    expect(emptySig.exitCode).toBe(1);

    const sumJson = await runScript(RUN_LEDGER_CLI, ["summary", "--dir", dir, "--json"]);
    expect(sumJson.exitCode, sumJson.stderr).toBe(0);
    const parsed = JSON.parse(sumJson.stdout);
    expect(parsed.recurringFailures).toHaveLength(1);
    expect(parsed.recurringFailures[0].signature).toBe("deadbeef0001");
    expect(parsed.recurringFailures[0].runCount).toBe(2);

    const sumText = await runScript(RUN_LEDGER_CLI, ["summary", "--dir", dir]);
    expect(sumText.exitCode, sumText.stderr).toBe(0);
    expect(sumText.stdout).toContain("Recurring failures (>= 2 runs):");
    expect(sumText.stdout).toContain("deadbeef0001");
  });
});
