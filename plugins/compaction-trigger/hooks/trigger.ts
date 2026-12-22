// compaction-trigger — a small function-hook plugin that asks Claude Code to
// compact the session once the live context passes a token threshold, tied to
// cc-settings' ~150K working-context ceiling rather than upstream verbatim
// compaction plugins' percentage-of-window trigger (which fires far too often
// on a 200K+ window model). Before requesting, it copies a rotated
// TYPESAFE_API_KEY from settings into the process env for a project that set
// CC_TYPESAFE_PROJECT=1, and takes it out for one that did not. See docs/hooks-reference.md
// "Function hooks (early access)".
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
  session: { root: () => Promise<string>; repo: () => Promise<{ root: string } | null> };
  fs: { stat: (path: string) => Promise<unknown>; read: (path: string) => Promise<string> };
};

/** What the consent check found. `root` is the folder it checked. "declined" is
 *  the project's own answer; "blocked" is a check that could not be trusted. */
export type Consent =
  | { kind: "granted"; root: string }
  | { kind: "declined"; reason: string }
  | { kind: "blocked"; reason: string };

const UNSET: Consent = { kind: "declined", reason: "this project has not set CC_TYPESAFE_PROJECT=1" };

/** What one settings object decides about CC_TYPESAFE_PROJECT. Only the string
 *  "1" grants; a malformed object, `env` block or value refuses. */
function consentIn(settings: unknown): "granted" | "refused" | "none" {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return "refused";
  const env = "env" in settings ? settings.env : undefined;
  if (env === undefined) return "none";
  if (!env || typeof env !== "object" || Array.isArray(env)) return "refused";
  if (!("CC_TYPESAFE_PROJECT" in env)) return "none";
  return env.CC_TYPESAFE_PROJECT === "1" ? "granted" : "refused";
}

/**
 * True when the settings file at `path` denies consent, or exists and cannot be
 * read as a JSON object. Only a stat that ends in ` failed: ENOENT`, which
 * Claude Code gives for a missing path and never for a refusal, means there is
 * no file; any other error refuses.
 */
async function fileRefuses($: Pick<ConsentEngine, "fs">, path: string): Promise<boolean> {
  try {
    await $.fs.stat(path);
  } catch (error) {
    return !/ failed: ENOENT$/.test(error instanceof Error ? error.message : String(error));
  }
  try {
    return consentIn(JSON.parse(await $.fs.read(path))) === "refused";
  } catch {
    return true;
  }
}

/**
 * "granted" only when the project approved TypeSafe itself: CC_TYPESAFE_PROJECT is
 * exactly "1" in its .claude/settings.local.json or, when local has no value,
 * its .claude/settings.json. The local value decides, so a local "0" beats a
 * project "1". ~/.claude/settings.json and the process env (an inherited shell,
 * or a value from before a withdrawal) are never a project's approval.
 *
 * The host answers `{}` both for a missing file and for one it could not load,
 * so each source's files are checked on disk too. They can only refuse: a grant
 * counts only when the host's loaded settings hold it.
 *
 * Claude Code reads settings.json from the session's root. It reads
 * settings.local.json from the top of the repository (the main working tree's,
 * for a worktree) and also from the root, so both are checked and either refuses.
 *
 * compaction-trigger and drift-fuse carry this block word for word, and it
 * mirrors Engine's projectConsented: plugins cannot import Engine code.
 */
export async function projectConsent($: ConsentEngine): Promise<Consent> {
  try {
    const root = await $.session.root();
    const repo = await $.session.repo();
    const localRoots = new Set([root, repo?.root ?? root]);
    const sources = [
      { source: "local", files: [...localRoots].map((dir) => `${dir}/.claude/settings.local.json`) },
      { source: "project", files: [`${root}/.claude/settings.json`] },
    ] as const;
    // Sequential: the project file is read only when local has no value, so an
    // unreadable project file cannot override an explicit local decision.
    for (const { source, files } of sources) {
      const loaded = consentIn(await $.settings.read({ source }));
      if (loaded === "refused") return UNSET;
      for (const file of files) if (await fileRefuses($, file)) return UNSET;
      if (loaded === "granted") return { kind: "granted", root };
    }
    return UNSET;
  } catch {
    return UNSET;
  }
}

type KeyEngine = Omit<ConsentEngine, "settings"> & {
  env: { get: (name: string) => Promise<string | undefined>; set: (name: string, value: string | undefined) => Promise<void> };
  settings: { read: (args?: { source?: "project" | "local" }) => Promise<Readonly<Record<string, unknown>>> };
};

export type KeySync = "refreshed" | "withheld" | "unchanged";

/**
 * Before a compaction, puts the TypeSafe key in the process env only for a
 * project that opted in. The verbatim plugin reads `$.env.get("TYPESAFE_API_KEY")`
 * before it reads settings, so an opted-in session started before a key
 * rotation kept sending the stale key and fell back to the built-in summary
 * on every 401: copy the rotated key in. Without opt-in, take any key out of
 * the env ("withheld"), so a consent withdrawn mid-session stops the env
 * route. This closes only Engine's route: the plugin also reads the key setup
 * stored in its own `apiKey` option, which this hook cannot reach (OSS-412).
 */
export async function syncTypesafeKey($: KeyEngine, consent: Consent): Promise<KeySync> {
  if (consent.kind !== "granted") {
    if ((await $.env.get("TYPESAFE_API_KEY")) === undefined) return "unchanged";
    await $.env.set("TYPESAFE_API_KEY", undefined);
    return "withheld";
  }
  const fromSettings = settingsTypesafeKey(await $.settings.read());
  if (!fromSettings) return "unchanged";
  const fromEnv = await $.env.get("TYPESAFE_API_KEY");
  if (fromEnv === fromSettings) return "unchanged";
  await $.env.set("TYPESAFE_API_KEY", fromSettings);
  return "refreshed";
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
            const sync = await syncTypesafeKey($, await projectConsent($));
            if (sync === "refreshed") $.ui.log("compaction-trigger: refreshed TYPESAFE_API_KEY from settings");
            if (sync === "withheld") {
              $.ui.log("compaction-trigger: TYPESAFE_API_KEY withheld; this project has not set CC_TYPESAFE_PROJECT=1");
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
