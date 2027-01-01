# Skills

Skills turn ordinary requests into repeatable workflows across Claude Code, standalone Codex, and
Google Antigravity.

| Host | Direct invocation | Example |
|---|---|---|
| Claude Code | `/<skill> [arguments]` | `/audit performance`, `/hunt 10x`, `/retro prs` |
| Google Antigravity | `/<skill> [arguments]` or `/darkroom:<skill> [arguments]` | `/darkroom:hunt 10x` |
| Standalone Codex | `$<skill> [arguments]` | `$codex review --base main` |

## Find a skill and its parameters

- **[All 27 skills at a glance](../docs/skills.md#all-27-skills-at-a-glance)** — alphabetical table of every shipped skill, layer (`Core` vs `--darkroom`), parameters/modes, and one-line summary.
- **By category:** [Build and change](../docs/skills.md#build-and-change) · [Understand, plan, and decide](../docs/skills.md#understand-plan-and-decide) · [Review, proof, and diagnosis](../docs/skills.md#review-proof-and-diagnosis) · [Coordinate and preserve work](../docs/skills.md#coordinate-and-preserve-work) · [Maintain Engine and team knowledge](../docs/skills.md#maintain-engine-and-team-knowledge)
- **Executable procedures:** open any `skills/<name>/SKILL.md` in this folder.
- **Authoring:** read [skill authoring](../docs/skill-authoring.md) before creating or changing a skill.

The canonical active-name registry is `ACTIVE_SKILLS` in
[`src/lib/managed-skills.ts`](../src/lib/managed-skills.ts); this README links to
[`docs/skills.md`](../docs/skills.md) instead of duplicating the full table.

Most Claude skills with `context: fork` run in the background and return by task notification.
Standalone Codex keeps the same outcome and safety boundary through native agent controls, but its
background behavior and tool availability can differ. See
[Claude Code and Codex](../docs/claude-vs-codex.md).

## Standalone Codex

Use the host's native tools. Claude frontmatter does not enforce a fork or an agent identity.
Run any commands required from Claude's `!command` interpolation explicitly. Agent teams and
dynamic workflows require Claude Code.

### Native agent workflow

Never invoke the Claude-to-Codex bridge from Codex. Never spawn `codex-verifier`
or call `codex-run.ts` from inside Codex.
For a cross-model opinion, use the [shared route](../AGENTS.md#code-review-rules)
and choose by the family that authored the work.

Create each fresh agent with `spawn_agent`, deliver context to a running agent with
`send_message`, and trigger another turn on an idle agent with `followup_task`.
Use `wait_agent` until work finishes or the agent is idle, and use `interrupt_agent`
only when its current turn needs to stop.
Stay within the live concurrency limit and queue dependent work.

Writers share the working tree unless the host explicitly offers isolation. Assign each writer
non-overlapping ownership and serialize implementer, test-writer, and verification writer phases.
Only read-only reviewers may overlap.

### MCP servers

Use MCP servers the user has configured. The plugin does not auto-run unpinned registry MCP packages.

### Documentation lookup

Use Context7 when configured. Otherwise consult official library documentation through native
browsing or inspect the pinned local package, manifests, and lockfiles. Say which source supplied
the API contract and mark claims unverified when the available sources cannot establish them.
