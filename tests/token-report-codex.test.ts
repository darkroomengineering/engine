// End-to-end check of the Codex section of `bun run tokens`: fixture rollouts in
// a temp CODEX_HOME, an empty temp Claude home, and token-report.ts in a child.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { projectSlug } from "../src/lib/token-usage.ts";
import { firstLine } from "../src/scripts/token-report.ts";

const REPORT = resolve(import.meta.dir, "../src/scripts/token-report.ts");

let dir: string;
let codexHome: string;
let claudeHome: string;
const project = "/work/repo";

function rollout(id: string, cwd: string, model: string, input: number): string {
  const usage = {
    input_tokens: input,
    cached_input_tokens: input / 2,
    cache_write_input_tokens: 0,
    output_tokens: 10,
    reasoning_output_tokens: 5,
    total_tokens: input + 10,
  };
  return [
    JSON.stringify({ type: "session_meta", payload: { id, cwd, source: "exec" } }),
    JSON.stringify({ type: "turn_context", payload: { turn_id: `${id}-t`, model } }),
    JSON.stringify({
      type: "token_usage_record",
      payload: { response_id: `${id}-r`, turn_id: `${id}-t`, usage },
    }),
  ].join("\n");
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cc-token-codex-"));
  codexHome = join(dir, "codex");
  claudeHome = join(dir, "claude");
  const day = join(codexHome, "sessions", "2026", "10", "21");
  await mkdir(day, { recursive: true });
  await mkdir(join(codexHome, "archived_sessions"), { recursive: true });
  await mkdir(join(claudeHome, "projects"), { recursive: true });
  await writeFile(join(day, "rollout-a.jsonl"), rollout("a", project, "gpt-6-astra", 100));
  await writeFile(join(day, "rollout-b.jsonl"), rollout("b", "/elsewhere", "gpt-6-luna", 300));
  const archived = join(codexHome, "archived_sessions", "rollout-c.jsonl");
  await writeFile(archived, rollout("c", project, "gpt-6-astra", 1000));
  const old = new Date(Date.now() - 30 * 86_400_000);
  await utimes(archived, old, old);
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function report(args: string[], env: Record<string, string | undefined>) {
  const proc = Bun.spawn([process.execPath, REPORT, ...args], {
    env: { ...process.env, CC_SETTINGS_HOME: claudeHome, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`token-report exited ${code}: ${stderr}`);
  return stdout;
}

describe("token-report Codex section", () => {
  test("--project keeps rollouts started in that directory, live and archived", async () => {
    const out = JSON.parse(
      await report(["--project", project, "--json"], { CODEX_HOME: codexHome }),
    );
    expect(out.codex.sessions).toEqual({ main: 2, subagent: 0 });
    expect(out.codex.tokens.main.input).toBe(1100);
    expect(Object.keys(out.codex.byModel)).toEqual(["gpt-6-astra"]);
    expect(out.codex.cost).toBeNull();
  });

  test("--days drops rollouts modified before the window; --all spans every cwd", async () => {
    const out = JSON.parse(
      await report(["--all", "--days", "7", "--json"], { CODEX_HOME: codexHome }),
    );
    expect(out.codex.sessions.main).toBe(2);
    expect(out.codex.tokens.main.input).toBe(400);
  });

  test("text output labels Codex as tokens only", async () => {
    const out = await report(["--all"], { CODEX_HOME: codexHome });
    expect(out).toContain("Codex: 3 sessions (0 subagent), tokens only: cost n/a");
    expect(out).toContain("gpt-6-astra");
  });

  test("no Codex home: no Codex section", async () => {
    const missing = join(dir, "no-codex");
    const json = JSON.parse(await report(["--all", "--json"], { CODEX_HOME: missing }));
    expect(json).not.toHaveProperty("codex");
    const text = await report(["--all"], { CODEX_HOME: missing });
    expect(text).not.toContain("Codex");
  });

  test("firstLine reads >512 KiB line 1 with multi-byte UTF-8 across chunk boundaries without reading the full file", async () => {
    const bigPath = join(dir, "big-line1.jsonl");
    // Place 4-byte emoji right around the 64 KiB boundary and exceed 512 KiB total line 1 length
    const padding = `${"a".repeat(65_534)}🚀${"b".repeat(600_000)}`;
    const line1 = JSON.stringify({
      type: "session_meta",
      payload: { id: "big-meta", cwd: project, source: "exec", base_instructions: padding },
    });
    expect(Buffer.byteLength(line1, "utf8")).toBeGreaterThan(512 * 1024);
    const body = `${line1}\n${JSON.stringify({ type: "response_item", payload: { data: "z".repeat(2_000_000) } })}\n`;
    await writeFile(bigPath, body);

    const extracted = await firstLine(bigPath);
    expect(extracted).toBe(line1);
  });

  test("prunes multi-month Codex YYYY/MM/DD directories by --days cutoff and caches cleanly", async () => {
    const multiDir = join(dir, "multi-month");
    const cxHome = join(multiDir, "codex");
    const clHome = join(multiDir, "claude");
    await mkdir(join(clHome, "projects", projectSlug(project), "s1", "subagents"), {
      recursive: true,
    });

    // Claude main + subagent with meta.json
    const claudeMain = join(clHome, "projects", projectSlug(project), "s1.jsonl");
    const claudeSub = join(clHome, "projects", projectSlug(project), "s1", "subagents", "a1.jsonl");
    const claudeSubMeta = join(
      clHome,
      "projects",
      projectSlug(project),
      "s1",
      "subagents",
      "a1.meta.json",
    );
    await writeFile(
      claudeMain,
      JSON.stringify({
        type: "assistant",
        requestId: "cm1",
        message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 20 } },
      }),
    );
    await writeFile(
      claudeSub,
      JSON.stringify({
        type: "assistant",
        requestId: "cs1",
        message: { model: "claude-sonnet-5-6", usage: { input_tokens: 50, output_tokens: 10 } },
      }),
    );
    await writeFile(claudeSubMeta, JSON.stringify({ agentType: "explore" }));

    // Recent Codex rollout (today)
    const now = new Date();
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const recentDay = join(
      cxHome,
      "sessions",
      String(now.getUTCFullYear()),
      pad2(now.getUTCMonth() + 1),
      pad2(now.getUTCDate()),
    );
    await mkdir(recentDay, { recursive: true });
    await writeFile(
      join(recentDay, "rollout-recent.jsonl"),
      rollout("recent", project, "gpt-6-astra", 250),
    );

    // Old Codex rollouts across 4 old months (with old file + dir mtimes)
    for (let monthsAgo = 2; monthsAgo <= 5; monthsAgo++) {
      const oldDate = new Date(Date.now() - monthsAgo * 31 * 86_400_000);
      const yDir = join(cxHome, "sessions", String(oldDate.getUTCFullYear()));
      const mDir = join(yDir, pad2(oldDate.getUTCMonth() + 1));
      const dDir = join(mDir, pad2(oldDate.getUTCDate()));
      await mkdir(dDir, { recursive: true });
      const file = join(dDir, `rollout-old-${monthsAgo}.jsonl`);
      await writeFile(file, rollout(`old-${monthsAgo}`, project, "gpt-6-luna", 900));
      await utimes(file, oldDate, oldDate);
      await utimes(dDir, oldDate, oldDate);
      await utimes(mDir, oldDate, oldDate);
    }

    // Cold run with --days 14 prunes old months and keeps only recent
    const cold = JSON.parse(
      await report(["--all", "--days", "14", "--json"], {
        CC_SETTINGS_HOME: clHome,
        CODEX_HOME: cxHome,
      }),
    );
    expect(cold.sessions).toBe(1);
    expect(cold.byAgent.explore?.requests).toBe(1);
    expect(cold.codex.sessions).toEqual({ main: 1, subagent: 0 });
    expect(cold.codex.tokens.main.input).toBe(250);

    // Warm run produces bit-for-bit identical JSON
    const warm = JSON.parse(
      await report(["--all", "--days", "14", "--json"], {
        CC_SETTINGS_HOME: clHome,
        CODEX_HOME: cxHome,
      }),
    );
    expect(warm).toEqual(cold);

    // Updating subagent .meta.json invalidates cached kind
    await writeFile(claudeSubMeta, JSON.stringify({ agentType: "reviewer" }));
    const afterMetaUpdate = JSON.parse(
      await report(["--all", "--days", "14", "--json"], {
        CC_SETTINGS_HOME: clHome,
        CODEX_HOME: cxHome,
      }),
    );
    expect(afterMetaUpdate.byAgent.reviewer?.requests).toBe(1);
    expect(afterMetaUpdate.byAgent.explore).toBeUndefined();

    // Corrupt cache JSON recovers cleanly
    const cachePath = join(clHome, "tmp", "token-report-cache.v1.json");
    await writeFile(cachePath, "{not valid json");
    const afterCorrupt = JSON.parse(
      await report(["--all", "--days", "14", "--json"], {
        CC_SETTINGS_HOME: clHome,
        CODEX_HOME: cxHome,
      }),
    );
    expect(afterCorrupt).toEqual(afterMetaUpdate);

    // Unwritable cache path (directory at cache file location) recovers cleanly
    await rm(cachePath, { recursive: true, force: true });
    await mkdir(cachePath, { recursive: true });
    const afterUnwritable = JSON.parse(
      await report(["--all", "--days", "14", "--json"], {
        CC_SETTINGS_HOME: clHome,
        CODEX_HOME: cxHome,
      }),
    );
    expect(afterUnwritable).toEqual(afterMetaUpdate);
    await rm(cachePath, { recursive: true, force: true });

    // Without --days, all 5 Codex sessions (1 recent + 4 old months) are counted
    const allTime = JSON.parse(
      await report(["--all", "--json"], {
        CC_SETTINGS_HOME: clHome,
        CODEX_HOME: cxHome,
      }),
    );
    expect(allTime.codex.sessions.main).toBe(5);
    expect(allTime.codex.tokens.main.input).toBe(250 + 4 * 900);
  });
});
