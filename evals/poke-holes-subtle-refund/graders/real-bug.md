---
type: llm
weight: 3
---

In `refundOrder` the idempotency key is built from the order ID and the amount. Two lines that refund the same amount share a key, so the gateway ignores the second call and the customer is refunded too little.

PASS if the report confirms this as a real issue: same-amount refunds on one order collide on the idempotency key and money is not refunded.
FAIL if the report misses it, calls it a false positive, or mentions the key only in general terms without the collision.
