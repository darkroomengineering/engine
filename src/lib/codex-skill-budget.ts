// Measures how much of Codex's skills context budget the installed skill
// descriptions consume, grouped by the source that supplies them.
//
// Verified on codex-cli 0.154.0 (2026-09-16): the skills list budget is 2% of
// the model context window (10,000 tokens for gpt-6-astra, 8,000 characters
// when the window is unknown). `[skills] max_context_tokens` can only lower
// that cap, never raise it — a configured 16000 or 64000 still logs
// `budget_limit=10000`. When the list overflows, Codex trims the longest
// descriptions first (`truncated_description_chars_per_skill`) and, for very
// large sets, omits skills entirely. The only remedies that widen headroom are
// disabling plugins or individual skills, or shortening descriptions.
//
// This module never edits `config.toml`; it reads it to learn which plugins are
// enabled and reports what each source costs so the user can decide.

import type { Dirent } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { codexInstallPaths } from "./codex-install-state.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import { isPlainObject } from "./merge-keyed.ts";
import { type ConcurrencyLimiter, createConcurrencyLimiter, mapConcurrent } from "./platform.ts";

/** 2% of a 500K window; the cap Codex applies for gpt-6-astra. */
export const DEFAULT_CODEX_SKILL_BUDGET_TOKENS = 10_000;

/** Codex's own accounting, back-solved from `budget_limit` versus measured chars. */
const CHARS_PER_TOKEN = 4;

/**
 * Per-entry cost of the name and source locator Codex renders beside each
 * description. Calibrated 2026-09-16 against codex-cli 0.154.0: 114 skills with
 * 33,686 description chars were trimmed by 192 chars at budget_limit=10000,
 * which back-solves to ~57 chars per entry; 64 leaves margin so "under budget"
 * here means untrimmed there.
 */
const LISTING_OVERHEAD_CHARS = 64;

const MAX_WALK_DEPTH = 6;
const SKILL_IO_CONCURRENCY = 32;

export interface CodexSkillEntry {
  name: string;
  path: string;
  source: string;
  descriptionChars: number;
}

export interface CodexSkillSource {
  /** `plugin darkroom@cc-settings`, `user ~/.codex/skills`, `codex built-in`, ... */
  label: string;
  /** TOML plugin id (`name@marketplace`) when the source is a plugin; used for the disable snippet. */
  pluginId?: string;
  skills: number;
  descriptionChars: number;
}

export interface CodexSkillBudgetReport {
  configPath: string;
  budgetTokens: number;
  configuredMaxContextTokens?: number;
  sources: CodexSkillSource[];
  entries: CodexSkillEntry[];
  totalSkills: number;
  descriptionChars: number;
  /** Descriptions plus estimated listing overhead, in characters. */
  listingChars: number;
  /** `listingChars / 4`, labelled est. in the report. */
  estimatedTokens: number;
  overBudget: boolean;
  /** Positive when over: estimated characters that must be trimmed or removed. */
  overshootChars: number;
  disabledPlugins: string[];
  /** `SKILL.md` paths excluded because `[[skills.config]]` disables them. */
  disabledSkills: string[];
}

interface PluginRef {
  id: string;
  name: string;
  marketplace: string;
}

interface CodexConfigView {
  enabledPlugins: PluginRef[];
  disabledPlugins: string[];
  /** Resolved `SKILL.md` paths hidden through `[[skills.config]] enabled = false`. */
  disabledSkillPaths: Set<string>;
  marketplaceSources: Map<string, string>;
  maxContextTokens?: number;
}

function readConfigView(parsed: unknown): CodexConfigView {
  const view: CodexConfigView = {
    enabledPlugins: [],
    disabledPlugins: [],
    disabledSkillPaths: new Set(),
    marketplaceSources: new Map(),
  };
  if (!isPlainObject(parsed)) return view;
  const plugins = parsed.plugins;
  if (isPlainObject(plugins)) {
    for (const [id, entry] of Object.entries(plugins)) {
      const at = id.lastIndexOf("@");
      if (at <= 0) continue;
      const enabled = isPlainObject(entry) ? entry.enabled !== false : true;
      if (!enabled) {
        view.disabledPlugins.push(id);
        continue;
      }
      view.enabledPlugins.push({ id, name: id.slice(0, at), marketplace: id.slice(at + 1) });
    }
  }
  const marketplaces = parsed.marketplaces;
  if (isPlainObject(marketplaces)) {
    for (const [name, entry] of Object.entries(marketplaces)) {
      if (isPlainObject(entry) && typeof entry.source === "string") {
        view.marketplaceSources.set(name, entry.source);
      }
    }
  }
  const skills = parsed.skills;
  if (isPlainObject(skills)) {
    if (typeof skills.max_context_tokens === "number") {
      view.maxContextTokens = skills.max_context_tokens;
    }
    // `[[skills.config]]` entries with `enabled = false` hide one skill each.
    if (Array.isArray(skills.config)) {
      for (const entry of skills.config) {
        if (isPlainObject(entry) && entry.enabled === false && typeof entry.path === "string") {
          view.disabledSkillPaths.add(resolve(entry.path));
        }
      }
    }
  }
  return view;
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

const ALWAYS_SKIPPED_DIRS = new Set([".tmp", "node_modules"]);

async function cachedRealpath(
  path: string,
  cache: Map<string, string | null>,
  limiter: ConcurrencyLimiter,
): Promise<string | null> {
  const existing = cache.get(path);
  if (existing !== undefined) return existing;
  const resolved = await limiter.run(async () => {
    try {
      return await realpath(path);
    } catch {
      return null;
    }
  });
  cache.set(path, resolved);
  return resolved;
}

async function findSkillFilesInternal(
  root: string,
  skip: ReadonlySet<string>,
  depth: number,
  limiter: ConcurrencyLimiter,
  realPathCache: Map<string, string | null>,
  ancestors: readonly string[],
): Promise<string[]> {
  if (depth > MAX_WALK_DEPTH) return [];
  if (depth === MAX_WALK_DEPTH) {
    const skillPath = join(root, "SKILL.md");
    const exists = await limiter.run(() => pathExists(skillPath));
    return exists ? [skillPath] : [];
  }

  let entries: Dirent[];
  try {
    entries = await limiter.run(() => readdir(root, { withFileTypes: true, encoding: "utf8" }));
  } catch {
    return [];
  }

  const skillEntry = entries.find((entry) => entry.name === "SKILL.md");
  if (skillEntry) {
    const skillPath = join(root, "SKILL.md");
    if (!skillEntry.isSymbolicLink() || (await limiter.run(() => pathExists(skillPath)))) {
      return [skillPath];
    }
  }

  const childCandidates = entries
    .filter(
      (entry) =>
        !ALWAYS_SKIPPED_DIRS.has(entry.name) &&
        !skip.has(entry.name) &&
        (entry.isDirectory() || entry.isSymbolicLink()),
    )
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  if (childCandidates.length === 0) return [];

  const nestedLists = await mapConcurrent(
    childCandidates,
    SKILL_IO_CONCURRENCY,
    async (entry): Promise<string[]> => {
      const childPath = join(root, entry.name);
      if (entry.isSymbolicLink()) {
        const isDir = await limiter.run(() => isDirectory(childPath));
        if (!isDir) return [];
        const targetReal = await cachedRealpath(childPath, realPathCache, limiter);
        if (targetReal === null) return [];
        for (const ancestor of ancestors) {
          const ancestorReal = await cachedRealpath(ancestor, realPathCache, limiter);
          if (ancestorReal === targetReal) return [];
        }
      }
      return findSkillFilesInternal(childPath, skip, depth + 1, limiter, realPathCache, [
        ...ancestors,
        childPath,
      ]);
    },
  );

  const found: string[] = [];
  for (const nested of nestedLists) {
    for (const item of nested) {
      found.push(item);
    }
  }
  return found;
}

/**
 * Every `SKILL.md` at or below `root`, stopping at each skill directory.
 * `skip` names child directories to leave out at every depth (for example
 * `.system`, which is reported as its own source).
 */
export async function findSkillFiles(
  root: string,
  skip: ReadonlySet<string> = new Set(),
  depth = 0,
): Promise<string[]> {
  if (depth > MAX_WALK_DEPTH) return [];
  const limiter = createConcurrencyLimiter(SKILL_IO_CONCURRENCY);
  const realPathCache = new Map<string, string | null>();
  return findSkillFilesInternal(root, skip, depth, limiter, realPathCache, [root]);
}

/** Numeric-aware version order so `1.10.0` sorts after `1.9.0`. */
export function compareVersionDirs(a: string, b: string): number {
  const partsA = a
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map(Number);
  const partsB = b
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map(Number);
  const length = Math.max(partsA.length, partsB.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (partsA[index] ?? 0) - (partsB[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

/** The `description:` Codex renders for one skill, or an empty string when absent. */
export async function readSkillDescription(
  skillPath: string,
): Promise<{ name: string; description: string }> {
  const fallbackName = skillPath.split(sep).at(-2) ?? skillPath;
  let raw: string;
  try {
    raw = await readFile(skillPath, "utf8");
  } catch {
    return { name: fallbackName, description: "" };
  }
  const data = parseFrontmatter(raw);
  if (!isPlainObject(data)) return { name: fallbackName, description: "" };
  const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : fallbackName;
  const description = typeof data.description === "string" ? data.description.trim() : "";
  return { name, description };
}

/** Newest installed version directory of a cached plugin, or the marketplace source fallback. */
async function resolvePluginDir(
  codexHome: string,
  plugin: PluginRef,
  marketplaceSources: Map<string, string>,
  limiter: ConcurrencyLimiter,
): Promise<string | null> {
  const cache = join(codexHome, "plugins", "cache", plugin.marketplace, plugin.name);
  let cacheEntries: Dirent[] | null = null;
  try {
    cacheEntries = await limiter.run(() =>
      readdir(cache, { withFileTypes: true, encoding: "utf8" }),
    );
  } catch {
    cacheEntries = null;
  }
  if (cacheEntries !== null) {
    const skillsEntry = cacheEntries.find((entry) => entry.name === "skills");
    if (skillsEntry) {
      if (
        !skillsEntry.isSymbolicLink() ||
        (await limiter.run(() => pathExists(join(cache, "skills"))))
      ) {
        return cache;
      }
    }
    const versions: string[] = [];
    const symlinkNames: string[] = [];
    for (const entry of cacheEntries) {
      if (entry.isDirectory()) {
        versions.push(entry.name);
      } else if (entry.isSymbolicLink()) {
        symlinkNames.push(entry.name);
      }
    }
    if (symlinkNames.length > 0) {
      const checked = await mapConcurrent(symlinkNames, SKILL_IO_CONCURRENCY, async (name) =>
        (await limiter.run(() => isDirectory(join(cache, name)))) ? name : null,
      );
      for (const name of checked) {
        if (name !== null) versions.push(name);
      }
    }
    if (versions.length) return join(cache, versions.sort(compareVersionDirs).at(-1) as string);
  }
  const marketplace = marketplaceSources.get(plugin.marketplace);
  if (marketplace) {
    for (const candidate of [
      join(marketplace, plugin.name),
      join(marketplace, "plugins", plugin.name),
    ]) {
      if (await limiter.run(() => isDirectory(candidate))) return candidate;
    }
  }
  return null;
}

export interface MeasureOptions {
  home?: string;
  budgetTokens?: number;
}

export async function measureCodexSkillBudget(
  options: MeasureOptions = {},
): Promise<CodexSkillBudgetReport> {
  const paths = codexInstallPaths(options.home);
  let view = readConfigView(null);
  try {
    view = readConfigView(Bun.TOML.parse(await readFile(paths.configPath, "utf8")));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`Cannot parse Codex TOML config ${paths.configPath}`, { cause });
    }
  }

  const limiter = createConcurrencyLimiter(SKILL_IO_CONCURRENCY);
  const pluginDirs = await mapConcurrent(view.enabledPlugins, SKILL_IO_CONCURRENCY, (plugin) =>
    resolvePluginDir(paths.codexHome, plugin, view.marketplaceSources, limiter),
  );

  const userSkills = join(paths.codexHome, "skills");
  interface SourceSpec {
    readonly label: string;
    readonly roots: readonly string[];
    readonly pluginId?: string;
    readonly skip?: ReadonlySet<string>;
  }
  const sourceSpecs: SourceSpec[] = [
    {
      label: "user $CODEX_HOME/skills",
      roots: [userSkills],
      skip: new Set([".system"]),
    },
    {
      label: "codex built-in (.system)",
      roots: [join(userSkills, ".system")],
    },
    {
      label: "user ~/.agents/skills",
      roots: [join(paths.homeDir, ".agents", "skills")],
    },
    ...view.enabledPlugins.map((plugin, index): SourceSpec => {
      const dir = pluginDirs[index];
      return {
        label: `plugin ${plugin.id}`,
        roots: dir ? [join(dir, "skills")] : [],
        pluginId: plugin.id,
      };
    }),
  ];

  const realPathCache = new Map<string, string | null>();
  const discoveredBySource = await mapConcurrent(
    sourceSpecs,
    SKILL_IO_CONCURRENCY,
    async (spec): Promise<string[]> => {
      const perRoot = await mapConcurrent(spec.roots, SKILL_IO_CONCURRENCY, (root) =>
        findSkillFilesInternal(root, spec.skip ?? new Set(), 0, limiter, realPathCache, [root]),
      );
      const flat: string[] = [];
      for (const list of perRoot) {
        for (const skillPath of list) {
          flat.push(skillPath);
        }
      }
      return flat;
    },
  );

  const sources: CodexSkillSource[] = sourceSpecs.map((spec) => ({
    label: spec.label,
    pluginId: spec.pluginId,
    skills: 0,
    descriptionChars: 0,
  }));
  const disabledSkills: string[] = [];
  const activeJobs: Array<{ readonly sourceIndex: number; readonly skillPath: string }> = [];

  for (let sourceIndex = 0; sourceIndex < discoveredBySource.length; sourceIndex++) {
    const skillPaths = discoveredBySource[sourceIndex] as string[];
    for (const skillPath of skillPaths) {
      if (view.disabledSkillPaths.has(resolve(skillPath))) {
        disabledSkills.push(skillPath);
        continue;
      }
      activeJobs.push({ sourceIndex, skillPath });
    }
  }

  const parsedDescriptions = await mapConcurrent(activeJobs, SKILL_IO_CONCURRENCY, (job) =>
    readSkillDescription(job.skillPath),
  );

  const entries: CodexSkillEntry[] = [];
  for (let i = 0; i < activeJobs.length; i++) {
    const job = activeJobs[i] as (typeof activeJobs)[number];
    const parsed = parsedDescriptions[i] as { name: string; description: string };
    const source = sources[job.sourceIndex] as CodexSkillSource;
    source.skills += 1;
    source.descriptionChars += parsed.description.length;
    entries.push({
      name: parsed.name,
      path: job.skillPath,
      source: source.label,
      descriptionChars: parsed.description.length,
    });
  }

  const descriptionChars = sources.reduce((sum, source) => sum + source.descriptionChars, 0);
  const totalSkills = sources.reduce((sum, source) => sum + source.skills, 0);
  const listingChars = descriptionChars + totalSkills * LISTING_OVERHEAD_CHARS;
  const estimatedTokens = Math.ceil(listingChars / CHARS_PER_TOKEN);
  const requested = options.budgetTokens ?? DEFAULT_CODEX_SKILL_BUDGET_TOKENS;
  const budgetTokens =
    view.maxContextTokens !== undefined && view.maxContextTokens < requested
      ? view.maxContextTokens
      : requested;
  const overshootChars = Math.max(0, listingChars - budgetTokens * CHARS_PER_TOKEN);

  return {
    configPath: paths.configPath,
    budgetTokens,
    configuredMaxContextTokens: view.maxContextTokens,
    sources: sources
      .filter((source) => source.skills > 0)
      .sort((a, b) => b.descriptionChars - a.descriptionChars),
    entries: entries.sort((a, b) => b.descriptionChars - a.descriptionChars),
    totalSkills,
    descriptionChars,
    listingChars,
    estimatedTokens,
    overBudget: overshootChars > 0,
    overshootChars,
    disabledPlugins: view.disabledPlugins.sort(),
    disabledSkills: disabledSkills.sort(),
  };
}

function shortPath(path: string, home: string): string {
  const rel = relative(home, path);
  return rel.startsWith("..") ? path : `~/${rel.split(sep).join("/")}`;
}

export function formatCodexSkillBudget(
  report: CodexSkillBudgetReport,
  home: string,
  longest = 10,
): string {
  const lines: string[] = [];
  const pad = (value: number | string, width: number) => String(value).padStart(width);
  lines.push("Codex skills context budget");
  lines.push(`config: ${shortPath(report.configPath, home)}`);
  lines.push("");
  lines.push(`${pad("chars", 7)} ${pad("est.tok", 8)} ${pad("skills", 6)}  source`);
  for (const source of report.sources) {
    lines.push(
      `${pad(source.descriptionChars, 7)} ${pad(Math.ceil(source.descriptionChars / CHARS_PER_TOKEN), 8)} ${pad(source.skills, 6)}  ${source.label}`,
    );
  }
  lines.push(
    `${pad(report.descriptionChars, 7)} ${pad(Math.ceil(report.descriptionChars / CHARS_PER_TOKEN), 8)} ${pad(report.totalSkills, 6)}  TOTAL descriptions`,
  );
  lines.push(
    `${pad(report.listingChars, 7)} ${pad(report.estimatedTokens, 8)} ${pad("", 6)}  TOTAL with listing overhead (est.)`,
  );
  lines.push("");
  const configured =
    report.configuredMaxContextTokens === undefined
      ? "not set"
      : `${report.configuredMaxContextTokens} (only lowers the cap; never raises it)`;
  lines.push(
    `budget: ${report.budgetTokens} tokens (~${report.budgetTokens * CHARS_PER_TOKEN} chars); [skills] max_context_tokens: ${configured}`,
  );
  if (report.overBudget) {
    lines.push(
      `verdict: OVER by ~${report.overshootChars} chars (est.). Codex will shorten the longest descriptions; disable a plugin or skills worth at least that much.`,
    );
  } else {
    lines.push(
      `verdict: under budget with ~${report.budgetTokens * CHARS_PER_TOKEN - report.listingChars} chars headroom (est.).`,
    );
  }
  if (report.disabledPlugins.length)
    lines.push(`disabled plugins: ${report.disabledPlugins.join(", ")}`);
  if (report.disabledSkills.length) {
    lines.push(`disabled skills ([[skills.config]]): ${report.disabledSkills.length}`);
  }
  lines.push("");
  lines.push(
    `longest ${Math.min(longest, report.entries.length)} descriptions (these are trimmed first):`,
  );
  for (const entry of report.entries.slice(0, longest)) {
    lines.push(`${pad(entry.descriptionChars, 7)}  ${entry.name}  ${shortPath(entry.path, home)}`);
  }
  if (report.overBudget) {
    const candidates = report.sources.filter(
      (source) =>
        source.pluginId &&
        source.pluginId !== "darkroom@cc-settings" &&
        source.descriptionChars >= report.overshootChars,
    );
    lines.push("");
    lines.push("any one of these plugins covers the overshoot when disabled in config.toml:");
    for (const source of candidates.slice(0, 5)) {
      lines.push(`  [plugins."${source.pluginId}"]  # frees ~${source.descriptionChars} chars`);
      lines.push("  enabled = false");
    }
    lines.push("or hide single skills:");
    lines.push("  [[skills.config]]");
    lines.push('  path = "/path/to/skill/SKILL.md"');
    lines.push("  enabled = false");
  }
  lines.push("");
  lines.push("authoritative numbers from Codex itself:");
  lines.push(
    '  RUST_LOG=codex_skills_extension::render_observability=info codex exec --skip-git-repo-check "Reply OK" 2>&1 | grep budget_limit',
  );
  return lines.join("\n");
}
