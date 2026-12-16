import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { replayLedger } from "../src/lib/run-ledger.ts";
import { envWithoutPath, prependTestPath } from "./support/portable-process.ts";

// Identical reviews from two worktrees share one provider call. Every provider
// here is a compiled fake `agy`; no real model CLI or user state is reachable.
const CLI = resolve(import.meta.dir, "../src/scripts/independent-review.ts");
const MARKER = "synthetic-change-marker";
// `--author codex --exclude claude` routes to Gemini only, through `agy`.
const ROUTE = ["review", "--author", "codex", "--exclude", "claude"];

let bin: string;
let emptyBin: string;
beforeAll(async () => {
  bin = await mkdtemp(join(tmpdir(), "cc-review-reuse-bin-"));
  emptyBin = await mkdtemp(join(tmpdir(), "cc-review-reuse-empty-"));
  const source = join(bin, "agy.js");
  await writeFile(
    source,
    `import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
await Bun.stdin.text();
appendFileSync(process.env.REVIEW_TRACE, JSON.stringify({ pid: process.pid }) + "\\n");
await Bun.sleep(Number(process.env.AGY_DELAY_MS ?? 0));
if (process.env.AGY_FAIL === "1") process.exit(3);
const model = args[args.indexOf("--model") + 1];
console.log(JSON.stringify({ event: "init", init: { model, permission_mode: "strict" } }));
console.log(JSON.stringify({
  event: "result",
  result: { status: "SUCCESS", response: "Finding from call " + process.pid },
}));
`,
  );
  const suffix = process.platform === "win32" ? ".exe" : "";
  const build = Bun.spawn(
    [process.execPath, "build", "--compile", source, "--outfile", join(bin, `agy${suffix}`)],
    { cwd: bin, stderr: "inherit" },
  );
  if ((await build.exited) !== 0) throw new Error("Failed to build the agy fixture");
}, 30_000);

afterAll(async () => {
  await rm(bin, { recursive: true, force: true });
  await rm(emptyBin, { recursive: true, force: true });
});

interface Fixture {
  home: string;
  main: string;
  worktree: string;
  trace: string;
  store: string;
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  const proc = Bun.spawn(
    [
      "git",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.org",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    {
      cwd,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  const stderr = await new Response(proc.stderr).text();
  if ((await proc.exited) !== 0) throw new Error(stderr);
}

/** A public-style repo with one commit and a second worktree, both holding
 *  the same staged synthetic change. */
async function setup(): Promise<Fixture> {
  const home = await mkdtemp(join(tmpdir(), "cc-review-reuse-"));
  const main = join(home, "repo");
  const worktree = join(home, "worktree");
  await mkdir(main);
  await git(main, "init", "-q");
  await writeFile(join(main, "lib.ts"), "export const answer = 41;\n");
  await git(main, "add", "--", "lib.ts");
  await git(main, "commit", "-qm", "base");
  await git(main, "worktree", "add", "-q", "--detach", worktree);
  for (const dir of [main, worktree]) await stage(dir, `export const answer = 42; // ${MARKER}\n`);
  return {
    home,
    main,
    worktree,
    trace: join(home, "trace.jsonl"),
    store: join(home, "state", "independent-review"),
  };
}

async function stage(dir: string, content: string): Promise<void> {
  await writeFile(join(dir, "lib.ts"), content);
  await git(dir, "add", "--", "lib.ts");
}

function start(
  fx: Fixture,
  cwd: string,
  args: string[] = [],
  env: Record<string, string | undefined> = {},
) {
  const proc = Bun.spawn([process.execPath, "--no-env-file", CLI, ...ROUTE, ...args], {
    cwd,
    env: {
      ...envWithoutPath(),
      PATH: prependTestPath(bin),
      HOME: fx.home,
      USERPROFILE: fx.home,
      CC_SETTINGS_HOME: fx.home,
      CC_SETTINGS_INDEPENDENT_REVIEW: undefined,
      AGY_REVIEW_MODEL: undefined,
      ENGINE_RUN_LEDGER_RUN_ID: undefined,
      ENGINE_RUN_LEDGER_DIR: undefined,
      ENGINE_RUN_LEDGER: undefined,
      ENGINE_RUN_ATTEMPT_ID: undefined,
      GIT_CONFIG_NOSYSTEM: "1",
      REVIEW_TRACE: fx.trace,
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  const done = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([stdout, stderr, exit]) => ({ stdout, stderr, exit }));
  return { proc, done };
}

const run = (...args: Parameters<typeof start>) => start(...args).done;

async function calls(fx: Fixture): Promise<number> {
  const text = await readFile(fx.trace, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).length;
}

async function storeFiles(fx: Fixture, suffix: string): Promise<string[]> {
  const names = await readdir(fx.store).catch(() => []);
  return names.filter((name) => name.endsWith(suffix)).map((name) => join(fx.store, name));
}

async function until(check: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Condition not reached in time.");
    await Bun.sleep(25);
  }
}

async function withFixture(body: (fx: Fixture) => Promise<void>): Promise<void> {
  const fx = await setup();
  try {
    await body(fx);
  } finally {
    await rm(fx.home, { recursive: true, force: true });
  }
}

const reused = (stdout: string) => stdout.includes("\nReused: review ");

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
          PATH: prependTestPath(bin),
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
    const path = [emptyBin, dirname(git)].join(delimiter);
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

test("an interrupted review releases its claim and stores nothing", async () => {
  await withFixture(async (fx) => {
    const leader = start(fx, fx.main, [], { AGY_DELAY_MS: "10000" });
    await until(async () => (await calls(fx)) === 1);
    leader.proc.kill("SIGTERM");
    const stopped = await leader.done;
    if (process.platform !== "win32") expect(stopped.exit).toBe(143);
    expect(await storeFiles(fx, ".claim")).toEqual([]);
    expect(await storeFiles(fx, ".json")).toEqual([]);

    const next = await run(fx, fx.worktree);
    expect(next.exit).toBe(0);
    expect(reused(next.stdout)).toBe(false);
    expect(await calls(fx)).toBe(2);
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
