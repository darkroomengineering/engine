// upstream/sources.json and the pure parts of the outside-source scan. No
// network: the GitHub responses are inline fixtures.

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  AntigravityManifest,
  checkSources,
  commitDriftFromCompare,
  commitDriftFromList,
  createGithubGet,
  DETAIL_BODY_CHARS,
  DETAIL_COMMITS,
  DETAIL_RELEASE_BODIES,
  encodeNpmPackagePath,
  fetchLatestNpmVersion,
  filterAntigravityChangelogEntries,
  formatSourceDetails,
  formatSourceDrift,
  hasSourceDrift,
  parseAntigravityChangelog,
  releaseDrift,
  resolveGithubApiBase,
  resolveGithubAuth,
  resolveGithubGet,
  resolveGithubHost,
  safeReleaseUrl,
  scanVerdict,
  type Source,
  SOURCE_PAGE_SIZE,
  type SourceDrift,
  SourcesFile,
} from "../src/upstream/scan.ts";

const REPO = resolve(import.meta.dir, "..");
const raw: unknown = JSON.parse(readFileSync(resolve(REPO, "upstream", "sources.json"), "utf8"));

describe("upstream/sources.json", () => {
  const { sources } = SourcesFile.parse(raw);

  test("parses against the schema and is not empty", () => {
    expect(sources.length).toBeGreaterThan(0);
  });

  test("every where path exists in the repo", () => {
    const missing = sources.flatMap((s) =>
      s.where.filter((p) => !existsSync(resolve(REPO, p))).map((p) => `${s.repo}: ${p}`),
    );
    expect(missing).toEqual([]);
  });

  test("no repo is listed twice", () => {
    const seen = sources.map((s) => s.repo.toLowerCase());
    expect(seen.filter((r, i) => seen.indexOf(r) !== i)).toEqual([]);
  });

  test("the schema rejects a malformed entry", () => {
    const bad = {
      repo: "no-slash",
      kind: "library",
      took: "",
      where: [],
      lastReviewed: { date: "2026-13-01", commit: "abc" },
    };
    expect(SourcesFile.safeParse({ sources: [bad] }).success).toBe(false);
  });
});

const REVIEW_DAY = { date: "2026-11-01" };

// The date-query path: the commits list plus releases.
function summarize(
  lastReviewed: Source["lastReviewed"],
  commitsJson: unknown,
  releasesJson: unknown,
): SourceDrift {
  return {
    ...commitDriftFromList(lastReviewed, commitsJson),
    ...releaseDrift("owner/name", lastReviewed, releasesJson),
  };
}

const source: Source = {
  repo: "owner/name",
  kind: "idea",
  took: "One idea.",
  where: ["CHANGELOG.md"],
  lastReviewed: REVIEW_DAY,
};

const sha = (n: number) => n.toString(16).padStart(40, "0");

function commit(id: string, date: string, message: string) {
  return { sha: id, commit: { message, committer: { date: `${date}T12:00:00Z` } } };
}

function release(tag: string, publishedAt: string | null, extra: Record<string, unknown> = {}) {
  return {
    tag_name: tag,
    name: null,
    body: null,
    draft: false,
    published_at: publishedAt,
    ...extra,
  };
}

describe("commitDriftFromCompare", () => {
  function compare(status: string, aheadBy: number, commitsOldestFirst: unknown[], base = sha(0)) {
    return {
      status,
      ahead_by: aheadBy,
      behind_by: 0,
      total_commits: aheadBy,
      commits: commitsOldestFirst,
      merge_base_commit: { sha: base },
    };
  }

  test("counts a fast-forward to commits dated before the review", () => {
    const drift = commitDriftFromCompare(
      compare("ahead", 2, [
        commit(sha(1), "2026-10-20", "authored before the review, merged after"),
        commit(sha(2), "2026-10-25", "also older than the review day"),
      ]),
    );
    expect(drift.commitCount).toBe(2);
    expect(drift.commits.map((c) => c.sha)).toEqual([sha(2), sha(1)]);
    expect(drift.head).toBe(sha(2));
    expect(drift.rewritten).toBeNull();
  });

  test("identical means no new commits and the head is the reviewed commit", () => {
    const drift = commitDriftFromCompare(compare("identical", 0, [], sha(7)));
    expect(drift.commitCount).toBe(0);
    expect(drift.head).toBe(sha(7));
  });

  test("a range longer than the compare page takes the head and subjects from the newest page", () => {
    const oldestPage = Array.from({ length: 3 }, (_, i) =>
      commit(sha(i + 1), "2026-11-02", `old ${i}`),
    );
    const newestPage = [
      commit(sha(900), "2026-11-30", "newest"),
      commit(sha(899), "2026-11-29", "next"),
    ];
    const drift = commitDriftFromCompare(compare("ahead", 250, oldestPage), newestPage);
    expect(drift.commitCount).toBe(250);
    expect(drift.moreCommits).toBe(false);
    expect(drift.head).toBe(sha(900));
    expect(drift.commits[0]?.subject).toBe("newest");
  });

  for (const status of ["diverged", "behind"]) {
    test(`${status} reports rewritten history as a change`, () => {
      const drift = {
        ...commitDriftFromCompare(compare(status, 0, [], sha(3))),
        ...releaseDrift("owner/name", REVIEW_DAY, []),
      };
      expect(drift.rewritten).toContain(`compare status ${status}`);
      expect(hasSourceDrift(drift)).toBe(true);
      expect(formatSourceDrift(source, drift)).toBe(
        "owner/name: history rewritten since 2026-11-01",
      );
    });
  }

  test("throws on a response that is not a compare", () => {
    expect(() => commitDriftFromCompare({ message: "Not Found" })).toThrow();
  });
});

describe("date-query fallback and releases", () => {
  test("without a review commit, the review day counts as new", () => {
    const drift = summarize(
      REVIEW_DAY,
      [
        commit(sha(2), "2026-11-05", "feat: second\n\nbody text"),
        commit(sha(1), "2026-11-01", "chore: later on the review day"),
        commit(sha(0), "2026-10-31", "chore: before the review day"),
      ],
      [
        release("v2.0.0", "2026-11-04T09:00:00Z", { name: " Two ", body: " notes \n" }),
        release("v1.9.1", "2026-11-01T20:00:00Z"),
        release("v1.9.0", "2026-10-30T09:00:00Z"),
        release("v2.1.0-draft", null, { draft: true }),
      ],
    );
    expect(drift.commits).toEqual([
      { date: "2026-11-05", sha: sha(2), subject: "feat: second" },
      { date: "2026-11-01", sha: sha(1), subject: "chore: later on the review day" },
    ]);
    expect(drift.releases).toEqual([
      {
        publishedAt: "2026-11-01T20:00:00Z",
        date: "2026-11-01",
        tag: "v1.9.1",
        name: "v1.9.1",
        body: "",
        url: null,
      },
      {
        publishedAt: "2026-11-04T09:00:00Z",
        date: "2026-11-04",
        tag: "v2.0.0",
        name: "Two",
        body: "notes",
        url: null,
      },
    ]);
    expect(drift.moreCommits).toBe(false);
    expect(drift.moreReleases).toBe(false);
    expect(hasSourceDrift(drift)).toBe(true);
  });

  test("when the review commit is mid-list, only the commits before it are new", () => {
    const drift = summarize(
      { date: "2026-11-01", commit: sha(2) },
      [
        commit(sha(4), "2026-11-03", "after the review"),
        commit(sha(3), "2026-11-01", "pushed later on the review day"),
        commit(sha(2), "2026-11-01", "the reviewed head"),
        commit(sha(1), "2026-11-01", "earlier on the review day"),
      ],
      [],
    );
    expect(drift.commits.map((c) => c.subject)).toEqual([
      "after the review",
      "pushed later on the review day",
    ]);
  });

  test("a review commit absent from the list falls back to the date", () => {
    const drift = summarize(
      { date: "2026-11-01", commit: sha(99) },
      [commit(sha(1), "2026-11-01", "same day"), commit(sha(0), "2026-10-31", "old")],
      [],
    );
    expect(drift.commits.map((c) => c.subject)).toEqual(["same day"]);
  });

  test("orders releases oldest first by full timestamp", () => {
    const drift = summarize(
      REVIEW_DAY,
      [],
      [
        release("pkg-b@1.0.1", "2026-11-03T18:00:00Z"),
        release("pkg-a@1.0.1", "2026-11-03T08:00:00Z"),
        release("pkg-a@1.0.0", "2026-11-02T08:00:00Z"),
      ],
    );
    expect(drift.releases.map((r) => r.tag)).toEqual(["pkg-a@1.0.0", "pkg-a@1.0.1", "pkg-b@1.0.1"]);
  });

  test("nothing since the review is no drift", () => {
    const drift = summarize(
      { date: "2026-11-01", commit: sha(1) },
      [commit(sha(1), "2026-11-01", "the reviewed head")],
      [release("v1.0.0", "2026-10-31T23:59:59Z")],
    );
    expect(hasSourceDrift(drift)).toBe(false);
  });

  test("a full page of new commits means there may be more", () => {
    const page = Array.from({ length: SOURCE_PAGE_SIZE }, (_, i) =>
      commit(sha(i), "2026-11-20", `commit ${i}`),
    );
    const drift = summarize(REVIEW_DAY, page, []);
    expect(drift.moreCommits).toBe(true);
    expect(formatSourceDrift(source, drift)).toBe(
      `owner/name: ${SOURCE_PAGE_SIZE}+ new commits since 2026-11-01`,
    );
  });

  test("throws on a response that is not a list, such as a GitHub error body", () => {
    expect(() => summarize(REVIEW_DAY, { message: "Not Found" }, [])).toThrow();
    expect(() => summarize(REVIEW_DAY, [], { message: "rate limited" })).toThrow();
  });
});

describe("formatSourceDrift", () => {
  test("lists up to three release tags", () => {
    const drift = summarize(
      REVIEW_DAY,
      [commit(sha(1), "2026-11-02", "one")],
      [release("v1.1.0", "2026-11-02T00:00:00Z"), release("v1.2.0", "2026-11-03T00:00:00Z")],
    );
    expect(formatSourceDrift(source, drift)).toBe(
      "owner/name: 1 new commit, releases v1.1.0, v1.2.0 since 2026-11-01",
    );
  });

  test("past three releases shows the count and the newest tag", () => {
    const releases = ["v1", "v2", "v3", "v4"].map((tag, i) =>
      release(tag, `2026-11-0${i + 2}T00:00:00Z`),
    );
    const drift = summarize(REVIEW_DAY, [], releases);
    expect(formatSourceDrift(source, drift)).toBe(
      "owner/name: 4 releases (newest v4) since 2026-11-01",
    );
  });
});

describe("releaseDrift with lastReviewed.releasedAt", () => {
  const sameDay = [
    release("v1.0.0", "2026-11-01T08:00:00Z"),
    release("v1.0.1", "2026-11-01T18:00:00Z"),
    release("v1.1.0", "2026-11-02T09:00:00Z"),
  ];

  test("a release reviewed on the review day does not show again", () => {
    const { releases } = releaseDrift(
      "owner/name",
      { date: "2026-11-01", releasedAt: "2026-11-01T08:00:00Z" },
      sameDay,
    );
    expect(releases.map((r) => r.tag)).toEqual(["v1.0.1", "v1.1.0"]);
  });

  test("without it, every release from the review day on counts", () => {
    const { releases } = releaseDrift("owner/name", REVIEW_DAY, sameDay);
    expect(releases.map((r) => r.tag)).toEqual(["v1.0.0", "v1.0.1", "v1.1.0"]);
  });

  test("the details print the newest release's timestamp to record", () => {
    const drift = summarize(REVIEW_DAY, [], sameDay);
    expect(formatSourceDetails(source, drift)).toContain("releasedAt: 2026-11-02T09:00:00Z");
  });

  test("the schema accepts an ISO timestamp and rejects a bare date", () => {
    const entry = (releasedAt: string) => ({
      repo: "owner/name",
      kind: "tool",
      took: "x",
      where: ["CHANGELOG.md"],
      lastReviewed: { date: "2026-11-01", releasedAt },
    });
    expect(SourcesFile.safeParse({ sources: [entry("2026-11-01T08:00:00Z")] }).success).toBe(true);
    expect(SourcesFile.safeParse({ sources: [entry("2026-11-01")] }).success).toBe(false);
  });
});

describe("safeReleaseUrl", () => {
  test("keeps a release URL on the repo's releases path, including an encoded tag", () => {
    const url = "https://github.com/millionco/react-doctor/releases/tag/react-doctor%400.9.23";
    expect(safeReleaseUrl("millionco/react-doctor", url)).toBe(url);
    expect(safeReleaseUrl("Owner/Name", "https://github.com/owner/name/releases/tag/v1")).toBe(
      "https://github.com/owner/name/releases/tag/v1",
    );
  });

  test("drops a URL off the repo, with shell characters, or missing", () => {
    expect(
      safeReleaseUrl("owner/name", "https://evil.example/owner/name/releases/tag/v1"),
    ).toBeNull();
    expect(
      safeReleaseUrl("owner/name", "https://github.com/other/repo/releases/tag/v1"),
    ).toBeNull();
    expect(
      safeReleaseUrl("owner/name", "https://github.com/owner/name/releases/tag/v1 && rm"),
    ).toBeNull();
    expect(
      safeReleaseUrl("owner/name", "https://github.com/owner/name/releases/tag/`id`"),
    ).toBeNull();
    expect(safeReleaseUrl("owner/name", null)).toBeNull();
    expect(safeReleaseUrl("owner/name", undefined)).toBeNull();
  });
});

describe("formatSourceDetails", () => {
  const releaseCount = DETAIL_RELEASE_BODIES + 2;
  const releases = Array.from({ length: releaseCount }, (_, i) =>
    release(`v${i}`, `2026-11-${String(i + 2).padStart(2, "0")}T00:00:00Z`, {
      body: i === releaseCount - 1 ? "x".repeat(DETAIL_BODY_CHARS + 10) : `notes ${i}`,
      html_url: `https://github.com/owner/name/releases/tag/v${i}`,
    }),
  );
  const commits = Array.from({ length: DETAIL_COMMITS + 5 }, (_, i) =>
    commit(sha(i), "2026-11-20", `commit ${i}`),
  );
  const text = formatSourceDetails(source, summarize(REVIEW_DAY, commits, releases)).join("\n");

  test("bodies only for the newest releases; older ones as tags on one line", () => {
    expect(text).toContain("--- 2 older releases: v0, v1\n");
    expect(text).not.toContain("notes 0");
    expect(text).not.toContain("notes 1");
    expect(text).toContain("notes 2");
  });

  test("truncates a long body and links the release page for the rest", () => {
    expect(text).toContain(
      `${"x".repeat(DETAIL_BODY_CHARS)}… (truncated; full notes: https://github.com/owner/name/releases/tag/v${releaseCount - 1})`,
    );
    expect(text).not.toContain("x".repeat(DETAIL_BODY_CHARS + 1));
    expect(text).not.toContain("gh release view");
  });

  test("a truncated body with an unsafe release URL prints no link", () => {
    const hostile = release("v9", "2026-11-10T00:00:00Z", {
      body: "y".repeat(DETAIL_BODY_CHARS + 1),
      html_url: "https://github.com/owner/name/releases/tag/v9;$(touch pwned)",
    });
    const out = formatSourceDetails(source, summarize(REVIEW_DAY, [], [hostile])).join("\n");
    expect(out).toContain(`${"y".repeat(DETAIL_BODY_CHARS)}… (truncated)`);
    expect(out).not.toContain("pwned");
  });

  test("caps commit subjects and counts the rest", () => {
    expect(text).toContain(`commit ${DETAIL_COMMITS - 1}\n`);
    expect(text).not.toContain(`commit ${DETAIL_COMMITS}\n`);
    expect(text).toContain("  (5 more)");
  });

  test("prints the scanned head and links every truncated range", () => {
    expect(text).toContain(`head: ${sha(0)}\n`);
    expect(text).toContain("all releases: https://github.com/owner/name/releases\n");
    // No reviewed commit, so the commits page stands in for a compare range.
    expect(text).toContain("  (5 more) full range: https://github.com/owner/name/commits");
  });

  test("with a reviewed commit, the full range is a compare link to the scanned head", () => {
    const reviewed = { date: "2026-11-01", commit: sha(500) };
    const page = Array.from({ length: 3 }, (_, i) => commit(sha(i + 1), "2026-11-02", `old ${i}`));
    const newest = [commit(sha(999), "2026-11-30", "newest")];
    const drift = {
      ...commitDriftFromCompare(
        {
          status: "ahead",
          ahead_by: DETAIL_COMMITS + 10,
          commits: page,
          merge_base_commit: { sha: sha(500) },
        },
        newest,
      ),
      ...releaseDrift("owner/name", reviewed, []),
    };
    const out = formatSourceDetails({ ...source, lastReviewed: reviewed }, drift).join("\n");
    expect(out).toContain(`head: ${sha(999)}\n`);
    expect(out).toContain(
      `(${DETAIL_COMMITS + 9} more) full range: https://github.com/owner/name/compare/${sha(500)}...${sha(999)}`,
    );
  });

  test("a head the responses do not name prints as unknown", () => {
    const drift = summarize(REVIEW_DAY, [], [release("v1", "2026-11-02T00:00:00Z")]);
    expect(formatSourceDetails(source, drift)).toContain("head: unknown");
  });
});

describe("scanVerdict", () => {
  test("no drift needs every lookup to have answered", () => {
    expect(scanVerdict([], [])).toEqual(["\nno drift detected."]);
  });

  test("an unreachable source makes an otherwise clean scan incomplete, not in sync", () => {
    const out = scanVerdict([], ["owner/name", "codex npm"]).join("\n");
    expect(out).not.toContain("no drift detected");
    expect(out).toContain("incomplete: 2 sources unreachable (owner/name, codex npm)");
  });

  test("drift still lists its findings and flags the gaps", () => {
    const out = scanVerdict(["  outside sources: 1 changed"], ["owner/name"]).join("\n");
    expect(out).toContain("drift detected:");
    expect(out).toContain("  outside sources: 1 changed");
    expect(out).toContain("incomplete: 1 source unreachable (owner/name)");
  });
});

describe("upstream/antigravity-manifest.json", () => {
  const manifest = AntigravityManifest.parse(
    JSON.parse(readFileSync(resolve(REPO, "upstream", "antigravity-manifest.json"), "utf8")),
  );

  test("parses against the schema with knownConfigSurfaces", () => {
    expect(manifest.cliVersion).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.knownConfigSurfaces.length).toBeGreaterThan(0);
  });
});

describe("parseAntigravityChangelog", () => {
  const html = `
    <h2 class="rn-panel-heading">Antigravity App</h2>
    <article class="rn-row release-entry" id="rel-hub-2.39.0" data-release-time="1796688000000">
      <a href="/releases?tab=hub&amp;version=2.39.0" class="rn-version-tag">v2.39.0</a>
      <h3 class="rn-headline">Plugin &amp; hooks update</h3>
      <div class="rn-summary"><p>Adds <code>Agent Plugins 1.1.0</code>.</p></div>
      <ul class="rn-list"><li class="rn-item">First improvement.</li><li class="rn-item">Second fix.</li></ul>
    </article>
    <h2 class="rn-panel-heading">Antigravity CLI</h2>
    <article class="rn-row release-entry" id="rel-cli-1.5.16" data-release-time="1795478400000">
      <a class="rn-version-tag">v1.5.16</a>
      <h3 class="rn-headline">CLI entry tracked via GitHub instead</h3>
    </article>
    <h2 class="rn-panel-heading">Antigravity IDE</h2>
    <article class="rn-row release-entry" id="rel-ide-2.10.0" data-release-time="1796342400000">
      <a class="rn-version-tag">v2.10.0</a>
      <h3 class="rn-headline">IDE release</h3>
      <div class="rn-summary"><p>IDE summary.</p></div>
      <ul class="rn-list"><li class="rn-item">IDE item.</li></ul>
    </article>
  `;

  test("extracts App and IDE entries and skips CLI panel", () => {
    const entries = parseAntigravityChangelog(html);
    expect(entries).toEqual([
      {
        panel: "Antigravity App",
        date: "2026-12-08",
        id: "rel-hub-2.39.0",
        version: "v2.39.0",
        headline: "Plugin & hooks update",
        summary: "Adds Agent Plugins 1.1.0 .",
        items: ["First improvement.", "Second fix."],
      },
      {
        panel: "Antigravity IDE",
        date: "2026-12-04",
        id: "rel-ide-2.10.0",
        version: "v2.10.0",
        headline: "IDE release",
        summary: "IDE summary.",
        items: ["IDE item."],
      },
    ]);
  });

  test("returns null when a tracked panel is missing so markup drift is reported incomplete", () => {
    const entries = parseAntigravityChangelog(html);
    expect(filterAntigravityChangelogEntries(entries, "2026-12-08")).toEqual([]);
    expect(filterAntigravityChangelogEntries(entries.slice(0, 1), "2026-12-08")).toBeNull();
    expect(filterAntigravityChangelogEntries([], "2026-12-08")).toBeNull();
  });
});

describe("GitHub auth resolution and pooled HTTP sweep", () => {
  test("resolves GH_HOST and API base URL for github.com and enterprise hosts", () => {
    expect(resolveGithubHost({})).toBe("github.com");
    expect(resolveGithubApiBase({})).toBe("https://api.github.com");
    expect(resolveGithubHost({ GH_HOST: "github.com" })).toBe("github.com");
    expect(resolveGithubApiBase({ GH_HOST: "https://github.com/" })).toBe("https://api.github.com");
    expect(resolveGithubHost({ GH_HOST: "https://ghe.example.com/" })).toBe("ghe.example.com");
    expect(resolveGithubApiBase({ GH_HOST: "ghe.example.com" })).toBe(
      "https://ghe.example.com/api/v3",
    );
  });

  test("prefers env tokens without spawning gh, respecting GH_HOST", async () => {
    let tokenCalls = 0;
    const ghToken = await resolveGithubAuth({
      env: { GH_TOKEN: "gh-env-tok", GITHUB_TOKEN: "github-env-tok" },
      hasGh: () => true,
      runGhAuthToken: async () => {
        tokenCalls++;
        return { ok: true, stdout: "from-gh\n", stderr: "" };
      },
    });
    expect(ghToken).toEqual({ kind: "token", token: "gh-env-tok", source: "env" });
    expect(tokenCalls).toBe(0);

    const gheToken = await resolveGithubAuth({
      env: {
        GH_HOST: "ghe.example.com",
        GITHUB_TOKEN: "public-tok",
        GITHUB_ENTERPRISE_TOKEN: "ghe-tok",
      },
      hasGh: () => false,
    });
    expect(gheToken).toEqual({ kind: "token", token: "ghe-tok", source: "env" });
  });

  test("falls back cleanly to unauthenticated fetch when gh is absent or not signed in", async () => {
    let signedInChecks = 0;
    const noGh = await resolveGithubAuth({
      env: {},
      hasGh: () => false,
      checkGhSignedIn: async () => {
        signedInChecks++;
        return true;
      },
    });
    expect(noGh).toEqual({ kind: "unauthenticated" });
    expect(signedInChecks).toBe(0);

    const loggedOut = await resolveGithubAuth({
      env: {},
      hasGh: () => true,
      runGhAuthToken: async () => ({
        ok: false,
        stdout: "",
        stderr: "no oauth token found for github.com",
      }),
      checkGhSignedIn: async () => {
        signedInChecks++;
        return true;
      },
    });
    expect(loggedOut).toEqual({ kind: "unauthenticated" });
    expect(signedInChecks).toBe(0);
  });

  test("falls back to gh-cli only if gh auth token fails unexpectedly while signed in", async () => {
    const auth = await resolveGithubAuth({
      env: {},
      hasGh: () => true,
      runGhAuthToken: async () => ({
        ok: false,
        stdout: "",
        stderr: 'unknown command "token" for "gh auth"',
      }),
      checkGhSignedIn: async () => true,
    });
    expect(auth).toEqual({ kind: "gh-cli" });
  });

  test("sweeps 18 repos via 1x token lookup + pooled HTTP fetch with 404 fallback and rate-limit handling", async () => {
    const requests: { path: string; auth: string | null }[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const headers = new Headers(init?.headers);
      requests.push({ path: url.pathname + url.search, auth: headers.get("authorization") });
      const match = /^\/repos\/org\/repo-(\d+)\/(compare\/.+|commits|releases)$/.exec(url.pathname);
      if (!match) return new Response("not found", { status: 404 });
      const idx = Number(match[1]);
      const kind = match[2] ?? "";
      if (idx === 17) {
        return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: { "content-type": "application/json", "x-ratelimit-remaining": "0" },
        });
      }
      if (kind.startsWith("compare/")) {
        if (idx === 5) {
          return new Response(JSON.stringify({ message: "Not Found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        const baseSha = sha(idx);
        const headSha = sha(1000 + idx);
        return Response.json({
          status: idx % 2 === 0 ? "ahead" : "identical",
          ahead_by: idx % 2 === 0 ? 1 : 0,
          commits: idx % 2 === 0 ? [commit(headSha, "2026-12-10", `feat: update repo-${idx}`)] : [],
          merge_base_commit: { sha: baseSha },
        });
      }
      if (kind === "commits") {
        return Response.json([commit(sha(2000 + idx), "2026-12-12", `fallback commit ${idx}`)]);
      }
      if (kind === "releases") {
        return Response.json(idx === 2 ? [release("v2.0.0", "2026-12-11T00:00:00Z")] : []);
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    let tokenLookups = 0;
    const get = await resolveGithubGet({
      env: {},
      apiBase: "https://api.github.test",
      fetchImpl: mockFetch,
      hasGh: () => true,
      runGhAuthToken: async (host) => {
        tokenLookups++;
        expect(host).toBe("github.com");
        return { ok: true, stdout: "gho_test_token_123\n", stderr: "" };
      },
    });

    const testSources: Source[] = Array.from({ length: 18 }, (_, i) => ({
      repo: `org/repo-${i}`,
      kind: "idea",
      took: `item ${i}`,
      where: ["CHANGELOG.md"],
      lastReviewed: { date: "2026-12-01", commit: sha(i) },
    }));

    const checks = await checkSources(testSources, get);
    expect(tokenLookups).toBe(1);
    // 18 compare + 18 releases + 1 fallback commits list (repo-5 404) = 37 HTTP requests
    expect(requests.length).toBe(37);
    expect(requests.every((r) => r.auth === "Bearer gho_test_token_123")).toBe(true);

    expect(checks.length).toBe(18);
    const repo5 = checks[5];
    expect(repo5?.status).toBe("ok");
    if (repo5?.status === "ok") {
      expect(repo5.drift.commitCount).toBe(1);
      expect(repo5.drift.commits[0]?.subject).toBe("fallback commit 5");
    }
    const repo2 = checks[2];
    expect(repo2?.status).toBe("ok");
    if (repo2?.status === "ok") {
      expect(repo2.drift.releases.map((r) => r.tag)).toEqual(["v2.0.0"]);
    }
    const repo17 = checks[17];
    expect(repo17?.status).toBe("unknown");
    if (repo17?.status === "unknown") {
      expect(repo17.reason).toContain("HTTP 403, rate limited");
    }
  });

  test("unauthenticated createGithubGet omits authorization and respects timeout", async () => {
    let seenAuth: string | null = "unexpected";
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenAuth = headers.get("authorization");
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname.includes("slow")) {
        await new Promise<void>((resolveDelay, rejectDelay) => {
          const timer = setTimeout(resolveDelay, 5000);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              rejectDelay(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError"));
            },
            { once: true },
          );
        });
      }
      return Response.json([]);
    }) as typeof fetch;

    const get = createGithubGet({
      token: null,
      apiBase: "https://api.github.test",
      timeoutMs: 80,
      fetchImpl: mockFetch,
    });
    expect(await get("repos/a/b/releases")).toEqual([]);
    expect(seenAuth).toBeNull();
    await expect(get("repos/a/b/slow")).rejects.toThrow();
  });
});

describe("fetchLatestNpmVersion", () => {
  test("encodes scoped and unscoped package paths properly", () => {
    expect(encodeNpmPackagePath("@anthropic-ai/claude-code")).toBe("@anthropic-ai/claude-code");
    expect(encodeNpmPackagePath("@openai/codex")).toBe("@openai/codex");
    expect(encodeNpmPackagePath("plain-pkg")).toBe("plain-pkg");
    expect(encodeNpmPackagePath("@scope/pkg name")).toBe("@scope/pkg%20name");
  });

  test("fetches latest version directly from npm registry and handles 500/timeout/malformed", async () => {
    const requestedPaths: string[] = [];
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      requestedPaths.push(url.pathname);
      if (url.pathname === "/@anthropic-ai/claude-code/latest") {
        return Response.json({ name: "@anthropic-ai/claude-code", version: "2.1.358" });
      }
      if (url.pathname === "/@openai/codex/latest") {
        return Response.json({ name: "@openai/codex", version: "0.180.0" });
      }
      if (url.pathname === "/broken-500/latest") {
        return new Response("Internal Server Error", { status: 500 });
      }
      if (url.pathname === "/bad-shape/latest") {
        return Response.json({ version: "not-a-semver" });
      }
      if (url.pathname === "/dropped/latest") {
        throw new Error("socket closed unexpectedly");
      }
      if (url.pathname === "/slow-pkg/latest") {
        await new Promise<void>((resolveDelay, rejectDelay) => {
          const timer = setTimeout(resolveDelay, 5000);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              rejectDelay(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError"));
            },
            { once: true },
          );
        });
        return Response.json({ version: "1.0.0" });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const registryBase = "https://registry.npmjs.test";
    const [claude, codex] = await Promise.all([
      fetchLatestNpmVersion("@anthropic-ai/claude-code", {
        registryBase,
        fetchImpl: mockFetch,
        fallbackToBunPm: false,
      }),
      fetchLatestNpmVersion("@openai/codex", {
        registryBase,
        fetchImpl: mockFetch,
        fallbackToBunPm: false,
      }),
    ]);
    expect(claude).toBe("2.1.358");
    expect(codex).toBe("0.180.0");
    expect(requestedPaths).toContain("/@anthropic-ai/claude-code/latest");
    expect(requestedPaths).toContain("/@openai/codex/latest");

    expect(
      await fetchLatestNpmVersion("broken-500", {
        registryBase,
        fetchImpl: mockFetch,
        fallbackToBunPm: false,
      }),
    ).toBeNull();
    expect(
      await fetchLatestNpmVersion("bad-shape", {
        registryBase,
        fetchImpl: mockFetch,
        fallbackToBunPm: false,
      }),
    ).toBeNull();
    expect(
      await fetchLatestNpmVersion("dropped", {
        registryBase,
        fetchImpl: mockFetch,
        fallbackToBunPm: false,
      }),
    ).toBeNull();
    expect(
      await fetchLatestNpmVersion("slow-pkg", {
        registryBase,
        timeoutMs: 80,
        fetchImpl: mockFetch,
        fallbackToBunPm: false,
      }),
    ).toBeNull();
  });
});
