#!/usr/bin/env bun
// `bun run proof` — the proof-of-work gate. Runs the project's verification
// battery (typecheck/test/lint detected from package.json) and prints a single
// review-ready verdict. Exit 0 = review-ready, exit 1 = a gate failed.
//
// Optional flags enable structured failure-packet emission and bounded retry
// loop tracking without altering the default human output contract:
//   --failure-packet          attach redacted, byte-capped failure packets on red gates
//   --json                    emit machine-readable JSON (implies --failure-packet)
//   --attempt <n>             current attempt number (default 1, or next from --state)
//   --max-attempts <n>        bounded self-correction cap (default 2)
//   --state <path>            persist VerificationLoopState across runs (implies --failure-packet)
//   --out <path>              write JSON report/packets to disk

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
import {
  allGreen,
  detectDeslop,
  detectGates,
  detectReactDoctor,
  extractFailurePackets,
  formatReport,
  type GateResult,
  runDeslop,
  runGates,
  runReactDoctor,
} from "../lib/proof-of-work.ts";

export interface ProofCliOptions {
  json: boolean;
  failurePacket: boolean;
  attempt?: number;
  maxAttempts: number;
  statePath?: string;
  outPath?: string;
}

const USAGE =
  "Usage: proof [--failure-packet] [--json] [--attempt N] [--max-attempts N] [--state <path>] [--out <path>]";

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

export function parseProofArgs(argv: readonly string[]): ProofCliOptions {
  const options: ProofCliOptions = {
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
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return options;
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

  if (gates.length === 0 && advisoryLabels.length === 0) {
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
    return 0;
  }

  if (!options.json) {
    console.log(`Running proof-of-work gates: ${[...gates, ...advisoryLabels].join(", ")} …\n`);
  }

  const cwd = process.cwd();
  const results = await runGates(gates, cwd, {
    collectFailurePacket: options.failurePacket,
    attempt: effectiveAttempt,
    maxAttempts: options.maxAttempts,
  });
  if (hasReactDoctor) results.push(await runReactDoctor(cwd));
  if (hasDeslop) results.push(await runDeslop(cwd));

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

  return reviewReady ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = await runMain();
}
