import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildReviewsGraphqlQuery,
  buildTallyBreakdown,
  checkoutFor,
  type CommitRecord,
  conventionalType,
  fetchReviewsForPrs,
  type GraphqlPrNode,
  isDependencyBump,
  isRevert,
  type Item,
  itemLines,
  linesWithoutLockfiles,
  parseGraphqlPrReviews,
  parseNextLink,
  type PrRecord,
  type RawComment,
  type RawReview,
  resolveGithubEndpoints,
  resolveGithubToken,
  sh,
  skipReason,
  summarizeRestReviews,
  tallyItems,
} from "../src/scripts/pr-retro.ts";

describe("pr-retro pure helpers", () => {
  test("linesWithoutLockfiles excludes lockfiles and sums source files", () => {
    expect(
      linesWithoutLockfiles([
        { path: "src/app.ts", additions: 10, deletions: 4 },
        { path: "bun.lock", additions: 5000, deletions: 4000 },
        { path: "nested/package-lock.json", additions: 300, deletions: 100 },
        { path: "Cargo.lock", additions: 200, deletions: 50 },
      ]),
    ).toBe(14);
  });

  test("classifies conventional types, reverts, dependency bumps, and skips", () => {
    expect(conventionalType("fix(auth): refresh token")).toBe("fix");
    expect(conventionalType("feat!: breaking change")).toBe("feat");
    expect(conventionalType("plain title")).toBeNull();
    expect(isRevert('Revert "feat: thing"')).toBe(true);
    expect(isRevert("revert(ui): undo")).toBe(true);
    expect(isRevert("fix: something")).toBe(false);
    expect(
      isDependencyBump("chore(deps): bump bun", [
        { path: "package.json", additions: 1, deletions: 1 },
        { path: "bun.lock", additions: 20, deletions: 20 },
      ]),
    ).toBe(true);
    expect(skipReason("dependabot[bot]", "bump x", [])).toBe("bot");
    expect(
      skipReason("alice", "chore: update deps", [
        { path: "package.json", additions: 1, deletions: 1 },
      ]),
    ).toBe("dep-bump");
    expect(
      skipReason("alice", "fix: bug", [{ path: "src/a.ts", additions: 2, deletions: 1 }]),
    ).toBeNull();
  });

  test("resolveGithubEndpoints honors GH_HOST", () => {
    expect(resolveGithubEndpoints({})).toEqual({
      host: "github.com",
      restBase: "https://api.github.com",
      graphqlUrl: "https://api.github.com/graphql",
    });
    expect(resolveGithubEndpoints({ GH_HOST: "https://ghe.example.com/" })).toEqual({
      host: "ghe.example.com",
      restBase: "https://ghe.example.com/api/v3",
      graphqlUrl: "https://ghe.example.com/api/graphql",
    });
  });

  test("resolveGithubToken prefers env tokens and falls back to gh auth token once", async () => {
    let calls = 0;
    expect(
      await resolveGithubToken({
        env: { GH_TOKEN: "env-tok" },
        hasGh: () => true,
        runGhAuthToken: async () => {
          calls++;
          return "gh-tok";
        },
      }),
    ).toBe("env-tok");
    expect(calls).toBe(0);

    expect(
      await resolveGithubToken({
        env: {},
        hasGh: () => true,
        runGhAuthToken: async (host) => {
          calls++;
          expect(host).toBe("github.com");
          return "gh-tok";
        },
      }),
    ).toBe("gh-tok");
    expect(calls).toBe(1);

    expect(await resolveGithubToken({ env: {}, hasGh: () => false })).toBeNull();
  });

  test("parseNextLink extracts rel=next URL", () => {
    expect(
      parseNextLink(
        '<https://api.github.com/repos/a/b/pulls/1/reviews?page=2>; rel="next", <https://api.github.com/repos/a/b/pulls/1/reviews?page=5>; rel="last"',
      ),
    ).toBe("https://api.github.com/repos/a/b/pulls/1/reviews?page=2");
    expect(
      parseNextLink('<https://api.github.com/repos/a/b/pulls/1/reviews?page=1>; rel="prev"'),
    ).toBeNull();
    expect(parseNextLink(null)).toBeNull();
  });
});

describe("GraphQL review query construction and REST parity", () => {
  test("buildReviewsGraphqlQuery generates aliased pullRequest fields and validates PR numbers", () => {
    const query = buildReviewsGraphqlQuery([10, 42]);
    expect(query).toContain("pr_10: pullRequest(number: 10)");
    expect(query).toContain("pr_42: pullRequest(number: 42)");
    expect(query).toContain("reviews(first: 100)");
    expect(query).toContain("reviewThreads(first: 100)");
    expect(() => buildReviewsGraphqlQuery([0])).toThrow(/invalid PR number/);
    expect(() => buildReviewsGraphqlQuery([-5])).toThrow(/invalid PR number/);
    expect(() => buildReviewsGraphqlQuery([1.5])).toThrow(/invalid PR number/);
  });

  test("parseGraphqlPrReviews matches summarizeRestReviews exactly", () => {
    const longBody = "a".repeat(700);
    const restReviews: RawReview[] = [
      {
        user: { login: "copilot-pull-request-reviewer[bot]" },
        body: "Copilot reviewed 4 files. 2 comments suppressed due to low confidence.",
      },
      { user: { login: "bob" }, body: "comments suppressed: 1" },
    ];
    const restComments: RawComment[] = [
      { user: { login: "alice" }, path: "src/a.ts", body: "self note" },
      {
        user: { login: "copilot-pull-request-reviewer[bot]" },
        path: "src/a.ts",
        body: longBody,
      },
      {
        user: { login: "bob" },
        path: "src/a.ts",
        body: "reply should be dropped",
        in_reply_to_id: 101,
      },
      { user: null, path: "src/b.ts", body: "ghost finding" },
    ];

    const gqlNode: GraphqlPrNode = {
      reviews: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            author: { __typename: "Bot", login: "copilot-pull-request-reviewer" },
            body: "Copilot reviewed 4 files. 2 comments suppressed due to low confidence.",
          },
          { author: { __typename: "User", login: "bob" }, body: "comments suppressed: 1" },
        ],
      },
      reviewThreads: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            path: "src/a.ts",
            comments: {
              nodes: [
                {
                  author: { __typename: "User", login: "alice" },
                  body: "self note",
                  path: "src/a.ts",
                },
              ],
            },
          },
          {
            path: "src/a.ts",
            comments: {
              nodes: [
                {
                  author: { __typename: "Bot", login: "copilot-pull-request-reviewer" },
                  body: longBody,
                  path: "src/a.ts",
                },
              ],
            },
          },
          {
            path: "src/b.ts",
            comments: {
              nodes: [{ author: null, body: "ghost finding", path: null }],
            },
          },
        ],
      },
    };

    const fromRest = summarizeRestReviews(restReviews, restComments, "alice");
    const fromGql = parseGraphqlPrReviews(gqlNode, "alice");
    expect(fromGql.needsRestFallback).toBe(false);
    if (!fromGql.needsRestFallback) {
      expect(fromGql.reviews).toEqual(fromRest);
      expect(fromGql.reviews.count).toBe(2);
      expect(fromGql.reviews.copilot).toBe(true);
      expect(fromGql.reviews.suppressed).toBe(3);
      expect(fromGql.reviews.findings).toEqual([
        {
          author: "copilot-pull-request-reviewer[bot]",
          path: "src/a.ts",
          body: "a".repeat(600),
        },
        {
          author: "unknown",
          path: "src/b.ts",
          body: "ghost finding",
        },
      ]);
    }
  });

  test("parseGraphqlPrReviews triggers REST fallback on pagination overflow or null node", () => {
    expect(parseGraphqlPrReviews(null, "alice")).toEqual({ needsRestFallback: true });
    expect(
      parseGraphqlPrReviews(
        {
          reviews: { pageInfo: { hasNextPage: true }, nodes: [] },
          reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
        },
        "alice",
      ),
    ).toEqual({ needsRestFallback: true });
    expect(
      parseGraphqlPrReviews(
        {
          reviews: { pageInfo: { hasNextPage: false }, nodes: [] },
          reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] },
        },
        "alice",
      ),
    ).toEqual({ needsRestFallback: true });
  });
});

describe("fetchReviewsForPrs batched GraphQL + REST pagination fallback", () => {
  test("batches 60 PRs into 2 GraphQL requests with selective REST pagination fallback", async () => {
    let graphqlCalls = 0;
    const restCalls: string[] = [];
    const overflowPr = 12;
    const threadOverflowPr = 47;
    const base = "https://api.github.test";

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const headers = new Headers(init?.headers);
      if (url.pathname === "/graphql" && (init?.method ?? "GET") === "POST") {
        graphqlCalls++;
        expect(headers.get("authorization")).toBe("Bearer tok_gql");
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          query: string;
          variables: { owner: string; name: string };
        };
        expect(body.variables).toEqual({ owner: "acme", name: "app" });
        const repoOut: Record<string, GraphqlPrNode> = {};
        for (const m of body.query.matchAll(/pr_(\d+): pullRequest\(number: (\d+)\)/g)) {
          const num = Number(m[2]);
          repoOut[`pr_${num}`] = {
            reviews: {
              pageInfo: { hasNextPage: num === overflowPr },
              nodes: [
                {
                  author: {
                    __typename: num % 3 === 0 ? "Bot" : "User",
                    login: num % 3 === 0 ? "copilot-pull-request-reviewer" : "reviewer",
                  },
                  body: num % 5 === 0 ? "1 comment suppressed" : "LGTM",
                },
              ],
            },
            reviewThreads: {
              pageInfo: { hasNextPage: num === threadOverflowPr },
              nodes: [
                {
                  path: `src/pr-${num}.ts`,
                  comments: {
                    nodes: [
                      {
                        author: { __typename: "User", login: "reviewer" },
                        body: `finding on #${num}`,
                        path: `src/pr-${num}.ts`,
                      },
                    ],
                  },
                },
              ],
            },
          };
        }
        return Response.json({ data: { repository: repoOut } });
      }

      const restMatch = /^\/repos\/acme\/app\/pulls\/(\d+)\/(reviews|comments)$/.exec(url.pathname);
      if (restMatch) {
        const num = Number(restMatch[1]);
        const kind = restMatch[2] ?? "";
        const page = Number(url.searchParams.get("page") ?? "1");
        restCalls.push(`${num}:${kind}:p${page}`);
        if (kind === "reviews") {
          if (num === overflowPr && page === 1) {
            return new Response(
              JSON.stringify(
                Array.from({ length: 100 }, (_, idx) => ({
                  user: { login: idx === 0 ? "copilot" : "bob" },
                  body: idx === 0 ? "2 comments suppressed" : "",
                })),
              ),
              {
                headers: {
                  "content-type": "application/json",
                  link: `<${base}/repos/acme/app/pulls/${num}/reviews?per_page=100&page=2>; rel="next"`,
                },
              },
            );
          }
          if (num === overflowPr && page === 2) {
            return Response.json([{ user: { login: "carol" }, body: "3 comments suppressed" }]);
          }
          return Response.json([{ user: { login: "bob" }, body: "looks good" }]);
        }
        if (kind === "comments") {
          if (num === threadOverflowPr && page === 1) {
            return new Response(
              JSON.stringify(
                Array.from({ length: 100 }, (_, idx) => ({
                  user: { login: "bob" },
                  path: `src/file-${idx}.ts`,
                  body: `thread ${idx}`,
                })),
              ),
              {
                headers: {
                  "content-type": "application/json",
                  link: `<${base}/repos/acme/app/pulls/${num}/comments?per_page=100&page=2>; rel="next"`,
                },
              },
            );
          }
          if (num === threadOverflowPr && page === 2) {
            return Response.json([
              { user: { login: "carol" }, path: "src/extra.ts", body: "page 2 finding" },
              {
                user: { login: "dave" },
                path: "src/extra.ts",
                body: "reply ignored",
                in_reply_to_id: 999,
              },
            ]);
          }
          return Response.json([
            { user: { login: "bob" }, path: "src/overflow.ts", body: "overflow comment" },
          ]);
        }
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    let tokenCalls = 0;
    const targets = Array.from({ length: 60 }, (_, i) => ({
      number: i + 1,
      author: "alice",
    }));
    const results = await fetchReviewsForPrs("acme/app", targets, {
      restBase: base,
      graphqlUrl: `${base}/graphql`,
      batchSize: 30,
      fetchImpl: mockFetch,
      resolveToken: async () => {
        tokenCalls++;
        return "tok_gql";
      },
    });

    expect(tokenCalls).toBe(1);
    expect(graphqlCalls).toBe(2);
    // Only PR #12 and PR #47 hit REST pagination
    expect(restCalls.sort()).toEqual([
      "12:comments:p1",
      "12:reviews:p1",
      "12:reviews:p2",
      "47:comments:p1",
      "47:comments:p2",
      "47:reviews:p1",
    ]);
    expect(results.length).toBe(60);

    // Verify overflow PR #12 (101 reviews across 2 pages, 5 suppressed)
    expect(results[11]).toEqual({
      count: 101,
      copilot: true,
      suppressed: 5,
      findings: [{ author: "bob", path: "src/overflow.ts", body: "overflow comment" }],
    });
    // Verify thread overflow PR #47 (101 root comments across 2 pages, reply ignored)
    expect(results[46]?.findings.length).toBe(101);
    expect(results[46]?.findings[100]).toEqual({
      author: "carol",
      path: "src/extra.ts",
      body: "page 2 finding",
    });
    // Verify normal GraphQL PR #15 (copilot + suppressed)
    expect(results[14]).toEqual({
      count: 1,
      copilot: true,
      suppressed: 1,
      findings: [{ author: "reviewer", path: "src/pr-15.ts", body: "finding on #15" }],
    });
  });

  test("falls back to pooled REST when token is unavailable or GraphQL returns 502", async () => {
    let gqlAttempts = 0;
    let restAuthSeen: (string | null)[] = [];
    const base = "https://api.github.test";
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const headers = new Headers(init?.headers);
      if (url.pathname === "/graphql") {
        gqlAttempts++;
        return new Response("Bad Gateway", { status: 502 });
      }
      restAuthSeen.push(headers.get("authorization"));
      if (url.pathname.endsWith("/reviews")) {
        return Response.json([{ user: { login: "bob" }, body: "" }]);
      }
      if (url.pathname.endsWith("/comments")) {
        return Response.json([{ user: { login: "bob" }, path: "a.ts", body: "fix" }]);
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    // Unauthenticated skips GraphQL completely
    const unauth = await fetchReviewsForPrs("acme/app", [{ number: 1, author: "alice" }], {
      token: null,
      restBase: base,
      graphqlUrl: `${base}/graphql`,
      fetchImpl: mockFetch,
    });
    expect(gqlAttempts).toBe(0);
    expect(restAuthSeen).toEqual([null, null]);
    expect(unauth[0]?.count).toBe(1);

    // Authenticated with GraphQL 502 falls back to REST
    restAuthSeen = [];
    const fallback = await fetchReviewsForPrs("acme/app", [{ number: 2, author: "alice" }], {
      token: "tok_fallback",
      restBase: base,
      graphqlUrl: `${base}/graphql`,
      fetchImpl: mockFetch,
    });
    expect(gqlAttempts).toBe(1);
    expect(restAuthSeen).toEqual(["Bearer tok_fallback", "Bearer tok_fallback"]);
    expect(fallback[0]?.findings).toEqual([{ author: "bob", path: "a.ts", body: "fix" }]);
  });

  test("rejects cross-origin REST pagination links, handles dropped connections, and times out hung requests", async () => {
    const base = "https://api.github.test";
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname === "/slow-graphql") {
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
        return Response.json({ data: { repository: {} } });
      }
      if (url.pathname === "/dropped-graphql" || url.pathname.includes("/pulls/99/")) {
        throw new Error("connection reset by peer");
      }
      if (url.pathname.endsWith("/reviews")) {
        return new Response(JSON.stringify([]), {
          headers: {
            "content-type": "application/json",
            link: '<https://evil.example/steal>; rel="next"',
          },
        });
      }
      return Response.json([]);
    }) as typeof fetch;

    const t0 = performance.now();
    await expect(
      fetchReviewsForPrs("acme/app", [{ number: 1, author: "alice" }], {
        token: "tok",
        restBase: base,
        graphqlUrl: `${base}/slow-graphql`,
        timeoutMs: 80,
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow();
    expect(performance.now() - t0).toBeLessThan(2000);

    await expect(
      fetchReviewsForPrs("acme/app", [{ number: 99, author: "alice" }], {
        token: "tok",
        restBase: base,
        graphqlUrl: `${base}/dropped-graphql`,
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow(/connection reset/);

    await expect(
      fetchReviewsForPrs("acme/app", [{ number: 1, author: "alice" }], {
        token: null,
        restBase: base,
        graphqlUrl: `${base}/graphql`,
        fetchImpl: mockFetch,
      }),
    ).rejects.toThrow(/cross-origin pagination link/);
  });
});

describe("sh subprocess timeouts and checkoutFor deduplication", () => {
  test("sh enforces explicit timeout on hung subprocesses", async () => {
    const ok = await sh(["bun", "-e", 'console.log("hello")'], undefined, 5000);
    expect(ok.trim()).toBe("hello");

    const t0 = performance.now();
    await expect(sh(["bun", "-e", "setTimeout(() => {}, 10000)"], undefined, 120)).rejects.toThrow(
      /timed out after 120ms/,
    );
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  test("checkoutFor reports fetched state accurately without redundant fetches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pr-retro-checkout-"));
    try {
      const explicit = await checkoutFor("acme/app", dir, dir);
      expect(explicit).toEqual({ path: dir, fetched: false });

      const current = await checkoutFor("acme/app", undefined, dir, "ACME/APP");
      expect(current).toEqual({ path: process.cwd(), fetched: false });

      // Create a local bare repo + clone in scratch/clone to test existing-clone fetch path
      const originDir = join(dir, "origin.git");
      const scratchDir = join(dir, "scratch");
      const cloneDir = join(scratchDir, "clone");
      await sh(["git", "init", "--bare", "--quiet", originDir]);
      await sh(["git", "clone", "--quiet", originDir, cloneDir]);

      const fetched = await checkoutFor("acme/other", undefined, scratchDir, "different/repo");
      expect(fetched).toEqual({ path: cloneDir, fetched: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("O(N) tallyItems and precomputed buildTallyBreakdown stress test", () => {
  test("tallies 5,000 items accurately with 1x line calculation per corrective item", () => {
    const buckets = ["framework:nextjs", "ui:react", "styling", "tooling", "other", "docs-only"];
    const prs = new Map<number, PrRecord>();
    const commits = new Map<string, CommitRecord>();
    const items: Item[] = [];

    for (let i = 1; i <= 5000; i++) {
      const bucket = buckets[i % buckets.length] as string;
      const corrective = i % 5 !== 0; // 4,000 corrective, 1,000 rejected
      prs.set(i, {
        number: i,
        title: `fix: item ${i}`,
        author: "alice",
        mergedAt: "2026-12-01T00:00:00Z",
        labels: [],
        additions: i % 100,
        deletions: i % 20,
        lines: (i % 100) + (i % 20),
        files: [
          { path: `src/file-${i}.ts`, additions: i % 100, deletions: i % 20 },
          { path: "bun.lock", additions: 999, deletions: 999 },
        ],
        type: "fix",
        corrective: "fix",
        skip: null,
        body: "",
        bodyTruncated: false,
        reviews: null,
      });
      items.push({
        id: `pr-${i}`,
        source: "pr",
        pr: i,
        sha: null,
        title: `fix: item ${i}`,
        corrective,
        bucket,
        reason: "regression",
        quirk: i % 10 === 0,
        bundled: i % 2 === 0,
        evidence: "diff",
        files: i % 2 === 0 ? [`src/file-${i}.ts`, "bun.lock"] : undefined,
      });
    }

    let lineCalls = 0;
    const tallyResult = tallyItems(items, (item) => {
      lineCalls++;
      return itemLines(item, prs, commits);
    });
    // Exactly 1 call per corrective item (4,000), not 2x or O(N log N)
    expect(lineCalls).toBe(4000);
    expect(tallyResult.total).toBe(4000);
    expect(tallyResult.rows.reduce((sum, r) => sum + r.count, 0)).toBe(4000);
    expect(tallyResult.rows.reduce((sum, r) => sum + r.lines, 0)).toBe(tallyResult.totalLines);

    const t0 = performance.now();
    const breakdown = buildTallyBreakdown(items, prs, commits);
    const elapsedMs = performance.now() - t0;

    expect(breakdown.total).toBe(4000);
    expect(breakdown.rows).toEqual(tallyResult.rows);
    expect(breakdown.lineCountOf.size).toBe(4000);
    for (const row of breakdown.rows) {
      const topList = breakdown.top[row.bucket] ?? [];
      expect(topList.length).toBe(5);
      for (let k = 1; k < topList.length; k++) {
        expect((topList[k - 1]?.lines ?? 0) >= (topList[k]?.lines ?? 0)).toBe(true);
      }
    }
    expect(elapsedMs).toBeLessThan(1000);
  });
});
