import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { McpServers } from "../schemas/mcp.ts";
import {
  ANTIGRAVITY_HOOK_ADAPTER,
  ANTIGRAVITY_HOOK_TARGETS,
  antigravityHookDefinition,
} from "./antigravity-hooks.ts";
import { ANTIGRAVITY_PLUGIN } from "./antigravity-state.ts";
import { resolveEngine } from "./code-intel-engine.ts";
import {
  assertRuntimeSourceFile,
  browseeHelperPath,
  DARKROOM_AGENT_SOURCE_FILES,
  EXCLUDED_AGENT_SOURCE_FILES,
  lstatOrNull,
  MANAGED_AGENT_SOURCE_FILES,
  stringArray,
} from "./codex-install-state.ts";
import { runtimeSourceFiles } from "./codex-runtime-manifests.ts";
import { copyRuntimeManifest } from "./codex-runtime.ts";
import { isDarkroomAgent, isDarkroomManagedPath, isDarkroomMcpServer } from "./darkroom-layer.ts";
import { FRONTMATTER_RE, parseFrontmatter } from "./frontmatter.ts";
import { readJsonOrNull } from "./json-io.ts";
import { isPlainObject } from "./merge-keyed.ts";
import { durableBunPath, mapConcurrent } from "./platform.ts";

export const ANTIGRAVITY_RULE_BYTES = 24_000;

const HOST_RULES = `---
trigger: always_on
---

# Darkroom on Antigravity

- Invoke shared skills with slash commands. In a plugin install, select the namespaced Darkroom skill. Run \`/skills reload\` in the CLI after changing skills.
- Read the full SKILL.md from disk if Antigravity clips the skill body. Follow native Antigravity workflows where shared instructions name Claude Code or Codex tools.
- Use Antigravity's subagent tool for delegated work. Treat a Claude-specific tool name in a shared agent prompt as a capability and use the available native equivalent.
- Antigravity hooks use JSON decisions. A command error, timeout, or malformed response lets the tool proceed. UserPromptSubmit, PreCompact, and SessionEnd have no exact Antigravity equivalents.
`;

const NATIVE_TOOLS = new Map<string, readonly string[]>([
  ["Read", ["read_file"]],
  ["Glob", ["read_file"]],
  ["Grep", ["read_file"]],
  ["Edit", ["edit_file"]],
  ["MultiEdit", ["edit_file"]],
  ["Write", ["write_file"]],
  ["Bash", ["run_command", "manage_task"]],
  ["Agent", ["invoke_subagent"]],
  ["WebFetch", ["search_web"]],
  ["WebSearch", ["search_web"]],
]);

export function assertAntigravityRuleSize(path: string, contents: string): void {
  const size = Buffer.byteLength(contents);
  if (size > ANTIGRAVITY_RULE_BYTES) {
    throw new Error(`Antigravity rule ${path} is ${size} bytes (limit ${ANTIGRAVITY_RULE_BYTES})`);
  }
}

async function antigravityAgent(sourceDir: string, filename: string): Promise<string> {
  const path = `agents/${filename}`;
  await assertRuntimeSourceFile(sourceDir, path);
  const text = await readFile(join(sourceDir, path), "utf8");
  const metadata = parseFrontmatter(text);
  const name = filename.slice(0, -3);
  if (
    !isPlainObject(metadata) ||
    metadata.name !== name ||
    typeof metadata.description !== "string" ||
    !metadata.description.trim()
  ) {
    throw new Error(`Cannot convert ${path}: matching agent name and description required`);
  }
  const tools = [
    ...new Set(stringArray(metadata.tools).flatMap((tool) => NATIVE_TOOLS.get(tool) ?? [])),
  ];
  return [
    "---",
    `name: ${name}`,
    `description: ${JSON.stringify(metadata.description.trim())}`,
    "mainAgent: false",
    "subagent: true",
    ...(tools.length > 0 ? [`tools: ${JSON.stringify(tools)}`] : []),
    "---",
    text.replace(FRONTMATTER_RE, "").trimStart(),
  ].join("\n");
}

async function antigravityMcp(
  sourceDir: string,
  hookRoot: string,
  homeDir: string,
  darkroom = true,
): Promise<unknown> {
  if (!isAbsolute(hookRoot)) {
    throw new Error(`Antigravity MCP root must be absolute: ${hookRoot}`);
  }
  const sourceFile = "config/20-mcp.json";
  await assertRuntimeSourceFile(sourceDir, sourceFile);
  const document = await readJsonOrNull(join(sourceDir, sourceFile));
  if (!isPlainObject(document) || !isPlainObject(document.mcpServers)) {
    throw new Error(`Missing MCP servers in ${sourceFile}`);
  }
  const originalServers = document.mcpServers;
  const servers = McpServers.parse(originalServers);
  const { engine } = await resolveEngine(hookRoot);
  const entries = Object.entries(servers)
    .filter(([name]) => darkroom || !isDarkroomMcpServer(name))
    .map(([name, server]) => {
      if (server.type === "sse")
        throw new Error(`Antigravity requires Streamable HTTP for ${name}`);
      if (server.type === "http") {
        return [name, { serverUrl: server.url, headers: server.headers }] as const;
      }
      const original = originalServers[name];
      const cwd = isPlainObject(original) ? original.cwd : undefined;
      if (cwd !== undefined && (typeof cwd !== "string" || !isAbsolute(cwd))) {
        throw new Error(`Antigravity requires an absolute MCP cwd for ${name}`);
      }
      if (name === engine.mcpServerName) {
        if (engine.id === "native-ts") {
          return [
            name,
            {
              command: durableBunPath(),
              args: [
                "--no-env-file",
                `--config=${join(hookRoot, "src", "bunfig.toml")}`,
                ...engine.mcp.args,
              ],
              env: server.env,
              cwd,
            },
          ] as const;
        }
        return [
          name,
          { command: engine.mcp.command, args: engine.mcp.args, env: server.env, cwd },
        ] as const;
      }
      return [name, { command: server.command, args: server.args, env: server.env, cwd }] as const;
    });
  const browsee = browseeHelperPath(homeDir);
  const mcpServers = Object.fromEntries(entries);
  if (browsee && !Object.hasOwn(mcpServers, "browsee")) mcpServers.browsee = { command: browsee };
  return { mcpServers };
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export async function buildAntigravityPackage(
  sourceDir: string,
  destination: string,
  version: string,
  hookRoot: string,
  homeDir: string = homedir(),
  darkroom = true,
): Promise<void> {
  const source = await lstat(sourceDir);
  if (!source.isDirectory() || source.isSymbolicLink()) {
    throw new Error(`Antigravity install source is not a safe directory: ${sourceDir}`);
  }
  await assertRuntimeSourceFile(sourceDir, "standards/AGENTS.md");
  const rules = await readFile(join(sourceDir, "standards", "AGENTS.md"), "utf8");
  assertAntigravityRuleSize("rules/AGENTS.md", rules);
  assertAntigravityRuleSize("rules/darkroom-antigravity.md", HOST_RULES);
  const darkroomAgentsPath = join(sourceDir, "darkroom", "AGENTS.md");
  const hasDarkroomAgents = darkroom && (await lstatOrNull(darkroomAgentsPath)) !== null;
  let darkroomOrgRule: string | null = null;
  if (hasDarkroomAgents) {
    await assertRuntimeSourceFile(sourceDir, "darkroom/AGENTS.md");
    const raw = await readFile(darkroomAgentsPath, "utf8");
    darkroomOrgRule = FRONTMATTER_RE.test(raw) ? raw : `---\ntrigger: always_on\n---\n\n${raw}`;
    assertAntigravityRuleSize("rules/darkroom-org.md", darkroomOrgRule);
  }
  const allAgents = [
    ...MANAGED_AGENT_SOURCE_FILES,
    ...DARKROOM_AGENT_SOURCE_FILES,
    ...EXCLUDED_AGENT_SOURCE_FILES,
  ].sort();
  const agents = darkroom ? allAgents : allAgents.filter((file) => !isDarkroomAgent(file));
  const [agentPrompts, mcp] = await Promise.all([
    Promise.all(
      agents.map(
        async (file) => [`agents/${file}`, await antigravityAgent(sourceDir, file)] as const,
      ),
    ),
    antigravityMcp(sourceDir, hookRoot, homeDir, darkroom),
  ]);
  const runtimeFiles = runtimeSourceFiles(darkroom).filter(
    (path) => darkroom || !isDarkroomManagedPath(path),
  );
  const artifacts = [
    ...new Set([
      ...runtimeFiles.filter((path) => /^(src\/|skills\/)/.test(path)),
      ANTIGRAVITY_HOOK_ADAPTER,
      ...Object.values(ANTIGRAVITY_HOOK_TARGETS),
      "src/lib/installed-hook-runner.ts",
    ]),
  ];
  const dirCache = new Map<string, Promise<void>>();
  await mapConcurrent(artifacts, 32, (path) => assertRuntimeSourceFile(sourceDir, path, dirCache));
  await copyRuntimeManifest(sourceDir, destination, artifacts);
  // Antigravity packages have no dependency tree. Resolve Zod from the installer
  // so offline routing, workflow decisions and receipts never need a registry.
  const scripts = ["audit-route.ts", "blueprints.ts", "run-ledger.ts", "swarm-run.ts"];
  const entrypoints = scripts.map((script) => join(destination, "src/scripts", script));
  const files = {
    "plugin.json": json({
      $schema: "https://antigravity.google/schemas/v1/plugin.json",
      name: ANTIGRAVITY_PLUGIN,
      displayName: "Engine",
      version,
      description: "Darkroom Engineering coding standards and reusable engineering workflows.",
      author: "Darkroom Engineering",
      repository: "https://github.com/darkroomengineering/engine",
    }),
    "rules/AGENTS.md": rules,
    "rules/darkroom-antigravity.md": HOST_RULES,
    ...(darkroomOrgRule !== null ? { "rules/darkroom-org.md": darkroomOrgRule } : {}),
    "hooks.json": json({ darkroom: antigravityHookDefinition(hookRoot) }),
    "mcp_config.json": json(mcp),
    ...Object.fromEntries(agentPrompts),
  };
  const writeStaticFiles = async (): Promise<void> => {
    const dirs = await Promise.allSettled(
      ["agents", "rules"].map((dir) => mkdir(join(destination, dir), { recursive: true })),
    );
    for (const dir of dirs) if (dir.status === "rejected") throw dir.reason;
    const writes = await Promise.allSettled(
      Object.entries(files).map(([path, contents]) =>
        writeFile(join(destination, path), contents, { flag: "wx" }),
      ),
    );
    for (const write of writes) if (write.status === "rejected") throw write.reason;
  };
  const [bundleResult, staticResult] = await Promise.allSettled([
    Bun.build({
      entrypoints,
      naming: "[name].ts",
      target: "bun",
      minify: { whitespace: true },
      plugins: [
        {
          name: "installer-dependencies",
          setup(build) {
            build.onResolve({ filter: /^zod$/ }, () => ({
              path: Bun.resolveSync("zod", import.meta.dir),
            }));
          },
        },
      ],
    }),
    writeStaticFiles(),
  ]);
  if (bundleResult.status === "rejected") throw bundleResult.reason;
  if (staticResult.status === "rejected") throw staticResult.reason;
  const bundles = new Map(bundleResult.value.outputs.map((file) => [basename(file.path), file]));
  const entryWrites = await Promise.allSettled(
    entrypoints.map(async (entry) => {
      const output = bundles.get(basename(entry));
      if (!output) throw new Error(`Missing Antigravity bundle for ${entry}`);
      await writeFile(entry, await output.text());
    }),
  );
  for (const write of entryWrites) if (write.status === "rejected") throw write.reason;
}
