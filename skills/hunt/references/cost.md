# Hunt Mode: Cost & App Performance

Find everything costing money or making users wait, test every idea against a disprover, ship one small measured PR per surviving win, and loop until two empty rounds.

## Mission Prompt

> Dig through this codebase for everything that costs us money or makes users wait: repeated database trips, queries that fetch more than they use, missing caches, huge payloads, noisy logs, jobs that run when nobody needs them. Check the providers and bills where you can, ask me asap if you're unable to find this information.
>
> Before any work starts, have a separate agent try to prove each idea wrong. Only build the ones that survive.
>
> Make one small PR per win. Each gets its own subagent, before and after numbers, and someone watching it until CI is green and review comments are handled.
>
> Merge the easy wins with no downside yourself. Anything that touches billing, auth, migrations or deleting data waits for me.
>
> When you run out of ideas, ask a fresh subagent "how else can we trim database trips?" and go again. Stop when two rounds in a row find nothing worth shipping.

## Execution Notes

- **Missing billing/provider access:** Ask the operator right away if provider dashboards, usage metrics, or bills are unavailable so you do not guess costs.
- **Skeptic gate before coding:** Run a separate disprover agent on every proposed optimization before opening a branch. Drop ideas whose savings are negligible, already cached, or break correctness invariants.
- **One small PR per surviving win:** Give each win its own branch, worktree, before/after measurements (≥5 alternating pairs where timed), and CI/review watcher.
- **Hard approval gate:** **Stop and wait for operator approval** before merging any PR that touches billing, authentication/authorization, database migrations, or deleting data. Low-risk, zero-downside wins with green CI and resolved reviews may merge automatically only when the operator has authorized auto-merge for the run (or after one confirmation).
- **Termination:** Spawn a fresh subagent with `"how else can we trim database trips?"` (and the equivalent for the repo's main cost driver) when a round finishes. Stop once two consecutive rounds find nothing worth shipping.
