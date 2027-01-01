#!/usr/bin/env bun
// Nightly auto-update job — run by the launchd job registered by
// registerAutoUpdate() (src/lib/schedule.ts). Clones official main into
// isolated staging and re-runs the installer from there non-interactively.
// The enrolled checkout is read for its origin only and never modified.
//
// Enrollment is never touched here: setup.sh is spawned with stdin:"ignore",
// so isInteractive() is false, and decideAutoUpdate() keeps whatever was
// previously decided (see src/lib/schedule.ts) — a nightly unattended run
// can never silently enroll or unenroll anyone.
//
// No auto-rollback on failure — human-in-the-loop, matching SECURITY.md's
// "don't auto-remediate" philosophy for anything that touches settings.
//
// SECURITY: `repo_path` in ~/.claude/.cc-settings-version is UNAUTHENTICATED
// (see SECURITY.md) — a compromised package could write it, plant a `.git`
// with an attacker origin, and turn this nightly job into arbitrary code
// execution. Two independent gates below defend against that: an origin
// allowlist (isAllowedPullSource — the pull source must resolve to the real
// darkroomengineering/engine repo over HTTPS) and, when the enrolling
// plist embedded it, a CC_EXPECTED_REPO path pin that the sentinel's
// repo_path must match. Both must pass before any pull or setup.sh spawn.

import { closeSync, constants, existsSync, openSync, realpathSync } from "node:fs";
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readlink,
  rename,
  rm,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { readState, writeState } from "../lib/hook-runtime.ts";
import { isPlainObject } from "../lib/merge-keyed.ts";
import { CLAUDE_DIR, isoNow, sha256 } from "../lib/platform.ts";
import {
  autoUpdateLogPath,
  canonicalPlistCandidates,
  EXPECTED_ORIGIN,
  isAllowedPullSource,
  plistPath,
} from "../lib/schedule.ts";
import {
  computeDrift,
  DestructiveSentinelSchema,
  readInstalledVersion,
  readPackagedVersion,
  readSentinelInfo,
  sentinelOwnership,
} from "../lib/version-delta.ts";
import { sendNotification } from "./notify.ts";

type NonUpdateStatus =
  | "up-to-date"
  | "pull-failed"
  | "setup-failed"
  | "no-repo"
  | "blocked-origin"
  | "blocked-path"
  | "error";

type UpdateResult =
  | { kind: NonUpdateStatus }
  | { kind: "unverified-update" }
  | { kind: "updated"; toVersion: string };

interface FinishedUpdate {
  kind: "finished";
  fromVersion: string | null;
  path: string | null;
  result: UpdateResult;
}

type UpdateRun =
  | { kind: "checking"; fromVersion: string | null }
  | { kind: "staged"; fromVersion: string | null; path: string }
  | FinishedUpdate;

type UpdateEvent =
  | { kind: "checked"; fromVersion: string | null }
  | { kind: "stage"; path: string }
  | { kind: "finish"; status: NonUpdateStatus };

interface SetupSucceeded {
  kind: "setup-succeeded";
  toVersion: string | null;
}

function transitionUpdate(run: UpdateRun, event: SetupSucceeded): FinishedUpdate;
function transitionUpdate(run: UpdateRun, event: UpdateEvent): UpdateRun;
function transitionUpdate(run: UpdateRun, event: UpdateEvent | SetupSucceeded): UpdateRun {
  switch (event.kind) {
    case "checked":
      return { kind: "checking", fromVersion: event.fromVersion };
    case "stage":
      return { kind: "staged", fromVersion: run.fromVersion, path: event.path };
    case "setup-succeeded":
      if (run.kind !== "staged") throw new Error("Setup succeeded outside the staging phase");
      return {
        ...run,
        kind: "finished",
        result:
          event.toVersion === null
            ? { kind: "unverified-update" }
            : { kind: "updated", toVersion: event.toVersion },
      };
    case "finish":
      return {
        kind: "finished",
        fromVersion: run.fromVersion,
        path: run.kind === "checking" ? null : run.path,
        result: { kind: event.status },
      };
  }
}

let logDirEnsured = false;

async function log(msg: string): Promise<void> {
  const logPath = autoUpdateLogPath();
  if (!logDirEnsured) {
    await mkdir(dirname(logPath), { recursive: true }).catch(() => {});
    logDirEnsured = true;
  }
  await appendFile(logPath, `[${isoNow()}] ${msg}\n`).catch(() => {});
}

/**
 * An enrolled origin identifies a checkout only. A legacy name could be
 * re-registered, so the network destination is always pinned.
 */
function normalizeOrigin(originUrl: string): string {
  return originUrl.trim().replace(/^git@github\.com:/, "https://github.com/");
}

export function resolvePullSource(originUrl: string): string | null {
  const source = normalizeOrigin(originUrl);
  const legacy = /^https:\/\/github\.com\/darkroomengineering\/cc-settings(?:\.git)?\/*$/;
  return isAllowedPullSource(source) || legacy.test(source)
    ? `https://${EXPECTED_ORIGIN}.git`
    : null;
}

interface GitResult {
  exit: number;
  stdout: string;
  stderr: string;
}

const SAFE_GIT_CONFIG = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "credential.helper=",
  "-c",
  "http.proxy=",
  "-c",
  "http.sslVerify=true",
  "-c",
  "http.followRedirects=false",
] as const;

function isAutoUpdateTest(): boolean {
  return process.env.NODE_ENV === "test" && process.env.CC_SETTINGS_TEST_MODE === "auto-update";
}

function shellPath(path: string): string {
  return isAutoUpdateTest() ? path.replaceAll("\\", "/") : path;
}

function testCommand(envName: string): string[] | null {
  const encoded = process.env[envName];
  if (!encoded || !isAutoUpdateTest()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(encoded);
  } catch {
    throw new Error(`Invalid ${envName}`);
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    parsed.some((part) => typeof part !== "string" || !isAbsolute(part))
  ) {
    throw new Error(`${envName} must contain absolute command paths`);
  }
  return parsed as string[];
}

function gitCommand(): string[] {
  return testCommand("CC_SETTINGS_TEST_GIT_COMMAND_JSON") ?? ["git"];
}

function setupCommand(): string[] {
  return testCommand("CC_SETTINGS_TEST_SETUP_COMMAND_JSON") ?? ["/bin/bash", "setup.sh"];
}

async function runIsolatedGit(
  args: string[],
  extraEnv: Record<string, string> = {},
  input?: Buffer,
  timeout = 120_000,
): Promise<GitResult> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    ...extraEnv,
  });
  if (isAutoUpdateTest()) {
    if (env.HOME) env.HOME = shellPath(env.HOME);
    if (env.USERPROFILE) env.USERPROFILE = shellPath(env.USERPROFILE);
  }

  const proc = Bun.spawn([...gitCommand(), ...SAFE_GIT_CONFIG, ...args], {
    env,
    stdin: input ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout,
    killSignal: "SIGKILL",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exit, stdout: stdout.trim(), stderr: stderr.trim() };
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;
const LS_REMOTE_MAIN_RE = /^([0-9a-f]{40})\trefs\/heads\/main$/i;
const LS_REMOTE_TIMEOUT_MS = 30_000;

export function parseLsRemoteMainSha(stdout: string): string | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length !== 1) return null;
  const match = LS_REMOTE_MAIN_RE.exec(lines[0] ?? "");
  return match?.[1] ?? null;
}

interface VerifiedCheck {
  checkedCommit: string;
  checkedSource: string;
  checkedVersion: string;
}

function readVerifiedCheck(
  raw: unknown,
  pullSource: string,
  fromVersion: string | null,
): VerifiedCheck | null {
  if (!fromVersion || !isPlainObject(raw)) return null;
  if (raw.status !== "up-to-date" && raw.status !== "updated") return null;
  if (
    typeof raw.checkedCommit !== "string" ||
    !COMMIT_SHA_RE.test(raw.checkedCommit) ||
    raw.checkedSource !== pullSource ||
    raw.checkedVersion !== fromVersion
  ) {
    return null;
  }
  return {
    checkedCommit: raw.checkedCommit,
    checkedSource: pullSource,
    checkedVersion: fromVersion,
  };
}

// A maintenance command can repin the on-disk pair. The unattended updater
// and snapshot recovery must never accept a symlink as a new checkout.
async function physicalDirectory(path: string): Promise<void> {
  const home = resolve(homedir());
  let current = "/";
  for (const segment of path.split("/").filter(Boolean)) {
    current = join(current, segment);
    const stat = await lstat(current);
    const owned = current === path || current === home || current.startsWith(`${home}/`);
    if (
      !stat.isDirectory() ||
      (owned && (stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0))
    ) {
      throw new Error(`Unsafe checkout repair directory: ${current}`);
    }
  }
}

async function readOwnedFile(path: string) {
  await physicalDirectory(dirname(path));
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o7022) !== 0
    ) {
      throw new Error(`Unsafe checkout repair file: ${path}`);
    }
    return { path, stat, bytes: await file.readFile() };
  } finally {
    await file.close();
  }
}

type OwnedFile = Awaited<ReturnType<typeof readOwnedFile>>;

async function assertUnchanged(before: OwnedFile): Promise<void> {
  const { stat, bytes } = await readOwnedFile(before.path);
  if (
    stat.dev !== before.stat.dev ||
    stat.ino !== before.stat.ino ||
    stat.gid !== before.stat.gid ||
    stat.mode !== before.stat.mode ||
    !bytes.equals(before.bytes)
  ) {
    throw new Error(`File changed during checkout repair: ${before.path}`);
  }
}

async function replacePin(
  before: OwnedFile,
  bytes: OwnedFile["bytes"],
  verify?: () => Promise<void>,
): Promise<OwnedFile> {
  await physicalDirectory(dirname(before.path));
  const temp = `${before.path}.${crypto.randomUUID()}.tmp`;
  const file = await open(temp, "wx", 0o600);
  try {
    let staged: OwnedFile;
    try {
      await file.writeFile(bytes);
      if ((await file.stat()).gid !== before.stat.gid)
        await file.chown(before.stat.uid, before.stat.gid);
      await file.chmod(before.stat.mode & 0o777);
      staged = { path: temp, stat: await file.stat(), bytes };
      if (staged.stat.mode !== before.stat.mode || staged.stat.gid !== before.stat.gid) {
        throw new Error(`Cannot preserve checkout repair permissions: ${before.path}`);
      }
    } finally {
      await file.close();
    }
    await verify?.();
    await assertUnchanged(staged);
    await assertUnchanged(before);
    await rename(temp, before.path);
    return { ...staged, path: before.path };
  } catch (err) {
    await rm(temp, { force: true }).catch(() => {});
    throw err;
  }
}

async function repairCheckout(): Promise<number> {
  if (process.platform !== "darwin") throw new Error("Checkout repair requires macOS.");
  const repo = dirname(dirname(import.meta.dir));
  const alias = join(dirname(repo), "cc-settings");
  if (basename(repo) !== "engine")
    throw new Error("Run checkout repair from the physical engine clone.");
  const checkAlias = async () => {
    await physicalDirectory(dirname(repo));
    await physicalDirectory(repo);
    const link = await lstat(alias);
    if (
      !link.isSymbolicLink() ||
      link.uid !== process.getuid?.() ||
      !["engine", repo].includes(await readlink(alias))
    ) {
      throw new Error("Expected the user-owned sibling cc-settings link directly to engine.");
    }
  };
  await checkAlias();
  await physicalDirectory(join(repo, ".git", "objects"));
  await physicalDirectory(join(repo, ".git", "refs"));
  const head = await readOwnedFile(join(repo, ".git", "HEAD"));
  if (!/^(ref: refs\/heads\/\S+|[a-f0-9]{40})$/.test(head.bytes.toString("utf8").trim())) {
    throw new Error("Expected an Engine checkout with a valid Git HEAD.");
  }
  const config = await readOwnedFile(join(repo, ".git", "config"));
  // Parse only the bytes from the checked descriptor. A literal origin is
  // sufficient here, and no Git operations may follow checkout-local includes.
  const origin = await runIsolatedGit(
    ["config", "--file", "-", "--no-includes", "--null", "--get-all", "remote.origin.url"],
    {},
    config.bytes,
  );
  const url = origin.stdout.slice(0, -1);
  if (
    origin.exit !== 0 ||
    !origin.stdout.endsWith("\0") ||
    !isAllowedPullSource(normalizeOrigin(url))
  ) {
    throw new Error("Expected a single official darkroomengineering/engine origin.");
  }

  const sentinel = await readOwnedFile(join(CLAUDE_DIR, ".cc-settings-version"));
  const plist = await readOwnedFile(plistPath());
  const { underInstallLock } = await import("../lib/install-lifecycle.ts");
  return underInstallLock("claude", async () => {
    const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(sentinel.bytes));
    const record = DestructiveSentinelSchema.parse(raw);
    const ownership = sentinelOwnership(record);
    if (
      ownership.kind !== "owned" ||
      !ownership.manifestVersion ||
      !record.profile ||
      record.auto_update !== true ||
      (record.repo_path !== alias && record.repo_path !== repo) ||
      (plist.stat.mode & 0o777) !== 0o600
    ) {
      throw new Error("Expected a managed and enabled Claude updater at this checkout.");
    }
    const { validateClaudeManagedFiles } = await import("../lib/claude-install-ownership.ts");
    await validateClaudeManagedFiles(ownership, repo, record.profile, record.darkroom);
    const script = "src/scripts/auto-update.ts";
    const updater = await readOwnedFile(join(CLAUDE_DIR, script));
    if (sha256(updater.bytes) !== ownership.files[script]?.toLowerCase()) {
      throw new Error("Installed updater does not match the managed Claude install.");
    }

    const old = canonicalPlistCandidates(homedir(), CLAUDE_DIR, alias, plist.bytes);
    const next = canonicalPlistCandidates(homedir(), CLAUDE_DIR, repo, plist.bytes);
    const matches = (text: string) => plist.bytes.equals(Buffer.from(text));
    const replacement = next[old.findIndex(matches)];
    const verify = async () => {
      await checkAlias();
      await assertUnchanged(head);
      await assertUnchanged(config);
      await assertUnchanged(updater);
    };
    await verify();
    await assertUnchanged(sentinel);
    await assertUnchanged(plist);
    if (!next.some(matches) && (!replacement || record.repo_path !== alias)) {
      throw new Error("Expected the canonical enrolled LaunchAgent for this checkout.");
    }
    if (record.repo_path === repo) return 0;

    // Write the plist first. An interrupted run can only leave the canonical
    // engine plist beside the old sentinel. The loaded job keeps its old pin.
    const pinned = replacement
      ? await replacePin(plist, Buffer.from(replacement), async () => {
          await verify();
          await assertUnchanged(sentinel);
        })
      : plist;
    try {
      const bytes = Buffer.from(`${JSON.stringify({ ...raw, repo_path: repo }, null, 2)}\n`);
      await replacePin(sentinel, bytes, async () => {
        await verify();
        await assertUnchanged(pinned);
      });
    } catch (error) {
      if (replacement) {
        try {
          await replacePin(pinned, plist.bytes);
        } catch (rollback) {
          throw new AggregateError(
            [error, rollback],
            "Repair failed and the plist could not be safely restored.",
          );
        }
      }
      throw error;
    }
    return 0;
  });
}

/** Names of the copies setup saves when it replaces a hand-edited CLAUDE.md
 *  or AGENTS.md. Setup's own warning goes to the log, so the run compares
 *  these before and after to tell the user through a notification. */
async function userEditBackups(claudeDir: string): Promise<Set<string>> {
  const names = await readdir(join(claudeDir, "backups")).catch(() => [] as string[]);
  return new Set(names.filter((name) => name.includes(".user-edit-")));
}

export async function runAutoUpdate(claudeDir: string = CLAUDE_DIR): Promise<void> {
  let run: UpdateRun = { kind: "checking", fromVersion: null };
  const stateDir = join(claudeDir, "tmp");
  let verifiedCheck: VerifiedCheck | null = null;

  try {
    await log("starting");
    const fromVersion = await readInstalledVersion(claudeDir);
    run = transitionUpdate(run, { kind: "checked", fromVersion });

    const { repoPath } = await readSentinelInfo(claudeDir);
    if (!repoPath || !existsSync(join(repoPath, ".git"))) {
      run = transitionUpdate(run, { kind: "finish", status: "no-repo" });
      await log(`no repo at ${repoPath ?? "(unset)"} — skipping`);
      await sendNotification("cc-settings auto-update skipped — repo not found");
      return;
    }

    // Gate (b): the plist-embedded repo-path pin. Only enforced when the
    // enrolling registerAutoUpdate() embedded it (CC_EXPECTED_REPO set) —
    // a legacy plist without the pin skips this gate and relies solely on
    // the origin allowlist below. Both existsSync checks short-circuit the
    // realpathSync calls so a missing path can never throw here.
    const expectedRepo = process.env.CC_EXPECTED_REPO;
    if (expectedRepo) {
      const expectedExists = existsSync(expectedRepo);
      if (!expectedExists || realpathSync(repoPath) !== realpathSync(expectedRepo)) {
        run = transitionUpdate(run, { kind: "finish", status: "blocked-path" });
        await log(`blocked — repo path ${repoPath} does not match enrolled path ${expectedRepo}`);
        await sendNotification("auto-update blocked — repo path does not match the enrolled path");
        return;
      }
    }

    const configPath = join(repoPath, ".git", "config");
    const configStat = await lstat(configPath).catch(() => null);
    if (!configStat?.isFile() || configStat.isSymbolicLink()) {
      run = transitionUpdate(run, { kind: "finish", status: "blocked-origin" });
      await log("blocked — managed checkout Git config is missing or unsafe");
      await sendNotification("auto-update blocked — managed checkout Git config is unsafe");
      process.exitCode = 1;
      return;
    }
    const origin = await runIsolatedGit([
      "config",
      "--file",
      configPath,
      "--no-includes",
      "--get-all",
      "remote.origin.url",
    ]);
    if (origin.exit !== 0 || origin.stdout.split("\n").filter(Boolean).length !== 1) {
      run = transitionUpdate(run, { kind: "finish", status: "blocked-origin" });
      await log(`blocked — managed checkout origin could not be read safely: ${origin.stderr}`);
      await sendNotification("auto-update blocked — managed checkout origin is unreadable");
      process.exitCode = 1;
      return;
    }
    const originUrl = origin.stdout;
    const pullSource = resolvePullSource(originUrl);

    // Gate (a): the origin allowlist. A forged repo_path pointing at an
    // attacker-controlled clone is rejected here — only the real
    // darkroomengineering/engine repo over HTTPS is ever pulled from.
    if (pullSource === null) {
      run = transitionUpdate(run, { kind: "finish", status: "blocked-origin" });
      await log(`blocked — origin '${originUrl}' is not the expected cc-settings repo`);
      await sendNotification(
        "auto-update blocked — cc-settings origin is not the expected repo (see ~/.claude/logs/auto-update.log)",
      );
      return;
    }

    // Fast path: when the previous verified run recorded the same official
    // pullSource and installed version, check refs/heads/main via ls-remote
    // before cloning so an unchanged remote skips the full checkout entirely.
    const previousCheck = readVerifiedCheck(
      await readState<unknown>("auto-update-last-run.json", null, stateDir),
      pullSource,
      fromVersion,
    );
    if (previousCheck) {
      const lsRemote = await runIsolatedGit(
        ["ls-remote", "--heads", pullSource, "refs/heads/main"],
        {},
        undefined,
        LS_REMOTE_TIMEOUT_MS,
      );
      const remoteSha = lsRemote.exit === 0 ? parseLsRemoteMainSha(lsRemote.stdout) : null;
      if (remoteSha && remoteSha.toLowerCase() === previousCheck.checkedCommit.toLowerCase()) {
        verifiedCheck = {
          checkedCommit: remoteSha,
          checkedSource: pullSource,
          checkedVersion: previousCheck.checkedVersion,
        };
        run = transitionUpdate(run, { kind: "finish", status: "up-to-date" });
        await log(`already up to date with official main ${remoteSha} (ls-remote)`);
        return;
      }
    }

    const stagingPath = await mkdtemp(join(dirname(repoPath), ".source-update-"));
    run = transitionUpdate(run, { kind: "stage", path: stagingPath });
    const clone = await runIsolatedGit([
      "clone",
      "--depth",
      "1",
      "--branch",
      "main",
      "--single-branch",
      pullSource,
      stagingPath,
    ]);
    if (clone.exit !== 0) {
      run = transitionUpdate(run, { kind: "finish", status: "pull-failed" });
      await log(`isolated git clone failed (exit ${clone.exit}): ${clone.stderr}`);
      await sendNotification(
        "auto-update failed — isolated clone error (see ~/.claude/logs/auto-update.log)",
      );
      process.exitCode = 1;
      return;
    }

    const official = await runIsolatedGit(["-C", stagingPath, "rev-parse", "HEAD"]);
    if (official.exit !== 0 || !COMMIT_SHA_RE.test(official.stdout)) {
      run = transitionUpdate(run, { kind: "finish", status: "pull-failed" });
      await log(`blocked — cloned official HEAD could not be verified: ${official.stderr}`);
      await sendNotification("auto-update blocked — official checkout verification failed");
      process.exitCode = 1;
      return;
    }

    // The install decision reads only the installed version and official main.
    // The enrolled checkout is a developer's working copy: untracked files,
    // feature branches, and local commits are normal there and say nothing
    // about whether ~/.claude is current, so its state never gates the run.
    // computeDrift installs only when official main is newer, so an install
    // from a local branch at or above main's version is never downgraded.
    const packaged = await readPackagedVersion(stagingPath);

    if (!computeDrift(fromVersion, packaged)) {
      if (fromVersion !== null) {
        verifiedCheck = {
          checkedCommit: official.stdout,
          checkedSource: pullSource,
          checkedVersion: fromVersion,
        };
      }
      run = transitionUpdate(run, { kind: "finish", status: "up-to-date" });
      await log(`already up to date with official main ${official.stdout}`);
      return;
    }

    await log(
      `installed v${fromVersion ?? "unknown"} is behind official main v${packaged ?? "unknown"} (${official.stdout}) — running setup.sh from isolated clone`,
    );
    const logPath = autoUpdateLogPath();
    await mkdir(dirname(logPath), { recursive: true }).catch(() => {});

    // launchd provides a minimal PATH. System dirs come FIRST and the
    // user-writable ~/.bun/bin comes LAST — a planted binary earlier in a
    // user-writable dir must never shadow the real bash/git/bun. bash is
    // invoked by absolute path for the same reason (no PATH lookup at all).
    // CC_SETTINGS_BUN hands setup.sh the Bun running this job: a PATH lookup
    // finds Homebrew's first, and setup saves its Bun's path in the hooks and
    // the plist it writes.
    const editsBefore = await userEditBackups(claudeDir);
    const fd = openSync(logPath, "a");
    let setupExit: number;
    try {
      const setup = Bun.spawn(setupCommand(), {
        cwd: stagingPath,
        stdin: "ignore",
        stdout: fd,
        stderr: fd,
        timeout: 300_000,
        killSignal: "SIGKILL",
        env: {
          ...process.env,
          HOME: shellPath(process.env.HOME ?? homedir()),
          USERPROFILE: shellPath(process.env.USERPROFILE ?? homedir()),
          PATH: `/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin:${shellPath(homedir())}/.bun/bin`,
          CC_SETTINGS_BUN: process.execPath,
          CC_SETTINGS_ENROLLED_REPO: shellPath(repoPath),
          CC_EXPECTED_REPO: shellPath(repoPath),
        },
      });
      setupExit = await setup.exited;
    } finally {
      closeSync(fd);
    }

    if (setupExit !== 0) {
      run = transitionUpdate(run, { kind: "finish", status: "setup-failed" });
      await log(`setup.sh failed (exit ${setupExit})`);
      await sendNotification(`cc-settings auto-update: setup failed (exit ${setupExit}) — see log`);
      process.exitCode = 1;
      return;
    }

    run = transitionUpdate(run, {
      kind: "setup-succeeded",
      toVersion: await readInstalledVersion(claudeDir),
    });
    const { result } = run;
    if (result.kind === "updated") {
      verifiedCheck = {
        checkedCommit: official.stdout,
        checkedSource: pullSource,
        checkedVersion: result.toVersion,
      };
    }
    await log(
      result.kind === "updated"
        ? `setup.sh succeeded — installed v${result.toVersion}`
        : "setup.sh succeeded — installed version could not be verified",
    );
    const replaced = [...(await userEditBackups(claudeDir))]
      .filter((name) => !editsBefore.has(name))
      .map((name) => name.split(".user-edit-")[0]);
    if (replaced.length > 0) {
      await log(
        `replaced hand-edited ${replaced.join(", ")}; copies saved in ~/.claude/backups. Keep personal instructions in ~/.claude/personal.md, which setup never replaces.`,
      );
    }
    const summary =
      result.kind === "updated"
        ? `cc-settings v${result.toVersion} installed`
        : "cc-settings setup completed — installed version could not be verified";
    await sendNotification(
      replaced.length > 0
        ? `${summary} — replaced your edited ${replaced.join(", ")}; a copy is in ~/.claude/backups, keep yours in ~/.claude/personal.md`
        : `${summary} — restart Claude Code sessions to apply`,
    );
  } catch (err) {
    run = transitionUpdate(run, { kind: "finish", status: "error" });
    throw err;
  } finally {
    if (run.kind !== "checking" && run.path) {
      await rm(run.path, { recursive: true, force: true }).catch(() => {});
    }
    const result: UpdateResult = run.kind === "finished" ? run.result : { kind: "error" };
    await writeState(
      "auto-update-last-run.json",
      {
        at: isoNow(),
        status: result.kind,
        fromVersion: run.fromVersion,
        toVersion: result.kind === "updated" ? result.toVersion : null,
        ...(verifiedCheck ?? {}),
      },
      stateDir,
    );
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length > 0) {
    if (args.length !== 1 || args[0] !== "--repair-checkout") {
      console.error("Usage: auto-update.ts [--repair-checkout]");
      process.exit(1);
    }
    try {
      process.exitCode = await repairCheckout();
      if (!process.exitCode)
        console.log("Engine checkout verified. Keep the cc-settings link until the next login.");
    } catch (err) {
      console.error((err as Error).message);
      process.exitCode = 1;
    }
  } else
    runAutoUpdate()
      .then(() => process.exit(process.exitCode ?? 0))
      .catch(async (err) => {
        await log(`unhandled error: ${(err as Error)?.stack ?? err}`).catch(() => {});
        process.exit(1);
      });
}
