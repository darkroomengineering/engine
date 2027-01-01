import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  formatNeverEntries,
  loadNeverList,
  loadNeverListFile,
  matchNeverEntries,
  NEVER_LIST_CANDIDATES,
  parseNeverListText,
} from "../src/lib/never-list.ts";
import { type NeverEntry, NeverListSchema } from "../src/schemas/never-list.ts";

const ROOT = resolve(import.meta.dir, "..");
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("NeverListSchema validation", () => {
  test("accepts minimal and full valid never lists", () => {
    const minimal = NeverListSchema.safeParse({ version: 1 });
    expect(minimal.success).toBe(true);
    if (minimal.success) {
      expect(minimal.data.entries).toEqual([]);
    }

    const full = NeverListSchema.safeParse({
      $schema:
        "https://raw.githubusercontent.com/darkroomengineering/engine/main/schemas/never-list.schema.json",
      version: 1,
      entries: [
        {
          id: "no-hand-edited-schemas",
          paths: ["schemas/**", "src/schemas/"],
          signature: "abcdef012345",
          rule: "Never hand-edit emitted JSON schemas under schemas/.",
          instead: "Edit the Zod source in src/schemas/ and run bun run schemas:emit.",
          reason: "Hand-edited schemas drift from Zod sources and fail CI freshness checks.",
          evidence: "PR #412 and PR #438 failed tests/schemas.test.ts.",
          addedAt: "2026-12-27",
        },
        {
          id: "no-direct-npm",
          paths: ["package.json", "src/scripts/*.ts"],
          rule: "Never invoke npm or npx for workspace installs.",
          instead: "Use bun add, bun run, or bunx.",
          reason: "Mixing package managers causes lockfile drift.",
          addedAt: "2026-12-27T07:45:00Z",
        },
      ],
    });
    expect(full.success).toBe(true);
  });

  test("rejects duplicate ids, bad ids, unsafe paths, bad signatures, unknown keys, and empty text", () => {
    const validEntry = {
      id: "valid-rule",
      paths: ["src/lib/**"],
      rule: "Do not do X.",
      instead: "Do Y instead.",
      reason: "X breaks invariant Z.",
    };

    // Duplicate ids
    const dup = NeverListSchema.safeParse({
      version: 1,
      entries: [validEntry, { ...validEntry }],
    });
    expect(dup.success).toBe(false);
    if (!dup.success) {
      expect(dup.error.issues[0]?.path).toEqual(["entries", 1, "id"]);
      expect(dup.error.issues[0]?.message).toContain("duplicate entry id");
    }

    // Non-kebab-case id
    expect(
      NeverListSchema.safeParse({
        version: 1,
        entries: [{ ...validEntry, id: "Bad_ID" }],
      }).success,
    ).toBe(false);

    // Unsafe paths
    for (const badPath of ["../escape", "/abs/path", "C:\\win\\path", "", "   ", "a\nb"]) {
      expect(
        NeverListSchema.safeParse({
          version: 1,
          entries: [{ ...validEntry, paths: [badPath] }],
        }).success,
        `path "${badPath}" should fail`,
      ).toBe(false);
    }

    // Empty paths array
    expect(
      NeverListSchema.safeParse({
        version: 1,
        entries: [{ ...validEntry, paths: [] }],
      }).success,
    ).toBe(false);

    // Invalid signatures
    for (const badSig of ["ABCDEF012345", "12345", "abcdef01234g", "abcdef0123456"]) {
      expect(
        NeverListSchema.safeParse({
          version: 1,
          entries: [{ ...validEntry, signature: badSig }],
        }).success,
        `signature "${badSig}" should fail`,
      ).toBe(false);
    }

    // Empty required text fields
    expect(
      NeverListSchema.safeParse({ version: 1, entries: [{ ...validEntry, rule: "   " }] }).success,
    ).toBe(false);
    expect(
      NeverListSchema.safeParse({ version: 1, entries: [{ ...validEntry, instead: "" }] }).success,
    ).toBe(false);
    expect(
      NeverListSchema.safeParse({ version: 1, entries: [{ ...validEntry, reason: "" }] }).success,
    ).toBe(false);

    // Invalid addedAt
    expect(
      NeverListSchema.safeParse({ version: 1, entries: [{ ...validEntry, addedAt: "yesterday" }] })
        .success,
    ).toBe(false);

    // Unknown top-level or entry keys (strictObject)
    expect(NeverListSchema.safeParse({ version: 1, extra: true }).success).toBe(false);
    expect(
      NeverListSchema.safeParse({ version: 1, entries: [{ ...validEntry, extra: 1 }] }).success,
    ).toBe(false);

    // Wrong version
    expect(NeverListSchema.safeParse({ version: 2, entries: [] }).success).toBe(false);
  });

  test("emitted schemas/never-list.schema.json carries canonical $id and title", async () => {
    const raw = await readFile(resolve(ROOT, "schemas/never-list.schema.json"), "utf8");
    const schema = JSON.parse(raw) as { $id?: string; title?: string };
    expect(schema.$id).toBe(
      "https://raw.githubusercontent.com/darkroomengineering/engine/main/schemas/never-list.schema.json",
    );
    expect(schema.title).toBe("Engine repo-local harness memory (never list)");
  });
});

describe("parseNeverListText, loadNeverListFile, and loadNeverList", () => {
  test("exports the expected candidate paths", () => {
    expect(NEVER_LIST_CANDIDATES).toEqual([
      ".engine/never.json",
      ".engine/never.yaml",
      ".engine/never.yml",
    ]);
  });

  test("returns empty list with source 'none' when no candidate file exists", async () => {
    const repo = await makeTempDir("never-list-empty-");
    const res = await loadNeverList(repo);
    expect(res).toEqual({
      ok: true,
      list: { version: 1, entries: [] },
      source: "none",
    });
  });

  test("loads .engine/never.json and .engine/never.yaml cleanly", async () => {
    const jsonRepo = await makeTempDir("never-list-json-");
    await mkdir(join(jsonRepo, ".engine"), { recursive: true });
    await writeFile(
      join(jsonRepo, ".engine", "never.json"),
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "no-barrel-imports",
            paths: ["src/lib/**"],
            rule: "Never import from barrel index.ts files.",
            instead: "Import directly from the defining module.",
            reason: "Barrel imports pull unused code into hook cold starts.",
          },
        ],
      }),
    );

    const jsonRes = await loadNeverList(jsonRepo);
    expect(jsonRes.ok).toBe(true);
    if (jsonRes.ok) {
      expect(jsonRes.source).toBe(join(jsonRepo, ".engine", "never.json"));
      expect(jsonRes.list.entries).toHaveLength(1);
      expect(jsonRes.list.entries[0]?.id).toBe("no-barrel-imports");
    }

    const yamlRepo = await makeTempDir("never-list-yaml-");
    await mkdir(join(yamlRepo, ".engine"), { recursive: true });
    await writeFile(
      join(yamlRepo, ".engine", "never.yaml"),
      [
        "version: 1",
        "entries:",
        "  - id: quote-zsh-vars",
        "    paths:",
        "      - scripts/**",
        "    signature: 0123456789ab",
        "    rule: Never pass unquoted arrays in zsh scripts.",
        "    instead: Use quoted array expansion.",
        "    reason: Unquoted vars do not word-split in zsh.",
      ].join("\n"),
    );

    const yamlRes = await loadNeverList(yamlRepo);
    expect(yamlRes.ok).toBe(true);
    if (yamlRes.ok) {
      expect(yamlRes.source).toBe(join(yamlRepo, ".engine", "never.yaml"));
      expect(yamlRes.list.entries[0]?.signature).toBe("0123456789ab");
    }
  });

  test("fails closed on conflicting candidate files, missing explicit path, bad extension, or invalid content", async () => {
    const conflictRepo = await makeTempDir("never-list-conflict-");
    await mkdir(join(conflictRepo, ".engine"), { recursive: true });
    await writeFile(join(conflictRepo, ".engine", "never.json"), '{"version": 1, "entries": []}');
    await writeFile(join(conflictRepo, ".engine", "never.yml"), "version: 1\nentries: []\n");

    const conflict = await loadNeverList(conflictRepo);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.code).toBe("NEVER_LIST_CONFLICT");
    }

    const missingExplicit = await loadNeverList(conflictRepo, ".engine/missing.json");
    expect(missingExplicit.ok).toBe(false);
    if (!missingExplicit.ok) {
      expect(missingExplicit.code).toBe("NEVER_LIST_NOT_FOUND");
    }

    const badExt = await loadNeverListFile(join(conflictRepo, "never.txt"));
    expect(badExt.ok).toBe(false);
    if (!badExt.ok) {
      expect(badExt.code).toBe("INVALID_NEVER_LIST");
    }

    const emptyText = parseNeverListText("   ", "json", "inline.json");
    expect(emptyText.ok).toBe(false);
    if (!emptyText.ok) {
      expect(emptyText.code).toBe("INVALID_NEVER_LIST");
    }

    const badJson = parseNeverListText("{not valid", "json");
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) {
      expect(badJson.code).toBe("INVALID_NEVER_LIST");
    }

    const badSchema = parseNeverListText('{"version": 1, "entries": [{"id": "BAD"}]}', "json");
    expect(badSchema.ok).toBe(false);
    if (!badSchema.ok) {
      expect(badSchema.code).toBe("INVALID_NEVER_LIST");
      expect(badSchema.errors.length).toBeGreaterThan(0);
    }

    const danglingRepo = await makeTempDir("never-list-dangling-");
    await mkdir(join(danglingRepo, ".engine"), { recursive: true });
    await symlink(
      join(danglingRepo, "does-not-exist.json"),
      join(danglingRepo, ".engine", "never.json"),
    );
    const dangling = await loadNeverList(danglingRepo);
    expect(dangling.ok).toBe(false);
    if (!dangling.ok) {
      expect(dangling.code).toBe("INVALID_NEVER_LIST");
    }
  });
});

describe("matchNeverEntries and formatNeverEntries", () => {
  const entries: NeverEntry[] = [
    {
      id: "z-schema-rule",
      paths: ["schemas/**", "src/schemas/"],
      signature: "aaaaaaaaaaaa",
      rule: "Never hand-edit generated schemas.",
      instead: "Run bun run schemas:emit.",
      reason: "Prevents schema drift.",
      evidence: "CI failure #101",
    },
    {
      id: "a-hook-rule",
      paths: ["src/hooks/*.ts"],
      signature: "bbbbbbbbbbbb",
      rule: "Never write sync network calls in hooks.",
      instead: "Keep hooks local and under 100ms.",
      reason: "Hooks block every tool call.",
    },
    {
      id: "m-sql-rule",
      paths: ["db/migrations/**", "package.json"],
      rule: "Never edit already-shipped migrations.",
      instead: "Add a forward migration.",
      reason: "Applied checksums break production deployments.",
    },
  ];

  test("matches by exact file, directory prefix, and glob patterns", () => {
    expect(matchNeverEntries(entries, ["src/hooks/dispatch.ts"]).map((e) => e.id)).toEqual([
      "a-hook-rule",
    ]);
    expect(matchNeverEntries(entries, ["src/schemas/never-list.ts"]).map((e) => e.id)).toEqual([
      "z-schema-rule",
    ]);
    expect(matchNeverEntries(entries, ["package.json"]).map((e) => e.id)).toEqual(["m-sql-rule"]);
    expect(matchNeverEntries(entries, ["README.md"])).toEqual([]);
    expect(matchNeverEntries(entries, [])).toEqual([]);
  });

  test("matches by optional signature or signatures list without duplicating path matches", () => {
    expect(
      matchNeverEntries(entries, ["README.md"], { signature: "aaaaaaaaaaaa" }).map((e) => e.id),
    ).toEqual(["z-schema-rule"]);

    expect(
      matchNeverEntries(entries, ["src/hooks/dispatch.ts"], {
        signatures: ["aaaaaaaaaaaa", "bbbbbbbbbbbb"],
      }).map((e) => e.id),
    ).toEqual(["z-schema-rule", "a-hook-rule"]);
  });

  test("formatNeverEntries returns empty string when empty and deterministic sorted output when non-empty", () => {
    expect(formatNeverEntries([])).toBe("");

    const formatted = formatNeverEntries(entries.slice(0, 2));
    expect(formatted).toContain("Repo harness memory (2 rules):");
    expect(formatted.indexOf("- a-hook-rule")).toBeLessThan(formatted.indexOf("- z-schema-rule"));
    expect(formatted).toContain("[sig:aaaaaaaaaaaa]");
    expect(formatted).toContain("Never: Never hand-edit generated schemas.");
    expect(formatted).toContain("Instead: Run bun run schemas:emit.");
    expect(formatted).toContain("Why: Prevents schema drift.");
    expect(formatted).toContain("Evidence: CI failure #101");
  });

  test("handles normalization (./, backslashes, trailing slash) and 1,000 files x 20 entries deterministically", () => {
    const normalizedMatches = matchNeverEntries(entries, [
      "./src\\hooks\\dispatch.ts",
      ".//schemas/foo.json",
    ]);
    expect(normalizedMatches.map((e) => e.id)).toEqual(["z-schema-rule", "a-hook-rule"]);

    const bulkEntries: NeverEntry[] = Array.from({ length: 20 }, (_, idx) => ({
      id: `entry-${String(idx).padStart(2, "0")}`,
      paths: [
        `services/svc-${idx}/src/**/*.ts`,
        `services/svc-${idx}/migrations/`,
        `services/svc-${idx}/config/*.yml`,
      ],
      ...(idx === 19 ? { signature: "deadbeefcafe" } : {}),
      rule: `Never break svc-${idx}.`,
      instead: `Follow svc-${idx} guide.`,
      reason: `Protects svc-${idx}.`,
    }));

    // Files only touch even services (0, 2, ..., 18); entry-19 matches via signature alone
    const bulkFiles = Array.from({ length: 1000 }, (_, i) => {
      const svc = (i % 10) * 2;
      return `services/svc-${svc}/src/mod-${i}.ts`;
    });

    const matched = matchNeverEntries(bulkEntries, bulkFiles, { signature: "deadbeefcafe" });
    expect(matched.map((e) => e.id)).toEqual([
      "entry-00",
      "entry-02",
      "entry-04",
      "entry-06",
      "entry-08",
      "entry-10",
      "entry-12",
      "entry-14",
      "entry-16",
      "entry-18",
      "entry-19",
    ]);
  });
});
