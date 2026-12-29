# Ticket template

Follow “Writing for people” in Engine’s AGENTS.md. Keep approved client stories, criteria and quotes verbatim.

| Kind | Title | Adds to the core |
|---|---|---|
| Client build story, from `/stories` | `US-<n>: <what the visitor or merchant gets> (<where>)`, for example `US-2: Waitlist sign-up form (product page)` | Client input, Design references, QA (1:1 with the design) |
| Internal feature, decision or follow-up | Name the action or decision, e.g. `Decide which projects to compare in the retainer pilot` | Design references only when a design exists |
| Bug | `Bug: <what goes wrong> (<where>)`, for example `Bug: Summary is empty after a call over 2 hours (NoteTaker)` | What happens, in place of User story |

Title the ticket for the outcome. Keep implementation details in the body.

For internal work, open with what someone needs to do or decide and why. Skip the `US:` prefix and user story. Use the core below as a checklist. A short paragraph and two checks can be enough.

Omit empty sections. Keep the owner, dates, thresholds, sources, exclusions and how someone will verify the result. Ask only unresolved questions and name who can answer them. For bugs, keep the reproduction steps and expected and actual results.

For client build stories, include every core and client section. Write "None" for an empty section.

## Core

```markdown
## User story
**As a** <named role: first-time visitor, the store owner, a Darkroom engineer, a NoteTaker user>,
**I want to** <capability>,
**so that** <outcome that person cares about>.

## Acceptance criteria
- [ ] <observable behavior someone can check without reading code>
- [ ] <every state: empty, error, and the ones this feature has>
- [ ] <explicit negatives: "No carousel", "No retry after a 4xx">

## Implementation notes
- Approach, from the implementation review or the session that found the work.
- Prior art: <existing files to read and extend first>.
- Shared pieces: <built here and reused by another ticket>, or <reuses the piece from another ticket>.
- Data: <exact names from the data contract in the kickoff>.
- Platform limits that shaped the approach, with the doc link.

## Verify
<only the commands specific to this ticket, each with its expected output; standard commands live in the kickoff or the repo's docs>

## Open questions
- <question> · answers: <person> · default until answered: <default> (or a decision ID from the kickoff)

## Out of scope
- <nearby work this ticket must not do>

## Source
<where the work came from: stories doc path (US-<n>) and contract line for a client build; the PR, incident, session or parent issue otherwise>
```

## Client build story adds

```markdown
## Client input
> <verbatim quote that explains the intent, with source and date>

or: Paraphrase (not a quote): <faithful paraphrase>, <source>, <date>

## Design references
- **<Frame or block name>** (<where on the frame, the text on it>): [desktop](<link>) · [mobile](<link>)

## QA (1:1 with the design)
- [ ] <each state to screenshot at desktop and mobile, next to its frame>
```

Its criteria also cover mobile and every text, toggle or choice the merchant edits in the admin or editor. Source adds the kickoff link once step 5 posts it.

## Bug replaces User story with

```markdown
## What happens
<the observed effect, not the suspected cause: who is affected, how often, since when if known>

### Steps to reproduce
1. <one action per step>

### Expected
<what should happen>

### Actual
<what happens instead, with the exact error or output>
```

Its first criterion is that the steps above no longer reproduce the problem; add one for the regression check that keeps it fixed. One problem per bug: file a second one separately.

## Checks before creating

- A client build story has four to ten criteria; every other ticket has at least two. Each is checkable in one look or one action, and none names a file, event or API.
- At least one explicit negative: in the criteria of a client build story, in the criteria or Out of scope of any other ticket.
- A client build front-end ticket has a desktop and a mobile reference, each described in words.
- A bug has numbered steps to reproduce, and expected and actual results.
- Give a real check and the expected result. Link to shared instructions instead of repeating them.
- A parent ticket has its own criteria; sub-issues exist only for split ownership or a shared piece.
