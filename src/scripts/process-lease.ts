#!/usr/bin/env bun

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer, type IncomingMessage, request, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withStateLock } from "../lib/hook-runtime.ts";
import { observePosixGroup } from "../lib/process-tree.ts";
import {
  claimWriterScope,
  releaseWriterScope,
  releaseWriterScopeWithAction,
  renewWriterScope,
  restoreWriterScopeExpiry,
  type ScopeClaim,
  verifyScopeOwnership,
} from "../lib/writer-scope.ts";
import { BlueprintStageRole } from "../schemas/blueprint.ts";

const TTL_MS = 15 * 60_000;
const GRACE_MS = 60_000;
const MAX_DURATION_MS = 7 * 24 * 60 * 60_000;
export const STALE_LEASE_TTL_MS = 24 * 60 * 60_000;
const SOCKET_LIMIT = 103;
const LOG_LIMIT = 1024 * 1024;
const MAX_UNVERIFIED_OBSERVATIONS = 3;
const UNVERIFIED_POLL_MS = 1_500;
const DESCENDANT_POLL_MS = 1_000;
const ID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/;
const LEASE_ARTIFACT_SUFFIX =
  /^(?:started\.json(?:\.\d+\.tmp)?|scopes\.json(?:\.\d+\.tmp)?|intent|log|(?:scopes\.)?lock\.sqlite(?:-(?:wal|shm|journal))?)$/;
const OWNER = /^[a-z\d][a-z\d_.:@/-]{0,127}$/i;
const USAGE = `Usage: process-lease start <owner> [--id <uuid>] [--ttl-ms <ms>] [--grace-ms <ms>] [--apply] [--role <writer|read-only>] [--path <path> ...] [--scopes <path>] -- <command> [args...]
       process-lease claim <id> <owner> [--ttl-ms <ms>] [--role <writer|read-only>] [--path <path> ...] [--scopes <path>] [--scope-token <token>]
       process-lease release <id> <owner> [--scopes <path>] [--scope-token <token>]
       process-lease status <id>
       process-lease keep <id>
       process-lease unkeep <id>
       process-lease stop <id>
       process-lease list

Manage foreground commands in the background on macOS and Linux. Start prints
JSON with the lease ID and its private log path. Pass a UUID with --id to
retry an interrupted start, or use the ID printed to stderr before commit.
Retrying a committed ID returns its original start result. An indeterminate ID
may have executed and cannot be retried. Use distinct owners for work that
shares a command. Claims last 15 minutes and can be renewed with claim.
After the last claim is gone, the default grace period is 60 seconds. Once
eligible, stop sends TERM to the managed process group. --apply does this
automatically. Commands and descendants stay managed while in the original
process group. TERM is sent once, and a process that ignores it can stay running.`;

type Control =
  | { action: "status" | "keep" | "unkeep" | "stop" }
  | { action: "claim"; owner: string; ttlMs: number }
  | { action: "release"; owner: string };

type Lifecycle =
  { kind: "held" } | { kind: "grace"; until: number } | { kind: "eligible" } | { kind: "stopping" };

type Launch =
  | { kind: "starting"; id: string }
  | { kind: "prepared"; id: string; status: Status }
  | { kind: "committed"; id: string; status: Status }
  | { kind: "abandoned"; id: string };

type LaunchEvent =
  { kind: "prepared"; status: Status } | { kind: "committed" } | { kind: "abandoned" };

function transitionLaunch(state: Launch, event: LaunchEvent): Launch {
  if (event.kind === "prepared" && state.kind === "starting" && event.status.id === state.id) {
    return { ...state, kind: "prepared", status: event.status };
  }
  if (event.kind === "committed" && state.kind === "prepared") {
    return { ...state, kind: "committed" };
  }
  if (event.kind === "abandoned" && state.kind !== "committed") {
    return { kind: "abandoned", id: state.id };
  }
  return state;
}

type StartupReply =
  { kind: "prepared"; status: Status } | { kind: "committed" } | { kind: "error"; error: string };

type Group = "command" | "descendants" | "unverified";

interface Start {
  id?: string;
  owner: string;
  ttlMs: number;
  graceMs: number;
  apply: boolean;
  role?: BlueprintStageRole;
  paths?: string[];
  scopesPath?: string;
  command: string;
  args: string[];
}

interface Status {
  id: string;
  cwd: string;
  claims: { owner: string; expiresAt: number }[];
  kept: boolean;
  eligible: boolean;
  stopping: boolean;
  group: Group;
  apply: boolean;
  logPath: string;
}

function errMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function ownerName(value: unknown): string {
  if (typeof value !== "string" || !OWNER.test(value)) throw new Error("Invalid lease owner");
  return value;
}

function milliseconds(value: unknown, minimum: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > MAX_DURATION_MS
  ) {
    throw new Error(`Duration must be an integer from ${minimum} to ${MAX_DURATION_MS} ms`);
  }
  return value;
}

function durationArg(value: string | undefined, minimum: number): number {
  return milliseconds(value && /^\d+$/.test(value) ? Number(value) : undefined, minimum);
}

function registry(): string {
  const uid = process.getuid?.();
  if ((process.platform !== "darwin" && process.platform !== "linux") || uid === undefined) {
    throw new Error("Process leases require macOS or Linux");
  }
  const configured = process.env.CC_PROCESS_LEASE_DIR ?? `/tmp/cc-process-leases-${uid}`;
  const directory = resolve(configured);
  const temp = realpathSync("/tmp");
  const parent = dirname(directory);
  if (configured !== directory || (parent !== "/tmp" && parent !== temp)) {
    throw new Error("Lease directory must be a normalized direct child of /tmp");
  }
  const tempStat = lstatSync(temp);
  if (tempStat.uid !== 0 || ((tempStat.mode & 0o022) !== 0 && (tempStat.mode & 0o1000) === 0)) {
    throw new Error("Unsafe /tmp directory for process leases");
  }
  if (Buffer.byteLength(join(directory, `${"x".repeat(36)}.sock`)) > SOCKET_LIMIT) {
    throw new Error("Lease directory path is too long for a Unix socket");
  }
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) {
    throw new Error("Lease directory must be owned by the current user and have mode 0700");
  }
  return directory;
}

function socketFile(directory: string, id: string | undefined): string {
  if (!id || !ID.test(id)) throw new Error("Invalid lease ID");
  return join(directory, `${id}.sock`);
}

function logFile(directory: string, id: string): string {
  return join(directory, `${id}.log`);
}

function intentFile(directory: string, id: string): string {
  return join(directory, `${id}.intent`);
}

function artifact(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

async function reclaimStartupFiles(endpoint: string, logPath: string): Promise<void> {
  const uid = process.getuid?.();
  const socket = artifact(endpoint);
  if (socket) {
    const mode = socket.mode & 0o7777;
    if (!socket.isSocket() || socket.uid !== uid || (mode !== 0o600 && mode !== 0o700)) {
      throw new Error("Invalid lease control socket");
    }
    // A supervisor from another version may still own this socket.
    const connection = createConnection(endpoint);
    try {
      await once(connection, "connect", { signal: AbortSignal.timeout(1000) });
      throw new Error("Lease control socket is still active");
    } catch (error) {
      if (hasCode(error, "ECONNREFUSED")) unlinkSync(endpoint);
      else if (!hasCode(error, "ENOENT")) throw error;
    } finally {
      connection.destroy();
    }
  }
  const log = artifact(logPath);
  if (log) {
    if (!log.isFile() || log.uid !== uid || (log.mode & 0o7777) !== 0o600 || log.nlink !== 1) {
      throw new Error("Invalid lease log");
    }
    unlinkSync(logPath);
  }
}

function roleArg(value: string | undefined): BlueprintStageRole {
  const parsed = BlueprintStageRole.safeParse(value);
  if (!parsed.success) throw new Error('Role must be "writer" or "read-only"');
  return parsed.data;
}

function nonEmptyArg(value: string | undefined, flagName: string): string {
  if (!value || value.trim().length === 0)
    throw new Error(`${flagName} requires a non-empty value`);
  return value;
}

function startOptions(argv: string[]): Start {
  const divider = argv.indexOf("--");
  const command = argv[divider + 1];
  if (divider < 1 || !command) throw new Error("Expected an owner and -- followed by a command");
  const owner = ownerName(argv[0]);
  let id: string | undefined;
  let ttlMs = TTL_MS;
  let graceMs = GRACE_MS;
  let apply = false;
  let role: BlueprintStageRole | undefined;
  let scopesPath: string | undefined;
  const paths: string[] = [];
  const flags = argv.slice(1, divider);
  for (let index = 0; index < flags.length; index++) {
    switch (flags[index]) {
      case "--id": {
        const value = flags[++index];
        if (!value || !ID.test(value)) throw new Error("Invalid lease ID");
        id = value;
        break;
      }
      case "--ttl-ms":
        ttlMs = durationArg(flags[++index], 1);
        break;
      case "--grace-ms":
        graceMs = durationArg(flags[++index], 0);
        break;
      case "--apply":
        apply = true;
        break;
      case "--role":
        role = roleArg(flags[++index]);
        break;
      case "--path":
        paths.push(nonEmptyArg(flags[++index], "--path"));
        break;
      case "--scopes":
        scopesPath = nonEmptyArg(flags[++index], "--scopes");
        break;
      default:
        throw new Error(`Unexpected start option ${flags[index]}`);
    }
  }
  return {
    id,
    owner,
    ttlMs,
    graceMs,
    apply,
    ...(role ? { role } : {}),
    ...(paths.length > 0 ? { paths } : {}),
    ...(scopesPath ? { scopesPath } : {}),
    command,
    args: argv.slice(divider + 2),
  };
}

function parseControl(value: unknown): Control {
  if (typeof value !== "object" || value === null || !("action" in value)) {
    throw new Error("Invalid lease request");
  }
  switch (value.action) {
    case "status":
    case "keep":
    case "unkeep":
    case "stop":
      return { action: value.action };
    case "claim":
      return {
        action: value.action,
        owner: ownerName("owner" in value ? value.owner : undefined),
        ttlMs: milliseconds("ttlMs" in value ? value.ttlMs : undefined, 1),
      };
    case "release":
      return { action: value.action, owner: ownerName("owner" in value ? value.owner : undefined) };
    default:
      throw new Error("Unknown lease action");
  }
}

async function readJson(message: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const data of message) {
    const chunk = Buffer.from(data);
    bytes += chunk.length;
    if (bytes > limit) throw new Error("Lease message exceeded its size limit");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function readControl(req: IncomingMessage): Promise<Control> {
  if (req.method !== "POST" || req.url !== "/") throw new Error("Invalid lease request path");
  return parseControl(await readJson(req, 1024));
}

function writeReply(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}

function removeOwnFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) console.error(errMessage(error));
  }
}

function disconnect(): void {
  if (process.connected) process.disconnect?.();
}

function socketMissing(endpoint: string): boolean {
  try {
    return !lstatSync(endpoint).isSocket();
  } catch (error) {
    return hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR");
  }
}

export type GroupObservation = "empty" | "descendants" | "unverified";
export type GroupExitReason = "empty" | "stopping" | "unverified_limit" | "socket_missing";

export interface WaitForGroupExitOptions {
  observe: () => Promise<GroupObservation>;
  isStopping: () => boolean;
  isSocketMissing: () => boolean;
  sleep: (ms: number) => Promise<void>;
  onGroup?: (group: "descendants" | "unverified") => void;
  maxUnverified?: number;
  unverifiedPollMs?: number;
  descendantPollMs?: number;
}

export async function waitForGroupExit(options: WaitForGroupExitOptions): Promise<GroupExitReason> {
  const maxUnverified = options.maxUnverified ?? MAX_UNVERIFIED_OBSERVATIONS;
  const unverifiedPollMs = options.unverifiedPollMs ?? UNVERIFIED_POLL_MS;
  const descendantPollMs = options.descendantPollMs ?? DESCENDANT_POLL_MS;
  let consecutiveUnverified = 0;

  for (;;) {
    if (options.isSocketMissing()) return "socket_missing";
    const observation = await options.observe();
    if (observation === "empty") return "empty";
    options.onGroup?.(observation);
    if (observation === "unverified") {
      consecutiveUnverified += 1;
      if (options.isSocketMissing()) return "socket_missing";
      if (options.isStopping()) return "stopping";
      if (consecutiveUnverified >= maxUnverified) return "unverified_limit";
      await options.sleep(unverifiedPollMs);
    } else {
      consecutiveUnverified = 0;
      await options.sleep(descendantPollMs);
    }
  }
}

async function observeOwnGroup(): Promise<GroupObservation> {
  const state = await observePosixGroup(process.pid, 1000);
  if (state === "alone") return "empty";
  if (state === "active") return "descendants";
  return "unverified";
}

async function supervise(directory: string, id: string, argv: string[]): Promise<void> {
  if (!process.send) throw new Error("Start process leases through the start command");
  // The detached supervisor is the living process group leader. No saved PID
  // or socket request can select a group for a signal.
  process.kill(-process.pid, 0);
  const endpoint = socketFile(directory, id);
  const logPath = logFile(directory, id);
  try {
    await withStateLock(
      id,
      async () => {
        if (launchReceipt(directory, id) !== undefined) throw new Error("Lease already started");
        if (artifact(intentFile(directory, id))) {
          throw new Error(`Lease ${id} launch is indeterminate. The command may have run.`);
        }
        if (!process.connected) return;
        await reclaimStartupFiles(endpoint, logPath);
        if (!process.connected) return;
        const logFd = openSync(logPath, "wx", 0o600);
        try {
          await runSupervisor(directory, id, argv, logFd);
        } finally {
          closeSync(logFd);
          removeOwnFile(logPath);
        }
      },
      directory,
      0,
    );
  } catch (error) {
    if (hasCode(error, "SQLITE_BUSY")) {
      throw new Error(`Lease ${id} is still starting. Retry with --id ${id}.`);
    }
    throw error;
  }
}

async function runSupervisor(
  directory: string,
  id: string,
  argv: string[],
  logFd: number,
): Promise<void> {
  const endpoint = socketFile(directory, id);
  const logPath = logFile(directory, id);
  const { owner, ttlMs, graceMs, apply, command, args } = startOptions(argv);
  const cwd = process.cwd();
  const intent = intentFile(directory, id);
  const claims = new Map<string, number>();
  let kept = false;
  let state: Lifecycle = { kind: "held" };
  let launch: Launch = { kind: "starting", id };
  let group: Group = "command";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pollWake: (() => void) | undefined;

  function wakePoll(): void {
    const wake = pollWake;
    pollWake = undefined;
    wake?.();
  }

  function sleepPoll(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        pollWake = undefined;
        resolve();
      }, ms);
      pollWake = () => {
        clearTimeout(timeout);
        resolve();
      };
    });
  }

  function snapshot(): Status {
    const now = performance.now();
    const wall = Date.now();
    return {
      id,
      cwd,
      claims: [...claims].map(([owner, until]) => ({
        owner,
        expiresAt: wall + Math.ceil(until - now),
      })),
      kept,
      eligible: state.kind === "eligible",
      stopping: state.kind === "stopping",
      group,
      apply,
      logPath,
    };
  }

  function stop(): void {
    state = { kind: "stopping" };
    process.kill(-process.pid, "SIGTERM");
    wakePoll();
  }

  function abandon(): void {
    if (launch.kind === "committed" || launch.kind === "abandoned") return;
    launch = transitionLaunch(launch, { kind: "abandoned" });
    stop();
    disconnect();
  }

  function commandExited(): void {
    if (launch.kind === "committed" || launch.kind === "abandoned") return;
    launch = transitionLaunch(launch, { kind: "abandoned" });
    stop();
    if (process.connected) {
      process.send?.({ kind: "error", error: "Command exited during lease startup" }, disconnect);
    }
  }

  function reconcile(): void {
    clearTimeout(timer);
    if (state.kind === "stopping") return;
    const now = performance.now();
    let next = Number.POSITIVE_INFINITY;
    for (const [owner, until] of claims) {
      if (until <= now) claims.delete(owner);
      else next = Math.min(next, until);
    }
    if (kept || claims.size > 0) {
      state = { kind: "held" };
    } else {
      if (state.kind === "held") state = { kind: "grace", until: now + graceMs };
      if (state.kind === "grace") {
        next = state.until;
        if (now >= state.until) state = { kind: "eligible" };
      }
      if (state.kind === "eligible" && apply) {
        stop();
        return;
      }
    }
    if (next > now && Number.isFinite(next)) timer = setTimeout(reconcile, Math.ceil(next - now));
  }

  function handle(control: Control): Status {
    if (
      launch.kind !== "committed" &&
      (launch.kind !== "abandoned" || control.action !== "status")
    ) {
      throw new Error("Lease startup is in progress");
    }
    if (state.kind === "stopping") {
      if (control.action === "status" || control.action === "stop") return snapshot();
      throw new Error("The lease is stopping");
    }
    switch (control.action) {
      case "claim":
        claims.set(control.owner, performance.now() + control.ttlMs);
        break;
      case "release":
        claims.delete(control.owner);
        break;
      case "keep":
        kept = true;
        break;
      case "unkeep":
        kept = false;
        break;
      case "stop":
        reconcile();
        if (state.kind !== "eligible")
          throw new Error("Lease is held or still in its grace period");
        stop();
        return snapshot();
    }
    reconcile();
    return snapshot();
  }

  const server = createServer({ requestTimeout: 3000, headersTimeout: 3000 }, (req, res) => {
    readControl(req)
      .then((control) => writeReply(res, 200, handle(control)))
      .catch((error: unknown) => writeReply(res, 400, { error: errMessage(error) }));
  });
  server.setTimeout(3000, (socket) => socket.destroy());
  process.on("SIGTERM", () => {});
  const startupTimer = setTimeout(abandon, 5000);
  process.once("disconnect", abandon);
  process.on("message", (message: unknown) => {
    if (message !== "commit" || launch.kind !== "prepared") return;
    try {
      recordLaunch(directory, launch.status);
    } catch (error) {
      launch = transitionLaunch(launch, { kind: "abandoned" });
      stop();
      if (process.connected) {
        process.send?.({ kind: "error", error: errMessage(error) }, disconnect);
      }
      return;
    }
    removeOwnFile(intent);
    launch = transitionLaunch(launch, { kind: "committed" });
    clearTimeout(startupTimer);
    if (process.connected) process.send?.({ kind: "committed" }, disconnect);
    reconcile();
  });
  try {
    const previousUmask = process.umask(0o077);
    try {
      server.listen(endpoint);
      await once(server, "listening");
      chmodSync(endpoint, 0o600);
    } finally {
      process.umask(previousUmask);
    }
    if (!process.connected || launch.kind !== "starting") return;
    claims.set(owner, performance.now() + ttlMs);
    let remaining = LOG_LIMIT;
    function log(data: Buffer): void {
      if (remaining <= 0) return;
      const chunk = data.subarray(0, remaining);
      remaining -= chunk.byteLength;
      writeFileSync(logFd, chunk);
      if (remaining === 0) writeFileSync(logFd, "\nProcess lease log reached its 1 MiB limit.\n");
    }
    writeFileSync(intent, "", { flag: "wx", mode: 0o600 });
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", log);
    child.stderr.on("data", log);
    const closed = once(child, "close");
    child.once("spawn", () => {
      const status = snapshot();
      launch = transitionLaunch(launch, { kind: "prepared", status });
      if (launch.kind !== "prepared") return;
      if (!process.connected) abandon();
      else {
        process.send?.({ kind: "prepared", status }, (error) => {
          if (error) abandon();
        });
      }
    });
    try {
      await closed;
    } catch (error) {
      if (child.pid === undefined) removeOwnFile(intent);
      throw error;
    }
    commandExited();
    group = "unverified";
    const isStopping = (): boolean => state.kind === "stopping";
    // The child may be a shell whose background descendants redirected the
    // inherited pipes. Keep their claims and control socket until they exit,
    // while capping consecutive unverified polls when /bin/ps is unavailable.
    const exitReason = await waitForGroupExit({
      observe: observeOwnGroup,
      isStopping,
      isSocketMissing: () => socketMissing(endpoint),
      sleep: sleepPoll,
      onGroup: (observed) => {
        group = observed;
      },
    });
    // Terminate any remaining descendants before relinquishing supervision on
    // fallback exits; the supervisor ignores SIGTERM so cleanup still completes.
    if (exitReason !== "empty" && !isStopping()) {
      stop();
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(startupTimer);
    wakePoll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function recordLaunch(directory: string, status: Status): void {
  const receipt = join(directory, `${status.id}.started.json`);
  const tmp = `${receipt}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(status), { flag: "wx", mode: 0o600 });
    linkSync(tmp, receipt);
  } finally {
    removeOwnFile(tmp);
  }
}

interface LeaseScopeBinding {
  readonly claim: ScopeClaim;
  readonly storePath: string;
  readonly releasing?: boolean;
}

function scopeBindingsFile(directory: string, id: string): string {
  if (!ID.test(id)) throw new Error("Invalid lease ID");
  return join(directory, `${id}.scopes.json`);
}

function readScopeBindings(directory: string, id: string): Record<string, LeaseScopeBinding> {
  const dict = Object.create(null) as Record<string, LeaseScopeBinding>;
  try {
    const parsed = JSON.parse(readFileSync(scopeBindingsFile(directory, id), "utf8"));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, LeaseScopeBinding>)) {
        dict[key] = value;
      }
    }
    return dict;
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    return dict;
  }
}

function writeScopeBindings(
  directory: string,
  id: string,
  bindings: Record<string, LeaseScopeBinding>,
): void {
  const filePath = scopeBindingsFile(directory, id);
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(bindings), { flag: "wx", mode: 0o600 });
    renameSync(tmp, filePath);
  } finally {
    removeOwnFile(tmp);
  }
}

function launchReceipt(directory: string, id: string): string | undefined {
  try {
    return readFileSync(join(directory, `${id}.started.json`), "utf8");
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

async function start(directory: string, argv: string[]): Promise<unknown> {
  const options = startOptions(argv);
  const id = options.id ?? randomUUID();
  try {
    pruneStaleLeaseArtifacts(directory, { excludeId: id });
  } catch {
    // Opportunistic stale cleanup must never block starting a lease.
  }
  const wantsScope =
    options.role !== undefined ||
    (options.paths !== undefined && options.paths.length > 0) ||
    options.scopesPath !== undefined;

  const launch = async (): Promise<unknown> => {
    const prior = launchReceipt(directory, id);
    if (prior !== undefined) {
      const parsed = JSON.parse(prior);
      const savedBinding = readScopeBindings(directory, id)[options.owner];
      return savedBinding ? { ...parsed, scopeClaim: savedBinding.claim } : parsed;
    }

    let acquiredBinding: LeaseScopeBinding | undefined;
    if (wantsScope) {
      const resolvedScopesPath = options.scopesPath
        ? resolve(process.cwd(), options.scopesPath)
        : undefined;
      const scopeResult = await claimWriterScope({
        repoRoot: process.cwd(),
        storePath: resolvedScopesPath,
        owner: options.owner,
        role: options.role,
        paths: options.paths,
        ttlMs: options.ttlMs,
      });
      if (!scopeResult.ok) {
        throw new Error(`${scopeResult.code}: ${scopeResult.message}`);
      }
      acquiredBinding = { claim: scopeResult.claim, storePath: scopeResult.storePath };
    }

    const logPath = logFile(directory, id);
    const diagnostic = `Process lease ID: ${id}\n`;
    if (!options.id) writeSync(2, diagnostic);
    try {
      if (acquiredBinding) {
        const current = readScopeBindings(directory, id);
        current[options.owner] = acquiredBinding;
        writeScopeBindings(directory, id, current);
      }
      const worker = spawn(
        process.execPath,
        ["--no-env-file", fileURLToPath(import.meta.url), "_supervise", id, ...argv],
        {
          detached: true,
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        },
      );
      worker.unref();
      const status = await new Promise<Status>((resolve, reject) => {
        let launchState: Launch = { kind: "starting", id };
        function fail(error: unknown): void {
          clearTimeout(timer);
          launchState = transitionLaunch(launchState, { kind: "abandoned" });
          if (worker.connected) worker.disconnect();
          reject(error);
        }
        const timer = setTimeout(() => {
          fail(new Error(`Supervisor did not start. See ${logPath}`));
        }, 5000);
        worker.on("message", (value: StartupReply) => {
          if (value.kind === "prepared") {
            launchState = transitionLaunch(launchState, {
              kind: "prepared",
              status: value.status,
            });
            if (launchState.kind !== "prepared") return;
            if (options.id) {
              try {
                writeSync(2, diagnostic);
              } catch {
                // The caller already has the recovery ID.
              }
            }
            try {
              worker.send("commit", (error) => {
                if (error) fail(error);
              });
            } catch (error) {
              fail(error);
            }
            return;
          }
          clearTimeout(timer);
          if (value.kind === "committed") {
            launchState = transitionLaunch(launchState, value);
            if (launchState.kind === "committed") {
              resolve(launchState.status);
              return;
            }
          }
          fail(new Error(value.kind === "error" ? value.error : "Unexpected startup response"));
        });
        worker.once("error", fail);
        worker.once("disconnect", () => {
          if (launchState.kind !== "committed") {
            fail(new Error(`Supervisor exited before reporting readiness. See ${logPath}`));
          }
        });
      });
      return acquiredBinding ? { ...status, scopeClaim: acquiredBinding.claim } : status;
    } catch (error) {
      const committed = launchReceipt(directory, id);
      if (committed !== undefined) {
        const parsed = JSON.parse(committed);
        const savedBinding = readScopeBindings(directory, id)[options.owner] ?? acquiredBinding;
        return savedBinding ? { ...parsed, scopeClaim: savedBinding.claim } : parsed;
      }
      if (acquiredBinding) {
        try {
          const current = readScopeBindings(directory, id);
          if (current[options.owner]?.claim.claimToken === acquiredBinding.claim.claimToken) {
            delete current[options.owner];
            writeScopeBindings(directory, id, current);
          }
        } catch (cleanupError) {
          console.error(`Failed to clean up scope binding for ${id}: ${errMessage(cleanupError)}`);
        } finally {
          await releaseWriterScope({
            repoRoot: process.cwd(),
            storePath: acquiredBinding.storePath,
            owner: options.owner,
            claimToken: acquiredBinding.claim.claimToken,
          }).catch((cleanupError) => {
            console.error(`Failed to release scope claim for ${id}: ${errMessage(cleanupError)}`);
          });
        }
      }
      throw error;
    }
  };

  // Serialize scoped startup by lease ID from receipt check through launch and rollback.
  if (wantsScope || options.id) {
    return withStateLock(`${id}.scopes`, launch, directory);
  }
  return launch();
}

function send(directory: string, id: string | undefined, control: Control): Promise<unknown> {
  const socketPath = socketFile(directory, id);
  const stat = lstatSync(socketPath);
  if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) {
    throw new Error("Invalid lease control socket");
  }
  const body = JSON.stringify(control);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method: "POST",
        path: "/",
        headers: { "Content-Length": Buffer.byteLength(body) },
        agent: false,
        signal: AbortSignal.timeout(3000),
      },
      async (res) => {
        try {
          const value = await readJson(res, 1_000_000);
          if (res.statusCode !== 200) {
            throw new Error(
              typeof value === "object" && value !== null && "error" in value
                ? String(value.error)
                : `Lease request failed (${res.statusCode})`,
            );
          }
          resolve(value);
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

export interface PruneStaleLeaseOptions {
  nowMs?: number;
  ttlMs?: number;
  entries?: readonly string[];
  excludeId?: string;
}

export interface PruneStaleLeaseResult {
  prunedIds: string[];
  prunedFiles: number;
}

/** Remove dead lease receipts, scope caches, and SQLite lock files once their
 *  socket is gone and every file for that lease is older than `ttlMs`. Active
 *  sockets and any file belonging to a lease with an existing socket are never
 *  touched. */
export function pruneStaleLeaseArtifacts(
  directory: string,
  options: PruneStaleLeaseOptions = {},
): PruneStaleLeaseResult {
  const uid = process.getuid?.();
  if (uid === undefined) return { prunedIds: [], prunedFiles: 0 };
  const nowMs = options.nowMs ?? Date.now();
  const ttlMs = options.ttlMs ?? STALE_LEASE_TTL_MS;
  const entries = options.entries ?? readdirSync(directory);

  const activeIds = new Set<string>();
  const artifactsById = new Map<string, string[]>();
  for (const name of entries) {
    if (name.length <= 37 || name[36] !== ".") continue;
    const id = name.slice(0, 36);
    if (!ID.test(id)) continue;
    const suffix = name.slice(37);
    if (suffix === "sock") {
      activeIds.add(id);
      continue;
    }
    if (!LEASE_ARTIFACT_SUFFIX.test(suffix)) continue;
    const list = artifactsById.get(id);
    if (list) list.push(name);
    else artifactsById.set(id, [name]);
  }

  const prunedIds: string[] = [];
  let prunedFiles = 0;
  for (const [id, files] of artifactsById) {
    if (id === options.excludeId || activeIds.has(id)) continue;
    let allStale = true;
    for (const file of files) {
      let stat: ReturnType<typeof lstatSync>;
      try {
        stat = lstatSync(join(directory, file));
      } catch (error) {
        if (hasCode(error, "ENOENT")) continue;
        allStale = false;
        break;
      }
      if (!stat.isFile() || stat.uid !== uid || nowMs - stat.mtimeMs < ttlMs) {
        allStale = false;
        break;
      }
    }
    if (!allStale) continue;
    // Re-check right before unlinking so a concurrent start --id never races.
    if (artifact(socketFile(directory, id))) continue;
    let unlinkedForId = 0;
    for (const file of files) {
      try {
        unlinkSync(join(directory, file));
        unlinkedForId += 1;
      } catch (error) {
        if (!hasCode(error, "ENOENT")) break;
      }
    }
    if (unlinkedForId > 0) {
      prunedIds.push(id);
      prunedFiles += unlinkedForId;
    }
  }
  return { prunedIds, prunedFiles };
}

async function list(directory: string): Promise<unknown[]> {
  const entries = readdirSync(directory);
  try {
    pruneStaleLeaseArtifacts(directory, { entries });
  } catch {
    // Cleanup is opportunistic and must never fail listing active leases.
  }
  const ids = entries
    .filter((name) => name.endsWith(".sock") && ID.test(name.slice(0, -5)))
    .map((name) => name.slice(0, -5));
  return Promise.all(
    ids.map(async (id) => {
      try {
        return await send(directory, id, { action: "status" });
      } catch {
        return { id, unavailable: true };
      }
    }),
  );
}

function parseClaimOptions(args: string[]): {
  id: string;
  owner: string;
  ttlMs: number;
  role?: BlueprintStageRole;
  paths?: string[];
  scopesPath?: string;
  scopeToken?: string;
} {
  const [id, rawOwner, ...rest] = args;
  if (!id || !rawOwner) {
    throw new Error("claim requires a lease ID and owner, with optional --ttl-ms");
  }
  const owner = ownerName(rawOwner);
  let ttlMs = TTL_MS;
  let role: BlueprintStageRole | undefined;
  let scopesPath: string | undefined;
  let scopeToken: string | undefined;
  const paths: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    switch (rest[i]) {
      case "--ttl-ms":
        ttlMs = durationArg(rest[++i], 1);
        break;
      case "--role":
        role = roleArg(rest[++i]);
        break;
      case "--path":
        paths.push(nonEmptyArg(rest[++i], "--path"));
        break;
      case "--scopes":
        scopesPath = nonEmptyArg(rest[++i], "--scopes");
        break;
      case "--scope-token":
        scopeToken = nonEmptyArg(rest[++i], "--scope-token");
        break;
      default:
        throw new Error(`Unexpected claim option ${rest[i]}`);
    }
  }
  return {
    id,
    owner,
    ttlMs,
    ...(role ? { role } : {}),
    ...(paths.length > 0 ? { paths } : {}),
    ...(scopesPath ? { scopesPath } : {}),
    ...(scopeToken ? { scopeToken } : {}),
  };
}

function parseReleaseOptions(args: string[]): {
  id: string;
  owner: string;
  scopesPath?: string;
  scopeToken?: string;
} {
  const [id, rawOwner, ...rest] = args;
  if (!id || !rawOwner) {
    throw new Error("release requires a lease ID and owner");
  }
  const owner = ownerName(rawOwner);
  let scopesPath: string | undefined;
  let scopeToken: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    switch (rest[i]) {
      case "--scopes":
        scopesPath = nonEmptyArg(rest[++i], "--scopes");
        break;
      case "--scope-token":
        scopeToken = nonEmptyArg(rest[++i], "--scope-token");
        break;
      default:
        throw new Error(`Unexpected release option ${rest[i]}`);
    }
  }
  return {
    id,
    owner,
    ...(scopesPath ? { scopesPath } : {}),
    ...(scopeToken ? { scopeToken } : {}),
  };
}

async function main([action, ...args]: string[]): Promise<void> {
  if (!action || action === "--help" || action === "-h") {
    console.log(USAGE);
    return;
  }
  const directory = registry();
  const [id] = args;
  let result: unknown;
  switch (action) {
    case "start":
      result = await start(directory, args);
      break;
    case "_supervise":
      if (!id) throw new Error("Missing supervisor lease ID");
      await supervise(directory, id, args.slice(1));
      return;
    case "list":
      if (args.length !== 0) throw new Error("list takes no arguments");
      result = await list(directory);
      break;
    case "status":
    case "keep":
    case "unkeep":
    case "stop":
      if (args.length !== 1) throw new Error(`${action} requires a lease ID`);
      result = await send(directory, id, { action });
      break;
    case "claim": {
      const claimOpts = parseClaimOptions(args);
      const wantsScope =
        claimOpts.role !== undefined ||
        (claimOpts.paths !== undefined && claimOpts.paths.length > 0) ||
        claimOpts.scopesPath !== undefined ||
        claimOpts.scopeToken !== undefined;
      result = await withStateLock(
        `${claimOpts.id}.scopes`,
        async () => {
          const bindings = readScopeBindings(directory, claimOpts.id);
          let existingBinding = bindings[claimOpts.owner];
          if (!wantsScope && !existingBinding) {
            return send(directory, claimOpts.id, {
              action,
              owner: claimOpts.owner,
              ttlMs: claimOpts.ttlMs,
            });
          }
          let replacedStaleBinding: LeaseScopeBinding | undefined;
          if (existingBinding && !claimOpts.scopeToken) {
            // Require a fresh scope declaration when recovering an expired/replaced binding so a
            // previously scoped lease never silently downgrades to an unscoped renewal.
            const checkExisting = await verifyScopeOwnership({
              repoRoot: existingBinding.claim.worktreePath,
              storePath: existingBinding.storePath,
              owner: claimOpts.owner,
              claimToken: existingBinding.claim.claimToken,
              requireActive: true,
            });
            const bindingGone =
              !checkExisting.ok &&
              (checkExisting.code === "CLAIM_EXPIRED" ||
                checkExisting.code === "CLAIM_NOT_FOUND" ||
                checkExisting.code === "OWNERSHIP_CHANGED");
            if (bindingGone && wantsScope) {
              replacedStaleBinding = existingBinding;
              existingBinding = undefined;
            } else {
              throw new Error(
                bindingGone
                  ? `SCOPE_TOKEN_REQUIRED: owner "${claimOpts.owner}" previously held a scope binding on process lease ${claimOpts.id} (${checkExisting.code}); declare a new --role/--path scope to recover it`
                  : `SCOPE_TOKEN_REQUIRED: owner "${claimOpts.owner}" already holds a scope binding on process lease ${claimOpts.id}; pass --scope-token to renew it`,
              );
            }
          }
          let scopeBinding: LeaseScopeBinding | undefined;
          let priorScopeBinding: LeaseScopeBinding | undefined;
          let newlyClaimed = false;
          if (claimOpts.scopeToken) {
            if (!existingBinding || existingBinding.claim.claimToken !== claimOpts.scopeToken) {
              throw new Error(
                `SCOPE_LEASE_MISMATCH: scope token is not bound to process lease ${claimOpts.id} for "${claimOpts.owner}"`,
              );
            }
            const liveStatus = (await send(directory, claimOpts.id, {
              action: "status",
            })) as Status;
            if (liveStatus.stopping) throw new Error("The lease is stopping");
            const renewed = await renewWriterScope({
              repoRoot: existingBinding.claim.worktreePath,
              storePath: existingBinding.storePath,
              owner: claimOpts.owner,
              claimToken: claimOpts.scopeToken,
              ttlMs: claimOpts.ttlMs,
            });
            if (!renewed.ok) throw new Error(`${renewed.code}: ${renewed.message}`);
            // Capture the pre-renewal timestamps from the scope store (not the possibly stale
            // process-lease cache) so rollback never undoes an earlier standalone scope renewal.
            priorScopeBinding = {
              claim: renewed.previousClaim ?? existingBinding.claim,
              storePath: renewed.storePath,
            };
            scopeBinding = { claim: renewed.claim, storePath: renewed.storePath };
            try {
              bindings[claimOpts.owner] = scopeBinding;
              writeScopeBindings(directory, claimOpts.id, bindings);
            } catch (error) {
              const rollback = await restoreWriterScopeExpiry({
                repoRoot: scopeBinding.claim.worktreePath,
                storePath: scopeBinding.storePath,
                owner: claimOpts.owner,
                claimToken: scopeBinding.claim.claimToken,
                fencingToken: scopeBinding.claim.fencingToken,
                expiresAt: priorScopeBinding.claim.expiresAt,
                updatedAt: priorScopeBinding.claim.updatedAt,
                expectedUpdatedAt: scopeBinding.claim.updatedAt,
                expectedExpiresAt: scopeBinding.claim.expiresAt,
              }).catch((rollbackError) => ({
                ok: false as const,
                code: "STORE_UNAVAILABLE" as const,
                message: errMessage(rollbackError),
              }));
              if (!rollback.ok) {
                console.error(
                  `Skipped scope renewal rollback for ${claimOpts.id}: ${rollback.code}: ${rollback.message}`,
                );
              }
              throw error;
            }
          } else if (wantsScope) {
            const liveStatus = (await send(directory, claimOpts.id, {
              action: "status",
            })) as Status;
            if (liveStatus.stopping) throw new Error("The lease is stopping");
            const launchCwd = liveStatus.cwd;
            const resolvedScopesPath = claimOpts.scopesPath
              ? resolve(process.cwd(), claimOpts.scopesPath)
              : undefined;
            const claimed = await claimWriterScope({
              repoRoot: launchCwd,
              worktreeDir: launchCwd,
              storePath: resolvedScopesPath,
              owner: claimOpts.owner,
              role: claimOpts.role,
              paths: claimOpts.paths,
              ttlMs: claimOpts.ttlMs,
            });
            if (!claimed.ok) throw new Error(`${claimed.code}: ${claimed.message}`);
            scopeBinding = { claim: claimed.claim, storePath: claimed.storePath };
            newlyClaimed = true;
            // Persist the binding BEFORE extending the supervisor lease so a binding write failure
            // rolls back cleanly without extending the process lease.
            try {
              bindings[claimOpts.owner] = scopeBinding;
              writeScopeBindings(directory, claimOpts.id, bindings);
            } catch (error) {
              await releaseWriterScope({
                repoRoot: scopeBinding.claim.worktreePath,
                storePath: scopeBinding.storePath,
                owner: claimOpts.owner,
                claimToken: scopeBinding.claim.claimToken,
              }).catch(() => {});
              throw error;
            }
          }
          try {
            const status = await send(directory, claimOpts.id, {
              action,
              owner: claimOpts.owner,
              ttlMs: claimOpts.ttlMs,
            });
            return scopeBinding && typeof status === "object" && status !== null
              ? { ...status, scopeClaim: scopeBinding.claim }
              : status;
          } catch (error) {
            if (newlyClaimed && scopeBinding) {
              try {
                if (bindings[claimOpts.owner]?.claim.claimToken === scopeBinding.claim.claimToken) {
                  if (replacedStaleBinding) {
                    bindings[claimOpts.owner] = replacedStaleBinding;
                  } else {
                    delete bindings[claimOpts.owner];
                  }
                  writeScopeBindings(directory, claimOpts.id, bindings);
                }
              } catch (cleanupError) {
                console.error(
                  `Failed to clean up scope binding for ${claimOpts.id}: ${errMessage(cleanupError)}`,
                );
              } finally {
                await releaseWriterScope({
                  repoRoot: scopeBinding.claim.worktreePath,
                  storePath: scopeBinding.storePath,
                  owner: claimOpts.owner,
                  claimToken: scopeBinding.claim.claimToken,
                }).catch((cleanupError) => {
                  console.error(
                    `Failed to release scope claim for ${claimOpts.id}: ${errMessage(cleanupError)}`,
                  );
                });
              }
            } else if (priorScopeBinding && scopeBinding) {
              const rollback = await restoreWriterScopeExpiry({
                repoRoot: scopeBinding.claim.worktreePath,
                storePath: scopeBinding.storePath,
                owner: claimOpts.owner,
                claimToken: scopeBinding.claim.claimToken,
                fencingToken: scopeBinding.claim.fencingToken,
                expiresAt: priorScopeBinding.claim.expiresAt,
                updatedAt: priorScopeBinding.claim.updatedAt,
                expectedUpdatedAt: scopeBinding.claim.updatedAt,
                expectedExpiresAt: scopeBinding.claim.expiresAt,
              }).catch((cleanupError) => ({
                ok: false as const,
                code: "STORE_UNAVAILABLE" as const,
                message: errMessage(cleanupError),
              }));
              if (rollback.ok) {
                try {
                  if (
                    bindings[claimOpts.owner]?.claim.claimToken === scopeBinding.claim.claimToken
                  ) {
                    bindings[claimOpts.owner] = priorScopeBinding;
                    writeScopeBindings(directory, claimOpts.id, bindings);
                  }
                } catch (cleanupError) {
                  console.error(
                    `Failed to restore scope binding for ${claimOpts.id}: ${errMessage(cleanupError)}`,
                  );
                }
              } else {
                console.error(
                  `Skipped scope renewal rollback for ${claimOpts.id}: ${rollback.code}: ${rollback.message}`,
                );
              }
            }
            throw error;
          }
        },
        directory,
      );
      break;
    }
    case "release": {
      const releaseOpts = parseReleaseOptions(args);
      result = await withStateLock(
        `${releaseOpts.id}.scopes`,
        async () => {
          const bindings = readScopeBindings(directory, releaseOpts.id);
          const existingBinding = bindings[releaseOpts.owner];
          if (releaseOpts.scopeToken === undefined && !existingBinding) {
            return send(directory, releaseOpts.id, {
              action,
              owner: releaseOpts.owner,
            });
          }
          if (existingBinding && releaseOpts.scopeToken === undefined) {
            throw new Error(
              `SCOPE_TOKEN_REQUIRED: owner "${releaseOpts.owner}" holds a scope binding on process lease ${releaseOpts.id}; pass --scope-token to release it`,
            );
          }
          const resolvedStorePath = existingBinding?.storePath ?? releaseOpts.scopesPath;
          const scopeRepoRoot = existingBinding?.claim.worktreePath ?? process.cwd();
          const resumingRelease = existingBinding?.releasing === true;
          if (releaseOpts.scopeToken !== undefined) {
            if (!existingBinding || existingBinding.claim.claimToken !== releaseOpts.scopeToken) {
              throw new Error(
                `SCOPE_LEASE_MISMATCH: scope token is not bound to process lease ${releaseOpts.id} for "${releaseOpts.owner}"`,
              );
            }
            const released = await releaseWriterScopeWithAction(
              {
                repoRoot: scopeRepoRoot,
                storePath: resolvedStorePath,
                owner: releaseOpts.owner,
                claimToken: releaseOpts.scopeToken,
                allowMissing: resumingRelease,
              },
              async () => {
                if (!resumingRelease) {
                  bindings[releaseOpts.owner] = { ...existingBinding, releasing: true };
                  writeScopeBindings(directory, releaseOpts.id, bindings);
                }
                try {
                  return await send(directory, releaseOpts.id, {
                    action,
                    owner: releaseOpts.owner,
                  });
                } catch (error) {
                  if (!resumingRelease) {
                    try {
                      if (
                        bindings[releaseOpts.owner]?.claim.claimToken === releaseOpts.scopeToken
                      ) {
                        bindings[releaseOpts.owner] = existingBinding;
                        writeScopeBindings(directory, releaseOpts.id, bindings);
                      }
                    } catch (cleanupError) {
                      console.error(
                        `Failed to revert release marker for ${releaseOpts.id}: ${errMessage(cleanupError)}`,
                      );
                    }
                  }
                  throw error;
                }
              },
            );
            if (!released.ok) throw new Error(`${released.code}: ${released.message}`);
            if (bindings[releaseOpts.owner]?.claim.claimToken === releaseOpts.scopeToken) {
              delete bindings[releaseOpts.owner];
              writeScopeBindings(directory, releaseOpts.id, bindings);
            }
            const releasedScope = released.released ?? existingBinding.claim;
            const status = released.value;
            return typeof status === "object" && status !== null
              ? { ...status, releasedScope }
              : status;
          }
          return send(directory, releaseOpts.id, {
            action,
            owner: releaseOpts.owner,
          });
        },
        directory,
      );
      break;
    }
    default:
      throw new Error(`Unknown process-lease command ${action}`);
  }
  console.log(JSON.stringify(result));
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    const message = errMessage(error);
    if (process.connected) process.send?.({ kind: "error", error: message }, disconnect);
    console.error(message);
    process.exitCode = 1;
  }
}
