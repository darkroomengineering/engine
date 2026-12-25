// What `setup --status` and the session banner say while engine-jev can send a
// project's conversation: never "native". Everything runs in disposable
// directories; the plugin itself is not loaded.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { maySend } from "../plugins/engine-jev/hooks/consent.ts";
import {
  describeCompactionConsent,
  ENGINE_JEV_PLUGIN_ID,
  FAST_JEV_PLUGIN_ID,
  hasLoadedLegacyPlugin,
  MALFORMED,
  NOT_FOUND_OUT,
  readConsentLayers,
  resolveCompactionConsent,
} from "../src/lib/compaction-consent.ts";
import { runGit } from "../src/lib/git.ts";
import { installPaths } from "../src/lib/platform.ts";
import { gatherStatus } from "../src/lib/status.ts";
import { confirmedFolder } from "./support/engine-jev.ts";
import { GIT_ISOLATION_ENV } from "./support/git.ts";
import { spawnCapture } from "./support/proc.ts";
import { cleanup, sandbox } from "./support/tmp.ts";

const enable = (value: unknown) => ({ enabledPlugins: { [ENGINE_JEV_PLUGIN_ID]: value } });
const consent = (value: unknown) => ({ env: { CC_TYPESAFE_PROJECT: value } });
const both = { ...enable(true), ...consent("1") };
const USER = { enabledPlugins: { [FAST_JEV_PLUGIN_ID]: false } };

describe("resolveCompactionConsent with engine-jev", () => {
  const at = (project: unknown, local: unknown = null, repoLocal: unknown = null, user = USER) =>
    resolveCompactionConsent({ user, project, local, repoLocal });

  test("a project that turned it on and consented is not native", () => {
    const inProject = { kind: "engine-jev", enabledAt: "project" } as const;
    const inLocal = { kind: "engine-jev", enabledAt: "local" } as const;
    expect(at(both)).toEqual(inProject);
    expect(at(enable(true), consent("1"))).toEqual(inProject);
    expect(at(consent("1"), enable(true))).toEqual(inLocal);
    expect(at(null, both)).toEqual(inLocal);
    // The main working tree's local settings count in a worktree.
    expect(at(null, null, both)).toEqual(inLocal);
    // A false an install wrote in user settings does not turn it off here.
    const installed = { enabledPlugins: { ...USER.enabledPlugins, [ENGINE_JEV_PLUGIN_ID]: false } };
    expect(at(both, null, null, installed)).toEqual(inProject);
  });

  test("half an approval, a local no or user settings alone leave it native", () => {
    const native = { kind: "native", offAt: "user" } as const;
    for (const project of [enable(true), consent("1"), { ...both, ...consent(1) }]) {
      expect(at(project)).toEqual(native);
    }
    expect(at(both, consent("0"))).toEqual(native);
    expect(at(both, enable(false))).toEqual(native);
    expect(at(both, both, consent("0"))).toEqual(native);
    const user = {
      ...USER,
      enabledPlugins: { ...USER.enabledPlugins, ...enable(true).enabledPlugins },
    };
    expect(at(null, null, null, { ...user, ...consent("1") })).toEqual(native);
  });

  test("a main folder git could not name leaves it unknown even when project sets engine-jev", () => {
    expect(at(null, null, NOT_FOUND_OUT)).toEqual({ kind: "unknown", because: "main folder" });
    expect(at(both, null, NOT_FOUND_OUT)).toEqual({ kind: "unknown", because: "main folder" });
    const { line, warn } = describeCompactionConsent({
      kind: "unknown",
      because: "main folder",
    });
    expect(line).toContain("unknown");
    expect(line).not.toContain("native");
    expect(warn).toBe(true);
  });

  test("a settings file that cannot be read stops it, and leaves fast-jev-compaction unknown", () => {
    const unknown = { kind: "unknown", because: "unreadable file" } as const;
    expect(at(MALFORMED)).toEqual(unknown);
    expect(at(both, MALFORMED)).toEqual(unknown);
    expect(at(both, null, MALFORMED)).toEqual(unknown);
    expect(at(MALFORMED, both)).toEqual(unknown);
    const broken = { user: MALFORMED, project: both, local: null };
    expect(resolveCompactionConsent(broken)).toEqual(unknown);
  });

  test("a refusal in user settings leaves it native, whatever the project says", () => {
    for (const value of ["0", "", 1, true, null]) {
      const user = { ...USER, ...consent(value) };
      expect(at(both, null, null, user)).toEqual({ kind: "native", offAt: "user" });
      // It does not stop fast-jev-compaction, which the main folder could turn on.
      expect(at(null, null, NOT_FOUND_OUT, user).kind).toBe("unknown");
    }
  });

  test("fast-jev-compaction being on at user scope is still reported as global", () => {
    const beside = { enabledPlugins: { [FAST_JEV_PLUGIN_ID]: true } };
    expect(at(both, null, null, beside).kind).toBe("global");
  });

  test("overlapping legacy + engine-jev or still-loaded legacy reports restart-required", () => {
    const overlap = {
      ...both,
      enabledPlugins: { ...both.enabledPlugins, [FAST_JEV_PLUGIN_ID]: true },
    };
    expect(at(overlap)).toEqual({
      kind: "restart-required",
      reason: "overlap",
      enabledAt: "project",
    });
    // Local disables legacy, but project still enables legacy while engine-jev is opted in:
    // engine-jev blocks until legacy is disabled in every scope and the session restarts.
    const localLegacyOff = { enabledPlugins: { [FAST_JEV_PLUGIN_ID]: false } };
    expect(at(overlap, localLegacyOff)).toEqual({
      kind: "restart-required",
      reason: "overlap",
      enabledAt: "project",
    });
    // Active session / plugin inventory still shows legacy loaded after settings disable it.
    expect(
      resolveCompactionConsent({
        user: USER,
        project: both,
        local: localLegacyOff,
        legacyInventory: hasLoadedLegacyPlugin([{ id: FAST_JEV_PLUGIN_ID, enabled: true }]),
      }),
    ).toEqual({
      kind: "restart-required",
      reason: "legacy-loaded",
      enabledAt: "project",
    });
    expect(
      resolveCompactionConsent({
        user: USER,
        project: null,
        local: localLegacyOff,
        legacyInventory: hasLoadedLegacyPlugin([{ name: "fast-jev-compaction", state: "enabled" }]),
      }),
    ).toEqual({
      kind: "restart-required",
      reason: "legacy-loaded",
    });
    // Non-canonical marketplace in inventory is detected as loaded.
    expect(hasLoadedLegacyPlugin([{ id: "fast-jev-compaction@fork", enabled: true }])).toBe(
      "loaded",
    );
    // Explicitly disabled entries report unloaded; projectPath filters unrelated projects.
    expect(hasLoadedLegacyPlugin([{ id: FAST_JEV_PLUGIN_ID, enabled: false }])).toBe("unloaded");
    expect(hasLoadedLegacyPlugin([{ name: "fast-jev-compaction", state: "disabled" }])).toBe(
      "unloaded",
    );
    expect(
      hasLoadedLegacyPlugin(
        [{ id: FAST_JEV_PLUGIN_ID, scope: "project", projectPath: "/other/repo", enabled: true }],
        "/my/repo",
      ),
    ).toBe("unloaded");
    expect(
      hasLoadedLegacyPlugin(
        [{ id: FAST_JEV_PLUGIN_ID, scope: "project", projectPath: "/my/repo", enabled: true }],
        "/my/repo/sub",
      ),
    ).toBe("loaded");
    // Null/undefined inventory, malformed rows, empty id/name, or null scope fail closed to unknown.
    expect(hasLoadedLegacyPlugin(null)).toBe("unknown");
    expect(hasLoadedLegacyPlugin(undefined)).toBe("unknown");
    expect(hasLoadedLegacyPlugin([null])).toBe("unknown");
    expect(hasLoadedLegacyPlugin([{ id: "  ", name: "" }])).toBe("unknown");
    expect(hasLoadedLegacyPlugin([{ id: FAST_JEV_PLUGIN_ID, scope: null, enabled: false }])).toBe(
      "unknown",
    );
    expect(
      resolveCompactionConsent({
        user: USER,
        project: both,
        local: localLegacyOff,
        legacyInventory: "unknown",
      }),
    ).toEqual({
      kind: "unknown",
      because: "plugin inventory",
    });
  });

  test("the line names where it sends, and is not a warning", () => {
    const { line, warn } = describeCompactionConsent({ kind: "engine-jev", enabledAt: "local" });
    expect(line).toContain("api.typesafe.ai");
    expect(line).toContain(".claude/settings.local.json");
    expect(line).not.toContain("native");
    // Status cannot see whether someone did, and does not say so.
    expect(line).toContain("only after Touch ID on this Mac");
    expect(line).not.toContain("confirmed");
    expect(warn).toBe(false);
  });
});

/** What one settings file can say. Undefined is no file. */
const STATES: Record<string, unknown> = {
  missing: undefined,
  broken: MALFORMED,
  empty: {},
  both,
  enabled: enable(true),
  "not enabled": enable(false),
  consented: consent("1"),
  refused: consent("0"),
  "wrong env": { ...enable(true), env: [] },
  "wrong plugins": { ...consent("1"), enabledPlugins: [] },
  key: { ...both, env: { ...both.env, typesafe_api_key: "" } },
  "legacy on": { ...both, enabledPlugins: { ...both.enabledPlugins, [FAST_JEV_PLUGIN_ID]: true } },
  "legacy from elsewhere": { enabledPlugins: { "fast-jev-compaction@other": ["1.0.0"] } },
};

/** Whether the plugin would send, on a Claude Code that has loaded these files, from a
 *  folder confirmed with Touch ID. */
async function pluginSends(files: { user: unknown; project: unknown; local: unknown }) {
  const paths: Record<string, unknown> = {
    "/home/.claude/settings.json": files.user,
    "/work/.claude/settings.json": files.project,
    "/work/.claude/settings.local.json": files.local,
  };
  const loaded: Record<string, unknown> = { ...files };
  const { kind } = await maySend({
    settings: {
      read: async ({ source }) => (loaded[source] === MALFORMED ? {} : (loaded[source] ?? {})),
    },
    session: {
      root: async () => "/work",
      repo: async () => null,
      info: async () => ({ dataRules: [] }),
    },
    fs: {
      stat: async (path) => {
        if (path === "/work" || path.endsWith("/.claude")) return { kind: "dir", realPath: path };
        if (paths[path] === undefined) throw new Error(`stat ${path} failed: ENOENT`);
        return { kind: "file", realPath: path };
      },
      read: async (path) => (paths[path] === MALFORMED ? "{" : JSON.stringify(paths[path])),
    },
    env: { get: async (name) => (name === "HOME" ? "/home" : undefined) },
    state: { get: async () => ({ value: [] }) },
    ...confirmedFolder("/work"),
  });
  return kind === "granted";
}

test("status says engine-jev can send exactly when the plugin's own check on the files allows it", async () => {
  let sending = 0;
  for (const [user, project, local] of Object.keys(STATES).flatMap((a) =>
    Object.keys(STATES).flatMap((b) => Object.keys(STATES).map((c) => [a, b, c] as const)),
  )) {
    const files = { user: STATES[user], project: STATES[project], local: STATES[local] };
    const sends = await pluginSends(files);
    const says = resolveCompactionConsent(files).kind === "engine-jev";
    expect(says, `user ${user}, project ${project}, local ${local}`).toBe(sends);
    if (sends) sending++;
  }
  // Both answers occur, so they do not agree by always refusing.
  expect(sending).toBeGreaterThan(10);
}, 30_000);

describe("on disk", () => {
  let home: string;
  let claudeDir: string;
  let project: string;
  const write = (dir: string, name: string, settings: object) =>
    writeFile(join(dir, ".claude", name), JSON.stringify(settings));

  beforeAll(async () => {
    home = await sandbox("engine-jev-status");
    claudeDir = join(home, ".claude");
    project = join(home, "work", "project");
    for (const dir of [claudeDir, join(project, ".claude")]) await mkdir(dir, { recursive: true });
    await write(home, "settings.json", USER);
    await write(project, "settings.json", both);
  });
  afterAll(() => cleanup(home));

  test("setup --status reports it without a warning, and checks plugin inventory when probed", async () => {
    const data = await gatherStatus(home, installPaths(claudeDir, home), "0.0.0", project);
    expect(data.compaction.consent).toEqual({ kind: "engine-jev", enabledAt: "project" });
    expect(data.warnings.some((w) => w.message.includes("engine-jev"))).toBe(false);

    // When plugin inventory still shows legacy enabled, setup --status reports restart-required.
    const withLoadedLegacy = await gatherStatus(
      home,
      installPaths(claudeDir, home),
      "0.0.0",
      project,
      async () => [{ id: FAST_JEV_PLUGIN_ID, scope: "user", enabled: true }],
    );
    expect(withLoadedLegacy.compaction.consent).toEqual({
      kind: "restart-required",
      reason: "legacy-loaded",
      enabledAt: "project",
    });
    expect(withLoadedLegacy.warnings.some((w) => w.message.includes("restart required"))).toBe(
      true,
    );

    // When plugin inventory probe fails or has malformed rows, setup --status fails closed to unknown.
    for (const bad of [null, [null]] as const) {
      const withFailedProbe = await gatherStatus(
        home,
        installPaths(claudeDir, home),
        "0.0.0",
        project,
        async () => bad,
      );
      expect(withFailedProbe.compaction.consent).toEqual({
        kind: "unknown",
        because: "plugin inventory",
      });
      expect(withFailedProbe.warnings.some((w) => w.message.includes("plugin inventory"))).toBe(
        true,
      );
    }
  });

  const banner = async (projectDir: string) => {
    const script = resolve(import.meta.dir, "..", "src", "scripts", "session-start.ts");
    const { stdout, exit } = await spawnCapture(["bun", "--no-env-file", script], {
      cwd: projectDir,
      env: {
        ...GIT_ISOLATION_ENV,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_PROJECT_DIR: projectDir,
        CC_SETTINGS_HOME: claudeDir,
        GH_CONFIG_DIR: join(home, "gh"),
      },
      stdin: JSON.stringify({ source: "startup" }),
    });
    expect(exit).toBe(0);
    return stdout;
  };

  test("the session banner announces engine-jev, warns on legacy-active and restart-required, and stays silent on native", async () => {
    expect(await banner(project)).toMatch(/^Compaction: engine-jev is on .*api\.typesafe\.ai/m);
    const other = join(home, "work", "other");
    await mkdir(join(other, ".claude"), { recursive: true });
    expect(await banner(other)).not.toContain("Compaction:");

    const legacyProject = join(home, "work", "legacy-active");
    await mkdir(join(legacyProject, ".claude"), { recursive: true });
    await write(legacyProject, "settings.json", {
      enabledPlugins: { [FAST_JEV_PLUGIN_ID]: true },
      env: { CC_TYPESAFE_PROJECT: "1" },
    });
    const legacyStatus = await gatherStatus(
      home,
      installPaths(claudeDir, home),
      "0.0.0",
      legacyProject,
    );
    expect(legacyStatus.compaction.consent).toEqual({ kind: "consented", enabledAt: "project" });
    expect(legacyStatus.warnings.some((w) => w.message.includes("legacy"))).toBe(true);
    expect(await banner(legacyProject)).toMatch(
      /^Compaction: legacy fast-jev-compaction is active/m,
    );

    const overlapProject = join(home, "work", "overlap");
    await mkdir(join(overlapProject, ".claude"), { recursive: true });
    await write(overlapProject, "settings.json", {
      enabledPlugins: { [FAST_JEV_PLUGIN_ID]: true, [ENGINE_JEV_PLUGIN_ID]: true },
      env: { CC_TYPESAFE_PROJECT: "1" },
    });
    const overlapStatus = await gatherStatus(
      home,
      installPaths(claudeDir, home),
      "0.0.0",
      overlapProject,
    );
    expect(overlapStatus.compaction.consent).toEqual({
      kind: "restart-required",
      reason: "overlap",
      enabledAt: "project",
    });
    expect(overlapStatus.warnings.some((w) => w.message.includes("restart required"))).toBe(true);
    expect(await banner(overlapProject)).toMatch(/^Compaction: restart required:/m);
  }, 30_000);

  test("a grant in the main tree's local settings shows from a folder inside it", async () => {
    const repo = join(home, "work", "repo");
    const inside = join(repo, "packages", "one");
    for (const dir of [join(repo, ".claude"), inside]) await mkdir(dir, { recursive: true });
    await runGit(["init", "-q"], { cwd: repo, throwOnFailure: true });
    await write(repo, "settings.local.json", both);
    const layers = await readConsentLayers(claudeDir, inside);
    expect(resolveCompactionConsent(layers)).toEqual({ kind: "engine-jev", enabledAt: "local" });
  });

  test("the user's own settings file is no project's approval, on the home folder or by a link", async () => {
    const own = join(home, "own");
    const linked = join(home, "work", "linked");
    for (const dir of [own, linked]) await mkdir(join(dir, ".claude"), { recursive: true });
    await write(own, "settings.json", { ...both, ...USER, ...enable(true) });
    await symlink(join(own, ".claude", "settings.json"), join(linked, ".claude", "settings.json"));
    for (const at of [own, linked]) {
      const layers = await readConsentLayers(join(own, ".claude"), at);
      expect(resolveCompactionConsent(layers).kind).toBe("native");
      // The same file is a project's when the user's is another one.
      const others = await readConsentLayers(claudeDir, at);
      expect(resolveCompactionConsent(others).kind).toBe("engine-jev");
    }
  });

  test("git failing inside a repository says unknown, in status and in the banner", async () => {
    const broken = join(home, "work", "broken");
    const inside = join(broken, "packages", "one");
    await mkdir(inside, { recursive: true });
    await writeFile(join(broken, ".git"), "gitdir: /nowhere/at/all\n");
    const data = await gatherStatus(home, installPaths(claudeDir, home), "0.0.0", inside);
    expect(data.compaction.consent).toEqual({ kind: "unknown", because: "main folder" });
    expect(await banner(inside)).toMatch(/^Compaction: unknown whether .*engine-jev can send/m);
    // Outside any repository there is no such file to miss.
    const loose = join(home, "work", "loose");
    await mkdir(loose, { recursive: true });
    const layers = await readConsentLayers(claudeDir, loose);
    expect(resolveCompactionConsent(layers)).toEqual({ kind: "native", offAt: "user" });
  }, 30_000);
});
