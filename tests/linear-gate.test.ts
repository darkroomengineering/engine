// Linear Gate: a PR in a Linear-mapped repo must name an issue of that team.

import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  commitReminder,
  type GateDeps,
  gateReason,
  hasGitCommit,
  hasIssueId,
  LINEAR_NEGATIVE_CACHE_FILE,
  main,
  prCommands,
  readLinearMapWithNegativeCache,
  teamKeys,
} from "../src/hooks/linear-gate.ts";
import { captureIO, HookBlocked } from "../src/lib/hook-runtime.ts";
import type { LinearMap } from "../src/lib/knowledge-index.ts";
import { type LinearTarget, lookup } from "../src/lib/team-knowledge.ts";
import { git, GIT_ISOLATION_ENV, makeRepo } from "./support/git.ts";
import { prependTestPath } from "./support/portable-process.ts";
import { spawnCapture } from "./support/proc.ts";

const CWD = "/work/app";

interface FakeOpts {
  origin?: string;
  branch?: string;
  teams?: Record<string, LinearTarget | null> | null;
  map?: LinearMap | null;
  files?: Record<string, string>;
}

function fakeDeps(opts: FakeOpts = {}): GateDeps & { originCalls: string[] } {
  const originCalls: string[] = [];
  return {
    originCalls,
    origin: async (cwd) => {
      originCalls.push(cwd);
      return opts.origin ?? "git@github.com:darkroomengineering/app.git";
    },
    branch: async () => opts.branch ?? "feat/new-thing",
    readTeams: async () => (opts.teams === undefined ? null : opts.teams),
    readMap: async () =>
      opts.map === undefined
        ? { "darkroomengineering/app": { team: "OSS", project: "app-site" } }
        : opts.map,
    readText: async (path) => {
      const text = opts.files?.[path];
      if (text === undefined) throw new Error(`ENOENT ${path}`);
      return text;
    },
  };
}

describe("prCommands", () => {
  test.each([
    ["gh pr create --title X", { title: "X" }],
    ["gh pr create --title=X", { title: "X" }],
    ["gh pr create -t X", { title: "X" }],
    ["gh pr create -b 'Fixes OSS-1'", { body: "Fixes OSS-1" }],
    ["gh pr create --body=hi", { body: "hi" }],
    ["gh pr create -F notes.md", { bodyFile: "notes.md" }],
    ["gh pr create --body-file notes.md", { bodyFile: "notes.md" }],
    ["gh pr create -H oss-1-fix", { head: "oss-1-fix" }],
    ["gh pr create --head oss-1-fix", { head: "oss-1-fix" }],
    ["gh pr create -R o/r", { repo: "o/r" }],
    ["gh pr create --repo o/r", { repo: "o/r" }],
    ["gh pr create --fill", { fill: true }],
    ["gh pr create --fill-first", { fill: true }],
    ["CC_SKIP_LINEAR=1 gh pr create -t X", { skip: true, title: "X" }],
  ])("%s", (cmd, expected) => {
    const prs = prCommands(cmd);
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({ subcommand: "create", ...expected });
  });

  test("gh pr new is a create; gh pr edit is an edit", () => {
    expect(prCommands("gh pr new -t X")[0]?.subcommand).toBe("create");
    expect(prCommands("gh pr edit 3 --title X")[0]).toMatchObject({
      subcommand: "edit",
      title: "X",
    });
  });

  test("defaults: no fill, no skip", () => {
    expect(prCommands("gh pr create")[0]).toMatchObject({
      fill: false,
      skip: false,
    });
  });

  test.each([
    "gh pr list",
    "gh pr view 3",
    "gh issue create -t X",
    "git push",
    "echo gh pr create",
  ])("%s is not a gated command", (cmd) => expect(prCommands(cmd)).toEqual([]));

  test.each([
    "git push -u origin HEAD && gh pr create -t X",
    "printf body | gh pr create -t X -F -",
  ])("finds the create in %s", (cmd) => {
    expect(prCommands(cmd)).toMatchObject([{ subcommand: "create", title: "X" }]);
  });
});

describe("hasIssueId", () => {
  test.each(["Add hero (OSS-53)", "oss-53", "feat/oss-53-hero", "Fixes Oss-53."])(
    "%s names an OSS issue",
    (text) => expect(hasIssueId(text, "OSS")).toBe(true),
  );

  test.each([
    "Support UTF-8 filenames",
    "Bump to GPT-6",
    "Pin SHA-256 digest",
    "BOSS-5",
    "OSS53",
    "OSS-",
    "",
  ])("%s names no OSS issue", (text) => expect(hasIssueId(text, "OSS")).toBe(false));

  test("only the given team keys count", () => {
    expect(hasIssueId("Fixes WEB-12", "OSS")).toBe(false);
    expect(hasIssueId("Fixes WEB-12", "WEB")).toBe(true);
    expect(hasIssueId("Fixes WEB-12", ["OSS", "WEB"])).toBe(true);
    expect(hasIssueId("Support UTF-8", ["OSS", "WEB"])).toBe(false);
    expect(hasIssueId("Fixes WEB-12", [])).toBe(false);
  });
});

describe("teamKeys", () => {
  test("collects every team key from the teams file and the map, uppercased and deduped", () => {
    const teams = { "o/a": { team: "own" }, "o/b": null };
    const map: LinearMap = {
      "o/c": { team: "OSS", project: "c" },
      "o/d": { team: "DR", project: "d" },
      "o/e": null,
    };
    expect(teamKeys(teams, map).sort()).toEqual(["DR", "OSS", "OWN"]);
    expect(
      teamKeys(null, {
        "o/c": { team: "OSS", project: "c" },
        "o/f": { team: "oss", project: "f" },
      }),
    ).toEqual(["OSS"]);
    expect(teamKeys(null, null)).toEqual([]);
  });
});

describe("lookup", () => {
  const map: LinearMap = {
    "darkroomengineering/app": { team: "MAP", project: "p" },
    "darkroomengineering/none": null,
  };

  test("the teams file wins over the shared map", () => {
    const teams = { "darkroomengineering/app": { team: "OWN" } };
    expect(lookup("darkroomengineering/app", teams, map)).toEqual({
      team: "OWN",
      project: undefined,
    });
  });

  test("a null in the teams file wins over a map entry", () => {
    expect(lookup("darkroomengineering/app", { "darkroomengineering/app": null }, map)).toBeNull();
  });

  test("falls through to the map when the teams file lacks the repo", () => {
    expect(lookup("darkroomengineering/app", { "other/repo": { team: "X" } }, map)).toEqual({
      team: "MAP",
      project: "p",
    });
  });

  test("slug match is case-insensitive", () => {
    expect(lookup("DarkroomEngineering/APP", null, map)?.team).toBe("MAP");
  });

  test("null entry means no Linear; missing means unlisted", () => {
    expect(lookup("darkroomengineering/none", null, map)).toBeNull();
    expect(lookup("darkroomengineering/missing", null, map)).toBeUndefined();
    expect(lookup("darkroomengineering/app", null, null)).toBeUndefined();
  });
});

describe("gateReason", () => {
  test("blocks a PR with no issue, naming team, project and the escape hatch", async () => {
    const reason = await gateReason("gh pr create -t 'Add hero' -b 'New hero'", CWD, fakeDeps());
    expect(reason).toContain("darkroomengineering/app");
    expect(reason).toContain("team OSS");
    expect(reason).toContain("project app-site");
    expect(reason).toContain("CC_SKIP_LINEAR=1");
    expect(reason).not.toContain("--fill");
  });

  test("--fill with no issue blocks and says to drop --fill", async () => {
    const reason = await gateReason("gh pr create --fill", CWD, fakeDeps());
    expect(reason).toContain("Drop --fill");
  });

  test.each([
    ["title", "gh pr create -t 'Add hero (OSS-53)' -b x", {}],
    ["inline body", "gh pr create -t 'Add hero' -b 'Fixes OSS-53'", {}],
    ["--head branch", "gh pr create -t 'Add hero' -H oss-53-hero", {}],
    ["current branch", "gh pr create -t 'Add hero'", { branch: "feat/oss-53-hero" }],
    [
      "relative body file",
      "gh pr create -t 'Add hero' -F body.md",
      { files: { [join(CWD, "body.md")]: "Fixes OSS-53" } },
    ],
    [
      "absolute body file",
      "gh pr create -t 'Add hero' --body-file /tmp/b.md",
      { files: { "/tmp/b.md": "Fixes OSS-53" } },
    ],
  ] as [string, string, FakeOpts][])(
    "passes with the issue in the %s",
    async (_where, cmd, opts) => {
      expect(await gateReason(cmd, CWD, fakeDeps(opts))).toBeNull();
    },
  );

  test("an unreadable body file counts as empty, so the PR still blocks", async () => {
    expect(await gateReason("gh pr create -t 'Add hero' -F gone.md", CWD, fakeDeps())).toContain(
      "team OSS",
    );
  });

  test("--head overrides the current branch", async () => {
    const deps = fakeDeps({ branch: "oss-53-hero" });
    expect(await gateReason("gh pr create -t 'Add hero' -H feat/x", CWD, deps)).toContain(
      "team OSS",
    );
  });

  test.each([
    ["an unmapped repo", { origin: "https://github.com/someone/else.git" }],
    ["a null-mapped repo", { map: { "darkroomengineering/app": null } }],
    ["no teams file and no authorized map", { teams: null, map: null }],
    ["a non-GitHub origin", { origin: "git@gitlab.com:darkroomengineering/app.git" }],
  ] as [string, FakeOpts][])("passes for %s", async (_name, opts) => {
    expect(await gateReason("gh pr create -t 'Add hero'", CWD, fakeDeps(opts))).toBeNull();
  });

  test("an unrelated origin and a local opt-out need no shared project lookup", async () => {
    for (const opts of [
      { origin: "git@gitlab.com:darkroomengineering/app.git" },
      { teams: { "darkroomengineering/app": null } },
    ]) {
      const deps = fakeDeps(opts);
      deps.readMap = async () => {
        throw new Error("unexpected shared lookup");
      };
      expect(await gateReason("gh pr create -t x", CWD, deps)).toBeNull();
      expect(await commitReminder("git commit -m x", CWD, deps)).toBeNull();
    }
  });

  test("the teams file mapping applies when the map has nothing", async () => {
    const deps = fakeDeps({
      map: null,
      teams: { "darkroomengineering/app": { team: "WEB" } },
    });
    expect(await gateReason("gh pr create -t 'Add hero (OSS-1)'", CWD, deps)).toContain("team WEB");
  });

  test("CC_SKIP_LINEAR=1 passes a PR with no issue", async () => {
    expect(
      await gateReason("CC_SKIP_LINEAR=1 gh pr create -t 'Add hero'", CWD, fakeDeps()),
    ).toBeNull();
  });

  test("gh pr edit without a title passes; with a title it is gated", async () => {
    expect(await gateReason("gh pr edit 1 --body-file x", CWD, fakeDeps())).toBeNull();
    expect(await gateReason("gh pr edit 1 --title 'Rename'", CWD, fakeDeps())).toContain(
      "team OSS",
    );
    expect(await gateReason("gh pr edit 1 --title 'Rename (OSS-9)'", CWD, fakeDeps())).toBeNull();
  });

  test("-R owner/repo is used instead of the origin", async () => {
    const deps = fakeDeps({
      origin: "https://github.com/someone/unmapped.git",
      map: { "darkroomengineering/other": { team: "OTH", project: "o" } },
    });
    const reason = await gateReason("gh pr create -R darkroomengineering/other -t x", CWD, deps);
    expect(reason).toContain("darkroomengineering/other maps to Linear team OTH");
    expect(deps.originCalls).toEqual([]);
  });

  test("passes an issue of another team the map knows", async () => {
    const map: LinearMap = {
      "darkroomengineering/app": { team: "INC", project: "p" },
      "darkroomengineering/site": { team: "DR", project: "d" },
    };
    const deps = fakeDeps({ map, branch: "franco/dr-910-meeting-identity" });
    expect(await gateReason("gh pr create -t 'Meeting identity'", CWD, deps)).toBeNull();
    expect(
      await gateReason("gh pr create -t 'Meeting identity (DR-910)' -H feat/x", CWD, deps),
    ).toBeNull();
  });

  test("an ID whose key no known team uses still blocks", async () => {
    const map: LinearMap = { "darkroomengineering/app": { team: "INC", project: "p" } };
    const reason = await gateReason(
      "gh pr create -t 'Fixes WEB-12' -H feat/x",
      CWD,
      fakeDeps({ map }),
    );
    expect(reason).toContain("team INC");
  });

  test("a non-PR command never reads the mapping", async () => {
    const deps = fakeDeps();
    deps.readMap = async () => {
      throw new Error("must not read");
    };
    expect(await gateReason("gh pr list", CWD, deps)).toBeNull();
  });
});

describe("hasGitCommit", () => {
  test("finds git commit past global options and inside chains", () => {
    expect(hasGitCommit("git commit -m x")).toBe(true);
    expect(hasGitCommit("git -c user.name=a -C /repo commit -F msg")).toBe(true);
    expect(hasGitCommit("bun run lint && git commit -q -m 'feat: x'")).toBe(true);
  });

  test("ignores other git commands and the word commit elsewhere", () => {
    expect(hasGitCommit("git log --oneline")).toBe(false);
    expect(hasGitCommit("git commit-tree abc")).toBe(false);
    expect(hasGitCommit("echo 'git commit'")).toBe(false);
    expect(hasGitCommit("gh pr create -t commit")).toBe(false);
  });

  // A `<<` after `x[` or inside `((` may be a heredoc or a shift. Either way the
  // command after it is found: an apostrophe in a heredoc body hides nothing,
  // and neither does a shift read as a heredoc.
  test.each([
    "cat x[ <<EOF\nit's\nEOF\ngit commit -m x # '",
    "((cat <<EOF\nit's\nEOF\n) | wc -l)\ngit commit -m x # '",
    "(( x = 1 << 2 ))\ngit commit -m x",
  ])("finds git commit after an ambiguous <<: %j", (cmd) => {
    expect(hasGitCommit(cmd)).toBe(true);
  });
});

describe("prCommands after an ambiguous <<", () => {
  test.each([
    "cat x[ <<EOF\nit's\nEOF\ngh pr create -t X # '",
    "((cat <<EOF\nit's\nEOF\n) | wc -l)\ngh pr create -t X # '",
    "(( x = 1 << 2 ))\ngh pr create -t X",
  ])("%j", (cmd) => {
    expect(prCommands(cmd)).toMatchObject([{ subcommand: "create", title: "X" }]);
  });
});

describe("commitReminder", () => {
  test("reminds on a branch with no issue, naming the team and the start event", async () => {
    const text = await commitReminder("git commit -m x", CWD, fakeDeps());
    expect(text).toContain("feat/new-thing");
    expect(text).toContain("OSS");
    expect(text).toContain("event start");
    expect(text).toContain("not blocked");
  });

  test("passes a branch that names an issue of the mapped team", async () => {
    expect(
      await commitReminder("git commit -m x", CWD, fakeDeps({ branch: "feat/OSS-12-hero" })),
    ).toBeNull();
  });

  test("passes a branch that names an issue of another known team", async () => {
    const map: LinearMap = {
      "darkroomengineering/app": { team: "INC", project: "p" },
      "darkroomengineering/site": { team: "DR", project: "d" },
    };
    expect(
      await commitReminder(
        "git commit -m x",
        CWD,
        fakeDeps({ map, branch: "franco/dr-910-meeting-identity" }),
      ),
    ).toBeNull();
  });

  test("passes main, master and a detached HEAD", async () => {
    for (const branch of ["main", "master", ""]) {
      const deps = fakeDeps({ branch });
      deps.readMap = async () => {
        throw new Error("unexpected lookup for a branch without reminders");
      };
      expect(await commitReminder("git commit -m x", CWD, deps)).toBeNull();
    }
  });

  test("passes unmapped repos and repos mapped to null", async () => {
    expect(await commitReminder("git commit -m x", CWD, fakeDeps({ map: {} }))).toBeNull();
    expect(
      await commitReminder(
        "git commit -m x",
        CWD,
        fakeDeps({ teams: { "darkroomengineering/app": null } }),
      ),
    ).toBeNull();
  });

  test("a non-commit command never reads git", async () => {
    const deps = fakeDeps();
    expect(await commitReminder("git status", CWD, deps)).toBeNull();
    expect(deps.originCalls).toEqual([]);
  });
});

describe("linear-gate handler", () => {
  async function run(tool: string, command: unknown): Promise<string | null> {
    const io = captureIO(JSON.stringify({ tool_name: tool, cwd: CWD, tool_input: { command } }));
    try {
      await main(io);
      return null;
    } catch (err) {
      if (err instanceof HookBlocked) return err.reason;
      throw err;
    }
  }

  test("a combined command gets one current map, with no reuse across commands", async () => {
    const deps = fakeDeps({ branch: "feat/OSS-12" });
    let calls = 0;
    deps.readMap = async () => {
      calls++;
      return calls === 1 ? { "darkroomengineering/app": { team: "OSS", project: "p" } } : null;
    };
    const command = "git commit -m 'feat: hero' && gh pr create --title 'Hero (OSS-12)'";
    for (const count of [1, 2]) {
      const io = captureIO(
        JSON.stringify({ tool_name: "Bash", cwd: CWD, tool_input: { command } }),
      );
      await main(io, deps);
      expect(calls).toBe(count);
    }
  });

  test("ignores other tools, missing commands and commands without gh", async () => {
    expect(await run("Edit", "gh pr create -t x")).toBeNull();
    expect(await run("Bash", undefined)).toBeNull();
    expect(await run("Bash", "git push")).toBeNull();
  });

  test("a skipped create returns before reading any mapping", async () => {
    expect(await run("Bash", "CC_SKIP_LINEAR=1 gh pr create -t x")).toBeNull();
  });

  test("local teams + matching issue ID short-circuits commitReminder and gateReason without calling readMap", async () => {
    const teams = { "darkroomengineering/app": { team: "WEB" } };
    const noMapDeps = (opts: FakeOpts = {}) => {
      const deps = fakeDeps({ teams, ...opts });
      deps.readMap = async () => {
        throw new Error("readMap must not be called when local issue ID already matches");
      };
      return deps;
    };

    expect(
      await commitReminder("git commit -m 'feat: x'", CWD, noMapDeps({ branch: "feat/WEB-42-x" })),
    ).toBeNull();
    expect(
      await gateReason("gh pr create -t 'Fix (WEB-42)'", CWD, noMapDeps({ branch: "feat/other" })),
    ).toBeNull();
    expect(
      await gateReason("gh pr create -t 'Fix' -b 'Fixes WEB-42'", CWD, noMapDeps()),
    ).toBeNull();
    expect(
      await gateReason("gh pr create -t 'Fix'", CWD, noMapDeps({ branch: "feat/web-42-x" })),
    ).toBeNull();
    expect(
      await gateReason(
        "gh pr create -t 'Fix' -F body.md",
        CWD,
        noMapDeps({ files: { [join(CWD, "body.md")]: "Closes WEB-42" } }),
      ),
    ).toBeNull();

    // A branch naming a DIFFERENT team not in local teams still consults readMap so
    // cross-team issues from the shared map continue to pass.
    let mapCalled = false;
    const crossTeamDeps = fakeDeps({
      teams,
      branch: "feat/DR-77-cross-team",
      map: { "darkroomengineering/other": { team: "DR", project: "p" } },
    });
    const origReadMap = crossTeamDeps.readMap;
    crossTeamDeps.readMap = async () => {
      mapCalled = true;
      return origReadMap();
    };
    expect(await commitReminder("git commit -m x", CWD, crossTeamDeps)).toBeNull();
    expect(mapCalled).toBe(true);
  });

  test("offline/blackholed GH_HOST hits negative cache on repeated commits without storing private map data", async () => {
    const root = await mkdtemp(join(tmpdir(), "cc-linear-negcache-"));
    const repo = await makeRepo("cc-linear-neg");
    try {
      await git(repo, [
        "remote",
        "add",
        "origin",
        "https://github.com/darkroomengineering/app.git",
      ]);
      await git(repo, ["checkout", "-qb", "feat/no-issue-yet"]);

      const binDir = join(root, "bin");
      const homeDir = join(root, "home");
      const ghLog = join(root, "gh.log");
      await mkdir(binDir, { recursive: true });
      await mkdir(homeDir, { recursive: true });
      await writeFile(ghLog, "");
      await writeFile(
        join(binDir, "gh"),
        `#!/bin/sh\necho "$*" >> "${ghLog}"\n/bin/sleep 0.25\nexit 1\n`,
      );
      await chmod(join(binDir, "gh"), 0o755);

      const hookScript = resolve(import.meta.dir, "..", "src", "hooks", "linear-gate.ts");
      const env = {
        ...GIT_ISOLATION_ENV,
        HOME: homeDir,
        USERPROFILE: homeDir,
        CC_SETTINGS_HOME: join(homeDir, ".claude"),
        GH_CONFIG_DIR: join(homeDir, "gh"),
        GH_HOST: "github.com",
        KNOWLEDGE_REPO: "darkroomengineering/team-knowledge",
        PATH: prependTestPath(binDir),
      };
      const payload = JSON.stringify({
        tool_name: "Bash",
        cwd: repo,
        tool_input: { command: "git commit -m 'wip'" },
      });

      // Commit 1: contacts gh once and records negative-only cache marker.
      const first = await spawnCapture(["bun", "--no-env-file", hookScript], {
        cwd: repo,
        env,
        stdin: payload,
      });
      expect(first.exit).toBe(0);
      expect((await readFile(ghLog, "utf8")).trim().split("\n")).toHaveLength(1);

      const negCachePath = join(homeDir, ".claude", "tmp", LINEAR_NEGATIVE_CACHE_FILE);
      const negRaw = JSON.parse(await readFile(negCachePath, "utf8")) as Record<string, unknown>;
      expect(Object.keys(negRaw).sort()).toEqual(["authFingerprint", "failedAt", "source"]);
      expect(await Bun.file(join(homeDir, ".claude", "tmp", "linear-map.json")).exists()).toBe(
        false,
      );

      // Commit 2 (within 2-min negative TTL): hits negative cache, zero gh spawns.
      const t1 = performance.now();
      const second = await spawnCapture(["bun", "--no-env-file", hookScript], {
        cwd: repo,
        env,
        stdin: payload,
      });
      expect(second.exit).toBe(0);
      expect(performance.now() - t1).toBeLessThan(200);
      expect((await readFile(ghLog, "utf8")).trim().split("\n")).toHaveLength(1);

      // Commit 3 (GH_TOKEN changed): fingerprint changes, invalidates negative cache immediately.
      const third = await spawnCapture(["bun", "--no-env-file", hookScript], {
        cwd: repo,
        env: { ...env, GH_TOKEN: "new-session-token" },
        stdin: payload,
      });
      expect(third.exit).toBe(0);
      expect((await readFile(ghLog, "utf8")).trim().split("\n")).toHaveLength(2);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("readLinearMapWithNegativeCache returns null fast when KNOWLEDGE_REPO is unset", async () => {
    let calls = 0;
    const res = await readLinearMapWithNegativeCache(async () => {
      calls++;
      return null;
    });
    if (!process.env.KNOWLEDGE_REPO) {
      expect(res).toBeNull();
      expect(calls).toBe(0);
    }
  });
});
