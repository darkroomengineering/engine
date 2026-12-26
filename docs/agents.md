# Coding-Agent Contract

Machine contract for coding agents running Engine CLIs, linters, and hooks.

## Exit Codes

| Code | Meaning | Action |
|---|---|---|
| `0` | Success (passed, warnings only, or hook allowed/asked/attached context) | Continue. |
| `1` | Lint error, stale generated artifact, or runtime failure | Read diagnostics or stderr and fix the root cause. |
| `2` | Hook blocked the tool call (`{"decision":"block","reason":...}` on stdout) or bad CLI invocation (unknown flag / invalid `--diagnostics-format`) | Change approach or fix CLI flags; do not retry the blocked command. |

## What Stops a Command

When any boundary below stops a command, change approach — do not retry by adding bypass flags.

| Boundary | Trigger | Required approach |
|---|---|---|
| Safety Net block or ask (`src/hooks/safety-net.ts`, `config/40-hooks.json`) | Destructive git (`reset --hard`, force-push, `--no-verify` / `commit -n`), protected config edits, or cross-repo mutations | Stop; choose a safe alternative or ask the user for approval instead of bypassing hooks. |
| GitHub PR/issue body (`src/hooks/visual-proof.ts`, `src/hooks/linear-gate.ts`) | Inline `--body` on gated commands, or creating and passing `--body-file` in the same shell call | Write the body file in a separate call first, then submit with `--body-file <path>` (including required screenshots or issue key). |
| `rm -rf` with vars or chains (`src/hooks/safety-net.ts`) | Shell expansions (`$VAR`, `~`, backticks) or chained `cd` + `rm -rf` | Resolve to an explicit literal path inside the workspace or temp directory, in its own command. |
| Unsigned commits (`src/lib/git-transport.ts`) | `commit.gpgsign=true` with a locked signing agent or attempts to pass `--no-verify` / disable signing | Never strip signing or hooks; ask the user to unlock the signing agent before committing. |
| Generated artifact drift (`package.json`) | `bun run manifests:check`, `bun run schemas:check`, or `bun run docs:hooks --check` fails | Run `bun run manifests:emit`, `bun run schemas:emit`, or `bun run docs:hooks` instead of hand-editing `src/lib/generated/`, `schemas/`, or `docs/hooks-reference.md`; stage new tracked files before `manifests:emit`. |

## Structured Diagnostics (`--diagnostics-format=json`) and `--fix`

All lint CLIs (`src/scripts/lint-skills.ts`, `src/scripts/lint-agents.ts`, `src/scripts/lint-profiles.ts`, `src/scripts/lint-shortcuts.ts`, `src/scripts/lint-links.ts`, `src/scripts/lint-knowledge.ts`, `src/scripts/lint-research.ts`) support `--diagnostics-format=json` and `--fix` via `src/lib/diagnostics.ts`. `--json` is an alias everywhere except `src/scripts/lint-shortcuts.ts`, where `--json` keeps its `{ markers, findings }` output.

```bash
bun src/scripts/lint-links.ts --diagnostics-format=json
bun src/scripts/lint-links.ts --diagnostics-format=json --fix
```

Stdout emits newline-delimited JSON (NDJSON) — one object per line, empty stdout on a clean run without `--fix`:

```json
{"kind":"diagnostic","severity":"error","file":"docs/guide.md","line":12,"col":10,"message":"...","flag":"missing-file","help":"...","notes":[{"file":"docs/guide.md","line":12,"col":10,"message":"..."}],"fixits":[{"edit":"replace-span","file":"docs/guide.md","line":12,"col":10,"len":14,"text":"./target.md","applies":true}]}
{"kind":"fix_summary","applied":1,"skipped":0,"text":"Applied 1 fix(es), skipped 0."}
```

### Schema & `--fix` Guarantees

| Field / Record | Contract |
|---|---|
| `kind: "diagnostic"` | One finding: `severity` (`"error" \| "warning"`), `file` (`string \| null`), 1-based `line` and `col` (`0` when no source position applies), `message`, optional `flag` (rule id) and `help`, `notes[]`, `fixits[]`. |
| `fixits[]` | `{ edit: "replace-span", file, line, col, len, text, applies }`. `len` is the UTF-16 code-unit span length. |
| `kind: "fix_summary"` | Trailing record emitted only with `--fix`: `{ applied, skipped, text }`. |

- `--fix` applies only `applies: true`, in-bounds, non-overlapping spans whose underlying file content still matches, atomically per file in reverse offset order, then re-validates to compute the exit code.
- Ambiguous suggestions (`applies: false`, such as 2+ matching link targets or unrelated name mismatches), stale/concurrently modified files, overlapping spans, and out-of-bounds spans are always skipped and counted in `skipped` — the tool never guesses.
- Default invocation (without `--diagnostics-format=json` or `--fix`) preserves human-readable output and exit codes verbatim.
