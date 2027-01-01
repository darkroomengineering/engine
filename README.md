# Engine

Engine gives Claude Code, Codex, and Google Antigravity shared engineering
standards, task workflows, safety checks, and proof gates. One installer applies the setup
while preserving personal configuration.

Fresh installs ship generic, stack-agnostic **Core** infrastructure by default. Teams using
Darkroom Engineering's stack defaults and integrations opt into the studio layer with
`--darkroom` (existing pre-split installs keep it automatically on upgrade).

The practical effect is simple: "fix this bug" gets a cause-first debugging workflow, "review my
changes" stays read-only, and "ship it" must prove the real build and tests before anything is
published.

**New here?** Install it (5 minutes), run one read-only task, then learn the
[daily loop](#the-daily-loop). Looking for a specific command or its parameters? Jump straight to
the [all-27 skills reference](./docs/skills.md#all-27-skills-at-a-glance).

## Five-minute first success

### 1. Install the product you plan to use

Install and authenticate the products you use. Engine configures
[Claude Code](https://docs.anthropic.com/en/docs/claude-code/getting-started),
[Codex CLI](https://developers.openai.com/codex/cli/), and
[Google Antigravity](./docs/antigravity.md).

### 2. Install Engine

**Any platform (Node 18+):**

```bash
npx darkroom-settings
```

Every installer flag works: `npx darkroom-settings --light --auto-update=on`. `bunx darkroom-settings` is
equivalent. The npm package is only a downloader; the configuration always installs from this
repository's pinned GitHub origin.

**macOS or Linux, without Node:**

```bash
curl -fsSL https://raw.githubusercontent.com/darkroomengineering/engine/main/setup.sh | bash
```

Flags go after `-s --`. Every `setup.sh` flag works remotely, with no clone or download needed:

```bash
curl -fsSL https://raw.githubusercontent.com/darkroomengineering/engine/main/setup.sh | bash -s -- --light --auto-update=on
```

**Windows PowerShell:**

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/darkroomengineering/engine/main/setup.ps1 | iex"
```

To pass flags remotely on Windows, invoke the downloaded script as a script block:

```powershell
powershell -ExecutionPolicy Bypass -c "& ([scriptblock]::Create((irm https://raw.githubusercontent.com/darkroomengineering/engine/main/setup.ps1))) --light"
```

The default target starts with Claude Code and detects `codex` and `agy` on `PATH`.
Use `--target=antigravity` for Antigravity alone, `--target=both` for Claude Code and Codex,
or `--target=all` for all three. `--light` selects the minimal Claude Code and Codex profiles.
Fresh installs use generic **Core**; pass `--darkroom` to enable the optional Darkroom layer
(or `--no-darkroom` to opt out). Existing pre-split installs preserve `--darkroom` on bare upgrades.
Clone the repository only when you want a source checkout you own:

```bash
git clone https://github.com/darkroomengineering/engine.git
cd engine
bash setup.sh --target=both --dry-run
bash setup.sh --target=both
```

Review all requirements, tiers, system changes, prompts, managed paths, and undo behavior in the
[installation reference](./docs/install.md).

### 3. Restart and inspect

Restart every selected product. In Codex full installs, open `/hooks` and review the installed
hooks once. Claude users can inspect the installed user-scope configuration from any
directory:

```bash
bun ~/.claude/src/scripts/whats-on.ts
```

That report shows what is installed and shaping Claude user scope. It does not identify which skill
handled a previous prompt or fully resolve project overrides.

### 4. Run one harmless task

Open a repository and say:

```text
Explain where this project's configuration is loaded. Read only. Cite the files and lines.
```

The result should name its read-only scope, cite evidence, and leave the working tree unchanged.
[Your first session](./docs/first-session.md) shows the expected output, background behavior,
follow-up, and recovery.

## The daily loop

You do not need to memorize commands. Describe the outcome in plain language and Engine picks
the matching workflow (a "skill"). Type the skill name only when you want to force a specific one:
`/name` in Claude Code and Antigravity, or `$name` in Codex. Antigravity can display installed
plugin skills with the `darkroom:` prefix.

Most days are some path through these steps:

| Step | Say something like | Or pin | What you get back |
|---|---|---|---|
| Understand | "how does checkout work here?" | the `explore` agent | A read-only map with file and line citations |
| Fix | "the login redirect loops on Safari" | `/fix` | The named cause, a reproduction, the smallest fix, and the tests that prove it |
| Build | "add a stats dashboard to the admin page" | `/build` | A plan proportionate to the change, the implementation, and verification |
| Check | "review my changes" | `/dr-review` | Findings on the current diff by severity, with no edits |
| Prove | "is this review-ready?" | `/proof-of-work` | The project's real typecheck, tests, lint, and visual proof for browser and native app UI work |
| Land | "ship it" | `/land` | A pushed branch, a clear PR description, and CI watched until it settles |
| Pause | "done for today" | `/handoff` | Saved state; "continue where we left off" resumes it in a new session |

Claude Code's built-in `/code-review` reviews a diff without Engine's review checklist. `/dr-review`
applies it.

Big tasks split themselves. Work that spans several files, a long chain of tool calls, or
security-sensitive code gets handed to focused agents (explore, implement, test, review, security)
that run in the background and report back. You can keep talking in the main conversation while
they work.

### All 27 shipped skills and parameters

Most skills accept modes, windows, or flags when you want a specific path instead of plain-language
routing:

- **Audits and win hunts:** `/audit [full|codebase|docs|process|performance|tests|state|debt|threat-model|motion|seo|platform]` · `/hunt [compute|tools|10x|cost|ci|tests|evals|backlog|slop]`
- **Reviews and checks:** `/dr-review` (local diff, copy draft, tickets, or inbound PR feedback) · `/proof-of-work` · `/poke-holes <claim>` · `/triage` · `/review-batch`
- **Session and repo ops:** `/cc [sync|update|migrate]` · `/handoff [save|resume]` · `/freeze [set|off|status] [dir]` · `/retro [7d|14d|30d|compare|prs]` · `/codex [exec|review|ask] [task]` · `/harvest [target|transcript]` · `/autoresearch [skill-name]`
- **Darkroom layer (`--darkroom`):** `/component [Name] [--client]` · `/dr-init [project-name]` · `/1password` · `/case-study` · `/fleet [run|status|install]` · `/share-learning [kind] ["text"]` · `/stories`

See the [skill guide](./docs/skills.md#all-27-skills-at-a-glance) for every skill's complete
parameter list, examples, effects, and host support, or the [manual](./MANUAL.md) to pick by goal.

## Set up the projects you work in

Engine brings shared engineering standards to every repository. Each project can add its own
instructions on top.

- **Starting a new starter project (`--darkroom`):** when the Darkroom layer is enabled, say
  "new darkroom project" or run `/dr-init` to scaffold from the `satus` or `novus` starter. The
  native `/init` is a different command that only writes a `CLAUDE.md`.
- **Giving a project its own instructions:** put them in `AGENTS.md` at the project root. Claude
  Code and Codex both read it. Good content is what an agent cannot learn from the code: the
  commands to run, the environments, the traps, and the decisions that look wrong but are
  deliberate.
- **Existing project with a `CLAUDE.md`:** say "migrate to agents.md" or run `/cc migrate`. Claude
  Code ignores `AGENTS.md` while a `CLAUDE.md` exists, so the two drift apart. The session banner
  tells you when a project needs this.
- **Planned work on GitHub:** link the issue and `/handoff` posts progress to it, so agents read the
  issue and update it as they go.

## Habits that change results

Small habits make the biggest difference in how well sessions go:

1. **Say the outcome, not the steps.** "Fix the flaky checkout test" works better than a list of
   commands. Add constraints you care about ("read only", "don't touch the API").
2. **One task per session.** Run `/clear` between unrelated tasks. Long, mixed sessions get slower,
   cost more, and lose track of details.
3. **Save before you stop or risk something.** `/handoff` at the end of a day or a long session;
   commit before a risky refactor or migration (or use the built-in `/rewind`), so you can roll back.
4. **Raise effort only for hard turns.** The default is tuned for everyday work. Use `/effort high`
   or `/effort xhigh` for hard debugging, audits, or migrations, or add `ultrathink` to a single
   message.
5. **Ask for a second opinion when it matters.** "Poke holes in this" (`/poke-holes`) sends independent
   agents to find and disprove problems. Asking "what could go wrong?" before you commit to a plan
   gets a risk review.
6. **Read the statusline.** It shows context size and usage limits. Around 150K tokens, compact
   if context is crowded. Check model-specific costs and remaining usage as the session grows.
7. **When something feels off, look before you guess.** `whats-on.ts` shows what is installed and
   active; [troubleshooting](./docs/troubleshooting.md) covers hook warnings and install health.

## Share and clean up background commands

On macOS and Linux, start a temporary server from the project worktree. In an installed Claude setup:

```sh
lease_script="$HOME/.claude/src/scripts/process-lease.ts"
bun --no-env-file "$lease_script" start session-a -- bun run dev
```

The JSON result gives you a lease ID and a private log path. Pass the ID to `claim LEASE_ID session-b`,
`release LEASE_ID session-a`, or `status LEASE_ID` to use the same server from another worktree.
Give each consumer a distinct owner label and claim the lease before using the server. Repeat
`claim` to renew a claim. Claims last 15 minutes by default. `keep` holds a server for manual use
until `unkeep`. Steering messages leave claims alone. `list` shows commands across worktrees
that use the same local user account.

The pilot reports a command as eligible 60 seconds after its final claim ends. Run `stop LEASE_ID`
to stop an eligible command, or pass `--apply` at launch to stop it automatically when eligible.
The supervisor sends `SIGTERM` only to its own process group. Use foreground commands that stay in
that group and handle `SIGTERM`. This pilot covers commands you start through the launcher. Native
interactive shells and existing processes are outside its scope.

Codex installations include the script in the plugin's `src/scripts/`. In the Engine checkout,
use `bun run process-lease` with the same arguments.

## Make it better for everyone

Engine improves when people feed back what they learn. There are three levels, from quickest
to most involved:

1. **Share a lesson (`--darkroom`):** when the Darkroom layer and a team-knowledge repository are
   configured, say "share this" or run `/share-learning` to capture a team gotcha, convention, or
   decision so every machine sees it right before the command or file edit it applies to.
2. **Keep a workflow that worked.** When a session found a good way to do something repeatable,
   say "turn this session into a skill" or run `/harvest`. It proposes a skill, rule, or team note
   built from what actually happened.
3. **Look back weekly.** `/retro` reports what you shipped, how sessions went, and quality trends,
   and shows which guardrails fired and whether they helped.

To change Engine itself, clone it and read the [maintainer docs](./docs/README.md#maintain-engine).
The short version:

- Settings live in `config/` as fragments that the installer merges into
  `~/.claude/settings.json`. Edit the fragments, never the installed file.
- A new or reworded skill ships with an eval case in `evals/`; see
  [skill authoring](./docs/skill-authoring.md).
- Run `bun test`, `bun run typecheck`, and `bun run lint` before pushing.
- If you only want to suggest something, open an issue with the behavior you saw and what you
  expected.

## Keep it current

- **Update** by saying "update Engine" or running `/cc update` in a session. The alias
  "update cc-settings" also works. You can also rerun the install command. Restart the
  product afterwards.
- **Auto-update (macOS):** add `--auto-update=on` to the install command for a daily check at
  10:00 local time. `--auto-update=off` removes it.
- **Check health:** `npx darkroom-settings --status` reports installed versus packaged state.
- **Undo:** `bun src/setup.ts --rollback` from a checkout restores the newest backup. The
  [installation reference](./docs/install.md) covers uninstall.

## What Engine adds on top of a vanilla install

A fresh Claude Code, Codex, or Antigravity install is a capable general assistant with no shared
workflow memory. Engine installs reusable standards, workflows, and checks that make "done" mean
the same thing on every machine. The same request behaves differently once it is installed:

| You say | Vanilla Claude Code or Codex | With Engine |
|---|---|---|
| "Fix this bug" | Edits the first plausible cause and reports done | Reproduces first, names the cause before the fix, keeps the change inside the bug's scope, runs the real tests afterwards |
| "Review my changes" | May start editing while it reviews | Stays read-only, checks the diff against Engine's review checklist, reports by severity |
| "Ship it" | Pushes whatever is in the tree | Runs the repository's own type check, build, tests, and lint, opens a clear PR, watches CI |
| "Build a header component" | Writes a component its way | Follows the repository's conventions, accessibility, and performance rules (plus Darkroom starter conventions with `--darkroom`) |
| `git push --force origin main` | Runs it | A permission rule denies it; a hook blocks `rm -rf` and other destructive commands before they execute |
| Risky migration or deploy command (`--darkroom`) | Runs it | A team-knowledge hook surfaces matching team notes before the command executes |
| Working in a large repo | Reads files one at a time | Delegates to focused agents for exploration, implementation, testing, review, and security, on cheaper models |
| Something worth remembering for the team (`--darkroom`) | Lost when the session ends | `/share-learning` posts it to the shared knowledge repo, and later sessions on every machine are reminded of it when it applies |

### The pieces

- **Standards.** [AGENTS.md](./AGENTS.md) holds the coding standards and guardrails every tool
  reads; Claude Code gets its copy as [CLAUDE-FULL.md](./CLAUDE-FULL.md), installed as `~/.claude/CLAUDE.md`. Eighteen topic rules (code shape, TypeScript,
  React, performance, accessibility, security, git, motion, style, plus two `--darkroom` rules) load only for the files they
  cover, and nine stack profiles (Next.js, React Router, React Native, Tauri,
  native apps, [Swift](./profiles/swift.md), [Android](./profiles/android.md), durable agents, plus WebGL with `--darkroom`)
  add the specifics of each stack.
- **27 skills (20 Core + 7 `--darkroom`).** Named workflows selected from ordinary language or pinned with `/name` in Claude
  and `$name` in Codex: fix, build, review, land, audit, poke-holes, handoff, and the
  rest. The [skill guide](./docs/skills.md) lists what each one changes, which layer owns it, and when it asks.
- **11 role agents (10 Core + 1 `--darkroom`).** Planner, explorer, implementer, tester, reviewer, security reviewer,
  deslopper, orchestrator, browser, a cross-model verifier, and the optional `--darkroom` Linear agent. Each role handles a
  distinct part of larger tasks and runs on the model tier its job needs.
- **32 hooks on 18 lifecycle events.** Small programs that run around tool calls, compaction, and
  session start or end. They block destructive commands and git hook skips, remind about docs
  before an install, nudge when unreviewed agent output piles up, and inject
  context the model would otherwise never see (Linear and team-knowledge hooks activate with `--darkroom`). Claude gets the full set; Codex gets the compatible
  plugin subset and asks you to review it once through `/hooks`.
- **Core vs. Darkroom layer.** Fresh installs across Claude Code, Codex, and Antigravity ship Core
  only. Passing `--darkroom` adds Darkroom's stack guidance (`darkroom/AGENTS.md`,
  `darkroom/CLAUDE.md`), output style (`output-styles/darkroom.md`), stealth attribution, Figma MCP,
  the `linear` agent, studio skills (`1password`, `case-study`, `component`, `dr-init`, `fleet`,
  `share-learning`, `stories`), `rules/{releases,writing}.md`, `profiles/webgl.md`, and
  Linear/team-knowledge hooks. Passing `--no-darkroom` opts out; bare upgrades of pre-split installs
  preserve `--darkroom` automatically. See [installation](./docs/install.md#core-vs-darkroom-layer).
- **Model routing.** Effort pinned to medium, read-only subagents on Sonnet, planning, decisions and
  code-editing agents on the session model, bulk or mechanical work and one cross-model review per PR or direct push routed to Codex when
  the bridge is installed. The statusline shows the usage limits that drive that routing.
- **Connected tools.** In Claude Core, two MCP servers: Context7 for current library docs and a TypeScript
  code map for call graphs and blast radius; `--darkroom` adds Figma. The `tester` agent starts Chrome DevTools
  for screenshots and Lighthouse while it runs. Codex gets the Figma server only when `--darkroom` is enabled and reports a
  missing capability instead of faking the rest.
- **Verbatim compaction.** With a TypeSafe key, long sessions can compact near 150K tokens
  by removing stale tool output that Jev scores as no longer needed, while every user and
  assistant message stays word for word. Without a key, native summary compaction applies. See
  [verbatim compaction with Jev](./docs/hooks-reference.md#verbatim-compaction-with-jev).
- **Team knowledge (`--darkroom`).** A shared repository of decisions, conventions, and gotchas that
  opted-in machines read. Notes are posted with `/share-learning` and surface automatically before
  the command or file edit they apply to.
- **Ownership and rollback.** The installer records what it owns, keeps a backup per product,
  fingerprints its hooks, and can preview, roll back, or uninstall without touching your own
  configuration. Read [SECURITY.md](./SECURITY.md) if a session ever warns about hook trust.

### What it leaves alone

Your login and subscription, your permission mode, your personal memory, and any setting the
installer does not own. Put your own global instructions in `~/.claude/personal.md`: the
installed `CLAUDE.md` imports it, and setup never replaces it (Claude Code only). It does not
grant GitHub, Figma, or browser access, and it does not make the two products identical: see [Claude Code and Codex](./docs/claude-vs-codex.md) for what each
host can and cannot do.

## Choose where to read next

| Goal | Start here |
|---|---|
| Browse all 27 skills, parameters, and examples | [Skill guide](./docs/skills.md#all-27-skills-at-a-glance) |
| Find the workflow for a specific outcome | [Manual](./MANUAL.md) |
| Prove the setup with a harmless first task | [Your first session](./docs/first-session.md) |
| Install safely and understand every side effect | [Installation](./docs/install.md) |
| Compare Claude Code and Codex behavior | [Host parity](./docs/claude-vs-codex.md) |
| Install and use Google Antigravity | [Antigravity support](./docs/antigravity.md) |
| Diagnose an installed setup | [Troubleshooting](./docs/troubleshooting.md) |
| Understand the whole system | [System overview](./docs/system-overview.md) |
| Understand why advice becomes an enforced gate | [The flow](./docs/the-flow.md) |
| Browse every user, concept, maintainer, and history document | [Documentation index](./docs/README.md) |

## Why the team maintains it

Written standards, workflows, and proof gates reduce per-machine drift. They also make the codebase
more legible to humans: the conventions an agent needs are the same debt the team owes its
engineers.

[darkroom.engineering](https://darkroom.engineering) | MIT

[A sidequest by Darkroom Engineering Incubator](https://darkroom.engineering/incubator)
