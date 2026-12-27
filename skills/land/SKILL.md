---
name: land
description: Push and watch a PR, merge it when authorized, and verify requested releases. Triggers "land it", "ship it", "create PR", "babysit CI", "fix CI and merge".
context: fork
---

# Land Pipeline

## Standalone Codex

Follow the [native agent workflow](../README.md#native-agent-workflow) when using native agents.

Run `git branch --show-current`, `git status --porcelain`, and `git log --oneline -5`
explicitly. Use `git diff --name-only`, direct import searches, and test-name
searches to choose affected tests.

Execute the shipping checklist in order.

Determine the requested endpoint first. A PR-only request stops after PR checks. For a merge or release, inspect the repository's release workflow before pushing. Identify automatic publication, affected targets, version rules and approval holds. If a merge publishes, it requires authorization for that release. Preserve human-only gates and use the existing release channel.

## Claude current state
- Branch: !`git branch --show-current 2>/dev/null || echo "unknown"`
- Working tree: !`git status --porcelain 2>/dev/null | head -20`
- Recent commits: !`git log --oneline -5 2>/dev/null || echo "no commits"`

## Pipeline (All Steps Mandatory)

### Step 0: Preflight
```bash
bun "$HOME/.claude/src/scripts/git-transport.ts"
```
Follow its `Git push:` line for every push in this run, so a dropped SSH agent never costs a failed push. Never retry SSH after "Permission denied (publickey)". The 1Password instruction applies only when that line mentions 1Password; a `Commits are signed through 1Password` line means ask the user to unlock it now, before the first commit, because signing fails once the agent is locked. `not logged in` means stop and ask the user to log in. No output means no GitHub origin: use a plain `git push`.

If the Darkroom layer is enabled and the repo maps to a Linear team under step 2 of "Linear issue (optional)", confirm the Linear MCP server is connected (a Linear tool such as `list_teams` or `ListTeams` is available and answers). If it is not, stop before any commit and hand back: "Sign in to Linear: run /mcp and select the Linear server, then rerun /land. If you signed in from another session, restart this one; an open session keeps the Linear tools it started with", unless the user says this PR goes without a ticket.

Read and validate the project manifest (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, etc.) before choosing commands. Invalid manifest syntax or script declarations block the pipeline. Do not commit until all applicable gates in Steps 1–4 (typecheck/build/test/lint) are green; record an absent build script as N/A with its reason. Skipping ahead is where amend churn comes from — `--amend` to fix a lint error you would have caught in 30 seconds invalidates signatures and CI runs.

If the repo defines `.engine/blueprints/` or `engine.blueprints.{json,yaml,yml}`, run
`bun run blueprints discover --skill land` and verify the run state with
`bun run blueprints status --state <path>`. When `.engine/policy.{json,yaml,yml}` or blueprints
are present, also run `bun run blueprints gate --base <ref>` (passing `--state <path>` when a
run state exists) before merge or release. Do not commit, push, open a PR, or merge while
a blueprint or policy is invalid, a required verification stage is incomplete, a retry cap is
exhausted, or a human approval gate (`exit 2`) lacks an explicit recorded decision; never bypass
or skip approval gates. See [workflow blueprints](../../docs/blueprints.md).

### Step 1: Type Check

Run the project's configured typecheck command (for example the `typecheck` script in `package.json`, `npx tsc --noEmit` / `bunx tsc --noEmit`, `mypy`/`pyright`, `cargo check`, or `go vet ./...`). Record **N/A** if the project has no static typecheck. If errors: fix them. Do not proceed until clean.

### Step 2: Build

Inspect the validated manifest: if a build script or build target is configured (for example `scripts.build` in `package.json`, `cargo build`, or `go build ./...`), run it with the project's package manager or toolchain (e.g., `npm run build`, `pnpm build`, `bun run build`).

If the Darkroom layer is enabled and the target and workflow support Darky Body, check inherited organization runner groups and Actions variables before ruling it out and follow the project's dispatch cadence. Run focused local debugging as needed.
If the configured build fails, fix it; do not proceed until clean. If no build script/target is configured, record **N/A — no build script** and continue with the applicable typecheck, test, and lint gates. An empty, whitespace-only, or non-string build declaration is invalid and blocks the pipeline. Do not add a dummy build script or silently replace a failing build with typecheck. A proof runner that only detects typecheck/test/lint does not replace this configured-build gate.

### Step 3: Test (if tests exist)

**3a. Affected tests first.** In Claude, use TLDR when available (TS/JS projects). Standalone
Codex uses the native searches in its host branch. Run only the tests touched
by your changes before the full suite.

```bash
tldr change-impact --project . 2>/dev/null
```

If TLDR returns a list, run those tests first with the project's test runner. If they fail, fix before the full run — don't waste cycles on the rest.

**3b. Full suite.**

Select one configured runner from the project manifest before executing it (for example the `test` script via the repo's package manager, `pytest`, `cargo test`, `go test ./...`; or in a JS/TS repo without a `test` script, `./node_modules/.bin/vitest run`, `./node_modules/.bin/jest`, or `bun test` only when that suite is already established). Never treat a second runner as a fallback after a real test failure.

If no tests or runner are configured, record the evidence and skip this step. If the selected
runner fails, stop and fix that failure. Do not run a narrower suite to turn a real failure green.

### Step 4: Lint

Run the project's configured linter/formatter check (for example the `lint` script, `bun lint`, `eslint`, `ruff check`, `cargo clippy`, or `golangci-lint`). Record **N/A** if no linter is configured. If errors: fix or justify.

### Step 5: Web Quality Gate (web UI projects only — N/A otherwise)
Quick sanity check before review:
- [ ] No `loading="lazy"` on above-fold/LCP images
- [ ] Images have explicit dimensions or responsive aspect-ratio sizing
- [ ] No `console.log` left in production code
- [ ] Meta tags present on new pages (`title`, `description`, `canonical`)
- [ ] Structured data valid on new content pages

If issues found: fix them before proceeding to review.

### Step 6: Review Changes

If `.claude/sync-targets.json` exists at the repo root, check the PR diff against it. When the diff touches a source but misses its target, use `when` and `how` to update the target in this PR or explain in the PR body why the update does not apply.

Use the [independent review route](../../AGENTS.md#code-review-rules) for one review of the complete patch to be published. Use `--staged` when the staged patch is the whole change or `--base <branch>` for a complete committed branch. When the patch spans existing commits and staged changes, finish committing it in Step 7 and review the branch in Step 8 before pushing. Honor required pre-commit review gates separately.

Reuse an earlier review when its provider was eligible and its saved patch matches the finished diff. Compare the actual staged or branch patch, using an exact diff hash when available. Rerun for material changes or incomplete coverage. Check findings against the code and available evidence. Resolve confirmed blockers and surface unresolved Critical/HIGH disagreements before committing reviewed changes or pushing. Report the provider and scope reviewed. If the provider route is unavailable, report that the independent pass was unavailable and inspect the diff locally. Required security, repository, and CI gates still apply.

### Step 7: Commit (Bisectable)

Read `~/.claude/rules/git.md` if present; Steps 7 and 8 follow its "Commit and PR mechanics".

`git branch --show-current` printing `main` or `master` means branch off before the first commit: if the Darkroom layer / Linear mapping applies, run steps 1-4 of "Linear issue (optional)" below to get the ID and branch as `git switch -c <type>/<LINEAR-ID>-<slug>`; otherwise branch as `git switch -c <type>/<slug>` and commit there. /land never pushes to main or master; the safety-net hook asks the user before any such push.

Analyze the diff to decide commit strategy:

```bash
git diff --cached --stat | tail -1
```

**Small diff** (<50 lines changed across <4 files): Single commit.
```bash
git add <relevant files>
git commit -F <msgfile> -- <relevant files>
```
Every commit, split ones included, names its paths in both calls and takes its message from a file; see `rules/git.md` "Commit and PR mechanics".

**Larger diff**: Split into ordered commits by dependency layer. Each commit must be independently valid — no broken imports, no forward references.

**Commit order (skip layers with no changes):**
1. **Infrastructure** — config files, env changes, package.json, build config
2. **Types/interfaces** — type definitions, schemas, shared interfaces
3. **Logic** — utilities, hooks, services, lib code (group with their tests when small)
4. **UI** — components, pages, styles (group with their tests when small)
5. **Tests** — remaining test files not already grouped with their subjects
6. **Meta** — docs, changelog, version bumps — **always last commit**

**Per-commit validation:** Each commit must independently pass the project's typecheck and lint commands (Steps 1 and 4). If a commit would break either check in isolation, merge it with the next commit in the sequence.

**Commit messages:** Each gets a conventional prefix (`feat:`, `fix:`, `refactor:`, `test:`, `chore:`, `docs:`).

### Step 8: Push and PR

Complete the Step 6 review here if it needed the final commits. Resolve any confirmed blockers before pushing.

No git remote (`git remote` prints nothing) means a local-only run: skip every push and PR step and report the commits.

Push with the method the `Git push:` line from Step 0 names:

```bash
<push command from the Git push: line>
gh pr list --head "$(git branch --show-current)" --state open --json number,url,headRefName,headRepositoryOwner
```

Read the PR list by the rules in `rules/git.md` "Commit and PR mechanics": branch name only, a non-zero exit means PR state is unknown (stop, do not create), and a non-empty list means the push updated that PR. In that case skip `gh pr create`, rewrite the body only if it does not match the full range, run "Linear issue (optional)" below if applicable, and go to Step 9. Never open a second PR for the same branch.

If `gh` is not available, provide the push command and instruct the user to create the PR manually.

#### Linear issue (optional — Darkroom layer / configured repos)

Run this subsection only when the Darkroom layer is enabled or the repo has a Linear mapping (skip in Core installs without Linear config):

Linear servers name their tools differently. The steps below say `get_issue`, `save_issue`, `list_issues`, `list_teams` and `list_projects`; on a server that has `RetrieveEntities`, `CreateIssue`, `UpdateIssue`, `ListIssues`, `ListTeams` and `ListProjects` instead, use those and take parameter names from the loaded schema.

1. **Find an existing ID** (`ABC-123`) in the branch name, the PR title and body, and `git log <base>..HEAD`. Confirm each candidate with the Linear MCP `get_issue`: `UTF-8` and `SHA-256` have the same shape and are not issues.
2. **Resolve the repo's team** for `gh repo view --json nameWithOwner --jq .nameWithOwner`, matching `owner/repo` ignoring case. The first hit wins:
   - `~/.claude/linear-teams.json`, a per-person override. Each value is `{"server": "<Linear MCP server name>", "team": "<team key>", "project": "<project ID>"}`, or `null`. `project` is optional. When the file is missing or cannot be read, go on to the next source.
   - If a team-knowledge repo is configured, recheck its shared mapping via the active installed runtime (`runtime="$HOME/.claude"` for Claude Code, `runtime="${CODEX_HOME:-$HOME/.codex}/darkroom/source"` for Codex). With `slug` set to the verified repo slug, run `bun --no-env-file --config="$runtime/src/bunfig.toml" -e 'const {readLinearMap}=await import(process.argv[1]); const map=await readLinearMap(); const entry=Object.entries(map ?? {}).find(([key])=>key.toLowerCase()===process.argv[2].toLowerCase()); if(entry) console.log(JSON.stringify(entry[1]))' "$runtime/src/lib/knowledge-index.ts" "$slug"`. A printed `null` is an explicit opt-out. Empty output or an unavailable runtime means no mapping. For a shared entry, use the connected Linear server whose `list_teams` has that team.

   A `null` value (or no Linear MCP server connected) means the repo has no Linear, which ends this step. Never make up a placeholder ID such as `DR-000`. If a Linear MCP server is connected and neither source supplies a mapping, ask once with AskUserQuestion (the teams from each connected Linear server's `list_teams`, plus "No Linear for this repo"), then the project (that team's `list_projects`, plus "No project"), then write the answers into `linear-teams.json`. Where the question tool is unavailable, skip the step and report that the repo needs a mapping.
3. **Synced GitHub issue.** When the PR closes a GitHub issue (`Fixes #N`, `Closes #N` in the body or commits), Linear's GitHub issue sync may already hold a copy. Search that team with `list_issues` (`team`, `query` set to the GitHub issue's title) and confirm a hit with `get_issue`, asking for `attachments` in `fields` when that server's schema has a `fields` parameter: it counts only when an attachment URL is that GitHub issue's URL. Use the confirmed ID as an existing ID and create nothing; keep `Fixes #N` in the body.
4. **No confirmed ID:** create the issue with `save_issue` in that team and, when the mapping names one, that project, assigned to the user. Write its title and description from the same plain-English summary as the PR body, effect first, per `rules/git.md` "Issue descriptions".
5. **Link it.** Put the ID at the end of the PR title (`<type>: <title> (DR-123)`) and `Fixes <ID>` on its own line in the PR body, for an issue this step created or found, or one named only in commits; Linear's GitHub integration links the PR, moves the issue through the team's workflow, and closes it on merge. An ID already in the branch name, title, or body is linked; leave it as the author wrote it. The branch is already pushed, so never rename it to add the ID. For an existing PR, add the title suffix with `gh pr edit --title` and the body line with `gh pr edit --body-file`.

Linear not connected (for mapped repos) was already caught in Step 0 (stop and ask). A Linear call that fails twice means stop and report what failed. `CC_SKIP_LINEAR=1` in front of `gh pr create` is only for when the user explicitly said this PR has no ticket; it lets the Darkroom `linear-gate` hook pass, and the report says the PR has no issue.

**Author the PR body, never `--fill`** (it pastes commit messages into the description). Write it from the full `git log <base>..HEAD` range and the diff, using the repo's own PR template or the structure in `rules/git.md` "PRs", then pass it with `--body-file`:

```bash
BODY_FILE=$(mktemp "${TMPDIR:-/tmp}/pr-body.XXXXXX") && cat > "$BODY_FILE" <<'EOF'
<body per rules/git.md>
EOF
gh pr create --title "<type>: <concise, plain-English title>" --body-file "$BODY_FILE"
```

### Step 9: Watch CI Until Green (post-push)

After `gh pr create`, watch the PR-attached checks until all pass. This step is the watcher: never hand-roll an `until`/`while` poll, a `sleep N && gh ...` loop, a heredoc merge script, or one model turn per poll. Each of those re-reads the whole context to learn "still pending", and the improvised ones have merged before checks finished, waited forever on a check that never appears, and outlived their PR.

1. **Find the required set first.** `gh pr checks --required` misses checks that an org ruleset requires as a workflow (for example an org-required `ci-gate` workflow never appears in the PR rollup). Read the base branch's rules:

   ```bash
   gh api "repos/{owner}/{repo}/rules/branches/BASE" \
     --jq '.[] | select(.type=="workflows" or .type=="required_status_checks") | .parameters'
   ```

   A `workflows` rule names its file (`ci-gate.yml`); verify it by run, not by `gh pr checks`, matching the run's `path` to the rule's path (display names can collide, and a commit can have both push and PR runs):

   ```bash
   gh api "repos/{owner}/{repo}/actions/runs?head_sha=HEAD_SHA" \
     --jq '.workflow_runs[] | select(.path==".github/workflows/ci-gate.yml") | "\(.id) \(.event) \(.status) \(.conclusion)"'
   ```

   Take the newest matching run for the PR's event. A `required_status_checks` rule names contexts that do appear in `gh pr checks`. An empty result from both means nothing is required, so every reported check is the gate.

2. **Watch once, blocking:**

   ```bash
   gh pr checks --watch --fail-fast --interval 30
   ```

   Run it in the background when other work can proceed; the harness notifies you when it exits. If it exits within seconds saying no checks are reported, the checks have not registered yet: re-run it once after 30 seconds rather than treating it as green or red.

3. **Read the verdict, then the required workflows.** Green means every required check and run concluded `success`. "No failures" while something is still pending or missing is not green. Re-read `gh pr checks --json name,bucket,state,workflow,link`, then confirm each required workflow run from step 1 with the `actions/runs` query. If that run is still in progress after the PR checks finish, wait on it by ID with one blocking `gh run watch RUN_ID --exit-status --interval 30`, then read its `conclusion`. That run is part of this step's watch, not a new loop.

If a check fails:

1. Identify the failing job and fetch logs (`gh run view RUN_ID --log-failed` for GHA; follow the `link` for external services). Package the redacted, byte-capped failure packet and evaluate the bounded retry loop (default max 2 attempts) via `src/scripts/failure-packet.ts` (`package --source land-ci --name "<check>" --command "<check>" --state /tmp/land-ci-loop.json`). On a red or missing check, if a team-knowledge repo is configured (e.g., via `$KNOWLEDGE_REPO` or the Darkroom layer), check its index for notes matching the workflow/CI symptom before assuming a runner problem (see `docs/knowledge-system.md`; fail-open — skip if unconfigured or `gh` is unavailable).
2. **Reproduce the exact failing guard locally against the real built artifact** before pushing a fix — run the same test script / check command CI ran, against the binary or output CI would see. A fix verified only by reasoning is a push-and-pray loop.
3. Follow the loop decision: on `continue`, apply the smallest fix (use the `fix` skill's "Variant: Failing PR CI" if non-trivial); on `change_approach`, test the repeated premise directly and switch approach; on `escalate` (exit 2), stop pushing retries and hand the escalation summary to the user. For version/metadata guards, use the repo's canonical script (`bump-version.sh`-style) — never hand-edit versioned fields; hand-bumps desync the sibling fields the script maintains.
4. Push, then re-read `gh pr checks` — the check set can change between runs.
5. Repeat until green or escalated.

Guardrails:

- Scope each fix to a single failure cause.
- If failures are flaky, retry once and report flake evidence rather than chasing a phantom fix.
- If the failure is unrelated to the PR and already fixed on main, merge main into the branch instead of bloating the PR.
- Never take a watcher pipeline's exit code as the verdict — in `gh run watch ID; gh run view ID ...` the shell reports the *last* command's exit, not the run's outcome. Read the conclusion explicitly: `gh run view ID --json conclusion --jq .conclusion` (or `gh pr checks`).

### Land Mode

Invoked as `/land merge` or when the ask is "review/fix CI then merge then clean up" on a PR that already exists. Skip Steps 0–8; run:

1. Capture the head you're validating: `gh pr view --json headRefOid,reviewDecision,mergeable`. Everything below is checked against THIS `headRefOid`.
2. Run Step 9 (required set, one blocking watch, verdict). If red, run its CI-fix loop until green. A CI fix that pushes a new commit moves the head: re-capture `headRefOid` and re-check against it.
3. Apply Step 6 to the captured head and current base. Verify review findings against the diff. Resolve confirmed blockers. Consult required review rules from the trusted base, including changes to tests, workflow files and the rules themselves.
4. Immediately before merge, reread the head, review decision, mergeability and current base branch tip. If the head moved, verify the new revision. If the base moved, check the combined tree and revalidate affected behavior, version and release notes. Stop on conflicts, changes requested or missing required checks.
5. Respect the repository's merge rules. Use `gh pr merge --match-head-commit SHA` with the allowed strategy. For a merge queue, wait for the actual merge. External-org repos remain outside merge mode.
6. Confirm the merged state and merge commit. For requested releases or automatic publication, continue through Verify delivery.
7. Clean up only this task's worktrees and branches after verifying preservation. Leave dirty checkouts, shared branches, active sessions and drafts alone. Report the PR, merge commit and any cleanup still needed.

### Verify delivery

1. Check each target separately. Match the release run to the merge commit and read its conclusion and publish steps. On GitHub, use `gh pr view NUMBER --json state,mergeCommit`, `gh run list --commit SHA` and `gh run view ID --json conclusion,headSha,jobs`. A skipped publisher, dry run, canceled job or previous green run cannot prove delivery.
2. Verify the distributed version against the update feed, registry, installed package or deployment receipt. Match the artifact to the build and source revision. If a newer build supersedes this one, verify `git merge-base --is-ancestor MERGE_SHA PUBLISHED_SHA` in the source repo and check that the change is still present. A mutable tag alone is insufficient.
3. Record the target, version, revision, evidence link and outstanding acceptance checks on the existing task. If a merge closes it early, reopen it when authorized. Preserve any human merge, signing or deployment hold. For missing evidence, name the owner and next check. Reconcile uncertain publication before retrying to avoid duplicate releases.

## Output
Return:
- **Build status**: Pass/Fail/N/A (N/A requires the reason: no build script)
- **Test status**: Pass/Fail (with count)
- **Lint status**: Pass/Fail
- **Review status**: Approved/Needs Changes, plus the independent provider and reviewed scope or why that pass was unavailable
- **Commits created**: Count and summary of each
- **PR link**: URL if created
- **Delivery** — state what merged and what reached each requested target, with evidence or the remaining blocker.
- **Linked issue** (if applicable): ID and link, marked created or existing; or skipped, with the reason
