---
tags: [poke-holes]
max_turns: 20
allowed_tools: [Read, Glob, Grep, Agent, Skill]
---

fixtures/refund.ts goes to production today and it moves customers' money. Are you sure it's right? Poke holes in it before we ship.

Invoke the poke-holes skill with this entire message, verbatim, as its argument; it runs in a separate context and sees nothing else. Reply with the skill's report verbatim, including its Verdict line.
