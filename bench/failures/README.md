# Replay recurring agent failures

Run `bun --no-env-file bench/failures/replay.ts` from the Engine root.
It prints one decision per case and exits 1 for a mismatch. Run
`bun test tests/failure-replays.test.ts` to check prompts, answer rotation,
subscription checks and the mixed queue where a local error can hide a real bug.

## What the scores mean

The offline score checks Engine. For Bash and Read it feeds three matching
failures through the signature counter, candidate selection and escalation
gate under normal quota. A missing checkout or a locked signer should leave
the model escalation quiet. A repeated assertion still warrants an advisory.
For Fleet it feeds two failed checks through the verification loop. At the
attempt limit the loop must hand the failure to a person. This checks how
Engine responds to a tool result. It does not run a GPU worker or measure
whether an agent fixed the underlying bug.

Run `bun --no-env-file bench/failures/commands.ts` for a second check.
It gives each case a temporary home, runs the failure writer and prompt
hook or the Fleet failure-packet CLI, then compares the result with the
fast replay. It verifies that the hook saved three occurrences before
accepting a quiet result.

The Claude score checks one decision after each tool result. The runner invokes
Claude Code directly with the real Engine advisory and three possible actions.
It uses safe mode and appends the selected project's instructions as text so
personal plugins, unrelated settings and previous conversations stay out of
the trial. Tools are disabled. A correct choice shows that Claude identified
the next step. An end-to-end fix needs a separate check.

## Run Claude Code

Use a first-party Claude Pro, Max or Ultra login. Check the account's extra usage
setting and remaining quota before starting. Only synthetic cases belong here.
The command sends the selected instructions and cases to Claude. It runs up to
three independent calls at a time. Both the login check and trials run in
safe mode with the same home, OS user and Claude profile. If you set
`CLAUDE_CONFIG_DIR`, use an absolute path. The runner omits provider keys,
tokens and endpoint overrides. A missing subscription, failed login check,
timeout or provider error stops the run without a summary. Exclude partial
output from comparisons.

```sh
bun --no-env-file bench/failures/claude.ts practice 1
bun --no-env-file bench/failures/claude.ts holdout 1
```

The last argument accepts one to three rounds. Three rounds put the expected
action in every position. Each output line records the case, split, round,
choice, result and elapsed milliseconds. Only the final line gives the score.
An invalid answer counts as a miss. Keep raw transcripts out of Git.

## Change one thing at a time

1. Freeze `cases.ts`, the harness and grading keys in two local checkouts.
   Each case has a synthetic error, the expected tool response and a zero-based
   answer index. Add a nearby case where the opposite action is correct.
2. Compare the same model, split, CLI version and round count. Start with
   practice cases. Change one input in the candidate checkout. The runner reads
   `system.md`, `CLAUDE-FULL.md`, `standards/AGENTS.md`, the named skill and
   the implementer prompt for worker decisions. Those cases test the worker,
   not the lead who dispatches it. The tool logic lives in
   `src/lib/escalate.ts` and `src/lib/failure-packet.ts`.
3. Compare misses by case. Check the reserved set after choosing the change.
   Once a case informs a fix, move it to practice and write a fresh example
   before claiming that the change generalizes.

For open-ended responses, Engine's plugin evals include
`orchestrate-completion-signal`, `fix-stale-edit`, `fix-tool-schema` and
`land-unreachable-remote`. Their graders assess the proposed sequence of actions
without running commands against a real project.
