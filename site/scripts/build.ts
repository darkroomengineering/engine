import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const pub = join(root, "public");
const output = join(root, ".vercel", "output");
const staticDir = join(output, "static");

function buildLlmsFull(): string {
  const parts = ["index.md", "privacy.md", "support.md"].map((file) =>
    readFileSync(join(pub, file), "utf8").trim(),
  );
  return `${parts.join("\n\n---\n\n")}\n`;
}

// Generate llms-full.txt from the canonical Markdown mirrors so it never drifts.
writeFileSync(join(pub, "llms-full.txt"), buildLlmsFull());

rmSync(output, { recursive: true, force: true });
mkdirSync(staticDir, { recursive: true });
cpSync(pub, staticDir, { recursive: true });

// Minify shipped JS and CSS with Bun's native bundler (zero extra dependencies).
const assetsOut = join(staticDir, "assets");
const jsBuild = await Bun.build({
  entrypoints: [join(pub, "assets", "clipboard.js")],
  outdir: assetsOut,
  minify: true,
  target: "browser",
});
if (!jsBuild.success) {
  throw new Error(`clipboard.js build failed: ${jsBuild.logs.map(String).join("\n")}`);
}

const cssBuild = await Bun.build({
  entrypoints: [join(pub, "assets", "site.css")],
  outdir: assetsOut,
  minify: true,
  target: "browser",
  external: ["/*"],
});
if (!cssBuild.success) {
  throw new Error(`site.css build failed: ${cssBuild.logs.map(String).join("\n")}`);
}

const indexable = process.env.PUBLIC_SITE_INDEXABLE === "true";
const headers = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "SAMEORIGIN",
  ...(!indexable ? { "x-robots-tag": "noindex" } : {}),
};
const pages = [
  ["^/$", "index"],
  ["^/privacy/?$", "privacy"],
  ["^/support/?$", "support"],
] as const;
const acceptsMarkdown = [{ type: "header", key: "accept", value: ".*text/markdown.*" }];
const routes = [
  { src: "^/.*$", headers, continue: true },
  ...pages.map(([src, page]) => ({
    src,
    has: acceptsMarkdown,
    dest: `/${page}.md`,
    headers: {
      vary: "Accept",
      "content-type": "text/markdown; charset=utf-8",
      link: `</${page}.md>; rel="alternate"; type="text/markdown"`,
    },
  })),
  ...pages.map(([src, page]) => ({
    src,
    dest: `/${page}.html`,
    headers: {
      vary: "Accept",
      link: `</${page}.md>; rel="alternate"; type="text/markdown"`,
    },
  })),
  { handle: "filesystem" },
  {
    src: "^/.*$",
    has: acceptsMarkdown,
    dest: "/404.md",
    status: 404,
    headers: {
      vary: "Accept",
      "content-type": "text/markdown; charset=utf-8",
      "x-robots-tag": "noindex",
    },
  },
  {
    src: "^/.*$",
    dest: "/404.html",
    status: 404,
    headers: {
      vary: "Accept",
      "x-robots-tag": "noindex",
    },
  },
];
await Bun.write(join(output, "config.json"), `${JSON.stringify({ version: 3, routes }, null, 2)}\n`);
console.log("Built static Engine site in .vercel/output");
