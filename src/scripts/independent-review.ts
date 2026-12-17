#!/usr/bin/env bun

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { preflightClaudeBridge, resolveClaudeModel, runClaudePrint } from "../lib/claude-bridge.ts";
import {
  buildReviewPrompt,
  codexPreflight,
  parseReviewArgs,
  type ReviewScope,
  resolveCodexModel,
  runCodexExec,
  sanitizeOutput,
} from "../lib/codex.ts";
import { runGit, runGitBytes } from "../lib/git.ts";
import { isPlainObject } from "../lib/merge-keyed.ts";
import { whichCommand } from "../lib/platform.ts";
import {
  collectText,
  independentReviewEnv,
  settlesWithin,
  stopTimedOutProvider,
} from "../lib/process-tree.ts";
import { PRIVATE_KEY_HEADER, redactReviewText } from "../lib/redact.ts";
import {
  appendEvent,
  deriveFindings,
  findingId,
  programaExport,
  projectId,
  readLedger,
} from "../lib/review-findings.ts";
import {
  FAMILIES,
  type Family,
  formatReport,
  policyDigest,
  REUSE_TTL_MS,
  type ReviewResult,
  repositoryState,
  reuseApproved,
  reviewOnce,
} from "../lib/review-reuse.ts";

interface AuditPin {
  model: string;
  revalidate: () => Promise<void>;
}
type Request =
  | { kind: "ask"; question: string }
  | { kind: "findings"; scope: ReviewScope; detail?: string }
  | { kind: "record"; scope: ReviewScope; detail?: never }
  | { kind: "review"; scope: ReviewScope; fresh: boolean };
type Result = { output: string; model?: string } | { error: string };
type ModelChoice = { model: string } | { error: string };
interface Parsed {
  request: Request;
  author: Family;
  excluded: Family[];
  providers: Family[];
}

const USAGE =
  "Usage: independent-review.ts <ask|review|findings|record> --author <claude|codex|gemini> " +
  "[--exclude <family>]... [--provider <family>] " +
  "(ask: -- <question>; review: [--staged | --base <ref> | --commit <sha>] [--fresh])\n" +
  "findings [--detail <id>] prints local history. record takes one event on stdin. Both use review scope flags.\n" +
  "Stage new files to include them in the Git diff. In a repository opted in with " +
  "`git config darkroom.reviewReuse public`, an identical review from the last " +
  `${REUSE_TTL_MS / 60_000} minutes is reused; --fresh runs a new one.`;
const ROUTES = {
  ask: {
    claude: ["codex", "gemini"],
    codex: ["claude", "gemini"],
    gemini: ["codex", "claude"],
  },
  review: {
    claude: ["codex", "gemini"],
    codex: ["gemini", "claude"],
    gemini: ["codex", "claude"],
  },
} as const;
const TIMEOUT_MS = 5 * 60_000;
const AGY_AGENT = "darkroom-independent-review";
const AGY_MODEL = "gemini-4-hydrogen-medium";
const CODEX_MODEL = "gpt-6.3-astra";

function isFamily(value: string | undefined): value is Family {
  return FAMILIES.some((family) => family === value);
}

function parseArgs(args: string[]): Parsed {
  const [kind, ...flags] = args;
  if (kind !== "ask" && kind !== "review" && kind !== "findings" && kind !== "record")
    throw new Error("Choose ask, review, findings or record.");

  let author: Family | undefined;
  let provider: Family | undefined;
  const excluded = new Set<Family>();
  let index = 0;
  for (; index < flags.length; index += 2) {
    const key = flags[index];
    if (key !== "--author" && key !== "--provider" && key !== "--exclude") break;
    const family = flags[index + 1];
    if (!isFamily(family)) throw new Error(`${key} requires claude, codex, or gemini.`);
    if ((key === "--author" && author) || (key === "--provider" && provider)) {
      throw new Error(`${key} can only be set once.`);
    }
    if (key === "--author") author = family;
    else if (key === "--provider") provider = family;
    else excluded.add(family);
  }
  if (!author) throw new Error("Specify the author model family with --author.");
  excluded.add(author);
  if (provider && excluded.has(provider)) {
    throw new Error("The selected provider is an author or was excluded.");
  }

  const providers = provider
    ? [provider]
    : ROUTES[kind === "ask" ? "ask" : "review"][author].filter((p) => !excluded.has(p));
  const route = { author, excluded: [...excluded].sort(), providers };
  const rest = flags.slice(index);
  if (kind === "ask") {
    const question = rest.slice(1).join(" ").trim();
    if (rest[0] !== "--" || !question) throw new Error("Pass the question after --.");
    return { request: { kind, question }, ...route };
  }
  let detail: string | undefined;
  const indexOfDetail = rest.indexOf("--detail");
  if (kind === "findings" && indexOfDetail >= 0) {
    if (rest.lastIndexOf("--detail") !== indexOfDetail) throw new Error("Choose one finding.");
    detail = rest[indexOfDetail + 1];
    if (!detail || !/^[0-9a-f]{64}$/.test(detail)) throw new Error("Use the full finding ID.");
    rest.splice(indexOfDetail, 2);
  }
  const scopeArgs = rest.filter((arg) => arg !== "--fresh");
  if (rest.length - scopeArgs.length > 1) throw new Error("--fresh can only be set once.");
  const review = parseReviewArgs(scopeArgs);
  if (!review.ok) throw new Error(review.error);
  if (review.force || review.model) throw new Error("Choose a provider with --provider.");
  const fresh = scopeArgs.length !== rest.length;
  if (kind === "findings" || kind === "record") {
    if (fresh || provider) throw new Error("Local history takes no provider or refresh flag.");
    if (kind === "record") return { request: { kind, scope: review.scope }, ...route };
    return { request: { kind, scope: review.scope, detail }, ...route };
  }
  return { request: { kind, scope: review.scope, fresh }, ...route };
}

/** The patch text, and a digest of the exact bytes Git wrote for it. The digest
 *  stays in memory: it tells apart snapshots that decode or redact alike. */
async function reviewSnapshot(scope: ReviewScope): Promise<{ text: string; digest: string }> {
  const hasher = new Bun.CryptoHasher("sha256");
  const text = await snapshotText(scope, hasher);
  return { text, digest: hasher.digest("hex") };
}

async function snapshotText(scope: ReviewScope, hasher: Bun.CryptoHasher): Promise<string> {
  const diffFlags = [
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--submodule=short",
    "--raw",
    "-z",
    "--patch",
    "--no-renames",
  ];
  const git = (...args: string[]) => runGit(args, { trim: false, throwOnFailure: true });
  async function capture(command: "diff" | "show", ...args: string[]): Promise<string> {
    const bytes = await runGitBytes([command, ...diffFlags, ...args, "--"]);
    hasher.update(`${command}:${bytes.length}:`).update(bytes);
    const output = new TextDecoder().decode(bytes);
    if (!output) return "";
    // Read paths and patch from the same Git invocation. Disabling rename
    // detection gives every raw entry one path, including both sides of a move.
    const boundary = output.indexOf("\0\0");
    const metadata = output.slice(0, boundary).split("\0");
    if (boundary === -1 || metadata.length % 2 !== 0) {
      throw new Error("Git did not supply verifiable patch paths. No provider was called.");
    }
    for (let index = 0; index < metadata.length; index += 2) {
      const header = metadata[index];
      const path = metadata[index + 1];
      if (!header?.startsWith(":") || !path) {
        throw new Error("Git did not supply verifiable patch paths. No provider was called.");
      }
      const name = posix.basename(path).toLowerCase();
      if (name.startsWith(".env") && name !== ".env.example") {
        throw new Error("The selected patch changes a dotenv file. No provider was called.");
      }
    }
    return output.slice(boundary + 2);
  }
  switch (scope.kind) {
    case "staged":
      return capture("diff", "--cached");
    case "base":
      return capture("diff", `${scope.branch}...HEAD`);
    case "commit": {
      const commit = await git(
        "rev-parse",
        "--verify",
        "--end-of-options",
        `${scope.sha}^{commit}`,
      );
      return capture("show", "--format=", "--no-notes", "--no-show-signature", commit.trim());
    }
    case "uncommitted": {
      const staged = await capture("diff", "--cached");
      const unstaged = await capture("diff");
      return [staged && `Staged diff:\n${staged}`, unstaged && `Unstaged diff:\n${unstaged}`]
        .filter(Boolean)
        .join("\n");
    }
  }
}

function agyResult(stdout: string, model: string): Result {
  try {
    const events: unknown[] = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const init = events.find((event) => isPlainObject(event) && event.event === "init");
    if (
      !isPlainObject(init) ||
      !isPlainObject(init.init) ||
      init.init.permission_mode !== "strict" ||
      init.init.model !== model
    ) {
      return { error: "agy did not confirm strict mode and the selected Gemini model." };
    }
    const results = events.filter((event) => isPlainObject(event) && event.event === "result");
    const envelope = results[0];
    if (results.length === 1 && isPlainObject(envelope) && isPlainObject(envelope.result)) {
      const { status, response } = envelope.result;
      if (status === "SUCCESS" && typeof response === "string") return { output: response, model };
      return { error: "agy did not complete the model turn." };
    }
  } catch {
    // Never echo the event stream, which can include the request and tool traces.
  }
  return { error: "agy did not return a valid headless result." };
}

async function runGemini(
  prompt: string,
  dir: string,
  model: string,
  pin?: AuditPin,
): Promise<Result> {
  const agy = whichCommand("agy");
  if (!agy) return { error: "agy is not installed on PATH." };
  const agentsDir = join(dir, ".agents", "agents");
  await mkdir(agentsDir, { recursive: true });
  await writeFile(
    join(agentsDir, `${AGY_AGENT}.md`),
    [
      "---",
      `name: ${AGY_AGENT}`,
      "description: Reviews supplied evidence without tools.",
      "mainAgent: true",
      "subagent: false",
      "tools: [finish]",
      "commandExecutionPolicy: off",
      "inheritMcp: false",
      "inheritCustomizations: false",
      "---",
      "Give a second opinion or review based on the supplied evidence. Return text only.",
    ].join("\n"),
  );
  // A headless CLI can inherit permissive preferences; the tool boundary is
  // local to this run even if the user allows these actions elsewhere.
  const settings = {
    agentMode: "",
    toolPermission: "strict",
    allowNonWorkspaceAccess: false,
    permissions: {
      deny: [
        "command(*)",
        "unsandboxed(*)",
        "read_file(*)",
        "write_file(*)",
        "read_url(*)",
        "execute_url(*)",
        "download_url(*)",
        "mcp(*)",
      ],
    },
  };
  if (pin) await pin.revalidate();
  const startedAt = Date.now();
  const proc = Bun.spawn(
    [
      agy,
      "--agent",
      AGY_AGENT,
      "--model",
      model,
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--settings",
      JSON.stringify(settings),
      "--print-timeout",
      "5m",
    ],
    {
      cwd: dir,
      env: independentReviewEnv(),
      stdin: new Blob([`${JSON.stringify({ event: "user", message: { content: prompt } })}\n`]),
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  const stdout = collectText(proc.stdout);
  const finished = Promise.all([proc.exited, stdout.done]);
  if (!(await settlesWithin(finished, TIMEOUT_MS))) {
    await stopTimedOutProvider(proc, finished, startedAt);
    stdout.cancel();
    return { error: "agy timed out after 5m." };
  }
  const [exit] = await finished;
  return exit === 0 ? agyResult(stdout.text(), model) : { error: `agy exited ${exit}.` };
}

/** The model a provider would run, from the pin or its environment override. */
function providerModel(provider: Family, kind: "ask" | "review", pinned?: string): ModelChoice {
  if (provider === "gemini") {
    const model = pinned ?? (process.env.AGY_REVIEW_MODEL?.trim() || AGY_MODEL);
    return /^gemini-[0-9][a-z0-9.-]*$/.test(model)
      ? { model }
      : { error: "AGY_REVIEW_MODEL must be a Gemini model slug." };
  }
  if (provider === "claude") {
    const choice = resolveClaudeModel(pinned);
    if (!choice.ok) return { error: choice.error };
    return /^(?:claude-[a-z0-9.-]+|(?:opus|sonnet|haiku|fable)(?:\[1m\])?)$/i.test(choice.model)
      ? { model: choice.model }
      : { error: "CLAUDE_BRIDGE_MODEL must select a Claude model." };
  }
  const choice = resolveCodexModel(kind, pinned);
  if (!choice.ok) return { error: choice.error };
  const model = choice.model ?? CODEX_MODEL;
  return /^(?:gpt-[a-z0-9.-]+|o[0-9][a-z0-9.-]*)$/i.test(model)
    ? { model }
    : { error: "The configured Codex override must select an OpenAI model." };
}

/** Whether a provider would pass the same gate a new call passes now. */
async function providerEligible(provider: Family): Promise<boolean> {
  if (provider === "gemini") return whichCommand("agy") !== null;
  if (provider === "claude") {
    return preflightClaudeBridge(process.env, undefined, true).state === "available";
  }
  return (await codexPreflight()) === null;
}

async function consult(
  provider: Family,
  kind: "ask" | "review",
  prompt: string,
  cwd: string,
  pin?: AuditPin,
): Promise<Result> {
  const choice = providerModel(provider, kind, pin?.model);
  if ("error" in choice) return choice;
  const { model } = choice;
  if (provider === "gemini") return runGemini(prompt, cwd, model, pin);
  if (provider === "claude") {
    const result = await runClaudePrint({
      prompt,
      cwd,
      model,
      timeoutMs: TIMEOUT_MS,
      independentRoute: true,
      beforeSend: pin ? () => pin.revalidate() : undefined,
    });
    return result.kind === "succeeded"
      ? { output: result.output, model }
      : { error: result.detail };
  }
  const result = await runCodexExec({
    prompt,
    cwd,
    independentRoute: true,
    beforeSend: pin ? () => pin.revalidate() : undefined,
    model,
    timeoutMs: TIMEOUT_MS,
  });
  return result.kind === "succeeded" ? { output: result.output, model } : { error: result.detail };
}

export async function consultPinned(
  provider: Family,
  model: string,
  prompt: string,
  revalidate: () => Promise<void>,
) {
  if (
    process.env.CC_SETTINGS_INDEPENDENT_REVIEW ||
    PRIVATE_KEY_HEADER.test(prompt) ||
    redactReviewText(prompt) !== prompt
  ) {
    throw new Error("Unsafe request");
  }
  const dir = await mkdtemp(join(tmpdir(), "engine-audit-"));
  try {
    const result = await consult(provider, "ask", prompt, dir, { model, revalidate });
    const output = "output" in result ? sanitizeOutput(result.output).trim() : "";
    if ("error" in result || result.model !== model || !output) {
      throw new Error("Pinned consultation failed");
    }
    return output;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Try each eligible provider in order and return the first non-empty answer. */
async function runProviders(
  providers: Family[],
  kind: "ask" | "review",
  prompt: string,
): Promise<ReviewResult | null> {
  const cwd = await mkdtemp(join(tmpdir(), "darkroom-independent-"));
  try {
    for (const provider of providers) {
      try {
        const result = await consult(provider, kind, prompt, cwd);
        if ("output" in result) {
          const output = sanitizeOutput(result.output).trim();
          if (output) return { provider, ...(result.model ? { model: result.model } : {}), output };
        }
        console.error(
          `${provider}: ${"error" in result ? sanitizeOutput(result.error) : "empty response."}`,
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error(`${provider}: ${sanitizeOutput(detail)}`);
      }
    }
  } finally {
    // A cleanup failure must not discard a finished review.
    await rm(cwd, { recursive: true, force: true }).catch((error: unknown) => {
      console.error(`Could not remove ${cwd}: ${error instanceof Error ? error.message : error}`);
    });
  }
  return null;
}

async function localFindings(
  parsed: Parsed,
  action: "findings" | "record",
  scope: ReviewScope,
  detail?: string,
) {
  if (!(await reuseApproved()))
    throw new Error("Local history requires repository review reuse opt-in.");
  let input: unknown;
  if (action === "record") {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const bytes of Bun.stdin.stream()) {
      size += bytes.byteLength;
      if (size > 65536) throw new Error("Review event exceeds 64 KiB.");
      chunks.push(bytes);
    }
    try {
      input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new Error("Expected one JSON review event.");
    }
    if (!isPlainObject(input)) throw new Error("Expected a review object.");
  }
  const project = await projectId(process.cwd());
  const state = await repositoryState(scope);
  const revision =
    scope.kind === "commit"
      ? await runGit(["rev-parse", "--verify", "--end-of-options", `${scope.sha}^{commit}`], {
          throwOnFailure: true,
        })
      : state.head;
  const snapshot = await reviewSnapshot(
    scope.kind === "commit" ? { kind: "commit", sha: revision } : scope,
  );
  const policy = await policyDigest([
    import.meta.path,
    join(import.meta.dir, "../lib/review-findings.ts"),
  ]);
  const { author, excluded } = parsed;
  const ctx = { project, revision, diffDigest: snapshot.digest, policy, author, excluded };
  if (!(await reuseApproved())) throw new Error("Review reuse withdrawn.");
  if (isPlainObject(input)) {
    if (!snapshot.text) throw new Error("Select a nonempty diff to record a finding.");
    const { anchor, ...fields } = input;
    const event = {
      ...fields,
      v: 1,
      at: new Date().toISOString(),
      project,
      revision,
      diffDigest: ctx.diffDigest,
      policy,
    };
    if (fields.kind === "observed") {
      const { rule, path } = fields;
      if (
        typeof anchor !== "string" ||
        !anchor.trim() ||
        typeof rule !== "string" ||
        typeof path !== "string"
      )
        throw new Error("Observations require an anchor, rule and path.");
      const id = findingId({ project, rule, path, anchor });
      // HEAD names the parent of staged edits, not their contents.
      const sourceRevision =
        scope.kind === "commit" || scope.kind === "base" ? revision : undefined;
      if (scope.kind === "base" && (await repositoryState(scope)).head !== revision)
        throw new Error("The reviewed commit changed during capture.");
      await appendEvent({ ...event, author, excluded, findingId: id, sourceRevision });
      console.log(JSON.stringify({ findingId: id }));
    } else {
      const clearing =
        fields.kind === "fix-verified" ||
        fields.verdict === "refuted" ||
        fields.verdict === "superseded";
      const reviewer = isPlainObject(fields.actor) ? fields.actor.family : undefined;
      if (clearing && !parsed.providers.some((family) => family === reviewer))
        throw new Error("The reviewer is not independent for this revision.");
      await appendEvent(event);
    }
    return 0;
  }
  const ledger = await readLedger(project);
  if (detail) {
    const finding = deriveFindings(ledger.events, ctx).find((f) => f.id === detail);
    if (ledger.integrity !== "ok" || !finding || !(await reuseApproved()))
      throw new Error("Review detail unavailable.");
    const events = ledger.events.filter((e) => e.findingId === detail);
    const history = events.slice(-50).map((e) => {
      const common = {
        kind: e.kind,
        revision: e.revision,
        diffDigest: e.diffDigest,
        at: e.at,
        family: e.actor.family,
        refs: e.evidence
          .slice(0, 8)
          .map((item) => item.ref)
          .filter((ref) => ref.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(ref)),
      };
      if (e.kind === "verdict")
        return {
          ...common,
          verdict: e.verdict,
          reason: e.reason.replace(/[\p{Cc}\p{Cf}]/gu, " ").slice(0, 512),
          supersededBy: e.supersededBy,
        };
      if (e.kind !== "observed") return common;
      if (
        e.path.length > 512 ||
        /[\\:\p{Cc}\p{Cf}]/u.test(e.path) ||
        e.path
          .split("/")
          .some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
      )
        throw new Error("Review location unavailable.");
      return { ...common, path: e.path, line: e.line, sourceRevision: e.sourceRevision };
    });
    console.log(
      JSON.stringify({
        version: 1,
        project,
        revision,
        diffDigest: ctx.diffDigest,
        id: detail,
        status: finding.status,
        blocking: finding.blocking,
        history,
        truncated: events.length - history.length,
      }),
    );
    return 0;
  }
  const result = programaExport(ledger, ctx, new Date());
  console.log(JSON.stringify(result));
  return result.pass ? 0 : 1;
}

async function main(): Promise<number> {
  if (process.env.CC_SETTINGS_INDEPENDENT_REVIEW) {
    console.error("Independent review cannot call another model bridge.");
    return 2;
  }
  let parsed: Parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }

  if (parsed.request.kind === "findings" || parsed.request.kind === "record") {
    return localFindings(parsed, parsed.request.kind, parsed.request.scope, parsed.request.detail);
  }
  if (parsed.providers.length === 0) {
    console.error("All eligible model families were excluded.");
    return 1;
  }
  const { request } = parsed;
  const snapshot = request.kind === "review" ? await reviewSnapshot(request.scope) : undefined;
  if (snapshot?.text === "") {
    console.error("The selected Git scope has no diff.");
    return 1;
  }
  const rawPrompt =
    request.kind === "ask"
      ? `Provide independent advice based on the following question.\n\n${request.question}`
      : buildReviewPrompt(request.scope, snapshot?.text);
  if (PRIVATE_KEY_HEADER.test(rawPrompt)) {
    console.error("The input contains a private key header. No provider was called.");
    return 1;
  }
  const prompt = redactReviewText(rawPrompt);
  if (prompt !== rawPrompt)
    console.error("Recognized secret patterns were redacted from the input.");
  let result: ReviewResult | null;
  if (request.kind === "review") {
    const outcome = await reviewOnce({
      scope: request.scope,
      fresh: request.fresh,
      author: parsed.author,
      excluded: parsed.excluded,
      reviewers: parsed.providers.map((family) => {
        const choice = providerModel(family, "review");
        return { family, model: "model" in choice ? choice.model : `invalid:${choice.error}` };
      }),
      prompt,
      snapshotDigest: snapshot?.digest ?? "",
      policySources: [import.meta.path],
      claimTtlMs: parsed.providers.length * TIMEOUT_MS + 60_000,
      eligible: providerEligible,
      run: () => runProviders(parsed.providers, "review", prompt),
    });
    result = outcome.result;
    if (result) console.log(formatReport(result, outcome.reused));
  } else {
    result = await runProviders(parsed.providers, "ask", prompt);
    if (result) console.log(formatReport(result));
  }
  if (result) return 0;
  console.error("No eligible model provider completed the independent pass.");
  return 1;
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(sanitizeOutput(detail));
    process.exitCode = 1;
  }
}
