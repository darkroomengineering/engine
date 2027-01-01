import { expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendEvent,
  appendEvents,
  gate,
  type Ledger,
  LedgerError,
  type LedgerEvent,
  programaExport,
  readLedger,
  type ReviewContext,
} from "../src/lib/review-findings.ts";

const ctx: ReviewContext = {
  project: "a".repeat(64),
  revision: "b".repeat(40),
  diffDigest: "c".repeat(64),
  policy: "d".repeat(64),
  author: "claude",
  excluded: [],
};
const a = "1".repeat(64);
const b = "2".repeat(64);
const c = "3".repeat(64);
const base = {
  v: 1 as const,
  at: "2026-12-17T12:00:00.000Z",
  project: ctx.project,
  revision: ctx.revision,
  diffDigest: ctx.diffDigest,
  policy: ctx.policy,
  findingId: a,
  actor: { family: "codex" as const, model: "reviewer" },
  evidence: [{ kind: "test" as const, ref: "fixture", text: "verified by replay" }],
};
const observed: LedgerEvent = {
  ...base,
  kind: "observed",
  rule: "integrity",
  path: "example.ts",
  line: 5,
  severity: "critical",
  title: "Lost data",
  author: ctx.author,
  excluded: [],
};
const claim: LedgerEvent = {
  ...base,
  kind: "fix-claimed",
  actor: { family: ctx.author, model: "writer" },
};
const verified: LedgerEvent = { ...base, kind: "fix-verified" };
const confirmed: Extract<LedgerEvent, { kind: "verdict" }> = {
  ...base,
  kind: "verdict",
  verdict: "confirmed",
  reason: "still reproducible",
};

async function replay(...events: LedgerEvent[]) {
  const dir = await mkdtemp(join(tmpdir(), "review-integrity-"));
  try {
    const file = join(dir, `${ctx.project}.jsonl`);
    if (events.length) await writeFile(file, events.map((e) => JSON.stringify(e)).join("\n"));
    else await mkdir(file);
    return await readLedger(ctx.project, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("only the independently verified revision clears a critical finding", async () => {
  expect(gate(await replay(observed), ctx).pass).toBe(false);
  const ledger = await replay(observed, claim, verified);
  expect(gate(ledger, ctx).pass).toBe(true);
  expect(gate(ledger, { ...ctx, revision: "e".repeat(40) }).pass).toBe(false);
});

test("a directory at the ledger path is not a fresh project", async () => {
  expect(gate(await replay(), ctx)).toMatchObject({ integrity: "damaged", pass: false });
});

test("an independent decision never carries to another policy or project", async () => {
  const ledger = await replay(observed, claim, verified);
  expect(gate(ledger, { ...ctx, policy: "f".repeat(64) }).pass).toBe(false);
  const project = "f".repeat(64);
  const other = { ...ledger, events: [...ledger.events, { ...observed, project }] };
  expect(gate(other, { ...ctx, project }).pass).toBe(false);
  expect(
    gate(await replay(observed, { ...confirmed, verdict: "disputed", evidence: [] }), ctx).pass,
  ).toBe(false);
  expect(
    (await replay(observed, { ...confirmed, verdict: "refuted", reason: " " })).integrity,
  ).toBe("damaged");
});

test("Programa can recover the full finding ID from the synthetic summary", async () => {
  const ledger = await replay(observed, claim, verified, { ...observed, line: 14 });
  const expected = await Bun.file(
    join(import.meta.dir, "fixtures/review-findings.sample.json"),
  ).json();
  const summary = programaExport(ledger, ctx, new Date(base.at));
  expect(summary).toEqual(expected);
  expect(summary.findings[0]?.id).toBe(observed.findingId);
});

test("current verdicts and claims take precedence over old clearance", async () => {
  const revision = "f".repeat(40);
  const current = { ...ctx, revision };
  const previous = [observed, claim, verified];
  const status = async (...events: LedgerEvent[]) =>
    gate(await replay(...previous, ...events), current).blockers[0]?.status;
  expect(await status()).toBe("stale-clearance");
  expect(await status({ ...claim, revision })).toBe("fix-claimed");
  expect(await status({ ...confirmed, revision })).toBe("confirmed");
});

test("the same rule spelling preserves the ledger and nonfinite limits use the default", async () => {
  const ledger = await replay(observed, { ...observed, rule: "  INTEGRITY " });
  expect(ledger.integrity).toBe("ok");
  const now = new Date(base.at);
  expect(programaExport(ledger, ctx, now, Number.NaN)).toEqual(programaExport(ledger, ctx, now));
});

test("replay requires a claim before verification", async () => {
  expect(gate(await replay(observed, verified), ctx)).toMatchObject({
    integrity: "damaged",
    pass: false,
  });
});

test("a second claim cannot erase the first claimant's involvement", async () => {
  const first = { ...claim, actor: verified.actor };
  const ledger = await replay(observed, first, claim, verified);
  expect(ledger.integrity).toBe("damaged");
  expect(gate(ledger, ctx).pass).toBe(false);
});

test("reviewer exclusions from later observations apply during replay", async () => {
  const ledger = await replay(observed, { ...observed, excluded: ["codex"] }, claim, verified);
  expect(ledger.integrity).toBe("damaged");
});

test("appending to a complete final record without a newline preserves both records", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-integrity-"));
  try {
    await writeFile(join(dir, `${ctx.project}.jsonl`), JSON.stringify(observed));
    await appendEvent(claim, dir);
    expect(await readLedger(ctx.project, dir)).toEqual({
      integrity: "ok",
      events: [observed, claim],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a refutation needs more than whitespace for evidence", async () => {
  const refuted = { ...confirmed, verdict: "refuted" as const };
  expect(gate(await replay(observed, refuted), ctx).pass).toBe(true);
  const blank = { ...refuted, evidence: [{ kind: "test" as const, ref: "fixture", text: " \t " }] };
  expect(gate(await replay(observed, blank), ctx)).toMatchObject({
    integrity: "damaged",
    pass: false,
  });
});

function supersede(findingId: string, supersededBy: string): LedgerEvent {
  return { ...confirmed, findingId, verdict: "superseded", supersededBy, reason: "Same cause" };
}

test("a finding cannot supersede itself", async () => {
  expect(gate(await replay(observed, supersede(a, a)), ctx)).toMatchObject({
    integrity: "damaged",
    pass: false,
  });
});

test("a supersession cycle cannot clear every blocker even when its edges arrive out of order", async () => {
  const chain = [
    observed,
    { ...observed, findingId: b, line: 6 },
    { ...observed, findingId: c, line: 7 },
    supersede(b, c),
    supersede(a, b),
  ];
  const open = gate(await replay(...chain), ctx);
  expect(open.integrity).toBe("ok");
  expect(open.blockers.map((blocker) => blocker.id)).toEqual([c]);
  expect(gate(await replay(...chain, supersede(c, a)), ctx)).toMatchObject({
    integrity: "damaged",
    pass: false,
  });
});

test("confirmation on the same revision conflicts with a verified fix", async () => {
  const result = gate(await replay(observed, claim, verified, confirmed), ctx);
  expect(result.pass).toBe(false);
  expect(result.blockers[0]?.status).toBe("conflicted");
});

test("moving the line and lowering severity cannot silently resolve a critical finding", async () => {
  const ledger = await replay(observed, { ...observed, line: 8, severity: "suggestion" });
  expect(gate(ledger, ctx)).toMatchObject({ integrity: "ok", pass: false });
});

test("Programa rejects free text in each exported identifier", async () => {
  const ledger = await replay(observed);
  const now = new Date(base.at);
  expect(programaExport(ledger, ctx, now).pass).toBe(false);
  for (const field of ["project", "revision", "diffDigest"]) {
    expect(() => programaExport(ledger, { ...ctx, [field]: "private text" }, now)).toThrow(
      /invalid review context/i,
    );
  }
});

test("local CLI survives a worktree handoff, a verified fix and a regression", async () => {
  const home = await mkdtemp(join(tmpdir(), "review-handoff-"));
  const repo = join(home, "source");
  const other = join(home, "other");
  const env = {
    HOME: home,
    USERPROFILE: home,
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env, stdio: "pipe" });
  const cli = (cwd: string, input?: unknown, ...extra: string[]) => {
    const result = spawnSync(
      process.execPath,
      [
        "--no-env-file",
        join(import.meta.dir, "../src/scripts/independent-review.ts"),
        input ? "record" : "findings",
        "--author",
        "claude",
        ...extra,
        ...(extra.includes("--commit") ? [] : ["--staged"]),
      ],
      { cwd, env, encoding: "utf8", input: input ? JSON.stringify(input) : "" },
    );
    return { code: result.status, output: result.stdout.trim(), error: result.stderr };
  };
  const actor = base.actor;
  const evidence = base.evidence;
  try {
    await mkdir(repo);
    git(repo, "init", "-q");
    await writeFile(join(repo, "example.ts"), "original\n");
    git(repo, "add", "example.ts");
    git(
      repo,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    git(repo, "worktree", "add", "--detach", other, "HEAD");
    for (const cwd of [repo, other]) {
      await writeFile(join(cwd, "example.ts"), "change\n");
      git(cwd, "add", "example.ts");
    }
    const observation = {
      kind: "observed",
      rule: "scope",
      path: "example.ts",
      anchor: "change",
      line: 1,
      title: "Local detail",
      severity: "critical",
      actor,
      evidence,
    };
    expect(cli(repo, observation).error).toContain("opt-in");
    git(repo, "config", "--local", "darkroom.reviewReuse", "public");
    const saved = cli(repo, { ...observation, sourceRevision: "a".repeat(40) });
    expect(saved.code, saved.error).toBe(0);
    const findingId = JSON.parse(saved.output).findingId;
    const open = cli(other);
    expect(open.code).toBe(1);
    expect(open.output).not.toMatch(/Local detail|example\.ts|verified by replay/);
    expect(JSON.parse(open.output).totals.blocking).toBe(1);
    const detail = cli(other, undefined, "--detail", findingId);
    expect(detail.code, detail.error).toBe(0);
    const record = JSON.parse(detail.output);
    expect(record.project).toBe(JSON.parse(open.output).project);
    expect(record.history[0]).toMatchObject({ path: "example.ts", line: 1, refs: ["fixture"] });
    expect(record.history[0]).not.toHaveProperty("sourceRevision");
    expect(detail.output).not.toMatch(/Local detail|verified by replay/);
    expect(cli(repo, undefined, "--detail", "bad").output).toBe("");
    expect(cli(repo, undefined, "--detail", "0".repeat(64)).output).toBe("");
    expect(cli(other, { kind: "fix-claimed", actor: claim.actor, evidence, findingId }).code).toBe(
      0,
    );
    const verification = { kind: "fix-verified", actor, evidence, findingId };
    expect(cli(other, verification, "--exclude", "codex").code).toBe(1);
    expect(cli(other, verification).code).toBe(0);
    expect(cli(repo).code).toBe(0);
    expect(cli(repo, undefined, "--exclude", "codex").code).toBe(1);
    await writeFile(join(other, "example.ts"), "changed again\n");
    git(other, "add", "example.ts");
    expect(cli(other).code).toBe(1);
    expect(cli(other, { ...observation, line: 2 }).code).toBe(0);
    const result = JSON.parse(cli(other).output);
    expect(result.totals.regressions).toBe(1);
    expect(result.totals.blocking).toBe(1);
    const unsafe = cli(repo, { ...observation, path: "../outside" });
    expect(unsafe.code).toBe(0);
    expect(cli(repo, undefined, "--detail", JSON.parse(unsafe.output).findingId).output).toBe("");
    expect(cli(repo, undefined, "--detail", findingId, "--detail", findingId).code).toBe(2);
    git(
      repo,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "sample change",
    );
    const sha = git(repo, "rev-parse", "HEAD").toString().trim();
    expect(cli(repo, observation, "--commit", sha).code).toBe(0);
    const committed = cli(repo, undefined, "--commit", sha, "--detail", findingId);
    expect(JSON.parse(committed.output).history.at(-1).sourceRevision).toBe(sha);
    git(repo, "config", "--unset", "darkroom.reviewReuse");
    expect(cli(repo).output).toBe("");
    expect(cli(repo, undefined, "--detail", findingId).output).toBe("");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

test("appendEvents batch of 150 events matches 150 sequential appendEvent calls byte-for-byte", async () => {
  const dirSeq = await mkdtemp(join(tmpdir(), "review-batch-seq-"));
  const dirBatch = await mkdtemp(join(tmpdir(), "review-batch-one-"));
  try {
    const batch: LedgerEvent[] = [];
    for (let i = 0; i < 50; i++) {
      const id = i.toString(16).padStart(64, "0");
      const obs: LedgerEvent = {
        ...observed,
        findingId: id,
        line: i + 1,
        at: `2026-12-17T12:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      };
      const cl: LedgerEvent = {
        ...claim,
        findingId: id,
        at: `2026-12-17T13:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      };
      const ver: LedgerEvent = {
        ...verified,
        findingId: id,
        at: `2026-12-17T14:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      };
      batch.push(obs, cl, ver);
    }
    expect(batch.length).toBe(150);

    for (const ev of batch) {
      await appendEvent(ev, dirSeq);
    }
    const appended = await appendEvents(batch, dirBatch);
    expect(appended).toEqual(batch);

    const seqBytes = await readFile(join(dirSeq, `${ctx.project}.jsonl`));
    const batchBytes = await readFile(join(dirBatch, `${ctx.project}.jsonl`));
    expect(batchBytes.equals(seqBytes)).toBe(true);

    expect(await readLedger(ctx.project, dirBatch)).toEqual(await readLedger(ctx.project, dirSeq));
  } finally {
    await rm(dirSeq, { recursive: true, force: true });
    await rm(dirBatch, { recursive: true, force: true });
  }
});

test("appendEvents rejects invalid schema or domain event atomically without partial writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-batch-atomic-"));
  const file = join(dir, `${ctx.project}.jsonl`);
  try {
    // Seed one valid observation without a trailing newline
    await writeFile(file, JSON.stringify(observed));
    const before = await readFile(file, "utf8");

    // Schema error on item #2 leaves ledger untouched
    await expect(appendEvents([claim, { kind: "observed" }], dir)).rejects.toBeInstanceOf(
      LedgerError,
    );
    expect(await readFile(file, "utf8")).toBe(before);

    // Domain error on item #2 (verify without claim on finding b) leaves ledger untouched
    const obsB: LedgerEvent = { ...observed, findingId: b, line: 9 };
    const badVerifyB: LedgerEvent = { ...verified, findingId: b };
    await expect(appendEvents([obsB, badVerifyB], dir)).rejects.toThrow(
      /exact fix revision and diff/i,
    );
    expect(await readFile(file, "utf8")).toBe(before);

    // Mixed projects rejected before writing
    await expect(
      appendEvents([claim, { ...observed, project: "f".repeat(64) }], dir),
    ).rejects.toThrow(/same project/i);
    expect(await readFile(file, "utf8")).toBe(before);

    // Valid batch appends cleanly with separator newline preserved
    await appendEvents([claim, verified], dir);
    expect(await readLedger(ctx.project, dir)).toEqual({
      integrity: "ok",
      events: [observed, claim, verified],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("programaExport reads ledger.events once (single deriveFindings pass)", async () => {
  const ledger = await replay(observed, claim, verified, { ...observed, line: 14 });
  let reads = 0;
  const tracked: Ledger = {
    integrity: ledger.integrity,
    get events() {
      reads++;
      return ledger.events;
    },
  };
  const now = new Date(base.at);
  const summary = programaExport(tracked, ctx, now);
  expect(reads).toBe(1);
  expect(summary).toEqual(programaExport(ledger, ctx, now));
});
