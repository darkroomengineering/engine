# Hunt Mode: History to Evals

Mine recurring agent failure cases across local and fleet history, reproduce them in an editable replay harness, and iterate prompts, skills, and tools to raise the score.

## Mission Prompt

> I want you to go through my entire history across the fleet, take all the failure cases you see popping up regularly, and help me turn them into an eval we can use to improve the quality of the tooling inside of this project. Ideally, we should be able to recreate the specific failure points our agents ran into with everything from the skills to the tools to the system prompt to the CLAUDE.md and AGENTS.md all included in a simple to edit and modify test environment.
>
> Once you have stripped these use cases out and turned them into an eval, confirm that they still fail the way they did in my real-world usage. Once you have succeeded in this, I want to make them better. We should start iterating on those system prompts, on the skills, on the tools, in order to take a bad score in our own eval up to be as high as possible.
>
> Parallelize heavily and run the eval directly against the active CLI agent so the real runtime, tools, and prompts are exercised end to end.

## Execution Notes

- **Mine real failures:** Inspect local transcripts across Claude Code, Codex, and Antigravity plus Engine's `run-ledger` (`recurringFailures`) and `escalate` logs. Cluster by recurring failure signature, not one-off noise.
- **Confirm red before green:** Every extracted replay case must reproduce the real failure against the baseline skills, tools, and instructions before any fix is attempted. Drop or tighten cases that already pass 100% on baseline.
- **Editable harness:** Put the replay suite in a clean, self-contained directory (like `bench/failures/` or `evals/`) with an easy-to-edit fixture layout and deterministic grading plus a holdout set to catch overfitting.
- **Hill-climb with `/autoresearch`:** For targeted prompt/skill iteration, pair with `/autoresearch` so every mutation is measured, kept only on verified score gain, and reverted on regression.
- **Respect timebox & concurrency:** Ask or honor the operator's time/token window; cap parallel CLI invocations to avoid starving the machine or tripping rate limits.
