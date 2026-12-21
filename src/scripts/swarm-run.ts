#!/usr/bin/env bun

import { readFile } from "node:fs/promises";
import { Harness } from "../lib/audit-routing.ts";
import { cleanupSwarmWorktrees, executeSwarmBatch } from "../lib/swarm-exec.ts";
import { probeSwarmEnvironment } from "../lib/swarm-probe.ts";
import {
  planSwarmBatch,
  type SwarmBatchSpec,
  SwarmBatchSpecSchema,
  type SwarmEnvironment,
  type SwarmFamily,
  SwarmFamilySchema,
  type SwarmHarness,
  type SwarmPlan,
} from "../lib/swarm-routing.ts";
import { resolveRepoContext } from "../lib/writer-scope.ts";

const USAGE = `Usage: swarm-run.ts <probe|plan|run|cleanup> [options]

Subcommands:
  probe [--verify-auth] [--json]
      Detect current host, installed CLIs (claude, codex, agy), and quota health
      without spawning models (unmeasured quota reports "unknown").

  plan [--file <path>] [--allow-providers <all|claude,codex,agy>] [--author <claude|codex|gemini>]
       [--no-spread] [--verify-auth] [--json]
      Route a JSON batch of lanes (from --file or stdin) across installed CLIs and validate
      disjoint write scopes without spawning any workers. Exits 0 if runnable, 2 if blocked.
      Without --allow-providers, routing stays on the current host; manifest provider fields
      can only narrow what --allow-providers allows and can never widen it.

  run [--file <path>] [--allow-providers <all|claude,codex,agy>] [--author <claude|codex|gemini>]
      [--max-concurrency <1-8>] [--worktree-root <dir>] [--allow-verify] [--no-spread]
      [--no-fallback] [--keep-clean-worktrees] [--verify-auth] [--json]
      Execute the planned batch in parallel (read-only lanes on repo, write lanes in isolated
      git worktrees). Native-MCP lanes return status "delegate-native" for the host lead.
      Without --allow-providers, routing stays on the current host.
      Pass --allow-verify to authorize executing manifest "verify" shell commands on the host.

  cleanup <worktree-root>
      Remove swarm worktrees created under <worktree-root> and prune git worktree refs.
`;

interface CliFlags {
  readonly file?: string;
  readonly allowProviders?: "all" | SwarmHarness[];
  readonly author?: SwarmFamily;
  readonly maxConcurrency?: number;
  readonly worktreeRoot?: string;
  readonly spread?: boolean;
  readonly allowFallback?: boolean;
  readonly allowVerify?: boolean;
  readonly keepCleanWorktrees?: boolean;
  readonly verifyAuth?: boolean;
  readonly json?: boolean;
  readonly positionals: string[];
}

function parseFlags(args: string[]): CliFlags {
  let file: string | undefined;
  let allowProviders: "all" | SwarmHarness[] | undefined;
  let author: SwarmFamily | undefined;
  let maxConcurrency: number | undefined;
  let worktreeRoot: string | undefined;
  let spread: boolean | undefined;
  let allowFallback: boolean | undefined;
  let allowVerify = false;
  let keepCleanWorktrees = false;
  let verifyAuth = false;
  let json = false;
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    const next = () => {
      const val = args[++i];
      if (!val || val.startsWith("--")) throw new Error(`${arg} requires a value.`);
      return val;
    };
    if (arg === "--file") {
      file = next();
    } else if (arg === "--allow-providers" || arg.startsWith("--allow-providers=")) {
      const raw = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : next();
      if (raw === "all") {
        allowProviders = "all";
      } else {
        const list = raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (list.length === 0)
          throw new Error("--allow-providers requires 'all' or provider names.");
        allowProviders = list.map((item) => Harness.parse(item));
      }
    } else if (arg === "--author" || arg.startsWith("--author=")) {
      const raw = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : next();
      author = SwarmFamilySchema.parse(raw);
    } else if (arg === "--max-concurrency" || arg.startsWith("--max-concurrency=")) {
      const raw = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : next();
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 8) {
        throw new Error("--max-concurrency must be an integer between 1 and 8.");
      }
      maxConcurrency = parsed;
    } else if (arg === "--worktree-root" || arg.startsWith("--worktree-root=")) {
      worktreeRoot = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : next();
    } else if (arg === "--no-spread") {
      spread = false;
    } else if (arg === "--no-fallback") {
      allowFallback = false;
    } else if (arg === "--allow-verify") {
      allowVerify = true;
    } else if (arg === "--keep-clean-worktrees") {
      keepCleanWorktrees = true;
    } else if (arg === "--verify-auth") {
      verifyAuth = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  return {
    file,
    allowProviders,
    author,
    maxConcurrency,
    worktreeRoot,
    spread,
    allowFallback,
    allowVerify,
    keepCleanWorktrees,
    verifyAuth,
    json,
    positionals,
  };
}

async function readBatchSpec(flags: CliFlags): Promise<SwarmBatchSpec> {
  const rawText = flags.file
    ? await readFile(flags.file, "utf8")
    : await new Response(Bun.stdin.stream()).text();
  if (!rawText.trim()) throw new Error("Provide a batch JSON manifest via stdin or --file <path>.");
  const raw = JSON.parse(rawText) as Record<string, unknown>;
  const merged: Record<string, unknown> = { ...raw };
  if (flags.author) {
    if (typeof raw.author === "string" && raw.author !== flags.author) {
      throw new Error(
        `Conflicting author declarations: manifest declares "${raw.author}" while --author passed "${flags.author}".`,
      );
    }
    merged.author = flags.author;
  }
  if (flags.maxConcurrency !== undefined) merged.maxConcurrency = flags.maxConcurrency;
  if (flags.spread !== undefined) merged.spread = flags.spread;
  return SwarmBatchSpecSchema.parse(merged);
}

function formatProbe(env: SwarmEnvironment): string {
  const lines = [`Host: ${env.currentHost}`];
  for (const harness of ["claude", "codex", "agy"] as const) {
    const h = env.harnesses[harness];
    const state = !h.installed
      ? "not-installed"
      : !h.available
        ? `unavailable (${h.reason})`
        : `ready [quota=${h.quotaBand}]`;
    lines.push(`  ${harness.padEnd(7)} ${state}`);
  }
  return lines.join("\n");
}

function formatPlan(plan: SwarmPlan): string {
  const lines = [
    `Swarm plan: ${plan.ok ? "READY" : "BLOCKED"} (host=${plan.currentHost}, allowed=${plan.allowedHarnesses.join(",") || "none"}, concurrency=${plan.maxConcurrency})`,
  ];
  for (const d of plan.decisions) {
    if (d.kind === "cli") {
      lines.push(
        `  [cli]     ${d.laneId} (${d.role}/${d.mode}) -> ${d.harness}:${d.model} — ${d.reason}`,
      );
    } else if (d.kind === "native-subagent") {
      lines.push(
        `  [native]  ${d.laneId} (${d.role}/${d.mode}) -> ${d.host}/${d.nativeAgent} (${d.model}) — ${d.reason}`,
      );
    } else {
      lines.push(`  [blocked] ${d.laneId} (${d.role}/${d.mode}) — ${d.reason}`);
    }
  }
  for (const err of plan.scopeErrors) {
    lines.push(`  [scope]   ${err.code}: ${err.message}`);
  }
  return lines.join("\n");
}

async function main(): Promise<number> {
  const [subcommand, ...rest] = process.argv.slice(2);
  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    console.log(USAGE);
    return 0;
  }
  try {
    const flags = parseFlags(rest);
    if (subcommand === "probe") {
      const env = await probeSwarmEnvironment({ verifyAuth: flags.verifyAuth });
      console.log(flags.json ? JSON.stringify(env, null, 2) : formatProbe(env));
      return 0;
    }
    if (subcommand === "plan") {
      const [env, batch, repoContext] = await Promise.all([
        probeSwarmEnvironment({ verifyAuth: flags.verifyAuth }),
        readBatchSpec(flags),
        resolveRepoContext(process.cwd()),
      ]);
      const plan = planSwarmBatch(batch, env, repoContext, {
        allowProviders: flags.allowProviders,
      });
      console.log(flags.json ? JSON.stringify(plan, null, 2) : formatPlan(plan));
      return plan.ok ? 0 : 2;
    }
    if (subcommand === "run") {
      const [env, batch] = await Promise.all([
        probeSwarmEnvironment({ verifyAuth: flags.verifyAuth }),
        readBatchSpec(flags),
      ]);
      const receipt = await executeSwarmBatch(batch, env, {
        repoRoot: process.cwd(),
        worktreeRoot: flags.worktreeRoot,
        allowProviders: flags.allowProviders,
        allowFallback: flags.allowFallback,
        allowVerify: flags.allowVerify,
        cleanupCleanWorktrees: !flags.keepCleanWorktrees,
      });
      console.log(JSON.stringify(receipt, null, 2));
      return receipt.ok ? 0 : 2;
    }
    if (subcommand === "cleanup") {
      const target = flags.positionals[0];
      if (!target) throw new Error("cleanup requires <worktree-root>.");
      const repoContext = await resolveRepoContext(process.cwd());
      const res = await cleanupSwarmWorktrees(repoContext.worktreeRoot, target);
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    console.error(`Unknown subcommand "${subcommand}".\n\n${USAGE}`);
    return 1;
  } catch (error) {
    console.error(`swarm-run: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main());
}
