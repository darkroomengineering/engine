import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  NEVER_LIST_SCHEMA_VERSION,
  type NeverEntry,
  type NeverList,
  NeverListSchema,
} from "../schemas/never-list.ts";
import { type BlueprintFormat, detectBlueprintFormat, formatZodIssues } from "./blueprints.ts";
import {
  compilePolicyPattern,
  matchNormalizedPolicyPath,
  normalizePolicyPath,
} from "./undo-policy.ts";

export const NEVER_LIST_CANDIDATES = [
  ".engine/never.json",
  ".engine/never.yaml",
  ".engine/never.yml",
] as const;

export type NeverListLoadResult =
  | {
      readonly ok: true;
      readonly list: NeverList;
      readonly source: string;
    }
  | {
      readonly ok: false;
      readonly code: "INVALID_NEVER_LIST" | "NEVER_LIST_NOT_FOUND" | "NEVER_LIST_CONFLICT";
      readonly errors: readonly string[];
      readonly path?: string;
    };

export interface MatchNeverEntriesOptions {
  readonly signature?: string;
  readonly signatures?: readonly string[];
}

function parseRawNeverListText(
  text: string,
  format: BlueprintFormat,
): { ok: true; data: unknown } | { ok: false; error: string } {
  if (text.trim().length === 0) {
    return { ok: false, error: `never-list ${format.toUpperCase()} document is empty` };
  }
  try {
    const data = format === "json" ? JSON.parse(text) : Bun.YAML.parse(text);
    return { ok: true, data };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `${format.toUpperCase()} parse error: ${message}` };
  }
}

/** Parse and validate a repo-local never-list document from JSON or YAML text. */
export function parseNeverListText(
  text: string,
  format: BlueprintFormat,
  sourcePath?: string,
): NeverListLoadResult {
  const raw = parseRawNeverListText(text, format);
  if (!raw.ok) {
    return { ok: false, code: "INVALID_NEVER_LIST", errors: [raw.error], path: sourcePath };
  }
  const parsed = NeverListSchema.safeParse(raw.data);
  if (!parsed.success) {
    return {
      ok: false,
      code: "INVALID_NEVER_LIST",
      errors: formatZodIssues(parsed.error),
      path: sourcePath,
    };
  }
  return {
    ok: true,
    list: parsed.data,
    source: sourcePath ?? "inline",
  };
}

async function probeCandidatePath(
  candidate: string,
): Promise<{ state: "present" } | { state: "absent" } | { state: "error"; message: string }> {
  try {
    await lstat(candidate);
    return { state: "present" };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { state: "absent" };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { state: "error", message };
  }
}

/** Load and validate a specific never-list file. Fails closed on missing or invalid files. */
export async function loadNeverListFile(filePath: string): Promise<NeverListLoadResult> {
  const abs = resolve(filePath);
  const format = detectBlueprintFormat(abs);
  if (!format) {
    return {
      ok: false,
      code: "INVALID_NEVER_LIST",
      path: abs,
      errors: [`unsupported never-list file extension for ${abs} (expected .json, .yaml, or .yml)`],
    };
  }
  const probe = await probeCandidatePath(abs);
  if (probe.state === "absent") {
    return {
      ok: false,
      code: "NEVER_LIST_NOT_FOUND",
      path: abs,
      errors: [`never-list file not found: ${abs}`],
    };
  }
  if (probe.state === "error") {
    return {
      ok: false,
      code: "INVALID_NEVER_LIST",
      path: abs,
      errors: [`unable to stat never-list file: ${probe.message}`],
    };
  }
  let text: string;
  try {
    text = await readFile(abs, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "INVALID_NEVER_LIST",
      path: abs,
      errors: [`unable to read never-list file: ${message}`],
    };
  }
  return parseNeverListText(text, format, abs);
}

/**
 * Load a repository's `.engine/never.{json,yaml,yml}` file.
 * - When `neverPath` is provided, loads that exact path (failing closed if absent/invalid).
 * - Otherwise inspects `NEVER_LIST_CANDIDATES`; fails closed on multiple conflicting files,
 *   inaccessible paths, broken symlinks, or invalid contents, and returns empty entries with
 *   `source: "none"` when genuinely absent.
 */
export async function loadNeverList(
  repoRoot: string,
  neverPath?: string,
): Promise<NeverListLoadResult> {
  const root = resolve(repoRoot);
  if (neverPath !== undefined) {
    const target = isAbsolute(neverPath) ? neverPath : resolve(root, neverPath);
    return loadNeverListFile(target);
  }

  const found: string[] = [];
  for (const rel of NEVER_LIST_CANDIDATES) {
    const candidate = join(root, rel);
    const probe = await probeCandidatePath(candidate);
    if (probe.state === "error") {
      return {
        ok: false,
        code: "INVALID_NEVER_LIST",
        path: candidate,
        errors: [`unable to inspect never-list candidate ${candidate}: ${probe.message}`],
      };
    }
    if (probe.state === "present") {
      found.push(candidate);
    }
  }
  if (found.length > 1) {
    return {
      ok: false,
      code: "NEVER_LIST_CONFLICT",
      errors: [
        `multiple never-list files found (${found.join(", ")}); keep only one .engine/never.{json,yaml,yml}`,
      ],
    };
  }
  const single = found[0];
  if (single) {
    return loadNeverListFile(single);
  }
  return {
    ok: true,
    list: {
      version: NEVER_LIST_SCHEMA_VERSION,
      entries: [],
    },
    source: "none",
  };
}

/**
 * Return only entries whose `paths` match at least one of `filePaths` (reusing
 * `matchPolicyPattern`), plus any entries matching an optional failure `signature`.
 */
export function matchNeverEntries(
  entries: readonly NeverEntry[],
  filePaths: readonly string[],
  options?: MatchNeverEntriesOptions,
): NeverEntry[] {
  const sigSet = new Set<string>();
  if (options?.signature) sigSet.add(options.signature);
  if (options?.signatures) {
    for (const sig of options.signatures) sigSet.add(sig);
  }

  if (filePaths.length === 0 && sigSet.size === 0) return [];

  const normPaths = filePaths.length > 0 ? filePaths.map((fp) => normalizePolicyPath(fp)) : [];

  return entries.filter((entry) => {
    if (entry.signature !== undefined && sigSet.has(entry.signature)) {
      return true;
    }
    if (normPaths.length === 0) return false;
    const compiled = entry.paths.map((pattern) => compilePolicyPattern(pattern));
    for (const normPath of normPaths) {
      for (const matcher of compiled) {
        if (matchNormalizedPolicyPath(normPath, matcher)) return true;
      }
    }
    return false;
  });
}

/** Concise deterministic formatter for matched never-list entries. */
export function formatNeverEntries(entries: readonly NeverEntry[]): string {
  if (entries.length === 0) return "";
  const sorted = [...entries].sort((a, b) => a.id.localeCompare(b.id));
  const lines: string[] = [
    `Repo harness memory (${sorted.length} rule${sorted.length === 1 ? "" : "s"}):`,
  ];
  for (const entry of sorted) {
    const sigPart = entry.signature ? ` [sig:${entry.signature}]` : "";
    lines.push(`- ${entry.id}${sigPart} (${entry.paths.join(", ")})`);
    lines.push(`  Never: ${entry.rule}`);
    lines.push(`  Instead: ${entry.instead}`);
    lines.push(`  Why: ${entry.reason}`);
    if (entry.evidence) lines.push(`  Evidence: ${entry.evidence}`);
  }
  return lines.join("\n");
}
