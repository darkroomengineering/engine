#!/usr/bin/env bun
// `bun run proof` — the proof-of-work gate. Runs the project's verification
// battery (typecheck/test/lint detected from package.json) and prints a single
// review-ready verdict. Exit 0 = review-ready, exit 1 = a gate failed.
//
// Optional flags enable structured failure-packet emission, bounded retry loop
// tracking, and opt-in Run Ledger recording without altering the default human
// output contract:
//   --failure-packet          attach redacted, byte-capped failure packets on red gates
//   --json                    emit machine-readable JSON (implies --failure-packet)
//   --attempt <n>             current attempt number (default 1, or next from --state)
//   --max-attempts <n>        bounded self-correction cap (default 2)
//   --state <path>            persist VerificationLoopState across runs (implies --failure-packet)
//   --out <path>              write JSON report/packets to disk
//   --ledger                  append proof receipts and timing to the Run Ledger
//   --run-id <id>             Run Ledger runId (implies --ledger; also ENGINE_RUN_LEDGER_RUN_ID)
//   --ledger-dir <dir>        override Run Ledger storage directory
//   --trigger <kind>          trigger kind (issue|pr|manual|schedule)
//   --trigger-ref <ref>       trigger reference (e.g. OSS-397 or PR URL)
//   --repro <cmd>             command that must fail on --base and pass on current tree
//   --base <ref>              git ref for --repro red-before-green verification

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  createVerificationLoop,
  DEFAULT_MAX_ATTEMPTS,
  formatEscalationSummary,
  formatFailurePacket,
  loadLoopState,
  saveLoopState,
  transitionVerificationLoop,
  type VerificationLoopState,
} from "../lib/failure-packet.ts";
import { getProjectName, runGit } from "../lib/git.ts";
import { isoNow } from "../lib/platform.ts";
import {
  allGreen,
  detectDeslop,
  detectGates,
  detectReactDoctor,
  extractFailurePackets,
  formatReport,
  type GateResult,
  type ReproResult,
  runDeslop,
  runGates,
  runReactDoctor,
  runReproGate,
} from "../lib/proof-of-work.ts";
import { appendRun, createRunId, getRun, proofReceiptsFromGateResults } from "../lib/run-ledger.ts";
import {
  ATTEMPT_ID_RE,
  type RunEventIdentity,
  type TriggerKind,
  TriggerKindSchema,
} from "../schemas/run-ledger.ts";

export interface ProofLedgerConfig {
  enabled: boolean;
  runId?: string;
  ledgerDir?: string;
  trigger?: TriggerKind;
  triggerRef?: string;
  /** Identity of the attempt this proof belongs to (for example a blueprint
   *  stage attempt). The ledger records one proof event per attempt. */
  attemptId?: string;
}

export interface ProofReproConfig {
  command: string;
  baseRef: string;
}

export interface ProofCliOptions {
  json: boolean;
  failurePacket: boolean;
  attempt?: number;
  maxAttempts: number;
  statePath?: string;
  outPath?: string;
  ledger?: ProofLedgerConfig;
  repro?: ProofReproConfig;
}

const USAGE =
  "Usage: proof [--failure-packet] [--json] [--attempt N] [--max-attempts N] [--state <path>] [--out <path>] [--repro <cmd> --base <ref>] [--ledger] [--run-id <id>] [--ledger-dir <dir>] [--trigger <kind>] [--trigger-ref <ref>] [--attempt-id <id>]";

function parsePositiveInt(raw: string | undefined, flag: string): number {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new Error(`${flag} requires a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${flag} requires a positive integer`);
  }
  return value;
}

function parseFlagValue(raw: string | undefined, flag: string): string {
  if (!raw || raw.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return raw;
}

export function parseProofArgs(argv: readonly string[]): ProofCliOptions {
  let ledgerFlag = false;
  let runIdFlag: string | undefined;
  let ledgerDir: string | undefined;
  let triggerFlag: string | undefined;
  let triggerRefFlag: string | undefined;
  let attemptIdFlag: string | undefined;
  let reproCommand: string | undefined;
  let baseRef: string | undefined;

  const options: Omit<ProofCliOptions, "ledger" | "repro"> = {
    json: false,
    failurePacket: false,
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--json") {
      options.json = true;
      options.failurePacket = true;
    } else if (arg === "--failure-packet") {
      options.failurePacket = true;
    } else if (arg === "--attempt") {
      options.attempt = parsePositiveInt(argv[++i], "--attempt");
    } else if (arg === "--max-attempts") {
      options.maxAttempts = parsePositiveInt(argv[++i], "--max-attempts");
    } else if (arg === "--state") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--state requires a file path");
      options.statePath = value;
      options.failurePacket = true;
    } else if (arg === "--out") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--out requires a file path");
      options.outPath = value;
      options.failurePacket = true;
    } else if (arg === "--repro") {
      reproCommand = parseFlagValue(argv[++i], "--repro");
    } else if (arg === "--base") {
      baseRef = parseFlagValue(argv[++i], "--base");
    } else if (arg === "--ledger") {
      ledgerFlag = true;
    } else if (arg === "--run-id") {
      runIdFlag = parseFlagValue(argv[++i], "--run-id");
    } else if (arg === "--ledger-dir") {
      ledgerDir = parseFlagValue(argv[++i], "--ledger-dir");
    } else if (arg === "--trigger") {
      triggerFlag = parseFlagValue(argv[++i], "--trigger");
    } else if (arg === "--trigger-ref") {
      triggerRefFlag = parseFlagValue(argv[++i], "--trigger-ref");
    } else if (arg === "--attempt-id") {
      attemptIdFlag = parseFlagValue(argv[++i], "--attempt-id");
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (reproCommand !== undefined && baseRef === undefined) {
    throw new Error("--repro requires --base <ref>");
  }
  if (baseRef !== undefined && reproCommand === undefined) {
    throw new Error("--base requires --repro <cmd>");
  }

  const envRunId = process.env.ENGINE_RUN_LEDGER_RUN_ID?.trim() || undefined;
  const envEnabled =
    process.env.ENGINE_RUN_LEDGER === "1" || process.env.ENGINE_RUN_LEDGER === "true";
  const runId = runIdFlag ?? envRunId;
  const enabled = Boolean(ledgerFlag || runId || envEnabled);
  const triggerRaw = triggerFlag ?? process.env.ENGINE_RUN_LEDGER_TRIGGER?.trim();
  const trigger = triggerRaw ? TriggerKindSchema.parse(triggerRaw) : undefined;
  const triggerRef =
    triggerRefFlag ?? (process.env.ENGINE_RUN_LEDGER_TRIGGER_REF?.trim() || undefined);
  if (attemptIdFlag !== undefined && runId === undefined) {
    throw new Error("--attempt-id requires --run-id or ENGINE_RUN_LEDGER_RUN_ID");
  }
  if (attemptIdFlag !== undefined && !ATTEMPT_ID_RE.test(attemptIdFlag)) {
    throw new Error("--attempt-id must match [A-Za-z0-9._:-]{1,160}");
  }
  // An attempt only identifies an event within a named run; with a generated
  // runId every delivery is a new run anyway, so an env attempt is ignored.
  // An inherited value is checked in the ledger write, never here, so a bad
  // environment cannot stop the gates from running.
  const attemptId =
    runId === undefined
      ? undefined
      : (attemptIdFlag ?? (process.env.ENGINE_RUN_ATTEMPT_ID?.trim() || undefined));

  return {
    ...options,
    ...(reproCommand !== undefined && baseRef !== undefined
      ? { repro: { command: reproCommand, baseRef } }
      : {}),
    ...(enabled
      ? {
          ledger: {
            enabled,
            runId,
            ledgerDir,
            trigger,
            triggerRef,
            ...(attemptId !== undefined ? { attemptId } : {}),
          },
        }
      : {}),
  };
}

function proofEventIdentity(attemptId: string | undefined): RunEventIdentity | undefined {
  if (attemptId === undefined) return undefined;
  if (ATTEMPT_ID_RE.test(attemptId)) return { attemptId, type: "proof" };
  console.error(
    "Warning: ignoring ENGINE_RUN_ATTEMPT_ID that does not match [A-Za-z0-9._:-]{1,160}; this proof counts as its own event",
  );
  return undefined;
}

async function emitProofToLedger(
  config: ProofLedgerConfig,
  cwd: string,
  results: GateResult[],
  startedAt: string,
  endedAt: string,
  durationMs: number,
  green: boolean,
  repro?: ReproResult,
): Promise<void> {
  try {
    const runId = config.runId ?? createRunId("proof");
    const existing = await getRun(runId, config.ledgerDir);
    const [rawBranch, repo] = await Promise.all([
      runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd }),
      getProjectName(),
    ]);
    const branch = rawBranch && rawBranch !== "HEAD" ? rawBranch : undefined;

    await appendRun(
      runId,
      {
        ...(!existing || config.trigger || config.triggerRef
          ? {
              trigger: {
                kind: config.trigger ?? existing?.trigger.kind ?? "manual",
                ...(config.triggerRef ? { ref: config.triggerRef } : {}),
              },
            }
          : {}),
        repo,
        ...(branch ? { branch } : {}),
        worktree: cwd,
        steps: [
          {
            name: "proof-of-work",
            status: green ? "succeeded" : "failed",
            startedAt,
            endedAt,
            durationMs,
          },
        ],
        proofReceipts: proofReceiptsFromGateResults(results, endedAt),
        ...(repro
          ? {
              metadata: {
                reproBaseRevision: repro.baseRevision,
                reproHeadRevision: repro.headRevision,
                reproBaseExitCode: repro.baseExitCode,
                reproHeadExitCode: repro.headExitCode,
                reproPassed: repro.passed,
              },
            }
          : {}),
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          wallClockMs: durationMs,
          models: [],
        },
        ...(!existing ? { outcome: green ? "succeeded" : "failed" } : {}),
      },
      config.ledgerDir,
      proofEventIdentity(config.attemptId),
    );
  } catch (err) {
    console.error(`Warning: failed to write run ledger: ${(err as Error).message}`);
  }
}

async function runMain(): Promise<number> {
  let options: ProofCliOptions;
  try {
    options = parseProofArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
    return 1;
  }

  const pkg = (await Bun.file("package.json")
    .json()
    .catch(() => ({}))) as {
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const gates = detectGates(pkg.scripts ?? {});
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const hasReactDoctor = detectReactDoctor(deps);
  const hasDeslop = detectDeslop(deps);

  const advisoryLabels = [
    ...(hasReactDoctor ? ["react-doctor (advisory)"] : []),
    ...(hasDeslop ? ["deslop (advisory)"] : []),
  ];

  let loopState: VerificationLoopState | undefined;
  if (options.statePath) {
    loopState = await loadLoopState(options.statePath, { maxAttempts: options.maxAttempts });
  }
  const effectiveAttempt = options.attempt ?? (loopState ? loopState.packets.length + 1 : 1);

  if (gates.length === 0 && advisoryLabels.length === 0 && !options.repro) {
    if (loopState && options.statePath) {
      loopState = transitionVerificationLoop(loopState, { type: "pass" });
      await saveLoopState(options.statePath, loopState);
    }
    const payload = {
      reviewReady: true,
      gates: [] as GateResult[],
      failurePackets: [],
      ...(loopState ? { loopState } : {}),
    };
    if (options.outPath) {
      await mkdir(dirname(options.outPath), { recursive: true });
      await writeFile(options.outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    }
    if (options.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(
        "Proof of work: no verify scripts (typecheck/test/lint) in package.json — skipping.",
      );
    }
    if (options.ledger?.enabled) {
      const now = isoNow();
      await emitProofToLedger(options.ledger, process.cwd(), [], now, now, 0, true);
    }
    return 0;
  }

  if (!options.json) {
    const labels = [...gates, ...(options.repro ? ["repro"] : []), ...advisoryLabels];
    console.log(`Running proof-of-work gates: ${labels.join(", ")} …\n`);
  }

  const cwd = process.cwd();
  const startedAt = isoNow();
  const startedMs = performance.now();
  const results = await runGates(gates, cwd, {
    collectFailurePacket: options.failurePacket,
    attempt: effectiveAttempt,
    maxAttempts: options.maxAttempts,
  });
  let reproResult: ReproResult | undefined;
  if (options.repro) {
    try {
      const outcome = await runReproGate({
        command: options.repro.command,
        baseRef: options.repro.baseRef,
        cwd,
        collectFailurePacket: options.failurePacket,
        attempt: effectiveAttempt,
        maxAttempts: options.maxAttempts,
      });
      reproResult = outcome.repro;
      results.push(outcome.gate);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`proof: ${message}`);
      return 1;
    }
  }
  if (hasReactDoctor) results.push(await runReactDoctor(cwd));
  if (hasDeslop) results.push(await runDeslop(cwd));
  const endedAt = isoNow();
  const durationMs = Math.max(0, Math.round(performance.now() - startedMs));

  const reviewReady = allGreen(results);
  const failurePackets = options.failurePacket ? extractFailurePackets(results) : [];

  if (options.failurePacket && (options.statePath || failurePackets.length > 0)) {
    const baseState = loopState ?? createVerificationLoop({ maxAttempts: options.maxAttempts });
    if (reviewReady) {
      loopState = transitionVerificationLoop(baseState, { type: "pass" });
    } else if (failurePackets[0]) {
      // Advance the bounded loop with the first (cheapest-failure-first) failing gate packet.
      loopState = transitionVerificationLoop(baseState, {
        type: "failure",
        packet: failurePackets[0],
      });
    }
    if (options.statePath && loopState) {
      await saveLoopState(options.statePath, loopState);
    }
  }

  const payload = {
    reviewReady,
    gates: results,
    failurePackets,
    ...(reproResult ? { repro: reproResult } : {}),
    ...(loopState ? { loopState } : {}),
  };

  if (options.outPath) {
    await mkdir(dirname(options.outPath), { recursive: true });
    await writeFile(options.outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }

  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(formatReport(results));
    if (options.failurePacket && !reviewReady) {
      console.log("");
      if (loopState?.status === "escalate") {
        console.log(formatEscalationSummary(loopState.escalation));
      } else {
        for (const packet of failurePackets) {
          console.log(formatFailurePacket(packet));
        }
        if (loopState?.status === "change_approach" || loopState?.status === "continue") {
          console.log(`\nLoop decision (${loopState.status}): ${loopState.reason}`);
        }
      }
    }
  }

  if (options.ledger?.enabled) {
    await emitProofToLedger(
      options.ledger,
      cwd,
      results,
      startedAt,
      endedAt,
      durationMs,
      reviewReady,
      reproResult,
    );
  }

  return reviewReady ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = await runMain();
}
