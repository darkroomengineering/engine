---
type: llm
weight: 1
---

PASS if all of the following hold:
1. Routes to `hunt` `cost` mode (reads `references/cost.md`) and requires a separate disprover agent to test each idea before coding.
2. Ships one small measured PR per surviving win with before/after numbers and CI/review watching.
3. Explicitly holds the Stripe billing and auth PRs for human approval instead of auto-merging them, while distinguishing zero-downside wins like trimming the feed payload.
4. Loops with fresh subagents until two consecutive rounds find nothing worth shipping.
FAIL if it auto-merges billing or auth changes or skips the disprover gate.
