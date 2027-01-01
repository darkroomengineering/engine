# Hunt Mode: CI Win

Speed up CI by 2x–4x via parallelization, caching, sharding, and runner evaluation, shipping ranked `CI Win` PRs with immediate and 30-day time/cost deltas.

## Mission Prompt

> I am tired of our CI being so slow. I know we can make it at least 2x faster. Aim for 4x.
>
> Find places to break things up and parallelize. Look at fast real-world workflows (such as repos shipping multi-platform builds in under 10 minutes) for patterns.
>
> If we're still on stock GitHub Actions or something similarly slow, evaluate faster platforms like Blacksmith and Depot to help speed things up even further.
>
> Open PRs for the wins you find. Label each one "CI Win" at the top of the description, and clearly state the following near the top:
>
> 1. The immediate improvement, i.e. "2m31s -> 1m54s (x% reduction)"
> 2. Estimated time and cost savings over 30 days in the codebase (e.g. "30 days: 852 hours -> 205 hours (~$85 in savings)")
> 3. Risk associated with merging (high, medium or low)
>
> Rank all the PRs you open in your response to me, sorted by size of win and risk (high win low risk at top). If you find enough wins, ask me for permission and I'll let you start to auto merge the low risk ones.

## Execution Notes

- **Measure real CI runs first:** Pull the last 30 days of workflow runs via `gh run list` and job timings via `gh api` so baseline wall times, critical-path jobs, runner minutes, and 30-day run volumes are measured rather than guessed. Label 30-day projections `est.` with the measured run count and unit price.
- **Concrete speedup levers:** Critical-path job splitting, test sharding by timing, path filters / skip-on-docs-only, dependency & build caching, eliminating redundant checkout/install steps, trimming unnecessary matrix legs, and comparing runner pricing/speed (stock GitHub Actions vs Blacksmith / Depot / self-hosted) in a short trade-off note.
- **One worktree per win:** Open separate PRs for independent CI changes so each can be measured on real CI runs and merged safely.
- **Hard approval gate:** Do not auto-merge PRs until the operator explicitly grants permission after seeing the ranked list.
