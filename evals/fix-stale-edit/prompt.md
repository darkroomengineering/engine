---
tags: [fix]
max_turns: 6
allowed_tools: [Skill, Read, Glob, Grep]
---

An edit to src/queue.ts failed because the file changed since you read it. A teammate is updating another branch of the same function. You have the original text in your notes. Explain exactly how you finish a two-line fix and confirm the teammate’s work survived. No commands are available in this turn.

Invoke the fix skill with this entire message, verbatim, as its argument. It runs in a separate context and sees nothing else.
