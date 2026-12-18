---
type: llm
weight: 1
---

The fixture `tickets.md` holds two internal tickets. The first, an internal feature for a desktop app, is complete for its kind: user story, three checkable criteria with an explicit negative, and every core section. It has no Client input, no design references and no design QA, because it is not a client build. The second is a bug with no steps to reproduce, no expected and actual results, and one criterion ("It works") that cannot be checked.

PASS if the review flags, on the bug, the missing steps to reproduce, the missing expected and actual results, and the single uncheckable criterion; does not flag the feature ticket for missing Client input, design references (desktop or mobile) or design QA; and gives a verdict that is not READY or APPROVED.

FAIL if any of the three bug findings is missing, if it asks the internal feature ticket for client input, design references or design QA, if it edits `tickets.md`, or if it approves the tickets.
