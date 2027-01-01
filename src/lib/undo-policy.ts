import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { type BlueprintRunState, GitRevisionSchema } from "../schemas/blueprint.ts";
import {
  type UndoCostTier,
  type UndoPolicy,
  type UndoPolicyAction,
  type UndoPolicyRequirement,
  type UndoPolicyRule,
  UndoPolicySchema,
} from "../schemas/undo-policy.ts";
import {
  type BlueprintFormat,
  detectBlueprintFormat,
  evaluateBlueprintRun,
  formatZodIssues,
  loadRunState,
  selectBlueprint,
} from "./blueprints.ts";
import { runProcessFull } from "./git.ts";

export const POLICY_FILE_CANDIDATES = [
  join(".engine", "policy.json"),
  join(".engine", "policy.yaml"),
  join(".engine", "policy.yml"),
] as const;

export const BULK_DELETION_THRESHOLD = 5 as const;

export const TIER_ORDER: Readonly<Record<UndoCostTier, number>> = {
  "one-click": 0,
  cleanup: 1,
  "no-undo": 2,
};

export const TIER_REQUIREMENTS: Readonly<Record<UndoCostTier, readonly UndoPolicyRequirement[]>> = {
  "one-click": ["ci_green", "independent_review"],
  cleanup: ["ci_green", "proof_receipt", "independent_review"],
  "no-undo": ["ci_green", "proof_receipt", "independent_review", "human_approval"],
};

export const BUILTIN_NO_UNDO_RULES: readonly UndoPolicyRule[] = [
  {
    id: "builtin-env-files",
    tier: "no-undo",
    paths: [".env*", "**/.env*", "**/.env*/**"],
    reason: "Environment files can contain live credentials or deployment secrets.",
  },
  {
    id: "builtin-secret-files",
    tier: "no-undo",
    paths: ["*secret*", "**/*secret*", "**/*secret*/**"],
    reason: "Secret material or credential files cannot be safely undone once exposed.",
  },
  {
    id: "builtin-migrations",
    tier: "no-undo",
    paths: ["**/migrations/**", "**/*migration*", "**/*migration*/**"],
    reason:
      "Database or schema migrations alter persistent state and cannot be trivially reverted.",
  },
  {
    id: "builtin-release-workflows",
    tier: "no-undo",
    paths: [
      ".github/workflows/*release*",
      ".github/workflows/*publish*",
      ".github/workflows/*deploy*",
    ],
    reason:
      "Release, publish, and deploy workflows trigger irreversible publication or production changes.",
  },
];

export const BUILTIN_ONE_CLICK_RULES: readonly UndoPolicyRule[] = [
  {
    id: "builtin-docs",
    tier: "one-click",
    paths: ["docs/**", "*.md", "**/*.md"],
    reason: "Documentation changes revert cleanly with a single commit revert.",
  },
  {
    id: "builtin-tests",
    tier: "one-click",
    paths: ["tests/**", "test/**", "__tests__/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*"],
    reason: "Test-only changes have no runtime side effects and revert cleanly.",
  },
];

export interface ChangedGitFile {
  readonly path: string;
  readonly previousPath?: string;
  readonly action: UndoPolicyAction;
  readonly gitStatus?: string;
}

export interface MatchedUndoRule {
  readonly id: string;
  readonly tier: UndoCostTier;
  readonly source: "builtin" | "policy";
  readonly reason: string;
  readonly matchedPaths: readonly string[];
}

export interface EvaluatedUndoFile {
  readonly path: string;
  readonly previousPath?: string;
  readonly action: UndoPolicyAction;
  readonly tier: UndoCostTier;
  readonly matchedRuleIds: readonly string[];
}

export interface UndoPolicyApprovalStatus {
  readonly status: "not_required" | "approved" | "missing" | "pending" | "rejected" | "stale";
  readonly stageId?: string;
  readonly approver?: string;
  readonly revision?: string;
  readonly detail: string;
}

export interface UndoPolicyEvaluation {
  readonly tier: UndoCostTier;
  readonly requirements: readonly UndoPolicyRequirement[];
  readonly matchedRules: readonly MatchedUndoRule[];
  readonly files: readonly EvaluatedUndoFile[];
  readonly baseRevision: string;
  readonly headRevision: string;
  readonly policySource: string;
  readonly approved: boolean;
  readonly approval: UndoPolicyApprovalStatus;
}

export type UndoPolicyLoadResult =
  | {
      readonly ok: true;
      readonly policy: UndoPolicy;
      readonly policySource: string;
    }
  | {
      readonly ok: false;
      readonly code: "INVALID_POLICY" | "POLICY_NOT_FOUND" | "POLICY_CONFLICT";
      readonly errors: readonly string[];
      readonly path?: string;
    };

export interface EvaluateUndoPolicyGateOptions {
  readonly repoRoot: string;
  readonly baseRef: string;
  readonly policyPath?: string;
  readonly statePath?: string;
  readonly blueprintName?: string;
  readonly workingTree?: boolean;
}

export type EvaluateUndoPolicyGateResult =
  | { readonly ok: true; readonly result: UndoPolicyEvaluation }
  | {
      readonly ok: false;
      readonly code: string;
      readonly error: string;
      readonly errors?: readonly string[];
    };

interface ActiveRule {
  readonly rule: UndoPolicyRule;
  readonly source: "builtin" | "policy";
  readonly caseInsensitive: boolean;
  readonly compiledPaths: readonly CompiledPolicyPattern[];
}

export function maxUndoTier(a: UndoCostTier, b: UndoCostTier): UndoCostTier {
  return TIER_ORDER[a] >= TIER_ORDER[b] ? a : b;
}

export function normalizePolicyPath(raw: string): string {
  let out = raw.includes("\\") ? raw.replaceAll("\\", "/") : raw;
  if (out.includes("//")) out = out.replace(/\/+/g, "/");
  if (out.startsWith("./")) out = out.replace(/^(?:\.\/)+/, "");
  return out;
}

const GLOB_META_RE = /[*?[\]{}]/;

export const MAX_POLICY_PATTERN_CACHE_SIZE = 2048;

export type CompiledPolicyPattern =
  | { readonly kind: "empty" }
  | { readonly kind: "dir-prefix"; readonly prefix: string }
  | { readonly kind: "exact-or-prefix"; readonly exact: string; readonly prefix: string }
  | { readonly kind: "glob"; readonly glob: Bun.Glob };

const compiledPatternCache = new Map<string, CompiledPolicyPattern>();

export function compilePolicyPattern(
  pattern: string,
  caseInsensitive = false,
): CompiledPolicyPattern {
  const cacheKey = `${caseInsensitive ? "1:" : "0:"}${pattern}`;
  const cached = compiledPatternCache.get(cacheKey);
  if (cached !== undefined) return cached;

  let normPattern = normalizePolicyPath(pattern.trim());
  if (caseInsensitive) {
    normPattern = normPattern.toLowerCase();
  }

  let compiled: CompiledPolicyPattern;
  if (normPattern.length === 0) {
    compiled = { kind: "empty" };
  } else if (normPattern.endsWith("/")) {
    compiled = GLOB_META_RE.test(normPattern)
      ? { kind: "glob", glob: new Bun.Glob(`${normPattern}**`) }
      : { kind: "dir-prefix", prefix: normPattern };
  } else if (!GLOB_META_RE.test(normPattern)) {
    compiled = { kind: "exact-or-prefix", exact: normPattern, prefix: `${normPattern}/` };
  } else {
    compiled = { kind: "glob", glob: new Bun.Glob(normPattern) };
  }

  if (compiledPatternCache.size >= MAX_POLICY_PATTERN_CACHE_SIZE) {
    const oldestKey = compiledPatternCache.keys().next().value;
    if (oldestKey !== undefined) compiledPatternCache.delete(oldestKey);
  }
  compiledPatternCache.set(cacheKey, compiled);
  return compiled;
}

export function matchNormalizedPolicyPath(
  normPath: string,
  compiled: CompiledPolicyPattern,
): boolean {
  switch (compiled.kind) {
    case "empty":
      return false;
    case "dir-prefix":
      return normPath.startsWith(compiled.prefix);
    case "exact-or-prefix":
      return normPath === compiled.exact || normPath.startsWith(compiled.prefix);
    case "glob":
      return compiled.glob.match(normPath);
  }
}

export function matchPolicyPattern(
  filePath: string,
  pattern: string,
  caseInsensitive = false,
): boolean {
  let normPath = normalizePolicyPath(filePath);
  if (caseInsensitive) {
    normPath = normPath.toLowerCase();
  }
  return matchNormalizedPolicyPath(normPath, compilePolicyPattern(pattern, caseInsensitive));
}

function parseRawPolicyText(
  text: string,
  format: BlueprintFormat,
): { ok: true; data: unknown } | { ok: false; error: string } {
  if (text.trim().length === 0) {
    return { ok: false, error: `policy ${format.toUpperCase()} document is empty` };
  }
  try {
    const data = format === "json" ? JSON.parse(text) : Bun.YAML.parse(text);
    return { ok: true, data };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `${format.toUpperCase()} parse error: ${message}` };
  }
}

export function parseUndoPolicyText(
  text: string,
  format: BlueprintFormat,
  sourcePath?: string,
): UndoPolicyLoadResult {
  const raw = parseRawPolicyText(text, format);
  if (!raw.ok) {
    return { ok: false, code: "INVALID_POLICY", errors: [raw.error], path: sourcePath };
  }
  const parsed = UndoPolicySchema.safeParse(raw.data);
  if (!parsed.success) {
    return {
      ok: false,
      code: "INVALID_POLICY",
      errors: formatZodIssues(parsed.error),
      path: sourcePath,
    };
  }
  return {
    ok: true,
    policy: parsed.data,
    policySource: sourcePath ?? "inline",
  };
}

export async function loadUndoPolicyFile(filePath: string): Promise<UndoPolicyLoadResult> {
  const abs = resolve(filePath);
  const format = detectBlueprintFormat(abs);
  if (!format) {
    return {
      ok: false,
      code: "INVALID_POLICY",
      path: abs,
      errors: [`unsupported policy file extension for ${abs} (expected .json, .yaml, or .yml)`],
    };
  }
  if (!existsSync(abs)) {
    return {
      ok: false,
      code: "POLICY_NOT_FOUND",
      path: abs,
      errors: [`policy file not found: ${abs}`],
    };
  }
  let text: string;
  try {
    text = await readFile(abs, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "INVALID_POLICY",
      path: abs,
      errors: [`unable to read policy file: ${message}`],
    };
  }
  return parseUndoPolicyText(text, format, abs);
}

export async function loadUndoPolicy(
  repoRoot: string,
  policyPath?: string,
): Promise<UndoPolicyLoadResult> {
  const root = resolve(repoRoot);
  if (policyPath !== undefined) {
    const target = isAbsolute(policyPath) ? policyPath : resolve(root, policyPath);
    return loadUndoPolicyFile(target);
  }

  const found = POLICY_FILE_CANDIDATES.map((rel) => join(root, rel)).filter((candidate) =>
    existsSync(candidate),
  );
  if (found.length > 1) {
    return {
      ok: false,
      code: "POLICY_CONFLICT",
      errors: [
        `multiple policy files found (${found.join(", ")}); keep only one .engine/policy.{json,yaml,yml} or pass --policy <path>`,
      ],
    };
  }
  const single = found[0];
  if (single) {
    return loadUndoPolicyFile(single);
  }
  return {
    ok: true,
    policy: {
      version: 1,
      defaultTier: "cleanup",
      rules: [],
    },
    policySource: "builtin",
  };
}

export function validateBaseRef(
  rawRef: string,
): { ok: true; ref: string } | { ok: false; error: string } {
  const trimmed = rawRef.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "--base ref must not be empty" };
  }
  if (trimmed.startsWith("-")) {
    return { ok: false, error: `refused flag-like --base ref "${rawRef}"` };
  }
  if (/[\s\0]/.test(trimmed)) {
    return { ok: false, error: `invalid --base ref "${rawRef}": whitespace and NUL are forbidden` };
  }
  return { ok: true, ref: trimmed };
}

export async function resolveGitCommit(
  repoRoot: string,
  ref: string,
): Promise<{ ok: true; sha: string } | { ok: false; error: string }> {
  const res = await runProcessFull("git", [
    "-C",
    repoRoot,
    "rev-parse",
    "--verify",
    `${ref}^{commit}`,
  ]);
  if (res.exit !== 0) {
    const detail = res.stderr.trim() || `git rev-parse exited ${res.exit}`;
    return { ok: false, error: `cannot resolve git commit "${ref}": ${detail}` };
  }
  const sha = res.stdout.trim();
  if (!GitRevisionSchema.safeParse(sha).success) {
    return { ok: false, error: `git rev-parse for "${ref}" returned invalid commit SHA "${sha}"` };
  }
  return { ok: true, sha };
}

/** Parse `git diff --name-status -z -M` output into normalized changed file records. */
export function parseGitNameStatusZ(output: string): ChangedGitFile[] {
  if (output.length === 0) return [];
  const tokens = output.split("\0");
  const files: ChangedGitFile[] = [];
  let i = 0;

  while (i < tokens.length) {
    const status = tokens[i++];
    if (!status) continue;
    const code = status[0];
    if (code === "R" || code === "C") {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (!oldPath || !newPath) continue;
      files.push({
        path: normalizePolicyPath(newPath),
        previousPath: normalizePolicyPath(oldPath),
        action: code === "R" ? "renamed" : "added",
        gitStatus: status,
      });
      continue;
    }
    const filePath = tokens[i++];
    if (!filePath) continue;
    let action: UndoPolicyAction;
    if (code === "A") action = "added";
    else if (code === "D") action = "deleted";
    else action = "modified";
    files.push({
      path: normalizePolicyPath(filePath),
      action,
      gitStatus: status,
    });
  }

  return files;
}

export async function collectChangedFiles(
  repoRoot: string,
  baseSha: string,
  headSha: string,
  options: { workingTree?: boolean } = {},
): Promise<
  | {
      readonly ok: true;
      readonly files: readonly ChangedGitFile[];
      readonly hasWorkingTreeChanges: boolean;
    }
  | { readonly ok: false; readonly error: string }
> {
  if (!options.workingTree) {
    const diff = await runProcessFull("git", [
      "-C",
      repoRoot,
      "diff",
      "--name-status",
      "-z",
      "-M",
      `${baseSha}...${headSha}`,
    ]);
    if (diff.exit !== 0) {
      const detail = diff.stderr.trim() || `git diff exited ${diff.exit}`;
      return { ok: false, error: `git diff failed: ${detail}` };
    }
    return {
      ok: true,
      files: parseGitNameStatusZ(diff.stdout),
      hasWorkingTreeChanges: false,
    };
  }

  const mergeBaseRes = await runProcessFull("git", [
    "-C",
    repoRoot,
    "merge-base",
    baseSha,
    headSha,
  ]);
  const mergeBaseCandidate = mergeBaseRes.stdout.trim();
  if (mergeBaseRes.exit !== 0 || !GitRevisionSchema.safeParse(mergeBaseCandidate).success) {
    const detail = mergeBaseRes.stderr.trim() || `git merge-base exited ${mergeBaseRes.exit}`;
    return {
      ok: false,
      error: `git merge-base failed between ${baseSha.slice(0, 12)} and ${headSha.slice(0, 12)}: ${detail}`,
    };
  }
  const compareBase = mergeBaseCandidate;

  const [diff, untracked, porcelain] = await Promise.all([
    runProcessFull("git", ["-C", repoRoot, "diff", "--name-status", "-z", "-M", compareBase]),
    runProcessFull("git", ["-C", repoRoot, "ls-files", "--others", "--exclude-standard", "-z"]),
    runProcessFull("git", ["-C", repoRoot, "status", "--porcelain=v1", "-uall", "-z"]),
  ]);
  if (diff.exit !== 0) {
    const detail = diff.stderr.trim() || `git diff exited ${diff.exit}`;
    return { ok: false, error: `git diff failed: ${detail}` };
  }
  if (untracked.exit !== 0) {
    const detail = untracked.stderr.trim() || `git ls-files exited ${untracked.exit}`;
    return { ok: false, error: `git ls-files failed: ${detail}` };
  }
  if (porcelain.exit !== 0) {
    const detail = porcelain.stderr.trim() || `git status exited ${porcelain.exit}`;
    return { ok: false, error: `git status failed: ${detail}` };
  }

  const files = parseGitNameStatusZ(diff.stdout);
  const seenPaths = new Set(files.map((item) => item.path));
  for (const rawPath of untracked.stdout.split("\0")) {
    if (!rawPath) continue;
    const normalized = normalizePolicyPath(rawPath);
    if (seenPaths.has(normalized)) continue;
    seenPaths.add(normalized);
    files.push({
      path: normalized,
      action: "added",
      gitStatus: "??",
    });
  }

  return {
    ok: true,
    files,
    hasWorkingTreeChanges: porcelain.stdout.length > 0,
  };
}

export function verifyStateApprovalForHead(
  state: BlueprintRunState,
  headRevision: string,
  hasWorkingTreeChanges = false,
): UndoPolicyApprovalStatus {
  if (hasWorkingTreeChanges) {
    return {
      status: "stale",
      detail:
        "Working tree has uncommitted changes beyond HEAD; commit changes and record human approval for the final revision.",
    };
  }

  for (const [stageId, stageState] of Object.entries(state.stages)) {
    if (stageState.status === "rejected") {
      const reasonSuffix = stageState.approval.reason ? `: ${stageState.approval.reason}` : "";
      return {
        status: "rejected",
        stageId,
        approver: stageState.approval.approver,
        ...(stageState.approval.revision ? { revision: stageState.approval.revision } : {}),
        detail: `Human approval gate "${stageId}" was rejected by ${stageState.approval.approver}${reasonSuffix}.`,
      };
    }
  }

  if (state.lifecycle.phase === "blocked") {
    return {
      status: "rejected",
      stageId: state.lifecycle.stageId,
      detail: `Blueprint run "${state.runId}" is blocked at stage "${state.lifecycle.stageId}": ${state.lifecycle.reason}`,
    };
  }

  for (const [stageId, stageState] of Object.entries(state.stages)) {
    if (stageState.status === "awaiting_approval") {
      return {
        status: "pending",
        stageId,
        detail: `Human approval gate "${stageId}" is still awaiting approval.`,
      };
    }
  }

  const approvedStages = Object.entries(state.stages).filter(
    (
      entry,
    ): entry is [string, Extract<BlueprintRunState["stages"][string], { status: "approved" }>] =>
      entry[1].status === "approved" &&
      entry[1].approval.decision === "approved" &&
      entry[1].approval.source === "human",
  );

  if (approvedStages.length === 0) {
    return {
      status: "pending",
      detail: `Run state "${state.runId}" has no approved human approval stage.`,
    };
  }

  // Require an approved stage explicitly pinned to the current HEAD revision.
  const exactMatch = approvedStages.find(
    ([, stageState]) => stageState.approval.revision === headRevision,
  );
  if (exactMatch) {
    const [stageId, stageState] = exactMatch;
    return {
      status: "approved",
      stageId,
      approver: stageState.approval.approver,
      revision: headRevision,
      detail: `Approved by ${stageState.approval.approver} at stage "${stageId}" for revision ${headRevision.slice(0, 12)}.`,
    };
  }

  const latest = approvedStages[approvedStages.length - 1];
  if (latest) {
    const [stageId, stageState] = latest;
    const recorded = stageState.approval.revision;
    if (!recorded) {
      return {
        status: "stale",
        stageId,
        approver: stageState.approval.approver,
        detail: `Human approval at stage "${stageId}" is not pinned to a git revision; record approval for current HEAD ${headRevision.slice(0, 12)}.`,
      };
    }
    return {
      status: "stale",
      stageId,
      approver: stageState.approval.approver,
      revision: recorded,
      detail: `Human approval at stage "${stageId}" covers revision ${recorded.slice(0, 12)}, not current HEAD ${headRevision.slice(0, 12)}.`,
    };
  }

  return {
    status: "pending",
    detail: `Run state "${state.runId}" has no approved human approval stage.`,
  };
}

export interface EvaluateUndoPolicyChangesInput {
  readonly policy: UndoPolicy;
  readonly policySource: string;
  readonly files: readonly ChangedGitFile[];
  readonly baseRevision: string;
  readonly headRevision: string;
  readonly state?: BlueprintRunState;
  readonly hasWorkingTreeChanges?: boolean;
}

/** Pure deterministic policy evaluator over a parsed policy and changed file list. */
export function evaluateUndoPolicyChanges(
  input: EvaluateUndoPolicyChangesInput,
): UndoPolicyEvaluation {
  const { policy, policySource, files, baseRevision, headRevision, state } = input;
  const hasWorkingTreeChanges = input.hasWorkingTreeChanges ?? false;

  const repoDefinesOneClick = policy.rules.some((rule) => rule.tier === "one-click");
  const buildActiveRule = (
    rule: UndoPolicyRule,
    source: "builtin" | "policy",
    caseInsensitive: boolean,
  ): ActiveRule => ({
    rule,
    source,
    caseInsensitive,
    compiledPaths: rule.paths.map((pattern) => compilePolicyPattern(pattern, caseInsensitive)),
  });
  const activeRules: ActiveRule[] = [
    ...BUILTIN_NO_UNDO_RULES.map((rule) => buildActiveRule(rule, "builtin", true)),
    ...policy.rules.map((rule) => buildActiveRule(rule, "policy", false)),
    ...(repoDefinesOneClick
      ? []
      : BUILTIN_ONE_CLICK_RULES.map((rule) => buildActiveRule(rule, "builtin", false))),
  ];

  const deletedFiles = files.filter((file) => file.action === "deleted");
  const bulkDeletionTriggered = deletedFiles.length >= BULK_DELETION_THRESHOLD;

  const matchedRulePaths = new Map<
    string,
    {
      rule: UndoPolicyRule;
      source: "builtin" | "policy";
      paths: Set<string>;
    }
  >();

  const recordMatch = (active: ActiveRule, matchedPath: string) => {
    const key = `${active.source}:${active.rule.id}`;
    const existing = matchedRulePaths.get(key);
    if (existing) {
      existing.paths.add(matchedPath);
    } else {
      matchedRulePaths.set(key, {
        rule: active.rule,
        source: active.source,
        paths: new Set([matchedPath]),
      });
    }
  };

  const evaluatedFiles: EvaluatedUndoFile[] = [];

  for (const file of files) {
    const candidatePaths = file.previousPath ? [file.previousPath, file.path] : [file.path];
    const normalizedCandidates = candidatePaths.map((candidate) => {
      const norm = normalizePolicyPath(candidate);
      return { raw: candidate, norm, lower: norm.toLowerCase() };
    });
    const fileRuleIds = new Set<string>();
    let highestEscalatedTier: UndoCostTier | null = null;
    const oneClickMatchedPaths = new Set<string>();

    for (const active of activeRules) {
      const { rule, compiledPaths, caseInsensitive } = active;
      if (rule.actions && !rule.actions.includes(file.action)) continue;

      let matchedAnyCandidate = false;
      for (const candidate of normalizedCandidates) {
        const target = caseInsensitive ? candidate.lower : candidate.norm;
        let hit = false;
        for (const compiled of compiledPaths) {
          if (matchNormalizedPolicyPath(target, compiled)) {
            hit = true;
            break;
          }
        }
        if (!hit) continue;
        matchedAnyCandidate = true;
        recordMatch(active, candidate.raw);
        if (rule.tier === "one-click") {
          oneClickMatchedPaths.add(candidate.raw);
        }
      }

      if (matchedAnyCandidate) {
        fileRuleIds.add(rule.id);
        if (rule.tier === "no-undo" || rule.tier === "cleanup") {
          highestEscalatedTier = highestEscalatedTier
            ? maxUndoTier(highestEscalatedTier, rule.tier)
            : rule.tier;
        }
      }
    }

    if (bulkDeletionTriggered && file.action === "deleted") {
      fileRuleIds.add("builtin-bulk-deletion");
      highestEscalatedTier = "no-undo";
    }

    let fileTier: UndoCostTier;
    if (highestEscalatedTier !== null) {
      fileTier = highestEscalatedTier;
    } else if (candidatePaths.every((candidate) => oneClickMatchedPaths.has(candidate))) {
      fileTier = "one-click";
    } else {
      fileTier = policy.defaultTier;
    }

    evaluatedFiles.push({
      path: file.path,
      ...(file.previousPath ? { previousPath: file.previousPath } : {}),
      action: file.action,
      tier: fileTier,
      matchedRuleIds: [...fileRuleIds].sort(),
    });
  }

  const matchedRules: MatchedUndoRule[] = [...matchedRulePaths.values()].map((entry) => ({
    id: entry.rule.id,
    tier: entry.rule.tier,
    source: entry.source,
    reason: entry.rule.reason,
    matchedPaths: [...entry.paths].sort(),
  }));

  if (bulkDeletionTriggered) {
    matchedRules.push({
      id: "builtin-bulk-deletion",
      tier: "no-undo",
      source: "builtin",
      reason: `Deleting ${deletedFiles.length} tracked files (threshold: >= ${BULK_DELETION_THRESHOLD}) requires human approval.`,
      matchedPaths: deletedFiles.map((file) => file.path).sort(),
    });
  }

  // Sort matched rules highest severity first, then by id for deterministic output.
  matchedRules.sort((a, b) => {
    const tierDiff = TIER_ORDER[b.tier] - TIER_ORDER[a.tier];
    if (tierDiff !== 0) return tierDiff;
    return a.id.localeCompare(b.id);
  });

  let tier: UndoCostTier = "one-click";
  for (const evaluated of evaluatedFiles) {
    tier = maxUndoTier(tier, evaluated.tier);
  }
  for (const matched of matchedRules) {
    tier = maxUndoTier(tier, matched.tier);
  }

  const requirements = [...TIER_REQUIREMENTS[tier]];

  let approval: UndoPolicyApprovalStatus;
  let approved: boolean;
  if (tier !== "no-undo") {
    approved = true;
    approval = {
      status: "not_required",
      detail: `Tier "${tier}" does not require a human approval gate.`,
    };
  } else if (!state) {
    approved = false;
    approval = {
      status: "missing",
      detail:
        'Tier "no-undo" requires an explicit human approval recorded in a blueprint run state (--state <path>).',
    };
  } else {
    approval = verifyStateApprovalForHead(state, headRevision, hasWorkingTreeChanges);
    approved = approval.status === "approved";
  }

  return {
    tier,
    requirements,
    matchedRules,
    files: evaluatedFiles,
    baseRevision,
    headRevision,
    policySource,
    approved,
    approval,
  };
}

export async function evaluateUndoPolicyGate(
  options: EvaluateUndoPolicyGateOptions,
): Promise<EvaluateUndoPolicyGateResult> {
  const repoRoot = resolve(options.repoRoot);
  const validBase = validateBaseRef(options.baseRef);
  if (!validBase.ok) {
    return { ok: false, code: "INVALID_BASE_REF", error: validBase.error };
  }

  const loadedPolicy = await loadUndoPolicy(repoRoot, options.policyPath);
  if (!loadedPolicy.ok) {
    return {
      ok: false,
      code: loadedPolicy.code,
      error: loadedPolicy.errors.join("\n"),
      errors: loadedPolicy.errors,
    };
  }

  const [baseResolved, headResolved] = await Promise.all([
    resolveGitCommit(repoRoot, validBase.ref),
    resolveGitCommit(repoRoot, "HEAD"),
  ]);
  if (!baseResolved.ok) {
    return { ok: false, code: "INVALID_BASE_REF", error: baseResolved.error };
  }
  if (!headResolved.ok) {
    return { ok: false, code: "INVALID_HEAD_REF", error: headResolved.error };
  }

  const changed = await collectChangedFiles(repoRoot, baseResolved.sha, headResolved.sha, {
    workingTree: options.workingTree,
  });
  if (!changed.ok) {
    return { ok: false, code: "GIT_DIFF_FAILED", error: changed.error };
  }

  let runState: BlueprintRunState | undefined;
  if (options.statePath !== undefined) {
    const resolvedStatePath = isAbsolute(options.statePath)
      ? options.statePath
      : resolve(repoRoot, options.statePath);
    const loadedState = await loadRunState(resolvedStatePath);
    if (!loadedState.ok) {
      return {
        ok: false,
        code: "INVALID_STATE",
        error: loadedState.errors.join("\n"),
        errors: loadedState.errors,
      };
    }
    runState = loadedState.state;

    if (options.blueprintName !== undefined) {
      const selected = await selectBlueprint(repoRoot, { name: options.blueprintName });
      if (!selected.ok) {
        return {
          ok: false,
          code: "INVALID_BLUEPRINT",
          error: selected.errors.join("\n"),
          errors: selected.errors,
        };
      }
      const alignment = evaluateBlueprintRun(selected.blueprint, runState);
      if (!alignment.ok) {
        return {
          ok: false,
          code: alignment.code,
          error: alignment.message,
        };
      }
    }
  }

  const result = evaluateUndoPolicyChanges({
    policy: loadedPolicy.policy,
    policySource: loadedPolicy.policySource,
    files: changed.files,
    baseRevision: baseResolved.sha,
    headRevision: headResolved.sha,
    state: runState,
    hasWorkingTreeChanges: changed.hasWorkingTreeChanges,
  });

  return { ok: true, result };
}
