// The Bun path saved in hook commands and the auto-update plist must survive `brew upgrade bun`.

import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { durableBunPath } from "../src/lib/platform.ts";
import { spawnCapture } from "./support/proc.ts";

const REPO = resolve(import.meta.dir, "..");

describe("durableBunPath", () => {
  const versioned = "/opt/homebrew/Cellar/bun/1.4.5/bin/bun";

  test("saves Homebrew's link when it leads to the running Bun", () => {
    expect(durableBunPath(versioned, () => versioned)).toBe("/opt/homebrew/bin/bun");
  });

  test("keeps the running Bun's path when the link leads elsewhere or is missing", () => {
    expect(durableBunPath(versioned, () => "/opt/homebrew/Cellar/bun/1.5.0/bin/bun")).toBe(
      versioned,
    );
    const missing = () => {
      throw new Error("ENOENT");
    };
    expect(durableBunPath(versioned, missing)).toBe(versioned);
  });

  test("leaves a path outside Homebrew's versioned folders alone", () => {
    for (const path of ["/Users/x/.bun/bin/bun", "/opt/homebrew/bin/bun", "/usr/bin/bun"]) {
      expect(durableBunPath(path, () => path)).toBe(path);
    }
  });
});

test("Codex and Antigravity commands save the durable Bun path", async () => {
  const lib = (name: string) => JSON.stringify(join(REPO, "src", "lib", name));
  // Isolated so the mocked module never reaches other tests.
  const script = `
import { mock } from "bun:test";
const original = { ...(await import(${lib("platform.ts")})) };
mock.module(${lib("platform.ts")}, () => ({ ...original, durableBunPath: () => "/opt/homebrew/bin/bun" }));
const { serializeUserHooks } = await import(${lib("codex-plugin.ts")});
const antigravity = await import(${lib("antigravity-hooks.ts")});
const template = await Bun.file(${JSON.stringify(join(REPO, "codex", "hooks.json"))}).text();
const codex = Object.values(JSON.parse(serializeUserHooks(template, "/safe/darkroom/source")).hooks);
const root = ${JSON.stringify(REPO)};
console.log(JSON.stringify([
  ...codex.flat().flatMap((group) => group.hooks.map((hook) => hook.command)),
  ...antigravity.antigravityHookDefinition(root).PreToolUse.flatMap((group) => group.hooks.map((hook) => hook.command)),
  antigravity.antigravityStatusLineDefinition(root).command,
]));
`;
  const result = await spawnCapture([process.execPath, "-e", script]);
  expect(result.exit).toBe(0);
  const commands = JSON.parse(result.stdout) as string[];
  expect(commands.length).toBeGreaterThan(5);
  for (const command of commands) {
    expect(command).toMatch(/^"*'?"?\/opt\/homebrew\/bin\/bun['"] /);
    expect(command).not.toContain(process.execPath);
  }
});
