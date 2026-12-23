// Public surface of the native Rust + SIMD codemap engine. The cli and
// mcp-server import only from here.

import { runNativeCodemap } from "./program.ts";
import type { StatusResult } from "./types.ts";

export { getCalls, getContext, getImpact } from "./callgraph.ts";
export { getChangeImpact } from "./change-impact.ts";
export { getImporters, getImports } from "./imports.ts";
export { getArch, getStructure, getTree, resolveFile } from "./structure.ts";
export type * from "./types.ts";

/** Engine health — whether `engine-core` resolved and found TS/JS project files. */
export async function getStatus(projectDir: string): Promise<StatusResult> {
  const res = await runNativeCodemap<StatusResult>("status", ["--project", projectDir]);
  return (
    res ?? {
      engine: "native-ts",
      available: false,
      project: projectDir,
      files: 0,
      languages: "ts-js",
    }
  );
}
