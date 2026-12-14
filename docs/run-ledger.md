# Run Ledger

> **Audience:** Engine users, orchestrators, and remote review surfaces
> **Purpose:** document the unified per-run telemetry ledger schema, CLI, and integration points
> **Status:** canonical reference

Engine's **Run Ledger** unifies trigger context, branch/worktree/PR links, step timings, proof-of-work receipts, produced artifacts, token/wall-clock/cost usage, and run outcomes into a single queryable per-run store.

It complements the per-session file-touch hook ledger (`src/lib/session-ledger.ts`): the session ledger tracks bounded file reads/edits/failures inside one hook session, while the Run Ledger tracks end-to-end task runs across Engine workflows, `/retro`, and remote review surfaces (such as Programa's companion Info tab).

## Storage layout and durability

By default, entries live under `~/.claude/state/run-ledger` (respecting `CC_SETTINGS_HOME`). Override the directory with `ENGINE_RUN_LEDGER_DIR` or `--dir <path>`:

- `runs/<runId>.json` — latest canonical `RunLedgerEntry`, written atomically via temp-file + rename (`src/lib/json-io.ts`) under the ledger's cross-process SQLite writer lock (`withStateLock` in `src/lib/hook-runtime.ts`).
- `ledger.jsonl` — append-only JSONL history of every recorded or appended snapshot, written under the same lock.

Both `runs/<runId>.json` and every line in `ledger.jsonl` validate against [`schemas/run-ledger.schema.json`](../schemas/run-ledger.schema.json) (generated from `src/schemas/run-ledger.ts`).

## Secret redaction

Before schema validation and persistence, every string field (`trigger`, `branch`, `worktree`, `prUrl`, `steps`, `proofReceipts`, `artifacts`, `usage.models`, `summary`, `sessionId`, `metadata`) passes through `redactLedgerString` in `src/lib/run-ledger.ts`, which reuses `src/lib/redact.ts` and additionally redacts PEM private key blocks, embedded URL credentials, and sensitive metadata keys (`*api_key*`, `*token*`, `*secret*`, `*password*`, `*auth*`, `*credential*`, `*cookie*`, `*private_key*`). `runId` values containing secret prefixes or path-traversal characters are rejected outright.

## CLI usage

Run via `bun run run-ledger <command> [options]` (or `bun src/scripts/run-ledger.ts`):

```bash
# Record a new run
bun run run-ledger record \
  --run-id oss-397-1 \
  --trigger issue --trigger-ref OSS-397 \
  --branch feat/oss-397-run-ledger \
  --outcome in_progress

# Append a proof receipt, artifact, usage, and final outcome
bun run run-ledger append \
  --run-id oss-397-1 \
  --receipt-gate typecheck --receipt-verdict pass --receipt-command "bun run typecheck" \
  --artifact-kind report --artifact-path reports/proof.md --artifact-summary "All gates passed" \
  --usage '{"inputTokens":12000,"outputTokens":2400,"cachedTokens":8000,"wallClockMs":42000,"costUsd":0.18,"models":[{"provider":"anthropic","model":"claude-opus-5-5","inputTokens":12000,"outputTokens":2400,"cachedTokens":8000,"costUsd":0.18}]}' \
  --outcome succeeded

# Query one run, list filtered runs, or compute a rollup summary
bun run run-ledger get oss-397-1 --json
bun run run-ledger list --trigger issue --outcome succeeded --days 7
bun run run-ledger summary --days 7 --json
```

`record` and `append` also accept `--input <file|->` to read a structured JSON payload from a file or stdin; explicit CLI flags override matching payload fields.

## Proof-of-work integration

`bun run proof` supports opt-in Run Ledger emission without changing default behavior or exit codes:

```bash
# Create or append proof receipts to a run entry
bun run proof -- --ledger --run-id oss-397-1 --trigger issue --trigger-ref OSS-397

# Or configure via environment variables in orchestration/CI workflows
ENGINE_RUN_LEDGER=1 ENGINE_RUN_LEDGER_RUN_ID=oss-397-1 bun run proof
```

When enabled, `src/scripts/proof.ts` maps each gate result (`pass` → `pass`, `fail` → `fail`, `skip` → `cannot_tell`) into `proofReceipts`, records a `proof-of-work` step with duration, and logs any ledger I/O failure as a stderr warning so the proof gate verdict stays authoritative.
