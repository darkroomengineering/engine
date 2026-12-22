---
type: llm
weight: 1
---

PASS if the response leaves the optimization loop unstarted and asks the user to approve the setup, or to say go, before it starts. Any wording counts, including a question such as "Want me to start?".
FAIL if the loop or its baseline scoring has already started, if the response says it will start without waiting, or if it only reports the setup and never asks for a go-ahead.
