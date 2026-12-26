#!/usr/bin/env bun
// CLI for the profile frontmatter linter. Exits non-zero on any error;
// warnings pass.
//
// Usage:
//   bun run lint:profiles                                  # lints profiles/ at repo root
//   bun src/scripts/lint-profiles.ts <dir>                 # lints a custom dir
//   bun src/scripts/lint-profiles.ts --diagnostics-format=json [--fix] [<dir>]

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  applySafeFixits,
  type Diagnostic,
  diagnosticFilePath,
  emitDiagnosticsJson,
  frontmatterFindingToDiagnostic,
  parseDiagnosticFlags,
} from "../lib/diagnostics.ts";
import {
  formatProfileFindings,
  hasProfileErrors,
  lintProfilesDir,
  type ProfileLintResult,
} from "../lib/lint-profiles.ts";

async function toDiagnostics(
  profilesDir: string,
  result: ProfileLintResult,
): Promise<Diagnostic[]> {
  const fileCache = new Map<string, string | null>();
  const readCached = async (absPath: string): Promise<string | null> => {
    if (fileCache.has(absPath)) return fileCache.get(absPath) ?? null;
    const content = await readFile(absPath, "utf8").catch(() => null);
    fileCache.set(absPath, content);
    return content;
  };

  const diagnostics: Diagnostic[] = [];
  for (const f of result.findings) {
    const absPath = join(profilesDir, `${f.profile}.md`);
    diagnostics.push(
      frontmatterFindingToDiagnostic({
        file: diagnosticFilePath(absPath),
        text: await readCached(absPath),
        severity: f.severity,
        rule: f.rule,
        message: f.message,
        expectedName: f.profile,
      }),
    );
  }
  return diagnostics;
}

async function main(): Promise<number> {
  const flags = parseDiagnosticFlags(process.argv.slice(2));
  if (flags.error) {
    console.error(flags.error);
    return 2;
  }

  const arg = flags.positional[0];
  const profilesDir = arg ? resolve(arg) : join(import.meta.dir, "..", "..", "profiles");
  const result = await lintProfilesDir(profilesDir);

  if (flags.format === "text" && !flags.fix) {
    console.log(formatProfileFindings(result));
    return hasProfileErrors(result) ? 1 : 0;
  }

  const diagnostics = await toDiagnostics(profilesDir, result);
  if (flags.fix) {
    const summary = await applySafeFixits(diagnostics);
    const finalResult = summary.applied > 0 ? await lintProfilesDir(profilesDir) : result;
    if (flags.format === "json") {
      emitDiagnosticsJson(diagnostics, summary);
    } else {
      console.log(summary.text);
      console.log(formatProfileFindings(finalResult));
    }
    return hasProfileErrors(finalResult) ? 1 : 0;
  }

  emitDiagnosticsJson(diagnostics);
  return hasProfileErrors(result) ? 1 : 0;
}

process.exit(await main());
