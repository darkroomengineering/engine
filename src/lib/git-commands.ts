// Shared shell-command parser helpers for `git add` / `git commit` hooks.
// Kept outside any Darkroom-only hook so Core hooks like `sync-reminder` do
// not import from `linear-gate`.

import { parseShellCommand, scanShell, splitPipes } from "./hook-command.ts";

const GIT_OPTS_WITH_VALUE = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace"]);

/** Each `git add` or `git commit` with its arguments and ordered `-C` options. */
export function* gitCommands(command: string): Generator<{
  subcommand: "add" | "commit";
  args: string[];
  chdirs: string[];
}> {
  for (const seg of scanShell(command).segments) {
    for (const stage of splitPipes(seg.clean)) {
      const { word, args } = parseShellCommand(stage);
      if (word !== "git") continue;
      const chdirs: string[] = [];
      let i = 0;
      for (let arg = args[i]; arg?.startsWith("-"); arg = args[i]) {
        const dir = args[i + 1];
        if (arg === "-C" && dir) chdirs.push(dir);
        i += GIT_OPTS_WITH_VALUE.has(arg) ? 2 : 1;
      }
      const subcommand = args[i];
      if (subcommand === "add" || subcommand === "commit") {
        yield { subcommand, args: args.slice(i + 1), chdirs };
      }
    }
  }
}

/** The arguments to each `git commit` in a Bash command, past git's global options. */
export function* gitCommitArgs(command: string): Generator<string[]> {
  for (const { subcommand, args } of gitCommands(command)) {
    if (subcommand === "commit") yield args;
  }
}

/** True when a Bash command runs `git commit`, past git's global options. */
export function hasGitCommit(command: string): boolean {
  return !gitCommitArgs(command).next().done;
}
