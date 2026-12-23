// Terminal color helpers — port of lib/colors.sh.
//
// Colors are resolved once at module load based on stdout TTY + COLORTERM/TERM,
// then frozen. Callers get a `palette` plus `info/success/warn/error` helpers.
//
// Brand palette matches the bash version (24-bit when the terminal supports it,
// ANSI fallback otherwise). NO_COLOR=1 disables all sequences.

const NO = process.env.NO_COLOR === "1";
const COLORS_FORCED = !NO && process.stdout.isTTY;
const COLORTERM = (process.env.COLORTERM ?? "").toLowerCase();
const TERM = (process.env.TERM ?? "").toLowerCase();
const TRUECOLOR = COLORTERM === "truecolor" || COLORTERM === "24bit" || TERM.includes("256color");

function seq(trueColor: string, basic: string): string {
  if (!COLORS_FORCED) return "";
  return TRUECOLOR ? trueColor : basic;
}

/** Raw brand escape sequences, ungated — the single source of truth for the
 *  color VALUES. `palette` below wraps them in the TTY/NO_COLOR gate; the
 *  statusline imports these directly (Claude Code pipes its stdout, so the
 *  TTY gate would strip everything) and applies its own NO_COLOR-only gate. */
export const RAW_SEQUENCES = {
  red: "\x1b[38;2;227;6;19m",
  green: "\x1b[38;2;0;255;136m",
  yellow: "\x1b[38;2;255;180;0m",
  blue: "\x1b[38;2;0;112;243m",
  magenta: "\x1b[38;2;255;0;128m",
  cyan: "\x1b[38;2;121;40;202m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  reset: "\x1b[0m",
} as const;

export const palette = {
  red: seq(RAW_SEQUENCES.red, "\x1b[0;31m"),
  green: seq(RAW_SEQUENCES.green, "\x1b[0;32m"),
  yellow: seq(RAW_SEQUENCES.yellow, "\x1b[0;33m"),
  blue: seq(RAW_SEQUENCES.blue, "\x1b[0;34m"),
  magenta: seq(RAW_SEQUENCES.magenta, "\x1b[0;35m"),
  cyan: seq(RAW_SEQUENCES.cyan, "\x1b[0;36m"),
  bold: COLORS_FORCED ? RAW_SEQUENCES.bold : "",
  dim: COLORS_FORCED ? RAW_SEQUENCES.dim : "",
  reset: COLORS_FORCED ? RAW_SEQUENCES.reset : "",
} as const;

function color(s: string, ansi: string): string {
  if (!ansi) return s;
  return `${ansi}${s}${palette.reset}`;
}

// --- Live progress --------------------------------------------------------
//
// One spinner line at a time, redrawn in place, only on a TTY. Every printer
// below clears it first, so a warning printed mid-step lands on its own line
// and the spinner redraws under it. Without a TTY (auto-update log, CI, piped
// tests) nothing uses "\r": a step prints a start line and, when slow, a
// duration line.

const LIVE = COLORS_FORCED && TERM !== "dumb" && process.env.CI !== "true";
const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
let live: {
  label: string;
  startedAt: number;
  frame: number;
  completed?: number;
  total?: number;
  detail?: string;
} | null = null;

/** Render a fixed-width progress bar (`██████░░░░░░ 50%`). */
export function renderProgressBar(completed: number, total: number, width = 18): string {
  const safeTotal = total > 0 ? total : 1;
  const clamped = Math.max(0, Math.min(completed, safeTotal));
  const ratio = clamped / safeTotal;
  const filled = Math.round(ratio * width);
  const empty = Math.max(0, width - filled);
  const pct = `${Math.round(ratio * 100)}%`.padStart(4);
  if (COLORS_FORCED) {
    const bar = `${palette.green}${"█".repeat(filled)}${palette.dim}${"░".repeat(empty)}${palette.reset}`;
    return `${bar} ${palette.dim}${pct}${palette.reset}`;
  }
  return `[${"#".repeat(filled)}${"-".repeat(empty)}] ${pct}`;
}

function clearLive(): void {
  if (live) process.stdout.write("\r\x1b[2K");
}

function drawLive(): void {
  if (!live) return;
  const seconds = formatSeconds(Date.now() - live.startedAt);
  const frame = FRAMES[live.frame++ % FRAMES.length] ?? "⠋";
  const bar =
    live.total !== undefined && live.total > 0
      ? ` ${renderProgressBar(live.completed ?? 0, live.total, 16)}`
      : "";
  const extra = live.detail ? ` ${palette.dim}${live.detail}${palette.reset}` : "";
  process.stdout.write(
    `\r\x1b[2K  ${color(frame, palette.cyan)} ${live.label}${bar}${extra} ${palette.dim}${seconds}${palette.reset}`,
  );
}

function out(line: string): void {
  clearLive();
  console.log(line);
  if (live) drawLive();
}

let phaseTotal = 0;
let phaseIndex = 0;

/** Number the phases that follow ("[2/6] ..."). Zero turns numbering off. */
export function startPhases(total: number): void {
  phaseTotal = total;
  phaseIndex = 0;
}

export function phase(label: string): void {
  phaseIndex++;
  if (phaseTotal > 0) {
    const current = Math.min(phaseIndex, phaseTotal);
    const counter = `${palette.dim}[${current}/${phaseTotal}]${palette.reset}`;
    const bar = renderProgressBar(current, phaseTotal, 14);
    out(`${color("●", palette.blue)} ${counter} ${bar} ${palette.bold}${label}${palette.reset}`);
    return;
  }
  out(`${color("●", palette.blue)} ${palette.bold}${label}${palette.reset}`);
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Run one slow step under a live spinner with elapsed seconds. On success the
 * spinner becomes "✓ label Ns"; on failure it is cleared and the error
 * propagates for the caller to report. Nested calls run plainly inside the
 * outer spinner.
 */
export async function withProgress<T>(label: string, work: () => Promise<T>): Promise<T> {
  if (live) return work();
  const startedAt = Date.now();
  if (!LIVE || Bun.stringWidth(label) + 12 > process.stdout.columns) {
    console.log(`  ${color("→", palette.cyan)} ${label}...`);
    const result = await work();
    const elapsed = Date.now() - startedAt;
    if (elapsed > 2000)
      console.log(`  ${color("→", palette.cyan)} ...took ${formatSeconds(elapsed)}`);
    return result;
  }
  live = { label, startedAt, frame: 0 };
  drawLive();
  const timer = setInterval(drawLive, 80);
  try {
    const result = await work();
    clearInterval(timer);
    clearLive();
    live = null;
    console.log(
      `  ${color("✓", palette.green)} ${label} ${palette.dim}${formatSeconds(Date.now() - startedAt)}${palette.reset}`,
    );
    return result;
  } finally {
    clearInterval(timer);
    clearLive();
    live = null;
  }
}

export interface ProgressBarController {
  update(completed: number, total?: number, detail?: string): void;
}

/**
 * Run a step with a determinate live progress bar (`label ██████░░░░ 50% detail 0.4s`).
 * Degrades cleanly to plain lines when stdout is not an interactive TTY.
 */
export async function withProgressBar<T>(
  label: string,
  total: number,
  work: (bar: ProgressBarController) => Promise<T>,
): Promise<T> {
  const noop: ProgressBarController = { update: () => {} };
  if (live) return work(noop);
  const startedAt = Date.now();
  if (!LIVE || Bun.stringWidth(label) + 34 > process.stdout.columns) {
    console.log(`  ${color("→", palette.cyan)} ${label}...`);
    const result = await work(noop);
    const elapsed = Date.now() - startedAt;
    if (elapsed > 2000)
      console.log(`  ${color("→", palette.cyan)} ...took ${formatSeconds(elapsed)}`);
    return result;
  }
  live = { label, startedAt, frame: 0, completed: 0, total: Math.max(1, total) };
  drawLive();
  const timer = setInterval(drawLive, 80);
  const controller: ProgressBarController = {
    update(completed, nextTotal, detail) {
      if (!live) return;
      live.completed = completed;
      if (nextTotal !== undefined && nextTotal > 0) live.total = nextTotal;
      if (detail !== undefined) live.detail = detail;
      drawLive();
    },
  };
  try {
    const result = await work(controller);
    clearInterval(timer);
    clearLive();
    live = null;
    console.log(
      `  ${color("✓", palette.green)} ${label} ${renderProgressBar(1, 1, 16)} ${palette.dim}${formatSeconds(Date.now() - startedAt)}${palette.reset}`,
    );
    return result;
  } finally {
    clearInterval(timer);
    clearLive();
    live = null;
  }
}

// --- Styled output --------------------------------------------------------

export function info(...parts: unknown[]): void {
  out(`${color("ℹ", palette.blue)} ${parts.join(" ")}`);
}

export function success(...parts: unknown[]): void {
  out(`${color("✓", palette.green)} ${parts.join(" ")}`);
}

export function warn(...parts: unknown[]): void {
  out(`${color("⚠", palette.yellow)} ${parts.join(" ")}`);
}

export function error(...parts: unknown[]): void {
  clearLive();
  console.error(`${color("✗", palette.red)} ${parts.join(" ")}`);
}

export function debug(...parts: unknown[]): void {
  if (process.env.DEBUG === "1") {
    out(`${color("○", palette.dim)} ${parts.join(" ")}`);
  }
}

export function progressOk(msg: string): void {
  out(`  ${color("✓", palette.green)} ${msg}`);
}

export function progressWarn(msg: string): void {
  out(`  ${color("⚠", palette.yellow)} ${msg}`);
}

export function progressFail(msg: string): void {
  out(`  ${color("✗", palette.red)} ${msg}`);
}

export function progressArrow(msg: string): void {
  out(`  ${color("→", palette.cyan)} ${msg}`);
}

/** Wrap prose only. Keep commands, paths and redirected output intact. */
export function terminalText(text: string, indent = 0, columns = process.stdout.columns): string {
  const padding = " ".repeat(indent);
  if (!columns || !Bun.wrapAnsi) return padding + text;
  const lines = Bun.wrapAnsi(text, Math.max(1, columns - indent));
  return padding + lines.replaceAll("\n", `\n${padding}`);
}

export function heading(title: string): void {
  console.log(color(title, palette.bold));
}

export function showBanner(version: string, product: string): void {
  console.log("");
  heading(`Engine installer v${version}`);
  console.log(terminalText(product));
  console.log("");
}
