---
name: orchestrate
description: Coordinate agents across plan, implement, test, and review, or fan out 3+ independent workstreams. Triggers "orchestrate", "parallel agents", "fan out", "split work", "overnight", "autonomous task".
context: fork
agent: maestro
---

# Multi-Agent Orchestration

## Standalone Codex orchestration

Follow the [native agent workflow](../README.md#native-agent-workflow) for each bounded workstream.

The lead owns every git operation: subagents never commit, stash, switch
branches, or touch worktrees. They leave changes in place and report them.
The lead stages, verifies, and commits once per territory.

## Phase 1: GO/NO-GO Gate

Reconcile before dispatching: check the current task, existing PR, worktrees, and running sessions first. Assign one owner per change and one release owner per product, resume a matching worker instead of duplicating it, and keep blocked work tracked with its prerequisite and next action. Confirm progress via prompts and running processes (never a terminal title alone), keep one watcher per run, check for unsent input, active helpers, and unsaved work before ending a session, and never answer a trust prompt as part of cleanup.

Sort the work into two piles (maestro principle 3): *delegate-async* work (isolated, well-specified) fans out; *hold-the-lock* work (the judgment is the work) stays serial with you.

**Verdict (explicit before proceeding):**
- **GO** — 3+ *delegate-async* workstreams, or 2+ independent lanes with distinct model/role strengths and clear boundaries. Fan out the first pile only.
- **SIMPLIFY** — a single workstream, or mostly *hold-the-lock* work. Delegate isolated bits directly with subagent calls and keep judgment-heavy parts yourself.
- **NO-GO** — unclear requirements, unbounded scope, or high file-conflict risk. Report and stop.

## Phase 2: Choose One Road

This skill runs as `maestro` (`agents/maestro.md`). Pick one primary road for the batch:

| Road | Use when | Execution |
|------|----------|-----------|
| **Native parallel subagents** (`Agent` / `invoke_subagent`) | Small fan-outs (2–4 lanes), interactive work, or host MCP lanes (`mcp:browsee`, `mcp:figma`, `mcp:linear`, `mcp:tldr`) | Send all independent calls in one message. Pass `isolation: "worktree"` for 2+ parallel writers (skip for a lone writer or parallel readers). Requires zero setup. |
| **Multi-provider swarm** (`swarm-run.ts`) | Cross-provider routing (`claude`, `codex`, `agy`), multi-lane isolated worktree batches, or multi-stage `dependsOn` DAGs | `probe` → `plan` → `run` → `land` (or `cleanup`). Configure `~/.claude/swarm.json` or pass `--allow-providers=...` for cross-CLI dispatch; spawn any `delegate-native` MCP lanes via native subagents. See [multi-provider swarm](../../docs/swarm.md). |

*Exceptions:* Use **Agent Teams** (`~/.claude/CLAUDE.md` → "Agent teams") only when workers must challenge each other mid-flight; to collect independent results, fan-out is cheaper. Use **dynamic workflows** ([docs](https://code.claude.com/docs/en/workflows), `/effort ultracode`) only when a batch needs out-of-context replay or guards against premature stopping and self-review bias.

**Rule, don't stall.** When a finding conflicts with the plan, two briefs disagree, or a detail is ambiguous, decide and log one line: `Ruling: <decision> / <why> / <cost if wrong>`. Stop to ask only when the ruling changes the user's stated direction.

**Workflow blueprints.** When the repo defines `.engine/blueprints/` or `engine.blueprints.{json,yaml,yml}`, run `bun run blueprints discover --skill orchestrate` and drive stage progression via `bun run blueprints init|start|run-checks|complete|fail|status`. Stop and surface the approval token whenever `status` exits `2` (`awaiting_approval`). See [workflow blueprints](../../docs/blueprints.md).

## Verify Subagent Claims Independently

Give isolated workers repository-relative paths and the expected branch or base commit.
If a worker reports a missing checkout or an isolation error, confirm its worktree
and branch before retrying. A passing test in the parent checkout tells you
nothing about edits that exist only in the worker’s tree.

A subagent's "done" is a claim, not proof. Before building on it, committing, or reporting success:

1. **Re-run verification yourself** against the real artifact (build, test output, grep sweep). Never forward a subagent's self-reported pass as your own.
2. **Check the capability envelope.** Read what the agent could not run (e.g. missing Bash) and absorb the gap yourself.
3. **Re-delegate vs. fix solo.** Fix trivial single-file breaks solo with a one-line reason. Re-delegate scope additions with a fresh brief. Review any `scope_expansion` path list before landing.
4. **Resume, don't respawn.** For a cut-off or incomplete report, resume via `SendMessage` (Claude) or the native workflow above (Codex).
5. **Review the diff, not the report.** Record `git rev-parse HEAD` before dispatch. When the worker finishes, run `git add -N .`, write `git diff <base>` to a scratch file, and pass `reviewer` that path, the base SHA, and the brief (treating the worker's report only as claims to check). Re-verify if any later commit touches the territory.
6. **Two fix rounds per task, then stop.** A fix round is one fix dispatch plus a re-review of the new diff. Round 1 resumes the same implementer with the open findings verbatim. Round 2 escalates to a fresh implementer on a stronger reasoning tier carrying the brief, open findings, and what round 1 tried. If findings remain open after round 2, stop that task and report `blocked` because the spec or scope needs rework; other tasks continue. (Crashed or timed-out agents follow `agents/maestro.md`'s retry rule.)
7. **Require evidence-backed negative claims.** Any peer claim that a branch is "ruled out", "clean", "dead end", or "exhausted" must carry `scope_checked` (exact files, symbols, or commands checked), `coverage` (`exhaustive` vs `partial`), and `provenance` (`direct` observation vs `relayed`). Never prune an unsolved search branch on a `partial` or `relayed` negative claim, and never count repeated peer claims as independent verification.

## Swarm Communication Hygiene

- **Team outcome over individual wins.** Frame parallel exploration and racing briefs around the shared team outcome: a verified dead-end report that saves a sibling time is a win, not a failed lane.
- **Contribute before querying.** Workers share their own claim or finding before asking peers for theirs.
- **Cut chatter and polling.** Avoid DM ping-pong and empty inbox polls; coordinate parallel read/explore waves through a shared append-only claim/dead-end board (`swarm-run.ts --board`) or structured one-shot updates.
- **Cap flat peer groups at 4–6 agents (`N <= 6`).** Flat all-to-all coordination degrades past six communicating peers; shard larger batches into `dependsOn` DAG waves or isolated sub-boards.
- **Keep prompt examples obviously synthetic.** Use unmistakable placeholders (such as `example-lane-alpha` or `src/example/widget.ts`) in templates and briefs so workers never copy plausible literal values into real runs.

## Output

Report: chosen road and team composition, lane assignments, rulings, and verified status.

---

## Variant: Phased Long-Running Execution

Use for tasks spanning 10+ files, migrations, or >50% of a context window.

### Plan & Loop

1. **Plan** with `Agent(planner, ...)`: open with a `## Functional DAG` (`docs/functional-dag.md`) so parallel waves read directly off its columns, followed by ordered phases, checkpoints, and per-phase verification criteria.
2. **Execute each phase**: implement → verify → commit verified checkpoint → check context headroom. Set `/goal <completion condition>` for unattended multi-turn runs.
3. **Verification stack**: pass Levels 1–3 at every checkpoint commit and Levels 1–5 at task completion. See [the verification check](references/verification-check.md).

### Checkpoints, Maintenance & Recovery

- **Commit before compacting or handing off.** Hooks save placeholder handoffs; commit verified work and fill in current task, todos, and notes yourself (`~/.claude/CLAUDE.md` → **Effort and context**).
- **Keep moving through phases.** A completed phase is a commit checkpoint, not a stopping point — only hand back on a genuine blocker. Every few phases, stamp the plan with `git rev-parse --short HEAD`, prune obsolete tasks with a one-line reason, refresh drifted file refs, and re-run done-criteria on completed tasks.
- **Rollback:** use `/rewind` or `git revert --no-edit <checkpoint-commit>..HEAD`.
- **Resume after interruption:** run `/handoff resume`, inspect `git status` and `git log`, confirm baseline verification, and continue from the next incomplete phase.

### Completion Promise

The task is NOT complete until:

```
1. All phases done
2. Verification passes (compile + lint + test)
3. The task's changes are accounted for and unrelated work is preserved
4. For a requested release, follow /land → Verify delivery for each target
5. Report verified results and any remaining human action
```

Only then output:

```
<promise>COMPLETE</promise>
```

**Never claim completion with failing verification.**
