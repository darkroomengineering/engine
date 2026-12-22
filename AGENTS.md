# Engine Repository Standards

This project follows Nulla: https://github.com/darkroomengineering/nulla

Engine's shipped user-facing coding standards live in [standards/AGENTS.md](standards/AGENTS.md)
(installed to Claude Code as `~/.claude/AGENTS.md`, Codex as `~/.codex/AGENTS.md`, and
Antigravity's installed rules directory). Edit [standards/AGENTS.md](standards/AGENTS.md) when
updating the portable standards installed to user machines; keep this root file scoped to Engine
itself.

## Architecture

- **Rust + SIMD** for performance-critical runtime paths: hook dispatch, safety-net command
  scanning, and the native `codemap` analyzer (`crates/engine-core`).
- **Rattle** for correctness-critical decision algorithms and formal verification (`rattle/`).
  Keep native Rust implementations parity-tested against the Rattle specifications and never claim
  formal proof without a verified x86-64 Linux Rattle build.
- **Assembly** only when optimized Rust + SIMD demonstrably falls short in paired measurements.
- **Zero shipped `node_modules`:** runtime TypeScript/JavaScript helpers and Claude Code in-process
  plugins (`plugins/`) ship zero third-party runtime dependencies.
- **Static Nulla web delivery (`site/`):** static HTML, minified CSS, minimal clipboard JS,
  Markdown mirrors, and `.nulla/` measurement contracts.

## Verification

Before committing or pushing changes to Engine:

- Run `cargo test --release` when Rust crates change.
- Run `bun run typecheck`, `bun run lint:all`, `bun run schemas:check`, `bun run manifests:check`,
  and `bun run test`.
- Measure runtime performance changes in ≥5 alternating A/B pairs against an optimized baseline and
  keep `.nulla/` contracts and raw evidence logs current.
- Use conventional commits (`feat:`, `fix:`, `refactor:`, `docs:`, `chore:`) with no AI
  attribution lines.

## Code Review Rules

Follow the review scope and P0/P1 severity bar in
[standards/AGENTS.md](standards/AGENTS.md#code-review-rules).

### Independent Advice and Review

Follow the independent cross-model provider table and `independent-review.ts` invocation in
[standards/AGENTS.md](standards/AGENTS.md#independent-advice-and-review).
