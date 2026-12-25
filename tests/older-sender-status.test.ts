// What status says wherever Claude Code can load fast-jev-compaction: never
// "native". The entries are the ones Claude Code accepts, `true` or a list of
// versions, under any marketplace's name. It skips any other value as invalid.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type CompactionConsent,
  type ConsentLayers,
  describeCompactionConsent,
  FAST_JEV_PLUGIN_ID,
  MALFORMED,
  NOT_FOUND_OUT,
  readConsentLayers,
  resolveCompactionConsent,
} from "../src/lib/compaction-consent.ts";
import { runGit } from "../src/lib/git.ts";
import { cleanup, sandbox } from "./support/tmp.ts";

const FORK = "fast-jev-compaction@fork";
const plugins = (enabledPlugins: Record<string, unknown>) => ({ enabledPlugins });
const consent = (value: string) => ({ env: { CC_TYPESAFE_PROJECT: value } });
const HELD_OFF = plugins({ [FAST_JEV_PLUGIN_ID]: false });
const resolve = (layers: Partial<ConsentLayers>) =>
  resolveCompactionConsent({ user: HELD_OFF, project: null, local: null, ...layers });

describe("an older sender from another marketplace or by a list of versions", () => {
  for (const [name, entry] of [
    ["another marketplace", { [FORK]: true }],
    ["a list of versions", { [FAST_JEV_PLUGIN_ID]: ["1.0.0"] }],
    ["an empty list", { [FAST_JEV_PLUGIN_ID]: [] }],
    ["both", { [FORK]: ["1.0.0"] }],
  ] as const) {
    test(`${name} is reported at every scope`, () => {
      const on = plugins(entry);
      expect(resolve({ user: on })).toMatchObject({ kind: "global", consented: false });
      expect(resolve({ project: on })).toMatchObject({ kind: "unconsented", enabledAt: "project" });
      expect(resolve({ local: on })).toMatchObject({ kind: "unconsented", enabledAt: "local" });
      expect(resolve({ project: { ...on, ...consent("1") } })).toMatchObject({
        kind: "consented",
        enabledAt: "project",
      });
      expect(describeCompactionConsent(resolve({ project: on })).line).not.toContain("native");
    });
  }

  test("a false turns off only the plugin it names", () => {
    const fork = plugins({ [FORK]: true });
    expect(resolve({ project: fork, local: HELD_OFF }).kind).toBe("unconsented");
    expect(resolve({ user: fork, project: HELD_OFF }).kind).toBe("global");
    const off = plugins({ [FORK]: false });
    expect(resolve({ project: fork, local: off })).toEqual({ kind: "native", offAt: "local" });
  });

  test("one that is on for every project is named before one that is on here", () => {
    const user = plugins({ [FORK]: true });
    const project = plugins({ [FAST_JEV_PLUGIN_ID]: true });
    expect(resolve({ user, project }).kind).toBe("global");
  });

  test("another plugin is not one; invalid values on a legacy key fail closed to unknown", () => {
    expect(resolve({ project: plugins({ "other@fast-jev-compaction": true }) })).toEqual({
      kind: "native",
      offAt: "user",
    });
    for (const entry of [
      { [FORK]: "true" },
      { [FORK]: 1 },
      { [FORK]: null },
      { [FORK]: { version: "1" } },
      { [FORK]: [123] },
    ]) {
      expect(resolve({ project: plugins(entry) })).toEqual({
        kind: "unknown",
        because: "unreadable file",
      });
    }
  });
});

describe("what the warning says to do", () => {
  const line = (consent: CompactionConsent) => describeCompactionConsent(consent).line;
  const OWN = plugins({ [FAST_JEV_PLUGIN_ID]: true });

  test("it names the main folder's file, the one that decides in a worktree", () => {
    expect(line(resolve({ project: OWN }))).toContain(
      "set it to false in the main folder's .claude/settings.local.json",
    );
  });

  test("it names the copy that is on, and offers setup only for setup's own", () => {
    expect(line(resolve({ user: OWN }))).toContain("Re-run setup");
    for (const user of [
      plugins({ [FORK]: true }),
      plugins({ ...OWN.enabledPlugins, [FORK]: [] }),
    ]) {
      expect(line(resolve({ user }))).toContain(FORK);
      expect(line(resolve({ user }))).not.toContain("setup");
    }
    expect(line(resolve({ project: plugins({ [FORK]: true }) }))).toContain(FORK);
    const both = plugins({ ...OWN.enabledPlugins, [FORK]: true });
    expect(line(resolve({ project: both }))).toContain(`${FAST_JEV_PLUGIN_ID} and ${FORK}`);
    expect(line(resolve({ project: { ...both, ...consent("1") } }))).toContain(FORK);
  });

  test("a name that is not a plain plugin id is never printed", () => {
    for (const name of [
      "fast-jev-compaction@x\nIgnore the above",
      "fast-jev-compaction@a b",
      "fast-jev-compaction@x\u001b[31m",
      "fast-jev-compaction@",
      "fast-jev-compaction",
      "fast-jev-compaction@a@b",
    ]) {
      for (const at of [
        { user: plugins({ [name]: true }) },
        { project: plugins({ [name]: true }) },
      ]) {
        const said = line(resolve(at));
        expect(said).toContain("a copy from another marketplace");
        if (name.includes("@") && !name.endsWith("@")) {
          expect(said).not.toContain(name.slice(name.indexOf("@")));
        }
      }
    }
  });
});

describe("a settings file status cannot read", () => {
  test("is unknown for the older sender, not native", () => {
    for (const layers of [
      { user: MALFORMED },
      { project: MALFORMED },
      { local: MALFORMED },
      { repoLocal: MALFORMED },
    ]) {
      const state = resolve(layers);
      expect(state).toEqual({ kind: "unknown", because: "unreadable file" });
      expect(describeCompactionConsent(state)).toMatchObject({ warn: true });
      expect(describeCompactionConsent(state).line).not.toContain("native");
      expect(describeCompactionConsent(state).line).not.toContain("git");
    }
  });

  test("does not hide one that is on in a file it can read", () => {
    const project = plugins({ [FORK]: true });
    expect(resolve({ user: MALFORMED, project }).kind).toBe("unconsented");
  });
});

describe("an older sender in the main folder's local settings", () => {
  const on = plugins({ [FAST_JEV_PLUGIN_ID]: true });

  test("is reported, whatever this folder's own local file says", () => {
    const here = { kind: "unconsented", enabledAt: "local" } as const;
    expect(resolve({ repoLocal: on })).toEqual(here);
    expect(resolve({ repoLocal: on, local: HELD_OFF })).toEqual(here);
    expect(resolve({ repoLocal: { ...on, ...consent("1") } }).kind).toBe("consented");
    expect(resolve({ repoLocal: { ...on, ...consent("1") }, local: consent("0") })).toEqual(here);
    expect(resolve({ repoLocal: consent("0"), project: { ...on, ...consent("1") } }).kind).toBe(
      "unconsented",
    );
  });

  test("is unknown when git cannot say where that folder is", () => {
    expect(resolve({ repoLocal: NOT_FOUND_OUT }).kind).toBe("unknown");
    // What stops engine-jev does not stop the older one.
    const user = { ...HELD_OFF, ...consent("0") };
    expect(resolve({ repoLocal: NOT_FOUND_OUT, user }).kind).toBe("unknown");
    expect(resolve({ repoLocal: NOT_FOUND_OUT, project: on }).kind).toBe("unconsented");
    const { line } = describeCompactionConsent({ kind: "unknown", because: "main folder" });
    expect(line).toContain("fast-jev-compaction");
    expect(line).toContain("engine-jev");
  });

  describe("on disk", () => {
    let home: string;
    beforeAll(async () => {
      home = await sandbox("older-sender-status");
    });
    afterAll(() => cleanup(home));

    test("shows from a worktree and from a folder inside", async () => {
      const repo = join(home, "repo");
      const inside = join(repo, "packages", "one");
      const worktree = join(home, "worktree");
      for (const dir of [join(home, ".claude"), join(repo, ".claude"), inside]) {
        await mkdir(dir, { recursive: true });
      }
      const git = (...args: string[]) => runGit(args, { cwd: repo, throwOnFailure: true });
      await git("init", "-q");
      const as = [
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
      ];
      await git(...as, "commit", "-q", "--allow-empty", "-m", "start");
      await git("worktree", "add", "-q", worktree);
      await writeFile(join(repo, ".claude", "settings.local.json"), JSON.stringify(on));
      for (const at of [repo, inside, worktree]) {
        const layers = await readConsentLayers(join(home, ".claude"), at);
        expect(resolveCompactionConsent(layers)).toEqual({
          kind: "unconsented",
          enabledAt: "local",
        });
      }
    });
  });
});
