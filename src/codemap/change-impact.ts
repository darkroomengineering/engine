// Change impact: from the git working-tree diff to the blast radius,
// executed by the zero-dependency Rust + SIMD `engine-core` binary.

import { runNativeCodemap } from "./program.ts";
import type { ChangeImpactResult } from "./types.ts";

export async function getChangeImpact(projectDir: string): Promise<ChangeImpactResult | null> {
  return runNativeCodemap<ChangeImpactResult>("change_impact", ["--project", projectDir]);
}
