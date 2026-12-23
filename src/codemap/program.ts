// Native Rust + SIMD codemap bridge (`engine-core`) with zero third-party
// dependencies and automatic in-process zero-dep fallback when `engine-core`
// has not been built or downloaded yet.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { installedEngineCorePath, isVerifiedEngineCoreInstalled } from "../lib/engine-core-bin.ts";
import { runFallbackCodemap } from "./fallback.ts";

const BIN_NAME = process.platform === "win32" ? "engine-core.exe" : "engine-core";

let cachedBin: string | null | undefined;

/** Locate a trusted compiled Rust + SIMD `engine-core` executable, if present. */
export function resolveEngineCoreBin(): string | null {
  if (cachedBin !== undefined) return cachedBin;
  const envBin = process.env.CC_ENGINE_CORE_BIN;
  if (envBin !== undefined) {
    // Explicit override (including empty / nonexistent path in tests to exercise fallback).
    cachedBin = envBin && existsSync(envBin) ? envBin : null;
    return cachedBin;
  }

  // 1. Installed binary in ~/.claude/bin/ verified against its .sha256 sidecar.
  if (isVerifiedEngineCoreInstalled()) {
    cachedBin = installedEngineCorePath();
    return cachedBin;
  }

  // 2. Repo-local release build when running directly from an Engine checkout.
  const repoRoot = resolve(import.meta.dir, "..", "..");
  const localBuild = join(repoRoot, "target", "release", BIN_NAME);
  if (existsSync(localBuild)) {
    cachedBin = localBuild;
    return cachedBin;
  }

  cachedBin = null;
  return cachedBin;
}

/** Reset cached binary lookup (useful in tests). */
export function resetEngineCoreBinCache(): void {
  cachedBin = undefined;
}

/** Invoke `engine-core codemap <verb> ...args`, falling back to zero-dep JS when absent. */
export async function runNativeCodemap<T>(verb: string, args: string[]): Promise<T | null> {
  const bin = resolveEngineCoreBin();
  if (!bin) {
    return runFallbackCodemap<T>(verb, args);
  }
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([bin, "codemap", verb, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch {
    return runFallbackCodemap<T>(verb, args);
  }
  const [stdout, _stderr, exitCode] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) return runFallbackCodemap<T>(verb, args);
  const trimmed = stdout.trim();
  if (!trimmed || trimmed === "null") return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    return runFallbackCodemap<T>(verb, args);
  }
}
