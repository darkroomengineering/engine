// Interactive prompts — port of lib/prompts.sh.
//
// Uses node:readline/promises (built into Bun) for a yes/no confirm rather than
// pulling @inquirer/confirm and its ~10-package transitive tree for a single
// prompt. Falls back to defaults when stdin isn't a TTY (CI, piped input).

import { createInterface } from "node:readline/promises";

export function isInteractive(): boolean {
  return process.stdin.isTTY === true;
}

/** Secret prompt: one line from a TTY with echo off, so the value never lands
 *  in terminal scrollback. Uses the same readline path as promptYn (raw-mode
 *  stdin under Bun does not reliably deliver keystrokes); echo is switched off
 *  with `stty -echo` for the duration and restored in every exit path. Returns
 *  "" when stdin is not a TTY, on Enter with no input, on Ctrl+C, or Ctrl+D. */
export async function promptSecret(message: string): Promise<string> {
  if (!isInteractive()) return "";
  const stty = (mode: "-echo" | "echo") => {
    try {
      Bun.spawnSync(["stty", mode], { stdin: "inherit", stdout: "ignore", stderr: "ignore" });
    } catch {
      // stty missing (Windows): the prompt still works, only echoed.
    }
  };
  // terminal:false keeps readline out of raw mode: in terminal mode readline
  // echoes keystrokes itself, which defeats `stty -echo`. Without terminal mode
  // Ctrl+C raises SIGINT on the process, so it is caught here and mapped to
  // "skip" instead of ending the install.
  const rl = createInterface({ input: process.stdin, terminal: false });
  const ac = new AbortController();
  const onSigint = () => ac.abort();
  process.once("SIGINT", onSigint);
  process.stdout.write(message);
  stty("-echo");
  try {
    return (await rl.question("", { signal: ac.signal })).trim();
  } catch {
    return "";
  } finally {
    stty("echo");
    process.off("SIGINT", onSigint);
    rl.close();
    process.stdout.write("\n");
  }
}

export class PromptInterrupted extends Error {
  constructor() {
    super("Setup canceled at the confirmation prompt.");
  }
}

/** Only Enter accepts the displayed default. Both yes and no can change saved choices. */
export async function promptYn(message: string, defaultYes = true): Promise<boolean> {
  if (!isInteractive()) return defaultYes;
  if (process.stdin.readableEnded || process.stdin.destroyed) throw new PromptInterrupted();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // Closing readline alone does not settle a pending question on every runtime.
  const ac = new AbortController();
  const interrupt = () => ac.abort();
  rl.once("SIGINT", interrupt);
  rl.once("close", interrupt);
  process.stdin.once("close", interrupt);
  try {
    const hint = defaultYes ? "(Y/n)" : "(y/N)";
    const answer = (await rl.question(`${message} ${hint} `, { signal: ac.signal }))
      .trim()
      .toLowerCase();
    if (answer === "") return defaultYes;
    return answer === "y" || answer === "yes";
  } catch (err) {
    if (ac.signal.aborted) throw new PromptInterrupted();
    throw err;
  } finally {
    process.stdin.off("close", interrupt);
    rl.close();
  }
}
