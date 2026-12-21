# Darkroom Engineering — Claude Code Layer

## Voice for text written as the user

For PRs, issues, release notes, Slack, and public text, use plain language,
avoid corporate tone, and omit technical detail the audience does not need.
State the real-world effect before the mechanism. Write it the
way a colleague would: plain verbs, concrete specifics, varied sentence length,
no decorative emojis, headers only when they add navigation. Slack: ask or news
in the first line, one topic per message, owner and deadline for requests. PRs
and issues follow `~/.claude/rules/git.md`. Read it before writing one.
The hook blocks em dashes and listed filler phrases in `gh` bodies. Read `~/.claude/rules/writing.md` for the rest before writing public text.

## Linear and Darkroom Delegation

| Work | Route |
|---|---|
| Linear issue, status, checklist, comments, follow-ups | `linear`, in the background (**MUST** in a repo with a `Linear:` startup line) |

- **Sonnet 5.6:** `linear` runs on Sonnet 5.6.

In a repo with a `Linear:` startup line, the ticket carries the work from
kickoff to close. The main session spawns `linear` at each milestone of a unit
of work: `start` at kickoff, once the ask is clarified and before research,
with the goal, why it matters, the plan and what done means (wait for the ID
and put it in the branch name); `update` when the plan is agreed, the scope
changes, a blocker appears or a decision is made; `pr-opened` and `ci` after
`/land` reports; `review-ready` with a closing comment per
`skills/stories/references/closing-comment.md` (`/build` drafts it for ticket
builds; write it yourself otherwise); `merged` after landing; and `follow-up`
for work you defer (`/stories` spawns it with `tickets` to create approved
tickets). Milestones only: never a comment per step. Pass the event, repo,
branch, issue ID, PR URL and CI result you already have. `/land` and `/build`
run as forks and cannot spawn it; land's "Linear issue" step is their
fallback. The `linear-gate` hook reminds on a commit whose branch names no
issue and blocks a PR that has none.

## Darkroom Autonomy and Credentials

- **Always ask** before working in repositories outside `darkroomengineering` (report findings only, never open an external PR).
- A handoff script that needs a credential reads it from 1Password itself (`op read` into a variable, or `op run`); never ask the user to pass a key as a command-line variable.
