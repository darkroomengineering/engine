// Everything the consent check judges, read in one pass: the settings Claude
// Code has loaded, the settings files on disk, the plugins the session has loaded,
// the organization's data rules and the folder's confirmation. Nothing here decides anything; ./consent.ts
// does, on one snapshot.

import { type Confirmation, type ConfirmationEngine, readConfirmation } from "./confirmation";

export const SOURCES = ["user", "project", "local", "flag", "policy"] as const;
export type Source = (typeof SOURCES)[number];

/** The host calls a snapshot makes. One that is missing fails the snapshot. */
export type ConsentEngine = {
  settings: { read: (args: { source: Source }) => Promise<unknown> };
  session: {
    root: () => Promise<string>;
    repo: () => Promise<{ root: string } | null>;
    info?: () => Promise<{ configRoot?: string; dataRules?: unknown }>;
  };
  fs: {
    stat: (path: string, options?: { resolve: boolean }) => Promise<{ kind: string; realPath?: string }>;
    read: (path: string) => Promise<string>;
  };
  env: { get: (name: string) => Promise<string | undefined> };
  store: ConfirmationEngine["store"];
  process: ConfirmationEngine["process"];
  state?: { get: (ref: { plugin: "engine"; key: "plugins" }) => Promise<{ value?: unknown }> };
};

/** A settings file on disk. "unusable" is one that is there but cannot be read
 *  as a JSON object. `realPath` is where the path lands once links are followed. */
export type SettingsFile =
  | { kind: "missing" }
  | { kind: "unusable" }
  | { kind: "settings"; settings: Record<string, unknown>; realPath?: string };

export type Snapshot = {
  /** The session's folder. */
  root: string;
  /** Whether nothing changed while it was read. A set read partly before a change
   *  and partly after it describes settings nobody chose. */
  isSteady: boolean;
  /** `undefined` when the host does not know which apply. */
  dataRules: unknown;
  /** What Claude Code has loaded. A missing or unloadable file answers `{}`. */
  loaded: Record<Source, unknown>;
  /** ~/.claude/settings.json, or the one CLAUDE_CONFIG_DIR names. */
  userFile: SettingsFile;
  /** The project's own files. */
  files: Record<"local" | "project", SettingsFile[]>;
  /** The session's loaded plugins. */
  plugins: unknown;
  /** The record of a touch for `root`, and the folder there now. */
  confirmation: Confirmation;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What is at `path`, or undefined when nothing is. Only an error that ends in
 * ` failed: ENOENT`, which Claude Code gives for a missing path and never for a
 * refusal, means nothing is there. A dead link has the kind `other`.
 */
async function lookAt($: Pick<ConsentEngine, "fs">, path: string): Promise<{ kind: string; realPath?: string } | undefined> {
  try {
    return await $.fs.stat(path, { resolve: true });
  } catch (error) {
    const isMissing = / failed: ENOENT$/.test(error instanceof Error ? error.message : String(error));
    return isMissing ? undefined : { kind: "unknown" };
  }
}

/** The settings file `name` in the config folder `dir`. The kinds are checked
 *  before the read, because reading a named pipe would never return. */
async function readFile($: Pick<ConsentEngine, "fs">, dir: string, name: string): Promise<SettingsFile> {
  const folder = await lookAt($, dir);
  if (folder === undefined) return { kind: "missing" };
  if (folder.kind !== "dir") return { kind: "unusable" };
  const file = await lookAt($, `${dir}/${name}`);
  if (file === undefined) return { kind: "missing" };
  if (file.kind !== "file") return { kind: "unusable" };
  try {
    const settings: unknown = JSON.parse(await $.fs.read(`${dir}/${name}`));
    return isRecord(settings) ? { kind: "settings", settings, realPath: file.realPath } : { kind: "unusable" };
  } catch {
    return { kind: "unusable" };
  }
}

/** The user's settings file: unusable when the env does not say where it is. */
async function readUserFile($: Pick<ConsentEngine, "env" | "fs">): Promise<SettingsFile> {
  const configured = await $.env.get("CLAUDE_CONFIG_DIR");
  if (configured) return readFile($, configured, "settings.json");
  const home = (await $.env.get("HOME")) || (await $.env.get("USERPROFILE"));
  return home ? readFile($, `${home}/.claude`, "settings.json") : { kind: "unusable" };
}

/** One pass over everything, each source and file read once. */
async function readAll($: ConsentEngine): Promise<Omit<Snapshot, "isSteady">> {
  const [root, repo, info, loadedEntries, userFile, pluginState] = await Promise.all([
    $.session.root(),
    $.session.repo(),
    $.session.info!(),
    Promise.all(SOURCES.map((source) => $.settings.read({ source }))),
    readUserFile($),
    $.state!.get({ plugin: "engine", key: "plugins" }),
  ]);
  const { configRoot, dataRules } = info;
  const [user, project, local, flag, policy] = loadedEntries;
  // Claude Code reads the project's settings from `configRoot` when it names
  // another folder. settings.local.json can also be at the session's root and at
  // the top of the repository (the main working tree's, for a worktree).
  const folder = configRoot ?? root;
  const localDirs = [...new Set([folder, root, repo?.root ?? root])];
  const [projectFile, localFiles, confirmation] = await Promise.all([
    readFile($, `${folder}/.claude`, "settings.json"),
    Promise.all(localDirs.map((at) => readFile($, `${at}/.claude`, "settings.local.json"))),
    readConfirmation($, root),
  ]);
  const files: Snapshot["files"] = { local: localFiles, project: [projectFile] };
  return {
    root,
    dataRules,
    loaded: { user, project, local, flag, policy },
    userFile,
    files,
    plugins: pluginState.value,
    confirmation,
  };
}

/**
 * Reads everything the check needs. What it answers comes from the first pass. A
 * whole second one shows whether anything changed meanwhile, and the data rules and
 * the folder are asked for once more at the end, against the same first pass. Throws
 * when the host cannot answer.
 */
export async function takeSnapshot($: ConsentEngine): Promise<Snapshot> {
  const seen = await readAll($);
  const again = await readAll($);
  const { dataRules } = await $.session.info!();
  const root = await $.session.root();
  const isSteady = [again, { ...seen, dataRules, root }].every((later) => JSON.stringify(later) === JSON.stringify(seen));
  return { ...seen, isSteady };
}
