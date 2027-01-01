#!/usr/bin/env bun
// Linear Gate — PreToolUse hook (Bash). Blocks `gh pr create`, and a
// `gh pr edit` that sets a title, when the repo maps to a Linear team and no
// issue of a known team appears in the title, the body or the branch name.
// A known team is the mapped one or any other team the mapping names, since a
// repo can ship another team's issues. The land skill's "Linear issue" step
// finds or creates the issue; this hook catches PRs opened any other way. A
// `git commit` on a branch that names no issue gets a reminder, never a block,
// so the ticket exists from kickoff.
//
// Local ~/.claude/linear-teams.json takes precedence. Shared entries require
// current team-knowledge access. Unmapped repos and explicit opt-outs pass.
// Prefix a command with CC_SKIP_LINEAR=1 when Linear is unreachable.

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { gitCommands, gitCommitArgs, hasGitCommit } from "../lib/git-commands.ts";
import { runGit } from "../lib/git.ts";
import { parseShellCommand, scanShell, splitPipes } from "../lib/hook-command.ts";

export { gitCommands, gitCommitArgs, hasGitCommit };

import { type HookIO, processIO, readState, runHook, writeState } from "../lib/hook-runtime.ts";
import {
  KNOWLEDGE_HOST,
  KNOWLEDGE_REPO,
  type LinearMap,
  readLinearMap,
} from "../lib/knowledge-index.ts";
import { isPlainObject } from "../lib/merge-keyed.ts";
import { claudePath, sha256 } from "../lib/platform.ts";
import { githubSlugFrom, type LinearTarget, lookup, readTeamsFile } from "../lib/team-knowledge.ts";

export const SKIP_VAR = "CC_SKIP_LINEAR";

export interface PrCommand {
  subcommand: "create" | "edit";
  title?: string;
  body?: string;
  bodyFile?: string;
  head?: string;
  repo?: string;
  fill: boolean;
  skip: boolean;
}

const SUBCOMMANDS: Record<string, PrCommand["subcommand"]> = {
  create: "create",
  new: "create",
  edit: "edit",
};

function flagValue(args: string[], i: number, long: string, short?: string): string | undefined {
  const a = args[i] as string;
  if (a === long || (short !== undefined && a === short)) return args[i + 1] ?? "";
  if (a.startsWith(`${long}=`)) return a.slice(long.length + 1);
  return undefined;
}

/** Every `gh pr create|new|edit` in a Bash command, with the flags this gate reads. */
export function prCommands(command: string): PrCommand[] {
  const found: PrCommand[] = [];
  for (const seg of scanShell(command).segments) {
    for (const stage of splitPipes(seg.clean)) {
      const { word, args, env } = parseShellCommand(stage);
      if (word !== "gh" || args[0] !== "pr") continue;
      const subcommand = SUBCOMMANDS[args[1] ?? ""];
      if (!subcommand) continue;
      const pr: PrCommand = { subcommand, fill: false, skip: env[SKIP_VAR] === "1" };
      for (let i = 2; i < args.length; i++) {
        const a = args[i] as string;
        if (a === "--fill" || a.startsWith("--fill-")) pr.fill = true;
        pr.title ??= flagValue(args, i, "--title", "-t");
        pr.body ??= flagValue(args, i, "--body", "-b");
        pr.bodyFile ??= flagValue(args, i, "--body-file", "-F");
        pr.head ??= flagValue(args, i, "--head", "-H");
        pr.repo ??= flagValue(args, i, "--repo", "-R");
      }
      found.push(pr);
    }
  }
  return found;
}

/** Every team key the teams file and the map name, uppercased and deduped. */
export function teamKeys(
  teams: Record<string, LinearTarget | null> | null,
  map: LinearMap | null,
): string[] {
  const keys = new Set<string>();
  for (const source of [teams, map]) {
    for (const entry of Object.values(source ?? {})) {
      if (entry) keys.add(entry.team.toUpperCase());
    }
  }
  return [...keys];
}

// SHORTCUT: only keys of teams the mapping names count as issue IDs, so `UTF-8` or `GPT-6` never passes.
// ceiling: a PR for an issue of a team no repo maps to is blocked, and an unchecked `DR-99999` passes.
// upgrade: when that blocks real PRs or a bogus ID slips through review, confirm IDs through the Linear API.
export function hasIssueId(text: string, team: string | string[]): boolean {
  const keys = (Array.isArray(team) ? team : [team]).map((k) =>
    k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  if (keys.length === 0) return false;
  return new RegExp(`(?:^|[^A-Za-z0-9])(?:${keys.join("|")})-\\d+(?![A-Za-z0-9])`, "i").test(text);
}

/** The mapped team first, then every other team the mapping knows. */
function acceptedKeys(
  target: LinearTarget,
  teams: Record<string, LinearTarget | null> | null,
  map: LinearMap | null,
): string[] {
  return [target.team, ...teamKeys(teams, map)];
}

export interface GateDeps {
  origin(cwd: string): Promise<string>;
  branch(cwd: string): Promise<string>;
  readTeams(): Promise<Record<string, LinearTarget | null> | null>;
  readMap(): Promise<LinearMap | null>;
  readText(path: string): Promise<string>;
}

export const defaultDeps: GateDeps = {
  origin: (cwd) => runGit(["remote", "get-url", "origin"], { cwd }),
  branch: (cwd) => runGit(["branch", "--show-current"], { cwd }),
  readTeams: readTeamsFile,
  readMap: readLinearMap,
  readText: (path) => readFile(path, "utf8"),
};

export const LINEAR_NEGATIVE_CACHE_FILE = "linear-gate-offline.json";
export const LINEAR_NEGATIVE_CACHE_TTL_MS = 2 * 60 * 1000;

async function ghAuthFingerprint(): Promise<string> {
  const ghConfigDir =
    process.env.GH_CONFIG_DIR ||
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "gh");
  let hostsStamp = "none";
  try {
    const st = await stat(join(ghConfigDir, "hosts.yml"));
    hostsStamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    // missing or unreadable hosts.yml
  }
  const tokenHash = sha256(
    [
      process.env.GH_TOKEN ?? "",
      process.env.GITHUB_TOKEN ?? "",
      process.env.GH_ENTERPRISE_TOKEN ?? "",
      process.env.GITHUB_ENTERPRISE_TOKEN ?? "",
    ].join("\0"),
  );
  return sha256(`${ghConfigDir}\0${hostsStamp}\0${tokenHash}`);
}

/** Negative-only offline cache for non-blocking commit reminders. Stores zero
 *  private project/team data — only a timestamped marker when `readLinearMap`
 *  returned null, keyed by source + gh auth fingerprint so login/logout or
 *  host changes invalidate immediately. */
export async function readLinearMapWithNegativeCache(
  fetchMap: () => Promise<LinearMap | null> = readLinearMap,
  options?: { tmpDir?: string; now?: number; ttlMs?: number },
): Promise<LinearMap | null> {
  if (!KNOWLEDGE_REPO) return null;
  const tmpDir = options?.tmpDir ?? claudePath("tmp");
  const now = options?.now ?? Date.now();
  const ttlMs = options?.ttlMs ?? LINEAR_NEGATIVE_CACHE_TTL_MS;
  const source = `${KNOWLEDGE_HOST}/${KNOWLEDGE_REPO}`.toLowerCase();
  const authFingerprint = await ghAuthFingerprint();

  const cached = await readState<unknown>(LINEAR_NEGATIVE_CACHE_FILE, null, tmpDir);
  if (
    isPlainObject(cached) &&
    cached.source === source &&
    cached.authFingerprint === authFingerprint &&
    typeof cached.failedAt === "number"
  ) {
    const age = now - cached.failedAt;
    if (age >= 0 && age < ttlMs) return null;
  }

  const map = await fetchMap();
  if (map === null) {
    await writeState(
      LINEAR_NEGATIVE_CACHE_FILE,
      { source, authFingerprint, failedAt: now },
      tmpDir,
    ).catch(() => {});
  }
  return map;
}

/** The block reason for a command, or null when it may run. */
export async function gateReason(
  command: string,
  cwd: string,
  deps: GateDeps = defaultDeps,
): Promise<string | null> {
  const prs = prCommands(command).filter(
    (pr) => !pr.skip && (pr.subcommand === "create" || pr.title !== undefined),
  );
  if (prs.length === 0) return null;

  const teams = await deps.readTeams();
  const localKeys = teamKeys(teams, null);
  let map: LinearMap | null | undefined;
  let cachedBranch: string | undefined;
  const getBranch = async () => (cachedBranch ??= await deps.branch(cwd));

  for (const pr of prs) {
    const slug = pr.repo?.includes("/") ? pr.repo : githubSlugFrom(await deps.origin(cwd));
    if (!slug || lookup(slug, teams, null) === null) continue;

    // Evaluate local team keys before any remote readMap() round-trip: if any
    // PR field already names an issue from a local team, the PR passes under
    // every possible shared map (or no map at all).
    let headText: string | undefined;
    let bodyFileText: string | undefined;
    if (localKeys.length > 0) {
      if (hasIssueId(pr.title ?? "", localKeys) || hasIssueId(pr.body ?? "", localKeys)) continue;
      headText = pr.head ?? (await getBranch());
      if (hasIssueId(headText, localKeys)) continue;
      if (pr.bodyFile && pr.bodyFile !== "-") {
        const path = isAbsolute(pr.bodyFile) ? pr.bodyFile : join(cwd, pr.bodyFile);
        bodyFileText = await deps.readText(path).catch(() => "");
        if (hasIssueId(bodyFileText, localKeys)) continue;
      }
    }

    if (map === undefined) map = await deps.readMap();
    const target = lookup(slug, teams, map);
    if (!target) continue;

    const texts = [pr.title ?? "", pr.body ?? "", headText ?? pr.head ?? (await getBranch())];
    if (pr.bodyFile && pr.bodyFile !== "-") {
      if (bodyFileText === undefined) {
        const path = isAbsolute(pr.bodyFile) ? pr.bodyFile : join(cwd, pr.bodyFile);
        bodyFileText = await deps.readText(path).catch(() => "");
      }
      texts.push(bodyFileText);
    }
    const keys = acceptedKeys(target, teams, map);
    if (texts.some((t) => hasIssueId(t, keys))) continue;

    const project = target.project ? ` (project ${target.project})` : "";
    const fill = pr.fill ? " Drop --fill and write the title and body yourself." : "";
    return (
      `[Linear Gate] ${slug} maps to Linear team ${target.team}${project}, and this PR names no ${target.team} issue. ` +
      `Find or create one per the land skill's "Linear issue" step, then retry with " (${target.team}-123)" at the end of the title and "Fixes ${target.team}-123" in the body.${fill} ` +
      `If Linear is unreachable, prefix the command with ${SKIP_VAR}=1 and tell the user the PR has no issue.`
    );
  }
  return null;
}

/** The reminder for a commit on a branch with no issue, or null. Never blocks. */
export async function commitReminder(
  command: string,
  cwd: string,
  deps: GateDeps = defaultDeps,
): Promise<string | null> {
  if (!hasGitCommit(command)) return null;
  const [origin, branch, teams] = await Promise.all([
    deps.origin(cwd),
    deps.branch(cwd),
    deps.readTeams(),
  ]);
  const slug = githubSlugFrom(origin);
  if (!slug || !branch || branch === "main" || branch === "master") return null;
  if (lookup(slug, teams, null) === null) return null;
  const localKeys = teamKeys(teams, null);
  if (localKeys.length > 0 && hasIssueId(branch, localKeys)) return null;
  const map = deps === defaultDeps ? await readLinearMapWithNegativeCache() : await deps.readMap();
  const target = lookup(slug, teams, map);
  if (!target) return null;
  if (hasIssueId(branch, acceptedKeys(target, teams, map))) return null;
  return (
    `[Linear Gate] Branch ${branch} names no ${target.team} issue, so this work has no ticket yet. ` +
    `Spawn the linear agent with event start now (the goal, why it matters, the plan, and what done means), ` +
    `then rename the branch to include the ID (git branch -m <type>/${target.team}-123-<slug>). The commit is not blocked.`
  );
}

export async function main(io: HookIO = processIO, deps: GateDeps = defaultDeps): Promise<void> {
  const { tool_name: tool, cwd } = await io.hookInput<{ tool_name: string; cwd: string }>({
    tool_name: "TOOL_NAME",
    cwd: "PWD",
  });
  if (tool !== "Bash") return;
  const { command } = await io.toolInput<{ command: unknown }>();
  if (typeof command !== "string") return;
  // A single command may commit and open a PR. Authorization ends with this invocation.
  let pending: ReturnType<GateDeps["readMap"]> | undefined;
  const request = { ...deps, readMap: () => (pending ??= deps.readMap()) };
  if (command.includes("gh")) {
    const reason = await gateReason(command, cwd || process.cwd(), request);
    if (reason) io.block(reason);
  }
  if (command.includes("commit")) {
    const commitDeps =
      deps === defaultDeps && !pending
        ? { ...request, readMap: () => readLinearMapWithNegativeCache() }
        : request;
    const reminder = await commitReminder(command, cwd || process.cwd(), commitDeps);
    if (reminder) io.context("PreToolUse", reminder);
  }
}

if (import.meta.main) await runHook(main);
