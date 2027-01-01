# Skill guide

> **Audience:** anyone using Engine in Claude Code, standalone Codex, or Google Antigravity
> **Purpose:** find every shipped skill, its parameters, what it does, what it can change, and how each host runs it
> **Status:** canonical human skill inventory

Describe the outcome in plain language and let the host pick the workflow, or pin a skill with
parameters directly:

| Host | Direct invocation | Example with parameters |
|---|---|---|
| Claude Code | `/<skill> [arguments]` | `/audit performance`, `/hunt 10x`, `/retro prs` |
| Google Antigravity | `/<skill> [arguments]` or `/darkroom:<skill> [arguments]` | `/darkroom:hunt 10x`, `/darkroom:audit state` |
| Standalone Codex | `$<skill> [arguments]` | `$audit codebase`, `$codex review --base main` |

Fresh installs ship **20 Core skills** by default. Passing `--darkroom` adds **7 Darkroom-layer
skills** (marked `--darkroom` below and preserved automatically on bare upgrades of pre-split
installs). The active-name registry is `ACTIVE_SKILLS` in
[`src/lib/managed-skills.ts`](../src/lib/managed-skills.ts). Skills provided by an MCP server show
in Claude Code's `/` menu as `server:skill` and are outside this library.

## All 27 skills at a glance

Click a skill name to jump to its full usage, parameter table, examples, and host notes, or open
its `SKILL.md` for the executable procedure.

| Skill | Layer | Usage and parameters | What it does |
|---|---|---|---|
| [`1password`](#1password) | `--darkroom` | `/1password [task]` · helper flags `--vault`, `--to`, `--from`, `--env-op`, `--environment`, `--apply` | Loads secrets from 1Password via `.env.op`, `op inject`, and `op run` without printing values, and syncs envs one-way to Vercel. |
| [`audit`](#audit) | Core | `/audit [full\|codebase\|docs\|process\|performance\|tests\|state\|debt\|threat-model\|motion\|seo\|platform]` | Audits a repository across 12 modes and writes a graded report to `<repo>/docs/audits/`. |
| [`autoresearch`](#autoresearch) | Core | `/autoresearch [skill-name]` | Runs a mutate/score/keep loop on one `SKILL.md` prompt on a dedicated branch, keeping only measured gains. |
| [`build`](#build) | Core | `/build <feature or ticket>` | Runs a GO/NO-GO check, plans proportionately, implements, tests, and reviews a feature end-to-end. |
| [`case-study`](#case-study) | `--darkroom` | `/case-study <project or target>` · rig vars `COOKIES`, `TIMERS=1`, `BLOCK`, `FAKE_OK`, `CDP_URL` | Captures 16:9 clips, scene decompositions, Blender turntables, stems, assets, and an exploration board for a shipped web project or game. |
| [`cc`](#cc) | Core | `/cc [sync\|update\|migrate]` | Updates a local Engine install (`update`), migrates a project's `CLAUDE.md` to `AGENTS.md` (`migrate`), or syncs Engine with host upstreams (`sync`). |
| [`codex`](#codex) | Core | `/codex [exec\|review\|ask] [task]` · `--staged`, `--base <ref>`, `--commit <sha>`, `--model <id>`, `--expected <min>` | Claude-to-Codex bridge for bulk mechanical execution (`exec`), cross-model diff review (`review`), or read-only second opinions (`ask`). |
| [`component`](#component) | `--darkroom` | `/component [ComponentName] [--client]` | Scaffolds a stack-aware React component and CSS module for `satus` (Next.js) or `novus` (React Router). |
| [`context-doc`](#context-doc) | Core | `/context-doc [domain or topic]` | Interviews you to align domain terms and writes `CONTEXT.md` plus ADRs under `<repo>/docs/adr/`. |
| [`dr-init`](#dr-init) | `--darkroom` | `/dr-init [project-name]` | Scaffolds a new project directory from the `satus` (Next.js) or `novus` (React Router) starter. |
| [`dr-review`](#dr-review) | Core | `/dr-review [diff\|copy\|tickets\|PR feedback]` | Reviews local diffs, copy drafts, or tickets against Engine standards, or addresses and resolves inbound PR review threads. |
| [`fix`](#fix) | Core | `/fix <bug, error, merge conflict, or red PR>` | Reproduces a defect, names its cause, lands the smallest in-scope fix, and verifies it. |
| [`fleet`](#fleet) | `--darkroom` | `/fleet [run\|status\|install]` · `--scope <security-max\|security-min>`, `--here`, `--base`, `--budget`, `--slots`, `--check`, `--suite` | Dispatches well-scoped multi-file work to the fleet worker pipeline on a branch, or inspects and manages GPU boxes. |
| [`freeze`](#freeze) | Core | `/freeze [set\|off\|status] [dir]` | Blocks `Edit` and `Write` outside one directory for the current Claude Code session. |
| [`handoff`](#handoff) | Core | `/handoff [save\|resume]` · runner `--summary "<text>"` | Saves session decisions, modified files, gate state, and next steps (`save`), or restores them in a new session (`resume`). |
| [`harvest`](#harvest) | Core | `/harvest [what to harvest \| transcript file \| meeting MCP ID]` | Evaluates repeatable session or transcript behavior and promotes it into the smallest durable artifact (tool, hook, test, blueprint, rule, or skill). |
| [`hunt`](#hunt) | Core | `/hunt [compute\|tools\|10x\|cost\|ci\|tests\|evals\|backlog\|slop]` | Runs measured win-hunting campaigns from agent history or live benchmarks and ships ranked PRs (or approval-gated reports). |
| [`land`](#land) | Core | `/land [PR or release intent]` | Runs typecheck, build, full tests, lint, web checks, and independent review, then commits, pushes, opens a PR, and watches CI. |
| [`orchestrate`](#orchestrate) | Core | `/orchestrate <multi-workstream task>` | Coordinates 3+ independent workstreams or multi-role pipelines via native subagents or `swarm-run.ts` with independent verification. |
| [`poke-holes`](#poke-holes) | Core | `/poke-holes <claim, plan, diff, or fix>` | Runs competing Finder, Adversary, and Referee agents to confirm or disprove edge cases and defects. |
| [`proof-of-work`](#proof-of-work) | Core | `/proof-of-work [scope or target]` · runner `--failure-packet`, `--state`, `--max-attempts`, `--json`, `--ledger` | Runs the repository's real typecheck, tests, lint, browser QA, and native app checks with raw observed output. |
| [`research-sources`](#research-sources) | Core | `/research-sources <query, URL, handle, or channel>` · `rsrc` channels `x`, `reddit`, `rednote`, `hn`, `youtube`, `appstore`, `linkedin`, `check` | Searches or reads X, Reddit, RedNote (on request), Hacker News, YouTube transcripts, public LinkedIn posts, and App Store reviews via `rsrc`. |
| [`retro`](#retro) | Core | `/retro [24h\|7d\|14d\|30d \| compare [window] \| prs [owner/name] [N\|range] [buckets=a,b] [path=/abs]]` | Reports measured commit, LOC, session, and ledger metrics, or classifies merged PR corrective effort by stack bucket (`prs`). |
| [`review-batch`](#review-batch) | Core | `/review-batch [filter]` | Builds re-entry cards and abridged behavioral diffs across several completed agent tasks for one-sitting review. |
| [`share-learning`](#share-learning) | `--darkroom` | `/share-learning [decision\|convention\|gotcha\|incident\|pattern] ["<text>"]` | Deduplicates and proposes one team note to `darkroomengineering/team-knowledge` via PR after confirmation. |
| [`stories`](#stories) | `--darkroom` | `/stories <scope doc or stage>` | Turns a client scope into approved user stories, then generates implementation review, tickets, kickoff, QA checklist, and closing comments. |
| [`triage`](#triage) | Core | `/triage [repo path or focus]` | Runs a strictly read-only first pass on an unfamiliar or client repository and returns up to 15 ranked issues. |

## How selection works

```mermaid
sequenceDiagram
    participant U as User
    participant H as Host
    participant S as Skill
    participant A as Agents and tools
    U->>H: Describe the outcome or pin /skill [args]
    H->>S: Match or load the skill
    S->>U: Surface prerequisites or approvals when needed
    S->>A: Run inline or in background
    A-->>S: Return evidence and artifacts
    S-->>U: Result, files changed, verification, next action
```

Claude skills marked **background** run in a forked context and return through a task notification
so you can keep using the main conversation. Codex and Antigravity keep the same task contract
using their native agent surfaces. Skills marked **inline** stay in the current conversation.

## What effects and approvals mean

| Effect | Normal behavior |
|---|---|
| Read-only | Inspects state and returns evidence. Does not modify repository or external state. |
| Repository write | Edits only the requested repository scope. Reversible in-scope edits proceed. |
| Local state write | Writes handoffs, install state, or a session guard outside project code. |
| External write | Changes GitHub, a shared repository, a remote branch, Vercel, or GPU infrastructure. The user owns the decision. |

A skill surfaces missing prerequisites before starting. It also stops for a material scope change,
an irreversible action, publication, an external repository outside your own orgs, or an unresolved
product choice.

## Build and change

During implementation, `build` checks the repo's sync targets. During PR review, `land` checks them
again. Update each applicable target in the PR and explain any exceptions in the PR body.
[Sync targets reference](./settings-reference.md#sync-targets)

When a repository defines declarative workflow blueprints under `.engine/blueprints/` or
`engine.blueprints.{json,yaml,yml}`, `build`, `land`, `fleet`, and `orchestrate` discover and
enforce their stage preconditions, required checks, retry caps, and non-bypassable human approval
gates. [Workflow blueprints](./blueprints.md)

### `build`

- **Source:** [`skills/build/SKILL.md`](../skills/build/SKILL.md) · **Layer:** Core · **Run style:** Background
- **What it does:** Runs a GO/NO-GO feasibility check, checks optional issue-tracker mapping, plans proportionately against design red flags, implements, tests, and reviews a feature, page, or integration end-to-end.
- **Usage and parameters:** `/build <feature description, constraints, or ticket ID>` (free-text scope; no flags).
  - Example: `/build add CSV export to the invoices table using the existing streaming helper`
- **What to say:** "build a feature", "implement feature", "add feature", "build integration".
- **Effects and approvals:** Repository write. Stops when a product decision or approval changes the outcome.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Codex uses native research when Context7 is absent.

### `fix`

- **Source:** [`skills/fix/SKILL.md`](../skills/fix/SKILL.md) · **Layer:** Core · **Run style:** Background
- **What it does:** Investigates cause-first, reproduces the failure with a regression test, lands the smallest in-scope fix without refactoring adjacent code, and verifies it. Includes dedicated paths for merge conflicts and failing PR CI.
- **Usage and parameters:** `/fix <defect, failing test, error output, merge conflict, or PR URL>` (free-text scope; no flags).
  - Example: `/fix the login redirect loops on Safari when session cookies expire`
  - Example: `/fix CI on PR #612`
- **What to say:** "fix", "broken", "not working", "merge conflict", "fix CI".
- **Effects and approvals:** Repository write. Keeps scope inside the bug's blast radius; stops if a failing assertion implies an unapproved contract change.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity.

### `component`

- **Source:** [`skills/component/SKILL.md`](../skills/component/SKILL.md) · **Layer:** `--darkroom` · **Run style:** Inline
- **What it does:** Detects whether the repository uses `satus` (Next.js) or `novus` (React Router) and creates a stack-aware React component with its CSS module and matching wrapper imports.
- **Usage and parameters:** `/component [ComponentName] [--client]`
  - `ComponentName`: PascalCase component name (for example `Button`, `Header`, `Card`).
  - `--client`: Next.js only; forces a `'use client'` component when hooks, event handlers, or browser APIs are needed.
  - Example: `/component PricingCard --client`
- **What to say:** "create component", "new component", "add component", or "create a Button component".
- **Effects and approvals:** Repository write. Asks only when the stack or destination path cannot be inferred safely.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Requires `--darkroom`.

### `dr-init`

- **Source:** [`skills/dr-init/SKILL.md`](../skills/dr-init/SKILL.md) · **Layer:** `--darkroom` · **Run style:** Inline
- **What it does:** Scaffolds a new Darkroom project from `darkroomengineering/satus` (Next.js 16 App Router) or `darkroomengineering/novus` (React Router 7 + Vite) and sets up post-install verification. Separate from native `/init`, which writes `CLAUDE.md`.
- **Usage and parameters:** `/dr-init [project-name]`
  - `project-name`: target directory name passed to `degit`. You can also name `satus` or `novus` in the prompt; otherwise the skill asks you to pick.
  - Example: `/dr-init acme-web using satus`
- **What to say:** "new darkroom project", "satus", "novus", "scaffold from starter".
- **Effects and approvals:** Creates a new directory and downloads a starter. Confirms the starter when unspecified.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Needs network access, Git, and `--darkroom`.

### `case-study`

- **Source:** [`skills/case-study/SKILL.md`](../skills/case-study/SKILL.md) · **Layer:** `--darkroom` · **Run style:** Inline (delegates Blender to a background agent)
- **What it does:** Turns a shipped web project (WebGL, R3F, Theatre.js, scroll site, DOM, or browser game) into case-study masters: 16:9 clips per chapter and transition, layer-by-layer decompositions, Blender turntables, color and typography sheets, audio and image assets, faux UI pieces (via Stageshow), fake-data leak checks, and a shareable exploration board.
- **Usage and parameters:** `/case-study <project path, URL, or requested deliverables>`
  - Capture-rig environment variables (used by the bundled browser scripts): `COOKIES="k=v"`, `TIMERS=1` (freeze JS timers for games/app flows), `BLOCK="<regex>"`, `FAKE_OK="<path>"`, `CDP_URL="http://127.0.0.1:<port>"`.
  - Blender helper flags: `--glb <file>`, `--name <set>`, `--job probe|stills|turntable`, `--tex "<mesh>=<color.png>[:<alpha.png>]"`.
  - Example: `/case-study record the live site and export 3D turntables`
- **What to say:** "case study", "showcase", "making-of", "breakdown", "record the site", "turntable", "export assets".
- **Effects and approvals:** Writes masters outside the repo in `<project>-case-study-assets/` so the project checkout stays clean. Publishes the board as a private artifact.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Needs `ffmpeg`, Chrome, Blender, `puppeteer-core`, and `--darkroom`.

### `land`

- **Source:** [`skills/land/SKILL.md`](../skills/land/SKILL.md) · **Layer:** Core · **Run style:** Background
- **What it does:** Runs typecheck, build, one configured full test suite, lint, web quality checks, and an independent cross-model review; creates bisectable commits on a non-default branch; pushes and opens a PR with optional Linear linking; watches required CI checks until green; and merges when authorized.
- **Usage and parameters:** `/land [optional PR scope, base branch, or merge instruction]` (no required flags; refuses to push directly to `main` or `master`).
  - Example: `/land create the PR and watch CI`
  - Example: `/land fix CI and merge when green`
- **What to say:** "land it", "ship it", "create PR", "babysit CI", "fix CI and merge".
- **Effects and approvals:** Repository and external write. A failing selected suite stops the pipeline; publication and external-repository policy remain explicit boundaries.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Needs Git and authenticated `gh` access; standalone Codex uses native reviewers.

### `1password`

- **Source:** [`skills/1password/SKILL.md`](../skills/1password/SKILL.md) · **Layer:** `--darkroom` · **Run style:** Inline
- **What it does:** Loads secrets from 1Password into processes without exposing values to the agent, using committed `.env.op` references, `op inject`, `op run`, Darkroom vault naming conventions, and a one-way 1Password-to-Vercel env sync.
- **Usage and parameters:** `/1password <task>`
  - Migration helper (`migrate-envs.ts`, dry-run by default): `--vault <Client> --to <item> --from "<src>" [--env-op .env.op] [--apply]`
  - Vercel sync helper (`vercel-sync.ts`, dry-run by default): `--env-file .env.op --environment <production|preview|development> [--apply]`
  - Example: `/1password sync .env.op to Vercel production`
- **What to say:** "API key", "set up the env vars", "where does this token go", "1Password", "op read", "sync envs to Vercel".
- **Effects and approvals:** Local file writes (`.env`, `.gitignore`). Vercel sync is an external write and runs only after a dry run listing key names, with `--apply`. Safety Net blocks commands that print secret values.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Requires `--darkroom`, the 1Password app, and the `op` CLI ([install](./install.md)).

## Understand, plan, and decide

### `context-doc`

- **Source:** [`skills/context-doc/SKILL.md`](../skills/context-doc/SKILL.md) · **Layer:** Core · **Run style:** Inline
- **What it does:** Interviews you to resolve overloaded or inconsistent terminology, then writes a domain glossary (`CONTEXT.md`) and architecture decision records (`<repo>/docs/adr/`).
- **Usage and parameters:** `/context-doc [optional topic or module to interview around]` (interactive; no flags).
  - Example: `/context-doc billing terms and subscription states`
- **What to say:** "domain language", "glossary", "ADR", "build our glossary", "record an ADR".
- **Effects and approvals:** Repository write after you confirm the terminology and decisions.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity.

### `research-sources`

- **Source:** [`skills/research-sources/SKILL.md`](../skills/research-sources/SKILL.md) · **Layer:** Core · **Run style:** Inline
- **What it does:** Reads or searches X posts and threads, Reddit threads and top posts, RedNote (only on request), Hacker News stories and comments, YouTube video details and transcripts, public LinkedIn posts, and App Store reviews using the `rsrc` CLI, citing only returned URLs. Adapted from [research-sources](https://github.com/SamuelZ12/research-sources) (MIT, Samuel Zhang).
- **Usage and parameters:** `/research-sources <question, URL, handle, or channel request>`
  - Underlying `rsrc` channels and common actions: `x` (`search|read|thread|replies|timeline`), `reddit` (`search|top|read`), `rednote` (`search|read`, on request only), `hn` (`search|read`), `youtube` (`search|read`), `appstore` (`search|read`), `linkedin` (`read`), `check`.
  - Common `rsrc` flags: `--since YYYY-MM-DD`, `--until YYYY-MM-DD`, `--sort <mode>`, `--limit <N>`, `--comments <N>`, `--words <N>`, `--country <CC>`, `--fields <k,...>`, `--brief`.
  - Example: `/research-sources get the YouTube transcript for https://youtu.be/...`
  - Example: `/research-sources what are people saying on HN about Bun 1.5 since 2026-11-01`
- **What to say:** "what are people saying on X", "Reddit thread", "HN comments", "YouTube transcript", "App Store reviews".
- **Effects and approvals:** Read-only. Signed-in X, Reddit, and RedNote routes use your own accounts; stops on rate limits or blocks and leaves cookies, Chrome connections, and Ego Lite sign-in to you.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Needs `rsrc` installed via `uv` ([install](./install.md)).

### `stories`

- **Source:** [`skills/stories/SKILL.md`](../skills/stories/SKILL.md) · **Layer:** `--darkroom` · **Run style:** Inline
- **What it does:** Converts a client build scope through a 7-step pipeline: `scope-tickets.md`, `user-stories.md`, `implementation-review.md`, tracker tickets (`tickets.md` checked with `/dr-review`), `kickoff.md`, `qa-checklist.md`, and closing comments.
- **Usage and parameters:** `/stories <scope doc path, brief, or pipeline step>` (no flags; runs steps 1–2 first, then steps 3–7 after approval).
  - Example: `/stories break docs/client-scope.md into user stories`
  - Example: `/stories generate tickets and kickoff from approved user-stories.md`
- **What to say:** "user stories", "write the tickets", "break this scope into tickets".
- **Effects and approvals:** Writes planning files, then stops for client approval. Creates tracker tickets only in a later run (Linear via the `linear` agent, or GitHub via `gh issue create`).
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Requires `--darkroom`.

## Review, proof, and diagnosis

The closest review and audit skills answer different questions:

| Question | Use |
|---|---|
| Did this diff violate a standard or introduce a bug? | [`dr-review`](#dr-review) |
| Do the real machine, browser, or native app gates pass? | [`proof-of-work`](#proof-of-work) |
| Can independent agents disprove this claim? | [`poke-holes`](#poke-holes) |
| What is visibly risky in an unfamiliar repository? | [`triage`](#triage) |
| What is wrong across an entire repository or user journey? | [`audit`](#audit) |
| Find measured compute, tool, cost, CI, test, or 10x perf wins and open ranked PRs | [`hunt`](#hunt) |

### `dr-review`

- **Source:** [`skills/dr-review/SKILL.md`](../skills/dr-review/SKILL.md) · **Layer:** Core · **Run style:** Background
- **What it does:** Reviews local diffs, copy drafts, or tickets against Engine's correctness, security, accessibility, motion, implicit-state, and performance rules, or triages and fixes inbound PR review threads. Claude's built-in `/code-review` skips Engine's checklist (it follows a repo's root `REVIEW.md` on the default branch when present).
- **Usage and parameters:** `/dr-review [scope or variant]`
  - Default (no args): reviews current unstaged and staged git diff.
  - Copy variant: `"review this copy"` (feedback only) or `"edit this copy"` (minimal replacement + reason, no file write unless the calling session applies it).
  - Ticket variant: `"review these tickets"` (accepts local files or GitHub issue numbers).
  - Inbound PR feedback variant: `"address PR feedback"` (fixes valid threads, pushes, replies, and resolves; stops on `needs-decision`) or `"just summarize PR feedback"` (digest only).
  - Example: `/dr-review`
  - Example: `/dr-review address PR feedback`
  - Example: `/dr-review review this copy against docs/brief.md`
- **What to say:** "review my changes", "check this diff", "review this copy", "edit this copy", "address PR feedback", "review these tickets".
- **Effects and approvals:** Diff, copy, and ticket reviews are read-only. Inbound PR feedback commits, pushes, replies, and resolves valid/invalid threads on your own org's PRs without re-asking; external repos stay report-only.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity.

#### Check a draft

Give [dr-review](../skills/dr-review/SKILL.md#review-or-edit-copy) the draft and its source notes. “Review this copy” returns feedback without edits. “Edit this copy” returns a replacement and a reason. To change a file, name it and ask the calling session to apply the edit. Neither request publishes anything.

For an offline check, use the same four synthetic drafts in both modes. Compare local output with the [review rubric](../evals/dr-review-copy-review/graders/criteria.md) and [edit rubric](../evals/dr-review-copy-edit/graders/criteria.md). No provider, installation or network access is needed to read or score the examples by hand.

| Example in the [review](../evals/dr-review-copy-review/prompt.md) and [edit](../evals/dr-review-copy-edit/prompt.md) prompts | What to check |
|---|---|
| 1. Website | Keep approved wording, regional Spanish and the control label. |
| 2. Retainer update | Keep the observed count. Ask for evidence before claiming a speed improvement. |
| 3. Permission dialog | Preserve the scope, duration and exact button label. |
| 4. Meeting recap or reply | Keep the quotation, tentative date and approval condition. Leave an unassigned task open. |

Compare the source before and after review. Any change fails the review. For edits, check the changed lines against the notes and confirm the rest stayed intact. To run both cases with a model in an authorized Engine checkout, use `claude plugin eval . --case 'dr-review-copy-*' --runs 1 -j 1 --ablation none --trust-plugin --no-scaffold --no-publish`. This uses the signed-in account.

### `proof-of-work`

- **Source:** [`skills/proof-of-work/SKILL.md`](../skills/proof-of-work/SKILL.md) · **Layer:** Core · **Run style:** Inline
- **What it does:** Runs the repository's actual typecheck, test, lint, browser QA, and native app checks, reporting raw observed results without fabricating gates. Uses configured browser tools (or the [Browsee guide](../skills/proof-of-work/references/browsee.md) on macOS) and the [native app guide](../skills/proof-of-work/references/native.md) for iOS, Android, and macOS.
- **Usage and parameters:** `/proof-of-work [optional scope, localhost URL, or native app target]`
  - Underlying `proof.ts` runner flags: `--failure-packet --state <path>` (bounded redacted retry packets), `--max-attempts <N>` (default `2`), `--json`, `--ledger` (record run-ledger receipt).
  - Example: `/proof-of-work smoke-test http://localhost:3000`
- **What to say:** "proof of work", "is this review-ready", "prove it is green", "QA this in the browser", "smoke-test localhost".
- **Effects and approvals:** Runs repo commands and configured browser/native tools under their existing approvals. Uses a virtual display for macOS app captures when you are using the Mac.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity.

For browser defects, [`fix`](#fix) links captures to the reproduction steps and uses video for timing or motion. [`triage`](#triage) can explore primary journeys on an already running target and reports coverage. The [`verify-app` template](../skills/proof-of-work/references/verify-app-template.md) shows how to verify dialog focus, motion and theme preferences, and layout shift. For a protected Vercel preview, run `agent-browser skills list` to find the installed guide for authorized preview access.

### `poke-holes`

- **Source:** [`skills/poke-holes/SKILL.md`](../skills/poke-holes/SKILL.md) · **Layer:** Core · **Run style:** Background
- **What it does:** Runs three competing agents sequentially (Finder, Adversary, Referee) to surface defects, try to disprove each one with real evidence, and issue a `PASS`, `FAIL`, or `NEEDS REVIEW` verdict. Supports a two-agent lightweight mode for smaller scopes.
- **Usage and parameters:** `/poke-holes <claim, plan, diff, or fix to verify>` (free-text target; no flags).
  - Example: `/poke-holes our webhook idempotency fix in src/lib/webhooks.ts`
- **What to say:** "double check", "are you sure", "poke holes", or a critical fix before production.
- **Effects and approvals:** Read-only.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Each host spawns separate native agents; standalone Codex never calls the Codex bridge.

### `triage`

- **Source:** [`skills/triage/SKILL.md`](../skills/triage/SKILL.md) · **Layer:** Core · **Run style:** Background
- **What it does:** Performs a fast, read-only first pass on an unfamiliar or client repository and returns up to 15 ranked, evidence-backed issues separating safe fixes from client decisions.
- **Usage and parameters:** `/triage [optional focus area or running URL]` (no flags).
  - Example: `/triage focus on auth and database queries`
- **What to say:** "triage this repo", "point out glaring issues", "first pass on this client repo".
- **Effects and approvals:** Strictly read-only on external repositories (never runs checkout, pull, fetch, commit, push, or PR creation).
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Use [`audit`](#audit) when full depth is warranted.

### `audit`

- **Source:** [`skills/audit/SKILL.md`](../skills/audit/SKILL.md) · **Layer:** Core · **Run style:** Inline coordinator
- **What it does:** Reads a repository surface in full (never samples), grades findings with stable IDs and a disproof pass, and writes the report to `<repo>/docs/audits/<mode>-audit-YYYY-MM-DD.md`.
- **Usage and parameters:** `/audit [mode]`
  - `full`: runs every applicable mode in parallel and merges one ranked report (also triggered when naming 2+ areas).
  - `codebase`: structure and correctness lenses across the codebase.
  - `docs`: checks documentation against implementation and reading order.
  - `process`: walks documented journeys and maps state machines and dead ends.
  - `performance`: measured findings only, tied to budgets or leverage.
  - `tests`: identifies high-cost tests that do not guard behavior.
  - `state`: maps implicit state machines spread across flags and proves reachable impossible states.
  - `debt`: collects `SHORTCUT:` markers into a ledger, missing upgrade triggers first.
  - `threat-model`: maps trust boundaries, attacker capabilities, abuse paths, and mitigations.
  - `motion`: reviews animation leverage, interruption, performance, and accessibility.
  - `seo`: reviews search and answer-engine discoverability.
  - `platform`: checks native iOS, macOS, Windows, or Android apps against platform design guidelines and character budgets.
  - Example: `/audit state`
  - Example: `/audit performance`
  - Example: `/audit full`
- **What to say:** "audit the codebase", "full audit", "perf/motion/seo/platform audit", "threat model", "debt ledger", "implicit state machines".
- **Effects and approvals:** Reads the repository and writes an uncommitted report under `<repo>/docs/audits/`. Filing GitHub issues is a separate opt-in step.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Claude performance and dependency modes use configured MCP tools; Codex uses documented fallbacks.

### `hunt`

- **Source:** [`skills/hunt/SKILL.md`](../skills/hunt/SKILL.md) · **Layer:** Core · **Run style:** Inline coordinator
- **What it does:** Runs autonomous, measurement-backed improvement campaigns using verbatim mission briefs, local/CI history mining, adversarial disprovers, and isolated git worktrees to open ranked PRs.
- **Usage and parameters:** `/hunt [mode]` (asks which mode to run if omitted).
  - `compute`: mines agent session history for `COMPUTE WINS` PRs.
  - `tools`: targets 10x tool speedups and opens `TOOL CALL WINS` PRs.
  - `10x`: spawns a fresh hunter with a periodic nudge loop for `10WH (10x Win Hunt)` runtime perf PRs and pushes them to low risk.
  - `cost`: opens one small measured PR per surviving cost win until 2 empty rounds (stops for billing, auth, migrations, or data deletion).
  - `ci`: targets 2x–4x CI speedups with 30-day time/cost deltas (`CI Win` PRs; asks before auto-merging).
  - `tests`: cuts flaky/useless tests and CI wall time in one PR while protecting 30-day good tests.
  - `evals`: builds a failure-replay eval harness from history and hill-climbs skills/prompts/tools (pairs with `/autoresearch`).
  - `backlog`: parallel review of every open PR and issue; **stops with totals, 20 edge cases, and 3 sample comments before closing anything**.
  - `slop`: read-only slop audit with an adversarial defender pass; **stops after reporting with no code edits**.
  - Example: `/hunt 10x`
  - Example: `/hunt slop`
  - Example: `/hunt ci`
- **What to say:** "hunt compute/tool/CI/cost wins", "10x win hunt", "purge flaky tests", "clean up open PRs and issues", "slop audit", "turn history into evals".
- **Effects and approvals:** Repository writes in isolated worktrees and PRs for shipping modes. Hard stop gates before code edits (`slop`), mass closures (`backlog`), auto-merges (`ci`), and billing/auth/migration/data-deletion merges (`cost`).
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity.

### `review-batch`

- **Source:** [`skills/review-batch/SKILL.md`](../skills/review-batch/SKILL.md) · **Layer:** Core · **Run style:** Inline
- **What it does:** Gathers real diffs across several completed agent runs, drops formatting/import/lockfile noise, and builds per-change re-entry cards with abridged behavioral diffs.
- **Usage and parameters:** `/review-batch [optional worktree, branch, or agent filter]` (no required flags).
  - Example: `/review-batch`
- **What to say:** "review batch", "what's pending review", "reading diff", or after fanning out several agents.
- **Effects and approvals:** Read-only.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity.

## Coordinate and preserve work

### `orchestrate`

- **Source:** [`skills/orchestrate/SKILL.md`](../skills/orchestrate/SKILL.md) · **Layer:** Core · **Run style:** Background coordinator
- **What it does:** Evaluates a GO/NO-GO fan-out gate, builds a dependency graph, assigns disjoint workstreams to native parallel subagents or multi-provider `swarm-run.ts` lanes (`claude`, `codex`, `agy`), integrates outputs, and verifies claims independently. Also supports phased long-running execution with commit checkpoints.
- **Usage and parameters:** `/orchestrate <multi-workstream goal or phased plan>`
  - `swarm-run.ts` options when cross-provider mode is opted in: `probe`, `plan`, `run`, `land`, `cleanup`, `--allow-providers=<list>`, `--board`. See [multi-provider swarm](./swarm.md).
  - Example: `/orchestrate migrate auth, billing, and notifications modules in parallel`
- **What to say:** "orchestrate", "parallel agents", "fan out", "split work", "overnight", "autonomous task".
- **Effects and approvals:** Delegated repository writes follow task scope. Cross-provider dispatch and host `verify` commands require explicit opt-in; parallel writers require disjoint paths and isolated worktrees.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Interactive MCP lanes stay native.

### `fleet`

- **Source:** [`skills/fleet/SKILL.md`](../skills/fleet/SKILL.md) · **Layer:** `--darkroom` · **Run style:** Inline
- **What it does:** Dispatches well-scoped multi-file tasks (> ~30 lines) to the fleet worker pipeline, packages failing checks into bounded failure packets, and inspects or manages GPU boxes. Returns commits on a branch without pushing or opening a PR.
- **Usage and parameters:** `/fleet [run|status|install]`
  - `run`: confirms `--scope` (`security-max` for RunPod only, or `security-min` for any box including Vast) and dispatches `fleet-run.ts`. Optional flags: `--here` (never on `main`/`master`), `--base <ref>`, `--budget <usd>` (default `50`), `--runner claude|agy`, `--planner <model>`, `--slots <n>` (default `4`), `--check "<cmd>"`, `--suite "<cmd>"`, `--no-pane`, `--no-update`.
  - `status`: checks running GPU boxes via `fleet-box.ts status`.
  - `install`: prints interactive install steps when local fleet files are missing.
  - Box lifecycle (`fleet-box.ts`, always asks for explicit approval): `up --provider vast|runpod --wait`, `stop <id>`, `down <id>`.
  - Example: `/fleet status`
  - Example: `/fleet run --scope security-max`
- **What to say:** "send this to fleet", "run it on the fleet", "let the workers do it", "fleet status", "fleet box".
- **Effects and approvals:** Creates commits on a branch (never pushes or opens a PR). Always confirms `--scope` and requires explicit approval before `up`, `stop`, or `down`.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Requires `--darkroom` and a local fleet install (`~/.config/fleet/fleet.env` and `~/.local/share/fleet`).

### `handoff`

- **Source:** [`skills/handoff/SKILL.md`](../skills/handoff/SKILL.md) · **Layer:** Core · **Run style:** Background
- **What it does:** Saves session intent, modified files, decisions, verified gate results at current HEAD, and next steps (`save`), or restores the latest handoff and linked GitHub issue context in a fresh session (`resume`).
- **Usage and parameters:** `/handoff [save|resume]`
  - `save` (default when omitted): creates a handoff record; underlying `handoff.ts create` accepts `--summary "<text>"`.
  - `resume`: loads the latest handoff for the current repo and checks git/issue drift.
  - Example: `/handoff save`
  - Example: `/handoff resume`
- **What to say:** "wrapping up", "running out of context", "done for today", "switching to unrelated work", "new topic", "continue where we left off", "resume".
- **Effects and approvals:** Local state write; may comment on a linked GitHub issue when authorized.
- **Hosts and prerequisites:** Claude Code (full manual + hook support) and Antigravity. Standalone Codex exposes handoff state only inside plugin hooks (`$PLUGIN_DATA`), not for manual create/resume.

### `freeze`

- **Source:** [`skills/freeze/SKILL.md`](../skills/freeze/SKILL.md) · **Layer:** Core · **Run style:** Inline
- **What it does:** Restricts `Edit` and `Write` to a single directory for the current session via the `freeze-guard` PreToolUse hook to prevent accidental scope drift. Does not gate `NotebookEdit` or shell writes (`Bash`).
- **Usage and parameters:** `/freeze [set|off|status] [dir]`
  - `set <dir>` (or `/freeze <dir>`): locks edits to `<dir>` for the current session.
  - `off`: lifts the edit boundary.
  - `status`: shows the active boundary.
  - Example: `/freeze set src/auth`
  - Example: `/freeze off`
- **What to say:** "freeze edits", "restrict edits to", "only edit this folder", "unfreeze".
- **Effects and approvals:** Writes per-session local guard state (`~/.claude/tmp/freeze-<sha256(sessionId)>.json`); does not modify repository files.
- **Hosts and prerequisites:** Claude Code only. Unsupported in standalone Codex (no `apply_patch` guard) and Antigravity plugin hooks.

### `harvest`

- **Source:** [`skills/harvest/SKILL.md`](../skills/harvest/SKILL.md) · **Layer:** Core · **Run style:** Background
- **What it does:** Audits witnessed behavior from the current session or a recorded transcript, filters out one-off reasoning, fills a harvest contract, and routes durable procedures to the smallest owning layer (script/hook, `.engine/never.json`, test/lint check, workflow blueprint, or skill/rule/profile/`AGENTS.md`).
- **Usage and parameters:** `/harvest [what to harvest | transcript file | optional meeting MCP ID]`
  - Accepts a plain-language target from the current session, a local `.txt`/`.md`/`.vtt` transcript path, or a NoteTaker / Granola MCP session ID.
  - Example: `/harvest the release-verification steps we just ran`
  - Example: `/harvest ./notes/walkthrough.vtt`
- **What to say:** "harvest this workflow", "turn this session into a skill", "preserve this behavior".
- **Effects and approvals:** Repository write (or team-knowledge write when configured) after a PASS trap check and approval.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Follow-up `/autoresearch` optimization is Claude-only.

### `retro`

- **Source:** [`skills/retro/SKILL.md`](../skills/retro/SKILL.md) · **Layer:** Core · **Run style:** Background
- **What it does:** Computes measured commit, LOC, test-ratio, session, hotspot, escalation, and run-ledger metrics over a git window, or (`prs`) classifies a repository's merged corrective PR work by stack bucket weighted by changed lines.
- **Usage and parameters:** `/retro [window | compare [window] | prs [options]]`
  - Default (no args): last 7 days (`7d`).
  - `<N><d|h|w>`: custom window matching `\d+[dhw]` (for example `24h`, `14d`, `30d`, `2w`).
  - `compare [window]`: compares the current window against the prior window of the same length (default `7d`).
  - `prs [owner/name] [N | YYYY-MM-DD..YYYY-MM-DD] [buckets=a,b,c] [path=/abs/checkout]`: PR friction retro over the last `N` merged PRs (default `150`) or a merge-date range (`YYYY-MM-DD..` for open-ended); `buckets=` overrides derived buckets; `path=` reuses a local checkout.
  - Example: `/retro 14d`
  - Example: `/retro compare 7d`
  - Example: `/retro prs darkroomengineering/engine 100`
- **What to say:** "retro", "weekly review", "how was my week", "what did I ship", "PR retro", "friction retro", "where did our fixes go".
- **Effects and approvals:** Reads git and local telemetry, then writes `<repo>/.context/retros/YYYY-MM-DD.json`. `prs` is read-only on the target repo and writes artifacts to `~/.claude/tmp/pr-retro/` and `~/.claude/retros/`.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Codex skips Claude escalation stats and classifies `prs` batches serially.

## Maintain Engine and team knowledge

### `cc`

- **Source:** [`skills/cc/SKILL.md`](../skills/cc/SKILL.md) · **Layer:** Core · **Run style:** Inline
- **What it does:** Manages Engine installations and project instruction files across three modes: `update` refreshes a local Engine install, `migrate` moves a project's `CLAUDE.md` into `AGENTS.md`, and `sync` audits the Engine repo against Claude Code, Codex, and Antigravity upstreams.
- **Usage and parameters:** `/cc [sync|update|migrate]`
  - `update`: fetches `origin/main` in your Engine checkout, shows changelog entries, asks confirmation, runs `setup.sh`, and checks sentinels.
  - `migrate`: inventories `CLAUDE.md` / `AGENTS.md` in the current project, prints a rename or merge plan, waits for approval, and updates references.
  - `sync`: maintainer workflow run from a clean Engine checkout; scans upstream manifests and changelogs and stops at Phase 4 for approval before editing.
  - Example: `/cc update`
  - Example: `/cc migrate`
  - Example: `/cc sync`
- **What to say:** "update Engine", "update cc-settings", "migrate to agents.md", "sync with claude code".
- **Effects and approvals:** Local install write (`update`) or repository write (`migrate`, `sync`). Stops for approval before applying changes.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity.

### `autoresearch`

- **Source:** [`skills/autoresearch/SKILL.md`](../skills/autoresearch/SKILL.md) · **Layer:** Core · **Run style:** Background
- **What it does:** Runs an autonomous mutate/score/keep prompt optimization loop against one skill's `SKILL.md` body using isolated Claude subprocesses, held-out inputs, and a pinned model, reverting any round that fails to beat baseline.
- **Usage and parameters:** `/autoresearch [skill-name]`
  - `skill-name`: folder name under `skills/` (must match `skills/<skill-name>/SKILL.md`).
  - Optional eval-config `## Settings`: `samples` (default `3`), `min_improvement` (default `0.05`), `stall_rounds` (default `3`), `model` (default `claude-sonnet-5-6`, exported as `AUTORESEARCH_MODEL`), `tools` (default none).
  - Example: `/autoresearch fix`
- **What to say:** "autoresearch", "optimize skill", "tune this skill", "evolve this skill".
- **Effects and approvals:** Confirms config summary before branching `autoresearch/<skill-name>`, then makes repeated repository writes to that skill with automatic `git reset --keep` rollback on regressions.
- **Hosts and prerequisites:** Claude Code only. Unsupported in standalone Codex until an equivalent isolated harness exists.

### `share-learning`

- **Source:** [`skills/share-learning/SKILL.md`](../skills/share-learning/SKILL.md) · **Layer:** `--darkroom` · **Run style:** Inline
- **What it does:** Evaluates whether a gotcha, decision, or convention warrants team-wide sharing, deduplicates against `darkroomengineering/team-knowledge`, and opens a PR adding or refreshing the note after confirmation.
- **Usage and parameters:** `/share-learning [kind] ["<text>"]`
  - `kind`: one of `decision`, `convention`, `gotcha`, `incident`, `pattern`.
  - `"<text>"`: concise description of the learning. Omit both arguments to infer from the recent conversation.
  - Example: `/share-learning gotcha "Next.js route handlers cache GET responses unless dynamic is exported"`
- **What to say:** "share this", "add to the knowledge base".
- **Effects and approvals:** External write to `darkroomengineering/team-knowledge` (or `$KNOWLEDGE_REPO`). Shows the proposed note and asks before posting.
- **Hosts and prerequisites:** Claude Code, Codex, and Antigravity. Requires `--darkroom`, authenticated `gh`, and repo access.

### `codex`

- **Source:** [`skills/codex/SKILL.md`](../skills/codex/SKILL.md) · **Layer:** Core · **Run style:** Inline
- **What it does:** Calls Codex CLI from a Claude Code session to delegate bulk mechanical work (`exec`), obtain an independent cross-model diff review (`review`), or ask a read-only second opinion (`ask`). Triggers only when you explicitly name Codex.
- **Usage and parameters:** `/codex [exec|review|ask] [task]`
  - `exec "<task>"`: delegates bulk mechanical work with a JSON completion contract; optional `--expected <minutes>` (stalled worker timeout at 3x) and `--model <id>`.
  - `review`: reviews uncommitted changes by default, or one mutually exclusive scope flag: `--staged`, `--base <ref>`, or `--commit <sha>`; optional `--model <id>`.
  - `ask "<question>"`: read-only second opinion; optional `--model <id>`.
  - Session model overrides: `CODEX_EXEC_MODEL`, `CODEX_REVIEW_MODEL`, `CODEX_ASK_MODEL`.
  - Example: `/codex review --base main`
  - Example: `/codex exec "rename ButtonProps to ActionButtonProps across src/"`
  - Example: `/codex ask "what edge cases could break this token parser?"`
- **What to say:** "use codex", "have codex review", "cross-check with codex", "ask codex".
- **Effects and approvals:** Read-only for `review` and `ask`; repository write for explicitly delegated `exec` tasks.
- **Hosts and prerequisites:** Claude Code bridge only (needs authenticated `codex` CLI). Standalone Codex uses native work or a fresh reviewer and never invokes itself recursively.

## Nearby alternatives

- Use [`build`](#build) for an end-to-end feature. Use [`component`](#component) for one known UI component.
- Commit (or use Claude Code's built-in `/rewind`) inside a session. Use [`handoff`](#handoff) when another session must continue the work.
- Use [`audit`](#audit) for a read-only whole-repo report. Use [`hunt`](#hunt) for an autonomous campaign that measures and opens ranked PRs.

For the first harmless workflow, follow [your first session](./first-session.md). For missing tools
or unexpected routing, see [troubleshooting](./troubleshooting.md).
