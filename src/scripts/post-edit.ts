#!/usr/bin/env bun
// PostToolUse Write|Edit hook — auto-format, console.log warning, SwiftLint, review reminder.
// Port of scripts/post-edit.sh.
//
// tool_input.file_path comes via the stdin JSON payload. Never fails the hook: all side effects
// are best-effort.

import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import { resolveEngine } from "../lib/code-intel-engine.ts";
import { type HookIO, processIO } from "../lib/hook-runtime.ts";
import { hasCommand } from "../lib/platform.ts";

const FORMATTABLE = new Set([".ts", ".tsx", ".js", ".jsx", ".json", ".css"]);
const JSTS = new Set([".ts", ".tsx", ".js", ".jsx"]);
const BIOME_CONFIGS = ["biome.json", "biome.jsonc"];
const COMPONENT = new Set([".tsx", ".jsx"]);

// A formatter with no config uses its own defaults, which rewrites every file
// in a repo that formats with something else (oxfmt, Prettier). Only format
// when the file's repo names the formatter: a Biome config, a `[fmt]` table in
// bunfig.toml, or a package script that calls `bun fmt`. The nearest directory
// decides, and a Biome config wins over the other two in the same directory.
export function formatCommand(filePath: string): { cmd: string[]; cwd: string } | null {
  const file = resolve(filePath);
  const biomeDir = configDir(file, BIOME_CONFIGS);
  const cwd = nearestDir(file, (dir) => dir === biomeDir || usesBunFmt(dir));
  if (cwd === null) return null;
  // Relative, because ignore patterns do not match an absolute path that
  // reaches the directory through a symlink.
  const path = relative(cwd, file);
  // The Bun running this hook, because usesBunFmt checks its version and the
  // `bun` on PATH may be an older one.
  const cmd =
    cwd === biomeDir
      ? ["biome", "check", "--write", path]
      : [process.execPath, "fmt", "--no-script", path];
  return { cmd, cwd };
}

function usesBunFmt(dir: string): boolean {
  // An older Bun has no formatter: `bun fmt` runs the package script named fmt.
  if (!Bun.semver.satisfies(Bun.version, ">=1.5.0")) return false;
  try {
    const bunfig = join(dir, "bunfig.toml");
    if (existsSync(bunfig) && /^\s*\[fmt[.\]]/m.test(readFileSync(bunfig, "utf8"))) return true;
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) return false;
    const { scripts } = JSON.parse(readFileSync(manifest, "utf8")) as { scripts?: unknown };
    return Object.values(scripts ?? {}).some((script) => callsBunFmt(String(script)));
  } catch {
    // Unreadable config: it names no formatter.
    return false;
  }
}

/** True when `bun fmt` is one of the commands the script runs, not text in an argument. */
function callsBunFmt(script: string): boolean {
  const unquoted = script.replace(/"[^"]*"|'[^']*'/g, "_");
  return /(?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*bun\s+fmt(?=$|[\s;&|)])/.test(unquoted);
}

/** Nearest directory at or above the file that holds one of `names`, searched up to the repo root. */
export function configDir(filePath: string, names: string[]): string | null {
  return nearestDir(filePath, (dir) => names.some((name) => existsSync(join(dir, name))));
}

function nearestDir(filePath: string, matches: (dir: string) => boolean): string | null {
  let dir = dirname(resolve(filePath));
  while (true) {
    if (matches(dir)) return dir;
    if (existsSync(join(dir, ".git"))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const SWIFTLINT_DEFAULT_CONFIG = join(import.meta.dir, "..", "lib", "swiftlint-default.yml");
const SWIFTLINT_TIMEOUT_MS = 10_000;
const SWIFTLINT_MAX_LINES = 20;

const RUFF_DEFAULT_CONFIG = join(import.meta.dir, "..", "lib", "ruff-default.toml");
const RUFF_TIMEOUT_MS = 10_000;
const RUFF_MAX_LINES = 20;

function hasProjectRuffConfig(filePath: string): string | null {
  let dir = dirname(resolve(filePath));
  while (true) {
    if (existsSync(join(dir, "ruff.toml")) || existsSync(join(dir, ".ruff.toml"))) return dir;
    const pyproj = join(dir, "pyproject.toml");
    if (existsSync(pyproj)) {
      try {
        const text = readFileSync(pyproj, "utf8");
        if (/^\s*\[tool\.ruff(\.|\])/m.test(text)) return dir;
      } catch {
        // Unreadable pyproject.toml: keep walking up.
      }
    }
    if (existsSync(join(dir, ".git"))) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function ruff(filePath: string): Promise<string> {
  const file = resolve(filePath);
  const root = hasProjectRuffConfig(file);
  const config = root ? [] : ["--config", RUFF_DEFAULT_CONFIG];
  const proc = Bun.spawn(
    ["ruff", "check", "--quiet", "--output-format", "concise", "--no-fix", ...config, file],
    {
      cwd: root ?? dirname(file),
      stdout: "pipe",
      stderr: "ignore",
      timeout: RUFF_TIMEOUT_MS,
      killSignal: "SIGKILL",
    },
  );
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (exitCode === 0) return "";
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  if (lines.length <= RUFF_MAX_LINES) return lines.join("\n");
  return `${lines.slice(0, RUFF_MAX_LINES).join("\n")}\n...${lines.length - RUFF_MAX_LINES} more`;
}

// A project's own .swiftlint.yml wins, and SwiftLint runs from its directory so
// the `baseline` and `excluded` paths in it resolve. A repo with no config gets
// the shipped size and force-unwrap limits. SwiftLint lints a file named on the
// command line even when the config excludes it, unless told `--force-exclude`.
async function swiftlint(filePath: string): Promise<string> {
  const file = resolve(filePath);
  const root = configDir(file, [".swiftlint.yml"]);
  const config = root ? [] : ["--config", SWIFTLINT_DEFAULT_CONFIG];
  const proc = Bun.spawn(["swiftlint", "lint", "--quiet", "--force-exclude", ...config, file], {
    cwd: root ?? dirname(file),
    stdout: "pipe",
    stderr: "ignore",
    timeout: SWIFTLINT_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const lines = stdout.split(/\r?\n/).filter(Boolean);
  if (lines.length <= SWIFTLINT_MAX_LINES) return lines.join("\n");
  return `${lines.slice(0, SWIFTLINT_MAX_LINES).join("\n")}\n...${lines.length - SWIFTLINT_MAX_LINES} more`;
}

export async function main(io: HookIO = processIO): Promise<void> {
  const { file_path: filePath = "" } = await io.toolInput<{ file_path: string }>();
  if (!filePath) return;

  const ext = extname(filePath).toLowerCase();

  // 1. Auto-format with the repo's own formatter. Both read their config and
  //    ignore list from the directory they start in.
  const format = FORMATTABLE.has(ext) ? formatCommand(filePath) : null;
  if (format?.cmd[0] && hasCommand(format.cmd[0])) {
    const proc = Bun.spawn(format.cmd, { cwd: format.cwd, stdout: "ignore", stderr: "ignore" });
    await proc.exited;
  }

  // 2. console.log warning for JS/TS files.
  if (JSTS.has(ext) && existsSync(filePath)) {
    try {
      const text = readFileSync(filePath, "utf8");
      const hits: Array<{ line: number; content: string }> = [];
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? "";
        if (/console\.log/.test(line)) {
          hits.push({ line: i + 1, content: line.replace(/^\s+/, "") });
        }
      }
      if (hits.length > 0) {
        process.stderr.write("\n");
        process.stderr.write(`[Hook] console.log found in ${filePath}\n`);
        for (const h of hits) process.stderr.write(`  Line ${h.line}: ${h.content}\n`);
        process.stderr.write("[Hook] Remove before committing\n\n");
      }
    } catch {
      // File disappeared between Edit and read — ignore.
    }
  }

  // 3. Notify the code-intel engine's daemon that this file changed, so indexes
  //    stay fresh without manual warm runs. Only a daemon-backed engine (e.g.
  //    llm-tldr) has a daemon to notify; native-ts has none, so this is skipped.
  //    Fire-and-forget; the daemon may not be running (no daemon = no-op exit).
  const { engine } = await resolveEngine();
  const daemonVerb = engine.cli.verbMap.daemon;
  if (engine.cli.supportsDaemon && daemonVerb && hasCommand(engine.cli.command)) {
    const proc = Bun.spawn([engine.cli.command, daemonVerb, "notify", filePath, "--project", "."], {
      stdout: "ignore",
      stderr: "ignore",
    });
    proc.unref?.();
    void proc.exited.catch(() => {});
  }

  // 4. SwiftLint violations for the edited Swift file.
  if (ext === ".swift" && existsSync(filePath) && hasCommand("swiftlint")) {
    try {
      const violations = await swiftlint(filePath);
      if (violations) io.context("PostToolUse", `[swiftlint]\n${violations}`);
    } catch {
      // SwiftLint failed to start: skip.
    }
  }

  // 5. Ruff violations for the edited Python file.
  if (ext === ".py" && existsSync(filePath) && hasCommand("ruff")) {
    try {
      const violations = await ruff(filePath);
      if (violations) io.context("PostToolUse", `[ruff]\n${violations}`);
    } catch {
      // Ruff failed to start: skip.
    }
  }

  // 5. Auto-review + Visual QA reminder for component files.
  // Plain console.log stdout on a PostToolUse hook never reaches the model
  // (verified against Claude Code 2.1.220 by a headless marker probe,
  // replicated twice — see docs/hooks-reference.md "Sync vs Async Behavior").
  // Emitted via the hookSpecificOutput.additionalContext envelope instead.
  if (COMPONENT.has(ext)) {
    const banner = `[review] ${basename(filePath)} edited: check a11y labels, alt text, 44px targets, transform/opacity-only animation.`;
    io.context("PostToolUse", banner);
  }
}

if (import.meta.main) await main();
