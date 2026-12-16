#!/usr/bin/env bun
import { blindArmReports } from "./scoring.ts";
import { MIN_ALTERNATING_ROUNDS, runDelegationBenchmark } from "./runner.ts";

function parseArgs(argv: readonly string[]): {
  rounds: number;
  verifyPolicy: boolean;
  blind: boolean;
} {
  let rounds = MIN_ALTERNATING_ROUNDS;
  let verifyPolicy = false;
  let blind = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--verify-policy") {
      verifyPolicy = true;
    } else if (arg === "--blind") {
      blind = true;
    } else if (arg === "--rounds") {
      const next = argv[i + 1];
      const parsed = Number(next);
      if (!Number.isInteger(parsed) || parsed < MIN_ALTERNATING_ROUNDS) {
        throw new Error(`--rounds must be an integer >= ${MIN_ALTERNATING_ROUNDS}`);
      }
      rounds = parsed;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun bench/delegation/cli.ts [--rounds N] [--verify-policy] [--blind]\n" +
          "Runs the OSS-409 offline delegation benchmark with synthetic/public-OSS fixtures only.\n" +
          "Live API arms (Jev, Gemini Decision 2) are reported as untested.",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg ?? ""}`);
    }
  }

  return { rounds, verifyPolicy, blind };
}

if (import.meta.main) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const report = await runDelegationBenchmark({
      rounds: opts.rounds,
      verifyPolicy: opts.verifyPolicy,
      policyApproved: false,
    });

    if (opts.blind) {
      const { blinded } = blindArmReports(report.arms);
      console.log(
        JSON.stringify(
          {
            schemaVersion: report.schemaVersion,
            issue: report.issue,
            protocolDigest: report.protocol.protocolDigest,
            blindedArms: blinded,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(JSON.stringify(report, null, 2));
    }

    if (report.policyVerification && !report.policyVerification.passed) {
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
  }
}
