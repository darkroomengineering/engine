// What `setup --status` and the session banner say while engine-jev can send a
// project's conversation: never "native". Everything runs in disposable
// directories; the plugin itself is not loaded.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  describeCompactionConsent,
  ENGINE_JEV_PLUGIN_ID,
  FAST_JEV_PLUGIN_ID,
  MALFORMED,
  NOT_FOUND_OUT,
  readConsentLayers,
  resolveCompactionConsent,
} from "../src/lib/compaction-consent.ts";
import { runGit } from "../src/lib/git.ts";
import { installPaths } from "../src/lib/platform.ts";
import { gatherStatus } from "../src/lib/status.ts";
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
    for (const project of [enable(true), consent("1"), { ...both, ...consent(1) }, MALFORMED]) {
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

  test("a main folder git could not name leaves it unknown, unless the rest already sends", () => {
    expect(at(null, null, NOT_FOUND_OUT)).toEqual({ kind: "unknown" });
    expect(at(both, null, NOT_FOUND_OUT).kind).toBe("engine-jev");
    const { line, warn } = describeCompactionConsent({ kind: "unknown" });
    expect(line).toContain("unknown");
    expect(line).not.toContain("native");
    expect(warn).toBe(true);
  });

  test("fast-jev-compaction being on is still reported as itself", () => {
    const beside = { enabledPlugins: { [FAST_JEV_PLUGIN_ID]: true } };
    expect(at(both, null, null, beside).kind).toBe("global");
  });

  test("the line names where it sends, and is not a warning", () => {
    const { line, warn } = describeCompactionConsent({ kind: "engine-jev", enabledAt: "local" });
    expect(line).toContain("api.typesafe.ai");
    expect(line).toContain(".claude/settings.local.json");
    expect(line).not.toContain("native");
    expect(warn).toBe(false);
  });
});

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

  test("setup --status reports it without a warning", async () => {
    const data = await gatherStatus(home, installPaths(claudeDir, home), "0.0.0", project);
    expect(data.compaction.consent).toEqual({ kind: "engine-jev", enabledAt: "project" });
    expect(data.warnings.some((w) => w.message.includes("engine-jev"))).toBe(false);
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

  test("the session banner says it can send, and says nothing in a native project", async () => {
    expect(await banner(project)).toMatch(/^Compaction: engine-jev is on .*api\.typesafe\.ai/m);
    const other = join(home, "work", "other");
    await mkdir(join(other, ".claude"), { recursive: true });
    expect(await banner(other)).not.toContain("Compaction:");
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

  test("git failing inside a repository says unknown, in status and in the banner", async () => {
    const broken = join(home, "work", "broken");
    const inside = join(broken, "packages", "one");
    await mkdir(inside, { recursive: true });
    await writeFile(join(broken, ".git"), "gitdir: /nowhere/at/all\n");
    const data = await gatherStatus(home, installPaths(claudeDir, home), "0.0.0", inside);
    expect(data.compaction.consent).toEqual({ kind: "unknown" });
    expect(await banner(inside)).toMatch(/^Compaction: unknown whether engine-jev can send/m);
    // Outside any repository there is no such file to miss.
    const loose = join(home, "work", "loose");
    await mkdir(loose, { recursive: true });
    const layers = await readConsentLayers(claudeDir, loose);
    expect(resolveCompactionConsent(layers)).toEqual({ kind: "native", offAt: "user" });
  }, 30_000);
});
