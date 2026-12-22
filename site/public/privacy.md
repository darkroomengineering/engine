---
title: "Privacy policy · Engine"
description: "Engine runs on your computer without analytics or a Darkroom server. See what the installer downloads and which services can receive your data."
url: "https://engine.darkroom.engineering/privacy"
---

[Engine](https://engine.darkroom.engineering/)

# Engine privacy policy

Engine runs on your computer. It has no analytics. Darkroom Engineering runs no server for Engine and receives no data from it.

**Installing and updating.** If you use `npx`, it downloads the installer from the npm registry. The installer downloads Engine from GitHub. If you turn on automatic updates on macOS, Engine checks GitHub once a day.

**On your machine.** Hooks store logs, backups and installation records in your home folder, including `~/.claude`. These files stay on your computer.

**Claude Code, Codex and Antigravity.** These tools may send prompts and code to Anthropic, OpenAI or Google under their own terms. Engine doesn’t change where they send data.

**Connected tools.** Engine sets up MCP servers that you sign in to. Context7 receives your agent’s questions about library documentation. Figma receives requests for the files you specify. When you use `/share-learning`, the GitHub CLI sends your team notes to a GitHub repository through your account.

**Optional services.** The drift check and Jev’s verbatim compaction can send session content to TypeSafe’s API for scoring. Both require a TypeSafe key. The drift check and Engine’s own Jev plugin, `engine-jev`, send only while the project’s settings allow it. The separate `fast-jev-compaction` plugin doesn’t check that setting. It can keep using a saved key until you turn it off and start a new session. The Codex bridge sends work to your Codex CLI only if you’ve installed it and signed in.

For privacy questions, [open an issue on GitHub](https://github.com/darkroomengineering/engine/issues).

Last updated December 22, 2026.
