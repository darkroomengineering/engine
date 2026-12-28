# Hooks Reference

Engine installs command hooks from [`config/40-hooks.json`](../config/40-hooks.json). Claude Code runs these TypeScript scripts through Bun. See the [Claude Code hook reference](https://code.claude.com/docs/en/hooks) for the event catalog, input fields, and supported action types.

Claude Code can also load hooks from an Enterprise Admin Console organization after sign-in. Managed hooks run without the `ANTHROPIC_BASE_URL` value supplied by the console. See [managed settings behavior](./settings-reference.md#statusline).

On tool-hook inputs for MCP tools, `mcp_server.built_in` is an optional literal `true` that identifies Claude Desktop's own MCP servers. Some of these servers run commands or control the computer.

## Function hooks (early access)

Function hooks run in process and require `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1`. Engine sets it in `config/10-core.json`.

- [`fast-jev-compaction`](https://github.com/tamaratran/fast-jev-compaction) prunes tool history on `session.compact`. Setup registers its marketplace but never installs it. See [Verbatim compaction with Jev](#verbatim-compaction-with-jev).
- [`compaction-trigger`](../plugins/compaction-trigger/) requests compaction at a fixed token count. Setting the upstream plugin's `compactAtPercent` to 100 disables its own percentage trigger, which requests compaction more often than intended on large context windows. The trigger copies the TypeSafe key from settings to the process environment before requesting compaction so key rotation works in a running session. In a project without consent it takes the key out, and requests nothing while the upstream plugin is on. It redirects the upstream per-item decisions to the debug log through `ui.log`, leaving the summary in the transcript.
- [`context-report`](../plugins/context-report/) shows which instructions Claude Code actually loads. It reads `instructionFiles` after `next()` because the built-in `agents-md` mod adds project instructions inside that call. In headless sessions the report goes to the debug log.
- [`drift-fuse`](../plugins/drift-fuse/) scores whether unattended turns serve the user's task. A user's prompt always passes and resets the fuse. See the data sent below before opting in.
- [`engine-jev`](../plugins/engine-jev/) prunes tool history on `session.compact` with Jev, only in a project whose own settings approve it and a folder you confirmed with Touch ID. Setup does not install or enable it. See [engine-jev](#engine-jev).

Regenerate the shared plugin types with `/plugin-types` after a Claude Code upgrade that changes the function-hook surface. Run `bun run typecheck:plugins` and `claude plugin validate plugins/<name>`. The [built-in mods](https://github.com/anthropics/claude-code/tree/main/mods) show hook order and testing-kit usage.

### TypeSafe: what is sent, and the per-project opt-in

A TypeSafe key enables sending session content to `api.typesafe.ai`, a third party. Check the project's confidentiality terms before enabling it.

| Sender | What leaves the machine | What turns it on |
|---|---|---|
| `drift-fuse@cc-settings` | The task prompt, edited file paths, Bash command heads and the head of the answer, for each scored turn | `CC_TYPESAFE_PROJECT=1` in the current project's settings, with local settings taking precedence |
| `fast-jev-compaction@fast-jev-compaction` | Conversation data, including messages and tool history, when a session compacts | The plugin being enabled. Engine's checks add project consent, but the plugin itself does not check it (OSS-412) |
| `engine-jev@cc-settings` | The main conversation's message texts, tool names and tool inputs when it compacts. Message texts include `!` commands with their output, and the slash commands typed. A file attached with `@` leaves as its name; its contents leave only where a message or a tool input repeats them. Each tool result is replaced by its length. Credentials Claude Code recognizes are masked first, which is best effort. Long texts and inputs are shortened to fit | The plugin set to `true` and `CC_TYPESAFE_PROJECT=1`, both in the current project's settings, your Touch ID for the folder on this Mac, and nothing in the [engine-jev](#engine-jev) list against it |

Approve a project in its own `.claude/settings.json` or `.claude/settings.local.json`:

```json
{ "env": { "CC_TYPESAFE_PROJECT": "1" } }
```

The value must be exactly `1`. Claude Code exposes the merged settings to plugins and passes these variables to hook processes.

**Compaction consent is project-specific.** Engine's compaction checks (compaction-trigger, `setup --status` and the SessionStart banner) count only the value in the project's `.claude/settings.local.json`, then its `.claude/settings.json`. A value in `settings.local.json` decides, so a local `"0"` overrides a project `"1"`. A value in the shell or in `~/.claude/settings.json` applies to every project, so these checks ignore it. A settings file that exists but cannot be read, or a file, `env` block or value that does not parse as expected, withholds consent, and `setup --status` and the banner say it is unknown whether `fast-jev-compaction` can send, unless a file they can read turns it on. A missing file decides nothing.

**What status cannot see.** `SessionStart` reads only the user, project and local settings files on disk without spawning subprocesses (catching legacy active, overlapping legacy + `engine-jev`, and unreadable settings, but not a live host's in-memory plugin list). `setup --status` reads those settings files and also probes Claude Code's plugin inventory (`claude plugin list --json`) when `claude` is available, reporting `restart required` if legacy `fast-jev-compaction` still appears enabled in the inventory or `unknown` if the inventory cannot be read. Neither can see a plugin loaded solely through managed settings, `--settings`, `--plugin-dir`, or a copy in `.claude/skills/`, nor inspect a running session's in-memory module table.

**Drift scoring** checks the project's settings before each scoring attempt. An explicit local value takes precedence. An unreadable or malformed settings file, a malformed value or a missing opt-in leaves scoring off. A value inherited from the shell or user settings cannot authorize a project.

**How the plugins check.** compaction-trigger and drift-fuse need two things to agree: the settings Claude Code has loaded, and the files on disk. Loaded settings alone are not enough, because Claude Code can still hold a grant after the file or the value is deleted, and gives a plugin the same empty answer for a missing file and for one it could not load. A file alone never approves, and one that denies stops sending even before Claude Code loads it. A file that cannot be read as a JSON object also stops sending, and so does a folder, a named pipe or a dead link in its place, or a dead link in place of `.claude`.

`.claude/settings.json` is read from the folder the session is on, so a session started in a subfolder or a git worktree uses that folder's file. When Claude Code reports that it reads the project's settings from another folder, the plugins use that one. `.claude/settings.local.json` is checked there, in the session's folder and at the top of the main working tree: any one of them can stop sending. If the session moves to another folder during the check, nothing is sent.

What the log says, never quoting a settings file:

- drift-fuse names the reason when a check could not be trusted: a file that cannot be read, a deleted grant, a move during the check or a failed call to Claude Code. It logs a reason once while it stays the same. It logs nothing for a project that has not opted in or that denies, for a turn dropped because the session moved, or for an approved project without a key.
- compaction-trigger logs when it takes the key out of the env and when it holds a compaction back, with the reason. It says nothing about consent when there was no key to take out and it goes on to request a native compaction.

**Moving between projects.** drift-fuse ties the task and each turn's paths and commands to the folder the session was on. When it sees a move, at a prompt or at the start or end of a turn, it drops the task and resets the fuse. Scoring starts again with the next prompt a person types, also after coming back. A turn that ends in another folder than it started in is not scored. compaction-trigger checks the project the session is on when it requests a compaction, and that compaction covers the whole conversation, including the part from an earlier folder.

The compaction plugin is upstream code and does not read `CC_TYPESAFE_PROJECT`: it sends wherever Claude Code enables it, with a key from its own `apiKey` option, the session env or the merged settings. Engine cannot stop that from inside the plugin. What Engine does:

- Setup never installs `engine-jev` or legacy `fast-jev-compaction`. `claude plugin install` has no disabled option and enables at the scope it installs to, so a setup interrupted between an install and a disable would leave a compaction sender enabled at user scope. The managed settings declare both `false` in `~/.claude/settings.json`, and any existing user-scope enablement for either plugin is held off with `claude plugin disable <id> --scope user` (before setup stores a key in legacy `fast-jev-compaction`). Claude Code compacts natively by default.
- When the legacy `fast-jev-compaction` marketplace checkout is not at the commit Engine reviewed, or setup cannot read its revision, setup warns, since a project install takes whatever the checkout holds. Claude Code cannot pin a marketplace to a commit. The check compares the checkout's commit only: it does not detect local file changes in the checkout, or the revision an existing install runs.
- Without the project's own consent, compaction-trigger takes `TYPESAFE_API_KEY` out of the session env and reads it back. It then requests a compaction only when fast-jev-compaction is off, both in the settings and, on Claude Code versions with that list, among the plugins the session has loaded. If the plugin is on, if that cannot be determined, or if the key is still in the env, it requests nothing and logs why. With consent, it checks again right before the request. It recognizes the plugin by the name `fast-jev-compaction`, from any marketplace; a fork under another plugin name cannot be detected.
- A manual `/compact` and Claude Code's own auto-compaction do not pass through compaction-trigger, so it cannot stop legacy `fast-jev-compaction`. If the legacy plugin is enabled without the project's consent, both send the conversation, with the key setup stores in `~/.claude/settings.json` or the plugin's own `apiKey`. Only turning the legacy plugin off prevents that.
- `bun src/setup.ts --status`, run in a project, reports its compaction state (`native`, `legacy active`, `restart required`, `unknown`, or `engine-jev` approved) from the settings files and Claude Code's plugin inventory (`claude plugin list --json`). Both `setup --status` and the SessionStart banner warn when legacy `fast-jev-compaction` is enabled at user scope, enabled without consent, or still active as a legacy sender to retire, or when overlapping legacy and `engine-jev` settings require a restart or `/reload-plugins`; `setup --status` additionally warns when the plugin inventory still shows legacy `fast-jev-compaction` loaded or cannot be read.

**Authorizing Jev in a project** uses Engine's verified `engine-jev@cc-settings` plugin (off by default, `defaultEnabled: false`) and requires project approval plus per-folder Touch ID confirmation on macOS. This is the state `setup --status` reports as `engine-jev`. Check the project's confidentiality terms first: `CC_TYPESAFE_PROJECT=1` also turns on drift scoring, which sends its own data (see the table above).

1. Run `bun src/setup.ts --status` in the project first. It should report third-party compaction off (`native`). If legacy `fast-jev-compaction` is enabled, follow [Migrating from fast-jev-compaction to engine-jev](#migrating-from-fast-jev-compaction-to-engine-jev) before turning on `engine-jev`. Ensure `TYPESAFE_API_KEY` is set in `~/.claude/settings.json` (`engine-jev` reads the key from user settings alone).

2. Install `engine-jev@cc-settings` from the project directory and enable both `CC_TYPESAFE_PROJECT=1` and `"engine-jev@cc-settings": true` in the project's own settings. Choose the scope deliberately:
   - `--scope project` records the enable in the committed `.claude/settings.json` (a shared team decision; each collaborator still confirms their own folder with Touch ID on macOS before anything is sent).
   - `--scope local` records it in `.claude/settings.local.json`, for this machine only. Use it, with `CC_TYPESAFE_PROJECT=1` in the same file, for an individual opt-in.

   ```sh
   claude plugin install engine-jev@cc-settings --scope project
   ```

   The project's files then hold both:

   ```json
   {
     "env": { "CC_TYPESAFE_PROJECT": "1" },
     "enabledPlugins": { "engine-jev@cc-settings": true }
   }
   ```

3. Start a Claude Code session in the folder, send a message, and run `/engine-jev on` to confirm that folder with Touch ID on macOS. Each git worktree is its own folder and needs its own confirmation.

Store a key in the plugin with `claude plugin configure fast-jev-compaction@fast-jev-compaction --values-stdin`, which reads `{"apiKey": "<your key>"}` as JSON on stdin (applies only to legacy `fast-jev-compaction` installs; `engine-jev` reads `TYPESAFE_API_KEY` from `~/.claude/settings.json` and has no plugin options). Have your existing credential manager write that JSON into the command's stdin. Never type the key into the command line itself: shell history keeps it, and other users can read process arguments.

**What the legacy upstream plugin does regardless.** Legacy `fast-jev-compaction` does not read `CC_TYPESAFE_PROJECT` and is deprecated. Wherever Claude Code enables it, it sends that project's conversations on each compaction with any key it holds. `setup --status` and the SessionStart banner warn on every active legacy state (global, unconsented, or legacy-active with `CC_TYPESAFE_PROJECT=1`). In an unconsented state compaction-trigger requests no compaction, so Engine does not cause a send, but manual `/compact` and Claude Code's own auto-compaction still send until the legacy plugin is turned off and the session restarts.

**Withdrawing.** See [Rollback](#rollback) below.

### Verbatim compaction with Jev

The plugin sends user and assistant messages and an abbreviated tool history to Jev. It asks which calls to keep and which results need their full text. It can prune calls or shorten their results while preserving the user's and assistant's exact wording. This helps retain constraints and decisions that a native summary may omit. Scoring is probabilistic. Claude Code uses native compaction on scoring failure, without a key, or when there is too little to prune.

### engine-jev

`engine-jev@cc-settings` compacts the way the section above describes, and checks consent itself. It answers `session.compact` for a manual `/compact`, an automatic compaction, one a plugin requests and a precomputed one. It never requests a compaction: `compaction-trigger` does that. Setup does not install it, and installing it does not enable it (`defaultEnabled` is `false`).

It sends only when all of this holds. Anything it cannot find out counts as a no.

- **The project approves it.** The project's own files set `"engine-jev@cc-settings": true` under `enabledPlugins` and `"CC_TYPESAFE_PROJECT": "1"` under `env`. Each is decided on its own: `.claude/settings.local.json` when it has a value, else `.claude/settings.json`. The files and the settings Claude Code has loaded must agree, by the rules in "How the plugins check" above. User settings, the shell and plugin options never count as approval. Neither does a project file that is the user's own settings file, as in a session on the home folder or through a link.
- **You confirmed this folder with Touch ID on this Mac.** See [Confirming a folder](#confirming-a-folder). Linux, Windows and a Mac without Touch ID always compact natively.
- **Nobody above the project refuses.** Any `CC_TYPESAFE_PROJECT` other than `"1"` in user, `--settings` or managed settings stops it, and so does any value but `true` for the plugin in `--settings` or managed settings. A `false` for the plugin in user settings does not, because installing it writes one there.
- **No organization data rule applies.** Claude Code must answer that there are none. A rule such as `zdr` or `hipaa`, one with an unfamiliar name, or no answer stops it.
- **`fast-jev-compaction` is off** in every settings scope, in the settings files on disk and among the plugins the session has loaded. An entry that cannot be read, or a Claude Code version that cannot list its plugins, counts as on. A `false` in the project does not make up for a `true` in user settings.
- **The key is in user settings, and the project supplies none.** A `TYPESAFE_API_KEY` in project or local settings stops it, whatever its value or the case of its name: it would choose whose TypeSafe account receives the conversation. A key only in the shell is not used, because Claude Code writes settings into the process env, where another project's key can stay after a move. Put yours in `~/.claude/settings.json` as `{ "env": { "TYPESAFE_API_KEY": "<your key>" } }`; setup writes it there when you give it one at its prompt.
- **It is the main conversation, watched from its first message, on one folder.** Consent belongs to a project, and a conversation that moved still holds what was said in the other folder. The plugin notes the folder and the newest row at both ends of every turn, and checks the folder whenever something joins the conversation, such as a `!` command between two turns. Two things can happen out of its sight. Claude Code unloads it in a project that does not enable it, and a new process that resumes a conversation loads it anew. A `/resume` or a rewind inside a running process does not reload it, but swaps in another conversation, or an older state of this one, with the note from then. Each time, it trusts the note only if no row came after the noted one. The row of a local command or a `!` command counts, so a conversation left after one compacts natively once resumed, and so does one that was rewound to a prompt that followed one, or that stayed in place because a swap was refused after engine-jev heard of it. After any other rewind a compaction can send right away, without a turn in between. After "Summarize from here" in this folder it can too, but a conversation left before its next turn compacts natively once resumed, because the noted row is gone. A summary made in another folder stands after the noted row, so it is never sent. The plugin starts that check over on `session.load`, before the swap and again right after it, and on `session.end`. If a plugin that runs ahead of engine-jev passes over its hooks for these on purpose, engine-jev may not learn that the process left a conversation. When that conversation is then resumed in the same process before a turn in another one, rows that a process without the plugin added to it meanwhile go unnoticed, and it can be sent. Conversations that compact natively until `/clear` or a new session: one that began before the plugin was loaded, that opened with a local command such as `/context`, that has been on two folders, or whose folder could not be noted. A subagent's transcript is never sent.

The check reads every setting, file and the confirmation afresh, before the key is looked up and again before every request, and refuses when any of them changes while it reads. A long conversation takes several requests, sent one after another, so a withdrawal stops the ones that have not left. Removing or replacing your key counts as one: every request needs `~/.claude/settings.json`, on disk and as loaded, to hold the key the compaction started with. The plugin has no options.

In every other case Claude Code compacts natively, as it would without the plugin. That includes a text that cannot be masked, such as a message or a tool input over 100,000 characters, a failed or refused request, one that takes over 10 seconds, a redirect, a malformed reply and a result less than 25% smaller. Nothing is retried. The conversation that stays is never masked or reworded.

#### Confirming a folder

A project's settings can only ask. Nothing leaves until `/engine-jev on` is typed at the terminal and you touch the sensor, once for each folder. Each git worktree is a folder of its own. While only that is missing, the transcript gets one line for each conversation that says so.

- **When it asks.** Only for `/engine-jev on` typed at this Mac's terminal, not over SSH, and only when everything else in the list above already allows a send. Claude or another program can open a session and type it too, so cancel a dialog you didn't ask for. Send a message first: a conversation that opens with a command always compacts natively. A cancelled dialog, or one left alone for 60 seconds, changes nothing and does not come back by itself.
- **What the dialog says.** The folder's full path in quotes, `api.typesafe.ai`, and what is sent. macOS names `osascript` as the program that asks, because the plugin uses it to reach Touch ID. Anything but plain ASCII in the path is spelt out, such as `\u{e9}` for é, so that two folders never look the same. A path over 120 characters, `/`, your home folder and any folder above it are refused.
- **What it covers.** The folder, not what is in it: another repository pulled into it stays confirmed. Moving the folder, replacing it or changing Macs asks again. A confirmed folder also counts in a session without the sensor, such as one over SSH or with the lid closed.
- **Where it is kept.** In the plugin's own store under `~/.claude/plugins/store/`, as the path, the folder's file ID and creation time, a hash of the Mac's hardware ID and the address. A record that is missing, damaged or for anything else counts as no confirmation.
- **Taking it back.** `/engine-jev off` deletes the record, and requests that have not left stay on this Mac. A program that kept a copy of the record could put it back. `"CC_TYPESAFE_PROJECT": "0"` under `env` in the project's `.claude/settings.local.json` is the refusal a restored record cannot undo.

Touch ID stops a project's settings, a scheduled prompt or Claude's use of the command from confirming a folder for you. It does not stop code you have already trusted: a project's hooks or plugins, or a shell command you allowed, can fake or write the confirmation. Such code could also read the conversation and send it itself. You trust a project's hooks and plugins when you accept Claude Code's trust question for its folder. A plugin that answers in place of the sensor cannot be detected, because it can also hide from the list of loaded plugins.

#### What it tells you

When a conversation can first be sent, the transcript gets one line that says so, names `api.typesafe.ai` and tells how to turn it off. The line comes when a turn starts, so a conversation that is resumed and compacted before its next turn can be sent without it. A reload, a resume or a rewind can repeat it. Every compaction that made a request leaves one line in the transcript that names `api.typesafe.ai` and says how it ended. The reason for one that sent nothing goes to the debug log. Neither names conversation text, a path or a key. `setup --status` and the session banner, which Claude reads and the person does not see, say when a project has turned the plugin on and that it sends only after Touch ID on this Mac, or that this is unknown because git failed or a file could not be read. They judge the user and project settings files by the rules the plugin applies to them, so a refusal in user settings reads as native. A file that cannot be read stops this plugin too, but reads as unknown, because `fast-jev-compaction` could still be on. They cannot see what only a session knows, such as a data rule or managed settings, they do not look for a key in user settings, and they do not say whether you confirmed the folder.

Limits to know before turning it on:

- Claude Code can precompute a compaction and then not use the result, for example when the conversation has moved on. The conversation was still sent.
- Messages and tool inputs about files outside the project, such as a folder added with `--add-dir`, go out on the session project's approval.
- A resumed conversation, in a new process or with `/resume` in a running one, compacts natively when anything joined after its last noted row. That covers a Claude Code killed during a turn, whatever folder the turn had moved to, and also a session closed right after a slash command.
- Masking recognizes credentials by their shape or by the name beside them. A secret with neither, such as a password in plain prose, leaves as written.

`bun test tests/engine-jev.test.ts` runs in CI. It checks that the project rules match those in compaction-trigger and drift-fuse, and that the registered handler sends nothing once approval ends between its first check and the request. `claude plugin test plugins/engine-jev` runs every rule above on Claude Code's own plugin host with a fake network and a fake sensor. No test raises a Touch ID dialog. CI has no Claude Code, so run that one by hand after a change.

#### Migrating from fast-jev-compaction to engine-jev

There is no automatic switch: Engine setup never installs or enables `engine-jev`, never copies keys into `engine-jev` (it has no plugin options and reads `TYPESAFE_API_KEY` from `~/.claude/settings.json`), and never translates legacy grants.

1. **Disable legacy `fast-jev-compaction` across every effective scope.** Set `"fast-jev-compaction@fast-jev-compaction": false` (and `false` for any copy from another marketplace by its own plugin id) in `~/.claude/settings.json`, `.claude/settings.json`, and `.claude/settings.local.json`. For a git worktree or subfolder, also set it to `false` in the main repository folder's `.claude/settings.local.json`. `engine-jev` refuses to send while any scope enables `fast-jev-compaction`, and `setup --status` and `SessionStart` report `restart required` if both are configured (`setup --status` also checks `claude plugin list --json` for still-enabled legacy entries).
2. **Restart existing sessions and verify legacy absence.** Restart running Claude Code sessions (or run `/reload-plugins`) so the loaded legacy plugin is dropped. Run `bun src/setup.ts --status` in the project and verify it reports `native` with no legacy or `restart required` warning.
3. **Opt the project into `engine-jev@cc-settings`.** Put `TYPESAFE_API_KEY` in `~/.claude/settings.json` (never in project or local settings), set `"CC_TYPESAFE_PROJECT": "1"` and `"engine-jev@cc-settings": true` in the project's `.claude/settings.json` or `.claude/settings.local.json`, install with `claude plugin install engine-jev@cc-settings --scope project` (or `--scope local`), start a session, send a message, and run `/engine-jev on` to confirm that folder with Touch ID on macOS.

#### Rollback

Return a project to native compaction immediately without ever rolling back to legacy `fast-jev-compaction`:

1. **Disable both senders locally.** Set both `"engine-jev@cc-settings": false` and `"fast-jev-compaction@fast-jev-compaction": false` (plus any copy from another marketplace by its own plugin id) under `enabledPlugins` in `.claude/settings.local.json` — and in a git worktree or subfolder, also in the main repository folder's `.claude/settings.local.json`. Run `/engine-jev off` in the session to delete the Touch ID confirmation record for that folder.
2. **Optional: withdraw all TypeSafe sending.** Set `"CC_TYPESAFE_PROJECT": "0"` under `env` in `.claude/settings.local.json` (note: that also disables TypeSafe drift scoring). Remove committed settings from `.claude/settings.json` only when withdrawing for the whole team.
3. **Restart and verify.** Restart existing sessions (or run `/reload-plugins`) so any loaded plugin is unloaded, run `bun src/setup.ts --status` to confirm `native`, and verify zero outbound requests to `api.typesafe.ai` on compaction. Never re-enable or roll back to legacy `fast-jev-compaction`.

## Tool Input

Claude Code passes tool parameters under `tool_input` in the JSON payload on stdin. Use `readToolInput()` from `src/lib/hook-runtime.ts` for `tool_input.command` on Bash and `tool_input.file_path` on Edit or Write. The Codex shim and Antigravity hook adapter also supply `TOOL_INPUT` and `TOOL_INPUT_<key>` as fallbacks for hooks without a valid stdin payload.

To use effort in a hook, read `effort.level` from the payload. Shell subprocesses also receive `CLAUDE_EFFORT`.

Bash-matched hooks also receive commands started by Monitor. A Claude Code 2.1.314 probe shows `tool_name: "Bash"` and the command under `tool_input.command`. A hook can block or ask on these commands. Approval and input rewrites have no effect.

## Hook Configuration Format

Set `matcher` on the group to select an event's matcher values, such as tool names. Set `if` on the action next to `command` to match permission rule patterns such as `Bash(bun add*) Bash(npm install*)`. Space-separated rules match any listed pattern. Claude Code ignores a group-level `if`, and CLI plugin commands can strip it when rewriting settings.

With `onFailure: "block"`, Claude Code blocks when a hook cannot start, times out, or exits unexpectedly. In Code Mode, an unexpected PreToolUse error lets the action through by default. The dispatcher needs the explicit setting for Bash so its safety checks fail closed. When an `mcp_tool` hook's server restarts or keeps dropping its connection, Claude Code retries the hook, so it may run twice (v2.1.354). Set `onFailure: "block"` to block the action if the retry also fails.

A `PreModelSwitch` timeout blocks the switch, even if the guard itself would allow it. `PostModelSwitch` is display-only and ignores decisions.

Use `PreSkillShellCommand` only on Claude Code 2.1.332 or later. Older versions open a dialog for settings that name the event. Prompt and agent actions block every command on this event. Use a supported command, HTTP, or MCP tool action. `deny`, `ask`, and `defer` prevent the inline shell command from running, and input rewrites have no effect.

When HTTP hooks run behind a corporate proxy with the Bash sandbox enabled, list each hook's host in `sandbox.network.allowedDomains`.

## Sync vs Async Behavior

Synchronous hooks run before Claude Code proceeds. Asynchronous hooks run in the background and cannot block an action.

Marker probes on Claude Code 2.1.220 show how to deliver context:

| Event | Mode | Plain stdout | `hookSpecificOutput.additionalContext` |
|---|---|---|---|
| `PreToolUse` | Sync | Silent | Reaches the model |
| `PostToolUse` | Sync | Silent | Reaches the model |
| `PostToolUse` | Async | Silent | Reaches the model |

Use `emitAdditionalContext` from `src/lib/hook-runtime.ts` for tool-event advice. Delivery on `PostToolUseFailure` needs its own probe before relying on it. Plain stdout from `SessionStart` reaches the model. `PostCompact` stdout becomes a user-only `userDisplayMessage`. To deliver context after compaction, use `SessionStart` with `source: "compact"`. Use a top-level `systemMessage` when the user alone should see a notice. Claude Code escapes `<system-reminder>` tags in hook output.

Claude Code validates `updatedInput` against the tool's schema. A replacement via `PostToolUse.hookSpecificOutput.updatedToolOutput` only changes what Claude sees after the tool runs. Built-in tools require their output shape. MCP output passes through without that check. Cowork cloud ignores output replacement on some tools, including `AskUserQuestion` and `ExitPlanMode`. On Bedrock, Vertex, Foundry, or with telemetry off, commands over a minute old that move to the background when a subagent has a message deliver an empty success with no output to `PostToolUse` hooks (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` avoids this by disabling background tasks; v2.1.352). See [PostToolUse decision control](https://code.claude.com/docs/en/hooks#posttooluse-decision-control).

## Configured Hooks

Command rows come from `config/40-hooks.json`. “Default” means the entry omits the timeout. Handler rows show the dispatcher’s internal matchers from `HANDLER_META` in `src/hooks/dispatch-handlers.ts`. Edit the purpose in `HOOK_DESCRIPTIONS` in `src/lib/hooks-doc.ts`, then run `bun run docs:hooks`.

### Dispatcher

The dispatcher reads stdin once and groups synchronous hooks into one process per event firing. Each handler can still run directly for tests, benchmarks, and the Codex plugin.

<!-- BEGIN AUTOGEN:hooks dispatcher -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `UserPromptSubmit` | None | None | No | 3 s | `src/hooks/dispatch.ts` `UserPromptSubmit` | None | Runs the prompt handlers in one process. |
| `PreToolUse` | `Bash` | None | No | 5 s | `src/hooks/dispatch.ts` `PreToolUse` | `block` | Runs the matching tool guards and advisory handlers. |
| `PreToolUse` | `Edit\|Write` | None | No | 5 s | `src/hooks/dispatch.ts` `PreToolUse` | None | Runs the matching tool guards and advisory handlers. |
| `PreToolUse` | `Agent\|Task` | None | No | 5 s | `src/hooks/dispatch.ts` `PreToolUse` | None | Runs the matching tool guards and advisory handlers. |
| `PostToolUse` | `Write\|Edit\|Agent\|Task\|EnterWorktree` | None | No | Default | `src/hooks/dispatch.ts` `PostToolUse` | None | Runs the matching handlers after a successful tool call. |
| `PostToolUse` | `Bash` | `Bash(git *)` | No | Default | `src/hooks/dispatch.ts` `PostToolUse` | None | Runs the matching handlers after a successful tool call. |

| Event | Handlers, in order |
|---|---|
| `UserPromptSubmit` | `cache-cold`, `quota-steer`, `escalate-model` |
| `PreToolUse` | `safety-net`, `freeze-guard`, `test-protect`, `spawn-cap`, `visual-proof`, `config-guard`, `linear-gate`, `sync-reminder`, `pre-edit-validate`, `knowledge-hint` |
| `PostToolUse` | `session-worktrees`, `post-edit`, `tool-cadence`, `promote-memory`, `escalate-acted` |

<!-- END AUTOGEN:hooks dispatcher -->

- A block takes precedence over a permission prompt or context. The first blocker supplies the reason. A `safety-net` block returns immediately so a later advisory handler cannot delay it.
- If `safety-net` fails to load or run, the dispatcher blocks. Other handler errors go to stderr and the remaining handlers can run. Unparseable stdin matches no tool.
- Handler deadlines share the dispatcher's time budget, with 400 ms reserved for the response. Synchronous subprocesses can hold up later handlers. `cache-cold` runs before the potentially slow Jev request, and `freeze-guard` runs before edit validation so validation cannot exhaust its budget.
- Asynchronous commands and commands gated by `if` run separately. Claude Code evaluates the filter. The fingerprint check also runs separately so it can load without dependencies.

### Session start and prompts

<!-- BEGIN AUTOGEN:hooks SessionStart SessionStart:resume|fork UserPromptSubmit PreModelSwitch:.*fable.*|.*mythos.* -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `PreModelSwitch` | `.*fable.*\|.*mythos.*` | None | No | 5 s | `src/hooks/model-switch-guard.ts` | None | Asks for confirmation on Fable or Mythos switches near the quota limit. |
| `SessionStart` | None | None | No | 3 s | `src/hooks/verify-hooks.ts` | None | Checks the installed hook fingerprint and reports safety-net overrides. |
| `SessionStart` | None | None | No | Default | `src/scripts/session-start.ts` | None | Reports memory and Git push setup and warms the TLDR index. |
| `SessionStart` | None | None | No | 2 s | `src/scripts/worktrees-stale.ts` `--session-start` | None | Hints when stale worktrees exceed 5 GiB apparent size. |
| `SessionStart` | None | None | No | 3 s | `src/hooks/agent-priority.ts` `priority` | None | Sets the Claude Code process nice value to at least 10. |
| `SessionStart` | None | None | Yes | 3 s | `src/hooks/codex-verify.ts` | None | Checks Codex CLI login for the statusline badge. |
| `SessionStart` | `resume\|fork` | None | No | 3 s | `src/hooks/cache-cold.ts` | None | Warns of a large cache write when a session resumes or forks. |

| Event | Handler matcher | Handler source | Purpose |
|---|---|---|---|
| `UserPromptSubmit` | None | `src/hooks/cache-cold.ts` | Warns before a prompt resends a large, uncached context. |
| `UserPromptSubmit` | None | `src/hooks/quota-steer.ts` | Suggests model routing based on rate-limit usage. |
| `UserPromptSubmit` | None | `src/hooks/escalate-model.ts` | Suggests switching to a Fable subagent after repeated failures. |

<!-- END AUTOGEN:hooks SessionStart SessionStart:resume|fork UserPromptSubmit PreModelSwitch:.*fable.*|.*mythos.* -->

SessionStart shows a hint when its cached scan for the current repository found more than 5 GiB of apparent size. A background scan refreshes missing or expired results for a later session. The cache lasts 15 minutes and the background scan has a 30-second budget. From this checkout, run `bun run worktrees:stale` for a full report, or pass `--root ~/Developer` to discover repositories up to four directories deep. The installed script can also run directly with `bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/scripts/worktrees-stale.ts"` from another repo.

The check uses local Git refs. It looks for merged branches, missing same-name remote tracking branches, detached or prunable worktrees, and commits older than 14 days (override with `--days N`). The scan requires `lsof` to check process working directories. It protects dirty, busy, locked, and git-cow spare worktrees, along with worktrees that contain another checkout. Build output sizes are included in the apparent total. APFS clones can share blocks, so actual space recovered can be smaller. Add `--json` for byte counts or `--remove` to remove the listed worktrees with Git and delete their merged branches.

On resume, Claude Code supplies `prompt_cache_likely_expired`, `context_tokens`, `seconds_since_last_response`, and `estimated_cache_write_usd`. The resume hook uses that estimate and leaves a marker to deduplicate the first prompt warning. The prompt hook estimates from the newest main-thread assistant entry in a bounded transcript tail. Slash commands skip that warning so `/clear` and `/handoff` can run without a redundant notice.

The delegation detector falls back to a local regex if Jev is unavailable or times out. On a sample of 1,102 prompts, the regex flagged 21 prompts with 10 correct detections. Jev at a 0.7 threshold flagged 83 with 53 correct detections. See the [per-project opt-in](#typesafe-what-is-sent-and-the-per-project-opt-in) before enabling scoring.

The session banner checks command exit codes to report Git transport without reading credentials. The fingerprint hook shows the user which checks an override lifts. Fingerprint warnings go to model context.

Claude Code runs `UserPromptSubmit` before it expands a slash command, so a block also stops the command's embedded shell lines. A skill's own frontmatter hook first runs on the prompt after the one that invokes the skill.

### Before tool execution

On macOS and Linux, the SessionStart priority hook walks up from the hook process to Claude Code and raises its nice value to 10 if it is lower. New subprocesses inherit that value, giving the user's apps more CPU time when they compete. On darky-body, export `CC_AGENT_PRIORITY=normal` before launching Claude Code to disable both hooks.

The Bash hook recognizes `next build`, `vite build`, `bun run build`, `bun test`, `bun run test`, `bun run typecheck`, `bun check`, `vitest`, `jest`, `tsc`, `cargo build`, `cargo test`, `cargo clippy`, `cargo check`, `cargo run`, `cargo nextest`, `dotnet` (`build`, `test`, `run`, `publish`, `pack`, `msbuild`, `vstest`), `xcodebuild`, `swift build`, `gradle` / `gradlew`, `playwright test`, and `apps-check.sh`. It counts live matching process trees owned by the current OS user across sessions and checks again every two seconds while the count is at or above `CC_AGENT_BUILD_CAP` (default 2). Simultaneous commands can see the same free slot. A process-list error or the configured deadline releases the command. The hook passes the original Bash input through to the existing permission checks. See the [agent hook environment overrides](settings-reference.md#agent-hook-environment-overrides).

<!-- BEGIN AUTOGEN:hooks PreToolUse:Bash PreToolUse:Edit PreToolUse:Edit|Write PreToolUse:Bash|Edit|Write PreToolUse:Agent|Task -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `PreToolUse` | `Bash` | `Bash(bun *) Bash(*/bun*) Bash(bunx *) Bash(npx *) Bash(*/npx*) Bash(cargo *) Bash(*/cargo*) Bash(dotnet *) Bash(*/dotnet*) Bash(xcodebuild *) Bash(*/xcodebuild*) Bash(swift *) Bash(*/swift*) Bash(gradle *) Bash(*/gradle*) Bash(*gradlew*) Bash(*apps-check.sh*) Bash(*vitest*) Bash(*jest*) Bash(*tsc*) Bash(*playwright*) Bash(next *) Bash(*/next*) Bash(vite *) Bash(*/vite*) Bash(env *) Bash(*/env*)` | No | 3630 s | `src/hooks/agent-priority.ts` `cap` | None | Waits for a build slot before a matching Bash command. |
| `PreToolUse` | None | `Bash(bun add*) Bash(bun install*) Bash(npm install*) Bash(pnpm add*) Bash(pnpm install*) Bash(yarn add*)` | No | Default | `src/scripts/check-docs-before-install.ts` | None | Reminds the agent to fetch docs before installing packages. |

| Event | Handler matcher | Handler source | Purpose |
|---|---|---|---|
| `PreToolUse` | `Bash` | `src/hooks/safety-net.ts` | Guards destructive commands, secret reads, and GitHub writes. |
| `PreToolUse` | `Edit\|Write` | `src/hooks/freeze-guard.ts` | Blocks edits outside the session's active freeze boundary. |
| `PreToolUse` | `Bash\|Edit\|Write` | `src/hooks/test-protect.ts` | Asks before recognized ways of disabling or deleting tests. |
| `PreToolUse` | `Agent\|Task` | `src/hooks/spawn-cap.ts` | Asks for confirmation when a session makes many Agent tool calls. |
| `PreToolUse` | `Bash` | `src/hooks/visual-proof.ts` | Requires visual proof in PR bodies when the branch changes design files. |
| `PreToolUse` | `Bash` | `src/hooks/config-guard.ts` | Asks before shell writes to MCP and plugin configuration. |
| `PreToolUse` | `Bash` | `src/hooks/linear-gate.ts` | Requires a Linear issue ID for PRs in mapped repositories. |
| `PreToolUse` | `Bash` | `src/hooks/sync-reminder.ts` | Reminds the agent about mapped targets missing from a commit. |
| `PreToolUse` | `Edit` | `src/hooks/pre-edit-validate.ts` | Checks that a file was read and the edit is appropriately sized. |
| `PreToolUse` | `Bash\|Edit\|Write` | `src/hooks/knowledge-hint.ts` | Shows cached team-knowledge notes relevant to the tool call. |

<!-- END AUTOGEN:hooks PreToolUse:Bash PreToolUse:Edit PreToolUse:Edit|Write PreToolUse:Bash|Edit|Write PreToolUse:Agent|Task -->

The permissions deny list is the security boundary. The safety net adds defense in depth. It asks when it cannot determine a push destination. GitHub organization rulesets also protect the default branch. See [Security](../SECURITY.md#enforcement-boundary-the-permissions-deny-list-not-safety-net) for limits.

Setup bakes approved personal safety-net overrides into the Bash dispatcher command. This makes the installed hook fingerprint cover the overrides and keeps environment variables or edits to the personal file from changing an active session's policy. Adding overrides requires terminal confirmation or `--accept-overrides`; `--migrate-only` refuses additions.

- `safety-net` asks before the `skills` CLI installs, updates or loads an agent skill, whichever program starts it, unless the whole command is in a plain form and every source is a local path or a GitHub repository whose owner is `benjitaylor`, `darkroomengineering`, `rauchg`, `typesafe-ai` or `vercel`. The question names the source and says when it is a website. A command that names no source (`skills install`, `skills update`, `skills sync`) always asks. Searching, listing and removing skills don't, unless the command pins a version older than 1.9. A folder or workspace named `skills` before `add` or `install` asks too. It applies with and without the Darkroom layer. To turn it off, add `skill-install-unknown-source` to your [personal overrides](../SECURITY.md#personal-overrides). See [Agent skill installs](./security-reference.md#agent-skill-installs) for the plain forms and for what it can't see.
- Antigravity shows a `safety-net` question in an interactive session and denies the command in a headless one. Codex accepts hook blocks but [does not support `ask`](https://developers.openai.com/codex/hooks). It can't show a question from a hook, so `src/scripts/codex-hook.ts` turns the question into a block that gives the reason. If `safety-net` itself fails, `onFailure: "block"` in `codex/hooks.json` still stops the command. See [What stops a command in Codex](codex.md#what-stops-a-command-in-codex).
- `config-guard` and `test-protect` ask for approval because legitimate setup and code removal can trigger them. Computed paths and indirect writes limit command inspection, and removing individual assertions may evade the test guard.
- `visual-proof` uses the local branch diff. Editing a PR by explicit number, URL, or branch gives it no reliable diff. It checks readable inline or file-based bodies. A screenshot hosted on the PR branch at `raw.githubusercontent.com` may return 404 until merge.
- `linear-gate` checks the local override first. It fetches the shared map at most once per command with the current GitHub account and accepts issue IDs from other known teams. If GitHub cannot provide the map within 1.5 seconds, only local entries apply. If Linear is unreachable, use `CC_SKIP_LINEAR=1` on the affected command.
- `sync-reminder` checks staged paths before a Bash `git commit`. It also checks paths named after `--` and tracked working-tree changes with `--all`. [Sync targets reference](./settings-reference.md#sync-targets)
- `spawn-cap` counts Agent tool calls individually, including parallel calls. Workflow script spawns bypass the tool. The hook asks because large workflows legitimately spawn many agents.

### Browser agent hooks

The [browser](../agents/browser.md) and [tester](../agents/tester.md) agents declare hooks in their frontmatter. They live outside `config/40-hooks.json` and `audit:hooks`. Plugin agents ignore frontmatter hooks, so the plugin agent list omits both agents.

The browser guard fails closed. With Chrome it checks the tools and URL parameters and confines file access to a private findings directory in the system temp directory. It asks before explicit local navigation and rejects URLs with credentials so the prompt displays the real host. The Chrome server also blocks requests to cloud metadata hosts.

Browsee is a fallback on macOS when Chrome is absent from `/Applications/Google Chrome.app`, the location the pinned Chrome server checks. Browsee uses the user's signed-in profile. A per-run ownership record, stored outside the agent's file access, restricts access to tabs the hook sees the agent open. Tabs opened by a page lack that ownership record. The URL check sees only the initial URL. Redirects, links, subresources, and DNS resolution can reach destinations outside that check. Browsee can also add tool parameters independently of the guard. Treat these checks as a tripwire. The tester's guard covers only its Browsee calls: its Chrome, `Read`, `Write` and Bash calls get none of these checks, and Browsee also asks before public hosts.

Claude Code runs the agent's `Stop` hook as `SubagentStop` before stopping its MCP servers. The browser hook requests a normal Chrome exit so the browser can commit profile writes before Puppeteer forcibly stops it. The hook skips signaling if it cannot identify a unique Chrome server for the session. On Windows Claude Code closes the server's stdin and the server closes Chrome over CDP. The tester's `--tabs-only` mode only cleans up tab records.

### After tool execution

<!-- BEGIN AUTOGEN:hooks PostToolUse:Write|Edit PostToolUse:Agent PostToolUse:Bash PostToolUse:Bash|Agent PostToolUse:Agent|Task|EnterWorktree PostToolBatch PostToolUseFailure -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `PostToolUse` | `Write\|Edit` | None | Yes | Default | `src/scripts/post-edit-tsc.ts` | None | Runs TypeScript checks after edits. |
| `PostToolUse` | `Bash` | None | Yes | 10 s | `src/scripts/log-bash.ts` | None | Writes a daily log of Bash commands with best-effort credential redaction. |
| `PostToolUseFailure` | None | None | No | 10 s | `src/scripts/post-failure.ts` | None | Logs tool failures and updates the escalation tallies. |
| `PostToolBatch` | None | None | Yes | 5 s | `src/scripts/ledger-record.ts` | None | Records file paths read or changed by the batch in the session ledger. |

| Event | Handler matcher | Handler source | Purpose |
|---|---|---|---|
| `PostToolUse` | `Agent\|Task\|EnterWorktree` | `src/hooks/session-worktrees.ts` | Tracks worktrees created by the session for cleanup. |
| `PostToolUse` | `Write\|Edit` | `src/scripts/post-edit.ts` | Formats edited files with the repo's own formatter (Biome or `bun fmt`) and reports SwiftLint violations in edited Swift files. |
| `PostToolUse` | `Bash\|Agent` | `src/hooks/tool-cadence.ts` | Reminds the agent to review queued subagent results. |
| `PostToolUse` | `Write\|Edit` | `src/hooks/promote-memory.ts` | Suggests sharing team-relevant project or feedback memory. |
| `PostToolUse` | `Agent` | `src/hooks/escalate-acted.ts` | Records when an agent acts on a model-escalation suggestion. |

<!-- END AUTOGEN:hooks PostToolUse:Write|Edit PostToolUse:Agent PostToolUse:Bash PostToolUse:Bash|Agent PostToolUse:Agent|Task|EnterWorktree PostToolBatch PostToolUseFailure -->

Treat Bash logs as sensitive. Redaction recognizes common credential forms and cannot guarantee arbitrary command text contains no secrets. Set `CLAUDE_LOG_RETENTION_DAYS` to change how long those logs stay on disk.

The ledger writes once per `PostToolBatch` so parallel calls do not race to append to the same file. The payload array is `tool_calls`, and its `tool_response` can include full file bodies. The ledger uses file paths only. In Claude Code 2.1.220, `PostToolUseFailure` carries its error as a top-level string in `error`.

### Compaction and stop

<!-- BEGIN AUTOGEN:hooks PreCompact PostCompact -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `PostCompact` | None | None | No | Default | `src/scripts/post-compact.ts` | None | Attaches the native compaction summary to the session's handoff. |
| `PreCompact` | None | None | No | Default | `src/scripts/handoff.ts` `create --from-hook` | None | Saves task state before compaction. |

<!-- END AUTOGEN:hooks PreCompact PostCompact -->

`PreCompact` output is capped at 10,000 characters. The handoff stays on disk and the hook prints its path. The `PostCompact` payload carries `compact_summary` in Claude Code 2.1.220. The hook attaches that summary to the handoff from the same session.

<!-- BEGIN AUTOGEN:hooks Stop -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `Stop` | None | None | No | 5 s | `src/hooks/ask-gate.ts` | None | Blocks a turn ending in a prose question that should use AskUserQuestion. |
| `Stop` | None | None | No | 300 s | `src/hooks/stop-gate.ts` | None | Runs an opt-in verification command on dirty worktrees before an autonomous session stops. |

<!-- END AUTOGEN:hooks Stop -->

`Stop` and `SubagentStop` accept `hookSpecificOutput.additionalContext` to feed context back to the model and keep the turn going.

`src/hooks/stop-gate.ts` is strictly operator opt-in so interactive sessions pay zero subprocess cost and an untrusted repository can never self-authorize commands on Stop. It activates only when `ENGINE_STOP_GATE=1` or `ENGINE_STOP_GATE_CMD` is set in the environment (for example by `swarm run`, Fleet, or `/goal`). When `ENGINE_STOP_GATE=1` is set without `ENGINE_STOP_GATE_CMD`, the repository's `.engine/policy.json` (or `.yaml`/`.yml`) can supply `stopGate: { enabled: true, command: [...], maxTries?, timeoutSec? }` (with `timeoutSec <= 270` to preserve 30 s headroom inside the 300 s hook deadline) or opt out with `stopGate: { enabled: false }`; if no `stopGate` block is configured, it falls back to `bun run proof --quick` (when `package.json` defines `proof`) or `bun run test` (when it defines `test`), and fails open if no check command is configured.

Before running any check, the Stop gate inspects `git status --porcelain` and exits `0` silently on a clean worktree so a red `main` never hijacks read-only or unrelated turns. On green it resets the session retry counter and exits `0` with empty stdout and stderr (required by Codex). On failure it tracks attempts under `os.tmpdir()` with `0o700` directories and `0o600` files (keyed by repository hash and sanitized `session_id`, never writing untracked files into the repo), redacts common secrets from command arguments and output before truncating, prints the failure tail to stderr, and exits `2` for up to `maxTries` attempts (default `3`, continuing through `stop_hook_active: true`). Once attempts exceed `maxTries`, it writes `<session>.failed.json` in that temp directory and exits `0` silently.

### Lifecycle events

<!-- BEGIN AUTOGEN:hooks SubagentStart SubagentStop TaskCreated TaskCompleted -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `SubagentStart` | None | None | Yes | 5 s | `src/scripts/swarm-log.ts` `start` | None | Logs the subagent spawn. |
| `SubagentStop` | None | None | Yes | 5 s | `src/scripts/swarm-log.ts` `stop` | None | Logs the subagent stop. |
| `TaskCreated` | None | None | Yes | 5 s | `src/scripts/swarm-log.ts` `task` | None | Logs the task creation. |
| `TaskCompleted` | None | None | Yes | 5 s | `src/scripts/swarm-log.ts` `complete` | None | Logs the task completion. |

<!-- END AUTOGEN:hooks SubagentStart SubagentStop TaskCreated TaskCompleted -->

<!-- BEGIN AUTOGEN:hooks Notification -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `Notification` | None | None | Yes | 10 s | `src/scripts/notify.ts` | None | Sends desktop notifications. |

<!-- END AUTOGEN:hooks Notification -->

Claude Code 2.1.295+ reports status via OSC 7501 in supporting terminals, including Programa.

<!-- BEGIN AUTOGEN:hooks SessionEnd -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `SessionEnd` | None | None | Yes | 70 s | `src/hooks/session-worktrees.ts` | None | Asks Programa to remove eligible worktrees created in this session. |
| `SessionEnd` | None | None | Yes | 30 s | `src/scripts/handoff.ts` `create --from-hook` | None | Saves task state at session end. |

<!-- END AUTOGEN:hooks SessionEnd -->

Cleanup considers worktrees the session creates through `EnterWorktree` or Agent isolation. It uses structured tool results to avoid guessing paths from text or from the session's starting directory. It delegates eligibility to Programa, which protects dirty worktrees, worktrees with ignored `.env` files, open workspaces, and running processes. Missing or incompatible Programa leaves the worktrees in place. Set `CC_SESSION_WORKTREE_CLEANUP_ENABLED=false` in settings `env` to disable tracking and cleanup.

### WorktreeCreate / WorktreeRemove

<!-- BEGIN AUTOGEN:hooks WorktreeCreate WorktreeRemove -->

| Event | Matcher | `if` filter | Async | Timeout | Source and arguments | `onFailure` | Purpose |
|---|---|---|---|---|---|---|---|
| `WorktreeCreate` | None | None | No | 180 s | `src/hooks/worktree-cow.ts` `create` | None | Creates a copy-on-write worktree. |
| `WorktreeRemove` | None | None | No | 60 s | `src/hooks/worktree-cow.ts` `remove` | None | Removes a discarded worktree. |

<!-- END AUTOGEN:hooks WorktreeCreate WorktreeRemove -->

Full setup enables the worktree hooks on macOS and Linux. Windows uses native worktrees.

The create hook honors `worktree.baseRef` and clones clean files that match the target commit on filesystems that support copy-on-write. Git verifies the cloned files and checks out the rest. The hook clones `node_modules` at the root and in workspace directories when the corresponding lockfiles match byte for byte. If cloning fails, it falls back to `git worktree add`.

The hook reserves stdout for the final path, refuses symlinked worktree parents, and copies `.worktreeinclude` files only within the worktree. The remove hook operates on registered, unlocked worktrees in the managed directory. Claude Code does not fire `WorktreeRemove` when an isolated subagent finishes, so session cleanup uses the recorded worktree paths.

## Adding New Hooks

Use `src/lib/hook-runtime.ts` to read stdin, emit context, and keep hook state. For a synchronous handler on `UserPromptSubmit`, `PreToolUse`, or `PostToolUse`, export `main(io: HookIO)`, add its metadata and loader to the dispatcher, and check that the entry's matcher and timeout cover it. For an async or filtered command, add an entry to `config/40-hooks.json`. Quote the installed script path. A dispatched handler blocks with `io.block(reason)` and asks for approval with `io.ask(reason)`; calling `process.exit` would end the shared dispatcher before it answers. Only a standalone command uses exit 2 to block a PreToolUse call.

Run the hook with a representative JSON payload on stdin, then trigger it in Claude Code to check the actual result. Run `bun run docs:hooks` to update the tables.

## Debugging Hooks

`claude --debug` reports the command, plugin, outcome, and duration for completed command hooks. Use `bun run hooks:bench` for offline synchronous-hook timings. The following files help trace events:

| File | Contents |
|---|---|
| `~/.claude/hooks.log` | General hook output |
| `~/.claude/swarm.log` | Agent and task activity |
| `~/.claude/sessions.log` | Session events |
| `~/.claude/logs/tool-failures.log` | Tool failures |
| `~/.claude/safety-net.log` | Safety-net blocks |
| `~/.claude/logs/bash-*.log` | Daily Bash command logs |
