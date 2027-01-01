// log-bash.ts regression: an explicit CLAUDE_LOG_RETENTION_DAYS=0 must
// stay 0 (prune everything not created in "this instant"), not silently
// coerce back to the 1-day default via the falsy-zero `Number.parseInt(...)
// || 1` bug.
//
// HOME is sandboxed to a tmp dir per test — log-bash.ts writes under
// ~/.claude/logs (claudePath), so pruning behavior is fully observable
// without touching the real ~/.claude tree.

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ymd } from "../src/lib/platform.ts";
import { spawnCapture } from "./support/proc.ts";

const SCRIPT = resolve(import.meta.dir, "..", "src", "scripts", "log-bash.ts");

// TZ pinned: `bun test` runs this file on a UTC clock regardless of host
// timezone, but a spawned child inherits the host's local zone — near UTC
// midnight the two disagree on ymd() and the date-stamped log filename.
async function run(
  home: string,
  command: string,
  env: Record<string, string> = {},
): Promise<{ exit: number }> {
  const { exit } = await spawnCapture(["bun", SCRIPT], {
    env: { TZ: "UTC", HOME: home, USERPROFILE: home, ...env },
    stdin: JSON.stringify({ tool_input: { command } }),
    stderr: "ignore",
  });
  return { exit };
}

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "cc-log-bash-home-"));
  await mkdir(join(home, ".claude", "logs"), { recursive: true });
  return home;
}

describe("log-bash.ts — CLAUDE_LOG_RETENTION_DAYS falsy-zero guard (M19)", () => {
  test("CLAUDE_LOG_RETENTION_DAYS=0 prunes a pre-existing log file, not kept as if it fell back to 1", async () => {
    const home = await makeHome();
    try {
      const stale = join(home, ".claude", "logs", "bash-2000-01-01.log");
      await writeFile(stale, "[00:00:00] [proj] echo old\n");

      await run(home, "echo hi", { CLAUDE_LOG_RETENTION_DAYS: "0" });

      // cutoff = now - 0 days = now, so anything already on disk (created
      // strictly before the prune check ran) must be gone. Before the fix,
      // `0 || 1` silently became 1, and this file (created "today", well
      // within a 1-day window) would have survived instead.
      expect(await Bun.file(stale).exists()).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("unset CLAUDE_LOG_RETENTION_DAYS keeps a fresh log file (1-day default, sanity check)", async () => {
    const home = await makeHome();
    try {
      // ymd() is what log-bash.ts itself uses for the filename — local date,
      // not toISOString()'s UTC date, which diverges for a few hours a day in
      // non-UTC timezones and made this test flaky near UTC midnight.
      const fresh = join(home, ".claude", "logs", `bash-${ymd()}.log`);
      await writeFile(fresh, "[00:00:00] [proj] echo fresh\n");

      await run(home, "echo hi");

      // Default retention is 1 day — a file created moments ago must survive.
      expect(await Bun.file(fresh).exists()).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("log-bash.ts — secret redaction on the highest-exposure logging path (M23)", () => {
  test("a command containing a password= credential is redacted in the written log line", async () => {
    const home = await makeHome();
    try {
      await run(home, "curl -u user:password=hunter2 https://api.example.com", {
        CLAUDE_LOG_RETENTION_DAYS: "365",
      });

      const logPath = join(home, ".claude", "logs", `bash-${ymd()}.log`);
      const content = await readFile(logPath, "utf8");
      expect(content).not.toContain("hunter2");
      expect(content).toContain("password=[redacted]");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("log-bash.ts — daily prune gating", () => {
  test("prunes stale logs when today's log is newly created and skips redundant pruning on same-day appends", async () => {
    const home = await makeHome();
    try {
      const logDir = join(home, ".claude", "logs");
      const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
      const stale1 = join(logDir, "bash-2000-01-01.log");
      await writeFile(stale1, "[00:00:00] [proj] echo stale1\n");
      await utimes(stale1, oldDate, oldDate);

      // First run of the day: today's log does not exist yet → pruneOldLogs runs.
      const r1 = await run(home, "echo first");
      expect(r1.exit).toBe(0);
      expect(await Bun.file(stale1).exists()).toBe(false);

      const todayLog = join(logDir, `bash-${ymd()}.log`);
      expect(await Bun.file(todayLog).exists()).toBe(true);

      // Plant another old log while today's log already exists.
      const stale2 = join(logDir, "bash-2000-01-02.log");
      await writeFile(stale2, "[00:00:00] [proj] echo stale2\n");
      await utimes(stale2, oldDate, oldDate);

      // Second run same day with default retention: skips readdir/prune entirely.
      const r2 = await run(home, "echo second");
      expect(r2.exit).toBe(0);
      expect(await Bun.file(stale2).exists()).toBe(true);

      const content = await readFile(todayLog, "utf8");
      expect(content).toContain("echo first");
      expect(content).toContain("echo second");

      // Explicit CLAUDE_LOG_RETENTION_DAYS=0 still prunes even when today's log exists.
      const r3 = await run(home, "echo zero", { CLAUDE_LOG_RETENTION_DAYS: "0" });
      expect(r3.exit).toBe(0);
      expect(await Bun.file(stale2).exists()).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
