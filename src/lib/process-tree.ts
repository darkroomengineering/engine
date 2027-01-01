// Bounding a spawned CLI by its timeout: kill the process tree, then stop reading
// its pipes. Shared by the two model bridges (src/lib/codex.ts, src/lib/claude-bridge.ts).

import { dlopen, FFIType, type Pointer, ptr } from "bun:ffi";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const STRIPPED_SUBPROCESS_ENV_KEYS = new Set(["DARKROOM_PG_CONN_STRING"]);

export function stripSensitiveEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const sanitized: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(base)) {
    if (STRIPPED_SUBPROCESS_ENV_KEYS.has(key.toUpperCase())) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

/** The environment for a measurement `claude` run (samples, judges, evals).
 *  Programa's `claude` wrapper injects its hooks, MCP server and system prompt into
 *  nested runs; with this var set it execs the real binary unchanged. */
export function measurementEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return { ...stripSensitiveEnv(base), PROGRAMA_CLAUDE_HOOKS_DISABLED: "1" };
}

export function independentReviewEnv(
  base: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  return { ...measurementEnv(base), CC_SETTINGS_INDEPENDENT_REVIEW: "1" };
}

// After the timeout kill, how long a caller waits for the process to exit and its
// pipes to drain. A process the CLI started can outlive the kill and hold the pipes
// open, so the reads are cancelled when this runs out.
export const KILL_DRAIN_GRACE_MS = 500;
const TREE_KILL_TIMEOUT_MS = 1500;
// A cold PowerShell start plus a CIM query takes seconds on a busy Windows host.
const WINDOWS_SNAPSHOT_TIMEOUT_MS = 10_000;

/** True when `pending` settles within `ms`, false when the time runs out first.
 *  The timer is cleared either way, so it never holds the caller's event loop. */
export async function settlesWithin(pending: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = () => true;
  try {
    return await Promise.race([
      pending.then(settled, settled),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Reads a pipe as it arrives, so the text read so far survives cancelling the read. */
export function collectText(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
  })();
  return {
    done,
    text: () => text,
    cancel: () => {
      reader.cancel().catch(() => {});
    },
  };
}

interface ProcessIdentity {
  pid: number;
  created?: bigint;
}

export type CheckGroupState = "alone" | "active" | "gone" | "unknown";

// A shell may exit before its children, and a container's init may never reap
// them. Only a live member of the original process group can still act.
export function posixCheckState(
  snapshot: string,
  snapshotPid: number,
  checkPid: number,
  ownerPid?: number,
): CheckGroupState {
  let leader = false;
  let observed = false;
  for (const line of snapshot.trim().split("\n")) {
    const row = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)$/);
    if (!row) return "unknown";
    const pid = Number(row[1]);
    const group = Number(row[2]);
    if (pid === snapshotPid) {
      observed = true;
      continue;
    }
    if (row[3]?.startsWith("Z")) continue;
    if (pid === checkPid && group === checkPid) leader = true;
    else if (pid === ownerPid || pid === checkPid || group === checkPid) return "active";
  }
  if (!observed) return "unknown";
  return leader ? "alone" : "gone";
}

export function posixScopedCheckState(
  snapshot: string,
  sentinelPid: number,
  checkPid: number,
  ownerPid?: number,
  snapshotPid?: number,
): CheckGroupState {
  let leader = false;
  let observed = false;
  for (const line of snapshot.trim().split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const row = trimmed.match(/^(\d+)\s+(\d+)\s+(\S+)$/);
    if (!row) return "unknown";
    const pid = Number(row[1]);
    const group = Number(row[2]);
    if (pid === snapshotPid) continue;
    if (pid === sentinelPid) observed = true;
    if (row[3]?.startsWith("Z")) continue;
    if (pid === checkPid && group === checkPid) leader = true;
    else if (pid === ownerPid || pid === checkPid || group === checkPid) return "active";
  }
  if (!observed) return "unknown";
  return leader ? "alone" : "gone";
}

const CHECK_SNAPSHOT = ["/bin/ps", "-A", "-o", "pid=,pgid=,stat="];
const PROC_PIDT_SHORTBSDINFO = 13;
const SHORTBSDINFO_BYTES = 64;
const DARWIN_SZOMB = 5;
const INITIAL_PGRP_CAPACITY = 256;
const MAX_PGRP_CAPACITY = 65_536;

interface DarwinLibProc {
  proc_listpgrppids: (pgid: number, buffer: Pointer, bufferSize: number) => number;
  proc_pidinfo: (
    pid: number,
    flavor: number,
    arg: bigint,
    buffer: Pointer,
    bufferSize: number,
  ) => number;
  getpgrp: () => number;
  pgrpBuf: Int32Array;
  pgrpPtr: Pointer;
  shortInfoBuf: Uint32Array;
  shortInfoPtr: Pointer;
}

type DarwinLibProcState =
  { kind: "unloaded" } | { kind: "unavailable" } | { kind: "ready"; lib: DarwinLibProc };

let darwinLibProcState: DarwinLibProcState = { kind: "unloaded" };
let nativeInspectionDisabledForTests = false;

/** Test seam to exercise the /bin/ps fallback path on macOS and Linux. */
export function setPosixNativeInspectionDisabledForTests(disabled: boolean): void {
  nativeInspectionDisabledForTests = disabled;
}

function isValidPosixPid(pid: number): boolean {
  return Number.isSafeInteger(pid) && pid > 1;
}

function isProcessOrGroupPresent(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    return code !== "ESRCH";
  }
}

function loadDarwinLibProc(): DarwinLibProc | null {
  if (nativeInspectionDisabledForTests || process.platform !== "darwin") return null;
  if (darwinLibProcState.kind === "ready") return darwinLibProcState.lib;
  if (darwinLibProcState.kind === "unavailable") return null;
  try {
    const handle = dlopen("/usr/lib/libSystem.B.dylib", {
      proc_listpgrppids: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      proc_pidinfo: {
        args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
        returns: FFIType.i32,
      },
      getpgrp: { args: [], returns: FFIType.i32 },
    });
    const pgrpBuf = new Int32Array(INITIAL_PGRP_CAPACITY);
    const shortInfoBuf = new Uint32Array(SHORTBSDINFO_BYTES / 4);
    const lib: DarwinLibProc = {
      proc_listpgrppids: handle.symbols.proc_listpgrppids,
      proc_pidinfo: handle.symbols.proc_pidinfo,
      getpgrp: handle.symbols.getpgrp,
      pgrpBuf,
      pgrpPtr: ptr(pgrpBuf),
      shortInfoBuf,
      shortInfoPtr: ptr(shortInfoBuf),
    };
    darwinLibProcState = { kind: "ready", lib };
    return lib;
  } catch {
    darwinLibProcState = { kind: "unavailable" };
    return null;
  }
}

function listDarwinPgrpPids(lib: DarwinLibProc, pgid: number): number[] | null {
  for (;;) {
    const count = lib.proc_listpgrppids(pgid, lib.pgrpPtr, lib.pgrpBuf.byteLength);
    if (count < 0) return null;
    if (count === 0) return [];
    if (count < lib.pgrpBuf.length) {
      const pids: number[] = [];
      for (let i = 0; i < count; i++) {
        const pid = lib.pgrpBuf[i];
        if (pid !== undefined && pid > 0) pids.push(pid);
      }
      return pids;
    }
    if (lib.pgrpBuf.length >= MAX_PGRP_CAPACITY) return null;
    lib.pgrpBuf = new Int32Array(Math.min(lib.pgrpBuf.length * 2, MAX_PGRP_CAPACITY));
    lib.pgrpPtr = ptr(lib.pgrpBuf);
  }
}

function readDarwinShortInfo(
  lib: DarwinLibProc,
  pid: number,
): { pid: number; pgid: number; status: number } | null {
  const written = lib.proc_pidinfo(
    pid,
    PROC_PIDT_SHORTBSDINFO,
    0n,
    lib.shortInfoPtr,
    SHORTBSDINFO_BYTES,
  );
  if (written < SHORTBSDINFO_BYTES) return null;
  const infoPid = lib.shortInfoBuf[0];
  const infoPgid = lib.shortInfoBuf[2];
  const infoStatus = lib.shortInfoBuf[3];
  if (infoPid === undefined || infoPgid === undefined || infoStatus === undefined) return null;
  return { pid: infoPid, pgid: infoPgid, status: infoStatus };
}

export function parseLinuxProcStat(
  statText: string,
): { pid: number; state: string; pgrp: number } | null {
  const open = statText.indexOf("(");
  const close = statText.lastIndexOf(")");
  if (open < 1 || close <= open) return null;
  const pid = Number(statText.slice(0, open).trim());
  const rest = statText
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  const state = rest[0];
  const pgrp = Number(rest[2]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || !state || !Number.isSafeInteger(pgrp)) {
    return null;
  }
  return { pid, state, pgrp };
}

type NativeGroupInspection =
  | { kind: "resolved"; state: CheckGroupState }
  | { kind: "ambiguous"; pids: number[] }
  | { kind: "unavailable" };

function inspectDarwinGroup(
  checkPid: number,
  ownerPid?: number,
  presence?: { group: boolean; check: boolean; owner: boolean },
): NativeGroupInspection {
  const lib = loadDarwinLibProc();
  if (!lib) return { kind: "unavailable" };

  if (checkPid === process.pid && ownerPid === undefined) {
    if (lib.getpgrp() !== checkPid) return { kind: "resolved", state: "unknown" };
    const pids = listDarwinPgrpPids(lib, checkPid);
    if (!pids?.includes(checkPid)) return { kind: "unavailable" };
    if (pids.length === 1) return { kind: "resolved", state: "alone" };
    const ambiguous: number[] = [];
    for (const pid of pids) {
      if (pid === checkPid) continue;
      const info = readDarwinShortInfo(lib, pid);
      if (info && info.pid === pid) {
        if (info.status === DARWIN_SZOMB || info.pgid !== checkPid) continue;
        return { kind: "resolved", state: "active" };
      }
      ambiguous.push(pid);
    }
    return ambiguous.length === 0
      ? { kind: "resolved", state: "alone" }
      : { kind: "ambiguous", pids: ambiguous };
  }

  const groupPresent = presence ? presence.group : isProcessOrGroupPresent(-checkPid);
  const checkPresent = presence ? presence.check : isProcessOrGroupPresent(checkPid);
  const ownerPresent =
    ownerPid !== undefined && (presence ? presence.owner : isProcessOrGroupPresent(ownerPid));
  if (!groupPresent && !checkPresent && !ownerPresent) {
    return { kind: "resolved", state: "gone" };
  }

  const candidates = new Set<number>();
  if (groupPresent) {
    const pids = listDarwinPgrpPids(lib, checkPid);
    if (!pids) return { kind: "unavailable" };
    // If kill(-checkPid, 0) still reports a member that libproc could not list
    // (e.g. sandbox or cross-UID restriction), fall back to /bin/ps rather than
    // reporting the group gone.
    if (pids.length === 0 && isProcessOrGroupPresent(-checkPid)) {
      return { kind: "unavailable" };
    }
    for (const pid of pids) candidates.add(pid);
  }
  if (checkPresent) candidates.add(checkPid);
  if (ownerPresent && ownerPid !== undefined) candidates.add(ownerPid);

  if (candidates.size === 0) {
    const stillPresent =
      isProcessOrGroupPresent(-checkPid) ||
      isProcessOrGroupPresent(checkPid) ||
      (ownerPid !== undefined && isProcessOrGroupPresent(ownerPid));
    return stillPresent ? { kind: "unavailable" } : { kind: "resolved", state: "gone" };
  }

  let leader = false;
  const ambiguous: number[] = [];
  for (const pid of candidates) {
    const info = readDarwinShortInfo(lib, pid);
    if (info && info.pid === pid) {
      if (info.status === DARWIN_SZOMB) continue;
      if (pid === checkPid && info.pgid === checkPid) leader = true;
      else if (pid === ownerPid || pid === checkPid || info.pgid === checkPid) {
        return { kind: "resolved", state: "active" };
      }
      continue;
    }
    ambiguous.push(pid);
  }
  if (ambiguous.length > 0) return { kind: "ambiguous", pids: ambiguous };
  return { kind: "resolved", state: leader ? "alone" : "gone" };
}

function readLinuxProcStat(pid: number | "self"):
  | {
      kind: "ok";
      stat: { pid: number; state: string; pgrp: number };
    }
  | { kind: "missing" }
  | { kind: "error" } {
  try {
    const parsed = parseLinuxProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return parsed ? { kind: "ok", stat: parsed } : { kind: "error" };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ESRCH") return { kind: "missing" };
    return { kind: "error" };
  }
}

function inspectLinuxProcGroup(checkPid: number, ownerPid?: number): NativeGroupInspection {
  if (nativeInspectionDisabledForTests || process.platform !== "linux") {
    return { kind: "unavailable" };
  }
  const self = readLinuxProcStat("self");
  if (self.kind !== "ok") return { kind: "unavailable" };
  if (checkPid === process.pid && ownerPid === undefined && self.stat.pgrp !== checkPid) {
    return { kind: "resolved", state: "unknown" };
  }

  // Fast single-file check for direct PIDs before scanning /proc.
  if (ownerPid !== undefined) {
    const owner = readLinuxProcStat(ownerPid);
    if (owner.kind === "error") return { kind: "unavailable" };
    if (
      owner.kind === "ok" &&
      !owner.stat.state.startsWith("Z") &&
      !owner.stat.state.startsWith("X")
    ) {
      return { kind: "resolved", state: "active" };
    }
  }
  if (checkPid !== process.pid) {
    const check = readLinuxProcStat(checkPid);
    if (check.kind === "error") return { kind: "unavailable" };
    if (
      check.kind === "ok" &&
      !check.stat.state.startsWith("Z") &&
      !check.stat.state.startsWith("X")
    ) {
      if (check.stat.pgrp !== checkPid) return { kind: "resolved", state: "active" };
    }
  }

  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return { kind: "unavailable" };
  }

  let leader = false;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const result = readLinuxProcStat(Number(entry));
    if (result.kind === "missing") continue;
    if (result.kind === "error") return { kind: "unavailable" };
    const { pid, state, pgrp } = result.stat;
    if (state.startsWith("Z") || state.startsWith("X")) continue;
    if (pid === checkPid && pgrp === checkPid) leader = true;
    else if (pid === ownerPid || pid === checkPid || pgrp === checkPid) {
      return { kind: "resolved", state: "active" };
    }
  }
  return { kind: "resolved", state: leader ? "alone" : "gone" };
}

function inspectPosixGroupNative(
  checkPid: number,
  ownerPid?: number,
  presence?: { group: boolean; check: boolean; owner: boolean },
): NativeGroupInspection {
  if (nativeInspectionDisabledForTests) return { kind: "unavailable" };
  if (process.platform === "darwin") return inspectDarwinGroup(checkPid, ownerPid, presence);
  if (process.platform === "linux") return inspectLinuxProcGroup(checkPid, ownerPid);
  return { kind: "unavailable" };
}

function scopedPsCommand(sentinelPid: number, pids: readonly number[]): string[] {
  const unique = new Set<number>([sentinelPid, ...pids]);
  return ["/bin/ps", "-o", "pid=,pgid=,stat=", "-p", [...unique].join(",")];
}

/** Recovery only observes recorded PIDs. A missing snapshot cannot clear a claim. */
export function posixCheckGone(checkPid: number, ownerPid?: number): boolean {
  if (checkPid === process.pid || ownerPid === process.pid) return false;
  try {
    if (isValidPosixPid(checkPid) && (ownerPid === undefined || isValidPosixPid(ownerPid))) {
      const groupPresent = isProcessOrGroupPresent(-checkPid);
      const checkPresent = isProcessOrGroupPresent(checkPid);
      const ownerPresent = ownerPid !== undefined && isProcessOrGroupPresent(ownerPid);
      if (!groupPresent && !checkPresent && !ownerPresent) return true;

      const native = inspectPosixGroupNative(checkPid, ownerPid, {
        group: groupPresent,
        check: checkPresent,
        owner: ownerPresent,
      });
      if (native.kind === "resolved") return native.state === "gone";
      if (native.kind === "ambiguous") {
        const scoped = Bun.spawnSync(scopedPsCommand(process.pid, native.pids), {
          stdout: "pipe",
          stderr: "ignore",
          timeout: KILL_DRAIN_GRACE_MS,
        });
        if (scoped.success) {
          const state = posixScopedCheckState(
            scoped.stdout.toString(),
            process.pid,
            checkPid,
            ownerPid,
            scoped.pid,
          );
          if (state !== "unknown") return state === "gone";
        }
      }
    }

    const ps = Bun.spawnSync(CHECK_SNAPSHOT, {
      stdout: "pipe",
      stderr: "ignore",
      timeout: KILL_DRAIN_GRACE_MS,
    });
    return (
      ps.success && posixCheckState(ps.stdout.toString(), ps.pid, checkPid, ownerPid) === "gone"
    );
  } catch {
    return false;
  }
}

/** Observe a POSIX process group using native libproc (macOS) or /proc (Linux),
 *  falling back to scoped or full /bin/ps when native inspection is unavailable
 *  or encounters ambiguous zombie/EPERM members. */
export async function observePosixGroup(
  groupPid: number,
  timeoutMs = KILL_DRAIN_GRACE_MS,
): Promise<CheckGroupState> {
  if (!isValidPosixPid(groupPid)) return "unknown";
  try {
    const native = inspectPosixGroupNative(groupPid);
    if (native.kind === "resolved") return native.state;
    if (native.kind === "ambiguous") {
      const sentinelPid = groupPid === process.pid ? groupPid : process.pid;
      const scoped = Bun.spawn(scopedPsCommand(sentinelPid, native.pids), {
        stdout: "pipe",
        stderr: "ignore",
        timeout: timeoutMs,
      });
      const [snapshot, code] = await Promise.all([
        new Response(scoped.stdout).text(),
        scoped.exited,
      ]);
      if (code === 0 && scoped.signalCode === null) {
        const state = posixScopedCheckState(snapshot, sentinelPid, groupPid, undefined, scoped.pid);
        if (state !== "unknown") return state;
      }
    }

    const ps = Bun.spawn(CHECK_SNAPSHOT, {
      stdout: "pipe",
      stderr: "ignore",
      timeout: timeoutMs,
    });
    const [snapshot, code] = await Promise.all([new Response(ps.stdout).text(), ps.exited]);
    return code === 0 && ps.signalCode === null
      ? posixCheckState(snapshot, ps.pid, groupPid)
      : "unknown";
  } catch {
    return "unknown";
  }
}

/** Runs only inside the detached check gate. Keep the timer live during ps. */
export async function supervisePosixCheck(argv: string[], timeoutMs: number): Promise<number> {
  const group = process.pid;
  const state = () => observePosixGroup(group, KILL_DRAIN_GRACE_MS);

  // Never signal a group obtained from a claim, the caller, or a retired PID.
  if (group <= 1 || (await state()) !== "alone") {
    throw new Error("Cannot verify the check's isolated process group");
  }
  const stop = () => process.kill(-group, "SIGKILL");
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const deadline = performance.now() + timeoutMs;
  const timer = setTimeout(stop, timeoutMs);
  const check = Bun.spawn(argv, { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
  const code = await check.exited;
  if (check.signalCode) stop();
  let pollMs = 50;
  while ((await state()) !== "alone") {
    await Bun.sleep(pollMs);
    pollMs = Math.min(pollMs * 2, 200);
  }
  if (performance.now() >= deadline) stop();
  clearTimeout(timer);
  return code;
}

// Windows PowerShell owns an unnamed job outside the check. The launcher
// gets no argv until its native process handle is a verified job member.
// Keep the script fixed: paths and argv travel as UTF-8 data on stdin.
const WINDOWS_CHECK_JOB = String.raw`
$ErrorActionPreference = 'Stop'
try {
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class EngineCheckJob {
    [StructLayout(LayoutKind.Sequential)]
    public struct Limits {
        public long ProcessTime, JobTime;
        public uint LimitFlags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct ExtendedLimits {
        public Limits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    const uint KillOnJobClose = 0x2000;
    const int BasicAccountingInformation = 1, ExtendedLimitInformation = 9;
    [DllImport("kernel32.dll", SetLastError = true, ExactSpelling = true)]
    static extern SafeFileHandle CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref ExtendedLimits limits, int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool IsProcessInJob(IntPtr process, SafeFileHandle job, out bool member);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(SafeFileHandle job, int kind, out Accounting info, int length, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(SafeFileHandle job, uint code);

    static void Require(bool ok, string operation) {
        if (!ok) throw new InvalidOperationException(operation + " failed, Win32 error " + Marshal.GetLastWin32Error());
    }
    static uint Active(SafeFileHandle job) {
        Accounting info;
        Require(QueryInformationJobObject(job, BasicAccountingInformation, out info,
            Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero), "QueryInformationJobObject");
        return info.ActiveProcesses;
    }
    static string Read() {
        return Encoding.UTF8.GetString(Convert.FromBase64String(Console.ReadLine()));
    }
    static int Complete(string nonce, int code, bool timedOut) {
        if (nonce.Length != 0) {
            string kind = timedOut ? "timeout" : "exit";
            byte[] receipt = Encoding.ASCII.GetBytes("\n" + nonce + ":" + kind + ":" + code + "\n");
            var error = Console.OpenStandardError();
            error.Write(receipt, 0, receipt.Length);
            error.Flush();
        } else if (timedOut) {
            Console.Error.WriteLine("\n[engine] check killed at its time limit");
        }
        return code;
    }
    public static int Run() {
        string bun = Read(), config = Read();
        int timeout = int.Parse(Read());
        string nonce = Read();
        byte[] argv = Convert.FromBase64String(Console.ReadLine());
        using (var job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero)) {
            Require(!job.IsInvalid, "CreateJobObject");
            var limits = new ExtendedLimits();
            limits.Basic.LimitFlags = KillOnJobClose;
            Require(SetInformationJobObject(job, ExtendedLimitInformation, ref limits,
                Marshal.SizeOf(limits)), "SetInformationJobObject");
            const string relay = "const data=await Bun.stdin.text();if(!data)process.exit(1);" +
                "const child=Bun.spawn(JSON.parse(data),{windowsHide:true,windowsVerbatimArguments:true," +
                "stdin:'ignore',stdout:'inherit',stderr:'inherit'});process.exit(await child.exited);";
            var start = new ProcessStartInfo(bun,
                "--no-env-file --config=\"" + config + "\" -e \"" + relay + "\"");
            start.UseShellExecute = false;
            start.CreateNoWindow = true;
            start.RedirectStandardInput = true;
            using (var launcher = Process.Start(start))
            using (var input = launcher.StandardInput) {
                Require(AssignProcessToJobObject(job, launcher.Handle), "AssignProcessToJobObject");
                // Ask about the launcher itself: its console host joins the job a moment
                // later, so a member count here can be one or two.
                bool member;
                Require(IsProcessInJob(launcher.Handle, job, out member), "IsProcessInJob");
                if (!member || launcher.HasExited) throw new InvalidOperationException("Job membership not confirmed");
                var clock = Stopwatch.StartNew();
                if (!input.BaseStream.WriteAsync(argv, 0, argv.Length).Wait(timeout)) {
                    throw new TimeoutException("Check launcher did not accept its command");
                }
                input.Close();
                while (clock.ElapsedMilliseconds < timeout && Active(job) != 0) {
                    Thread.Sleep(Math.Min(20, Math.Max(0, timeout - (int)clock.ElapsedMilliseconds)));
                }
                if (clock.ElapsedMilliseconds >= timeout) {
                    Require(TerminateJobObject(job, 1), "TerminateJobObject");
                    clock.Restart();
                    while (Active(job) != 0) {
                        if (clock.ElapsedMilliseconds > 1000) throw new TimeoutException("Job did not drain");
                        Thread.Sleep(10);
                    }
                    return Complete(nonce, 1, true);
                }
                if (!launcher.WaitForExit(500)) throw new TimeoutException("Check launcher did not exit");
                return Complete(nonce, launcher.ExitCode, false);
            }
        }
    }
}
'@
exit ([EngineCheckJob]::Run())
} catch {
    [Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
    [Console]::Error.WriteLine('[engine] Windows check supervision failed')
    exit 1
}
`;

export async function superviseWindowsCheck(
  argvJson: string,
  timeoutMs: number,
  nonce: string,
): Promise<number> {
  const input = [
    process.execPath,
    join(import.meta.dir, "..", "bunfig.toml"),
    String(timeoutMs),
    nonce,
    argvJson,
  ]
    .map((line) => Buffer.from(line).toString("base64"))
    .join("\n");
  const powershell = join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const owner = Bun.spawn(
    [powershell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_CHECK_JOB],
    {
      windowsHide: true,
      stdin: new Blob([input, "\n"]),
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  // Bound setup and teardown even when the CLI's outer backstop disappears.
  if (!(await settlesWithin(owner.exited, timeoutMs + 8_000))) {
    owner.kill("SIGKILL");
    await owner.exited;
    throw new Error("Windows check owner stopped");
  }
  const code = await owner.exited;
  if (owner.signalCode) throw new Error("Windows check owner stopped");
  return code;
}

export function descendantPids(root: number, snapshot: string): ProcessIdentity[] {
  const childrenOf = new Map<number, ProcessIdentity[]>();
  let rootCreated: bigint | undefined;
  for (const line of snapshot.split("\n")) {
    const fields = line.trim().match(/^(\d+)\s+(\d+)(?:\s+(\d+))?$/);
    if (!fields) continue;
    const [, pidField, ppidField, createdField] = fields;
    const pid = Number(pidField);
    const ppid = Number(ppidField);
    if (!pid || !Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid)) continue;
    const created = createdField === undefined ? undefined : BigInt(createdField);
    if (pid === root) rootCreated = created;
    if (!ppid) continue;
    const child = created === undefined ? { pid } : { pid, created };
    const siblings = childrenOf.get(ppid);
    if (siblings) siblings.push(child);
    else childrenOf.set(ppid, [child]);
  }
  const visited = new Map<number, ProcessIdentity>([[root, { pid: root, created: rootCreated }]]);
  for (const { pid, created } of visited.values()) {
    for (const child of childrenOf.get(pid) ?? []) {
      if (visited.has(child.pid)) continue;
      if (created !== undefined && child.created !== undefined && child.created < created) continue;
      visited.set(child.pid, child);
    }
  }
  visited.delete(root);
  return [...visited.values()];
}

function taskkill(rootId: number): boolean {
  try {
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    const result = Bun.spawnSync(
      [`${systemRoot}\\System32\\taskkill.exe`, "/T", "/F", "/PID", String(rootId)],
      {
        stdout: "ignore",
        stderr: "ignore",
        timeout: TREE_KILL_TIMEOUT_MS,
      },
    );
    return result.exitCode === 0 && !result.signalCode && !result.exitedDueToTimeout;
  } catch {
    return false;
  }
}

const snapshotOptions = {
  stdin: "ignore",
  stdout: "ignore",
  stderr: "ignore",
  timeout: WINDOWS_SNAPSHOT_TIMEOUT_MS,
} as const;

type LauncherState = "running" | "exited" | "unknown";

function launcherState({ exitCode, signalCode }: Launcher): LauncherState {
  if (exitCode != null || signalCode != null) return "exited";
  return exitCode === null && signalCode === null ? "running" : "unknown";
}

function windowsSnapshot(
  rootId: number,
  scope: LauncherState | { start: bigint; end: bigint },
): string[] {
  const lifetime = typeof scope === "object" ? scope : undefined;
  // An exited launcher's PID may already identify a different process tree.
  const stopRoot = scope === "running" || scope === "unknown";
  return [
    "powershell",
    "-NoProfile",
    "-Command",
    `[long]$rootId = ${rootId}
      $createdById = @{}
      $childrenOf = @{}
      foreach ($entry in (Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate)) {
        [long]$processId = $entry.ProcessId
        ${scope === "exited" ? "if ($processId -eq $rootId) { return }" : ""}
        if ($processId -eq 0 -or -not $entry.CreationDate) { continue }
        ${lifetime ? `if ($entry.CreationDate.ToFileTimeUtc() -lt ${lifetime.start} -or $entry.CreationDate.ToFileTimeUtc() -gt ${lifetime.end}) { continue }` : ""}
        $createdById[$processId] = $entry.CreationDate.ToFileTimeUtc()
        [long]$parentId = $entry.ParentProcessId
        if ($parentId -eq 0) { continue }
        if (-not $childrenOf.ContainsKey($parentId)) {
          $childrenOf[$parentId] = [System.Collections.Generic.List[long]]::new()
        }
        $childrenOf[$parentId].Add($processId)
      }

      $processIds = [System.Collections.Generic.List[long]]::new()
      $visited = [System.Collections.Generic.HashSet[long]]::new()
      $processIds.Add($rootId)
      $null = $visited.Add($rootId)
      for ($i = 0; $i -lt $processIds.Count; $i++) {
        $parentId = $processIds[$i]
        $parentCreated = $createdById[$parentId]
        foreach ($childId in $childrenOf[$parentId]) {
          if ($null -ne $parentCreated -and $createdById[$childId] -lt $parentCreated) { continue }
          if ($visited.Add($childId)) { $processIds.Add($childId) }
        }
      }

      ${stopRoot ? "try { taskkill.exe /T /F /PID $rootId } catch {}" : ""}
      for ($i = 1; $i -lt $processIds.Count; $i++) {
        $processId = $processIds[$i]
        $target = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $processId) -Property CreationDate -ErrorAction SilentlyContinue
        if ($target.CreationDate -and $target.CreationDate.ToFileTimeUtc() -eq $createdById[$processId]) {
          Stop-Process -Id $processId -Force -ErrorAction SilentlyContinue
        }
      }`,
  ];
}

function killWindowsProcessTree(rootId: number, state: LauncherState): void {
  if (!Number.isSafeInteger(rootId) || rootId <= 0) return;
  // A live launcher anchors /T. Once it exits, finding detached helpers needs a snapshot.
  if (state === "running" && taskkill(rootId)) return;
  let finished = false;
  try {
    const result = Bun.spawnSync(windowsSnapshot(rootId, state), snapshotOptions);
    finished = result.exitCode !== null && !result.signalCode;
  } catch {
    // Falls through to the plain tree kill.
  }
  // PowerShell never ran to completion, so the tree kill may not have run.
  if (!finished && state === "unknown") taskkill(rootId);
}

interface Launcher {
  pid: number;
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  kill(signal: NodeJS.Signals): void;
}

function killRoot(proc: Launcher): void {
  try {
    proc.kill("SIGKILL");
  } catch {
    // The launcher may have already exited.
  }
}

/** Keep the Windows CIM fallback off the provider's response deadline. */
export async function stopTimedOutProvider(
  proc: Launcher,
  finished: Promise<unknown>,
  startedAt: number,
): Promise<void> {
  let recovery: Promise<number> | undefined;
  const running = launcherState(proc) === "running";
  if (process.platform === "win32") {
    const valid = Number.isSafeInteger(proc.pid) && proc.pid > 0;
    const stopped = valid && running && taskkill(proc.pid);
    if (running) killRoot(proc);
    if (valid && !stopped) {
      // A delayed snapshot must never kill the root by PID or follow a reused PID.
      // Windows FILETIME counts 100 ns ticks since 1601-01-01 UTC.
      const fileTime = (ms: number) => (BigInt(Math.floor(ms)) + 11_644_473_600_000n) * 10_000n;
      try {
        const lifetime = { start: fileTime(startedAt), end: fileTime(Date.now() + 1) - 1n };
        const child = Bun.spawn(windowsSnapshot(proc.pid, lifetime), snapshotOptions);
        child.unref();
        recovery = child.exited;
      } catch {
        // The launcher was stopped even if PowerShell is unavailable.
      }
    }
  } else {
    if (!running) return;
    killProcessTree(proc);
  }
  await settlesWithin(Promise.all([finished, recovery]), KILL_DRAIN_GRACE_MS);
}

/** Kill `proc` and the processes it started. */
export function killProcessTree(proc: Launcher): void {
  let descendants: ProcessIdentity[] = [];
  try {
    if (process.platform === "win32") {
      const state = launcherState(proc);
      killWindowsProcessTree(proc.pid, state);
      if (state === "exited") return;
    } else {
      const snapshot = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid="], {
        stdout: "pipe",
        stderr: "ignore",
        timeout: TREE_KILL_TIMEOUT_MS,
      });
      descendants = descendantPids(proc.pid, snapshot.stdout.toString());
    }
  } catch {
    // The kill of the root below still runs.
  }
  killRoot(proc);
  for (const { pid } of descendants) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}
