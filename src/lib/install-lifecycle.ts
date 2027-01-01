import { constants as fsConstants, existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  listAntigravityBackupIds,
  restoreAntigravityCompensation,
  rollbackAntigravity,
  uninstallAntigravity,
} from "./antigravity-install.ts";
import { antigravityPaths, validateAntigravityStatePaths } from "./antigravity-state.ts";
import {
  assertClaudeLifecycleOwnershipUnchanged,
  captureClaudeLifecycleOwnership,
  captureClaudeSharedExplicitDrift,
  captureClaudeSharedExplicitDriftAfterFailure,
  captureClaudeSharedExplicitState,
  type ClaudeLifecycleOwnershipSnapshot,
  claudeManagedPath,
  type ClaudeSharedExplicitDrift,
  type ClaudeSharedExplicitSnapshot,
  regularFileHash,
  removeClaudeFilesWithHashes,
  removeOwnedClaudeFiles,
  restoreClaudeSharedExplicitDrift,
  unownedClaudeUninstallError,
  validateClaudeInstallBoundaries,
  validateClaudeManagedFiles,
  validateClaudeNodeModulesOwnership,
} from "./claude-install-ownership.ts";
import { installDependencies, installPinnedTools } from "./claude-install-settings.ts";
import { currentClaudeManagedSourceFiles } from "./claude-managed-file-manifests.ts";
import {
  checkCliTools,
  onePasswordPreflight,
  printPreflightReport,
  probeClaudeVersionWarning,
} from "./cli-preflight.ts";
import type { EngineDescriptor } from "./code-intel-engine.ts";
import {
  codexInstallPaths,
  listCodexSharedBackupIds,
  restoreCodexCompensation,
  rollbackCodex,
  uninstallCodex,
  validateCodexInstallBoundaries,
} from "./codex-install.ts";
import { error, info, phase, success, warn, withProgress } from "./colors.ts";
import { composeSettings } from "./compose-settings.ts";
import { installEngineCoreBinary } from "./engine-core-bin.ts";
import { writeSrcManifest } from "./hooks-fingerprint.ts";
import {
  ClaudePrewriteOwnershipChangedError,
  listClaudeSharedBackupIds,
  prepareClaudeCompensation,
  prepareClaudeRollback,
  type PreparedClaudeRollback,
} from "./install-cmds.ts";
import {
  claudeBackupScheduleSidecar,
  type ClaudeBackupSnapshot,
  claudeBackupStateSidecar,
  createBackup,
  createDirectories,
  installConfigFiles,
  installTsSources,
  preflightInstallSource,
} from "./install-fs.ts";
import { acquireInstallLock, InstallLockError } from "./install-lock.ts";
import {
  includesTarget,
  type InstallArgs,
  isCombinedTarget,
  type ResolvedInstallTarget,
} from "./install-types.ts";
import { atomicWriteJson, readJsonOrNull } from "./json-io.ts";
import { stripManagedSettings } from "./light-profile.ts";
import {
  CLAUDE_JSON_PATH,
  type McpServers,
  pruneSettingsMcpServers,
  removeManagedMcpServers,
} from "./mcp.ts";
import type { OnePasswordProbe } from "./onepassword.ts";
import {
  CLAUDE_DIR,
  createInstallBackupId as createSharedBackupId,
  getTimestamp,
  mapConcurrent,
  os,
} from "./platform.ts";
import { isInteractive, promptYn } from "./prompts.ts";
import { installRsrc } from "./rsrc.ts";
import {
  autoUpdateJobLoaded,
  type AutoUpdateStateSnapshot,
  decideAutoUpdate,
  registerAutoUpdate,
  restoreAutoUpdateState,
  serializeAutoUpdateState,
  snapshotAutoUpdateState,
  unregisterAutoUpdate,
} from "./schedule.ts";

const IO_CONCURRENCY = 32;
const SHARED_BACKUP_ID = /^\d{14}-\d{3}-\d+-\d+$/;

export interface ReusableBackupSnapshot {
  snapshot: ClaudeBackupSnapshot;
  sharedExplicitState: ClaudeSharedExplicitSnapshot;
  autoUpdateSnapshot?: AutoUpdateStateSnapshot | null;
}

function serializeClaudeBackupState(snapshot: ClaudeBackupSnapshot): string {
  return `${JSON.stringify(
    {
      version: 3,
      present: snapshot.present,
      shared_owned_files_present: snapshot.sharedOwnedFilesPresent,
      managed_files_manifest_version: snapshot.managedFilesManifestVersion ?? null,
      restore_scope: snapshot.restoreScope ?? "exact",
      node_modules_target: snapshot.nodeModulesTarget ?? null,
      managed_files: snapshot.managedFiles ?? {},
    },
    null,
    2,
  )}\n`;
}

function sharedExplicitStateMatches(
  left: ClaudeSharedExplicitSnapshot,
  right: ClaudeSharedExplicitSnapshot,
): boolean {
  return (
    left.settings.present === right.settings.present &&
    left.settings.hash === right.settings.hash &&
    left.global.present === right.global.present &&
    left.global.hash === right.global.hash
  );
}

async function pruneOldClaudeBackups(
  backupDir: string,
  preserveBackupName: string | null,
): Promise<void> {
  const kept = (await readdir(backupDir)).filter((e) => /^backup-.*\.tar\.gz$/.test(e)).sort();
  await Promise.all(kept.map((name) => chmod(join(backupDir, name), 0o600).catch(() => {})));
  if (kept.length > 5) {
    const stale = kept.filter((name) => name !== preserveBackupName).slice(0, kept.length - 5);
    await Promise.all(
      stale.flatMap((old) => [
        rm(join(backupDir, old), { force: true }).catch(() => {}),
        rm(claudeBackupScheduleSidecar(join(backupDir, old)), { force: true }).catch(() => {}),
        rm(claudeBackupStateSidecar(join(backupDir, old)), { force: true }).catch(() => {}),
      ]),
    );
  }
}

/**
 * Promote an already-built temporary compensation archive into `~/.claude/backups/`
 * when the pre-install shared files (`settings.json`, `.claude.json`) are unchanged,
 * avoiding a duplicate `tar -czf` and second full-tree hash pass on happy-path reinstalls.
 * Copies rather than moves the archive so the compensation snapshot remains intact if a
 * later install step fails.
 */
export async function promoteReusableBackup(
  reusable: ReusableBackupSnapshot | undefined,
  options: { backupId?: string; preserveBackupName?: string } = {},
): Promise<boolean> {
  if (!reusable?.snapshot.archivePath) return false;
  const srcArchive = reusable.snapshot.archivePath;
  const srcMeta = await lstat(srcArchive).catch(() => null);
  if (!srcMeta?.isFile() || srcMeta.isSymbolicLink()) return false;
  const currentShared = await captureClaudeSharedExplicitState();
  if (!sharedExplicitStateMatches(reusable.sharedExplicitState, currentShared)) return false;

  const backupDir = join(CLAUDE_DIR, "backups");
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  await chmod(backupDir, 0o700).catch(() => {});
  let preserveBackupName: string | null = null;
  if (options.preserveBackupName !== undefined) {
    const name = options.preserveBackupName;
    if (
      basename(name) !== name ||
      !/^backup-.*\.tar\.gz$/.test(name) ||
      !(await lstat(join(backupDir, name)).catch(() => null))?.isFile()
    ) {
      throw new Error(`Invalid Claude backup retention exemption: ${name}`);
    }
    preserveBackupName = name;
  }
  if (options.backupId !== undefined && !SHARED_BACKUP_ID.test(options.backupId)) {
    throw new Error(`Invalid shared backup identifier: ${options.backupId}`);
  }

  const stamp = getTimestamp();
  let archive = join(backupDir, `backup-${options.backupId ?? stamp}.tar.gz`);
  let suffix = 1;
  while (
    existsSync(archive) ||
    existsSync(claudeBackupScheduleSidecar(archive)) ||
    existsSync(claudeBackupStateSidecar(archive))
  ) {
    if (options.backupId) {
      throw new Error(`Shared Claude backup already exists: ${options.backupId}`);
    }
    archive = join(backupDir, `backup-${stamp}z${String(suffix++).padStart(3, "0")}.tar.gz`);
  }

  await copyFile(srcArchive, archive, fsConstants.COPYFILE_EXCL);
  await chmod(archive, 0o600);

  const sidecar = claudeBackupScheduleSidecar(archive);
  const stateSidecar = claudeBackupStateSidecar(archive);
  const promotedSnapshot: ClaudeBackupSnapshot = {
    ...reusable.snapshot,
    archivePath: archive,
  };
  try {
    const scheduleSnapshot =
      reusable.autoUpdateSnapshot !== undefined
        ? reusable.autoUpdateSnapshot
        : await snapshotAutoUpdateState();
    await Promise.all([
      writeFile(sidecar, serializeAutoUpdateState(scheduleSnapshot), {
        flag: "wx",
        mode: 0o600,
      }),
      writeFile(stateSidecar, serializeClaudeBackupState(promotedSnapshot), {
        flag: "wx",
        mode: 0o600,
      }),
    ]);
  } catch (cause) {
    await Promise.all([
      rm(archive, { force: true }).catch(() => {}),
      rm(sidecar, { force: true }).catch(() => {}),
      rm(stateSidecar, { force: true }).catch(() => {}),
    ]);
    throw cause;
  }

  await pruneOldClaudeBackups(backupDir, preserveBackupName);
  return true;
}

async function cloneSnapshotForCompensation(
  snapshot: ClaudeBackupSnapshot,
  backupId?: string,
): Promise<ClaudeBackupSnapshot> {
  if (!snapshot.archivePath) return snapshot;
  const tmpDir = join(CLAUDE_DIR, "tmp");
  await mkdir(tmpDir, { recursive: true, mode: 0o700 });
  await chmod(tmpDir, 0o700).catch(() => {});
  const stamp = getTimestamp();
  let archive = join(tmpDir, `compensation-${backupId ?? stamp}.tar.gz`);
  let suffix = 1;
  while (existsSync(archive)) {
    archive = join(
      tmpDir,
      `compensation-${backupId ?? stamp}z${String(suffix++).padStart(3, "0")}.tar.gz`,
    );
  }
  await copyFile(snapshot.archivePath, archive, fsConstants.COPYFILE_EXCL);
  await chmod(archive, 0o600);
  return { ...snapshot, archivePath: archive };
}
import { readSettingsBaseline } from "./settings-baseline.ts";
import { type ParsedSentinel, readDestructiveSentinel } from "./version-delta.ts";

export { createSharedBackupId };

// --- Auto-update enrollment ----------------------------------------------

/**
 * Resolve + apply the auto-update enrollment decision, then (re)register or
 * unregister the launchd job to match. macOS-only — on other platforms this
 * only prints a note (once, when the user explicitly tried the flag) and
 * leaves the sentinel field untouched (absent, not "declined").
 *
 * Returns the enrollment value to persist in the sentinel: true/false when a
 * decision was made this run, undefined when nothing should be written
 * (non-macOS, or a non-interactive run with no prior decision).
 */
export function assertAutoUpdateRequestDoesNotClaimIndependentState(
  args: InstallArgs,
  snapshot: AutoUpdateStateSnapshot | null,
): void {
  if (snapshot?.restoreMode === "independent-preserve-only" && args.autoUpdate !== null) {
    throw new Error(
      "An independent same-label auto-update job already exists. Remove or rename it before using --auto-update.",
    );
  }
}

const AUTO_UPDATE_QUESTION =
  "Enable daily auto-update? Pulls cc-settings and re-runs setup at 10am";

/** Ask the auto-update question before the install starts, when the run would
 *  ask it at all. Returns the answer, or undefined when no question applies;
 *  pass the result to applyAutoUpdate. */
export async function askAutoUpdateUpfront(
  args: InstallArgs,
  prior: boolean | null,
): Promise<boolean | undefined> {
  if (os !== "macos" || !isInteractive() || args.autoUpdate !== null || prior === false) {
    return undefined;
  }
  // Only an enrolled sentinel needs the launchd probe, and the probe touches
  // ~/Library, so it runs after the same boundary check the install lock does.
  let jobPresent = false;
  if (prior === true) {
    await validateClaudeInstallBoundaries();
    jobPresent = await autoUpdateJobLoaded();
  }
  const decision = decideAutoUpdate({
    flag: args.autoUpdate,
    sentinelValue: prior ?? undefined,
    isTTY: true,
    jobPresent,
  });
  if (decision.kind !== "ask") return undefined;
  return promptYn(AUTO_UPDATE_QUESTION, true);
}

export async function applyAutoUpdate(
  args: InstallArgs,
  prior: boolean | null,
  snapshot: AutoUpdateStateSnapshot | null,
  enrolledRepoPath: string,
  upfrontAnswer?: boolean,
): Promise<boolean | undefined> {
  if (os !== "macos") {
    if (args.autoUpdate !== null) warn("--auto-update is macOS-only; ignoring");
    else info("Auto-update is macOS-only — skipping (nothing to enroll on this platform).");
    return undefined;
  }

  if (snapshot?.restoreMode === "independent-preserve-only") {
    return undefined;
  }

  // Corroborate a sentinel claiming auto_update:true against the real
  // launchd job — an unauthenticated sentinel alone must never be able to
  // (re)register a job that isn't actually loaded. See decideAutoUpdate().
  const jobPresent = await autoUpdateJobLoaded();

  const decision = decideAutoUpdate({
    flag: args.autoUpdate,
    sentinelValue: prior ?? undefined,
    isTTY: isInteractive(),
    jobPresent,
  });

  let enrolled: boolean | undefined;
  if (decision.kind === "ask") {
    enrolled = upfrontAnswer ?? (await promptYn(AUTO_UPDATE_QUESTION, true));
  } else {
    enrolled = decision.enrolled;
  }

  if (enrolled === true) {
    const result = await registerAutoUpdate(CLAUDE_DIR, homedir(), enrolledRepoPath);
    if (result.ok) success("Auto-update enabled — daily at 10:00 local time.");
    else {
      throw new Error(`Auto-update registration failed: ${result.reason ?? "unknown error"}`);
    }
  } else if (enrolled === false) {
    const result = await unregisterAutoUpdate();
    if (!result.ok) throw new Error("Failed to disable the cc-settings auto-update job");
  }

  return enrolled;
}

export async function resolveEnrolledRepoPath(sourceDir: string): Promise<string> {
  const override = process.env.CC_SETTINGS_ENROLLED_REPO;
  if (!override) return sourceDir;

  const expected = process.env.CC_EXPECTED_REPO;
  if (!expected) {
    throw new Error("CC_SETTINGS_ENROLLED_REPO requires the enrolled-path verification pin");
  }
  const [resolvedOverride, resolvedExpected] = await Promise.all([
    realpath(override),
    realpath(expected),
  ]);
  if (resolvedOverride !== resolvedExpected) {
    throw new Error("CC_SETTINGS_ENROLLED_REPO does not match the enrolled-path verification pin");
  }
  return resolvedOverride;
}

interface PreparedClaudeUninstall {
  sourceDir: string;
  sentinel: ParsedSentinel;
  full: Awaited<ReturnType<typeof composeSettings>>;
  settingsPath: string;
  nodeModulesTarget: string | null;
  snapshot: ClaudeLifecycleOwnershipSnapshot;
  previousTeamSettings: Record<string, unknown> | undefined;
}

async function prepareClaudeUninstall(sourceDir: string): Promise<PreparedClaudeUninstall | null> {
  const sentinel = await readDestructiveSentinel(CLAUDE_DIR);
  if (sentinel === null) return null;
  const nodeModulesTarget = await validateClaudeNodeModulesOwnership(sentinel);
  if (sentinel.ownership.kind === "legacy") throw unownedClaudeUninstallError();
  await validateClaudeManagedFiles(
    sentinel.ownership,
    sourceDir,
    sentinel.profile ?? "full",
    sentinel.darkroom,
  );
  const full = await composeSettings(sourceDir);
  const settingsPath = join(CLAUDE_DIR, "settings.json");
  // Parse every config the uninstall may rewrite before another product is
  // mutated. The cleanup helpers read again during execution, but deterministic
  // corrupt-state failures have already failed closed here.
  await Promise.all([readJsonOrNull(settingsPath), readJsonOrNull(CLAUDE_JSON_PATH)]);
  const managedFiles = sentinel.ownership.kind === "owned" ? sentinel.ownership.files : {};
  const snapshot = await captureClaudeLifecycleOwnership(
    managedFiles,
    Object.keys(managedFiles),
    nodeModulesTarget,
  );
  // Read before removeOwnedClaudeFiles deletes the baseline with the rest of
  // the managed footprint.
  const previousTeamSettings = (await readSettingsBaseline(CLAUDE_DIR))?.team_settings;
  return {
    sourceDir,
    sentinel,
    full,
    settingsPath,
    nodeModulesTarget,
    snapshot,
    previousTeamSettings,
  };
}

async function uninstallClaude(
  prepared: PreparedClaudeUninstall,
  preserveIndependentScheduler = false,
  schedulerPhase?: {
    before: () => Promise<void>;
    after: () => Promise<void>;
  },
): Promise<void> {
  const {
    sourceDir,
    sentinel,
    full,
    settingsPath,
    nodeModulesTarget,
    snapshot,
    previousTeamSettings,
  } = prepared;
  await assertClaudeLifecycleOwnershipUnchanged(snapshot);
  const teamMcp = structuredClone(full.mcpServers ?? {}) as McpServers;
  await pruneSettingsMcpServers(settingsPath, teamMcp, sentinel.mcp_written);
  const current = await readJsonOrNull(settingsPath);
  if (current !== null && typeof current === "object" && !Array.isArray(current)) {
    const { mcpServers: _managedMcp, ...settingsWithoutMcp } = full;
    const cleaned = stripManagedSettings(
      current as Record<string, unknown>,
      settingsWithoutMcp,
      previousTeamSettings,
    );
    for (const key of ["$schema", "statusLine"] as const) {
      if (key in cleaned && JSON.stringify(cleaned[key]) === JSON.stringify(full[key])) {
        delete cleaned[key];
      }
    }
    await atomicWriteJson(settingsPath, cleaned);
  }
  await removeManagedMcpServers(full, CLAUDE_JSON_PATH, sentinel.mcp_written);
  await removeOwnedClaudeFiles(
    sourceDir,
    sentinel.profile ?? "full",
    sentinel.ownership,
    nodeModulesTarget,
    sentinel.darkroom,
  );
  await schedulerPhase?.before();
  const [, scheduleRemoval] = await Promise.all([
    rm(join(CLAUDE_DIR, ".cc-settings-version"), { force: true }),
    preserveIndependentScheduler
      ? Promise.resolve({ ok: true, removed: false })
      : unregisterAutoUpdate(),
  ]);
  if (!scheduleRemoval.ok) throw new Error("Failed to remove the cc-settings auto-update job");
  await schedulerPhase?.after();
}

type CombinedOperation = "install" | "rollback" | "uninstall";

interface CombinedHeld {
  codex: string | null;
  antigravity: string | null;
  autoUpdate: AutoUpdateStateSnapshot | null;
  drift: ClaudeSharedExplicitDrift;
}

/**
 * Compensation restores the other selected products in every
 * phase, Claude files from "files" on, and the auto-update job only in
 * "scheduler". `baseline` is the shared-state snapshot taken when the scheduler
 * step began; null once its drift has been recorded.
 */
export type CombinedTxn =
  | (CombinedHeld & { phase: "unstarted"; claude: PreparedClaudeRollback | null })
  | (CombinedHeld & { phase: "files"; claude: PreparedClaudeRollback })
  | (CombinedHeld & {
      phase: "scheduler";
      claude: PreparedClaudeRollback;
      baseline: ClaudeSharedExplicitSnapshot | null;
    });

export type CombinedTxnEvent =
  | { type: "autoUpdate"; snapshot: AutoUpdateStateSnapshot | null }
  | { type: "claude"; compensation: PreparedClaudeRollback }
  | { type: "codex"; compensation: string | null }
  | { type: "antigravity"; compensation: string }
  | { type: "drift"; drift: ClaudeSharedExplicitDrift }
  | { type: "files" }
  | { type: "scheduler"; baseline: ClaudeSharedExplicitSnapshot }
  | { type: "scheduled"; drift: ClaudeSharedExplicitDrift };

function advanceCombinedTxn(txn: CombinedTxn, event: CombinedTxnEvent): CombinedTxn {
  switch (event.type) {
    case "autoUpdate":
    case "claude":
    case "codex":
    case "antigravity":
      if (txn.phase !== "unstarted") {
        throw new Error(`Combined ${event.type} compensation must be held before Claude mutates`);
      }
      if (event.type === "autoUpdate") return { ...txn, autoUpdate: event.snapshot };
      if (event.type === "claude") return { ...txn, claude: event.compensation };
      return { ...txn, [event.type]: event.compensation };
    case "drift":
      return { ...txn, drift: { ...txn.drift, ...event.drift } };
    case "files":
      if (txn.phase !== "unstarted" || txn.claude === null) {
        throw new Error("Claude files phase requires prepared Claude compensation");
      }
      return { ...txn, phase: "files", claude: txn.claude };
    case "scheduler":
      if (txn.phase === "unstarted") {
        throw new Error("Claude scheduler phase requires the files phase");
      }
      return { ...txn, phase: "scheduler", baseline: event.baseline };
    case "scheduled":
      if (txn.phase !== "scheduler") {
        throw new Error("Claude scheduler drift recorded outside the scheduler phase");
      }
      return { ...txn, drift: { ...txn.drift, ...event.drift }, baseline: null };
  }
}

async function restoreCombinedAfterClaudeFailure(txn: CombinedTxn, cause: unknown): Promise<void> {
  const restoreFailures: unknown[] = [];
  if (txn.antigravity) {
    try {
      await restoreAntigravityCompensation(txn.antigravity);
    } catch (restoreCause) {
      restoreFailures.push(restoreCause);
    }
  }
  if (txn.codex) {
    try {
      await restoreCodexCompensation(txn.codex);
    } catch (restoreCause) {
      restoreFailures.push(restoreCause);
    }
  }
  if (txn.phase !== "unstarted") {
    try {
      await txn.claude.execute();
    } catch (restoreCause) {
      restoreFailures.push(restoreCause);
    }
  }
  if (txn.phase === "scheduler") {
    try {
      await restoreAutoUpdateState(txn.autoUpdate);
    } catch (restoreCause) {
      restoreFailures.push(restoreCause);
    }
  }
  if (txn.phase !== "unstarted") {
    try {
      await restoreClaudeSharedExplicitDrift(txn.drift);
    } catch (restoreCause) {
      restoreFailures.push(restoreCause);
    }
  }
  if (restoreFailures.length > 0) {
    throw new AggregateError(
      [cause, ...restoreFailures],
      "Combined install operation failed and exact compensation was incomplete",
    );
  }
}

async function restoreCodexAfterClaudePrewriteChange(
  codexCompensation: string | null,
  cause: ClaudePrewriteOwnershipChangedError,
  operation: CombinedOperation,
): Promise<void> {
  if (!codexCompensation) return;
  try {
    await restoreCodexCompensation(codexCompensation);
  } catch (restoreCause) {
    throw new AggregateError(
      [cause, restoreCause],
      `Combined ${operation} detected a concurrent Claude edit and Codex compensation failed`,
    );
  }
}

/** A forward step. A nonzero exit code stops the run and compensates. */
export type CombinedStep = () => Promise<number | undefined>;

export interface CombinedTransaction {
  readonly state: CombinedTxn;
  dispatch(event: CombinedTxnEvent): void;
  /** Wraps the step that changes the auto-update job (uninstallClaude, prepareClaudeRollback). */
  readonly schedulerPhase: { before(): Promise<void>; after(): Promise<void> };
  /**
   * Runs the steps in order and compensates at most once, on a throw or a
   * nonzero exit code. `cleanup` runs before the held Claude compensation's.
   */
  run(steps: readonly CombinedStep[], cleanup?: () => Promise<void>): Promise<number>;
}

export function createCombinedTxn(operation: CombinedOperation): CombinedTransaction {
  let txn: CombinedTxn = {
    phase: "unstarted",
    claude: null,
    codex: null,
    antigravity: null,
    autoUpdate: null,
    drift: {},
  };
  const dispatch = (event: CombinedTxnEvent): void => {
    txn = advanceCombinedTxn(txn, event);
  };
  const compensate = async (cause: unknown): Promise<void> => {
    const held = txn;
    if (held.claude === null && held.codex === null && held.antigravity === null) return;
    if (cause instanceof ClaudePrewriteOwnershipChangedError) {
      if (held.antigravity) {
        await restoreCombinedAfterClaudeFailure(
          { ...held, phase: "unstarted", claude: null },
          cause,
        );
      } else {
        await restoreCodexAfterClaudePrewriteChange(held.codex, cause, operation);
      }
      return;
    }
    if (held.phase === "scheduler" && held.baseline) {
      const drift = await captureClaudeSharedExplicitDriftAfterFailure(held.baseline);
      await restoreCombinedAfterClaudeFailure(
        { ...held, drift: { ...held.drift, ...drift } },
        cause,
      );
      return;
    }
    await restoreCombinedAfterClaudeFailure(held, cause);
  };
  return {
    get state() {
      return txn;
    },
    dispatch,
    schedulerPhase: {
      before: async () => {
        dispatch({ type: "scheduler", baseline: await captureClaudeSharedExplicitState() });
      },
      after: async () => {
        if (txn.phase !== "scheduler" || txn.baseline === null) return;
        dispatch({
          type: "scheduled",
          drift: await captureClaudeSharedExplicitDrift(txn.baseline),
        });
      },
    },
    run: async (steps, cleanup) => {
      try {
        let code = 0;
        try {
          for (const step of steps) {
            code = (await step()) ?? 0;
            if (code !== 0) break;
          }
        } catch (cause) {
          await compensate(cause);
          throw cause;
        }
        if (code !== 0) await compensate(new Error(`Claude ${operation} exited ${code}`));
        return code;
      } finally {
        await cleanup?.();
        await txn.claude?.cleanup();
      }
    },
  };
}

export async function runSelectedRollback(
  target: ResolvedInstallTarget,
  backup: string | true,
  sourceDir: string,
): Promise<number> {
  let selectedBackup = backup;
  const combined = isCombinedTarget(target);
  const antigravity = includesTarget(target, "antigravity");
  const backupProducts = antigravity ? "selected products" : "Claude/Codex";
  if (combined) {
    const [claudeIds, codexIds, antigravityIds] = await Promise.all([
      listClaudeSharedBackupIds(),
      includesTarget(target, "codex") ? listCodexSharedBackupIds() : null,
      antigravity ? listAntigravityBackupIds() : null,
    ]);
    const index = [codexIds, antigravityIds]
      .filter((ids) => ids !== null)
      .map((ids) => new Set(ids));
    const commonIds = claudeIds.filter((id) => index.every((ids) => ids.has(id)));
    if (backup === true) {
      const newestCommonId = commonIds[0];
      if (!newestCommonId) {
        throw new Error(`No paired ${backupProducts} backup found for combined rollback`);
      }
      selectedBackup = newestCommonId;
    } else {
      const matches = commonIds.filter((id) => id.includes(backup));
      if (matches.length === 0) {
        throw new Error(
          `No paired ${backupProducts} backup matches ${backup}. Available paired backups: ${commonIds.slice(0, 5).join(", ") || "none"}`,
        );
      }
      if (matches.length > 1) {
        throw new Error(
          `Paired ${backupProducts} backup target ${backup} is ambiguous. Use a longer or full backup ID.`,
        );
      }
      selectedBackup = matches[0] as string;
    }
  }
  const txn = createCombinedTxn("rollback");
  const claudePreparation = includesTarget(target, "claude")
    ? await prepareClaudeRollback(selectedBackup, {
        prepareManagedAbsent: async () => {
          const prepared = await prepareClaudeUninstall(sourceDir);
          let execution: Promise<number> | null = null;
          return {
            execute: () => {
              execution ??= prepared
                ? uninstallClaude(
                    prepared,
                    txn.state.autoUpdate?.restoreMode === "independent-preserve-only",
                    txn.schedulerPhase,
                  ).then(() => 0)
                : Promise.resolve(0);
              return execution;
            },
            cleanup: async () => {},
          };
        },
        schedulerPhase: txn.schedulerPhase,
      })
    : null;
  if (typeof claudePreparation === "number") return claudePreparation;

  let restoredCodexBackup: string | null = null;
  let restoredAntigravityBackup: string | null = null;
  const backupId = combined ? createSharedBackupId() : undefined;
  const code = await txn.run(
    [
      async () => {
        if (!claudePreparation) return;
        txn.dispatch({ type: "autoUpdate", snapshot: await snapshotAutoUpdateState() });
        const compensationSnapshot = combined
          ? await cloneSnapshotForCompensation(
              await createBackup({
                preserveBackupName: claudePreparation.selectedArchiveName,
                backupId,
              }),
              backupId,
            )
          : await createBackup({ temporary: true, backupId });
        txn.dispatch({
          type: "claude",
          compensation: await prepareClaudeCompensation(
            compensationSnapshot,
            claudePreparation.targetManagedPaths,
            { deferExtraction: true },
          ),
        });
      },
      async () => {
        if (!includesTarget(target, "codex")) return;
        const result = await rollbackCodex({ target: selectedBackup, backupId });
        txn.dispatch({ type: "codex", compensation: result.compensationBackup });
        restoredCodexBackup = result.restoredBackup;
      },
      async () => {
        if (!antigravity) return;
        const result = await rollbackAntigravity(selectedBackup, backupId);
        txn.dispatch({ type: "antigravity", compensation: result.compensationBackup });
        restoredAntigravityBackup = result.restoredBackup;
      },
      async () => {
        if (!claudePreparation) return;
        txn.dispatch({ type: "files" });
        return claudePreparation.execute();
      },
    ],
    async () => {
      await claudePreparation?.cleanup();
    },
  );
  if (code !== 0) return code;
  if (restoredCodexBackup) success(`Codex restored from backup ${restoredCodexBackup}`);
  if (restoredAntigravityBackup)
    success(`Antigravity restored from backup ${restoredAntigravityBackup}`);
  return 0;
}

export async function runSelectedUninstall(
  target: ResolvedInstallTarget,
  sourceDir: string,
): Promise<number> {
  const claudePreparation = includesTarget(target, "claude")
    ? await prepareClaudeUninstall(sourceDir)
    : null;
  const txn = createCombinedTxn("uninstall");
  const backupId = isCombinedTarget(target) ? createSharedBackupId() : undefined;
  await txn.run([
    async () => {
      let permanentSnapshot: ClaudeBackupSnapshot | null = null;
      if (includesTarget(target, "claude") && isCombinedTarget(target)) {
        permanentSnapshot = await createBackup({
          backupId,
          managedAbsent: claudePreparation === null,
        });
      }
      if (!claudePreparation) return;
      txn.dispatch({ type: "autoUpdate", snapshot: await snapshotAutoUpdateState() });
      const compensationSnapshot = permanentSnapshot
        ? await cloneSnapshotForCompensation(permanentSnapshot, backupId)
        : await createBackup({ temporary: true, backupId });
      txn.dispatch({
        type: "claude",
        compensation: await prepareClaudeCompensation(compensationSnapshot, [], {
          deferExtraction: true,
        }),
      });
    },
    async () => {
      const claudeSharedBaseline = claudePreparation
        ? await captureClaudeSharedExplicitState()
        : null;
      if (includesTarget(target, "codex")) {
        txn.dispatch({
          type: "codex",
          compensation: await uninstallCodex({ sourceDir, backupId }),
        });
      }
      if (includesTarget(target, "antigravity")) {
        const compensation = await uninstallAntigravity(backupId);
        if (compensation) txn.dispatch({ type: "antigravity", compensation });
      }
      if (claudeSharedBaseline) {
        txn.dispatch({
          type: "drift",
          drift: await captureClaudeSharedExplicitDrift(claudeSharedBaseline),
        });
      }
    },
    async () => {
      if (!claudePreparation) return;
      txn.dispatch({ type: "files" });
      await uninstallClaude(
        claudePreparation,
        txn.state.autoUpdate?.restoreMode === "independent-preserve-only",
        txn.schedulerPhase,
      );
    },
  ]);
  const products = [
    ...(includesTarget(target, "claude") ? ["Claude Code"] : []),
    ...(includesTarget(target, "codex") ? ["Codex"] : []),
    ...(includesTarget(target, "antigravity") ? ["Antigravity"] : []),
  ];
  success(`Removed cc-settings from ${products.join(" + ")}`);
  // Plugins are never auto-removed (a user may still want engine-jev,
  // compaction-trigger, or legacy fast-jev-compaction without the rest of
  // cc-settings) — just point at the command that does.
  if (includesTarget(target, "claude")) {
    info(
      "Engine plugins compaction-trigger, context-report and drift-fuse were left installed:\n" +
        "  claude plugin remove compaction-trigger@cc-settings && " +
        "claude plugin remove context-report@cc-settings && " +
        "claude plugin remove drift-fuse@cc-settings\n" +
        "If you also installed compaction senders per project, remove them separately:\n" +
        "  claude plugin remove engine-jev@cc-settings ; " +
        "claude plugin remove fast-jev-compaction@fast-jev-compaction",
    );
  }
  return 0;
}

// --- Main ----------------------------------------------------------------

/** Answers to the optional-tool questions setup asks before the install;
 *  undefined means the question was not asked. */
export interface OptionalToolAnswers {
  rsrc?: boolean;
  onePassword?: boolean;
  onePasswordProbe?: OnePasswordProbe | null;
}

export interface FullInstallPrefetch {
  claudeVersionWarning?: Promise<string | null>;
  reusableBackup?: ReusableBackupSnapshot;
}

/**
 * Run the full install path: deps → backup → dirs → clean → light-incompatible
 * removal → file copy → TS source copy → src manifest.
 *
 * PHASE ORDER IS CORRECTNESS-CRITICAL:
 *   clean before copy; fingerprint after settings write; manifest write for
 *   tamper defense. Do not reorder.
 */
export async function runFullInstall(
  args: InstallArgs,
  engine: EngineDescriptor,
  priorManagedFiles: Record<string, string>,
  priorNodeModulesTarget: string | null,
  ownershipSnapshot: ClaudeLifecycleOwnershipSnapshot,
  backup: boolean = true,
  backupId?: string,
  optionalTools: OptionalToolAnswers = {},
  prefetch: FullInstallPrefetch = {},
): Promise<Record<string, string>> {
  // Preflight BEFORE any destructive step. A bad --source (partial checkout,
  // wrong path) must abort here — while the existing install is still intact —
  // not after cleanOldConfig() has already wiped the managed footprint. Two
  // pre-clean gates: the source footprint is complete for this profile, and the
  // config/ fragments compose to a valid settings.json. composeSettings is
  // side-effect-free and runs again inside installSettings; the redundant read
  // of four small JSON files is a deliberate trade for a fail-closed guard.
  preflightInstallSource(args.sourceDir, args.profile, args.darkroom);
  await composeSettings(args.sourceDir);

  phase("Dependencies");
  const versionWarningPromise =
    args.profile === "full"
      ? (prefetch.claudeVersionWarning ?? probeClaudeVersionWarning())
      : Promise.resolve(null);
  await installDependencies(args.profile, engine);
  await installPinnedTools(args.profile);
  await installRsrc(args.profile, optionalTools.rsrc, args.fresh);
  printPreflightReport(checkCliTools());
  // Light installs set no model, so any Claude Code version works there.
  const claudeVersionWarn = await versionWarningPromise;
  if (claudeVersionWarn) warn(claudeVersionWarn);
  if (args.darkroom) {
    await onePasswordPreflight(
      args.profile,
      optionalTools.onePassword,
      undefined,
      optionalTools.onePasswordProbe,
    );
  }

  await assertClaudeLifecycleOwnershipUnchanged(ownershipSnapshot);
  if (backup) {
    phase("Backup");
    const promoted = await withProgress("Backing up existing configuration", async () => {
      if (await promoteReusableBackup(prefetch.reusableBackup, { backupId })) {
        return true;
      }
      await createBackup({ backupId, managedFiles: priorManagedFiles });
      return false;
    });
    if (!promoted) {
      await assertClaudeLifecycleOwnershipUnchanged(ownershipSnapshot);
    }
  }

  phase("Configuration files");
  await removeClaudeFilesWithHashes(priorManagedFiles, priorNodeModulesTarget);
  await createDirectories();
  const pkgVersion = await readFile(join(args.sourceDir, "package.json"), "utf8")
    .then((raw) => (JSON.parse(raw) as { version?: string }).version ?? "0.0.0")
    .catch(() => "0.0.0");
  await installEngineCoreBinary(args.sourceDir, pkgVersion, CLAUDE_DIR);
  // Disjoint destination trees (config dirs vs ~/.claude/src), so install both
  // in parallel. Both must follow the clean above. For light, installConfigFiles
  // owns the full footprint: it copies the LIGHT_SKILLS subset and prunes every
  // full-only target (CLAUDE.md, AGENTS.md, agents/, rules/, profiles/, docs/).
  // allSettled so no copy is still writing into ~/.claude when a failure
  // unwinds into compensation.
  const copies = await Promise.allSettled([
    installConfigFiles(args.sourceDir, args.profile, args.darkroom),
    installTsSources(args.sourceDir),
  ]);
  for (const copy of copies) if (copy.status === "rejected") throw copy.reason;
  // Content manifest of the just-installed ~/.claude/src tree — the
  // supply-chain layer that catches dropped/patched script content. A failed
  // write aborts because the sentinel must never claim missing metadata.
  // Reuse the runtime file hashes from writeSrcManifest so ~215 src/ files are
  // only read and SHA-256 hashed once.
  const allManagedFiles = currentClaudeManagedSourceFiles(args.profile, args.darkroom);
  const managedRuntimeFiles: string[] = [];
  const nonRuntimeFiles: Array<readonly [source: string, destination: string]> = [];
  for (const { source, destination } of allManagedFiles) {
    if (destination.startsWith("src/")) {
      managedRuntimeFiles.push(destination.slice("src/".length));
    } else {
      nonRuntimeFiles.push([join(args.sourceDir, source), destination]);
    }
  }
  const [manifestResult, nonRuntimeHashesResult] = await Promise.allSettled([
    writeSrcManifest(join(CLAUDE_DIR, "src"), CLAUDE_DIR, managedRuntimeFiles),
    mapConcurrent(nonRuntimeFiles, IO_CONCURRENCY, async ([source, relativeDestination]) => {
      const sourceMeta = await lstat(source).catch((cause) => {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw cause;
      });
      if (!sourceMeta?.isFile()) return null;
      const installedHash = await regularFileHash(claudeManagedPath(relativeDestination));
      return installedHash !== null ? ([relativeDestination, installedHash] as const) : null;
    }),
  ]);
  if (manifestResult.status === "rejected") throw manifestResult.reason;
  if (nonRuntimeHashesResult.status === "rejected") throw nonRuntimeHashesResult.reason;
  const managed: Record<string, string> = {};
  for (const entry of nonRuntimeHashesResult.value) {
    if (entry) managed[entry[0]] = entry[1];
  }
  for (const rel of managedRuntimeFiles) {
    const hash = manifestResult.value.files[rel];
    if (hash) managed[`src/${rel}`] = hash;
  }
  return managed;
}

function installLockPaths(target: ResolvedInstallTarget): string[] {
  const paths: string[] = [];
  if (includesTarget(target, "claude")) paths.push(join(CLAUDE_DIR, "tmp", "install.lock"));
  if (includesTarget(target, "codex")) {
    paths.push(join(codexInstallPaths().codexHome, "tmp", "install.lock"));
  }
  if (includesTarget(target, "antigravity")) paths.push(antigravityPaths().lock);
  return [...new Set(paths)].sort();
}

/** Run fn while holding the selected products' install locks.
 *  Returns 1 with a message if another install already holds it; otherwise
 *  returns fn's exit code and releases locks in reverse acquisition order. */
export async function underInstallLock(
  target: ResolvedInstallTarget,
  fn: () => Promise<number>,
): Promise<number> {
  await Promise.all([
    ...(includesTarget(target, "claude") ? [validateClaudeInstallBoundaries()] : []),
    ...(includesTarget(target, "codex") ? [validateCodexInstallBoundaries()] : []),
    ...(includesTarget(target, "antigravity") ? [validateAntigravityStatePaths()] : []),
  ]);
  const releases: Array<() => Promise<void>> = [];
  const releaseAll = async (): Promise<unknown[]> => {
    const failures: unknown[] = [];
    for (const release of releases.reverse()) {
      try {
        await release();
      } catch (err) {
        failures.push(err);
      }
    }
    return failures;
  };
  try {
    for (const lockPath of installLockPaths(target)) {
      releases.push(await acquireInstallLock(lockPath));
    }
  } catch (err) {
    const cleanupFailures = await releaseAll();
    if (cleanupFailures.length > 0) {
      throw new AggregateError(
        [err, ...cleanupFailures],
        "Install lock acquisition and cleanup failed",
      );
    }
    if (err instanceof InstallLockError) {
      error(err.message);
      return 1;
    }
    throw err;
  }
  let exitCode = 1;
  const failures: unknown[] = [];
  try {
    exitCode = await fn();
  } catch (err) {
    failures.push(err);
  }
  failures.push(...(await releaseAll()));
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, "Install operation and lock cleanup failed");
  }
  return exitCode;
}
