#!/usr/bin/env bun
// Config Guard — PreToolUse hook (Bash). Asks the user before a shell command
// writes `.mcp.json` or anything under `.claude-plugin/` in a way permission
// globs cannot see:
//   output redirection (`>`, `>>`, `>|`, `&>`, `<>`) onto the file
//   tee onto it
//   sed -i / perl -i editing it in place
// The rest of the guard is ask rules in config/30-permissions.json: Edit (which
// also governs Write), cp, mv, ln, `claude mcp add|add-json|remove` and
// `claude plugin install|marketplace add`. Do not duplicate those here.
//
// It asks instead of blocking: setting up an MCP server or a plugin is
// legitimate, and only the user knows whether they asked for it. Fail-open.

import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { OP, parseShellCommand, scanShell, shellWords } from "../lib/hook-command.ts";
import { type HookIO, processIO, runHook } from "../lib/hook-runtime.ts";

const REASON_TAIL =
  "MCP servers and plugin manifests load code into every session; approve only if you asked for this change.";

// Output operators after shellWords' fd/`&` prefix is stripped.
const WRITE_OPS = new Set([">", ">>", ">|", "<>", ">&"]);
const IN_PLACE_FLAG_RE = /^-[A-Za-z]*i|^--in-place(?:=|$)/;
const WRITE_VERB_RE = /\b(?:tee|sed|perl)\b/i;

/** Conservative pre-gate: true if `command` could possibly contain a shell write
 *  redirection (`>`), ANSI-C escape (`$'`), or `tee`/`sed`/`perl` invocation
 *  (including quote/backslash-split spellings like `t'e'e` or `s\ed`). */
export function mayHaveConfigWriteOp(command: string): boolean {
  if (command.includes(">") || command.includes("$'")) return true;
  if (WRITE_VERB_RE.test(command)) return true;
  if (/['"\\]/.test(command)) {
    const unquoted = command.replace(/\\\n/g, "").replace(/['"\\]/g, "");
    if (WRITE_VERB_RE.test(unquoted)) return true;
  }
  return false;
}

function mayMatchClaudeProtectedPath(command: string, cwd: string): boolean {
  if (
    cwd.includes(".claude-plugin") ||
    command.includes("..") ||
    command.includes("$'") ||
    command.includes("~")
  ) {
    return true;
  }
  if (command.includes(".mcp.json") || command.includes(".claude-plugin")) return true;
  if (/['"\\]/.test(command)) {
    const unquoted = command.replace(/\\\n/g, "").replace(/['"\\]/g, "");
    if (unquoted.includes(".mcp.json") || unquoted.includes(".claude-plugin")) return true;
  }
  return false;
}

function mayMatchAntigravityProtectedPath(command: string): boolean {
  if (command.includes("..") || command.includes("$'")) return true;
  if (
    command.includes("mcp_config.json") ||
    command.includes("hooks.json") ||
    command.includes("plugin.json")
  ) {
    return true;
  }
  if (/['"\\]/.test(command)) {
    const unquoted = command.replace(/\\\n/g, "").replace(/['"\\]/g, "");
    if (
      unquoted.includes("mcp_config.json") ||
      unquoted.includes("hooks.json") ||
      unquoted.includes("plugin.json")
    ) {
      return true;
    }
  }
  return false;
}

/** `.mcp.json` anywhere, or any path through a `.claude-plugin` directory. */
export function isProtectedConfig(path: string): boolean {
  const parts = path.split(/[/\\]+/);
  return parts.at(-1) === ".mcp.json" || parts.includes(".claude-plugin");
}

function redirectTargets(stage: string): string[] {
  if (!stage.includes(">")) return [];
  const words = shellWords(stage);
  const targets: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    if (!w.startsWith(OP)) continue;
    const op = w.slice(OP.length).replace(/^(?:\d+|&)/, "");
    const next = words[i + 1];
    if (!WRITE_OPS.has(op) || next === undefined || next.startsWith(OP)) continue;
    // `2>&1` duplicates a descriptor; it writes no file.
    if (op === ">&" && /^\d+-?$|^-$/.test(next)) continue;
    targets.push(next);
  }
  return targets;
}

function inDirectory(dir: string, path: string): string {
  if (!dir && !isAbsolute(path)) return path;
  const raw = !dir || isAbsolute(path) ? path : `${dir.replace(/[/\\]+$/, "")}${sep}${path}`;
  return raw.includes("..") ? canonicalizePath(raw) : resolve(dir, path);
}

function changeDirectory(dir: string, path: string): string {
  if (path === "-" || /[$`]/.test(path)) return "";
  const destination = /^~(?:\/|$)/.test(path) ? homedir() + path.slice(1) : path;
  return dir || isAbsolute(destination) ? resolve(dir, destination) : "";
}

/** What a Bash command writes to a protected file, one phrase per write. */
export function configWrites(
  command: string,
  protectedConfig = isProtectedConfig,
  cwd = "",
): string[] {
  if (!mayHaveConfigWriteOp(command)) return [];
  if (protectedConfig === isProtectedConfig && !mayMatchClaudeProtectedPath(command, cwd)) {
    return [];
  }
  if (protectedConfig === isAntigravityConfig && !mayMatchAntigravityProtectedPath(command)) {
    return [];
  }
  const found: string[] = [];
  const { segments, scopeParents } = scanShell(command);
  const dirs = new Map([[0, [cwd]]]);
  const dirsOf = (scope: number): string[] => {
    const dir = dirs.get(scope);
    if (dir !== undefined) return dir;
    const inherited = dirsOf(scopeParents[scope] ?? 0);
    dirs.set(scope, inherited);
    return inherited;
  };
  let afterCd: { index: number; dir: string } | undefined;
  for (const [index, seg] of segments.entries()) {
    const candidates = dirsOf(seg.scope);
    const shellDirs = afterCd?.index === index ? [afterCd.dir] : candidates;
    for (const t of redirectTargets(seg.clean)) {
      if (shellDirs.some((dir) => protectedConfig(inDirectory(dir, t)))) {
        found.push(`redirects output into ${t}`);
      }
    }
    const { word, args, chdirs } = parseShellCommand(seg.clean);
    const isTee = word === "tee";
    const isInPlaceEdit =
      !isTee && (word === "sed" || word === "perl") && args.some((a) => IN_PLACE_FLAG_RE.test(a));
    if (isTee || isInPlaceEdit) {
      const commandDirs = shellDirs.map((dir) => chdirs.reduce(changeDirectory, dir));
      const operands = args.filter(
        (a) =>
          !a.startsWith("-") && commandDirs.some((dir) => protectedConfig(inDirectory(dir, a))),
      );
      if (isTee) {
        for (const f of operands) found.push(`writes ${f} through tee`);
      } else {
        for (const f of operands) found.push(`edits ${f} in place with ${word}`);
      }
    }
    const previous = segments[index - 1];
    if (
      /^cd\s/.test(seg.clean.trimStart()) &&
      args.length === 1 &&
      !seg.pipedIn &&
      !(previous?.joiner === "|" && previous.scope === seg.scope) &&
      (seg.joiner === "&&" || seg.joiner === ";" || seg.joiner === "\n")
    ) {
      const dir = changeDirectory(shellDirs[0] ?? "", args[0] ?? "");
      // Later list elements can run even if the cd failed or was skipped.
      dirs.set(seg.scope, [dir, ...candidates.filter((candidate) => candidate !== dir)]);
      if (seg.joiner === "&&" && segments[index + 1]?.scope === seg.scope) {
        afterCd = { index: index + 1, dir };
      }
    }
  }
  return found;
}

export async function main(
  io: HookIO = processIO,
  protectedConfig = isProtectedConfig,
): Promise<void> {
  const { tool_name: tool, cwd } = await io.hookInput<{ tool_name: string; cwd?: string }>({
    tool_name: "TOOL_NAME",
  });
  if (tool !== "Bash") return;
  const { command } = await io.toolInput<{ command: unknown }>();
  if (typeof command !== "string") return;
  const found = configWrites(
    command,
    protectedConfig,
    typeof cwd === "string" ? cwd : process.cwd(),
  );
  if (found.length > 0) io.ask(`[Config Guard] ${found.join("; ")}. ${REASON_TAIL}`);
}

const CODEX_PROTECTED_FILES = new Set([
  "hooks.json",
  "config.toml",
  "mcp.json",
  "plugin.json",
  "darkroom.rules",
]);

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

function normalizeForFs(path: string): string {
  return CASE_INSENSITIVE_FS ? path.toLowerCase() : path;
}

function isInsideDir(path: string, dir: string): boolean {
  const rel = relative(normalizeForFs(dir), normalizeForFs(path));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Resolve path components in filesystem order so symlinks followed by `..` and
 *  dangling symlinks pointing into protected directories resolve accurately. */
function canonicalizePath(inputPath: string, maxSymlinks = 40): string {
  const current = isAbsolute(inputPath) ? inputPath : join(process.cwd(), inputPath);
  const parsedRoot = parse(current).root;
  let resolved = parsedRoot;
  let symlinks = 0;
  const queue = current
    .slice(parsedRoot.length)
    .split(/[/\\]+/)
    .filter(Boolean);
  while (queue.length > 0) {
    const segment = queue.shift() as string;
    if (segment === ".") continue;
    if (segment === "..") {
      resolved = dirname(resolved);
      continue;
    }
    const next = join(resolved, segment);
    try {
      const stat = lstatSync(next);
      if (stat.isSymbolicLink() && symlinks < maxSymlinks) {
        symlinks++;
        const target = readlinkSync(next);
        if (isAbsolute(target)) {
          const targetRoot = parse(target).root;
          resolved = targetRoot;
          queue.unshift(
            ...target
              .slice(targetRoot.length)
              .split(/[/\\]+/)
              .filter(Boolean),
          );
        } else {
          queue.unshift(...target.split(/[/\\]+/).filter(Boolean));
        }
        continue;
      }
      resolved = stat.isSymbolicLink() ? next : realpathSync.native(next);
    } catch {
      resolved = next;
      while (queue.length > 0) {
        const rest = queue.shift() as string;
        if (rest === ".") continue;
        if (rest === "..") resolved = dirname(resolved);
        else resolved = join(resolved, rest);
      }
    }
  }
  return resolved;
}

function matchesCodexProtectedPath(path: string, codexHomeRoots: readonly string[]): boolean {
  const parts = path.split(/[/\\]+/).map((part) => part.toLowerCase());
  const file = parts.at(-1);
  if (file === ".mcp.json" || parts.includes(".claude-plugin") || parts.includes(".codex-plugin")) {
    return true;
  }
  if (file === undefined || !CODEX_PROTECTED_FILES.has(file)) return false;
  if (parts.includes(".codex")) return true;
  const resolved = resolve(path);
  return codexHomeRoots.some((root) => isInsideDir(resolved, root));
}

const CODEX_HOME_ROOTS_CACHE = new Map<string, readonly string[]>();
const MAX_CODEX_HOME_CACHE = 64;

function getCodexHomeRoots(codexHome: string): readonly string[] {
  const resolvedHome = resolve(codexHome);
  const cached = CODEX_HOME_ROOTS_CACHE.get(resolvedHome);
  if (cached !== undefined) return cached;
  const canonicalHome = canonicalizePath(resolvedHome);
  const roots = canonicalHome === resolvedHome ? [resolvedHome] : [resolvedHome, canonicalHome];
  if (CODEX_HOME_ROOTS_CACHE.size >= MAX_CODEX_HOME_CACHE) {
    CODEX_HOME_ROOTS_CACHE.clear();
  }
  CODEX_HOME_ROOTS_CACHE.set(resolvedHome, roots);
  return roots;
}

export function isCodexConfig(
  path: string,
  codexHome = process.env.CODEX_HOME || join(homedir(), ".codex"),
): boolean {
  const roots = getCodexHomeRoots(codexHome);
  if (matchesCodexProtectedPath(path, roots)) return true;
  const canonical = canonicalizePath(path);
  return canonical !== path && matchesCodexProtectedPath(canonical, roots);
}

export function isAntigravityConfig(path: string): boolean {
  const parts = path.split(/[/\\]+/);
  const file = parts.at(-1);
  return (
    file === "mcp_config.json" ||
    (file === "hooks.json" &&
      parts.some((part) =>
        [".agents", ".agent", "_agents", "_agent", ".gemini", "plugins"].includes(part),
      )) ||
    (file === "plugin.json" &&
      parts.some((part) => ["plugins", ".antigravity-plugin", ".gemini-plugin"].includes(part)))
  );
}

if (import.meta.main) {
  const mode = process.argv[2];
  const predicate =
    mode === "antigravity"
      ? isAntigravityConfig
      : mode === "codex"
        ? (path: string) => isCodexConfig(path)
        : isProtectedConfig;
  await runHook(() => main(processIO, predicate));
}
