#!/usr/bin/env bun
// CLI for the knowledge-note linter. Exits non-zero on any error; warnings pass.
//
// Usage:
//   bun run lint:knowledge                   # needs KNOWLEDGE_REPO_PATH set
//   bun run lint:knowledge <dir>             # lints a specific directory
//   KNOWLEDGE_REPO_PATH=/path bun run lint:knowledge
//   bun src/scripts/lint-knowledge.ts --diagnostics-format=json [--fix] <dir>

import { readFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import {
  applySafeFixits,
  type Diagnostic,
  diagnosticFilePath,
  emitDiagnosticsJson,
  frontmatterFindingToDiagnostic,
  parseDiagnosticFlags,
} from "../lib/diagnostics.ts";
import {
  formatKnowledgeFindings,
  hasKnowledgeErrors,
  type KnowledgeLintResult,
  lintKnowledgeDir,
} from "../lib/lint-knowledge.ts";

async function toDiagnostics(
  knowledgeDir: string,
  result: KnowledgeLintResult,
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
    const absPath = join(knowledgeDir, f.note);
    diagnostics.push(
      frontmatterFindingToDiagnostic({
        file: diagnosticFilePath(absPath),
        text: await readCached(absPath),
        severity: f.severity,
        rule: f.rule,
        message: f.message,
        expectedName: basename(f.note, extname(f.note)),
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
  const envPath = process.env.KNOWLEDGE_REPO_PATH;

  if (!arg && !envPath) {
    if (flags.format === "json") {
      console.error("No knowledge directory specified. Set KNOWLEDGE_REPO_PATH or pass a dir.");
    } else {
      console.log("No knowledge directory specified.");
      console.log("Set KNOWLEDGE_REPO_PATH or pass a dir:");
      console.log("  bun run lint:knowledge <dir>");
      console.log("  KNOWLEDGE_REPO_PATH=/path/to/repo bun run lint:knowledge");
    }
    return 0;
  }

  const knowledgeDir = arg ? resolve(arg) : resolve(envPath as string);
  const result = await lintKnowledgeDir(knowledgeDir);

  if (flags.format === "text" && !flags.fix) {
    console.log(formatKnowledgeFindings(result));
    return hasKnowledgeErrors(result) ? 1 : 0;
  }

  const diagnostics = await toDiagnostics(knowledgeDir, result);
  if (flags.fix) {
    const summary = await applySafeFixits(diagnostics);
    const finalResult = summary.applied > 0 ? await lintKnowledgeDir(knowledgeDir) : result;
    if (flags.format === "json") {
      emitDiagnosticsJson(diagnostics, summary);
    } else {
      console.log(summary.text);
      console.log(formatKnowledgeFindings(finalResult));
    }
    return hasKnowledgeErrors(finalResult) ? 1 : 0;
  }

  emitDiagnosticsJson(diagnostics);
  return hasKnowledgeErrors(result) ? 1 : 0;
}

process.exit(await main());
