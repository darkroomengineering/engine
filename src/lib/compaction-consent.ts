// Whether third-party (TypeSafe Jev) compaction may run in a project.
//
// Consent is project-specific: only CC_TYPESAFE_PROJECT in the project's own
// .claude/settings.local.json or .claude/settings.json counts. A value in
// ~/.claude/settings.json or the shell applies to every project, so it is not
// a project's approval and is ignored here.
//
// fast-jev-compaction is upstream code: it reads its key from the process env,
// settings and its own `apiKey` plugin option, and sends the conversation to
// api.typesafe.ai on every compaction wherever it is enabled. Engine cannot
// gate it from inside (OSS-412), so Engine keeps it off at user scope, keeps
// its own key out of a session without consent and requests no compaction that
// the plugin would send (compaction-trigger), and reports a project that enables
// it without consent.
//
// engine-jev is Engine's own sender. It checks the project's approval itself and
// stays off beside fast-jev-compaction, and sends from a folder only after a person's
// Touch ID there, so it needs no warning, only saying that it can send. Whether a
// folder was confirmed is in the plugin's own store, and is not reported here.

import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { runGit } from "./git.ts";

export const FAST_JEV_PLUGIN_ID = "fast-jev-compaction@fast-jev-compaction";
export const ENGINE_JEV_PLUGIN_ID = "engine-jev@cc-settings";
export const CONSENT_ENV_KEY = "CC_TYPESAFE_PROJECT";

/** Pure: whether a plugin id is fast-jev-compaction, from any marketplace (or bare name). */
export const isLegacyCompactionPlugin = (id: string): boolean =>
  id.split("@")[0] === "fast-jev-compaction";

/** Pure: whether a plugin id is engine-jev, from any marketplace (or bare name). */
export const isEngineJevPlugin = (id: string): boolean => id.split("@")[0] === "engine-jev";

/** Pure: whether a plugin id is any third-party compaction sender managed/held off by Engine. */
export const isCompactionSenderPlugin = (id: string): boolean =>
  isLegacyCompactionPlugin(id) || isEngineJevPlugin(id);

/** Result of inspecting a plugin inventory or host plugin list for legacy fast-jev-compaction. */
export type LegacyInventoryState = "loaded" | "unloaded" | "unknown";

/** Settings files Claude Code reads for a project, lowest precedence first. */
export type SettingsScope = "user" | "project" | "local";
type ProjectScope = Exclude<SettingsScope, "user">;

/** A settings file that exists but does not parse to a JSON object. */
export const MALFORMED = Symbol("malformed settings");

/** A settings file that could not be looked for: git did not say where it is. */
export const NOT_FOUND_OUT = Symbol("settings nobody could look for");

/** Each file's parsed content: null when absent, MALFORMED when unreadable. */
export interface ConsentLayers {
  user: unknown;
  project: unknown;
  local: unknown;
  /** settings.local.json at the top of the repository (the main working tree's,
   *  for a worktree). Claude Code can load it as the project's local settings.
   *  NOT_FOUND_OUT when git fails inside a repository. */
  repoLocal?: unknown;
  /** The project files that are the user's own settings file: on the home folder, or
   *  by a link. What they grant is no project's approval. */
  usersOwn?: readonly ProjectFile[];
  /** Result of inspecting Claude Code's plugin inventory or host plugin list for
   *  legacy fast-jev-compaction, when probed (e.g. by `setup --status`). Omitted
   *  when no inventory probe was performed (e.g. subprocess-free SessionStart). */
  legacyInventory?: LegacyInventoryState;
}

/** The fast-jev-compaction entries that are on, as the settings spell them. Absent when
 *  the only one is the copy setup holds off. */
interface Copies {
  ids?: readonly string[];
}

export type CompactionConsent =
  /** Neither plugin sends here; Claude Code compacts natively. */
  | { kind: "native"; offAt: SettingsScope | null }
  /** Enabled in ~/.claude/settings.json: it sends in every project that does
   *  not turn it off itself, whatever this project decided. */
  | ({ kind: "global"; consented: boolean } & Copies)
  /** This project enables legacy fast-jev-compaction without its own CC_TYPESAFE_PROJECT=1. */
  | ({ kind: "unconsented"; enabledAt: ProjectScope } & Copies)
  /** This project enables legacy fast-jev-compaction and set CC_TYPESAFE_PROJECT=1 itself. */
  | ({ kind: "consented"; enabledAt: ProjectScope } & Copies)
  /** Overlapping legacy fast-jev-compaction + engine-jev configuration, or
   *  legacy disabled on disk while an active session / plugin inventory still
   *  shows it loaded. engine-jev blocks until legacy is disabled across every
   *  effective scope and running sessions restart or reload plugins. */
  | ({
      kind: "restart-required";
      reason: "overlap" | "legacy-loaded";
      enabledAt?: ProjectScope;
    } & Copies)
  /** fast-jev-compaction is off, and this project turned on engine-jev and set
   *  CC_TYPESAFE_PROJECT=1 itself. */
  | { kind: "engine-jev"; enabledAt: ProjectScope }
  /** Neither plugin is on in the files that were read, and a file, repository
   *  main folder, or plugin inventory check could not be trusted. */
  | { kind: "unknown"; because: "main folder" | "unreadable file" | "plugin inventory" };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Pure: whether a plugin id is fast-jev-compaction, from any marketplace. */
const isLegacy = isLegacyCompactionPlugin;

/** Pure: inspect a parsed plugin inventory or host plugin list for legacy
 *  fast-jev-compaction. Fails closed to "unknown" on null/undefined inventory,
 *  malformed (null) rows, empty id/name fields, or invalid scope values. */
export function hasLoadedLegacyPlugin(
  inventory:
    | readonly ({
        id?: string;
        name?: string;
        enabled?: boolean;
        state?: string;
        scope?: string | null;
        projectPath?: string;
      } | null)[]
    | null
    | undefined,
  projectDir?: string,
): LegacyInventoryState {
  if (!Array.isArray(inventory)) return "unknown";
  let sawUnknown = false;
  const normalizedProject = projectDir ? resolve(projectDir) : undefined;
  for (const entry of inventory) {
    if (!entry) {
      sawUnknown = true;
      continue;
    }
    const id =
      typeof entry.id === "string" && entry.id.trim().length > 0 ? entry.id.trim() : undefined;
    const name =
      typeof entry.name === "string" && entry.name.trim().length > 0
        ? entry.name.trim()
        : undefined;
    if (!id && !name) {
      sawUnknown = true;
      continue;
    }
    const matchesLegacy =
      (id !== undefined && isLegacy(id)) || (name !== undefined && isLegacy(name));
    if (!matchesLegacy) {
      if (entry.scope === null) sawUnknown = true;
      continue;
    }
    if (entry.scope === null) {
      sawUnknown = true;
      continue;
    }
    // Filter project/local entries by projectPath when both are known. If
    // projectPath is absent for a project/local entry, fail closed (apply it).
    if (normalizedProject && (entry.scope === "project" || entry.scope === "local")) {
      if (entry.projectPath) {
        const entryPath = resolve(entry.projectPath);
        const sameOrAncestor =
          normalizedProject === entryPath || normalizedProject.startsWith(entryPath + sep);
        if (!sameOrAncestor) continue;
      }
    }
    const explicitlyOff =
      typeof entry.state === "string" ? entry.state === "disabled" : entry.enabled === false;
    if (!explicitlyOff) return "loaded";
  }
  return sawUnknown ? "unknown" : "unloaded";
}

/** Pure: whether a settings layer is malformed, has a non-object `enabledPlugins`
 *  block, or sets a non-boolean / non-string-array value on a compaction sender key. */
function hasMalformedCompactionPluginConfig(layer: unknown): boolean {
  if (layer === null || layer === undefined || layer === NOT_FOUND_OUT) return false;
  if (layer === MALFORMED) return true;
  const settings = record(layer);
  if (!settings) return true;
  if (settings.enabledPlugins === undefined) return false;
  const plugins = record(settings.enabledPlugins);
  if (!plugins) return true;
  return Object.entries(plugins).some(([id, value]) => {
    if (!isCompactionSenderPlugin(id)) return false;
    if (typeof value === "boolean") return false;
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) return false;
    return true;
  });
}

/** Pure: what a file says about each fast-jev-compaction, as Claude Code reads it: `true`
 *  or a list of version strings, even an empty one, loads it. */
function legacyEntries(layer: unknown): Array<[id: string, isOn: boolean]> {
  return Object.entries(record(record(layer)?.enabledPlugins) ?? {})
    .filter(
      ([id, on]) =>
        isLegacy(id) &&
        (typeof on === "boolean" || (Array.isArray(on) && on.every((v) => typeof v === "string"))),
    )
    .map(([id, on]) => [id, on !== false]);
}

/** Pure: the scope that turns a fast-jev-compaction on, with the copies on there, and
 *  the first scope that names one.
 *  Each marketplace's copy is decided on its own. User scope is named first, because
 *  it reaches every project. Claude Code can load either local file, so a `false` in
 *  one does not make up for the other. */
function legacyAt(
  layers: ConsentLayers,
): { onAt?: SettingsScope; namedAt: SettingsScope | null } & Copies {
  const decided = new Map<string, { id: string; scope: SettingsScope; isOn: boolean }>();
  for (const [scope, files] of [
    ["local", [layers.local, layers.repoLocal]],
    ["project", [layers.project]],
    ["user", [layers.user]],
  ] as const) {
    const entries = files.flatMap(legacyEntries);
    for (const [id] of entries) {
      if (decided.has(id)) continue;
      decided.set(id, { id, scope, isOn: entries.some(([other, isOn]) => other === id && isOn) });
    }
  }
  const all = [...decided.values()];
  const on = all.filter(({ isOn }) => isOn);
  const onAt = on.some(({ scope }) => scope === "user") ? "user" : on[0]?.scope;
  const ids = on.filter(({ scope }) => scope === onAt).map(({ id }) => id);
  return {
    onAt,
    namedAt: all[0]?.scope ?? null,
    ...(ids.some((id) => id !== FAST_JEV_PLUGIN_ID) && { ids }),
  };
}

const PROJECT_FILES = ["local", "repoLocal", "project"] as const;
type ProjectFile = (typeof PROJECT_FILES)[number];

/**
 * Pure: what one file decides about `block.key`. A malformed file, block or value
 * refuses; only an absent one leaves it to the next file. This, turnsLegacyOn,
 * holdsKey and isHeld mirror the plugin's own check (hooks/consent.ts), which Engine
 * code cannot import once installed. tests/engine-jev-status.test.ts runs both over
 * the same files and fails when they answer differently.
 */
function says(layer: unknown, block: string, key: string, grant: unknown) {
  if (layer === null || layer === undefined || layer === NOT_FOUND_OUT) return "none";
  const settings = record(layer);
  if (!settings) return "refused";
  if (settings[block] === undefined) return "none";
  const values = record(settings[block]);
  if (!values) return "refused";
  if (!(key in values)) return "none";
  return values[key] === grant ? "granted" : "refused";
}
const saysEnabled = (layer: unknown) => says(layer, "enabledPlugins", ENGINE_JEV_PLUGIN_ID, true);
const saysConsent = (layer: unknown) => says(layer, "env", CONSENT_ENV_KEY, "1");

/** Pure: whether a file turns fast-jev-compaction on, from any marketplace. Any value
 *  but `false` counts: a list of versions enables a plugin too. */
function turnsLegacyOn(layer: unknown): boolean {
  const { enabledPlugins = {} } = record(layer) ?? {};
  const plugins = record(enabledPlugins);
  if (!plugins) return true;
  return Object.entries(plugins).some(([id, on]) => isLegacy(id) && on !== false);
}

/** Pure: whether a file sets a TypeSafe key, whatever its value or its name's case. */
function holdsKey(layer: unknown): boolean {
  const { env = {} } = record(layer) ?? {};
  const values = record(env);
  return !values || Object.keys(values).some((name) => name.toUpperCase() === "TYPESAFE_API_KEY");
}

/** Pure: whether a settings file stops engine-jev for a non-legacy reason. */
function isHeldByNonLegacy(layers: ConsentLayers): boolean {
  const { user, usersOwn = [] } = layers;
  const files = PROJECT_FILES.map((name) => layers[name]);
  return (
    [user, ...files].some((file) => file === MALFORMED) ||
    saysConsent(user) === "refused" ||
    files.some(holdsKey) ||
    usersOwn.some((name) =>
      [saysEnabled, saysConsent].some((ask) => ask(layers[name]) === "granted"),
    )
  );
}

/** Pure: whether a settings file stops engine-jev whatever the project approves. */
function isHeld(layers: ConsentLayers): boolean {
  const files = [layers.user, ...PROJECT_FILES.map((name) => layers[name])];
  return isHeldByNonLegacy(layers) || files.some(turnsLegacyOn);
}

/** Pure: whether any settings layer explicitly enables legacy fast-jev-compaction. */
function hasExplicitLegacyEnable(layers: ConsentLayers): boolean {
  return [layers.user, ...PROJECT_FILES.map((name) => layers[name])].some((file) =>
    legacyEntries(file).some(([, isOn]) => isOn),
  );
}

/** Pure: non-default legacy plugin ids enabled in any layer. */
function anyLegacyCopies(layers: ConsentLayers): Copies {
  const ids = [layers.user, ...PROJECT_FILES.map((name) => layers[name])]
    .flatMap(legacyEntries)
    .filter(([, isOn]) => isOn)
    .map(([id]) => id);
  return ids.some((id) => id !== FAST_JEV_PLUGIN_ID) ? { ids } : {};
}

/** Pure: the project file that grants what `ask` asks, a local value deciding first. */
function grantedAt(
  { local, repoLocal, project }: ConsentLayers,
  ask: (layer: unknown) => ReturnType<typeof says>,
): ProjectScope | undefined {
  for (const [scope, files] of [
    ["local", [local, repoLocal]],
    ["project", [project]],
  ] as const) {
    const answers = files.map(ask);
    if (answers.includes("refused")) return undefined;
    if (answers.includes("granted")) return scope;
  }
  return undefined;
}

/**
 * Pure: whether the project approved third-party compaction itself. A value in
 * local settings decides, so a local denial beats a project approval. Only the
 * string "1" approves; a malformed file, `env` block or value withholds.
 * projectConsent in compaction-trigger and drift-fuse mirrors this (plugins
 * cannot import Engine code).
 */
const projectConsented = (layers: ConsentLayers): boolean =>
  grantedAt(layers, saysConsent) !== undefined;

/**
 * Pure: the project file that turns engine-jev on, when the project also consents.
 * This is what the files say now, not what a session does. The plugin can refuse for
 * what no settings file here shows (a data rule, managed settings, no key in user
 * settings, a conversation that was on another folder), so it can stay native where
 * this says it sends. A session can also read its project settings from another
 * folder than this one, and then send where this says native.
 */
function engineJevAt(layers: ConsentLayers): ProjectScope | undefined {
  const enabledAt = grantedAt(layers, saysEnabled);
  return enabledAt && projectConsented(layers) ? enabledAt : undefined;
}

/** Pure: the compaction path a session in this project gets. */
export function resolveCompactionConsent(layers: ConsentLayers): CompactionConsent {
  const { onAt, namedAt, ...copies } = legacyAt(layers);
  const candidateEngineAt = isHeldByNonLegacy(layers) ? undefined : engineJevAt(layers);
  if (!onAt) {
    if (layers.legacyInventory === "loaded") {
      return {
        kind: "restart-required",
        reason: "legacy-loaded",
        ...(candidateEngineAt ? { enabledAt: candidateEngineAt } : {}),
        ...anyLegacyCopies(layers),
      };
    }
    if (candidateEngineAt && hasExplicitLegacyEnable(layers)) {
      return {
        kind: "restart-required",
        reason: "overlap",
        enabledAt: candidateEngineAt,
        ...anyLegacyCopies(layers),
      };
    }
    if (
      [layers.user, ...PROJECT_FILES.map((name) => layers[name])].some(
        hasMalformedCompactionPluginConfig,
      )
    ) {
      return { kind: "unknown", because: "unreadable file" };
    }
    if (layers.repoLocal === NOT_FOUND_OUT) return { kind: "unknown", because: "main folder" };
    if (layers.legacyInventory === "unknown") {
      return { kind: "unknown", because: "plugin inventory" };
    }
    const enabledAt = isHeld(layers) ? undefined : engineJevAt(layers);
    if (enabledAt) return { kind: "engine-jev", enabledAt };
    return { kind: "native", offAt: namedAt };
  }
  const consented = projectConsented(layers);
  if (onAt === "user") return { kind: "global", consented, ...copies };
  if (candidateEngineAt) {
    return { kind: "restart-required", reason: "overlap", enabledAt: onAt, ...copies };
  }
  return consented
    ? { kind: "consented", enabledAt: onAt, ...copies }
    : { kind: "unconsented", enabledAt: onAt, ...copies };
}

/** What is at `path`, or null when nothing is. A link whose target is gone also
 *  stats as ENOENT, so lstat tells it apart from a missing path. */
async function kindAt(path: string): Promise<"file" | "dir" | "other" | null> {
  const isMissing = (err: NodeJS.ErrnoException) => err.code === "ENOENT";
  try {
    const found = await stat(path);
    return found.isFile() ? "file" : found.isDirectory() ? "dir" : "other";
  } catch (err) {
    if (!isMissing(err as NodeJS.ErrnoException)) return "other";
    return lstat(path).then(
      () => "other" as const,
      (gone) => (isMissing(gone) ? null : "other"),
    );
  }
}

/** The top of the repository `dir` is in, the main working tree's for a worktree:
 *  null outside a repository, NOT_FOUND_OUT when git fails inside one. */
async function repoTop(dir: string): Promise<string | null | typeof NOT_FOUND_OUT> {
  const args = ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"];
  const [top, common] = (await runGit(args, { cwd: dir }).catch(() => "")).split("\n");
  // A submodule's common folder is inside its parent's .git, so its own top counts.
  const found = common?.endsWith("/.git") ? dirname(common) : top;
  if (found) return found;
  for (let at = resolve(dir); ; at = dirname(at)) {
    if ((await kindAt(join(at, ".git"))) !== null) return NOT_FOUND_OUT;
    if (at === dirname(at)) return null;
  }
}

/** Reads the settings files for `projectDir`: null for a missing file,
 *  MALFORMED for one that cannot be read or does not parse, which withholds
 *  consent. */
export async function readConsentLayers(
  claudeDir: string,
  projectDir: string,
): Promise<ConsentLayers> {
  // Only a missing file or folder is null: a file holding `null` or any other
  // non-object JSON is present but malformed, and must not fall through to a
  // lower layer. The kinds are checked first, because reading a named pipe would
  // never return.
  const read = async (path: string) => {
    const parent = await kindAt(dirname(path));
    if (parent === null) return null;
    if (parent !== "dir") return MALFORMED;
    const kind = await kindAt(path);
    if (kind === null) return null;
    if (kind !== "file") return MALFORMED;
    try {
      const value: unknown = JSON.parse(await readFile(path, "utf8"));
      return record(value) ? value : MALFORMED;
    } catch {
      return MALFORMED;
    }
  };
  const top = await repoTop(projectDir);
  const userPath = join(claudeDir, "settings.json");
  const projectPath = join(projectDir, ".claude", "settings.json");
  const localPath = join(projectDir, ".claude", "settings.local.json");
  const repoPath = typeof top === "string" ? join(top, ".claude", "settings.local.json") : null;
  const [user, project, local, repoLocal] = await Promise.all([
    read(userPath),
    read(projectPath),
    read(localPath),
    repoPath === null ? top : read(repoPath),
  ]);
  const landing = (path: string | null) =>
    path === null ? null : realpath(path).catch(() => null);
  const [userAt, ...landings] = await Promise.all(
    [userPath, localPath, repoPath, projectPath].map(landing),
  );
  // In the order of PROJECT_FILES.
  const usersOwn = PROJECT_FILES.filter((_, n) => userAt !== null && landings[n] === userAt);
  return { user, project, local, repoLocal, usersOwn };
}

const SCOPE_FILE: Record<SettingsScope, string> = {
  user: "~/.claude/settings.json",
  project: ".claude/settings.json",
  local: ".claude/settings.local.json",
};

/** Pure: the copies that are on, in words. Their names come from settings a repository
 *  can commit, and Claude reads the line, so only a plain plugin id is repeated. */
function named({ ids }: Copies): string {
  const isPlain = (id: string) => /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+$/.test(id);
  const names = ids?.map((id) =>
    isPlain(id) ? id : "fast-jev-compaction (a copy from another marketplace)",
  );
  return names ? [...new Set(names)].join(" and ") : "fast-jev-compaction";
}

/** One line describing the state, and whether it needs action. Never
 *  includes a key or any settings value besides the plugin flag and a plain id. */
export function describeCompactionConsent(consent: CompactionConsent): {
  line: string;
  warn: boolean;
} {
  switch (consent.kind) {
    case "native":
      return {
        line:
          consent.offAt === null
            ? "third-party compaction off (native)"
            : `third-party compaction off in ${SCOPE_FILE[consent.offAt]} (native)`,
        warn: false,
      };
    case "global":
      return {
        line: `${named(consent)} on in ${SCOPE_FILE.user}: it sends conversations to api.typesafe.ai from every project. ${consent.ids ? "Set every copy" : "Re-run setup, or set it"} to false there and enable it per project`,
        warn: true,
      };
    case "unconsented":
      return {
        line: `${named(consent)} on in ${SCOPE_FILE[consent.enabledAt]} without ${CONSENT_ENV_KEY}=1 in this project's own settings, so it can send conversations to api.typesafe.ai without this project's consent. Set ${CONSENT_ENV_KEY}=1 here, or set ${consent.ids ? "every copy" : "it"} to false in the main folder's ${SCOPE_FILE.local}`,
        warn: true,
      };
    case "consented":
      return {
        line: `legacy ${named(consent)} is active for this project (${SCOPE_FILE[consent.enabledAt]}, ${CONSENT_ENV_KEY}=1): conversations go to api.typesafe.ai without Touch ID. Retire it: disable ${consent.ids ? "every copy" : "it"} (false) across effective scopes (including the main folder's ${SCOPE_FILE.local}), restart or run /reload-plugins, and migrate to ${ENGINE_JEV_PLUGIN_ID} if you still want Jev compaction`,
        warn: true,
      };
    case "restart-required":
      return {
        line:
          consent.reason === "legacy-loaded"
            ? `restart required: settings disable legacy ${named(consent)}, but an active session or plugin inventory still shows it loaded${consent.enabledAt ? " (engine-jev stays blocked until reload)" : ""}. Restart existing sessions or run /reload-plugins`
            : `restart required: both legacy ${named(consent)} and ${ENGINE_JEV_PLUGIN_ID} are configured${consent.enabledAt ? ` (${SCOPE_FILE[consent.enabledAt]})` : ""}; engine-jev stays blocked while legacy fast-jev-compaction is enabled in any scope. Set ${consent.ids ? "every copy" : "fast-jev-compaction"} to false across effective scopes (including the main folder's ${SCOPE_FILE.local}) and restart or run /reload-plugins`,
        warn: true,
      };
    case "engine-jev":
      return {
        line: `engine-jev is on for this project (${SCOPE_FILE[consent.enabledAt]}, ${CONSENT_ENV_KEY}=1): it sends conversations to api.typesafe.ai when they compact, only after Touch ID on this Mac`,
        warn: false,
      };
    case "unknown":
      return {
        line:
          consent.because === "main folder"
            ? "unknown whether fast-jev-compaction or engine-jev can send this project's conversations to api.typesafe.ai: git could not say where this repository's main folder is, and its .claude/settings.local.json can turn either on"
            : consent.because === "plugin inventory"
              ? "unknown whether legacy fast-jev-compaction is still loaded in Claude Code's plugin inventory: claude plugin list could not be read or contained malformed entries. Run claude plugin list --json and restart or run /reload-plugins if fast-jev-compaction appears"
              : "unknown whether fast-jev-compaction can send this project's conversations to api.typesafe.ai: a settings file that can turn it on could not be read or holds malformed enabledPlugins entries. Check that ~/.claude/settings.json and the project's .claude/settings.json and .claude/settings.local.json hold valid JSON",
        warn: true,
      };
  }
}
