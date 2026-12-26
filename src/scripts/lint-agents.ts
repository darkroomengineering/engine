#!/usr/bin/env bun
// CLI for the agent frontmatter linter. Exits non-zero on any error;
// warnings pass.
//
// Usage:
//   bun run lint:agents                                  # lints agents/ at repo root
//   bun src/scripts/lint-agents.ts <dir>                 # lints a custom dir
//   bun src/scripts/lint-agents.ts --diagnostics-format=json [--fix] [<dir>]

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
  type AgentLintResult,
  formatAgentFindings,
  hasAgentErrors,
  lintAgentsDir,
} from "../lib/lint-agents.ts";

async function toDiagnostics(agentsDir: string, result: AgentLintResult): Promise<Diagnostic[]> {
  const fileCache = new Map<string, string | null>();
  const readCached = async (absPath: string): Promise<string | null> => {
    if (fileCache.has(absPath)) return fileCache.get(absPath) ?? null;
    const content = await readFile(absPath, "utf8").catch(() => null);
    fileCache.set(absPath, content);
    return content;
  };

  const diagnostics: Diagnostic[] = [];
  for (const f of result.findings) {
    if (f.agent === "(repo)") {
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
    const absPath = join(agentsDir, `${f.agent}.md`);
    diagnostics.push(
      frontmatterFindingToDiagnostic({
        file: diagnosticFilePath(absPath),
        text: await readCached(absPath),
        severity: f.severity,
        rule: f.rule,
        message: f.message,
        expectedName: f.agent,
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
  const agentsDir = arg ? resolve(arg) : join(import.meta.dir, "..", "..", "agents");
  const result = await lintAgentsDir(agentsDir);

  if (flags.format === "text" && !flags.fix) {
    console.log(formatAgentFindings(result));
    return hasAgentErrors(result) ? 1 : 0;
  }

  const diagnostics = await toDiagnostics(agentsDir, result);
  if (flags.fix) {
    const summary = await applySafeFixits(diagnostics);
    const finalResult = summary.applied > 0 ? await lintAgentsDir(agentsDir) : result;
    if (flags.format === "json") {
      emitDiagnosticsJson(diagnostics, summary);
    } else {
      console.log(summary.text);
      console.log(formatAgentFindings(finalResult));
    }
    return hasAgentErrors(finalResult) ? 1 : 0;
  }

  emitDiagnosticsJson(diagnostics);
  return hasAgentErrors(result) ? 1 : 0;
}

process.exit(await main());
