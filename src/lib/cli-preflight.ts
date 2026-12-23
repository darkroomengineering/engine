// CLI preflight check — soft-warn if recommended tools are missing from PATH.
//
// Called from setup.ts after dependency install, before the final summary.
// Never blocks install. Also exposed as a standalone script via
// src/scripts/check-cli-tools.ts.

import { info, palette, progressOk, warn } from "./colors.ts";
import type { Profile } from "./light-profile.ts";
import {
  installCommands,
  LINK_STEP,
  missingPieces,
  type OnePasswordPlatform,
  type OnePasswordProbe,
  probeOnePassword,
} from "./onepassword.ts";
import { detectSystemPM, type SystemPM } from "./packages.ts";
import { type OS, os, whichCommand } from "./platform.ts";
import {
  collectText,
  KILL_DRAIN_GRACE_MS,
  killProcessTree,
  settlesWithin,
} from "./process-tree.ts";
import { isInteractive, promptYn } from "./prompts.ts";
import { compareVersion } from "./version-delta.ts";

export type CliTool = {
  name: string;
  purpose: string;
  install: {
    brew?: string;
    apt?: string;
    dnf?: string;
    yum?: string;
    pacman?: string;
    zypper?: string;
    apk?: string;
    winget?: string;
  };
};

export const RECOMMENDED_TOOLS: CliTool[] = [
  {
    name: "rg",
    purpose: "faster code search (Claude falls back to grep without it)",
    install: {
      brew: "brew install ripgrep",
      apt: "apt install ripgrep",
      dnf: "dnf install ripgrep",
      yum: "yum install ripgrep",
      pacman: "pacman -S ripgrep",
      zypper: "zypper install ripgrep",
      apk: "apk add ripgrep",
      winget: "winget install BurntSushi.ripgrep.MSVC",
    },
  },
  {
    name: "fd",
    purpose: "faster file discovery (Claude falls back to find without it)",
    install: {
      brew: "brew install fd",
      // Debian/Ubuntu and Fedora ship the binary as `fd-find` (name clash
      // with an existing package); Arch/Alpine/openSUSE use the plain `fd`.
      apt: "apt install fd-find",
      dnf: "dnf install fd-find",
      yum: "yum install fd-find",
      pacman: "pacman -S fd",
      zypper: "zypper install fd",
      apk: "apk add fd",
      winget: "winget install sharkdp.fd",
    },
  },
  {
    name: "jq",
    purpose: "JSON parsing in shell snippets",
    install: {
      brew: "brew install jq",
      apt: "apt install jq",
      dnf: "dnf install jq",
      yum: "yum install jq",
      pacman: "pacman -S jq",
      zypper: "zypper install jq",
      apk: "apk add jq",
      winget: "winget install jqlang.jq",
    },
  },
  {
    name: "gh",
    purpose: "GitHub CLI — used by ultrareview skill and some agents",
    install: {
      brew: "brew install gh",
      apt: "apt install gh",
      dnf: "dnf install gh",
      yum: "yum install gh",
      // Arch/Alpine package the GitHub CLI under a different name than the binary.
      pacman: "pacman -S github-cli",
      zypper: "zypper install gh",
      apk: "apk add github-cli",
      winget: "winget install GitHub.cli",
    },
  },
];

export function checkCliTools(): { missing: CliTool[]; found: string[] } {
  const missing: CliTool[] = [];
  const found: string[] = [];
  for (const tool of RECOMMENDED_TOOLS) {
    if (Bun.which(tool.name) !== null) {
      found.push(tool.name);
    } else {
      missing.push(tool);
    }
  }
  return { missing, found };
}

/**
 * Pure mapping from a tool's per-manager install commands to the right hint
 * for a given platform + detected system package manager. Split out from
 * `installHint` so tests can supply explicit `pm`/`platform` without
 * depending on real environment probing (PATH, process.platform).
 *
 * On Linux/WSL this consults the *detected* SystemPM (dnf/yum/pacman/zypper/
 * apk, not just apt) so a Fedora/Arch/Alpine user isn't handed an apt command
 * that fails outright. Falls back to the tool's apt hint when the detected
 * PM has no explicit entry (or none was detected), then to the general
 * brew/apt/winget fallback chain.
 */
export function installHintForPM(tool: CliTool, pm: SystemPM, platform: OS = os): string {
  if (platform === "macos" && tool.install.brew) return tool.install.brew;
  if (platform === "windows" && tool.install.winget) return tool.install.winget;
  if (platform === "linux" || platform === "wsl") {
    const byPm: Partial<Record<NonNullable<SystemPM>, string>> = {
      apt: tool.install.apt,
      dnf: tool.install.dnf,
      yum: tool.install.yum,
      pacman: tool.install.pacman,
      zypper: tool.install.zypper,
      apk: tool.install.apk,
    };
    const hint = pm ? byPm[pm] : undefined;
    if (hint) return hint;
    // Undetected/unmapped PM on Linux: apt is still the most common default.
    if (tool.install.apt) return tool.install.apt;
  }
  // Fallback: prefer brew, then apt, then winget
  return tool.install.brew ?? tool.install.apt ?? tool.install.winget ?? "see project docs";
}

function installHint(tool: CliTool): string {
  return installHintForPM(tool, detectSystemPM());
}

export function printPreflightReport(result: ReturnType<typeof checkCliTools>): void {
  const { missing } = result;
  if (missing.length === 0) return;

  console.log("");
  console.log(`${palette.dim}Recommended CLI tools not found on PATH:${palette.reset}`);
  for (const tool of missing) {
    const hint = installHint(tool);
    warn(`${tool.name}  ${palette.dim}${tool.purpose}${palette.reset}`);
    console.log(`  ${palette.dim}→ ${hint}${palette.reset}`);
  }
}

/** Oldest Claude Code that runs the default models in config/10-core.json and agents/. */
export const MIN_CLAUDE_CODE_VERSION = "2.1.354";

/** Warning for `claude --version` output older than the minimum. Null when the
 *  version is new enough or the output is not a Claude Code version banner. */
export function claudeVersionWarning(output: string): string | null {
  const version = /^(\d+\.\d+\.\d+)\S* \(Claude Code\)/m.exec(output)?.[1];
  if (!version || compareVersion(version, MIN_CLAUDE_CODE_VERSION) >= 0) return null;
  return `Claude Code ${version} can't run Engine's default models, which need ${MIN_CLAUDE_CODE_VERSION} or later. Run \`claude update\`, then restart Claude Code.`;
}

function claudeVersionEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // `--version` is not an interactive session; clearing this lets wrappers like
  // Programa pass through directly instead of probing sockets (~1.5s saved).
  delete env.PROGRAMA_SURFACE_ID;
  return env;
}

/** Async version check that can overlap with earlier install phases. Never throws
 *  and cancels its stdout reader if a descendant keeps the pipe open past the deadline. */
export async function probeClaudeVersionWarning(): Promise<string | null> {
  const claude = whichCommand("claude");
  if (claude === null) return null;
  try {
    const proc = Bun.spawn([claude, "--version"], {
      env: claudeVersionEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const stdout = collectText(proc.stdout);
    const finished = Promise.all([proc.exited, stdout.done]);
    try {
      if (await settlesWithin(finished, 3000)) {
        const [exitCode] = await finished;
        return exitCode === 0 ? claudeVersionWarning(stdout.text()) : null;
      }
      killProcessTree(proc);
      await settlesWithin(finished, KILL_DRAIN_GRACE_MS);
      return null;
    } finally {
      stdout.cancel();
    }
  } catch {
    return null;
  }
}

/** Never blocks the install: a missing, hung or failing `claude` is skipped. */
export function warnOnOldClaudeCode(): void {
  const claude = whichCommand("claude");
  if (claude === null) return;
  try {
    const probe = Bun.spawnSync({
      cmd: [claude, "--version"],
      env: claudeVersionEnv(),
      stdout: "pipe",
      stderr: "ignore",
      timeout: 3000,
    });
    const message = probe.exitCode === 0 ? claudeVersionWarning(probe.stdout.toString()) : null;
    if (message) warn(message);
  } catch {
    return;
  }
}

// --- 1Password ---------------------------------------------------------------
//
// Checked apart from RECOMMENDED_TOOLS: the desktop app is not a PATH binary,
// and only macOS (brew) and Windows (winget) have an install to offer. The
// question is asked with the other setup questions, before the install; the
// nightly auto-update has no TTY, so it only ever warns.

export interface OnePasswordSetup {
  probe: () => Promise<OnePasswordProbe | null>;
  interactive: () => boolean;
  ask: (question: string) => Promise<boolean>;
  /** brew (macOS) or winget (Windows) is on PATH. */
  installer: (platform: OnePasswordPlatform) => boolean;
  /** Runs an install with the terminal attached, so brew or winget can ask for a password. */
  run: (argv: string[]) => Promise<number>;
}

const onePasswordSetup: OnePasswordSetup = {
  probe: probeOnePassword,
  interactive: isInteractive,
  ask: (question) => promptYn(question, false),
  installer: (platform) => Bun.which(platform === "macos" ? "brew" : "winget") !== null,
  run: async (argv) => {
    try {
      return await Bun.spawn(argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit" })
        .exited;
    } catch {
      return -1;
    }
  },
};

function onePasswordApplies(profile: Profile): boolean {
  return profile === "full" && process.env.CC_SKIP_DEPS !== "1";
}

export interface OnePasswordUpfrontResult {
  answer: boolean | undefined;
  probe?: OnePasswordProbe | null;
}

/** Same as `askOnePasswordUpfront`, also returning the probe so `onePasswordPreflight`
 *  can reuse it instead of spawning `op account list` a second time. */
export async function askOnePasswordUpfrontWithProbe(
  profile: Profile,
  setup: OnePasswordSetup = onePasswordSetup,
): Promise<OnePasswordUpfrontResult> {
  if (!onePasswordApplies(profile) || !setup.interactive()) return { answer: undefined };
  let probe: OnePasswordProbe | null;
  let missing: ReturnType<typeof missingPieces>;
  try {
    probe = await setup.probe();
    missing = probe && missingPieces(probe);
    if (!probe || !missing || !setup.installer(probe.platform)) {
      return { answer: undefined, probe };
    }
  } catch {
    return { answer: undefined };
  }
  const answer = await setup.ask(
    `Install ${missing.what} so agents can load secrets without seeing them (${missing.install})?`,
  );
  return { answer, probe };
}

/** Asks whether to install the missing 1Password pieces. Undefined when no
 *  question applies: nothing missing, no TTY, or no brew/winget. */
export async function askOnePasswordUpfront(
  profile: Profile,
  setup: OnePasswordSetup = onePasswordSetup,
): Promise<boolean | undefined> {
  return (await askOnePasswordUpfrontWithProbe(profile, setup)).answer;
}

/** Dependencies-phase half: installs on a yes, otherwise warns with the
 *  command. Never throws and never fails the install. */
export async function onePasswordPreflight(
  profile: Profile,
  answer: boolean | undefined,
  setup: OnePasswordSetup = onePasswordSetup,
  cachedProbe?: OnePasswordProbe | null,
): Promise<void> {
  if (!onePasswordApplies(profile)) return;
  try {
    const probe = cachedProbe !== undefined ? cachedProbe : await setup.probe();
    if (!probe) return;
    const missing = missingPieces(probe);
    if (missing && answer === true) {
      for (const argv of installCommands(probe)) {
        const line = argv.join(" ");
        const code = await setup.run(argv);
        if (code === 0) progressOk(line);
        else warn(`1Password install failed (exit ${code}); run \`${line}\` to retry`);
      }
      info(`1Password: link the CLI with ${LINK_STEP}.`);
      return;
    }
    if (missing) {
      console.log("");
      warn(
        `1Password: ${missing.what} ${missing.verb} not installed. Agents use it to load secrets without seeing them.`,
      );
      console.log(`  ${palette.dim}→ ${missing.install}${palette.reset}`);
      return;
    }
    if (!probe.linked) info(`1Password: link the CLI with ${LINK_STEP}.`);
  } catch {
    // A failed probe must not cost the install.
  }
}
