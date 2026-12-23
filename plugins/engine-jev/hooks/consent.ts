// Whether engine-jev may send this conversation right now. Every check judges one
// fresh snapshot (./snapshot.ts) with the pure functions below, and nothing is
// remembered between checks.
//
// projectSays decides the way projectConsent in compaction-trigger and drift-fuse
// does. A plugin is installed as its own folder and can import nothing outside
// it, so the logic is repeated here, with the setting it looks for as a
// parameter. tests/engine-jev.test.ts runs all three over the same cases and
// fails when one answers differently.
import { isConfirmed } from "./confirmation";
import { type ConsentEngine, isRecord, type SettingsFile, type Snapshot, takeSnapshot } from "./snapshot";

/** The id this plugin is enabled under. Another marketplace's copy is not it. */
const PLUGIN_ID = "engine-jev@cc-settings";

/** What the check found. `root` is the folder it checked, and `userKey` the TypeSafe
 *  key it saw, if any. "unconfirmed" is a folder where only the person's Touch ID is
 *  missing. "declined" is the project's own answer; "blocked" is anything else that
 *  stops a send. A reason is a fixed phrase that names no path, key or
 *  settings value. */
export type Consent =
  | { kind: "granted"; root: string; userKey?: string }
  | { kind: "unconfirmed"; root: string; userKey?: string; reason: string }
  | { kind: "declined"; reason: string }
  | { kind: "blocked"; reason: string };

/** What one settings object decides about one setting. */
type Says = "granted" | "refused" | "none";
type Setting = { name: string; says: (settings: unknown) => Says };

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

export const CONSENT = setting("env", "CC_TYPESAFE_PROJECT", "1");
const ENABLED = setting("enabledPlugins", PLUGIN_ID, true);

/** Whether a plugin id or name is fast-jev-compaction, from any marketplace. */
const isLegacy = (id: string): boolean => id.split("@")[0] === "fast-jev-compaction";

/** Whether settings turn fast-jev-compaction on, or cannot be read. Any value but
 *  `false` counts as on: a list of versions enables a plugin too. */
function turnsLegacyOn(settings: unknown): boolean {
  if (!isRecord(settings)) return true;
  const { enabledPlugins = {} } = settings;
  if (!isRecord(enabledPlugins)) return true;
  return Object.entries(enabledPlugins).some(([id, on]) => isLegacy(id) && on !== false);
}

/** Whether settings hold a TypeSafe key, whatever its value, or cannot be read. The
 *  case of its name does not matter: Windows ignores it in env names. */
function holdsKey(settings: unknown): boolean {
  if (!isRecord(settings)) return true;
  const { env = {} } = settings;
  return !isRecord(env) || Object.keys(env).some((name) => name.toUpperCase() === "TYPESAFE_API_KEY");
}

/** The TypeSafe key in user settings: nothing unless what Claude Code has loaded and
 *  the file on disk hold the same one. */
function userKey({ loaded, userFile }: Snapshot): string | undefined {
  const keyIn = (settings: unknown): unknown =>
    isRecord(settings) && isRecord(settings.env) ? settings.env.TYPESAFE_API_KEY : undefined;
  const key = keyIn(loaded.user);
  const isOnDisk = userFile.kind === "settings" && keyIn(userFile.settings) === key;
  return typeof key === "string" && isOnDisk ? key : undefined;
}

/** The contents of the files that have any. */
const contents = (files: readonly SettingsFile[]): Record<string, unknown>[] =>
  files.flatMap((file) => (file.kind === "settings" ? [file.settings] : []));

const projectFiles = ({ files }: Snapshot): SettingsFile[] => [...files.local, ...files.project];

/** Whether the session's plugin list rules fast-jev-compaction out. A session
 *  keeps a plugin that settings have since turned off until it reloads. An entry
 *  without a name and a state could be any plugin. */
const isLegacyUnloaded = (plugins: unknown): boolean =>
  Array.isArray(plugins) &&
  plugins.every(
    (plugin) =>
      isRecord(plugin) &&
      typeof plugin.name === "string" &&
      typeof plugin.state === "string" &&
      (!isLegacy(plugin.name) || plugin.state === "disabled"),
  );

/** What stops a send whatever the project says. The first that applies is the
 *  reason given. */
const HOLDS: readonly { reason: string; applies: (seen: Snapshot) => boolean }[] = [
  {
    // Claude Code asks for a missing answer, and for a name nobody knows yet, to
    // count as a rule in force.
    reason: "an organization data rule applies, or it is not known whether one does",
    applies: ({ dataRules }) => !Array.isArray(dataRules) || dataRules.length > 0,
  },
  {
    reason: "a settings file is there but cannot be read as settings",
    applies: (seen) => [seen.userFile, ...projectFiles(seen)].some((file) => file.kind === "unusable"),
  },
  {
    reason: "fast-jev-compaction is on or its settings entry is malformed",
    applies: (seen) =>
      [...Object.values(seen.loaded), ...contents([seen.userFile, ...projectFiles(seen)])].some(turnsLegacyOn),
  },
  {
    reason: "fast-jev-compaction is loaded, or the session's plugins cannot be listed",
    applies: ({ plugins }) => !isLegacyUnloaded(plugins),
  },
  {
    // A false for this plugin in user settings is not a no: installing it writes
    // one there, because it is off by default.
    reason: "user, --settings or managed settings refuse it",
    applies: ({ loaded, userFile }) =>
      [loaded.user, loaded.flag, loaded.policy, ...contents([userFile])].some((at) => CONSENT.says(at) === "refused") ||
      [loaded.flag, loaded.policy].some((at) => ENABLED.says(at) === "refused"),
  },
  {
    // The project means to choose whose TypeSafe account the conversation goes to.
    reason: "the project's settings hold a TypeSafe key",
    applies: (seen) => [seen.loaded.project, seen.loaded.local, ...contents(projectFiles(seen))].some(holdsKey),
  },
  {
    // The two are one file when the session is on the home folder, or by a link.
    reason: "a project settings file is the user's own, or it is not known where it leads",
    applies: (seen) => {
      const user = seen.userFile;
      if (user.kind === "settings" && user.realPath === undefined) return true;
      return projectFiles(seen).some((file) => {
        if (file.kind !== "settings") return false;
        if (![CONSENT, ENABLED].some((wanted) => wanted.says(file.settings) === "granted")) return false;
        return file.realPath === undefined || (user.kind === "settings" && file.realPath === user.realPath);
      });
    },
  },
];

/**
 * "granted" only when the project's own files turn the setting on: local decides
 * when it has a value, else project. A grant needs both the settings Claude Code
 * has loaded and a file on disk that still holds it. The loaded settings alone
 * can outlive the file, and answer `{}` both for a missing file and for one that
 * could not be loaded. A file alone never grants, one that refuses or is
 * unusable always refuses, and nothing read while it was changing grants.
 */
export function projectSays(seen: Snapshot, wanted: Setting): Consent {
  const unset: Consent = { kind: "declined", reason: `this project has not turned on ${wanted.name}` };
  for (const source of ["local", "project"] as const) {
    const loaded = wanted.says(seen.loaded[source]);
    const files = seen.files[source].map((file) => (file.kind === "settings" ? wanted.says(file.settings) : file.kind));
    if (files.includes("unusable")) {
      return { kind: "blocked", reason: `the ${source} settings file is there but cannot be read as settings` };
    }
    if (loaded === "refused" || files.includes("refused")) return unset;
    if (loaded === "none") continue;
    if (!files.includes("granted")) {
      return { kind: "blocked", reason: `${wanted.name} is loaded from ${source} settings, but no file there sets it` };
    }
    if (!seen.isSteady) return { kind: "blocked", reason: "the folder or its settings changed during the check" };
    return { kind: "granted", root: seen.root };
  }
  return unset;
}

/**
 * Whether the conversation may be sent from the folder the session is on. The
 * project's own files must turn on both this plugin and CC_TYPESAFE_PROJECT, each
 * decided on its own, nothing in HOLDS may apply, and the person must have confirmed
 * this very folder with Touch ID on this Mac. User settings, the process env and
 * plugin options are never asked for a grant.
 */
export async function maySend($: ConsentEngine): Promise<Consent> {
  const seen = await takeSnapshot($).catch(() => undefined);
  if (!seen) return { kind: "blocked", reason: "Claude Code could not answer the consent check" };
  const hold = HOLDS.find(({ applies }) => applies(seen));
  if (hold) return { kind: "blocked", reason: hold.reason };
  const enabled = projectSays(seen, ENABLED);
  const consent = enabled.kind === "granted" ? projectSays(seen, CONSENT) : enabled;
  if (consent.kind !== "granted") return consent;
  const found = { root: consent.root, userKey: userKey(seen) };
  if (isConfirmed(seen.confirmation)) return { kind: "granted", ...found };
  return { kind: "unconfirmed", ...found, reason: "nobody has confirmed this folder with Touch ID on this Mac" };
}
