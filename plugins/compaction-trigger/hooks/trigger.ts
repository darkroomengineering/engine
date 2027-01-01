// compaction-trigger — a small function-hook plugin that asks Claude Code to
// compact the session once the live context passes a token threshold, tied to
// cc-settings' ~150K working-context ceiling rather than upstream verbatim
// compaction plugins' percentage-of-window trigger (which fires far too often
// on a 200K+ window model). Before requesting, it copies a rotated
// TYPESAFE_API_KEY from settings into the process env for a project that set
// CC_TYPESAFE_PROJECT=1. For one that did not, it takes the key out and requests
// nothing while fast-jev-compaction is on. See docs/hooks-reference.md "Function
// hooks (early access)".
//
// Deliberately has NO runtime imports: `import type` erases at compile time,
// so this module can be unit-tested under `bun test` without resolving the
// 'claude-code' module specifier (it exists only as ambient types, generated
// by `/plugin-types`, never published to a registry bun could fetch).
import type { On, PluginOptions, Register, TurnCompleteInput } from "claude-code";

const DEFAULTS = {
  compactAtTokens: 150_000,
  minTurnsBetween: 3,
} as const;

export type TriggerConfig = {
  compactAtTokens: number;
  minTurnsBetween: number;
};

function optionNumber(options: PluginOptions, key: string, fallback: number): number {
  const value = options[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Reads the plugin's `userConfig` values; anything missing takes the defaults. */
export function resolveTriggerConfig(options: PluginOptions): TriggerConfig {
  return {
    compactAtTokens: optionNumber(options, "compactAtTokens", DEFAULTS.compactAtTokens),
    minTurnsBetween: optionNumber(options, "minTurnsBetween", DEFAULTS.minTurnsBetween),
  };
}

export type ShouldRequestInput = {
  /** `context.tokens` from `$.session.usage()`; absent before the first API
   *  response of a live window. */
  tokens: number | undefined;
  compactAtTokens: number;
  /** Turns elapsed (inclusive of the current one) since the last compaction
   *  this plugin requested. */
  turnsSince: number;
  minTurnsBetween: number;
  /** True while a compaction this plugin requested is still in flight. */
  compacting: boolean;
};

/**
 * Pure decision: should `turn.complete` ask `$.session.compact()` to run now?
 * No engine access, so it is exercised directly in tests without a fake `$`.
 */
export function shouldRequest(input: ShouldRequestInput): boolean {
  if (input.compacting) return false;
  if (input.turnsSince < input.minTurnsBetween) return false;
  if (typeof input.tokens !== "number") return false;
  return input.tokens >= input.compactAtTokens;
}

/** The TypeSafe key the settings `env` block holds, or undefined. */
export function settingsTypesafeKey(settings: Readonly<Record<string, unknown>>): string | undefined {
  const env = settings.env;
  if (!env || typeof env !== "object") return undefined;
  const value = (env as Record<string, unknown>).TYPESAFE_API_KEY;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

type ConsentEngine = {
  settings: { read: (args?: { source?: "project" | "local" }) => Promise<unknown> };
  session: {
    root: () => Promise<string>;
    repo: () => Promise<{ root: string } | null>;
    /** Older hosts have no such call. */
    info?: () => Promise<{ configRoot?: string }>;
  };
  fs: { stat: (path: string) => Promise<{ kind: string }>; read: (path: string) => Promise<string> };
};

/** What the consent check found. `root` is the folder it checked. "declined" is
 *  the project's own answer; "blocked" is a check that could not be trusted. A
 *  reason never quotes a settings file or a host error. */
export type Consent =
  | { kind: "granted"; root: string }
  | { kind: "declined"; reason: string }
  | { kind: "blocked"; reason: string };

const UNSET: Consent = { kind: "declined", reason: "this project has not set CC_TYPESAFE_PROJECT=1" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What one settings object decides about CC_TYPESAFE_PROJECT. Only the string
 *  "1" grants; a malformed object, `env` block or value refuses. */
function consentIn(settings: unknown): "granted" | "refused" | "none" {
  if (!isRecord(settings)) return "refused";
  if (settings.env === undefined) return "none";
  if (!isRecord(settings.env)) return "refused";
  if (!("CC_TYPESAFE_PROJECT" in settings.env)) return "none";
  return settings.env.CC_TYPESAFE_PROJECT === "1" ? "granted" : "refused";
}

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
 * What the settings file `name` in `folder`'s .claude decides; "unusable" when
 * something is there that cannot be read as a JSON object. The kinds are checked
 * before the read, because reading a named pipe would never return.
 */
async function fileSays(
  $: Pick<ConsentEngine, "fs">,
  folder: string,
  name: string,
  parentKind?: Promise<string | undefined>,
): Promise<"granted" | "refused" | "none" | "unusable"> {
  const [parent, kind] = await Promise.all([
    parentKind ?? kindAt($, `${folder}/.claude`),
    kindAt($, `${folder}/.claude/${name}`),
  ]);
  if (parent === undefined) return "none";
  if (parent !== "dir") return "unusable";
  if (kind === undefined) return "none";
  if (kind !== "file") return "unusable";
  try {
    const settings: unknown = JSON.parse(await $.fs.read(`${folder}/.claude/${name}`));
    return isRecord(settings) ? consentIn(settings) : "unusable";
  } catch {
    return "unusable";
  }
}

/** The `configRoot` from `$.session.info()`, or undefined when the host has no
 *  such call or does not set one. A call that exists and rejects propagates. */
async function sessionConfigRoot($: Pick<ConsentEngine, "session">): Promise<string | undefined> {
  let info: Promise<{ configRoot?: string }>;
  try {
    info = $.session.info!();
  } catch (error) {
    // A call the host does not have throws here; one that fails rejects below.
    if (error instanceof TypeError) return undefined;
    throw error;
  }
  return (await info).configRoot;
}

/**
 * "granted" only when the project approved TypeSafe itself: CC_TYPESAFE_PROJECT is
 * exactly "1" in its .claude/settings.local.json or, when local has no value,
 * its .claude/settings.json. The local value decides, so a local "0" beats a
 * project "1". ~/.claude/settings.json and the process env (an inherited shell,
 * or a value from before a withdrawal) are never a project's approval.
 *
 * A grant needs both the settings Claude Code has loaded and a file on disk that
 * still holds it. The loaded settings alone can outlive the file, and answer `{}`
 * both for a missing file and for one that could not be loaded. A file alone
 * never grants, and one that refuses or is unusable always refuses.
 *
 * settings.json is in the settings folder. settings.local.json can be there, at
 * the session's root and at the top of the repository (the main working tree's,
 * for a worktree), so all of them are checked.
 *
 * compaction-trigger and drift-fuse carry this block word for word, and it
 * mirrors Engine's projectConsented: plugins cannot import Engine code.
 */
export async function projectConsent($: ConsentEngine): Promise<Consent> {
  try {
    // Wave 1: read session identity and the local settings layer concurrently.
    const [root, repo, configRoot, localSettings] = await Promise.all([
      $.session.root(),
      $.session.repo(),
      sessionConfigRoot($),
      $.settings.read({ source: "local" }),
    ]);
    const folder = configRoot ?? root;
    const localFolders = [...new Set([folder, root, repo?.root ?? root])];
    const localLoaded = consentIn(localSettings);

    // Wave 2: inspect all local folders concurrently. Only when local has no
    // loaded value do we speculatively read the project layer in the same wave,
    // so an explicit local decision never touches project settings.
    const folderDir = kindAt($, `${folder}/.claude`);
    const localFilesPromise = Promise.all(
      localFolders.map((at) => fileSays($, at, "settings.local.json", at === folder ? folderDir : undefined)),
    );
    const projectPromise =
      localLoaded === "none"
        ? Promise.all([
            $.settings.read({ source: "project" }).then(
              (value) => ({ ok: true as const, value }),
              () => ({ ok: false as const }),
            ),
            fileSays($, folder, "settings.json", folderDir),
          ])
        : undefined;

    const localFiles = await localFilesPromise;
    if (localFiles.includes("unusable")) {
      return { kind: "blocked", reason: ".claude/settings.local.json is there but cannot be read as settings" };
    }
    if (localLoaded === "refused" || localFiles.includes("refused")) return UNSET;
    if (localLoaded === "granted") {
      if (!localFiles.includes("granted")) {
        return {
          kind: "blocked",
          reason: "CC_TYPESAFE_PROJECT=1 is loaded from .claude/settings.local.json, but that file does not set it",
        };
      }
      if ((await $.session.root()) !== root) {
        return { kind: "blocked", reason: "the session moved to another folder during the check" };
      }
      return { kind: "granted", root };
    }

    const [projectRead, projectFile] = await projectPromise!;
    if (!projectRead.ok) {
      return { kind: "blocked", reason: "Claude Code could not answer the consent check" };
    }
    const projectLoaded = consentIn(projectRead.value);
    if (projectFile === "unusable") {
      return { kind: "blocked", reason: ".claude/settings.json is there but cannot be read as settings" };
    }
    if (projectLoaded === "refused" || projectFile === "refused") return UNSET;
    if (projectLoaded === "none") return UNSET;
    if (projectFile !== "granted") {
      return {
        kind: "blocked",
        reason: "CC_TYPESAFE_PROJECT=1 is loaded from .claude/settings.json, but that file does not set it",
      };
    }
    if ((await $.session.root()) !== root) {
      return { kind: "blocked", reason: "the session moved to another folder during the check" };
    }
    return { kind: "granted", root };
  } catch {
    return { kind: "blocked", reason: "Claude Code could not answer the consent check" };
  }
}

type KeyEngine = Omit<ConsentEngine, "settings"> & {
  env: { get: (name: string) => Promise<string | undefined>; set: (name: string, value: string | undefined) => Promise<unknown> };
  settings: { read: (args?: { source?: "project" | "local" }) => Promise<Readonly<Record<string, unknown>>> };
};

/** "stuck" is a key that is still in the env after the attempt to take it out. */
export type KeySync = "refreshed" | "withheld" | "stuck" | "unchanged";

/**
 * Before a compaction, puts the TypeSafe key in the process env only for a
 * project that opted in. The verbatim plugin reads `$.env.get("TYPESAFE_API_KEY")`
 * before it reads settings, so an opted-in session started before a key
 * rotation kept sending the stale key and fell back to the built-in summary
 * on every 401: copy the rotated key in. Without opt-in, take any key out of
 * the env ("withheld"). That closes the env route only: the plugin also reads
 * the settings and its own `apiKey` option, so see senderHold (OSS-412).
 */
export async function syncTypesafeKey($: KeyEngine, consent: Consent): Promise<KeySync> {
  if (consent.kind !== "granted") {
    if ((await $.env.get("TYPESAFE_API_KEY")) === undefined) return "unchanged";
    await $.env.set("TYPESAFE_API_KEY", undefined);
    // Claude Code can answer a refused write without failing the call.
    return (await $.env.get("TYPESAFE_API_KEY")) === undefined ? "withheld" : "stuck";
  }
  const [settings, fromEnv] = await Promise.all([$.settings.read(), $.env.get("TYPESAFE_API_KEY")]);
  const fromSettings = settingsTypesafeKey(settings);
  if (!fromSettings) return "unchanged";
  if (fromEnv === fromSettings) return "unchanged";
  await $.env.set("TYPESAFE_API_KEY", fromSettings);
  return "refreshed";
}

type SenderEngine = Pick<ConsentEngine, "settings"> & {
  /** Older hosts have no such noun. */
  state?: { get: (ref: { plugin: "engine"; key: "plugins" }) => Promise<{ value?: unknown }> };
};

/** The plugins the session has loaded, or "no list" on a host without $.state.
 *  A host that has it answers undefined for a list it cannot give. */
async function loadedPlugins($: Pick<SenderEngine, "state">): Promise<unknown> {
  let read: Promise<{ value?: unknown }>;
  try {
    read = $.state!.get({ plugin: "engine", key: "plugins" });
  } catch (error) {
    // A call the host does not have throws here; one that fails rejects below.
    if (error instanceof TypeError) return "no list";
    throw error;
  }
  return (await read).value;
}

/** Whether a plugin id or name is fast-jev-compaction, from any marketplace. */
const isSender = (id: unknown): boolean => String(id).split("@")[0] === "fast-jev-compaction";

/**
 * Why a compaction must not be requested without consent, or undefined when
 * nothing would send it. fast-jev-compaction finds a key in the settings, where
 * setup stores one, and in its own `apiKey` option, so taking the key out of the
 * env does not stop it. Anything but a clear "off" holds the request back. The
 * loaded plugins count too: a session keeps a plugin that settings have since
 * turned off until it reloads. A fork under another plugin name goes unseen.
 */
export async function senderHold($: SenderEngine): Promise<string | undefined> {
  const on = "fast-jev-compaction is on and would send the conversation";
  const unknown = "could not tell whether fast-jev-compaction is on";
  try {
    const [settings, loadedResult] = await Promise.all([
      $.settings.read(),
      loadedPlugins($).then(
        (value) => ({ ok: true as const, value }),
        () => ({ ok: false as const }),
      ),
    ]);
    if (!isRecord(settings)) return unknown;
    const { enabledPlugins = {} } = settings;
    if (!isRecord(enabledPlugins)) return unknown;
    // Any value but `false` counts as on: a list of versions enables it too.
    if (Object.entries(enabledPlugins).some(([id, value]) => isSender(id) && value !== false)) return on;
    if (!loadedResult.ok) return unknown;
    const loaded = loadedResult.value;
    if (loaded === "no list") return undefined;
    if (!Array.isArray(loaded)) return unknown;
    if (!loaded.every(isRecord)) return unknown;
    return loaded.some((plugin) => isSender(plugin.name) && plugin.state !== "disabled") ? on : undefined;
  } catch {
    return unknown;
  }
}

/**
 * True for fast-jev-compaction's per-item decision dump (`decisions: t1:Bash:
 * drop_call/call=0.30/result=0.18 ...`, chunked as `decisions (2/3): ...`).
 * The plugin has no option to silence it; its summary line (`kept N/M
 * messages ...`) is the one worth the transcript row.
 */
export function isDecisionDump(text: string): boolean {
  return /^decisions(?: \(\d+\/\d+\))?: /.test(text);
}

type CompactionState = { kind: "idle"; turnsSince: number } | { kind: "compacting" };

// $ is never bound to a name: `claude plugin validate` requires every call on
// it to read as `$.noun.event(...)` at the call site, so every use below goes
// straight through a `$` parameter.
export const register: Register = (on: On, options: PluginOptions) => {
  const config = resolveTriggerConfig(options);
  let state: CompactionState = { kind: "idle", turnsSince: 0 };

  // A `$.ui.log` from a plugin seated beneath this one is a dispatch this
  // hook sees; rewriting `to` keeps the line in the debug log and off the
  // transcript. Only the decision dump is touched.
  on("ui.log", ($, event, next) => (isDecisionDump(event.text) ? next({ ...event, to: "debug" }) : next(event)));

  on("turn.complete", async ($, event: TurnCompleteInput, next) => {
    if (event.agentId || state.kind === "compacting") return next(event);
    state = { kind: "idle", turnsSince: state.turnsSince + 1 };
    try {
      const { context } = await $.session.usage();
      if (state.kind === "idle" && shouldRequest({
        tokens: context.tokens,
        compactAtTokens: config.compactAtTokens,
        turnsSince: state.turnsSince,
        minTurnsBetween: config.minTurnsBetween,
        compacting: false,
      })) {
        const turnsSince = state.turnsSince;
        state = { kind: "compacting" };
        try {
          try {
            let consent = await projectConsent($);
            let sync = await syncTypesafeKey($, consent);
            if (sync === "refreshed") $.ui.log("compaction-trigger: refreshed TYPESAFE_API_KEY from settings");
            if (consent.kind === "granted") {
              // The opt-in may have gone, or the session moved, while the key was synced.
              const { root } = consent;
              consent = await projectConsent($);
              if (consent.kind === "granted" && consent.root !== root) {
                consent = { kind: "blocked", reason: "the session moved to another folder during the check" };
              }
              if (consent.kind !== "granted") sync = await syncTypesafeKey($, consent);
            }
            if (consent.kind !== "granted") {
              if (sync === "withheld") $.ui.log(`compaction-trigger: TYPESAFE_API_KEY withheld; ${consent.reason}`);
              const hold =
                sync === "stuck" ? "TYPESAFE_API_KEY could not be taken out of the session" : await senderHold($);
              if (hold) {
                $.ui.log(`compaction-trigger: compaction not requested; ${hold}, and ${consent.reason}`);
                state = { kind: "idle", turnsSince: 0 };
                return next(event);
              }
            }
          } catch (error) {
            // Unknown whether Engine's key left the env: requesting now could
            // send with it for a project that never consented.
            $.ui.log(
              `compaction-trigger: compaction not requested; key check failed (${error instanceof Error ? error.message : String(error)})`,
            );
            state = { kind: "idle", turnsSince: 0 };
            return next(event);
          }
          const result = await $.session.compact();
          if (result.skip) {
            $.ui.log(`compaction-trigger: skipped: ${result.skip}`);
          } else {
            $.ui.log(`compaction-trigger: requested at ${context.tokens} tokens`);
          }
          state = { kind: "idle", turnsSince: 0 };
        } catch (error) {
          state = { kind: "idle", turnsSince };
          throw error;
        }
      }
    } catch (error) {
      $.ui.log(
        `compaction-trigger: skipped (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    return next(event);
  });
};
