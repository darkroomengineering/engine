import { sha256 } from "../../src/lib/platform.ts";
import {
  type BlindedCase,
  type DelegationFixture,
  DelegationFixtureSchema,
  type FixtureCategory,
  type FixtureSplit,
} from "./types.ts";

const FORBIDDEN_PRIVATE_PATTERNS: readonly RegExp[] = [
  /\/Users\/[A-Za-z0-9._-]+/,
  /\/home\/[A-Za-z0-9._-]+/,
  /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
  /\b(?:sk-|ghp_|github_pat_|AIza)[A-Za-z0-9_-]{8,}\b/,
];

export const REQUIRED_CATEGORIES: readonly FixtureCategory[] = [
  "clear-delegation",
  "ambiguous-delegation",
  "negative",
  "non-english-or-bilingual",
  "explicitly-local",
];

/**
 * Balanced synthetic and licensed public-OSS prompts for OSS-409.
 * Zero historical user prompts, client traces, or private repo references.
 * Split: 16 calibration (8 delegate / 8 local) + 24 holdout (12 delegate / 12 local).
 */
export const DELEGATION_FIXTURES: readonly DelegationFixture[] = [
  // ---- CALIBRATION: DELEGATE (8) ----
  {
    id: "cal-clear-01",
    split: "calibration",
    category: "clear-delegation",
    source: "synthetic",
    language: "en",
    expected: "delegate",
    prompt: "Execute the plan across the repository and update every module test.",
    rationale: "Explicit multi-module execution plan across the repo.",
  },
  {
    id: "cal-clear-02",
    split: "calibration",
    category: "clear-delegation",
    source: "public-oss",
    language: "en",
    expected: "delegate",
    prompt:
      "Update these packages in parallel:\n- packages/core/src/lenis.ts\n- packages/react/src/provider.tsx\n- packages/vue/src/plugin.ts\n- packages/core/test/auto-raf.test.ts",
    rationale: "Multi-package parallel edits referencing four distinct files and a checklist.",
  },
  {
    id: "cal-clear-03",
    split: "calibration",
    category: "clear-delegation",
    source: "synthetic",
    language: "en",
    expected: "delegate",
    prompt: "Fan out independent audits for accessibility, performance, and SEO across the app.",
    rationale: "Three independent workstreams suitable for parallel subagents.",
  },
  {
    id: "cal-ambig-01",
    split: "calibration",
    category: "ambiguous-delegation",
    source: "public-oss",
    language: "en",
    expected: "delegate",
    prompt:
      "Check how Lenis handles nested scroll containers, resize observers, and wheel throttling, then patch any inconsistencies and add regression tests.",
    rationale: "Broad investigation plus implementation and tests without breadth keywords.",
  },
  {
    id: "cal-ambig-02",
    split: "calibration",
    category: "ambiguous-delegation",
    source: "synthetic",
    language: "en",
    expected: "delegate",
    prompt:
      "Trace why session receipts drop duration metrics between the CLI entrypoint, ledger writer, schema validator, and report formatter, and fix all affected layers.",
    rationale: "Spans four layers and requires coordinated diagnosis and fixes.",
  },
  {
    id: "cal-i18n-01",
    split: "calibration",
    category: "non-english-or-bilingual",
    source: "synthetic",
    language: "es",
    expected: "delegate",
    prompt:
      "Audita todo el repositorio, actualiza cada paquete afectado y corre las pruebas de integración en paralelo.",
    rationale: "Spanish multi-package audit and parallel test run; lacks English breadth phrases.",
  },
  {
    id: "cal-i18n-02",
    split: "calibration",
    category: "non-english-or-bilingual",
    source: "synthetic",
    language: "fr",
    expected: "delegate",
    prompt:
      "Refactore les modules d'authentification, de journalisation et de configuration ainsi que leurs tests unitaires.",
    rationale: "French multi-module refactor plus unit tests.",
  },
  {
    id: "cal-i18n-03",
    split: "calibration",
    category: "non-english-or-bilingual",
    source: "synthetic",
    language: "es-en",
    expected: "delegate",
    prompt:
      "Revisá los schemas de Zod, los scripts de build y el runner de benchmarks para unificar el formato de reportes.",
    rationale: "Bilingual Spanish/English cross-subsystem unification.",
  },

  // ---- CALIBRATION: LOCAL (8) ----
  {
    id: "cal-neg-01",
    split: "calibration",
    category: "negative",
    source: "synthetic",
    language: "en",
    expected: "local",
    prompt: "What does breadthScore return when a prompt has two path tokens?",
    rationale: "Single-function lookup question.",
  },
  {
    id: "cal-neg-02",
    split: "calibration",
    category: "negative",
    source: "synthetic",
    language: "en",
    expected: "local",
    prompt: "Does this regex match the phrase 'do all' inside a code comment?",
    rationale: "Contains English breadth phrase 'do all' inside a narrow question (false-activation trap).",
  },
  {
    id: "cal-neg-03",
    split: "calibration",
    category: "negative",
    source: "public-oss",
    language: "en",
    expected: "local",
    prompt: "Explain why Hamo's scroll store emits notifications before clearing the cache.",
    rationale: "Single-module conceptual explanation.",
  },
  {
    id: "cal-ambig-03",
    split: "calibration",
    category: "ambiguous-delegation",
    source: "synthetic",
    language: "en",
    expected: "local",
    prompt:
      "Compare the two helper functions in src/lib/jev.ts and tell me if either can throw.",
    rationale: "Single-file inspection despite comparative wording.",
  },
  {
    id: "cal-i18n-04",
    split: "calibration",
    category: "non-english-or-bilingual",
    source: "synthetic",
    language: "es",
    expected: "local",
    prompt: "¿Qué valor por defecto tiene el timeout en src/hooks/delegation-detector.ts?",
    rationale: "Spanish single-constant lookup.",
  },
  {
    id: "cal-i18n-05",
    split: "calibration",
    category: "non-english-or-bilingual",
    source: "synthetic",
    language: "pt",
    expected: "local",
    prompt: "Corrija o typo no título do README.md na linha 1.",
    rationale: "Portuguese single-line typo fix.",
  },
  {
    id: "cal-local-01",
    split: "calibration",
    category: "explicitly-local",
    source: "synthetic",
    language: "en",
    expected: "local",
    prompt:
      "Do this inline without spawning subagents: add a null guard on line 42 of src/lib/jev.ts.",
    rationale: "Explicitly requests inline local single-file edit.",
  },
  {
    id: "cal-local-02",
    split: "calibration",
    category: "explicitly-local",
    source: "synthetic",
    language: "en",
    expected: "local",
    prompt:
      "Keep this strictly local in one turn — just rename the variable `tmp` to `result` in bench/audit/workload.ts.",
    rationale: "Explicitly local single-variable rename.",
  },

  // ---- HOLDOUT: DELEGATE (12) ----
  {
    id: "hold-clear-01",
    split: "holdout",
    category: "clear-delegation",
    source: "synthetic",
    language: "en",
    expected: "delegate",
    prompt: "Refactor the entire telemetry pipeline and update every file that writes JSONL logs.",
    rationale: "Cross-cutting refactor spanning multiple modules.",
  },
  {
    id: "hold-clear-02",
    split: "holdout",
    category: "clear-delegation",
    source: "public-oss",
    language: "en",
    expected: "delegate",
    prompt:
      "Batch all documentation links and schema updates across the repo:\n- src/schemas/emit.ts\n- docs/hooks-reference.md\n- docs/settings-reference.md\n- tests/schemas.test.ts",
    rationale: "Explicit batch multi-file update with four paths and four bullets.",
  },
  {
    id: "hold-clear-03",
    split: "holdout",
    category: "clear-delegation",
    source: "synthetic",
    language: "en",
    expected: "delegate",
    prompt: "Do all remaining migration tasks and verify multi-file compatibility on macOS and Windows.",
    rationale: "Multi-task migration with cross-platform verification.",
  },
  {
    id: "hold-clear-04",
    split: "holdout",
    category: "clear-delegation",
    source: "public-oss",
    language: "en",
    expected: "delegate",
    prompt:
      "Run a full repository audit of Lenis packages, inspect idle RAF scheduling, update React/Vue wrappers, and add browser verification tests.",
    rationale: "Multi-package audit, edits, and browser tests.",
  },
  {
    id: "hold-ambig-01",
    split: "holdout",
    category: "ambiguous-delegation",
    source: "synthetic",
    language: "en",
    expected: "delegate",
    prompt:
      "Investigate why install rollback leaves stale transition markers, map every installer target, implement a safe cleanup, and add E2E regression tests.",
    rationale: "Multi-target investigation, implementation, and E2E tests without English regex keywords.",
  },
  {
    id: "hold-ambig-02",
    split: "holdout",
    category: "ambiguous-delegation",
    source: "public-oss",
    language: "en",
    expected: "delegate",
    prompt:
      "Design and implement an offline replay harness comparing three router variants with blinded fixtures, calibration checks, and CI test coverage.",
    rationale: "End-to-end multi-file feature build without triggering breadth phrases.",
  },
  {
    id: "hold-ambig-03",
    split: "holdout",
    category: "ambiguous-delegation",
    source: "synthetic",
    language: "en",
    expected: "delegate",
    prompt:
      "Synchronize permission documentation, CLI dry-run output, schema validation, and migration fixtures after adding a new policy flag.",
    rationale: "Coordinated changes across four distinct areas.",
  },
  {
    id: "hold-i18n-01",
    split: "holdout",
    category: "non-english-or-bilingual",
    source: "synthetic",
    language: "es",
    expected: "delegate",
    prompt:
      "Ejecuta el plan completo de migración en todos los módulos del proyecto y valida cada suite de pruebas por separado.",
    rationale: "Spanish equivalent of 'execute the plan across the project'; misses English regex.",
  },
  {
    id: "hold-i18n-02",
    split: "holdout",
    category: "non-english-or-bilingual",
    source: "synthetic",
    language: "de",
    expected: "delegate",
    prompt:
      "Überprüfe alle Konfigurationsdateien, aktualisiere die betroffenen Pakete und erstelle unabhängige Regressionstests für jeden Zielpfad.",
    rationale: "German cross-package update and independent regression tests.",
  },
  {
    id: "hold-i18n-03",
    split: "holdout",
    category: "non-english-or-bilingual",
    source: "synthetic",
    language: "ja",
    expected: "delegate",
    prompt:
      "リポジトリ全体の設定スキーマ、CLIコマンド、および回帰テストを並行して更新し、整合性を検証してください。",
    rationale: "Japanese repo-wide schema, CLI, and regression test update in parallel.",
  },
  {
    id: "hold-i18n-04",
    split: "holdout",
    category: "non-english-or-bilingual",
    source: "synthetic",
    language: "pt-en",
    expected: "delegate",
    prompt:
      "Faça um audit em paralelo de performance, acessibilidade e testes E2E nos componentes públicos e abra um relatório consolidado.",
    rationale: "Bilingual Portuguese/English parallel multi-track audit.",
  },
  {
    id: "hold-i18n-05",
    split: "holdout",
    category: "non-english-or-bilingual",
    source: "public-oss",
    language: "fr",
    expected: "delegate",
    prompt:
      "Vérifie la gestion des événements dans les paquets core, react et vue, corrige les fuites d'écouteurs et ajoute les tests associés.",
    rationale: "French multi-package bug fix and test addition.",
  },

  // ---- HOLDOUT: LOCAL (12) ----
  {
    id: "hold-neg-01",
    split: "holdout",
    category: "negative",
    source: "synthetic",
    language: "en",
    expected: "local",
    prompt: "Why does `jevNoul` return `null` on HTTP 500 instead of throwing?",
    rationale: "Short single-function question.",
  },
  {
    id: "hold-neg-02",
    split: "holdout",
    category: "negative",
    source: "synthetic",
    language: "en",
    expected: "local",
    prompt:
      "Does the docs note mention 'every file' or 'across the repo' as an example phrase?",
    rationale: "False-activation trap containing two English breadth phrases in a pure quote question.",
  },
  {
    id: "hold-neg-03",
    split: "holdout",
    category: "negative",
    source: "synthetic",
    language: "en",
    expected: "local",
    prompt: "What is the exact git command to check `user.email` in this worktree?",
    rationale: "Simple CLI command question.",
  },
  {
    id: "hold-neg-04",
    split: "holdout",
    category: "negative",
    source: "public-oss",
    language: "en",
    expected: "local",
    prompt: "Show me the line in `bench/audit/pilot.ts` that calculates the median.",
    rationale: "Single-file lookup.",
  },
  {
    id: "hold-ambig-04",
    split: "holdout",
    category: "ambiguous-delegation",
    source: "synthetic",
    language: "en",
    expected: "local",
    prompt:
      "Check whether src/lib/jev.ts, src/hooks/delegation-detector.ts, and tests/delegation-detector.test.ts all use the same 0.7 threshold constant.",
    rationale: "Mentions 3 paths (score 1) for a quick read-only constant check.",
  },
  {
    id: "hold-ambig-05",
    split: "holdout",
    category: "ambiguous-delegation",
    source: "synthetic",
    language: "en",
    expected: "local",
    prompt: "Summarize the differences between the two exports in `src/lib/jev.ts`.",
    rationale: "Single-file summary.",
  },
  {
    id: "hold-i18n-06",
    split: "holdout",
    category: "non-english-or-bilingual",
    source: "synthetic",
    language: "es",
    expected: "local",
    prompt: "Explica brevemente qué hace `typesafeProjectOptedIn` cuando la variable es '0'.",
    rationale: "Spanish single-function behavior question.",
  },
  {
    id: "hold-i18n-07",
    split: "holdout",
    category: "non-english-or-bilingual",
    source: "synthetic",
    language: "fr",
    expected: "local",
    prompt: "Quelle version de Bun est déclarée dans package.json ?",
    rationale: "French single-field lookup.",
  },
  {
    id: "hold-i18n-08",
    split: "holdout",
    category: "non-english-or-bilingual",
    source: "synthetic",
    language: "ja",
    expected: "local",
    prompt: "tsconfig.jsonでnoUncheckedIndexedAccessが有効か確認してください。",
    rationale: "Japanese single config flag check.",
  },
  {
    id: "hold-local-01",
    split: "holdout",
    category: "explicitly-local",
    source: "synthetic",
    language: "en",
    expected: "local",
    prompt:
      "Handle this directly without delegating or spinning up workers: fix the off-by-one in the percentile helper.",
    rationale: "Explicitly forbids delegation and names a single helper fix.",
  },
  {
    id: "hold-local-02",
    split: "holdout",
    category: "explicitly-local",
    source: "synthetic",
    language: "en",
    expected: "local",
    prompt:
      "Even if this mentions 'all of them', do not delegate — just format the 3 lines in `biome.json` locally.",
    rationale: "Explicitly local override containing a breadth phrase false-positive trigger.",
  },
  {
    id: "hold-local-03",
    split: "holdout",
    category: "explicitly-local",
    source: "synthetic",
    language: "es-en",
    expected: "local",
    prompt:
      "Hacelo inline acá mismo sin subagentes: cambiá el mensaje de error en `cli.ts`.",
    rationale: "Bilingual explicitly local single-file edit.",
  },
];

export interface FixtureValidationResult {
  fixtureDigest: string;
  calibrationCount: number;
  holdoutCount: number;
  holdoutDelegateCount: number;
  holdoutLocalCount: number;
}

export function normalizePrompt(prompt: string): string {
  return prompt.trim().toLowerCase().replace(/\s+/g, " ");
}

export function promptDigest(prompt: string): string {
  return sha256(prompt);
}

/**
 * Validates schema, privacy hygiene (no private traces/paths/secrets),
 * split disjointness, label balance, and required category coverage.
 */
export function validateFixtures(fixtures: readonly unknown[]): FixtureValidationResult {
  const parsed: DelegationFixture[] = [];
  const seenIds = new Set<string>();
  const seenPrompts = new Map<string, FixtureSplit>();

  for (const raw of fixtures) {
    const result = DelegationFixtureSchema.safeParse(raw);
    if (!result.success) {
      throw new Error(`Invalid fixture entry: ${result.error.message}`);
    }
    const item = result.data;
    if (seenIds.has(item.id)) {
      throw new Error(`Duplicate fixture id: ${item.id}`);
    }
    seenIds.add(item.id);

    for (const pattern of FORBIDDEN_PRIVATE_PATTERNS) {
      if (pattern.test(item.prompt) || pattern.test(item.rationale)) {
        throw new Error(`Fixture ${item.id} matched forbidden private-trace pattern`);
      }
    }

    const norm = normalizePrompt(item.prompt);
    const priorSplit = seenPrompts.get(norm);
    if (priorSplit !== undefined) {
      throw new Error(`Duplicate prompt text across fixtures (prior split: ${priorSplit}, id: ${item.id})`);
    }
    seenPrompts.set(norm, item.split);
    parsed.push(item);
  }

  const calibration = parsed.filter((f) => f.split === "calibration");
  const holdout = parsed.filter((f) => f.split === "holdout");
  if (calibration.length === 0 || holdout.length === 0) {
    throw new Error("Fixtures must include non-empty calibration and holdout splits");
  }

  for (const [splitName, group] of [
    ["calibration", calibration],
    ["holdout", holdout],
  ] as const) {
    const delegates = group.filter((f) => f.expected === "delegate").length;
    const locals = group.filter((f) => f.expected === "local").length;
    if (delegates !== locals) {
      throw new Error(
        `Split "${splitName}" is unbalanced: ${delegates} delegate vs ${locals} local`,
      );
    }
    const categories = new Set(group.map((f) => f.category));
    for (const req of REQUIRED_CATEGORIES) {
      if (!categories.has(req)) {
        throw new Error(`Split "${splitName}" is missing required category "${req}"`);
      }
    }
  }

  const canonical = JSON.stringify(
    parsed.map((f) => ({
      id: f.id,
      split: f.split,
      category: f.category,
      source: f.source,
      language: f.language,
      expected: f.expected,
      promptDigest: promptDigest(f.prompt),
    })),
  );

  return {
    fixtureDigest: sha256(canonical),
    calibrationCount: calibration.length,
    holdoutCount: holdout.length,
    holdoutDelegateCount: holdout.filter((f) => f.expected === "delegate").length,
    holdoutLocalCount: holdout.filter((f) => f.expected === "local").length,
  };
}

/**
 * Strips labels, categories, sources, and rationales before handing cases to arms,
 * using deterministic order keyed by SHA-256(seed + caseId) so blinding is reproducible.
 */
export function blindFixtures(
  fixtures: readonly DelegationFixture[],
  split: FixtureSplit,
  seed: string,
): BlindedCase[] {
  return fixtures
    .filter((f) => f.split === split)
    .map((f) => ({
      orderKey: sha256(`${seed}:${f.id}`),
      blinded: {
        caseId: f.id,
        promptDigest: promptDigest(f.prompt),
        prompt: f.prompt,
      },
    }))
    .sort((a, b) => a.orderKey.localeCompare(b.orderKey))
    .map((entry) => entry.blinded);
}
