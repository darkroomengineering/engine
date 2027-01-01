import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDarkroomSkill } from "../src/lib/darkroom-layer.ts";
import { parseFrontmatter } from "../src/lib/frontmatter.ts";
import { ACTIVE_SKILLS } from "../src/lib/managed-skills.ts";
import { HooksBlock } from "../src/schemas/hooks.ts";

const root = join(import.meta.dir, "..");

function read(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

function filesIn(directory: string): string[] {
  return readdirSync(join(root, directory), { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
    .map((entry) => entry.name);
}

const agentFiles = filesIn("agents").filter((file) => file.endsWith(".md"));

function agentModel(path: string): [string, string] {
  const frontmatter = parseFrontmatter(read(path));
  if (
    !frontmatter ||
    typeof frontmatter !== "object" ||
    !("name" in frontmatter) ||
    typeof frontmatter.name !== "string" ||
    !("model" in frontmatter) ||
    typeof frontmatter.model !== "string"
  ) {
    throw new Error(`${path} needs name and model in its frontmatter`);
  }
  return [frontmatter.name, frontmatter.model];
}

function documentedCount(value: string | undefined): number {
  if (!value) return Number.NaN;
  if (/^\d+$/.test(value)) return Number(value);

  const smallNumbers =
    "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
      " ",
    );
  const tens = "zero ten twenty thirty forty fifty sixty seventy eighty ninety".split(" ");
  const [first = "", units = "zero"] = value.toLowerCase().split(/[ -]/);
  const small = smallNumbers.indexOf(first);
  if (small >= 0 && units === "zero") return small;
  const ten = tens.indexOf(first);
  const unit = smallNumbers.indexOf(units);
  return ten >= 2 && unit >= 0 && unit < 10 ? ten * 10 + unit : Number.NaN;
}

test("README.md counts match the files and configured hooks", () => {
  const readme = read("README.md");
  const hooks = HooksBlock.parse(JSON.parse(read("config/40-hooks.json")).hooks);
  const events = Object.values(hooks).filter((groups) => groups.length > 0);
  const commands = events.flatMap((groups) => groups.flatMap((group) => group.hooks));
  const count = String.raw`\b(\d+|[a-z]+(?:-[a-z]+)?)`;
  const hookClaim = readme.match(new RegExp(`${count} hooks on ${count} lifecycle events`, "i"));

  expect(
    documentedCount(readme.match(new RegExp(`${count} role agents`, "i"))?.[1]),
    "role agents",
  ).toBe(agentFiles.length);
  expect(
    documentedCount(readme.match(new RegExp(`${count} topic rules`, "i"))?.[1]),
    "topic rules",
  ).toBe(filesIn("rules").filter((file) => file.endsWith(".md")).length);
  expect(
    documentedCount(readme.match(new RegExp(`${count} stack profiles`, "i"))?.[1]),
    "stack profiles",
  ).toBe(filesIn("profiles").length);
  expect(documentedCount(hookClaim?.[1]), "hooks").toBe(commands.length);
  expect(documentedCount(hookClaim?.[2]), "lifecycle events").toBe(events.length);
});

test("the All Agents table lists every agent with its exact frontmatter model", () => {
  const reference = read("docs/frontmatter-reference.md");
  const table = reference.match(/^### All Agents[^\n]*\n([\s\S]*?)(?=^---$)/m)?.[1] ?? "";
  const rows = [...table.matchAll(/^\| `([\w-]+)`[^|]*\|\s*([^|]+?)\s*\|/gm)];
  const documented = rows.map(([, name, model]) => [name, model]).sort();
  const expected = [
    ...agentFiles.map((file) => agentModel(`agents/${file}`)),
    agentModel("codex/agents/claude-verifier.md"),
  ].sort();

  expect(documented).toEqual(expected);
});

test("Claude model routing matches agent frontmatter", () => {
  const routing = [
    read("CLAUDE-FULL.md").match(/^## Claude and Codex routing\n([\s\S]*?)(?=^## )/m)?.[1] ?? "",
    read("darkroom/CLAUDE.md").match(
      /^## Linear and Darkroom Delegation\n([\s\S]*?)(?=^## )/m,
    )?.[1] ?? "",
  ].join("\n");
  const bullets = routing.matchAll(
    /^- \*\*(Session model|[A-Z][a-z]+ \d+(?:\.\d+)+):\*\* (.*(?:\n {2}.*)*)/gm,
  );
  const documented = [...bullets].flatMap(([, label, body]) => {
    if (!label || !body) throw new Error("Expected a model label and routing text");
    const model =
      label === "Session model" ? "inherit" : `claude-${label.toLowerCase().replace(/[ .]/g, "-")}`;
    return [...body.matchAll(/`([\w-]+)`/g)].map(([, name]) => [name, model]);
  });

  expect(documented.sort()).toEqual(agentFiles.map((file) => agentModel(`agents/${file}`)).sort());
});

function agentRoutes(markdown: string): Map<string, string | null> {
  const table = markdown.match(/^ *\| Work \| Route \|\n((?: *\|[^\n]*\n)+)/m)?.[1] ?? "";
  const routes = new Map<string, string | null>();
  for (const [, work, route] of table.matchAll(/^ *\| ([^|]+?) \| ([^|]+)\|/gm)) {
    if (work && route) routes.set(work, route.match(/^`([\w-]+)`(?! skill)/)?.[1] ?? null);
  }
  return routes;
}

test("Claude and Codex name the same agents for shared delegation routes", () => {
  const claude = agentRoutes(read("CLAUDE-FULL.md"));
  const codex = agentRoutes(read("codex/AGENTS.append.md"));
  expect(codex.size).toBeGreaterThan(0);
  const security = "auth, payments, crypto, input validation";
  expect(claude.get(security), security).toBe("security-reviewer");
  expect(codex.get(security), security).toBe("security-reviewer");
  for (const [work, agent] of codex) {
    expect(claude.get(work), work).toBe(agent);
  }
});

test("docs/skills.md lists every active skill, its layer, section heading, and argument-hint modes", () => {
  const skillsDoc = read("docs/skills.md");
  const quickTable =
    skillsDoc.match(/^## All \d+ skills at a glance\n([\s\S]*?)(?=^## )/m)?.[1] ?? "";
  const rows = [
    ...quickTable.matchAll(/^\| \[`([\w-]+)`\]\(#([\w-]+)\) \| (`--darkroom`|Core) \|/gm),
  ];

  const documented = rows.map(([, name, anchor, layer]) => ({ name, anchor, layer }));
  const expected = [...ACTIVE_SKILLS].sort().map((name) => ({
    name,
    anchor: name,
    layer: isDarkroomSkill(name) ? "`--darkroom`" : "Core",
  }));
  expect(documented).toEqual(expected);

  for (const skill of ACTIVE_SKILLS) {
    expect(skillsDoc, `missing ### \`${skill}\` heading in docs/skills.md`).toContain(
      `\n### \`${skill}\`\n`,
    );

    const fm = parseFrontmatter(read(`skills/${skill}/SKILL.md`));
    const hint =
      fm &&
      typeof fm === "object" &&
      "argument-hint" in fm &&
      typeof fm["argument-hint"] === "string"
        ? fm["argument-hint"]
        : null;
    if (!hint) continue;

    // Extract pipe-delimited literal choices from bracket groups like "[sync|update|migrate]"
    for (const [, group] of hint.matchAll(/\[([^\]]+\|[^\]]+)\]/g)) {
      for (const rawChoice of (group ?? "").split("|")) {
        const choice = rawChoice.trim();
        if (/^[a-z0-9-]+$/i.test(choice)) {
          expect(
            skillsDoc,
            `docs/skills.md missing documented parameter/mode "${choice}" from skills/${skill}/SKILL.md argument-hint`,
          ).toContain(choice);
        }
      }
    }
  }
});
