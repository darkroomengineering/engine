# Hunt Mode: Compute Wins

Find CPU, RAM, and compute bottlenecks in agent session history and open ranked PRs.

## Mission Prompt

> Audit my history using agents in this codebase and find places where we were bottlenecked by CPU, RAM and compute availability. How can we optimize our codebase and our workflows to use less compute? Open PRs for all the wins you find, and rank them by size of win and level of risk (high, medium and low). Label them all "COMPUTE WINS" at the top of the description.

## Execution Notes

- **Mine first:** Scan local Claude Code, Codex, and Antigravity session histories plus Engine's run ledger for OOMs, CPU spikes, lock contention, runaway subprocesses, serial-vs-parallel thrashing, heavy rebuilds, and redundant installs or cold caches.
- **One worktree per win:** Build and verify each fix in its own branch and worktree so wins are reviewable and mergeable independently.
- **Evidence in every PR:** Start the PR body with `COMPUTE WINS`, state impact (`High` / `Medium` / `Low`) and risk (`High` / `Medium` / `Low`), and include real before/after resource or wall-time measurements (≥5 alternating pairs where timed).
- **Final summary:** Rank every opened PR with high win / low risk at the top.
