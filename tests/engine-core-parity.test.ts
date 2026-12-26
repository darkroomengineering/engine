// The native dispatcher may only skip Bun for a call no Bun handler would block,
// ask about or comment on. Each case runs through both and must print the same
// answer. The hooks judge the text of a command; nothing here runs it.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnCapture } from "./support/proc.ts";

const ROOT = resolve(import.meta.dir, "..");
const BIN_NAME = process.platform === "win32" ? "engine-core.exe" : "engine-core";
const NATIVE = resolve(ROOT, "target", "release", BIN_NAME);
const DISPATCH_ARGS = [
  `--config=${resolve(ROOT, "bunfig.toml")}`,
  resolve(ROOT, "src", "hooks", "dispatch.ts"),
  "PreToolUse",
];

let home = "";
let repo = "";

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "cc-native-parity-")));
  repo = join(home, "repo");
  await mkdir(join(repo, "e2e"), { recursive: true });
  await mkdir(join(repo, "src"));
  await writeFile(join(repo, "src", "a.ts"), "const a = 1;\nconst b = 1;\n");
  await writeFile(join(repo, "e2e", "login.ts"), 'test("logs in", run);\n');
  await writeFile(join(repo, "user_test.go"), "func TestUser(t *testing.T) {}\n");
  await spawnCapture(["git", "init", "-q", "-b", "feature", repo]);
});

afterAll(() => rm(home, { recursive: true, force: true }));

async function expectSameAnswer(tool: string, input: Record<string, string>): Promise<void> {
  const options = {
    cwd: repo,
    stdin: JSON.stringify({
      session_id: "parity",
      cwd: repo,
      tool_name: tool,
      tool_input: input,
    }),
    env: {
      HOME: home,
      USERPROFILE: home,
      CC_SETTINGS_HOME: join(home, ".claude"),
      CC_BUN_BIN: process.execPath,
      GH_REPO: "darkroomengineering/engine",
    },
  };
  const [bun, native] = await Promise.all([
    spawnCapture([process.execPath, "--no-env-file", ...DISPATCH_ARGS], options),
    spawnCapture([NATIVE, "dispatch", ...DISPATCH_ARGS], options),
  ]);
  expect(native).toEqual(bun);
}

const COMMANDS = [
  // Cleanup and resets the safety net allows inside a project
  "rm -rf node_modules",
  "rm -rf ./dist .next",
  "git reset --hard HEAD~1",
  "git clean -fd",
  "git push --force-with-lease origin feature",
  // Text that only mentions a dangerous command
  "git commit -F - <<'EOF'\ndocs: explain cleanup\n\nrm -rf node_modules\nEOF",
  "cat > notes.md <<'EOF'\ngit reset --hard\nEOF",
  // Dangerous commands
  "rm -rf ~",
  "rm -rf ../other",
  "git push --force origin main",
  "git push origin +main",
  "git checkout -- src/a.ts",
  "git commit --no-verify -m x",
  "git.exe push --force origin main",
  "bun exec 'rm -rf ~'",
  // Commands that print a protected file
  "head ~/.aws/credentials",
  "tail ~/.netrc",
  "head ~/.npmrc",
  "grep token ~/.config/gh/hosts.yml",
  "rg token ~/.config/gh/hosts.yml",
  "head -5 .env",
  "wc -l ~/.netrc",
  "date -f ~/.netrc",
  "ls ~/.ssh",
  "git diff --no-index /dev/null ~/.netrc",
  "git diff --output=src/a.ts",
  "git diff --outpu=src/a.ts",
  "git show HEAD:.env",
  // Commands the native program answers alone
  "git status -sb",
  "git log --oneline -5",
  "ls -la",
  "bun run typecheck",
  "bun test tests/a.test.ts",
  "cargo build --release",
];

describe.skipIf(!existsSync(NATIVE))("native dispatch gives the Bun dispatcher's answer", () => {
  test.each(COMMANDS)("Bash: %s", async (command) => {
    await expectSameAnswer("Bash", { command });
  });

  test("Bash without a command", async () => {
    await expectSameAnswer("Bash", {});
  });

  test.each([
    ["one match", "src/a.ts", "const a = 1;", "const a = 2;"],
    ["no match", "src/a.ts", "const c = 1;", "const c = 2;"],
    ["several matches", "src/a.ts", "= 1;", "= 2;"],
    ["a missing file", "src/missing.ts", "a", "b"],
    ["a skipped test in e2e/", "e2e/login.ts", 'test("logs in"', 'test.skip("logs in"'],
    ["a skipped Go test", "user_test.go", "{}", "{ t.Skip() }"],
  ])("Edit: %s", async (_name, file, old_string, new_string) => {
    await expectSameAnswer("Edit", { file_path: join(repo, file), old_string, new_string });
  });

  test.skipIf(process.platform === "win32")("Edit: a named pipe", async () => {
    const pipe = join(repo, "src", "pipe.ts");
    await spawnCapture(["mkfifo", pipe]);
    await expectSameAnswer("Edit", { file_path: pipe, old_string: "a", new_string: "b" });
  });

  test("Write: a test file rewritten with a skip", async () => {
    await expectSameAnswer("Write", {
      file_path: join(repo, "e2e", "login.ts"),
      content: 'test.skip("logs in", run);\n',
    });
  });

  test("Write: inside and outside an active freeze boundary", async () => {
    const state = join(home, ".claude", "tmp", "freeze.json");
    await mkdir(join(home, ".claude", "tmp"), { recursive: true });
    await writeFile(state, JSON.stringify({ root: join(repo, "src"), sessionId: "parity" }));
    try {
      for (const file of ["src/new.ts", "outside.ts", "src/../outside.ts"]) {
        await expectSameAnswer("Write", { file_path: `${repo}/${file}`, content: "" });
      }
    } finally {
      await rm(state);
    }
  });

  test("knowledge-index pre-filter keeps non-matching calls native and delegates matching calls with identical hints", async () => {
    const tmpDir = join(home, ".claude", "tmp");
    const indexPath = join(tmpDir, "knowledge-index.json");
    const hintsPath = join(tmpDir, "knowledge-hints.json");
    const knowledgeRepo = "darkroomengineering/team-knowledge";
    await mkdir(tmpDir, { recursive: true });

    const writeIndex = (checkedAt: string) =>
      writeFile(
        indexPath,
        JSON.stringify({
          source: `github.com/${knowledgeRepo}`,
          checkedAt,
          notes: [
            {
              name: "nextjs-cache-revalidation",
              kind: "gotcha",
              tags: ["nextjs", "revalidation", "isr"],
              hook: "Always pass revalidateTag with profile",
            },
            {
              name: "react-hooks-rules",
              kind: "pattern",
              tags: ["react", "hooks"],
              hook: "Follow rules of hooks",
            },
          ],
        }),
      );

    const baseEnv = {
      HOME: home,
      USERPROFILE: home,
      CC_SETTINGS_HOME: join(home, ".claude"),
      CC_BUN_BIN: process.execPath,
      CC_DARKROOM: "1",
      GH_REPO: "darkroomengineering/engine",
      KNOWLEDGE_REPO: knowledgeRepo,
    };

    const runParityWithKnowledge = async (tool: string, input: Record<string, string>) => {
      const stdin = JSON.stringify({
        session_id: "parity-knowledge",
        cwd: repo,
        tool_name: tool,
        tool_input: input,
      });
      await rm(hintsPath, { force: true });
      const bun = await spawnCapture([process.execPath, "--no-env-file", ...DISPATCH_ARGS], {
        cwd: repo,
        stdin,
        env: baseEnv,
      });
      await rm(hintsPath, { force: true });
      const native = await spawnCapture([NATIVE, "dispatch", ...DISPATCH_ARGS], {
        cwd: repo,
        stdin,
        env: baseEnv,
      });
      expect(native).toEqual(bun);
      return native;
    };

    try {
      await writeIndex(new Date().toISOString());

      // (a) Non-matching fast-safe Bash/Edit/Write stay native even when knowledge-index.json exists.
      const nonMatchingCases: Array<[string, Record<string, string>]> = [
        ["Bash", { command: "git status -sb" }],
        [
          "Edit",
          {
            file_path: join(repo, "src", "a.ts"),
            old_string: "const a = 1;",
            new_string: "const a = 2;",
          },
        ],
        ["Write", { file_path: join(repo, "src", "plain.ts"), content: "export const x = 1;\n" }],
      ];
      for (const [tool, input] of nonMatchingCases) {
        const res = await runParityWithKnowledge(tool, input);
        expect(res).toEqual({ exit: 0, stdout: "" });

        // Point CC_BUN_BIN at a nonexistent path: staying native succeeds with exit 0.
        const nativeOnly = await spawnCapture([NATIVE, "dispatch", ...DISPATCH_ARGS], {
          cwd: repo,
          stdin: JSON.stringify({
            session_id: "parity-native-only",
            cwd: repo,
            tool_name: tool,
            tool_input: input,
          }),
          env: { ...baseEnv, CC_BUN_BIN: "/nonexistent/bun-must-not-run" },
        });
        expect(nativeOnly).toEqual({ exit: 0, stdout: "" });
      }

      // (b) Matching fast-safe Bash/Edit/Write delegate and emit the exact same hint as JS.
      const matchingCases: Array<[string, Record<string, string>]> = [
        ["Bash", { command: "bun test isr" }],
        [
          "Edit",
          {
            file_path: join(repo, "src", "a.ts"),
            old_string: "const a = 1;",
            new_string: "const a = 2; // revalidation",
          },
        ],
        [
          "Write",
          {
            file_path: join(repo, "src", "cache.ts"),
            content: "export const framework = 'nextjs';\n",
          },
        ],
      ];
      for (const [tool, input] of matchingCases) {
        const res = await runParityWithKnowledge(tool, input);
        expect(res.exit).toBe(0);
        const parsed = JSON.parse(res.stdout) as {
          hookSpecificOutput?: { additionalContext?: string };
        };
        expect(parsed.hookSpecificOutput?.additionalContext).toContain("[team-knowledge]");
        expect(parsed.hookSpecificOutput?.additionalContext).toContain("nextjs-cache-revalidation");
      }

      // Stale (> 6h) index stays on the native fast path even for a matching command.
      await writeIndex(new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString());
      const stale = await runParityWithKnowledge("Bash", { command: "bun test isr" });
      expect(stale).toEqual({ exit: 0, stdout: "" });
      const staleNativeOnly = await spawnCapture([NATIVE, "dispatch", ...DISPATCH_ARGS], {
        cwd: repo,
        stdin: JSON.stringify({
          session_id: "parity-stale",
          cwd: repo,
          tool_name: "Bash",
          tool_input: { command: "bun test isr" },
        }),
        env: { ...baseEnv, CC_BUN_BIN: "/nonexistent/bun-must-not-run" },
      });
      expect(staleNativeOnly).toEqual({ exit: 0, stdout: "" });
    } finally {
      await rm(indexPath, { force: true });
      await rm(hintsPath, { force: true });
    }
  });

  test("Edit: oversized (> 4 MiB) file delegates safely for non-empty old_string and stays native for empty old_string", async () => {
    const largePath = join(repo, "src", "large.ts");
    const header = "const uniqueMarker = 1;\nconst dup = 1;\nconst dup2 = 1;\n";
    const filler = "x".repeat(4 * 1024 * 1024 + 128);
    await writeFile(largePath, `${header}${filler}\n`);
    try {
      await expectSameAnswer("Edit", {
        file_path: largePath,
        old_string: "const uniqueMarker = 1;",
        new_string: "const uniqueMarker = 2;",
      });
      await expectSameAnswer("Edit", {
        file_path: largePath,
        old_string: "= 1;",
        new_string: "= 2;",
      });
      await expectSameAnswer("Edit", {
        file_path: largePath,
        old_string: "does not exist",
        new_string: "still missing",
      });
      await expectSameAnswer("Edit", {
        file_path: largePath,
        old_string: "",
        new_string: "",
      });

      const noBunEnv = {
        HOME: home,
        USERPROFILE: home,
        CC_SETTINGS_HOME: join(home, ".claude"),
        CC_BUN_BIN: "/nonexistent/bun-must-not-run",
        GH_REPO: "darkroomengineering/engine",
      };

      // Non-empty old_string on a > 4 MiB file must delegate to Bun rather than reading unbounded bytes.
      const delegated = await spawnCapture([NATIVE, "dispatch", ...DISPATCH_ARGS], {
        cwd: repo,
        stdin: JSON.stringify({
          session_id: "parity-oversized",
          cwd: repo,
          tool_name: "Edit",
          tool_input: {
            file_path: largePath,
            old_string: "const uniqueMarker = 1;",
            new_string: "const uniqueMarker = 2;",
          },
        }),
        env: noBunEnv,
      });
      expect(delegated.exit).toBe(2);
      expect(delegated.stdout).toContain("failed to delegate");

      // Empty old_string on an existing regular > 4 MiB file stays native without reading disk.
      const emptyOld = await spawnCapture([NATIVE, "dispatch", ...DISPATCH_ARGS], {
        cwd: repo,
        stdin: JSON.stringify({
          session_id: "parity-oversized-empty",
          cwd: repo,
          tool_name: "Edit",
          tool_input: {
            file_path: largePath,
            old_string: "",
            new_string: "",
          },
        }),
        env: noBunEnv,
      });
      expect(emptyOld).toEqual({ exit: 0, stdout: "" });
    } finally {
      await rm(largePath, { force: true });
    }
  });
});
