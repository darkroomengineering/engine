// What status says wherever Claude Code can load fast-jev-compaction: never
// "native". The entries are the ones Claude Code accepts, `true` or a list of
// versions, under any marketplace's name. It skips any other value as invalid.

import { describe, expect, test } from "bun:test";
import {
  type ConsentLayers,
  describeCompactionConsent,
  FAST_JEV_PLUGIN_ID,
  resolveCompactionConsent,
} from "../src/lib/compaction-consent.ts";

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
      expect(resolve({ user: on })).toEqual({ kind: "global", consented: false });
      expect(resolve({ project: on })).toEqual({ kind: "unconsented", enabledAt: "project" });
      expect(resolve({ local: on })).toEqual({ kind: "unconsented", enabledAt: "local" });
      expect(resolve({ project: { ...on, ...consent("1") } })).toEqual({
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

  test("another plugin, or a value Claude Code skips, is not one", () => {
    for (const entry of [
      { "other@fast-jev-compaction": true },
      { [FORK]: "true" },
      { [FORK]: 1 },
      { [FORK]: null },
      { [FORK]: { version: "1" } },
    ]) {
      expect(resolve({ project: plugins(entry) })).toEqual({ kind: "native", offAt: "user" });
    }
  });
});
