---
name: hunt
argument-hint: "[compute|tools|10x|cost|ci|tests|evals|backlog|slop]"
description: Autonomous win-hunting and PR-shipping campaigns across compute, slow tools, 10x perf, cost, CI speed, flaky tests, history evals, PR/issue backlog, and slop. Triggers "hunt compute/tool/CI/cost wins", "10x win hunt", "purge flaky tests", "clean up open PRs and issues", "slop audit", "turn history into evals".
context: main
---

# Hunt

Run high-conviction improvement campaigns that mine real history, measurements, and failures and ship ranked PRs (or an approval-gated purge plan) rather than stopping at a static report.

## Mode Router

Read the selected mode's file under `references/` before starting. If the user named no mode, ask which mode to run.

| Mode | Playbook | Output | Approval boundary |
|---|---|---|---|
| `compute` | [references/compute.md](references/compute.md) | Ranked `COMPUTE WINS` PRs from agent history | Review/merge owned by operator |
| `tools` | [references/tools.md](references/tools.md) | Ranked `TOOL CALL WINS` PRs for 10x tool speedups | Review/merge owned by operator |
| `10x` | [references/10x.md](references/10x.md) | Ranked `10WH (10x Win Hunt)` PRs via hunter + periodic nudge loop | Review/merge owned by operator |
| `evals` | [references/evals.md](references/evals.md) | Editable failure-replay eval harness + hill-climbed skills/prompts/tools | Confirm PR/branch before landing; pairs with `/autoresearch` |
| `slop` | [references/slop.md](references/slop.md) | Read-only slop report after adversarial defender pass | **Stop. Present the findings.** No code edits in this pass |
| `cost` | [references/cost.md](references/cost.md) | One small measured PR per surviving win, looping until 2 empty rounds | **Stop for billing, auth, migrations, or deleting data** |
| `backlog` | [references/backlog.md](references/backlog.md) | Bounded parallel review of every open PR and issue | **Stop. Present totals, 20 edge-case examples, and 3 sample comments. Wait for approval before closing anything** |
| `tests` | [references/tests.md](references/tests.md) | Single PR cutting flaky/useless tests and CI wall time with before/after numbers | Protect 30-day "good tests"; review PR before merge |
| `ci` | [references/ci.md](references/ci.md) | Ranked `CI Win` PRs targeting 2x-4x speedup with 30-day time/cost deltas | Ask permission before auto-merging low-risk PRs |

Pairs with `/audit` (read-only architectural/doc/threat-model reports), `/autoresearch` (controlled prompt optimization for `evals`), and `/land` (final verification and merge).

## Preserve Verbatim Prompts

Each playbook contains a literal `## Mission Prompt` block. Pass that prompt **verbatim** as the opening brief to the hunter agent, workflow, or fresh thread, then append only the repo context, local history paths, and safety gates below. Do not rewrite it into a bureaucratic checklist or soften its targets.

## Shared Plumbing & Guardrails

1. **History & telemetry paths** (for `compute`, `tools`, `evals`, `tests`):
   - **Claude Code:** `~/.claude/projects/<repo-slug>/*.jsonl`, `~/.claude/state/run-ledger/`, `~/.claude/state/escalate/`
   - **Codex:** `${CODEX_HOME:-~/.codex}/sessions/`, `${CODEX_HOME:-~/.codex}/history.jsonl`
   - **Antigravity:** `~/.gemini/antigravity-cli/brain/*/`, `.system_generated/logs/transcript_full.jsonl`
   - **Retention check:** Engine sets `"cleanupPeriodDays": 180` for Claude Code. If the active host retains less than 6 months of history, note the gap in the summary so the operator can raise it.
2. **Worktree isolation & host resources:** Give each PR its own isolated worktree and branch. Bound parallel workers to what the machine's RAM and CPU can sustain without thrashing. In standalone Codex, follow [native agent workflow](../README.md#native-agent-workflow) and serialize writers unless worktree isolation is active.
3. **Real numbers & headline gains (`Nx` / `%`):** Measure before and after on the real workload (at least 5 alternating pairs for timing claims; report median and range). Compute and display the exact **`Nx` speedup and/or `%` change** directly from the measured medians alongside the raw before -> after values (for example `14.2x faster (-93.0%): 420ms -> 29.5ms`, `-48% CI wall time (6m12s -> 3m13s)`, `-1,840 LOC (-18%)`, or `+34pp eval pass rate (46% -> 80%)`). Never fabricate timings, cost estimates, or CI deltas; label projections `est.` with their source.
4. **Disprover before shipping:** Do not skip the playbook's defender/disprover step (`slop`, `cost`, `tests`). A finding that a defender proves is live (via config, entry points, build scripts, dynamic loading, or external callers) is dropped before coding.
5. **PR hygiene & ranked scoreboard:** Keep each playbook's required top label (`COMPUTE WINS`, `TOOL CALL WINS`, `10WH (10x Win Hunt)`, `CI Win`), lead each PR description and ranked row with its measured `Nx` / `%` gain, and state win size and risk tier (`high`, `medium`, `low`). End every campaign (and each nudge check-in) with a scannable **Ranked Scoreboard** sorted high-win / low-risk first:

   | Rank | PR / Item | Gain (`Nx` / `%`) | Before -> After (median, range) | Win Size | Risk |
   |---|---|---|---|---|---|

   Add a cumulative total line only when wins are strictly additive (such as independent CI minutes, LOC removed, or open items closed); never sum overlapping or non-additive speedups. Follow the repository's commit and PR attribution rules (no AI footers when stealth mode applies).
6. **Hard approval gates:** Never bypass a mode's stop gate. Mass closures (`backlog`), code edits after `slop`, and merges touching billing, auth, migrations, or data deletion always stop for explicit user approval.

## What this skill does NOT do

- It does not replace `/audit` for read-only architecture, threat-model, SEO, motion, or documentation audits.
- It does not force-push `main`, bypass CI, or close/merge outside the mode's approval boundary.
