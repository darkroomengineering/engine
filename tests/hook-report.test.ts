import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { projectSlug } from "../src/lib/token-usage.ts";

const REPORT = resolve(import.meta.dir, "../src/scripts/hook-report.ts");

let dir: string;
let claudeHome: string;
let projectDir: string;
let benchFile: string;
const project = "/work/demo";

function makeTranscript(id: string, extraBashCmd?: string): string {
  const lines = [
    JSON.stringify({
      type: "user",
      timestamp: "2026-12-30T10:00:00.000Z",
      message: { role: "user", content: `run task ${id}` },
    }),
    JSON.stringify({
      type: "assistant",
      timestamp: "2026-12-30T10:00:05.000Z",
      message: {
        content: [
          { type: "tool_use", id: `${id}-1`, name: "Edit", input: {} },
          { type: "tool_use", id: `${id}-2`, name: "Bash", input: { command: "git status" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      timestamp: "2026-12-30T10:00:06.000Z",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: `${id}-1`, is_error: false, content: "ok" },
          { type: "tool_result", tool_use_id: `${id}-2`, is_error: false, content: "clean" },
        ],
      },
    }),
    JSON.stringify({
      type: "system",
      subtype: "turn_duration",
      durationMs: 4200,
      timestamp: "2026-12-30T10:00:10.000Z",
    }),
    JSON.stringify({
      type: "system",
      subtype: "stop_hook_summary",
      timestamp: "2026-12-30T10:00:11.000Z",
      hookInfos: [{ command: "stop-gate.ts", durationMs: 35 }],
    }),
  ];
  if (extraBashCmd) {
    lines.push(
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-30T10:00:12.000Z",
        message: {
          content: [
            { type: "tool_use", id: `${id}-3`, name: "Bash", input: { command: extraBashCmd } },
          ],
        },
      }),
    );
  }
  return lines.join("\n");
}

async function runReport(args: string[], home = claudeHome): Promise<string> {
  const proc = Bun.spawn([process.execPath, REPORT, ...args], {
    env: { ...process.env, CC_SETTINGS_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`hook-report exited ${code}: ${stderr}`);
  return stdout;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "cc-hook-report-"));
  claudeHome = join(dir, "claude");
  projectDir = join(claudeHome, "projects", projectSlug(project));
  await mkdir(join(projectDir, "s1", "subagents"), { recursive: true });
  await writeFile(join(projectDir, "s1.jsonl"), makeTranscript("s1"));
  await writeFile(
    join(projectDir, "s1", "subagents", "agent-1.jsonl"),
    JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "sub-1", name: "Bash", input: { command: "bun test" } }],
      },
    }),
  );
  await writeFile(join(projectDir, "s2.jsonl"), makeTranscript("s2", "bun add zod"));
  benchFile = join(dir, "bench.json");
  await writeFile(
    benchFile,
    JSON.stringify({
      runs: 5,
      hooks: [
        { id: "dispatch PreToolUse", tool: "Bash", p50: 12, p95: 20 },
        { id: "dispatch PreToolUse", tool: "Edit", p50: 8, p95: 15 },
        { id: "dispatch PostToolUse", p50: 6, p95: 10 },
        { id: "dispatch UserPromptSubmit", p50: 5, p95: 9 },
      ],
    }),
  );
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("hook-report end-to-end caching and resilience", () => {
  test("cold and warm cache produce identical JSON output (including --bench)", async () => {
    const cachePath = join(claudeHome, "tmp", "hook-report-cache.v1.json");
    await rm(cachePath, { force: true });

    const cold = JSON.parse(
      await runReport(["--project", project, "--days", "30", "--bench", benchFile, "--json"]),
    );
    const warm = JSON.parse(
      await runReport(["--project", project, "--days", "30", "--bench", benchFile, "--json"]),
    );
    expect(warm).toEqual(cold);
    expect(cold.sessions).toBe(2);
    expect(cold.byTool.find((t: { tool: string }) => t.tool === "Bash")?.total).toBe(4);
    expect(cold.combined).not.toBeNull();
  });

  test("invalidates cached session when a subagent transcript is added or main transcript changes", async () => {
    const subPath = join(projectDir, "s1", "subagents", "agent-2.jsonl");
    await writeFile(
      subPath,
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "sub-2", name: "Write", input: {} }] },
      }),
    );
    const updated = JSON.parse(await runReport(["--project", project, "--days", "30", "--json"]));
    expect(updated.byTool.find((t: { tool: string }) => t.tool === "Write")?.total).toBe(1);
    await rm(subPath, { force: true });
  });

  test("recovers cleanly from corrupt, stale-version, or unwritable cache", async () => {
    const cachePath = join(claudeHome, "tmp", "hook-report-cache.v1.json");
    await mkdir(join(claudeHome, "tmp"), { recursive: true });
    await writeFile(cachePath, "{corrupt json!!!");
    const afterCorrupt = JSON.parse(
      await runReport(["--project", project, "--days", "30", "--json"]),
    );
    expect(afterCorrupt.sessions).toBe(2);

    // Wrong version cache
    await writeFile(cachePath, JSON.stringify({ version: 999, entries: { bad: true } }));
    const afterStaleVersion = JSON.parse(
      await runReport(["--project", project, "--days", "30", "--json"]),
    );
    expect(afterStaleVersion).toEqual(afterCorrupt);

    // Unwritable cache path (directory at cache file location)
    await rm(cachePath, { recursive: true, force: true });
    await mkdir(cachePath, { recursive: true });
    const afterUnwritable = JSON.parse(
      await runReport(["--project", project, "--days", "30", "--json"]),
    );
    expect(afterUnwritable).toEqual(afterCorrupt);
    await rm(cachePath, { recursive: true, force: true });
  });
});
