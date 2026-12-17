// Structured data returned by gatherStatus(). All fields are populated by
// gatherStatus; printStatus() (in src/setup.ts) renders them to the console.
// Having a typed intermediate lets us unit-test the data-gathering logic
// without capturing console output.

import type { CompactionConsent } from "./compaction-consent.ts";
import type { AutoUpdateScheduleStatus } from "./schedule.ts";

export interface VersionSentinelData {
  /** Installed version string, e.g. "11.2.1". Null when sentinel is absent or malformed. */
  version: string | null;
  /** ISO timestamp from the sentinel's installed_at field. Null when absent. */
  installedAt: string | null;
  /** Install profile ("full" | "light"). Absent in sentinels written before v11.21.0. */
  profile?: "full" | "light";
  /** Whether the Darkroom layer is enabled on this install. Absent on pre-split sentinels. */
  darkroom?: boolean;
}

export interface GitDriftData {
  /** Short git SHA of repo HEAD. Empty string when git is unavailable. */
  sha: string;
  /**
   * Number of commits since last install (based on sentinel mtime).
   * null when sentinel is absent (can't compute drift).
   */
  behind: number | null;
}

export interface SkillsData {
  /** Total number of shipped skills (those with a skills/<name> directory in source). */
  shippedCount: number;
  /** Number of shipped skills currently present in ~/.claude/skills/. */
  presentCount: number;
  /** Names of shipped skills that are missing from the install target. */
  missing: string[];
}

export interface HooksData {
  /** Hook event names that have at least one group registered. */
  events: string[];
  /** Total number of hook groups across all events. */
  groupCount: number;
}

export interface EnvVarEntry {
  key: string;
  /** The configured value, or undefined if the var is not set. */
  value: string | undefined;
}

export interface PermissionsData {
  allowCount: number;
  denyCount: number;
}

export interface McpData {
  /** Names of MCP servers configured in ~/.claude.json. */
  servers: string[];
  /** Names of MCP servers expected for the installed profile and layer. */
  expected?: string[];
}

export interface CompactionStatus {
  projectDir: string;
  consent: CompactionConsent;
}

export interface StatusWarning {
  message: string;
}

export interface AutoUpdateData extends AutoUpdateScheduleStatus {
  /** Enrollment decision from the sentinel's auto_update field.
   *  undefined = never decided (absent from the sentinel — NOT "declined"). */
  enrolled: boolean | undefined;
  /** Breadcrumb from the last nightly run (~/.claude/tmp/auto-update-last-run.json). */
  lastRun: { at: string; status: string } | null;
}

export interface StatusData {
  /** Packaged (source) version — the VERSION constant from setup.ts. */
  packagedVersion: string;
  sentinel: VersionSentinelData;
  /** Resolved Darkroom layer state (false on Core or light; true on --darkroom or pre-split full). */
  darkroom: boolean;
  /** Git drift info. Null when source dir is not a git checkout. */
  git: GitDriftData | null;
  skills: SkillsData;
  hooks: HooksData;
  /** Audit of the env vars that CLAUDE-FULL.md promises are set. */
  envVars: EnvVarEntry[];
  permissions: PermissionsData;
  mcp: McpData;
  /** Third-party compaction state for the project `setup --status` ran in. */
  compaction: CompactionStatus;
  /** Auto-update job status — macOS only (undefined on other platforms). */
  autoUpdate?: AutoUpdateData;
  /** Aggregated warnings (skill gaps, version mismatch, missing env vars). */
  warnings: StatusWarning[];
}
