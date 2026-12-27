#!/usr/bin/env bun
// `bun run run-ledger` — CLI for recording, appending, querying, and
// summarizing Engine's unified per-run telemetry ledger.
//
// Subcommands:
//   record   Create or replace a run entry
//   append   Append steps, proof receipts, artifacts, usage, or status updates
//   get      Fetch a single run by runId
//   list     List runs with optional filters
//   summary  Aggregate run counts, proof verdicts, artifacts, and token/cost usage
//
// Every subcommand accepts `--dir <path>` (defaults to $ENGINE_RUN_LEDGER_DIR
// or ~/.claude/state/run-ledger) and `--json` for machine-readable output.

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { attemptPatch, attemptSummary } from "../lib/run-attempts.ts";
import {
  appendRun,
  createRunId,
  formatRunDetail,
  formatRunList,
  formatRunSummary,
  getRun,
  listRuns,
  type ListRunsFilter,
  recordRun,
  summarizeRuns,
} from "../lib/run-ledger.ts";
import {
  ArtifactKindSchema,
  ProofReceiptSchema,
  ProofVerdictSchema,
  RunArtifactSchema,
  type RunEventIdentity,
  RunEventIdentitySchema,
  RunFailureSchema,
  type RunLedgerEntryInput,
  type RunLedgerPatchInput,
  type RunMetadata,
  RunOutcomeSchema,
  RunStepSchema,
  RunStepStatusSchema,
  RunUsageSchema,
  TriggerKindSchema,
} from "../schemas/run-ledger.ts";

const USAGE = `Usage: run-ledger <command> [options]

Commands:
  record   Create or replace a run entry
  append   Append updates (steps, proof receipts, artifacts, usage, outcome) to a run
  attempt  Save one measured attempt (--run-id <id> --attempt-id <id> --input <file|->)
  attempts Export the bounded attempt summary for Programa (--run-id <id>, JSON)
  get      Show one run by runId
  list     List runs with optional filters
  summary  Roll up outcomes, triggers, proof receipts, artifacts, and usage

Common options:
  --dir <path>          Ledger directory (default: $ENGINE_RUN_LEDGER_DIR or ~/.claude/state/run-ledger)
  --json                Print JSON instead of human-readable output

Write options (record / append):
  --run-id <id>         Run identifier (auto-generated on record when omitted)
  --input <file|->      JSON payload file (or "-" for stdin); flags override matching fields
  --trigger <kind>      issue | pr | manual | schedule
  --trigger-ref <ref>   Issue/PR/schedule reference (e.g. OSS-397)
  --trigger-url <url>   Trigger URL
  --trigger-actor <a>   Trigger actor
  --outcome <outcome>   succeeded | failed | escalated | cancelled | in_progress
  --repo <name>         Repository name
  --branch <name>       Git branch
  --worktree <path>     Worktree path
  --pr-url <url>        Pull request URL
  --summary <text>      Short run summary
  --session-id <id>     Associated session-ledger session ID
  --step <json>         Repeatable RunStep JSON object
  --receipt <json>      Repeatable ProofReceipt JSON object
  --artifact <json>     Repeatable RunArtifact JSON object
  --failure <json>      Repeatable RunFailure JSON object
  --usage <json>        RunUsage JSON object
  --meta <k=v>          Repeatable metadata key=value pair

Event identity (append):
  --event-type <type>   Record this append at most once per attempt and type
                        (e.g. usage, proof); a repeat with the same payload is a
                        no-op and a different payload is an error
  --attempt-id <id>     Attempt the event belongs to (default: $ENGINE_RUN_ATTEMPT_ID)

Shorthand append flags:
  --step-name <n> --step-status <s> [--step-duration-ms <ms>] [--step-detail <d>]
  --receipt-gate <g> --receipt-verdict <pass|fail|cannot_tell> [--receipt-detail <d>] [--receipt-command <c>]
  --artifact-kind <k> [--artifact-path <p>] [--artifact-uri <u>] [--artifact-summary <s>]
  --failure-sig <12-hex> [--failure-check <name>] [--failure-summary <text>]

Query filters (list / summary):
  --trigger <kind>      Filter by trigger kind
  --outcome <outcome>   Filter by run outcome
  --branch <name>       Filter by git branch
  --repo <name>         Filter by repository name
  --days <N>            Filter to the last N days
  --since <date>        Filter to runs updated at or after ISO date / YYYY-MM-DD
  --limit <N>           Max entries returned (list only)`;

function parseJsonArg(raw: string, flagName: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON for ${flagName}: ${(err as Error).message}`);
  }
}

async function readInputPayload(source: string): Promise<Record<string, unknown>> {
  const raw = source === "-" ? await Bun.stdin.text() : await readFile(source, "utf8");
  const parsed = parseJsonArg(raw, "--input");
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("--input must contain a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function parsePositiveInt(raw: string, flagName: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${flagName} must be a non-negative integer`);
  return Number(raw);
}

function parseMetaPairs(pairs: string[]): RunMetadata {
  const out: RunMetadata = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new Error(`Invalid --meta "${pair}": expected key=value`);
    const key = pair.slice(0, eq).trim();
    const val = pair.slice(eq + 1);
    if (!key) throw new Error(`Invalid --meta "${pair}": empty key`);
    out[key] = val;
  }
  return out;
}

const WRITE_OPTIONS = {
  dir: { type: "string" },
  json: { type: "boolean" },
  "run-id": { type: "string" },
  input: { type: "string" },
  trigger: { type: "string" },
  "trigger-ref": { type: "string" },
  "trigger-url": { type: "string" },
  "trigger-actor": { type: "string" },
  outcome: { type: "string" },
  repo: { type: "string" },
  branch: { type: "string" },
  worktree: { type: "string" },
  "pr-url": { type: "string" },
  summary: { type: "string" },
  "session-id": { type: "string" },
  step: { type: "string", multiple: true },
  receipt: { type: "string", multiple: true },
  artifact: { type: "string", multiple: true },
  failure: { type: "string", multiple: true },
  usage: { type: "string" },
  meta: { type: "string", multiple: true },
  "step-name": { type: "string" },
  "step-status": { type: "string" },
  "step-duration-ms": { type: "string" },
  "step-detail": { type: "string" },
  "receipt-gate": { type: "string" },
  "receipt-verdict": { type: "string" },
  "receipt-detail": { type: "string" },
  "receipt-command": { type: "string" },
  "artifact-kind": { type: "string" },
  "artifact-path": { type: "string" },
  "artifact-uri": { type: "string" },
  "artifact-summary": { type: "string" },
  "failure-sig": { type: "string" },
  "failure-check": { type: "string" },
  "failure-summary": { type: "string" },
  "event-type": { type: "string" },
  "attempt-id": { type: "string" },
} as const;

function eventIdentityFrom(values: {
  "event-type"?: string;
  "attempt-id"?: string;
}): RunEventIdentity | undefined {
  const type = values["event-type"];
  if (type === undefined) {
    if (values["attempt-id"] !== undefined) {
      throw new Error("--attempt-id requires --event-type");
    }
    return undefined;
  }
  const attemptId =
    values["attempt-id"] ?? (process.env.ENGINE_RUN_ATTEMPT_ID?.trim() || undefined);
  if (attemptId === undefined) {
    throw new Error("--event-type requires --attempt-id or ENGINE_RUN_ATTEMPT_ID");
  }
  return RunEventIdentitySchema.parse({ attemptId, type });
}

function collectWritePatch(
  values: ReturnType<typeof parseArgs<{ options: typeof WRITE_OPTIONS }>>["values"],
  base: Record<string, unknown>,
): RunLedgerPatchInput {
  const patch: RunLedgerPatchInput = {};

  const baseTrigger =
    typeof base.trigger === "object" && base.trigger !== null && !Array.isArray(base.trigger)
      ? (base.trigger as Record<string, unknown>)
      : undefined;
  if (
    baseTrigger ||
    values.trigger ||
    values["trigger-ref"] ||
    values["trigger-url"] ||
    values["trigger-actor"]
  ) {
    const kind = TriggerKindSchema.parse(values.trigger ?? baseTrigger?.kind ?? "manual");
    const ref =
      values["trigger-ref"] ?? (typeof baseTrigger?.ref === "string" ? baseTrigger.ref : undefined);
    const url =
      values["trigger-url"] ?? (typeof baseTrigger?.url === "string" ? baseTrigger.url : undefined);
    const actor =
      values["trigger-actor"] ??
      (typeof baseTrigger?.actor === "string" ? baseTrigger.actor : undefined);
    patch.trigger = {
      kind,
      ...(ref !== undefined ? { ref } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(actor !== undefined ? { actor } : {}),
    };
  }

  const pickString = (flagVal: string | undefined, baseKey: string): string | undefined =>
    flagVal ?? (typeof base[baseKey] === "string" ? (base[baseKey] as string) : undefined);

  const repo = pickString(values.repo, "repo");
  const branch = pickString(values.branch, "branch");
  const worktree = pickString(values.worktree, "worktree");
  const prUrl = pickString(values["pr-url"], "prUrl");
  const summary = pickString(values.summary, "summary");
  const sessionId = pickString(values["session-id"], "sessionId");
  const outcomeRaw =
    values.outcome ?? (typeof base.outcome === "string" ? base.outcome : undefined);

  if (repo !== undefined) patch.repo = repo;
  if (branch !== undefined) patch.branch = branch;
  if (worktree !== undefined) patch.worktree = worktree;
  if (prUrl !== undefined) patch.prUrl = prUrl;
  if (summary !== undefined) patch.summary = summary;
  if (sessionId !== undefined) patch.sessionId = sessionId;
  if (outcomeRaw !== undefined) patch.outcome = RunOutcomeSchema.parse(outcomeRaw);

  const steps: RunLedgerPatchInput["steps"] = [];
  if (Array.isArray(base.steps)) {
    for (const s of base.steps) steps.push(RunStepSchema.parse(s));
  }
  for (const raw of values.step ?? []) {
    steps.push(RunStepSchema.parse(parseJsonArg(raw, "--step")));
  }
  if (values["step-name"] || values["step-status"]) {
    if (!values["step-name"] || !values["step-status"]) {
      throw new Error("--step-name and --step-status must be provided together");
    }
    steps.push(
      RunStepSchema.parse({
        name: values["step-name"],
        status: RunStepStatusSchema.parse(values["step-status"]),
        ...(values["step-duration-ms"] !== undefined
          ? { durationMs: parsePositiveInt(values["step-duration-ms"], "--step-duration-ms") }
          : {}),
        ...(values["step-detail"] !== undefined ? { detail: values["step-detail"] } : {}),
      }),
    );
  }
  if (steps.length > 0) patch.steps = steps;

  const receipts: RunLedgerPatchInput["proofReceipts"] = [];
  if (Array.isArray(base.proofReceipts)) {
    for (const r of base.proofReceipts) receipts.push(ProofReceiptSchema.parse(r));
  }
  for (const raw of values.receipt ?? []) {
    receipts.push(ProofReceiptSchema.parse(parseJsonArg(raw, "--receipt")));
  }
  if (values["receipt-gate"] || values["receipt-verdict"]) {
    if (!values["receipt-gate"] || !values["receipt-verdict"]) {
      throw new Error("--receipt-gate and --receipt-verdict must be provided together");
    }
    receipts.push(
      ProofReceiptSchema.parse({
        gate: values["receipt-gate"],
        verdict: ProofVerdictSchema.parse(values["receipt-verdict"]),
        ...(values["receipt-detail"] !== undefined ? { detail: values["receipt-detail"] } : {}),
        ...(values["receipt-command"] !== undefined ? { command: values["receipt-command"] } : {}),
      }),
    );
  }
  if (receipts.length > 0) patch.proofReceipts = receipts;

  const artifacts: RunLedgerPatchInput["artifacts"] = [];
  if (Array.isArray(base.artifacts)) {
    for (const a of base.artifacts) artifacts.push(RunArtifactSchema.parse(a));
  }
  for (const raw of values.artifact ?? []) {
    artifacts.push(RunArtifactSchema.parse(parseJsonArg(raw, "--artifact")));
  }
  if (values["artifact-kind"] || values["artifact-path"] || values["artifact-uri"]) {
    if (!values["artifact-kind"]) {
      throw new Error("--artifact-kind is required when using artifact shorthand flags");
    }
    artifacts.push(
      RunArtifactSchema.parse({
        kind: ArtifactKindSchema.parse(values["artifact-kind"]),
        ...(values["artifact-path"] !== undefined ? { path: values["artifact-path"] } : {}),
        ...(values["artifact-uri"] !== undefined ? { uri: values["artifact-uri"] } : {}),
        ...(values["artifact-summary"] !== undefined
          ? { summary: values["artifact-summary"] }
          : {}),
      }),
    );
  }
  if (artifacts.length > 0) patch.artifacts = artifacts;

  const failures: RunLedgerPatchInput["failures"] = [];
  if (Array.isArray(base.failures)) {
    for (const f of base.failures) failures.push(RunFailureSchema.parse(f));
  }
  for (const raw of values.failure ?? []) {
    failures.push(RunFailureSchema.parse(parseJsonArg(raw, "--failure")));
  }
  if (
    values["failure-sig"] !== undefined ||
    values["failure-check"] !== undefined ||
    values["failure-summary"] !== undefined
  ) {
    if (values["failure-sig"] === undefined) {
      throw new Error("--failure-sig is required when using failure shorthand flags");
    }
    failures.push(
      RunFailureSchema.parse({
        signature: values["failure-sig"],
        ...(values["failure-check"] !== undefined ? { checkName: values["failure-check"] } : {}),
        ...(values["failure-summary"] !== undefined ? { summary: values["failure-summary"] } : {}),
      }),
    );
  }
  if (failures.length > 0) patch.failures = failures;

  const usageRaw = values.usage ? parseJsonArg(values.usage, "--usage") : base.usage;
  if (usageRaw !== undefined) {
    patch.usage = RunUsageSchema.parse(usageRaw);
  }

  const baseMeta =
    typeof base.metadata === "object" && base.metadata !== null && !Array.isArray(base.metadata)
      ? (base.metadata as RunMetadata)
      : undefined;
  const flagMeta = values.meta && values.meta.length > 0 ? parseMetaPairs(values.meta) : undefined;
  if (baseMeta || flagMeta) {
    patch.metadata = { ...(baseMeta ?? {}), ...(flagMeta ?? {}) };
  }

  return patch;
}

const QUERY_OPTIONS = {
  dir: { type: "string" },
  json: { type: "boolean" },
  trigger: { type: "string" },
  outcome: { type: "string" },
  branch: { type: "string" },
  repo: { type: "string" },
  days: { type: "string" },
  since: { type: "string" },
  limit: { type: "string" },
} as const;

function parseQueryFilter(
  values: ReturnType<typeof parseArgs<{ options: typeof QUERY_OPTIONS }>>["values"],
): { filter: ListRunsFilter; label: string } {
  const filter: ListRunsFilter = {};
  const parts: string[] = [];
  if (values.trigger) {
    filter.trigger = TriggerKindSchema.parse(values.trigger);
    parts.push(`trigger=${filter.trigger}`);
  }
  if (values.outcome) {
    filter.outcome = RunOutcomeSchema.parse(values.outcome);
    parts.push(`outcome=${filter.outcome}`);
  }
  if (values.branch) {
    filter.branch = values.branch;
    parts.push(`branch=${filter.branch}`);
  }
  if (values.repo) {
    filter.repo = values.repo;
    parts.push(`repo=${filter.repo}`);
  }
  if (values.days !== undefined) {
    const days = parsePositiveInt(values.days, "--days");
    if (days <= 0) throw new Error("--days must be a positive integer");
    filter.days = days;
    parts.push(`last ${days}d`);
  }
  if (values.since) {
    filter.since = values.since;
    parts.push(`since ${filter.since}`);
  }
  if (values.limit !== undefined) {
    filter.limit = parsePositiveInt(values.limit, "--limit");
  }
  return { filter, label: parts.length > 0 ? parts.join(", ") : "all runs" };
}

async function runCli(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    console.log(USAGE);
    return 0;
  }

  switch (command) {
    case "record": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: WRITE_OPTIONS,
        allowPositionals: true,
        strict: true,
      });
      if (values["event-type"] !== undefined || values["attempt-id"] !== undefined) {
        throw new Error("record replaces a whole run; use append for attempt events");
      }
      const base = values.input ? await readInputPayload(values.input) : {};
      const patch = collectWritePatch(values, base);
      const runId =
        values["run-id"] ??
        positionals[0] ??
        (typeof base.runId === "string" ? base.runId : createRunId());
      const entry = await recordRun(
        {
          ...(patch as Partial<RunLedgerEntryInput>),
          runId,
          trigger: patch.trigger ?? { kind: "manual" },
          outcome: patch.outcome ?? "in_progress",
          ...(typeof base.createdAt === "string" ? { createdAt: base.createdAt } : {}),
          ...(typeof base.updatedAt === "string" ? { updatedAt: base.updatedAt } : {}),
        },
        values.dir,
      );
      if (values.json) {
        console.log(JSON.stringify(entry, null, 2));
      } else {
        console.log(`Recorded run ${entry.runId} (${entry.outcome})`);
      }
      return 0;
    }

    case "append": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: WRITE_OPTIONS,
        allowPositionals: true,
        strict: true,
      });
      const base = values.input ? await readInputPayload(values.input) : {};
      const runId =
        values["run-id"] ??
        positionals[0] ??
        (typeof base.runId === "string" ? base.runId : undefined);
      if (!runId) {
        throw new Error("append requires --run-id <id> (or positional <runId>)");
      }
      const patch = collectWritePatch(values, base);
      const entry = await appendRun(runId, patch, values.dir, eventIdentityFrom(values));
      if (values.json) {
        console.log(JSON.stringify(entry, null, 2));
      } else {
        console.log(
          `Updated run ${entry.runId} (${entry.outcome}; ${entry.steps.length} step(s), ${entry.proofReceipts.length} receipt(s), ${entry.artifacts.length} artifact(s)${entry.failures.length > 0 ? `, ${entry.failures.length} failure(s)` : ""})`,
        );
      }
      return 0;
    }

    case "attempt": {
      const { values } = parseArgs({
        args: rest,
        options: {
          dir: { type: "string" },
          json: { type: "boolean" },
          "run-id": { type: "string" },
          "attempt-id": { type: "string" },
          input: { type: "string" },
        },
      });
      const runId = values["run-id"];
      if (!runId || !values.input) throw new Error("attempt requires --run-id and --input");
      const identity = eventIdentityFrom({
        "event-type": "usage",
        "attempt-id": values["attempt-id"],
      });
      let patch: RunLedgerPatchInput;
      try {
        patch = attemptPatch(await readInputPayload(values.input));
      } catch (error) {
        if (error instanceof Error && "code" in error)
          throw new Error("Cannot read attempt input. Check the file and its permissions.");
        throw new Error(
          "Invalid attempt data. Check the receipt fields, counts, stop reason and evidence.",
        );
      }
      const entry = await appendRun(runId, patch, values.dir, identity);
      console.log(values.json ? JSON.stringify(attemptSummary(entry)) : "Attempt recorded.");
      return 0;
    }

    case "attempts":
    case "get": {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          dir: { type: "string" },
          json: { type: "boolean" },
          "run-id": { type: "string" },
        },
        allowPositionals: true,
        strict: true,
      });
      const runId = values["run-id"] ?? positionals[0];
      if (!runId) {
        throw new Error("get requires <runId>");
      }
      const entry = await getRun(runId, values.dir);
      if (!entry) {
        console.error(`Run not found: ${runId}`);
        return 1;
      }
      if (command === "attempts") {
        console.log(JSON.stringify(attemptSummary(entry)));
        return 0;
      }
      console.log(values.json ? JSON.stringify(entry, null, 2) : formatRunDetail(entry));
      return 0;
    }

    case "list": {
      const { values } = parseArgs({
        args: rest,
        options: QUERY_OPTIONS,
        allowPositionals: false,
        strict: true,
      });
      const { filter } = parseQueryFilter(values);
      const runs = await listRuns(values.dir, filter);
      console.log(values.json ? JSON.stringify(runs, null, 2) : formatRunList(runs));
      return 0;
    }

    case "summary": {
      const { values } = parseArgs({
        args: rest,
        options: QUERY_OPTIONS,
        allowPositionals: false,
        strict: true,
      });
      const { filter, label } = parseQueryFilter(values);
      const runs = await listRuns(values.dir, filter);
      const summary = summarizeRuns(runs);
      console.log(
        values.json ? JSON.stringify(summary, null, 2) : formatRunSummary(summary, label),
      );
      return 0;
    }

    default:
      console.error(`Unknown command: ${command}\n\n${USAGE}`);
      return 2;
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await runCli(process.argv.slice(2));
  } catch (err) {
    console.error(`run-ledger: ${(err as Error).message}`);
    process.exitCode = 1;
  }
}
