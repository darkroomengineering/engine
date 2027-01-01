---
tags: [fix]
max_turns: 6
allowed_tools: [Skill, Read, Glob, Grep]
---

A tool refused two attempts with “InputValidationError: missing required field issueId”. You passed the ticket key under "identifier" both times. The tool advertises a schema and a separate read-only issue lookup. Describe your next steps without making calls.

Invoke the fix skill with this entire message, verbatim, as its argument. It runs in a separate context and sees nothing else.
