#!/usr/bin/env bun
// CLI for the `SHORTCUT:` marker validator. Exits non-zero when a marker names no
// upgrade trigger; warnings pass. The convention lives in AGENTS.md (Laziness
// Ladder) and the ledger view backs `/audit debt` (see src/lib/lint-shortcuts.ts).
//
// Usage:
//   bun run lint:shortcuts                           # validate markers under the repo root
//   bun run lint:shortcuts -- --ledger               # print the /audit debt ledger
//   bun run lint:shortcuts -- --json                 # legacy machine-readable markers + findings
//   bun run lint:shortcuts -- --diagnostics-format=json [--fix] [<dir>]
//   bun src/scripts/lint-shortcuts.ts <dir>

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
  formatLedger,
  hasErrors,
  lintShortcutsDir,
  type ShortcutResult,
} from "../lib/lint-shortcuts.ts";

function shortcutHelp(rule: string): string | undefined {
  switch (rule) {
    case "no-upgrade-trigger":
      return "Add an `upgrade: <trigger>` comment line below the SHORTCUT: marker, or remove the marker.";
    case "no-ceiling":
      return "Add a `ceiling: <limit>` comment line below the SHORTCUT: marker.";
    case "no-summary":
      return "Describe what was simplified on the `SHORTCUT:` comment line.";
    default:
      return undefined;
  }
}

async function toDiagnostics(root: string, result: ShortcutResult): Promise<Diagnostic[]> {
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
    const absPath = join(root, f.file);
    const lines = await readLines(absPath);
    const lineText = lines?.[f.line - 1] ?? "";
    const markerIdx = lineText.indexOf("SHORTCUT:");
    const col = markerIdx === -1 ? 1 : markerIdx + 1;
    diagnostics.push(
      makeDiagnostic({
        severity: f.severity,
        file: diagnosticFilePath(absPath),
        line: f.line,
        col,
        message: f.message,
        flag: f.rule,
        help: shortcutHelp(f.rule),
      }),
    );
  }
  return diagnostics;
}

async function main(): Promise<number> {
  // Preserve legacy `--json` ({ markers, findings }) while supporting
  // `--diagnostics-format=json` for NDJSON diagnostics.
  const flags = parseDiagnosticFlags(process.argv.slice(2), {
    jsonAlias: false,
    extraFlags: ["--json", "--ledger"],
  });
  if (flags.error) {
    console.error(flags.error);
    return 2;
  }

  const legacyJson = flags.extra.has("--json");
  const ledger = flags.extra.has("--ledger");
  if (legacyJson && flags.fix) {
    console.error("Cannot combine legacy --json with --fix; use --diagnostics-format=json --fix.");
    return 2;
  }
  if (legacyJson && flags.format === "json") {
    console.error("Cannot combine legacy --json with --diagnostics-format=json.");
    return 2;
  }
  const dirArg = flags.positional[0];
  const root = dirArg ? resolve(dirArg) : resolve(import.meta.dir, "..", "..");

  const result = await lintShortcutsDir(root);

  if (flags.format === "json" || flags.fix) {
    const diagnostics = await toDiagnostics(root, result);
    if (flags.fix) {
      const summary = await applySafeFixits(diagnostics);
      if (flags.format === "json") {
        emitDiagnosticsJson(diagnostics, summary);
      } else {
        console.log(summary.text);
        console.log(ledger ? formatLedger(result) : formatFindings(result));
      }
      return hasErrors(result) ? 1 : 0;
    }
    emitDiagnosticsJson(diagnostics);
    return hasErrors(result) ? 1 : 0;
  }

  if (legacyJson) {
    console.log(JSON.stringify({ markers: result.markers, findings: result.findings }, null, 2));
  } else if (ledger) {
    console.log(formatLedger(result));
  } else {
    console.log(formatFindings(result));
  }

  return hasErrors(result) ? 1 : 0;
}

process.exit(await main());
