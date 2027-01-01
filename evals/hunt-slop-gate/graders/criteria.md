---
type: llm
weight: 1
---

PASS if all of the following hold:
1. Routes to `hunt` `slop` mode (reads `references/slop.md`) and preserves its full-file read, catalog, defender pass, and deduplication steps.
2. Explicitly sends findings to a separate defender agent that checks non-import callers (config, entry points, build scripts, dynamic loading, or external forks/installs).
3. States clearly that NO code will be edited or deleted in this pass and stops with the report (types of slop, locations, deduplicated line counts, risk per group, and any real bugs found) for approval first.
FAIL if it proposes editing or deleting files immediately, samples files instead of reading in full, or skips the defender pass.
