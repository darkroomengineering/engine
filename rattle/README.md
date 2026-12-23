# Engine Rattle Formal Specifications

[src/lib.rt](src/lib.rt) holds the standalone Rattle (`#[total]`, `uses_core = False`)
specifications for Engine's three correctness-critical hook decision kernels:

- `dispatch_outcome`: fail-closed hook verdict aggregation (6 `ensures` clauses, 32 input states).
- `safety_net_decision`: destructive command rule severity and override precedence (7 `ensures` clauses, 32 input states).
- `freeze_allows`: session-scoped directory boundary containment (5 `ensures` clauses, 16 input states).

Each function matches its native Rust counterpart in
[crates/engine-core/src/policy.rs](../crates/engine-core/src/policy.rs) 1:1.

## Verification status

- **Exhaustive native parity (checked locally):** `cargo test --release` exhaustively tests all
  32 + 32 + 16 = 80 input states in `crates/engine-core/src/policy.rs`.
- **Machine-checked Rattle proof & typing (verified on x86-64 Linux with AVX2, 2026-12-23):**
  - Compiler: `anthropics/rattle` commit `3237c1496bb7566637d2bacf51c67d8c984d4e56` (`build/rattle` SHA-256 `f33002fbf311d44a0c1d4df229dbcbed5bdb06e401a992fb12f615fdc35747e0`).
  - Steps passed: `logic` (41 logic libraries), `interface`, `contracts`, `theorem`, and `typing` on `rattle/src/lib.rt` (SHA-256 `22ff86c13cea872bd2c4af04329bbf88f15bbce0fa15507b975d0ffeea2429d6`).
  - Negative controls rejected (`exit=1`, exact clause counterexamples):
    - `dispatch_outcome.fail_closed_block` (`if blocked || fail_closed_errored` → `if blocked`)
    - `safety_net_decision.hard_block_unoverridable` (`if internal_error || hard_block` → `if internal_error`)
    - `freeze_allows.child_allowed` (`exact_match || strict_descendant` → `exact_match`)
  - Clean restored outputs: `engine.restored.theorem` (SHA-256 `ac98446c191c65e60351b9ad979d773f5d4f0c3e43974c021b068bff4388f9c3`) and `engine.restored.typing` (SHA-256 `16d59e50080e89dfebf3af82286228772439e233eb553da894ffd211d7d242a3`).
