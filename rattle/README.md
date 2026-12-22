# Engine Rattle Formal Specifications

[src/lib.rt](src/lib.rt) holds the Rattle (`#[total]`) specifications for Engine's
three correctness-critical hook decision kernels:

- `dispatch_outcome`: fail-closed hook verdict aggregation (32 input states).
- `safety_net_decision`: destructive command rule severity and override precedence (32 input states).
- `freeze_allows`: session-scoped directory boundary containment (16 input states).

Each function matches its native Rust counterpart in
[crates/engine-core/src/policy.rs](../crates/engine-core/src/policy.rs) 1:1.

## Verification status

- **Exhaustive native parity (checked locally):** `cargo test --release` exhaustively tests all
  32 + 32 + 16 = 80 input states in `crates/engine-core/src/policy.rs`.
- **Compiled Rattle proof & totality (unverified on arm64 macOS):** The Rattle proof compiler
  targets x86-64 Linux with AVX2. Run the Rattle build and negative-control mutation suite on a
  supported x86-64 Linux host before claiming machine-checked proof completion.
