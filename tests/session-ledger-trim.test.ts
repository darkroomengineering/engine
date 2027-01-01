// trimLedger was the one session-ledger export with no direct coverage, and it
// is the module's only read-modify-write — it rewrites a file that two hook
// processes append to. These tests pin the three things that matter: the cap is
// enforced, the NEWEST lines survive (a digest that kept the oldest would be
// worse than none), and the size gate never skips a trim that was actually due.

import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  appendEntries,
  LEDGER_MAX_LINES,
  LEDGER_TRIM_TO,
  type LedgerEntry,
  trimGatePath,
  trimLedger,
} from "../src/lib/session-ledger.ts";
import { spawnCapture } from "./support/proc.ts";

const T = "2026-07-31T14:22:03.111Z";

/** A realistic entry — path length is what makes real ledgers big, so use one
 *  representative of an actual repo path rather than a one-character stub. */
function line(n: number): string {
  return JSON.stringify({
    t: T,
    kind: "change",
    path: `src/lib/module-${n}.ts`,
    tool: "Edit",
    id: `toolu_${n}`,
  });
}

async function ledgerWith(count: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ledger-trim-"));
  const file = join(dir, "session.jsonl");
  const body = Array.from({ length: count }, (_, i) => line(i)).join("\n");
  await writeFile(file, `${body}\n`);
  return file;
}

describe("trimLedger", () => {
  test("leaves a file under the line cap untouched", async () => {
    const file = await ledgerWith(100);
    const before = await readFile(file, "utf8");
    await trimLedger(file);
    expect(await readFile(file, "utf8")).toBe(before);
  });

  test("trims to LEDGER_TRIM_TO once the file crosses LEDGER_MAX_LINES", async () => {
    const file = await ledgerWith(LEDGER_MAX_LINES + 500);
    await trimLedger(file);
    const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
    expect(lines.length).toBe(LEDGER_TRIM_TO);
  });

  test("keeps the NEWEST lines, not the oldest", async () => {
    const total = LEDGER_MAX_LINES + 500;
    const file = await ledgerWith(total);
    await trimLedger(file);
    const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
    // Last line written must survive; the first must not.
    expect(lines.at(-1)).toBe(line(total - 1));
    expect(lines[0]).toBe(line(total - LEDGER_TRIM_TO));
    expect(lines).not.toContain(line(0));
  });

  test("output stays valid JSONL — every surviving line parses", async () => {
    const file = await ledgerWith(LEDGER_MAX_LINES + 500);
    await trimLedger(file);
    const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
    for (const l of lines) expect(() => JSON.parse(l)).not.toThrow();
  });

  test("a second trim on an already-trimmed file is a no-op", async () => {
    const file = await ledgerWith(LEDGER_MAX_LINES + 500);
    await trimLedger(file);
    const once = await readFile(file, "utf8");
    await trimLedger(file);
    expect(await readFile(file, "utf8")).toBe(once);
  });

  test("missing file fails open rather than throwing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ledger-trim-"));
    await expect(trimLedger(join(dir, "does-not-exist.jsonl"))).resolves.toBeUndefined();
  });

  // The gate is an optimization, so the property that matters is that it is
  // never WRONG: any file genuinely over the line cap must still get trimmed.
  // A gate tuned too aggressively would silently stop trimming, and the only
  // symptom would be unbounded growth — invisible until a disk filled.
  test("size gate never skips a trim that was due, even with minimal lines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ledger-trim-"));
    const file = join(dir, "session.jsonl");
    // Smallest entry this module can actually emit (all three variants carry
    // `t` + `tool`), repeated past the cap — the worst case for a byte-based gate.
    const minimal = JSON.stringify({ t: T, kind: "read", path: "a", tool: "R" });
    const count = LEDGER_MAX_LINES + 10;
    await writeFile(file, `${Array.from({ length: count }, () => minimal).join("\n")}\n`);
    const { size } = await stat(file);
    // Guard the guard: if this ever drops below the gate the test would pass
    // vacuously, so assert the fixture really is above the threshold.
    expect(size).toBeGreaterThan(LEDGER_MAX_LINES * 40);
    await trimLedger(file);
    const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
    expect(lines.length).toBe(LEDGER_TRIM_TO);
  });

  test("appendEntries trims through to the same cap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ledger-append-"));
    const sessionId = "sess-trim-1";
    const file = join(dir, `${sessionId}.jsonl`);
    const body = Array.from({ length: LEDGER_MAX_LINES + 100 }, (_, i) => line(i)).join("\n");
    await writeFile(file, `${body}\n`);
    const entry: LedgerEntry = { t: T, kind: "change", path: "src/new.ts", tool: "Write" };
    await appendEntries(sessionId, [entry], dir);
    const lines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
    expect(lines.length).toBe(LEDGER_TRIM_TO);
    // The just-appended entry is the newest and must be the one kept.
    expect(JSON.parse(lines.at(-1) as string).path).toBe("src/new.ts");
  });

  test("calibrated gate skips full-file reads after trimming to 2,000 realistic lines and still trims above LEDGER_MAX_LINES", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ledger-calibrated-"));
    try {
      const sessionId = "sess-cal-1";
      const file = join(dir, `${sessionId}.jsonl`);
      const makeRealistic = (n: number): LedgerEntry => ({
        t: T,
        kind: "change",
        path: `/Users/dev/project/src/components/feature-${n}/index.tsx`,
        tool: "Edit",
        id: `toolu_${String(n).padStart(6, "0")}`,
        cwd: "/Users/dev/project",
      });

      // Seed 4,200 realistic lines (~850 KB) and trim down to 2,000 lines (~410 KB).
      const initial = Array.from({ length: LEDGER_MAX_LINES + 200 }, (_, i) =>
        JSON.stringify(makeRealistic(i)),
      ).join("\n");
      await writeFile(file, `${initial}\n`);
      await trimLedger(file);

      const postTrimSize = (await stat(file)).size;
      // Post-trim size (~410 KB) is well above the old static 160 KB floor.
      expect(postTrimSize).toBeGreaterThan(LEDGER_MAX_LINES * 40 * 2);

      const gateFile = trimGatePath(file);
      const gateBefore = await readFile(gateFile, "utf8");
      const gateStatBefore = await stat(gateFile);

      // Append 200 more entries (2,000 -> 2,200 lines): calibrated watermark must
      // keep trimLedger on the stat-only fast path (gate file untouched).
      for (let i = 0; i < 200; i++) {
        await appendEntries(sessionId, [makeRealistic(10_000 + i)], dir);
      }

      expect(await readFile(gateFile, "utf8")).toBe(gateBefore);
      expect((await stat(gateFile)).mtimeMs).toBe(gateStatBefore.mtimeMs);
      const midLines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
      expect(midLines.length).toBe(LEDGER_TRIM_TO + 200);

      // Cross-process check: a fresh process (cold in-memory cache) reads the
      // sidecar gate and skips re-reading the 450 KB ledger too.
      const libPath = resolve(import.meta.dir, "..", "src", "lib", "session-ledger.ts");
      const probe = await spawnCapture([
        "bun",
        "-e",
        `import { trimLedger } from ${JSON.stringify(libPath)}; await trimLedger(${JSON.stringify(file)});`,
      ]);
      expect(probe.exit).toBe(0);
      expect(await readFile(gateFile, "utf8")).toBe(gateBefore);

      // Now push past LEDGER_MAX_LINES: trim MUST fire and keep the newest LEDGER_TRIM_TO lines.
      const extraCount = LEDGER_MAX_LINES - (LEDGER_TRIM_TO + 200) + 25;
      const batch = Array.from({ length: extraCount }, (_, i) => makeRealistic(20_000 + i));
      await appendEntries(sessionId, batch, dir);

      const finalLines = (await readFile(file, "utf8")).split("\n").filter(Boolean);
      expect(finalLines.length).toBe(LEDGER_TRIM_TO);
      expect(JSON.parse(finalLines.at(-1) as string).path).toBe(
        `/Users/dev/project/src/components/feature-${20_000 + extraCount - 1}/index.tsx`,
      );
      expect(await readFile(gateFile, "utf8")).not.toBe(gateBefore);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
