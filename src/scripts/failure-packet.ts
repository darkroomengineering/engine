#!/usr/bin/env bun
// `bun run failure-packet` — package failing verification checks, CI jobs, or
// fleet worker runs into redacted, byte-capped FailurePackets and enforce the
// bounded self-correction loop (continue -> change_approach -> escalate).
//
// Exit codes:
//   0 = command passed (`run`) or state reset (`reset`)
//   1 = failure packaged; loop permits retry (`continue` or `change_approach`)
//   2 = failure packaged; human gate required (`escalate`)
//   3 = invalid CLI invocation or unreadable input

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  buildFailurePacket,
  collectGitFailureContext,
  createVerificationLoop,
  DEFAULT_DIFF_BYTE_CAP,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_OUTPUT_BYTE_CAP,
  DEFAULT_SAME_PREMISE_LIMIT,
  type FailureSource,
  formatEscalationSummary,
  formatFailurePacket,
  loadLoopState,
  runCommandWithFailurePacket,
  saveLoopState,
  transitionVerificationLoop,
} from "../lib/failure-packet.ts";
import { FailureSourceSchema } from "../schemas/failure-packet.ts";

export interface RunSubcommandArgs {
  subcommand: "run";
  argv: string[];
  checkName?: string;
  source: FailureSource;
  attempt?: number;
  maxAttempts: number;
  samePremiseLimit: number;
  outputByteCap: number;
  diffByteCap: number;
  statePath?: string;
  outPath?: string;
  cwd: string;
  baseRef?: string;
  collectGit: boolean;
  json: boolean;
}

export interface PackageSubcommandArgs {
  subcommand: "package";
  command: string;
  checkName?: string;
  exitCode: number;
  source: FailureSource;
  logFile?: string;
  diffFile?: string;
  files?: string[];
  attempt?: number;
  maxAttempts: number;
  samePremiseLimit: number;
  outputByteCap: number;
  diffByteCap: number;
  statePath?: string;
  outPath?: string;
  cwd: string;
  baseRef?: string;
  collectGit: boolean;
  json: boolean;
}

export interface ResetSubcommandArgs {
  subcommand: "reset";
  statePath: string;
  maxAttempts: number;
  samePremiseLimit: number;
}

export type FailurePacketCliArgs = RunSubcommandArgs | PackageSubcommandArgs | ResetSubcommandArgs;

export const USAGE = [
  "Usage:",
  "  failure-packet run [options] -- <command...>",
  "  failure-packet package --command <cmd> [options]",
  "  failure-packet reset --state <path> [--max-attempts N] [--same-premise-limit N]",
  "",
  "Common options:",
  "  --name <check>                CI check or gate name",
  "  --source <kind>               proof-of-work | land-ci | fleet | command",
  "  --attempt <n>                 1-indexed attempt number (inferred from --state if omitted)",
  "  --max-attempts <n>            bounded retry cap (default 2)",
  "  --same-premise-limit <n>      repeated signature threshold >= 2 (default 2)",
  "  --output-bytes <n>            max UTF-8 bytes for output (default 8192)",
  "  --diff-bytes <n>              max UTF-8 bytes for diff hunk (default 8192)",
  "  --state <path>                loop state JSON file persisted across attempts",
  "  --out <path>                  write structured JSON output to path",
  "  --cwd <dir>                   working directory (default cwd)",
  "  --base <ref>                  git base ref for diff collection",
  "  --no-git                      skip git diff/status collection",
  "  --json                        emit JSON output",
  "",
  "Package-only options:",
  "  --command <cmd>               failing command or CI check command (required)",
  "  --exit-code <n>               exit code (default 1)",
  "  --log-file <path>             read failure output from file (else stdin)",
  "  --diff-file <path>            read diff hunk from file (else git)",
  "  --files <a,b>                 comma-separated affected file paths",
].join("\n");

function parseIntFlag(raw: string | undefined, flag: string, min: number): number {
  if (!raw || !/^-?\d+$/.test(raw)) {
    throw new Error(`${flag} requires an integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${flag} must be an integer >= ${min}`);
  }
  return value;
}

function requireValue(raw: string | undefined, flag: string): string {
  if (raw === undefined || raw.length === 0) {
    throw new Error(`${flag} requires a value`);
  }
  return raw;
}

export function parseFailurePacketCliArgs(argv: readonly string[]): FailurePacketCliArgs {
  const [subcommand, ...rest] = argv;
  if (subcommand !== "run" && subcommand !== "package" && subcommand !== "reset") {
    throw new Error(`Expected subcommand "run", "package", or "reset"`);
  }

  let checkName: string | undefined;
  let source: FailureSource = "command";
  let attempt: number | undefined;
  let maxAttempts = DEFAULT_MAX_ATTEMPTS;
  let samePremiseLimit = DEFAULT_SAME_PREMISE_LIMIT;
  let outputByteCap = DEFAULT_OUTPUT_BYTE_CAP;
  let diffByteCap = DEFAULT_DIFF_BYTE_CAP;
  let statePath: string | undefined;
  let outPath: string | undefined;
  let cwd = process.cwd();
  let baseRef: string | undefined;
  let collectGit = true;
  let json = false;
  let command: string | undefined;
  let exitCode = 1;
  let logFile: string | undefined;
  let diffFile: string | undefined;
  let files: string[] | undefined;
  let cmdArgv: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === "--") {
      cmdArgv = rest.slice(i + 1);
      break;
    }
    if (token === "--name") {
      checkName = requireValue(rest[++i], "--name");
    } else if (token === "--source") {
      const parsed = FailureSourceSchema.safeParse(requireValue(rest[++i], "--source"));
      if (!parsed.success) {
        throw new Error("--source must be one of: proof-of-work, land-ci, fleet, command");
      }
      source = parsed.data;
    } else if (token === "--attempt") {
      attempt = parseIntFlag(rest[++i], "--attempt", 1);
    } else if (token === "--max-attempts") {
      maxAttempts = parseIntFlag(rest[++i], "--max-attempts", 1);
    } else if (token === "--same-premise-limit") {
      samePremiseLimit = parseIntFlag(rest[++i], "--same-premise-limit", 2);
    } else if (token === "--output-bytes") {
      outputByteCap = parseIntFlag(rest[++i], "--output-bytes", 0);
    } else if (token === "--diff-bytes") {
      diffByteCap = parseIntFlag(rest[++i], "--diff-bytes", 0);
    } else if (token === "--state") {
      statePath = requireValue(rest[++i], "--state");
    } else if (token === "--out") {
      outPath = requireValue(rest[++i], "--out");
    } else if (token === "--cwd") {
      cwd = requireValue(rest[++i], "--cwd");
    } else if (token === "--base") {
      baseRef = requireValue(rest[++i], "--base");
    } else if (token === "--no-git") {
      collectGit = false;
    } else if (token === "--json") {
      json = true;
    } else if (token === "--command") {
      command = requireValue(rest[++i], "--command");
    } else if (token === "--exit-code") {
      exitCode = parseIntFlag(rest[++i], "--exit-code", -128);
    } else if (token === "--log-file") {
      logFile = requireValue(rest[++i], "--log-file");
    } else if (token === "--diff-file") {
      diffFile = requireValue(rest[++i], "--diff-file");
    } else if (token === "--files") {
      files = requireValue(rest[++i], "--files")
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);
    } else {
      throw new Error(`Unknown option: ${token}`);
    }
  }

  if (subcommand === "reset") {
    if (!statePath) throw new Error("reset requires --state <path>");
    return { subcommand: "reset", statePath, maxAttempts, samePremiseLimit };
  }

  if (subcommand === "run") {
    if (cmdArgv.length === 0) {
      throw new Error("run requires a command after `--`");
    }
    return {
      subcommand: "run",
      argv: cmdArgv,
      checkName,
      source,
      attempt,
      maxAttempts,
      samePremiseLimit,
      outputByteCap,
      diffByteCap,
      statePath,
      outPath,
      cwd,
      baseRef,
      collectGit,
      json,
    };
  }

  if (!command) {
    throw new Error("package requires --command <cmd>");
  }
  return {
    subcommand: "package",
    command,
    checkName,
    exitCode,
    source,
    logFile,
    diffFile,
    files,
    attempt,
    maxAttempts,
    samePremiseLimit,
    outputByteCap,
    diffByteCap,
    statePath,
    outPath,
    cwd,
    baseRef,
    collectGit,
    json,
  };
}

async function writeJsonFile(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

async function readStdinIfPiped(): Promise<string> {
  if (process.stdin.isTTY) return "";
  return await new Response(Bun.stdin.stream()).text();
}

export async function runFailurePacketCli(
  argv: readonly string[],
  io: {
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
    stdinText?: string;
  } = {},
): Promise<number> {
  const out = io.stdout ?? ((text: string) => console.log(text));
  const errOut = io.stderr ?? ((text: string) => console.error(text));

  let parsed: FailurePacketCliArgs;
  try {
    parsed = parseFailurePacketCliArgs(argv);
  } catch (err) {
    errOut(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    return 3;
  }

  if (parsed.subcommand === "reset") {
    const fresh = createVerificationLoop({
      maxAttempts: parsed.maxAttempts,
      samePremiseLimit: parsed.samePremiseLimit,
    });
    await saveLoopState(parsed.statePath, fresh);
    out(
      `Reset verification loop state at ${parsed.statePath} (maxAttempts=${parsed.maxAttempts}).`,
    );
    return 0;
  }

  const loopOpts = {
    maxAttempts: parsed.maxAttempts,
    samePremiseLimit: parsed.samePremiseLimit,
  };
  const initialState = parsed.statePath
    ? await loadLoopState(parsed.statePath, loopOpts)
    : createVerificationLoop(loopOpts);

  const nextAttempt = parsed.attempt ?? initialState.packets.length + 1;

  if (parsed.subcommand === "run") {
    const result = await runCommandWithFailurePacket({
      argv: parsed.argv,
      checkName: parsed.checkName,
      source: parsed.source,
      cwd: parsed.cwd,
      attempt: nextAttempt,
      maxAttempts: parsed.maxAttempts,
      outputByteCap: parsed.outputByteCap,
      diffByteCap: parsed.diffByteCap,
      collectGit: parsed.collectGit,
      baseRef: parsed.baseRef,
    });

    if (result.ok) {
      const resolvedState = transitionVerificationLoop(initialState, { type: "pass" });
      if (parsed.statePath) {
        await saveLoopState(parsed.statePath, resolvedState);
      }
      const response = { ok: true, state: resolvedState };
      if (parsed.outPath) await writeJsonFile(parsed.outPath, response);
      if (parsed.json) {
        out(JSON.stringify(response, null, 2));
      } else {
        out(`Verification passed (${parsed.checkName ?? parsed.argv.join(" ")}).`);
      }
      return 0;
    }

    const nextState = transitionVerificationLoop(initialState, {
      type: "failure",
      packet: result.packet,
    });
    if (parsed.statePath) {
      await saveLoopState(parsed.statePath, nextState);
    }
    const response = {
      ok: false,
      decision: nextState.status,
      packet:
        nextState.status === "idle" || nextState.status === "resolved"
          ? result.packet
          : nextState.latestPacket,
      state: nextState,
    };
    if (parsed.outPath) await writeJsonFile(parsed.outPath, response);

    if (parsed.json) {
      out(JSON.stringify(response, null, 2));
    } else if (nextState.status === "escalate") {
      out(formatEscalationSummary(nextState.escalation));
    } else {
      out(formatFailurePacket(response.packet));
      if (nextState.status === "continue" || nextState.status === "change_approach") {
        out(`\nLoop decision (${nextState.status}): ${nextState.reason}`);
      }
    }

    return nextState.status === "escalate" ? 2 : 1;
  }

  // subcommand === "package"
  const rawOutput = parsed.logFile
    ? await readFile(parsed.logFile, "utf8")
    : io.stdinText !== undefined
      ? io.stdinText
      : await readStdinIfPiped();

  const gitContext =
    parsed.collectGit && !parsed.diffFile
      ? await collectGitFailureContext(parsed.cwd, {
          baseRef: parsed.baseRef,
          diffByteCap: parsed.diffByteCap,
        })
      : { affectedFiles: [], diffHunk: "" };

  const diffText = parsed.diffFile ? await readFile(parsed.diffFile, "utf8") : gitContext.diffHunk;
  const affectedFiles =
    parsed.files && parsed.files.length > 0 ? parsed.files : gitContext.affectedFiles;

  const packet = buildFailurePacket({
    command: parsed.command,
    checkName: parsed.checkName,
    source: parsed.source,
    exitCode: parsed.exitCode,
    output: rawOutput,
    affectedFiles,
    diff: diffText,
    attempt: nextAttempt,
    maxAttempts: parsed.maxAttempts,
    outputByteCap: parsed.outputByteCap,
    diffByteCap: parsed.diffByteCap,
  });

  const nextState = transitionVerificationLoop(initialState, {
    type: "failure",
    packet,
  });
  if (parsed.statePath) {
    await saveLoopState(parsed.statePath, nextState);
  }

  const latestPacket =
    nextState.status === "idle" || nextState.status === "resolved"
      ? packet
      : nextState.latestPacket;
  const response = {
    ok: false,
    decision: nextState.status,
    packet: latestPacket,
    state: nextState,
  };
  if (parsed.outPath) await writeJsonFile(parsed.outPath, response);

  if (parsed.json) {
    out(JSON.stringify(response, null, 2));
  } else if (nextState.status === "escalate") {
    out(formatEscalationSummary(nextState.escalation));
  } else {
    out(formatFailurePacket(latestPacket));
    if (nextState.status === "continue" || nextState.status === "change_approach") {
      out(`\nLoop decision (${nextState.status}): ${nextState.reason}`);
    }
  }

  return nextState.status === "escalate" ? 2 : 1;
}

if (import.meta.main) {
  process.exitCode = await runFailurePacketCli(process.argv.slice(2));
}
