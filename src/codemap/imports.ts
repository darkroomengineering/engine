// Import graph: forward (a file's imports) and inverse (who imports a target),
// executed by the zero-dependency Rust + SIMD `engine-core` binary.

import { runNativeCodemap } from "./program.ts";
import type { ImportersResult, ImportsResult } from "./types.ts";

export async function getImports(projectDir: string, file: string): Promise<ImportsResult | null> {
  return runNativeCodemap<ImportsResult>("imports", ["--project", projectDir, "--file", file]);
}

export async function getImporters(
  projectDir: string,
  target: string,
): Promise<ImportersResult | null> {
  return runNativeCodemap<ImportersResult>("importers", [
    "--project",
    projectDir,
    "--module",
    target,
  ]);
}
