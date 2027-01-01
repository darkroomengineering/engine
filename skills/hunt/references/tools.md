# Hunt Mode: Tool Call Wins

Find slow tool calls and waiting time in agent session history and ship 10x speedups as ranked PRs.

## Mission Prompt

> Audit my history using agents in this codebase and find places where tool calls were slow. How much time is spent waiting on things? What things can we speed up by 10x? Open PRs for all the wins you find, and rank them by size of win and level of risk (high, medium and low). Label them all "TOOL CALL WINS" at the top of the description.

## Execution Notes

- **Mine first:** Extract tool-call latencies, timeouts, retries, and wait chains from local agent transcripts, hook logs, and Engine's run ledger / escalate telemetry. Quantify total wait time before picking targets.
- **One worktree per win:** Give each fix its own branch, worktree, and targeted verification test.
- **Evidence in every PR:** Start the PR body with `TOOL CALL WINS`, state impact and risk (`High` / `Medium` / `Low`), and report before/after latencies from real runs (median and range over ≥5 alternating pairs).
- **Final summary:** Rank every opened PR with high win / low risk at the top, along with total historical wait time each PR addresses.
