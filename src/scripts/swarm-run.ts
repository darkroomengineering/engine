#!/usr/bin/env bun

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { Harness } from "../lib/audit-routing.ts";
import {
  cleanupSwarmBoardDir,
  SWARM_BOARD_FILENAME,
  SWARM_BOARD_MARKER_FILENAME,
} from "../lib/swarm-board.ts";
import {
  appendSwarmRunTelemetry,
  cleanupSwarmWorktrees,
  executeSwarmBatch,
  landSwarmWorktrees,
  type SwarmProgressEvent,
} from "../lib/swarm-exec.ts";
import { detectCurrentHost, probeSwarmEnvironment } from "../lib/swarm-probe.ts";
import {
  type AllowedProviders,
  type CurrentHost,
  loadSwarmHostPolicy,
  loadSwarmRepoConfig,
  planSwarmBatch,
  type SwarmBatchSpec,
  SwarmBatchSpecSchema,
  type SwarmEnvironment,
  type SwarmFamily,
  SwarmFamilySchema,
  type SwarmHarness,
  type SwarmHostPolicy,
  type SwarmPlan,
  type SwarmRepoConfig,
} from "../lib/swarm-routing.ts";
import { resolveRepoContext } from "../lib/writer-scope.ts";

const USAGE = `Usage: swarm-run.ts <probe|plan|run|land|cleanup> [options]

Subcommands:
  probe [--verify-auth] [--json]
      Detect current host, installed CLIs (claude, codex, agy), and quota health
      without spawning models (unmeasured quota reports "unknown").

  plan [--file <path>] [--allow-providers <all|claude,codex,agy>] [--author <claude|codex|gemini>]
       [--no-spread] [--verify-auth] [--json]
      Route a JSON batch of lanes (from --file or stdin) across installed CLIs and validate
      disjoint write scopes and DAG waves without spawning any workers. Exits 0 if runnable, 2 if blocked.
      Without --allow-providers (or operator policy in ~/.claude/swarm.json), routing stays on the
      current host; manifest provider fields can only narrow what is allowed and can never widen it.
      Repo-level .engine/swarm.json may only set non-privileged defaults (maxConcurrency, spread).

  run [--file <path>] [--allow-providers <all|claude,codex,agy>] [--author <claude|codex|gemini>]
      [--max-concurrency <1-8>] [--worktree-root <dir>] [--allow-verify | --no-allow-verify]
      [--board | --no-board] [--no-verify-retry] [--no-spread] [--no-fallback]
      [--keep-clean-worktrees] [--quiet] [--verify-auth] [--json]
      Execute the planned batch wave by wave (read-only lanes on repo, write lanes in isolated
      git worktrees). Native-MCP lanes return status "delegate-native" for the host lead.
      Parallel read waves (2+ read lanes) or --board create an append-only claim/dead-end board
      (.engine-swarm-board.jsonl) for read lanes only; write-lane path fencing is unchanged.
      Without --allow-providers (or operator policy in ~/.claude/swarm.json), routing stays on the
      current host. Pass --allow-verify (or configure ~/.claude/swarm.json) to authorize manifest
      "verify" commands, or --no-allow-verify to override operator policy and block verify.

  land <worktree-root> [--keep-worktrees]
      Verify and apply disjoint diffs from <worktree-root> onto the repository working tree,
      then remove the worktrees unless --keep-worktrees is passed.

  cleanup <worktree-root|board-dir>
      Remove swarm worktrees created under <worktree-root> (or a read-only swarm board directory
      created for parallel read batches) and prune git worktree refs.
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
  readonly allowVerifyRetry?: boolean;
  readonly board?: boolean;
  readonly keepCleanWorktrees?: boolean;
  readonly keepWorktrees?: boolean;
  readonly quiet?: boolean;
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
  let allowVerify: boolean | undefined;
  let allowVerifyRetry: boolean | undefined;
  let board: boolean | undefined;
  let keepCleanWorktrees = false;
  let keepWorktrees = false;
  let quiet = false;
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
    } else if (arg === "--no-allow-verify") {
      allowVerify = false;
    } else if (arg === "--no-verify-retry") {
      allowVerifyRetry = false;
    } else if (arg === "--board") {
      board = true;
    } else if (arg === "--no-board") {
      board = false;
    } else if (arg === "--keep-clean-worktrees") {
      keepCleanWorktrees = true;
    } else if (arg === "--keep-worktrees") {
      keepWorktrees = true;
    } else if (arg === "--quiet") {
      quiet = true;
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
    allowVerifyRetry,
    board,
    keepCleanWorktrees,
    keepWorktrees,
    quiet,
    verifyAuth,
    json,
    positionals,
  };
}

async function readRawManifestText(flags: CliFlags): Promise<string> {
  const rawText = flags.file
    ? await readFile(flags.file, "utf8")
    : await new Response(Bun.stdin.stream()).text();
  if (!rawText.trim()) throw new Error("Provide a batch JSON manifest via stdin or --file <path>.");
  return rawText;
}

function parseBatchSpec(
  rawText: string,
  flags: CliFlags,
  repoConfig: SwarmRepoConfig | null,
  hostPolicy: SwarmHostPolicy | null,
): SwarmBatchSpec {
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
  if (flags.maxConcurrency !== undefined) {
    merged.maxConcurrency = flags.maxConcurrency;
  } else if (merged.maxConcurrency === undefined) {
    const fallbackConcurrency = repoConfig?.maxConcurrency ?? hostPolicy?.maxConcurrency;
    if (fallbackConcurrency !== undefined) merged.maxConcurrency = fallbackConcurrency;
  }
  if (flags.spread !== undefined) {
    merged.spread = flags.spread;
  } else if (merged.spread === undefined) {
    const fallbackSpread = repoConfig?.spread ?? hostPolicy?.spread;
    if (fallbackSpread !== undefined) merged.spread = fallbackSpread;
  }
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
  if (plan.waves.length > 0) {
    lines.push(`Waves: ${plan.waves.map((wave) => `[${wave.join(", ")}]`).join(" -> ")}`);
  }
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
  for (const err of plan.dependencyErrors) {
    lines.push(`  [deps]    ${err.code}: ${err.message}`);
  }
  return lines.join("\n");
}

function formatProgressEvent(event: SwarmProgressEvent): string {
  switch (event.type) {
    case "wave-start":
      return `[swarm] wave ${event.waveIndex + 1}/${event.totalWaves}: [${event.lanes.join(", ")}]`;
    case "lane-start":
      return `[swarm] start ${event.laneId} (${event.role}/${event.mode}) -> ${event.harness}:${event.model}`;
    case "lane-verify-retry":
      return `[swarm] retry ${event.laneId} verify failed (exit ${event.exitCode}): ${event.command}`;
    case "lane-done": {
      const secs =
        event.durationMs !== undefined ? ` ${(event.durationMs / 1000).toFixed(1)}s` : "";
      const retries = event.verifyRetries ? ` retries=${event.verifyRetries}` : "";
      const target = event.harness ? ` (${event.harness}:${event.model})` : "";
      return `[swarm] done  ${event.laneId} ${event.status}${target}${secs}${retries}`;
    }
  }
}

/** Compute the exact set of harnesses that routing can possibly select, so
 *  excluded harnesses (especially `agy usage --json`) are never spawned. */
function resolveProbeHarnesses(
  batch: SwarmBatchSpec,
  currentHost: CurrentHost,
  allowProviders?: AllowedProviders,
): SwarmHarness[] {
  if (allowProviders === undefined) {
    return currentHost !== "standalone" ? [currentHost] : [];
  }
  const ceiling: SwarmHarness[] =
    allowProviders === "all" ? ["claude", "codex", "agy"] : [...new Set(allowProviders)];
  if (batch.allowedHarnesses !== undefined) {
    const requested = new Set(batch.allowedHarnesses);
    return ceiling.filter((harness) => requested.has(harness));
  }
  if (batch.allowAllInstalled === false) {
    return currentHost !== "standalone" && ceiling.includes(currentHost) ? [currentHost] : [];
  }
  return ceiling;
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
      const [rawText, repoContext] = await Promise.all([
        readRawManifestText(flags),
        resolveRepoContext(process.cwd()),
      ]);
      const [repoConfig, hostPolicy] = await Promise.all([
        loadSwarmRepoConfig(repoContext.worktreeRoot),
        loadSwarmHostPolicy(repoContext.worktreeRoot),
      ]);
      const batch = parseBatchSpec(rawText, flags, repoConfig, hostPolicy);
      const effectiveAllowProviders = flags.allowProviders ?? hostPolicy?.allowProviders;
      const harnesses = resolveProbeHarnesses(
        batch,
        detectCurrentHost(process.env),
        effectiveAllowProviders,
      );
      const env = await probeSwarmEnvironment({ verifyAuth: flags.verifyAuth, harnesses });
      const plan = planSwarmBatch(batch, env, repoContext, {
        allowProviders: effectiveAllowProviders,
      });
      console.log(flags.json ? JSON.stringify(plan, null, 2) : formatPlan(plan));
      return plan.ok ? 0 : 2;
    }
    if (subcommand === "run") {
      const [rawText, repoContext] = await Promise.all([
        readRawManifestText(flags),
        resolveRepoContext(process.cwd()),
      ]);
      const [repoConfig, hostPolicy] = await Promise.all([
        loadSwarmRepoConfig(repoContext.worktreeRoot),
        loadSwarmHostPolicy(repoContext.worktreeRoot),
      ]);
      const batch = parseBatchSpec(rawText, flags, repoConfig, hostPolicy);
      const effectiveAllowProviders = flags.allowProviders ?? hostPolicy?.allowProviders;
      const effectiveAllowVerify = flags.allowVerify ?? hostPolicy?.allowVerify ?? false;
      const harnesses = resolveProbeHarnesses(
        batch,
        detectCurrentHost(process.env),
        effectiveAllowProviders,
      );
      const env = await probeSwarmEnvironment({ verifyAuth: flags.verifyAuth, harnesses });
      const receipt = await executeSwarmBatch(batch, env, {
        repoRoot: repoContext.worktreeRoot,
        worktreeRoot: flags.worktreeRoot,
        allowProviders: effectiveAllowProviders,
        allowFallback: flags.allowFallback,
        allowVerify: effectiveAllowVerify,
        allowVerifyRetry: flags.allowVerifyRetry,
        board: flags.board,
        cleanupCleanWorktrees: !flags.keepCleanWorktrees,
        onProgress: flags.quiet
          ? undefined
          : (event) => {
              process.stderr.write(`${formatProgressEvent(event)}\n`);
            },
      });
      await appendSwarmRunTelemetry(receipt);
      console.log(JSON.stringify(receipt, null, 2));
      return receipt.ok ? 0 : 2;
    }
    if (subcommand === "land") {
      const target = flags.positionals[0];
      if (!target) throw new Error("land requires <worktree-root>.");
      const repoContext = await resolveRepoContext(process.cwd());
      const res = await landSwarmWorktrees(repoContext.worktreeRoot, target, {
        keepWorktrees: flags.keepWorktrees,
      });
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    if (subcommand === "cleanup") {
      const target = flags.positionals[0];
      if (!target) throw new Error("cleanup requires <worktree-root|board-dir>.");
      const resolvedTarget = resolve(target);
      const boardCandidateDir =
        basename(resolvedTarget) === SWARM_BOARD_FILENAME
          ? dirname(resolvedTarget)
          : resolvedTarget;
      if (existsSync(join(boardCandidateDir, SWARM_BOARD_MARKER_FILENAME))) {
        const res = await cleanupSwarmBoardDir(target);
        console.log(JSON.stringify(res, null, 2));
        return 0;
      }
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
