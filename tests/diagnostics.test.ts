import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  applySafeFixits,
  attachFixitGuard,
  contentSha256,
  type Diagnostic,
  emitDiagnosticsJson,
  type FixSummary,
  formatDiagnosticsNdjson,
  frontmatterFindingToDiagnostic,
  lineColToOffset,
  makeDiagnostic,
  offsetToLineCol,
  parseDiagnosticFlags,
} from "../src/lib/diagnostics.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

async function makeFixture(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "engine-diagnostics-"));
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, body, "utf8");
  }
  return dir;
}

function runScript(
  scriptRel: string,
  args: string[],
): {
  exitCode: number;
  stdout: string;
  stderr: string;
} {
  const proc = Bun.spawnSync(["bun", join(REPO_ROOT, scriptRel), ...args], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function parseNdjson(output: string): Array<Diagnostic | FixSummary> {
  return output
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Diagnostic | FixSummary);
}

describe("parseDiagnosticFlags", () => {
  test("defaults to text format and no fix", () => {
    const parsed = parseDiagnosticFlags(["some/dir"]);
    expect(parsed.format).toBe("text");
    expect(parsed.fix).toBe(false);
    expect(parsed.positional).toEqual(["some/dir"]);
    expect(parsed.error).toBeNull();
  });

  test("supports --diagnostics-format=json, space-separated form, --json alias, and --fix", () => {
    expect(parseDiagnosticFlags(["--diagnostics-format=json", "--fix", "dir"])).toMatchObject({
      format: "json",
      fix: true,
      positional: ["dir"],
      error: null,
    });
    expect(parseDiagnosticFlags(["--diagnostics-format", "json"])).toMatchObject({
      format: "json",
      fix: false,
      error: null,
    });
    expect(parseDiagnosticFlags(["--json", "dir"])).toMatchObject({
      format: "json",
      positional: ["dir"],
      error: null,
    });
  });

  test("honors jsonAlias: false and extraFlags for scripts with legacy --json", () => {
    const parsed = parseDiagnosticFlags(["--json", "--ledger", "dir"], {
      jsonAlias: false,
      extraFlags: ["--json", "--ledger"],
    });
    expect(parsed.format).toBe("text");
    expect(parsed.extra.has("--json")).toBe(true);
    expect(parsed.extra.has("--ledger")).toBe(true);
    expect(parsed.positional).toEqual(["dir"]);
    expect(parsed.error).toBeNull();
  });

  test("rejects unsupported --diagnostics-format values and unknown flags", () => {
    expect(parseDiagnosticFlags(["--diagnostics-format=xml"]).error).toContain("Unsupported");
    expect(parseDiagnosticFlags(["--diagnostics-format"]).error).toContain("Missing value");
    const unknown = parseDiagnosticFlags(["--bogus"]);
    expect(unknown.unknownFlags).toEqual(["--bogus"]);
    expect(unknown.error).toContain("Unknown flag");
  });

  test("treats arguments after -- as positional", () => {
    const parsed = parseDiagnosticFlags(["--diagnostics-format=json", "--", "--literal-dir"]);
    expect(parsed.format).toBe("json");
    expect(parsed.positional).toEqual(["--literal-dir"]);
    expect(parsed.error).toBeNull();
  });
});

describe("NDJSON emission", () => {
  test("empty diagnostics with no summary emits empty output", () => {
    expect(formatDiagnosticsNdjson([])).toBe("");
    let written = "";
    emitDiagnosticsJson([], undefined, (chunk) => {
      written += chunk;
    });
    expect(written).toBe("");
  });

  test("emits exact Diagnostic and FixSummary NDJSON schema", () => {
    const diag = makeDiagnostic({
      severity: "error",
      file: "docs/a.md",
      line: 3,
      col: 12,
      message: "broken link",
      flag: "missing-file",
      help: "Update target",
      notes: [{ file: "docs/a.md", line: 3, col: 12, message: "only candidate" }],
      fixits: [
        {
          edit: "replace-span",
          file: "docs/a.md",
          line: 3,
          col: 12,
          len: 8,
          text: "./b.md",
          applies: true,
        },
      ],
    });
    const minimal = makeDiagnostic({
      severity: "warning",
      file: null,
      line: 0,
      col: 0,
      message: "repo warning",
    });
    const summary: FixSummary = {
      kind: "fix_summary",
      applied: 1,
      skipped: 0,
      text: "Applied 1 fix(es), skipped 0.",
    };

    let output = "";
    emitDiagnosticsJson([diag, minimal], summary, (chunk) => {
      output += chunk;
    });

    const records = parseNdjson(output);
    expect(records).toHaveLength(3);
    expect(records[0]).toEqual({
      kind: "diagnostic",
      severity: "error",
      file: "docs/a.md",
      line: 3,
      col: 12,
      message: "broken link",
      flag: "missing-file",
      help: "Update target",
      notes: [{ file: "docs/a.md", line: 3, col: 12, message: "only candidate" }],
      fixits: [
        {
          edit: "replace-span",
          file: "docs/a.md",
          line: 3,
          col: 12,
          len: 8,
          text: "./b.md",
          applies: true,
        },
      ],
    });
    expect(records[1]).toEqual({
      kind: "diagnostic",
      severity: "warning",
      file: null,
      line: 0,
      col: 0,
      message: "repo warning",
      notes: [],
      fixits: [],
    });
    expect("flag" in (records[1] as object)).toBe(false);
    expect("help" in (records[1] as object)).toBe(false);
    expect(records[2]).toEqual(summary);
  });
});

describe("offset/line-col conversion", () => {
  test("handles LF and CRLF round-trips and bounds", () => {
    const text = "abc\r\ndef\nghi";
    expect(offsetToLineCol(text, 0)).toEqual({ line: 1, col: 1 });
    expect(offsetToLineCol(text, 5)).toEqual({ line: 2, col: 1 });
    expect(offsetToLineCol(text, 7)).toEqual({ line: 2, col: 3 });
    expect(offsetToLineCol(text, 9)).toEqual({ line: 3, col: 1 });

    expect(lineColToOffset(text, 1, 1)).toBe(0);
    expect(lineColToOffset(text, 1, 4)).toBe(3); // EOL insertion before \r\n
    expect(lineColToOffset(text, 1, 5)).toBeNull();
    expect(lineColToOffset(text, 2, 1)).toBe(5);
    expect(lineColToOffset(text, 4, 1)).toBeNull();
    expect(lineColToOffset(text, 0, 1)).toBeNull();
  });
});

describe("applySafeFixits", () => {
  test("applies multiple non-overlapping fixits in reverse offset order across same and multiple lines", async () => {
    const dir = await makeFixture({
      "sample.txt": "alpha beta gamma\nsecond line\nthird word\n",
    });
    try {
      const file = join(dir, "sample.txt");
      const diags: Diagnostic[] = [
        makeDiagnostic({
          severity: "error",
          file,
          line: 1,
          col: 1,
          message: "multi-fixit",
          fixits: [
            // Deliberately unsorted order (earlier offset first, plus different replacement lengths).
            { edit: "replace-span", file, line: 1, col: 1, len: 5, text: "A", applies: true },
            {
              edit: "replace-span",
              file,
              line: 1,
              col: 12,
              len: 5,
              text: "GAMMA_EXPANDED",
              applies: true,
            },
            { edit: "replace-span", file, line: 3, col: 7, len: 4, text: "TERM", applies: true },
            // Zero-length insertion at EOL of line 2.
            { edit: "replace-span", file, line: 2, col: 12, len: 0, text: "!", applies: true },
          ],
        }),
      ];

      const summary = await applySafeFixits(diags);
      expect(summary).toEqual({
        kind: "fix_summary",
        applied: 4,
        skipped: 0,
        text: "Applied 4 fix(es), skipped 0.",
      });
      expect(await readFile(file, "utf8")).toBe(
        "A beta GAMMA_EXPANDED\nsecond line!\nthird TERM\n",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("applies adjacent non-overlapping spans cleanly", async () => {
    const dir = await makeFixture({ "adj.txt": "foobar\n" });
    try {
      const file = join(dir, "adj.txt");
      const diag = makeDiagnostic({
        severity: "error",
        file,
        line: 1,
        col: 1,
        message: "adjacent",
        fixits: [
          { edit: "replace-span", file, line: 1, col: 1, len: 3, text: "FOO", applies: true },
          { edit: "replace-span", file, line: 1, col: 4, len: 3, text: "BAR!", applies: true },
        ],
      });
      const summary = await applySafeFixits([diag]);
      expect(summary.applied).toBe(2);
      expect(summary.skipped).toBe(0);
      expect(await readFile(file, "utf8")).toBe("FOOBAR!\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("skips overlapping spans, applies: false suggestions, and out-of-bounds spans", async () => {
    const dir = await makeFixture({ "mix.txt": "0123456789\nabcdef\n" });
    try {
      const file = join(dir, "mix.txt");
      const missingFile = join(dir, "does-not-exist.txt");
      const diag = makeDiagnostic({
        severity: "error",
        file,
        line: 1,
        col: 1,
        message: "mixed fixits",
        fixits: [
          // Overlapping pair on line 1: [1..5) and [3..7) — both must be skipped.
          { edit: "replace-span", file, line: 1, col: 2, len: 4, text: "XXXX", applies: true },
          { edit: "replace-span", file, line: 1, col: 4, len: 4, text: "YYYY", applies: true },
          // Ambiguous suggestion (applies: false) — skipped.
          { edit: "replace-span", file, line: 2, col: 1, len: 3, text: "ABC", applies: false },
          // Out-of-bounds line / col / len — all skipped.
          { edit: "replace-span", file, line: 99, col: 1, len: 1, text: "Z", applies: true },
          { edit: "replace-span", file, line: 2, col: 50, len: 1, text: "Z", applies: true },
          { edit: "replace-span", file, line: 2, col: 1, len: 500, text: "Z", applies: true },
          {
            edit: "replace-span",
            file: missingFile,
            line: 1,
            col: 1,
            len: 1,
            text: "Z",
            applies: true,
          },
          // Disjoint valid fixit on line 2 — must still apply!
          { edit: "replace-span", file, line: 2, col: 4, len: 3, text: "DEF", applies: true },
        ],
      });

      const summary = await applySafeFixits([diag]);
      expect(summary.applied).toBe(1);
      expect(summary.skipped).toBe(7);
      expect(await readFile(file, "utf8")).toBe("0123456789\nabcDEF\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("preserves CRLF line endings when applying fixits", async () => {
    const dir = await makeFixture({ "crlf.txt": "first line\r\nsecond bad line\r\n" });
    try {
      const file = join(dir, "crlf.txt");
      const diag = makeDiagnostic({
        severity: "error",
        file,
        line: 2,
        col: 8,
        message: "crlf fix",
        fixits: [
          { edit: "replace-span", file, line: 2, col: 8, len: 3, text: "good", applies: true },
        ],
      });
      const summary = await applySafeFixits([diag]);
      expect(summary.applied).toBe(1);
      expect(await readFile(file, "utf8")).toBe("first line\r\nsecond good line\r\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("skips stale fixits when file hash or expected span changed concurrently without altering NDJSON schema", async () => {
    const original = "alpha beta\n";
    const dir = await makeFixture({ "stale.txt": original });
    try {
      const file = join(dir, "stale.txt");
      const hashGuarded = attachFixitGuard(
        { edit: "replace-span", file, line: 1, col: 1, len: 5, text: "ALPHA", applies: true },
        { fileHash: contentSha256(original), expectedText: "alpha" },
      );
      const spanGuarded = attachFixitGuard(
        { edit: "replace-span", file, line: 1, col: 7, len: 4, text: "BETA", applies: true },
        { expectedText: "beta" },
      );

      // NDJSON wire shape stays strictly clean (no internal guard properties leaked).
      const serialized = JSON.parse(
        formatDiagnosticsNdjson([
          makeDiagnostic({
            severity: "error",
            file,
            line: 1,
            col: 1,
            message: "stale check",
            fixits: [hashGuarded],
          }),
        ]).trim(),
      ) as Diagnostic;
      expect(Object.keys(serialized.fixits[0] as object).sort()).toEqual([
        "applies",
        "col",
        "edit",
        "file",
        "len",
        "line",
        "text",
      ]);

      // Simulate concurrent edit to another part of the file before applySafeFixits runs.
      const concurrent = "alpha beta // edited\n";
      await writeFile(file, concurrent, "utf8");
      const hashResult = await applySafeFixits([
        makeDiagnostic({
          severity: "error",
          file,
          line: 1,
          col: 1,
          message: "hash guard",
          fixits: [hashGuarded],
        }),
      ]);
      expect(hashResult).toMatchObject({ applied: 0, skipped: 1 });
      expect(await readFile(file, "utf8")).toBe(concurrent);

      // Simulate concurrent edit to the exact span for expectedText guard.
      const spanChanged = "alpha gamma\n";
      await writeFile(file, spanChanged, "utf8");
      const spanResult = await applySafeFixits([
        makeDiagnostic({
          severity: "error",
          file,
          line: 1,
          col: 7,
          message: "span guard",
          fixits: [spanGuarded],
        }),
      ]);
      expect(spanResult).toMatchObject({ applied: 0, skipped: 1 });
      expect(await readFile(file, "utf8")).toBe(spanChanged);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI integration — real lint-*.ts scripts", () => {
  test("lint-links.ts emits NDJSON diagnostics and applies only unambiguous --fix edits", async () => {
    const dir = await makeFixture({
      "index.md": [
        "# Index",
        "",
        "Unique move: [Guide](./old/guide.md)",
        "Bad anchor: [Heading](./docs/guide.md#whats-on-and-how)",
        "Ambiguous: [Dup](./missing/dup.md)",
        "",
      ].join("\n"),
      "docs/guide.md": "# Guide\n\n## What's on — and how\n",
      "a/dup.md": "# Dup A\n",
      "b/dup.md": "# Dup B\n",
    });

    try {
      // 1. JSON diagnostics without --fix
      const check = runScript("src/scripts/lint-links.ts", ["--diagnostics-format=json", dir]);
      expect(check.exitCode).toBe(1);
      const records = parseNdjson(check.stdout);
      expect(records).toHaveLength(3);
      for (const r of records) {
        expect(r.kind).toBe("diagnostic");
      }

      const diags = records as Diagnostic[];
      const uniqueDiag = diags.find((d) => d.message.includes("./old/guide.md"));
      const anchorDiag = diags.find((d) => d.flag === "missing-anchor");
      const ambigDiag = diags.find((d) => d.message.includes("./missing/dup.md"));

      expect(uniqueDiag?.line).toBe(3);
      expect(uniqueDiag?.fixits).toHaveLength(1);
      expect(uniqueDiag?.fixits[0]?.applies).toBe(true);
      expect(uniqueDiag?.fixits[0]?.text).toBe("./docs/guide.md");

      expect(anchorDiag?.line).toBe(4);
      expect(anchorDiag?.fixits).toHaveLength(1);
      expect(anchorDiag?.fixits[0]?.applies).toBe(true);
      expect(anchorDiag?.fixits[0]?.text).toBe("whats-on--and-how");

      expect(ambigDiag?.line).toBe(5);
      expect(ambigDiag?.fixits.length).toBe(2);
      expect(ambigDiag?.fixits.every((f) => f.applies === false)).toBe(true);

      // 2. JSON diagnostics with --fix: fixes unique link + anchor, skips ambiguous dup.md
      const fixed = runScript("src/scripts/lint-links.ts", [
        "--diagnostics-format=json",
        "--fix",
        dir,
      ]);
      expect(fixed.exitCode).toBe(1); // Ambiguous link still broken
      const fixRecords = parseNdjson(fixed.stdout);
      const fixSummary = fixRecords.at(-1) as FixSummary;
      expect(fixSummary.kind).toBe("fix_summary");
      expect(fixSummary.applied).toBe(2);
      expect(fixSummary.skipped).toBe(2);

      const after = await readFile(join(dir, "index.md"), "utf8");
      expect(after).toContain("[Guide](./docs/guide.md)");
      expect(after).toContain("[Heading](./docs/guide.md#whats-on--and-how)");
      expect(after).toContain("[Dup](./missing/dup.md)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lint-links.ts --fix exits 0 when every error is unambiguously fixed, and exits 2 on bad flags", async () => {
    const dir = await makeFixture({
      "index.md": "# Index\n\nSee [Guide](./old/guide.md).\n",
      "nested/guide.md": "# Guide\n",
    });

    try {
      const bad = runScript("src/scripts/lint-links.ts", ["--diagnostics-format=yaml", dir]);
      expect(bad.exitCode).toBe(2);

      const res = runScript("src/scripts/lint-links.ts", [
        "--diagnostics-format=json",
        "--fix",
        dir,
      ]);
      expect(res.exitCode).toBe(0);
      const records = parseNdjson(res.stdout);
      const summary = records.at(-1) as FixSummary;
      expect(summary).toMatchObject({ kind: "fix_summary", applied: 1, skipped: 0 });
      expect(await readFile(join(dir, "index.md"), "utf8")).toContain("[Guide](./nested/guide.md)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lint-links.ts --fix percent-encodes special characters per path segment", async () => {
    const dir = await makeFixture({
      "index.md": "# Index\n\nSee [Guide](./old/my%20guide%3F.md).\n",
      "docs#archive/my guide?.md": "# Guide\n",
    });

    try {
      const res = runScript("src/scripts/lint-links.ts", [
        "--diagnostics-format=json",
        "--fix",
        dir,
      ]);
      expect(res.exitCode).toBe(0);
      const after = await readFile(join(dir, "index.md"), "utf8");
      expect(after).toContain("[Guide](./docs%23archive/my%20guide%3F.md)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lint-agents.ts preserves quoting and quotes YAML reserved words when normalizing name", async () => {
    const dir = await makeFixture({
      "true.md": [
        "---",
        'name: "True"',
        "description: Keeps YAML string quoting when normalizing reserved words.",
        "---",
        "# Body",
        "",
      ].join("\n"),
      "null.md": [
        "---",
        "name: Null",
        "description: Quotes unquoted YAML reserved words on normalization.",
        "---",
        "# Body",
        "",
      ].join("\n"),
      "single-quoted.md": [
        "---",
        "name: 'Single_Quoted'",
        "description: Preserves single-quoted scalar style.",
        "---",
        "# Body",
        "",
      ].join("\n"),
    });

    try {
      const res = runScript("src/scripts/lint-agents.ts", [
        "--diagnostics-format=json",
        "--fix",
        dir,
      ]);
      expect(res.exitCode).toBe(0);
      expect(await readFile(join(dir, "true.md"), "utf8")).toContain('name: "true"');
      expect(await readFile(join(dir, "null.md"), "utf8")).toContain('name: "null"');
      expect(await readFile(join(dir, "single-quoted.md"), "utf8")).toContain(
        "name: 'single-quoted'",
      );

      // Direct unit check for numeric YAML scalar quoting.
      const numericDiag = frontmatterFindingToDiagnostic({
        file: "123.md",
        text: "---\nname: 123\ndescription: Numeric stem\n---\n",
        severity: "error",
        rule: "schema",
        message: "name: Invalid input: expected string",
        expectedName: "123",
      });
      expect(numericDiag.fixits[0]?.text).toBe('"123"');
      expect(numericDiag.fixits[0]?.applies).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lint-agents.ts emits NDJSON diagnostics and normalizes unambiguous name casing on --fix", async () => {
    const dir = await makeFixture({
      "my-agent.md": [
        "---",
        "name: My_Agent",
        "description: Handles agent tasks reliably.",
        "---",
        "# Body",
        "",
      ].join("\n"),
      "other-agent.md": [
        "---",
        "name: unrelated-name",
        "description: Handles other tasks reliably.",
        "---",
        "# Body",
        "",
      ].join("\n"),
    });

    try {
      const res = runScript("src/scripts/lint-agents.ts", [
        "--diagnostics-format=json",
        "--fix",
        dir,
      ]);
      expect(res.exitCode).toBe(1); // unrelated-name remains unfixed
      const records = parseNdjson(res.stdout);
      const summary = records.at(-1) as FixSummary;
      expect(summary).toMatchObject({ kind: "fix_summary", applied: 1, skipped: 1 });

      expect(await readFile(join(dir, "my-agent.md"), "utf8")).toContain("name: my-agent");
      expect(await readFile(join(dir, "other-agent.md"), "utf8")).toContain("name: unrelated-name");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lint-shortcuts.ts supports --diagnostics-format=json while preserving legacy --json", async () => {
    const dir = await makeFixture({
      "src/a.ts": "// SHORTCUT: naive cache\nexport const x = 1;\n",
    });

    try {
      const ndjson = runScript("src/scripts/lint-shortcuts.ts", ["--diagnostics-format=json", dir]);
      expect(ndjson.exitCode).toBe(1);
      const records = parseNdjson(ndjson.stdout) as Diagnostic[];
      expect(records.length).toBeGreaterThanOrEqual(2);
      expect(records[0]).toMatchObject({
        kind: "diagnostic",
        severity: "error",
        line: 1,
        col: 4,
        flag: "no-upgrade-trigger",
      });

      const legacy = runScript("src/scripts/lint-shortcuts.ts", ["--json", dir]);
      expect(legacy.exitCode).toBe(1);
      const parsed = JSON.parse(legacy.stdout) as { markers: unknown[]; findings: unknown[] };
      expect(Array.isArray(parsed.markers)).toBe(true);
      expect(Array.isArray(parsed.findings)).toBe(true);

      const badCombo = runScript("src/scripts/lint-shortcuts.ts", ["--json", "--fix", dir]);
      expect(badCombo.exitCode).toBe(2);
      expect(badCombo.stderr).toContain("--diagnostics-format=json --fix");

      const badBothJson = runScript("src/scripts/lint-shortcuts.ts", [
        "--json",
        "--diagnostics-format=json",
        dir,
      ]);
      expect(badBothJson.exitCode).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lint-skills.ts emits NDJSON diagnostics for invalid skill frontmatter", async () => {
    const dir = await makeFixture({
      "bad-skill/SKILL.md": [
        "---",
        "name: bad-skill",
        "description: Has <angle> brackets. Triggers test.",
        "---",
        "# Skill",
        "",
      ].join("\n"),
    });

    try {
      const res = runScript("src/scripts/lint-skills.ts", ["--diagnostics-format=json", dir]);
      expect(res.exitCode).toBe(1);
      const records = parseNdjson(res.stdout) as Diagnostic[];
      const angle = records.find((d) => d.flag === "no-angle-brackets");
      expect(angle).toBeDefined();
      expect(angle?.severity).toBe("error");
      expect(angle?.line).toBe(3);
      expect(angle?.col).toBe(18);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
