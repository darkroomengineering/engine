// Whether third-party (TypeSafe Jev) compaction may run in a project.
//
// fast-jev-compaction is upstream code: it reads its key from the process env,
// settings and its own `apiKey` plugin option, and sends the conversation to
// api.typesafe.ai on every compaction wherever it is enabled. Engine cannot
// gate it from inside, so the boundary is where the plugin is enabled:
// Engine keeps it off at user scope, and a project that authorizes it enables
// it in its own .claude/settings.json (or settings.local.json) together with
// CC_TYPESAFE_PROJECT=1. Everywhere else Claude Code compacts natively.

import { join } from "node:path";
import { readJsonOrNull } from "./json-io.ts";

export const FAST_JEV_PLUGIN_ID = "fast-jev-compaction@fast-jev-compaction";
export const CONSENT_ENV_KEY = "CC_TYPESAFE_PROJECT";

/** Settings files Claude Code reads for a project, lowest precedence first. */
export type SettingsScope = "user" | "project" | "local";
type ProjectScope = Exclude<SettingsScope, "user">;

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
  /** This project enables it but has not set CC_TYPESAFE_PROJECT=1. */
  | { kind: "unconsented"; enabledAt: ProjectScope }
  /** This project enables it and set CC_TYPESAFE_PROJECT=1. */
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

/** CC_TYPESAFE_PROJECT as the session sees it: the settings `env` blocks
 *  (local over project over user) override the shell. */
function consentValue(layers: ConsentLayers, shell: string | undefined): string | undefined {
  for (const layer of [layers.local, layers.project, layers.user]) {
    const value = record(record(layer)?.env)?.[CONSENT_ENV_KEY];
    if (typeof value === "string") return value;
  }
  return shell;
}

/** Pure: the compaction path a session in this project gets. */
export function resolveCompactionConsent(
  layers: ConsentLayers,
  shellConsent: string | undefined,
): CompactionConsent {
  const scopes: SettingsScope[] = ["local", "project", "user"];
  const decidedAt = scopes.find((scope) => pluginFlag(layers[scope]) !== undefined);
  if (!decidedAt || pluginFlag(layers[decidedAt]) === false) {
    return { kind: "native", offAt: decidedAt ?? null };
  }
  const consented = consentValue(layers, shellConsent) === "1";
  if (decidedAt === "user") return { kind: "global", consented };
  return consented
    ? { kind: "consented", enabledAt: decidedAt }
    : { kind: "unconsented", enabledAt: decidedAt };
}

/** Reads the three settings files for `projectDir`. Unreadable or malformed
 *  files count as absent: the result then errs toward reporting native. */
export async function readConsentLayers(
  claudeDir: string,
  projectDir: string,
): Promise<ConsentLayers> {
  const read = (path: string) => readJsonOrNull(path).catch(() => null);
  const [user, project, local] = await Promise.all([
    read(join(claudeDir, "settings.json")),
    read(join(projectDir, ".claude", "settings.json")),
    read(join(projectDir, ".claude", "settings.local.json")),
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
        line: `fast-jev-compaction is enabled in ${SCOPE_FILE[consent.enabledAt]} without ${CONSENT_ENV_KEY}=1, so it sends conversations to api.typesafe.ai without this project's consent. Set both, or remove the entry`,
        warn: true,
      };
    case "consented":
      return {
        line: `third-party compaction on for this project (${SCOPE_FILE[consent.enabledAt]}, ${CONSENT_ENV_KEY}=1): conversations go to api.typesafe.ai when it compacts`,
        warn: false,
      };
  }
}
