# Run Ledger

> **Audience:** Engine users, orchestrators, and remote review surfaces
> **Purpose:** document the unified per-run telemetry ledger schema, CLI, and integration points
> **Status:** canonical reference

Engine's **Run Ledger** unifies trigger context, branch/worktree/PR links, step timings, proof-of-work receipts, produced artifacts, token/wall-clock/cost usage, and run outcomes into a single queryable per-run store.

It complements the per-session file-touch hook ledger (`src/lib/session-ledger.ts`): the session ledger tracks bounded file reads/edits/failures inside one hook session, while the Run Ledger tracks end-to-end task runs across Engine workflows, `/retro`, and remote review surfaces (such as Programa's companion Info tab).

## Storage layout and durability

By default, entries live under `~/.claude/state/run-ledger` (respecting `CC_SETTINGS_HOME`). Override the directory with `ENGINE_RUN_LEDGER_DIR` or `--dir <path>`:

- `ledger.jsonl` is the durable source. It is append-only and written under the ledger's cross-process SQLite writer lock (`withStateLock` in `src/lib/hook-runtime.ts`). `record` appends a snapshot that replaces the run. `append` appends one event that applies a patch. Both are wrapped in a v2 envelope (`record: "snapshot"` or `record: "event"`). A bare entry line is a snapshot written before replay existed. Each write flushes the log and, on macOS and Linux, its directory and every parent directory to disk (`fsync`) before it returns, so an acknowledged write survives a machine crash, including the first write into a directory it just created. Two cases are weaker: a filesystem that cannot sync a directory, and a directory in the chain, the ledger's own included, that the user may enter but not read. The write still succeeds there, but a new log or directory entry is only as safe as that filesystem's own crash handling. When the ledger directory is reached through a symlink, the write syncs the physical directories only; the ledger never creates symlinks, so whoever creates one is responsible for flushing it. Windows does not sync directories.
- `runs/<runId>.json` is a cached copy of one run's current state. It is rewritten atomically (`src/lib/json-io.ts`) after each write. If that refresh fails, the write still succeeds because the event is already in the log, and the next write repairs the cache.

Every read replays `ledger.jsonl` (`src/lib/run-ledger-replay.ts`), so totals are rebuilt from the log after any interruption:

- A line is committed once it ends in a newline. Text after the last newline is an interrupted write, even when it looks complete. Replay ignores it and the next write cuts it off.
- These count as damaged history: an unreadable committed record, an event whose payload or timestamp no longer matches its digests, an event ID that does not match its run and identity, or one event recorded twice with different payloads. Reads and writes fail with `RunLedgerDamagedError` and report the line instead of producing totals.
- The cache wins only for a run whose log lines are all bare pre-replay snapshots. The pre-replay writer updated the cache before the log, so after a crash between those writes the cache held the newest state. Such a run is listed with its cached state. Its next append copies that state into the log as a v2 snapshot, and from then on only the log decides.
- Do not run an older Engine against a log that has v2 lines. An older writer cannot read events, so it would append a snapshot built from its cache and replace newer state. Upgrade every install that shares a ledger directory together.

Snapshots and cached files validate against [`schemas/run-ledger.schema.json`](../schemas/run-ledger.schema.json) (generated from `src/schemas/run-ledger.ts`). Event lines use `RunLedgerEventSchema` from the same source.

## Attempt events

An event can carry an identity: the attempt it belongs to and its type, such as `usage` or `proof`. The ledger records each (run, attempt, type) at most once:

- An identical redelivery, from a retried write or a second writer, changes nothing.
- A different payload for the same identity fails with `RunEventConflictError` and is not recorded.
- A legitimate retry is a new attempt with a new attempt ID, so it counts. Usage recorded by a cancelled attempt stays in the totals.

Event lines store the attempt ID, event type and run ID beside the redacted patch, plus two SHA-256 digests. `digest` ignores the timestamp and is used to recognize a redelivery. `patchSha256` covers the whole patch and protects the committed line. Attempt IDs match `[A-Za-z0-9._:-]{1,160}` and are rejected if redaction would change them. Blueprint `run-checks` sets `ENGINE_RUN_ATTEMPT_ID` to `<stageId>:<attempt>:<claimId>` for each check it starts, shortening a very long stage id to a stable hashed form so the ID stays within the limit (see `docs/blueprints.md`).

```bash
bun run run-ledger append --run-id oss-405-1 \
  --event-type usage --attempt-id verify:1:6f1c2a9e \
  --usage '{"inputTokens":1200,"outputTokens":240,"cachedTokens":0}'
```

Without `--event-type`, every append counts.

## Compare attempts in Programa

Record a single attempt after the native client reports its counters. Use the same attempt ID for redelivery and a new ID and order for each retry. This command owns the `usage` event for that attempt. A second usage patch with different counts conflicts. It leaves the run outcome to the orchestrator.

```bash
bun run run-ledger attempt --run-id demo --attempt-id build-1 --input - <<'JSON'
{
  "order": 1, "retry": 0, "harness": "codex", "model": "gpt-6.3-astra",
  "durationMs": 412, "stopReason": "completed", "evidence": "pass",
  "usage": { "input_tokens": 80, "cached_input_tokens": 20,
             "output_tokens": 5, "reasoning_output_tokens": 2 }
}
JSON
bun run run-ledger attempts --run-id demo --json
```

The example reports 85 tokens. Both cache reads and reasoning are already included. Send only the counters for the attempt. Do not send a transcript, session total or quota report.

| Harness | How to supply `usage` |
| --- | --- |
| `claude` | Supply `input_tokens`, `output_tokens`, `cache_read_input_tokens` and `cache_creation_input_tokens`. Input excludes cache reads and writes, so Engine adds both. The two TTL counts in `cache_creation` can supply a missing write total. |
| `codex` | Use the response fields in the example. Engine adds separately reported `cache_write_input_tokens` to input. |
| `agy` | Use `current` with `input`, `output`, `cacheRead`, `cacheWrite`, `reasoning` and explicit booleans `inputIncludesCache` and `outputIncludesReasoning`. Omit `current` when the client supplies only `cumulative` counters. Engine ignores cumulative values. |

`order` starts at 1 and `retry` at 0. The stop reason is one of `running`, `approval`, `policy`, `quota`, `timeout`, `error`, `interrupted`, `cancelled`, `unknown` or `completed`. Evidence is `pass`, `fail`, `cannot_tell` or `missing`. Only `completed` with passing evidence and measured input and output can indicate success. This is a caller's report, not permission to execute or proof that a worker is live.

The version 1 summary lists the latest 50 attempts in ascending order. `truncated` counts omitted attempts. Totals include all reported counts, including earlier positive usage in the run. Unknown values are `null`. A measured zero stays zero. Older ledger defaults cannot establish a measured zero. Input includes cache reads and writes. Output includes reasoning. Compare individual receipts before interpreting partial totals.

The CLI stores each normalized receipt in the ledger's reserved `engineAttemptV1.<order>` metadata field. Share only the output of `attempts`. It contains no run or attempt identifiers, prompts, paths, commands, prices or free text. Unrecognized models become `null`. See the [valid summary](../tests/fixtures/run-ledger/attempts-valid.json) and [rejected extra field](../tests/fixtures/run-ledger/attempts-invalid.json).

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
  --usage '{"inputTokens":12000,"outputTokens":2400,"cachedTokens":8000,"wallClockMs":42000,"costUsd":0.18,"models":[{"provider":"anthropic","model":"claude-opus-5-6","inputTokens":12000,"outputTokens":2400,"cachedTokens":8000,"costUsd":0.18}]}' \
  --outcome succeeded

# Query one run, list filtered runs, or compute a rollup summary
bun run run-ledger get oss-397-1 --json
bun run run-ledger list --trigger issue --outcome succeeded --days 7
bun run run-ledger summary --days 7 --json
```

`record` and `append` also accept `--input <file|->` to read a structured JSON payload from a file or stdin; explicit CLI flags override matching payload fields.

## Compare mission sizes offline

From an Engine checkout, run `bun --no-env-file src/scripts/eval-mission-benchmark.ts --plan` to print the order of worker budgets. This prints five rounds of 1, 3, 5 and 10. It starts no work. Keep the same fixture, tool versions, providers and acceptance checks throughout a batch. Use only synthetic or approved public open-source fixtures.

Run each trial separately. Record one final Run Ledger snapshot per trial, including failures. In a local JSON object, put the required gate names in `gates` and the snapshots in chronological order in `runs`. Use distinct run IDs, nonoverlapping creation and update times, and one passing proof receipt per gate for a verified result. Pin the exact gate commands and fixtures before collecting results. The analyzer checks supplied records offline and cannot establish provenance or rerun the gates.

| Trial metadata | Meaning |
| --- | --- |
| `source`, `revision` | `synthetic` or `public-oss` and a lowercase 40- or 64-digit Git or fixture hash |
| `protocol` | Lowercase SHA-256 of the fixed experiment instructions, environment, gate definitions and acceptance criteria |
| `workload`, `coupling` | One of `supplied-design`, `retainer`, `review` or `optimization` and either `independent` or `coupled`. Use a separate batch for each combination. |
| `workers`, `fanout` | Total worker budget in the printed order and exactly one attempt per task. Keep best-of-N races in a separate experiment under the same total budget and include cancelled work in usage. |
| Optional measurements | `waitMs`, `reworkTasks`, `duplicateTasks`, `humanMinutes`. Set `measuredUsage` to true only for observed token counts. Ledger defaults cannot establish measured zeros. |

Record elapsed time through verification in `usage.wallClockMs`. For phase durations, supply one successful step each named `setup`, `execution` and `review` with `durationMs`. Include measured `usage.costUsd` and `usage.models` where available, using providers `openai`, `anthropic`, `google`, `fleet` or `local`.

Run `bun --no-env-file src/scripts/eval-mission-benchmark.ts --summary < batch.json`. Exit 2 means invalid input. Exit 1 means insufficient rounds, failed verification or missing elapsed time. Exit 0 means the timing comparison has complete evidence. Each metric reports minimum, median and maximum, or `null` if any trial in the group lacks that measurement. Elapsed ranges strictly below or above the single-worker range show `below` or `above`. Touching and overlapping ranges are inconclusive. Identify the limiting resource and review actual artifacts before interpreting any difference. The report never changes worker defaults.

## Proof-of-work integration

`bun run proof` supports opt-in Run Ledger emission without changing default behavior or exit codes:

```bash
# Create or append proof receipts to a run entry
bun run proof -- --ledger --run-id oss-397-1 --trigger issue --trigger-ref OSS-397

# Or configure via environment variables in orchestration/CI workflows
ENGINE_RUN_LEDGER=1 ENGINE_RUN_LEDGER_RUN_ID=oss-397-1 bun run proof
```

With a named run, `proof` records its receipts as one `proof` event for the attempt in `--attempt-id <id>` or `ENGINE_RUN_ATTEMPT_ID`. Running proof again for the same attempt produces new timings, so the ledger keeps the first result and prints a conflict warning. With a generated run ID, the attempt is ignored. An `--attempt-id` that doesn't match the format stops proof before its gates run. An inherited `ENGINE_RUN_ATTEMPT_ID` that doesn't match is ignored with a warning, and that proof counts as its own event.

When enabled, `src/scripts/proof.ts` maps each gate result (`pass` → `pass`, `fail` → `fail`, `skip` → `cannot_tell`) into `proofReceipts`, records a `proof-of-work` step with duration, and logs any ledger I/O failure as a stderr warning so the proof gate verdict stays authoritative.
