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

import { lstat, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export const FAST_JEV_PLUGIN_ID = "fast-jev-compaction@fast-jev-compaction";
export const CONSENT_ENV_KEY = "CC_TYPESAFE_PROJECT";

/** Settings files Claude Code reads for a project, lowest precedence first. */
export type SettingsScope = "user" | "project" | "local";
type ProjectScope = Exclude<SettingsScope, "user">;

/** A settings file that exists but does not parse to a JSON object. */
export const MALFORMED = Symbol("malformed settings");

/** Each file's parsed content: null when absent, MALFORMED when unreadable. */
export interface ConsentLayers {
  user: unknown;
  project: unknown;
  local: unknown;
}

export type CompactionConsent =
  /** The plugin does not load here; Claude Code compacts natively. */
  | { kind: "native"; offAt: SettingsScope | null }
  /** Enabled in ~/.claude/settings.json: it sends in every project that does
   *  not turn it off itself, whatever this project decided. */
  | { kind: "global"; consented: boolean }
  /** This project enables it without its own CC_TYPESAFE_PROJECT=1. */
  | { kind: "unconsented"; enabledAt: ProjectScope }
  /** This project enables it and set CC_TYPESAFE_PROJECT=1 itself. */
  | { kind: "consented"; enabledAt: ProjectScope };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pluginFlag(layer: unknown): boolean | undefined {
  const flag = record(record(layer)?.enabledPlugins)?.[FAST_JEV_PLUGIN_ID];
  return typeof flag === "boolean" ? flag : undefined;
}

/**
 * Pure: whether the project approved third-party compaction itself. The local
 * file is read first and a value there decides, so a local denial beats a
 * project approval. Only the string "1" approves; a malformed file, `env`
 * block or value withholds. projectConsent in compaction-trigger and drift-fuse
 * mirrors this (plugins cannot import Engine code).
 */
export function projectConsented(local: unknown, project: unknown): boolean {
  for (const layer of [local, project]) {
    if (layer === null || layer === undefined) continue;
    const settings = record(layer);
    if (!settings) return false;
    if (settings.env === undefined) continue;
    const env = record(settings.env);
    if (!env) return false;
    if (!(CONSENT_ENV_KEY in env)) continue;
    return env[CONSENT_ENV_KEY] === "1";
  }
  return false;
}

/** Pure: the compaction path a session in this project gets. */
export function resolveCompactionConsent(layers: ConsentLayers): CompactionConsent {
  const scopes: SettingsScope[] = ["local", "project", "user"];
  const decidedAt = scopes.find((scope) => pluginFlag(layers[scope]) !== undefined);
  if (!decidedAt || pluginFlag(layers[decidedAt]) === false) {
    return { kind: "native", offAt: decidedAt ?? null };
  }
  const consented = projectConsented(layers.local, layers.project);
  if (decidedAt === "user") return { kind: "global", consented };
  return consented
    ? { kind: "consented", enabledAt: decidedAt }
    : { kind: "unconsented", enabledAt: decidedAt };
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

/** Reads the three settings files for `projectDir`: null for a missing file,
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
  const read = async (folder: string, name: string) => {
    const parent = await kindAt(folder);
    if (parent === null) return null;
    if (parent !== "dir") return MALFORMED;
    const path = join(folder, name);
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
  const [user, project, local] = await Promise.all([
    read(claudeDir, "settings.json"),
    read(join(projectDir, ".claude"), "settings.json"),
    read(join(projectDir, ".claude"), "settings.local.json"),
  ]);
  return { user, project, local };
}

const SCOPE_FILE: Record<SettingsScope, string> = {
  user: "~/.claude/settings.json",
  project: ".claude/settings.json",
  local: ".claude/settings.local.json",
};

/** One line describing the state, and whether it needs action. Never
 *  includes a key or any settings value besides the plugin flag. */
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
        line: `fast-jev-compaction is enabled in ${SCOPE_FILE.user} and sends conversations to api.typesafe.ai from every project. Re-run setup, or set it to false there and enable it per project`,
        warn: true,
      };
    case "unconsented":
      return {
        line: `fast-jev-compaction is enabled in ${SCOPE_FILE[consent.enabledAt]} without ${CONSENT_ENV_KEY}=1 in this project's own settings, so it can send conversations to api.typesafe.ai without this project's consent. Set ${CONSENT_ENV_KEY}=1 here, or set the plugin to false in ${SCOPE_FILE.local}`,
        warn: true,
      };
    case "consented":
      return {
        line: `third-party compaction on for this project (${SCOPE_FILE[consent.enabledAt]}, ${CONSENT_ENV_KEY}=1): conversations go to api.typesafe.ai when it compacts`,
        warn: false,
      };
  }
}
