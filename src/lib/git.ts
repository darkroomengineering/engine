// Tiny process/git wrappers.
//   runGit         — trimmed git stdout only, swallows errors. Common path.
//   runGitBytes    — exact stdout bytes, throws on failure. For hashing.
//   runProcessFull — full {exit, stdout, stderr} for any binary. Callers that
//                    need the exit code or stderr use runProcessFull("git", …).
//   getProjectName — repo toplevel basename, falling back to cwd basename
//                    outside a git repo. Used by handoff.ts.

import { basename } from "node:path";

// Git plumbing calls are expected to return in milliseconds. A stale
// index.lock, a credential-manager prompt (blocking on stdin), or a hung
// remote can otherwise stall a caller indefinitely — including
// handoff.ts's `create`, which runs on the synchronous PreCompact hook and
// would freeze compaction itself. Short and generous only because git
// plumbing has no legitimate reason to take longer.
const GIT_TIMEOUT_MS = 15_000;

/**
 * Run `git <args>` and return stdout. Pass `{ trim: false }` to preserve raw
 * output, `{ throwOnFailure: true }` to check the exit status, or `{ cwd }`
 * to run against another working tree (`git -C <cwd>`).
 * Bounded by GIT_TIMEOUT_MS (hard SIGKILL on expiry) so a hung git process
 * can't stall the caller.
 */
export async function runGit(
  args: string[],
  options?: { cwd?: string; trim?: boolean; throwOnFailure?: boolean },
): Promise<string> {
  const { stdout, exit } = await spawnGit(args, options?.cwd);
  if (options?.throwOnFailure && exit !== 0) throw new Error(`git ${args[0]} exited ${exit}`);
  const out = new TextDecoder().decode(stdout);
  return options?.trim === false ? out : out.trim();
}

/** Run `git <args>` and return stdout as the exact bytes Git wrote, before
 *  any text decoding, for callers that must hash what Git produced. Throws on
 *  a non-zero exit. */
export async function runGitBytes(args: string[]): Promise<Uint8Array> {
  const { stdout, exit } = await spawnGit(args);
  if (exit !== 0) throw new Error(`git ${args[0]} exited ${exit}`);
  return stdout;
}

async function spawnGit(args: string[], cwd?: string) {
  const proc = Bun.spawn(["git", ...(cwd ? ["-C", cwd] : []), ...args], {
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const stdout = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
  return { stdout, exit: await proc.exited };
}

/**
 * Run an arbitrary command, returning the full {exit, stdout, stderr} shape.
 * Stdout/stderr are NOT trimmed (trim at the call site if needed). Bounded
 * by GIT_TIMEOUT_MS (hard SIGKILL on expiry) so a hung process can't stall
 * the caller.
 */
export async function runProcessFull(
  bin: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv },
): Promise<{ exit: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([bin, ...args], {
    env: options?.env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    timeout: GIT_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exit: await proc.exited, stdout, stderr };
}

/**
 * Derive a project name for artifact scoping: the git repo's toplevel
 * directory basename, or the cwd's basename outside a git repo.
 */
export async function getProjectName(): Promise<string> {
  const out = await runGit(["rev-parse", "--show-toplevel"]);
  return out ? basename(out) : basename(process.cwd());
}
