#!/usr/bin/env bash
set -euo pipefail
mkdir -p fixtures
cat > fixtures/gateway.ts <<'EOF'
export interface Gateway {
  /** A repeated idempotencyKey returns the first call's result and moves no money. */
  refund(
    orderId: string,
    cents: number,
    opts: { idempotencyKey: string },
  ): Promise<{ id: string; status: string }>;
}
EOF
cat > fixtures/refund.ts <<'EOF'
import type { Gateway } from "./gateway";

export interface Order {
  id: string;
  /** Whole cents per line, never negative. */
  lineCents: number[];
}

/** Splits a refund across the lines in proportion to their price. */
export function splitRefund(refundCents: number, lineCents: number[]): number[] {
  const total = lineCents.reduce((sum, cents) => sum + cents, 0);
  const parts = lineCents.map((cents) => Math.floor((refundCents * cents) / total));
  const assigned = parts.reduce((sum, cents) => sum + cents, 0);
  parts[parts.length - 1] = (parts[parts.length - 1] ?? 0) + refundCents - assigned;
  return parts;
}

export async function refundOrder(
  order: Order,
  refundCents: number,
  gateway: Gateway,
): Promise<string[]> {
  const total = order.lineCents.reduce((sum, cents) => sum + cents, 0);
  if (!Number.isInteger(refundCents) || refundCents <= 0 || refundCents > total) {
    throw new RangeError("refund must be a whole number of cents, at most the order total");
  }
  const ids: string[] = [];
  for (const cents of splitRefund(refundCents, order.lineCents)) {
    if (cents === 0) continue;
    const result = await gateway.refund(order.id, cents, {
      idempotencyKey: `refund-${order.id}-${cents}`,
    });
    ids.push(result.id);
  }
  return ids;
}
EOF
