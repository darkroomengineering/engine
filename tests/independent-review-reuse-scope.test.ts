import { expect, test } from "bun:test";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { envWithoutPath } from "./support/portable-process.ts";
import {
  calls,
  type Fixture,
  git,
  reused,
  run,
  stage,
  start,
  storeFiles,
  until,
  useAgy,
  withFixture,
} from "./support/review-reuse.ts";

// Stored reuse needs the repository's own opt-in. Without it, or once it is
// withdrawn, no result is read or written. Every provider is a fake `agy`.
const agy = useAgy();
const SENTINEL = "synthetic-private-finding-7f3a";

/** Every file under the fixture home that contains `needle`. */
async function filesContaining(root: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if ((await readFile(path, "latin1").catch(() => "")).includes(needle)) hits.push(path);
  }
  return hits;
}

for (const optIn of [null, "private", "true"]) {
  test(`opt-in ${optIn ?? "unset"}: reviews run normally and nothing is stored`, async () => {
    await withFixture(
      agy,
      async (fx) => {
        const env = { AGY_REPLY: SENTINEL, AGY_DELAY_MS: "500" };
        const results = await Promise.all([
          run(fx, fx.main, [], env),
          run(fx, fx.worktree, [], env),
        ]);
        expect(results.map((r) => r.exit)).toEqual([0, 0]);
        for (const r of results)
          expect(r.stdout).toBe(`Provider: gemini\nModel: ${model(r)}\n\n${SENTINEL}\n`);
        expect(results.some((r) => reused(r.stdout))).toBe(false);
        expect(await calls(fx)).toBe(2);
        expect(await storeFiles(fx, ".json")).toEqual([]);
        expect(await storeFiles(fx, ".claim")).toEqual([]);
        expect(await filesContaining(fx.home, SENTINEL)).toEqual([]);
      },
      { optIn },
    );
  }, 60_000);
}

const model = (r: { stdout: string }) => r.stdout.match(/^Model: (.+)$/m)?.[1];

test("an opt-in from global or command-line config does not count", async () => {
  await withFixture(
    agy,
    async (fx) => {
      const global = join(fx.home, "gitconfig");
      await writeFile(global, "[darkroom]\n\treviewReuse = public\n");
      const env = {
        GIT_CONFIG_GLOBAL: global,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "darkroom.reviewReuse",
        GIT_CONFIG_VALUE_0: "public",
      };
      await run(fx, fx.main, [], env);
      expect(reused((await run(fx, fx.worktree, [], env)).stdout)).toBe(false);
      expect(await calls(fx)).toBe(2);
      expect(await storeFiles(fx, ".json")).toEqual([]);
    },
    { optIn: null },
  );
}, 60_000);

test("withdrawing the opt-in deletes stored results and stops reuse", async () => {
  await withFixture(agy, async (fx) => {
    await run(fx, fx.main, [], { AGY_REPLY: SENTINEL });
    expect(await storeFiles(fx, ".json")).toHaveLength(1);

    await git(fx.main, "config", "--local", "darkroom.reviewReuse", "private");
    const revoked = await run(fx, fx.worktree, [], { AGY_REPLY: SENTINEL });
    expect(revoked.exit).toBe(0);
    expect(reused(revoked.stdout)).toBe(false);
    expect(await calls(fx)).toBe(2);
    expect(await filesContaining(fx.home, SENTINEL)).toEqual([]);

    await git(fx.main, "config", "--local", "--unset", "darkroom.reviewReuse");
    expect(reused((await run(fx, fx.worktree)).stdout)).toBe(false);
    expect(await calls(fx)).toBe(3);

    // Approving again starts from an empty store.
    await git(fx.main, "config", "--local", "darkroom.reviewReuse", "public");
    expect(reused((await run(fx, fx.main)).stdout)).toBe(false);
    expect(reused((await run(fx, fx.worktree)).stdout)).toBe(true);
    expect(await calls(fx)).toBe(4);
  });
}, 60_000);

test("a review finishing after the opt-in is withdrawn is not stored", async () => {
  await withFixture(agy, async (fx) => {
    const leader = start(fx, fx.main, [], { AGY_REPLY: SENTINEL, AGY_DELAY_MS: "1500" });
    await until(async () => (await calls(fx)) === 1);
    await git(fx.main, "config", "--local", "darkroom.reviewReuse", "private");
    expect((await leader.done).exit).toBe(0);
    expect(await storeFiles(fx, ".json")).toEqual([]);
    expect(await filesContaining(fx.home, SENTINEL)).toEqual([]);
  });
}, 60_000);

test("output that matches a secret pattern is never stored", async () => {
  await withFixture(agy, async (fx) => {
    // Provider output is already sanitized of token shapes; the review screen
    // also catches assignment forms such as this one.
    const secret = `${SENTINEL} DATABASE_URL=postgres://synthetic-host/db`;
    const first = await run(fx, fx.main, [], { AGY_REPLY: secret });
    expect(first.exit).toBe(0);
    expect(first.stderr).toContain("was not stored for reuse");
    expect(await filesContaining(fx.home, SENTINEL)).toEqual([]);
    expect(reused((await run(fx, fx.worktree)).stdout)).toBe(false);
    expect(await calls(fx)).toBe(2);
  });
}, 60_000);

test("patches that differ only in a redacted secret are separate reviews", async () => {
  await withFixture(agy, async (fx) => {
    await stage(fx.main, 'DATABASE_URL="postgres://synthetic-one"\n');
    await stage(fx.worktree, 'DATABASE_URL="postgres://synthetic-two"\n');
    const a = await run(fx, fx.main);
    const b = await run(fx, fx.worktree);
    for (const r of [a, b]) expect(r.stderr).toContain("secret patterns were redacted");
    expect(reused(b.stdout)).toBe(false);
    expect(await calls(fx)).toBe(2);
  });
}, 60_000);

// The key itself: one prompt, two snapshot digests. Through the CLI a Git
// patch also differs in its blob ids, so this drives `reviewOnce` directly.
const LIB = resolve(import.meta.dir, "../src/lib/review-reuse.ts");

async function drive(fx: Fixture, digest: string): Promise<string> {
  const driver = join(fx.home, "driver.ts");
  await writeFile(
    driver,
    `import { appendFileSync } from "node:fs";
import { reviewOnce } from ${JSON.stringify(LIB)};
const outcome = await reviewOnce({
  scope: { kind: "staged" },
  fresh: false,
  author: "codex",
  excluded: ["claude"],
  reviewers: [{ family: "gemini", model: "synthetic" }],
  prompt: "Patch: DATABASE_URL=[redacted]",
  snapshotDigest: process.argv[2],
  policySources: [],
  claimTtlMs: 60_000,
  eligible: async () => true,
  run: async () => {
    appendFileSync(process.env.REVIEW_TRACE, "{}\\n");
    return { provider: "gemini", model: "synthetic", output: "synthetic finding" };
  },
});
console.log(outcome.reused ? "reused" : "ran");
`,
  );
  const proc = Bun.spawn([process.execPath, "--no-env-file", driver, digest], {
    cwd: fx.main,
    env: {
      ...envWithoutPath(),
      PATH: process.env.PATH,
      HOME: fx.home,
      USERPROFILE: fx.home,
      CC_SETTINGS_HOME: fx.home,
      ENGINE_RUN_LEDGER_RUN_ID: undefined,
      REVIEW_TRACE: fx.trace,
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  await rm(driver);
  return out.trim();
}

test("one redacted prompt with different snapshot bytes never shares a result", async () => {
  await withFixture(agy, async (fx) => {
    const one = "1".repeat(64);
    const two = "2".repeat(64);
    expect(await drive(fx, one)).toBe("ran");
    expect(await drive(fx, two)).toBe("ran");
    expect(await drive(fx, one)).toBe("reused");
    expect(await calls(fx)).toBe(2);
  });
}, 60_000);
