// Pure ranking logic for the knowledge-hint PreToolUse hook. Kept separate
// from src/hooks/knowledge-hint.ts so it's testable without spawning a
// process or touching ~/.claude/tmp.
//
// A note "qualifies" when enough of its slug words / tags appear as whole
// words in the tool's haystack (command text, file path, edited content).
// This is a coarse relevance heuristic, not search — false negatives are
// fine (fail-open), false positives are bounded by the score-3 threshold.
//
// Weighting has three tiers, not two: a generic token (GENERIC_TOKENS) scores
// 1 no matter where it comes from; a non-generic token scores 3 when it's one
// of the note's curated tags, or 2 when it only comes from the incidental
// slug split. A token present in both uses the tag weight (3) — tags are
// author-curated signal, slug words are a byproduct of the filename.

import type { KnowledgeNote } from "./knowledge-index.ts";

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "into",
  "is",
  "it",
  "its",
  "no",
  "not",
  "of",
  "on",
  "or",
  "the",
  "to",
  "vs",
  "when",
  "with",
  "without",
  "only",
]);

/** Tokens common enough across notes that they carry less signal — weighted
 *  1 regardless of whether they come from a slug or a tag. Exported so tests
 *  can assert membership. */
export const GENERIC_TOKENS = new Set([
  "agents",
  "animation",
  "api",
  "app",
  "build",
  "ci",
  "cli",
  "code",
  "code-style",
  "conventions",
  "css",
  "debugging",
  "dev",
  "docs",
  "email",
  "error",
  "frontend",
  "git",
  "github",
  "hooks",
  "layout",
  "maintenance",
  "macos",
  "mcp",
  "meta",
  "models",
  "naming",
  "nextjs",
  "performance",
  "production",
  "publishing",
  "push",
  "react",
  "release",
  "rendering",
  "scroll",
  "settings",
  "testing",
  "tests",
  "tooling",
  "workflow",
]);

const QUALIFY_THRESHOLD = 3;
export const MAX_SHOWN = 3;
const MAX_HAYSTACK_CHARS = 20_000;

/** Filter + normalize a raw token list: lowercase, drop stop words and
 *  tokens shorter than 3 chars, dedupe while preserving first-seen order. */
function normalizeTokens(raw: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of raw) {
    const tok = t.toLowerCase().trim();
    if (tok.length < 3) continue;
    if (STOP_WORDS.has(tok)) continue;
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

/** Distinct, filtered tokens for a note: slug words (split on `-`) plus tags,
 *  minus stop words and tokens shorter than 3 chars. Slug words come first,
 *  so tokensFor's order matches the note's filename before its tags. */
export function tokensFor(note: KnowledgeNote): string[] {
  return normalizeTokens([...note.name.split("-"), ...note.tags]);
}

function isAscii(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) >= 128) return false;
  }
  return true;
}

function isAsciiAlnum(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
}

/** Whole-word match for an ASCII candidate in lowercased `hay`, matching
 *  `/(?:^|[^a-z0-9])<candidate>(?:$|[^a-z0-9])/i` without allocating a RegExp
 *  or padded haystack copy. */
function wholeWordAscii(candidate: string, hay: string): boolean {
  const len = candidate.length;
  if (len === 0 || len > hay.length) return false;
  let offset = 0;
  for (;;) {
    const idx = hay.indexOf(candidate, offset);
    if (idx === -1) return false;
    const leftOk = idx === 0 || !isAsciiAlnum(hay.charCodeAt(idx - 1));
    const end = idx + len;
    const rightOk = end === hay.length || !isAsciiAlnum(hay.charCodeAt(end));
    if (leftOk && rightOk) return true;
    offset = idx + 1;
  }
}

function wholeWordCandidate(candidate: string, hay: string): boolean {
  if (isAscii(candidate)) return wholeWordAscii(candidate, hay);
  // Non-ASCII candidates keep the `/i` RegExp path because `/i` folds pairs
  // (e.g. final vs medial sigma) that `.toLowerCase()` leaves distinct.
  const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rx = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i");
  return rx.test(` ${hay} `);
}

/** Whether `token` (or its naive singular, minus one trailing 's') appears as
 *  a whole word in lowercased `haystack`. Word boundary = string start/end or
 *  a non `[a-z0-9]` character on both sides. */
function tokenMatches(token: string, haystack: string): boolean {
  if (wholeWordCandidate(token, haystack)) return true;
  if (token.length > 3 && token.endsWith("s")) {
    return wholeWordCandidate(token.slice(0, -1), haystack);
  }
  return false;
}

function scoreNoteLower(note: KnowledgeNote, hay: string): number {
  const tagTokens = new Set<string>();
  for (const rawTag of note.tags) {
    const tok = rawTag.toLowerCase().trim();
    if (tok.length < 3 || STOP_WORDS.has(tok)) continue;
    tagTokens.add(tok);
  }

  let score = 0;
  for (const tok of tagTokens) {
    if (tokenMatches(tok, hay)) score += GENERIC_TOKENS.has(tok) ? 1 : 3;
  }

  let seenSlug: Set<string> | undefined;
  for (const rawPart of note.name.split("-")) {
    const tok = rawPart.toLowerCase().trim();
    if (tok.length < 3 || STOP_WORDS.has(tok) || tagTokens.has(tok)) continue;
    if (seenSlug?.has(tok)) continue;
    seenSlug ??= new Set();
    seenSlug.add(tok);
    if (tokenMatches(tok, hay)) score += GENERIC_TOKENS.has(tok) ? 1 : 2;
  }

  return score;
}

/** Score a note against a haystack: sum of weights of distinct matched
 *  tokens. Weight tiers: 1 generic, 3 non-generic-from-tag, 2
 *  non-generic-slug-only. A token present in both the slug and the tags
 *  uses the tag weight. */
export function scoreNote(note: KnowledgeNote, haystack: string): number {
  return scoreNoteLower(note, haystack.toLowerCase());
}

export interface ScoredNote {
  note: KnowledgeNote;
  score: number;
}

/** Score notes against a haystack (capped and lowercased once), dropping ones
 *  already in `shown` and keeping only notes meeting QUALIFY_THRESHOLD. */
export function scoreNotes(
  notes: KnowledgeNote[],
  haystack: string,
  shown: ReadonlySet<string> = new Set(),
): ScoredNote[] {
  const lowerCapped = haystack.slice(0, MAX_HAYSTACK_CHARS).toLowerCase();
  const qualifying: ScoredNote[] = [];
  for (const note of notes) {
    if (shown.has(note.name)) continue;
    const score = scoreNoteLower(note, lowerCapped);
    if (score >= QUALIFY_THRESHOLD) qualifying.push({ note, score });
  }
  return qualifying;
}

/** Rank notes against a haystack, dropping ones already shown this session,
 *  keeping only notes scoring >= QUALIFY_THRESHOLD whose scope includes the
 *  current repo, sorted by score desc then name asc, capped at MAX_SHOWN.
 *  `repoNames` is only called when a scoped note qualifies, and `followsNulla`
 *  only when a note with a `stack` qualifies, so callers can resolve both
 *  lazily. A Nulla project ships no framework, so stack-bound notes are wrong
 *  advice there and stay hidden. */
export function rankNotes(
  notes: KnowledgeNote[],
  haystack: string,
  shown: ReadonlySet<string> = new Set(),
  repoNames: () => ReadonlySet<string> = () => new Set(),
  followsNulla: () => boolean = () => false,
): KnowledgeNote[] {
  return scoreNotes(notes, haystack, shown)
    .filter((r) => {
      const scope = r.note.scope;
      if (!scope || scope.length === 0) return true;
      const repos = repoNames();
      return scope.some((repo) => repos.has(repo));
    })
    .filter((r) => !r.note.stack?.length || !followsNulla())
    .sort((a, b) => b.score - a.score || a.note.name.localeCompare(b.note.name))
    .slice(0, MAX_SHOWN)
    .map((r) => r.note);
}

/** Repo names a working tree answers to, for matching a note's `scope`: the
 *  origin remote's repo name (HTTPS or `git@host:owner/repo.git` form) and
 *  the checkout's folder name. Both count, because a worktree folder such as
 *  `cc-settings-wt-170` differs from the repo name while a repo without an
 *  origin has only its folder. Empty inputs contribute nothing. */
export function repoNamesFrom(originUrl: string, toplevel: string): Set<string> {
  const names = new Set<string>();
  const fromUrl = originUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .split(/[/:]/)
    .pop();
  if (fromUrl) names.add(fromUrl.toLowerCase());
  const folder = toplevel.trim().split(/[\\/]/).pop();
  if (folder) names.add(folder.toLowerCase());
  return names;
}

/** Whether a root AGENTS.md declares that the project follows Nulla. Only a
 *  line that opens with the declaration counts ("This project follows Nulla:
 *  <url>", "This project follows the current [Nulla rules](...)", "This
 *  repository builds the production website with Nulla."), so a passing
 *  mention or a link does not hide framework notes. */
export function followsNullaFrom(agentsMd: string): boolean {
  return /^this (?:project|repository) (?:follows|builds)\b[^\n]*\bnulla\b/im.test(agentsMd);
}
