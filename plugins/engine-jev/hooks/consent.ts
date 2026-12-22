// Whether engine-jev may send this conversation right now. Nothing here is
// remembered between calls: every answer is read again from the host and disk.
//
// kindAt, fileSays, settingsFolder and projectSays decide the way projectConsent
// in compaction-trigger and drift-fuse does. A plugin is installed as its own
// folder and can import nothing outside it, so the logic is repeated here, with
// the setting it looks for as a parameter. tests/engine-jev.test.ts runs all
// three over the same cases and fails when one answers differently.

/** The id this plugin is enabled under. Another marketplace's copy is not it. */
export const PLUGIN_ID = "engine-jev@cc-settings";

/** The host calls the check makes. Optional ones are missing on older hosts. */
export type ConsentEngine = {
  settings: { read: (args?: { source?: "user" | "project" | "local" | "flag" | "policy" }) => Promise<unknown> };
  session: {
    root: () => Promise<string>;
    repo: () => Promise<{ root: string } | null>;
    info?: () => Promise<{ configRoot?: string }>;
  };
  fs: { stat: (path: string) => Promise<{ kind: string }>; read: (path: string) => Promise<string> };
  env: { get: (name: string) => Promise<string | undefined> };
  state?: { get: (ref: { plugin: "engine"; key: "plugins" }) => Promise<{ value?: unknown }> };
};

/** What the check found. `root` is the folder it checked. "declined" is the
 *  project's own answer; "blocked" is a check that could not be trusted. A reason
 *  is a fixed phrase that names no path, key or settings value. */
export type Consent =
  | { kind: "granted"; root: string }
  | { kind: "declined"; reason: string }
  | { kind: "blocked"; reason: string };

/** What one settings object decides about one setting. */
type Says = "granted" | "refused" | "none";
type Setting = { name: string; says: (settings: unknown) => Says };

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A setting `block.key` that only `grant` turns on. A malformed object, block
 *  or value refuses; only an absent one leaves the decision to the next file. */
const setting = (block: string, key: string, grant: unknown): Setting => ({
  name: key,
  says(settings) {
    if (!isRecord(settings)) return "refused";
    const values = settings[block];
    if (values === undefined) return "none";
    if (!isRecord(values)) return "refused";
    if (!(key in values)) return "none";
    return values[key] === grant ? "granted" : "refused";
  },
});

const CONSENT = setting("env", "CC_TYPESAFE_PROJECT", "1");
const ENABLED = setting("enabledPlugins", PLUGIN_ID, true);

/** Whether a plugin id or name is fast-jev-compaction, from any marketplace. */
const isLegacy = (id: unknown): boolean => String(id).split("@")[0] === "fast-jev-compaction";

/** "refused" when fast-jev-compaction is on or its entry cannot be read. Any
 *  value but `false` counts as on: a list of versions enables a plugin too. */
const LEGACY: Setting = {
  name: "fast-jev-compaction",
  says(settings) {
    if (!isRecord(settings)) return "refused";
    const { enabledPlugins = {} } = settings;
    if (!isRecord(enabledPlugins)) return "refused";
    return Object.entries(enabledPlugins).some(([id, on]) => isLegacy(id) && on !== false) ? "refused" : "none";
  },
};

/**
 * The kind of what is at `path`, or undefined when nothing is. Only an error
 * that ends in ` failed: ENOENT`, which Claude Code gives for a missing path and
 * never for a refusal, means nothing is there. A dead link has the kind `other`.
 */
async function kindAt($: Pick<ConsentEngine, "fs">, path: string): Promise<string | undefined> {
  try {
    return (await $.fs.stat(path)).kind;
  } catch (error) {
    const missing = / failed: ENOENT$/.test(error instanceof Error ? error.message : String(error));
    return missing ? undefined : "unknown";
  }
}

/**
 * What the settings file `name` in the config folder `dir` decides; "unusable"
 * when something is there that cannot be read as a JSON object. The kinds are
 * checked before the read, because reading a named pipe would never return.
 */
async function fileSays(
  $: Pick<ConsentEngine, "fs">,
  dir: string,
  name: string,
  wanted: Setting,
): Promise<Says | "unusable"> {
  const parent = await kindAt($, dir);
  if (parent === undefined) return "none";
  if (parent !== "dir") return "unusable";
  const kind = await kindAt($, `${dir}/${name}`);
  if (kind === undefined) return "none";
  if (kind !== "file") return "unusable";
  try {
    const settings: unknown = JSON.parse(await $.fs.read(`${dir}/${name}`));
    return isRecord(settings) ? wanted.says(settings) : "unusable";
  } catch {
    return "unusable";
  }
}

/** The folder Claude Code reads the project's settings from: `configRoot` when
 *  it names another one, else the session's root. */
async function settingsFolder($: Pick<ConsentEngine, "session">, root: string): Promise<string> {
  let info: Promise<{ configRoot?: string }>;
  try {
    info = $.session.info!();
  } catch (error) {
    // A call the host does not have throws here; one that fails rejects below.
    if (error instanceof TypeError) return root;
    throw error;
  }
  return (await info).configRoot ?? root;
}

/** The project's settings files, the deciding one first. settings.local.json can
 *  be in the settings folder, at the session's root and at the top of the
 *  repository (the main working tree's, for a worktree). */
async function projectSources($: Pick<ConsentEngine, "session">, root: string) {
  const repo = await $.session.repo();
  const folder = await settingsFolder($, root);
  return [
    { source: "local", name: "settings.local.json", folders: new Set([folder, root, repo?.root ?? root]) },
    { source: "project", name: "settings.json", folders: new Set([folder]) },
  ] as const;
}

/**
 * "granted" only when the project's own files turn the setting on: local decides
 * when it has a value, else project. A grant needs both the settings Claude Code
 * has loaded and a file on disk that still holds it. The loaded settings alone
 * can outlive the file, and answer `{}` both for a missing file and for one that
 * could not be loaded. A file alone never grants, and one that refuses or is
 * unusable always refuses.
 */
async function projectSays($: ConsentEngine, wanted: Setting): Promise<Consent> {
  const unset: Consent = { kind: "declined", reason: `this project has not turned on ${wanted.name}` };
  try {
    const root = await $.session.root();
    // Sequential: the project file is read only when local has no value, so an
    // unreadable project file cannot override an explicit local decision.
    for (const { source, name, folders } of await projectSources($, root)) {
      const loaded = wanted.says(await $.settings.read({ source }));
      const files: Awaited<ReturnType<typeof fileSays>>[] = [];
      for (const at of folders) files.push(await fileSays($, `${at}/.claude`, name, wanted));
      if (files.includes("unusable")) {
        return { kind: "blocked", reason: `${name} is there but cannot be read as settings` };
      }
      if (loaded === "refused" || files.includes("refused")) return unset;
      if (loaded === "none") continue;
      if (!files.includes("granted")) {
        return { kind: "blocked", reason: `${wanted.name} is loaded from ${name}, but that file does not set it` };
      }
      if ((await $.session.root()) !== root) {
        return { kind: "blocked", reason: "the session moved to another folder during the check" };
      }
      return { kind: "granted", root };
    }
    return unset;
  } catch {
    return { kind: "blocked", reason: "Claude Code could not answer the consent check" };
  }
}

/** Whether the project set CC_TYPESAFE_PROJECT=1 itself. */
export const projectConsent = ($: ConsentEngine): Promise<Consent> => projectSays($, CONSENT);

/** Claude Code's config folder, or undefined when the env does not say. */
async function configFolder($: Pick<ConsentEngine, "env">): Promise<string | undefined> {
  const configured = await $.env.get("CLAUDE_CONFIG_DIR");
  if (configured) return configured;
  const home = (await $.env.get("HOME")) || (await $.env.get("USERPROFILE"));
  return home ? `${home}/.claude` : undefined;
}

/**
 * Why nothing may be sent beside fast-jev-compaction, or undefined when it is
 * clearly off: in every settings scope, in every settings file on disk and among
 * the plugins the session has loaded. A session keeps a plugin that settings
 * have since turned off until it reloads. A host that cannot list its plugins
 * leaves that open, so it counts as unknown.
 */
async function legacyHold($: ConsentEngine): Promise<string | undefined> {
  const on = "fast-jev-compaction is on or its settings entry is malformed";
  const unknown = "could not tell whether fast-jev-compaction is on";
  try {
    for (const source of ["user", "project", "local", "flag", "policy"] as const) {
      if (LEGACY.says(await $.settings.read({ source })) === "refused") return on;
    }
    const config = await configFolder($);
    if (config === undefined) return unknown;
    const files = [await fileSays($, config, "settings.json", LEGACY)];
    for (const { name, folders } of await projectSources($, await $.session.root())) {
      for (const at of folders) files.push(await fileSays($, `${at}/.claude`, name, LEGACY));
    }
    if (files.includes("refused")) return on;
    if (files.includes("unusable")) return unknown;
    const { value: loaded } = await $.state!.get({ plugin: "engine", key: "plugins" });
    if (!Array.isArray(loaded) || !loaded.every(isRecord)) return unknown;
    return loaded.some((plugin) => isLegacy(plugin.name) && plugin.state !== "disabled") ? on : undefined;
  } catch {
    return unknown;
  }
}

/**
 * Whether the conversation may be sent from the folder the session is on. The
 * project's own files must turn on both this plugin and CC_TYPESAFE_PROJECT, each
 * decided on its own, and fast-jev-compaction must be off. User settings, the
 * process env and plugin options are never asked for a grant.
 */
export async function maySend($: ConsentEngine): Promise<Consent> {
  const hold = await legacyHold($);
  if (hold) return { kind: "blocked", reason: hold };
  const enabled = await projectSays($, ENABLED);
  if (enabled.kind !== "granted") return enabled;
  const consent = await projectSays($, CONSENT);
  if (consent.kind === "granted" && consent.root !== enabled.root) {
    return { kind: "blocked", reason: "the session moved to another folder during the check" };
  }
  return consent;
}
