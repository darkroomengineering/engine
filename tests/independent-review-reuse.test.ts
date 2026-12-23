import { expect, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { replayLedger } from "../src/lib/run-ledger.ts";
import { envWithoutPath, prependTestPath } from "./support/portable-process.ts";
import {
  calls,
  CLI,
  type Fixture,
  MARKER,
  reused,
  run,
  start,
  storeFiles,
  until,
  useAgy,
  withFixture as withReuseFixture,
} from "./support/review-reuse.ts";

// Identical reviews from two worktrees of an opted-in repository share one
// provider call. Every provider here is a compiled fake `agy`.
const agy = useAgy();
const withFixture = (body: (fx: Fixture) => Promise<void>) => withReuseFixture(agy, body);

test("two simultaneous identical reviews from two worktrees call the provider once", async () => {
  await withFixture(async (fx) => {
    const slow = { AGY_DELAY_MS: "1500" };
    const [a, b] = await Promise.all([run(fx, fx.main, [], slow), run(fx, fx.worktree, [], slow)]);
    expect([a.exit, b.exit]).toEqual([0, 0]);
    expect(await calls(fx)).toBe(1);
    expect([a, b].filter((r) => reused(r.stdout))).toHaveLength(1);
    // The waiting request returns the original finding and attribution.
    const finding = (r: { stdout: string }) => r.stdout.split("\n\n").slice(1).join("\n\n");
    expect(finding(a)).toBe(finding(b));
    for (const r of [a, b]) expect(r.stdout).toStartWith("Provider: gemini\nModel: gemini-");
    // Only findings and attribution are stored: never the patch or the prompt.
    const [entry] = await storeFiles(fx, ".json");
    if (!entry) throw new Error("Expected a stored review.");
    const stored = await readFile(entry, "utf8");
    expect(stored).not.toContain(MARKER);
    expect(stored).not.toContain("independent code review");
    expect(await storeFiles(fx, ".claim")).toEqual([]);
  });
}, 60_000);

test("baseline: the same two requests with --fresh call the provider twice", async () => {
  await withFixture(async (fx) => {
    const slow = { AGY_DELAY_MS: "500" };
    const results = await Promise.all([
      run(fx, fx.main, ["--fresh"], slow),
      run(fx, fx.worktree, ["--fresh"], slow),
    ]);
    expect(results.map((r) => r.exit)).toEqual([0, 0]);
    expect(results.some((r) => reused(r.stdout))).toBe(false);
    expect(await calls(fx)).toBe(2);
  });
}, 60_000);

test("a later identical request reuses the stored review until --fresh replaces it", async () => {
  await withFixture(async (fx) => {
    const first = await run(fx, fx.main);
    const second = await run(fx, fx.worktree);
    expect(reused(first.stdout)).toBe(false);
    expect(reused(second.stdout)).toBe(true);
    expect(await calls(fx)).toBe(1);

    const forced = await run(fx, fx.worktree, ["--fresh"]);
    expect(forced.exit).toBe(0);
    expect(reused(forced.stdout)).toBe(false);
    expect(await calls(fx)).toBe(2);

    const after = await run(fx, fx.main);
    expect(reused(after.stdout)).toBe(true);
    expect(after.stdout.split("\n\n")[1]).toBe(forced.stdout.split("\n\n")[1]);
    expect(await calls(fx)).toBe(2);
  });
}, 60_000);

test("a changed diff, scope, model or author never reuses a review", async () => {
  await withFixture(async (fx) => {
    await run(fx, fx.main);
    expect(await calls(fx)).toBe(1);

    // A dirty, unstaged edit changes the reviewed bytes.
    await writeFile(join(fx.worktree, "lib.ts"), "export const answer = 43;\n");
    expect(reused((await run(fx, fx.worktree)).stdout)).toBe(false);
    expect(await calls(fx)).toBe(2);

    // --staged frames the same staged bytes with different instructions.
    expect(reused((await run(fx, fx.main, ["--staged"])).stdout)).toBe(false);
    expect(await calls(fx)).toBe(3);

    // Another reviewer model is another reviewer configuration.
    const model = { AGY_REVIEW_MODEL: "gemini-9-synthetic" };
    expect(reused((await run(fx, fx.main, [], model)).stdout)).toBe(false);
    expect(await calls(fx)).toBe(4);

    // Same reviewer and patch, but a Claude-authored change excluding Codex.
    const claudeAuthored = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        CLI,
        "review",
        "--author",
        "claude",
        "--exclude",
        "codex",
      ],
      {
        cwd: fx.main,
        env: {
          ...envWithoutPath(),
          PATH: prependTestPath(fx.bin),
          HOME: fx.home,
          USERPROFILE: fx.home,
          CC_SETTINGS_HOME: fx.home,
          REVIEW_TRACE: fx.trace,
        },
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    const stdout = await new Response(claudeAuthored.stdout).text();
    expect(await claudeAuthored.exited).toBe(0);
    expect(reused(stdout)).toBe(false);
    expect(await calls(fx)).toBe(5);
  });
}, 60_000);

test("a reviewer that is no longer available is not reused", async () => {
  await withFixture(async (fx) => {
    await run(fx, fx.main);
    // Only Git stays reachable, so a host install of agy can neither keep the
    // reviewer eligible nor receive a real request.
    const git = Bun.which("git");
    if (!git) throw new Error("git is required");
    const path = [agy.emptyBin, dirname(git)].join(delimiter);
    expect(Bun.which("agy", { PATH: path })).toBeNull();
    const revoked = await run(fx, fx.worktree, [], { PATH: path });
    expect(revoked.exit).toBe(1);
    expect(reused(revoked.stdout)).toBe(false);
    expect(revoked.stderr).toContain("agy is not installed");
    expect(await calls(fx)).toBe(1);
  });
}, 60_000);

test("an expired review is not reused", async () => {
  await withFixture(async (fx) => {
    await run(fx, fx.main);
    const [entry] = await storeFiles(fx, ".json");
    if (!entry) throw new Error("Expected a stored review.");
    const record = JSON.parse(await readFile(entry, "utf8"));
    record.createdAt = new Date(Date.now() - 31 * 60_000).toISOString();
    await writeFile(entry, JSON.stringify(record));
    expect(reused((await run(fx, fx.worktree)).stdout)).toBe(false);
    expect(await calls(fx)).toBe(2);
  });
}, 60_000);

test("a failed review is not stored, and a request waiting on it runs its own", async () => {
  await withFixture(async (fx) => {
    const failing = start(fx, fx.main, [], { AGY_FAIL: "1", AGY_DELAY_MS: "1000" });
    await until(async () => (await storeFiles(fx, ".claim")).length === 1);
    const waiting = start(fx, fx.worktree);
    const [failed, own] = await Promise.all([failing.done, waiting.done]);
    expect(failed.exit).toBe(1);
    expect(own.exit).toBe(0);
    expect(reused(own.stdout)).toBe(false);
    expect(await calls(fx)).toBe(2);
  });
}, 60_000);

// Raises SIGINT inside the review process once the test creates the trigger
// file. Bun raises the same event for Ctrl+C on Windows (its console control
// handler), where no other process can send a catchable signal: `kill` there
// is TerminateProcess. Every OS then checks the same graceful path.
const INTERRUPT_PRELOAD = `import { existsSync } from "node:fs";
const trigger = process.env.REVIEW_INTERRUPT_FILE;
const timer = setInterval(() => {
  if (!existsSync(trigger)) return;
  clearInterval(timer);
  process.emit("SIGINT", "SIGINT");
}, 10);
timer.unref();
`;

test("an interrupted review releases its claim and stores nothing", async () => {
  await withFixture(async (fx) => {
    const preload = join(fx.home, "interrupt.js");
    const trigger = join(fx.home, "interrupt-now");
    await writeFile(preload, INTERRUPT_PRELOAD);
    const leader = start(
      fx,
      fx.main,
      [],
      { AGY_DELAY_MS: "10000", REVIEW_INTERRUPT_FILE: trigger },
      ["--preload", preload],
    );
    await until(async () => (await calls(fx)) === 1);
    expect(await storeFiles(fx, ".claim")).toHaveLength(1);
    await writeFile(trigger, "");
    const stopped = await leader.done;
    expect(stopped.exit).toBe(130);
    expect(await storeFiles(fx, ".claim")).toEqual([]);
    expect(await storeFiles(fx, ".json")).toEqual([]);

    const next = await run(fx, fx.worktree);
    expect(next.exit).toBe(0);
    expect(reused(next.stdout)).toBe(false);
    expect(await calls(fx)).toBe(2);
  });
}, 60_000);

test("SIGTERM releases the claim where it is a signal, and a terminated claim is taken over", async () => {
  await withFixture(async (fx) => {
    const leader = start(fx, fx.main, [], { AGY_DELAY_MS: "10000" });
    await until(async () => (await calls(fx)) === 1);
    leader.proc.kill("SIGTERM");
    const stopped = await leader.done;
    const claims = await storeFiles(fx, ".claim");
    if (process.platform === "win32") {
      // Windows has no SIGTERM: Bun ends the process with TerminateProcess, so
      // no handler runs. The claim names a dead owner, which nothing waits on.
      expect(claims).toHaveLength(1);
      const claim = JSON.parse(await readFile(claims[0] ?? "", "utf8"));
      expect(claim.pid).toBe(leader.proc.pid);
      expect(() => process.kill(claim.pid, 0)).toThrow();
    } else {
      expect(stopped.exit).toBe(143);
      expect(claims).toEqual([]);
    }
    expect(await storeFiles(fx, ".json")).toEqual([]);

    const next = await run(fx, fx.worktree);
    expect(next.exit).toBe(0);
    expect(reused(next.stdout)).toBe(false);
    expect(await calls(fx)).toBe(2);
    expect(await storeFiles(fx, ".claim")).toEqual([]);
  });
}, 60_000);

test("a killed claimant does not block a waiting request", async () => {
  await withFixture(async (fx) => {
    const leader = start(fx, fx.main, [], { AGY_DELAY_MS: "10000" });
    await until(async () => (await calls(fx)) === 1);
    const waiting = start(fx, fx.worktree);
    leader.proc.kill("SIGKILL");
    await leader.done;
    const own = await waiting.done;
    expect(own.exit).toBe(0);
    expect(reused(own.stdout)).toBe(false);
    expect(await calls(fx)).toBe(2);
  });
}, 60_000);

test("an older review still in flight never overwrites a --fresh result", async () => {
  await withFixture(async (fx) => {
    const older = start(fx, fx.main, [], { AGY_DELAY_MS: "3000" });
    await until(async () => (await calls(fx)) === 1);
    const forced = await run(fx, fx.worktree, ["--fresh"]);
    expect(forced.exit).toBe(0);
    expect((await older.done).exit).toBe(0);
    expect(await calls(fx)).toBe(2);

    const after = await run(fx, fx.main);
    expect(reused(after.stdout)).toBe(true);
    expect(after.stdout.split("\n\n")[1]).toBe(forced.stdout.split("\n\n")[1]);
    expect(await calls(fx)).toBe(2);
  });
}, 60_000);

test("a store that cannot be created never blocks the review", async () => {
  await withFixture(async (fx) => {
    await mkdir(dirname(fx.store), { recursive: true });
    await writeFile(fx.store, "not a directory");
    const result = await run(fx, fx.main);
    expect(result.exit).toBe(0);
    expect(result.stdout).toStartWith("Provider: gemini\n");
    expect(result.stderr).toContain("Review reuse is unavailable");
    expect(await calls(fx)).toBe(1);
  });
}, 60_000);

// POSIX permissions only; root ignores them.
test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a store that cannot be written still returns the finished review",
  async () => {
    await withFixture(async (fx) => {
      const leader = start(fx, fx.main, [], { AGY_DELAY_MS: "1500" });
      await until(async () => (await storeFiles(fx, ".claim")).length === 1);
      await chmod(fx.store, 0o500);
      try {
        const result = await leader.done;
        expect(result.exit).toBe(0);
        expect(result.stdout).toContain("Finding from call ");
        expect(result.stderr).toContain("could not be stored for reuse");
      } finally {
        await chmod(fx.store, 0o700);
      }
    });
  },
  60_000,
);

// Run Ledger accounting, checked by replaying the log the CLI wrote.
const RUN_ID = "oss-408-review";
const ledger = (fx: Fixture) => ({
  ENGINE_RUN_LEDGER_RUN_ID: RUN_ID,
  ENGINE_RUN_LEDGER_DIR: join(fx.home, "run-ledger"),
});

async function reviewEvents(fx: Fixture): Promise<string[]> {
  const state = await replayLedger(join(fx.home, "run-ledger"));
  // Every event in the run counts, typed or not, so a stray charge is caught.
  return [...state.events.keys()].filter((id) => id.startsWith(`${RUN_ID}/`));
}

test("one review records one usage event, and a reuse records none", async () => {
  await withFixture(async (fx) => {
    const env = { ...ledger(fx), AGY_DELAY_MS: "1500" };
    const results = await Promise.all([run(fx, fx.main, [], env), run(fx, fx.worktree, [], env)]);
    expect(results.map((r) => r.exit)).toEqual([0, 0]);
    expect(await calls(fx)).toBe(1);
    const [event] = await reviewEvents(fx);
    expect(event).toMatch(/^oss-408-review\/review:[0-9a-f]{64}:[0-9a-f-]{36}\/review-usage$/);

    const later = await run(fx, fx.main, [], ledger(fx));
    expect(reused(later.stdout)).toBe(true);
    expect(await reviewEvents(fx)).toHaveLength(1);

    const state = await replayLedger(join(fx.home, "run-ledger"));
    const usage = state.runs.get(RUN_ID)?.usage;
    expect(usage?.models.map((m) => m.provider)).toEqual(["gemini"]);
    expect(usage?.wallClockMs).toBeGreaterThan(0);
  });
}, 60_000);

test("baseline: the same two requests with --fresh record two usage events", async () => {
  await withFixture(async (fx) => {
    const env = { ...ledger(fx), AGY_DELAY_MS: "500" };
    const results = await Promise.all([
      run(fx, fx.main, ["--fresh"], env),
      run(fx, fx.worktree, ["--fresh"], env),
    ]);
    expect(results.map((r) => r.exit)).toEqual([0, 0]);
    expect(await calls(fx)).toBe(2);
    expect(await reviewEvents(fx)).toHaveLength(2);
  });
}, 60_000);

test("a failed review records no usage, and an unusable ledger never blocks a review", async () => {
  await withFixture(async (fx) => {
    const failed = await run(fx, fx.main, [], { ...ledger(fx), AGY_FAIL: "1" });
    expect(failed.exit).toBe(1);
    expect(await reviewEvents(fx)).toEqual([]);

    const unsafe = await run(fx, fx.main, [], { ...ledger(fx), ENGINE_RUN_LEDGER_RUN_ID: "../x" });
    expect(unsafe.exit).toBe(0);
    expect(unsafe.stdout).toStartWith("Provider: gemini\n");
    expect(unsafe.stderr).toContain("could not be recorded in the Run Ledger");
  });
}, 60_000);

test("without a ledger run id, a review writes no ledger", async () => {
  await withFixture(async (fx) => {
    const result = await run(fx, fx.main, [], {
      ENGINE_RUN_LEDGER_DIR: join(fx.home, "run-ledger"),
    });
    expect(result.exit).toBe(0);
    expect(await readdir(join(fx.home, "run-ledger")).catch(() => [])).toEqual([]);
  });
}, 60_000);
