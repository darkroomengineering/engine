#!/usr/bin/env bun
// CLI for the markdown link validator. Exits non-zero on a missing file target
// or an anchor that resolves to no heading. External URLs are never fetched.
// See src/lib/lint-links.ts.
//
// Usage:
//   bun run lint:links                                  # validate every .md under the repo root
//   bun src/scripts/lint-links.ts <dir>
//   bun src/scripts/lint-links.ts --diagnostics-format=json [--fix] [<dir>]

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  applySafeFixits,
  attachFixitGuard,
  contentSha256,
  createLineIndex,
  type Diagnostic,
  diagnosticFilePath,
  type DiagnosticFixit,
  emitDiagnosticsJson,
  type LineIndex,
  makeDiagnostic,
  parseDiagnosticFlags,
} from "../lib/diagnostics.ts";
import {
  anchorsOf,
  formatFindings,
  hasErrors,
  type LinkResult,
  lintLinksDir,
} from "../lib/lint-links.ts";
import { walkFiles } from "../lib/platform.ts";

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage"]);
const INLINE_CODE_RE =
  /(?<!`)(?<!(?:^|[^\\])(?:\\\\)*\\)(`+)(?!`)((?:(?!\n[ \t]*\n)[\s\S])*?)(?<!`)\1(?!`)/g;
const LINK_RE = /\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g;
const MISSING_FILE_LINK_RE = /^\[([^\]]*)\]\(([^)]+)\) — .+ does not exist$/;
const MISSING_ANCHOR_LINK_RE = /^\[([^\]]*)\]\(([^)]+)\) — no heading in .+ slugs to "([^"]*)"$/;
const INLINE_REF_RE = /^`([^`]+)` (?:does not exist|is outside the valid line range)/;

/** Replace characters inside fenced code blocks with spaces, preserving offsets and newlines. */
function blankFencesPreserveOffsets(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  let pos = 0;

  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl === -1 ? text.length : nl + 1;
    const rawLine = text.slice(pos, end);
    const trimmed = rawLine.replace(/\r?\n$/, "");
    const open = /^\s*(`{3,}|~{3,})/.exec(trimmed);

    if (fence === null && open?.[1] !== undefined) {
      fence = open[1][0] as string;
      out.push(rawLine.replace(/[^\r\n]/g, " "));
    } else if (fence !== null) {
      if (open?.[1] !== undefined && open[1][0] === fence) fence = null;
      out.push(rawLine.replace(/[^\r\n]/g, " "));
    } else {
      out.push(rawLine);
    }
    pos = end;
  }
  return out.join("");
}

function blankInlinePreserveOffsets(text: string): string {
  return text.replace(INLINE_CODE_RE, (m) => m.replace(/[^\r\n]/g, " "));
}

interface LinkOccurrence {
  label: string;
  target: string;
  targetOffset: number;
}

function findLinkOccurrences(text: string): LinkOccurrence[] {
  const masked = blankInlinePreserveOffsets(blankFencesPreserveOffsets(text));
  const out: LinkOccurrence[] = [];
  for (const m of masked.matchAll(LINK_RE)) {
    const idx = m.index ?? 0;
    const label = m[1] ?? "";
    const target = m[2] ?? "";
    let targetOffset = idx + 1 + label.length + 2;
    while (targetOffset < text.length && /\s/.test(text[targetOffset] ?? "")) {
      targetOffset++;
    }
    out.push({ label, target, targetOffset });
  }
  return out;
}

interface InlineOccurrence {
  ref: string;
  offset: number;
}

function findInlineOccurrences(text: string): InlineOccurrence[] {
  const masked = blankFencesPreserveOffsets(text);
  const out: InlineOccurrence[] = [];
  for (const m of masked.matchAll(INLINE_CODE_RE)) {
    const ref = m[2]?.trim() ?? "";
    if (ref.length > 0) {
      out.push({ ref, offset: m.index ?? 0 });
    }
  }
  return out;
}

function safeDecodeURIComponent(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function formatRelativeLink(fromFile: string, toFile: string, originalRawPath: string): string {
  const segments = relative(dirname(fromFile), toFile)
    .split(sep)
    .map((segment) =>
      segment === "." || segment === ".." ? segment : encodeURIComponent(segment),
    );
  let rel = segments.join("/");
  if (!rel.startsWith(".") && originalRawPath.startsWith("./")) {
    rel = `./${rel}`;
  }
  return rel;
}

interface IndexedQueue<T> {
  items: T[];
  next: number;
}

function linkOccurrenceKey(label: string, target: string): string {
  return `${label.length}:${label}:${target}`;
}

function indexBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, IndexedQueue<T>> {
  const index = new Map<string, IndexedQueue<T>>();
  for (const item of items) {
    const key = keyOf(item);
    const bucket = index.get(key);
    if (bucket) bucket.items.push(item);
    else index.set(key, { items: [item], next: 0 });
  }
  return index;
}

function takeNextUnused<T>(
  index: Map<string, IndexedQueue<T>>,
  key: string,
  used: Set<number>,
  offsetOf: (item: T) => number,
): T | undefined {
  const bucket = index.get(key);
  if (!bucket) return undefined;
  while (bucket.next < bucket.items.length) {
    const item = bucket.items[bucket.next++] as T;
    if (!used.has(offsetOf(item))) return item;
  }
  return undefined;
}

export async function toDiagnostics(root: string, result: LinkResult): Promise<Diagnostic[]> {
  if (result.findings.length === 0) return [];

  // Index files by basename once so broken-file fixits can verify uniqueness.
  const allFiles = await walkFiles(root, { skipDirs: SKIP_DIRS, keep: () => true });
  const byExactBase = new Map<string, string[]>();
  const byLowerBase = new Map<string, string[]>();
  for (const abs of allFiles) {
    const base = basename(abs);
    const exact = byExactBase.get(base);
    if (exact) exact.push(abs);
    else byExactBase.set(base, [abs]);

    const lower = base.toLowerCase();
    const ci = byLowerBase.get(lower);
    if (ci) ci.push(abs);
    else byLowerBase.set(lower, [abs]);
  }

  const textCache = new Map<string, string>();
  const hashCache = new Map<string, string>();
  const lineIndexCache = new Map<string, LineIndex>();
  const anchorCache = new Map<string, string[]>();
  const linkIndexCache = new Map<string, Map<string, IndexedQueue<LinkOccurrence>>>();
  const inlineIndexCache = new Map<string, Map<string, IndexedQueue<InlineOccurrence>>>();
  const consumed = new Map<string, Set<number>>();

  const getText = async (absPath: string): Promise<string> => {
    const cached = textCache.get(absPath);
    if (cached !== undefined) return cached;
    const text = await readFile(absPath, "utf8").catch(() => "");
    textCache.set(absPath, text);
    return text;
  };

  const getHash = (absPath: string, text: string): string => {
    const cached = hashCache.get(absPath);
    if (cached !== undefined) return cached;
    const digest = contentSha256(text);
    hashCache.set(absPath, digest);
    return digest;
  };

  const getLineIndex = (absPath: string, text: string): LineIndex => {
    const cached = lineIndexCache.get(absPath);
    if (cached !== undefined) return cached;
    const index = createLineIndex(text);
    lineIndexCache.set(absPath, index);
    return index;
  };

  const getLinkIndex = (absPath: string, text: string) => {
    const cached = linkIndexCache.get(absPath);
    if (cached !== undefined) return cached;
    const indexed = indexBy(findLinkOccurrences(text), (l) => linkOccurrenceKey(l.label, l.target));
    linkIndexCache.set(absPath, indexed);
    return indexed;
  };

  const getInlineIndex = (absPath: string, text: string) => {
    const cached = inlineIndexCache.get(absPath);
    if (cached !== undefined) return cached;
    const indexed = indexBy(findInlineOccurrences(text), (s) => s.ref);
    inlineIndexCache.set(absPath, indexed);
    return indexed;
  };

  const getAnchors = async (absPath: string): Promise<string[]> => {
    const cached = anchorCache.get(absPath);
    if (cached !== undefined) return cached;
    const anchors = [...anchorsOf(await getText(absPath))];
    anchorCache.set(absPath, anchors);
    return anchors;
  };

  const getConsumed = (absPath: string): Set<number> => {
    let set = consumed.get(absPath);
    if (!set) {
      set = new Set();
      consumed.set(absPath, set);
    }
    return set;
  };

  const diagnostics: Diagnostic[] = [];

  for (const f of result.findings) {
    const absPath = join(root, f.file);
    const displayFile = diagnosticFilePath(absPath);
    const text = await getText(absPath);
    const used = getConsumed(absPath);

    let line = 1;
    let col = 1;
    let help: string | undefined;
    const fixits: DiagnosticFixit[] = [];

    const missingFileMatch =
      f.rule === "missing-file" ? MISSING_FILE_LINK_RE.exec(f.message) : null;
    const missingAnchorMatch =
      f.rule === "missing-anchor" ? MISSING_ANCHOR_LINK_RE.exec(f.message) : null;
    const inlineMatch =
      !missingFileMatch && !missingAnchorMatch ? INLINE_REF_RE.exec(f.message) : null;

    if (missingFileMatch) {
      const label = missingFileMatch[1] ?? "";
      const target = missingFileMatch[2] ?? "";
      const occ = takeNextUnused(
        getLinkIndex(absPath, text),
        linkOccurrenceKey(label, target),
        used,
        (l) => l.targetOffset,
      );
      if (occ) {
        used.add(occ.targetOffset);
        const pos = getLineIndex(absPath, text).offsetToLineCol(occ.targetOffset);
        line = pos.line;
        col = pos.col;

        const [rawPath = "", ...fragParts] = target.split("#");
        const rawFrag = fragParts.join("#");
        const decodedPath = safeDecodeURIComponent(rawPath);
        const targetBase = decodedPath === null ? "" : basename(decodedPath);
        if (targetBase.length > 0 && targetBase !== "." && targetBase !== "..") {
          const exactMatches = byExactBase.get(targetBase) ?? [];
          const matches =
            exactMatches.length > 0
              ? exactMatches
              : (byLowerBase.get(targetBase.toLowerCase()) ?? []);

          if (matches.length === 1) {
            const candidate = matches[0] as string;
            const replacementPath = formatRelativeLink(absPath, candidate, rawPath);
            const replacement = rawFrag ? `${replacementPath}#${rawFrag}` : replacementPath;
            let anchorValid = true;
            if (rawFrag && candidate.toLowerCase().endsWith(".md")) {
              const decodedFrag = safeDecodeURIComponent(rawFrag);
              if (decodedFrag === null) {
                anchorValid = false;
              } else {
                const anchors = await getAnchors(candidate);
                anchorValid = anchors.includes(decodedFrag);
              }
            }
            fixits.push(
              attachFixitGuard(
                {
                  edit: "replace-span",
                  file: displayFile,
                  line,
                  col,
                  len: target.length,
                  text: replacement,
                  applies: anchorValid,
                },
                { fileHash: getHash(absPath, text), expectedText: target },
              ),
            );
            help = anchorValid
              ? `Update link target to unique match "${replacement}".`
              : `File moved to "${replacementPath}", but anchor "#${rawFrag}" was not found there.`;
          } else if (matches.length > 1) {
            const preview = matches.slice(0, 3);
            for (const candidate of preview) {
              const replacementPath = formatRelativeLink(absPath, candidate, rawPath);
              const replacement = rawFrag ? `${replacementPath}#${rawFrag}` : replacementPath;
              fixits.push(
                attachFixitGuard(
                  {
                    edit: "replace-span",
                    file: displayFile,
                    line,
                    col,
                    len: target.length,
                    text: replacement,
                    applies: false,
                  },
                  { fileHash: getHash(absPath, text), expectedText: target },
                ),
              );
            }
            help = `Multiple files match "${targetBase}" (${matches.length} candidates); choose the intended target manually.`;
          }
        }
      }
    } else if (missingAnchorMatch) {
      const label = missingAnchorMatch[1] ?? "";
      const target = missingAnchorMatch[2] ?? "";
      const fragment = missingAnchorMatch[3] ?? "";
      const occ = takeNextUnused(
        getLinkIndex(absPath, text),
        linkOccurrenceKey(label, target),
        used,
        (l) => l.targetOffset,
      );
      if (occ) {
        used.add(occ.targetOffset);
        const lineIndex = getLineIndex(absPath, text);
        const pos = lineIndex.offsetToLineCol(occ.targetOffset);
        line = pos.line;
        col = pos.col;

        const hashIdx = target.indexOf("#");
        const rawPath = hashIdx === -1 ? target : target.slice(0, hashIdx);
        const rawFrag = hashIdx === -1 ? "" : target.slice(hashIdx + 1);
        const filePart = safeDecodeURIComponent(rawPath);
        const targetAbs =
          filePart === null
            ? null
            : filePart === ""
              ? absPath
              : resolve(dirname(absPath), filePart);

        if (hashIdx !== -1 && targetAbs !== null && existsSync(targetAbs)) {
          const anchors = await getAnchors(targetAbs);
          const lowerFrag = fragment.toLowerCase();
          const collapsedFrag = lowerFrag.replace(/-/g, "");
          const ciMatches = anchors.filter((a) => a.toLowerCase() === lowerFrag);
          const candidates =
            ciMatches.length > 0
              ? ciMatches
              : anchors.filter((a) => a.toLowerCase().replace(/-/g, "") === collapsedFrag);

          const fragPos = lineIndex.offsetToLineCol(occ.targetOffset + hashIdx + 1);
          if (candidates.length === 1) {
            const matched = candidates[0] as string;
            fixits.push(
              attachFixitGuard(
                {
                  edit: "replace-span",
                  file: displayFile,
                  line: fragPos.line,
                  col: fragPos.col,
                  len: rawFrag.length,
                  text: matched,
                  applies: true,
                },
                { fileHash: getHash(absPath, text), expectedText: rawFrag },
              ),
            );
            help = `Update anchor to unique matching heading "#${matched}".`;
          } else if (candidates.length > 1) {
            for (const matched of candidates.slice(0, 3)) {
              fixits.push(
                attachFixitGuard(
                  {
                    edit: "replace-span",
                    file: displayFile,
                    line: fragPos.line,
                    col: fragPos.col,
                    len: rawFrag.length,
                    text: matched,
                    applies: false,
                  },
                  { fileHash: getHash(absPath, text), expectedText: rawFrag },
                ),
              );
            }
            help = `Multiple headings match "${fragment}"; choose the intended anchor manually.`;
          }
        }
      }
    } else if (inlineMatch) {
      const ref = inlineMatch[1] ?? "";
      const occ = takeNextUnused(getInlineIndex(absPath, text), ref, used, (s) => s.offset);
      if (occ) {
        used.add(occ.offset);
        const pos = getLineIndex(absPath, text).offsetToLineCol(occ.offset);
        line = pos.line;
        col = pos.col;
      }
    }

    diagnostics.push(
      makeDiagnostic({
        severity: f.severity,
        file: displayFile,
        line,
        col,
        message: f.message,
        flag: f.rule,
        help,
        fixits,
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
  const root = arg ? resolve(arg) : resolve(import.meta.dir, "..", "..");
  const result = await lintLinksDir(root);

  if (flags.format === "text" && !flags.fix) {
    console.log(formatFindings(result));
    console.log(`Checked ${result.linkCount} intra-repo link(s).`);
    return hasErrors(result) ? 1 : 0;
  }

  const diagnostics = await toDiagnostics(root, result);
  if (flags.fix) {
    const summary = await applySafeFixits(diagnostics);
    const finalResult = summary.applied > 0 ? await lintLinksDir(root) : result;
    if (flags.format === "json") {
      emitDiagnosticsJson(diagnostics, summary);
    } else {
      console.log(summary.text);
      console.log(formatFindings(finalResult));
      console.log(`Checked ${finalResult.linkCount} intra-repo link(s).`);
    }
    return hasErrors(finalResult) ? 1 : 0;
  }

  emitDiagnosticsJson(diagnostics);
  return hasErrors(result) ? 1 : 0;
}

if (import.meta.main) process.exit(await main());
