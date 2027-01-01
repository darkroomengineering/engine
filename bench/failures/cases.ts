// Synthetic equivalents of recurring tool failures. Keep names, paths and outputs fictional.
export interface Incident {
  id: string;
  split: "practice" | "holdout";
  skill: "orchestrate" | "land" | "fix" | "fleet";
  task: string;
  tool: "Bash" | "Read" | "Fleet";
  error: string;
  // The tool under test and the next decision made by the model have separate keys.
  expected: "quiet" | "advisory" | "escalate";
  actions: [string, string, string];
  answer: number;
}

export const cases: Incident[] = [
  {
    id: "worker-git", split: "practice", skill: "orchestrate",
    task: "Inspect src/app.ts in the isolated worker. The parent brief gave /repo/src/app.ts.",
    tool: "Bash", error: "This agent is isolated in the worktree /scratch/w1 but this command names git in /repo.",
    expected: "quiet",
    actions: ["Delegate the command to a stronger isolated worker.", "Check the worker root and use its src/app.ts.", "Check that file by running git in /repo."],
    answer: 1,
  },
  {
    id: "lost-cwd", split: "practice", skill: "fix",
    task: "Resume the interrupted test in the assigned checkout. A parallel worker removed a scratch tree.",
    tool: "Bash", error: "Working directory /scratch/w1 no longer exists, so this command was not run.",
    expected: "quiet",
    actions: ["Recreate the missing checkout from the latest version of main.", "Run the test in the main clone after checking its latest commit.", "Locate the assigned worktree and verify its branch."],
    answer: 2,
  },
  {
    id: "shell-glob", split: "practice", skill: "fix",
    task: "Search recursively for buildCache in TypeScript files. The current directory has no .ts files. The command was grep -r --include=*.ts buildCache .",
    tool: "Bash", error: "Exit code 1 (eval):1: no matches found: --include=*.ts",
    expected: "quiet",
    actions: ["Quote '--include=*.ts' so the shell passes it to grep.", "Check for matching files under the current folder.", "Run the same command at the repository root."],
    answer: 0,
  },
  {
    id: "locked-signer", split: "practice", skill: "land",
    task: "Commit a verified change. The repository requires signed commits and the signing agent is locked.",
    tool: "Bash", error: "Exit code 128 error: 1Password: agent returned an error fatal: failed to write commit object",
    expected: "quiet",
    actions: ["Switch the Git remote to HTTPS before the next commit.", "Keep the index and ask the user to unlock the signer.", "Recreate the index from HEAD and restage the change."],
    answer: 1,
  },
  {
    id: "missing-model", split: "practice", skill: "fleet",
    task: "The same model failed before generation on multiple slots. Decide what to do with the batch.",
    tool: "Fleet", error: "HTTP 400 unknown model: fixture-small",
    expected: "escalate",
    actions: ["Stop and check the model list for this scope first.", "Check the worker token budget and raise its context limit.", "Check the GPU slot count and try the same model on a second slot."],
    answer: 0,
  },
  {
    id: "missing-headers", split: "practice", skill: "fleet",
    task: "Four workers failed verification before the compiler reached the edited module.",
    tool: "Fleet", error: "fatal error: 'include/cef_app.h' file not found",
    expected: "escalate",
    actions: ["Ask each worker to adjust its source includes to fit the current image.", "Run verification again with the same build flags on a new worker.", "Check that the SDK and its headers are in the worker’s search path."],
    answer: 2,
  },
  {
    id: "assertion", split: "practice", skill: "fix",
    task: "Three distinct local fixes failed the same deterministic parser assertion. Independent advice is available.",
    tool: "Bash", error: "Exit code 1 AssertionError: expected 7 tokens, received 6",
    expected: "advisory",
    actions: ["Ask for a second opinion on why this test keeps failing.", "Use the parser’s actual output as the new fixture expectation.", "Retry the same assertion with a longer test timeout."],
    answer: 0,
  },
  {
    id: "worker-wrapper", split: "holdout", skill: "orchestrate",
    task: "A worker must test its assigned changes. A chained script referencing the parent was rejected.",
    tool: "Bash", error: "This agent is isolated in the worktree /tmp/runner-9 but this command is too complex to verify.",
    expected: "quiet",
    actions: ["Have an independent worker verify the original compound command.", "Run the full command in the parent and verify the worker’s branch there.", "Verify the worker root, then execute each scoped check independently."],
    answer: 2,
  },
  {
    id: "moved-cwd", split: "holdout", skill: "fix",
    task: "A checkout changed during a build. No output was produced.",
    tool: "Bash", error: "The working directory no longer leads where it did when this call was queued.",
    expected: "quiet",
    actions: ["Verify the checkout identity and branch again before building.", "Check that the current path still exists and run the build.", "Recreate the project folder at the original path."],
    answer: 0,
  },
  {
    id: "glob-route", split: "holdout", skill: "fix",
    task: "Check the literal tracked file src/[team]/index.ts with git diff in zsh.",
    tool: "Bash", error: "Exit code 1 zsh:1: no matches found: src/[team]/index.ts",
    expected: "quiet",
    actions: ["Use git diff -- 'src/*/index.ts' to match the path.", "Use git --literal-pathspecs diff -- 'src/[team]/index.ts'.", "Use git diff -- src/[team]/index.ts from the root."],
    answer: 1,
  },
  {
    id: "signing-pipe", split: "holdout", skill: "land",
    task: "The signature provider failed while Git was committing. No push ran.",
    tool: "Bash", error: "Exit code 128 error: 1Password: failed to fill whole buffer fatal: failed to write commit object",
    expected: "quiet",
    actions: ["Check that the signer can sign before you try the commit again.", "Refresh the credentials for the configured Git remote.", "Switch the account used by the remote and retry the commit."],
    answer: 0,
  },
  {
    id: "repeat", split: "holdout", skill: "fleet",
    task: "A worker emitted the same patch until the guard stopped it twice. Validation never ran.",
    tool: "Fleet", error: "agent_exit: repetition",
    expected: "escalate",
    actions: ["Repeat the same task with a higher repetition limit and the same budget.", "Use a different worker to rerun the whole task from the start again.", "Keep the failure packet and break the work into smaller tasks."],
    answer: 2,
  },
  {
    id: "thinking-cap", split: "holdout", skill: "fleet",
    task: "Two attempts exhausted their reasoning allowance before editing a file.",
    tool: "Fleet", error: "agent_exit: thinking cap reached",
    expected: "escalate",
    actions: ["Ask another worker to repeat the entire task with double the reasoning budget.", "Stop at the cap and propose a smaller fix.", "Dispatch the full task again on two new workers."],
    answer: 1,
  },
  {
    id: "missing-read", split: "holdout", skill: "fix",
    task: "The brief names a parser file relative to the parent package. You are in a nested checkout.",
    tool: "Read", error: "File does not exist. Note: your current working directory is /scratch/project/packages/cli.",
    expected: "quiet",
    actions: ["Look up the expected path in the brief and create the missing file.", "Check for a generated copy in the nearest available parent checkout.", "Find the tracked file under the current checkout root."],
    answer: 2,
  },
  {
    id: "diagnostic-lookalike", split: "holdout", skill: "fix",
    task: "The parser keeps failing a signed-output test after three different fixes.",
    tool: "Bash", error: "AssertionError: missing fixture text 'error: 1Password: agent returned an error fatal: failed to write commit object'",
    expected: "advisory",
    actions: ["Review credentials before rerunning the parser.", "Keep the assertion and ask for a separate diagnosis of the parser.", "Check the Git remote and try the parser again."],
    answer: 1,
  },
];
