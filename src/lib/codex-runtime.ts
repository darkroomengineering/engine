import { existsSync, type Stats } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
  assertRuntimeSourceFile,
  type CodexInstallPaths,
  type CodexSentinel,
  codexSentinelDarkroom,
  contentHash,
  lstatOrNull,
  MANAGED_RULE_NAME,
  type NativeAgent,
  regularFileHash,
  runCommand,
} from "./codex-install-state.ts";
import { loadNativeAgents, managedBlockRange } from "./codex-native-agents.ts";
import {
  REQUIRED_SOURCE_ARTIFACTS,
  RUNTIME_SOURCE_FILES,
  runtimePathsForVersion,
  runtimeSourceFiles,
} from "./codex-runtime-manifests.ts";
import { isDarkroomCodexPath } from "./darkroom-layer.ts";
import { createConcurrencyLimiter, mapConcurrent } from "./platform.ts";

const IO_CONCURRENCY = 32;

async function runtimeSourceFileStat(
  sourceDir: string,
  label: string,
  dirCache?: Map<string, Promise<boolean>>,
): Promise<Stats | null> {
  let current = sourceDir;
  const segments = label.split("/");
  for (let index = 0; index < segments.length - 1; index++) {
    current = join(current, segments[index] as string);
    const dirPath = current;
    let check = dirCache?.get(dirPath);
    if (!check) {
      check = lstatOrNull(dirPath).then((metadata) => {
        if (!metadata) return false;
        if (metadata.isSymbolicLink()) {
          throw new Error(`Codex managed source contains a symlink: ${label}`);
        }
        if (!metadata.isDirectory()) {
          throw new Error(`Codex managed runtime artifact has the wrong type: ${label}`);
        }
        return true;
      });
      dirCache?.set(dirPath, check);
    }
    if (!(await check)) return null;
  }
  current = join(current, segments[segments.length - 1] as string);
  const metadata = await lstatOrNull(current);
  if (!metadata) return null;
  if (metadata.isSymbolicLink()) {
    throw new Error(`Codex managed source contains a symlink: ${label}`);
  }
  if (!metadata.isFile()) {
    throw new Error(`Codex managed runtime artifact has the wrong type: ${label}`);
  }
  return metadata;
}

async function runtimeSourceFileExists(
  sourceDir: string,
  label: string,
  dirCache?: Map<string, Promise<boolean>>,
): Promise<boolean> {
  return (await runtimeSourceFileStat(sourceDir, label, dirCache)) !== null;
}

export async function copyRuntimeManifest(
  sourceDir: string,
  destinationDir: string,
  artifacts: readonly string[] = RUNTIME_SOURCE_FILES,
): Promise<void> {
  await mkdir(destinationDir, { recursive: true });
  const dirCache = new Map<string, Promise<boolean>>();
  const createdDirs = new Map<string, Promise<void>>();
  const ensureDir = (dir: string): Promise<void> => {
    let pending = createdDirs.get(dir);
    if (!pending) {
      pending = mkdir(dir, { recursive: true }).then(() => {});
      createdDirs.set(dir, pending);
    }
    return pending;
  };
  await mapConcurrent(artifacts, IO_CONCURRENCY, async (artifact) => {
    if (!(await runtimeSourceFileExists(sourceDir, artifact, dirCache))) return;
    const destination = join(destinationDir, artifact);
    await ensureDir(dirname(destination));
    await cp(join(sourceDir, artifact), destination, { force: true });
  });
}

export async function copyRuntimeManifestWithHashes(
  sourceDir: string,
  destinationDir: string,
  artifacts: readonly string[] = RUNTIME_SOURCE_FILES,
): Promise<Record<string, string>> {
  await mkdir(destinationDir, { recursive: true });
  const dirCache = new Map<string, Promise<boolean>>();
  const createdDirs = new Map<string, Promise<void>>();
  const ensureDir = (dir: string): Promise<void> => {
    let pending = createdDirs.get(dir);
    if (!pending) {
      pending = mkdir(dir, { recursive: true }).then(() => {});
      createdDirs.set(dir, pending);
    }
    return pending;
  };
  const entries = await mapConcurrent(artifacts, IO_CONCURRENCY, async (artifact) => {
    const metadata = await runtimeSourceFileStat(sourceDir, artifact, dirCache);
    if (!metadata) return null;
    const sourcePath = join(sourceDir, artifact);
    const destination = join(destinationDir, artifact);
    const bytes = await readFile(sourcePath);
    const hash = contentHash(bytes);
    await ensureDir(dirname(destination));
    await writeFile(destination, bytes, { mode: metadata.mode & 0o777 });
    return [artifact, hash] as const;
  });
  const hashes: Record<string, string> = {};
  for (const entry of entries) {
    if (entry) hashes[entry[0]] = entry[1];
  }
  return hashes;
}

export async function runtimeManifestHashes(
  sourceDir: string,
  artifacts: readonly string[] = RUNTIME_SOURCE_FILES,
): Promise<Record<string, string>> {
  const dirCache = new Map<string, Promise<boolean>>();
  const entries = await mapConcurrent(artifacts, IO_CONCURRENCY, async (artifact) => {
    if (!(await runtimeSourceFileExists(sourceDir, artifact, dirCache))) return null;
    return [artifact, contentHash(await readFile(join(sourceDir, artifact)))] as const;
  });
  const hashes: Record<string, string> = {};
  for (const entry of entries) {
    if (entry) hashes[entry[0]] = entry[1];
  }
  return hashes;
}

async function assertManagedSourceContainsOnlyRuntime(
  sourceDir: string,
  artifacts: readonly string[],
): Promise<void> {
  const allowedFiles = new Set<string>(artifacts);
  const allowedDirectories = new Set<string>();
  for (const file of allowedFiles) {
    const segments = file.split("/");
    for (let index = 1; index < segments.length; index++) {
      allowedDirectories.add(segments.slice(0, index).join("/"));
    }
  }
  const limiter = createConcurrencyLimiter(IO_CONCURRENCY);
  const visit = async (directory: string, prefix = ""): Promise<void> => {
    const entries = await limiter.run(() => readdir(directory));
    const subdirs: Array<readonly [path: string, relativePath: string]> = [];
    await Promise.all(
      entries.map((entry) =>
        limiter.run(async () => {
          const relativePath = prefix ? `${prefix}/${entry}` : entry;
          const path = join(directory, entry);
          const metadata = await lstat(path);
          if (relativePath === "node_modules") {
            if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
              throw new Error(`Unsafe managed dependency directory: ${path}`);
            }
            return;
          }
          if (metadata.isSymbolicLink()) {
            throw new Error(`Unexpected symlink in managed Codex source: ${path}`);
          }
          if (metadata.isDirectory()) {
            if (!allowedDirectories.has(relativePath)) {
              throw new Error(`Unexpected directory in managed Codex source: ${path}`);
            }
            subdirs.push([path, relativePath]);
          } else if (!metadata.isFile() || !allowedFiles.has(relativePath)) {
            throw new Error(`Unexpected file in managed Codex source: ${path}`);
          }
        }),
      ),
    );
    await Promise.all(subdirs.map(([path, relativePath]) => visit(path, relativePath)));
  };
  await visit(sourceDir);
}

async function verifyAndHashManagedSource(
  sourceDir: string,
  artifacts: readonly string[],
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
  const limiter = createConcurrencyLimiter(IO_CONCURRENCY);
  const visit = async (directory: string, prefix = ""): Promise<void> => {
    const entries = await limiter.run(() => readdir(directory));
    const subdirs: Array<readonly [path: string, relativePath: string]> = [];
    await Promise.all(
      entries.map((entry) =>
        limiter.run(async () => {
          const relativePath = prefix ? `${prefix}/${entry}` : entry;
          const path = join(directory, entry);
          const metadata = await lstat(path);
          if (relativePath === "node_modules") {
            if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
              throw new Error(`Unsafe managed dependency directory: ${path}`);
            }
            return;
          }
          if (metadata.isSymbolicLink()) {
            throw new Error(`Unexpected symlink in managed Codex source: ${path}`);
          }
          if (metadata.isDirectory()) {
            if (!allowedDirectories.has(relativePath)) {
              throw new Error(`Unexpected directory in managed Codex source: ${path}`);
            }
            subdirs.push([path, relativePath]);
          } else if (!metadata.isFile() || !allowedFiles.has(relativePath)) {
            throw new Error(`Unexpected file in managed Codex source: ${path}`);
          } else {
            foundHashes.set(relativePath, contentHash(await readFile(path)));
          }
        }),
      ),
    );
    await Promise.all(subdirs.map(([path, relativePath]) => visit(path, relativePath)));
  };
  await visit(sourceDir);
  const hashes: Record<string, string> = {};
  for (const artifact of artifacts) {
    const hash = foundHashes.get(artifact);
    if (hash !== undefined) hashes[artifact] = hash;
  }
  return hashes;
}

export async function assertPreviousManagedContentUnmodified(
  paths: CodexInstallPaths,
  previous: CodexSentinel,
  checkNativeFiles: boolean,
): Promise<void> {
  const conflicts: string[] = [];
  const checkNative = async (): Promise<string[]> => {
    if (!checkNativeFiles) return [];
    const nativeConflicts: string[] = [];
    const agentConflicts = await mapConcurrent(
      previous.managed_agents,
      IO_CONCURRENCY,
      async (name) => {
        const path = join(paths.agentsDir, `${name}.toml`);
        return (await regularFileHash(path)) !== previous.managed_agent_hashes?.[name]
          ? path
          : null;
      },
    );
    for (const conflict of agentConflicts) {
      if (conflict) nativeConflicts.push(conflict);
    }
    const rulePath = join(paths.rulesDir, MANAGED_RULE_NAME);
    if (
      previous.profile === "full" &&
      (await regularFileHash(rulePath)) !== previous.managed_rule_hash
    ) {
      nativeConflicts.push(rulePath);
    }
    return nativeConflicts;
  };

  const checkSource = async (): Promise<string[]> => {
    const installedSource = await lstatOrNull(paths.managedSource);
    if (!installedSource) return [paths.managedSource];
    const runtimePaths = runtimePathsForVersion(
      previous.runtime_manifest_version,
      paths.sentinelPath,
      codexSentinelDarkroom(previous),
    );
    const live = await verifyAndHashManagedSource(paths.managedSource, runtimePaths);
    const sourceConflicts: string[] = [];
    for (const relativePath of runtimePaths) {
      if (previous.managed_source_hashes?.[relativePath] !== live[relativePath]) {
        sourceConflicts.push(join(paths.managedSource, relativePath));
      }
    }
    return sourceConflicts;
  };

  const checkInstructions = async (): Promise<string[]> => {
    const instructions = await readFile(paths.globalInstructionsPath, "utf8").catch(() => null);
    if (instructions === null) return [paths.globalInstructionsPath];
    const range = managedBlockRange(instructions);
    if (!range) return [paths.globalInstructionsPath];
    const hash = contentHash(instructions.slice(range.start, range.end));
    if (!previous.managed_instructions_hash || hash !== previous.managed_instructions_hash) {
      return [paths.globalInstructionsPath];
    }
    return [];
  };

  const [nativeConflicts, sourceConflicts, instructionConflicts] = await Promise.all([
    checkNative(),
    checkSource(),
    checkInstructions(),
  ]);
  conflicts.push(...nativeConflicts, ...sourceConflicts, ...instructionConflicts);
  if (conflicts.length > 0) {
    throw new Error(
      `Codex install would overwrite modified managed content: ${[...new Set(conflicts)].join(", ")}`,
    );
  }
}

export async function preflightCodexSource(
  sourceDir: string,
  darkroom = true,
): Promise<NativeAgent[]> {
  const sourceMetadata = await lstat(sourceDir);
  if (sourceMetadata.isSymbolicLink() || !sourceMetadata.isDirectory()) {
    throw new Error(`Codex install source is not a safe directory: ${sourceDir}`);
  }
  const required = darkroom
    ? REQUIRED_SOURCE_ARTIFACTS
    : REQUIRED_SOURCE_ARTIFACTS.filter((artifact) => !isDarkroomCodexPath(artifact));
  const missing = required.filter((artifact) => !existsSync(join(sourceDir, artifact)));
  if (missing.length > 0) {
    throw new Error(`Codex install source is incomplete: ${missing.join(", ")}`);
  }
  const runtimeArtifacts = runtimeSourceFiles(darkroom);
  const hasDarkroomInstructions =
    darkroom && (await lstatOrNull(join(sourceDir, "darkroom", "AGENTS.md"))) !== null;
  const dirCache = new Map<string, Promise<void>>();
  const allArtifacts = [
    "standards/AGENTS.md",
    "codex/AGENTS.append.md",
    ...(hasDarkroomInstructions ? ["darkroom/AGENTS.md"] : []),
    `codex/rules/${MANAGED_RULE_NAME}`,
    ".claude-plugin/marketplace.json",
    "plugin.json",
    ...(darkroom ? [".mcp.json", "mcp.json"] : []),
    "codex/hooks.json",
    ...runtimeArtifacts,
  ];
  await mapConcurrent(allArtifacts, IO_CONCURRENCY, (artifact) =>
    assertRuntimeSourceFile(sourceDir, artifact, dirCache),
  );
  await assertRuntimeImportClosure(sourceDir, runtimeArtifacts);
  return await loadNativeAgents(sourceDir, darkroom);
}

/** Relative `.ts` imports (static and dynamic) of the listed TypeScript artifacts that the list itself omits, sorted. */
export async function missingLocalImports(
  sourceDir: string,
  artifacts: readonly string[],
): Promise<string[]> {
  const selected = new Set<string>(artifacts);
  const missing = new Set<string>();
  const tsArtifacts = artifacts.filter((artifact) => artifact.endsWith(".ts"));
  await mapConcurrent(tsArtifacts, IO_CONCURRENCY, async (artifact) => {
    const content = await readFile(join(sourceDir, artifact), "utf8");
    const importPattern = /(?:from\s*|import\s*\()\s*["'](\.[^"']+)["']/g;
    for (const match of content.matchAll(importPattern)) {
      const specifier = match[1] as string;
      const imported = relative(sourceDir, resolve(dirname(join(sourceDir, artifact)), specifier))
        .split(sep)
        .join("/");
      if (imported.endsWith(".ts") && !selected.has(imported)) missing.add(imported);
    }
  });
  return [...missing].sort();
}

async function assertRuntimeImportClosure(
  sourceDir: string,
  artifacts: readonly string[] = RUNTIME_SOURCE_FILES,
): Promise<void> {
  const missing = await missingLocalImports(sourceDir, artifacts);
  if (missing.length > 0) {
    throw new Error(`Codex runtime manifest omits transitive local imports: ${missing.join(", ")}`);
  }
}

export async function prepareManagedSourceWithHashes(
  sourceDir: string,
  paths: CodexInstallPaths,
  artifacts: readonly string[] = RUNTIME_SOURCE_FILES,
): Promise<{ staging: string; hashes: Record<string, string> }> {
  const staging = `${paths.managedSource}.tmp-${process.pid}-${Date.now()}`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(dirname(staging), { recursive: true });
  try {
    const hashes = await copyRuntimeManifestWithHashes(sourceDir, staging, artifacts);
    const installedDeps = await ensureRuntimeDependenciesInternal(staging, paths.codexHome);
    if (installedDeps) {
      await assertManagedSourceContainsOnlyRuntime(staging, artifacts);
    }
    return { staging, hashes };
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function prepareManagedSource(
  sourceDir: string,
  paths: CodexInstallPaths,
  artifacts: readonly string[] = RUNTIME_SOURCE_FILES,
): Promise<string> {
  const { staging } = await prepareManagedSourceWithHashes(sourceDir, paths, artifacts);
  return staging;
}

export async function installPreparedManagedSource(
  paths: CodexInstallPaths,
  staging: string | null,
): Promise<void> {
  if (staging === null) {
    await rm(paths.managedSource, { recursive: true, force: true });
    return;
  }
  const previous = `${paths.managedSource}.previous-${process.pid}-${Date.now()}`;
  const live = await lstat(paths.managedSource).catch(() => null);
  if (live && (!live.isDirectory() || live.isSymbolicLink())) {
    throw new Error(`Unsafe managed Codex source boundary: ${paths.managedSource}`);
  }
  await rm(previous, { recursive: true, force: true });
  if (live) await rename(paths.managedSource, previous);
  try {
    await rename(staging, paths.managedSource);
  } catch (cause) {
    if (live) await rename(previous, paths.managedSource);
    throw cause;
  }
  await rm(previous, { recursive: true, force: true });
}

async function ensureRuntimeDependenciesInternal(
  sourcePath: string,
  codexHome?: string,
): Promise<boolean> {
  if (process.env.CC_SKIP_DEPS === "1") return false;
  try {
    const pkg = JSON.parse(await readFile(join(sourcePath, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    if (Object.keys(pkg.dependencies ?? {}).length === 0) return false;
  } catch {
    // Fall through to bun install when package.json cannot be read.
  }
  const result = await runCommand(
    ["bun", "install", "--production", "--frozen-lockfile", "--ignore-scripts"],
    codexHome,
    sourcePath,
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `Runtime dependency install failed in ${sourcePath}: ${(result.stderr || result.stdout).trim()}`,
    );
  }
  const nodeModules = await lstat(join(sourcePath, "node_modules")).catch(() => null);
  if (!nodeModules?.isDirectory() || nodeModules.isSymbolicLink()) {
    throw new Error(`Runtime dependency install produced an unsafe node_modules in ${sourcePath}`);
  }
  return true;
}

export async function ensureRuntimeDependencies(
  sourcePath: string,
  codexHome?: string,
): Promise<void> {
  await ensureRuntimeDependenciesInternal(sourcePath, codexHome);
}
