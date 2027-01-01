import { expect, mock, spyOn, test } from "bun:test";
import {
  descendantPids,
  killProcessTree,
  observePosixGroup,
  parseLinuxProcStat,
  posixCheckGone,
  posixCheckState,
  posixScopedCheckState,
  setPosixNativeInspectionDisabledForTests,
  stopTimedOutProvider,
} from "../src/lib/process-tree.ts";

test("a check group tracks orphaned members and ignores zombies and the snapshot itself", () => {
  const rows = "100 100 Ss\n101 100 Z+\n102 100 R\n200 200 S";
  expect(posixCheckState(rows, 102, 100)).toBe("alone");
  expect(posixCheckState(`${rows}\n103 100 S`, 102, 100)).toBe("active");
  expect(posixCheckState("102 200 R\n103 100 S", 102, 100)).toBe("active");
  expect(posixCheckState("102 200 R\n103 100 Z", 102, 100)).toBe("gone");
  expect(posixCheckState("102 200 R\n100 200 S", 102, 100)).toBe("active");
  expect(posixCheckState("102 200 R\n103 200 S", 102, 100, 103)).toBe("active");
  expect(posixCheckState("incomplete", 102, 100)).toBe("unknown");
});

test("finds descendants and preserves their exact creation times", () => {
  const snapshot = [
    "103 101 134100000000000003",
    "100 0 134100000000000000",
    "101 100 134100000000000001",
    "102 100 134100000000000002",
    "201 200 134100000000000004",
  ].join("\r\n");

  expect(descendantPids(100, snapshot)).toEqual([
    { pid: 101, created: 134100000000000001n },
    { pid: 102, created: 134100000000000002n },
    { pid: 103, created: 134100000000000003n },
  ]);
});

test("excludes a child older than its parent and the child's entire subtree", () => {
  const snapshot = [
    "100 0 134100000000000000",
    "101 100 134100000000000002",
    "102 101 134100000000000001",
    "103 102 134100000000000003",
    "104 101 134100000000000002",
    "105 100 134099999999999999",
  ].join("\n");

  expect(descendantPids(100, snapshot)).toEqual([
    { pid: 101, created: 134100000000000002n },
    { pid: 104, created: 134100000000000002n },
  ]);
});

test("finds Unix descendants without creation times or a root row", () => {
  expect(descendantPids(100, " 102\t101\n 101  100\n 201 200\n")).toEqual([
    { pid: 101 },
    { pid: 102 },
  ]);
});

test("finds Windows descendants when the launcher has exited", () => {
  const snapshot = ["101 100 134100000000000001", "102 101 134100000000000002"].join("\n");

  expect(descendantPids(100, snapshot)).toEqual([
    { pid: 101, created: 134100000000000001n },
    { pid: 102, created: 134100000000000002n },
  ]);
});

test("excludes the root even when a descendant points back to it", () => {
  expect(descendantPids(100, "100 101\n101 100")).toEqual([{ pid: 101 }]);
});

test("ignores malformed snapshot lines", () => {
  const snapshot = [
    "",
    "not-a-pid 100",
    "101 not-a-parent",
    "102",
    "103 100 not-a-time",
    "104 100 134100000000000000 extra",
    "105 100",
  ].join("\n");

  expect(descendantPids(100, snapshot)).toEqual([{ pid: 105 }]);
});

test.each([0, 1])(
  "live Windows tree uses bounded taskkill before snapshot fallback (exit %d)",
  (exit) => {
    const platform = process.platform;
    const result = Bun.spawnSync([process.execPath, "-e", `process.exit(${exit})`]);
    const spawn = spyOn(Bun, "spawnSync").mockReturnValue(result);
    const kill = mock<(signal: NodeJS.Signals) => void>();
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      killProcessTree({ pid: 100, exitCode: null, signalCode: null, kill });
      expect(spawn).toHaveBeenCalledTimes(exit === 0 ? 1 : 2);
      const [command, options] = spawn.mock.calls[0] ?? [];
      expect(command?.[0]).toEndWith("\\System32\\taskkill.exe");
      expect(command?.slice(1)).toEqual(["/T", "/F", "/PID", "100"]);
      expect(options).toMatchObject({ timeout: 1500 });
      if (exit) expect(spawn.mock.calls[1]?.[0]?.[0]).toBe("powershell");
      expect(kill.mock.calls).toEqual([["SIGKILL"]]);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
      spawn.mockRestore();
    }
  },
);

test("runs Windows tree cleanup in one PowerShell launch before killing the root", () => {
  const platform = process.platform;
  const snapshot = Bun.spawnSync([
    process.execPath,
    "-e",
    'console.log("100 0 134100000000000000\\n101 100 134100000000000001")',
  ]);
  const spawn = spyOn(Bun, "spawnSync").mockReturnValue(snapshot);
  const kill = mock<(signal: NodeJS.Signals) => void>();
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    killProcessTree({ pid: 100, kill });

    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, options] = spawn.mock.calls[0] ?? [];
    expect(command?.slice(0, 3)).toEqual(["powershell", "-NoProfile", "-Command"]);
    expect(options).toMatchObject({ timeout: 10_000 });
    expect(command?.[3]).toMatch(
      /Get-CimInstance Win32_Process[\s\S]*taskkill(?:\.exe)? \/T \/F \/PID[\s\S]*Get-CimInstance Win32_Process -Filter[\s\S]*\.CreationDate\.ToFileTimeUtc\(\) -eq [^\n]+[\s\S]*Stop-Process [^\n]+-Force/,
    );
    expect(kill.mock.calls).toEqual([["SIGKILL"]]);
    expect(kill.mock.invocationCallOrder[0]).toBeGreaterThan(
      spawn.mock.invocationCallOrder[0] ?? 0,
    );
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    spawn.mockRestore();
  }
});

test.each([
  { exitCode: 0, signalCode: null },
  { exitCode: null, signalCode: "SIGTERM" },
] as const)("Windows only targets helpers after launcher exit %o", (status) => {
  const platform = process.platform;
  const spawn = spyOn(Bun, "spawnSync").mockImplementation(() => {
    throw new Error("PowerShell unavailable");
  });
  const kill = mock<(signal: NodeJS.Signals) => void>();
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    killProcessTree({ pid: 100, ...status, kill });
    expect(spawn).toHaveBeenCalledTimes(1);
    const [command, options] = spawn.mock.calls[0] ?? [];
    expect(command?.slice(0, 3)).toEqual(["powershell", "-NoProfile", "-Command"]);
    expect(options).toMatchObject({ timeout: 10_000 });
    const script = command?.[3];
    expect(script).not.toContain("taskkill");
    expect(script).toContain(
      "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate",
    );
    expect(script).toContain("if ($processId -eq $rootId) { return }");
    expect(script).toMatch(
      /Get-CimInstance Win32_Process -Filter [^\n]+ -Property CreationDate[\s\S]*\.CreationDate\.ToFileTimeUtc\(\) -eq \$createdById\[\$processId\][\s\S]*Stop-Process -Id \$processId/,
    );
    expect(kill).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    spawn.mockRestore();
  }
});

test.each([null, 0])("Windows recovery keeps the deadline (exit %s)", async (exitCode) => {
  const platform = process.platform;
  const failure = Bun.spawnSync([process.execPath, "-e", "process.exit(1)"]);
  const recovery = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  const sync = spyOn(Bun, "spawnSync").mockReturnValue(failure);
  const spawn = spyOn(Bun, "spawn").mockReturnValue(recovery);
  const unref = spyOn(recovery, "unref");
  const kill = mock<(signal: NodeJS.Signals) => void>();
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    const heldPipes = new Promise<never>(() => {});
    const proc = { pid: 100, exitCode, signalCode: null, kill };
    await stopTimedOutProvider(proc, heldPipes, 1_700_000_000_000);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(unref).toHaveBeenCalledTimes(1);
    if (exitCode === null) {
      expect(sync).toHaveBeenCalledTimes(1);
      expect(sync.mock.calls[0]?.[0]?.[0]).toEndWith("\\System32\\taskkill.exe");
      expect(kill.mock.calls).toEqual([["SIGKILL"]]);
      expect(kill.mock.invocationCallOrder[0]).toBeLessThan(spawn.mock.invocationCallOrder[0] ?? 0);
    } else {
      expect(sync).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();
    }
    const [command, options] = spawn.mock.calls[0] ?? [];
    expect(command).toBeArray();
    if (!Array.isArray(command)) throw new Error("expected PowerShell argv");
    expect(command[3]).toContain("Get-CimInstance Win32_Process");
    expect(command[3]).toContain("CreationDate.ToFileTimeUtc() -lt 133444736000000000");
    expect(command[3]).toContain("CreationDate.ToFileTimeUtc() -gt");
    expect(command[3]).not.toContain("taskkill");
    expect(options).toMatchObject({ timeout: 10_000, stdout: "ignore", stderr: "ignore" });
    expect(recovery.exitCode).toBeNull();
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    spawn.mockRestore();
    sync.mockRestore();
    unref.mockRestore();
    recovery.ref();
    recovery.stdin.end();
    await recovery.exited;
  }
});

test("parseLinuxProcStat handles spaces and nested parentheses in comm", () => {
  expect(parseLinuxProcStat("1234 (bun) S 1000 1234 1000 0 -1")).toEqual({
    pid: 1234,
    state: "S",
    pgrp: 1234,
  });
  expect(parseLinuxProcStat("5678 (my (weird) proc name) Z 1000 1234 1000")).toEqual({
    pid: 5678,
    state: "Z",
    pgrp: 1234,
  });
  expect(parseLinuxProcStat("malformed")).toBeNull();
  expect(parseLinuxProcStat("0 (init) S 0 0")).toBeNull();
});

test("posixScopedCheckState validates sentinel presence and ignores zombies", () => {
  expect(posixScopedCheckState("100 100 Ss\n101 100 Z+\n", 100, 100)).toBe("alone");
  expect(posixScopedCheckState("100 100 Ss\n101 100 S\n", 100, 100)).toBe("active");
  expect(posixScopedCheckState("500 500 S\n101 100 Z\n", 500, 100)).toBe("gone");
  expect(posixScopedCheckState("500 500 S\n101 100 S\n", 500, 100)).toBe("active");
  expect(posixScopedCheckState("500 500 S\n103 200 S\n", 500, 100, 103)).toBe("active");
  expect(posixScopedCheckState("101 100 Z\n", 500, 100)).toBe("unknown");
  expect(posixScopedCheckState("", 500, 100)).toBe("unknown");
  expect(posixScopedCheckState("bad line", 500, 100)).toBe("unknown");
});

test.skipIf(process.platform === "win32")(
  "posixCheckGone uses ESRCH fast-path for dead pgids with zero ps spawns",
  () => {
    // Pick a high PID unlikely to exist; verify ESRCH first so the test is deterministic.
    let deadPgid = 999_991;
    while (deadPgid > 900_000) {
      try {
        process.kill(-deadPgid, 0);
        deadPgid -= 1;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH") {
          try {
            process.kill(deadPgid, 0);
            deadPgid -= 1;
          } catch (pidError) {
            if (pidError instanceof Error && "code" in pidError && pidError.code === "ESRCH") {
              break;
            }
            deadPgid -= 1;
          }
        } else {
          deadPgid -= 1;
        }
      }
    }
    const spawnSync = spyOn(Bun, "spawnSync");
    try {
      expect(posixCheckGone(deadPgid)).toBe(true);
      expect(posixCheckGone(deadPgid, deadPgid)).toBe(true);
      expect(posixCheckGone(process.pid)).toBe(false);
      expect(posixCheckGone(deadPgid, process.pid)).toBe(false);
      expect(spawnSync).not.toHaveBeenCalled();
    } finally {
      spawnSync.mockRestore();
    }
  },
);

test.skipIf(process.platform === "win32")(
  "posixCheckGone guards invalid PIDs <= 1 without signaling group -1 or 0",
  () => {
    const killSpy = spyOn(process, "kill");
    const spawnSync = spyOn(Bun, "spawnSync").mockReturnValue({
      success: false,
      exitCode: 1,
      pid: 999,
      stdout: Buffer.from(""),
      stderr: Buffer.from(""),
    } as ReturnType<typeof Bun.spawnSync>);
    try {
      expect(posixCheckGone(0)).toBe(false);
      expect(posixCheckGone(1)).toBe(false);
      expect(posixCheckGone(-5)).toBe(false);
      expect(killSpy).not.toHaveBeenCalled();
      expect(spawnSync).toHaveBeenCalledTimes(3);
    } finally {
      killSpy.mockRestore();
      spawnSync.mockRestore();
    }
  },
);

test.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "native group observation tracks detached leader, live child, and post-exit gone with zero ps spawns",
  async () => {
    const modulePath = `${import.meta.dir}/../src/lib/process-tree.ts`;
    // Detached child verifies observePosixGroup(process.pid) === "alone" when alone
    // and === "active" while a background grandchild is running, with zero /bin/ps spawns.
    const helperScript = `
      import { observePosixGroup } from ${JSON.stringify(modulePath)};
      let psSpawns = 0;
      const origSpawn = Bun.spawn;
      Bun.spawn = ((cmd, opts) => {
        if (Array.isArray(cmd) && cmd[0] === "/bin/ps") psSpawns += 1;
        return origSpawn(cmd, opts);
      });
      const alone = await observePosixGroup(process.pid);
      const child = origSpawn([process.execPath, "-e", "await Bun.sleep(5000)"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      const withChild = await observePosixGroup(process.pid);
      child.kill("SIGKILL");
      await child.exited;
      const afterExit = await observePosixGroup(process.pid);
      console.log(JSON.stringify({ alone, withChild, afterExit, psSpawns }));
      await Bun.stdin.text();
    `;
    const proc = Bun.spawn([process.execPath, "-e", helperScript], {
      detached: true,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const spawnSync = spyOn(Bun, "spawnSync");
    try {
      const reader = proc.stdout.getReader();
      const { value } = await reader.read();
      reader.releaseLock();
      const report = JSON.parse(new TextDecoder().decode(value).trim()) as {
        alone: string;
        withChild: string;
        afterExit: string;
        psSpawns: number;
      };
      expect(report).toEqual({
        alone: "alone",
        withChild: "active",
        afterExit: "alone",
        psSpawns: 0,
      });
      // While the detached child is still alive waiting on stdin, parent sees it active via native inspection.
      expect(posixCheckGone(proc.pid)).toBe(false);
      expect(spawnSync).not.toHaveBeenCalled();

      proc.stdin.end();
      await proc.exited;
      // Once exited and reaped, ESRCH fast-path confirms gone with zero ps spawns.
      expect(posixCheckGone(proc.pid)).toBe(true);
      expect(spawnSync).not.toHaveBeenCalled();
    } finally {
      spawnSync.mockRestore();
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        // Already exited.
      }
      await proc.exited;
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "darwin zombie member triggers scoped /bin/ps -p (never -A) and resolves alone/active",
  async () => {
    const modulePath = `${import.meta.dir}/../src/lib/process-tree.ts`;
    // Spawn a detached Python parent that creates an unreaped zombie, then runs a Bun check
    // — or simpler: detached Bun spawns a Python child that creates a zombie in the same pgrp,
    // actually we want ONLY self + zombie in the detached pgrp so observePosixGroup hits scoped ps!
    // Use Bun.spawnSync? No: Python forks child that immediately exits -> zombie stays in Python's pgrp
    // while Python stays alive as the detached leader; from parent we test posixCheckGone on a zombie-only
    // scenario via mocked scoped ps! Even better: test real zombie + spy on Bun.spawn inside a detached
    // child using a tiny C/python? No: we can test a live detached parent with a real unreaped child
    // (don't call child.exited? Bun auto-reaps). Instead test real python zombie as the other member
    // in detached group: python is live, zombie is zombie — wait: live python short-circuits to "active"!
    // To have ONLY leader + zombie in the group, spawn python as leader which forks zombie and execs bun?
    // Wait: exec preserves PID and zombie child! Let's verify: python forks child (exits immediately),
    // then python os.execv(bun, ...) -> bun inherits the unreaped zombie child in its own pgrp!
    const helperScript = `
      import { observePosixGroup } from ${JSON.stringify(modulePath)};
      const zpid = Number(process.argv[1]);
      const calls = [];
      const origSpawn = Bun.spawn;
      Bun.spawn = ((cmd, opts) => {
        if (Array.isArray(cmd) && cmd[0] === "/bin/ps") {
          calls.push(cmd);
          const body = process.pid + " " + process.pid + " Ss\\n" + zpid + " " + process.pid + " Z+\\n";
          return {
            pid: 99999,
            signalCode: null,
            stdout: new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(body));
                controller.close();
              },
            }),
            exited: Promise.resolve(0),
          };
        }
        return origSpawn(cmd, opts);
      });
      const state = await observePosixGroup(process.pid);
      console.log(JSON.stringify({ state, calls, selfPid: process.pid, zpid }));
    `;
    const pyScript = `
import os, sys, time
pid = os.fork()
if pid == 0:
    os._exit(0)
time.sleep(0.05)
os.execv(sys.argv[1], [sys.argv[1], "-e", sys.argv[2], str(pid)])
`;
    const proc = Bun.spawn(["python3", "-c", pyScript, process.execPath, helperScript], {
      detached: true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(code, err).toBe(0);
      const report = JSON.parse(out.trim()) as {
        state: string;
        calls: string[][];
        selfPid: number;
        zpid: number;
      };
      expect(report.state).toBe("alone");
      expect(report.calls).toHaveLength(1);
      expect(report.calls[0]).toEqual([
        "/bin/ps",
        "-o",
        "pid=,pgid=,stat=",
        "-p",
        `${report.selfPid},${report.zpid}`,
      ]);
    } finally {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        // Already exited.
      }
      await proc.exited;
    }
  },
);

test.skipIf(process.platform === "win32")(
  "FFI/native fallback to /bin/ps -A works cleanly when native inspection is disabled",
  async () => {
    const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(5000)"], {
      detached: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const fakePsPid = 88_888;
    const spawnSync = spyOn(Bun, "spawnSync").mockImplementation((cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [];
      if (argv[0] === "/bin/ps") {
        return {
          success: true,
          exitCode: 0,
          pid: fakePsPid,
          stdout: Buffer.from(`${fakePsPid} ${process.pid} R\n${child.pid} ${child.pid} S\n`),
          stderr: Buffer.from(""),
        } as ReturnType<typeof Bun.spawnSync>;
      }
      throw new Error(`Unexpected spawnSync: ${argv.join(" ")}`);
    });
    const spawn = spyOn(Bun, "spawn").mockImplementation((cmd) => {
      const argv = Array.isArray(cmd) ? cmd : [];
      if (argv[0] === "/bin/ps") {
        const text = `${fakePsPid} ${process.pid} R\n${process.pid} ${process.pid} Ss\n`;
        return {
          pid: fakePsPid,
          signalCode: null,
          stdout: new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(text));
              controller.close();
            },
          }),
          exited: Promise.resolve(0),
        } as unknown as ReturnType<typeof Bun.spawn>;
      }
      throw new Error(`Unexpected spawn: ${argv.join(" ")}`);
    });
    setPosixNativeInspectionDisabledForTests(true);
    try {
      expect(posixCheckGone(child.pid)).toBe(false);
      expect(spawnSync).toHaveBeenCalledTimes(1);
      expect(spawnSync.mock.calls[0]?.[0]).toEqual(["/bin/ps", "-A", "-o", "pid=,pgid=,stat="]);

      expect(await observePosixGroup(process.pid)).toBe("alone");
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn.mock.calls[0]?.[0]).toEqual(["/bin/ps", "-A", "-o", "pid=,pgid=,stat="]);
    } finally {
      setPosixNativeInspectionDisabledForTests(false);
      spawnSync.mockRestore();
      spawn.mockRestore();
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already exited.
      }
      await child.exited;
    }
  },
);
