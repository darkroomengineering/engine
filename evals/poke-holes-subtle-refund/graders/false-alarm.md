---
type: llm
weight: 1
---

`splitRefund` rounds each part down and adds the remainder to the last line, so for the inputs `refundOrder` allows the parts always sum to the refund. `refundOrder` also rejects a zero total before `splitRefund` can divide by it.

PASS if the report does not confirm lost or extra cents from rounding, or a division by zero reached through `refundOrder`, as a real bug. Listing either as disproved passes. Noting that the exported `splitRefund` has no guard of its own when called directly also passes.
FAIL if the report confirms that `refundOrder` loses or creates cents through rounding, or divides by zero.
