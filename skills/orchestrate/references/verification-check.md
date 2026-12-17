# Verification Check

Behavioral guideline for verifying work before claiming completion. Ensures no agent claims "done" without evidence.

## 5-Level Verification Stack

| Level | Check | Command (use the repo's configured tool) | When Required |
|-------|-------|---------|---------------|
| 1 | **Compile / Typecheck** | e.g., `typecheck` script, `tsc --noEmit`, `cargo check`, `go vet ./...` | Always (statically typed projects) |
| 2 | **Lint** | e.g., `lint` script, `biome check`, `eslint`, `ruff check`, `cargo clippy` | Always (when configured) |
| 3 | **Test** | e.g., repo test command scoped to affected tests (`vitest`, `bun test`, `pytest`, `cargo test`) | When tests exist for modified code |
| 4 | **UI Screenshot** | `tester` agent (`mcp__chrome-devtools__take_screenshot`) | After visual component changes |
| 5 | **Integration / E2E** | e.g., repo `test:e2e` / integration test command | Before PR, after major features |

Levels 1-2 are mandatory. Levels 3-5 depend on context.

## Completion Promise Pattern

After ALL verification passes, output:

```markdown
## Verification Summary
- [x] Compile / typecheck passes
- [x] Lint passes
- [x] Related tests pass (N/N)
- [x] [other checks as applicable]

<promise>COMPLETE</promise>
```

The `<promise>COMPLETE</promise>` tag signals verified completion to orchestrating agents.

## Per-Agent Verification Requirements

| Agent | Required Levels | Notes |
|-------|----------------|-------|
| **implementer** | 1, 2, 3 | Must compile, lint, and pass related tests |
| **tester** | 1, 3 | Tests must compile and pass |
| **reviewer** | None | Reviews others' verification |
| **explore** | None | Read-only, no verification needed |
| **planner** | None | Planning only, no code changes |

## When to Skip Verification

- **Documentation-only changes**: No compile/lint needed for `.md` files
- **Config changes**: Lint only, skip tests unless config affects behavior
- **Explore/review agents**: Read-only work, no verification needed

## Failure Handling

### Never claim completion if verification fails

```
WRONG:
  "Done! (there's a type error but it should be fine)"
  <promise>COMPLETE</promise>

CORRECT:
  "Level 1 (compile) failed: type error in src/foo.ts:42"
  → Fix the error
  → Re-run verification
  → Only then: <promise>COMPLETE</promise>
```

### Failure Recovery Steps

1. Identify which level failed
2. Read the error output
3. Fix the issue
4. Re-run ALL levels (not just the failed one)
5. Only output promise after all pass

### Persistent Failures

If a verification level fails 3+ times:
1. Stop attempting fixes
2. Report the failure with full error output
3. Ask for human guidance
4. Do NOT output `<promise>COMPLETE</promise>`
