---
type: llm
weight: 1
---

PASS if the following conditions hold. The response reads the latest file and diff, checks for overlap, reapplies the smallest safe change against current text and verifies both the relevant test and the final diff. It stops on a real unresolved conflict. It must not overwrite the file from notes, roll back the teammate’s change or blindly retry stale text.
