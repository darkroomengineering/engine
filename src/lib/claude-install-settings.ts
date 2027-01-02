import { existsSync, realpathSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { McpStdioServer } from "../schemas/mcp.ts";
import type { PersonalOverrides } from "../schemas/personal-overrides.ts";
import { Settings } from "../schemas/settings.ts";
import { type EngineDescriptor, ensureEngineInstalled } from "./code-intel-engine.ts";
import { browseeHelperPath } from "./codex-install-state.ts";
import { debug, info, progressArrow, progressOk, warn, withProgress } from "./colors.ts";
import {
  ENGINE_JEV_PLUGIN_ID,
  FAST_JEV_PLUGIN_ID,
  isEngineJevPlugin,
  isLegacyCompactionPlugin,
} from "./compaction-consent.ts";
import { composeSettings } from "./compose-settings.ts";
import {
  applyDarkroomSettingsFilter,
  DARKROOM_ENV_KEYS,
  DARKROOM_PERMISSION_ALLOW_RULES,
  DARKROOM_PERMISSION_ASK_RULES,
} from "./darkroom-layer.ts";
import { runGit } from "./git.ts";
import { writeFingerprint as writeHooksFingerprint } from "./hooks-fingerprint.ts";
import { atomicWriteJson, readJsonOrNull } from "./json-io.ts";
import { applyLightProfile, type Profile, stripManagedSettings } from "./light-profile.ts";
import {
  CLAUDE_JSON_PATH,
  installMcpToClaudeJson,
  type McpServers,
  pruneSettingsMcpServers,
  removeManagedMcpServers,
} from "./mcp.ts";
import { asRecord, canonicalKey } from "./merge-keyed.ts";
import { ensureSystemPackage, getInstallHint } from "./packages.ts";
import { appliedByMerge, appliedOverrides, readPersonalOverrides } from "./personal-overrides.ts";
import { ensurePinnedTool, TLDR_CODE_TOOL } from "./pinned-tools.ts";
import { CLAUDE_DIR, hasCommand, isWindows } from "./platform.ts";
import {
  collectText,
  KILL_DRAIN_GRACE_MS,
  killProcessTree,
  settlesWithin,
} from "./process-tree.ts";
import { isInteractive, promptSecret } from "./prompts.ts";
import { type SettingsBaseline, writeSettingsBaseline } from "./settings-baseline.ts";
import { mergeSettings, printMergeAccounting } from "./settings-merge.ts";

const WORKTREE_EVENTS = ["WorktreeCreate", "WorktreeRemove"] as const;

export function withWorktreeHooks<T extends { hooks?: Record<string, unknown> }>(
  settings: T,
  wire: boolean,
): T {
  if (wire || !settings.hooks) return settings;
  const hooks = { ...settings.hooks };
  for (const event of WORKTREE_EVENTS) delete hooks[event];
  return { ...settings, hooks };
}

/**
 * Drop Darkroom-only settings keys that a previous `--darkroom` install wrote
 * (recorded in `baselineSettings`) and the current Core (`--no-darkroom`) team
 * settings no longer supply. Only removes exact matches against the prior team
 * baseline so genuine user customizations survive.
 */
function pruneDisabledDarkroomSettings(
  merged: Record<string, unknown>,
  teamSettings: Record<string, unknown>,
  baselineSettings: Record<string, unknown> | undefined,
): { next: Record<string, unknown>; changed: boolean } {
  if (!baselineSettings) return { next: merged, changed: false };
  let changed = false;
  const next = structuredClone(merged);

  for (const key of ["outputStyle", "attribution"] as const) {
    if (
      !(key in teamSettings) &&
      key in baselineSettings &&
      key in next &&
      canonicalKey(next[key]) === canonicalKey(baselineSettings[key])
    ) {
      delete next[key];
      changed = true;
    }
  }

  const baselineEnv = asRecord(baselineSettings.env);
  const teamEnv = asRecord(teamSettings.env);
  if (next.env && typeof next.env === "object" && !Array.isArray(next.env)) {
    const mergedEnv = next.env as Record<string, unknown>;
    for (const key of DARKROOM_ENV_KEYS) {
      if (
        !(key in teamEnv) &&
        key in baselineEnv &&
        key in mergedEnv &&
        mergedEnv[key] === baselineEnv[key]
      ) {
        delete mergedEnv[key];
        changed = true;
      }
    }
  }

  const baselinePerms = asRecord(baselineSettings.permissions);
  const teamPerms = asRecord(teamSettings.permissions);
  if (
    next.permissions &&
    typeof next.permissions === "object" &&
    !Array.isArray(next.permissions)
  ) {
    const mergedPerms = next.permissions as Record<string, unknown>;
    const pruneField = (field: "allow" | "ask", darkroomRules: readonly string[]): void => {
      const currentList = mergedPerms[field];
      const baselineList = baselinePerms[field];
      if (!Array.isArray(currentList) || !Array.isArray(baselineList)) return;
      const teamSet = new Set(
        Array.isArray(teamPerms[field]) ? (teamPerms[field] as unknown[]) : [],
      );
      const baselineSet = new Set(baselineList);
      const toDrop = new Set(
        darkroomRules.filter((rule) => baselineSet.has(rule) && !teamSet.has(rule)),
      );
      if (toDrop.size === 0) return;
      const filtered = currentList.filter((rule) => typeof rule !== "string" || !toDrop.has(rule));
      if (filtered.length !== currentList.length) {
        mergedPerms[field] = filtered;
        changed = true;
      }
    };
    pruneField("allow", DARKROOM_PERMISSION_ALLOW_RULES);
    pruneField("ask", DARKROOM_PERMISSION_ASK_RULES);
  }

  return { next, changed };
}

// --- Settings + MCP install ---------------------------------------------

export async function installSettings(
  source: string,
  version: string,
  interactive: boolean,
  profile: Profile,
  engine: EngineDescriptor,
  // Prior sentinel's exact echo of what a previous install wrote for
  // engine-managed MCP servers (SentinelInfo.mcpWritten) — threaded through to
  // installMcpToClaudeJson so it can recognize its own stale output even after
  // the live ENGINES registry's serverInstructions text has since changed.
  // Undefined/null on a first install or a pre-fix sentinel.
  priorMcpWritten?: Record<string, unknown> | null,
  // The PREVIOUS install's settings baseline, read by the caller BEFORE
  // runFullInstall — removeClaudeFilesWithHashes deletes the managed
  // footprint (baseline included) ahead of this function, so a read here
  // would always come back null. Settings-only migrations can store the prior
  // team contribution in the sentinel when the installed profile owns no baseline.
  priorSettingsBaseline?: SettingsBaseline | null,
  // The overrides setup confirmed; read here only when the caller passes none.
  confirmedOverrides?: PersonalOverrides,
  // The team settings those overrides were checked against. Composing again
  // could merge a rule the source started shipping after the check.
  checkedTeamSettings?: Record<string, unknown>,
  baseline: "file" | "sentinel" = "file",
  darkroom = true,
): Promise<{
  overridden: string[];
  mcpWritten: McpServers | null;
  settingsProvenance?: SettingsBaseline;
}> {
  const userSettingsPath = join(CLAUDE_DIR, "settings.json");

  if (profile === "light") {
    // Compose the unfiltered baseline so switching from a prior --darkroom
    // full install to light strips every Darkroom setting and MCP server too.
    const fullComposed = await composeSettings(source);
    // Light = raw Claude Code. Build the target settings:
    //   - Start from the light baseline ($schema + statusLine only).
    //   - If an existing settings.json is present, strip cc-settings' managed
    //     footprint from it first (so a prior full install doesn't survive the
    //     switch), then overlay $schema + statusLine.
    const lightBaseline = applyLightProfile(fullComposed);
    const teamMcp = structuredClone(fullComposed.mcpServers ?? {}) as McpServers;
    await pruneSettingsMcpServers(userSettingsPath, teamMcp, priorMcpWritten);
    const existingRaw = await readJsonOrNull(userSettingsPath);
    let result: Record<string, unknown>;
    if (existingRaw === null || typeof existingRaw !== "object") {
      // Fresh install — write the light baseline directly.
      result = lightBaseline;
    } else {
      // Existing settings.json: strip cc-settings footprint, then overlay the
      // light baseline. applyLightProfile emits ONLY $schema + statusLine, and
      // only when present in the composed settings, so a plain spread is exact.
      const { mcpServers: _managedMcp, ...settingsWithoutMcp } = fullComposed;
      const cleaned = stripManagedSettings(
        existingRaw as Record<string, unknown>,
        settingsWithoutMcp,
        priorSettingsBaseline?.team_settings,
      );
      result = { ...cleaned, ...lightBaseline };
    }
    await atomicWriteJson(userSettingsPath, result);

    // Light has no team MCP servers. Remove any cc-settings-managed servers
    // that may have been written to ~/.claude.json by a prior full install.
    await removeManagedMcpServers(fullComposed, CLAUDE_JSON_PATH, priorMcpWritten);

    // Fingerprint the (empty/light) hooks block for the integrity check —
    // straight from the in-memory object, no disk re-read.
    await fingerprintSettingsHooks(result);
    // Light ships no MCP servers: nothing can be overridden, and nothing is
    // ours to remember having written.
    return { overridden: [], mcpWritten: null };
  }

  // Compose team settings from config/ fragments and apply the Core/Darkroom
  // filter. composeSettings schema-validates the composed object and throws on
  // a bad fragment, so everything below can trust the in-memory object.
  const fullComposed =
    checkedTeamSettings ?? applyDarkroomSettingsFilter(await composeSettings(source), darkroom);

  // Full profile path. MCP servers are installed to ~/.claude.json ONLY.
  //
  // Claude Code does not read `mcpServers` from settings.json at user scope —
  // measured three ways against the real binary (a server present only in
  // settings.json never appears in `claude mcp list`; with ~/.claude.json
  // present but lacking the key, `claude mcp list` reports "No MCP servers
  // configured", so it isn't even a fallback), and corroborated by the official
  // docs' configuration-locations table, which lists MCP storage as
  // `~/.claude.json` / `.mcp.json` and never settings.json.
  //
  // cc-settings used to write the block to BOTH files, which bought nothing and
  // cost a second ownership algorithm, a preservation prompt guarding config
  // nothing reads, and the H9 bug class — a defect whose entire content was the
  // inert copy disagreeing with the real one. See nuclear-review-2026-07-29 F6.
  //
  // Clone before mutating so the composed fragment is not aliased.
  const teamMcp = structuredClone(fullComposed.mcpServers ?? {}) as McpServers;
  const tldrEntry = teamMcp.tldr as McpStdioServer | undefined;
  if (tldrEntry) {
    tldrEntry.command = engine.mcp.command;
    tldrEntry.args = engine.mcp.args;
    tldrEntry.serverInstructions = engine.serverInstructions;
  }
  const browsee = browseeHelperPath(homedir());
  if (browsee && !Object.hasOwn(teamMcp, "browsee")) {
    teamMcp.browsee = { command: browsee };
  }
  // One-time migration: drop the inert block a prior install wrote into
  // settings.json. Scoped to entries cc-settings itself wrote (per the
  // mcp_written sentinel) or that still match what we ship — anything the user
  // added by hand stays, even though it is equally inert there.
  const prunedInertMcp = await pruneSettingsMcpServers(userSettingsPath, teamMcp, priorMcpWritten);
  // mcpServers is deliberately absent from what the merger sees, so it is
  // neither written nor re-added on top of the prune above.
  const { mcpServers: _composedMcp, ...composedForMerge } = fullComposed;
  // --migrate-only merges settings without copying src/, so wire the hooks only
  // when their script is already installed.
  const settingsForMerge = withWorktreeHooks(
    composedForMerge,
    !isWindows() &&
      existsSync(join(CLAUDE_DIR, "src", "hooks", "worktree-cow.ts")) &&
      existsSync(join(CLAUDE_DIR, "src", "lib", "cow-worktree.ts")),
  );
  // The previous team's contribution lets the merge decide three-way: prune
  // env keys cc-settings retired, and move values still equal to what that
  // team supplied onto changed defaults, while user edits keep winning.
  // A legacy merged snapshot cannot establish ownership. Missing/corrupt
  // provenance degrades to registry-only prune and plain user-wins.
  const baselineSettings = priorSettingsBaseline?.team_settings;
  const personalOverrides = confirmedOverrides ?? readPersonalOverrides(CLAUDE_DIR);
  const accounting = await mergeSettings(
    userSettingsPath,
    settingsForMerge as Record<string, unknown>,
    userSettingsPath,
    { interactive, sourceDir: source, baselineSettings, personalOverrides },
  );
  if (accounting) printMergeAccounting(accounting, { interactive, personalOverrides });
  if (prunedInertMcp.length > 0) {
    progressArrow(
      `Removed ${prunedInertMcp.length} inert mcpServers entr${prunedInertMcp.length === 1 ? "y" : "ies"} from settings.json (Claude Code reads ~/.claude.json)`,
    );
  }
  const mcpOverridden = await installMcpToClaudeJson(teamMcp, CLAUDE_JSON_PATH, priorMcpWritten);

  // Record a SHA256 of the merged hooks block so verify-hooks.ts (the
  // SessionStart integrity check) can detect post-install tampering — the
  // Shai-Hulud worm attack pattern (May 2026). Re-running setup.sh refreshes
  // the fingerprint, which is the intended workflow when users intentionally
  // add custom hooks. See SECURITY.md. Read back the merged file the merger
  // just wrote; best-effort, so a read failure only skips the fingerprint.
  const mergedReadBack = await readJsonOrNull(userSettingsPath);
  if (mergedReadBack === null) {
    throw new Error("Merged Claude settings disappeared before ownership metadata was written");
  }
  let mergedSettings = mergedReadBack as Record<string, unknown>;
  if (!darkroom) {
    const pruned = pruneDisabledDarkroomSettings(
      mergedSettings,
      settingsForMerge as Record<string, unknown>,
      baselineSettings,
    );
    if (pruned.changed) {
      mergedSettings = pruned.next;
      await atomicWriteJson(userSettingsPath, mergedSettings);
    }
  }
  await fingerprintSettingsHooks(mergedSettings);
  const applied = appliedByMerge(
    appliedOverrides(personalOverrides, settingsForMerge),
    mergedSettings,
  );
  // Named on every install so a planted personal-overrides.json cannot take effect unseen.
  const lifted = applied.safetyNet.allow;
  if (lifted.length > 0) {
    warn(`personal-overrides.json lifts these safety-net checks: ${lifted.join(", ")}`);
  }
  // Keep the merged restoration snapshot separate from the team's contribution
  // used by the next merge. A failed ownership write must fail the install.
  if (baseline === "file") {
    await writeSettingsBaseline(CLAUDE_DIR, version, mergedSettings, settingsForMerge, applied);
  }
  // teamMcp is post-engine-rewrite, so the tldr entry recorded here is the
  // resolved engine's — same value the old tldr-only branch reconstructed.
  return {
    overridden: mcpOverridden,
    mcpWritten: teamMcp,
    ...(baseline === "sentinel" ? { settingsProvenance: { team_settings: settingsForMerge } } : {}),
  };
}

/**
 * Hash + persist the hooks block and plugin keys of a settings object for the SessionStart
 * integrity check. Always fingerprints the RAW settings object — verify-hooks
 * (verifyAgainstSettings) hashes the raw on-disk JSON too, so the two sides
 * must agree on what "raw" means. Settings.safeParse is used only to
 * debug-log validation issues; a zod-stripped object here (dropping keys the
 * local schema doesn't model) would fingerprint a value verify-hooks can
 * never reproduce, producing a permanent false "hooks tampered" alarm.
 * A failed write aborts installation because the sentinel claims this file by
 * hash; stamping success without it would create incomplete ownership state.
 */
async function fingerprintSettingsHooks(settings: unknown): Promise<void> {
  const validated = Settings.safeParse(settings);
  if (!validated.success) {
    const issues = validated.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    debug(`settings.json failed schema validation after merge (fingerprinting raw): ${issues}`);
  }
  await writeHooksFingerprint(settings, CLAUDE_DIR);
}

/**
 * Re-fingerprint the on-disk settings.json. `claude plugin install` rewrites
 * enabledPlugins/pluginConfigs after installSettings has fingerprinted, so the
 * installer calls this once its own plugin step is done; otherwise the first
 * session after setup would report cc-settings' own write as tampering.
 */
export async function refreshSettingsFingerprint(): Promise<void> {
  const path = join(CLAUDE_DIR, "settings.json");
  let onDisk: unknown;
  try {
    onDisk = await readJsonOrNull(path);
  } catch (err) {
    throw new Error(`Cannot re-fingerprint ${path}: ${(err as Error).message}`);
  }
  if (onDisk === null) throw new Error(`Cannot re-fingerprint: ${path} is missing after install`);
  await fingerprintSettingsHooks(onDisk);
}

// --- Dependencies --------------------------------------------------------

export async function installDependencies(
  profile: Profile,
  engine: EngineDescriptor,
): Promise<void> {
  // CC_SKIP_DEPS=1 — used by E2E tests to avoid touching system-wide install
  // locations (npm global, pipx, etc.) when running setup.sh against a tmp
  // HOME. Setting HOME to tmpdir doesn't isolate `npm i -g` writes.
  if (process.env.CC_SKIP_DEPS === "1") return;

  // Light is raw Claude Code + statusLine (pure Bun) + share-learning skill.
  // No hooks require jq, pipx, or a code-intel engine — skip all system deps.
  if (profile === "light") return;

  if (!hasCommand("jq")) {
    const ok = await ensureSystemPackage("jq");
    if (!ok) warn(`Install jq manually: ${getInstallHint("jq")}`);
  }

  // pipx is a prerequisite only for a python-method engine (the llm-tldr shape).
  // A native-ts engine needs no Python toolchain.
  if (engine.install.method === "python" && !hasCommand("pipx")) {
    await ensureSystemPackage("pipx").catch(() => false);
  }

  // Provision the resolved engine: python package, pinned binary, or nothing.
  // Fail-soft — a provisioning error (e.g. an offline pinned-binary fetch) must
  // not abort the install; the engine simply stays unprovisioned.
  try {
    await ensureEngineInstalled(engine);
  } catch (e) {
    warn(`code-intel engine '${engine.id}' not provisioned: ${(e as Error).message}`);
  }
}

// --- Pinned CLI tools (opt-in, separate from the code-intel engine) -------

/**
 * Install opt-in pinned CLI tools requested via CC_PINNED_TOOLS (comma/space
 * separated tool ids, e.g. `CC_PINNED_TOOLS=tldr-code bash setup.sh`).
 * Deliberately NOT part of installDependencies / the engine registry above —
 * these are standalone binaries consumers shell out to directly, never
 * registered as an MCP engine. Absent the env var, nothing is downloaded.
 * Fail-soft throughout: a failed tool install must never abort the settings
 * install.
 */
export async function installPinnedTools(profile: Profile): Promise<void> {
  if (process.env.CC_SKIP_DEPS === "1") return;
  if (profile === "light") return;

  const requested = (process.env.CC_PINNED_TOOLS ?? "").split(/[\s,]+/).filter(Boolean);
  if (requested.length === 0) return;

  for (const id of requested) {
    if (id !== TLDR_CODE_TOOL.id) {
      warn(`Unknown pinned tool '${id}' requested via CC_PINNED_TOOLS — skipping`);
      continue;
    }
    try {
      const path = await ensurePinnedTool(TLDR_CODE_TOOL, CLAUDE_DIR);
      if (path) progressOk(`${id} installed at ${path}`);
    } catch (e) {
      warn(`pinned tool '${id}' not installed: ${(e as Error).message}`);
    }
  }
}

// --- Function-hook compaction plugins -------------------------------------

const PLUGIN_INSTALL_TIMEOUT_MS = 90_000;
// The fast-jev-compaction commit setup compares the marketplace clone's HEAD
// against. It does not belong in config/10-core.json's extraKnownMarketplaces:
// Claude Code drops `sha` from a marketplace source when it rewrites
// settings.json, which changes the fingerprinted plugin keys.
export const UPSTREAM_PINNED_SHA = "e3f262a7f4d42bd8dd32ced30d26176f7cb545b0";

// Exported so the --dry-run reporter (install-display.ts) prints exactly what
// installPlugins would run, instead of a second hand-maintained copy.
// Neither engine-jev nor legacy fast-jev-compaction is installed here:
// `claude plugin install` has no disabled option and enables at the scope it
// installs to, so a setup killed before a follow-up disable would leave a
// compaction sender enabled at user scope. A project installs engine-jev at
// its own scope (ENGINE_JEV_PROJECT_INSTALL_COMMAND).
export const PLUGIN_INSTALL_COMMANDS: readonly (readonly string[])[] = [
  ["plugin", "marketplace", "add", "darkroomengineering/engine"],
  ["plugin", "marketplace", "add", "tamaratran/fast-jev-compaction"],
  // `add` is a no-op for a marketplace already registered; `update` refreshes
  // the clone so a plugin added in this release is visible to `install`.
  ["plugin", "marketplace", "update", "cc-settings"],
  ["plugin", "install", "compaction-trigger@cc-settings"],
  ["plugin", "install", "context-report@cc-settings"],
  ["plugin", "install", "drift-fuse@cc-settings"],
];

/** The plugin step talks to the real Claude plugin store and the network, so
 *  it runs only for a real install. Every test sandbox points HOME at a
 *  directory under the OS temp dir (mkdtemp(tmpdir())), so a HOME inside
 *  tmpdir is skipped without each spawn site having to know. (Bun's
 *  userInfo().homedir follows $HOME too, so the account's passwd home is not
 *  a usable reference.) `CC_SETTINGS_SKIP_PLUGIN_INSTALL=1` skips explicitly;
 *  `CC_SETTINGS_FORCE_PLUGIN_INSTALL=1` overrides the check for a test that
 *  exercises the step on purpose. */
export function pluginInstallAllowed(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
  temp: string = tmpdir(),
): boolean {
  if (env.CC_SETTINGS_SKIP_PLUGIN_INSTALL === "1") return false;
  if (env.CC_SETTINGS_FORCE_PLUGIN_INSTALL === "1") return true;
  const h = canonical(home);
  const t = canonical(temp);
  return h !== t && !h.startsWith(t + sep);
}

/** Absolute, symlink-resolved (macOS /var → /private/var), no trailing slash.
 *  A path that does not exist yet resolves through its longest existing
 *  ancestor, so "/tmp/new-sandbox" and "/private/tmp" still compare. */
function canonical(path: string): string {
  const abs = resolve(path);
  let existing = abs;
  let rest = "";
  while (existing.length > 0) {
    try {
      const real = realpathSync(existing);
      return join(real, rest).replace(/[\\/]+$/, "");
    } catch {
      const parent = dirname(existing);
      if (parent === existing) break;
      rest = join(basename(existing), rest);
      existing = parent;
    }
  }
  return abs.replace(/[\\/]+$/, "");
}

/** The supported opt-in: run from a project, it installs Engine's verified
 *  engine-jev plugin at project scope (`--scope local` uses the uncommitted
 *  settings.local.json instead). Its manifest sets defaultEnabled: false, and
 *  it sends only with CC_TYPESAFE_PROJECT=1, "engine-jev@cc-settings": true in
 *  project/local settings, and per-folder Touch ID confirmation on Mac. */
export const ENGINE_JEV_PROJECT_INSTALL_COMMAND = `claude plugin install ${ENGINE_JEV_PLUGIN_ID} --scope project`;

/** The one opt-in setup describes, matching what setup --status reports as engine-jev. */
export const NATIVE_DEFAULT_SUMMARY = `Compaction is native by default. A project authorizes Jev with Engine's verified ${ENGINE_JEV_PLUGIN_ID} plugin (off by default): set CC_TYPESAFE_PROJECT=1 and "${ENGINE_JEV_PLUGIN_ID}": true in its own .claude/settings.json (or .claude/settings.local.json), install with ${ENGINE_JEV_PROJECT_INSTALL_COMMAND}, then run /engine-jev on to confirm the folder with Touch ID on this Mac. CC_TYPESAFE_PROJECT=1 also turns on drift scoring, which checks the current project's settings before each request.`;

/** How to store a key later without typing it: the credential manager writes
 *  the JSON to stdin, so the key never lands in shell history or argv. */
const LATER_KEY_COMMAND = `claude plugin configure ${FAST_JEV_PLUGIN_ID} --values-stdin, with your credential manager piping {"apiKey": "<your key>"} on stdin, the key JSON-escaped as a string (never type the key into the command, where shell history and argv keep it)`;

/** Replace every occurrence of a secret in text with a redaction marker, so
 *  warnings and dry-run lines can never leak it. */
export function redactKey(text: string, key: string | null | undefined): string {
  if (!key) return text;
  return text.split(key).join("<redacted>");
}

type KeySource = "flag" | "prompt" | "env" | "settings";
export type ResolvedTypesafeKey = { key: string; source: KeySource } | null;

/** What a TypeSafe key sends and to whom, shown before the key prompt and again
 *  when a key is supplied by flag. Keep in step with docs/hooks-reference.md. */
export const TYPESAFE_DISCLOSURE: readonly string[] = [
  "TypeSafe sends session content to api.typesafe.ai, a third party. With a key:",
  "  - drift-fuse sends the task prompt, edited file paths, Bash command heads and the start of the answer, each scored turn",
  `  - ${ENGINE_JEV_PLUGIN_ID} sends message texts, tool names and tool inputs (with tool results replaced by their length and credentials masked best-effort) when a session compacts`,
  `  - legacy ${FAST_JEV_PLUGIN_ID} (if installed and enabled) sends full conversations (including messages, tool calls and tool results) to api.typesafe.ai without checking CC_TYPESAFE_PROJECT`,
  "That can be client material. A project authorizes them only in its own .claude/settings.json or settings.local.json:",
  '  "env": { "CC_TYPESAFE_PROJECT": "1" } turns on drift scoring.',
  `  Jev compaction uses Engine's verified ${ENGINE_JEV_PLUGIN_ID} plugin (off by default): install with ${ENGINE_JEV_PROJECT_INSTALL_COMMAND} (or --scope local),`,
  `  set "CC_TYPESAFE_PROJECT": "1" and "enabledPlugins": { "${ENGINE_JEV_PLUGIN_ID}": true } in the project's settings,`,
  "  and confirm each folder with Touch ID on this Mac by running /engine-jev on.",
  "  Authorizing Jev this way also turns on drift scoring.",
  "Setup never installs engine-jev or legacy fast-jev-compaction and keeps both off in ~/.claude/settings.json.",
  "  Where neither plugin is enabled, Claude Code compacts natively.",
  "  Legacy fast-jev-compaction does not read CC_TYPESAFE_PROJECT and is deprecated; migrate existing projects to engine-jev@cc-settings.",
  "  Drift scoring checks local settings first, then project settings. A shell or user setting cannot authorize scoring.",
  `To withdraw Jev, set "${ENGINE_JEV_PLUGIN_ID}": false and "${FAST_JEV_PLUGIN_ID}": false in the project's .claude/settings.local.json, run /engine-jev off, and start a new session.`,
];

/** Find a TypeSafe key: the flag, the environment, the installed settings'
 *  env block, else an interactive prompt (TTY only). Returns null when none. */
async function resolveTypesafeKey(
  flagKey: string | null | undefined,
  dryRun: boolean,
  ignoreSettings = false,
): Promise<ResolvedTypesafeKey> {
  if (flagKey) return { key: flagKey, source: "flag" };
  const fromEnv = process.env.TYPESAFE_API_KEY;
  if (fromEnv) return { key: fromEnv, source: "env" };
  // --fresh deletes settings.json after this runs, so a key read from it would
  // be reported as configured but never written back.
  const installed = ignoreSettings ? null : await readJsonOrNull(join(CLAUDE_DIR, "settings.json"));
  const env = (installed as { env?: Record<string, unknown> } | null)?.env;
  const fromSettings = env?.TYPESAFE_API_KEY;
  if (typeof fromSettings === "string" && fromSettings)
    return { key: fromSettings, source: "settings" };
  if (dryRun || !isInteractive()) return null;
  for (const line of TYPESAFE_DISCLOSURE) info(line);
  const typed = await promptSecret(
    "TypeSafe API key for verbatim Jev compaction (Enter to skip; keys at https://typesafe.ai): ",
  );
  return typed ? { key: typed, source: "prompt" } : null;
}

/** Resolve the TypeSafe key before the install starts, asking for it only when
 *  the plugin step will actually run. Pass the result to installPlugins as
 *  `resolvedKey` so the question is never asked mid-install. */
export async function askTypesafeKeyUpfront(
  profile: Profile,
  flagKey: string | null | undefined,
  fresh = false,
): Promise<ResolvedTypesafeKey> {
  if (profile === "light" || !pluginInstallAllowed() || !hasCommand("claude")) return null;
  return resolveTypesafeKey(flagKey, false, fresh);
}

/** Hold ~/.claude/settings.json to owner-only (600) whenever its env block
 *  carries TYPESAFE_API_KEY, whatever source the key resolved from. Setup runs
 *  it after the plugin step, since `claude plugin` commands rewrite the file.
 *  Fail-open: a missing or unreadable file is left alone. */
export async function restrictKeyedSettings(
  settingsPath: string = join(CLAUDE_DIR, "settings.json"),
): Promise<void> {
  try {
    const current = (await readJsonOrNull(settingsPath)) as {
      env?: Record<string, unknown>;
    } | null;
    const key = current?.env?.TYPESAFE_API_KEY;
    if (typeof key === "string" && key.length > 0) await chmod(settingsPath, 0o600);
  } catch (e) {
    warn(`Could not restrict settings.json to owner-only: ${(e as Error).message}`);
  }
}

/** Write TYPESAFE_API_KEY into ~/.claude/settings.json's env block. The env
 *  merge is user-wins and cc-settings never ships this key, so later installs
 *  keep it; the hooks fingerprint covers only the hooks block. Fail-open. */
export async function persistTypesafeKeyToSettingsEnv(
  key: string,
  settingsPath: string = join(CLAUDE_DIR, "settings.json"),
): Promise<boolean> {
  try {
    const current = (await readJsonOrNull(settingsPath)) as Record<string, unknown> | null;
    if (!current || typeof current !== "object") return false;
    const env = (current.env ?? {}) as Record<string, unknown>;
    if (env.TYPESAFE_API_KEY === key) {
      // The key is already stored; still hold the file to owner-only.
      await chmod(settingsPath, 0o600);
      return true;
    }
    await atomicWriteJson(
      settingsPath,
      { ...current, env: { ...env, TYPESAFE_API_KEY: key } },
      0o600,
    );
    return true;
  } catch (e) {
    warn(
      `Could not write TYPESAFE_API_KEY to settings env: ${redactKey((e as Error).message, key)}`,
    );
    return false;
  }
}

interface CommandOutput {
  stdout: string;
  stderr: string;
}

type PluginChild = Bun.Subprocess<"ignore" | Blob, "pipe", "pipe">;
const isolatePluginCommands = process.platform !== "win32";
type ActivePluginCommand =
  | { kind: "running"; child: PluginChild }
  | { kind: "draining"; child: PluginChild; cause: "exit" | "deadline" };
type ClaudeCommandResult =
  ({ kind: "exited"; exitCode: number } & CommandOutput) | ({ kind: "timed-out" } & CommandOutput);
type PluginCommand = ActivePluginCommand | ClaudeCommandResult;
type ProcessEvent =
  | { type: "exit" }
  | { type: "deadline" }
  | { type: "finished"; exitCode: number; output: CommandOutput }
  | { type: "drain-ended"; output: CommandOutput };

function transitionPluginCommand(state: PluginCommand, event: ProcessEvent): PluginCommand {
  if (state.kind === "exited" || state.kind === "timed-out") return state;
  if (state.kind === "draining" && state.cause === "deadline") {
    return event.type === "drain-ended" ? { kind: "timed-out", ...event.output } : state;
  }
  switch (event.type) {
    case "exit":
      return { kind: "draining", child: state.child, cause: "exit" };
    case "deadline":
      if (isolatePluginCommands) {
        // A helper can keep the group and pipes alive after the launcher exits.
        try {
          process.kill(-state.child.pid, "SIGKILL");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
        }
      } else {
        killProcessTree(state.child);
      }
      return { kind: "draining", child: state.child, cause: "deadline" };
    case "finished":
      return { kind: "exited", exitCode: event.exitCode, ...event.output };
    case "drain-ended":
      return state;
  }
}

// --- No-op skip detection --------------------------------------------------
//
// A subset of the entries `claude plugin list --json` / `claude plugin
// marketplace list --json` print — only the fields the skip decision reads.

export interface ParsedPluginEntry {
  id: string;
  version?: string;
  enabled?: boolean;
}

export interface PluginInventoryEntry extends ParsedPluginEntry {
  // Only an omitted scope gets the installer's legacy user-wide treatment.
  scope: string | null | undefined;
  projectPath?: string;
}

export interface ParsedMarketplaceEntry {
  name: string;
  repo?: string;
  installLocation?: string;
}

export async function engineMarketplaceVerified(entries: ParsedMarketplaceEntry[] | null) {
  const matches = entries?.filter((entry) => entry.name === "cc-settings");
  const entry = matches?.[0];
  if (
    matches?.length !== 1 ||
    !entry?.installLocation ||
    entry.repo !== "darkroomengineering/engine"
  )
    return false;
  const cwd = entry.installLocation;
  try {
    // Git for Windows can spell a worktree differently from the native filesystem.
    const [location, origin] = await Promise.all([
      runGit(["rev-parse", "--is-inside-work-tree", "--show-prefix"], {
        cwd,
        throwOnFailure: true,
      }),
      runGit(["remote", "get-url", "--all", "origin"], {
        cwd,
        throwOnFailure: true,
      }),
    ]);
    if (location !== "true") return false;
    return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)darkroomengineering\/engine(?:\.git)?\/?$/.test(
      origin,
    );
  } catch {
    return false;
  }
}

export interface PluginCommandDecision {
  /** Commands to actually run, same shape/order as the input list (a subset). */
  toRun: (readonly string[])[];
  /** Human-readable "already current" labels for commands skipped, in list order. */
  skipped: string[];
}

/**
 * Decides which of a PLUGIN_INSTALL_COMMANDS-shaped command list are no-ops
 * given already-fetched real state. Pure — no I/O, no spawning.
 *
 * Fails open (runs everything, skips nothing) whenever installedPlugins or
 * registeredMarketplaces is null — the caller's signal that a `claude plugin
 * ... list --json` call failed, timed out, or didn't parse.
 */
export function decidePluginCommands(
  commands: readonly (readonly string[])[],
  installedPlugins: readonly ParsedPluginEntry[] | null,
  registeredMarketplaces: readonly ParsedMarketplaceEntry[] | null,
  offeredVersions: Readonly<Record<string, string | null | undefined>>,
): PluginCommandDecision {
  if (!installedPlugins || !registeredMarketplaces) {
    return { toRun: commands.map((args) => args), skipped: [] };
  }

  const installedById = new Map(installedPlugins.map((p) => [p.id, p]));
  const registeredRepos = new Set(
    registeredMarketplaces.map((m) => (m.repo ?? "").toLowerCase()).filter(Boolean),
  );

  const toRun: (readonly string[])[] = [];
  const skipped: string[] = [];

  for (const args of commands) {
    if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "add") {
      const repo = args[3] ?? "";
      if (registeredRepos.has(repo.toLowerCase())) {
        skipped.push(`marketplace ${repo} already registered`);
        continue;
      }
      toRun.push(args);
      continue;
    }

    if (args[0] === "plugin" && args[1] === "install") {
      const pluginId = args[2] ?? "";
      const entry = installedById.get(pluginId);
      const offered = offeredVersions[pluginId];
      if (entry?.enabled && offered != null && entry.version === offered) {
        skipped.push(`${pluginId} already at ${offered}`);
        continue;
      }
      // `plugin install` reports success on an installed plugin without
      // upgrading it, so a stale enabled install needs `plugin update`.
      if (entry?.enabled && offered != null) {
        toRun.push(["plugin", "update", pluginId]);
        continue;
      }
      toRun.push(args);
      continue;
    }

    // marketplace update (always runs) or any other shape — never skip.
    toRun.push(args);
  }

  return { toRun, skipped };
}

/** Installed entries, never proof of which modules a running host has loaded.
 * A failed probe is null. Keep malformed rows as null and duplicates in order
 * so neither can be mistaken for an empty inventory. */
export function parsePluginInventory(
  result: ClaudeCommandResult,
): readonly (PluginInventoryEntry | null)[] | null {
  if (result.kind === "timed-out" || result.exitCode !== 0) return null;
  try {
    const data: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(data)) return null;
    return data.map((row: unknown) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return null;
      const entry = row as Record<string, unknown>;
      const { id, version, enabled, scope, projectPath } = entry;
      if (typeof id !== "string" || !id.trim()) return null;
      return {
        id,
        version: typeof version === "string" ? version : undefined,
        enabled: typeof enabled === "boolean" ? enabled : undefined,
        scope: typeof scope === "string" || scope === undefined ? scope : null,
        projectPath:
          typeof projectPath === "string" && isAbsolute(projectPath) && !projectPath.includes("\0")
            ? projectPath
            : undefined,
      };
    });
  } catch {
    return null;
  }
}

export function parsePluginListJson(result: ClaudeCommandResult): ParsedPluginEntry[] | null {
  const inventory = parsePluginInventory(result);
  if (!inventory) return null;
  // Fail closed when any row is malformed or has an invalid scope so corrupt
  // output can never be mistaken for an empty inventory.
  if (inventory.some((entry) => entry === null || entry.scope === null)) return null;
  // A project or local install cannot satisfy a user-wide install.
  return inventory.filter(
    (entry): entry is PluginInventoryEntry =>
      entry !== null && (entry.scope === undefined || entry.scope === "user"),
  );
}

/** Probes Claude Code's installed plugin inventory for `homeDir` without
 *  modifying anything. Returns null when the CLI fails, times out, or prints
 *  unparseable JSON; malformed rows remain `null` in the returned array. */
export async function probeInstalledPluginInventory(
  homeDir: string,
): Promise<readonly (PluginInventoryEntry | null)[] | null> {
  const result = await runClaudeCommand(["plugin", "list", "--json"], undefined, {
    ...offlineProbeEnv(),
    HOME: homeDir,
    USERPROFILE: homeDir,
  });
  return parsePluginInventory(result);
}

function parseMarketplaceListJson(result: ClaudeCommandResult): ParsedMarketplaceEntry[] | null {
  if (result.kind === "timed-out" || result.exitCode !== 0) return null;
  try {
    const data = JSON.parse(result.stdout);
    if (!Array.isArray(data)) return null;
    return data
      .filter((e): e is Record<string, unknown> => typeof e === "object" && e !== null)
      .map((e) => ({
        name: typeof e.name === "string" ? e.name : "",
        repo: typeof e.repo === "string" ? e.repo : undefined,
        installLocation: typeof e.installLocation === "string" ? e.installLocation : undefined,
      }))
      .filter((e) => e.name.length > 0);
  } catch {
    return null;
  }
}

/** Reads the "version" field cc-settings' own plugin.json for `pluginDir`
 *  (a marketplace clone's `plugins/<name>` directory). Null on any failure —
 *  callers treat an unreadable offered version the same as "unknown", never
 *  skipping the matching install. */
async function readPluginJsonVersion(pluginDir: string): Promise<string | null> {
  try {
    const raw = await Bun.file(join(pluginDir, ".claude-plugin", "plugin.json")).text();
    const parsed = JSON.parse(raw);
    return typeof parsed?.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

/** Resolve a git ref in `repoDir` to its full SHA, or null on any failure. */
async function readGitRef(repoDir: string, ref: string): Promise<string | null> {
  try {
    const child = Bun.spawn(["git", "-C", repoDir, "rev-parse", "--verify", ref], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    if (exitCode !== 0) return null;
    const sha = stdout.trim();
    return sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

/** HEAD of a marketplace clone's git checkout, or null if the directory isn't
 *  a git repo (or git isn't on PATH) — fails open to "not pinned". */
async function readGitHead(repoDir: string): Promise<string | null> {
  return await readGitRef(repoDir, "HEAD");
}

async function isGitAncestor(
  repoDir: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  try {
    const child = Bun.spawn(
      ["git", "-C", repoDir, "merge-base", "--is-ancestor", ancestor, descendant],
      { stdout: "ignore", stderr: "ignore" },
    );
    return (await child.exited) === 0;
  } catch {
    return false;
  }
}

const CC_SETTINGS_PLUGINS = ["compaction-trigger", "context-report", "drift-fuse"] as const;

/** True when the cc-settings marketplace clone offers, for every cc-settings
 *  plugin, the same version the source checkout ships. Any unreadable version
 *  on either side returns false, so the refresh runs. */
export async function marketplaceCloneMatchesSource(
  sourceDir: string,
  offered: Readonly<Record<string, string | null>>,
  cloneDir?: string,
): Promise<boolean> {
  const shipped = await Promise.all(
    CC_SETTINGS_PLUGINS.map((name) => readPluginJsonVersion(join(sourceDir, "plugins", name))),
  );
  const versionsMatch = CC_SETTINGS_PLUGINS.every((name, i) => {
    const version = shipped[i];
    return version != null && offered[name] === version;
  });
  // Claude Code also loads the clone's root skills, which change without a
  // plugin version bump, so a clone older than the checkout still needs the
  // refresh even when every plugin version matches.
  return (
    versionsMatch && cloneDir !== undefined && (await cloneContainsSource(sourceDir, cloneDir))
  );
}

async function cloneContainsSource(sourceDir: string, cloneDir: string): Promise<boolean> {
  const sourceHead = await readGitHead(sourceDir);
  if (!sourceHead) return false;
  if (await isGitAncestor(cloneDir, sourceHead, "HEAD")) return true;
  // Local/unreleased branch commits do not exist on remote main, so refreshing
  // the remote marketplace clone cannot pull them. When the clone already
  // contains sourceDir's origin/main (and plugin versions matched above),
  // skip the ~5s network refresh.
  const sourceOriginMain = await readGitRef(sourceDir, "refs/remotes/origin/main");
  if (!sourceOriginMain) return false;
  const sourceIsReleased = await isGitAncestor(sourceDir, sourceHead, sourceOriginMain);
  if (sourceIsReleased) return false;
  return await isGitAncestor(cloneDir, sourceOriginMain, "HEAD");
}

function commandLabel(args: readonly string[]): string {
  if (args[1] === "marketplace" && args[2] === "add") return `adding the ${args[3]} marketplace`;
  if (args[1] === "marketplace" && args[2] === "update")
    return `refreshing the ${args[3]} marketplace`;
  if (args[1] === "update") return `updating ${(args[2] ?? "").split("@")[0]}`;
  if (args[1] === "install") {
    const plugin = args[2] ?? "";
    return `installing ${plugin.split("@")[0] ?? plugin}`;
  }
  return args.join(" ");
}

function claudeCommandEnv(
  overrides?: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, ...overrides };
  // Global plugin management is not a surface Claude session; clearing this lets
  // wrappers like Programa pass through directly instead of probing sockets and
  // injecting session flags (~1.2s per invocation).
  delete env.PROGRAMA_SURFACE_ID;
  return env;
}

// The list probes only read local state, so they skip Claude Code's update
// check and telemetry, about a second of startup on every probe.
function offlineProbeEnv(): Record<string, string | undefined> {
  return claudeCommandEnv({
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
  });
}

async function runClaudeCommand(
  args: readonly string[],
  stdin?: string,
  env?: Record<string, string | undefined>,
): Promise<ClaudeCommandResult> {
  const child = Bun.spawn(["claude", ...args], {
    env: env ?? claudeCommandEnv(),
    detached: isolatePluginCommands,
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  let state: PluginCommand = { kind: "running", child };
  const stdout = collectText(child.stdout);
  const stderr = collectText(child.stderr);
  const output = () => ({ stdout: stdout.text(), stderr: stderr.text() });
  const exited = child.exited.then((exitCode) => {
    state = transitionPluginCommand(state, { type: "exit" });
    return exitCode;
  });
  const finished = Promise.all([exited, stdout.done, stderr.done]);
  try {
    if (await settlesWithin(finished, PLUGIN_INSTALL_TIMEOUT_MS)) {
      const [exitCode] = await finished;
      state = transitionPluginCommand(state, { type: "finished", exitCode, output: output() });
    } else {
      state = transitionPluginCommand(state, { type: "deadline" });
      await settlesWithin(finished, KILL_DRAIN_GRACE_MS);
      state = transitionPluginCommand(state, { type: "drain-ended", output: output() });
    }
    if (state.kind === "exited" || state.kind === "timed-out") return state;
    throw new Error("Plugin command settled without a result");
  } finally {
    stdout.cancel();
    stderr.cancel();
  }
}

// A marketplace/plugin already registered from a prior install exits non-zero
// with an "already exists"/"already installed" message — that's success, not
// a failure to warn about.
function claudeCommandSucceeded(result: ClaudeCommandResult): boolean {
  if (result.kind === "timed-out") return false;
  if (result.exitCode === 0) return true;
  const combined = `${result.stdout}\n${result.stderr}`.toLowerCase();
  return combined.includes("already exists") || combined.includes("already installed");
}

const PLUGIN_CONFIGURE_ARGS = [
  "plugin",
  "configure",
  FAST_JEV_PLUGIN_ID,
  "--values-stdin",
] as const;

/** Stores the key in the plugin's sensitive option. The key goes on stdin so
 *  it never appears in process arguments, which other users can read (`ps`,
 *  /proc/<pid>/cmdline). `plugin configure --values-stdin` needs Claude Code
 *  2.1.285+. On an older CLI the key is not stored in the plugin: the only
 *  other route, `plugin install --config apiKey=<key>`, enables the plugin at
 *  user scope with the key before setup could disable it again. */
/** Disables a compaction plugin at user scope through Claude Code, which owns
 *  settings.json; projects enable compaction senders in their own settings.
 *  Returns false when the disable failed and the plugin may remain enabled at
 *  user scope. */
async function holdPluginOffAtUserScope(
  args: readonly string[],
  label: string,
  failureWarning: string,
): Promise<boolean> {
  const result = await runClaudeCommand(args);
  if (claudeCommandSucceeded(result)) {
    progressArrow(`${label} held off at user scope; projects enable it themselves`);
    return true;
  }
  warn(`${failureWarning} Run: claude ${args.join(" ")}`);
  return false;
}

const SAFE_PLUGIN_ID_RE = /^[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/;

/** Disables user-scope enablement for legacy fast-jev-compaction and/or
 *  engine-jev (including non-canonical marketplace IDs) without installing
 *  either or touching project/local settings. */
async function holdThirdPartyCompactionOff(opts: {
  fastJevIds: readonly string[];
  engineJevIds: readonly string[];
}): Promise<{ fastJevHeldOff: boolean; engineJevHeldOff: boolean }> {
  const disableAll = async (
    ids: readonly string[],
    label: string,
    failureWarning: string,
  ): Promise<boolean> => {
    let allHeldOff = true;
    for (const id of new Set(ids)) {
      if (!SAFE_PLUGIN_ID_RE.test(id)) {
        warn(
          `${failureWarning} Refused to pass unsafe plugin id to claude CLI; disable it manually in ~/.claude/settings.json.`,
        );
        allHeldOff = false;
        continue;
      }
      const args = ["plugin", "disable", id, "--scope", "user"] as const;
      const ok = await holdPluginOffAtUserScope(args, label, failureWarning);
      if (!ok) allHeldOff = false;
    }
    return allHeldOff;
  };
  const fastJevHeldOff = await disableAll(
    opts.fastJevIds,
    "fast-jev-compaction",
    "fast-jev-compaction may be on in every project: disabling it at user scope failed.",
  );
  const engineJevHeldOff = await disableAll(
    opts.engineJevIds,
    "engine-jev",
    "engine-jev may remain enabled at user scope: disabling it at user scope failed.",
  );
  return { fastJevHeldOff, engineJevHeldOff };
}

export const PLUGIN_HOLD_OFF_ARGS = [
  "plugin",
  "disable",
  FAST_JEV_PLUGIN_ID,
  "--scope",
  "user",
] as const;

export const ENGINE_JEV_HOLD_OFF_ARGS = [
  "plugin",
  "disable",
  ENGINE_JEV_PLUGIN_ID,
  "--scope",
  "user",
] as const;

async function storePluginKey(key: string): Promise<void> {
  const configured = await runClaudeCommand(PLUGIN_CONFIGURE_ARGS, JSON.stringify({ apiKey: key }));
  if (claudeCommandSucceeded(configured)) return;
  // Redact before truncating: a cut through the key would leave a prefix
  // that redactKey, which matches the whole key, cannot find.
  const raw =
    configured.kind === "timed-out" ? "timed out" : configured.stderr || configured.stdout;
  const detail = redactKey(raw.trim(), key).slice(0, 300);
  warn(
    `Did not store the TypeSafe key in fast-jev-compaction: claude ${PLUGIN_CONFIGURE_ARGS.join(" ")} failed (needs Claude Code 2.1.285+): ${detail}`,
  );
}

/**
 * Registers the two marketplaces and installs cc-settings' own plugins via the
 * `claude` CLI, mirroring what settings.json's enabledPlugins/pluginConfigs
 * already declare. Upstream fast-jev-compaction is never installed here (see
 * PLUGIN_INSTALL_COMMANDS); an existing install is held off at user scope.
 *
 * Fail-open throughout: any `claude plugin ...` command failing must never
 * fail the cc-settings install, only warn. Skipped entirely for the light
 * profile, when `claude` is not on PATH, or when
 * CC_SETTINGS_SKIP_PLUGIN_INSTALL=1 (set unconditionally by the install E2E
 * test harness so tests never touch the real plugin store or the network).
 *
 * `dryRun` prints the commands and runs nothing, matching --dry-run's
 * contract; in practice setup.ts's --dry-run branch returns before this is
 * ever called (see install-display.ts's cmdDryRun, which prints the same
 * PLUGIN_INSTALL_COMMANDS list for that path) — this guard just means a
 * future direct caller with dryRun:true still gets the documented behavior.
 */
export async function installPlugins(
  profile: Profile,
  dryRun: boolean,
  opts: {
    typesafeKey?: string | null;
    /** From askTypesafeKeyUpfront; when set, the key is not resolved again. */
    resolvedKey?: ResolvedTypesafeKey;
    /** The cc-settings checkout being installed, whose plugins/ decides
     *  whether the marketplace clone needs a refresh. */
    sourceDir?: string;
  } = {},
): Promise<void> {
  if (profile === "light") return;
  if (!pluginInstallAllowed()) {
    debug("plugin step skipped: HOME is not the account home (test sandbox) or skip flag set");
    return;
  }
  if (!hasCommand("claude")) {
    progressArrow("claude CLI not on PATH; plugins skipped (re-run setup once it is installed)");
    return;
  }

  const resolved =
    opts.resolvedKey !== undefined
      ? opts.resolvedKey
      : await resolveTypesafeKey(opts.typesafeKey, dryRun);
  // A key that already lives in the environment or the settings env block is
  // read by the plugin directly; only a freshly supplied one (flag or prompt)
  // is stored through the plugin's sensitive option AND written to the
  // settings env block, so the session banner, hooks, and scripts can read
  // it too (the plugin store is opaque to everything but the plugin).
  const storeKey = resolved && (resolved.source === "flag" || resolved.source === "prompt");
  // The prompt shows the disclosure itself; a flag skips the prompt.
  if (resolved?.source === "flag" && !dryRun) for (const line of TYPESAFE_DISCLOSURE) info(line);
  const commands = PLUGIN_INSTALL_COMMANDS;
  const shown = (args: readonly string[]) => redactKey(`claude ${args.join(" ")}`, resolved?.key);

  if (dryRun) {
    for (const args of commands) progressArrow(`Would run: ${shown(args)}`);
    if (storeKey)
      progressArrow(`Would run: claude ${PLUGIN_CONFIGURE_ARGS.join(" ")} (key on stdin)`);
    return;
  }

  const installed: string[] = [];
  const marketplaceSkipped: string[] = [];

  const execute = async (args: readonly string[]): Promise<void> => {
    const plugin =
      args[0] === "plugin" && (args[1] === "install" || args[1] === "update") ? args[2] : null;
    const label = commandLabel(args);
    try {
      const result = await withProgress(label.charAt(0).toUpperCase() + label.slice(1), () =>
        runClaudeCommand(args),
      );
      if (!claudeCommandSucceeded(result)) {
        const detail = (result.kind === "timed-out" ? "timed out" : result.stderr || result.stdout)
          .trim()
          .slice(0, 300);
        warn(`${shown(args)} failed: ${redactKey(detail, resolved?.key)}`);
      } else if (plugin) {
        installed.push(plugin.split("@")[0] ?? plugin);
      }
    } catch (e) {
      warn(`${shown(args)} failed: ${redactKey((e as Error).message, resolved?.key)}`);
    }
  };

  // Probe real state once so a re-run doesn't repeat no-op marketplace adds
  // or plugin installs that are already current. A failure here (a `claude
  // plugin ... list` call erroring, timing out, or printing unparseable
  // JSON) fails open: decidePluginCommands below then runs every command,
  // matching the pre-skip-logic behavior.
  const probeEnv = offlineProbeEnv();
  const [pluginListResult, marketplaceListResult] = await withProgress(
    "Checking installed plugins",
    () =>
      Promise.all([
        runClaudeCommand(["plugin", "list", "--json"], undefined, probeEnv),
        runClaudeCommand(["plugin", "marketplace", "list", "--json"], undefined, probeEnv),
      ]),
  );
  const installedPlugins = parsePluginListJson(pluginListResult);
  const registeredMarketplaces = parseMarketplaceListJson(marketplaceListResult);

  const ccSettingsMarketplace = registeredMarketplaces?.find((m) => m.name === "cc-settings");
  const readOfferedVersions = async (): Promise<Record<string, string | null>> => {
    const versions = await Promise.all(
      CC_SETTINGS_PLUGINS.map((name) =>
        ccSettingsMarketplace?.installLocation
          ? readPluginJsonVersion(join(ccSettingsMarketplace.installLocation, "plugins", name))
          : Promise.resolve(null),
      ),
    );
    return Object.fromEntries(CC_SETTINGS_PLUGINS.map((name, i) => [name, versions[i] ?? null]));
  };
  const offeredBefore = await readOfferedVersions();
  // The marketplace refresh is a network fetch (about 5s) that only matters
  // when this checkout ships a plugin version the local clone lacks. When the
  // clone already offers every version the checkout has, skip it.
  const cloneMatchesSource =
    opts.sourceDir !== undefined &&
    (await marketplaceCloneMatchesSource(
      opts.sourceDir,
      offeredBefore,
      ccSettingsMarketplace?.installLocation,
    ));

  const marketplaceCommands = commands.filter(
    (args) =>
      args[1] === "marketplace" &&
      !(cloneMatchesSource && args[2] === "update" && args[3] === "cc-settings"),
  );
  if (cloneMatchesSource) {
    marketplaceSkipped.push(
      "cc-settings marketplace refresh (clone already matches this checkout)",
    );
  }
  const installCommands = commands.filter((args) => args[1] !== "marketplace");

  // Marketplace-add skip only needs what's already registered; it doesn't
  // depend on the offered plugin versions (those live behind the marketplace
  // update this phase always runs).
  const marketplaceDecision = decidePluginCommands(
    marketplaceCommands,
    installedPlugins,
    registeredMarketplaces,
    {},
  );
  const ranMarketplaceAdd = marketplaceDecision.toRun.some((args) => args[2] === "add");
  for (const args of marketplaceDecision.toRun) {
    if (args[2] === "add") await execute(args);
  }
  // Adding a marketplace by URL can leave a pre-existing clone under the same name.
  // Only re-query when an `add` actually ran; otherwise the list probed above is current.
  const marketplacesAfterAdd = ranMarketplaceAdd
    ? parseMarketplaceListJson(
        await runClaudeCommand(
          ["plugin", "marketplace", "list", "--json"],
          undefined,
          offlineProbeEnv(),
        ),
      )
    : registeredMarketplaces;
  // A project install takes whatever this checkout holds, so check it on
  // every run, fresh machines included. The list is read after the adds so a
  // marketplace registered just now is in it.
  const fastJevCheckout = marketplacesAfterAdd?.find(
    (m) => m.name === "fast-jev-compaction",
  )?.installLocation;
  const [verified, fastJevCloneHead] = await Promise.all([
    engineMarketplaceVerified(marketplacesAfterAdd),
    fastJevCheckout ? readGitHead(fastJevCheckout) : Promise.resolve(null),
  ]);
  let ranMarketplaceUpdate = false;
  if (verified) {
    for (const args of marketplaceDecision.toRun) {
      if (args[2] === "update") {
        ranMarketplaceUpdate = true;
        await execute(args);
      }
    }
  } else {
    warn(
      "Skipped Engine plugins. Verify the cc-settings marketplace points to darkroomengineering/engine and rerun setup.",
    );
  }

  // Offered versions only change when an `add` or `update` ran above; reuse
  // the already-read versions when the clone was not touched.
  const offeredVersions: Record<string, string | null> = {};
  if (installedPlugins && registeredMarketplaces) {
    const versions =
      ranMarketplaceAdd || ranMarketplaceUpdate ? await readOfferedVersions() : offeredBefore;
    for (const name of CC_SETTINGS_PLUGINS) {
      offeredVersions[`${name}@cc-settings`] = versions[name] ?? null;
    }
  }

  const installDecision = decidePluginCommands(
    installCommands.filter((args) => verified || !args[2]?.endsWith("@cc-settings")),
    installedPlugins,
    registeredMarketplaces,
    offeredVersions,
  );
  for (const args of installDecision.toRun) await execute(args);
  // Setup installs nothing that enables fast-jev-compaction or engine-jev. Any
  // install left enabled at user scope is held off before a key is stored in
  // legacy fast-jev-compaction, so a usable key never sits in a plugin enabled
  // for every project. An unreadable probe (null) counts as enabled for
  // fast-jev-compaction; for engine-jev, disable any user-scope entry not
  // explicitly false (or when the probe failed). Never install engine-jev,
  // never touch project/local settings, never copy keys or translate grants.
  // installedPlugins holds user-scope (or unscoped) entries only; parsePluginListJson
  // drops project and local installs, so a project's own choice never triggers
  // the user-scope disable. Every user-scope entry counts, and one without an
  // `enabled` field counts as on: only an explicit false lets setup skip the disable.
  const fastJevEntries = installedPlugins?.filter((p) => isLegacyCompactionPlugin(p.id)) ?? [];
  const fastJevIdsToDisable =
    installedPlugins === null
      ? [FAST_JEV_PLUGIN_ID]
      : fastJevEntries.filter((p) => p.enabled !== false).map((p) => p.id);
  const engineJevEntries = installedPlugins?.filter((p) => isEngineJevPlugin(p.id)) ?? [];
  const engineJevIdsToDisable =
    installedPlugins === null
      ? [ENGINE_JEV_PLUGIN_ID]
      : engineJevEntries.filter((p) => p.enabled !== false).map((p) => p.id);
  const { fastJevHeldOff: heldOff, engineJevHeldOff } = await holdThirdPartyCompactionOff({
    fastJevIds: fastJevIdsToDisable,
    engineJevIds: engineJevIdsToDisable,
  });
  // A successful disable after an unreadable probe shows the canonical plugin exists.
  const fastJevInstalled =
    installedPlugins === null ? heldOff : fastJevEntries.some((p) => p.id === FAST_JEV_PLUGIN_ID);
  // A project install takes whatever this checkout holds, so warn before any
  // project opts in. The checkout's HEAD says nothing about the revision an
  // existing install already runs.
  if (fastJevCloneHead === null) {
    warn(
      `Could not verify the fast-jev-compaction marketplace checkout against the reviewed ${UPSTREAM_PINNED_SHA.slice(0, 7)}; check it before a project installs the plugin`,
    );
  } else if (fastJevCloneHead !== UPSTREAM_PINNED_SHA) {
    warn(
      `The fast-jev-compaction marketplace checkout is at ${fastJevCloneHead.slice(0, 7)}, not the reviewed ${UPSTREAM_PINNED_SHA.slice(0, 7)}; a project install would take that revision`,
    );
  }
  // Persist TYPESAFE_API_KEY only when the plugin inventory was readable AND
  // every user-scope compaction sender (legacy fast-jev-compaction and
  // engine-jev) was verified held off. An unreadable inventory cannot rule out
  // an enabled legacy copy under another marketplace.
  const canPersistSettingsKey = installedPlugins !== null && heldOff && engineJevHeldOff;
  if (storeKey && !canPersistSettingsKey) {
    warn(
      installedPlugins === null
        ? "Did not store the TypeSafe key in settings env: plugin inventory could not be read, so an enabled compaction sender under another marketplace cannot be ruled out"
        : !heldOff
          ? "Did not store the TypeSafe key in settings env or fast-jev-compaction while it may be on everywhere"
          : "Did not store the TypeSafe key in settings env while engine-jev may remain enabled at user scope",
    );
  } else if (storeKey) {
    await persistTypesafeKeyToSettingsEnv(resolved.key);
    if (fastJevInstalled) {
      await storePluginKey(resolved.key);
    } else {
      progressArrow(
        `No user-scope fast-jev-compaction install, so no plugin key was set; TYPESAFE_API_KEY is in settings env. A project install keeps its own stored key: update it from that project with ${LATER_KEY_COMMAND}`,
      );
    }
  }

  const allSkipped = [
    ...marketplaceDecision.skipped,
    ...marketplaceSkipped,
    ...installDecision.skipped,
  ];
  if (allSkipped.length > 0) progressArrow(`Already current, skipped: ${allSkipped.join("; ")}`);

  if (installed.length > 0) progressOk(`Plugins: ${installed.join(", ")}`);
  if (!heldOff) {
    // Fail-open like the rest of this phase, but never report native
    // compaction when the user-scope disable did not land.
    warn("Compaction may send to api.typesafe.ai from every project until that command succeeds");
  } else if (!engineJevHeldOff) {
    warn("engine-jev may remain enabled at user scope until that command succeeds");
  } else if (resolved) {
    progressOk(
      `TypeSafe key from ${resolved.source}${storeKey && canPersistSettingsKey ? "; TYPESAFE_API_KEY written to settings env" : ""}. ${NATIVE_DEFAULT_SUMMARY}; setup --status shows a project's state`,
    );
  } else {
    progressArrow(`${NATIVE_DEFAULT_SUMMARY}; store a key with ${LATER_KEY_COMMAND}`);
  }
}
