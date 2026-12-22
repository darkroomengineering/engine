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
import { dirname, join, resolve } from "node:path";
import { runGit } from "./git.ts";

export const FAST_JEV_PLUGIN_ID = "fast-jev-compaction@fast-jev-compaction";
export const ENGINE_JEV_PLUGIN_ID = "engine-jev@cc-settings";
export const CONSENT_ENV_KEY = "CC_TYPESAFE_PROJECT";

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
  /** This project enables it without its own CC_TYPESAFE_PROJECT=1. */
  | ({ kind: "unconsented"; enabledAt: ProjectScope } & Copies)
  /** This project enables it and set CC_TYPESAFE_PROJECT=1 itself. */
  | ({ kind: "consented"; enabledAt: ProjectScope } & Copies)
  /** fast-jev-compaction is off, and this project turned on engine-jev and set
   *  CC_TYPESAFE_PROJECT=1 itself. */
  | { kind: "engine-jev"; enabledAt: ProjectScope }
  /** Neither plugin is on in the files that were read, and one that can turn on
   *  fast-jev-compaction could not be looked for, or could not be read. */
  | { kind: "unknown"; because: "main folder" | "unreadable file" };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Pure: whether a plugin id is fast-jev-compaction, from any marketplace. */
const isLegacy = (id: string): boolean => id.split("@")[0] === "fast-jev-compaction";

/** Pure: what a file says about each fast-jev-compaction, as Claude Code reads it: `true`
 *  or a list of versions, even an empty one, loads it. Any other value but `false` is
 *  skipped as invalid. */
function legacyEntries(layer: unknown): Array<[id: string, isOn: boolean]> {
  return Object.entries(record(record(layer)?.enabledPlugins) ?? {})
    .filter(([id, on]) => isLegacy(id) && (typeof on === "boolean" || Array.isArray(on)))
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

/** Pure: whether a settings file stops engine-jev whatever the project approves. */
function isHeld(layers: ConsentLayers): boolean {
  const { user, usersOwn = [] } = layers;
  const files = PROJECT_FILES.map((name) => layers[name]);
  return (
    [user, ...files].some((file) => file === MALFORMED || turnsLegacyOn(file)) ||
    saysConsent(user) === "refused" ||
    files.some(holdsKey) ||
    usersOwn.some((name) =>
      [saysEnabled, saysConsent].some((ask) => ask(layers[name]) === "granted"),
    )
  );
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
  if (!onAt) {
    const enabledAt = isHeld(layers) ? undefined : engineJevAt(layers);
    if (enabledAt) return { kind: "engine-jev", enabledAt };
    if ([layers.user, ...PROJECT_FILES.map((name) => layers[name])].includes(MALFORMED)) {
      return { kind: "unknown", because: "unreadable file" };
    }
    if (layers.repoLocal === NOT_FOUND_OUT) return { kind: "unknown", because: "main folder" };
    return { kind: "native", offAt: namedAt };
  }
  const consented = projectConsented(layers);
  if (onAt === "user") return { kind: "global", consented, ...copies };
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
        line: `third-party compaction on for this project (${consent.ids ? `${named(consent)} in ` : ""}${SCOPE_FILE[consent.enabledAt]}, ${CONSENT_ENV_KEY}=1): conversations go to api.typesafe.ai when it compacts`,
        warn: false,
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
            : "unknown whether fast-jev-compaction can send this project's conversations to api.typesafe.ai: a settings file that can turn it on could not be read. Check that ~/.claude/settings.json and the project's .claude/settings.json and .claude/settings.local.json hold valid JSON",
        warn: true,
      };
  }
}
