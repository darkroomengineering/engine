import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parsePluginInventory } from "../src/lib/claude-install-settings.ts";
import { FAST_JEV_PLUGIN_ID } from "../src/lib/compaction-consent.ts";

const engine = "engine-jev@cc-settings";
const root = process.platform === "win32" ? "C:\\fixtures" : "/fixtures";
const alpha = join(root, "Project A");
const beta = join(root, "Project B");

function inventory(rows: unknown[]) {
  return parsePluginInventory({
    kind: "exited",
    exitCode: 0,
    stdout: JSON.stringify(rows),
    stderr: "",
  });
}

describe("installed compaction plugin inventory", () => {
  test("preserves conflicting installs in order across projects and scopes", () => {
    const entries = inventory([
      { id: FAST_JEV_PLUGIN_ID, scope: "user", enabled: false, version: "1.2.3" },
      { id: engine, scope: "project", projectPath: alpha, enabled: true },
      { id: FAST_JEV_PLUGIN_ID, scope: "local", projectPath: alpha, enabled: true },
      { id: engine, scope: "project", projectPath: beta, enabled: false },
      { id: engine, scope: "project", projectPath: alpha, enabled: false },
      { id: FAST_JEV_PLUGIN_ID, scope: "managed", enabled: true },
      { id: engine, scope: "future", enabled: true },
    ]);
    expect(entries?.map((row) => [row?.id, row?.scope, row?.projectPath, row?.enabled])).toEqual([
      [FAST_JEV_PLUGIN_ID, "user", undefined, false],
      [engine, "project", alpha, true],
      [FAST_JEV_PLUGIN_ID, "local", alpha, true],
      [engine, "project", beta, false],
      [engine, "project", alpha, false],
      [FAST_JEV_PLUGIN_ID, "managed", undefined, true],
      [engine, "future", undefined, true],
    ]);
    expect(entries?.[0]?.version).toBe("1.2.3");
  });

  test("keeps unusable rows visible alongside valid entries", () => {
    const entries = inventory([null, [], 1, {}, { id: 8 }, { id: "  " }, { id: engine }]);
    expect(entries?.slice(0, 6)).toEqual([null, null, null, null, null, null]);
    expect(entries?.[6]?.id).toBe(engine);
  });

  test("distinguishes omitted scope from invalid scope and unknown flags from false", () => {
    const entries = inventory([
      { id: engine },
      { id: engine, scope: null, enabled: "false", version: 3 },
      { id: engine, scope: {}, enabled: 0 },
      { id: engine, scope: "", enabled: false },
    ]);
    expect(entries?.map((row) => [row?.scope, row?.enabled, row?.version])).toEqual([
      [undefined, undefined, undefined],
      [null, undefined, undefined],
      [null, undefined, undefined],
      ["", false, undefined],
    ]);
  });

  test("does not resolve missing or malformed paths against the current project", () => {
    const paths = [undefined, null, 12, "", "relative", `${alpha}\0suffix`, beta];
    const entries = inventory(
      paths.map((projectPath) => ({ id: engine, scope: "local", projectPath })),
    );
    expect(entries).toHaveLength(paths.length);
    for (const row of entries?.slice(0, -1) ?? []) {
      expect(row?.scope).toBe("local");
      expect(row?.projectPath).toBeUndefined();
    }
    expect(entries?.at(-1)?.projectPath).toBe(beta);
  });

  test("only a successful empty list establishes an empty inventory", () => {
    expect(inventory([])).toEqual([]);
    const output = { stdout: "[]", stderr: "" };
    expect(parsePluginInventory({ kind: "timed-out", ...output })).toBeNull();
    expect(parsePluginInventory({ kind: "exited", exitCode: 1, ...output })).toBeNull();
    for (const stdout of ["", "[", "null", '{"plugins":[]}']) {
      expect(parsePluginInventory({ kind: "exited", exitCode: 0, stdout, stderr: "" })).toBeNull();
    }
  });
});
