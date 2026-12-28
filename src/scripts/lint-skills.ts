#!/usr/bin/env bun
// CLI for the skills linter. Exits non-zero on any error; warnings pass.
//
// Usage:
//   bun run lint:skills                                  # lints skills/ at repo root
//   bun src/scripts/lint-skills.ts <dir>                 # lints a custom dir
//   bun src/scripts/lint-skills.ts [--check-portability] [--diagnostics-format=json] [--fix] [<dir>]

import { existsSync } from "node:fs";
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
import { formatFindings, hasErrors, type LintResult, lintSkillsDir } from "../lib/lint-skills.ts";

async function toDiagnostics(skillsDir: string, result: LintResult): Promise<Diagnostic[]> {
  const fileCache = new Map<string, string | null>();
  const readCached = async (absPath: string): Promise<string | null> => {
    if (fileCache.has(absPath)) return fileCache.get(absPath) ?? null;
    const content = await readFile(absPath, "utf8").catch(() => null);
    fileCache.set(absPath, content);
    return content;
  };

  const diagnostics: Diagnostic[] = [];
  for (const f of result.findings) {
    if (f.skill === "(repo)" || f.rule === "managed-skills-stale") {
      diagnostics.push(
        frontmatterFindingToDiagnostic({
          file: null,
          text: null,
          severity: f.severity,
          rule: f.rule,
          message: f.message,
        }),
      );
      continue;
    }
    const skillMd = join(skillsDir, f.skill, "SKILL.md");
    const targetPath =
      f.rule === "no-readme-inside"
        ? join(skillsDir, f.skill, "README.md")
        : existsSync(skillMd)
          ? skillMd
          : join(skillsDir, f.skill);
    const text = targetPath === skillMd ? await readCached(skillMd) : null;
    diagnostics.push(
      frontmatterFindingToDiagnostic({
        file: diagnosticFilePath(targetPath),
        text,
        severity: f.severity,
        rule: f.rule,
        message: f.message,
        expectedName: f.skill,
      }),
    );
  }
  return diagnostics;
}

async function main(): Promise<number> {
  const flags = parseDiagnosticFlags(process.argv.slice(2), {
    extraFlags: ["--check-portability"],
  });
  if (flags.error) {
    console.error(flags.error);
    return 2;
  }

  const arg = flags.positional[0];
  const skillsDir = arg ? resolve(arg) : join(import.meta.dir, "..", "..", "skills");
  // Enable the ACTIVE_SKILLS↔disk invariant only for the canonical repo run
  // (no custom dir arg); a custom dir isn't necessarily the managed skills/.
  const opts = {
    checkManaged: !arg,
    checkPortability: flags.extra.has("--check-portability"),
  };
  const result = await lintSkillsDir(skillsDir, opts);

  if (flags.format === "text" && !flags.fix) {
    console.log(formatFindings(result));
    return hasErrors(result) ? 1 : 0;
  }

  const diagnostics = await toDiagnostics(skillsDir, result);
  if (flags.fix) {
    const summary = await applySafeFixits(diagnostics);
    const finalResult = summary.applied > 0 ? await lintSkillsDir(skillsDir, opts) : result;
    if (flags.format === "json") {
      emitDiagnosticsJson(diagnostics, summary);
    } else {
      console.log(summary.text);
      console.log(formatFindings(finalResult));
    }
    return hasErrors(finalResult) ? 1 : 0;
  }

  emitDiagnosticsJson(diagnostics);
  return hasErrors(result) ? 1 : 0;
}

process.exit(await main());
