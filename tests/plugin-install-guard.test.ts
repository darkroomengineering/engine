// The plugin install step reaches the real Claude plugin store and the
// network. It must never run from a test sandbox (HOME under the OS temp
// dir) without every spawn site having to opt out.
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  decidePluginCommands,
  engineMarketplaceVerified,
  marketplaceCloneMatchesSource,
  type ParsedMarketplaceEntry,
  type ParsedPluginEntry,
  parsePluginListJson,
  PLUGIN_INSTALL_COMMANDS,
  pluginInstallAllowed,
  UPSTREAM_PINNED_SHA,
} from "../src/lib/claude-install-settings.ts";
import { ENGINE_JEV_PLUGIN_ID, FAST_JEV_PLUGIN_ID } from "../src/lib/compaction-consent.ts";
import { killProcessTree } from "../src/lib/process-tree.ts";
import { GIT_ISOLATION_ENV } from "./support/git.ts";
import { spawnCapture } from "./support/proc.ts";

test("plugin discovery finishes when a helper retains stdout after the CLI exits", async () => {
  const script = `
import { installPlugins } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/claude-install-settings.ts"))};
import { CLAUDE_DIR } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/platform.ts"))};
Bun.which = () => "claude";
Bun.spawnSync = () => ({ stdout: Buffer.alloc(0) });
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
globalThis.setTimeout = (callback, ms, ...args) =>
  ms === 90_000 || ms === 500 ? setImmediate(callback, ...args) : realSetTimeout(callback, ms, ...args);
globalThis.clearTimeout = (timer) => {
  clearImmediate(timer);
  realClearTimeout(timer);
};
let cancelled = false;
let commandsAfterProbe = 0;
let launchedInGroup = false;
const signals = [];
process.kill = (...args) => { signals.push(args); return true; };
Bun.spawn = ([, , command], options) => {
  if (command === "list") {
    launchedInGroup = options.detached === true;
    return {
      pid: 99999999,
      exitCode: 0,
      exited: Promise.resolve(0),
      kill() {},
      stdout: new ReadableStream({ cancel() { cancelled = true; } }),
      stderr: new Blob().stream(),
    };
  }
  commandsAfterProbe++;
  return {
    exited: Promise.resolve(0),
    stdout: new Blob(["[]"]).stream(),
    stderr: new Blob().stream(),
  };
};
const flushDeadlines = async () => {
  for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
  return "pending";
};
const finish = await Promise.race([
  installPlugins("full", false, { resolvedKey: null }).then(() => "finished"),
  flushDeadlines(),
]);
console.log(JSON.stringify({ finish, cancelled, ranCommands: commandsAfterProbe > 1, launchedInGroup, signals, claudeDir: CLAUDE_DIR }));
`;
  // The forced install runs every setup step after the mocked commands, so
  // it gets a disposable HOME: CLAUDE_DIR must never be the real one.
  const home = await mkdtemp(join(tmpdir(), "cc-plugin-guard-home-"));
  try {
    const result = await spawnCapture([process.execPath, "-e", script], {
      env: {
        HOME: home,
        USERPROFILE: home,
        CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1",
        CC_SETTINGS_SKIP_PLUGIN_INSTALL: undefined,
      },
    });
    expect(result.exit).toBe(0);
    expect(JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "")).toEqual({
      finish: "finished",
      cancelled: true,
      ranCommands: true,
      launchedInGroup: process.platform !== "win32",
      signals: process.platform === "win32" ? [] : [[-99999999, "SIGKILL"]],
      claudeDir: join(home, ".claude"),
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("kills a detached helper started by the plugin launcher", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cc-plugin-tree-"));
  const launcherPath = join(dir, "launcher.ts");
  const pidFile = Bun.file(join(dir, "helper.pid"));
  const helperScript = `await Bun.write(process.argv[1], String(process.pid));
                        await Bun.sleep(60_000);`;
  let launcher: Bun.Subprocess | undefined;
  let helperPid = 0;
  try {
    await writeFile(
      launcherPath,
      `const helper = Bun.spawn([process.execPath, "-e", ${JSON.stringify(helperScript)}, process.argv[2]], {
         detached: true, stdin: "ignore", stdout: "ignore", stderr: "inherit",
       });
       if (process.platform === "win32") helper.unref();
       else await helper.exited;`,
    );
    const child = Bun.spawn([process.execPath, launcherPath, join(dir, "helper.pid")], {
      stdout: "ignore",
      stderr: "inherit",
      timeout: 5_000,
    });
    launcher = child;
    const readyDeadline = performance.now() + 3_000;
    do {
      helperPid = Number(await pidFile.text().catch(() => ""));
      if (Number.isSafeInteger(helperPid) && helperPid > 1) break;
      await Bun.sleep(10);
    } while (performance.now() < readyDeadline);
    expect(Number.isSafeInteger(helperPid) && helperPid > 1).toBe(true);
    if (process.platform === "win32") expect(await child.exited).toBe(0);
    else expect(child.exitCode).toBeNull();
    expect(() => process.kill(helperPid, 0)).not.toThrow();

    killProcessTree(child);

    const killDeadline = performance.now() + 3_000;
    do {
      try {
        process.kill(helperPid, 0);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH") return;
        throw error;
      }
      // Linux PID 1 may leave the exited helper as a zombie.
      if (
        process.platform === "linux" &&
        /^\d+ \(.*\) Z /.test(
          await Bun.file(`/proc/${helperPid}/stat`)
            .text()
            .catch(() => ""),
        )
      )
        return;
      await Bun.sleep(10);
    } while (performance.now() < killDeadline);
    throw new Error(`Plugin helper (PID ${helperPid}) survived tree cleanup`);
  } finally {
    if (launcher?.exitCode === null && launcher.signalCode === null) launcher.kill("SIGKILL");
    await launcher?.exited;
    helperPid ||= Number(await pidFile.text().catch(() => ""));
    if (Number.isSafeInteger(helperPid) && helperPid > 1) {
      try {
        process.kill(helperPid, "SIGKILL");
      } catch {
        // The helper may already be gone.
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 13_000);

describe("pluginInstallAllowed", () => {
  test("runs for a real install: HOME outside the temp dir", () => {
    expect(pluginInstallAllowed({}, "/Users/dev", "/tmp")).toBe(true);
    expect(pluginInstallAllowed({}, "/Users/dev/", "/tmp/")).toBe(true);
  });

  test("skips a HOME under the temp dir, including a real mkdtemp sandbox", async () => {
    expect(pluginInstallAllowed({}, "/tmp/cc-e2e-abc/home", "/tmp")).toBe(false);
    expect(pluginInstallAllowed({}, "/tmp", "/tmp")).toBe(false);
    const sandbox = await mkdtemp(join(tmpdir(), "cc-guard-"));
    try {
      expect(pluginInstallAllowed({}, sandbox)).toBe(false);
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("a sibling path that only shares a prefix is not inside the temp dir", () => {
    expect(pluginInstallAllowed({}, "/tmpfs/home", "/tmp")).toBe(true);
  });

  test("skip flag wins over everything", () => {
    expect(
      pluginInstallAllowed(
        { CC_SETTINGS_SKIP_PLUGIN_INSTALL: "1", CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1" },
        "/Users/dev",
        "/tmp",
      ),
    ).toBe(false);
  });

  test("force flag runs the step from a sandbox", () => {
    expect(pluginInstallAllowed({ CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1" }, "/tmp/x", "/tmp")).toBe(
      true,
    );
  });
});

// decidePluginCommands ways this could fail, checked one per test below:
//   1. registered marketplace re-added — a `marketplace add` for a repo
//      already in `claude plugin marketplace list --json` must be skipped.
//   2. stale plugin wrongly skipped — an installed plugin whose version
//      differs from what the marketplace now offers must still run.
//   3. disabled plugin skipped — an installed-but-disabled plugin must not
//      be treated as "already current"; it must still run.
//   4. fast-jev-compaction installed by setup — `plugin install` enables it,
//      so it must never be in the command list setup runs.
//   5. list failure skips anything — if either `claude plugin ... list`
//      call failed to parse (represented here as null), every command must
//      run and nothing may be marked skipped.
//   7. stale plugin reinstalled instead of updated — `plugin install` is a
//      no-op on an installed plugin, so a stale enabled one needs `update`.
describe("decidePluginCommands", () => {
  const marketplaceAddCcSettings = [
    "plugin",
    "marketplace",
    "add",
    "darkroomengineering/engine",
  ] as const;
  const marketplaceAddFastJev = [
    "plugin",
    "marketplace",
    "add",
    "tamaratran/fast-jev-compaction",
  ] as const;
  const marketplaceUpdate = ["plugin", "marketplace", "update", "cc-settings"] as const;
  const installCompactionTrigger = ["plugin", "install", "compaction-trigger@cc-settings"] as const;

  const registeredMarketplaces: ParsedMarketplaceEntry[] = [
    {
      name: "cc-settings",
      repo: "darkroomengineering/engine",
      installLocation: "/home/.claude/plugins/marketplaces/cc-settings",
    },
    {
      name: "fast-jev-compaction",
      repo: "tamaratran/fast-jev-compaction",
      installLocation: "/home/.claude/plugins/marketplaces/fast-jev-compaction",
    },
  ];

  test("1. a marketplace already registered is not re-added", () => {
    const decision = decidePluginCommands(
      [marketplaceAddCcSettings, marketplaceAddFastJev],
      [],
      registeredMarketplaces,
      {},
    );
    expect(decision.toRun).toEqual([]);
    expect(decision.skipped).toHaveLength(2);
  });

  test("an unregistered marketplace is still added", () => {
    const decision = decidePluginCommands([marketplaceAddCcSettings], [], [], {});
    expect(decision.toRun).toEqual([marketplaceAddCcSettings]);
    expect(decision.skipped).toEqual([]);
  });

  test("marketplace update always runs regardless of registration state", () => {
    const decision = decidePluginCommands([marketplaceUpdate], [], registeredMarketplaces, {});
    expect(decision.toRun).toEqual([marketplaceUpdate]);
    expect(decision.skipped).toEqual([]);
  });

  test("2 and 7. a stale installed version is updated, not skipped or reinstalled", () => {
    const installed: ParsedPluginEntry[] = [
      { id: "compaction-trigger@cc-settings", version: "0.2.0", enabled: true },
    ];
    const decision = decidePluginCommands(
      [installCompactionTrigger],
      installed,
      registeredMarketplaces,
      { "compaction-trigger@cc-settings": "0.3.0" },
    );
    expect(decision.toRun).toEqual([["plugin", "update", "compaction-trigger@cc-settings"]]);
    expect(decision.skipped).toEqual([]);
  });

  test("a current installed version is skipped", () => {
    const installed: ParsedPluginEntry[] = [
      { id: "compaction-trigger@cc-settings", version: "0.3.0", enabled: true },
    ];
    const decision = decidePluginCommands(
      [installCompactionTrigger],
      installed,
      registeredMarketplaces,
      { "compaction-trigger@cc-settings": "0.3.0" },
    );
    expect(decision.toRun).toEqual([]);
    expect(decision.skipped).toHaveLength(1);
  });

  test("3. an installed-but-disabled plugin is not skipped", () => {
    const installed: ParsedPluginEntry[] = [
      { id: "compaction-trigger@cc-settings", version: "0.3.0", enabled: false },
    ];
    const decision = decidePluginCommands(
      [installCompactionTrigger],
      installed,
      registeredMarketplaces,
      { "compaction-trigger@cc-settings": "0.3.0" },
    );
    expect(decision.toRun).toEqual([installCompactionTrigger]);
    expect(decision.skipped).toEqual([]);
  });

  test("4. setup never installs fast-jev-compaction or engine-jev", () => {
    expect(PLUGIN_INSTALL_COMMANDS.some((args) => args.includes(FAST_JEV_PLUGIN_ID))).toBe(false);
    expect(PLUGIN_INSTALL_COMMANDS.some((args) => args.includes(ENGINE_JEV_PLUGIN_ID))).toBe(false);
    expect(PLUGIN_INSTALL_COMMANDS.some((args) => args[1] === "enable")).toBe(false);
  });

  test("5. a failed plugin list skips nothing and runs every command", () => {
    const decision = decidePluginCommands(
      [
        marketplaceAddCcSettings,
        marketplaceUpdate,
        marketplaceAddFastJev,
        installCompactionTrigger,
      ],
      null,
      registeredMarketplaces,
      { "compaction-trigger@cc-settings": "0.3.0" },
    );
    expect(decision.toRun).toHaveLength(4);
    expect(decision.skipped).toEqual([]);
  });

  test("5. a failed marketplace list skips nothing and runs every command", () => {
    const installed: ParsedPluginEntry[] = [
      { id: "compaction-trigger@cc-settings", version: "0.3.0", enabled: true },
    ];
    const decision = decidePluginCommands(
      [marketplaceAddCcSettings, installCompactionTrigger],
      installed,
      null,
      { "compaction-trigger@cc-settings": "0.3.0" },
    );
    expect(decision.toRun).toHaveLength(2);
    expect(decision.skipped).toEqual([]);
  });
});

describe("marketplaceCloneMatchesSource", () => {
  type PluginName = "compaction-trigger" | "context-report" | "drift-fuse";

  async function sourceWith(versions: Partial<Record<PluginName, string>>) {
    const dir = await mkdtemp(join(tmpdir(), "cc-mkt-src-"));
    for (const [name, version] of Object.entries(versions)) {
      const manifestDir = join(dir, "plugins", name, ".claude-plugin");
      await mkdir(manifestDir, { recursive: true });
      await writeFile(join(manifestDir, "plugin.json"), JSON.stringify({ name, version }));
    }
    return dir;
  }

  function git(dir: string, ...args: string[]) {
    const result = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
      cwd: dir,
      env: { ...process.env, ...GIT_ISOLATION_ENV },
      stderr: "pipe",
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  }
  const offeredAll = {
    "compaction-trigger": "0.3.0",
    "context-report": "0.1.0",
    "drift-fuse": "0.1.1",
  };

  test("require one canonical Engine marketplace and its actual origin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "engine-marketplace-"));
    const entry = { name: "cc-settings", repo: "darkroomengineering/engine", installLocation: dir };
    try {
      git(dir, "init", "-q");
      git(dir, "remote", "add", "origin", "https://github.com/darkroomengineering/cc-settings.git");
      expect(await engineMarketplaceVerified([entry])).toBe(false);
      git(dir, "remote", "set-url", "origin", "https://github.com/darkroomengineering/engine.git");
      expect(await engineMarketplaceVerified([entry])).toBe(true);
      const nested = join(dir, "plugins");
      await mkdir(nested);
      expect(await engineMarketplaceVerified([{ ...entry, installLocation: nested }])).toBe(false);
      expect(await engineMarketplaceVerified([entry, entry])).toBe(false);
      expect(await engineMarketplaceVerified(null)).toBe(false);
      expect(await engineMarketplaceVerified([{ ...entry, repo: "other/engine" }])).toBe(false);
      git(dir, "remote", "set-url", "--add", "origin", "https://example.org/other");
      expect(await engineMarketplaceVerified([entry])).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("skips the refresh only when the clone holds the checkout's commit", async () => {
    const dir = await sourceWith(offeredAll);
    const clone = await mkdtemp(join(tmpdir(), "cc-mkt-clone-"));
    try {
      git(dir, "init", "-q");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "one");
      git(clone, "clone", "-q", dir, ".");
      expect(await marketplaceCloneMatchesSource(dir, offeredAll, clone)).toBe(true);

      // A skill rename lands without a plugin version bump.
      await writeFile(join(dir, "README.md"), "ship is now land");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "two");
      expect(await marketplaceCloneMatchesSource(dir, offeredAll, clone)).toBe(false);
      expect(await marketplaceCloneMatchesSource(dir, offeredAll)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(clone, { recursive: true, force: true });
    }
  });

  test("skips the refresh for a local unreleased commit when plugin versions match and clone holds origin/main", async () => {
    const remote = await sourceWith(offeredAll);
    const local = await mkdtemp(join(tmpdir(), "cc-mkt-local-"));
    const clone = await mkdtemp(join(tmpdir(), "cc-mkt-clone-"));
    try {
      git(remote, "init", "-q", "-b", "main");
      git(remote, "add", "-A");
      git(remote, "commit", "-qm", "base");
      git(local, "clone", "-q", remote, ".");
      git(clone, "clone", "-q", remote, ".");

      // Local unreleased branch commit with no plugin version bump: clone already holds origin/main.
      git(local, "checkout", "-qb", "perf/local-work");
      await writeFile(join(local, "README.md"), "local change");
      git(local, "add", "-A");
      git(local, "commit", "-qm", "local unreleased");
      expect(await marketplaceCloneMatchesSource(local, offeredAll, clone)).toBe(true);

      // If the local commit bumps a plugin version, refresh still runs.
      const manifestPath = join(
        local,
        "plugins",
        "compaction-trigger",
        ".claude-plugin",
        "plugin.json",
      );
      await writeFile(
        manifestPath,
        JSON.stringify({ name: "compaction-trigger", version: "0.4.0" }),
      );
      expect(await marketplaceCloneMatchesSource(local, offeredAll, clone)).toBe(false);
      await writeFile(
        manifestPath,
        JSON.stringify({ name: "compaction-trigger", version: "0.3.0" }),
      );

      // If origin/main advances beyond clone, both released main and a local branch based on it refresh.
      await writeFile(join(remote, "README.md"), "upstream main");
      git(remote, "add", "-A");
      git(remote, "commit", "-qm", "upstream main");
      git(local, "fetch", "-q", "origin");
      expect(await marketplaceCloneMatchesSource(local, offeredAll, clone)).toBe(false);
      git(local, "checkout", "-q", "main");
      git(local, "merge", "-q", "--ff-only", "origin/main");
      expect(await marketplaceCloneMatchesSource(local, offeredAll, clone)).toBe(false);
    } finally {
      await rm(remote, { recursive: true, force: true });
      await rm(local, { recursive: true, force: true });
      await rm(clone, { recursive: true, force: true });
    }
  });

  test("refreshes when the checkout ships a newer version or a plugin the clone lacks", async () => {
    const dir = await sourceWith({
      "compaction-trigger": "0.4.0",
      "context-report": "0.1.0",
      "drift-fuse": "0.1.1",
    });
    try {
      expect(
        await marketplaceCloneMatchesSource(dir, {
          "compaction-trigger": "0.3.0",
          "context-report": "0.1.0",
          "drift-fuse": "0.1.1",
        }),
      ).toBe(false);
      expect(
        await marketplaceCloneMatchesSource(dir, {
          "compaction-trigger": "0.4.0",
          "context-report": "0.1.0",
          "drift-fuse": null,
        }),
      ).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refreshes when the checkout's own manifest is unreadable", async () => {
    const dir = await sourceWith({ "compaction-trigger": "0.3.0", "context-report": "0.1.0" });
    try {
      expect(
        await marketplaceCloneMatchesSource(dir, {
          "compaction-trigger": "0.3.0",
          "context-report": "0.1.0",
          "drift-fuse": "0.1.1",
        }),
      ).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test("holds fast-jev-compaction and engine-jev off at user scope through the CLI, never by writing settings", async () => {
  const script = `
import { installPlugins } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/claude-install-settings.ts"))};
import { existsSync } from "node:fs";
import { CLAUDE_DIR } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/platform.ts"))};
Bun.which = () => "claude";
Bun.spawnSync = () => ({ stdout: Buffer.alloc(0) });
const commands = [];
Bun.spawn = ([, ...args]) => {
  commands.push(args);
  const out = args[1] === "list" ? '[{"id":"${FAST_JEV_PLUGIN_ID}","enabled":true},{"id":"${ENGINE_JEV_PLUGIN_ID}","enabled":true}]' : "[]";
  return {
    exitCode: 0,
    exited: Promise.resolve(0),
    kill() {},
    stdout: new Blob([args[2] === "list" ? "[]" : out]).stream(),
    stderr: new Blob().stream(),
  };
};
await installPlugins("full", false, { resolvedKey: null });
console.log(JSON.stringify({ commands, settingsWritten: existsSync(CLAUDE_DIR + "/settings.json") }));
`;
  const home = await mkdtemp(join(tmpdir(), "cc-plugin-hold-home-"));
  try {
    const result = await spawnCapture([process.execPath, "-e", script], {
      env: {
        HOME: home,
        USERPROFILE: home,
        CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1",
        CC_SETTINGS_SKIP_PLUGIN_INSTALL: undefined,
      },
    });
    expect(result.exit).toBe(0);
    const out = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
    expect(out.commands).toContainEqual([
      "plugin",
      "disable",
      FAST_JEV_PLUGIN_ID,
      "--scope",
      "user",
    ]);
    expect(out.commands).toContainEqual([
      "plugin",
      "disable",
      ENGINE_JEV_PLUGIN_ID,
      "--scope",
      "user",
    ]);
    expect(
      out.commands.some(
        (c: string[]) =>
          (c[1] === "install" || c[1] === "enable" || c[1] === "configure") &&
          c[2] === ENGINE_JEV_PLUGIN_ID,
      ),
    ).toBe(false);
    expect(out.settingsWritten).toBe(false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("a failed user-scope disable is reported, never summarized as native compaction", async () => {
  const script = `
import { installPlugins } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/claude-install-settings.ts"))};
Bun.which = () => "claude";
Bun.spawnSync = () => ({ stdout: Buffer.alloc(0) });
Bun.spawn = ([, ...args]) => {
  const failed = args[1] === "disable";
  const out = args[1] === "list" && args[2] !== "list" ? '[{"id":"${FAST_JEV_PLUGIN_ID}","enabled":true}]' : "[]";
  return {
    exitCode: failed ? 1 : 0,
    exited: Promise.resolve(failed ? 1 : 0),
    kill() {},
    stdout: new Blob([out]).stream(),
    stderr: new Blob([failed ? "boom" : ""]).stream(),
  };
};
await installPlugins("full", false, { resolvedKey: null });
`;
  const home = await mkdtemp(join(tmpdir(), "cc-plugin-hold-fail-home-"));
  try {
    const result = await spawnCapture([process.execPath, "-e", script], {
      env: {
        HOME: home,
        USERPROFILE: home,
        CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1",
        CC_SETTINGS_SKIP_PLUGIN_INSTALL: undefined,
      },
    });
    expect(result.exit).toBe(0);
    const output = result.stdout;
    expect(output).toContain("disabling it at user scope failed");
    expect(output).toContain("Compaction may send to api.typesafe.ai from every project");
    expect(output).not.toContain("Compaction stays native");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

describe("the TypeSafe key is stored only after fast-jev-compaction is held off", () => {
  // A dummy key: the fake CLI below never reaches a network or the real store.
  const DUMMY = "tsk-dummy-ordering-test";
  async function run(fail: { disable?: "always" | "never"; configure?: boolean; stderr?: string }) {
    const script = `
import { installPlugins } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/claude-install-settings.ts"))};
Bun.which = () => "claude";
Bun.spawnSync = () => ({ stdout: Buffer.alloc(0) });
const commands = [];
Bun.spawn = ([, ...args]) => {
  commands.push(args.join(" "));
  const failed =
    (args[1] === "disable" && ${JSON.stringify(fail.disable === "always")}) ||
    (args[1] === "configure" && ${JSON.stringify(!!fail.configure)});
  const out = args[1] === "list" && args[2] !== "list" ? '[{"id":"${FAST_JEV_PLUGIN_ID}","enabled":true}]' : "[]";
  return {
    exitCode: failed ? 1 : 0,
    exited: Promise.resolve(failed ? 1 : 0),
    kill() {},
    stdout: new Blob([out]).stream(),
    stderr: new Blob([failed ? ${JSON.stringify(fail.stderr ?? "boom")} : ""]).stream(),
  };
};
await installPlugins("full", false, { resolvedKey: { key: ${JSON.stringify(DUMMY)}, source: "flag" } });
console.log("COMMANDS " + JSON.stringify(commands));
`;
    const home = await mkdtemp(join(tmpdir(), "cc-plugin-key-order-home-"));
    try {
      const result = await spawnCapture([process.execPath, "-e", script], {
        env: {
          HOME: home,
          USERPROFILE: home,
          CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1",
          CC_SETTINGS_SKIP_PLUGIN_INSTALL: undefined,
        },
      });
      expect(result.exit).toBe(0);
      const line =
        result.stdout.split("\n").find((l) => l.startsWith("COMMANDS ")) ?? "COMMANDS []";
      const commands: string[] = JSON.parse(line.slice("COMMANDS ".length));
      const at = (prefix: string) => commands.findIndex((c) => c.startsWith(prefix));
      return { commands, at, output: result.stdout };
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  test("the user-scope disable runs before the key is configured", async () => {
    const { at } = await run({});
    expect(at(`plugin disable ${FAST_JEV_PLUGIN_ID}`)).toBeGreaterThanOrEqual(0);
    expect(at(`plugin configure ${FAST_JEV_PLUGIN_ID}`)).toBeGreaterThan(
      at(`plugin disable ${FAST_JEV_PLUGIN_ID}`),
    );
  });

  test("a failed disable stores no key in the plugin or settings env and says so", async () => {
    const { commands, output } = await run({ disable: "always" });
    expect(commands.some((c) => c.startsWith(`plugin configure ${FAST_JEV_PLUGIN_ID}`))).toBe(
      false,
    );
    expect(commands.some((c) => c.includes("apiKey="))).toBe(false);
    expect(output).toContain("Did not store the TypeSafe key");
    expect(output).not.toContain("Compaction stays native");
  });

  test("parsePluginListJson fails closed on malformed rows or invalid scope", () => {
    for (const rows of [[null], [{ id: 8 }], [{ id: "  " }], [{ id: "a@b", scope: null }]]) {
      expect(
        parsePluginListJson({
          kind: "exited",
          exitCode: 0,
          stdout: JSON.stringify(rows),
          stderr: "",
        }),
      ).toBeNull();
    }
  });

  test("non-canonical user-scope sender IDs are disabled and a failed hold-off never persists TYPESAFE_API_KEY", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-plugin-noncanon-home-"));
    const settingsPath = join(home, ".claude", "settings.json");
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(settingsPath, JSON.stringify({ env: {} }));
    const script = `
import { installPlugins } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/claude-install-settings.ts"))};
Bun.which = () => "claude";
Bun.spawnSync = () => ({ stdout: Buffer.alloc(0) });
const commands = [];
Bun.spawn = ([, ...args]) => {
  commands.push(args.join(" "));
  if (args[1] === "list" && args[2] !== "list") {
    const out = JSON.stringify([
      { id: "fast-jev-compaction@other", enabled: true },
      { id: "engine-jev@other", enabled: true },
    ]);
    return { exitCode: 0, exited: Promise.resolve(0), kill() {}, stdout: new Blob([out]).stream(), stderr: new Blob().stream() };
  }
  const failDisable = args[1] === "disable" && args[2] === "fast-jev-compaction@other";
  return {
    exitCode: failDisable ? 1 : 0,
    exited: Promise.resolve(failDisable ? 1 : 0),
    kill() {},
    stdout: new Blob(["[]"]).stream(),
    stderr: new Blob([failDisable ? "refused" : ""]).stream(),
  };
};
await installPlugins("full", false, { resolvedKey: { key: "tsk-dummy-fail-closed", source: "flag" } });
console.log("COMMANDS " + JSON.stringify(commands));
`;
    try {
      const result = await spawnCapture([process.execPath, "-e", script], {
        env: {
          HOME: home,
          USERPROFILE: home,
          CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1",
          CC_SETTINGS_SKIP_PLUGIN_INSTALL: undefined,
        },
      });
      expect(result.exit).toBe(0);
      const line =
        result.stdout.split("\n").find((l) => l.startsWith("COMMANDS ")) ?? "COMMANDS []";
      const commands: string[] = JSON.parse(line.slice("COMMANDS ".length));
      expect(commands).toContain("plugin disable fast-jev-compaction@other --scope user");
      expect(commands).toContain("plugin disable engine-jev@other --scope user");
      const saved = JSON.parse(await Bun.file(settingsPath).text()) as {
        env?: Record<string, unknown>;
      };
      expect(saved.env?.TYPESAFE_API_KEY).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("unreadable plugin inventory or failed engine-jev disable never persists TYPESAFE_API_KEY", async () => {
    for (const mode of ["unreadable-inventory", "failed-engine-jev-disable"] as const) {
      const home = await mkdtemp(join(tmpdir(), `cc-plugin-${mode}-`));
      const settingsPath = join(home, ".claude", "settings.json");
      await mkdir(join(home, ".claude"), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({ env: {} }));
      const script = `
import { installPlugins } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/claude-install-settings.ts"))};
Bun.which = () => "claude";
Bun.spawnSync = () => ({ stdout: Buffer.alloc(0) });
const mode = ${JSON.stringify(mode)};
Bun.spawn = ([, ...args]) => {
  if (args[1] === "list" && args[2] !== "list") {
    if (mode === "unreadable-inventory") {
      return { exitCode: 1, exited: Promise.resolve(1), kill() {}, stdout: new Blob([""]).stream(), stderr: new Blob(["probe failed"]).stream() };
    }
    const out = JSON.stringify([{ id: ${JSON.stringify(ENGINE_JEV_PLUGIN_ID)}, enabled: true }]);
    return { exitCode: 0, exited: Promise.resolve(0), kill() {}, stdout: new Blob([out]).stream(), stderr: new Blob().stream() };
  }
  const failEngineDisable = mode === "failed-engine-jev-disable" && args[1] === "disable" && args[2] === ${JSON.stringify(ENGINE_JEV_PLUGIN_ID)};
  return {
    exitCode: failEngineDisable ? 1 : 0,
    exited: Promise.resolve(failEngineDisable ? 1 : 0),
    kill() {},
    stdout: new Blob(["[]"]).stream(),
    stderr: new Blob([failEngineDisable ? "disable failed" : ""]).stream(),
  };
};
await installPlugins("full", false, { resolvedKey: { key: "tsk-dummy-withheld", source: "flag" } });
`;
      try {
        const result = await spawnCapture([process.execPath, "-e", script], {
          env: {
            HOME: home,
            USERPROFILE: home,
            CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1",
            CC_SETTINGS_SKIP_PLUGIN_INSTALL: undefined,
          },
        });
        expect(result.exit).toBe(0);
        expect(result.stdout).toContain("Did not store the TypeSafe key in settings env");
        const saved = JSON.parse(await Bun.file(settingsPath).text()) as {
          env?: Record<string, unknown>;
        };
        expect(saved.env?.TYPESAFE_API_KEY).toBeUndefined();
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }
  });

  test("a failed configure's output is redacted before it is cut to length", async () => {
    // The key straddles the 300-character cut, so truncating first would leave
    // its prefix in the warning.
    const { output } = await run({ configure: true, stderr: `${"x".repeat(290)}${DUMMY}` });
    expect(output).toContain("Did not store the TypeSafe key");
    expect(output).not.toContain(DUMMY.slice(0, 8));
  });

  test("a failed configure stores no key and runs no keyed install", async () => {
    const { commands, output } = await run({ configure: true });
    expect(commands.some((c) => c.startsWith(`plugin configure ${FAST_JEV_PLUGIN_ID}`))).toBe(true);
    expect(commands.some((c) => c.includes("apiKey="))).toBe(false);
    expect(commands.some((c) => c.includes(DUMMY))).toBe(false);
    expect(output).toContain("Did not store the TypeSafe key");
    expect(output).not.toContain(DUMMY);
  });
});

// Setup can be killed inside any `claude plugin` command. The fake CLI below
// keeps user-scope plugin state in a file the way Claude Code does: `install`
// enables at the scope it installs to, `disable --scope user` turns it off.
// Setup is killed inside each command in turn, after the command's effect,
// and the recorded effects must never install or enable fast-jev-compaction or
// engine-jev at user scope, or store a key in fast-jev-compaction while it is on.
describe("an interrupted setup never turns fast-jev-compaction or engine-jev on", () => {
  interface Scenario {
    name: string;
    installed: boolean;
    enabled: boolean;
    engineInstalled?: boolean;
    engineEnabled?: boolean;
    key: { key: string; source: "flag" | "settings" } | null;
  }
  // Dummy keys: the fake CLI never reaches a network or the real store.
  const scenarios: Scenario[] = [
    {
      name: "fresh machine, key already in settings env",
      installed: false,
      enabled: false,
      key: { key: "tsk-dummy-existing", source: "settings" },
    },
    {
      name: "fresh machine, new key by flag",
      installed: false,
      enabled: false,
      key: { key: "tsk-dummy-flag", source: "flag" },
    },
    {
      name: "earlier install held off, key stored, new key by flag",
      installed: true,
      enabled: false,
      key: { key: "tsk-dummy-flag", source: "flag" },
    },
    {
      name: "earlier install left on at user scope",
      installed: true,
      enabled: true,
      key: { key: "tsk-dummy-existing", source: "settings" },
    },
    {
      name: "engine-jev left enabled at user scope",
      installed: false,
      enabled: false,
      engineInstalled: true,
      engineEnabled: true,
      key: { key: "tsk-dummy-flag", source: "flag" },
    },
  ];

  async function run(s: Scenario, killAt: number | null) {
    const home = await mkdtemp(join(tmpdir(), "cc-plugin-interrupt-home-"));
    const stateFile = join(home, "fake-cli-state.json");
    const script = `
import { readFileSync, writeFileSync } from "node:fs";
import { installPlugins } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/claude-install-settings.ts"))};
Bun.which = () => "claude";
Bun.spawnSync = () => ({ stdout: Buffer.alloc(0) });
const file = ${JSON.stringify(stateFile)};
const FAST = ${JSON.stringify(FAST_JEV_PLUGIN_ID)};
const ENGINE = ${JSON.stringify(ENGINE_JEV_PLUGIN_ID)};
const killAt = ${JSON.stringify(killAt)};
const PINNED = ${JSON.stringify(UPSTREAM_PINNED_SHA)};
// A verified Engine marketplace, so the cc-settings update and installs run.
const marketplaces = JSON.stringify([
  { name: "cc-settings", repo: "darkroomengineering/engine", installLocation: "/fake/cc-settings" },
  { name: "fast-jev-compaction", repo: "tamaratran/fast-jev-compaction", installLocation: "/fake/fast-jev" },
]);
const gitReply = (args) =>
  args.includes("--is-inside-work-tree") ? "true\\n"
  : args.includes("get-url") ? "https://github.com/darkroomengineering/engine.git\\n"
  : args.includes("HEAD") ? PINNED + "\\n"
  : "";
let n = 0;
Bun.spawn = ([bin, ...args]) => {
  if (bin === "git") {
    return {
      exitCode: 0,
      exited: Promise.resolve(0),
      kill() {},
      stdout: new Blob([gitReply(args)]).stream(),
      stderr: new Blob().stream(),
    };
  }
  const st = JSON.parse(readFileSync(file, "utf8"));
  n++;
  st.commands.push(args.join(" "));
  let out = "";
  let code = 0;
  const [, verb, id] = args;
  const scope = args.includes("--scope") ? args[args.indexOf("--scope") + 1] : "user";
  if (verb === "list") out = "[]";
  else if (verb === "marketplace") out = args[2] === "list" ? marketplaces : "";
  if (verb === "list" && args[0] === "plugin")
    out = JSON.stringify(st.installed.map((p) => ({ id: p, enabled: st.user[p] === true })));
  if (verb === "install" || verb === "enable") {
    if (!st.installed.includes(id)) st.installed.push(id);
    if (id === ENGINE) st.violations.push("engine-jev touched by: " + args.join(" "));
    if (scope === "user") {
      st.user[id] = true;
      if (id === FAST || id === ENGINE) st.violations.push("enabled at user scope by: " + args.join(" "));
    }
  } else if (verb === "disable") {
    if (st.installed.includes(id)) { if (scope === "user") st.user[id] = false; }
    else code = 1;
  } else if (verb === "configure") {
    if (id === ENGINE) st.violations.push("key configured on engine-jev");
    if (st.user[FAST] === true) st.violations.push("key stored while enabled at user scope");
  }
  writeFileSync(file, JSON.stringify(st));
  if (killAt === n) process.exit(137);
  return {
    exitCode: code,
    exited: Promise.resolve(code),
    kill() {},
    stdout: new Blob([out]).stream(),
    stderr: new Blob([code ? "not installed" : ""]).stream(),
  };
};
await installPlugins("full", false, { resolvedKey: ${JSON.stringify(s.key)} });
`;
    try {
      const initialInstalled = [
        ...(s.installed ? [FAST_JEV_PLUGIN_ID] : []),
        ...(s.engineInstalled ? [ENGINE_JEV_PLUGIN_ID] : []),
      ];
      const initialUser: Record<string, boolean> = {};
      if (s.installed) initialUser[FAST_JEV_PLUGIN_ID] = s.enabled;
      if (s.engineInstalled) initialUser[ENGINE_JEV_PLUGIN_ID] = s.engineEnabled === true;
      await writeFile(
        stateFile,
        JSON.stringify({
          installed: initialInstalled,
          user: initialUser,
          commands: [],
          violations: [],
        }),
      );
      const result = await spawnCapture([process.execPath, "-e", script], {
        env: {
          HOME: home,
          USERPROFILE: home,
          CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1",
          CC_SETTINGS_SKIP_PLUGIN_INSTALL: undefined,
          TYPESAFE_API_KEY: undefined,
        },
      });
      const state = JSON.parse(await Bun.file(stateFile).text()) as {
        installed: string[];
        user: Record<string, boolean>;
        commands: string[];
        violations: string[];
      };
      return { exit: result.exit, ...state };
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  for (const s of scenarios) {
    test(
      s.name,
      async () => {
        const full = await run(s, null);
        expect(full.exit).toBe(0);
        expect(full.violations).toEqual([]);
        // Setup touches only user scope; a project's own choice is never written.
        expect(full.commands.filter((c) => /--scope (project|local)/.test(c))).toEqual([]);
        // The Engine marketplace verified, so the interruptions below also land
        // inside its refresh and plugin installs.
        expect(full.commands).toContain("plugin marketplace update cc-settings");
        expect(full.commands).toContain("plugin install compaction-trigger@cc-settings");
        expect(full.commands).toContain("plugin install drift-fuse@cc-settings");
        if (s.installed) expect(full.user[FAST_JEV_PLUGIN_ID]).toBe(false);
        else expect(full.user[FAST_JEV_PLUGIN_ID]).toBeUndefined();
        if (s.engineInstalled) expect(full.user[ENGINE_JEV_PLUGIN_ID]).toBe(false);
        else {
          expect(full.installed).not.toContain(ENGINE_JEV_PLUGIN_ID);
          expect(full.user[ENGINE_JEV_PLUGIN_ID]).toBeUndefined();
        }
        // Kill setup inside each command in turn.
        for (let k = 1; k <= full.commands.length; k++) {
          const cut = await run(s, k);
          expect(cut.exit).toBe(137);
          expect({ k, violations: cut.violations }).toEqual({ k, violations: [] });
          // Never turned on; only an install that was already on can still be on.
          expect({ k, on: cut.user[FAST_JEV_PLUGIN_ID] === true }).toEqual({
            k,
            on: s.enabled && cut.user[FAST_JEV_PLUGIN_ID] === true,
          });
          expect({ k, engineOn: cut.user[ENGINE_JEV_PLUGIN_ID] === true }).toEqual({
            k,
            engineOn: s.engineEnabled === true && cut.user[ENGINE_JEV_PLUGIN_ID] === true,
          });
          if (!s.engineInstalled) {
            expect(cut.installed).not.toContain(ENGINE_JEV_PLUGIN_ID);
          }
        }
      },
      60_000,
    );
  }
});

describe("any user-scope fast-jev-compaction entry not explicitly off is held off", () => {
  const cases: [string, unknown[]][] = [
    ["an enabled entry after a disabled one", [{ enabled: false }, { enabled: true }]],
    ["an entry without an enabled field", [{}]],
  ];
  for (const [name, entries] of cases) {
    test(name, async () => {
      const list = JSON.stringify(
        entries.map((e) => ({ id: FAST_JEV_PLUGIN_ID, ...(e as object) })),
      );
      const script = `
import { installPlugins } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/claude-install-settings.ts"))};
Bun.which = () => "claude";
Bun.spawnSync = () => ({ stdout: Buffer.alloc(0) });
const commands = [];
Bun.spawn = ([, ...args]) => {
  commands.push(args.join(" "));
  const out = args[1] === "list" ? ${JSON.stringify(list)} : "[]";
  return {
    exitCode: 0,
    exited: Promise.resolve(0),
    kill() {},
    stdout: new Blob([out]).stream(),
    stderr: new Blob().stream(),
  };
};
await installPlugins("full", false, { resolvedKey: { key: "tsk-dummy-mask", source: "flag" } });
console.log("COMMANDS " + JSON.stringify(commands));
`;
      const home = await mkdtemp(join(tmpdir(), "cc-plugin-mask-home-"));
      try {
        const result = await spawnCapture([process.execPath, "-e", script], {
          env: {
            HOME: home,
            USERPROFILE: home,
            CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1",
            CC_SETTINGS_SKIP_PLUGIN_INSTALL: undefined,
          },
        });
        expect(result.exit).toBe(0);
        const line =
          result.stdout.split("\n").find((l) => l.startsWith("COMMANDS ")) ?? "COMMANDS []";
        const commands: string[] = JSON.parse(line.slice("COMMANDS ".length));
        const disable = commands.indexOf(`plugin disable ${FAST_JEV_PLUGIN_ID} --scope user`);
        const configure = commands.findIndex((c) =>
          c.startsWith(`plugin configure ${FAST_JEV_PLUGIN_ID}`),
        );
        expect(disable).toBeGreaterThanOrEqual(0);
        expect(configure).toBeGreaterThan(disable);
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
  }
});

describe("the fast-jev-compaction checkout is checked before any project installs it", () => {
  async function run(
    head: string | null,
    opts: { listedOnlyAfterAdd?: boolean; pluginProbeFails?: boolean } = {},
  ): Promise<string> {
    const script = `
import { installPlugins } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/claude-install-settings.ts"))};
Bun.which = () => "claude";
Bun.spawnSync = () => ({ stdout: Buffer.alloc(0) });
const marketplaces = JSON.stringify([
  { name: "fast-jev-compaction", repo: "tamaratran/fast-jev-compaction", installLocation: "/fake/fast-jev" },
]);
let marketplaceLists = 0;
Bun.spawn = ([bin, ...args]) => {
  let code = 0;
  let out = "[]";
  if (bin === "git") {
    out = ${JSON.stringify(head === null ? "" : `${head}\n`)};
    code = ${head === null ? 1 : 0};
  } else if (args[1] === "marketplace" && args[2] === "list") {
    marketplaceLists++;
    out = ${JSON.stringify(!!opts.listedOnlyAfterAdd)} && marketplaceLists === 1 ? "[]" : marketplaces;
  } else if (args[1] === "list" && ${JSON.stringify(!!opts.pluginProbeFails)}) {
    code = 1;
    out = "";
  }
  return {
    exitCode: code,
    exited: Promise.resolve(code),
    kill() {},
    stdout: new Blob([out]).stream(),
    stderr: new Blob().stream(),
  };
};
await installPlugins("full", false, { resolvedKey: null });
`;
    const home = await mkdtemp(join(tmpdir(), "cc-plugin-checkout-home-"));
    try {
      const result = await spawnCapture([process.execPath, "-e", script], {
        env: {
          HOME: home,
          USERPROFILE: home,
          CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1",
          CC_SETTINGS_SKIP_PLUGIN_INSTALL: undefined,
          NO_COLOR: "1",
        },
      });
      expect(result.exit).toBe(0);
      return result.stdout;
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  test("warns when the plugin is not installed and the checkout is unreviewed", async () => {
    expect(await run("0".repeat(40))).toContain("not the reviewed");
  });

  test("stays quiet at the reviewed commit", async () => {
    const output = await run(UPSTREAM_PINNED_SHA);
    expect(output).not.toContain("not the reviewed");
    expect(output).not.toContain("Could not verify");
  });

  test("checks a marketplace registered by this run, even when the plugin probe fails", async () => {
    const output = await run("0".repeat(40), { listedOnlyAfterAdd: true, pluginProbeFails: true });
    expect(output).toContain("not the reviewed");
  });

  test("warns when the checkout's revision cannot be read", async () => {
    expect(await run(null)).toContain(
      "Could not verify the fast-jev-compaction marketplace checkout",
    );
  });

  test("skips the second marketplace list probe when no marketplace add ran", async () => {
    const script = `
import { installPlugins } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/claude-install-settings.ts"))};
Bun.which = () => "claude";
Bun.spawnSync = () => ({ stdout: Buffer.alloc(0) });
const marketplaces = JSON.stringify([
  { name: "cc-settings", repo: "darkroomengineering/engine", installLocation: "/fake/cc-settings" },
  { name: "fast-jev-compaction", repo: "tamaratran/fast-jev-compaction", installLocation: "/fake/fast-jev" },
]);
const commands = [];
Bun.spawn = ([bin, ...args]) => {
  if (bin === "git") {
    const out = args.includes("--is-inside-work-tree")
      ? "true\\n"
      : args.includes("get-url")
        ? "https://github.com/darkroomengineering/engine.git\\n"
        : ${JSON.stringify(`${UPSTREAM_PINNED_SHA}\n`)};
    return { exitCode: 0, exited: Promise.resolve(0), kill() {}, stdout: new Blob([out]).stream(), stderr: new Blob().stream() };
  }
  commands.push(args.join(" "));
  const out = args[1] === "marketplace" && args[2] === "list" ? marketplaces : "[]";
  return { exitCode: 0, exited: Promise.resolve(0), kill() {}, stdout: new Blob([out]).stream(), stderr: new Blob().stream() };
};
await installPlugins("full", false, { resolvedKey: null });
console.log("COMMANDS " + JSON.stringify(commands));
`;
    const home = await mkdtemp(join(tmpdir(), "cc-plugin-skip-relist-"));
    try {
      const result = await spawnCapture([process.execPath, "-e", script], {
        env: {
          HOME: home,
          USERPROFILE: home,
          CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1",
          CC_SETTINGS_SKIP_PLUGIN_INSTALL: undefined,
        },
      });
      expect(result.exit).toBe(0);
      const line =
        result.stdout.split("\n").find((l) => l.startsWith("COMMANDS ")) ?? "COMMANDS []";
      const commands: string[] = JSON.parse(line.slice("COMMANDS ".length));
      const marketplaceListCalls = commands.filter((c) => c === "plugin marketplace list --json");
      expect(marketplaceListCalls).toHaveLength(1);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("clears PROGRAMA_SURFACE_ID for claude plugin commands", async () => {
    const script = `
import { installPlugins } from ${JSON.stringify(resolve(import.meta.dir, "../src/lib/claude-install-settings.ts"))};
Bun.which = () => "claude";
Bun.spawnSync = () => ({ stdout: Buffer.alloc(0) });
const marketplaces = JSON.stringify([
  { name: "cc-settings", repo: "darkroomengineering/engine", installLocation: "/fake/cc-settings" },
  { name: "fast-jev-compaction", repo: "tamaratran/fast-jev-compaction", installLocation: "/fake/fast-jev" },
]);
const seenSurface = [];
Bun.spawn = ([bin, ...args], opts) => {
  if (bin === "git") {
    const out = args.includes("--is-inside-work-tree")
      ? "true\\n"
      : args.includes("get-url")
        ? "https://github.com/darkroomengineering/engine.git\\n"
        : ${JSON.stringify(`${UPSTREAM_PINNED_SHA}\n`)};
    return { exitCode: 0, exited: Promise.resolve(0), kill() {}, stdout: new Blob([out]).stream(), stderr: new Blob().stream() };
  }
  seenSurface.push((opts?.env ?? process.env).PROGRAMA_SURFACE_ID ?? "unset");
  const out = args[1] === "marketplace" && args[2] === "list" ? marketplaces : "[]";
  return { exitCode: 0, exited: Promise.resolve(0), kill() {}, stdout: new Blob([out]).stream(), stderr: new Blob().stream() };
};
await installPlugins("full", false, { resolvedKey: null });
console.log("DATA " + JSON.stringify({ seenSurface }));
`;
    const home = await mkdtemp(join(tmpdir(), "cc-plugin-surface-"));
    try {
      const result = await spawnCapture([process.execPath, "-e", script], {
        env: {
          HOME: home,
          USERPROFILE: home,
          PROGRAMA_SURFACE_ID: "surface-456",
          CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1",
          CC_SETTINGS_SKIP_PLUGIN_INSTALL: undefined,
        },
      });
      expect(result.exit).toBe(0);
      const line = result.stdout.split("\n").find((l) => l.startsWith("DATA ")) ?? "DATA {}";
      const data = JSON.parse(line.slice("DATA ".length)) as {
        seenSurface: string[];
      };
      expect(data.seenSurface.length).toBeGreaterThan(0);
      expect(data.seenSurface.every((v) => v === "unset")).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
