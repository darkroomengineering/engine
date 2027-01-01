#!/usr/bin/env bun
// Unified Handoff — port of scripts/handoff.sh. Creates/resumes session state
// at ~/.claude/handoffs/<project>/{handoff_TIMESTAMP.json,handoff_TIMESTAMP.md,latest.*}.
//
// Usage:
//   handoff.ts create [--summary "text"]
//   handoff.ts resume [id]
//   handoff.ts list
//   handoff.ts clean [keep]

import { createHash } from "node:crypto";
import { existsSync, readFileSync, type Stats } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, join, sep } from "node:path";
import {
  listArtifacts,
  pointLatest,
  pruneArtifacts,
  readLatestTarget,
  resolveArtifact,
  timestampId,
} from "../lib/artifact-store.ts";
import { getProjectName, runGit, runProcessFull } from "../lib/git.ts";
import { parseIntArg } from "../lib/hook-config.ts";
import { readHookInput } from "../lib/hook-runtime.ts";
import { claudePath, isoNow, mapConcurrent } from "../lib/platform.ts";
import { readDigest, toProjectRelative } from "../lib/session-ledger.ts";

/** Value of a `--flag value` pair, or "" when absent. */
function argValue(args: string[], flag: string): string {
  const i = args.indexOf(flag);
  return i === -1 ? "" : (args[i + 1] ?? "");
}

// Pre-per-project-scoping global directory. Kept as a one-time READ fallback
// (see resolveHandoffDir) so handoffs saved before this migration remain
// resumable — new handoffs are always written to the project-scoped dir.
const LEGACY_HANDOFF_DIR = claudePath("handoffs");

const RESOLVE_SPEC = {
  latestLink: "latest.md",
  idToName: (id: string) => `handoff_${id}.md`,
};

async function projectHandoffDir(): Promise<string> {
  const project = await getProjectName();
  return claudePath("handoffs", project);
}

/**
 * Directory to READ handoffs from: the project-scoped store if it exists,
 * else (migration path) the legacy global directory — so handoffs written
 * before per-project scoping remain resumable. Falls back exactly once; all
 * writes go to the project-scoped dir regardless of this fallback.
 */
async function resolveHandoffDir(): Promise<string> {
  const dir = await projectHandoffDir();
  if (existsSync(dir)) return dir;
  return existsSync(LEGACY_HANDOFF_DIR) ? LEGACY_HANDOFF_DIR : dir;
}

const IO_CONCURRENCY = 32;
const MAX_STAGE_PATHSPECS = 500;
const MAX_STAGE_ARGS_BYTES = 64 * 1024;
const EMPTY_BUF = Buffer.alloc(0);
const CLEAN_TREE_FINGERPRINT = createHash("sha256").update("\0staged-end\0").digest("hex");

/**
 * True when `file` is a regular file (not a symlink) whose resolved path sits
 * inside `dir`. Handoff content is untrusted data on resume, so discovery and
 * loading refuse anything that could point outside the handoff directory.
 */
async function isContainedRegularFile(
  dir: string,
  file: string,
  cachedRoot?: string,
): Promise<boolean> {
  try {
    if (!(await lstat(file)).isFile()) return false;
    const root = cachedRoot ?? (await realpath(dir));
    return (await realpath(file)).startsWith(root + sep);
  } catch {
    return false;
  }
}

interface SafeHandoffEntry {
  readonly name: string;
  readonly mtimeMs: number;
}

async function listSafeHandoffsWithStat(dir: string): Promise<SafeHandoffEntry[]> {
  const names = await listArtifacts(dir, /^handoff_.*\.md$/);
  if (names.length === 0) return [];
  const root = await realpath(dir).catch(() => null);
  if (!root) return [];
  const prefix = root + sep;
  const checked = await mapConcurrent(names, IO_CONCURRENCY, async (name) => {
    const file = join(dir, name);
    try {
      const st = await lstat(file);
      if (!st.isFile()) return null;
      if (!(await realpath(file)).startsWith(prefix)) return null;
      return { name, mtimeMs: st.mtimeMs };
    } catch {
      return null;
    }
  });
  return checked.filter((entry): entry is SafeHandoffEntry => entry !== null);
}

/** HEAD plus a fingerprint of everything uncommitted, taken when a handoff is written. */
export interface TreeState {
  head: string;
  /** sha256 over the staged diff, the unstaged diff, then each untracked path and its content. */
  fingerprint: string;
  /** Content digest per dirty or untracked path. Only names what changed on resume. */
  paths: Record<string, string>;
}

const SHA1_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
// SHORTCUT: untracked content past this total is not hashed, and the handoff records
// no fingerprint.
// ceiling: 64 MiB read on the PreCompact hook
// upgrade: hash in a worker when resumes report "no fingerprint recorded" on normal-sized repos
const MAX_UNTRACKED_BYTES = 64 * 1024 * 1024;

/** Raw stdout of `git -C root …`, or null on any failure, so truncated output is never hashed. */
async function gitBytes(root: string, args: string[]): Promise<Buffer | null> {
  const proc = Bun.spawn(["git", "-C", root, ...args], {
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
    timeout: 15_000,
    killSignal: "SIGKILL",
  });
  const out = Buffer.from(await new Response(proc.stdout).arrayBuffer());
  return (await proc.exited) === 0 && proc.signalCode === null ? out : null;
}

const nulList = (buf: Buffer) => buf.toString("utf8").split("\0").filter(Boolean);
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/** Bytes that stand for `path` in the working tree; a symlink stands for its target. */
async function pathContent(path: string, preloadedStat?: Stats | null): Promise<Buffer> {
  try {
    const st = preloadedStat === undefined ? await lstat(path) : preloadedStat;
    if (!st) return Buffer.from("missing");
    if (st.isSymbolicLink()) return Buffer.from(`symlink:${await readlink(path)}`);
    if (st.isFile()) return await readFile(path);
    return Buffer.from(st.isDirectory() ? "directory" : "special");
  } catch {
    return Buffer.from("missing");
  }
}

interface ParsedStatus {
  hasStaged: boolean;
  hasUnstaged: boolean;
  hasUntracked: boolean;
  needsNameOnly: boolean;
  needsLsOthers: boolean;
  stagedPaths: string[];
  unstagedPaths: string[];
  untrackedPaths: string[];
  trackedCandidates: Set<string>;
}

function parsePorcelainZ(buf: Buffer): ParsedStatus {
  let hasStaged = false;
  let hasUnstaged = false;
  let hasUntracked = false;
  let needsNameOnly = false;
  let needsLsOthers = false;
  const stagedPaths: string[] = [];
  const unstagedPaths: string[] = [];
  const untrackedPaths: string[] = [];
  const trackedCandidates = new Set<string>();
  const parts = buf.toString("utf8").split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0] ?? " ";
    const y = entry[1] ?? " ";
    const path = entry.slice(3);
    if (x === "?" && y === "?") {
      hasUntracked = true;
      if (path.endsWith("/")) needsLsOthers = true;
      else untrackedPaths.push(path);
      continue;
    }
    if (x === "!" && y === "!") continue;
    if (x !== " ") {
      hasStaged = true;
      stagedPaths.push(path);
    }
    if (y !== " ") {
      hasUnstaged = true;
      unstagedPaths.push(path);
    }
    if (
      x === "R" ||
      x === "C" ||
      y === "R" ||
      y === "C" ||
      x === "U" ||
      y === "U" ||
      (x === "A" && y === "A") ||
      (x === "D" && y === "D")
    ) {
      needsNameOnly = true;
    }
    trackedCandidates.add(path);
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const origPath = parts[++i];
      if (origPath) trackedCandidates.add(origPath);
    }
  }
  return {
    hasStaged,
    hasUnstaged,
    hasUntracked,
    needsNameOnly,
    needsLsOthers,
    stagedPaths,
    unstagedPaths,
    untrackedPaths,
    trackedCandidates,
  };
}

function parseIndexEntries(buf: Buffer, target: Map<string, string>): void {
  for (const line of nulList(buf)) {
    const tab = line.indexOf("\t");
    if (tab > 0) target.set(line.slice(tab + 1), line.slice(0, tab));
  }
}

async function readIndexStage(root: string, paths: string[]): Promise<Buffer | null> {
  if (paths.length === 0) return EMPTY_BUF;
  let totalBytes = 0;
  for (const p of paths) totalBytes += Buffer.byteLength(p) + 1;
  if (paths.length <= MAX_STAGE_PATHSPECS && totalBytes <= MAX_STAGE_ARGS_BYTES) {
    return gitBytes(root, ["--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...paths]);
  }
  return gitBytes(root, ["ls-files", "--stage", "-z"]);
}

/** Null outside a repo, before the first commit, or when the tree is too large to hash. */
export async function readTreeState(root: string): Promise<TreeState | null> {
  if (!root) return null;
  // Probe HEAD and porcelain status first so clean trees skip all diff/index dumps
  // and dirty trees only query git for the subsets that actually changed.
  const [headOut, statusOut] = await Promise.all([
    gitBytes(root, ["rev-parse", "--verify", "HEAD"]),
    gitBytes(root, ["status", "--porcelain=v1", "-z", "-uall"]),
  ]);
  if (!headOut || !statusOut) return null;
  const head = headOut.toString("utf8").trim();
  if (!SHA1_RE.test(head)) return null;

  if (statusOut.length === 0) {
    return { head, fingerprint: CLEAN_TREE_FINGERPRINT, paths: {} };
  }

  const parsed = parsePorcelainZ(statusOut);
  const candidateList = [...parsed.trackedCandidates];
  // Staged and unstaged diffs are hashed apart: `git diff HEAD` alone misses a staged
  // change whose working file was restored to HEAD.
  const [staged, unstaged, untrackedOut, stagedNames, unstagedNames, index] = await Promise.all([
    parsed.hasStaged
      ? gitBytes(root, ["diff", "--binary", "--cached"])
      : Promise.resolve(EMPTY_BUF),
    parsed.hasUnstaged ? gitBytes(root, ["diff", "--binary"]) : Promise.resolve(EMPTY_BUF),
    parsed.hasUntracked && parsed.needsLsOthers
      ? gitBytes(root, ["ls-files", "--others", "--exclude-standard", "-z"])
      : Promise.resolve(EMPTY_BUF),
    parsed.hasStaged && parsed.needsNameOnly
      ? gitBytes(root, ["diff", "--cached", "--name-only", "-z"])
      : Promise.resolve(EMPTY_BUF),
    parsed.hasUnstaged && parsed.needsNameOnly
      ? gitBytes(root, ["diff", "--name-only", "-z"])
      : Promise.resolve(EMPTY_BUF),
    readIndexStage(root, candidateList),
  ]);
  if (!staged || !unstaged || !untrackedOut || !stagedNames || !unstagedNames || !index) {
    return null;
  }

  const untracked = (
    parsed.hasUntracked && parsed.needsLsOthers ? nulList(untrackedOut) : parsed.untrackedPaths
  ).sort();
  const untrackedStats = new Map<string, Stats | null>();
  if (untracked.length > 0) {
    const statResults = await mapConcurrent(untracked, IO_CONCURRENCY, (p) =>
      lstat(join(root, p)).catch(() => null),
    );
    let totalUntrackedBytes = 0;
    for (let i = 0; i < untracked.length; i++) {
      const p = untracked[i] as string;
      const st = statResults[i] ?? null;
      untrackedStats.set(p, st);
      totalUntrackedBytes += st ? st.size : 0;
    }
    if (totalUntrackedBytes > MAX_UNTRACKED_BYTES) return null;
  }

  const indexEntry = new Map<string, string>();
  parseIndexEntries(index, indexEntry);

  const stagedList =
    parsed.hasStaged && parsed.needsNameOnly ? nulList(stagedNames) : parsed.stagedPaths;
  const unstagedList =
    parsed.hasUnstaged && parsed.needsNameOnly ? nulList(unstagedNames) : parsed.unstagedPaths;
  const missingIndexPaths = [...new Set([...stagedList, ...unstagedList])].filter(
    (p) => !parsed.trackedCandidates.has(p),
  );
  if (missingIndexPaths.length > 0) {
    const extraIndex = await readIndexStage(root, missingIndexPaths);
    if (!extraIndex) return null;
    parseIndexEntries(extraIndex, indexEntry);
  }

  const allDirty = [...new Set([...stagedList, ...unstagedList, ...untracked])];
  const contentEntries = await mapConcurrent(allDirty, IO_CONCURRENCY, async (p) => {
    const work = await pathContent(join(root, p), untrackedStats.get(p));
    return [
      p,
      Buffer.concat([Buffer.from(`${indexEntry.get(p) ?? "unindexed"}\0`), work]),
    ] as const;
  });
  const contents = new Map<string, Buffer>(contentEntries);

  const hash = createHash("sha256").update(staged).update("\0staged-end\0").update(unstaged);
  for (const p of untracked) {
    hash.update(`\0${p}\0`);
    hash.update(contents.get(p) ?? "");
  }
  const paths: Record<string, string> = {};
  for (const [p, content] of [...contents].sort(([a], [b]) => a.localeCompare(b))) {
    paths[p] = sha256(content);
  }
  return { head, fingerprint: hash.digest("hex"), paths };
}

/**
 * One line comparing the repo now with the HEAD and fingerprint a handoff recorded,
 * plus the changed paths when the tree changed. The recorded values come from an
 * untrusted file, so each one is shape-checked before it reaches a git argument.
 */
async function compareWithHandoff(dir: string, mdFile: string): Promise<string[]> {
  const jsonFile = mdFile.replace(/\.md$/, ".json");
  let recorded: { head?: unknown; treeFingerprint?: unknown; treePaths?: unknown } = {};
  if (await isContainedRegularFile(dir, jsonFile)) {
    try {
      const parsed = JSON.parse(readFileSync(jsonFile, "utf8")) as { git?: typeof recorded };
      recorded = parsed?.git ?? {};
    } catch {
      // Unparseable JSON is the same as no record.
    }
  }
  const oldHead = typeof recorded.head === "string" ? recorded.head : "";
  const oldFp = typeof recorded.treeFingerprint === "string" ? recorded.treeFingerprint : "";
  if (!SHA1_RE.test(oldHead) || !SHA256_RE.test(oldFp)) return ["no fingerprint recorded"];

  const now = await readTreeState(await runGit(["rev-parse", "--show-toplevel"]));
  if (!now) return ["current tree could not be read, so it was not compared"];

  if (now.head !== oldHead) {
    const range = `${oldHead.slice(0, 12)}..${now.head.slice(0, 12)}`;
    const count = await runGit(["rev-list", "--count", `${oldHead}..${now.head}`]);
    if (!/^\d+$/.test(count)) {
      return [`HEAD moved: ${range} (the recorded HEAD is not in this repository)`];
    }
    const commits = `${count} commit${count === "1" ? "" : "s"}`;
    const ancestor = await runProcessFull("git", [
      "merge-base",
      "--is-ancestor",
      oldHead,
      now.head,
    ]);
    return ancestor.exit === 0
      ? [`HEAD moved: ${range} (${commits})`]
      : [
          `HEAD moved: ${range} (${commits}; the recorded HEAD is not an ancestor, history was rewritten)`,
        ];
  }
  if (now.fingerprint === oldFp) return ["unchanged since handoff"];

  const oldPaths =
    recorded.treePaths && typeof recorded.treePaths === "object"
      ? (recorded.treePaths as Record<string, unknown>)
      : {};
  const changed = [...new Set([...Object.keys(oldPaths), ...Object.keys(now.paths)])]
    .filter((p) => oldPaths[p] !== now.paths[p])
    .sort();
  return ["working tree changed since handoff", ...changed.map((p) => `  - ${p}`)];
}

export async function cmdCreate(args: string[]): Promise<void> {
  const flagIdx = args.findIndex((a) => a === "--summary" || a === "--message" || a === "-m");
  if (flagIdx !== -1 && args[flagIdx + 1] === undefined) {
    console.error(`Error: ${args[flagIdx]} requires a value`);
    process.exit(1);
  }
  const summary = flagIdx === -1 ? "" : (args[flagIdx + 1] ?? "");
  // No --summary means this is the hook-driven path (PreCompact/SessionEnd
  // call `create` with no flags) — mark the record so a reader can tell an
  // unattended auto-save from a deliberate manual one.
  const source = summary ? "manual" : "auto";

  // Hook metadata arrives on stdin, and ONLY when --from-hook is passed.
  // Reading stdin unconditionally would hang a manual `handoff.ts create` at
  // an interactive terminal, so the hook opts in explicitly. --session-id is
  // the same information by flag, for tests and manual reproduction.
  const sessionIdArg = argValue(args, "--session-id");
  let sessionId = sessionIdArg;
  let trigger = argValue(args, "--trigger");
  if (args.includes("--from-hook")) {
    const hook = await readHookInput<{ session_id: string; trigger: string }>({
      session_id: "CLAUDE_SESSION_ID",
    });
    if (!sessionId && typeof hook.session_id === "string") sessionId = hook.session_id;
    if (!trigger && typeof hook.trigger === "string") trigger = hook.trigger;
  }

  const projectDir = process.cwd();
  const projectName = basename(projectDir);
  // Resolve repo toplevel once so project scoping, git probing, and tree
  // fingerprinting share the same lookup without duplicate rev-parse spawns.
  const repoRoot = await runGit(["rev-parse", "--show-toplevel"]);
  const handoffDir = claudePath("handoffs", repoRoot ? basename(repoRoot) : projectName);
  await mkdir(handoffDir, { recursive: true });

  // 5-second cooldown to suppress duplicate fires.
  const latestJson = join(handoffDir, "latest.json");
  if (existsSync(latestJson)) {
    try {
      const st = await stat(latestJson);
      const age = (Date.now() - st.mtimeMs) / 1000;
      if (age < 5) {
        console.log("");
        console.log("HANDOFF SKIPPED (cooldown)");
        console.log("------------------------------------");
        console.log(`Last handoff was ${age.toFixed(0)}s ago (< 5s cooldown).`);
        console.log("------------------------------------");
        return;
      }
    } catch {
      // ignore
    }
  }

  const ts = timestampId("", "_");
  const handoffJson = join(handoffDir, `handoff_${ts}.json`);
  const handoffMd = join(handoffDir, `handoff_${ts}.md`);

  let gitBranch = "";
  let gitStatus = "";
  let recentCommits: string[] = [];
  const inGitRepo = Boolean(repoRoot) || Boolean(await runGit(["rev-parse", "--git-dir"]));
  const [gitDetails, digest, tree] = await Promise.all([
    inGitRepo
      ? Promise.all([
          runGit(["branch", "--show-current"]),
          // runGit trims the WHOLE output, which would eat the leading space off
          // the first porcelain line (format is `XY path`, and X is often a
          // literal space) — that shifts every downstream fixed-offset slice by
          // one character on just the first entry. runProcessFull leaves stdout
          // untouched, so the two-char status prefix stays a stable width.
          runProcessFull("git", ["status", "--porcelain"]),
          runGit(["log", "-3", "--pretty=%s"]),
        ])
      : Promise.resolve(null),
    readDigest(sessionId),
    readTreeState(repoRoot),
  ]);
  if (gitDetails) {
    const [branchOut, statusRes, logOut] = gitDetails;
    gitBranch = branchOut;
    gitStatus = statusRes.stdout.split("\n").filter(Boolean).slice(0, 20).join("\n");
    recentCommits = logOut ? logOut.split("\n").filter(Boolean) : [];
  }
  const gitFiles = gitStatus
    ? gitStatus
        .split("\n")
        .filter(Boolean)
        .map((line) => line.slice(3).trim())
    : [];
  const pendingChanges = gitFiles.length;

  // The session ledger is the only record of files that were edited AND
  // committed during this session — `git status` has already forgotten them.
  // Ledger paths are absolute; relativize against the repo toplevel so they
  // are directly comparable with porcelain output (always repo-root-relative).
  const ledgerChanged = toProjectRelative(digest.changes, repoRoot);
  const ledgerRead = toProjectRelative(digest.reads, repoRoot);

  // Key Files is the union: what is dirty right now, plus what this session is
  // observed to have changed. Order puts still-dirty files first, since those
  // are what a resuming reader has to deal with immediately.
  const modifiedFiles = [...new Set([...gitFiles, ...ledgerChanged])];

  // Best-effort content for the automatic (no --summary) path: everything
  // that CAN be derived from git without a transcript is populated here
  // (branch, modified files, recent commits, project root). activeTodos and
  // currentTask genuinely can't be derived from git state alone, so they stay
  // empty placeholders regardless of `source` — that's an honest limitation,
  // not a bug (see skills/handoff/SKILL.md "What Gets Saved").
  const json = {
    timestamp: isoNow(),
    project: { name: projectName, path: projectDir },
    git: {
      branch: gitBranch,
      pendingChanges,
      head: tree?.head,
      treeFingerprint: tree?.fingerprint,
      treePaths: tree?.paths,
    },
    context: { summary, activeTodos: [], keyFiles: modifiedFiles, currentTask: "" },
    recentCommits,
    notes: "",
    source,
    // Provenance — how PostCompact finds THIS handoff to backfill later.
    sessionId,
    trigger,
    // Mechanically observed, kept separate from anything model-derived: these
    // are paths a tool actually touched and errors a tool actually returned.
    // `context.summary` is the only field that carries intent or rationale.
    artifacts: {
      filesModified: ledgerChanged,
      filesRead: ledgerRead,
      toolFailures: digest.failures,
    },
  };
  await writeFile(handoffJson, `${JSON.stringify(json, null, 2)}\n`);

  const keyFilesSection = modifiedFiles.length
    ? modifiedFiles.map((f) => `- ${f}`).join("\n")
    : "<!-- No uncommitted changes at save time -->";
  const recentCommitsSection = recentCommits.length
    ? recentCommits.map((c) => `- ${c}`).join("\n")
    : "<!-- No commits found -->";
  const bullets = (items: string[], empty: string) =>
    items.length ? items.map((f) => `- ${f}`).join("\n") : empty;
  const filesModifiedSection = bullets(
    ledgerChanged,
    "<!-- No file changes observed this session -->",
  );
  const filesReadSection = bullets(ledgerRead, "<!-- No file reads observed this session -->");
  const toolFailuresSection = digest.failures.length
    ? digest.failures.map((f) => `- \`${f.tool}\`: ${f.error}`).join("\n")
    : "<!-- No tool failures observed this session -->";

  const md = `# Session Handoff - ${ts}

## Project
- **Name:** ${projectName}
- **Path:** ${projectDir}
- **Branch:** ${gitBranch}
- **Source:** ${source}${source === "auto" ? " (hook-triggered, no --summary)" : ""}${tree ? `\n- **HEAD:** ${tree.head}\n- **Tree:** ${tree.fingerprint.slice(0, 16)}` : ""}

## Pending Changes
\`\`\`
${gitStatus}
\`\`\`

## Session Summary
${summary || "<!-- Add summary of what was accomplished -->"}

## Active Todos
<!-- List any incomplete tasks -->

## Key Files
${keyFilesSection}

## Files Modified
<!-- Observed via the session ledger — survives commits, unlike git status -->
${filesModifiedSection}

## Files Read
${filesReadSection}

## Tool Failures
${toolFailuresSection}

## Recent Commits
${recentCommitsSection}

## Current Task
<!-- Describe what you were working on -->

## Notes for Next Session
<!-- Any important context for resuming -->

---
*Created: ${new Date().toString()}*
*Resume with: \`handoff.ts resume ${ts}\` or \`/resume-handoff ${ts}\`*
`;
  await writeFile(handoffMd, md);

  await Promise.all([
    pointLatest(handoffDir, handoffJson, "latest.json"),
    pointLatest(handoffDir, handoffMd, "latest.md"),
  ]);

  console.log("");
  console.log("HANDOFF CREATED");
  console.log("------------------------------------");
  console.log("");
  console.log("Files:");
  console.log(`   JSON: ${handoffJson}`);
  console.log(`   MD:   ${handoffMd}`);
  console.log("");
  console.log("Resume Command:");
  console.log(`   handoff.ts resume ${ts}`);
  console.log(`   /resume-handoff ${ts}`);
  console.log("");
  console.log("------------------------------------");
}

async function cmdResume(id: string): Promise<number> {
  const dir = await resolveHandoffDir();
  const resolved = await resolveArtifact(dir, id, RESOLVE_SPEC);
  const file = resolved && (await isContainedRegularFile(dir, resolved)) ? resolved : null;
  if (!file) {
    console.log("");
    if (id) {
      console.log("HANDOFF NOT FOUND");
      console.log("------------------------------------");
      console.log(`Handoff '${id}' not found.`);
    } else {
      console.log("NO HANDOFF FOUND");
      console.log("------------------------------------");
      console.log("No previous handoff found.");
    }
    console.log("------------------------------------");
    return 1;
  }
  console.log("");
  console.log(id ? `RESUMING SESSION: ${id}` : "RESUMING LATEST SESSION");
  console.log("------------------------------------");
  const [status, ...changedPaths] = await compareWithHandoff(dir, file);
  console.log(`Since handoff: ${status}`);
  for (const line of changedPaths) console.log(line);
  console.log("");
  console.log(readFileSync(file, "utf8"));
  console.log("");
  console.log("------------------------------------");
  return 0;
}

export async function cmdList(dirOverride?: string): Promise<void> {
  console.log("");
  console.log("AVAILABLE HANDOFFS");
  console.log("------------------------------------");
  console.log("");

  const dir = dirOverride ?? (await resolveHandoffDir());
  if (!existsSync(dir)) {
    console.log("  (no handoffs directory)");
    console.log("------------------------------------");
    return;
  }
  const [latestTarget, entries] = await Promise.all([
    readLatestTarget(dir, "latest.md"),
    listSafeHandoffsWithStat(dir),
  ]);
  const rows = await mapConcurrent(entries, IO_CONCURRENCY, async ({ name, mtimeMs }) => {
    const full = join(dir, name);
    const id = name.replace(/^handoff_|\.md$/g, "");
    const created = new Date(mtimeMs).toISOString().slice(0, 16).replace("T", " ");
    const content = await readFile(full, "utf8").catch(() => "");
    const nameMatch = content.match(/^\s*-\s*\*\*Name:\*\*\s*(.+)$/m);
    const project = nameMatch ? (nameMatch[1] ?? "").trim() : "unknown";
    const marker = name === latestTarget ? " (latest)" : "";
    return `  ${id.padEnd(20)}  ${project.padEnd(20)}  ${created}${marker}`;
  });
  for (const row of rows) console.log(row);
  if (entries.length === 0) console.log("  (no handoffs found)");
  console.log("");
  console.log("------------------------------------");
}

// Prunes both the .json and .md artifact per handoff (cleanupHandoffs in
// session-start.ts already does this on every session start with keep=20 — this is the on-demand equivalent).
// Operates on the project-scoped dir only (the write-side store) — it does not
// reach into the legacy global dir that resolveHandoffDir() falls back to for
// reads.
const DEFAULT_KEEP = 20;

async function cmdClean(keepStr: string): Promise<void> {
  // An explicit "0" must delete everything, not silently revive DEFAULT_KEEP
  // — parseIntArg only falls back on genuine NaN.
  const keep = parseIntArg(keepStr, DEFAULT_KEEP);

  const handoffDir = await projectHandoffDir();
  await mkdir(handoffDir, { recursive: true });

  const [jsonDrop, mdDrop] = await Promise.all([
    pruneArtifacts(handoffDir, /^handoff_.*\.json$/, keep),
    pruneArtifacts(handoffDir, /^handoff_.*\.md$/, keep),
  ]);
  const toDelete = [...jsonDrop, ...mdDrop];

  if (toDelete.length === 0) {
    console.log(`Nothing to clean. (keep: ${keep})`);
    return;
  }
  console.log(`Removing ${toDelete.length} old handoff files (keeping ${keep} of each type)...`);
  await Promise.all(toDelete.map((f) => unlink(f).catch(() => {})));
  console.log("Done.");
}

function cmdHelp(): void {
  console.log("");
  console.log("HANDOFF - Session State Management");
  console.log("------------------------------------");
  console.log("");
  console.log("Usage: handoff.ts <command> [options]");
  console.log("");
  console.log("Commands:");
  console.log(`  create [--summary "text"]  Create a new handoff`);
  console.log("  resume [id]                Resume from a handoff (latest if no id)");
  console.log("  list                       List all available handoffs");
  console.log("  clean [keep]               Remove old handoffs (default: keep 20)");
  console.log("  help                       Show this help");
  console.log("");
  console.log("------------------------------------");
}

if (import.meta.main) {
  const [, , cmd = "help", ...args] = process.argv;
  switch (cmd) {
    case "create":
      await cmdCreate(args);
      break;
    case "resume":
      process.exit(await cmdResume(args[0] ?? ""));
      break;
    case "list":
      await cmdList();
      break;
    case "clean":
      await cmdClean(args[0] ?? "");
      break;
    case "help":
    case "--help":
    case "-h":
      cmdHelp();
      break;
    default:
      console.log(`Unknown command: ${cmd}`);
      console.log("Run 'handoff.ts help' for usage information.");
      process.exit(1);
  }
}
