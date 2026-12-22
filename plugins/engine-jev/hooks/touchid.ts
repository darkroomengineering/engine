// The Touch ID dialog, and the other macOS programs the plugin runs. Each runs by
// its full path, from "/", with an empty env: settings a project commits can set
// PATH and any other variable, and `env` in $.process.run can add one but not clear
// it. The script is fixed, and what it shows is an argument, never part of it.
//
// Another plugin that hooks process.run can answer in place of the sensor. Nothing
// here can tell: see docs/hooks-reference.md "engine-jev".

export type ProcessEngine = {
  process: {
    run: (argv: readonly string[], init: { cwd: string; timeoutMs: number }) => Promise<{ exitCode: number; stdout: string }>;
  };
};

/** How long the dialog may stay up. Then its script is killed, which is a no. */
const TOUCH_TIMEOUT_MS = 60_000;
export const OSASCRIPT = "/usr/bin/osascript";

/** Runs a program and answers what it printed. */
export async function runClean($: ProcessEngine, argv: readonly string[], timeoutMs = 5_000): Promise<string> {
  const { exitCode, stdout } = await $.process.run(["/usr/bin/env", "-i", ...argv], { cwd: "/", timeoutMs });
  if (exitCode !== 0) throw new Error("the program failed");
  return stdout;
}

/** The longest folder name allowed, spelt out as `shown` does. A longer one is refused,
 *  never cut short. It is chosen so that the dialog can show it whole, which is still
 *  to be confirmed on a real dialog. */
export const MAX_SHOWN = 120;

/**
 * A path as the dialog shows it: quoted, in plain ASCII. Two paths never look the
 * same. Accented and look-alike letters, line breaks, direction marks and the second
 * of two spaces are spelt out as `\u{…}`.
 */
export function shown(path: string): string {
  const spelt = [...path].map((letter, at, all) => {
    if (letter === "\\" || letter === '"') return `\\${letter}`;
    const isPlain = letter >= " " && letter <= "~" && !(letter === " " && all[at - 1] === " ");
    return isPlain ? letter : `\\u{${letter.codePointAt(0)?.toString(16)}}`;
  });
  return `"${spelt.join("")}"`;
}

// Policy 1 takes a fingerprint and nothing else. An earlier touch is not reused, and
// without a fallback title there is no password button. The deadline ends a script
// whose Claude Code has gone.
export const SCRIPT = `function run([text, nonce]) {
  ObjC.import("LocalAuthentication");
  const context = $.LAContext.alloc.init;
  context.touchIDAuthenticationAllowableReuseDuration = 0;
  context.localizedFallbackTitle = "";
  let ok;
  context.evaluatePolicyLocalizedReasonReply(1, text, (answer) => { ok = answer === true || answer === 1; });
  const deadline = Date.now() + 90000;
  while (ok === undefined && Date.now() < deadline) {
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));
  }
  context.invalidate;
  return JSON.stringify({ nonce, ok: ok === true });
}`;

/** Raises the dialog for `path` once, and answers whether a finger was accepted. */
export async function askTouchId($: ProcessEngine, path: string): Promise<boolean> {
  const nonce = crypto.randomUUID();
  // macOS puts `"osascript" is trying to` before it, and a period after.
  const text = `let engine-jev send conversations from the folder ${shown(path)} to api.typesafe.ai when they compact: your messages, Claude's replies, and the names and inputs of tools`;
  const printed = await runClean($, [OSASCRIPT, "-l", "JavaScript", "-e", SCRIPT, text, nonce], TOUCH_TIMEOUT_MS).catch(() => "");
  return printed === `${JSON.stringify({ nonce, ok: true })}\n`;
}
