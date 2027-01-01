// Parity and linear-time regression tests for diagnostics indexing, single-pass
// fixit assembly, and regex hardening across delegation-detector, grade-findings,
// and check-docs-before-install.

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { breadthScore, matchPathTokens } from "../src/hooks/delegation-detector.ts";
import {
  applySafeFixits,
  createLineIndex,
  lineColToOffset,
  makeDiagnostic,
  offsetToLineCol,
} from "../src/lib/diagnostics.ts";
import { lintLinksDir } from "../src/lib/lint-links.ts";
import { extractInstallPackage } from "../src/scripts/check-docs-before-install.ts";
import { gradeFinding } from "../src/scripts/grade-findings.ts";
import { toDiagnostics } from "../src/scripts/lint-links.ts";

// Legacy reference regexes used strictly on short inputs to verify 100% parity.
const LEGACY_PATH_TOKEN = /\b[\w-]+\/[\w./-]+|\b[\w-]+\.(ts|tsx|js|jsx|md|json|css|scss)\b/gi;
const LEGACY_EXECUTE_PLAN = /execute\s+(the|that|this)?\s*plan/i;
const LEGACY_FILE_LINE = /[\w/.\-@[\]()]+\.\w+:\d+/g;
const LEGACY_UNIT =
  /\b\d[\d.,]*\s*(?:%|ms|s|sec|seconds?|min|minutes?|h|hours?|GB|MB|KB|kB|B|bytes?|rps|qps|lines?|files?|calls?|requests?)(?![\w])/gi;
const LEGACY_INSTALL =
  /(bun add|bun install|npm install|npx add|pnpm add|pnpm install|yarn add|bun i|npm i|pnpm i)\s/;
const LEGACY_STRIP_INSTALL =
  /.*(bun add|bun install|npm install|npx add|pnpm add|pnpm install|yarn add|bun i|npm i|pnpm i)\s+/;

function legacyExtractInstallPackage(cmd: string): string | null {
  if (!cmd || !LEGACY_INSTALL.test(cmd)) return null;
  const stripped = cmd.replace(LEGACY_STRIP_INSTALL, "");
  const firstArg = (stripped.split(/\s+/)[0] ?? "").replace(/@[^/]*$/, "");
  if (!firstArg || firstArg.startsWith("-")) return null;
  return firstArg;
}

function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe("createLineIndex and single-pass applySafeFixits", () => {
  test("createLineIndex matches offsetToLineCol and lineColToOffset across LF, CRLF, and bounds", () => {
    const samples = [
      "",
      "single line",
      "a\nb\nc",
      "a\nb\nc\n",
      "abc\r\ndef\r\nghi\r\n",
      "mixed\r\nlf\n\r\ntrailing\r",
    ];
    for (const text of samples) {
      const idx = createLineIndex(text);
      for (let off = -2; off <= text.length + 2; off++) {
        expect(idx.offsetToLineCol(off)).toEqual(offsetToLineCol(text, off));
      }
      for (let line = 0; line <= idx.lineCount + 2; line++) {
        for (let col = 0; col <= 12; col++) {
          expect(idx.lineColToOffset(line, col)).toBe(lineColToOffset(text, line, col));
        }
      }
    }
  });

  test("500 offsetToLineCol lookups on a 110 KB file complete in under 5 ms with createLineIndex", () => {
    const lines: string[] = [];
    for (let i = 0; i < 2000; i++) {
      lines.push(`line-${String(i).padStart(4, "0")}: ${"x".repeat(42)}`);
    }
    const text = lines.join("\n");
    expect(text.length).toBeGreaterThan(100_000);

    const offsets = Array.from({ length: 500 }, (_, i) => Math.floor((i * text.length) / 500));

    // Warmup once, then measure.
    createLineIndex(text).offsetToLineCol(offsets[0] as number);
    const start = performance.now();
    const index = createLineIndex(text);
    const results = offsets.map((off) => index.offsetToLineCol(off));
    const elapsed = performance.now() - start;

    expect(elapsed).toBeLessThan(5);
    // Spot-check parity against standalone offsetToLineCol.
    for (const i of [0, 1, 123, 250, 499]) {
      expect(results[i]).toEqual(offsetToLineCol(text, offsets[i] as number));
    }
  });

  test("applySafeFixits produces byte-identical output for 1,000 spans including insertions, deletions, and overlaps", async () => {
    const dir = await mkdtemp(join(tmpdir(), "engine-fixits-linear-"));
    try {
      const lineCount = 1000;
      const lines = Array.from(
        { length: lineCount },
        (_, i) => `item_${String(i).padStart(4, "0")} = "placeholder_value_${i}";`,
      );
      const original = `${lines.join("\n")}\n`;
      const file = join(dir, "many.ts");
      await writeFile(file, original, "utf8");

      const fixits = lines.map((_, i) => ({
        edit: "replace-span" as const,
        file,
        line: i + 1,
        col: 14,
        len: `placeholder_value_${i}`.length,
        text: i % 3 === 0 ? "" : i % 3 === 1 ? `v${i}` : `expanded_replacement_value_${i}`,
        applies: true,
      }));
      // Shuffle into non-sorted order and add an overlapping pair on line 1.
      const shuffled = [...fixits].reverse();
      shuffled.push(
        { edit: "replace-span", file, line: 1, col: 1, len: 4, text: "XXXX", applies: true },
        { edit: "replace-span", file, line: 1, col: 3, len: 4, text: "YYYY", applies: true },
      );

      const summary = await applySafeFixits([
        makeDiagnostic({
          severity: "error",
          file,
          line: 1,
          col: 1,
          message: "bulk fix",
          fixits: shuffled,
        }),
      ]);

      expect(summary.applied).toBe(lineCount);
      expect(summary.skipped).toBe(2);

      const expectedLines = lines.map((_, i) => {
        const rep = i % 3 === 0 ? "" : i % 3 === 1 ? `v${i}` : `expanded_replacement_value_${i}`;
        return `item_${String(i).padStart(4, "0")} = "${rep}";`;
      });
      expect(await readFile(file, "utf8")).toBe(`${expectedLines.join("\n")}\n`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lint-links toDiagnostics resolves repeated links, anchors, and inline refs accurately", async () => {
    const dir = await mkdtemp(join(tmpdir(), "engine-lint-links-diag-"));
    try {
      const targetDir = join(dir, "docs");
      await mkdir(targetDir, { recursive: true });
      await writeFile(join(targetDir, "guide.md"), "# Guide\n\n## Section One\n", "utf8");
      const body = [
        "# Index",
        "First: [Guide](./old/guide.md)",
        "Second: [Guide](./old/guide.md)",
        "Anchor 1: [S](./docs/guide.md#section-1)",
        "Anchor 2: [S](./docs/guide.md#section-1)",
        "Inline 1: `src/missing.ts`",
        "Inline 2: `src/missing.ts`",
      ].join("\n");
      await writeFile(join(dir, "index.md"), `${body}\n`, "utf8");

      const result = await lintLinksDir(dir);
      const diags = await toDiagnostics(dir, result);
      expect(diags).toHaveLength(6);

      const missingFileLines = diags
        .filter((d) => d.message.includes("./old/guide.md"))
        .map((d) => d.line);
      expect(missingFileLines).toEqual([2, 3]);

      const missingAnchorLines = diags
        .filter((d) => d.flag === "missing-anchor")
        .map((d) => d.line);
      expect(missingAnchorLines).toEqual([4, 5]);

      const inlineLines = diags
        .filter((d) => d.message.includes("`src/missing.ts`"))
        .map((d) => d.line);
      expect(inlineLines).toEqual([6, 7]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("delegation-detector regex parity and linear-time guarantees", () => {
  test("matchPathTokens has 100% token-for-token parity on edge cases and 500 fuzzed strings", () => {
    const edgeCases = [
      "",
      "plain words only",
      "--foo/bar",
      "-foo.ts",
      "a-/b",
      "a--/b",
      "foo.ts/bar",
      "foo.ts/bar/baz",
      "foo.ts-bar/baz",
      "foo.ts-bar.ts",
      "foo.ts-.ts",
      "foo.tsx/bar",
      "foo.ts.js",
      "foo.txt/bar",
      "a.txt-b/c",
      "--/bar/baz",
      "--/a.ts",
      "---.ts",
      "---.ts/bar",
      "src/a/b.ts",
      "a/b/c.md d.json e.css f.scss g.jsx h.tsx i.js",
      "a -/b a.-/b x-/y",
      "foo/ foo/. foo/bar/ -/-/-/",
    ];

    for (const sample of edgeCases) {
      expect(matchPathTokens(sample)).toEqual(sample.match(LEGACY_PATH_TOKEN) ?? []);
    }

    const prng = makePrng(0xdecafbad);
    const tokens = ["a", "b", "foo", "-", "--", "/", ".", "ts", "tsx", "js", "md", "txt", " "];
    for (let i = 0; i < 500; i++) {
      const len = 1 + Math.floor(prng() * 18);
      let s = "";
      for (let j = 0; j < len; j++) {
        s += tokens[Math.floor(prng() * tokens.length)] as string;
      }
      expect(matchPathTokens(s)).toEqual(s.match(LEGACY_PATH_TOKEN) ?? []);
    }
  });

  test("execute plan phrase matches identically across variants", () => {
    const cases = [
      "execute plan",
      "execute   plan",
      "execute the plan",
      "execute   that   plan",
      "execute thisplan",
      "EXECUTE\t\nTHIS\nPLAN",
      "executeplan",
      "execute a plan",
    ];
    for (const sample of cases) {
      const expected = sample.match(LEGACY_EXECUTE_PLAN);
      const actual = breadthScore(sample);
      if (expected) {
        expect(actual.score).toBe(2);
        expect(actual.reasons).toContain(`breadth phrase matched: "${expected[0]}"`);
      } else {
        expect(actual.score).toBe(0);
      }
    }
  });

  test("adversarial 40 KB kebab-case, hyphen-slash, and whitespace prompts finish in under 5 ms", () => {
    const inputs = [
      "a-".repeat(20_000),
      "-/".repeat(20_000),
      `foo.ts${"-a".repeat(20_000)}`,
      `execute${" ".repeat(40_000)}X`,
      `execute${" ".repeat(20_000)}the${" ".repeat(20_000)}X`,
    ];
    // Warmup JIT.
    breadthScore("a-b-c");

    for (const input of inputs) {
      const start = performance.now();
      const res = breadthScore(input);
      const elapsed = performance.now() - start;
      expect(elapsed).toBeLessThan(5);
      expect(res.score).toBe(0);
    }
  });
});

describe("grade-findings regex parity and linear-time guarantees", () => {
  test("FILE_LINE and UNIT match legacy behavior on edge cases and 500 fuzzed findings", () => {
    const edgeCases = [
      "src/a.ts:10",
      "(foo/bar.ts:42)",
      "@scope/pkg/index.ts:1",
      "[app]/page.tsx:99",
      "src/api/",
      "foo:10",
      ".ts:10",
      ".5ms",
      "0.5ms",
      "p99.5ms",
      "v1.5s",
      "1.2.3.4",
      "100ms",
      "1,000ms",
      "100ms.5ms",
      "100. 5ms",
      "100..5ms",
      "100.5.ms",
      "1.2s3.4s",
      "1.2b.3ms",
      "100%5ms",
      "100% 5ms",
      "4.2 s and 12 requests and 3.5 KB",
    ];

    for (const sample of edgeCases) {
      const graded = gradeFinding({ id: "F1", status: "CONFIRMED", issue: sample });
      const expectedGrounded = (sample.match(LEGACY_FILE_LINE)?.length ?? 0) > 0;
      const expectedEvidence = sample.match(LEGACY_UNIT)?.length ?? 0;
      expect(graded.grade).toMatchObject({
        grounded: expectedGrounded,
        evidence: expectedEvidence,
      });
    }

    const prng = makePrng(0x5eed1234);
    const parts = [
      "1",
      "25",
      ".",
      ",",
      "..",
      " ",
      "ms",
      "s",
      "%",
      "KB",
      "a",
      "p99",
      "/",
      ":",
      "(",
      ")",
      "ts",
    ];
    for (let i = 0; i < 500; i++) {
      const len = 1 + Math.floor(prng() * 20);
      let s = "";
      for (let j = 0; j < len; j++) {
        s += parts[Math.floor(prng() * parts.length)] as string;
      }
      const graded = gradeFinding({ id: "FZ", status: "CONFIRMED", issue: s });
      const expectedGrounded = (s.match(LEGACY_FILE_LINE)?.length ?? 0) > 0;
      const expectedEvidence = s.match(LEGACY_UNIT)?.length ?? 0;
      expect(graded.grade).toMatchObject({
        grounded: expectedGrounded,
        evidence: expectedEvidence,
      });
    }
  });

  test("adversarial 40 KB dotted tokens and numbers finish in under 5 ms", () => {
    const inputs = [
      "a.".repeat(20_000),
      "1.".repeat(20_000),
      "1..".repeat(13_333),
      "1.,".repeat(13_333),
      `${"a.".repeat(10_000)} ${"1.".repeat(10_000)}`,
    ];
    // Warmup JIT.
    gradeFinding({ id: "W", status: "CONFIRMED", issue: "src/a.ts:1 10ms" });

    for (const issue of inputs) {
      const start = performance.now();
      const graded = gradeFinding({ id: "ADV", status: "CONFIRMED", issue });
      const elapsed = performance.now() - start;
      expect(elapsed).toBeLessThan(5);
      expect(graded.status).toBe("PLAUSIBLE");
      expect(graded.grade).toMatchObject({ grounded: false, evidence: 0 });
    }
  });
});

describe("check-docs-before-install regex parity and linear-time guarantees", () => {
  test("extractInstallPackage matches legacy extraction across single-line, multiline, and chained commands", () => {
    const commands = [
      "",
      "git status",
      "bun add zod",
      "bun add zod@3.24.0",
      "bun add @scope/pkg@1.0.0",
      "bun i -D vitest",
      "npm install lodash",
      "pnpm i react",
      "cd app && bun add zod",
      "bun add foo && npm install bar",
      "echo hi\nbun add zod",
      "echo hi\r\nbun add zod",
      "bun add foo\nbun add bar",
      "echo hi\ncd app && yarn add chalk",
      "   \nbun add   esbuild@0.25",
    ];
    for (const cmd of commands) {
      expect(extractInstallPackage(cmd)).toBe(legacyExtractInstallPackage(cmd));
    }
  });

  test("adversarial long pre-install line finishes in under 5 ms with exact parity", () => {
    const cmd16k = `echo ${"a".repeat(16_000)}\nbun add zod`;
    const cmd40k = `echo ${"a".repeat(40_000)}\nbun add zod`;
    const cmdChained40k = `echo ${"a".repeat(40_000)} && bun add zod`;

    // Warmup JIT.
    extractInstallPackage("bun add zod");

    for (const [cmd, expected] of [
      [cmd16k, "echo"],
      [cmd40k, "echo"],
      [cmdChained40k, "zod"],
    ] as const) {
      const start = performance.now();
      const pkg = extractInstallPackage(cmd);
      const elapsed = performance.now() - start;
      expect(elapsed).toBeLessThan(5);
      expect(pkg).toBe(expected);
    }
  });
});
