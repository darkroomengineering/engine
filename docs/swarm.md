# Multi-Provider Swarm (`swarm-run.ts`)

Engine can fan out parallel subagent lanes across whichever coding CLIs are installed and healthy on the machine (`claude`, `codex`, `agy`), selecting the best-fit model per role while keeping interactive MCP lanes on the current host's native subagents.

## Quick start

```bash
# 1. Discover installed CLIs, current host, and quota bands
bun run swarm probe

# 2. Preview lane routing and validate disjoint write scopes (no workers spawned)
printf '%s\n' '{
  "lanes": [
    { "id": "perf", "role": "perf", "prompt": "Profile render bottlenecks in src/canvas/" },
    { "id": "api", "role": "implement", "paths": ["src/api"], "prompt": "Add pagination", "verify": "bun test tests/api.test.ts" },
    { "id": "ui", "role": "implement", "paths": ["src/ui"], "prompt": "Wire pagination controls", "verify": "bun run typecheck" }
  ]
}' | bun run swarm plan --allow-providers=all

# 3. Execute in parallel (read lanes on repo, write lanes in isolated git worktrees)
#    Pass --allow-verify when the manifest includes host `verify` shell commands
bun run swarm run --file lanes.json --allow-providers=all --allow-verify

# 4. Clean up worktrees after reviewing and landing diffs
bun run swarm cleanup /tmp/engine-swarm-<id>
```

From an installed runtime outside an Engine checkout, run `bun --no-env-file --config="$runtime/src/bunfig.toml" "$runtime/src/scripts/swarm-run.ts" <subcommand>`, where `$runtime` is `~/.claude`, `${CODEX_HOME:-$HOME/.codex}/darkroom/source`, or `~/.gemini/config/plugins/darkroom`.

## Role routing

Each lane declares a `role`. The router filters candidates by policy (`--allow-providers`, optionally narrowed by manifest `allowedHarnesses`), author independence (for `review` and `security`), installed binaries, preflight/rate-limit health, quota bands (`normal`, `elevated`, `critical`, `exhausted`, or `unknown` when live usage is unavailable — `exhausted` is excluded and `critical`/`elevated` are deprioritized), and required capabilities. When multiple healthy providers are eligible and `spread` is on (default), repeated same-role lanes spread across installed CLIs instead of hammering one subscription pool.

| Role | Default mode | Preference order | Native subagent |
|---|---|---|---|
| `plan` | `read` | `claude:claude-fable-5-2` → `codex:gpt-6.3-astra` → `agy:gemini-4-neon-high` | `planner` |
| `implement` | `write` | `codex:gpt-6.3-astra` → `claude:claude-sonnet-5-5` → `agy:gemini-4-neon-high` | `implementer` |
| `bulk` | `write` | `codex:gpt-6.2-sol` → `claude:claude-sonnet-5-5` → `agy:gemini-4-flash` | `implementer` |
| `explore` | `read` | `agy:gemini-4-neon-high` → `claude:claude-sonnet-5-5` → `codex:gpt-6.2-sol` | `explore` |
| `perf` | `read` | `agy:gemini-4-neon-high` → `codex:gpt-6.2-sol` → `claude:claude-sonnet-5-5` | `explore` |
| `review` | `read` | `codex:gpt-6.3-astra` → `agy:gemini-4-hydrogen-medium` → `claude:claude-opus-5-5` | `reviewer` |
| `security` | `read` | `claude:claude-opus-5-5` → `codex:gpt-6.3-astra` → `agy:gemini-4-neon-high` | `security-reviewer` |
| `test` | `write` | `codex:gpt-6.3-astra` → `claude:claude-sonnet-5-5` → `agy:gemini-4-neon-high` | `tester` |

## Guardrails

- **Data policy stays opt-in:** Without `--allow-providers`, routing stays confined to the current host so client repositories are never silently sent to another provider just because its CLI is on `PATH`. The CLI `--allow-providers` flag is authoritative: manifest provider fields (`allowedHarnesses`, `allowAllInstalled`) can only narrow what `--allow-providers` allows and can never widen it.
- **Model-free probing:** `swarm-run.ts probe` checks installed CLIs, current host, and quota bands without spawning models (`claude` reads cached rate limits, `codex` reads cached verdicts, and `agy` reads `agy usage --json` and reports `unknown` whenever live usage is unavailable).
- **Interactive MCP lanes stay native:** Any lane declaring `mcp:browsee`, `mcp:figma`, `mcp:linear`, or `mcp:tldr` routes to `delegate-native` on the current host so the lead spawns it with native subagent tools instead of an isolated headless CLI.
- **Disjoint worktree fencing:** When 2+ `write` lanes run in parallel, every write lane must declare disjoint `paths`. Overlapping or escaping paths fail `plan` and `run` before any worktree or worker starts. After each write lane exits, `swarm-run.ts` inspects changed files against `paths` and flags any out-of-scope edit as `scope-violation`.
- **No recursive swarms:** Every spawned worker receives `ENGINE_SWARM_DEPTH=1`. Any nested call to `swarm-run.ts run` fails immediately.
- **Explicit host-verify opt-in:** Manifest `verify` shell commands run on the host only when `--allow-verify` is passed, and worktree scope is re-checked after verification so a verify script cannot bypass owned-path fencing.
- **Marker-verified cleanup:** `swarm-run.ts cleanup` verifies `.engine-swarm-root.json`, checks that each lane directory is a registered git worktree of the current repo, refuses unexpected contents or Git removal failures, and uses non-recursive `rmdir`.
- **Lead owns git:** Workers edit inside detached worktrees only and never commit or push (unexpected commits are detected via `headMoved` and preserved). Review the receipt's `diff` and `verify` output, apply approved worktrees, and run `swarm-run.ts cleanup <worktreeRoot>`.
