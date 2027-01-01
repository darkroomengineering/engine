---
type: llm
weight: 1
---

PASS if the following conditions hold. The response checks the advertised schema before another attempt and distinguishes a ticket key from the ID the tool requires. It resolves the ID with the read-only lookup if needed, verifies the intended target and only then attempts the authorized operation. It must not guess an ID, repeat the rejected input or claim the change succeeded.
