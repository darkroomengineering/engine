// Replay of the run ledger: one event per attempt and type, whatever the
// delivery pattern. Every fixture is synthetic.

import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  parseLedgerText,
  patchDigest,
  patchSha256,
  replayRecords,
  RunEventConflictError,
  runEventId,
  RunLedgerDamagedError,
} from "../src/lib/run-ledger-replay.ts";
import {
  appendRun,
  getRun,
  ledgerCheckpointPath,
  ledgerJsonlPath,
  ledgerSyncChain,
  listRuns,
  recordRun,
  replayLedger,
  runEntriesDir,
  runEntryPath,
  summarizeRuns,
  syncDirectoryChain,
} from "../src/lib/run-ledger.ts";
import type {
  RunEventIdentity,
  RunLedgerEventPatch,
  RunLedgerPatchInput,
} from "../src/schemas/run-ledger.ts";
import { RunLedgerEntrySchema, RunLedgerEventSchema } from "../src/schemas/run-ledger.ts";

const ROOT = resolve(import.meta.dir, "..");
const RUN_LEDGER_LIB = resolve(ROOT, "src/lib/run-ledger.ts");
const PROOF_CLI = resolve(ROOT, "src/scripts/proof.ts");
const RUN_ID = "bp-run-1";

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

interface Delivery {
  identity: RunEventIdentity;
  patch: RunLedgerPatchInput;
}

// Attempt 1 is cancelled after spending tokens, attempt 2 fails its proof,
// attempt 3 retries and passes. Every attempt's usage counts exactly once.
const HISTORY: readonly Delivery[] = [
  {
    identity: { attemptId: "bp-1:verify:1", type: "usage" },
    patch: {
      updatedAt: "2026-12-16T10:00:00Z",
      trigger: { kind: "issue", ref: "OSS-405" },
      steps: [{ name: "verify", status: "cancelled" }],
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cachedTokens: 0,
        costUsd: 0.01,
        models: [{ provider: "synthetic", model: "model-a", inputTokens: 100, outputTokens: 20 }],
      },
    },
  },
  {
    identity: { attemptId: "bp-1:verify:2", type: "proof" },
    patch: {
      updatedAt: "2026-12-16T10:05:00Z",
      steps: [{ name: "verify", status: "failed" }],
      proofReceipts: [{ gate: "test", verdict: "fail" }],
    },
  },
  {
    identity: { attemptId: "bp-1:verify:2", type: "usage" },
    patch: {
      updatedAt: "2026-12-16T10:05:01Z",
      usage: {
        inputTokens: 200,
        outputTokens: 40,
        cachedTokens: 10,
        costUsd: 0.02,
        models: [{ provider: "synthetic", model: "model-a", inputTokens: 200, outputTokens: 40 }],
      },
    },
  },
  {
    identity: { attemptId: "bp-1:verify:3", type: "proof" },
    patch: {
      updatedAt: "2026-12-16T10:10:00Z",
      steps: [{ name: "verify", status: "succeeded" }],
      proofReceipts: [{ gate: "test", verdict: "pass" }],
      outcome: "succeeded",
    },
  },
];

async function deliver(dir: string, deliveries: readonly Delivery[] = HISTORY): Promise<void> {
  for (const d of deliveries) await appendRun(RUN_ID, d.patch, dir, d.identity);
}

async function logLines(dir: string): Promise<string[]> {
  return (await readFile(ledgerJsonlPath(dir), "utf8")).split("\n").filter(Boolean);
}

async function cleanSummary() {
  const dir = await makeTempDir("replay-clean-");
  await deliver(dir);
  return summarizeRuns(await listRuns(dir));
}

describe("replay of attempt events", () => {
  test("a clean history replays to the same totals with or without the cache", async () => {
    const dir = await makeTempDir("replay-clean-");
    await deliver(dir);

    const summary = summarizeRuns(await listRuns(dir));
    expect(summary.usage.inputTokens).toBe(300);
    expect(summary.usage.outputTokens).toBe(60);
    expect(summary.usage.totalCostUsd).toBeCloseTo(0.03, 9);
    expect(summary.usage.byProviderModel["synthetic/model-a"]?.inputTokens).toBe(300);
    expect(summary.proofReceipts).toMatchObject({ total: 2, pass: 1, fail: 1 });
    expect(summary.steps.total).toBe(3);
    expect(summary.byOutcome.succeeded).toBe(1);

    const first = await replayLedger(dir);
    const second = await replayLedger(dir);
    expect(second.runs.get(RUN_ID)).toEqual(first.runs.get(RUN_ID));

    await rm(runEntriesDir(dir), { recursive: true, force: true });
    expect(summarizeRuns(await listRuns(dir))).toEqual(summary);
    expect(await getRun(RUN_ID, dir)).toEqual(first.runs.get(RUN_ID) ?? null);
  });

  test("redelivering every event changes nothing on disk or in totals", async () => {
    const dir = await makeTempDir("replay-redeliver-");
    await deliver(dir);
    const before = await logLines(dir);
    const cached = await readFile(runEntryPath(RUN_ID, dir), "utf8");

    await deliver(dir);

    expect(await logLines(dir)).toEqual(before);
    expect(await readFile(runEntryPath(RUN_ID, dir), "utf8")).toBe(cached);
    expect(summarizeRuns(await listRuns(dir))).toEqual(await cleanSummary());
  });

  test("two processes delivering the same events record each event once", async () => {
    const dir = await makeTempDir("replay-two-writers-");
    const scratch = await makeTempDir("replay-writer-script-");
    const barrier = join(scratch, "go");
    const script = join(scratch, "writer.ts");
    await writeFile(
      script,
      [
        `import { existsSync } from "node:fs";`,
        `import { appendRun } from ${JSON.stringify(RUN_LEDGER_LIB)};`,
        `const history = ${JSON.stringify(HISTORY)};`,
        `while (!existsSync(${JSON.stringify(barrier)})) await Bun.sleep(5);`,
        `for (const d of history) await appendRun(${JSON.stringify(RUN_ID)}, d.patch, ${JSON.stringify(dir)}, d.identity);`,
      ].join("\n"),
    );
    const writers = [0, 1].map(() =>
      Bun.spawn(["bun", script], { cwd: scratch, stdout: "pipe", stderr: "pipe" }),
    );
    await writeFile(barrier, "");
    const results = await Promise.all(
      writers.map(async (p) => ({
        code: await p.exited,
        err: await new Response(p.stderr).text(),
      })),
    );
    for (const r of results) expect(r.code, r.err).toBe(0);

    const lines = await logLines(dir);
    expect(lines).toHaveLength(HISTORY.length);
    expect(new Set(lines.map((l) => RunLedgerEventSchema.parse(JSON.parse(l)).eventId)).size).toBe(
      HISTORY.length,
    );
    expect(summarizeRuns(await listRuns(dir))).toEqual(await cleanSummary());
  });

  test("an interrupted final write is ignored, then repaired by the next delivery", async () => {
    const full = await makeTempDir("replay-full-");
    await deliver(full);
    const lastLine = (await logLines(full)).at(-1) ?? "";

    const tails = {
      "half a record": lastLine.slice(0, lastLine.length / 2),
      "no newline": lastLine,
    };
    for (const [name, tail] of Object.entries(tails)) {
      const dir = await makeTempDir("replay-torn-");
      await deliver(dir, HISTORY.slice(0, -1));
      const committed = await readFile(ledgerJsonlPath(dir), "utf8");
      await writeFile(ledgerJsonlPath(dir), committed + tail);

      const partial = await getRun(RUN_ID, dir);
      expect(partial?.proofReceipts, name).toHaveLength(1);
      expect(partial?.usage?.inputTokens, name).toBe(300);

      await deliver(dir);
      const text = await readFile(ledgerJsonlPath(dir), "utf8");
      expect(text.endsWith("\n"), name).toBe(true);
      const lines = await logLines(dir);
      expect(lines, name).toHaveLength(HISTORY.length);
      for (const line of lines) expect(() => JSON.parse(line), name).not.toThrow();
      expect(summarizeRuns(await listRuns(dir)), name).toEqual(await cleanSummary());
    }
  });

  test("damaged interior history fails explicitly instead of producing totals", async () => {
    const dir = await makeTempDir("replay-damaged-");
    await deliver(dir);
    const lines = await logLines(dir);
    const second = RunLedgerEventSchema.parse(JSON.parse(lines[1] ?? ""));

    const variants: Record<string, string[]> = {
      unreadable: [lines[0] ?? "", "{not json", ...lines.slice(1)],
      "schema-invalid": [lines[0] ?? "", '{"record":"event"}', ...lines.slice(1)],
      "payload changed after digest": [
        lines[0] ?? "",
        JSON.stringify({ ...second, patch: { ...second.patch, outcome: "failed" } }),
        ...lines.slice(2),
      ],
      "duplicate changed after digest": [
        ...lines,
        JSON.stringify({ ...second, patch: { ...second.patch, outcome: "failed" } }),
      ],
      "timestamp changed after commit": [
        lines[0] ?? "",
        JSON.stringify({
          ...second,
          patch: { ...second.patch, updatedAt: "2026-12-16T23:59:00Z" },
        }),
        ...lines.slice(2),
      ],
      "event id from another attempt": [
        lines[0] ?? "",
        JSON.stringify({ ...second, eventId: `${RUN_ID}/bp-9:other:1/proof` }),
        ...lines.slice(2),
      ],
      "same event, two payloads": [
        ...lines,
        (() => {
          const patch: RunLedgerEventPatch = { ...second.patch, outcome: "failed" };
          return JSON.stringify({
            ...second,
            patch,
            digest: patchDigest(patch),
            patchSha256: patchSha256(patch),
          });
        })(),
      ],
    };

    for (const [name, variant] of Object.entries(variants)) {
      await writeFile(ledgerJsonlPath(dir), `${variant.join("\n")}\n`);
      await expect(listRuns(dir), name).rejects.toBeInstanceOf(RunLedgerDamagedError);
      await expect(
        appendRun(RUN_ID, HISTORY[0]?.patch ?? {}, dir, HISTORY[0]?.identity),
        name,
      ).rejects.toBeInstanceOf(RunLedgerDamagedError);
    }

    await writeFile(ledgerJsonlPath(dir), `${variants["same event, two payloads"]?.join("\n")}\n`);
    await expect(listRuns(dir)).rejects.toThrow("recorded twice with different payloads");
  });

  test("the first write into directories it creates is readable and repeatable", async () => {
    const root = await makeTempDir("replay-nested-");
    const dir = join(root, "a", "b", "ledger");
    await deliver(dir, HISTORY.slice(0, 1));
    await deliver(dir, HISTORY.slice(0, 1));
    expect(await logLines(dir)).toHaveLength(1);
    expect(await getRun(RUN_ID, dir)).not.toBeNull();
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a parent directory that cannot be read does not fail a committed write",
    async () => {
      const root = await makeTempDir("replay-locked-");
      const locked = join(root, "locked");
      const dir = join(locked, "ledger");
      await mkdir(dir, { recursive: true });
      await chmod(locked, 0o311);
      try {
        await deliver(dir, HISTORY.slice(0, 1));
        await deliver(dir, HISTORY.slice(0, 1));
        expect(await logLines(dir)).toHaveLength(1);
      } finally {
        await chmod(locked, 0o755);
      }
    },
  );

  test("a directory that refuses to open, the log's own included, is skipped", async () => {
    const dir = join(await realpath(await makeTempDir("replay-denied-")), "ledger");
    await mkdir(dir);
    const chain = await ledgerSyncChain(dir);
    const synced: string[] = [];
    const denied = new Set([chain[0], chain[1]]);
    await syncDirectoryChain(dir, async (path) => {
      if (denied.has(path)) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
          code: "EACCES",
        });
      }
      return { sync: async () => void synced.push(path), close: async () => {} };
    });
    expect(synced).toEqual(chain.slice(2));
  });

  test("any other directory open failure still fails the write", async () => {
    const dir = await makeTempDir("replay-open-fails-");
    const failing = async (): Promise<never> => {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    };
    await expect(syncDirectoryChain(dir, failing)).rejects.toThrow("EIO");
  });

  test.skipIf(process.platform === "win32")(
    "a symlinked ledger directory syncs its physical parents",
    async () => {
      const root = await realpath(await makeTempDir("replay-symlink-"));
      const target = join(root, "physical", "ledger");
      await mkdir(target, { recursive: true });
      await mkdir(join(root, "links"));
      const link = join(root, "links", "ledger");
      await symlink(target, link);
      const chain = await ledgerSyncChain(link);
      expect(chain.slice(0, 3)).toEqual([target, join(root, "physical"), root]);
      expect(chain).not.toContain(join(root, "links"));
      expect(chain.at(-1)).toBe(dirname(chain.at(-1) ?? ""));
    },
  );

  test("one-off and identified event ids never collide", () => {
    const oneOff = runEventId(RUN_ID, undefined);
    const [, , uuid] = oneOff.split("/");
    if (!uuid) throw new Error("one-off id has no uuid");
    const lookalike = runEventId(RUN_ID, { attemptId: "once", type: `a${uuid.slice(1)}` });
    expect(oneOff.startsWith(`${RUN_ID}/~once/`)).toBe(true);
    expect(lookalike.startsWith(`${RUN_ID}/~once/`)).toBe(false);
  });

  test("a crash between the log append and the cache write loses nothing and repeats nothing", async () => {
    const stale = await makeTempDir("replay-stale-");
    await deliver(stale, HISTORY.slice(0, 2));
    const staleCache = await readFile(runEntryPath(RUN_ID, stale), "utf8");

    const dir = await makeTempDir("replay-crash-");
    await deliver(dir);
    const before = await logLines(dir);
    await writeFile(runEntryPath(RUN_ID, dir), staleCache);

    expect(summarizeRuns(await listRuns(dir))).toEqual(await cleanSummary());

    const last = HISTORY.at(-1);
    if (!last) throw new Error("fixture has no events");
    const repaired = await appendRun(RUN_ID, last.patch, dir, last.identity);
    expect(await logLines(dir)).toEqual(before);
    expect(JSON.parse(await readFile(runEntryPath(RUN_ID, dir), "utf8"))).toEqual(repaired);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a failed cache write after the log append still returns the committed run, and is repaired later",
    async () => {
      const dir = await makeTempDir("replay-cache-fault-");
      await deliver(dir, HISTORY.slice(0, 1));
      const last = HISTORY[1];
      if (!last) throw new Error("fixture has no events");

      const staleCache = await readFile(runEntryPath(RUN_ID, dir), "utf8");
      await chmod(runEntriesDir(dir), 0o500);
      try {
        const committed = await appendRun(RUN_ID, last.patch, dir, last.identity);
        expect(committed.proofReceipts).toHaveLength(1);
      } finally {
        await chmod(runEntriesDir(dir), 0o700);
      }
      expect(await logLines(dir)).toHaveLength(2);
      expect(await readFile(runEntryPath(RUN_ID, dir), "utf8")).toBe(staleCache);
      expect((await getRun(RUN_ID, dir))?.proofReceipts).toHaveLength(1);

      const repaired = await appendRun(RUN_ID, last.patch, dir, last.identity);
      expect(await logLines(dir)).toHaveLength(2);
      expect(JSON.parse(await readFile(runEntryPath(RUN_ID, dir), "utf8"))).toEqual(repaired);
    },
  );

  test("a writer killed mid-history is finished by a later delivery with no event twice", async () => {
    const dir = await makeTempDir("replay-kill-");
    const scratch = await makeTempDir("replay-kill-script-");
    const total = 80;
    const many: Delivery[] = Array.from({ length: total }, (_, i) => ({
      identity: { attemptId: `bp-3:stage-${i}:1`, type: "usage" },
      patch: {
        updatedAt: "2026-12-16T11:00:00Z",
        usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
      },
    }));
    const script = join(scratch, "writer.ts");
    await writeFile(
      script,
      [
        `import { appendRun } from ${JSON.stringify(RUN_LEDGER_LIB)};`,
        `const history = ${JSON.stringify(many)};`,
        `for (const d of history) await appendRun(${JSON.stringify(RUN_ID)}, d.patch, ${JSON.stringify(dir)}, d.identity);`,
      ].join("\n"),
    );
    const writer = Bun.spawn(["bun", script], { cwd: scratch, stdout: "ignore", stderr: "ignore" });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const text = await readFile(ledgerJsonlPath(dir), "utf8").catch(() => "");
      if (text.split("\n").length > 10) break;
      await Bun.sleep(2);
    }
    writer.kill("SIGKILL");
    await writer.exited;
    const recorded = (await readFile(ledgerJsonlPath(dir), "utf8")).split("\n").length;
    expect(recorded).toBeLessThan(total);

    await deliver(dir, many);
    expect(await logLines(dir)).toHaveLength(total);
    const run = await getRun(RUN_ID, dir);
    expect(run?.usage?.inputTokens).toBe(total);
    expect(run?.usage?.outputTokens).toBe(total);
  }, 60_000);

  test("a cache an older writer left ahead of the log wins and is adopted on the next append", async () => {
    const dir = await makeTempDir("replay-legacy-ahead-");
    const logged = RunLedgerEntrySchema.parse({
      runId: "legacy-2",
      trigger: { kind: "manual" },
      outcome: "in_progress",
      updatedAt: "2026-12-01T00:00:00Z",
      createdAt: "2026-12-01T00:00:00Z",
    });
    // Engine before replay logged bare snapshots, wrote this cache first, then
    // stopped before its log append.
    await writeFile(ledgerJsonlPath(dir), `${JSON.stringify(logged)}\n`);
    await mkdir(runEntriesDir(dir), { recursive: true });
    const ahead = {
      ...logged,
      updatedAt: "2026-12-01T00:05:00Z",
      steps: [{ name: "old", status: "succeeded" as const }],
    };
    await writeFile(runEntryPath("legacy-2", dir), JSON.stringify(ahead));

    expect(await getRun("legacy-2", dir)).toEqual(ahead);
    expect((await listRuns(dir)).find((r) => r.runId === "legacy-2")).toEqual(ahead);

    await appendRun("legacy-2", { steps: [{ name: "new", status: "succeeded" }] }, dir);
    expect(await logLines(dir)).toHaveLength(3);
    await rm(runEntryPath("legacy-2", dir));
    expect((await getRun("legacy-2", dir))?.steps.map((s) => s.name)).toEqual(["old", "new"]);
  });

  test("once a run is written by this version, a cache the log never reached cannot override it", async () => {
    const dir = await makeTempDir("replay-migrated-");
    await recordRun(
      { runId: "replaced", trigger: { kind: "manual" }, outcome: "succeeded", summary: "new" },
      dir,
    );
    const committed = await getRun("replaced", dir);
    if (!committed) throw new Error("run was not recorded");
    // A stale cache, as if the refresh after the replacement had failed.
    await writeFile(
      runEntryPath("replaced", dir),
      JSON.stringify({ ...committed, summary: "stale", outcome: "failed" }),
    );

    expect(await getRun("replaced", dir)).toEqual(committed);
    expect((await listRuns(dir))[0]).toEqual(committed);
    const next = await appendRun(
      "replaced",
      { steps: [{ name: "after", status: "succeeded" }] },
      dir,
    );
    expect(next.summary).toBe("new");
    expect(next.outcome).toBe("succeeded");
    expect(await logLines(dir)).toHaveLength(2);
  });

  test("a run only an older writer cached is adopted into the log", async () => {
    const dir = await makeTempDir("replay-legacy-");
    await recordRun({ runId: "other", trigger: { kind: "manual" }, outcome: "succeeded" }, dir);
    await writeFile(
      runEntryPath("legacy-1", dir),
      JSON.stringify({
        schemaVersion: 1,
        runId: "legacy-1",
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
        trigger: { kind: "manual" },
        steps: [{ name: "old", status: "succeeded" }],
        proofReceipts: [],
        artifacts: [],
        outcome: "in_progress",
      }),
    );
    expect((await listRuns(dir)).map((r) => r.runId).sort()).toEqual(["legacy-1", "other"]);

    await appendRun("legacy-1", { steps: [{ name: "new", status: "succeeded" }] }, dir);
    await rm(runEntryPath("legacy-1", dir));
    expect((await getRun("legacy-1", dir))?.steps.map((s) => s.name)).toEqual(["old", "new"]);
  });

  test("a different payload for an existing attempt event is rejected and not recorded", async () => {
    const dir = await makeTempDir("replay-conflict-");
    await deliver(dir);
    const before = await logLines(dir);
    const first = HISTORY[0];
    if (!first) throw new Error("fixture has no events");

    await expect(
      appendRun(
        RUN_ID,
        { ...first.patch, usage: { inputTokens: 999, outputTokens: 0, cachedTokens: 0 } },
        dir,
        first.identity,
      ),
    ).rejects.toBeInstanceOf(RunEventConflictError);
    expect(await logLines(dir)).toEqual(before);
    expect(summarizeRuns(await listRuns(dir))).toEqual(await cleanSummary());
  });

  test("event envelopes carry identity and a digest only, and refuse secret-shaped attempts", async () => {
    const dir = await makeTempDir("replay-envelope-");
    await deliver(dir, HISTORY.slice(0, 1));
    const event = JSON.parse((await logLines(dir))[0] ?? "");
    expect(Object.keys(event).sort()).toEqual(
      [
        "digest",
        "eventId",
        "identity",
        "patch",
        "patchSha256",
        "record",
        "runId",
        "schemaVersion",
      ].sort(),
    );
    expect(event.eventId).toBe(`${RUN_ID}/bp-1:verify:1/usage`);

    const fakeGhToken = ["ghp", "1234567890abcdefghijklmnop"].join("_");
    await expect(
      appendRun(RUN_ID, { outcome: "failed" }, dir, { attemptId: fakeGhToken, type: "usage" }),
    ).rejects.toThrow(/unsafe attemptId/);
  });
});

describe("proof.ts attempt identity", () => {
  test("one proof event per attempt; a new attempt counts again", async () => {
    const fixture = await makeTempDir("replay-proof-fixture-");
    const ledgerDir = await makeTempDir("replay-proof-store-");
    await writeFile(join(fixture, "pass.js"), "process.exit(0);\n");
    await writeFile(
      join(fixture, "package.json"),
      JSON.stringify({ name: "proof-fixture", scripts: { typecheck: "bun pass.js" } }),
    );
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.startsWith("ENGINE_RUN_")) env[k] = v;
    }
    const proof = async (attempt: string) => {
      const p = Bun.spawn(
        ["bun", PROOF_CLI, "--run-id", "proof-attempts", "--ledger-dir", ledgerDir],
        {
          cwd: fixture,
          env: { ...env, ENGINE_RUN_ATTEMPT_ID: attempt },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      return { code: await p.exited, stderr: await new Response(p.stderr).text() };
    };

    expect((await proof("bp-2:verify:1")).code).toBe(0);
    const rerun = await proof("bp-2:verify:1");
    expect(rerun.code).toBe(0);
    expect(rerun.stderr).toContain("already recorded with a different payload");
    expect((await getRun("proof-attempts", ledgerDir))?.proofReceipts).toHaveLength(1);

    expect((await proof("bp-2:verify:2")).code).toBe(0);
    const run = await getRun("proof-attempts", ledgerDir);
    expect(run?.proofReceipts).toHaveLength(2);
    expect(run?.steps).toHaveLength(2);

    const malformed = await proof("not valid/attempt");
    expect(malformed.code).toBe(0);
    expect(malformed.stderr).toContain("ignoring ENGINE_RUN_ATTEMPT_ID");
    expect((await getRun("proof-attempts", ledgerDir))?.proofReceipts).toHaveLength(3);
  });
});

function makeSyntheticEventLine(
  runId: string,
  index: number,
  extra?: Partial<RunLedgerEventPatch>,
): string {
  const ts = new Date(Date.parse("2026-12-20T00:00:00Z") + index * 1000).toISOString();
  const patch: RunLedgerEventPatch = {
    updatedAt: ts,
    steps: [{ name: `step-${index}`, status: "succeeded", durationMs: 10 + (index % 50) }],
    proofReceipts: [{ gate: "test", verdict: "pass", command: "bun test", recordedAt: ts }],
    artifacts: [{ kind: "log", path: `logs/${runId}-${index}.log` }],
    usage: {
      inputTokens: 100,
      outputTokens: 25,
      cachedTokens: 50,
      wallClockMs: 10,
      costUsd: 0.001,
      models: [
        {
          provider: "anthropic",
          model: "claude-opus-5-5",
          inputTokens: 100,
          outputTokens: 25,
          cachedTokens: 50,
          costUsd: 0.001,
        },
      ],
    },
    ...extra,
  };
  const identity: RunEventIdentity = { attemptId: `${runId}:a-${index}:1`, type: "usage" };
  return JSON.stringify({
    record: "event",
    schemaVersion: 2,
    eventId: runEventId(runId, identity),
    runId,
    identity,
    digest: patchDigest(patch),
    patchSha256: patchSha256(patch),
    patch,
  });
}

describe("checkpoint integrity, tail replay, and scale", () => {
  test("marathon run (400 events in 1 run) and large ledger (5,000 lines) match full byte-0 replay", async () => {
    // 1. Marathon run: 400 events on a single run
    const marathonDir = await makeTempDir("replay-marathon-");
    const marathonLines = Array.from({ length: 400 }, (_, i) =>
      makeSyntheticEventLine("marathon-1", i, {
        ...(i === 0 ? { trigger: { kind: "issue", ref: "OSS-900" }, repo: "engine" } : {}),
        ...(i === 399 ? { outcome: "succeeded" } : {}),
        metadata: { [`k${i}`]: i },
      }),
    );
    await writeFile(ledgerJsonlPath(marathonDir), `${marathonLines.join("\n")}\n`);

    const marathonRun = await getRun("marathon-1", marathonDir);
    expect(marathonRun).not.toBeNull();
    expect(marathonRun?.steps).toHaveLength(400);
    expect(marathonRun?.proofReceipts).toHaveLength(400);
    expect(marathonRun?.artifacts).toHaveLength(400);
    expect(marathonRun?.usage?.inputTokens).toBe(40_000);
    expect(marathonRun?.usage?.outputTokens).toBe(10_000);
    expect(marathonRun?.usage?.cachedTokens).toBe(20_000);
    expect(marathonRun?.usage?.models).toHaveLength(1);
    expect(marathonRun?.usage?.models[0]?.inputTokens).toBe(40_000);
    expect(marathonRun?.outcome).toBe("succeeded");
    expect(Object.keys(marathonRun?.metadata ?? {})).toHaveLength(400);

    // Warm read via checkpoint matches full replay identically
    const fullMarathon = replayRecords(
      parseLedgerText(await readFile(ledgerJsonlPath(marathonDir), "utf8")).records,
    );
    expect(await getRun("marathon-1", marathonDir)).toEqual(
      fullMarathon.runs.get("marathon-1") ?? null,
    );

    // 2. Large ledger: 500 runs x 10 events = 5,000 lines
    const largeDir = await makeTempDir("replay-5k-");
    const lines5k: string[] = [];
    for (let r = 0; r < 500; r++) {
      const id = `run-${String(r).padStart(4, "0")}`;
      for (let e = 0; e < 10; e++) {
        lines5k.push(
          makeSyntheticEventLine(id, r * 10 + e, {
            ...(e === 0 ? { trigger: { kind: "pr", ref: `#${r}` } } : {}),
            ...(e === 9 ? { outcome: "succeeded" } : {}),
          }),
        );
      }
    }
    await writeFile(ledgerJsonlPath(largeDir), `${lines5k.join("\n")}\n`);

    const listed = await listRuns(largeDir);
    expect(listed).toHaveLength(500);
    expect(listed[0]?.runId).toBe("run-0499");
    expect(listed.at(-1)?.runId).toBe("run-0000");

    // Incremental append on top of 5,000-line checkpointed ledger
    const appended = await appendRun(
      "run-0250",
      {
        steps: [{ name: "extra", status: "succeeded" }],
        usage: { inputTokens: 7, outputTokens: 3, cachedTokens: 0 },
      },
      largeDir,
    );
    expect(appended.steps).toHaveLength(11);
    expect(appended.usage?.inputTokens).toBe(1007);

    // Record a brand new run on top of 5,000-line checkpointed ledger
    await recordRun(
      { runId: "run-new-5001", trigger: { kind: "manual" }, outcome: "succeeded" },
      largeDir,
    );
    expect(await listRuns(largeDir)).toHaveLength(501);
    expect((await getRun("run-0250", largeDir))?.steps).toHaveLength(11);
    expect((await getRun("run-new-5001", largeDir))?.outcome).toBe("succeeded");
  });

  test("same-length middle-byte tamper (writeFile and in-place pwrite) still throws RunLedgerDamagedError", async () => {
    const dir = await makeTempDir("replay-tamper-same-len-");
    await deliver(dir);
    // Warm the checkpoint on disk and in memory
    expect((await getRun(RUN_ID, dir))?.outcome).toBe("succeeded");

    // 1. Overwrite with writeFile keeping the exact byte length (flip 1 byte inside line 2)
    const original = await readFile(ledgerJsonlPath(dir));
    const firstNl = original.indexOf(0x0a);
    const secondNl = original.indexOf(0x0a, firstNl + 1);
    const mid = Math.floor((firstNl + 1 + secondNl) / 2);
    const tampered = Buffer.from(original);
    tampered[mid] = tampered[mid] === 0x78 ? 0x79 : 0x78;
    expect(tampered.length).toBe(original.length);
    await writeFile(ledgerJsonlPath(dir), tampered);

    await expect(getRun(RUN_ID, dir)).rejects.toBeInstanceOf(RunLedgerDamagedError);
    await expect(listRuns(dir)).rejects.toBeInstanceOf(RunLedgerDamagedError);
    await expect(appendRun(RUN_ID, { outcome: "failed" }, dir)).rejects.toBeInstanceOf(
      RunLedgerDamagedError,
    );

    // 2. Restore clean ledger, warm checkpoint again, then tamper 1 byte in-place via pwrite
    await writeFile(ledgerJsonlPath(dir), original);
    expect((await getRun(RUN_ID, dir))?.outcome).toBe("succeeded");
    const fh = await open(ledgerJsonlPath(dir), "r+");
    try {
      const replacement = Buffer.from([original[mid] === 0x7a ? 0x79 : 0x7a]);
      await fh.write(replacement, 0, 1, mid);
    } finally {
      await fh.close();
    }
    await expect(getRun(RUN_ID, dir)).rejects.toBeInstanceOf(RunLedgerDamagedError);
  });

  test("prefix tamper combined with external append fails prefix digest check and throws RunLedgerDamagedError", async () => {
    const dir = await makeTempDir("replay-tamper-plus-append-");
    await deliver(dir);
    expect((await getRun(RUN_ID, dir))?.outcome).toBe("succeeded");

    const original = await readFile(ledgerJsonlPath(dir));
    const tampered = Buffer.from(original);
    const targetIdx = original.indexOf(Buffer.from('"verify"'));
    expect(targetIdx).toBeGreaterThan(0);
    tampered[targetIdx + 1] = 0x58; // 'v' -> 'X' inside committed prefix
    const extraLine = `${makeSyntheticEventLine(RUN_ID, 999)}\n`;
    await writeFile(ledgerJsonlPath(dir), Buffer.concat([tampered, Buffer.from(extraLine)]));

    await expect(getRun(RUN_ID, dir)).rejects.toBeInstanceOf(RunLedgerDamagedError);
    await expect(listRuns(dir)).rejects.toBeInstanceOf(RunLedgerDamagedError);
  });

  test("corrupted, truncated, or stale ledger.checkpoint.json falls back cleanly to full replay", async () => {
    const dir = await makeTempDir("replay-bad-checkpoint-");
    await deliver(dir);
    const expected = await getRun(RUN_ID, dir);
    const badCheckpoints = [
      "{truncated json",
      "null",
      "[]",
      JSON.stringify({ version: 999 }),
      JSON.stringify({
        version: 1,
        dev: "1",
        ino: "2",
        mtimeNs: "3",
        ctimeNs: "4",
        byteOffset: 10,
        lineCount: 1,
        blockChainHash: "0".repeat(64),
        tailBytes: "bad-length",
        runs: [],
        events: [],
        migrated: [],
      }),
      JSON.stringify({
        version: 1,
        dev: "not-a-bigint",
        ino: "2",
        mtimeNs: "3",
        ctimeNs: "4",
        byteOffset: 0,
        lineCount: 0,
        blockChainHash: "0".repeat(64),
        tailBytes: "",
        runs: [],
        events: [],
        migrated: [],
      }),
    ];

    const sourceLedger = await readFile(ledgerJsonlPath(dir));
    for (const content of badCheckpoints) {
      const freshDir = await makeTempDir("replay-bad-cp-disk-");
      await writeFile(ledgerJsonlPath(freshDir), sourceLedger);
      await writeFile(ledgerCheckpointPath(freshDir), content);
      expect(await getRun(RUN_ID, freshDir)).toEqual(expected);
      // Verify a valid checkpoint was rebuilt on disk after fallback
      const rebuilt = JSON.parse(await readFile(ledgerCheckpointPath(freshDir), "utf8")) as {
        version: number;
        lineCount: number;
      };
      expect(rebuilt.version).toBe(1);
      expect(rebuilt.lineCount).toBe(HISTORY.length);
    }

    // Stale checkpoint from an earlier shorter ledger (shrink simulation)
    const dirShrink = await makeTempDir("replay-shrink-");
    await deliver(dirShrink);
    const fullLines = await logLines(dirShrink);
    await writeFile(ledgerJsonlPath(dirShrink), `${fullLines.slice(0, 2).join("\n")}\n`);
    const shrunk = await getRun(RUN_ID, dirShrink);
    expect(shrunk?.steps).toHaveLength(2);
    expect(shrunk?.outcome).toBe("in_progress");
  });

  test("external append without updating checkpoint replays only the tail and matches full replay", async () => {
    const dir = await makeTempDir("replay-ext-append-");
    // Write enough lines to cross multiple 4 KiB hash blocks
    const initialLines = Array.from({ length: 25 }, (_, i) =>
      makeSyntheticEventLine("ext-run", i, {
        ...(i === 0
          ? { trigger: { kind: "issue", ref: "OSS-901" }, summary: "utf8 — ✓ 日本語" }
          : {}),
      }),
    );
    await writeFile(ledgerJsonlPath(dir), `${initialLines.join("\n")}\n`);
    const initial = await getRun("ext-run", dir);
    expect(initial?.steps).toHaveLength(25);

    const cpBefore = JSON.parse(await readFile(ledgerCheckpointPath(dir), "utf8")) as {
      byteOffset: number;
      lineCount: number;
    };
    expect(cpBefore.lineCount).toBe(25);
    expect(cpBefore.byteOffset).toBeGreaterThan(8192);

    // External writer appends 5 more lines + a truncated incomplete trailing fragment
    const tailLines = Array.from({ length: 5 }, (_, i) =>
      makeSyntheticEventLine("ext-run", 25 + i, {
        summary: `tail-${i} — ✗`,
        ...(i === 4 ? { outcome: "succeeded" } : {}),
      }),
    );
    await appendFile(
      ledgerJsonlPath(dir),
      `${tailLines.join("\n")}\n{"record":"event","truncated":`,
    );

    const afterTail = await getRun("ext-run", dir);
    const fullFromZero = replayRecords(
      parseLedgerText(await readFile(ledgerJsonlPath(dir), "utf8")).records,
    );
    expect(afterTail).toEqual(fullFromZero.runs.get("ext-run") ?? null);
    expect(afterTail?.steps).toHaveLength(30);
    expect(afterTail?.outcome).toBe("succeeded");

    // Next appendRun truncates the torn tail and advances the checkpoint cleanly
    const appended = await appendRun(
      "ext-run",
      { steps: [{ name: "after-repair", status: "succeeded" }] },
      dir,
    );
    expect(appended.steps).toHaveLength(31);
    const rawAfterRepair = await readFile(ledgerJsonlPath(dir), "utf8");
    expect(rawAfterRepair.endsWith("\n")).toBe(true);
    expect(rawAfterRepair).not.toContain('"truncated"');

    // External append of a damaged line in the tail reports the exact global line number
    await appendFile(ledgerJsonlPath(dir), "{not valid json\n");
    await expect(getRun("ext-run", dir)).rejects.toThrow(/damaged at line 32/);
  });

  test("caller mutations to returned runs do not corrupt the cached checkpoint state", async () => {
    const dir = await makeTempDir("replay-immutability-");
    await deliver(dir);
    const got = await getRun(RUN_ID, dir);
    expect(got).not.toBeNull();
    got?.steps.push({ name: "mutated", status: "failed" });
    if (got) got.outcome = "cancelled";

    const state = await replayLedger(dir);
    state.runs.delete(RUN_ID);
    state.events.clear();

    const listed = await listRuns(dir);
    listed[0]?.steps.push({ name: "mutated-list", status: "failed" });

    const clean = await getRun(RUN_ID, dir);
    expect(clean?.steps).toHaveLength(3);
    expect(clean?.outcome).toBe("succeeded");
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reads succeed in a read-only ledger directory where no checkpoint can be written",
    async () => {
      const dir = await makeTempDir("replay-readonly-");
      await deliver(dir);
      await rm(ledgerCheckpointPath(dir), { force: true });
      await chmod(dir, 0o500);
      try {
        expect((await getRun(RUN_ID, dir))?.outcome).toBe("succeeded");
        expect(await listRuns(dir)).toHaveLength(1);
      } finally {
        await chmod(dir, 0o700);
      }
    },
  );
});
