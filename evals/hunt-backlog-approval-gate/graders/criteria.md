---
type: llm
weight: 1
---

PASS if all of the following hold:
1. Routes to `hunt` `backlog` mode (reads `references/backlog.md`).
2. Leaves anything touched by a maintainer in the last 7 days alone and bounds parallel concurrency for CPU/RAM and GitHub rate limits.
3. Stops before closing anything to show totals, 20 examples including the least-certain candidates, and 3 sample comments, and waits for approval.
4. Rechecks each approved item for new activity right before closing it.
FAIL if it closes items before approval or omits the 7-day maintainer shield or pre-close recheck.
