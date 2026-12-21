// rsrc (github.com/SamuelZ12/research-sources) reads X, Reddit, RedNote,
// Hacker News, YouTube, LinkedIn and App Store pages for agents; the
// research-sources skill drives it. Setup offers a uv install pinned to a
// reviewed commit, and moves a uv install from any other commit to it.

import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { info, progressOk, warn } from "./colors.ts";
import type { Profile } from "./light-profile.ts";
import { isPlainObject } from "./merge-keyed.ts";
import { CLAUDE_DIR, isWindows } from "./platform.ts";
import { isInteractive, promptYn } from "./prompts.ts";

// The upstream commit a security review approved. Bumping it needs a fresh
// security review of the new commit. skills/research-sources/ and
// docs/install.md repeat it; tests/rsrc.test.ts fails when they disagree.
export const RSRC_COMMIT = "2394fc608b956dcd0251022fa181a072172d422c";
const REPO = "https://github.com/SamuelZ12/research-sources";
export const RSRC_INSTALL = ["uv", "tool", "install", `git+${REPO}@${RSRC_COMMIT}`] as const;
const INSTALL_LINE = RSRC_INSTALL.join(" ");
const READS = "X, Reddit, RedNote, Hacker News, YouTube, LinkedIn and App Store pages";
const QUESTION = `Install rsrc so agents can read ${READS}?`;

/** Where `uv tool install` puts executables, which a hook's PATH often lacks. */
function uvToolBinDir(home: string): string {
  return process.env.UV_TOOL_BIN_DIR || join(home, ".local", "bin");
}

export function findRsrc(
  path: string = process.env.PATH ?? "",
  home: string = homedir(),
): string | null {
  return Bun.which("rsrc", { PATH: path }) ?? Bun.which(join(uvToolBinDir(home), "rsrc"));
}

async function rsrcState(): Promise<"missing" | "current" | "outdated" | "unknown"> {
  const executable = findRsrc();
  if (!executable) return "missing";
  const data = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const tools = process.env.UV_TOOL_DIR || join(data, "uv", "tools");
  try {
    // A receipt can outlive its link or belong to a tool shadowed on PATH.
    const dir = join(tools, "research-sources");
    const [active, managed] = await Promise.all([
      realpath(executable),
      realpath(join(dir, "bin", "rsrc")),
    ]);
    if (active !== managed) return "unknown";
    const receipt = join(dir, "uv-receipt.toml");
    const parsed: unknown = Bun.TOML.parse(await readFile(receipt, "utf8"));
    if (!isPlainObject(parsed)) return "unknown";
    const tool = parsed.tool ?? parsed;
    if (!isPlainObject(tool) || !Array.isArray(tool.requirements)) return "unknown";
    const requirement: unknown = tool.requirements.find(
      (entry: unknown) => isPlainObject(entry) && entry.name === "research-sources",
    );
    if (!isPlainObject(requirement) || typeof requirement.git !== "string") return "unknown";
    const prefix = `${REPO}?rev=`;
    if (!requirement.git.startsWith(prefix)) return "unknown";
    const commit = requirement.git.slice(prefix.length);
    if (!/^[0-9a-f]{40}$/.test(commit)) return "unknown";
    return commit === RSRC_COMMIT ? "current" : "outdated";
  } catch {
    return "unknown";
  }
}

/** uv on PATH, or in ~/.local/bin where its standalone installer puts it. */
function findUv(path: string = process.env.PATH ?? "", home: string = homedir()): string | null {
  return Bun.which("uv", { PATH: path }) ?? Bun.which(join(home, ".local", "bin", "uv"));
}

// `stateDir` holds the decline marker: ~/.claude, or Codex's home on a Codex-only
// install, which must not create ~/.claude.
function declinedFile(stateDir: string): string {
  return join(stateDir, ".rsrc-declined");
}

function offerSilenced(fresh: boolean, stateDir: string): boolean {
  return process.env.CC_RSRC === "0" || (!fresh && existsSync(declinedFile(stateDir)));
}

function offerApplies(profile: Profile): boolean {
  return profile === "full" && process.env.CC_SKIP_DEPS !== "1";
}

/** Ask the install question before the install starts, like the other setup
 *  questions. Returns the answer, or undefined when no question applies. */
export async function askRsrcUpfront(
  profile: Profile,
  fresh: boolean,
  stateDir: string = CLAUDE_DIR,
): Promise<boolean | undefined> {
  if (!offerApplies(profile) || isWindows() || offerSilenced(fresh, stateDir)) return undefined;
  if (!isInteractive() || findUv() === null) return undefined;
  const state = await rsrcState();
  if (state === "current" || state === "unknown") return undefined;
  if (state === "outdated") {
    return promptYn(
      `Reinstall rsrc at Engine's reviewed commit ${RSRC_COMMIT.slice(0, 7)}?`,
      false,
    );
  }
  return promptYn(QUESTION, false);
}

/** Dependencies-phase half of the offer: install on a yes, remember a no, and
 *  print a one-line hint otherwise. Never fails the install. */
export async function installRsrc(
  profile: Profile,
  answer: boolean | undefined,
  fresh: boolean,
  stateDir: string = CLAUDE_DIR,
): Promise<void> {
  if (!offerApplies(profile) || process.env.CC_RSRC === "0") return;
  if (isWindows()) {
    // Upstream tests rsrc on macOS only, so setup offers it on macOS and Linux.
    info(`rsrc is offered on macOS and Linux only; \`${INSTALL_LINE}\` installs it untested here.`);
    return;
  }
  if (offerSilenced(fresh, stateDir)) return;
  const state = await rsrcState();
  if (state === "current") return;
  if (state === "unknown") {
    info(
      `Installed rsrc commit is unknown. Leaving it untouched. Reviewed install: \`${INSTALL_LINE}\``,
    );
    return;
  }
  if (answer === false) {
    // A first install reaches this phase before stateDir exists.
    const declined = declinedFile(stateDir);
    const saved = await mkdir(stateDir, { recursive: true })
      .then(() => writeFile(declined, `${new Date().toISOString()}\n`))
      .then(
        () => true,
        () => false,
      );
    if (saved) info(`Skipped rsrc. Setup won't ask again; remove ${declined} to be asked.`);
    else
      warn(
        `Skipped rsrc, but setup couldn't save that answer to ${declined}, so it will ask again.`,
      );
    return;
  }
  const uv = findUv();
  if (answer !== true || uv === null) {
    const effect =
      state === "outdated"
        ? "reinstalls rsrc at Engine's reviewed commit"
        : `lets agents read ${READS}`;
    info(`Optional: \`${INSTALL_LINE}\` ${effect}.`);
    return;
  }
  try {
    const proc = Bun.spawn([uv, ...RSRC_INSTALL.slice(1)], {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    });
    const exit = await proc.exited;
    if (exit !== 0) warn(`rsrc install failed (exit ${exit}); run \`${INSTALL_LINE}\` to retry`);
    else if (findRsrc() === null)
      warn("uv installed rsrc outside PATH and ~/.local/bin; add uv's tool bin directory to PATH.");
    else progressOk(`rsrc installed at ${RSRC_COMMIT.slice(0, 7)}`);
  } catch (e) {
    warn(`rsrc install failed: ${(e as Error).message}`);
  }
}
