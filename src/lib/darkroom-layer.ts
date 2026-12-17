// Single source of truth for the generic Core vs opt-in Darkroom layer split.
//
// Core installs ship generic agent infrastructure (roles, guardrails, safety
// hooks, skills, statusline, worktrees, Context7, TLDR). The Darkroom layer
// (--darkroom) adds Darkroom's stack rules, studio skills, Linear/Figma/
// team-knowledge/1Password integrations, stealth mode, and house voice.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

/** Highest manifest versions shipped before the Core/Darkroom split. */
export const CLAUDE_PRE_SPLIT_MAX_MANIFEST_VERSION = 90;
export const CODEX_PRE_SPLIT_MAX_MANIFEST_VERSION = 74;

export const DARKROOM_INSTRUCTION_FILES = ["darkroom/AGENTS.md", "darkroom/CLAUDE.md"] as const;

export const DARKROOM_AGENTS = ["linear"] as const;

export const DARKROOM_SKILLS = [
  "1password",
  "case-study",
  "component",
  "dr-init",
  "fleet",
  "share-learning",
  "stories",
] as const;

export const DARKROOM_RULES = ["releases.md", "writing.md"] as const;

export const DARKROOM_PROFILES = ["webgl.md"] as const;

export const DARKROOM_OUTPUT_STYLES = ["darkroom.md"] as const;

export const DARKROOM_MCP_SERVERS = ["figma"] as const;

export const DARKROOM_HOOK_HANDLERS = ["linear-gate", "knowledge-hint", "promote-memory"] as const;

export const DARKROOM_PERMISSION_ALLOW_RULES: readonly string[] = [
  "Bash(bun:*)",
  "Bash(bunx:*)",
  "Bash(biome:*)",
  "Bash(npx react-doctor:*)",
  "Bash(npx deslop:*)",
  "Bash(op vault list:*)",
  "Bash(op item list:*)",
  "Bash(op account list:*)",
  "Bash(op whoami:*)",
  "Bash(op inject:*)",
] as const;

export const DARKROOM_PERMISSION_ASK_RULES: readonly string[] = [
  "Bash(*fleet-box.ts up*)",
  "Bash(*fleet-box.ts stop*)",
  "Bash(*fleet-box.ts down*)",
] as const;

export const DARKROOM_ENV_KEYS: readonly string[] = ["MCP_NEEDS_AUTH_PRUNE_KEEP"] as const;

const DARKROOM_AGENT_SET = new Set<string>(DARKROOM_AGENTS);
const DARKROOM_SKILL_SET = new Set<string>(DARKROOM_SKILLS);
const DARKROOM_RULE_SET = new Set<string>(DARKROOM_RULES);
const DARKROOM_PROFILE_SET = new Set<string>(DARKROOM_PROFILES);
const DARKROOM_OUTPUT_STYLE_SET = new Set<string>(DARKROOM_OUTPUT_STYLES);
const DARKROOM_MCP_SET = new Set<string>(DARKROOM_MCP_SERVERS);
const DARKROOM_HOOK_HANDLER_SET = new Set<string>(DARKROOM_HOOK_HANDLERS);
const DARKROOM_ALLOW_SET = new Set<string>(DARKROOM_PERMISSION_ALLOW_RULES);
const DARKROOM_ASK_SET = new Set<string>(DARKROOM_PERMISSION_ASK_RULES);
const DARKROOM_ENV_SET = new Set<string>(DARKROOM_ENV_KEYS);
const DARKROOM_CODEX_MCP_FILES = new Set<string>(["mcp.json", ".mcp.json"]);

export function isDarkroomSkill(name: string): boolean {
  return DARKROOM_SKILL_SET.has(name);
}

export function isDarkroomAgent(name: string): boolean {
  const stem = name.endsWith(".md") ? name.slice(0, -3) : name;
  return DARKROOM_AGENT_SET.has(stem);
}

export function isDarkroomHookHandler(name: string): boolean {
  return DARKROOM_HOOK_HANDLER_SET.has(name);
}

export function isDarkroomMcpServer(name: string): boolean {
  return DARKROOM_MCP_SET.has(name);
}

/** True when a repo-relative managed file belongs to the Darkroom layer. */
export function isDarkroomManagedPath(relPath: string): boolean {
  const p = relPath.replace(/\\/g, "/");
  if (p.startsWith("darkroom/")) return true;
  if (p.startsWith("agents/")) {
    const file = p.slice("agents/".length);
    return !file.includes("/") && isDarkroomAgent(file);
  }
  if (p.startsWith("skills/")) {
    const skill = p.slice("skills/".length).split("/")[0] ?? "";
    return isDarkroomSkill(skill);
  }
  if (p.startsWith("rules/")) {
    return DARKROOM_RULE_SET.has(p.slice("rules/".length));
  }
  if (p.startsWith("profiles/")) {
    return DARKROOM_PROFILE_SET.has(p.slice("profiles/".length));
  }
  if (p.startsWith("output-styles/")) {
    return DARKROOM_OUTPUT_STYLE_SET.has(p.slice("output-styles/".length));
  }
  return false;
}

/**
 * True when a Codex runtime file belongs to the Darkroom layer.
 * Includes `mcp.json` and `.mcp.json`, which define only the Darkroom Figma MCP
 * server and are auto-discovered from `$CODEX_HOME/darkroom/source`.
 */
export function isDarkroomCodexPath(relPath: string): boolean {
  const p = relPath.replace(/\\/g, "/");
  return isDarkroomManagedPath(p) || DARKROOM_CODEX_MCP_FILES.has(p);
}

/**
 * Whether the Darkroom layer is active for the current runtime.
 *
 * Resolution order:
 * 1. Explicit env override `CC_DARKROOM` ("1" => true, "0" => false).
 * 2. Presence of an installed Darkroom instruction file next to this runtime's
 *    root (`darkroom/AGENTS.md` for Claude/Codex/repo checkouts, or
 *    `rules/darkroom-org.md` for Antigravity).
 */
export function isDarkroomLayerEnabled(rootDir?: string): boolean {
  const override = process.env.CC_DARKROOM;
  if (override === "1") return true;
  if (override === "0") return false;
  const root = rootDir ?? resolve(import.meta.dir, "../..");
  return (
    existsSync(join(root, "darkroom", "AGENTS.md")) ||
    existsSync(join(root, "rules", "darkroom-org.md"))
  );
}

/**
 * Filter a composed settings object for Core vs Darkroom installs.
 * Pure: returns a shallow-cloned object when `darkroom` is false so the caller's
 * full object is never mutated.
 */
export function applyDarkroomSettingsFilter(
  composed: Record<string, unknown>,
  darkroom: boolean,
): Record<string, unknown> {
  if (darkroom) return composed;
  const next: Record<string, unknown> = { ...composed };

  if (next.outputStyle === "Darkroom") {
    delete next.outputStyle;
  }
  if ("attribution" in next) {
    delete next.attribution;
  }

  if (next.env && typeof next.env === "object" && !Array.isArray(next.env)) {
    const filteredEnv: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(next.env as Record<string, unknown>)) {
      if (!DARKROOM_ENV_SET.has(k)) filteredEnv[k] = v;
    }
    next.env = filteredEnv;
  }

  if (next.mcpServers && typeof next.mcpServers === "object" && !Array.isArray(next.mcpServers)) {
    const filteredMcp: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(next.mcpServers as Record<string, unknown>)) {
      if (!isDarkroomMcpServer(k)) filteredMcp[k] = v;
    }
    next.mcpServers = filteredMcp;
  }

  if (
    next.permissions &&
    typeof next.permissions === "object" &&
    !Array.isArray(next.permissions)
  ) {
    const perms = { ...(next.permissions as Record<string, unknown>) };
    if (Array.isArray(perms.allow)) {
      perms.allow = perms.allow.filter(
        (rule) => typeof rule !== "string" || !DARKROOM_ALLOW_SET.has(rule),
      );
    }
    if (Array.isArray(perms.ask)) {
      perms.ask = perms.ask.filter(
        (rule) => typeof rule !== "string" || !DARKROOM_ASK_SET.has(rule),
      );
    }
    next.permissions = perms;
  }

  return next;
}

const PERSONAL_IMPORT = "@personal.md";
const DARKROOM_CLAUDE_IMPORTS = "@darkroom/AGENTS.md\n@darkroom/CLAUDE.md";

/**
 * Produce the installed `~/.claude/CLAUDE.md` content from Core `CLAUDE-FULL.md`.
 * When `darkroom` is enabled, inserts `@darkroom/AGENTS.md` and
 * `@darkroom/CLAUDE.md` immediately before `@personal.md` so personal rules
 * still load last.
 */
export function renderClaudeMd(coreClaudeMd: string, darkroom: boolean): string {
  if (!darkroom) return coreClaudeMd;
  if (coreClaudeMd.includes(DARKROOM_CLAUDE_IMPORTS)) return coreClaudeMd;
  const idx = coreClaudeMd.lastIndexOf(PERSONAL_IMPORT);
  if (idx === -1) {
    return `${coreClaudeMd.trimEnd()}\n\n${DARKROOM_CLAUDE_IMPORTS}\n`;
  }
  return `${coreClaudeMd.slice(0, idx)}${DARKROOM_CLAUDE_IMPORTS}\n\n${coreClaudeMd.slice(idx)}`;
}

export interface PriorDarkroomState {
  darkroom?: boolean;
  isPreSplit: boolean;
}

/**
 * Resolve whether an install enables the Darkroom layer.
 *
 * Precedence:
 * 1. Explicit CLI flag (`--darkroom` => true, `--no-darkroom` => false).
 * 2. Prior installed sentinels: preserve `darkroom: true`, and preserve
 *    pre-split installs (`isPreSplit: true` with no `darkroom` field) as true
 *    so existing teammates never lose their layer on bare upgrades.
 * 3. Fresh install default: `false` (generic Core).
 */
export function resolveDarkroomOption(
  flag: boolean | undefined,
  priorSentinels: readonly PriorDarkroomState[],
): boolean {
  if (flag !== undefined) return flag;
  for (const prior of priorSentinels) {
    if (prior.darkroom === true) return true;
    if (prior.darkroom === undefined && prior.isPreSplit) return true;
  }
  return false;
}
