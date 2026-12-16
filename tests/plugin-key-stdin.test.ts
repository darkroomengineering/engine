// The TypeSafe key must reach the fast-jev plugin on stdin, never in process
// arguments (other users can read those through `ps` or /proc/<pid>/cmdline).
// A fake `claude` on PATH logs every argv and stdin; the plugin step runs in a
// subprocess so HOME and PATH are set before CLAUDE_DIR is computed.

import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitBashPath, prependTestPath } from "./support/portable-process.ts";

const REPO = resolve(import.meta.dir, "..");
const KEY = "ts-test-key-4f1c";

async function runPluginStep(
  configureExit: number,
  installed = true,
  key: string | null = KEY,
): Promise<{ argv: string; stdin: string; stdout: string }> {
  const root = await mkdtemp(join(tmpdir(), "cc-plugin-key-"));
  try {
    const bin = join(root, "bin");
    const home = join(root, "home");
    await mkdir(bin, { recursive: true });
    await mkdir(join(home, ".claude"), { recursive: true });
    const log = join(root, "argv.log");
    const stdinLog = join(root, "stdin.log");
    await writeFile(
      join(bin, "claude"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "${gitBashPath(log)}"
case "$1 $2" in
  "plugin list") echo '${installed ? '[{"id":"fast-jev-compaction@fast-jev-compaction","enabled":false}]' : "[]"}'; exit 0 ;;
  "plugin marketplace") [ "$3" = "list" ] && { echo '[]'; exit 0; } ;;
esac
if [ "$1 $2" = "plugin configure" ]; then cat >> "${gitBashPath(stdinLog)}"; exit ${configureExit}; fi
exit 0
`,
    );
    await chmod(join(bin, "claude"), 0o755);
    const script = `import { installPlugins } from ${JSON.stringify(join(REPO, "src/lib/claude-install-settings.ts"))};
await installPlugins("full", false, ${key === null ? "{}" : `{ typesafeKey: ${JSON.stringify(key)} }`});`;
    const proc = Bun.spawn([process.execPath, "-e", script], {
      env: {
        ...process.env,
        PATH: prependTestPath(bin),
        HOME: home,
        USERPROFILE: home,
        CLAUDECODE: undefined,
        TYPESAFE_API_KEY: undefined,
        CC_SETTINGS_FORCE_PLUGIN_INSTALL: "1",
        NO_COLOR: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exit, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (exit !== 0) throw new Error(`plugin step exited ${exit}: ${stderr}`);
    return {
      argv: await readFile(log, "utf8"),
      stdin: await readFile(stdinLog, "utf8").catch(() => ""),
      stdout,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("TypeSafe key delivery to the plugin", () => {
  test("goes on stdin through plugin configure, never in argv", async () => {
    const { argv, stdin } = await runPluginStep(0);
    expect(argv).toContain(
      "plugin configure fast-jev-compaction@fast-jev-compaction --values-stdin",
    );
    expect(argv).not.toContain(KEY);
    expect(JSON.parse(stdin)).toEqual({ apiKey: KEY });
  }, 60_000);

  // A keyed `plugin install` would enable the plugin at user scope with the
  // key, so an older CLI gets no key in the plugin rather than that window.
  test("stores no key when configure is unavailable, and never puts it in argv", async () => {
    const { argv } = await runPluginStep(1);
    expect(argv).toContain(
      "plugin configure fast-jev-compaction@fast-jev-compaction --values-stdin",
    );
    expect(argv).not.toContain(KEY);
    expect(argv).not.toContain("--config apiKey=");
  }, 60_000);

  // Setup never installs fast-jev-compaction, so on a machine without it the
  // key stays in the settings env and no plugin command carries it.
  test("stores no key in a plugin that is not installed", async () => {
    const { argv, stdin } = await runPluginStep(0, false);
    expect(argv).not.toContain("plugin configure");
    expect(argv).not.toContain("plugin install fast-jev-compaction");
    expect(argv).not.toContain(KEY);
    expect(stdin).toBe("");
  }, 60_000);

  // The later-key guidance must never show a command that carries the key
  // itself: a literal in `printf '{"apiKey":"..."}'` lands in shell history.
  function expectStdinOnlyGuidance(text: string): void {
    expect(text).toContain(
      "claude plugin configure fast-jev-compaction@fast-jev-compaction --values-stdin",
    );
    expect(text).toContain("credential manager");
    expect(text).not.toContain("printf");
    expect(text).not.toMatch(/echo\s/);
    // Only an <angle-bracket> placeholder may follow "apiKey", never a value.
    expect(text).not.toMatch(/"apiKey"\s*:\s*"(?!<[^">]+>")/);
  }

  test("setup's later-key guidance pipes from a credential manager, with no literal key", async () => {
    const noInstall = await runPluginStep(0, false);
    expect(noInstall.stdout).toContain("update it from that project with");
    expectStdinOnlyGuidance(noInstall.stdout);
    expect(noInstall.stdout).not.toContain(KEY);

    const noKey = await runPluginStep(0, true, null);
    expect(noKey.stdout).toContain("store a key with");
    expectStdinOnlyGuidance(noKey.stdout);
    expect(noKey.argv).not.toContain("plugin configure");
  }, 60_000);

  test("the hooks reference gives the same stdin-only guidance", async () => {
    const doc = await readFile(join(REPO, "docs/hooks-reference.md"), "utf8");
    const line = doc.split("\n").find((l) => l.startsWith("Store a key in the plugin"));
    expect(line).toBeDefined();
    expectStdinOnlyGuidance(line ?? "");
    expect(doc).not.toContain(`printf '{"apiKey"`);
  });
});
