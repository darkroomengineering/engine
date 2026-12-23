import { existsSync } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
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

async function runtimeSourceFileExists(
  sourceDir: string,
  label: string,
  dirCache?: Map<string, Promise<boolean>>,
): Promise<boolean> {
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
    if (!(await check)) return false;
  }
  current = join(current, segments[segments.length - 1] as string);
  const metadata = await lstatOrNull(current);
  if (!metadata) return false;
  if (metadata.isSymbolicLink()) {
    throw new Error(`Codex managed source contains a symlink: ${label}`);
  }
  if (!metadata.isFile()) {
    throw new Error(`Codex managed runtime artifact has the wrong type: ${label}`);
  }
  return true;
}

export async function copyRuntimeManifest(
  sourceDir: string,
  destinationDir: string,
  artifacts: readonly string[] = RUNTIME_SOURCE_FILES,
): Promise<void> {
  await mkdir(destinationDir, { recursive: true });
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
    if (!(await runtimeSourceFileExists(sourceDir, artifact))) return;
    const destination = join(destinationDir, artifact);
    await ensureDir(dirname(destination));
    await cp(join(sourceDir, artifact), destination, { force: true });
  });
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

export async function assertPreviousManagedContentUnmodified(
  paths: CodexInstallPaths,
  previous: CodexSentinel,
  checkNativeFiles: boolean,
): Promise<void> {
  const conflicts: string[] = [];
  if (checkNativeFiles) {
    for (const name of previous.managed_agents) {
      const path = join(paths.agentsDir, `${name}.toml`);
      if ((await regularFileHash(path)) !== previous.managed_agent_hashes?.[name]) {
        conflicts.push(path);
      }
    }
    const rulePath = join(paths.rulesDir, MANAGED_RULE_NAME);
    if (
      previous.profile === "full" &&
      (await regularFileHash(rulePath)) !== previous.managed_rule_hash
    ) {
      conflicts.push(rulePath);
    }
  }

  const installedSource = await lstatOrNull(paths.managedSource);
  if (!installedSource) {
    conflicts.push(paths.managedSource);
  } else {
    const runtimePaths = runtimePathsForVersion(
      previous.runtime_manifest_version,
      paths.sentinelPath,
      codexSentinelDarkroom(previous),
    );
    await assertManagedSourceContainsOnlyRuntime(paths.managedSource, runtimePaths);
    const live = await runtimeManifestHashes(paths.managedSource, runtimePaths);
    for (const relativePath of runtimePaths) {
      if (previous.managed_source_hashes?.[relativePath] !== live[relativePath]) {
        conflicts.push(join(paths.managedSource, relativePath));
      }
    }
  }

  const instructions = await readFile(paths.globalInstructionsPath, "utf8").catch(() => null);
  if (instructions === null) {
    conflicts.push(paths.globalInstructionsPath);
  } else {
    const range = managedBlockRange(instructions);
    if (!range) {
      conflicts.push(paths.globalInstructionsPath);
    } else {
      const hash = contentHash(instructions.slice(range.start, range.end));
      if (!previous.managed_instructions_hash || hash !== previous.managed_instructions_hash) {
        conflicts.push(paths.globalInstructionsPath);
      }
    }
  }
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
  return await loadNativeAgents(sourceDir);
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

export async function prepareManagedSource(
  sourceDir: string,
  paths: CodexInstallPaths,
  artifacts: readonly string[] = RUNTIME_SOURCE_FILES,
): Promise<string> {
  const staging = `${paths.managedSource}.tmp-${process.pid}-${Date.now()}`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(dirname(staging), { recursive: true });
  try {
    await copyRuntimeManifest(sourceDir, staging, artifacts);
    await ensureRuntimeDependencies(staging, paths.codexHome);
    await assertManagedSourceContainsOnlyRuntime(staging, artifacts);
    return staging;
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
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

export async function ensureRuntimeDependencies(
  sourcePath: string,
  codexHome?: string,
): Promise<void> {
  if (process.env.CC_SKIP_DEPS === "1") return;
  try {
    const pkg = JSON.parse(await readFile(join(sourcePath, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    if (Object.keys(pkg.dependencies ?? {}).length === 0) return;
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
}
