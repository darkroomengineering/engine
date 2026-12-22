---
name: triage
description: First-pass, read-only review of a client or unfamiliar repo with ranked glaring issues. Triggers "triage this repo", "point out glaring issues", "first pass on this client repo".
context: fork
---

# Repo Triage

First-pass sweep of a repo you didn't build. Output is a report, not a diff.

## Guardrail (non-negotiable)

If the repo's origin is outside the user's own GitHub user or organizations (for example an external client or third-party repository): **read-only. Never commit, never push, never open a PR**. Findings go in the report; the user decides what crosses the org boundary. Check first:

```bash
git remote get-url origin
```

## Pipeline

When an already running browser target is available, add a brief exploratory
pass. Use an isolated session and walk the primary journey from the main
navigation. Sample relevant empty and invalid states, back navigation, deep
links, and narrow viewports. Keep interactions read-only on external
repositories. Record confirmed issues as you go with the route, repro steps,
and browser evidence. Close the session you opened and report the journeys
exercised and any you skipped.

1. Record the current state with `git branch --show-current`, `git status --short`, `git log -1 --oneline`, and `git remote get-url origin`. Do not checkout, pull, fetch, reset, stash, or otherwise change an external repository. State that freshness against the remote is unknown unless the current checkout already contains evidence that proves it.
2. **Static analysis & baseline coverage check (optional).** Read the project manifest (`package.json`, `pyproject.toml`, etc.) to record configured linters, typecheckers, and baseline tools (such as `farolero` when used). Do not execute repository binaries during read-only triage, including `node_modules/.bin/*`: executable project dependencies can mutate state or expose credentials. Do not install anything on an external repo.
3. Cover four areas. Read a small repo yourself; when each area is a large body of reading on its own, send one `explore` agent per area in a single message:
   - (a) structure + dependency freshness
   - (b) TypeScript/lint/config hygiene
   - (c) obvious perf and a11y issues on key pages
   - (d) security smells (exposed env, secrets in history, unpinned actions)
4. Rank findings: Critical / Should-fix / Cosmetic. Give each a source location or browser reproduction with evidence, plus a one-line fix sketch. Cap the report at 15 findings and recommend `/audit codebase` when more depth is warranted.
5. Open the report with the org-boundary status and the origin, such as "External repo (`owner/name`): report-only, changes need the client's approval" or "Internal repo (`owner/name`): fixes allowed". Whoever summarizes the report needs that line to know what may be changed, so ask for it to be kept. End the report with a split, "safe to fix directly" vs "needs client conversation", and the recommended next skill: `/fix`, `/audit codebase`, or nothing.
