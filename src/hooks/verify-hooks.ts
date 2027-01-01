#!/usr/bin/env bun
// SessionStart hook: verify that the cc-settings install hasn't been tampered
// with since setup.sh last ran. Two independent checks:
//
//   1. Settings fingerprint — SHA256 of the hooks section and of the plugin
//      keys (enabledPlugins, extraKnownMarketplaces, pluginConfigs) of
//      ~/.claude/settings.json vs the fingerprint written by setup.ts.
//      Catches injected hook ENTRIES (the Shai-Hulud worm pattern, May 2026)
//      and dropped-in plugins.
//   2. Installed-runtime content manifest — SHA256 of managed source files and
//      every production dependency vs the manifest written by setup.ts.
//      A stdlib-only single-pass bootstrap verifies every manifest entry,
//      unexpected dependency file, and unexpected src/ file before any
//      dependency-backed code can load.
//
// It also shows the user the safety-net checks personal overrides lift, every
// session, as a top-level `systemMessage`.
//
// Fail closed for runtime integrity: a missing, unreadable, or mismatched
// manifest prevents dependency-backed checks from loading. We still never
// block session start; the hook prints a warning and returns successfully.

import {
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const RULE = "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━";
const MANAGED_BUNFIG_REL = "bunfig.toml";
const PLUGIN_KEYS = ["enabledPlugins", "extraKnownMarketplaces", "pluginConfigs"] as const;

const OPEN_NOFOLLOW_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const HAS_O_NOFOLLOW = Boolean(constants.O_NOFOLLOW);
// Safe to reuse across synchronous calls: no await occurs between reads.
const HASH_READ_BUF = new Uint8Array(65536);

interface BootstrapDifferences {
  status: "checked";
  changed: string[];
  unmanifested: string[];
  unmanifestedSrc: string[];
}

type BootstrapResult = { status: "unavailable"; diagnostic: string } | BootstrapDifferences;

type SettingsReadState =
  { status: "missing" } | { status: "unreadable" } | { status: "ok"; value: unknown };

type FastFingerprintResult =
  { status: "missing" } | { status: "valid"; hash: string; pluginsHash?: string };

const claudeDir = join(homedir(), ".claude");
const srcDir = join(claudeDir, "src");

// Plain SessionStart stdout is context for the model, not shown to the user.
const lines: string[] = [];
function say(line = ""): void {
  lines.push(line);
}

// Claude Code's hook output schema declares `systemMessage` as "Warning message
// shown to the user" (read from the schema bundled in the 2.1.333 binary; hook
// reference: https://code.claude.com/docs/en/hooks). Once stdout is that JSON object, the warning lines ride along as SessionStart
// additionalContext, which reaches the model as plain stdout did.
function flush(notice: string | null): void {
  const text = lines.join("\n");
  if (notice === null) {
    if (lines.length > 0) console.log(text);
    return;
  }
  const context =
    lines.length > 0
      ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }
      : {};
  console.log(JSON.stringify({ systemMessage: notice, ...context }));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeManifestPath(value: string): boolean {
  return value.length > 0 && !value.startsWith("/") && !value.split(/[/\\]/).includes("..");
}

function hashRegularFileSync(path: string): string | null {
  let fd: number | undefined;
  try {
    if (!HAS_O_NOFOLLOW) {
      const metadata = lstatSync(path);
      if (!metadata.isFile() || metadata.isSymbolicLink()) return null;
    }
    fd = openSync(path, OPEN_NOFOLLOW_FLAGS);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const firstRead = readSync(fd, HASH_READ_BUF, 0, HASH_READ_BUF.length, null);
    if (firstRead === stat.size && firstRead < HASH_READ_BUF.length) {
      return Bun.CryptoHasher.hash("sha256", HASH_READ_BUF.subarray(0, firstRead), "hex");
    }
    const hasher = new Bun.CryptoHasher("sha256");
    if (firstRead > 0) {
      hasher.update(
        firstRead === HASH_READ_BUF.length ? HASH_READ_BUF : HASH_READ_BUF.subarray(0, firstRead),
      );
    }
    for (;;) {
      const bytesRead = readSync(fd, HASH_READ_BUF, 0, HASH_READ_BUF.length, null);
      if (bytesRead <= 0) break;
      hasher.update(
        bytesRead === HASH_READ_BUF.length ? HASH_READ_BUF : HASH_READ_BUF.subarray(0, bytesRead),
      );
    }
    return hasher.digest("hex");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after read/error.
      }
    }
  }
}

function walkDirEntries(
  dir: string,
  prefix: string,
  entries: Dirent[],
  manifestFiles: Map<string, string>,
  verified: Set<string>,
  unmanifestedDeps: string[],
  unmanifestedSrc: string[],
): void {
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    const dependencyFile = rel === "node_modules" || rel.startsWith("node_modules/");
    if (entry.isSymbolicLink()) {
      if (!manifestFiles.has(rel)) {
        if (dependencyFile) unmanifestedDeps.push(rel);
        else if (entry.name.endsWith(".ts") || rel === MANAGED_BUNFIG_REL) {
          unmanifestedSrc.push(rel);
        }
      }
      continue;
    }
    if (entry.isDirectory()) {
      walkDirEntries(
        full,
        rel,
        readdirSync(full, { withFileTypes: true }),
        manifestFiles,
        verified,
        unmanifestedDeps,
        unmanifestedSrc,
      );
    } else if (entry.isFile()) {
      const expected = manifestFiles.get(rel);
      if (expected !== undefined) {
        if (hashRegularFileSync(full) === expected) verified.add(rel);
      } else if (dependencyFile) {
        unmanifestedDeps.push(rel);
      } else if (entry.name.endsWith(".ts") || rel === MANAGED_BUNFIG_REL) {
        unmanifestedSrc.push(rel);
      }
    }
  }
}

/** Verify runtime and source integrity in one pass before any module loads. */
function verifyRuntimeIntegrityBootstrap(): BootstrapResult {
  const manifestPath = join(claudeDir, ".cc-settings-src-manifest");
  let rawManifest: string;
  try {
    rawManifest = readFileSync(manifestPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return { status: "unavailable", diagnostic: "integrity manifest (missing)" };
    }
    return { status: "unavailable", diagnostic: "integrity manifest" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawManifest);
  } catch {
    return { status: "unavailable", diagnostic: "integrity manifest" };
  }
  if (!isPlainObject(parsed)) {
    return { status: "unavailable", diagnostic: "integrity manifest" };
  }
  const files = parsed.files;
  if (!isPlainObject(files)) {
    return { status: "unavailable", diagnostic: "integrity manifest" };
  }
  const entries = Object.entries(files);
  const manifestFiles = new Map<string, string>();
  for (const [rel, hash] of entries) {
    if (!isSafeManifestPath(rel) || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
      return { status: "unavailable", diagnostic: "integrity manifest" };
    }
    manifestFiles.set(rel, hash);
  }

  const verified = new Set<string>();
  const unmanifested: string[] = [];
  const unmanifestedSrc: string[] = [];

  let rootEntries: Dirent[] | null;
  try {
    rootEntries = readdirSync(srcDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      rootEntries = null;
    } else {
      throw error;
    }
  }

  if (rootEntries !== null) {
    walkDirEntries(srcDir, "", rootEntries, manifestFiles, verified, unmanifested, unmanifestedSrc);
  }

  const changed: string[] = [];
  if (verified.size < entries.length) {
    for (const [rel] of entries) {
      if (!verified.has(rel)) changed.push(rel);
    }
  }
  if (unmanifested.length > 1) unmanifested.sort();
  if (unmanifestedSrc.length > 1) unmanifestedSrc.sort();

  return { status: "checked", changed, unmanifested, unmanifestedSrc };
}

function printRuntimeMismatch(result: BootstrapResult): void {
  say("");
  say(RULE);
  say("⚠  Engine: installed runtime differs from install manifest");
  say(RULE);
  say("   Managed scripts or production dependencies changed since setup.sh.");
  if (result.status === "unavailable") {
    say(`   modified or removed: ${result.diagnostic}`);
  } else if (result.changed.length > 0) {
    say(`   modified or removed: ${fileList(result.changed)}`);
  }
  if (result.status === "checked" && result.unmanifested.length > 0) {
    say(`   unexpected dependency file(s): ${fileList(result.unmanifested)}`);
  }
  say("");
  say("   Dependency-backed checks were not loaded. Claude Code may continue,");
  say("   but inspect the install before trusting later hooks.");
  say("");
  say("   Inspect with:  bun ~/.claude/src/scripts/audit-hooks.ts");
  say("   If legitimate: re-run setup.sh to reinstall and refresh the manifest.");
  say("   If unknown:    see SECURITY.md in Engine repo.");
  say(RULE);
  say("");
}

function readSettingsOnce(): SettingsReadState {
  const settingsPath = join(claudeDir, "settings.json");
  let raw: string;
  try {
    raw = readFileSync(settingsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "unreadable" };
  }
  try {
    return { status: "ok", value: JSON.parse(raw) as unknown };
  } catch {
    return { status: "unreadable" };
  }
}

// Conservative pre-filter matching hooks-block.ts's iterCommandHooks +
// shellWords: returns true whenever any hook command could possibly produce a
// `--safety-net*` word (including quote-split, backslash-escaped, line-
// continued, ANSI-C `$'...'`, or locale `$"..."` forms). Only then do we load
// hooks-block.ts and its shell scanner.
function mayHaveLiftedSafetyNetFlag(settings: unknown): boolean {
  if (!settings || typeof settings !== "object") return false;
  const hooksCandidate =
    "hooks" in (settings as Record<string, unknown>)
      ? (settings as Record<string, unknown>).hooks
      : settings;
  if (!hooksCandidate || typeof hooksCandidate !== "object") return false;
  for (const groups of Object.values(hooksCandidate as Record<string, unknown>)) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!group || typeof group !== "object") continue;
      const hooks = (group as Record<string, unknown>).hooks;
      if (!Array.isArray(hooks)) continue;
      for (const hook of hooks) {
        if (!hook || typeof hook !== "object") continue;
        const h = hook as Record<string, unknown>;
        if (h.type !== "command" || typeof h.command !== "string") continue;
        const cmd = h.command;
        const joined = cmd.includes("\\\n") ? cmd.replace(/\\\n/g, "") : cmd;
        if (
          joined.includes("$'") ||
          joined.includes('$"') ||
          joined.replace(/['"\\]/g, "").includes("--safety-net")
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

// Setup refreshes the fingerprint when it applies personal overrides, so a
// lifted check never shows as a mismatch. Read from the wired hook commands,
// which are what the safety net receives, not from personal-overrides.json.
async function liftedChecksNotice(settingsState: SettingsReadState): Promise<string | null> {
  if (settingsState.status !== "ok") return null;
  if (!mayHaveLiftedSafetyNetFlag(settingsState.value)) return null;
  const hooksBlock = await import("../lib/hooks-block.ts");
  const lifted = hooksBlock.liftedSafetyNetChecks(settingsState.value);
  if (lifted.length === 0) return null;
  return `ℹ Engine: safety-net checks lifted by personal overrides: ${lifted.join(", ")}`;
}

// A dropped rule leaves no trace in settings.json, so it is read from the
// applied set setup records in the baseline.
function droppedRulesNotice(): string | null {
  const baseline: unknown = JSON.parse(
    readFileSync(join(claudeDir, ".cc-settings-baseline.json"), "utf8"),
  );
  const permissions = (
    baseline as { personal_overrides?: { permissions?: Record<string, unknown> } } | null
  )?.personal_overrides?.permissions;
  const rules = (key: string): string[] => {
    const list = permissions?.[key];
    return Array.isArray(list) ? list.filter((r): r is string => typeof r === "string") : [];
  };
  const dropped = [
    ...rules("dropAsk").map((r) => `ask ${JSON.stringify(r)}`),
    ...rules("dropDeny").map((r) => `deny ${JSON.stringify(r)}`),
  ];
  if (dropped.length === 0) return null;
  return `ℹ Engine: permission rules dropped by personal overrides: ${dropped.join(", ")}`;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalize(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
}

function sha256String(text: string): string {
  return Bun.CryptoHasher.hash("sha256", text, "hex");
}

function hashHooksFast(settings: unknown): string {
  if (!settings || typeof settings !== "object") return hashHooksFast({ hooks: {} });
  const hooks = (settings as Record<string, unknown>).hooks ?? {};
  return sha256String(canonicalize(hooks));
}

function hashPluginKeysFast(settings: unknown): string {
  const source =
    settings && typeof settings === "object" ? (settings as Record<string, unknown>) : {};
  const picked: Record<string, unknown> = {};
  for (const key of PLUGIN_KEYS) {
    picked[key] = source[key] ?? {};
  }
  return sha256String(canonicalize(picked));
}

function isValidPluginEntries(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  for (const group of Object.values(value)) {
    if (!isPlainObject(group)) return false;
    for (const digest of Object.values(group)) {
      if (typeof digest !== "string") return false;
    }
  }
  return true;
}

function readFingerprintFast(): FastFingerprintResult {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(claudeDir, ".cc-settings-hooks-fingerprint"), "utf8"));
  } catch {
    return { status: "missing" };
  }
  if (!isPlainObject(raw)) return { status: "missing" };
  if (typeof raw.hash !== "string" || raw.hash.length === 0) return { status: "missing" };
  if (raw.installedAt !== undefined && typeof raw.installedAt !== "string") {
    return { status: "missing" };
  }
  if (
    raw.hooksCount !== undefined &&
    (typeof raw.hooksCount !== "number" ||
      !Number.isSafeInteger(raw.hooksCount) ||
      raw.hooksCount < 0)
  ) {
    return { status: "missing" };
  }
  if (
    raw.pluginsHash !== undefined &&
    (typeof raw.pluginsHash !== "string" || raw.pluginsHash.length === 0)
  ) {
    return { status: "missing" };
  }
  if (raw.pluginEntries !== undefined && !isValidPluginEntries(raw.pluginEntries)) {
    return { status: "missing" };
  }
  return { status: "valid", hash: raw.hash, pluginsHash: raw.pluginsHash };
}

async function checkHooksFingerprint(settingsState: SettingsReadState): Promise<void> {
  if (settingsState.status === "missing") return;

  const fastFingerprint = readFingerprintFast();
  if (fastFingerprint.status === "missing") {
    // No fingerprint = fresh install or pre-fingerprint cc-settings version.
    // Print a one-line nudge, no alarm.
    say(
      "ℹ Engine: no hooks fingerprint yet — run setup.sh to enable supply-chain integrity check.",
    );
    return;
  }

  // Clean fast path: hooks + plugin keys both match the covered fingerprint.
  if (settingsState.status === "ok" && fastFingerprint.pluginsHash !== undefined) {
    if (
      hashHooksFast(settingsState.value) === fastFingerprint.hash &&
      hashPluginKeysFast(settingsState.value) === fastFingerprint.pluginsHash
    ) {
      return;
    }
  }

  // Slow path: legacy record (no pluginsHash), unreadable settings.json, or
  // hooks/plugins mismatch. Load the full fingerprint + audit modules only here.
  const fingerprint = await import("../lib/hooks-fingerprint.ts");
  const verify = await fingerprint.verifyAgainstSettings(
    join(claudeDir, "settings.json"),
    claudeDir,
    settingsState.status === "ok"
      ? { kind: "read", value: settingsState.value }
      : { kind: "unreadable" },
  );
  if (verify.status === "missing-settings") return;
  if (verify.status === "match") {
    // Record written before plugin keys were fingerprinted: hooks are checked,
    // plugins are not until setup rewrites the record.
    if (verify.coverage === "legacy") {
      say("ℹ Engine: plugin keys are not fingerprinted yet — run setup.sh to cover them.");
    }
    return;
  }

  if (verify.status === "missing-fingerprint") {
    say(
      "ℹ Engine: no hooks fingerprint yet — run setup.sh to enable supply-chain integrity check.",
    );
    return;
  }

  const pluginsChanged = verify.status === "mismatch" && "pluginDiff" in verify;
  const auditModule = await import("../lib/audit-hooks.ts");
  const audit = await auditModule.auditSettingsFile();
  const suspicious = auditModule.hasSuspicious(audit);

  say("");
  say(RULE);
  say(
    `⚠  Engine: settings fingerprint mismatch${suspicious ? " — SUSPICIOUS HOOKS DETECTED" : ""}`,
  );
  say(RULE);
  if (verify.status === "unreadable") {
    say("   settings.json could not be read or parsed.");
  } else if (verify.changed[0] === "hooks") {
    say("   settings.json hooks have changed since install.");
  }
  if (pluginsChanged) {
    say("   settings.json plugin keys (enabledPlugins, extraKnownMarketplaces, pluginConfigs)");
    say("   have changed since install.");
    if (verify.coverage === "stripped") {
      say("   The plugin fingerprint is missing from this install's record.");
    }
    for (const line of verify.pluginDiff) say(`     - ${line}`);
  }
  if (suspicious) {
    say("");
    say("   One or more hooks match supply-chain malware signatures.");
    say("   This is the Shai-Hulud (May 2026) attack pattern: npm/PyPI");
    say("   packages writing SessionStart hooks into settings.json.");
  }
  say("");
  say("   Inspect with:  bun ~/.claude/src/scripts/audit-hooks.ts");
  if (pluginsChanged) {
    say("   If legitimate: check that each listed entry is one you added, then");
    say("                  re-run setup.sh. Setup accepts the listed entries.");
  } else {
    say("   If legitimate: re-run setup.sh to refresh the fingerprint.");
  }
  say("   If unknown:    see SECURITY.md in Engine repo.");
  say(RULE);
  say("");
}

/** Bounded file list for the warning body. */
function fileList(files: string[]): string {
  const shown = files.slice(0, 8).join(", ");
  return files.length > 8 ? `${shown}, … +${files.length - 8} more` : shown;
}

function checkSrcManifest(unmanifestedSrc: string[]): void {
  if (unmanifestedSrc.length === 0) return;

  say("");
  say(RULE);
  say("⚠  Engine: installed src/ content differs from install manifest");
  say(RULE);
  say("   Scripts under ~/.claude/src have changed since the last setup.sh run.");
  say(`   unexpected new file(s): ${fileList(unmanifestedSrc)}`);
  say("");
  say("   This can be supply-chain malware dropping or patching a payload");
  say("   in the directories the hook auditor trusts (Shai-Hulud pattern).");
  say("");
  say("   Inspect with:  bun ~/.claude/src/scripts/audit-hooks.ts");
  say("   If legitimate (you edited the installed copies): re-run setup.sh");
  say("   to reinstall sources and refresh the manifest.");
  say("   If unknown:    see SECURITY.md in Engine repo.");
  say(RULE);
  say("");
}

async function main(): Promise<void> {
  let bootstrap: BootstrapResult;
  try {
    bootstrap = verifyRuntimeIntegrityBootstrap();
  } catch {
    bootstrap = { status: "unavailable", diagnostic: "integrity check" };
  }
  if (
    bootstrap.status === "unavailable" ||
    bootstrap.changed.length > 0 ||
    bootstrap.unmanifested.length > 0
  ) {
    printRuntimeMismatch(bootstrap);
    return;
  }

  const settingsState = readSettingsOnce();

  // Each check is independently fail-open: a crash in one must not silence
  // the others, and none may ever block session start.
  try {
    notice = await liftedChecksNotice(settingsState);
  } catch {
    // Fail open.
  }
  try {
    const dropped = droppedRulesNotice();
    if (dropped) notice = notice ? `${notice}\n${dropped}` : dropped;
  } catch {
    // Fail open.
  }
  try {
    await checkHooksFingerprint(settingsState);
  } catch {
    // Fail open.
  }
  try {
    checkSrcManifest(bootstrap.unmanifestedSrc);
  } catch {
    // Fail open.
  }
}

let notice: string | null = null;
try {
  await main();
} finally {
  flush(notice);
}
