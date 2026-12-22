// Call graph + symbol context + impact, executed by the zero-dependency
// Rust + SIMD `engine-core` binary.

import { runNativeCodemap } from "./program.ts";
import type { CallsResult, ContextResult, ImpactResult } from "./types.ts";

export async function getCalls(projectDir: string): Promise<CallsResult | null> {
  return runNativeCodemap<CallsResult>("calls", ["--project", projectDir]);
}

export async function getContext(projectDir: string, name: string): Promise<ContextResult | null> {
  return runNativeCodemap<ContextResult>("context", ["--project", projectDir, "--entry", name]);
}

export async function getImpact(projectDir: string, name: string): Promise<ImpactResult | null> {
  return runNativeCodemap<ImpactResult>("impact", ["--project", projectDir, "--function", name]);
}
