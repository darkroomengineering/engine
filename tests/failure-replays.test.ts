import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cases } from "../bench/failures/cases.ts";
import { checkLogin, subscriber, trial, trialEnv } from "../bench/failures/claude.ts";
import { replay } from "../bench/failures/replay.ts";
import { topUnannouncedSignature } from "../src/lib/escalate.ts";

describe("failure replays", () => {
  for (const incident of cases) {
    test(`${incident.split} / ${incident.id}`, () => {
      const { decision, context } = replay(incident);
      expect(decision).toBe(incident.expected);

      const keys = new Set<string>();
      const answer = incident.actions[incident.answer];
      for (const round of [0, 1, 2]) {
        const { key, prompt, system } = trial(incident, round);
        if (!key || !answer) throw new Error("Missing answer key");
        keys.add(key);
        const lines = prompt.split("\n");
        expect(lines).toContain(`${key}. ${answer}`);
        expect(lines).toContain(`Error: ${incident.error}`);
        if (context) expect(prompt).toContain(context);
        for (const path of [
          "standards/AGENTS.md",
          "CLAUDE-FULL.md",
          `skills/${incident.skill}/SKILL.md`,
          "bench/failures/system.md",
        ]) {
          expect(system).toContain(readFileSync(join(import.meta.dir, "..", path), "utf8"));
        }
        const worker = readFileSync(join(import.meta.dir, "../agents/implementer.md"), "utf8");
        expect(system.includes(worker)).toBe(incident.skill === "orchestrate");
      }
      expect(keys).toEqual(new Set(["A", "B", "C"]));
    });
  }

  test("a truncated path cannot prove that the directory disappeared", () => {
    const incident = cases.find((item) => item.id === "lost-cwd");
    if (!incident) throw new Error("Missing working directory fixture");
    const error = incident.error.replace("/scratch/w1", `/root/${"segment/".repeat(30)}`);
    expect(replay({ ...incident, error }).decision).toBe("advisory");
  });

  test("answer length alone cannot pass the suite", () => {
    for (const direction of [-1, 1]) {
      const hits = cases.filter(({ actions, answer }) => {
        const lengths = actions.map((text) => direction * text.length);
        return lengths[answer] === Math.max(...lengths);
      });
      expect(hits.length).toBeLessThanOrEqual(Math.ceil(cases.length / 2));
    }
  });

  test("an isolation block cannot displace a less frequent assertion failure", () => {
    const signatures = {
      isolation: {
        count: 12,
        tool: "Bash",
        sample: "This agent is isolated in the worktree /tmp/w1",
      },
      parser: { count: 3, tool: "Bash", sample: "AssertionError: missing closing token" },
    };
    expect(topUnannouncedSignature(signatures, { sessions: [], lastEmit: 0 }, "worker")?.key).toBe(
      "parser",
    );
  });

  test("a shell diagnostic from another tool remains eligible", () => {
    const signatures = {
      diagnostic: { count: 3, tool: "Edit", sample: "zsh:1: no matches found: [team]" },
    };
    expect(topUnannouncedSignature(signatures, { sessions: [], lastEmit: 0 }, "worker")?.key).toBe(
      "diagnostic",
    );
  });

  test("the trial keeps the selected login but excludes provider secrets and overrides", () => {
    const env = trialEnv({
      HOME: "/home/fixture",
      USER: "fixture",
      LOGNAME: "fixture",
      CLAUDE_CONFIG_DIR: "/home/fixture/.profile",
      ANTHROPIC_API_KEY: "excluded",
      CLAUDE_CODE_OAUTH_TOKEN: "excluded",
      ANTHROPIC_AUTH_TOKEN: "excluded",
      ANTHROPIC_BASE_URL: "excluded",
      CLAUDE_CODE_USE_BEDROCK: "1",
    });
    expect(env.USER).toBe("fixture");
    expect(env.LOGNAME).toBe("fixture");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/home/fixture/.profile");
    expect(Object.values(env)).not.toContain("excluded");
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(() => trialEnv({ CLAUDE_CONFIG_DIR: "relative" })).toThrow("absolute");
  });

  test("a failed login check never launches a trial, even with a valid-looking plan", () => {
    const status = JSON.stringify({
      loggedIn: true,
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      subscriptionType: "ultra",
    });
    expect(() => checkLogin(0, status)).not.toThrow();
    expect(() => checkLogin(1, status)).toThrow("exit 1");
    expect(() => checkLogin(1, '{"loggedIn":false}')).toThrow("signed out");
    expect(() => checkLogin(2, "unreadable")).toThrow("exit 2");
    expect(() => checkLogin(0, "unreadable")).toThrow("invalid JSON");
    expect(() => checkLogin(0, '{"loggedIn":true}')).toThrow("first-party");
  });

  test("live trials require an explicit first-party subscription", () => {
    const login = {
      loggedIn: true,
      authMethod: "claude.ai",
      apiProvider: "firstParty",
      subscriptionType: "Max",
    };
    expect(subscriber(login)).toBe(true);
    expect(subscriber({ ...login, subscriptionType: "pro" })).toBe(true);
    expect(subscriber({ ...login, subscriptionType: "Ultra" })).toBe(true);
    expect(subscriber({ ...login, subscriptionType: "ultra" })).toBe(true);
    for (const status of [
      null,
      {},
      { ...login, loggedIn: false },
      { ...login, authMethod: "api_key" },
      { ...login, apiProvider: "bedrock" },
      { ...login, subscriptionType: "ultra", authMethod: "api_key" },
      { ...login, subscriptionType: "ultra", apiProvider: "bedrock" },
      { ...login, subscriptionType: "ultra", loggedIn: false },
      { ...login, subscriptionType: undefined },
      { ...login, subscriptionType: "unknown" },
    ]) {
      expect(subscriber(status)).toBe(false);
    }
  });
});
