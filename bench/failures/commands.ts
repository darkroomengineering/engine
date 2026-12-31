import { equal, match } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cases, type Incident } from "./cases.ts";
import { replay } from "./replay.ts";

function exercise(home: string, item: Incident) {
  function command(script: string, stdin: string, expectedExit = 0, args: string[] = []) {
    const proc = Bun.spawnSync(
      [process.execPath, "--no-env-file", join(import.meta.dir, "../../src", script), ...args],
      {
        cwd: home,
        env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH },
        stdin: Buffer.from(stdin),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
      },
    );
    equal(proc.exitCode, expectedExit, item.id + " " + script);
    return proc.stdout.toString().trim();
  }

  if (item.tool === "Fleet") {
    const args = [
      "package", "--source", "fleet", "--state", join(home, "state.json"),
      "--command", "check", "--no-git", "--max-attempts", "2", "--json",
    ];
    const submit = (exit: number): unknown =>
      JSON.parse(command("scripts/failure-packet.ts", item.error, exit, args));
    function decision(result: unknown) {
      if (!result || typeof result !== "object" || !("decision" in result)) {
        throw new Error("Missing Fleet decision");
      }
      return result.decision;
    }
    equal(decision(submit(1)), "continue");
    return decision(submit(2));
  }

  const session = { session_id: "trial" };
  for (let index = 0; index < 3; index++) {
    const event = { ...session, tool_name: item.tool, tool_use_id: "hit-" + index, error: item.error };
    command("scripts/post-failure.ts", JSON.stringify(event));
  }
  // A failed write must never look like a correct quiet decision.
  const file = join(home, ".claude", "tmp", "problem-signatures-trial");
  match(readFileSync(file, "utf8"), /"count"\s*:\s*3\b/);
  const response = command("hooks/escalate-model.ts", JSON.stringify({ ...session, prompt: "still broken" }));
  if (!response) return "quiet";
  match(response, /hookSpecificOutput/);
  match(response, /\[escalate\]/);
  return "advisory";
}

let passed = 0;
for (const item of cases) {
  const home = mkdtempSync(join(tmpdir(), "engine-tool-"));
  try {
    const observed = exercise(home, item);
    equal(observed, replay(item).decision, item.id + " disagrees with the fast replay");
    if (observed === item.expected) passed++;
    console.log(item.id, observed, observed === item.expected ? "PASS" : "FAIL");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
console.log("CLI decisions", passed, "/", cases.length);
if (passed !== cases.length) process.exitCode = 1;
