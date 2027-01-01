# Hunt Mode: Test Suite Purge

Measure flakes and CI wall time, protect tests that caught real bugs over the last 30 days, swarm-classify the rest as keep/trim/delete, and open one PR that measurably drops CI wall time.

## Mission Prompt

> The tests in this repo are slow, flaky and full of junk. I want a purge. I bet half of them could go and nobody would notice.
>
> Get a baseline first: total test time, CI wall time and how often CI fails for no good reason. Run the full suite 10 times to catch the flakes.
>
> After that, I want you to hunt through all the CI failures we've had in real PRs and my own agent use locally over the last 30 days. Find tests that actually caught mistakes or prevented regressions. Flag those as "good tests".
>
> Then use a workflow with a swarm of small, cheap agents to mark remaining tests as keep, trim or delete. Delete tests that can't fail, repeat what the types already prove, test the framework instead of our code or check that a removed feature is still gone (yes those really exist).
>
> Don't come back until you have one PR with before and after numbers. If CI wall time didn't drop, find out what's holding it up and fix that too.

## Execution Notes

- **Baseline first:** Run the full test suite 10 times (or record exact runs if a single run is very long and note why), record median and range of local runtime, CI wall time from recent `gh run list`, and flaky failure rate.
- **Mine "good tests" (last 30 days):** Inspect failed CI runs on real PRs plus local agent session histories / run ledgers from the last 30 days. Mark every test that caught a real regression or bug as protected (`good test`).
- **Cheap-agent swarm classification:** Fan out remaining test files to small, fast subagents (`flash` / `haiku` / `sonnet` tier) using the junk patterns in [test-audit.md](../../audit/references/test-audit.md) (T1–T19) plus the retention bar. Every candidate marked `delete` must confirm no real contract is lost.
- **One PR + real CI wall-time drop:** Open a single PR on its own worktree with a before/after table (test count, test files, test LOC, flake count, local runtime median/range, and CI wall time). If CI wall time did not drop after deleting junk tests, diagnose the actual bottleneck (slowest test file, setup overhead, shard imbalance) and fix that in the same PR.
