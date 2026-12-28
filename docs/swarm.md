# Multi-Provider Swarm (`swarm-run.ts`)

Engine fans out parallel subagent lanes across whichever coding CLIs are installed and healthy on the machine (`claude`, `codex`, `agy`), selecting the best-fit model per role while keeping interactive MCP lanes on the current host's native subagents.

## Quick start

```bash
# 1. Discover installed CLIs, current host, and quota bands
bun run swarm probe

# 2. Preview lane routing, DAG waves, and disjoint write scopes (no workers spawned)
printf '%s\n' '{
  "lanes": [
    { "id": "api", "role": "implement", "paths": ["src/api"], "prompt": "Add pagination", "verify": "bun test tests/api.test.ts" },
    { "id": "ui", "role": "implement", "paths": ["src/ui"], "prompt": "Wire pagination controls", "verify": "bun run typecheck" },
    { "id": "review", "role": "review", "dependsOn": ["api", "ui"], "prompt": "Review pagination changes across API and UI" }
  ]
}' | bun run swarm plan --allow-providers=all

# 3. Execute wave-by-wave (read lanes on repo, write lanes in CoW-cloned git worktrees)
#    Pass --allow-verify (or set allowVerify in ~/.claude/swarm.json) to run manifest verify commands
bun run swarm run --file lanes.json --allow-providers=all --allow-verify

# 4. Verify and atomically apply passing write-lane diffs onto the current branch, then clean up
bun run swarm land /tmp/engine-swarm-<id>

# Or discard worktrees without applying
bun run swarm cleanup /tmp/engine-swarm-<id>
```

From an installed runtime outside an Engine checkout, run `bun --no-env-file --config="$runtime/src/bunfig.toml" "$runtime/src/scripts/swarm-run.ts" <subcommand>`, where `$runtime` is `~/.claude`, `${CODEX_HOME:-$HOME/.codex}/darkroom/source`, or `~/.gemini/config/plugins/darkroom`.

## Role routing

Each lane declares a `role`. The router filters candidates by policy (`--allow-providers` or `~/.claude/swarm.json`, optionally narrowed by manifest `allowedHarnesses`), author independence (for `review` and `security`), installed binaries, preflight/rate-limit health, quota bands (`normal`, `elevated`, `critical`, `exhausted`, or `unknown` when live usage is unavailable — `exhausted` is excluded and `critical`/`elevated` are deprioritized), and required capabilities. When multiple healthy providers are eligible and `spread` is on (default), repeated same-role lanes spread across installed CLIs instead of hammering one subscription pool.

| Role | Default mode | Preference order | Native subagent |
|---|---|---|---|
| `plan` | `read` | `claude:claude-fable-5-2` → `codex:gpt-6.3-astra` → `agy:gemini-4-neon-high` | `planner` |
| `implement` | `write` | `codex:gpt-6.3-astra` → `claude:claude-sonnet-5-6` → `agy:gemini-4-neon-high` | `implementer` |
| `bulk` | `write` | `codex:gpt-6.2-sol` → `claude:claude-sonnet-5-6` → `agy:gemini-4-flash` | `implementer` |
| `explore` | `read` | `agy:gemini-4-neon-high` → `claude:claude-sonnet-5-6` → `codex:gpt-6.2-sol` | `explore` |
| `perf` | `read` | `agy:gemini-4-neon-high` → `codex:gpt-6.2-sol` → `claude:claude-sonnet-5-6` | `explore` |
| `review` | `read` | `codex:gpt-6.3-astra` → `agy:gemini-4-hydrogen-medium` → `claude:claude-opus-5-6` | `reviewer` |
| `security` | `read` | `claude:claude-opus-5-6` → `codex:gpt-6.3-astra` → `agy:gemini-4-neon-high` | `security-reviewer` |
| `test` | `write` | `codex:gpt-6.3-astra` → `claude:claude-sonnet-5-6` → `agy:gemini-4-neon-high` | `tester` |

## Multi-stage DAG lanes (`dependsOn`)

Declare dependencies between lanes in a single batch with `dependsOn: ["lane-a"]`. `swarm-run.ts` groups lanes into topological waves:

- Waves run sequentially while independent lanes inside each wave run in parallel.
- Supported dependency edges: **read-after-read**, **write-after-read**, and **read/review-after-write**. Downstream lanes automatically receive upstream outputs — and for read/review lanes depending on write lanes, upstream `changedFiles` and diffs — in their prompts.
- Rejected at `plan` and `run` time before any worker starts: **write-after-write** (all worktrees branch from `baseHead`, so write lanes cannot depend on unlanded write lanes), dependencies on **`delegate-native` MCP lanes**, unknown lane IDs, and dependency cycles.

## Configuration (`~/.claude/swarm.json` vs. `.engine/swarm.json`)

Trust-sensitive policy and safe repo defaults are split into two files:

- **Operator host config (`~/.claude/swarm.json`):** Owned by the operator. Holds trusted `allowProviders` and `allowVerify` defaults under `defaults` and path-prefix-keyed `repos` entries (plus optional `maxConcurrency` and `spread`):

```json
{
  "defaults": { "maxConcurrency": 4, "spread": true },
  "repos": {
    "/Users/you/Developer/org": {
      "allowProviders": ["claude", "codex", "agy"],
      "allowVerify": true
    }
  }
}
```

- **Repo config (`<repo>/.engine/swarm.json`, git-tracked):** Holds only safe, non-privileged defaults (`maxConcurrency`, `spread`) and rejects symlinks. An untrusted repository can never self-authorize `allowProviders` or `allowVerify`:

```json
{
  "maxConcurrency": 4,
  "spread": true
}
```

- **Precedence:** CLI flags always win (`--allow-providers`, `--allow-verify`, `--no-allow-verify` to explicitly disable host verification on any run, `--max-concurrency`, `--no-spread`). Manifest provider fields (`allowedHarnesses`, `allowAllInstalled`) can only narrow the effective policy and never widen it.

## Worktrees, self-heal, and landing

- **CoW worktree provisioning (`createCowWorktree`):** Write lanes clone `node_modules` via copy-on-write on macOS and Linux (with a safe fallback where CoW is unavailable) so `verify` commands run without cold dependency installs.
- **Automatic single self-heal retry:** When a write lane's `verify` command fails, `swarm-run.ts` performs one automatic retry passing the `verify` stderr back to the worker so it can fix the failure in place before the lane reports failed.
- **Landing passing lanes (`bun run swarm land <worktree-root>`):** Verifies every lane finished with `status: "succeeded"`, re-checks owned-path fencing, confirms repository `HEAD` still matches `baseHead` and the working tree is clean, checks disjointness across all lanes, dry-checks the combined patch stream, and applies atomically before cleaning up worktrees. Use `bun run swarm cleanup <worktree-root>` to remove worktrees without applying changes.

## Shared Claim + Dead-End Board (parallel read waves)

When a wave contains 2+ `read` lanes (`explore`, `perf`, `review`, `security`, or `mode: "read"`), or when `--board` is passed to `swarm-run.ts run` (disable with `--no-board`), `swarm-run.ts` initializes an append-only, owner-only (`0600`) JSONL board (`src/lib/swarm-board.ts`):

- **Location:** `<worktreeRoot>/.engine-swarm-board.jsonl` when the batch has write lanes (recorded in `.engine-swarm-root.json` as `boardFile` and cleaned up safely by `cleanup` and `land` only when owned by that marker), or `<tempBoardDir>/.engine-swarm-board.jsonl` inside a `0700` temp directory for read-only batches (remove after inspection with `bun run swarm cleanup <tempBoardDir>`).
- **Read-only scope:** Only read lanes receive the board path and its 4-line protocol. Write lanes never receive the board and keep strict disjoint `paths` fencing.
- **Entry schema (`claim` | `finding` | `exhausted`):**
  - `claim`: `{ "kind": "claim", "lane": "...", "target": "...", "hypothesis": "...", "ts": "..." }`
  - `finding`: `{ "kind": "finding", "lane": "...", "target": "...", "summary": "...", "provenance": "direct" | "relayed", "ts": "..." }`
  - `exhausted`: `{ "kind": "exhausted", "lane": "...", "target": "...", "scopeChecked": ["path:symbol"], "coverage": "exhaustive" | "partial", "provenance": "direct" | "relayed", "summary": "...", "ts": "..." }`
- **Negative-claim guard & untrusted summary fencing:** `validateSwarmBoardEntry` rejects `exhausted` entries missing `scopeChecked`, `coverage`, or `provenance`. Downstream summaries read with bounded file/line caps, serialize fields as single-line untrusted JSON inside an explicit untrusted-data fence, mark only `exhaustive` + `direct` entries as safe dead ends, and tag `partial` or `relayed` entries `DO NOT PRUNE`.
- **Peer cap (`N <= 6`):** Keep flat communicating peer groups at 4–6 agents; shard larger searches into `dependsOn` DAG waves or isolated sub-boards.
- **Receipt:** Runs with a board record `boardPath`, `boardEntryCount`, and (when applicable) `boardInvalidLines` / `boardError` in the JSON run receipt (and `boardEntryCount` / `boardInvalidLines` in `~/.claude/logs/swarm-runs.jsonl`).

## Telemetry and run receipts

- **Run receipts:** Each `swarm-run.ts run` appends a structured JSONL receipt to `~/.claude/logs/swarm-runs.jsonl` recording lane routing, wave execution, verification results, and diff metadata.
- **Hook telemetry:** Swarm hook events are appended as JSONL to `~/.claude/logs/swarm-events.jsonl`.

## Guardrails

- **Data policy stays opt-in:** Without `--allow-providers` or `allowProviders` in operator-owned `~/.claude/swarm.json`, routing stays confined to the current host so client repositories are never silently sent to another provider just because its CLI is on `PATH`. Repo-tracked `.engine/swarm.json` rejects symlinks and only accepts `maxConcurrency` and `spread`, so an untrusted repo can never self-authorize cross-provider dispatch. CLI flags always win, and manifest provider fields can only narrow what effective policy allows.
- **Model-free probing:** `swarm-run.ts probe` checks installed CLIs, current host, and quota bands without spawning models (`claude` reads cached rate limits, `codex` reads cached verdicts, and `agy` reads `agy usage --json` and reports `unknown` whenever live usage is unavailable).
- **Interactive MCP lanes stay native:** Any lane declaring `mcp:browsee`, `mcp:figma`, `mcp:linear`, or `mcp:tldr` routes to `delegate-native` on the current host so the lead spawns it with native subagent tools instead of an isolated headless CLI.
- **Disjoint worktree fencing:** When 2+ `write` lanes run in parallel, every write lane must declare disjoint `paths`. Overlapping or escaping paths fail `plan` and `run` before any worktree or worker starts. After each write lane exits, `swarm-run.ts` inspects changed files against `paths` and flags any out-of-scope edit as `scope-violation`.
- **No recursive swarms:** Every spawned worker receives `ENGINE_SWARM_DEPTH=1`. Any nested call to `swarm-run.ts run` fails immediately.
- **Explicit host-verify opt-in:** Manifest `verify` shell commands run on the host only when `--allow-verify` is passed or `allowVerify: true` is set in operator-owned `~/.claude/swarm.json` (pass `--no-allow-verify` to disable host verification on any run). Worktree scope is re-checked after verification so a verify script cannot bypass owned-path fencing.
- **Marker-verified cleanup:** `swarm-run.ts cleanup` (and the cleanup step of `land`) verifies `.engine-swarm-root.json`, checks that each lane directory is a registered git worktree of the current repo, refuses unexpected contents or Git removal failures, and uses non-recursive `rmdir`.
- **Lead owns git:** Workers edit inside detached worktrees only and never commit or push (unexpected commits are detected via `headMoved` and preserved). Review the receipt's `diff` and `verify` output, then run `bun run swarm land <worktree-root>` (or apply manually and run `cleanup`).
