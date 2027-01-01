import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  archiveContainsUnit,
  assertContained,
  assertCurrentClaudeOwnershipMatches,
  assertManagedAbsentArchiveEmpty,
  assertSafeStagedPath,
  captureCurrentClaudeOwnership,
  type CurrentClaudeOwnershipSnapshot,
  isUnsafeTarEntry,
  managedRestoreAllowset,
  normalizeArchiveEntry,
  parseClaudeBackupState,
  restoreUnitsFromArchive,
  type StagedClaudeOwnership,
  validateStagedRestore,
} from "./claude-rollback-validation.ts";
import { error, heading, info, success, terminalText, warn } from "./colors.ts";
import { isCompactionSenderPlugin } from "./compaction-consent.ts";
import { writeFingerprint as writeHooksFingerprint } from "./hooks-fingerprint.ts";
import {
  claudeBackupScheduleSidecar,
  type ClaudeBackupSnapshot,
  claudeBackupStateSidecar,
} from "./install-fs.ts";
import { atomicWriteJson } from "./json-io.ts";
import { BACKUP_ONLY_PATHS, sharedDirOwnedFiles } from "./managed-paths.ts";
import { CLAUDE_DIR, mapConcurrent } from "./platform.ts";

const IO_CONCURRENCY = 32;
import {
  parseAutoUpdateState,
  restoreAutoUpdateState,
  snapshotAutoUpdateState,
  validateAutoUpdateStateSnapshot,
} from "./schedule.ts";

export { isUnsafeTarEntry, restoreUnitsFromArchive } from "./claude-rollback-validation.ts";
export function printHelp(version: string): void {
  heading(`Engine installer v${version}`);
  console.log("");
  console.log("Usage: bash setup.sh [flags]");
  console.log("       pwsh -File setup.ps1 [flags]");
  console.log("       bun src/setup.ts [flags]  (advanced/direct invocation)");

  function option(flag: string, description: string) {
    console.log(`  ${flag}`);
    console.log(terminalText(description, 4));
  }

  console.log("");
  heading("Inspect first");
  option("--dry-run", "Preview the install without writing files.");
  option("--status", "Check installed versions and settings.");
  option("--help, -h", "Show this guide.");

  console.log("");
  heading("Choose products and profile");
  option(
    "--target=<name>",
    "Choose claude, codex or antigravity. Use both for Claude and Codex, claude-antigravity for Claude and Antigravity, or all for all three.",
  );
  console.log(
    terminalText("The default, auto, selects Claude and checks for Codex and Antigravity.", 4),
  );
  option(
    "--light",
    "Claude gets the status line and share-learning. Codex gets managed instructions and runtime source without the plugin, agents or command rule. Antigravity always gets the full package.",
  );
  console.log(terminalText("Run setup again without --light to upgrade to full.", 4));
  option(
    "--darkroom",
    "Add Darkroom's optional studio layer (stack rules, studio skills, Figma MCP, 1Password/Linear hooks, and house voice). Off by default on fresh installs; preserved on upgrades.",
  );
  option(
    "--no-darkroom",
    "Install generic Core only, removing the Darkroom layer if previously installed.",
  );
  option("--source=<dir>", "Use a local checkout. Defaults to the parent of src/.");

  console.log("");
  heading("Configure Claude Code");
  option(
    "--interactive",
    "Review settings conflicts, permission additions and new hook groups. CC_INTERACTIVE=1 also enables prompts.",
  );
  option(
    "--accept-overrides",
    "Apply changed safety rules in ~/.claude/personal-overrides.json without asking. Otherwise setup asks in a terminal or stops in a script.",
  );
  option(
    "--auto-update=on|off",
    "Change the saved choice for daily updates at 10 am local time on macOS. Setup asks once in a terminal.",
  );
  option(
    "--migrate-only",
    "Merge settings.json and update the version record for Claude only, even with a combined target.",
  );

  console.log("");
  heading("Reset, restore or remove");
  option(
    "--fresh",
    "Remove Claude settings.json, prior install state and local approvals (.claude/settings.local.json) before reinstalling. Keeps login, history and memory. Recover with --rollback.",
  );
  option("--rollback[=ID]", "Restore the latest eligible backup or specify its ID.");
  option("--uninstall", "Remove managed files and keep backups.");
  console.log("");
  console.log(
    terminalText("Choose the target carefully. Rollback and uninstall cannot run with --dry-run."),
  );
  console.log(`
bash setup.sh --rollback
bash setup.sh --rollback=20260819120000
pwsh -File setup.ps1 --rollback`);
}

export interface PreparedClaudeRollback {
  selectedArchiveName?: string;
  targetManagedPaths?: string[];
  execute(): Promise<number>;
  cleanup(): Promise<void>;
}

export class ClaudePrewriteOwnershipChangedError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
  }
}

interface PrepareClaudeRollbackOptions {
  prepareManagedAbsent?: () => Promise<PreparedClaudeRollback>;
  schedulerPhase?: {
    before: () => Promise<void>;
    after: () => Promise<void>;
  };
}

interface PrepareClaudeCompensationOptions {
  afterManagedRemoval?: () => void | Promise<void>;
  deferExtraction?: boolean;
}

class StagedClaudeBackupChangedError extends Error {
  constructor(cause: unknown) {
    super("Prepared Claude backup changed before execution", { cause });
  }
}

const CLAUDE_SHARED_BACKUP_NAME = /^backup-(\d{14}-\d{3}-\d+-\d+)\.tar\.gz$/;

/** List complete shared-operation Claude backups without selecting or mutating one. */
export async function listClaudeSharedBackupIds(): Promise<string[]> {
  const backupDir = join(CLAUDE_DIR, "backups");
  const backupDirMetadata = await lstat(backupDir).catch(() => null);
  if (!backupDirMetadata) return [];
  if (!backupDirMetadata.isDirectory() || backupDirMetadata.isSymbolicLink()) {
    throw new Error(`Unsafe Claude backups directory: ${backupDir}`);
  }

  const ids: string[] = [];
  let firstInvalid: unknown = null;
  for (const entry of await readdir(backupDir, { withFileTypes: true })) {
    const match = CLAUDE_SHARED_BACKUP_NAME.exec(entry.name);
    if (!match || !entry.isFile()) continue;
    const archivePath = join(backupDir, entry.name);
    const archiveMetadata = await lstat(archivePath).catch(() => null);
    const sidecarPath = claudeBackupScheduleSidecar(archivePath);
    const sidecarMetadata = await lstat(sidecarPath).catch(() => null);
    const stateSidecarPath = claudeBackupStateSidecar(archivePath);
    const stateSidecarMetadata = await lstat(stateSidecarPath).catch(() => null);
    if (
      !archiveMetadata?.isFile() ||
      archiveMetadata.isSymbolicLink() ||
      !sidecarMetadata?.isFile() ||
      sidecarMetadata.isSymbolicLink() ||
      !stateSidecarMetadata?.isFile() ||
      stateSidecarMetadata.isSymbolicLink()
    ) {
      continue;
    }
    try {
      await validateAutoUpdateStateSnapshot(
        parseAutoUpdateState(await readFile(sidecarPath, "utf8")),
      );
      parseClaudeBackupState(await readFile(stateSidecarPath, "utf8"), archivePath);
      ids.push(match[1] as string);
    } catch (cause) {
      // Invalid scheduler metadata cannot form an exact cross-product restore point.
      firstInvalid ??= cause;
    }
  }
  if (ids.length === 0 && firstInvalid) throw firstInvalid;
  return ids.sort().reverse();
}

interface PrepareArchiveOptions {
  requireOwnershipState: boolean;
  exactSnapshot?: ClaudeBackupSnapshot;
  announce: boolean;
  currentOwnership?: CurrentClaudeOwnershipSnapshot;
  managedScope?: readonly string[];
  afterManagedRemoval?: () => void | Promise<void>;
}

async function inspectClaudeArchiveListing(
  archivePath: string | null,
  options: { requireOwnershipState: boolean; exactSnapshot?: ClaudeBackupSnapshot },
): Promise<
  | {
      ok: true;
      homeRelative: boolean;
      archiveUnits: string[];
    }
  | { ok: false; exitCode: number }
> {
  const rawEntries: string[] = [];
  if (archivePath) {
    const archiveMeta = await lstat(archivePath).catch(() => null);
    if (!archiveMeta?.isFile() || archiveMeta.isSymbolicLink()) {
      error(`Refusing to restore: backup archive is missing or unsafe: ${archivePath}`);
      return { ok: false, exitCode: 1 };
    }
    const listing = Bun.spawn(["tar", "-tzf", archivePath], { stdout: "pipe", stderr: "ignore" });
    rawEntries.push(...(await new Response(listing.stdout).text()).trim().split("\n"));
    const listingCode = await listing.exited;
    if (listingCode !== 0) {
      error(
        `Refusing to restore: could not read archive listing (tar -tzf exited ${listingCode}). ` +
          "The backup may be corrupt — pick another with --rollback=<timestamp>.",
      );
      return { ok: false, exitCode: 1 };
    }
  }
  const archiveEntries = rawEntries
    .map(normalizeArchiveEntry)
    .filter((entry) => entry && entry !== ".");
  const unsafeEntry = archiveEntries.find(isUnsafeTarEntry);
  if (unsafeEntry) {
    error(`Refusing to restore: archive contains an unsafe path entry: ${unsafeEntry}`);
    return { ok: false, exitCode: 1 };
  }
  const homeRelative = options.exactSnapshot
    ? true
    : archiveEntries.some((entry) => entry.startsWith(".claude/") || entry === ".claude.json");
  if (options.requireOwnershipState && !options.exactSnapshot) {
    const prefix = homeRelative ? ".claude/" : "";
    const hasCompleteOwnershipState = BACKUP_ONLY_PATHS.every((rel) =>
      archiveContainsUnit(archiveEntries, `${prefix}${rel}`),
    );
    if (!hasCompleteOwnershipState) {
      error(
        "Refusing to restore this legacy or partial backup because it lacks complete Claude ownership metadata. " +
          "The live install was not changed.",
      );
      return { ok: false, exitCode: 1 };
    }
  }
  const archiveUnits = restoreUnitsFromArchive(archiveEntries, homeRelative);
  if (options.exactSnapshot) {
    const declared = new Set(options.exactSnapshot.present);
    const staged = new Set(archiveUnits);
    if (
      [...declared].some((unit) => !staged.has(unit)) ||
      [...staged].some((unit) => !declared.has(unit))
    ) {
      throw new Error(
        "Claude backup validation failed: Claude backup archive does not match its exact ownership-state metadata",
      );
    }
  }
  return { ok: true, homeRelative, archiveUnits };
}

async function prepareClaudeArchive(
  archivePath: string | null,
  options: PrepareArchiveOptions,
): Promise<PreparedClaudeRollback | number> {
  const inspected = await inspectClaudeArchiveListing(archivePath, options);
  if (!inspected.ok) return inspected.exitCode;
  const { homeRelative, archiveUnits } = inspected;

  const extractCwd = homeRelative ? homedir() : CLAUDE_DIR;
  const restoreUnits = options.exactSnapshot ? [...managedRestoreAllowset(true)] : archiveUnits;
  await mkdir(join(CLAUDE_DIR, "tmp"), { recursive: true });
  const staging = await mkdtemp(join(CLAUDE_DIR, "tmp", "rollback-"));
  let validationUnits = archiveUnits;
  const validatePreparedStage = async (): Promise<StagedClaudeOwnership | null> => {
    if (options.exactSnapshot) {
      const verifiedSharedDirs = new Set<string>();
      await mapConcurrent(
        options.exactSnapshot.sharedOwnedFilesPresent,
        IO_CONCURRENCY,
        async (ownedFile) => {
          const stagedOwnedFile = join(staging, ownedFile);
          assertContained(staging, stagedOwnedFile);
          await assertSafeStagedPath(staging, ownedFile, verifiedSharedDirs);
          const metadata = await lstat(stagedOwnedFile);
          if (!metadata.isFile() || metadata.isSymbolicLink()) {
            throw new Error(`Invalid Claude shared owned file in backup: ${ownedFile}`);
          }
        },
      );
    }
    return await validateStagedRestore(
      staging,
      validationUnits,
      homeRelative,
      options.requireOwnershipState,
      options.exactSnapshot?.managedFilesManifestVersion,
      options.exactSnapshot?.nodeModulesTarget,
      options.exactSnapshot?.managedFiles,
    );
  };
  let initialTargetOwnership: StagedClaudeOwnership | null = null;
  try {
    if (archivePath) {
      const proc = Bun.spawn(["tar", "-xzf", archivePath], {
        cwd: staging,
        stdout: "inherit",
        stderr: "inherit",
      });
      const code = await proc.exited;
      if (code !== 0) {
        error(`Restore failed: tar -xzf exited ${code}. Your install is untouched.`);
        await rm(staging, { recursive: true, force: true }).catch(() => {});
        return code;
      }
    }
    if (options.exactSnapshot) {
      validationUnits = options.exactSnapshot.present;
    }
    initialTargetOwnership = await validatePreparedStage();
    if (options.currentOwnership) {
      await assertCurrentClaudeOwnershipMatches(
        options.currentOwnership,
        initialTargetOwnership?.managedFiles,
      );
    }
  } catch (cause) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    const detail = cause instanceof Error && cause.message ? cause.message : String(cause);
    throw new Error(`Claude backup validation failed: ${detail}`, { cause });
  }

  let execution: Promise<number> | null = null;
  const pruneEmptyParents = async (path: string): Promise<void> => {
    let directory = dirname(path);
    while (directory !== CLAUDE_DIR) {
      try {
        await rmdir(directory);
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          directory = dirname(directory);
          continue;
        }
        if (code === "ENOTEMPTY") return;
        throw cause;
      }
      directory = dirname(directory);
    }
  };
  const executeOwnershipScopedRestore = async (
    currentManagedPaths: readonly string[],
    removeCurrentNodeModules: boolean,
    target: StagedClaudeOwnership | null,
  ): Promise<void> => {
    const pathsToRemove = currentManagedPaths.filter(
      (relativePath) => relativePath !== "src/node_modules",
    );
    await mapConcurrent(pathsToRemove, IO_CONCURRENCY, async (relativePath) => {
      await rm(join(CLAUDE_DIR, relativePath), { recursive: true, force: true });
    });
    const pruneDirs = new Set<string>();
    for (const relativePath of pathsToRemove) {
      let directory = dirname(join(CLAUDE_DIR, relativePath));
      while (directory !== CLAUDE_DIR) {
        pruneDirs.add(directory);
        directory = dirname(directory);
      }
    }
    for (const directory of [...pruneDirs].sort((a, b) => b.length - a.length)) {
      try {
        await rmdir(directory);
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTEMPTY") throw cause;
      }
    }
    const liveNodeModules = join(CLAUDE_DIR, "src", "node_modules");
    if (removeCurrentNodeModules) {
      await rm(liveNodeModules, { recursive: true, force: true });
      await pruneEmptyParents(liveNodeModules);
    }
    await options.afterManagedRemoval?.();
    const targetPaths = Object.keys(target?.managedFiles ?? {});
    const uniqueParents = [
      ...new Set(targetPaths.map((relativePath) => dirname(join(CLAUDE_DIR, relativePath)))),
    ].sort((a, b) => a.length - b.length);
    for (const parent of uniqueParents) {
      const parentMetadata = await lstat(parent).catch(() => null);
      if (parentMetadata && !parentMetadata.isDirectory()) {
        await rm(parent, { recursive: true, force: true });
      }
      await mkdir(parent, { recursive: true });
    }
    await mapConcurrent(targetPaths, IO_CONCURRENCY, async (relativePath) => {
      const staged = join(staging, ".claude", relativePath);
      const live = join(CLAUDE_DIR, relativePath);
      await rename(staged, live);
    });
    if (target?.nodeModulesTarget !== null && target?.nodeModulesTarget !== undefined) {
      const staged = join(staging, ".claude", "src", "node_modules");
      const stagedMetadata = await lstat(staged).catch(() => null);
      if (stagedMetadata) {
        const parent = dirname(liveNodeModules);
        const parentMetadata = await lstat(parent).catch(() => null);
        if (parentMetadata && !parentMetadata.isDirectory()) {
          await rm(parent, { recursive: true, force: true });
        }
        await mkdir(parent, { recursive: true });
        await rename(staged, liveNodeModules);
      }
    }
    const restoreExplicitFile = async (unit: string, live: string): Promise<void> => {
      const wasPresent = options.exactSnapshot?.present.includes(unit) ?? false;
      await rm(live, { recursive: true, force: true });
      if (!wasPresent) return;
      const staged = join(staging, unit);
      const metadata = await lstat(staged).catch(() => null);
      if (!metadata?.isFile() || metadata.isSymbolicLink()) {
        throw new Error(`Missing Claude exact rollback payload: ${unit}`);
      }
      await mkdir(dirname(live), { recursive: true });
      await rename(staged, live);
    };
    let clampedSenders: { clamped: string[]; sanitized?: Record<string, unknown> } = {
      clamped: [],
    };
    if (options.exactSnapshot?.present.includes(".claude/settings.json")) {
      const stagedSettings = join(staging, ".claude/settings.json");
      const metadata = await lstat(stagedSettings).catch(() => null);
      if (!metadata?.isFile() || metadata.isSymbolicLink()) {
        throw new Error("Missing Claude exact rollback payload: .claude/settings.json");
      }
      clampedSenders = await sanitizeStagedSettingsForRollback(stagedSettings);
    }
    await restoreExplicitFile(".claude/settings.json", join(CLAUDE_DIR, "settings.json"));
    await restoreExplicitFile(".claude.json", join(homedir(), ".claude.json"));
    await restoreExplicitFile(
      ".claude/.cc-settings-version",
      join(CLAUDE_DIR, ".cc-settings-version"),
    );
    if (clampedSenders.clamped.length > 0 && clampedSenders.sanitized) {
      if (existsSync(join(CLAUDE_DIR, ".hooks-fingerprint"))) {
        await writeHooksFingerprint(clampedSenders.sanitized, CLAUDE_DIR);
      }
      warn(
        `Held user-scope compaction sender plugin(s) off during rollback: ${clampedSenders.clamped.join(", ")}`,
      );
    }
  };
  const executeOnce = async (): Promise<number> => {
    let executionTargetOwnership: StagedClaudeOwnership | null;
    try {
      executionTargetOwnership = await validatePreparedStage();
    } catch (cause) {
      throw new StagedClaudeBackupChangedError(cause);
    }
    if (options.currentOwnership) {
      try {
        await assertCurrentClaudeOwnershipMatches(
          options.currentOwnership,
          executionTargetOwnership?.managedFiles,
        );
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new ClaudePrewriteOwnershipChangedError(detail, cause);
      }
      await executeOwnershipScopedRestore(
        Object.keys(options.currentOwnership.managedFiles),
        options.currentOwnership.nodeModulesTarget !== null,
        executionTargetOwnership,
      );
      if (options.announce) success("Restored. Restart Claude Code to apply.");
      return 0;
    }
    if (options.exactSnapshot?.managedFiles !== undefined && options.managedScope) {
      await executeOwnershipScopedRestore(
        options.managedScope,
        options.managedScope.includes("src/node_modules"),
        executionTargetOwnership,
      );
      return 0;
    }
    // Sanitize staged settings.json BEFORE publishing any files so rollback never
    // leaves a crash window with user-scope compaction senders enabled, and fails
    // closed before touching live settings if the staged file is unreadable/corrupt.
    let clampedSenders: { clamped: string[]; sanitized?: Record<string, unknown> } = {
      clamped: [],
    };
    const settingsUnit = homeRelative ? ".claude/settings.json" : "settings.json";
    if (restoreUnits.includes(settingsUnit)) {
      const stagedSettings = join(staging, settingsUnit);
      const settingsPresent = options.exactSnapshot
        ? options.exactSnapshot.present.includes(settingsUnit)
        : existsSync(stagedSettings);
      if (settingsPresent) {
        if (!existsSync(stagedSettings)) {
          throw new Error(`Missing Claude compensation payload: ${settingsUnit}`);
        }
        clampedSenders = await sanitizeStagedSettingsForRollback(stagedSettings);
      }
    }
    for (const unit of restoreUnits) {
      const staged = join(staging, unit);
      const live = join(extractCwd, unit);
      const rel = homeRelative ? unit.replace(/^\.claude\//, "") : unit;
      const owned = sharedDirOwnedFiles(rel);
      if (owned) {
        const liveMetadata = await lstat(live).catch(() => null);
        if (options.exactSnapshot && !liveMetadata?.isDirectory()) {
          await rm(live, { recursive: true, force: true });
          if (options.exactSnapshot.present.includes(unit)) {
            if (!existsSync(staged)) {
              throw new Error(`Missing Claude shared-directory compensation payload: ${unit}`);
            }
            await mkdir(dirname(live), { recursive: true });
            await rename(staged, live);
          }
          continue;
        }
        for (const file of owned) {
          const stagedFile = join(staged, file);
          const liveFile = join(live, file);
          const wasPresent = options.exactSnapshot
            ? options.exactSnapshot.sharedOwnedFilesPresent.includes(`${unit}/${file}`)
            : existsSync(stagedFile);
          if (!wasPresent) {
            if (options.exactSnapshot) await rm(liveFile, { force: true });
            continue;
          }
          await mkdir(live, { recursive: true });
          await rm(liveFile, { force: true });
          await rename(stagedFile, liveFile);
        }
        await rmdir(live).catch((cause: NodeJS.ErrnoException) => {
          if (cause.code !== "ENOENT" && cause.code !== "ENOTEMPTY") throw cause;
        });
        continue;
      }

      const wasPresent = options.exactSnapshot
        ? options.exactSnapshot.present.includes(unit)
        : existsSync(staged);
      if (!wasPresent) {
        if (options.exactSnapshot) await rm(live, { recursive: true, force: true });
        continue;
      }
      if (!existsSync(staged)) throw new Error(`Missing Claude compensation payload: ${unit}`);
      await rm(live, { recursive: true, force: true });
      await mkdir(join(live, ".."), { recursive: true });
      await rename(staged, live);
    }
    if (clampedSenders.clamped.length > 0 && clampedSenders.sanitized) {
      if (existsSync(join(CLAUDE_DIR, ".hooks-fingerprint"))) {
        await writeHooksFingerprint(clampedSenders.sanitized, CLAUDE_DIR);
      }
      warn(
        `Held user-scope compaction sender plugin(s) off during rollback: ${clampedSenders.clamped.join(", ")}`,
      );
    }
    if (options.announce) success("Restored. Restart Claude Code to apply.");
    return 0;
  };
  return {
    targetManagedPaths: Object.keys(initialTargetOwnership?.managedFiles ?? {}),
    execute: () => {
      execution ??= executeOnce();
      return execution;
    },
    cleanup: async () => {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    },
  };
}

/** Sanitizes a staged ~/.claude/settings.json BEFORE it is published onto the live
 *  path during rollback: clamps any user-scope fast-jev-compaction or engine-jev
 *  entry (any marketplace, bare name, or version-array form) to false. Fails closed
 *  (throws) when the staged file cannot be read, does not parse as a JSON object,
 *  or has a malformed enabledPlugins field so rollback never publishes unverified
 *  settings. */
export async function sanitizeStagedSettingsForRollback(
  stagedSettingsPath: string,
): Promise<{ clamped: string[]; sanitized?: Record<string, unknown> }> {
  let raw: string;
  try {
    raw = await readFile(stagedSettingsPath, "utf8");
  } catch (err) {
    throw new Error(
      `Refusing to restore unreadable settings.json during rollback: ${(err as Error).message}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Refusing to restore corrupt settings.json during rollback: ${(err as Error).message}`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Refusing to restore malformed settings.json during rollback: expected object");
  }
  const settings = parsed as Record<string, unknown>;
  if (settings.enabledPlugins === undefined) return { clamped: [] };
  if (
    !settings.enabledPlugins ||
    typeof settings.enabledPlugins !== "object" ||
    Array.isArray(settings.enabledPlugins)
  ) {
    throw new Error(
      "Refusing to restore malformed settings.json during rollback: enabledPlugins must be an object",
    );
  }
  const plugins = { ...(settings.enabledPlugins as Record<string, unknown>) };
  const clamped: string[] = [];
  for (const [id, value] of Object.entries(plugins)) {
    if (isCompactionSenderPlugin(id) && value !== false) {
      plugins[id] = false;
      clamped.push(id);
    }
  }
  if (clamped.length === 0) return { clamped: [] };
  const sanitized = { ...settings, enabledPlugins: plugins };
  await atomicWriteJson(stagedSettingsPath, sanitized);
  return { clamped, sanitized };
}

export async function prepareClaudeRollback(
  target: string | true,
  options: PrepareClaudeRollbackOptions = {},
): Promise<PreparedClaudeRollback | number> {
  const backupDir = `${CLAUDE_DIR}/backups`;
  if (!existsSync(backupDir)) {
    error(`No backups directory found at ${backupDir}`);
    return 1;
  }
  const entries = (await readdir(backupDir))
    .filter((e) => /^backup-.*\.tar\.gz$/.test(e))
    .sort()
    .reverse();
  const match =
    target === true
      ? entries[0]
      : /^\d{14}-\d{3}-\d+-\d+$/.test(target)
        ? entries.find((entry) => entry === `backup-${target}.tar.gz`)
        : entries.find((entry) => entry.includes(target));
  if (!match) {
    error("No matching backup found.");
    console.error("Available backups:");
    for (const e of entries.slice(0, 5)) console.error(`  ${e}`);
    return 1;
  }
  info(`Rolling back from: ${match}`);
  const archivePath = `${backupDir}/${match}`;
  const scheduleSidecar = claudeBackupScheduleSidecar(archivePath);
  const stateSidecar = claudeBackupStateSidecar(archivePath);
  const scheduleMetadata = await lstat(scheduleSidecar).catch(() => null);
  if (!scheduleMetadata?.isFile() || scheduleMetadata.isSymbolicLink()) {
    throw new Error(
      "Claude rollback backup has no safe auto-update scheduler metadata. " +
        "Reinstall Engine once before rolling back this legacy backup.",
    );
  }
  const stateMetadata = await lstat(stateSidecar).catch(() => null);
  if (!stateMetadata?.isFile() || stateMetadata.isSymbolicLink()) {
    throw new Error(
      "Claude rollback backup has no safe exact ownership-state metadata. " +
        "Reinstall Engine once before rolling back this legacy backup.",
    );
  }
  const autoUpdateSnapshot = parseAutoUpdateState(await readFile(scheduleSidecar, "utf8"));
  await validateAutoUpdateStateSnapshot(autoUpdateSnapshot);
  const currentAutoUpdate = await snapshotAutoUpdateState();
  if (currentAutoUpdate?.restoreMode === "independent-preserve-only") {
    if (autoUpdateSnapshot?.restoreMode === "managed-restorable") {
      throw new Error("Rollback would overwrite a preserve-only auto-update job.");
    }
    await restoreAutoUpdateState(autoUpdateSnapshot);
  }
  const exactSnapshot = parseClaudeBackupState(await readFile(stateSidecar, "utf8"), archivePath);
  const currentOwnership = await captureCurrentClaudeOwnership();
  if (exactSnapshot.restoreScope === "managed-absent") {
    await assertManagedAbsentArchiveEmpty(archivePath);
    if (!options.prepareManagedAbsent) {
      throw new Error(
        "This Claude backup records managed state as absent and requires the full installer to restore safely.",
      );
    }
    const managedAbsent = await options.prepareManagedAbsent();
    let execution: Promise<number> | null = null;
    return {
      selectedArchiveName: match,
      targetManagedPaths: [],
      execute: () => {
        execution ??= (async () => {
          try {
            await assertCurrentClaudeOwnershipMatches(currentOwnership);
          } catch (cause) {
            const detail = cause instanceof Error ? cause.message : String(cause);
            throw new ClaudePrewriteOwnershipChangedError(detail, cause);
          }
          const code = await managedAbsent.execute();
          if (code === 0) {
            await options.schedulerPhase?.before();
            await restoreAutoUpdateState(autoUpdateSnapshot);
            await options.schedulerPhase?.after();
          }
          return code;
        })();
        return execution;
      },
      cleanup: () => managedAbsent.cleanup(),
    };
  }
  const prepared = await prepareClaudeArchive(archivePath, {
    requireOwnershipState: true,
    exactSnapshot,
    announce: true,
    currentOwnership,
  });
  if (typeof prepared === "number") return prepared;
  let execution: Promise<number> | null = null;
  return {
    ...prepared,
    selectedArchiveName: match,
    execute: () => {
      execution ??= (async () => {
        const code = await prepared.execute();
        if (code === 0) {
          await options.schedulerPhase?.before();
          await restoreAutoUpdateState(autoUpdateSnapshot);
          await options.schedulerPhase?.after();
        }
        return code;
      })();
      return execution;
    },
  };
}

/** Prepare an exact restore of the bounded Claude state captured before a
 * combined lifecycle. The caller still controls execution and cleanup so it
 * can compensate both products under the same install locks. */
export async function prepareClaudeCompensation(
  snapshot: ClaudeBackupSnapshot,
  additionalManagedScope: readonly string[] = [],
  options: PrepareClaudeCompensationOptions = {},
): Promise<PreparedClaudeRollback> {
  const managedScope = [
    ...new Set([
      ...Object.keys(snapshot.managedFiles ?? {}),
      ...additionalManagedScope,
      ...(additionalManagedScope.length > 0 || snapshot.nodeModulesTarget
        ? ["src/node_modules"]
        : []),
    ]),
  ];
  if (options.deferExtraction) {
    const inspected = await inspectClaudeArchiveListing(snapshot.archivePath, {
      requireOwnershipState: false,
      exactSnapshot: snapshot,
    });
    if (!inspected.ok) {
      throw new Error(`Could not prepare Claude compensation (exit ${inspected.exitCode})`);
    }
    let prepared: PreparedClaudeRollback | null = null;
    let execution: Promise<number> | null = null;
    return {
      targetManagedPaths: Object.keys(snapshot.managedFiles ?? {}),
      execute: () => {
        execution ??= (async () => {
          const materialized = await prepareClaudeArchive(snapshot.archivePath, {
            requireOwnershipState: false,
            exactSnapshot: snapshot,
            announce: false,
            managedScope,
            afterManagedRemoval: options.afterManagedRemoval,
          });
          if (typeof materialized === "number") {
            throw new Error(`Could not prepare Claude compensation (exit ${materialized})`);
          }
          prepared = materialized;
          return await materialized.execute();
        })();
        return execution;
      },
      cleanup: async () => {
        await prepared?.cleanup();
        if (snapshot.archivePath) await rm(snapshot.archivePath, { force: true });
      },
    };
  }
  const initialPrepared = await prepareClaudeArchive(snapshot.archivePath, {
    requireOwnershipState: false,
    exactSnapshot: snapshot,
    announce: false,
    managedScope,
    afterManagedRemoval: options.afterManagedRemoval,
  });
  if (typeof initialPrepared === "number") {
    throw new Error(`Could not prepare Claude compensation (exit ${initialPrepared})`);
  }
  let prepared: PreparedClaudeRollback = initialPrepared;
  let execution: Promise<number> | null = null;
  return {
    execute: () => {
      execution ??= (async () => {
        try {
          return await prepared.execute();
        } catch (cause) {
          if (!(cause instanceof StagedClaudeBackupChangedError)) throw cause;
          await prepared.cleanup();
          const refreshed = await prepareClaudeArchive(snapshot.archivePath, {
            requireOwnershipState: false,
            exactSnapshot: snapshot,
            announce: false,
            managedScope,
            afterManagedRemoval: options.afterManagedRemoval,
          });
          if (typeof refreshed === "number") {
            throw new Error(`Could not refresh Claude compensation (exit ${refreshed})`);
          }
          prepared = refreshed;
          return await prepared.execute();
        }
      })();
      return execution;
    },
    cleanup: async () => {
      await prepared.cleanup();
      if (snapshot.archivePath) await rm(snapshot.archivePath, { force: true });
    },
  };
}

export async function cmdRollback(target: string | true): Promise<number> {
  const prepared = await prepareClaudeRollback(target);
  if (typeof prepared === "number") return prepared;
  try {
    return await prepared.execute();
  } finally {
    await prepared.cleanup();
  }
}
