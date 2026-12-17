import { afterAll, beforeAll } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { envWithoutPath, prependTestPath } from "./portable-process.ts";

// Identical reviews from two worktrees share one provider call. Every provider
// here is a compiled fake `agy`; no real model CLI or user state is reachable.
export const CLI = resolve(import.meta.dir, "../../src/scripts/independent-review.ts");
export const MARKER = "synthetic-change-marker";
// `--author codex --exclude claude` routes to Gemini only, through `agy`.
export const ROUTE = ["review", "--author", "codex", "--exclude", "claude"];

export interface Harness {
  bin: string;
  emptyBin: string;
}

/** Build the fake `agy` once per test file and remove it afterwards. */
export function useAgy(): Harness {
  const harness: Harness = { bin: "", emptyBin: "" };
  beforeAll(() => buildAgy(harness), 30_000);
  afterAll(async () => {
    await rm(harness.bin, { recursive: true, force: true });
    await rm(harness.emptyBin, { recursive: true, force: true });
  });
  return harness;
}

async function buildAgy(harness: Harness): Promise<void> {
  const bin = await mkdtemp(join(tmpdir(), "cc-review-reuse-bin-"));
  harness.bin = bin;
  harness.emptyBin = await mkdtemp(join(tmpdir(), "cc-review-reuse-empty-"));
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
  result: { status: "SUCCESS", response: process.env.AGY_REPLY ?? "Finding from call " + process.pid },
}));
`,
  );
  const suffix = process.platform === "win32" ? ".exe" : "";
  const build = Bun.spawn(
    [process.execPath, "build", "--compile", source, "--outfile", join(bin, `agy${suffix}`)],
    { cwd: bin, stderr: "inherit" },
  );
  if ((await build.exited) !== 0) throw new Error("Failed to build the agy fixture");
}

export interface Fixture {
  bin: string;
  home: string;
  main: string;
  worktree: string;
  trace: string;
  store: string;
}

export async function git(cwd: string, ...args: string[]): Promise<void> {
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
 *  the same staged synthetic change. `optIn` is the repo-local
 *  `darkroom.reviewReuse` value; null leaves it unset. */
export async function setup(
  harness: Harness,
  options: { optIn?: string | null } = {},
): Promise<Fixture> {
  const home = await mkdtemp(join(tmpdir(), "cc-review-reuse-"));
  const main = join(home, "repo");
  const worktree = join(home, "worktree");
  await mkdir(main);
  await git(main, "init", "-q");
  await writeFile(join(main, "lib.ts"), "export const answer = 41;\n");
  await git(main, "add", "--", "lib.ts");
  await git(main, "commit", "-qm", "base");
  await git(main, "worktree", "add", "-q", "--detach", worktree);
  const optIn = options.optIn === undefined ? "public" : options.optIn;
  if (optIn !== null) await git(main, "config", "--local", "darkroom.reviewReuse", optIn);
  for (const dir of [main, worktree]) await stage(dir, `export const answer = 42; // ${MARKER}\n`);
  return {
    bin: harness.bin,
    home,
    main,
    worktree,
    trace: join(home, "trace.jsonl"),
    store: join(home, "state", "independent-review"),
  };
}

export async function stage(dir: string, content: string): Promise<void> {
  await writeFile(join(dir, "lib.ts"), content);
  await git(dir, "add", "--", "lib.ts");
}

export function start(
  fx: Fixture,
  cwd: string,
  args: string[] = [],
  env: Record<string, string | undefined> = {},
  runtimeArgs: string[] = [],
) {
  const argv = [process.execPath, "--no-env-file", ...runtimeArgs, CLI, ...ROUTE, ...args];
  const proc = Bun.spawn(argv, {
    cwd,
    env: {
      ...envWithoutPath(),
      PATH: prependTestPath(fx.bin),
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

export const run = (...args: Parameters<typeof start>) => start(...args).done;

export async function calls(fx: Fixture): Promise<number> {
  const text = await readFile(fx.trace, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).length;
}

export async function storeFiles(fx: Fixture, suffix: string): Promise<string[]> {
  const names = await readdir(fx.store).catch(() => []);
  return names.filter((name) => name.endsWith(suffix)).map((name) => join(fx.store, name));
}

export async function until(check: () => Promise<boolean>, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Condition not reached in time.");
    await Bun.sleep(25);
  }
}

export async function withFixture(
  harness: Harness,
  body: (fx: Fixture) => Promise<void>,
  options: { optIn?: string | null } = {},
): Promise<void> {
  const fx = await setup(harness, options);
  try {
    await body(fx);
  } finally {
    await rm(fx.home, { recursive: true, force: true });
  }
}

export const reused = (stdout: string) => stdout.includes("\nReused: review ");
