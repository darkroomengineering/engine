// Structure extraction: per-file symbol inventory plus tree/arch overviews,
// executed by the zero-dependency Rust + SIMD `engine-core` binary.

import { runNativeCodemap } from "./program.ts";
import type { ArchResult, FileStructure, StructureResult, TreeResult } from "./types.ts";

export async function getStructure(projectDir: string, max = 200): Promise<StructureResult | null> {
  return runNativeCodemap<StructureResult>("structure", [
    "--project",
    projectDir,
    "--max_results",
    String(max),
  ]);
}

export async function resolveFile(projectDir: string, file: string): Promise<FileStructure | null> {
  return runNativeCodemap<FileStructure>("extract", ["--project", projectDir, "--file", file]);
}

export async function getTree(
  projectDir: string,
  extensions?: string[],
): Promise<TreeResult | null> {
  const res = await runNativeCodemap<TreeResult>("tree", ["--project", projectDir]);
  if (!res) return null;
  if (extensions && extensions.length > 0) {
    return {
      project: res.project,
      files: res.files.filter((f) => extensions.some((e) => f.endsWith(e))),
    };
  }
  return res;
}

export async function getArch(projectDir: string): Promise<ArchResult | null> {
  return runNativeCodemap<ArchResult>("arch", ["--project", projectDir]);
}
