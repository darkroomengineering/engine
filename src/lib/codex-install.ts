import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { resolveEngine } from "./code-intel-engine.ts";
import {
  createCodexBackup,
  exactCompensationBackup,
  hooksInvolved,
  prepareManagedSourceFromBackup,
  readBackupManifest,
  removeCurrentManagedCodexState,
  resolveBackup,
  restoreBackupPath,
  restoreCodexAfterFailure,
  restoreCodexBackupExact,
  restorePluginStateAndConfig,
} from "./codex-backup.ts";
import {
  appendCodexMcpBlock,
  assertCodexBoundaries,
  assertCodexExplicitStateUnchanged,
  assertCodexSentinelUnchanged,
  assertManagedAgentBoundaries,
  backupRelativePath,
  BROWSEE_MCP_SERVER,
  browseeHelperPath,
  captureCodexExplicitState,
  captureCodexExplicitStateDrift,
  codexCliAvailable,
  type CodexDryRunOptions,
  type CodexExplicitStateDrift,
  type CodexInstallOptions,
  type CodexInstallPaths,
  codexInstallPaths,
  type CodexManagedMcpServer,
  codexMcpBlock,
  codexMcpConfigState,
  type CodexMcpServerSpec,
  type CodexPluginState,
  type CodexProfile,
  type CodexRollbackOptions,
  type CodexRollbackResult,
  type CodexSentinel,
  codexSentinelDarkroom,
  type CodexStatus,
  type CodexStatusOptions,
  type CodexUninstallOptions,
  commitConfigText,
  contentHash,
  CONTEXT7_MCP_SERVER,
  copyIfPresent,
  INSTRUCTIONS_END,
  INSTRUCTIONS_START,
  isCodexCliSkippedForTests,
  MANAGED_RULE_NAME,
  readConfigText,
  readSentinel,
  refreshOperationOwnedState,
  removeCodexMcpBlock,
  removeFileWithHash,
  removeManagedCodexMcps,
  replaceCodexMcpBlock,
  restoreCodexExplicitStateDrift,
  STRICT_VERSION,
  TLDR_MCP_SERVER,
  toPluginState,
  writeCodexSentinel,
} from "./codex-install-state.ts";
import {
  assertInstructionsMergeable,
  assertNoNativeCollisions,
  assertSentinelAgentOwnership,
  managedBlockRange,
  removeAgentFiles,
  serializeNativeAgent,
  shippedNativeAgentNames,
  writeManagedInstructions,
} from "./codex-native-agents.ts";
import {
  assertManagedHooksMergeable,
  discoverPlugin,
  installPlugin,
  readCodexPluginState,
  readOwnedHooksHash,
  removePlugin,
  restoreManagedHooksFromBackup,
  stripManagedHooks,
  warnOnConfigTomlHooks,
  writeUserHooks,
} from "./codex-plugin.ts";
import { CURRENT_RUNTIME_MANIFEST_VERSION, runtimeSourceFiles } from "./codex-runtime-manifests.ts";
import {
  assertPreviousManagedContentUnmodified,
  installPreparedManagedSource,
  preflightCodexSource,
  prepareManagedSourceWithHashes,
} from "./codex-runtime.ts";
import { readJsonOrNull } from "./json-io.ts";
import { formatLegacyCodexSkillOverlap, scanLegacyCodexSkills } from "./managed-skills.ts";
import { isPlainObject } from "./merge-keyed.ts";
import { durableBunPath } from "./platform.ts";
import { compareVersion } from "./version-delta.ts";

export { listCodexSharedBackupIds } from "./codex-backup.ts";
export type {
  CodexDryRunOptions,
  CodexHooksChange,
  CodexInstallOptions,
  CodexInstallPaths,
  CodexProfile,
  CodexRollbackOptions,
  CodexRollbackResult,
  CodexSentinel,
  CodexStatus,
  CodexStatusOptions,
  CodexUninstallOptions,
} from "./codex-install-state.ts";
export {
  codexCliAvailable,
  codexInstallPaths,
  codexSentinelDarkroom,
  isCodexCliSkippedForTests,
  looksLikeCodexVersion,
  readCodexInstalledVersion,
  readCodexSentinel,
  resetCodexCliAvailabilityMemoForTests,
  validateCodexInstallBoundaries,
  validateProductRootDisjointness,
} from "./codex-install-state.ts";

async function assertFirstInstallDestinationsAbsent(
  paths: CodexInstallPaths,
  names: string[],
  profile: CodexProfile,
  skipPluginQuery = false,
): Promise<CodexPluginState | null | undefined> {
  const conflicts: string[] = [];
  const managedDestinations = [paths.managedSource];
  if (profile === "full") {
    managedDestinations.push(
      join(paths.rulesDir, MANAGED_RULE_NAME),
      ...names.map((name) => join(paths.agentsDir, `${name}.toml`)),
    );
  }
  const [destinationStats, instructions, pluginState] = await Promise.all([
    Promise.all(managedDestinations.map((path) => lstat(path).catch(() => null))),
    readFile(paths.globalInstructionsPath, "utf8").catch(() => null),
    profile === "full" && !skipPluginQuery
      ? readCodexPluginState(paths)
      : Promise.resolve(undefined),
  ]);
  for (let index = 0; index < managedDestinations.length; index++) {
    if (destinationStats[index]) conflicts.push(managedDestinations[index] as string);
  }
  if (instructions !== null && managedBlockRange(instructions)) {
    conflicts.push(`${paths.globalInstructionsPath} managed block`);
  }
  if (pluginState?.pluginInstalled || pluginState?.marketplaceEnrolled) {
    conflicts.push("darkroom@cc-settings plugin or cc-settings marketplace");
  }
  if (conflicts.length > 0) {
    throw new Error(`Codex install found unowned managed destinations: ${conflicts.join(", ")}`);
  }
  return pluginState;
}

const DEFAULT_CONTEXT7_URL = "https://mcp.context7.com/mcp/oauth";

interface CodexMcpReplacement {
  name: CodexManagedMcpServer;
  previousBlock: string;
  nextHash: string;
}

interface CodexMcpSyncResult {
  hashes: Partial<Record<CodexManagedMcpServer, string>>;
  added: Array<[CodexManagedMcpServer, string]>;
  replaced: CodexMcpReplacement[];
  changed: boolean;
}

async function resolveContext7Url(sourceDir: string): Promise<string> {
  const doc = await readJsonOrNull(join(sourceDir, "config", "20-mcp.json"));
  const servers = isPlainObject(doc) && isPlainObject(doc.mcpServers) ? doc.mcpServers : null;
  const context7 = servers && isPlainObject(servers.context7) ? servers.context7 : null;
  return typeof context7?.url === "string" && context7.url.length > 0
    ? context7.url
    : DEFAULT_CONTEXT7_URL;
}

async function desiredCodexMcpSpecs(
  sourceDir: string,
  paths: CodexInstallPaths,
): Promise<Array<[CodexManagedMcpServer, CodexMcpServerSpec]>> {
  const [context7Url, { engine }] = await Promise.all([
    resolveContext7Url(sourceDir),
    resolveEngine(paths.managedSource),
  ]);
  const tldrSpec: CodexMcpServerSpec =
    engine.id === "native-ts"
      ? {
          kind: "stdio",
          command: durableBunPath(),
          args: [
            "--no-env-file",
            `--config=${join(paths.managedSource, "src", "bunfig.toml")}`,
            ...engine.mcp.args,
          ],
        }
      : { kind: "stdio", command: engine.mcp.command, args: engine.mcp.args };
  const specs: Array<[CodexManagedMcpServer, CodexMcpServerSpec]> = [
    [CONTEXT7_MCP_SERVER, { kind: "http", url: context7Url }],
    [TLDR_MCP_SERVER, tldrSpec],
  ];
  const helper = browseeHelperPath(paths.homeDir);
  if (helper !== null) specs.push([BROWSEE_MCP_SERVER, { kind: "stdio", command: helper }]);
  return specs;
}

/** Add or update Engine-managed MCP tables in config.toml (`context7`, `tldr`,
 *  and `browsee` when installed). An entry stays managed only while it is still
 *  the exact block the sentinel recorded; any other entry belongs to the user. */
async function syncManagedCodexMcps(
  sourceDir: string,
  paths: CodexInstallPaths,
  previous: CodexSentinel | null,
): Promise<CodexMcpSyncResult> {
  const desired = await desiredCodexMcpSpecs(sourceDir, paths);
  const desiredByName = new Map(desired);
  const recorded = previous?.managed_mcp_server_hashes ?? {};
  const text = await readConfigText(paths);
  let next = text ?? "";
  let changed = false;
  const hashes: Partial<Record<CodexManagedMcpServer, string>> = {};
  const added: Array<[CodexManagedMcpServer, string]> = [];
  const replaced: CodexMcpReplacement[] = [];

  for (const [name, spec] of desired) {
    const recordedHash = recorded[name] ?? null;
    const state = codexMcpConfigState(next, name, recordedHash);
    if (state.kind === "unparseable") {
      console.warn(
        `${paths.configPath} does not parse as TOML, so cc-settings did not add ${name}'s MCP server to it.`,
      );
      if (recordedHash !== null) hashes[name] = recordedHash;
      continue;
    }
    const desiredBlock = codexMcpBlock(name, spec);
    const desiredHash = contentHash(desiredBlock);
    if (state.kind === "present") {
      if (state.ownedBlock && recordedHash !== null) {
        if (recordedHash === desiredHash) {
          hashes[name] = recordedHash;
        } else {
          const previousBlock = next.slice(state.ownedBlock.start, state.ownedBlock.end);
          const updated = replaceCodexMcpBlock(next, state.ownedBlock, name, spec);
          if (updated !== null) {
            next = updated;
            changed = true;
            hashes[name] = desiredHash;
            replaced.push({ name, previousBlock, nextHash: desiredHash });
          } else {
            hashes[name] = recordedHash;
          }
        }
      } else if (recordedHash !== null) {
        console.warn(
          `${paths.configPath} has a changed [mcp_servers.${name}] entry, so cc-settings now leaves it to you.`,
        );
      }
      continue;
    }
    const appended = appendCodexMcpBlock(next, name, spec);
    if (appended === null) {
      console.warn(
        `${paths.configPath} cannot take a [mcp_servers.${name}] table (is mcp_servers an inline table?), so cc-settings did not add ${name}'s MCP server to it.`,
      );
      continue;
    }
    next = appended;
    changed = true;
    hashes[name] = desiredHash;
    added.push([name, desiredHash]);
  }

  // Preserve ownership of any previously managed server that is currently absent
  // from desired (e.g. Browsee uninstalled while its block still sits in config.toml).
  for (const [name, recordedHash] of Object.entries(recorded) as Array<
    [CodexManagedMcpServer, string]
  >) {
    if (desiredByName.has(name)) continue;
    const state = codexMcpConfigState(next, name, recordedHash);
    if (state.kind === "unparseable") {
      hashes[name] = recordedHash;
    } else if (state.kind === "present" && state.ownedBlock) {
      hashes[name] = recordedHash;
    } else if (state.kind === "present") {
      console.warn(
        `${paths.configPath} has a changed [mcp_servers.${name}] entry, so cc-settings now leaves it to you.`,
      );
    }
  }

  if (changed) {
    await commitConfigText(paths, text, next);
  }
  return { hashes, added, replaced, changed };
}

/** Undo the MCP additions and replacements this install made from captured
 *  config.toml drift, so failure compensation keeps a concurrent user edit
 *  without leaving unowned or hash-mismatched blocks behind. */
function withoutSyncedCodexMcps(
  drift: CodexExplicitStateDrift,
  synced: Pick<CodexMcpSyncResult, "added" | "replaced">,
): CodexExplicitStateDrift {
  const config = drift.config;
  if (!config?.present || (synced.added.length === 0 && synced.replaced.length === 0)) return drift;
  let text = new TextDecoder().decode(config.bytes);
  let mutated = false;
  for (const [name, blockHash] of [...synced.added].reverse()) {
    const state = codexMcpConfigState(text, name, blockHash);
    if (state.kind !== "present" || !state.ownedBlock) continue;
    text = removeCodexMcpBlock(text, state.ownedBlock);
    mutated = true;
  }
  for (const { name, previousBlock, nextHash } of [...synced.replaced].reverse()) {
    const state = codexMcpConfigState(text, name, nextHash);
    if (state.kind !== "present" || !state.ownedBlock) continue;
    text = `${text.slice(0, state.ownedBlock.start)}${previousBlock}${text.slice(state.ownedBlock.end)}`;
    mutated = true;
  }
  if (!mutated) return drift;
  if (text === "") return { ...drift, config: { present: false, hash: null } };
  const bytes = new TextEncoder().encode(text);
  return { ...drift, config: { ...config, bytes, hash: contentHash(bytes) } };
}

export async function installCodex(options: CodexInstallOptions): Promise<string> {
  const paths = codexInstallPaths(options.homeDir);
  const sourceDir = resolve(options.sourceDir);
  const effectiveDarkroom = options.profile === "light" ? false : (options.darkroom ?? true);
  const agents = await preflightCodexSource(sourceDir, effectiveDarkroom);
  if (options.profile === "full" && !isCodexCliSkippedForTests() && !codexCliAvailable()) {
    throw new Error("Codex CLI is required for a full Codex install");
  }
  if (options.profile === "full") {
    const warning = formatLegacyCodexSkillOverlap(await scanLegacyCodexSkills(paths.homeDir));
    if (warning) console.warn(warning);
  }
  await assertCodexBoundaries(paths);
  const names = agents.map((agent) => agent.name);
  const nextManagedAgents = options.profile === "full" ? names : [];
  const previous = await readSentinel(paths.sentinelPath);
  const allowedAgentNames = await shippedNativeAgentNames();
  assertSentinelAgentOwnership(previous, allowedAgentNames, paths.sentinelPath);
  let observedPluginState: CodexPluginState | null | undefined;
  if (previous) {
    await assertPreviousManagedContentUnmodified(paths, previous, true);
  } else {
    observedPluginState = await assertFirstInstallDestinationsAbsent(paths, names, options.profile);
  }
  if (previous?.profile === "light" && options.profile === "full") {
    observedPluginState = await readCodexPluginState(paths);
    if (observedPluginState?.pluginInstalled || observedPluginState?.marketplaceEnrolled) {
      throw new Error(
        "Codex full install found an independently managed darkroom plugin or cc-settings marketplace",
      );
    }
  }
  if (
    options.profile === "light" &&
    previous?.profile === "full" &&
    !isCodexCliSkippedForTests() &&
    !codexCliAvailable()
  ) {
    throw new Error("Codex CLI is required to remove managed plugin or marketplace state");
  }
  await assertManagedAgentBoundaries(paths, [...(previous?.managed_agents ?? []), ...names]);
  await assertInstructionsMergeable(paths);
  if (options.profile === "full" || previous?.profile === "full") {
    await assertManagedHooksMergeable(paths);
  }
  if (options.profile === "full") {
    await assertNoNativeCollisions(paths, names, previous);
  }
  const explicitState = await captureCodexExplicitState(paths);
  const backup = await createCodexBackup(
    paths,
    nextManagedAgents,
    new Set(),
    options.backupId,
    options.profile === "full" || previous?.profile === "full",
    false,
    { observedPluginState, previous, allowedAgentNames },
  );
  const runtimeArtifacts = runtimeSourceFiles(effectiveDarkroom);
  const prepared = await prepareManagedSourceWithHashes(sourceDir, paths, runtimeArtifacts);
  const preparedSource = prepared.staging;
  await assertCodexSentinelUnchanged(paths, previous);
  if (!previous) {
    await assertFirstInstallDestinationsAbsent(paths, names, options.profile, true);
  }
  await assertInstructionsMergeable(paths);
  if (options.profile === "full" || previous?.profile === "full") {
    await assertManagedHooksMergeable(paths);
  }
  if (options.profile === "full") {
    await assertNoNativeCollisions(paths, names, previous);
  }
  await assertCodexExplicitStateUnchanged(paths, explicitState);
  let operationExplicitState = explicitState;
  let syncedMcps: CodexMcpSyncResult = { hashes: {}, added: [], replaced: [], changed: false };
  try {
    await mkdir(paths.codexHome, { recursive: true });
    await installPreparedManagedSource(paths, preparedSource);
    const managedInstructionsHash = await writeManagedInstructions(
      sourceDir,
      paths,
      effectiveDarkroom,
    );
    operationExplicitState = await refreshOperationOwnedState(
      paths,
      operationExplicitState,
      "globalInstructions",
    );

    await mkdir(paths.agentsDir, { recursive: true });
    await removeAgentFiles(paths, previous?.managed_agents ?? [], previous?.managed_agent_hashes);
    if (previous?.profile === "full") {
      await removeFileWithHash(join(paths.rulesDir, MANAGED_RULE_NAME), previous.managed_rule_hash);
    }
    const managedAgentHashes: Record<string, string> = {};
    let managedRuleHash: string | undefined;
    const previousOwnedHooksHash =
      options.profile === "full" ? await readOwnedHooksHash(paths) : null;
    if (previous?.profile === "full" || options.profile === "full") {
      await stripManagedHooks(paths);
    }
    if (options.profile === "full") {
      await Promise.all(
        agents.map(async (agent) => {
          const serialized = serializeNativeAgent(agent, paths);
          await writeFile(join(paths.agentsDir, `${agent.name}.toml`), serialized);
          managedAgentHashes[agent.name] = contentHash(serialized);
        }),
      );
      await mkdir(paths.rulesDir, { recursive: true });
      const ruleSource = join(sourceDir, "codex", "rules", MANAGED_RULE_NAME);
      const ruleDestination = join(paths.rulesDir, MANAGED_RULE_NAME);
      const ruleBytes = await readFile(ruleSource);
      await writeFile(ruleDestination, ruleBytes);
      managedRuleHash = contentHash(ruleBytes);
      syncedMcps = await syncManagedCodexMcps(sourceDir, paths, previous);
      if (syncedMcps.changed) {
        operationExplicitState = await refreshOperationOwnedState(
          paths,
          operationExplicitState,
          "config",
        );
      }
      await installPlugin(paths);
      const hooksChange = await writeUserHooks(sourceDir, paths, previousOwnedHooksHash);
      if (hooksChange !== "unchanged") options.onHooksChange?.(hooksChange);
      await warnOnConfigTomlHooks(paths);
    } else {
      if (previous?.profile === "full") {
        await removePlugin(paths, true);
      }
      if (
        previous?.managed_mcp_server_hashes &&
        (await removeManagedCodexMcps(paths, previous.managed_mcp_server_hashes))
      ) {
        operationExplicitState = await refreshOperationOwnedState(
          paths,
          operationExplicitState,
          "config",
        );
      }
    }

    const ownershipCore = {
      version: options.version,
      installed_at: new Date().toISOString(),
      repo_path: sourceDir,
      managed_agents: nextManagedAgents,
      managed_agent_hashes: managedAgentHashes,
      managed_source_hashes: prepared.hashes,
      managed_instructions_hash: managedInstructionsHash,
      runtime_manifest_version: CURRENT_RUNTIME_MANIFEST_VERSION,
      darkroom: effectiveDarkroom,
      ...(managedRuleHash ? { managed_rule_hash: managedRuleHash } : {}),
    };
    await writeCodexSentinel(
      paths.sentinelPath,
      options.profile === "light"
        ? { ...ownershipCore, profile: "light" }
        : {
            ...ownershipCore,
            profile: "full",
            ...(Object.keys(syncedMcps.hashes).length > 0
              ? { managed_mcp_server_hashes: syncedMcps.hashes }
              : {}),
          },
    );
    return basename(backup);
  } catch (cause) {
    const capturedDrift = await captureCodexExplicitStateDrift(paths, operationExplicitState);
    const explicitDrift =
      syncedMcps.added.length > 0 || syncedMcps.replaced.length > 0
        ? withoutSyncedCodexMcps(capturedDrift, syncedMcps)
        : capturedDrift;
    await stripManagedHooks(paths).catch(() => false);
    if (!previous && options.profile === "full") {
      const restoreFailures: unknown[] = [];
      try {
        // First-install preflight proved this identity absent. Any enrollment
        // now present was created by this operation, even if installPlugin
        // failed between marketplace and plugin registration.
        await removePlugin(paths, true);
      } catch (cleanupCause) {
        restoreFailures.push(cleanupCause);
      }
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
          `Codex install failed and first-install enrollment compensation was incomplete: ${backup}`,
        );
      }
      throw cause;
    }
    return await restoreCodexAfterFailure(paths, backup, cause, "install", explicitDrift);
  } finally {
    await rm(preparedSource, { recursive: true, force: true }).catch(() => {});
  }
}

/** Restore one exact pre-operation snapshot returned by a Codex lifecycle. */
export async function restoreCodexCompensation(
  backupName: string,
  options: { homeDir?: string } = {},
): Promise<void> {
  const paths = codexInstallPaths(options.homeDir);
  await assertCodexBoundaries(paths);
  await restoreCodexBackupExact(paths, exactCompensationBackup(paths, backupName));
}

export async function rollbackCodex(options: CodexRollbackOptions): Promise<CodexRollbackResult> {
  const paths = codexInstallPaths(options.homeDir);
  await assertCodexBoundaries(paths);
  // Resolve and validate the requested snapshot before creating the new
  // compensation snapshot, otherwise bare --rollback would select itself.
  const backup = await resolveBackup(paths, options.target);
  const manifest = await readBackupManifest(backup, paths);
  if (
    manifest.pluginState?.restoreMode === "managed-restorable" &&
    manifest.pluginState.pluginInstalled &&
    !manifest.pluginState.pluginEnabled
  ) {
    throw new Error(
      "The selected Codex backup contains a disabled darkroom plugin, and this Codex CLI has no supported command to restore that state exactly.",
    );
  }
  let initialPluginState: CodexPluginState | null | undefined;
  const getInitialPluginState = async (): Promise<CodexPluginState | null> => {
    if (initialPluginState === undefined) {
      initialPluginState = await readCodexPluginState(paths);
    }
    return initialPluginState;
  };
  if (manifest.pluginState?.restoreMode === "independent-preserve-only") {
    const livePluginState = await getInitialPluginState();
    const selectedPluginState = toPluginState(manifest.pluginState);
    if (
      livePluginState === null ||
      JSON.stringify(livePluginState) !== JSON.stringify(selectedPluginState)
    ) {
      throw new Error(
        "Codex rollback cannot recreate independent preserve-only plugin provenance. Restore the selected plugin and marketplace state exactly, then retry rollback.",
      );
    }
  }
  const present = new Set(manifest.present);
  const current = await readSentinel(paths.sentinelPath);
  const allowedAgentNames = await shippedNativeAgentNames();
  assertSentinelAgentOwnership(current, allowedAgentNames, paths.sentinelPath);
  if (current) await assertPreviousManagedContentUnmodified(paths, current, true);
  if (current?.profile !== "full" && manifest.restoredProfile === "full") {
    const currentPluginState = await getInitialPluginState();
    if (currentPluginState?.pluginInstalled || currentPluginState?.marketplaceEnrolled) {
      throw new Error(
        "Codex rollback found an independently managed darkroom plugin or cc-settings marketplace",
      );
    }
  }
  if (
    !isCodexCliSkippedForTests() &&
    !codexCliAvailable() &&
    (current?.profile === "full" ||
      manifest.restoredProfile === "full" ||
      manifest.pluginState?.pluginInstalled === true ||
      manifest.pluginState?.marketplaceEnrolled === true)
  ) {
    throw new Error("Codex CLI is required to change recorded plugin or marketplace state");
  }
  await assertManagedAgentBoundaries(paths, [
    ...(current?.managed_agents ?? []),
    ...manifest.nextManagedAgents,
    ...manifest.previousManagedAgents,
  ]);
  const explicitState = await captureCodexExplicitState(paths);
  const compensation = await createCodexBackup(
    paths,
    manifest.previousManagedAgents,
    new Set([backup]),
    options.backupId,
    current?.profile === "full" || manifest.pluginState?.restoreMode === "managed-restorable",
    current === null && manifest.restoreScope === "managed-absent",
    { observedPluginState: initialPluginState, previous: current, allowedAgentNames },
  );
  if (manifest.restoreScope === "managed-absent") {
    await assertCodexExplicitStateUnchanged(paths, explicitState);
    try {
      await restoreCodexBackupExact(paths, backup);
      return {
        restoredBackup: basename(backup),
        compensationBackup: basename(compensation),
      };
    } catch (cause) {
      return await restoreCodexAfterFailure(paths, compensation, cause, "rollback");
    }
  }
  const preparedSource = await prepareManagedSourceFromBackup(
    paths,
    backup,
    present,
    manifest.runtimeManifestVersion,
    manifest.restoredDarkroom ?? true,
  );
  const refreshedManifest = await readBackupManifest(backup, paths, { allowedAgentNames });
  if (JSON.stringify(refreshedManifest) !== JSON.stringify(manifest)) {
    throw new Error("Selected Codex backup changed during rollback preparation");
  }
  await assertCodexSentinelUnchanged(paths, current);
  const targetProfile = manifest.restoredProfile ?? "light";
  if (!current) {
    await assertFirstInstallDestinationsAbsent(
      paths,
      manifest.previousManagedAgents,
      targetProfile,
      true,
    );
  } else {
    const currentAgents = new Set(current.managed_agents);
    const collisions: string[] = [];
    for (const name of manifest.previousManagedAgents) {
      if (currentAgents.has(name)) continue;
      const path = join(paths.agentsDir, `${name}.toml`);
      if (await lstat(path).catch(() => null)) collisions.push(path);
    }
    const rulePath = join(paths.rulesDir, MANAGED_RULE_NAME);
    if (
      targetProfile === "full" &&
      current.profile !== "full" &&
      (await lstat(rulePath).catch(() => null))
    ) {
      collisions.push(rulePath);
    }
    if (collisions.length > 0) {
      throw new Error(`Codex rollback target changed during preparation: ${collisions.join(", ")}`);
    }
  }
  const touchHooks = hooksInvolved(paths, manifest, current);
  if (touchHooks) await assertManagedHooksMergeable(paths);
  const backupHooks = join(backup, "files", backupRelativePath(paths.hooksPath, paths));
  if (present.has(backupRelativePath(paths.hooksPath, paths))) {
    await assertManagedHooksMergeable({ ...paths, hooksPath: backupHooks });
  }
  await assertCodexExplicitStateUnchanged(paths, explicitState);
  let operationExplicitState = explicitState;
  try {
    if (current?.profile === "full" || manifest.pluginState?.restoreMode === "managed-restorable") {
      await removePlugin(
        paths,
        current?.profile === "full" ||
          manifest.pluginState?.pluginInstalled === true ||
          manifest.pluginState?.marketplaceEnrolled === true,
      );
    }
    await removeAgentFiles(paths, current?.managed_agents ?? [], current?.managed_agent_hashes);
    for (const name of manifest.previousManagedAgents) {
      const rel = join("agents", `${name}.toml`);
      if (present.has(rel) && !existsSync(join(paths.codexHome, rel))) {
        await copyIfPresent(join(backup, "files", rel), join(paths.codexHome, rel));
      }
    }
    const rulePath = join(paths.rulesDir, MANAGED_RULE_NAME);
    await removeFileWithHash(rulePath, current?.managed_rule_hash);
    if (touchHooks) await stripManagedHooks(paths);
    await restoreManagedHooksFromBackup(paths, backupHooks);
    const ruleRel = backupRelativePath(rulePath, paths);
    if (!existsSync(rulePath) && present.has(ruleRel)) {
      await copyIfPresent(join(backup, "files", ruleRel), rulePath);
    }
    await installPreparedManagedSource(paths, preparedSource);
    await restoreBackupPath(
      backup,
      backupRelativePath(paths.sentinelPath, paths),
      paths.sentinelPath,
      present,
    );
    await restoreBackupPath(
      backup,
      backupRelativePath(paths.globalInstructionsPath, paths),
      paths.globalInstructionsPath,
      present,
    );
    operationExplicitState = await refreshOperationOwnedState(
      paths,
      operationExplicitState,
      "globalInstructions",
    );
    await restorePluginStateAndConfig(paths, backup, present, manifest.pluginState);
    return {
      restoredBackup: basename(backup),
      compensationBackup: basename(compensation),
    };
  } catch (cause) {
    const explicitDrift = await captureCodexExplicitStateDrift(paths, operationExplicitState);
    return await restoreCodexAfterFailure(paths, compensation, cause, "rollback", explicitDrift);
  } finally {
    if (preparedSource) {
      await rm(preparedSource, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function uninstallCodex(options: CodexUninstallOptions = {}): Promise<string> {
  const paths = codexInstallPaths(options.homeDir);
  await assertCodexBoundaries(paths);
  const sentinel = await readSentinel(paths.sentinelPath);
  const allowedAgentNames = await shippedNativeAgentNames();
  assertSentinelAgentOwnership(sentinel, allowedAgentNames, paths.sentinelPath);
  if (!sentinel) {
    if (!options.backupId) return "";
    return basename(
      await createCodexBackup(paths, [], new Set(), options.backupId, false, true, {
        previous: null,
        allowedAgentNames,
      }),
    );
  }
  await assertPreviousManagedContentUnmodified(paths, sentinel, true);
  if (sentinel?.profile === "full" && !isCodexCliSkippedForTests() && !codexCliAvailable()) {
    throw new Error("Codex CLI is required to remove managed plugin or marketplace state");
  }
  await assertManagedAgentBoundaries(paths, sentinel?.managed_agents ?? []);
  const explicitState = await captureCodexExplicitState(paths);
  const compensation = await createCodexBackup(
    paths,
    sentinel?.managed_agents ?? [],
    new Set(),
    options.backupId,
    sentinel?.profile === "full",
    false,
    { previous: sentinel, allowedAgentNames },
  );
  await assertCodexSentinelUnchanged(paths, sentinel);
  await assertCodexExplicitStateUnchanged(paths, explicitState);
  let operationExplicitState = explicitState;
  try {
    await removeCurrentManagedCodexState(
      paths,
      sentinel,
      async (file) => {
        operationExplicitState = await refreshOperationOwnedState(
          paths,
          operationExplicitState,
          file,
        );
      },
      { preflightVerified: true },
    );
    return basename(compensation);
  } catch (cause) {
    const explicitDrift = await captureCodexExplicitStateDrift(paths, operationExplicitState);
    return await restoreCodexAfterFailure(paths, compensation, cause, "uninstall", explicitDrift);
  }
}

export async function gatherCodexStatus(options: CodexStatusOptions = {}): Promise<CodexStatus> {
  const paths = codexInstallPaths(options.homeDir);
  const sentinel = await readSentinel(paths.sentinelPath);
  const packageJson = options.sourceDir
    ? await readJsonOrNull(join(resolve(options.sourceDir), "package.json"))
    : null;
  const rawPackagedVersion = isPlainObject(packageJson) ? packageJson.version : undefined;
  const packagedVersion =
    typeof rawPackagedVersion === "string" && STRICT_VERSION.test(rawPackagedVersion)
      ? rawPackagedVersion
      : null;
  const installedVersion = sentinel?.version ?? null;
  let versionWarning: string | null = null;
  if (options.sourceDir && installedVersion !== null) {
    if (STRICT_VERSION.test(installedVersion) && packagedVersion !== null) {
      const comparison = compareVersion(packagedVersion, installedVersion);
      if (comparison > 0) {
        versionWarning = `installed v${installedVersion} ≠ packaged v${packagedVersion} (re-run to update)`;
      } else if (comparison < 0) {
        versionWarning = `installed v${installedVersion} is newer than packaged v${packagedVersion}; this source checkout is older, so update or replace it before reinstalling`;
      }
    } else {
      versionWarning =
        "installed and packaged versions could not be compared; verify the source checkout and installed metadata before reinstalling";
    }
  }
  const instructions = await readFile(paths.globalInstructionsPath, "utf8").catch(() => "");
  const names = sentinel?.managed_agents ?? [];
  let nativeAgentCount = 0;
  for (const name of names) {
    if (existsSync(join(paths.agentsDir, `${name}.toml`))) nativeAgentCount++;
  }
  return {
    installedVersion,
    packagedVersion,
    versionWarning,
    installedProfile: sentinel?.profile ?? null,
    darkroom: sentinel ? codexSentinelDarkroom(sentinel) : null,
    instructionBlockPresent:
      instructions.includes(INSTRUCTIONS_START) && instructions.includes(INSTRUCTIONS_END),
    pluginInstalled: await discoverPlugin(paths),
    nativeAgentCount,
    rulePresent: existsSync(join(paths.rulesDir, MANAGED_RULE_NAME)),
    sourcePresent: existsSync(paths.managedSource),
  };
}

export async function dryRunCodex(options: CodexDryRunOptions): Promise<string[]> {
  const paths = codexInstallPaths(options.homeDir);
  const effectiveDarkroom = options.profile === "light" ? false : (options.darkroom ?? true);
  const agents = await preflightCodexSource(resolve(options.sourceDir), effectiveDarkroom);
  await assertCodexBoundaries(paths);
  await assertInstructionsMergeable(paths);
  if (options.profile === "full") {
    const previous = await readSentinel(paths.sentinelPath);
    await assertManagedAgentBoundaries(paths, [
      ...(previous?.managed_agents ?? []),
      ...agents.map((agent) => agent.name),
    ]);
    await assertManagedHooksMergeable(paths);
    await assertNoNativeCollisions(
      paths,
      agents.map((agent) => agent.name),
      previous,
    );
  }
  const legacySkillWarning =
    options.profile === "full"
      ? formatLegacyCodexSkillOverlap(await scanLegacyCodexSkills(paths.homeDir))
      : null;
  const layerLabel = effectiveDarkroom ? "Core + Darkroom" : "Core";
  return [
    ...(legacySkillWarning ? [legacySkillWarning] : []),
    `layer: ${layerLabel}`,
    `backup existing Codex-managed files to ${paths.backupsDir}`,
    `copy managed source (${layerLabel}) to ${paths.managedSource}`,
    `merge the managed instruction block (${layerLabel}) into ${paths.globalInstructionsPath}`,
    ...(options.profile === "full"
      ? [
          `install native role agents in ${paths.agentsDir}`,
          `install ${join(paths.rulesDir, MANAGED_RULE_NAME)}`,
          "install darkroom@cc-settings through the Codex plugin CLI",
          `add managed [mcp_servers.{context7,tldr,browsee}] tables to ${paths.configPath} (skipping existing user entries and browsee when uninstalled)`,
          `merge cc-settings hooks into ${paths.hooksPath}`,
        ]
      : ["skip Codex plugin, native role agents, and command rules (light profile)"]),
    `write ${paths.sentinelPath}`,
  ];
}
