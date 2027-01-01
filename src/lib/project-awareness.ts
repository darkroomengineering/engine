// Surface local project standards + git context at session start.
// Keep output tight — this runs on every SessionStart and occupies Claude's context.

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { runGit } from "./git.ts";

async function gitRoot(cwd: string): Promise<string> {
  return runGit(["rev-parse", "--show-toplevel"], { cwd });
}

async function countMd(dir: string): Promise<number> {
  try {
    const entries = await readdir(dir);
    return entries.filter((e) => e.endsWith(".md")).length;
  } catch {
    return 0;
  }
}

const CLAUDE_SUBDIRS = ["agents", "skills", "hooks", "commands", "rules"] as const;

async function localClaudeSubdirs(gitDir: string): Promise<string[]> {
  const base = join(gitDir, ".claude");
  const checks = await Promise.all(
    CLAUDE_SUBDIRS.map(async (sub) => {
      try {
        return (await stat(join(base, sub))).isDirectory() ? sub : null;
      } catch {
        return null;
      }
    }),
  );
  return checks.filter((sub): sub is (typeof CLAUDE_SUBDIRS)[number] => sub !== null);
}

export async function projectAwareness(cwd: string): Promise<string[]> {
  // Launch all three git queries concurrently from cwd instead of gating
  // branch/log behind rev-parse.
  const [root, branch, log] = await Promise.all([
    gitRoot(cwd),
    runGit(["branch", "--show-current"], { cwd }),
    runGit(["log", "--oneline", "-3"], { cwd }),
  ]);
  if (!root) return [];

  const [rulesCount, localSubdirs] = await Promise.all([
    countMd(join(root, "rules")),
    localClaudeSubdirs(root),
  ]);

  // Instruction files are the context-report plugin's job: it reads the list
  // the engine actually loaded (prompt.context), @ imports and the native
  // AGENTS.md read included, so nothing here guesses from the filesystem.
  const standards: string[] = [];
  if (rulesCount > 0) standards.push(`rules/ (${rulesCount})`);
  if (localSubdirs.length > 0) standards.push(`.claude/{${localSubdirs.join(",")}}`);

  const lines: string[] = [];
  lines.push("");
  lines.push("PROJECT CONTEXT");
  lines.push("------------------------------------");
  if (branch) lines.push(`Branch: ${branch}`);
  if (standards.length > 0) lines.push(`Standards: ${standards.join(" · ")}`);
  if (log) {
    lines.push("Recent commits:");
    for (const l of log.split("\n")) lines.push(`  ${l}`);
  }
  lines.push("------------------------------------");
  return lines;
}
