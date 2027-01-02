import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_RULE_BYTES,
  assertAntigravityRuleSize,
} from "../src/lib/antigravity-package.ts";
import { parseFrontmatter } from "../src/lib/frontmatter.ts";
import { durableBunPath } from "../src/lib/platform.ts";

const ROOT = join(import.meta.dir, "..");

test("the package carries the shared skills and agents, rules, hooks and MCP servers", async () => {
  const home = await mkdtemp(join(tmpdir(), "cc-agy-package-test-"));
  const destination = join(home, "plugin");
  try {
    const build = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'import { buildAntigravityPackage } from "./src/lib/antigravity-package.ts"; await buildAntigravityPackage(Bun.argv[1], Bun.argv[2], "16.10.0", Bun.argv[2], Bun.argv[3]);',
        ROOT,
        destination,
        home,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, CC_SKIP_DEPS: "1", CC_CODE_INTEL_ENGINE: "" },
      },
    );
    expect(build.exitCode, build.stderr.toString()).toBe(0);
    const read = (path: string) => readFile(join(destination, path), "utf8");
    expect(JSON.parse(await read("plugin.json"))).toMatchObject({ name: "darkroom" });
    expect(await read("rules/AGENTS.md")).toBe(
      await readFile(join(ROOT, "standards", "AGENTS.md"), "utf8"),
    );
    expect(parseFrontmatter(await read("rules/darkroom-antigravity.md"))).toEqual({
      trigger: "always_on",
    });
    expect(await read("skills/codex/SKILL.md")).toBe(
      await readFile(join(ROOT, "skills/codex/SKILL.md"), "utf8"),
    );
    expect((await readdir(join(destination, "agents"))).sort()).toEqual(
      (await readdir(join(ROOT, "agents"))).sort(),
    );
    expect(parseFrontmatter(await read("agents/implementer.md"))).toEqual({
      name: "implementer",
      description: expect.any(String),
      mainAgent: false,
      subagent: true,
      tools: ["read_file", "write_file", "edit_file", "run_command", "manage_task"],
    });
    const hooks = JSON.parse(await read("hooks.json"));
    expect(hooks.darkroom.PreToolUse[0].hooks[0].command).toContain(
      join(destination, "src", "scripts", "antigravity-hook.ts"),
    );
    expect(existsSync(join(destination, "node_modules"))).toBe(false);
    expect(existsSync(join(destination, "package.json"))).toBe(false);
    expect(existsSync(join(destination, "bun.lock"))).toBe(false);
    function offline(script: string, args: string[], input = ""): unknown {
      const result = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "--no-install",
          `--config=${join(destination, "src/bunfig.toml")}`,
          join(destination, "src/scripts", script),
          ...args,
        ],
        {
          cwd: home,
          env: { HOME: home, USERPROFILE: home, PATH: "" },
          stdin: Buffer.from(input),
        },
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return JSON.parse(result.stdout.toString());
    }
    const preview = offline(
      "audit-route.ts",
      [],
      JSON.stringify({
        performance: true,
        allowed: ["agy"],
        available: ["agy"],
      }),
    );
    expect(preview).toMatchObject({ performance: { model: "gemini-4-neon-high" } });
    await writeFile(
      join(home, "engine.blueprints.json"),
      JSON.stringify({
        version: 1,
        name: "pilot",
        description: "Offline handoff",
        stages: [{ id: "plan", kind: "plan" }],
      }),
    );
    const state = ["--state", "pilot.json", "--json"];
    offline("blueprints.ts", ["init", "--blueprint", "pilot", ...state]);
    expect(offline("blueprints.ts", ["mission", "--slots", "2", ...state])).toMatchObject({
      phase: "ready",
      recommended: 1,
    });
    expect(offline("run-ledger.ts", ["list", "--dir", join(home, "ledger"), "--json"])).toEqual([]);
    const mcpConfig = JSON.parse(await read("mcp_config.json"));
    expect(mcpConfig).toEqual({
      mcpServers: {
        figma: { serverUrl: "https://mcp.figma.com/mcp" },
        context7: { serverUrl: "https://mcp.context7.com/mcp/oauth" },
        tldr: {
          command: durableBunPath(),
          args: [
            "--no-env-file",
            `--config=${join(destination, "src", "bunfig.toml")}`,
            join(destination, "src", "codemap", "mcp-server.ts"),
          ],
        },
      },
    });
    const tldrInit = Bun.spawnSync(
      [mcpConfig.mcpServers.tldr.command, ...mcpConfig.mcpServers.tldr.args],
      {
        cwd: home,
        env: { HOME: home, USERPROFILE: home, PATH: "", CC_ENGINE_CORE_BIN: "" },
        stdin: Buffer.from(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "test", version: "0.1" },
            },
          })}\n`,
        ),
      },
    );
    expect(tldrInit.exitCode, tldrInit.stderr.toString()).toBe(0);
    expect(JSON.parse(tldrInit.stdout.toString().trim())).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { serverInfo: { name: "tldr" } },
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("CC_CODE_INTEL_ENGINE=llm-tldr switches Antigravity tldr MCP back to tldr-mcp", async () => {
  const home = await mkdtemp(join(tmpdir(), "cc-agy-package-llm-tldr-"));
  const destination = join(home, "plugin");
  try {
    const build = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        'import { buildAntigravityPackage } from "./src/lib/antigravity-package.ts"; await buildAntigravityPackage(Bun.argv[1], Bun.argv[2], "16.10.0", Bun.argv[2], Bun.argv[3]);',
        ROOT,
        destination,
        home,
      ],
      {
        cwd: ROOT,
        env: { ...process.env, CC_SKIP_DEPS: "1", CC_CODE_INTEL_ENGINE: "llm-tldr" },
      },
    );
    expect(build.exitCode, build.stderr.toString()).toBe(0);
    const mcpConfig = JSON.parse(await readFile(join(destination, "mcp_config.json"), "utf8"));
    expect(mcpConfig.mcpServers.tldr).toEqual({ command: "tldr-mcp", args: ["--project", "."] });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("both Antigravity rules enforce the byte limit for multibyte text", () => {
  for (const path of ["rules/AGENTS.md", "rules/darkroom-antigravity.md"]) {
    const max = "é".repeat(ANTIGRAVITY_RULE_BYTES / 2);
    expect(() => assertAntigravityRuleSize(path, max)).not.toThrow();
    expect(() => assertAntigravityRuleSize(path, `${max}x`)).toThrow(
      `Antigravity rule ${path} is 24001 bytes (limit 24000)`,
    );
  }
});
