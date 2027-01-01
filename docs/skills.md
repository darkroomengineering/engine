# Skill guide

> **Audience:** anyone using Engine in Claude Code, standalone Codex, or Antigravity
> **Purpose:** explain the value, effects, approvals, output, run style, prerequisites, and host behavior of every active skill
> **Status:** canonical human skill inventory

You do not need to memorize names. Describe the outcome and let the host match a workflow. Pin a
skill when you need an exact boundary: `/skill-name` in Claude Code or Antigravity (or `/darkroom:skill-name` in an Antigravity plugin install) and `$skill-name` in standalone Codex. Skills that an MCP server provides (Claude Code, GA as of v2.1.353) show in the `/` menu as
`server:skill`; they are not part of this library.

The executable procedure remains in each linked `SKILL.md`. This guide explains the human contract.
Fresh installs ship **20 Core skills** by default; passing `--darkroom` adds **7 Darkroom-layer
skills** (marked *(Darkroom layer)* below — preserved automatically on bare upgrades of pre-split
installs). The canonical active-name registry is `ACTIVE_SKILLS` in
[`src/lib/managed-skills.ts`](../src/lib/managed-skills.ts).

## How selection works

```mermaid
sequenceDiagram
    participant U as User
    participant H as Host
    participant S as Skill
    participant A as Agents and tools
    U->>H: Describe the outcome
    H->>S: Match or explicitly pin a skill
    S->>U: Surface prerequisite or approval when needed
    S->>A: Run inline or in background
    A-->>S: Return evidence and artifacts
    S-->>U: Result, files changed, verification, next action
```

Claude skills marked **background** use a forked context and normally return through a task
notification. You can keep using the main conversation. Codex keeps the same task contract but uses
its native agent and background surfaces. Skills marked **inline** stay in the current conversation.

## What effects and approvals mean

| Effect | Normal behavior |
|---|---|
| Read-only | Inspects state and returns evidence. It must not change repository or external state. |
| Repository write | May edit only the requested repository scope. Reversible in-scope edits normally proceed. |
| Local state write | Writes handoffs, install state, or a session guard outside project code. |
| External write | Changes GitHub, a shared repository, a remote branch, or another visible system. The user must own the decision. |

A skill surfaces missing prerequisites before beginning. It also stops for a material scope change,
an irreversible action, publication, an external repository outside your own orgs, or an
unresolved product choice. Ordinary read-only inspection and reversible work inside the request do
not need repeated approval.

## Build and change

| Skill and what to say | Value and output | Effects and approval | Run style and host notes |
|---|---|---|---|
| [`build`](../skills/build/SKILL.md): "build this feature" | Defines the outcome, checks optional Linear mapping when configured, plans, implements, and verifies. Returns changed files and evidence. | Repository write. Asks when an answer changes the outcome or approval is required. | Background. Both hosts; Codex uses native research when Context7 is absent. |
| [`fix`](../skills/fix/SKILL.md): "fix this bug" | Names the cause, reproduces the failure, lands the smallest fix, and verifies it. | Repository write. Bug scope stays narrow; unresolved contract changes stop. | Background. Both hosts with native agents. |
| [`component`](../skills/component/SKILL.md) *(Darkroom layer)*: "create a Button component" | Produces a stack-aware React component in the repository's existing structure. | Repository write. Asks only when the stack or location cannot be inferred safely. | Inline. Both hosts; requires `--darkroom`. |
| [`dr-init`](../skills/dr-init/SKILL.md) *(Darkroom layer)*: "start a Darkroom project" | Creates a project from the satus or novus starter and explains the chosen stack. | Creates a new directory and downloads a starter. Confirms the starter when unspecified. | Inline. Both hosts; needs network access, Git, and `--darkroom`. |
| [`case-study`](../skills/case-study/SKILL.md) *(Darkroom layer)*: "make a case study of this project" | Turns a shipped site or browser game into case-study material: 16:9 clips per chapter and transition (games played through by a script), layer-by-layer scene decompositions, Blender turntables, colour and typography sheets, every sound, image asset and sprite sheet as its own file, faux UI pieces rebuilt with Stageshow for DOM product UI, fake data in place of private data with a leak check before export, and a shareable board with playable pieces rebuilt from the project's assets. | Writes masters next to the project in `<project>-case-study-assets/`; the project repo stays clean. Publishes the board as a private artifact. | Inline, delegates Blender to a background agent. Needs ffmpeg, Chrome, Blender, puppeteer-core, and `--darkroom`. |
| [`land`](../skills/land/SKILL.md): "ship it", "create a PR", or "land this" | Checks optional issue-tracker mapping when configured, runs proof gates, reviews the diff, performs the requested GitHub operation, watches CI with bounded failure-packet retries, and reports the final state. | Repository and external write. A failing selected suite stops the pipeline; publication and external-repository policy remain explicit boundaries. | Background. Both hosts need Git and authenticated GitHub access; standalone Codex uses native reviewers. |
| [`1password`](../skills/1password/SKILL.md) *(Darkroom layer)*: "set up the env vars", "where does this API key go", "sync the envs to Vercel" | Gets secrets from 1Password into processes without the agent seeing them: committed `.env.op` references, `op inject` and `op run`, the Darkroom vault and item naming, and a one-way 1Password-to-Vercel env sync that lists key names before it pushes. | Local file writes (`.env`, `.gitignore`). The Vercel sync is an external write and runs only after its dry run, with `--apply`. Safety Net blocks commands that would print a value. | Inline. Both hosts; requires `--darkroom` plus the 1Password app and CLI ([install](./install.md)). |

During implementation, `build` checks the repo's sync targets. During PR
review, `land` checks them again. Update each applicable target in the PR and
explain any exceptions in the PR body.
[Sync targets reference](./settings-reference.md#sync-targets)

When a repository defines declarative workflow blueprints under `.engine/blueprints/`
or `engine.blueprints.{json,yaml,yml}`, `build`, `land`, `fleet`, and `orchestrate`
discover and enforce their stage preconditions, required checks, retry caps, and
non-bypassable human approval gates. [Workflow blueprints](./blueprints.md)

## Understand, plan, and decide

| Skill and what to say | Value and output | Effects and approval | Run style and host notes |
|---|---|---|---|
| [`context-doc`](../skills/context-doc/SKILL.md): "build our glossary" or "record an ADR" | Aligns domain language through an interview and writes `CONTEXT.md` plus decision records. | Repository write after the user confirms terminology and decisions. | Inline. Both hosts. |
| [`research-sources`](../skills/research-sources/SKILL.md): "what are people saying on X about this", "read this Reddit thread", "get the YouTube transcript" | Reads or searches X posts, threads and timelines, Reddit threads and top posts, RedNote on request, Hacker News, YouTube details and transcripts, public LinkedIn posts and App Store reviews with the `rsrc` CLI, and cites only the URLs it returned. Adapted from [research-sources](https://github.com/SamuelZ12/research-sources) (MIT, Samuel Zhang). | Signed-in X, Reddit and RedNote routes use your accounts. The skill stops on rate limits or blocks and leaves cookies, Chrome connections and Ego Lite sign-in to you. | Inline. Both hosts; needs `rsrc`, which setup offers to install or update with uv on macOS and Linux ([install](./install.md)). |
| [`stories`](../skills/stories/SKILL.md) *(Darkroom layer)*: "write the user stories", "break this scope into tickets" | Turns a client scope into a client-approved user stories doc, then tickets, a kickoff, a QA checklist and closing comments in one shared format. | Writes planning files, then stops for client approval. Creates tickets only in a later run: Linear through the `linear` agent, GitHub with `gh issue create`. | Inline. Both hosts; requires `--darkroom`. |

## Review, proof, and diagnosis

| Skill and what to say | Value and output | Effects and approval | Run style and host notes |
|---|---|---|---|
| [`dr-review`](../skills/dr-review/SKILL.md): "review my changes" | Reviews the current diff or inbound PR comments against repo correctness, security, accessibility, and performance rules (plus Darkroom copy/ticket extensions with `--darkroom`). | Diff review is read-only and returns evidence-backed findings. For inbound PR feedback, the calling session fixes valid threads, commits, pushes, replies, and resolves them without asking; needs-decision threads go to the user. | Background. Both hosts. Claude's native `/code-review` reviews a diff or PR without Engine's checklist; it follows a repo's root `REVIEW.md` on the default branch when one exists (v2.1.333). |
| [`proof-of-work`](../skills/proof-of-work/SKILL.md): "prove this is review-ready" or "QA this native app" | Runs the relevant repository and visual checks, optionally packaging failed gates into bounded failure packets for self-correction or escalation. Uses configured browser tools (or the optional [Browsee guide](../skills/proof-of-work/references/browsee.md) on macOS) and the [native app guide](../skills/proof-of-work/references/native.md) for iOS, Android, and macOS. | Uses your configured browser tool's access and approvals. Uses a virtual display for Mac app captures when the user is working on the Mac. | Inline in both hosts. Connection setup is explicit. |
| [`poke-holes`](../skills/poke-holes/SKILL.md): "poke holes in this claim" | Uses an issue finder, disprover, and judge to test a specific result adversarially. | Read-only. | Background. Both hosts use separate native agents; standalone Codex never calls the Codex bridge. |
| [`triage`](../skills/triage/SKILL.md): "first pass on this client repo" | Returns up to 15 ranked, evidence-backed issues and separates safe fixes from client decisions. | Strictly read-only on external repositories. It does not checkout, pull, fetch, commit, push, or open a PR. | Background. Both hosts. Use `audit` for depth. |
| [`audit`](../skills/audit/SKILL.md): "audit the codebase/docs/process/performance/security/motion/SEO", "find the implicit state machines", or "full audit" for all of them | Sweeps a whole repository with stable finding IDs, concrete scenarios, and disproof. | Reads the repository and writes a report under `<repo>/docs/audits/`. Optional issue filing is a separate external write decision. | Inline coordinator. Claude performance and dependency modes use configured MCP tools; Codex uses documented fallbacks. |
| [`hunt`](../skills/hunt/SKILL.md): "hunt compute/tool/CI/cost wins", "10x win hunt", "purge flaky tests", "clean up open PRs and issues", "slop audit", "turn history into evals" | Runs high-conviction improvement campaigns (`compute`, `tools`, `10x`, `evals`, `slop`, `cost`, `backlog`, `tests`, `ci`) that mine local/CI history and measurements and ship ranked PRs (or an approval-gated report/purge plan). | Repository writes in isolated worktrees and PRs for shipping modes. Hard approval gates stop before code edits (`slop`), mass closures (`backlog`), auto-merges (`ci`), and merges touching billing, auth, migrations, or data deletion (`cost`). | Inline coordinator spawning parallel hunters and disprovers across Claude Code, Codex, and Antigravity. |
| [`review-batch`](../skills/review-batch/SKILL.md): "review all pending agent diffs" | Builds re-entry cards and shows the real diffs so several changes can be reviewed in one sitting. | Read-only. | Inline. Both hosts; uses native agent state when available. |

The closest review tools answer different questions:

| Question | Use |
|---|---|
| Did this diff violate a standard or introduce a bug? | `dr-review` |
| Do the real machine gates pass? | `proof-of-work` |
| Can independent agents disprove this claim? | `poke-holes` |
| Does the rendered interface work visually and accessibly? | `proof-of-work` |
| What is visibly risky in an unfamiliar repository? | `triage` |
| What is wrong across an entire repository or journey? | `audit` |
| Find measured compute, tool, cost, CI, test, or 10x perf wins and open ranked PRs | `hunt` |

### Check a draft

Give [dr-review](../skills/dr-review/SKILL.md#review-or-edit-copy) the draft and its source notes. “Review this copy” returns feedback without edits. “Edit this copy” returns a replacement and a reason. To change a file, name it and ask the calling session to apply the edit. Neither request publishes anything.

For an offline check, use the same four synthetic drafts in both modes. Compare local output with the [review rubric](../evals/dr-review-copy-review/graders/criteria.md) and [edit rubric](../evals/dr-review-copy-edit/graders/criteria.md). No provider, installation or network access is needed to read or score the examples by hand.

| Example in the [review](../evals/dr-review-copy-review/prompt.md) and [edit](../evals/dr-review-copy-edit/prompt.md) prompts | What to check |
|---|---|
| 1. Website | Keep approved wording, regional Spanish and the control label. |
| 2. Retainer update | Keep the observed count. Ask for evidence before claiming a speed improvement. |
| 3. Permission dialog | Preserve the scope, duration and exact button label. |
| 4. Meeting recap or reply | Keep the quotation, tentative date and approval condition. Leave an unassigned task open. |

Compare the source before and after review. Any change fails the review. For edits, check the changed lines against the notes and confirm the rest stayed intact. To run both cases with a model in an authorized Engine checkout, use `claude plugin eval . --case 'dr-review-copy-*' --runs 1 -j 1 --ablation none --trust-plugin --no-scaffold --no-publish`. This uses the signed-in account.

For browser defects, [`fix`](../skills/fix/SKILL.md) links captures to the
reproduction steps and uses video for timing or motion. [`triage`](../skills/triage/SKILL.md)
can explore primary journeys on an already running target and reports the
coverage. The [`verify-app` template](../skills/proof-of-work/references/verify-app-template.md)
shows how to verify dialog focus, motion and theme preferences, and layout
shift. For a protected Vercel preview, use `agent-browser skills list` to find
the installed guide for authorized preview access.

## Coordinate and preserve work

| Skill and what to say | Value and output | Effects and approval | Run style and host notes |
|---|---|---|---|
| [`orchestrate`](../skills/orchestrate/SKILL.md): "coordinate this multi-file task" | Builds a dependency graph, assigns bounded workers (native subagents or cross-CLI `swarm-run.ts` lanes across installed `claude`, `codex`, and `agy`), tracks progress, integrates, and verifies. | Delegated repository writes follow the underlying task scope; cross-provider dispatch and host `verify` commands require explicit opt-in ([swarm guide](./swarm.md)). Material plan changes return to the user. | Background coordinator across Claude Code, Codex, and Antigravity. Interactive MCP lanes stay native; parallel writers always need disjoint paths and isolated worktrees. |
| [`fleet`](../skills/fleet/SKILL.md) *(Darkroom layer)*: "send this to fleet" or "fleet status" | Dispatches well-scoped, multi-file tasks to the fleet worker pipeline, packages failing checks into bounded failure packets, and inspects or manages GPU boxes. Returns a branch to review. | Creates commits on a branch (never pushes or opens a PR). Always confirms `--scope` and requires explicit approval for `fleet-box.ts up`, `stop`, or `down`. | Inline. Requires `--darkroom` and local fleet install (`~/.config/fleet/fleet.env` and `~/.local/share/fleet`). |
| [`handoff`](../skills/handoff/SKILL.md): "save this session" or "resume last session" | Saves decisions, files, failures, and next actions for a later session. | Local state write; may update a linked GitHub issue when authorized. | Background. Both products save git-derived state; Claude adds session-ledger behavior. |
| [`freeze`](../skills/freeze/SKILL.md): "only allow edits under src/auth" | Enforces a temporary edit directory in Claude to prevent accidental scope drift. | Writes local guard state, not repository code. | Inline. Claude-only enforcement; unsupported in standalone Codex. |
| [`harvest`](../skills/harvest/SKILL.md): "turn this successful workflow into a durable skill" or "harvest this recorded walkthrough" | Measures whether behavior from the session or a transcript (file, or optional NoteTaker/Granola MCP) repeats, validates a contract, and promotes only supported evidence. | Repository write (or team-knowledge write when configured) after a PASS verdict and review. | Background. Both hosts; autoresearch follow-up is Claude-only. |
| [`retro`](../skills/retro/SKILL.md): "how was my engineering week?", "PR retro, where did our fixes go?" | Summarizes measured commit and session patterns without inventing savings or velocity. `/retro prs` classifies a repo's merged corrective work by stack bucket and weights it by changed lines. | Reads Git and local metrics, then writes `<repo>/.context/retros/YYYY-MM-DD.json`. `prs` is read-only on the target and writes to `~/.claude/tmp/pr-retro/` and `~/.claude/retros/`. | Background. Both hosts use the installed stats runner; `prs` fans classification out to Sonnet subagents in Claude Code. |

## Maintain Engine and team knowledge

| Skill and what to say | Value and output | Effects and approval | Run style and host notes |
|---|---|---|---|
| [`cc`](../skills/cc/SKILL.md): "update Engine", "update cc-settings", or "sync with claude code" | Refreshes an installed product, or helps maintainers reconcile Claude Code, Codex, and Antigravity upstreams. | Local install or repository write. Update provenance is validated; maintainer sync stops before product decisions. | Inline. Update refreshes Claude Code or Codex; upstream sync covers Claude Code, Codex, and Antigravity. |
| [`autoresearch`](../skills/autoresearch/SKILL.md): "optimize this skill prompt" | Repeats measured prompt mutations and keeps only improvements. | Repeated repository writes to one skill with automatic reverts on worse scores. | Background. Claude-only until Codex has an equivalent controlled evaluation loop. |
| [`share-learning`](../skills/share-learning/SKILL.md) *(Darkroom layer)*: "share this gotcha with the team" | Deduplicates and posts one durable team note with a link. | External write to the team-knowledge repository. Shows the proposed note and confirms before posting. | Inline. Requires `--darkroom`, `gh`, authentication, and repository access. |
| [`codex`](../skills/codex/SKILL.md): "have Codex review this diff" | Gives a Claude session a second model family for bulk work or independent review. | Read-only for review/ask; repository write for explicitly delegated execution. | Inline. Claude bridge only. Standalone Codex uses native work or a fresh reviewer and never invokes itself recursively. |

## Nearby alternatives

- Use `build` for an end-to-end feature. Use `component` for one known UI component.
- Commit (or use Claude Code's built-in `/rewind`) inside a session. Use `handoff` when another session must continue the work.

For the first harmless workflow, follow [your first session](./first-session.md). For missing tools
or unexpected routing, see [troubleshooting](./troubleshooting.md).
