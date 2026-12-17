---
title: "Engine · Darkroom’s setup for Claude Code, Codex and Antigravity"
description: "Set up Claude Code, Codex and Antigravity with Darkroom’s coding standards, review checklist and safety checks. Run npx darkroom-settings to install Engine."
url: "https://engine.darkroom.engineering/"
---

# Engine

Engine sets up Claude Code, Codex and Antigravity with the coding standards and checks we use at Darkroom. Your personal settings stay intact.

Install the tools you use and sign in before running Engine. You’ll need your own subscriptions.

## macOS, Linux or Windows · Node 18+

`$ npx darkroom-settings`

## macOS or Linux · Without Node

`$ curl -fsSL https://raw.githubusercontent.com/darkroomengineering/engine/main/setup.sh | bash`

Add `--dry-run` to the npx command to preview changes. Restart each tool after setup. Run the installer again to update Engine.

[PowerShell, options and rollback](https://github.com/darkroomengineering/engine/blob/main/docs/install.md) · [Get help](https://engine.darkroom.engineering/support) · [GitHub · Free under MIT](https://github.com/darkroomengineering/engine)

## What to ask your agent

- “Fix this bug.” Your agent reproduces the bug and explains the cause before editing. It changes only what the fix requires, then runs the tests.
- “Review my changes.” See the most serious issues first. Your agent checks the diff against Darkroom’s checklist without editing any files.
- “Ship it.” Your agent runs the project’s type check, build, tests and linter. It opens a pull request in Darkroom’s format and watches CI until the checks finish.

## What Engine installs

- Each tool reads Darkroom’s coding standards. File-specific rules cover topics like security and accessibility. Stack profiles add guidance for [Swift](https://github.com/darkroomengineering/engine/blob/main/profiles/swift.md), [Android](https://github.com/darkroomengineering/engine/blob/main/profiles/android.md) and other platforms.
- Describe a fix, build, review, audit or handoff in plain language. Engine picks the skill for the job.
- On larger tasks, specialist agents can explore the code, plan a change, implement it, run tests and review the diff.
- Hooks block destructive commands like `rm -rf`. A permission rule blocks force pushes to `main`. Claude Code gets the full set of hooks. In Codex, review the supported hooks once with `/hooks`.

## Your personal settings

- Your login, subscription, permission mode, personal memory and any settings you manage yourself.
- Your global instructions in `~/.claude/personal.md`.
- Engine tracks what it installs and keeps a backup for each tool. You can preview changes, roll them back or uninstall Engine.
