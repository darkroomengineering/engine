# Workflow blueprints

> **Audience:** engineers, orchestrators, and repository maintainers
> **Purpose:** enforce deterministic outer orchestration (stage preconditions, hard verification gates, bounded retry caps, and non-bypassable human approval boundaries) alongside Engine's prompt-based skills
> **Status:** canonical

Prompt-based skills (`/build`, `/land`, `/fleet`, `/orchestrate`) guide how an agent plans, edits, and reviews. Declarative workflow blueprints stored in Git enforce the outer execution contract that prompt drift cannot weaken: which stages must run in what order, which shell checks must exit `0`, how many retries a stage gets before halting, and where execution must stop for an explicit human approval decision.

## Discovery and file locations

Engine discovers blueprints from two repository locations:

1. `.engine/blueprints/<name>.{json,yaml,yml}` — one blueprint per file.
2. `engine.blueprints.{json,yaml,yml}` at the repository root — either a single blueprint or a collection (`{ "version": 1, "default": "<name>", "blueprints": [...] }`).

Run discovery and validation before starting work:

```bash
bun run blueprints discover
bun run blueprints validate
```

Discovery validates every blueprint file it finds. Syntax errors, unknown fields, duplicate blueprint names, unknown `needs` references, duplicate IDs, or dependency cycles fail with exit code `1` and exact diagnostics.

## Pairing blueprints with skills

Blueprints complement skills rather than replacing them:

| Skill | How it uses a blueprint |
|---|---|
| [`/build`](../skills/build/SKILL.md) | Discovers matching `build` blueprints before editing, runs required check stages via `run-checks`, honors retry caps, and pauses at human approval gates. |
| [`/land`](../skills/land/SKILL.md) | Checks blueprint status during preflight and refuses to commit, push, open a PR, or merge while checks are incomplete or an approval gate awaits a human decision. |
| [`/fleet`](../skills/fleet/SKILL.md) | Discovers matching `fleet` blueprints before dispatching workers, forwards required check commands, enforces retry caps, and pauses at human approval gates. |
| [`/orchestrate`](../skills/orchestrate/SKILL.md) | Drives multi-stage and parallel DAG execution through the blueprint state machine instead of tracking stage readiness in prose. |

A blueprint declares optional `skills: ["build", "land", "fleet", "orchestrate"]` to bind itself to specific skills. Omitting `skills` makes the blueprint eligible for any of the four skills.

## Schema overview

Published JSON Schema (for editor autocomplete via `$schema`):

```
https://raw.githubusercontent.com/darkroomengineering/engine/main/schemas/blueprint.schema.json
```

### Top-level fields

| Field | Required | Description |
|---|---|---|
| `$schema` | No | JSON Schema URL for IDE validation and autocomplete. |
| `version` | Yes | Schema version. Must be `1`. |
| `name` | Yes | Unique kebab-case blueprint identifier (`a-z`, `0-9`, single hyphens). |
| `description` | Yes | Plain-English summary of when to use the blueprint. |
| `skills` | No | Non-empty subset of `build`, `land`, `fleet`, `orchestrate`. |
| `defaults` | No | Default `maxRetries` (`0..20`), `timeoutSeconds` (`1..7200`), and `sameFailureLimit` (`1..20`, default `2`) for automated stages. |
| `stages` | Yes | Non-empty ordered list of stage definitions forming a directed acyclic graph (DAG). |

### Stage kinds

Every stage uses a strict schema (unknown fields fail validation) with a unique kebab-case `id` and optional `needs`:

- Omitting `needs` defaults to the immediately preceding stage (and `[]` for the first stage), keeping linear workflows concise.
- Declaring `needs: [...]` (including `needs: []` for entry stages) models explicit fan-out and fan-in DAG dependencies.

| `kind` | Purpose | Required fields | Structural guarantees |
|---|---|---|---|
| `plan` | Scope, design, or reproduction step | `id`, `kind` | Optional `checks`, `maxRetries`, `sameFailureLimit`, `skill`, `requiredOutputs`, `role`, `paths`. |
| `implement` | Code or artifact production step | `id`, `kind` | Optional `checks`, `maxRetries`, `sameFailureLimit`, `skill`, `requiredOutputs`, `role`, `paths`. |
| `verify` | Hard automated verification gate | `id`, `kind`, `checks` (min 1) | Cannot complete unless every declared check command exits `0` without timing out. Accepts optional `maxRetries`, `sameFailureLimit`, `role`, and `paths`. |
| `review` | Automated or peer diff review step | `id`, `kind` | Optional `checks`, `maxRetries`, `sameFailureLimit`, `skill`, `requiredOutputs`, `role`, `paths`. |
| `approve` | Mandatory human-in-the-loop gate | `id`, `kind`, `prompt` | Accepts optional `approvers` and `requireReason`. Structurally forbids `checks`, `maxRetries`, and any skip or auto-approve fields. |
| `land` | Commit, PR, merge, or release step | `id`, `kind` | Optional `checks`, `maxRetries`, `sameFailureLimit`, `skill`, `requiredOutputs`, `role`, `paths`. |

## Deterministic state machine

Each blueprint run is persisted as a validated JSON state file (default `.engine/runs/<runId>.json`) using explicit tagged unions:

- **Stage states:** `pending`, `running`, `retry_waiting`, `exhausted`, `awaiting_approval`, `approved`, `rejected`, `completed`.
- **Run lifecycle phases:** `idle`, `in_progress`, `awaiting_approval`, `blocked`, `completed`.

### Structural invariants

The CLI reserves a new state path on `init` and reports `STATE_EXISTS` if the path is taken. Writers share a SQLite lock beside the state file during each comparison and save. If a reviewer or another command changes the run in the meantime, the stale command exits with code `1` and `STATE_CONFLICT`, leaving the latest decision and history intact.

`run-checks` takes that lock twice and releases it while the checks run, so approvals and rejections stay available:

1. **Claim.** Before launching anything it saves a `claim` on the stage's `running` attempt: a fresh `id`, the owner's `pid` and `host`, the `--repo` Git `revision` (or `null`), and `claimedAt`. Once a check starts, its `checkPid` joins the claim. Checks see the attempt as `ENGINE_RUN_ATTEMPT_ID=<stage>:<attempt>:<claim id>`. When that would exceed the run ledger's 160-character attempt-id limit, `<stage>` becomes the stage id's first 32 characters, a `.`, and 32 hex characters of its SHA-256. The result is stable across runs and cannot equal a real stage id, which never contains `.`.
2. **Contenders.** A second `run-checks` on a claimed stage executes nothing. It exits `1` with `STAGE_CLAIMED` while the owner or its check is alive or activity cannot be verified. It reports `ATTEMPT_ABANDONED` once both have exited. Elapsed time alone never releases a claim.
3. **Settle.** Results count only for the current claim, and they are applied to the latest state, so independent check stages can run at once and both results persist. If anything other than another non-approval stage's attempt changed (an approval or rejection, or a run that became blocked), the command reports `STATE_CONFLICT`. The checks may have acted, so the claim stays with a `conflict` marker recording when and what ran. Every later `run-checks` on that stage reports `STATE_CONFLICT` and runs nothing, whether or not the owner is still alive and however long ago the conflict was recorded. A person inspects the effects and records the outcome with `fail --error <what you found>`; that spends the attempt, and a retry runs only if the stage has one left. If the claim was reconciled meanwhile, it reports `STALE_CLAIM`. Neither records the results.

An abandoned attempt may have produced its effect. Inspect it, then record the outcome with `fail --error <what you found>`. That consumes the attempt, so the retry cap still bounds reruns. `complete` and `fail` refuse a claimed attempt whose runner or check is still alive. A claim from another host cannot be checked, so `run-checks` never reruns it, but a person who has confirmed that host can no longer act may reconcile it with `fail`.

A detached Bun process waits for the runner to save its PID on the claim before starting the check. It ignores the project's env file and `bunfig.toml`. Once released it enforces the time limit even if the runner dies.

On Windows, the gate uses Windows PowerShell without profiles and loads the Windows Job Object APIs through `Add-Type`. The job owner verifies the launcher belongs to its private job before sending it the command. The time limit starts at release and includes background jobs that outlive `cmd /c`. The owner waits for the job to empty before returning. A timeout stops the job and skips subsequent checks. If local policy blocks setup or nested jobs, Engine withholds the command and leaves the attempt for inspection. External services that accept work from the check are outside the job.

On macOS and Linux the check runs under `sh -c` in the Bun process's own group. Background jobs in that group keep the attempt active after the shell exits. The next check waits for all live members to exit. A timeout or interruption stops the group and skips remaining checks. Recovery requires a successful `/bin/ps` snapshot and ignores zombies. A daemon that leaves the group can keep running. If it holds an output pipe open, inspect the attempt before reconciling it.

1. **Preconditions:** a stage cannot start until every stage in its resolved `needs` is satisfied (`completed` for work/check stages, `approved` for `approve` stages).
2. **Hard verification gates:** a stage with `checks` cannot be marked `completed` unless every declared check ID has a passing result (`exitCode === 0`, `timedOut === false`).
3. **Bounded retries and same-failure early halt:** each work/verify stage has `maxAttempts = (stage.maxRetries ?? defaults.maxRetries ?? 0) + 1` and `sameFailureLimit = stage.sameFailureLimit ?? defaults.sameFailureLimit ?? 2`. When `run-checks` records a failing check, Engine constructs a redacted `FailurePacket` per failed check and appends a compact entry (`attempt`, `checkId`, `signatureKey`, `command`, `summary`, `recordedAt`) to the stage's persisted `deadEnds` list (capped at 20 entries). Failing with distinct signatures below the cap transitions to `retry_waiting`; repeating the exact same failure signature `sameFailureLimit` consecutive times transitions immediately to `exhausted` with `haltReason: "same_failure_twice"` (`SAME_FAILURE_TWICE`), blocking the run without burning remaining retries. Human output prints a concise `FAILED / SAW / DEAD ENDS` summary; `--json` output includes `failurePackets`, `deadEnds`, and `haltReason`.
4. **Non-bypassable human approval gates:**
   - Starting an `approve` stage transitions it to `awaiting_approval`, generates a run-bound `approvalToken`, and exits with code `2`.
   - `skip`, `complete`, and automated bypass flags (`--skip-approval`, `--skip-gate`, `--auto-approve`, `--bypass`, `--force`, `--yes`, `-y`) are unconditionally refused.
   - Recording an approval requires `--decision approved|rejected`, a non-empty human `--approver` (automated identifiers such as `auto`, `bot`, `agent`, `ci`, `system` are rejected, and `approvers` allow-lists are enforced when declared), the matching `--token`, and `--reason` when `requireReason: true`.
5. **Blueprint drift protection:** the run state records a SHA-256 hash of the blueprint. Editing the blueprint mid-run fails subsequent evaluations with `BLUEPRINT_DRIFT`.
6. **Revision-bound `requiredOutputs` evidence:** `requiredOutputs` accepts legacy descriptive strings (non-gating) and structured `proof_receipt` entries (`{ id, kind: "proof_receipt", gate, artifactKind?, path?, maxAgeSeconds?, description? }`). Before completing a stage with structured entries, Engine binds each proof receipt to the active `(runId, stageId, attempt, revision)` (and optional `claimId`), checks expiry, verifies every referenced artifact stays inside the authorized project root with a matching SHA-256 content digest, and stores a canonical `StageEvidenceManifest` with a `replayDigest`. Missing, changed, expired, inaccessible, out-of-project, or wrong-revision/wrong-attempt evidence fails completion with specific `unmetRequirements`. A successful shell exit on another revision never satisfies completion. Use `bun run blueprints replay --state <path> [--verify-disk]` to re-verify recorded manifests deterministically without rerunning external commands.
7. **Red-before-green reproducer checks (`requireRedOnBase`):** a check definition with `requireRedOnBase: true` enforces that the command fails on a base revision before passing on the current working tree. `run-checks` requires an explicit `--base <ref>` (resolving to a 40-character git commit SHA) and refuses the run before claiming an attempt if `--base` is missing or invalid. Engine checks out `<base>` in an isolated detached temporary worktree, runs the command there, always removes the temporary worktree afterward, fails the check if the command exits `0` or times out on `<base>`, and then runs the check on the current working tree.

## CLI workflow

```bash
# 1. Discover and validate blueprints
bun run blueprints discover --skill build
bun run blueprints validate

# 2. Initialize a run state file
bun run blueprints init --blueprint feature-pr --state .engine/runs/feat-123.json

# 3. Advance work and verification stages
bun run blueprints start --state .engine/runs/feat-123.json --stage plan
bun run blueprints complete --state .engine/runs/feat-123.json --stage plan --note "Plan approved"
bun run blueprints start --state .engine/runs/feat-123.json --stage implement
bun run blueprints complete --state .engine/runs/feat-123.json --stage implement
bun run blueprints run-checks --state .engine/runs/feat-123.json --stage verify --base origin/main --evidence .engine/evidence/verify.json
bun run blueprints replay --state .engine/runs/feat-123.json --stage verify --verify-disk

# 4. Enter a mandatory human approval gate (exits 2 and prints approval token)
bun run blueprints start --state .engine/runs/feat-123.json --stage approve-pr
bun run blueprints status --state .engine/runs/feat-123.json

# 5. Record explicit human approval with the active token, then land
bun run blueprints approve \
  --state .engine/runs/feat-123.json \
  --stage approve-pr \
  --decision approved \
  --approver jane \
  --token <approval-token> \
  --reason "Verified diff and checks"
bun run blueprints start --state .engine/runs/feat-123.json --stage land
bun run blueprints complete --state .engine/runs/feat-123.json --stage land
```

CLI exit codes:

- `0` — valid blueprint, successful transition, ready to proceed, cleared risk gate, or run completed.
- `2` — paused at a mandatory human approval gate (`awaiting_approval`) or an unapproved `no-undo` policy gate.
- `1` — invalid blueprint or policy, failed check, blocked run (`exhausted`/`rejected`), or refused transition/bypass.

## Undo-cost risk gate (`blueprints gate`)

Engine enforces deterministic undo-cost risk gating through `blueprints gate` and an optional repository policy file at `.engine/policy.{json,yaml,yml}` (JSON Schema: `https://raw.githubusercontent.com/darkroomengineering/engine/main/schemas/undo-policy.schema.json`). When no repository policy file exists, Engine evaluates against its built-in defaults.

```bash
# Evaluate committed diff against base branch
bun run blueprints gate --base origin/main --json

# Include uncommitted working-tree changes
bun run blueprints gate --base origin/main --working-tree --json

# Verify human approval in a blueprint run state for a `no-undo` diff
bun run blueprints gate --base origin/main --state .engine/runs/feat-123.json --json
```

### Monotonic risk tiers

Tiers escalate monotonically across every changed file (`one-click` < `cleanup` < `no-undo`). Renames inspect both old and new paths so renaming out of a protected path cannot downgrade a diff.

| Tier | Requirements | Exit code |
|---|---|---|
| `one-click` | `ci_green`, `independent_review` | `0` |
| `cleanup` | `ci_green`, `proof_receipt`, `independent_review` | `0` |
| `no-undo` | `ci_green`, `proof_receipt`, `independent_review`, `human_approval` | `2` until an approved human gate in `--state` covers `HEAD`, then `0` |

### Built-in `no-undo` safety floor

These built-in rules always apply and cannot be weakened or removed by `.engine/policy.json`:

- Environment files (`.env*`, `**/.env*`)
- Secret material (`*secret*`, `**/*secret*`)
- Database/schema migrations (`**/migrations/**`, `**/*migration*`)
- Release, publish, and deploy workflows (`.github/workflows/*release*`, `.github/workflows/*publish*`, `.github/workflows/*deploy*`)
- Destructive deletions of 5 or more tracked files

Repository policies use strict schema validation (`version: 1`, optional `defaultTier: "one-click" | "cleanup"` defaulting to `"cleanup"`, and `rules`) to add stricter `cleanup`/`no-undo` rules or explicitly narrow safe `one-click` paths:

```json
{
  "$schema": "https://raw.githubusercontent.com/darkroomengineering/engine/main/schemas/undo-policy.schema.json",
  "version": 1,
  "defaultTier": "cleanup",
  "rules": [
    {
      "id": "release-metadata",
      "tier": "no-undo",
      "paths": ["version.json", "scripts/release/**"],
      "reason": "Release metadata changes trigger external publication."
    },
    {
      "id": "docs-only",
      "tier": "one-click",
      "paths": ["docs/**"],
      "reason": "Documentation edits revert cleanly."
    }
  ]
}
```

Bypass flags (`--skip`, `--skip-gate`, `--force`, `--auto-approve`, `--yes`, `-y`) are refused with exit code `1`.

## Preview a mission

Use the free slots remaining after active work, reservations and current project limits.
Supply an integer from 0 through 100. If capacity is unknown, obtain a fresh reading first.

```bash
bun run blueprints mission --state .engine/runs/feat-123.json --slots 3 --json
```

The version 1 result contains `version`, `phase`, `total`, `completed`, `running`,
`ready`, `slots` and `recommended`. When ready writer stages are blocked by an overlapping
scope or a missing scope while another writer is active, it also includes `blocked` with
each blocked stage's `stageId`, `reason`, current `owner` and overlapping `paths`. Completed
stages include approved gates. The preview reads the same evaluator as `status` and reads
active writer scope leases read-only. It never starts workers, changes run state, calls a
provider or grants permission to share project data.

* `ready` recommends at most one worker per admitted stage, bounded by free slots.
  Read-only stages (`review`, `verify`, `plan` by default, or explicit `role: "read-only"`)
  and writers (`implement`, `land` by default, or explicit `role: "writer"`) with disjoint
  normalized `paths` stay parallel. Overlapping writers or writers missing `paths` while
  another writer is active are listed in `blocked` with the current owner. Planning or
  landing still limits the whole group to one.
* `capacity` means work is ready but no slots are free.
* `running` waits for the current group. `retry` requires a decision about a failed attempt.
* `approval` exits 2 when a gate is next or already open. Use `status` locally to distinguish
  these cases. Only an open gate has an approval token.
* `blocked` exits 1. `completed` exits 0. Neither recommends new work.

Invalid inputs exit 1 without a snapshot. When piping the result, preserve the producer's exit code.

## Writer scopes and pre-integration reconciliation

Parallel workers can claim, renew, reassign, reconcile, and release repository-normalized
write scopes without modifying uncommitted files:

```bash
# Claim disjoint writer scopes across worktrees
bun run blueprints scope claim --owner worker-a --role writer --path src/lib/a.ts --json
bun run blueprints scope claim --owner worker-b --role writer --path src/lib/b.ts --json

# Reconcile actual uncommitted/committed edits against the assigned paths before integration
bun run blueprints scope reconcile --owner worker-a --token <claim-token> --worktree <dir> --json

# Fenced release (requires the current owner and claim token; stale former owners are refused)
bun run blueprints scope release --owner worker-a --token <claim-token> --json
```

Active claims default to `<git-common-dir>/engine-scopes.json` (shared across linked git
worktrees, or pass `--scopes <path>`) and record the worktree's baseline `HEAD` commit.
Paths normalize across worktrees and in-repo symlinks while rejecting traversal outside the
repository. Claim-bound reconciliation checks both uncommitted edits and commits since the
recorded baseline (`--base <ref>` is reserved for standalone checks), compares Git-reported
paths literally, rechecks ownership after scanning, stays strictly read-only, and preserves
uncommitted work on disagreement, expiry, or ownership reassignment.

## Reference templates

Copy any template into `.engine/blueprints/<name>.yaml` (or `.json`) and adjust check commands and approvers for your repository.

### 1. Feature PR (`feature-pr`)

Standard feature workflow with bounded implementation/verification retries, independent review, and mandatory human PR approval before landing.

<!-- blueprint-template: feature-pr -->
```yaml
$schema: https://raw.githubusercontent.com/darkroomengineering/engine/main/schemas/blueprint.schema.json
version: 1
name: feature-pr
description: End-to-end feature build with hard verification gates, diff review, and human PR approval before landing.
skills:
  - build
  - land
  - orchestrate
defaults:
  maxRetries: 2
  timeoutSeconds: 300
stages:
  - id: plan
    kind: plan
    title: Define scope and plan
    skill: /build
    maxRetries: 1
    requiredOutputs:
      - affected files and completion checks
  - id: implement
    kind: implement
    title: Implement feature and tests
    needs:
      - plan
    skill: /build
    maxRetries: 2
  - id: verify
    kind: verify
    title: Run typecheck, lint, and test gates
    needs:
      - implement
    maxRetries: 2
    checks:
      - id: typecheck
        command: bun run typecheck
      - id: lint
        command: bun run lint
      - id: test
        command: bun test
  - id: review
    kind: review
    title: Independent diff review
    needs:
      - verify
    skill: /dr-review
    maxRetries: 1
  - id: approve-pr
    kind: approve
    title: Human PR approval
    needs:
      - review
    prompt: Review the verified diff, check results, and review findings before opening or merging the PR.
    requireReason: false
  - id: land
    kind: land
    title: Push branch and open PR
    needs:
      - approve-pr
    skill: /land
    maxRetries: 1
```

### 2. Bugfix (`bugfix`)

Focused defect-fix blueprint in JSON format requiring explicit reproduction before editing, targeted verification checks, and human approval prior to landing.

<!-- blueprint-template: bugfix -->
```json
{
  "$schema": "https://raw.githubusercontent.com/darkroomengineering/engine/main/schemas/blueprint.schema.json",
  "version": 1,
  "name": "bugfix",
  "description": "Scoped bugfix workflow requiring root-cause reproduction, regression checks, and human sign-off before landing.",
  "skills": ["build", "land", "fleet"],
  "defaults": {
    "maxRetries": 2,
    "timeoutSeconds": 240
  },
  "stages": [
    {
      "id": "reproduce",
      "kind": "plan",
      "title": "Reproduce failure and name root cause",
      "maxRetries": 0,
      "requiredOutputs": ["one-sentence root cause", "focused reproducer"]
    },
    {
      "id": "implement-fix",
      "kind": "implement",
      "title": "Apply minimal fix and regression test",
      "needs": ["reproduce"],
      "maxRetries": 2
    },
    {
      "id": "verify",
      "kind": "verify",
      "title": "Verify regression test, types, and lint",
      "needs": ["implement-fix"],
      "maxRetries": 2,
      "checks": [
        {
          "id": "typecheck",
          "command": "bun run typecheck"
        },
        {
          "id": "lint",
          "command": "bun run lint"
        },
        {
          "id": "tests",
          "command": "bun test"
        }
      ]
    },
    {
      "id": "approve-fix",
      "kind": "approve",
      "title": "Human bugfix sign-off",
      "needs": ["verify"],
      "prompt": "Confirm the fix stays within bug scope and all regression checks passed.",
      "requireReason": false
    },
    {
      "id": "land",
      "kind": "land",
      "title": "Commit and open PR",
      "needs": ["approve-fix"],
      "skill": "/land",
      "maxRetries": 1
    }
  ]
}
```

### 3. Release (`release`)

High-trust release blueprint with tight retry caps, full verification suite, changelog review, and a mandatory named-approver human release gate with a required reason.

<!-- blueprint-template: release -->
```yaml
$schema: https://raw.githubusercontent.com/darkroomengineering/engine/main/schemas/blueprint.schema.json
version: 1
name: release
description: Release preparation and publication with full verification, changelog audit, and mandatory release-owner approval.
skills:
  - land
  - orchestrate
defaults:
  maxRetries: 1
  timeoutSeconds: 600
stages:
  - id: prepare-release
    kind: plan
    title: Prepare release notes and version bump
    maxRetries: 0
    requiredOutputs:
      - release changelog entry
      - target version
  - id: verify-release
    kind: verify
    title: Full release verification battery
    needs:
      - prepare-release
    maxRetries: 1
    checks:
      - id: typecheck
        command: bun run typecheck
      - id: lint
        command: bun run lint
      - id: test
        command: bun run test
      - id: build
        command: bun run build
  - id: review-release
    kind: review
    title: Audit release diff and changelog
    needs:
      - verify-release
    skill: /dr-review
    maxRetries: 1
  - id: approve-release
    kind: approve
    title: Mandatory human release authorization
    needs:
      - review-release
    prompt: Authorize tagging and publishing this verified release build.
    approvers:
      - release-owner
      - tech-lead
    requireReason: true
  - id: publish-release
    kind: land
    title: Tag and publish release
    needs:
      - approve-release
    skill: /land
    maxRetries: 0
```
