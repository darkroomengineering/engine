#!/usr/bin/env bun
// Claude bash command audit — categorized command analysis.
// Port of scripts/claude-audit.sh. Reads logs at
// ~/.claude/logs/bash-YYYY-MM-DD.log (format: `[HH:MM:SS] [project] command`).
//
// Invoked as a one-shot CLI via `bun run claude-audit`; no hook-protocol concerns.

import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { claudePath, ymd } from "../lib/platform.ts";

const LOG_DIR = claudePath("logs");

// --- Helpers --------------------------------------------------------------

function padBar(val: number, max: number, width = 12): string {
  const filled = max > 0 ? Math.floor((val * width) / max) : 0;
  return "█".repeat(filled).padEnd(width, " ");
}

function padRight(s: string, width: number): string {
  return s.length >= width ? s.slice(0, width) : s + " ".repeat(width - s.length);
}

function classifyBashCommandFallback(c: string): [string, string] {
  if (/^git\b/.test(c)) {
    const sub = c.match(/^git\s+([a-z-]+)/)?.[1] ?? "";
    return ["git", sub];
  }
  if (/^python3?\s+-c\b/.test(c)) return ["python", "inline script"];
  if (/^python3?\s+[^-]/.test(c)) {
    const script = c.match(/^python3?\s+(\S+)/)?.[1] ?? "";
    return ["python", basename(script)];
  }
  if (/^bun\s+run\b/.test(c)) {
    const task = c.match(/^bun run\s+(\S+)/)?.[1] ?? "";
    return ["bun", `run ${task}`];
  }
  if (/^(bunx|npx)\b/.test(c)) {
    const parts = c.split(/\s+/);
    return ["node", `${parts[0] ?? ""} ${parts[1] ?? ""}`];
  }
  if (/^(bun|node|npm)\b/.test(c)) {
    const parts = c.split(/\s+/);
    return ["node", `${parts[0] ?? ""} ${parts[1] ?? ""}`];
  }
  if (/^bash\s+-c\b/.test(c)) return ["bash", "inline script"];
  if (/^bash\s+[^-]/.test(c)) {
    const script = c.match(/^bash\s+(\S+)/)?.[1] ?? "";
    return ["bash", basename(script)];
  }
  if (/^(cat|head|tail|less|more|wc)\b/.test(c)) return ["file", c.split(/\s+/)[0] ?? ""];
  if (/^(ls|tree)\b/.test(c)) return ["file", c.split(/\s+/)[0] ?? ""];
  if (/^(cp|mv|mkdir|touch|chmod|chown)\b/.test(c)) return ["file", c.split(/\s+/)[0] ?? ""];
  if (/^rm\b/.test(c)) return ["file", "rm"];
  if (/^(find|grep|rg|ag|fd)\b/.test(c)) return ["search", c.split(/\s+/)[0] ?? ""];
  if (/^(curl|wget|ssh|scp|rsync)\b/.test(c)) {
    const t = c.split(/\s+/)[0] ?? "";
    return ["net", basename(t)];
  }
  if (/^(echo|printf|date|whoami|hostname|uname|env|defaults|pmset|sw_vers|ioreg)\b/.test(c)) {
    return ["system", c.split(/\s+/)[0] ?? ""];
  }
  if (/^(docker|podman|docker-compose)\b/.test(c)) {
    const parts = c.split(/\s+/);
    return ["docker", `${parts[0] ?? ""} ${parts[1] ?? ""}`];
  }
  const first = c.split(/\s+/)[0] ?? "";
  return ["other", basename(first)];
}

function isSpaceCode(code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13 ||
    code === 11 ||
    code === 12 ||
    code === 160
  );
}

function isWordCode(code: number): boolean {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 95
  );
}

function nextTokenEnd(s: string, start: number): number {
  let i = start;
  const len = s.length;
  while (i < len && !isSpaceCode(s.charCodeAt(i))) i++;
  return i;
}

function skipSpaces(s: string, start: number): number {
  let i = start;
  const len = s.length;
  while (i < len && isSpaceCode(s.charCodeAt(i))) i++;
  return i;
}

function hasNonWordChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (!isWordCode(s.charCodeAt(i))) return true;
  }
  return false;
}

type FirstWordKind =
  | "git"
  | "python"
  | "bun"
  | "node"
  | "bash"
  | "file"
  | "rm"
  | "search"
  | "net"
  | "system"
  | "docker";

const FIRST_WORD_KIND = new Map<string, FirstWordKind>([
  ["git", "git"],
  ["python", "python"],
  ["python3", "python"],
  ["bun", "bun"],
  ["bunx", "node"],
  ["npx", "node"],
  ["node", "node"],
  ["npm", "node"],
  ["bash", "bash"],
  ["cat", "file"],
  ["head", "file"],
  ["tail", "file"],
  ["less", "file"],
  ["more", "file"],
  ["wc", "file"],
  ["ls", "file"],
  ["tree", "file"],
  ["cp", "file"],
  ["mv", "file"],
  ["mkdir", "file"],
  ["touch", "file"],
  ["chmod", "file"],
  ["chown", "file"],
  ["rm", "rm"],
  ["find", "search"],
  ["grep", "search"],
  ["rg", "search"],
  ["ag", "search"],
  ["fd", "search"],
  ["curl", "net"],
  ["wget", "net"],
  ["ssh", "net"],
  ["scp", "net"],
  ["rsync", "net"],
  ["echo", "system"],
  ["printf", "system"],
  ["date", "system"],
  ["whoami", "system"],
  ["hostname", "system"],
  ["uname", "system"],
  ["env", "system"],
  ["defaults", "system"],
  ["pmset", "system"],
  ["sw_vers", "system"],
  ["ioreg", "system"],
  ["docker", "docker"],
  ["podman", "docker"],
  ["docker-compose", "docker"],
]);

/** O(1) first-word Map classifier returning [group, detail], preserving exact
 *  word-boundary semantics of the regex classifier via fallback when a leading
 *  identifier contains non-word punctuation (e.g. `git-lfs`, `cat/foo`). */
function classifyCommandParts(c: string, first: string, firstEnd: number): [string, string] {
  const kind = FIRST_WORD_KIND.get(first);
  if (kind === undefined) {
    if (first.length > 0) {
      const c0 = first.charCodeAt(0);
      if (c0 >= 97 && c0 <= 122 && hasNonWordChar(first)) {
        return classifyBashCommandFallback(c);
      }
    }
    return ["other", basename(first)];
  }

  switch (kind) {
    case "file":
      return ["file", first];
    case "rm":
      return ["file", "rm"];
    case "search":
      return ["search", first];
    case "net":
      return ["net", first];
    case "system":
      return ["system", first];
    case "git": {
      const s2 = skipSpaces(c, firstEnd);
      if (s2 >= c.length) return ["git", ""];
      let e2 = s2;
      while (e2 < c.length) {
        const ch = c.charCodeAt(e2);
        if ((ch >= 97 && ch <= 122) || ch === 45) e2++;
        else break;
      }
      return ["git", c.slice(s2, e2)];
    }
    case "node":
    case "docker": {
      const s2 = skipSpaces(c, firstEnd);
      const e2 = nextTokenEnd(c, s2);
      return [kind, `${first} ${c.slice(s2, e2)}`];
    }
    case "bun": {
      const s2 = skipSpaces(c, firstEnd);
      const e2 = nextTokenEnd(c, s2);
      const second = c.slice(s2, e2);
      if (
        second === "run" ||
        (second.startsWith("run") && second.length > 3 && !isWordCode(second.charCodeAt(3)))
      ) {
        if (s2 === 4 && c.charCodeAt(3) === 32 && e2 === 7 && e2 < c.length) {
          const s3 = skipSpaces(c, e2);
          const e3 = nextTokenEnd(c, s3);
          return ["bun", `run ${c.slice(s3, e3)}`];
        }
        return ["bun", "run "];
      }
      return ["node", `bun ${second}`];
    }
    case "python":
    case "bash": {
      const s2 = skipSpaces(c, firstEnd);
      if (s2 >= c.length) return ["other", first];
      const e2 = nextTokenEnd(c, s2);
      const second = c.slice(s2, e2);
      if (
        second === "-c" ||
        (second.startsWith("-c") && second.length > 2 && !isWordCode(second.charCodeAt(2)))
      ) {
        return [kind, "inline script"];
      }
      if (second.charCodeAt(0) !== 45) {
        return [kind, basename(second)];
      }
      return ["other", first];
    }
  }
}

// --- Log parsing ----------------------------------------------------------

type LogLine = { time: string; project: string; cmd: string };

/**
 * Reverse log-bash.ts's `escapeForLog`: literal `\n`/`\r`/`\\` become real
 * newlines/carriage-returns/backslashes again, so classifiers see the full
 * multi-line command text (not just its first physical line). A single
 * left-to-right pass avoids the `\\` + `n` ambiguity a two-pass replace would
 * hit. Old log files that predate this escaping never contain a lone `\` next
 * to `n`/`r` in a way that matches this pattern in practice, but even if they
 * did, this only ever adds a newline/backslash to `cmd` — it can't make a
 * well-formed LINE_RE match fail, so backward compat (`if (!m) continue`)
 * is unaffected.
 */
function unescapeLog(s: string): string {
  if (s.indexOf("\\") === -1) return s;
  return s.replace(/\\\\|\\n|\\r/g, (m) => (m === "\\\\" ? "\\" : m === "\\n" ? "\n" : "\r"));
}

function parseLogText(text: string, out: LogLine[]): void {
  const len = text.length;
  let pos = 0;
  while (pos < len) {
    let lineEnd = text.indexOf("\n", pos);
    if (lineEnd === -1) lineEnd = len;
    const nextPos = lineEnd + 1;
    if (lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;

    if (pos < lineEnd && text.charCodeAt(pos) === 91 /* '[' */) {
      const close1 = text.indexOf("]", pos + 1);
      if (close1 !== -1 && close1 < lineEnd) {
        let p = close1 + 1;
        const ws1Start = p;
        while (p < lineEnd && isSpaceCode(text.charCodeAt(p))) p++;
        if (p > ws1Start && p < lineEnd && text.charCodeAt(p) === 91 /* '[' */) {
          const close2 = text.indexOf("]", p + 1);
          if (close2 !== -1 && close2 < lineEnd) {
            let p2 = close2 + 1;
            const ws2Start = p2;
            while (p2 < lineEnd && isSpaceCode(text.charCodeAt(p2))) p2++;
            if (p2 > ws2Start) {
              out.push({
                time: text.slice(pos + 1, close1),
                project: text.slice(p + 1, close2),
                cmd: unescapeLog(text.slice(p2, lineEnd)),
              });
            }
          }
        }
      }
    }

    pos = nextPos;
  }
}

function parseFile(file: string): LogLine[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: LogLine[] = [];
  parseLogText(text, out);
  return out;
}

function parseLines(files: string[]): LogLine[] {
  const out: LogLine[] = [];
  for (const f of files) {
    let text: string;
    try {
      text = readFileSync(f, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    parseLogText(text, out);
  }
  return out;
}

function countBy<T>(items: T[], key: (v: T) => string): Map<string, number> {
  const m = new Map<string, number>();
  for (const item of items) {
    const k = key(item);
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

function sortDesc(m: Map<string, number>): Array<[string, number]> {
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}

// --- AuditModel -----------------------------------------------------------

/** Per-group aggregation for command categories. */
interface CommandGroup {
  name: string;
  count: number;
  /** Top details within this group (up to 6). */
  details: Array<{ name: string; count: number }>;
  detailMax: number;
}

/** A security flag. */
interface SecurityFlag {
  time: string;
  desc: string;
  cmd: string;
}

/** A session (15-min idle threshold). */
interface AuditSession {
  start: string;
  end: string;
  count: number;
  domProject: string;
  durationMs: number;
}

/** A context-heavy operation hit. */
interface CtxHit {
  time: string;
  cmd: string;
  reason: string;
}

/**
 * Fully structured audit data — no formatting, no I/O.
 * Produced by `analyzeCommands`, consumed by `renderAudit`.
 */
export interface AuditModel {
  label: string;
  totalCommands: number;
  /** null when there are no commands (empty data case). */
  data: {
    /** Command groups sorted descending by count. */
    groups: CommandGroup[];
    globalMax: number;
    /** Project distribution sorted descending by count. */
    projects: Array<{ name: string; count: number }>;
    projectMax: number;
    securityFlags: SecurityFlag[];
    /** Exact commands repeated 3+ times, sorted descending, top 5. */
    repeated: Array<{ cmd: string; count: number }>;
    /** Top 3 sessions by command count. */
    topSessions: AuditSession[];
    totalSessions: number;
    ctxHits: CtxHit[];
  } | null;
}

// --- analyzeCommands (pure data stage) ------------------------------------

function timeToMs(t: string): number {
  if (t.length === 8 && t.charCodeAt(2) === 58 && t.charCodeAt(5) === 58) {
    const h0 = t.charCodeAt(0) - 48;
    const h1 = t.charCodeAt(1) - 48;
    const m0 = t.charCodeAt(3) - 48;
    const m1 = t.charCodeAt(4) - 48;
    const s0 = t.charCodeAt(6) - 48;
    const s1 = t.charCodeAt(7) - 48;
    if (
      h0 >= 0 &&
      h0 <= 9 &&
      h1 >= 0 &&
      h1 <= 9 &&
      m0 >= 0 &&
      m0 <= 9 &&
      m1 >= 0 &&
      m1 <= 9 &&
      s0 >= 0 &&
      s0 <= 9 &&
      s1 >= 0 &&
      s1 <= 9
    ) {
      return ((h0 * 10 + h1) * 3600 + (m0 * 10 + m1) * 60 + (s0 * 10 + s1)) * 1000;
    }
  }
  const parts = t.split(":").map(Number);
  return ((parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0)) * 1000;
}

const SECURITY_ANY_RE =
  /curl|sudo|\brm\s+-rf|~\/\.(?:ssh|aws|gnupg|env)|chmod\s+777|(?:password|secret|token|api.key)=|\bscp\b|rsync|git\s+(?:push\s+(?:--force|-f)|reset\s+--hard)/i;

function matchSecurityFlag(c: string): string {
  if (!SECURITY_ANY_RE.test(c)) return "";
  if (/curl.*\|\s*(ba)?sh/i.test(c)) return "piping curl to shell";
  if (/\bsudo\b/i.test(c)) return "sudo usage";
  if (/\brm\s+-rf\b/i.test(c)) return "recursive force delete";
  if (/~\/\.ssh|~\/\.aws|~\/\.gnupg|~\/\.env/i.test(c)) return "touching sensitive paths";
  if (/\bchmod\s+777\b/i.test(c)) return "world-writable permissions";
  if (/password=|secret=|token=|api.key=/i.test(c)) return "possible credential in command";
  if (/\bscp\b|rsync.*@/i.test(c)) return "remote file transfer";
  if (/git\s+push\s+--force|git\s+push\s+-f/i.test(c)) return "force push";
  if (/git\s+reset\s+--hard/i.test(c)) return "hard reset";
  return "";
}

function matchCtxHit(c: string, first: string): string {
  if (first.length === 0) return "";
  const c0 = first.charCodeAt(0);
  // Only commands starting with c(at), h(ead), t(ail|ree), l(ess|s), f(ind), g(rep) can match.
  if (c0 !== 99 && c0 !== 104 && c0 !== 116 && c0 !== 108 && c0 !== 102 && c0 !== 103) {
    return "";
  }
  if (/^(cat|head|tail|less)\b/.test(c)) return "file reader (prefer Read tool)";
  if (/^find\s+[./~]/.test(c)) return "broad find scan";
  if (/^grep\s.*-r\b(?!.*\s\S+\s*$)/.test(c) || /^grep\s+-r\b/.test(c))
    return "recursive grep without explicit scope";
  if (/^ls\s.*-[a-zA-Z]*R/.test(c) || /^ls\s+-R\b/.test(c)) return "recursive ls";
  if (/^tree\b(?!.*--depth\b)(?!.*-L\b)/.test(c)) return "tree without depth limit";
  return "";
}

function analyzeParsedLines(label: string, lines: readonly LogLine[]): AuditModel {
  if (lines.length === 0) {
    return { label, totalCommands: 0, data: null };
  }

  const groupCounts = new Map<string, number>();
  const groupDetails = new Map<string, Map<string, number>>();
  const projectMap = new Map<string, number>();
  const securityFlags: SecurityFlag[] = [];
  const repeatMap = new Map<string, number>();
  const ctxHits: CtxHit[] = [];

  const SESSION_GAP_MS = 15 * 60 * 1000;
  type RawSession = {
    start: string;
    end: string;
    count: number;
    projects: Map<string, number>;
  };
  const rawSessions: RawSession[] = [];
  let cur: RawSession | null = null;
  let prevMs = -1;

  for (const l of lines) {
    const rawCmd = l.cmd;
    const trimmed = rawCmd.trim();
    const firstEnd = nextTokenEnd(trimmed, 0);
    const first = trimmed.slice(0, firstEnd);

    // Command group + detail (O(1) nested Map lookup, no re-filtering)
    const [gname, dname] = classifyCommandParts(trimmed, first, firstEnd);
    groupCounts.set(gname, (groupCounts.get(gname) ?? 0) + 1);
    let detailMap = groupDetails.get(gname);
    if (detailMap === undefined) {
      detailMap = new Map<string, number>();
      groupDetails.set(gname, detailMap);
    }
    detailMap.set(dname, (detailMap.get(dname) ?? 0) + 1);

    // Project distribution
    projectMap.set(l.project, (projectMap.get(l.project) ?? 0) + 1);

    // Security scan
    const desc = matchSecurityFlag(rawCmd);
    if (desc) securityFlags.push({ time: l.time, desc, cmd: rawCmd });

    // Repeated commands
    repeatMap.set(rawCmd, (repeatMap.get(rawCmd) ?? 0) + 1);

    // Sessions
    const ms = timeToMs(l.time);
    if (cur === null || ms - prevMs > SESSION_GAP_MS) {
      cur = { start: l.time, end: l.time, count: 0, projects: new Map() };
      rawSessions.push(cur);
    }
    cur.end = l.time;
    cur.count++;
    cur.projects.set(l.project, (cur.projects.get(l.project) ?? 0) + 1);
    prevMs = ms;

    // Context-heavy ops
    const reason = matchCtxHit(trimmed, first);
    if (reason) ctxHits.push({ time: l.time, cmd: trimmed, reason });
  }

  // --- Command groups ---
  const sortedGroups = sortDesc(groupCounts);
  const globalMax = sortedGroups[0]?.[1] ?? 0;
  const groups: CommandGroup[] = sortedGroups.map(([gname, gcount]) => {
    const detailMap = groupDetails.get(gname);
    const sortedDetails = detailMap ? sortDesc(detailMap) : [];
    const dmax = sortedDetails[0]?.[1] ?? 0;
    const details = sortedDetails.slice(0, 6).map(([dname, dcount]) => ({
      name: dname,
      count: dcount,
    }));
    return { name: gname, count: gcount, details, detailMax: dmax };
  });

  // --- Project distribution ---
  const sortedProjects = sortDesc(projectMap);
  const projectMax = sortedProjects[0]?.[1] ?? 0;
  const projects = sortedProjects.map(([name, count]) => ({ name, count }));

  // --- Repeated commands ---
  const repeated = sortDesc(repeatMap)
    .filter(([, count]) => count >= 3)
    .slice(0, 5)
    .map(([cmd, count]) => ({ cmd, count }));

  // --- Sessions ---
  const totalSessions = rawSessions.length;
  const topSessions: AuditSession[] = [...rawSessions]
    .sort((a, b) => b.count - a.count)
    .slice(0, 3)
    .map((s) => ({
      start: s.start,
      end: s.end,
      count: s.count,
      domProject: [...s.projects.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "—",
      durationMs: timeToMs(s.end) - timeToMs(s.start),
    }));

  return {
    label,
    totalCommands: lines.length,
    data: {
      groups,
      globalMax,
      projects,
      projectMax,
      securityFlags,
      repeated,
      topSessions,
      totalSessions,
      ctxHits,
    },
  };
}

/**
 * Parse and classify log lines, aggregate all sections into an `AuditModel`.
 * Pure function — no console output, no side effects.
 */
export function analyzeCommands(label: string, files: string[]): AuditModel {
  return analyzeParsedLines(label, parseLines(files));
}

/**
 * Analyze Today and This week (Monday..today), parsing today's log file once
 * and reusing its parsed lines for the weekly rollup.
 */
export function analyzeDayAndWeek(
  logDir: string,
  now: Date = new Date(),
): { today: AuditModel; week: AuditModel | null } {
  const todayKey = ymd(now);
  const todayFile = join(logDir, `bash-${todayKey}.log`);
  const todayLines = parseFile(todayFile);
  const today = analyzeParsedLines("Today", todayLines);

  const dow = weekdayIdx(now);
  const weekFiles: string[] = [];
  for (let d = 0; d < 7; d++) {
    const dt = new Date(now);
    dt.setDate(now.getDate() - (dow - 1) + d);
    const key = ymd(dt);
    if (key > todayKey) continue;
    const f = join(logDir, `bash-${key}.log`);
    if (existsSync(f)) weekFiles.push(f);
  }

  let week: AuditModel | null = null;
  if (weekFiles.length > 1) {
    const weekLines: LogLine[] = [];
    for (const f of weekFiles) {
      const dayLines = f === todayFile ? todayLines : parseFile(f);
      for (const line of dayLines) weekLines.push(line);
    }
    week = analyzeParsedLines("This week", weekLines);
  }

  return { today, week };
}

// --- renderAudit (pure rendering stage) -----------------------------------

function fmtDuration(ms: number): string {
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * Render an `AuditModel` to a human-readable string.
 * Mirrors the exact output of the original `analyze()` function.
 */
export function renderAudit(model: AuditModel): string {
  const lines: string[] = [];

  if (model.data === null) {
    lines.push(`  ${model.label}: no data`);
    return lines.join("\n");
  }

  const { data } = model;
  lines.push(`  ${model.label} (${model.totalCommands} commands)`);

  // Command groups
  for (const group of data.groups) {
    lines.push("");
    lines.push(
      `  ${padRight(group.name, 24)}  ${padBar(group.count, data.globalMax, 12)}  ${group.count}`,
    );
    for (const d of group.details) {
      lines.push(`    ${padRight(d.name, 22)}  ${padBar(d.count, group.detailMax, 8)}  ${d.count}`);
    }
  }

  // Project distribution
  if (data.projects.length > 0) {
    lines.push("");
    lines.push("  projects");
    for (const p of data.projects) {
      lines.push(`    ${padRight(p.name, 22)}  ${padBar(p.count, data.projectMax, 8)}  ${p.count}`);
    }
  }

  // Security scan
  lines.push("");
  if (data.securityFlags.length > 0) {
    lines.push(`  ⚠ security (${data.securityFlags.length} flags)`);
    for (const f of data.securityFlags.slice(0, 10)) {
      lines.push(`    [${f.time}] ${f.desc}`);
      lines.push(`           ${f.cmd.slice(0, 70)}`);
    }
  } else {
    lines.push("  ✓ no security concerns");
  }

  // Repeated commands
  if (data.repeated.length > 0) {
    lines.push("");
    lines.push("  ↻ repeated (optimization candidates)");
    for (const r of data.repeated) {
      lines.push(`    ${r.count}x  ${r.cmd.slice(0, 55)}`);
    }
  }

  // Sessions
  if (data.topSessions.length > 0) {
    lines.push("");
    lines.push(`  ⏱ sessions (${data.totalSessions} total, 15-min idle threshold)`);
    const smax = data.topSessions[0]?.count ?? 0;
    for (const s of data.topSessions) {
      const dur = s.durationMs >= 0 ? fmtDuration(s.durationMs) : "< 1m";
      const bar = padBar(s.count, smax, 8);
      lines.push(`    ${s.start}  ${bar}  ${s.count} cmds  ${dur}  ${padRight(s.domProject, 20)}`);
    }
  }

  // Context-heavy ops
  if (data.ctxHits.length > 0) {
    const ctxMax = data.ctxHits.length;
    lines.push("");
    lines.push(`  📄 context-heavy ops (${data.ctxHits.length})`);
    const bar = padBar(data.ctxHits.length, ctxMax > 0 ? ctxMax : 1, 8);
    lines.push(`    ${bar}  ${data.ctxHits.length} total`);
    for (const h of data.ctxHits.slice(0, 5)) {
      lines.push(`    [${h.time}] ${h.reason}`);
      lines.push(`           ${h.cmd.slice(0, 65)}`);
    }
    lines.push(
      `    → ${data.ctxHits.length} context-heavy op${data.ctxHits.length === 1 ? "" : "s"}; prefer Read/Grep tools or scope these to specific paths`,
    );
  }

  return lines.join("\n");
}

// --- Gate firings (safety-net.ts blocks) -----------------------------------
//
// safety-net.ts (PreToolUse) appends one JSON line per BLOCK decision to
// ~/.claude/safety-net.log — a separate file from the bash-*.log command
// logs above (claudePath("safety-net.log"), not under logs/). Gate blocks
// were previously logged but never aggregated; this section closes that gap
// as a read-only report, never a gate itself.
//
// The `command` field in that log is redacted but still the closest thing to
// sensitive content the file carries — this section only ever surfaces
// `reason` + `timestamp`, never `command`.

interface GateLogLine {
  timestamp: string;
  reason: string;
}

export interface GateModel {
  total: number;
  /** Block counts by reason, sorted descending. */
  byReason: Array<{ reason: string; count: number }>;
  /** Most recent 3 entries, newest first. Never carries `command`. */
  recent: GateLogLine[];
}

/** Parse safety-net.log's JSONL lines into {timestamp, reason} pairs.
 *  Malformed or incomplete lines are skipped, never fatal — same posture as
 *  parseLines above for the bash command logs. */
function parseGateLines(text: string): GateLogLine[] {
  const out: GateLogLine[] = [];
  const len = text.length;
  let pos = 0;
  while (pos < len) {
    let lineEnd = text.indexOf("\n", pos);
    if (lineEnd === -1) lineEnd = len;
    const raw = text.slice(pos, lineEnd);
    pos = lineEnd + 1;
    const line = raw.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const r = parsed as Record<string, unknown>;
    if (typeof r.timestamp !== "string" || typeof r.reason !== "string") continue;
    // Reasons interpolate command-derived text (target paths), so a blocked
    // command can smuggle ANSI/OSC escapes into this report's terminal output.
    // Strip control characters and bound the length before anything downstream
    // aggregates or renders it.
    const reason = r.reason
      // eslint-disable-next-line no-control-regex -- intentionally stripping control chars from untrusted log text
      .replace(/[\x00-\x1F\x7F]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    if (!reason) continue;
    out.push({ timestamp: r.timestamp, reason });
  }
  return out;
}

/** Pure aggregation stage, mirroring analyzeCommands above: no I/O, no
 *  formatting. Exported for testing without spawning the full script. */
export function analyzeGateLog(text: string): GateModel {
  const entries = parseGateLines(text);
  const byReason = sortDesc(countBy(entries, (e) => e.reason)).map(([reason, count]) => ({
    reason,
    count,
  }));
  const recent = entries.slice(-3).reverse();
  return { total: entries.length, byReason, recent };
}

/** Pure rendering stage, mirroring renderAudit above. Never prints `command`
 *  — only `reason` and `timestamp`. */
export function renderGateSection(model: GateModel): string {
  const lines: string[] = [];
  lines.push(`  🛑 gate firings (${model.total} total, all time)`);
  for (const { reason, count } of model.byReason) {
    lines.push(`    ${padRight(reason, 50)}  ${count}`);
  }
  if (model.recent.length > 0) {
    lines.push("");
    lines.push("  recent blocks");
    for (const r of model.recent) {
      lines.push(`    [${r.timestamp}] ${r.reason}`);
    }
  }
  return lines.join("\n");
}

/** Read safety-net.log. ENOENT → null (section omitted silently — most
 *  environments have never had a block fire). Any other read error prints
 *  one stderr warning and also returns null — claude-audit is a report, not
 *  a gate, so a bad read never aborts the rest of the audit. */
function readGateLog(): string | null {
  const path = claudePath("safety-net.log");
  if (!existsSync(path)) return null;
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    console.error(`Failed to read gate log at ${path}: ${(err as Error).message}`);
    return null;
  }
}

// --- Main -----------------------------------------------------------------

function weekdayIdx(d: Date): number {
  // Bash `date +%u` is 1..7 Monday..Sunday. JS getDay is 0..6 Sunday..Saturday.
  const js = d.getDay();
  return js === 0 ? 7 : js;
}

function main(): void {
  const now = new Date();
  const header = now.toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  console.log(`🔍 Claude Audit · ${header}`);
  console.log("");

  const { today, week } = analyzeDayAndWeek(LOG_DIR, now);
  console.log(renderAudit(today));
  if (week !== null) {
    console.log("");
    console.log(renderAudit(week));
  }

  const gateText = readGateLog();
  if (gateText !== null) {
    console.log("");
    console.log(renderGateSection(analyzeGateLog(gateText)));
  }

  console.log("");
}

// Guarded so tests can import the pure exports (analyzeGateLog,
// renderGateSection) without the import itself reading the user's real
// ~/.claude logs and printing their command history into test output.
if (import.meta.main) main();
