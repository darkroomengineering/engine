---
title: "Engine: Darkroom's setup for Claude Code, Codex, and Antigravity"
description: "Engine gives Claude Code, Codex, and Antigravity the Darkroom engineering team's standards, task workflows, safety checks and proof gates. Install it with npx darkroom-settings."
url: "https://engine.darkroom.engineering/"
---

# Engine

Use Darkroom’s coding standards, workflows and safety checks in Claude Code, Codex and Antigravity. Engine keeps your personal settings intact.

Install and sign in to the tools you use first. Engine configures them. You supply the subscriptions.

## macOS, Linux or Windows · Node 18+

`$ npx darkroom-settings`

## macOS or Linux · Without Node

`$ curl -fsSL https://raw.githubusercontent.com/darkroomengineering/engine/main/setup.sh | bash`

Add `--dry-run` to the npx command to preview changes. To update, run the installer again. Restart each tool after installation.

[PowerShell, options and rollback](https://github.com/darkroomengineering/engine/blob/main/docs/install.md) · [Get help](https://engine.darkroom.engineering/support) · [GitHub · Free under MIT](https://github.com/darkroomengineering/engine)

## The same request, done the team's way

- "Fix this bug" reproduces first, names the cause before the fix, keeps the change inside the bug's scope, and runs the real tests afterwards.
- "Review my changes" stays read-only, checks the diff against the team checklist, and reports by severity.
- "Ship it" runs the repository's own type check, build, tests and lint, opens the PR in the house style, and watches CI.

## What it installs

- Coding standards and guardrails every tool reads, twelve topic rules, and nine stack profiles, including [Swift](https://github.com/darkroomengineering/engine/blob/main/profiles/swift.md) and [Android](https://github.com/darkroomengineering/engine/blob/main/profiles/android.md).
- Skills turn plain-language requests into workflows for fixes, builds, reviews, audits and handoffs.
- 9 role agents, so big work is split between a planner, explorer, implementer, tester, reviewer and others.
- 22 hooks on 16 lifecycle events. They block destructive commands such as `rm -rf`, and a permission rule denies a force push to main.

## What it leaves alone

- Your login and subscription, your permission mode, your personal memory, and any setting the installer does not own.
- Your own global instructions in `~/.claude/personal.md`, which setup never replaces.
- The installer records what it owns and keeps a backup per product, so it can preview, roll back or uninstall.
