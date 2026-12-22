// Native Rust + SIMD codemap bridge (`engine-core`) with zero third-party
// dependencies. Resolves the compiled `engine-core` binary first; returns null
// only if neither the binary nor any project TS/JS files exist.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const BIN_NAME = process.platform === "win32" ? "engine-core.exe" : "engine-core";

let cachedBin: string | null | undefined;

/** Locate the compiled Rust + SIMD `engine-core` executable, if present. */
export function resolveEngineCoreBin(): string | null {
  if (cachedBin !== undefined) return cachedBin;
  const envBin = process.env.CC_ENGINE_CORE_BIN;
  if (envBin && existsSync(envBin)) {
    cachedBin = envBin;
    return cachedBin;
  }

  const repoRoot = resolve(import.meta.dir, "..", "..");
  const candidates = [
    join(repoRoot, "target", "release", BIN_NAME),
    join(repoRoot, "bin", BIN_NAME),
    join(dirname(repoRoot), "bin", BIN_NAME),
    join(process.env.CC_SETTINGS_HOME ?? join(homedir(), ".claude"), "bin", BIN_NAME),
  ];

  for (const cand of candidates) {
    if (existsSync(cand)) {
      cachedBin = cand;
      return cachedBin;
    }
  }

  const onPath = Bun.which(BIN_NAME);
  cachedBin = onPath ?? null;
  return cachedBin;
}

/** Reset cached binary lookup (useful in tests). */
export function resetEngineCoreBinCache(): void {
  cachedBin = undefined;
}

/** Invoke `engine-core codemap <verb> ...args` and decode its JSON stdout. */
export async function runNativeCodemap<T>(verb: string, args: string[]): Promise<T | null> {
  const bin = resolveEngineCoreBin();
  if (!bin) return null;
  const proc = Bun.spawn([bin, "codemap", verb, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (exitCode !== 0) return null;
  const trimmed = stdout.trim();
  if (!trimmed || trimmed === "null") return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return null;
  }
}
