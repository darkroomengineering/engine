#!/usr/bin/env bun
// CLI for the RESEARCH.md shape validator. Exits non-zero on any error; warnings
// pass. RESEARCH.md is the /harvest → /autoresearch seam (see src/lib/lint-research.ts).
//
// Usage:
//   bun run lint:research                                 # walk skills/ for every RESEARCH.md
//   bun src/scripts/lint-research.ts <dir>                # walk a custom skills dir
//   bun src/scripts/lint-research.ts <path>/RESEARCH.md   # lint one seed file
//   bun src/scripts/lint-research.ts --diagnostics-format=json [--fix] [<path>]

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  applySafeFixits,
  type Diagnostic,
  diagnosticFilePath,
  emitDiagnosticsJson,
  makeDiagnostic,
  parseDiagnosticFlags,
} from "../lib/diagnostics.ts";
import {
  formatFindings,
  hasErrors,
  lintResearchDir,
  lintResearchFiles,
  type ResearchResult,
} from "../lib/lint-research.ts";

function findSectionLine(lines: readonly string[], headingLower: string): number {
  for (let i = 0; i < lines.length; i++) {
    const m = /^##\s+(.+?)\s*$/.exec(lines[i] ?? "");
    if (m?.[1]?.toLowerCase() === headingLower) return i + 1;
  }
  return 1;
}

function findSettingLine(lines: readonly string[], key: string): number {
  let inSettings = false;
  const keyRe = new RegExp(`^\\s*-\\s*${key}\\s*:`, "i");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2?.[1]) {
      inSettings = h2[1].toLowerCase() === "settings";
      continue;
    }
    if (inSettings && keyRe.test(line)) return i + 1;
  }
  return findSectionLine(lines, "settings");
}

async function toDiagnostics(result: ResearchResult): Promise<Diagnostic[]> {
  const lineCache = new Map<string, string[] | null>();
  const readLines = async (absPath: string): Promise<string[] | null> => {
    if (lineCache.has(absPath)) return lineCache.get(absPath) ?? null;
    const text = await readFile(absPath, "utf8").catch(() => null);
    const lines = text === null ? null : text.split(/\r?\n/);
    lineCache.set(absPath, lines);
    return lines;
  };

  const diagnostics: Diagnostic[] = [];
  for (const f of result.findings) {
    const absPath = resolve(f.file);
    const lines = f.rule === "not-found" ? null : await readLines(absPath);
    let line = lines === null ? 0 : 1;
    const col = lines === null ? 0 : 1;

    if (lines !== null) {
      if (f.rule === "too-few-test-inputs") line = findSectionLine(lines, "test inputs");
      else if (f.rule === "empty-held-out") line = findSectionLine(lines, "held-out inputs");
      else if (f.rule === "too-few-checklist" || f.rule === "too-many-checklist") {
        line = findSectionLine(lines, "checklist");
      } else if (f.rule === "non-numeric-setting") {
        const keyMatch = /setting `([a-z_]+)`/i.exec(f.message);
        line = keyMatch?.[1]
          ? findSettingLine(lines, keyMatch[1])
          : findSectionLine(lines, "settings");
      }
    }

    diagnostics.push(
      makeDiagnostic({
        severity: f.severity,
        file: diagnosticFilePath(absPath),
        line,
        col,
        message: f.message,
        flag: f.rule,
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
  const runLint = () =>
    arg?.endsWith("RESEARCH.md")
      ? lintResearchFiles([resolve(arg)])
      : lintResearchDir(arg ? resolve(arg) : join(import.meta.dir, "..", "..", "skills"));

  const result = await runLint();

  if (flags.format === "text" && !flags.fix) {
    console.log(formatFindings(result));
    return hasErrors(result) ? 1 : 0;
  }

  const diagnostics = await toDiagnostics(result);
  if (flags.fix) {
    const summary = await applySafeFixits(diagnostics);
    const finalResult = summary.applied > 0 ? await runLint() : result;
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
