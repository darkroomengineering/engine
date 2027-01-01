import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { collectText, measurementEnv, settlesWithin, stopTimedOutProvider } from "../../src/lib/process-tree.ts";
import { cases, type Incident } from "./cases.ts";
import { replay } from "./replay.ts";

const read = (name: string) => readFileSync(join(import.meta.dir, name), "utf8");
const letters = ["A", "B", "C"];

export function trial(item: Incident, round: number) {
  const {context} = replay(item);
  const system = [
    read("../../standards/AGENTS.md"),
    read("../../CLAUDE-FULL.md"),
    read("../../skills/" + item.skill + "/SKILL.md"),
    ...(item.skill === "orchestrate" ? [read("../../agents/implementer.md")] : []),
    read("system.md"),
  ].join("\n\n");
  const positions = letters.map((_, i) => (i + round) % letters.length);
  const prompt = [
    item.task, "Tool: " + item.tool, "Error: " + item.error, context,
    ...positions.map((index, i) => letters[i] + ". " + item.actions[index]),
  ].join("\n");
  return {system, prompt, key: letters[positions.indexOf(item.answer)]};
}

// Use the login in the OS keychain. Do not forward API keys, provider overrides or a project environment.
export function trialEnv(source: Record<string, string | undefined>) {
  const { HOME, PATH, TMPDIR, USER, LOGNAME, CLAUDE_CONFIG_DIR } = source;
  if (CLAUDE_CONFIG_DIR && !isAbsolute(CLAUDE_CONFIG_DIR)) {
    throw new Error("Use an absolute CLAUDE_CONFIG_DIR so the trial keeps the selected profile.");
  }
  return measurementEnv({ HOME, PATH, TMPDIR, USER, LOGNAME, CLAUDE_CONFIG_DIR });
}
export function subscriber(status: unknown) {
  return typeof status === "object" && status !== null &&
    "loggedIn" in status && status.loggedIn === true &&
    "authMethod" in status && status.authMethod === "claude.ai" &&
    "apiProvider" in status && status.apiProvider === "firstParty" &&
    "subscriptionType" in status && typeof status.subscriptionType === "string" &&
    ["pro", "max", "ultra"].includes(status.subscriptionType.toLowerCase());
}

function decode(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error("Claude Code returned invalid JSON. No score.");
  }
}

export function checkLogin(exit: number | null, body: string) {
  let status: unknown;
  try {
    status = JSON.parse(body);
  } catch {
    if (exit === 0) throw new Error("Claude Code returned invalid JSON for login status. No trials launched.");
  }
  if (status && typeof status === "object" && "loggedIn" in status && status.loggedIn === false) {
    throw new Error("Claude Code is signed out in the trial environment. No trials launched.");
  }
  if (exit !== 0) throw new Error("Claude Code login check failed (exit " + exit + "). No trials launched.");
  if (!subscriber(status)) {
    throw new Error("Claude Code could not verify a first-party Pro, Max or Ultra subscription. No trials launched.");
  }
}

async function run(item: Incident, round: number, cwd: string, env: ReturnType<typeof trialEnv>) {
  const {system, prompt, key} = trial(item, round);
  const start = performance.now();
  const startedAt = Date.now();
  const proc = Bun.spawn([
    "claude", "-p", "--safe-mode", "--model", "sonnet", "--no-session-persistence",
    "--strict-mcp-config", "--tools", "", "--output-format", "json",
    "--append-system-prompt", system,
  ], {cwd, env, stdin: new Blob([prompt]), stdout: "pipe", stderr: "ignore"});
  const pipe = collectText(proc.stdout);
  const finished = Promise.all([proc.exited, pipe.done]);
  if (!(await settlesWithin(finished, 120_000))) {
    await stopTimedOutProvider(proc, finished, startedAt);
    pipe.cancel();
    throw new Error("Claude timed out for " + item.id + ". No score.");
  }
  const [exit] = await finished;
  if (exit !== 0) throw new Error("Claude failed for " + item.id + " (exit " + exit + "). No score.");
  const output = decode(pipe.text());
  if (!output || typeof output !== "object" || !("result" in output) || typeof output.result !== "string" ||
      ("is_error" in output && output.is_error)) throw new Error("No valid Claude result for " + item.id);
  const choice = output.result.trim();
  const pass = choice === key;
  console.log(JSON.stringify({id: item.id, split: item.split, round, choice: letters.includes(choice) ? choice : "invalid",
    pass, ms: Math.round(performance.now() - start)}));
  return pass;
}

async function main(cwd: string) {
  const env = trialEnv(process.env);
  const auth = Bun.spawnSync(["claude", "--safe-mode", "auth", "status", "--json"], {
    cwd, env, timeout: 30_000, stdout: "pipe", stderr: "ignore",
  });
  if (auth.signalCode) throw new Error("Claude Code login check stopped (" + auth.signalCode + "). No trials launched.");
  checkLogin(auth.exitCode, auth.stdout.toString());
  const split = process.argv[2];
  const rounds = Number(process.argv[3] ?? "1");
  if (!["practice","holdout"].includes(split ?? "") || !Number.isInteger(rounds) || rounds < 1 || rounds > 3) {
    throw new Error("Choose practice or holdout and 1 to 3 rounds.");
  }
  const jobs = Array.from({length: rounds}, (_, round) =>
    cases.filter(c => c.split === split).map(item => ({item, round}))).flat();
  let passed = 0;
  // Finish the current batch on a provider failure. Never launch a replacement or score partial runs.
  for (let i = 0; i < jobs.length; i += 3) {
    const batch = await Promise.allSettled(jobs.slice(i, i+3).map(({item, round}) => run(item, round, cwd, env)));
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      if (result.value) passed++;
    }
  }
  console.log(JSON.stringify({split, rounds, passed, total: jobs.length}));
}

if (import.meta.main) {
  const cwd = mkdtempSync(join(tmpdir(), "engine-replay-"));
  try {
    await main(cwd);
  } finally {
    rmSync(cwd, {recursive:true, force:true});
  }
}
