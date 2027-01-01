// Shared NDJSON diagnostic format and safe fixit applier for Engine linters.
//
// Wire format (one JSON object per line on stdout when `--diagnostics-format=json`
// or `--json` is enabled):
//   {"kind":"diagnostic","severity":"error"|"warning","file":string|null,"line":number,"col":number,"message":string,"flag"?:string,"help"?:string,"notes":[...],"fixits":[...]}
//   {"kind":"fix_summary","applied":number,"skipped":number,"text":string}
//
// Coordinates are 1-based (`line`, `col`), with `0` meaning no source position
// applies (for example, repo-level or missing-file findings). `len` is the UTF-16
// code-unit length of the span to replace.

import { createHash, randomBytes } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type DiagnosticSeverity = "error" | "warning";
export type DiagnosticFormat = "text" | "json";

export interface DiagnosticNote {
  file: string | null;
  line: number;
  col: number;
  message: string;
}

export interface DiagnosticFixit {
  edit: "replace-span";
  file: string;
  line: number;
  col: number;
  len: number;
  text: string;
  applies: boolean;
}

export interface Diagnostic {
  kind: "diagnostic";
  severity: DiagnosticSeverity;
  file: string | null;
  line: number;
  col: number;
  message: string;
  flag?: string;
  help?: string;
  notes: DiagnosticNote[];
  fixits: DiagnosticFixit[];
}

export interface FixSummary {
  kind: "fix_summary";
  applied: number;
  skipped: number;
  text: string;
}

export interface ParsedDiagnosticFlags {
  format: DiagnosticFormat;
  fix: boolean;
  positional: string[];
  extra: Set<string>;
  unknownFlags: string[];
  error: string | null;
}

export interface ParseDiagnosticFlagsOptions {
  /** Treat `--json` as an alias for `--diagnostics-format=json`. Defaults to true. */
  jsonAlias?: boolean;
  /** Script-specific boolean flags to accept without marking them unknown. */
  extraFlags?: readonly string[];
}

export interface ApplyFixitsOptions {
  /** Base directory for resolving relative fixit file paths. Defaults to `process.cwd()`. */
  cwd?: string;
}

export interface FixitGuard {
  /** Expected SHA-256 hex digest of the full file contents when the fixit was generated. */
  fileHash?: string;
  /** Expected substring at the fixit span before replacement. */
  expectedText?: string;
}

const FIXIT_GUARDS = new WeakMap<DiagnosticFixit, FixitGuard>();

/** Compute a SHA-256 hex fingerprint for file contents. */
export function contentSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Attach an out-of-band staleness guard (`fileHash` and/or `expectedText`) to a
 * fixit without altering its serialized NDJSON wire shape.
 */
export function attachFixitGuard(fixit: DiagnosticFixit, guard: FixitGuard): DiagnosticFixit {
  FIXIT_GUARDS.set(fixit, guard);
  return fixit;
}

/** Construct a normalized Diagnostic record. */
export function makeDiagnostic(
  fields: Omit<Diagnostic, "kind" | "notes" | "fixits"> & {
    notes?: DiagnosticNote[];
    fixits?: DiagnosticFixit[];
  },
): Diagnostic {
  const diag: Diagnostic = {
    kind: "diagnostic",
    severity: fields.severity,
    file: fields.file,
    line: fields.line,
    col: fields.col,
    message: fields.message,
    notes: fields.notes ?? [],
    fixits: fields.fixits ?? [],
  };
  if (fields.flag !== undefined) diag.flag = fields.flag;
  if (fields.help !== undefined) diag.help = fields.help;
  return diag;
}

/** Parse `--diagnostics-format=json|text`, `--json` (optional alias), and `--fix`. */
export function parseDiagnosticFlags(
  argv: readonly string[],
  opts: ParseDiagnosticFlagsOptions = {},
): ParsedDiagnosticFlags {
  const jsonAlias = opts.jsonAlias ?? true;
  const extraAllowed = new Set(opts.extraFlags ?? []);

  let format: DiagnosticFormat = "text";
  let fix = false;
  const positional: string[] = [];
  const extra = new Set<string>();
  const unknownFlags: string[] = [];
  let error: string | null = null;

  const setError = (msg: string) => {
    if (error === null) error = msg;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--diagnostics-format=")) {
      const value = arg.slice("--diagnostics-format=".length);
      if (value === "json" || value === "text") {
        format = value;
      } else {
        setError(`Unsupported --diagnostics-format value "${value}" (expected "text" or "json")`);
      }
      continue;
    }
    if (arg === "--diagnostics-format") {
      const next = argv[i + 1];
      if (next === "json" || next === "text") {
        format = next;
        i++;
      } else {
        setError(
          next === undefined
            ? 'Missing value for --diagnostics-format (expected "text" or "json")'
            : `Unsupported --diagnostics-format value "${next}" (expected "text" or "json")`,
        );
        if (next !== undefined && !next.startsWith("-")) i++;
      }
      continue;
    }
    if (arg === "--json" && jsonAlias) {
      format = "json";
      continue;
    }
    if (arg === "--fix") {
      fix = true;
      continue;
    }
    if (extraAllowed.has(arg)) {
      extra.add(arg);
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      unknownFlags.push(arg);
      setError(`Unknown flag: ${arg}`);
      continue;
    }
    positional.push(arg);
  }

  return { format, fix, positional, extra, unknownFlags, error };
}

/** Serialize diagnostics and an optional fix summary into NDJSON lines. */
export function formatDiagnosticsNdjson(
  diagnostics: readonly Diagnostic[],
  summary?: FixSummary,
): string {
  const lines = diagnostics.map((diag) => JSON.stringify(diag));
  if (summary !== undefined) lines.push(JSON.stringify(summary));
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** Write diagnostics and an optional fix summary as NDJSON to stdout (or a custom sink). */
export function emitDiagnosticsJson(
  diagnostics: readonly Diagnostic[],
  summary?: FixSummary,
  write: (chunk: string) => void = (chunk) => {
    process.stdout.write(chunk);
  },
): void {
  const output = formatDiagnosticsNdjson(diagnostics, summary);
  if (output.length > 0) write(output);
}

export interface LineIndex {
  readonly length: number;
  readonly lineCount: number;
  /** Convert a 0-based string offset into 1-based `{ line, col }`. */
  offsetToLineCol(offset: number): { line: number; col: number };
  /** Convert 1-based `{ line, col }` into a 0-based string offset, or null when out of bounds. */
  lineColToOffset(line: number, col: number): number | null;
}

/** Build a reusable O(N) line-start index for O(log L) offset/line-col conversions. */
export function createLineIndex(text: string): LineIndex {
  const starts: number[] = [0];
  const lengths: number[] = [];
  const textLen = text.length;
  let lineStart = 0;

  while (true) {
    const nl = text.indexOf("\n", lineStart);
    if (nl === -1) break;
    const lineEnd = nl > lineStart && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    lengths.push(lineEnd - lineStart);
    lineStart = nl + 1;
    starts.push(lineStart);
  }
  lengths.push(textLen - lineStart);

  return {
    length: textLen,
    lineCount: starts.length,
    offsetToLineCol(offset: number): { line: number; col: number } {
      const clamped = Math.max(0, Math.min(offset, textLen));
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if ((starts[mid] as number) <= clamped) lo = mid;
        else hi = mid - 1;
      }
      return { line: lo + 1, col: clamped - (starts[lo] as number) + 1 };
    },
    lineColToOffset(line: number, col: number): number | null {
      if (!Number.isInteger(line) || !Number.isInteger(col) || line < 1 || col < 1) return null;
      const idx = line - 1;
      if (idx >= starts.length) return null;
      const lineLen = lengths[idx] as number;
      // col - 1 === lineLen is valid for a zero-length insertion at end of line.
      if (col - 1 > lineLen) return null;
      return (starts[idx] as number) + (col - 1);
    },
  };
}

/** Convert a 0-based string offset into 1-based `{ line, col }`. */
export function offsetToLineCol(text: string, offset: number): { line: number; col: number } {
  return createLineIndex(text).offsetToLineCol(offset);
}

/** Convert 1-based `{ line, col }` into a 0-based string offset, or null when out of bounds. */
export function lineColToOffset(text: string, line: number, col: number): number | null {
  if (!Number.isInteger(line) || !Number.isInteger(col) || line < 1 || col < 1) return null;
  return createLineIndex(text).lineColToOffset(line, col);
}

interface ResolvedSpan {
  start: number;
  end: number;
  text: string;
}

/**
 * Apply only `applies === true`, in-bounds, non-overlapping fixits atomically per file
 * in strictly descending offset order. Overlapping, out-of-bounds, unreadable, or
 * `applies === false` fixits are skipped and counted in `skipped`.
 */
export async function applySafeFixits(
  diagnostics: readonly Diagnostic[],
  opts: ApplyFixitsOptions = {},
): Promise<FixSummary> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const byFile = new Map<string, DiagnosticFixit[]>();
  let applied = 0;
  let skipped = 0;

  for (const diag of diagnostics) {
    for (const fixit of diag.fixits) {
      if (fixit.applies !== true) {
        skipped++;
        continue;
      }
      if (
        fixit.edit !== "replace-span" ||
        typeof fixit.file !== "string" ||
        fixit.file.length === 0 ||
        !Number.isInteger(fixit.line) ||
        !Number.isInteger(fixit.col) ||
        !Number.isInteger(fixit.len) ||
        fixit.line < 1 ||
        fixit.col < 1 ||
        fixit.len < 0
      ) {
        skipped++;
        continue;
      }
      const absPath = isAbsolute(fixit.file) ? resolve(fixit.file) : resolve(cwd, fixit.file);
      const list = byFile.get(absPath);
      if (list) list.push(fixit);
      else byFile.set(absPath, [fixit]);
    }
  }

  for (const [absPath, candidates] of byFile) {
    let original: string;
    let mode: number | undefined;
    try {
      const [content, info] = await Promise.all([readFile(absPath, "utf8"), stat(absPath)]);
      original = content;
      mode = info.mode;
    } catch {
      skipped += candidates.length;
      continue;
    }

    const originalHash = contentSha256(original);
    const lineIndex = createLineIndex(original);
    const valid: ResolvedSpan[] = [];

    for (const fixit of candidates) {
      const guard = FIXIT_GUARDS.get(fixit);
      if (guard?.fileHash !== undefined && guard.fileHash !== originalHash) {
        skipped++;
        continue;
      }
      const start = lineIndex.lineColToOffset(fixit.line, fixit.col);
      if (start === null) {
        skipped++;
        continue;
      }
      const end = start + fixit.len;
      if (end > original.length) {
        skipped++;
        continue;
      }
      if (guard?.expectedText !== undefined && original.slice(start, end) !== guard.expectedText) {
        skipped++;
        continue;
      }
      valid.push({ start, end, text: fixit.text });
    }

    if (valid.length === 0) continue;

    // Sort ascending by start, then end, to detect any overlapping or co-located spans.
    valid.sort((a, b) => a.start - b.start || a.end - b.end);
    const conflicted = new Array<boolean>(valid.length).fill(false);
    let maxEnd = (valid[0] as ResolvedSpan).end;
    let maxEndIdx = 0;

    for (let i = 1; i < valid.length; i++) {
      const prev = valid[i - 1] as ResolvedSpan;
      const cur = valid[i] as ResolvedSpan;
      if (cur.start === prev.start) {
        conflicted[i - 1] = true;
        conflicted[i] = true;
      }
      if (cur.start < maxEnd) {
        conflicted[maxEndIdx] = true;
        conflicted[i] = true;
      }
      if (cur.end > maxEnd) {
        maxEnd = cur.end;
        maxEndIdx = i;
      }
    }

    const applicable: ResolvedSpan[] = [];
    for (let i = 0; i < valid.length; i++) {
      if (conflicted[i]) skipped++;
      else applicable.push(valid[i] as ResolvedSpan);
    }

    if (applicable.length === 0) continue;

    // `applicable` is already sorted ascending and strictly non-overlapping
    // (each span satisfies `prev.end <= cur.start`), so a single forward pass
    // assembles the updated file in O(N + M).
    const chunks: string[] = [];
    let cursor = 0;
    for (const span of applicable) {
      if (span.start > cursor) chunks.push(original.slice(cursor, span.start));
      if (span.text.length > 0) chunks.push(span.text);
      cursor = span.end;
    }
    if (cursor < original.length) chunks.push(original.slice(cursor));
    const updated = chunks.join("");

    const tmpPath = join(
      dirname(absPath),
      `.diagnostics-fix-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
    );
    try {
      await writeFile(tmpPath, updated, mode !== undefined ? { mode } : undefined);
      const current = await readFile(absPath, "utf8");
      if (contentSha256(current) !== originalHash) {
        await rm(tmpPath, { force: true }).catch(() => {});
        skipped += applicable.length;
        continue;
      }
      await rename(tmpPath, absPath);
      applied += applicable.length;
    } catch {
      await rm(tmpPath, { force: true }).catch(() => {});
      skipped += applicable.length;
    }
  }

  const text =
    applied === 0 && skipped === 0
      ? "No fixes to apply."
      : `Applied ${applied} fix(es), skipped ${skipped}.`;

  return { kind: "fix_summary", applied, skipped, text };
}

/** Return a POSIX-normalized path relative to `baseDir` when inside it, else the resolved path. */
export function diagnosticFilePath(absPath: string, baseDir: string = process.cwd()): string {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(absPath);
  const rel = relative(resolvedBase, resolvedTarget);
  if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
    return rel.split(sep).join("/");
  }
  return resolvedTarget;
}

export interface FrontmatterFieldSpan {
  line: number;
  col: number;
  valueCol: number;
  valueLen: number;
  rawValue: string;
  rawSpan: string;
}

function frontmatterLineRange(text: string): { lines: string[]; endLine: number } | null {
  const lines = text.split("\n");
  const first = (lines[0] ?? "").replace(/\r$/, "");
  if (first !== "---") return null;
  for (let i = 1; i < lines.length; i++) {
    if ((lines[i] ?? "").replace(/\r$/, "") === "---") {
      return { lines, endLine: i };
    }
  }
  return null;
}

/** Locate a top-level field inside a YAML frontmatter block, returning 1-based coordinates. */
export function findFrontmatterFieldSpan(text: string, field: string): FrontmatterFieldSpan | null {
  const fm = frontmatterLineRange(text);
  if (!fm) return null;
  const escaped = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^(${escaped}):([ \\t]*)(.*)$`);
  for (let i = 1; i < fm.endLine; i++) {
    const clean = (fm.lines[i] ?? "").replace(/\r$/, "");
    const match = re.exec(clean);
    if (!match) continue;
    const key = match[1] as string;
    const spaces = match[2] as string;
    const rest = match[3] as string;
    return {
      line: i + 1,
      col: 1,
      valueCol: key.length + 1 + spaces.length + 1,
      valueLen: rest.length,
      rawValue: rest.trim(),
      rawSpan: rest,
    };
  }
  return null;
}

/** Locate the first `<` or `>` inside a YAML frontmatter block (1-based coordinates). */
export function findFirstAngleBracketInFrontmatter(
  text: string,
): { line: number; col: number } | null {
  const fm = frontmatterLineRange(text);
  if (!fm) return null;
  for (let i = 1; i < fm.endLine; i++) {
    const clean = (fm.lines[i] ?? "").replace(/\r$/, "");
    const idx = clean.search(/[<>]/);
    if (idx !== -1) return { line: i + 1, col: idx + 1 };
  }
  return null;
}

const KEBAB_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BLOCK_SCALAR_RE = /^[|>][+-]?\d*$/;
const YAML_RESERVED_SCALAR_RE =
  /^(?:true|false|null|yes|no|on|off|y|n|~|nan|inf|\d+|0x[0-9a-f]+|0o[0-7]+|0b[01]+|\d+e\d+|\d{4}-\d{2}-\d{2})$/i;

function stripSimpleQuotes(raw: string): string {
  if (
    raw.length >= 2 &&
    ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
  ) {
    return raw.slice(1, -1);
  }
  return raw;
}

function normalizeToKebab(raw: string): string {
  return stripSimpleQuotes(raw)
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, "-");
}

function formatYamlNameScalar(rawValue: string, expectedName: string): string {
  if (rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')) {
    return `"${expectedName}"`;
  }
  if (rawValue.length >= 2 && rawValue.startsWith("'") && rawValue.endsWith("'")) {
    return `'${expectedName}'`;
  }
  if (YAML_RESERVED_SCALAR_RE.test(expectedName)) {
    return `"${expectedName}"`;
  }
  try {
    const parsed = Bun.YAML.parse(`v: ${expectedName}`) as { v?: unknown } | null;
    if (typeof parsed?.v !== "string") return `"${expectedName}"`;
  } catch {
    return `"${expectedName}"`;
  }
  return expectedName;
}

export interface FrontmatterDiagnosticInput {
  file: string | null;
  text: string | null;
  severity: DiagnosticSeverity;
  rule: string;
  message: string;
  expectedName?: string;
}

/** Map a frontmatter linter finding into a structured Diagnostic with location and safe fixits. */
export function frontmatterFindingToDiagnostic(input: FrontmatterDiagnosticInput): Diagnostic {
  const { file, text, severity, rule, message, expectedName } = input;
  let line = file === null ? 0 : 1;
  let col = file === null ? 0 : 1;
  let help: string | undefined;
  const fixits: DiagnosticFixit[] = [];

  if (file !== null && text !== null) {
    if (rule === "no-angle-brackets") {
      const loc = findFirstAngleBracketInFrontmatter(text);
      if (loc) {
        line = loc.line;
        col = loc.col;
      }
      help = "Remove `<` and `>` from YAML frontmatter.";
    } else if (rule === "yaml-parse") {
      const m = /\bline\s+(\d+)/i.exec(message);
      if (m?.[1]) line = Number(m[1]);
    } else if (
      rule === "name-file-mismatch" ||
      rule === "name-folder-mismatch" ||
      rule === "name-filename-mismatch"
    ) {
      const span = findFrontmatterFieldSpan(text, "name");
      if (span) {
        line = span.line;
        col = span.valueCol;
        if (
          expectedName &&
          KEBAB_NAME_RE.test(expectedName) &&
          span.rawValue.length > 0 &&
          !BLOCK_SCALAR_RE.test(span.rawValue)
        ) {
          const unambiguous = normalizeToKebab(span.rawValue) === expectedName;
          const formattedName = formatYamlNameScalar(span.rawValue, expectedName);
          fixits.push(
            attachFixitGuard(
              {
                edit: "replace-span",
                file,
                line: span.line,
                col: span.valueCol,
                len: span.valueLen,
                text: formattedName,
                applies: unambiguous,
              },
              { fileHash: contentSha256(text), expectedText: span.rawSpan },
            ),
          );
          help = unambiguous
            ? `Normalize frontmatter \`name\` to "${expectedName}".`
            : `Set frontmatter \`name\` to "${expectedName}" or rename the file/folder to match.`;
        }
      }
    } else if (rule === "schema") {
      const topField = message.split(":")[0]?.split(".")[0]?.trim();
      if (topField && topField !== "(root)") {
        const span = findFrontmatterFieldSpan(text, topField);
        if (span) {
          line = span.line;
          col = span.valueCol;
          if (
            topField === "name" &&
            expectedName &&
            KEBAB_NAME_RE.test(expectedName) &&
            span.rawValue.length > 0 &&
            !BLOCK_SCALAR_RE.test(span.rawValue) &&
            normalizeToKebab(span.rawValue) === expectedName
          ) {
            const formattedName = formatYamlNameScalar(span.rawValue, expectedName);
            fixits.push(
              attachFixitGuard(
                {
                  edit: "replace-span",
                  file,
                  line: span.line,
                  col: span.valueCol,
                  len: span.valueLen,
                  text: formattedName,
                  applies: true,
                },
                { fileHash: contentSha256(text), expectedText: span.rawSpan },
              ),
            );
            help = `Normalize frontmatter \`name\` to "${expectedName}".`;
          }
        }
      }
    } else if (rule.startsWith("description-")) {
      const span = findFrontmatterFieldSpan(text, "description");
      if (span) {
        line = span.line;
        col = span.col;
      }
    } else if (rule.startsWith("verified-")) {
      const span = findFrontmatterFieldSpan(text, "verified");
      if (span) {
        line = span.line;
        col = span.valueCol;
      }
    } else if (rule === "supersedes-unknown") {
      const span = findFrontmatterFieldSpan(text, "supersedes");
      if (span) {
        line = span.line;
        col = span.valueCol;
      }
    } else if (rule === "empty-body") {
      const fm = frontmatterLineRange(text);
      if (fm) {
        line = Math.min(fm.endLine + 2, fm.lines.length);
        col = 1;
      }
    }
  }

  return makeDiagnostic({
    severity,
    file,
    line,
    col,
    message,
    flag: rule,
    help,
    fixits,
  });
}
