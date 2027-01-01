import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import {
  assertCodexBoundaries,
  assertManagedAgentBoundaries,
  type BackupManifest,
  type BackupPluginState,
  backupRelativePath,
  BROWSEE_MCP_SERVER,
  codexCliAvailable,
  type CodexExplicitStateDrift,
  type CodexExplicitStateFile,
  type CodexInstallPaths,
  codexInstallPaths,
  type CodexPluginState,
  type CodexSentinel,
  codexSentinelDarkroom,
  contentHash,
  copyIfPresent,
  errorDetail,
  isCodexCliSkippedForTests,
  MANAGED_RULE_NAME,
  MAX_BACKUPS,
  readSentinel,
  removeFileWithHash,
  removeManagedBrowseeMcp,
  restoreCodexExplicitStateDrift,
  SHA256,
  SHARED_BACKUP_ID,
  toPluginState,
  validatedAgentNames,
} from "./codex-install-state.ts";
import {
  assertBoundedAgentNames,
  assertSentinelAgentOwnership,
  managedBlockRange,
  removeAgentFiles,
  removeInstructions,
  shippedNativeAgentNames,
} from "./codex-native-agents.ts";
import {
  assertManagedHooksMergeable,
  assertManagedPluginProvenance,
  canonicalManagedSourcePath,
  isManagedPluginSource,
  readCodexPluginState,
  removePlugin,
  restoreManagedHooksFromBackup,
  restorePluginState,
  stripManagedHooks,
} from "./codex-plugin.ts";
import { RUNTIME_SOURCE_FILES, runtimePathsForVersion } from "./codex-runtime-manifests.ts";
import {
  assertPreviousManagedContentUnmodified,
  copyRuntimeManifestWithHashes,
  installPreparedManagedSource,
  prepareManagedSource,
} from "./codex-runtime.ts";
import { CODEX_PRE_SPLIT_MAX_MANIFEST_VERSION } from "./darkroom-layer.ts";
import { isPlainObject } from "./merge-keyed.ts";
import {
  type ConcurrencyLimiter,
  createConcurrencyLimiter,
  getTimestamp,
  mapConcurrent,
} from "./platform.ts";

const IO_CONCURRENCY = 32;

type ExactBackupPayload = Omit<BackupManifest, "createdAt" | "restoreScope">;

export type BackupCapture =
  | { kind: "managed-absent"; createdAt: string; payload?: never }
  | { kind: "exact"; createdAt: string; payload: ExactBackupPayload };

function backupManifestForCapture(capture: BackupCapture): BackupManifest {
  const payload = capture.kind === "exact" ? capture.payload : null;
  return {
    createdAt: capture.createdAt,
    restoreScope: capture.kind,
    present: payload?.present ?? [],
    previousManagedAgents: payload?.previousManagedAgents ?? [],
    nextManagedAgents: payload?.nextManagedAgents ?? [],
    pluginState: payload?.pluginState ?? null,
    restoredProfile: payload?.restoredProfile ?? null,
    ...(payload?.restoredDarkroom !== undefined
      ? { restoredDarkroom: payload.restoredDarkroom }
      : {}),
    runtimeManifestVersion: payload?.runtimeManifestVersion ?? null,
    payloadHashes: payload?.payloadHashes ?? {},
  };
}

export interface CreateCodexBackupOptions {
  observedPluginState?: CodexPluginState | null;
  previous?: CodexSentinel | null;
  allowedAgentNames?: ReadonlySet<string>;
}

export async function createCodexBackup(
  paths: CodexInstallPaths,
  nextManagedAgents: string[],
  preservedBackups: ReadonlySet<string> = new Set(),
  backupId?: string,
  pluginMutationPlanned = false,
  emptySnapshot = false,
  options?: CreateCodexBackupOptions,
): Promise<string> {
  const previous =
    options?.previous !== undefined ? options.previous : await readSentinel(paths.sentinelPath);
  const allowedAgentNames = options?.allowedAgentNames ?? (await shippedNativeAgentNames());
  assertSentinelAgentOwnership(previous, allowedAgentNames, paths.sentinelPath);
  if (emptySnapshot && previous) {
    throw new Error("Cannot create an empty Codex snapshot for an installed managed profile");
  }
  const observedPluginState = emptySnapshot
    ? null
    : options?.observedPluginState !== undefined
      ? options.observedPluginState
      : await readCodexPluginState(paths);
  await assertManagedPluginProvenance(paths, previous, observedPluginState);
  const fallbackPluginState: CodexPluginState | null = isCodexCliSkippedForTests()
    ? {
        pluginInstalled: false,
        pluginEnabled: false,
        marketplaceEnrolled: false,
        pluginSource: null,
        marketplaceSource: null,
      }
    : null;
  const capturedPluginState =
    observedPluginState ?? (previous?.profile === "full" ? fallbackPluginState : null);
  const pluginState: BackupPluginState | null = capturedPluginState
    ? {
        ...capturedPluginState,
        restoreMode:
          previous?.profile === "full" ? "managed-restorable" : "independent-preserve-only",
      }
    : null;
  if (pluginMutationPlanned && pluginState?.pluginInstalled && !pluginState.pluginEnabled) {
    throw new Error(
      "The installed darkroom Codex plugin is disabled, and this Codex CLI has no supported command to restore that state exactly. Re-enable or remove it before continuing.",
    );
  }
  const now = new Date();
  if (backupId !== undefined && !SHARED_BACKUP_ID.test(backupId)) {
    throw new Error(`Invalid shared backup identifier: ${backupId}`);
  }
  let name = backupId ?? `${getTimestamp(now)}-${String(now.getMilliseconds()).padStart(3, "0")}`;
  let backup = join(paths.backupsDir, name);
  let suffix = 1;
  while (existsSync(backup)) {
    if (backupId) throw new Error(`Shared Codex backup already exists: ${backupId}`);
    name = `${getTimestamp(now)}-${String(now.getMilliseconds()).padStart(3, "0")}-${suffix++}`;
    backup = join(paths.backupsDir, name);
  }
  await mkdir(backup, { recursive: true });

  try {
    if (emptySnapshot && nextManagedAgents.length > 0) {
      throw new Error(`Invalid managed-absent Codex backup scope: ${backup}`);
    }
    const previousManagedAgents = previous?.managed_agents ?? [];
    const candidates = emptySnapshot
      ? []
      : [
          paths.managedSource,
          paths.sentinelPath,
          paths.globalInstructionsPath,
          paths.configPath,
          paths.hooksPath,
          ...(previous?.profile === "full" ? [join(paths.rulesDir, MANAGED_RULE_NAME)] : []),
          ...new Set([...previousManagedAgents, ...nextManagedAgents])
            .values()
            .map((name) => join(paths.agentsDir, `${name}.toml`)),
        ];
    const createdDirs = new Map<string, Promise<void>>();
    const ensureDir = (dir: string): Promise<void> => {
      let pending = createdDirs.get(dir);
      if (!pending) {
        pending = mkdir(dir, { recursive: true }).then(() => {});
        createdDirs.set(dir, pending);
      }
      return pending;
    };
    const managedSourceRel = backupRelativePath(paths.managedSource, paths);
    const sentinelRel = backupRelativePath(paths.sentinelPath, paths);
    const instructionsRel = backupRelativePath(paths.globalInstructionsPath, paths);
    const ruleRel = backupRelativePath(join(paths.rulesDir, MANAGED_RULE_NAME), paths);
    let copiedSourceHashes: Record<string, string> | null = null;
    let copiedInstructionsText: string | null = null;

    const copiedEntries = await mapConcurrent(candidates, IO_CONCURRENCY, async (source) => {
      const rel = backupRelativePath(source, paths);
      assertSafeBackupRelativePath(rel, backup);
      const sourceMetadata = await lstat(source).catch(() => null);
      if (!sourceMetadata) return null;
      if (sourceMetadata.isSymbolicLink()) {
        throw new Error(`Unsafe symlink in live Codex backup source: ${rel}`);
      }
      const expectsDirectory = source === paths.managedSource;
      if (expectsDirectory ? !sourceMetadata.isDirectory() : !sourceMetadata.isFile()) {
        throw new Error(`Wrong live Codex backup source type: ${rel}`);
      }
      if (expectsDirectory) {
        const artifacts = previous
          ? runtimePathsForVersion(
              previous.runtime_manifest_version,
              paths.sentinelPath,
              codexSentinelDarkroom(previous),
            )
          : RUNTIME_SOURCE_FILES;
        copiedSourceHashes = await copyRuntimeManifestWithHashes(
          source,
          join(backup, "files", rel),
          artifacts,
        );
        return { rel, hash: null as string | null };
      }
      const bytes = await readFile(source);
      const hash = contentHash(bytes);
      const destination = join(backup, "files", rel);
      await ensureDir(dirname(destination));
      await writeFile(destination, bytes, { mode: sourceMetadata.mode & 0o777 });
      if (rel === instructionsRel) {
        copiedInstructionsText = bytes.toString("utf8");
      }
      return { rel, hash };
    });

    const present: string[] = [];
    const payloadHashes: Record<string, string> = {};
    for (const entry of copiedEntries) {
      if (!entry) continue;
      present.push(entry.rel);
      if (entry.hash !== null) payloadHashes[entry.rel] = entry.hash;
    }

    const createdAt = now.toISOString();
    const capture: BackupCapture = emptySnapshot
      ? { kind: "managed-absent", createdAt }
      : {
          kind: "exact",
          createdAt,
          payload: {
            present,
            previousManagedAgents,
            nextManagedAgents,
            pluginState,
            restoredProfile: previous?.profile ?? null,
            ...(previous ? { restoredDarkroom: codexSentinelDarkroom(previous) } : {}),
            runtimeManifestVersion: previous?.runtime_manifest_version ?? null,
            payloadHashes,
          },
        };
    const manifest = backupManifestForCapture(capture);
    await writeFile(join(backup, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    // Verify backup manifest consistency in memory against the exact bytes
    // copied and hashed above instead of re-reading the entire backup tree.
    assertBoundedAgentNames(previousManagedAgents, allowedAgentNames, backup);
    assertBoundedAgentNames(nextManagedAgents, allowedAgentNames, backup);
    const backedUpSentinel = present.includes(sentinelRel)
      ? await readSentinel(join(backup, "files", sentinelRel))
      : null;
    if (backedUpSentinel) {
      assertSentinelAgentOwnership(
        backedUpSentinel,
        allowedAgentNames,
        join(backup, "files", sentinelRel),
      );
    }
    if (
      (backedUpSentinel === null) !== !present.includes(sentinelRel) ||
      JSON.stringify([...previousManagedAgents].sort()) !==
        JSON.stringify([...(backedUpSentinel?.managed_agents ?? [])].sort())
    ) {
      throw new Error(`Codex backup ownership does not match its sentinel: ${backup}`);
    }
    if (
      (backedUpSentinel?.runtime_manifest_version ?? null) !==
      (previous?.runtime_manifest_version ?? null)
    ) {
      throw new Error(`Codex backup runtime manifest version is inconsistent: ${backup}`);
    }
    if (
      backedUpSentinel?.profile === "full" &&
      (pluginState === null || pluginState.restoreMode !== "managed-restorable")
    ) {
      throw new Error(`Full Codex backup is missing observed plugin state: ${backup}`);
    }
    if (!backedUpSentinel) {
      if (present.includes(managedSourceRel) || present.includes(ruleRel)) {
        throw new Error(`Codex backup contains managed state without a sentinel: ${backup}`);
      }
      if (copiedInstructionsText !== null && managedBlockRange(copiedInstructionsText)) {
        throw new Error(`Codex backup contains a managed instructions block without a sentinel`);
      }
    } else {
      if (!present.includes(managedSourceRel) || !present.includes(instructionsRel)) {
        throw new Error(`Codex backup omits required managed source or instructions: ${backup}`);
      }
      if (
        JSON.stringify(copiedSourceHashes) !==
        JSON.stringify(backedUpSentinel.managed_source_hashes)
      ) {
        throw new Error(`Codex backup source hashes do not match its sentinel: ${backup}`);
      }
      const instructions = copiedInstructionsText ?? "";
      const range = managedBlockRange(instructions);
      if (
        !range ||
        contentHash(instructions.slice(range.start, range.end)) !==
          backedUpSentinel.managed_instructions_hash
      ) {
        throw new Error(`Codex backup instructions do not match its sentinel: ${backup}`);
      }
      for (const agentName of backedUpSentinel.managed_agents) {
        const rel = join("agents", `${agentName}.toml`);
        if (
          !present.includes(rel) ||
          payloadHashes[rel] !== backedUpSentinel.managed_agent_hashes?.[agentName]
        ) {
          throw new Error(`Codex backup agent ownership is inconsistent: ${agentName}`);
        }
      }
      if (backedUpSentinel.profile === "full") {
        if (
          !present.includes(ruleRel) ||
          payloadHashes[ruleRel] !== backedUpSentinel.managed_rule_hash
        ) {
          throw new Error(`Codex backup rule ownership is inconsistent: ${backup}`);
        }
        if (pluginState?.restoreMode === "managed-restorable") {
          const expected = await canonicalManagedSourcePath(paths);
          if (
            (pluginState.marketplaceEnrolled && pluginState.marketplaceSource !== expected) ||
            (pluginState.pluginInstalled &&
              !(await isManagedPluginSource(paths, expected, pluginState.pluginSource)))
          ) {
            throw new Error(`Codex backup plugin provenance is inconsistent: ${backup}`);
          }
        }
      } else if (present.includes(ruleRel)) {
        throw new Error(`Light Codex backup contains a managed rule: ${backup}`);
      }
    }
  } catch (cause) {
    await rm(backup, { recursive: true, force: true }).catch(() => {});
    throw cause;
  }

  const backups = (await readdir(paths.backupsDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const stale of backups.slice(MAX_BACKUPS)) {
    const stalePath = join(paths.backupsDir, stale);
    if (!preservedBackups.has(stalePath)) {
      await rm(stalePath, { recursive: true, force: true });
    }
  }
  return backup;
}

export async function restorePluginStateAndConfig(
  paths: CodexInstallPaths,
  backup: string,
  present: Set<string>,
  state: BackupPluginState | null,
): Promise<void> {
  const errors: unknown[] = [];
  try {
    await restorePluginState(paths, state);
  } catch (cause) {
    errors.push(cause);
  }
  try {
    await restoreBackupPath(
      backup,
      backupRelativePath(paths.configPath, paths),
      paths.configPath,
      present,
    );
  } catch (cause) {
    errors.push(cause);
  }
  if (state !== null && !isCodexCliSkippedForTests()) {
    try {
      const restoredState = await readCodexPluginState(paths);
      const expectedState = toPluginState(state);
      if (JSON.stringify(restoredState) !== JSON.stringify(expectedState)) {
        throw new Error("Restored Codex plugin state does not match its backup manifest");
      }
    } catch (cause) {
      errors.push(cause);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(
      errors,
      `Codex plugin/config state restoration failed:\n${errors.map(errorDetail).join("\n")}`,
    );
  }
}

export async function readBackupManifest(
  backup: string,
  paths: CodexInstallPaths,
  options?: { limiter?: ConcurrencyLimiter; allowedAgentNames?: ReadonlySet<string> },
): Promise<BackupManifest> {
  const limiter = options?.limiter ?? createConcurrencyLimiter(IO_CONCURRENCY);
  const manifestPath = join(backup, "manifest.json");
  const manifestMetadata = await limiter.run(() => lstat(manifestPath));
  if (!manifestMetadata.isFile() || manifestMetadata.isSymbolicLink()) {
    throw new Error(`Invalid Codex backup manifest file: ${backup}`);
  }
  const parsed: unknown = JSON.parse(await limiter.run(() => readFile(manifestPath, "utf8")));
  if (!isPlainObject(parsed)) throw new Error(`Invalid Codex backup manifest: ${backup}`);
  const createdAt = parsed.createdAt;
  if (typeof createdAt !== "string") throw new Error(`Invalid Codex backup manifest: ${backup}`);
  const restoreScope = parsed.restoreScope;
  if (restoreScope !== "exact" && restoreScope !== "managed-absent") {
    throw new Error(`Invalid Codex backup restore scope: ${backup}`);
  }
  if (!Array.isArray(parsed.present) || parsed.present.some((entry) => typeof entry !== "string")) {
    throw new Error(`Invalid Codex backup manifest paths: ${backup}`);
  }
  const present = parsed.present as string[];
  const pluginState = parseBackupPluginState(parsed.pluginState, backup);
  const rawRestoredDarkroom = parsed.restoredDarkroom;
  if (rawRestoredDarkroom !== undefined && typeof rawRestoredDarkroom !== "boolean") {
    throw new Error(`Invalid Codex backup restoredDarkroom flag: ${backup}`);
  }
  const runtimeManifestVersion = parsed.runtimeManifestVersion;
  if (runtimeManifestVersion !== null) {
    const manifestDarkroom =
      rawRestoredDarkroom ??
      (typeof runtimeManifestVersion === "number" &&
        runtimeManifestVersion <= CODEX_PRE_SPLIT_MAX_MANIFEST_VERSION);
    runtimePathsForVersion(runtimeManifestVersion, backup, manifestDarkroom);
  }
  if (!isPlainObject(parsed.payloadHashes)) {
    throw new Error(`Invalid Codex backup payload hashes: ${backup}`);
  }
  const payloadHashes: Record<string, string> = {};
  for (const [path, hash] of Object.entries(parsed.payloadHashes)) {
    if (typeof hash !== "string" || !SHA256.test(hash)) {
      throw new Error(`Invalid Codex backup payload hash: ${path}`);
    }
    payloadHashes[path] = hash;
  }
  const allowedAgentNames = options?.allowedAgentNames ?? (await shippedNativeAgentNames());
  const previousManagedAgents = validatedAgentNames(parsed.previousManagedAgents, backup);
  const nextManagedAgents = validatedAgentNames(parsed.nextManagedAgents, backup);
  assertBoundedAgentNames(previousManagedAgents, allowedAgentNames, backup);
  assertBoundedAgentNames(nextManagedAgents, allowedAgentNames, backup);
  const managedSourceRel = backupRelativePath(paths.managedSource, paths);
  const sentinelRel = backupRelativePath(paths.sentinelPath, paths);
  const allowedPresent = new Set([
    managedSourceRel,
    sentinelRel,
    backupRelativePath(paths.globalInstructionsPath, paths),
    backupRelativePath(paths.configPath, paths),
    backupRelativePath(paths.hooksPath, paths),
    backupRelativePath(join(paths.rulesDir, MANAGED_RULE_NAME), paths),
    ...new Set([...previousManagedAgents, ...nextManagedAgents])
      .values()
      .map((name) => join("agents", `${name}.toml`)),
  ]);
  if (
    new Set(present).size !== present.length ||
    present.some((path) => !allowedPresent.has(path))
  ) {
    throw new Error(`Unbounded or duplicate Codex backup manifest paths: ${backup}`);
  }
  const hasSentinel = present.includes(sentinelRel);
  const payloadDirCache = new Map<string, Promise<void>>();
  for (const path of present) {
    assertSafeBackupRelativePath(path, backup);
  }
  await Promise.all(
    present.map((path) =>
      assertBackupPayload(
        backup,
        path,
        path === managedSourceRel ? "directory" : "file",
        limiter,
        payloadDirCache,
        // When sentinel is present, verifyAndHashRuntimeBackupDirectory below
        // checks every descendant of managedSourceRel for symlinks, types,
        // allowlist membership, and hashes in a single pass.
        path === managedSourceRel && hasSentinel,
      ),
    ),
  );
  let backedUpSentinel: CodexSentinel | null = null;
  if (hasSentinel) {
    const backedUpSentinelPath = join(backup, "files", sentinelRel);
    backedUpSentinel = await limiter.run(() => readSentinel(backedUpSentinelPath));
    assertSentinelAgentOwnership(backedUpSentinel, allowedAgentNames, backedUpSentinelPath);
  }
  if (
    (backedUpSentinel === null) !== !hasSentinel ||
    JSON.stringify([...previousManagedAgents].sort()) !==
      JSON.stringify([...(backedUpSentinel?.managed_agents ?? [])].sort())
  ) {
    throw new Error(`Codex backup ownership does not match its sentinel: ${backup}`);
  }
  if ((backedUpSentinel?.runtime_manifest_version ?? null) !== runtimeManifestVersion) {
    throw new Error(`Codex backup runtime manifest version is inconsistent: ${backup}`);
  }
  if (backedUpSentinel === null) {
    if (rawRestoredDarkroom !== undefined) {
      throw new Error(`Codex backup restoredDarkroom is inconsistent: ${backup}`);
    }
  } else if (
    rawRestoredDarkroom !== undefined &&
    rawRestoredDarkroom !== codexSentinelDarkroom(backedUpSentinel)
  ) {
    throw new Error(`Codex backup restoredDarkroom is inconsistent: ${backup}`);
  }
  if (
    backedUpSentinel?.profile === "full" &&
    (pluginState === null || pluginState.restoreMode !== "managed-restorable")
  ) {
    throw new Error(`Full Codex backup is missing observed plugin state: ${backup}`);
  }
  if (
    restoreScope === "managed-absent" &&
    (present.length !== 0 ||
      previousManagedAgents.length !== 0 ||
      nextManagedAgents.length !== 0 ||
      pluginState !== null ||
      backedUpSentinel !== null ||
      runtimeManifestVersion !== null ||
      Object.keys(payloadHashes).length !== 0)
  ) {
    throw new Error(`Invalid managed-absent Codex backup scope: ${backup}`);
  }
  await assertBackupManifestConsistency(
    backup,
    paths,
    present,
    backedUpSentinel,
    pluginState,
    managedSourceRel,
    payloadHashes,
    limiter,
  );
  return {
    createdAt,
    restoreScope,
    present,
    previousManagedAgents,
    nextManagedAgents,
    pluginState,
    restoredProfile: backedUpSentinel?.profile ?? null,
    ...(backedUpSentinel !== null
      ? { restoredDarkroom: codexSentinelDarkroom(backedUpSentinel) }
      : {}),
    payloadHashes,
    runtimeManifestVersion: runtimeManifestVersion as number | null,
  };
}

async function assertBackupManifestConsistency(
  backup: string,
  paths: CodexInstallPaths,
  present: string[],
  sentinel: CodexSentinel | null,
  pluginState: BackupPluginState | null,
  managedSourceRel: string,
  payloadHashes: Record<string, string>,
  limiter: ConcurrencyLimiter,
): Promise<void> {
  const filesRoot = join(backup, "files");
  const actual = new Set<string>();
  const visit = async (directory: string, prefix = ""): Promise<void> => {
    const entries = await limiter.run(() => readdir(directory));
    const subdirs: Array<readonly [path: string, rel: string]> = [];
    await Promise.all(
      entries.map((entry) =>
        limiter.run(async () => {
          const rel = prefix ? join(prefix, entry) : entry;
          const path = join(directory, entry);
          const metadata = await lstat(path);
          if (metadata.isSymbolicLink()) throw new Error(`Unsafe Codex backup payload: ${rel}`);
          if (rel === managedSourceRel) {
            if (!metadata.isDirectory())
              throw new Error(`Invalid managed source backup: ${backup}`);
            actual.add(rel);
          } else if (metadata.isDirectory()) {
            subdirs.push([path, rel]);
          } else if (metadata.isFile()) {
            actual.add(rel);
          } else {
            throw new Error(`Unsupported Codex backup payload: ${rel}`);
          }
        }),
      ),
    );
    await Promise.all(subdirs.map(([path, rel]) => visit(path, rel)));
  };
  const rootMetadata = await limiter.run(() => lstat(filesRoot).catch(() => null));
  if (rootMetadata) {
    if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
      throw new Error(`Invalid Codex backup files root: ${backup}`);
    }
    await visit(filesRoot);
  }
  if (JSON.stringify([...actual].sort()) !== JSON.stringify([...present].sort())) {
    throw new Error(`Codex backup manifest does not match its payloads: ${backup}`);
  }
  const expectedHashPaths = present.filter((path) => path !== managedSourceRel).sort();
  if (JSON.stringify(Object.keys(payloadHashes).sort()) !== JSON.stringify(expectedHashPaths)) {
    throw new Error(`Codex backup payload hash coverage is incomplete: ${backup}`);
  }
  const ruleRel = backupRelativePath(join(paths.rulesDir, MANAGED_RULE_NAME), paths);
  const instructionsRel = backupRelativePath(paths.globalInstructionsPath, paths);
  const verifiedHashes = new Map<string, string>();
  let instructionsText: string | null = null;
  await Promise.all(
    expectedHashPaths.map((path) =>
      limiter.run(async () => {
        const fullPath = join(filesRoot, path);
        const metadata = await lstat(fullPath).catch((cause: NodeJS.ErrnoException) => {
          if (cause.code === "ENOENT") return null;
          throw cause;
        });
        if (!metadata?.isFile()) {
          throw new Error(`Codex backup payload hash mismatch: ${path}`);
        }
        const bytes = await readFile(fullPath);
        const actualHash = contentHash(bytes);
        if (actualHash !== payloadHashes[path]) {
          throw new Error(`Codex backup payload hash mismatch: ${path}`);
        }
        verifiedHashes.set(path, actualHash);
        if (path === instructionsRel) {
          instructionsText = bytes.toString("utf8");
        }
      }),
    ),
  );

  if (!sentinel) {
    if (present.includes(managedSourceRel) || present.includes(ruleRel)) {
      throw new Error(`Codex backup contains managed state without a sentinel: ${backup}`);
    }
    if (instructionsText !== null && managedBlockRange(instructionsText)) {
      throw new Error(`Codex backup contains a managed instructions block without a sentinel`);
    }
    return;
  }

  if (!present.includes(managedSourceRel) || !present.includes(instructionsRel)) {
    throw new Error(`Codex backup omits required managed source or instructions: ${backup}`);
  }
  const runtimePaths = runtimePathsForVersion(
    sentinel.runtime_manifest_version,
    backup,
    codexSentinelDarkroom(sentinel),
  );
  const sourceHashes = await verifyAndHashRuntimeBackupDirectory(
    join(filesRoot, managedSourceRel),
    managedSourceRel,
    runtimePaths,
    limiter,
  );
  if (JSON.stringify(sourceHashes) !== JSON.stringify(sentinel.managed_source_hashes)) {
    throw new Error(`Codex backup source hashes do not match its sentinel: ${backup}`);
  }
  const instructions = instructionsText ?? "";
  const range = managedBlockRange(instructions);
  if (
    !range ||
    contentHash(instructions.slice(range.start, range.end)) !== sentinel.managed_instructions_hash
  ) {
    throw new Error(`Codex backup instructions do not match its sentinel: ${backup}`);
  }
  for (const name of sentinel.managed_agents) {
    const rel = join("agents", `${name}.toml`);
    if (
      !present.includes(rel) ||
      verifiedHashes.get(rel) !== sentinel.managed_agent_hashes?.[name]
    ) {
      throw new Error(`Codex backup agent ownership is inconsistent: ${name}`);
    }
  }
  if (sentinel.profile === "full") {
    if (!present.includes(ruleRel) || verifiedHashes.get(ruleRel) !== sentinel.managed_rule_hash) {
      throw new Error(`Codex backup rule ownership is inconsistent: ${backup}`);
    }
    if (pluginState?.restoreMode === "managed-restorable") {
      const expected = await canonicalManagedSourcePath(paths);
      if (
        (pluginState.marketplaceEnrolled && pluginState.marketplaceSource !== expected) ||
        (pluginState.pluginInstalled &&
          !(await isManagedPluginSource(paths, expected, pluginState.pluginSource)))
      ) {
        throw new Error(`Codex backup plugin provenance is inconsistent: ${backup}`);
      }
    }
  } else if (present.includes(ruleRel)) {
    throw new Error(`Light Codex backup contains a managed rule: ${backup}`);
  }
}

function parseBackupPluginState(value: unknown, backup: string): BackupPluginState | null {
  if (value === null) return null;
  if (
    !isPlainObject(value) ||
    typeof value.pluginInstalled !== "boolean" ||
    typeof value.pluginEnabled !== "boolean" ||
    typeof value.marketplaceEnrolled !== "boolean" ||
    (value.pluginSource !== null && typeof value.pluginSource !== "string") ||
    (value.marketplaceSource !== null && typeof value.marketplaceSource !== "string") ||
    (value.pluginEnabled && !value.pluginInstalled) ||
    (!value.pluginInstalled && value.pluginSource !== null) ||
    (!value.marketplaceEnrolled && value.marketplaceSource !== null) ||
    (value.pluginInstalled && (value.pluginSource === null || value.marketplaceSource === null)) ||
    (value.marketplaceEnrolled && value.marketplaceSource === null) ||
    (value.restoreMode !== undefined &&
      value.restoreMode !== "managed-restorable" &&
      value.restoreMode !== "independent-preserve-only") ||
    (typeof value.pluginSource === "string" && !isAbsolute(value.pluginSource)) ||
    (typeof value.marketplaceSource === "string" && !isAbsolute(value.marketplaceSource))
  ) {
    throw new Error(`Invalid or legacy Codex plugin state in backup: ${backup}`);
  }
  return {
    pluginInstalled: value.pluginInstalled,
    pluginEnabled: value.pluginEnabled,
    marketplaceEnrolled: value.marketplaceEnrolled,
    pluginSource: value.pluginSource,
    marketplaceSource: value.marketplaceSource,
    restoreMode:
      value.restoreMode === "independent-preserve-only"
        ? "independent-preserve-only"
        : "managed-restorable",
  };
}

/** List valid shared-operation Codex backups without selecting or mutating one. */
export async function listCodexSharedBackupIds(
  options: { homeDir?: string } = {},
): Promise<string[]> {
  const paths = codexInstallPaths(options.homeDir);
  await assertCodexBoundaries(paths);
  const backupDirMetadata = await lstat(paths.backupsDir).catch(() => null);
  if (!backupDirMetadata) return [];
  if (!backupDirMetadata.isDirectory() || backupDirMetadata.isSymbolicLink()) {
    throw new Error(`Unsafe Codex backups directory: ${paths.backupsDir}`);
  }

  const [entries, allowedAgentNames] = await Promise.all([
    readdir(paths.backupsDir, { withFileTypes: true }),
    shippedNativeAgentNames(),
  ]);
  const candidates = entries.filter(
    (entry) => entry.isDirectory() && SHARED_BACKUP_ID.test(entry.name),
  );
  // Share one concurrency limiter across all backup checks so concurrent
  // validations saturate I/O without exhausting open file descriptors.
  const limiter = createConcurrencyLimiter(IO_CONCURRENCY);
  const results = await Promise.all(
    candidates.map(async (entry) => {
      const backup = join(paths.backupsDir, entry.name);
      const metadata = await limiter.run(() => lstat(backup).catch(() => null));
      if (!metadata?.isDirectory() || metadata.isSymbolicLink()) return null;
      try {
        await readBackupManifest(backup, paths, { limiter, allowedAgentNames });
        return entry.name;
      } catch {
        // A malformed backup cannot participate in an exact paired rollback.
        return null;
      }
    }),
  );
  return results
    .filter((id): id is string => id !== null)
    .sort()
    .reverse();
}

function assertSafeBackupRelativePath(path: string, source: string): void {
  if (
    !path ||
    isAbsolute(path) ||
    /^[A-Za-z]:[\\/]/.test(path) ||
    path.split(/[\\/]+/).includes("..")
  ) {
    throw new Error(`Unsafe path in Codex backup manifest ${source}: ${path}`);
  }
}

async function assertBackupPayload(
  backup: string,
  relativePath: string,
  expected: "file" | "directory",
  limiter: ConcurrencyLimiter = createConcurrencyLimiter(IO_CONCURRENCY),
  dirCache?: Map<string, Promise<void>>,
  skipDirectoryWalk = false,
): Promise<void> {
  let current = join(backup, "files");
  const parts = relativePath.split(sep);
  for (let index = 0; index < parts.length; index++) {
    current = join(current, parts[index] as string);
    const isLast = index === parts.length - 1;
    if (!isLast && dirCache) {
      const dirPath = current;
      let check = dirCache.get(dirPath);
      if (!check) {
        check = limiter.run(async () => {
          const metadata = await lstat(dirPath).catch(() => null);
          if (!metadata || metadata.isSymbolicLink()) {
            throw new Error(`Missing or unsafe Codex backup payload: ${relativePath}`);
          }
          if (!metadata.isDirectory()) {
            throw new Error(`Invalid Codex backup payload path: ${relativePath}`);
          }
        });
        dirCache.set(dirPath, check);
      }
      await check;
      continue;
    }
    const metadata = await limiter.run(() => lstat(current).catch(() => null));
    if (!metadata || metadata.isSymbolicLink()) {
      throw new Error(`Missing or unsafe Codex backup payload: ${relativePath}`);
    }
    if (!isLast && !metadata.isDirectory()) {
      throw new Error(`Invalid Codex backup payload path: ${relativePath}`);
    }
    if (isLast) {
      const valid = expected === "file" ? metadata.isFile() : metadata.isDirectory();
      if (!valid) throw new Error(`Wrong Codex backup payload type: ${relativePath}`);
      if (expected === "directory" && !skipDirectoryWalk) {
        await assertSafeBackupDirectory(current, relativePath, limiter);
      }
    }
  }
}

async function assertSafeBackupDirectory(
  directory: string,
  relativePath: string,
  limiter: ConcurrencyLimiter = createConcurrencyLimiter(IO_CONCURRENCY),
): Promise<void> {
  const entries = await limiter.run(() => readdir(directory));
  const subdirs: string[] = [];
  await Promise.all(
    entries.map((entry) =>
      limiter.run(async () => {
        const child = join(directory, entry);
        const metadata = await lstat(child);
        if (metadata.isSymbolicLink()) {
          throw new Error(`Unsafe symlink in Codex backup payload: ${relativePath}`);
        }
        if (metadata.isDirectory()) {
          subdirs.push(child);
        } else if (!metadata.isFile()) {
          throw new Error(`Unsupported entry in Codex backup payload: ${relativePath}`);
        }
      }),
    ),
  );
  await Promise.all(
    subdirs.map((child) => assertSafeBackupDirectory(child, relativePath, limiter)),
  );
}

async function verifyAndHashRuntimeBackupDirectory(
  directory: string,
  relativePath: string,
  artifacts: readonly string[],
  limiter: ConcurrencyLimiter,
): Promise<Record<string, string>> {
  const allowedFiles = new Set<string>(artifacts);
  const allowedDirectories = new Set<string>();
  for (const file of allowedFiles) {
    const segments = file.split("/");
    for (let index = 1; index < segments.length; index++) {
      allowedDirectories.add(segments.slice(0, index).join("/"));
    }
  }
  const foundHashes = new Map<string, string>();
  const visit = async (current: string, rel = ""): Promise<void> => {
    const entries = await limiter.run(() => readdir(current));
    const subdirs: Array<readonly [child: string, childRel: string]> = [];
    await Promise.all(
      entries.map((entry) =>
        limiter.run(async () => {
          const childRel = rel ? `${rel}/${entry}` : entry;
          const child = join(current, entry);
          const metadata = await lstat(child);
          if (metadata.isSymbolicLink()) {
            throw new Error(`Unsafe symlink in Codex backup payload: ${relativePath}/${childRel}`);
          }
          if (metadata.isDirectory()) {
            if (!allowedDirectories.has(childRel)) {
              throw new Error(`Unmanaged Codex runtime directory in backup: ${childRel}`);
            }
            subdirs.push([child, childRel]);
          } else if (!metadata.isFile() || !allowedFiles.has(childRel)) {
            throw new Error(`Unmanaged Codex runtime file in backup: ${childRel}`);
          } else {
            foundHashes.set(childRel, contentHash(await readFile(child)));
          }
        }),
      ),
    );
    await Promise.all(subdirs.map(([child, childRel]) => visit(child, childRel)));
  };
  await visit(directory);
  const hashes: Record<string, string> = {};
  for (const artifact of artifacts) {
    const hash = foundHashes.get(artifact);
    if (hash !== undefined) hashes[artifact] = hash;
  }
  return hashes;
}

export async function resolveBackup(
  paths: CodexInstallPaths,
  target: string | true,
): Promise<string> {
  if (!existsSync(paths.backupsDir)) throw new Error("No Codex backups found");
  const entries = (await readdir(paths.backupsDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse();
  const selected =
    target === true
      ? entries[0]
      : SHARED_BACKUP_ID.test(target)
        ? entries.find((entry) => entry === target)
        : entries.find((entry) => entry.includes(target));
  if (!selected || selected.includes("..") || selected.includes(sep)) {
    throw new Error(
      target === true ? "No Codex backups found" : `No Codex backup matches ${target}`,
    );
  }
  return join(paths.backupsDir, selected);
}

export async function restoreBackupPath(
  backup: string,
  rel: string,
  destination: string,
  present: Set<string>,
): Promise<void> {
  await rm(destination, { recursive: true, force: true });
  if (present.has(rel)) await copyIfPresent(join(backup, "files", rel), destination);
}

export async function prepareManagedSourceFromBackup(
  paths: CodexInstallPaths,
  backup: string,
  present: Set<string>,
  runtimeManifestVersion: number | null,
  darkroom = true,
): Promise<string | null> {
  const relativePath = backupRelativePath(paths.managedSource, paths);
  if (!present.has(relativePath)) return null;
  const artifacts = runtimePathsForVersion(runtimeManifestVersion, backup, darkroom);
  return await prepareManagedSource(join(backup, "files", relativePath), paths, artifacts);
}

/** True when a rollback or restore can read or write the shared hooks file. */
export function hooksInvolved(
  paths: CodexInstallPaths,
  manifest: { restoredProfile?: string | null; present: string[] },
  current: { profile: string } | null,
): boolean {
  return (
    current?.profile === "full" ||
    manifest.restoredProfile === "full" ||
    manifest.present.includes(backupRelativePath(paths.hooksPath, paths))
  );
}

export async function restoreCodexBackupExact(
  paths: CodexInstallPaths,
  backup: string,
): Promise<void> {
  const manifest = await readBackupManifest(backup, paths);
  if (manifest.restoreScope === "managed-absent") {
    const current = await readSentinel(paths.sentinelPath);
    assertSentinelAgentOwnership(current, await shippedNativeAgentNames(), paths.sentinelPath);
    if (current) await removeCurrentManagedCodexState(paths, current);
    return;
  }
  await assertManagedAgentBoundaries(paths, [
    ...manifest.previousManagedAgents,
    ...manifest.nextManagedAgents,
  ]);
  const present = new Set(manifest.present);
  const liveSentinel = await readSentinel(paths.sentinelPath).catch(() => null);
  const touchHooks = hooksInvolved(paths, manifest, liveSentinel);
  if (touchHooks) await assertManagedHooksMergeable(paths);
  const preparedSource = await prepareManagedSourceFromBackup(
    paths,
    backup,
    present,
    manifest.runtimeManifestVersion,
    manifest.restoredDarkroom ?? true,
  );
  const pluginErrors: unknown[] = [];
  try {
    if (manifest.pluginState?.restoreMode === "managed-restorable") {
      try {
        await removePlugin(paths, true);
      } catch (cause) {
        pluginErrors.push(cause);
      }
    }
    for (const name of new Set([
      ...manifest.previousManagedAgents,
      ...manifest.nextManagedAgents,
    ])) {
      await rm(join(paths.agentsDir, `${name}.toml`), { force: true });
    }
    for (const name of manifest.previousManagedAgents) {
      const rel = join("agents", `${name}.toml`);
      if (present.has(rel)) {
        await copyIfPresent(join(backup, "files", rel), join(paths.codexHome, rel));
      }
    }
    // The hooks file is shared with other tools: drop only our groups, then
    // re-add the ones the backup held. The backed-up file is never copied over it.
    if (touchHooks) await stripManagedHooks(paths);
    if (present.has(backupRelativePath(paths.hooksPath, paths))) {
      await restoreManagedHooksFromBackup(
        paths,
        join(backup, "files", backupRelativePath(paths.hooksPath, paths)),
      );
    }
    for (const destination of [
      join(paths.rulesDir, MANAGED_RULE_NAME),
      paths.sentinelPath,
      paths.globalInstructionsPath,
    ]) {
      await restoreBackupPath(backup, backupRelativePath(destination, paths), destination, present);
    }
    await installPreparedManagedSource(paths, preparedSource);
    try {
      await restorePluginStateAndConfig(paths, backup, present, manifest.pluginState);
    } catch (cause) {
      pluginErrors.push(cause);
    }
    if (pluginErrors.length > 0) {
      throw new AggregateError(
        pluginErrors,
        `Codex files were restored, but plugin state restoration failed:\n${pluginErrors
          .map(errorDetail)
          .join("\n")}`,
      );
    }
  } finally {
    if (preparedSource) {
      await rm(preparedSource, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function restoreCodexAfterFailure(
  paths: CodexInstallPaths,
  backup: string,
  cause: unknown,
  operation: string,
  explicitDrift: CodexExplicitStateDrift = {},
): Promise<never> {
  const restoreFailures: unknown[] = [];
  try {
    await restoreCodexBackupExact(paths, backup);
  } catch (restoreCause) {
    restoreFailures.push(restoreCause);
  }
  try {
    await restoreCodexExplicitStateDrift(paths, explicitDrift);
  } catch (restoreCause) {
    restoreFailures.push(restoreCause);
  }
  if (restoreFailures.length > 0) {
    throw new AggregateError(
      [cause, ...restoreFailures],
      `Codex ${operation} failed and backup restoration was incomplete: ${backup}\n` +
        `Operation failure: ${errorDetail(cause)}\n` +
        `Restore failure: ${restoreFailures.map(errorDetail).join("; ")}`,
    );
  }
  throw cause;
}

export function exactCompensationBackup(paths: CodexInstallPaths, backupName: string): string {
  if (
    !backupName ||
    basename(backupName) !== backupName ||
    backupName.includes("/") ||
    backupName.includes("\\")
  ) {
    throw new Error(`Invalid Codex compensation backup identifier: ${backupName}`);
  }
  const backup = join(paths.backupsDir, backupName);
  if (!existsSync(backup)) throw new Error(`Codex compensation backup not found: ${backupName}`);
  return backup;
}

export async function removeCurrentManagedCodexState(
  paths: CodexInstallPaths,
  sentinel: CodexSentinel,
  explicitStateChanged?: (file: CodexExplicitStateFile) => Promise<void>,
  options?: { preflightVerified?: boolean },
): Promise<void> {
  if (!options?.preflightVerified) {
    await assertPreviousManagedContentUnmodified(paths, sentinel, true);
    const pluginState = await readCodexPluginState(paths);
    await assertManagedPluginProvenance(paths, sentinel, pluginState);
  }
  if (sentinel.profile === "full" && !isCodexCliSkippedForTests() && !codexCliAvailable()) {
    throw new Error("Codex CLI is required to remove managed plugin or marketplace state");
  }
  await assertManagedAgentBoundaries(paths, sentinel.managed_agents);
  if (sentinel.profile === "full") await assertManagedHooksMergeable(paths);
  if (sentinel.profile === "full") {
    await removePlugin(paths, true);
  }
  const browseeHash = sentinel.managed_mcp_server_hashes?.[BROWSEE_MCP_SERVER];
  if (browseeHash && (await removeManagedBrowseeMcp(paths, browseeHash))) {
    await explicitStateChanged?.("config");
  }
  await removeAgentFiles(paths, sentinel.managed_agents, sentinel.managed_agent_hashes);
  if (sentinel.profile === "full") {
    await removeFileWithHash(join(paths.rulesDir, MANAGED_RULE_NAME), sentinel.managed_rule_hash);
  }
  if (sentinel.profile === "full") await stripManagedHooks(paths);
  await rm(paths.sentinelPath, { force: true });
  await rm(paths.managedSource, { recursive: true, force: true });
  await rmdir(dirname(paths.managedSource)).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code !== "ENOENT" && cause.code !== "ENOTEMPTY") throw cause;
  });
  if (existsSync(paths.globalInstructionsPath)) {
    const existing = await readFile(paths.globalInstructionsPath, "utf8");
    const updated = removeInstructions(existing);
    if (updated.length === 0) await rm(paths.globalInstructionsPath, { force: true });
    else await writeFile(paths.globalInstructionsPath, updated);
    await explicitStateChanged?.("globalInstructions");
  }
}
