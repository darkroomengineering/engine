import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const siteRoot = join(import.meta.dir, "..");
const builtStatic = join(siteRoot, ".vercel", "output", "static");
const root = existsSync(builtStatic) ? builtStatic : join(siteRoot, "public");
const port = Number(process.env.PORT || 4318);

const routes: Record<string, Response | ((request: Request) => Response)> = {};
for (const name of readdirSync(root, { recursive: true })) {
  if (typeof name !== "string") continue;
  const file = Bun.file(join(root, name));
  if (!(await file.exists())) continue;
  routes[`/${name}`] = () => new Response(file);
}
for (const [route, name] of [
  ["/", "index"],
  ["/privacy", "privacy"],
  ["/support", "support"],
] as const) {
  const render = (request: Request) => {
    const markdown = request.headers.get("accept")?.includes("text/markdown");
    const file = Bun.file(join(root, `${name}.${markdown ? "md" : "html"}`));
    return new Response(file, {
      headers: {
        vary: "Accept",
        link: `</${name}.md>; rel="alternate"; type="text/markdown"`,
        ...(markdown ? { "content-type": "text/markdown; charset=utf-8" } : {}),
      },
    });
  };
  routes[route] = render;
  if (route !== "/") routes[`${route}/`] = render;
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  routes,
  fetch: (request) => {
    const markdown = request.headers.get("accept")?.includes("text/markdown");
    return new Response(Bun.file(join(root, markdown ? "404.md" : "404.html")), {
      status: 404,
      headers: {
        vary: "Accept",
        "x-robots-tag": "noindex",
        ...(markdown ? { "content-type": "text/markdown; charset=utf-8" } : {}),
      },
    });
  },
});
console.log(`Engine preview at http://engine.localhost:${server.port}/`);
