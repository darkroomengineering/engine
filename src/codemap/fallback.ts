// Zero-dependency TypeScript/JavaScript fallback for `src/codemap/` when the
// native Rust + SIMD `engine-core` binary is unavailable (e.g. offline install
// without Cargo or unsupported OS/arch). Mirrors `crates/engine-core/src/codemap/`
// with identical output shapes and alias/generic-method resolution.

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { runGit } from "../lib/git.ts";
import type {
  ArchResult,
  CallEdge,
  CallsResult,
  ChangeImpactResult,
  ContextResult,
  FileStructure,
  ImpactResult,
  ImportEdge,
  ImportersResult,
  ImportsResult,
  Reference,
  StatusResult,
  StructureResult,
  SymbolInfo,
  SymbolKind,
  SymbolRef,
  TreeResult,
} from "./types.ts";

const SOURCE_EXTS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];
const ESM_REMAP_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  "out",
  "coverage",
  "target",
]);
const KW_IMPORT = ["im", "port"].join("");
const MAX_GENERIC_LOOKAHEAD = 128;
const MAX_INSTANCE_TYPE_LOOKAHEAD = 128;
const GENERIC_BAILOUT_KEYWORDS = new Set([
  "return",
  "if",
  "else",
  "for",
  "while",
  "do",
  "const",
  "let",
  "var",
  "function",
  "class",
  "switch",
  "case",
  "break",
  "continue",
  "throw",
  "try",
  "catch",
  "finally",
  KW_IMPORT,
  "export",
]);
const JS_KEYWORDS = new Set([
  KW_IMPORT,
  "export",
  "from",
  "as",
  "default",
  "function",
  "class",
  "interface",
  "type",
  "enum",
  "const",
  "let",
  "var",
  "return",
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "break",
  "continue",
  "try",
  "catch",
  "finally",
  "throw",
  "new",
  "typeof",
  "instanceof",
  "in",
  "of",
  "void",
  "delete",
  "async",
  "await",
  "yield",
  "extends",
  "implements",
  "public",
  "private",
  "protected",
  "readonly",
  "static",
  "abstract",
  "override",
  "declare",
  "true",
  "false",
  "null",
  "undefined",
  "this",
  "super",
]);

interface Tok {
  kind: "ident" | "string" | "punct";
  text: string;
  line: number;
  start: number;
  end: number;
  doc?: string;
}

interface ParsedSymbol extends SymbolInfo {
  bodyStart: number;
  bodyEnd: number;
  nameTok: number;
}

interface ImportDecl {
  specifier: string;
  isReexport: boolean;
  bindings: [string, string][];
  defaultLocal?: string;
  namespaceLocal?: string;
}

interface CallSite {
  from: string;
  callee: string;
  receiver?: string;
  receiverClass?: string;
  line: number;
  tokIdx: number;
}

interface IdentUse {
  name: string;
  receiver?: string;
  receiverClass?: string;
  line: number;
  tokIdx: number;
  isImportSpec: boolean;
}

interface ParsedFile {
  rel: string;
  abs: string;
  symbols: ParsedSymbol[];
  imports: ImportDecl[];
  calls: CallSite[];
  uses: IdentUse[];
}

function cleanComment(raw: string): string | undefined {
  const s = raw
    .replace(/^\/\*\*?/, "")
    .replace(/\*\/$/, "")
    .split("\n")
    .map((l) =>
      l
        .trim()
        .replace(/^\*\s?/, "")
        .replace(/^\/\/\s?/, "")
        .trim(),
    )
    .filter(Boolean)
    .join(" ")
    .trim();
  return s || undefined;
}

function lex(src: string): Tok[] {
  const tokens: Tok[] = [];
  let i = 0;
  let line = 1;
  let doc: string | undefined;
  const n = src.length;

  while (i < n) {
    const ch = src[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (ch === "\n") line++;
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const start = i;
      const nl = src.indexOf("\n", i + 2);
      i = nl < 0 ? n : nl;
      doc = cleanComment(src.slice(start, i));
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const start = i;
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? n : end + 2;
      for (let k = i; k < stop; k++) if (src[k] === "\n") line++;
      doc = cleanComment(src.slice(start, stop));
      i = stop;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      const start = i;
      const startLine = line;
      i++;
      let val = "";
      while (i < n) {
        const c = src[i] ?? "";
        if (c === "\\" && i + 1 < n) {
          if (src[i + 1] === "\n") line++;
          val += src[i + 1];
          i += 2;
          continue;
        }
        if (c === "\n") line++;
        if (c === q) {
          i++;
          break;
        }
        val += c;
        i++;
      }
      tokens.push({ kind: "string", text: val, line: startLine, start, end: i, doc });
      doc = undefined;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i] ?? "")) i++;
      tokens.push({ kind: "ident", text: src.slice(start, i), line, start, end: i, doc });
      doc = undefined;
      continue;
    }
    if (ch === "=" && src[i + 1] === ">") {
      tokens.push({ kind: "punct", text: "=>", line, start: i, end: i + 2, doc });
      doc = undefined;
      i += 2;
      continue;
    }
    tokens.push({ kind: "punct", text: ch, line, start: i, end: i + 1, doc });
    doc = undefined;
    i++;
  }
  return tokens;
}

function skipBalanced(tokens: Tok[], start: number, open: string, close: string): number {
  if (tokens[start]?.text !== open) return start;
  let depth = 1;
  let i = start + 1;
  while (i < tokens.length && depth > 0) {
    if (tokens[i]?.text === open) depth++;
    else if (tokens[i]?.text === close) depth--;
    i++;
  }
  return i;
}

function skipGenerics(tokens: Tok[], start: number, allowDefaultEq = true): number {
  if (tokens[start]?.text !== "<") return start;
  const nextText = tokens[start + 1]?.text;
  if (
    !nextText ||
    nextText === "=" ||
    nextText === "<" ||
    nextText === ">" ||
    nextText === ";" ||
    nextText === ")" ||
    nextText === "}" ||
    nextText === "]"
  ) {
    return start;
  }

  let angleDepth = 1;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  const limit = Math.min(start + 1 + MAX_GENERIC_LOOKAHEAD, tokens.length);
  let i = start + 1;

  while (i < limit && angleDepth > 0) {
    const tok = tokens[i];
    if (!tok) break;
    const txt = tok.text;
    if (tok.kind === "punct") {
      if (txt === "<") {
        angleDepth++;
      } else if (txt === ">") {
        angleDepth--;
      } else if (txt === "(") {
        parenDepth++;
      } else if (txt === ")") {
        if (parenDepth === 0) return start;
        parenDepth--;
      } else if (txt === "{") {
        braceDepth++;
      } else if (txt === "}") {
        if (braceDepth === 0) return start;
        braceDepth--;
      } else if (txt === "[") {
        bracketDepth++;
      } else if (txt === "]") {
        if (bracketDepth === 0) return start;
        bracketDepth--;
      } else if (txt === ";") {
        if (braceDepth === 0) return start;
      } else if (txt === "=") {
        if (!allowDefaultEq && braceDepth === 0) return start;
      } else if (txt === "=>") {
        if (
          angleDepth === 1 &&
          braceDepth === 0 &&
          parenDepth === 0 &&
          tokens[i - 1]?.text !== ")"
        ) {
          return start;
        }
      } else if ((txt === "&" || txt === "|") && tokens[i - 1]?.text === txt) {
        return start;
      }
    } else if (tok.kind === "ident") {
      if (
        GENERIC_BAILOUT_KEYWORDS.has(txt) &&
        tokens[i - 1]?.text !== "." &&
        (braceDepth === 0 || (tokens[i + 1]?.text !== ":" && tokens[i + 1]?.text !== "?"))
      ) {
        return start;
      }
    }
    i++;
  }

  return angleDepth === 0 && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 ? i : start;
}

function skipCallGenerics(tokens: Tok[], start: number): number {
  return skipGenerics(tokens, start, false);
}

function parseFile(rel: string, abs: string, src: string): ParsedFile {
  const tokens = lex(src);
  const symbols: ParsedSymbol[] = [];
  const imports: ImportDecl[] = [];
  const instanceTypes = new Map<string, string>();

  const scanInstance = (idx: number): void => {
    const nameTok = tokens[idx];
    if (nameTok?.kind !== "ident") return;
    let k = idx + 1;
    if (tokens[k]?.text === ":") {
      k++;
      if (tokens[k]?.kind === "ident") instanceTypes.set(nameTok.text, tokens[k]?.text ?? "");
      const limit = Math.min(k + MAX_INSTANCE_TYPE_LOOKAHEAD, tokens.length);
      let typeDepth = 0;
      while (k < limit) {
        const txt = tokens[k]?.text;
        if (txt === "(" || txt === "{" || txt === "[" || txt === "<") {
          typeDepth++;
        } else if (txt === ")" || txt === "}" || txt === "]" || txt === ">") {
          if (typeDepth === 0) return;
          typeDepth--;
        } else if (typeDepth === 0 && (txt === "=" || txt === ";")) {
          break;
        }
        k++;
      }
    }
    if (
      tokens[k]?.text === "=" &&
      tokens[k + 1]?.text === "new" &&
      tokens[k + 2]?.kind === "ident"
    ) {
      instanceTypes.set(nameTok.text, tokens[k + 2]?.text ?? "");
    }
  };

  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    if (t.text === "{") {
      depth++;
      continue;
    }
    if (t.text === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (t.kind === "ident" && (t.text === "const" || t.text === "let" || t.text === "var")) {
      scanInstance(i + 1);
    }
    if (depth !== 0 || t.kind !== "ident") continue;

    if (t.text === KW_IMPORT && tokens[i + 1]?.text !== "(") {
      let j = i + 1;
      if (tokens[j]?.text === "type" && tokens[j + 1]?.text !== "from") j++;
      if (tokens[j]?.kind === "string") {
        imports.push({ specifier: tokens[j]?.text ?? "", isReexport: false, bindings: [] });
        i = j;
        continue;
      }
      const bindings: [string, string][] = [];
      let defaultLocal: string | undefined;
      let namespaceLocal: string | undefined;
      while (j < tokens.length && tokens[j]?.text !== ";") {
        if (tokens[j]?.text === "from" && tokens[j + 1]?.kind === "string") {
          imports.push({
            specifier: tokens[j + 1]?.text ?? "",
            isReexport: false,
            bindings,
            defaultLocal,
            namespaceLocal,
          });
          i = j + 1;
          break;
        }
        if (tokens[j]?.text === "{") {
          j++;
          while (j < tokens.length && tokens[j]?.text !== "}") {
            if (tokens[j]?.text === "type" && tokens[j + 1]?.text !== "as") j++;
            if (tokens[j]?.kind === "ident") {
              const imp = tokens[j]?.text ?? "";
              j++;
              let local = imp;
              if (tokens[j]?.text === "as" && tokens[j + 1]?.kind === "ident") {
                local = tokens[j + 1]?.text ?? imp;
                j += 2;
              }
              bindings.push([imp, local]);
            } else {
              j++;
            }
          }
        } else if (
          tokens[j]?.text === "*" &&
          tokens[j + 1]?.text === "as" &&
          tokens[j + 2]?.kind === "ident"
        ) {
          namespaceLocal = tokens[j + 2]?.text;
          j += 2;
        } else if (tokens[j]?.kind === "ident" && !defaultLocal) {
          defaultLocal = tokens[j]?.text;
        }
        j++;
      }
      continue;
    }

    const exported = t.text === "export";
    const doc = t.doc;
    let j = exported ? i + 1 : i;
    if (exported && (tokens[j]?.text === "{" || tokens[j]?.text === "*")) {
      let k = j;
      while (k < tokens.length && tokens[k]?.text !== "from" && tokens[k]?.text !== ";") k++;
      if (tokens[k]?.text === "from" && tokens[k + 1]?.kind === "string") {
        imports.push({ specifier: tokens[k + 1]?.text ?? "", isReexport: true, bindings: [] });
        i = k + 1;
        continue;
      }
    }
    while (
      tokens[j]?.kind === "ident" &&
      ["default", "declare", "async", "abstract"].includes(tokens[j]?.text ?? "")
    ) {
      j++;
    }
    const kw = tokens[j]?.text;
    const nameTok = j + 1;
    const name = tokens[nameTok]?.kind === "ident" ? tokens[nameTok]?.text : undefined;
    if (!name) continue;

    if (kw === "function") {
      const afterG = skipGenerics(tokens, nameTok + 1);
      const afterP = skipBalanced(tokens, afterG, "(", ")");
      const params =
        afterP > afterG + 1
          ? src.slice(tokens[afterG]?.end ?? 0, tokens[afterP - 1]?.start ?? 0).trim()
          : "";
      let b = afterP;
      while (b < tokens.length && tokens[b]?.text !== "{" && tokens[b]?.text !== ";") b++;
      const bodyEnd = tokens[b]?.text === "{" ? skipBalanced(tokens, b, "{", "}") : b + 1;
      symbols.push({
        name,
        kind: "function",
        file: rel,
        line: t.line,
        exported,
        signature: `${name}(${params})`,
        doc,
        bodyStart: b,
        bodyEnd,
        nameTok,
      });
      i = bodyEnd - 1;
    } else if (kw === "class") {
      let b = nameTok + 1;
      while (b < tokens.length && tokens[b]?.text !== "{") b++;
      const bodyEnd = skipBalanced(tokens, b, "{", "}");
      symbols.push({
        name,
        kind: "class",
        file: rel,
        line: t.line,
        exported,
        doc,
        bodyStart: b,
        bodyEnd,
        nameTok,
      });
      // Extract methods inside class body
      let mDepth = 0;
      for (let m = b + 1; m < bodyEnd - 1; m++) {
        if (tokens[m]?.text === "{") {
          mDepth++;
          continue;
        }
        if (tokens[m]?.text === "}") {
          mDepth = Math.max(0, mDepth - 1);
          continue;
        }
        if (mDepth === 0 && tokens[m]?.kind === "ident") {
          let mj = m;
          while (
            tokens[mj]?.kind === "ident" &&
            [
              "public",
              "private",
              "protected",
              "static",
              "async",
              "override",
              "readonly",
              "get",
              "set",
            ].includes(tokens[mj]?.text ?? "")
          ) {
            mj++;
          }
          const mName = tokens[mj]?.text;
          if (tokens[mj]?.kind === "ident" && mName && mName !== "constructor") {
            const mp = skipGenerics(tokens, mj + 1);
            if (tokens[mp]?.text === "(") {
              const afterMp = skipBalanced(tokens, mp, "(", ")");
              const mParams =
                afterMp > mp + 1
                  ? src.slice(tokens[mp]?.end ?? 0, tokens[afterMp - 1]?.start ?? 0).trim()
                  : "";
              let mb = afterMp;
              while (mb < bodyEnd && tokens[mb]?.text !== "{" && tokens[mb]?.text !== ";") mb++;
              if (tokens[mb]?.text === "{") {
                const mEnd = skipBalanced(tokens, mb, "{", "}");
                symbols.push({
                  name: `${name}.${mName}`,
                  kind: "method",
                  file: rel,
                  line: tokens[m]?.line ?? t.line,
                  exported: false,
                  signature: `${mName}(${mParams})`,
                  doc: tokens[m]?.doc,
                  bodyStart: mb,
                  bodyEnd: mEnd,
                  nameTok: mj,
                });
                m = mEnd - 1;
              }
            }
          }
        }
      }
      i = bodyEnd - 1;
    } else if (kw === "interface" || kw === "type" || kw === "enum") {
      const kind: SymbolKind = kw;
      let b = nameTok + 1;
      while (b < tokens.length && tokens[b]?.text !== "{" && tokens[b]?.text !== ";") b++;
      const bodyEnd = tokens[b]?.text === "{" ? skipBalanced(tokens, b, "{", "}") : b + 1;
      symbols.push({
        name,
        kind,
        file: rel,
        line: t.line,
        exported,
        doc,
        bodyStart: b,
        bodyEnd,
        nameTok,
      });
      i = bodyEnd - 1;
    } else if (kw === "const" || kw === "let" || kw === "var") {
      scanInstance(nameTok);
      let k = nameTok + 1;
      let d = 0;
      let isFn = false;
      while (k < tokens.length) {
        const txt = tokens[k]?.text ?? "";
        if (txt === "(" || txt === "{" || txt === "[") d++;
        else if (txt === ")" || txt === "}" || txt === "]") {
          d = Math.max(0, d - 1);
          if (d === 0 && txt === "}") {
            k++;
            break;
          }
        } else if (d === 0 && txt === "=>") {
          isFn = true;
        } else if (d === 0 && txt === ";") {
          k++;
          break;
        }
        k++;
      }
      symbols.push({
        name,
        kind: isFn ? "function" : "variable",
        file: rel,
        line: tokens[nameTok]?.line ?? t.line,
        exported,
        doc,
        bodyStart: nameTok,
        bodyEnd: k,
        nameTok,
      });
      i = k - 1;
    }
  }

  // Monotonic active-symbol tracker: O(1) amortized enclosing symbol lookup with
  // exact tie-breaking (smallest span, ties broken by later index in `symbols`).
  const symOrder: number[] = [];
  let alreadySorted = true;
  let prevStart = -1;
  for (let si = 0; si < symbols.length; si++) {
    const s = symbols[si];
    if (!s || s.bodyStart >= s.bodyEnd) continue;
    if (s.bodyStart < prevStart) alreadySorted = false;
    prevStart = s.bodyStart;
    symOrder.push(si);
  }
  if (!alreadySorted) {
    symOrder.sort((a, b) => {
      const sa = symbols[a];
      const sb = symbols[b];
      return (sa?.bodyStart ?? 0) - (sb?.bodyStart ?? 0) || a - b;
    });
  }
  let symCursor = 0;
  const activeSyms: number[] = [];
  const enclosing = (idx: number): string => {
    while (symCursor < symOrder.length) {
      const si = symOrder[symCursor] ?? 0;
      const sym = symbols[si];
      if (!sym || sym.bodyStart > idx) break;
      symCursor++;
      if (idx < sym.bodyEnd) activeSyms.push(si);
    }
    let write = 0;
    let bestIdx = -1;
    let bestSpan = Number.POSITIVE_INFINITY;
    for (let k = 0; k < activeSyms.length; k++) {
      const si = activeSyms[k] ?? 0;
      const sym = symbols[si];
      if (!sym || idx >= sym.bodyEnd) continue;
      activeSyms[write++] = si;
      const span = sym.bodyEnd - sym.bodyStart;
      if (span < bestSpan || (span === bestSpan && si > bestIdx)) {
        bestSpan = span;
        bestIdx = si;
      }
    }
    activeSyms.length = write;
    if (bestIdx < 0) return "<module>";
    const name = symbols[bestIdx]?.name ?? "<module>";
    const dot = name.lastIndexOf(".");
    return dot >= 0 ? name.slice(dot + 1) : name;
  };

  const declToks = new Set(symbols.map((s) => s.nameTok));
  const calls: CallSite[] = [];
  const uses: IdentUse[] = [];
  let inImport = false;
  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx];
    if (!tok) continue;
    if (tok.kind === "ident" && tok.text === KW_IMPORT && tokens[idx + 1]?.text !== "(") {
      inImport = true;
    }
    if (
      inImport &&
      (tok.text === ";" ||
        (idx > 0 && tokens[idx - 1]?.kind === "string" && tok.line > (tokens[idx - 1]?.line ?? 0)))
    ) {
      inImport = false;
    }
    if (tok.kind !== "ident" || JS_KEYWORDS.has(tok.text)) continue;

    const receiver =
      idx >= 2 && tokens[idx - 1]?.text === "." && tokens[idx - 2]?.kind === "ident"
        ? tokens[idx - 2]?.text
        : undefined;
    const receiverClass = receiver ? instanceTypes.get(receiver) : undefined;
    uses.push({
      name: tok.text,
      receiver,
      receiverClass,
      line: tok.line,
      tokIdx: idx,
      isImportSpec: inImport,
    });

    if (!declToks.has(idx) && tokens[idx - 1]?.text !== "new" && !inImport) {
      const next = skipCallGenerics(tokens, idx + 1);
      if (tokens[next]?.text === "(") {
        calls.push({
          from: enclosing(idx),
          callee: tok.text,
          receiver,
          receiverClass,
          line: tok.line,
          tokIdx: idx,
        });
      }
    }
  }

  return { rel, abs, symbols, imports, calls, uses };
}

function isSupportedSource(p: string): boolean {
  return !p.endsWith(".d.ts") && SOURCE_EXTS.some((ext) => p.endsWith(ext));
}

function isInsideRoot(canonRoot: string, canonFile: string): boolean {
  const prefix = canonRoot.endsWith(sep) ? canonRoot : `${canonRoot}${sep}`;
  return canonFile === canonRoot || canonFile.startsWith(prefix);
}

function discoverFiles(root: string): string[] {
  const canonRoot = (() => {
    try {
      return realpathSync(root);
    } catch {
      return resolve(root);
    }
  })();
  const tsconfigPath = join(canonRoot, "tsconfig.json");
  if (existsSync(tsconfigPath)) {
    try {
      const raw = readFileSync(tsconfigPath, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:])\/\/.*$/gm, "$1")
        .replace(/,\s*([}\]])/g, "$1");
      const parsed = JSON.parse(raw) as { files?: unknown };
      if (Array.isArray(parsed.files)) {
        const explicit: string[] = [];
        for (const f of parsed.files) {
          if (typeof f !== "string" || !isSupportedSource(f)) continue;
          const abs = resolve(canonRoot, f);
          try {
            const canon = realpathSync(abs);
            if (
              isInsideRoot(canonRoot, canon) &&
              statSync(canon).isFile() &&
              isSupportedSource(canon)
            ) {
              explicit.push(canon);
            }
          } catch {
            // skip missing or unreadable entry
          }
        }
        if (explicit.length > 0) return explicit;
      }
    } catch {
      // fall through to walk
    }
  }
  const out: string[] = [];
  const walk = (dir: string): void => {
    const entries = (() => {
      try {
        return readdirSync(dir, { withFileTypes: true });
      } catch {
        return [];
      }
    })();
    for (const e of entries) {
      const name = String(e.name);
      if (e.isDirectory()) {
        if (!name.startsWith(".") && !SKIP_DIRS.has(name)) walk(join(dir, name));
      } else if (e.isFile() && isSupportedSource(name)) {
        out.push(join(dir, name));
      }
    }
  };
  walk(canonRoot);
  return out.sort();
}

function hasSkippedDirComponent(rel: string): boolean {
  const parts = rel.split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i] ?? "";
    if (seg.startsWith(".") || SKIP_DIRS.has(seg)) return true;
  }
  return false;
}

function normalizeRelWithinRoot(root: string, fromRel: string, spec: string): string | undefined {
  const target = resolve(root, dirname(fromRel), spec);
  if (!isInsideRoot(root, target)) return undefined;
  const rel = relative(root, target).split(sep).join("/");
  if (!rel || rel.startsWith("..") || rel.startsWith("/")) return undefined;
  return rel;
}

function resolveSpecifierOnDisk(root: string, fromRel: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const joined = normalizeRelWithinRoot(root, fromRel, spec);
  if (!joined) return undefined;

  const probe = (cand: string): string | undefined => {
    if (!cand || hasSkippedDirComponent(cand)) return undefined;
    const abs = join(root, cand);
    try {
      if (!statSync(abs).isFile()) return undefined;
      const canon = realpathSync(abs);
      if (!isInsideRoot(root, canon) || !isSupportedSource(canon)) return undefined;
      const rel = relative(root, canon).split(sep).join("/");
      if (hasSkippedDirComponent(rel)) return undefined;
      return rel;
    } catch {
      return undefined;
    }
  };

  const exact = probe(joined);
  if (exact) return exact;
  const stem = joined.replace(/\.(?:m|c)?js$/, "");
  if (stem !== joined) {
    for (const ext of ESM_REMAP_EXTS) {
      const hit = probe(`${stem}${ext}`);
      if (hit) return hit;
    }
  }
  for (const ext of SOURCE_EXTS) {
    const hit = probe(`${joined}${ext}`);
    if (hit) return hit;
  }
  for (const ext of SOURCE_EXTS) {
    const hit = probe(`${joined}/index${ext}`);
    if (hit) return hit;
  }
  return undefined;
}

function resolveSingleFile(
  projectDir: string,
  file: string,
): { root: string; parsed: ParsedFile } | null {
  let root: string;
  try {
    root = realpathSync(projectDir);
  } catch {
    return null;
  }
  const target = resolve(root, file);
  let abs: string;
  try {
    abs = realpathSync(target);
    if (!isInsideRoot(root, abs) || !statSync(abs).isFile() || !isSupportedSource(abs)) {
      return null;
    }
    const rel = relative(root, abs).split(sep).join("/");
    const src = readFileSync(abs, "utf8");
    return { root, parsed: parseFile(rel, abs, src) };
  } catch {
    return null;
  }
}

function readTrimmedLines(abs: string): string[] {
  try {
    return readFileSync(abs, "utf8")
      .split("\n")
      .map((l) => l.trim());
  } catch {
    return [];
  }
}

interface LoadedProject {
  root: string;
  files: ParsedFile[];
  byRel: Map<string, number>;
  resolvedImports: (number | undefined)[][];
  importersOf: number[][];
  unresolvedImports: [number, string][];
  symbolsByName: Map<string, [number, number]>;
  findFileIdx: (file: string) => number | undefined;
  candidateFilesForDecl: (declFileIdx: number) => number[];
}

function loadProject(projectDir: string): LoadedProject | null {
  const root = (() => {
    try {
      return realpathSync(projectDir);
    } catch {
      return resolve(projectDir);
    }
  })();
  const paths = discoverFiles(root);
  if (paths.length === 0) return null;
  const files: ParsedFile[] = [];
  const byRel = new Map<string, number>();
  for (const abs of paths) {
    try {
      const rel = relative(root, abs).split(sep).join("/");
      const pf = parseFile(rel, abs, readFileSync(abs, "utf8"));
      const idx = files.length;
      files.push(pf);
      byRel.set(rel, idx);
    } catch {
      // skip unreadable file
    }
  }
  if (files.length === 0) return null;

  const resolveSpecIdx = (fromRel: string, spec: string): number | undefined => {
    if (!spec.startsWith(".")) return undefined;
    const joined = normalizeRelWithinRoot(root, fromRel, spec);
    if (!joined) return undefined;
    const exact = byRel.get(joined);
    if (exact !== undefined) return exact;
    const stem = joined.replace(/\.(?:m|c)?js$/, "");
    if (stem !== joined) {
      for (const ext of ESM_REMAP_EXTS) {
        const hit = byRel.get(`${stem}${ext}`);
        if (hit !== undefined) return hit;
      }
    }
    for (const ext of SOURCE_EXTS) {
      const hit = byRel.get(`${joined}${ext}`);
      if (hit !== undefined) return hit;
    }
    for (const ext of SOURCE_EXTS) {
      const hit = byRel.get(`${joined}/index${ext}`);
      if (hit !== undefined) return hit;
    }
    return undefined;
  };

  const resolvedImports: (number | undefined)[][] = new Array(files.length);
  const importersOf: number[][] = Array.from({ length: files.length }, () => []);
  const unresolvedImports: [number, string][] = [];
  const symbolsByName = new Map<string, [number, number]>();

  for (let fi = 0; fi < files.length; fi++) {
    const f = files[fi];
    if (!f) continue;
    for (let si = 0; si < f.symbols.length; si++) {
      const sym = f.symbols[si];
      if (sym && !symbolsByName.has(sym.name)) {
        symbolsByName.set(sym.name, [fi, si]);
      }
    }
    const resList: (number | undefined)[] = new Array(f.imports.length);
    for (let ii = 0; ii < f.imports.length; ii++) {
      const imp = f.imports[ii];
      if (!imp) continue;
      const target = resolveSpecIdx(f.rel, imp.specifier);
      resList[ii] = target;
      if (target !== undefined) {
        const list = importersOf[target];
        if (list && list[list.length - 1] !== fi) list.push(fi);
      } else {
        unresolvedImports.push([fi, imp.specifier]);
      }
    }
    resolvedImports[fi] = resList;
  }

  const findFileIdx = (file: string): number | undefined => {
    const norm = file.replaceAll("\\", "/");
    const direct = byRel.get(norm);
    if (direct !== undefined) return direct;
    const rel = relative(root, resolve(root, file)).split(sep).join("/");
    return byRel.get(rel);
  };

  const candidateFilesForDecl = (declFileIdx: number): number[] => {
    const importers = importersOf[declFileIdx] ?? [];
    const out: number[] = [];
    let inserted = false;
    for (const fi of importers) {
      if (!inserted && fi >= declFileIdx) {
        out.push(declFileIdx);
        inserted = true;
        if (fi === declFileIdx) continue;
      }
      out.push(fi);
    }
    if (!inserted) out.push(declFileIdx);
    return out;
  };

  return {
    root,
    files,
    byRel,
    resolvedImports,
    importersOf,
    unresolvedImports,
    symbolsByName,
    findFileIdx,
    candidateFilesForDecl,
  };
}

function stripSymbol(s: ParsedSymbol): SymbolInfo {
  const out: SymbolInfo = {
    name: s.name,
    kind: s.kind,
    file: s.file,
    line: s.line,
    exported: s.exported,
  };
  if (s.signature) out.signature = s.signature;
  if (s.doc) out.doc = s.doc;
  return out;
}

function localPatterns(
  proj: LoadedProject,
  fileIdx: number,
  declFileIdx: number,
  declSym: ParsedSymbol,
): string[] | null {
  const file = proj.files[fileIdx];
  const resolved = proj.resolvedImports[fileIdx];
  if (!file || !resolved) return null;

  const dot = declSym.name.indexOf(".");
  if (dot >= 0) {
    const cls = declSym.name.slice(0, dot);
    const method = declSym.name.slice(dot + 1);
    if (fileIdx === declFileIdx) return [`METHOD:${cls}:${method}`];
    for (let ii = 0; ii < file.imports.length; ii++) {
      if (resolved[ii] === declFileIdx) {
        const imp = file.imports[ii];
        if (!imp) continue;
        for (const [imported, local] of imp.bindings) {
          if (imported === cls) return [`METHOD:${local}:${method}`];
        }
        if (imp.defaultLocal) return [`METHOD:${imp.defaultLocal}:${method}`];
      }
    }
    return null;
  }
  if (fileIdx === declFileIdx) return [declSym.name];
  const names: string[] = [];
  for (let ii = 0; ii < file.imports.length; ii++) {
    if (resolved[ii] === declFileIdx) {
      const imp = file.imports[ii];
      if (!imp) continue;
      for (const [imported, local] of imp.bindings) {
        if (imported === declSym.name) names.push(local);
      }
      if (imp.namespaceLocal) names.push(`NS:${imp.namespaceLocal}:${declSym.name}`);
    }
  }
  return names.length > 0 ? names : null;
}

function matchesTarget(
  patterns: string[],
  name: string,
  receiver?: string,
  receiverClass?: string,
): boolean {
  for (const pat of patterns) {
    if (pat.startsWith("METHOD:")) {
      const [, cls, method] = pat.split(":");
      if (name === method && (receiverClass === cls || receiver === "this")) return true;
    } else if (pat.startsWith("NS:")) {
      const [, ns, sym] = pat.split(":");
      if (name === sym && receiver === ns) return true;
    } else if (name === pat && !receiver) {
      return true;
    }
  }
  return false;
}

function argOf(args: string[], flag: string): string {
  const idx = args.indexOf(flag);
  return idx >= 0 ? (args[idx + 1] ?? "") : "";
}

/** Zero-dependency in-process fallback matching `runNativeCodemap(verb, args)`. */
export async function runFallbackCodemap<T>(verb: string, args: string[]): Promise<T | null> {
  const projectDir = argOf(args, "--project") || ".";

  if (verb === "status") {
    const files = discoverFiles(resolve(projectDir));
    const status: StatusResult = {
      engine: "native-ts",
      available: files.length > 0,
      project: projectDir,
      files: files.length,
      languages: "ts-js",
    };
    return status as T;
  }

  if (verb === "tree") {
    const root = (() => {
      try {
        return realpathSync(projectDir);
      } catch {
        return resolve(projectDir);
      }
    })();
    const files = discoverFiles(root);
    if (files.length === 0) return null;
    const res: TreeResult = {
      project: root,
      files: files.map((f) => relative(root, f).split(sep).join("/")).sort(),
    };
    return res as T;
  }

  if (verb === "extract") {
    const file = argOf(args, "--file");
    const single = resolveSingleFile(projectDir, file);
    if (!single) return null;
    const res: FileStructure = {
      file: single.parsed.rel,
      symbols: single.parsed.symbols.map(stripSymbol),
    };
    return res as T;
  }

  if (verb === "imports") {
    const file = argOf(args, "--file");
    const single = resolveSingleFile(projectDir, file);
    if (!single) return null;
    const pf = single.parsed;
    const edges: ImportEdge[] = pf.imports.map((imp) => ({
      from: pf.rel,
      to: resolveSpecifierOnDisk(single.root, pf.rel, imp.specifier) ?? imp.specifier,
      specifier: imp.specifier,
    }));
    const res: ImportsResult = { file: pf.rel, imports: edges };
    return res as T;
  }

  if (verb === "structure") {
    const root = (() => {
      try {
        return realpathSync(projectDir);
      } catch {
        return resolve(projectDir);
      }
    })();
    const paths = discoverFiles(root);
    if (paths.length === 0) return null;
    const max = Number(argOf(args, "--max_results") || "200") || 200;
    const symbols: SymbolInfo[] = [];
    for (const abs of paths) {
      if (symbols.length >= max) break;
      try {
        const rel = relative(root, abs).split(sep).join("/");
        const pf = parseFile(rel, abs, readFileSync(abs, "utf8"));
        for (const s of pf.symbols) {
          symbols.push(stripSymbol(s));
          if (symbols.length >= max) break;
        }
      } catch {
        // skip unreadable file
      }
    }
    const res: StructureResult = { project: root, files: paths.length, symbols };
    return res as T;
  }

  const proj = loadProject(projectDir);
  if (!proj) return null;

  if (verb === "arch") {
    const modules = proj.files
      .map((f) => ({
        file: f.rel,
        exports: f.symbols.filter((s) => s.exported).length,
        imports: f.imports.filter((i) => !i.isReexport).length,
      }))
      .sort((a, b) => b.exports - a.exports || a.file.localeCompare(b.file));
    const res: ArchResult = { project: proj.root, modules };
    return res as T;
  }

  if (verb === "importers") {
    const target = argOf(args, "--module");
    const importers = new Set<string>();
    const targetIdx = proj.findFileIdx(target);
    if (targetIdx !== undefined) {
      for (const fi of proj.importersOf[targetIdx] ?? []) {
        const f = proj.files[fi];
        if (f) importers.add(f.rel);
      }
    }
    const suffix = `/${target}`;
    for (const [fi, spec] of proj.unresolvedImports) {
      if (spec === target || spec.endsWith(suffix)) {
        const f = proj.files[fi];
        if (f) importers.add(f.rel);
      }
    }
    const res: ImportersResult = { target, importers: [...importers].sort() };
    return res as T;
  }

  if (verb === "calls") {
    const edges: CallEdge[] = [];
    for (const f of proj.files) {
      for (const c of f.calls) {
        edges.push({ from: c.from, to: c.callee, file: f.rel, line: c.line });
      }
    }
    const res: CallsResult = { project: proj.root, edges };
    return res as T;
  }

  if (verb === "context") {
    const name = argOf(args, "--entry");
    const declIdx = proj.symbolsByName.get(name);
    if (!declIdx) return null;
    const [declFileIdx, declSymIdx] = declIdx;
    const declFile = proj.files[declFileIdx];
    const declSym = declFile?.symbols[declSymIdx];
    if (!declFile || !declSym) return null;
    const callees: SymbolRef[] = declFile.calls
      .filter((c) => c.tokIdx >= declSym.bodyStart && c.tokIdx < declSym.bodyEnd)
      .map((c) => ({ name: c.callee, file: declFile.rel, line: c.line }));
    const callers: SymbolRef[] = [];
    for (const fi of proj.candidateFilesForDecl(declFileIdx)) {
      const f = proj.files[fi];
      if (!f) continue;
      const pats = localPatterns(proj, fi, declFileIdx, declSym);
      if (!pats) continue;
      for (const c of f.calls) {
        if (matchesTarget(pats, c.callee, c.receiver, c.receiverClass)) {
          callers.push({ name: c.from, file: f.rel, line: c.line });
        }
      }
    }
    const res: ContextResult = {
      name,
      file: declFile.rel,
      line: declSym.line,
      ...(declSym.signature ? { signature: declSym.signature } : {}),
      ...(declSym.doc ? { doc: declSym.doc } : {}),
      callers,
      callees,
    };
    return res as T;
  }

  if (verb === "impact") {
    const name = argOf(args, "--function");
    const declIdx = proj.symbolsByName.get(name);
    const simple = name.includes(".") ? (name.split(".").pop() ?? name) : name;
    const candidates = declIdx
      ? proj.candidateFilesForDecl(declIdx[0])
      : proj.files.map((_, idx) => idx);
    const references: Reference[] = [];
    for (const fi of candidates) {
      const f = proj.files[fi];
      if (!f) continue;
      let pats: string[] | null;
      let declName: string | undefined;
      let fileImportsDecl = false;
      if (declIdx) {
        const [declFileIdx, declSymIdx] = declIdx;
        const declSym = proj.files[declFileIdx]?.symbols[declSymIdx];
        if (!declSym) continue;
        pats = localPatterns(proj, fi, declFileIdx, declSym);
        declName = declSym.name;
        fileImportsDecl = (proj.resolvedImports[fi] ?? []).includes(declFileIdx);
      } else {
        pats = [simple];
      }
      if (!pats) continue;
      let fileLines: string[] | undefined;
      for (const u of f.uses) {
        const hit = u.isImportSpec
          ? fileImportsDecl && u.name === declName
          : matchesTarget(pats, u.name, u.receiver, u.receiverClass);
        if (hit) {
          if (fileLines === undefined) fileLines = readTrimmedLines(f.abs);
          references.push({ file: f.rel, line: u.line, text: fileLines[u.line - 1] ?? "" });
        }
      }
    }
    const res: ImpactResult = { symbol: name, references };
    return res as T;
  }

  if (verb === "change_impact") {
    const [unstaged, staged] = await Promise.all([
      runGit(["diff", "--name-only", "HEAD"], { cwd: projectDir }),
      runGit(["diff", "--cached", "--name-only"], { cwd: projectDir }),
    ]);
    const changedFiles = [
      ...new Set(
        [...unstaged.split("\n"), ...staged.split("\n")]
          .map((s) => s.trim())
          .filter((f) => SOURCE_EXTS.some((ext) => f.endsWith(ext))),
      ),
    ].sort();
    const changedSymbols: SymbolInfo[] = [];
    const affected = new Set<string>();
    for (const rel of changedFiles) {
      const fi = proj.findFileIdx(rel);
      if (fi === undefined) continue;
      const pf = proj.files[fi];
      if (!pf) continue;
      for (const s of pf.symbols) if (s.exported) changedSymbols.push(stripSymbol(s));
      for (const impFi of proj.importersOf[fi] ?? []) {
        if (impFi !== fi) {
          const impFile = proj.files[impFi];
          if (impFile) affected.add(impFile.rel);
        }
      }
    }
    for (const sym of changedSymbols) {
      const simple = sym.name.includes(".") ? (sym.name.split(".").pop() ?? sym.name) : sym.name;
      const declIdx = proj.symbolsByName.get(sym.name);
      const candidates = declIdx
        ? proj.candidateFilesForDecl(declIdx[0])
        : proj.files.map((_, idx) => idx);
      for (const fi of candidates) {
        const f = proj.files[fi];
        if (!f || affected.has(f.rel)) continue;
        let pats: string[] | null;
        let declName: string | undefined;
        let fileImportsDecl = false;
        if (declIdx) {
          const [declFileIdx, declSymIdx] = declIdx;
          const declSym = proj.files[declFileIdx]?.symbols[declSymIdx];
          if (!declSym) continue;
          pats = localPatterns(proj, fi, declFileIdx, declSym);
          declName = declSym.name;
          fileImportsDecl = (proj.resolvedImports[fi] ?? []).includes(declFileIdx);
        } else {
          pats = [simple];
        }
        if (!pats) continue;
        const hit = f.uses.some((u) =>
          u.isImportSpec
            ? fileImportsDecl && u.name === declName
            : matchesTarget(pats, u.name, u.receiver, u.receiverClass),
        );
        if (hit) affected.add(f.rel);
      }
    }
    const res: ChangeImpactResult = {
      changedFiles,
      changedSymbols,
      affected: [...affected].sort(),
    };
    return res as T;
  }

  return null;
}
