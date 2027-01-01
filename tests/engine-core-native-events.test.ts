import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { classifyHookCommand } from "../src/lib/audit-hooks.ts";
import { parseHookCommand } from "../src/lib/hook-command.ts";
import { sha256 } from "../src/lib/platform.ts";
import { mergeSettings } from "../src/lib/settings-merge.ts";
import { spawnCapture } from "./support/proc.ts";

const ROOT = resolve(import.meta.dir, "..");
const ENGINE_CORE_BIN = resolve(
  ROOT,
  "target",
  "release",
  process.platform === "win32" ? "engine-core.exe" : "engine-core",
);
const DISPATCH_TS = resolve(ROOT, "src", "hooks", "dispatch.ts");
const ASK_GATE_TS = resolve(ROOT, "src", "hooks", "ask-gate.ts");
const BUNFIG = resolve(ROOT, "bunfig.toml");
const NO_BUN = "/nonexistent/bun-must-not-be-spawned";

function dispatchArgs(event: string, script: string = DISPATCH_TS): string[] {
  return [ENGINE_CORE_BIN, "dispatch", `--config=${BUNFIG}`, script, event];
}

function cleanEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    HOME: home,
    USERPROFILE: home,
    CC_SETTINGS_HOME: join(home, ".claude"),
    CC_CODE_INTEL_ENGINE: "",
    ENGINE_STOP_GATE: "",
    ENGINE_STOP_GATE_CMD: "",
    ANTHROPIC_API_KEY: "",
    CLAUDE_CODE_USE_BEDROCK: "",
    CLAUDE_CODE_USE_VERTEX: "",
    CLAUDE_CODE_USE_FOUNDRY: "",
    CC_QUOTA_STEER: "",
    CC_ESCALATE_THRESHOLD: "",
    KNOWLEDGE_REPO: "",
    ...extra,
  };
}

describe.skipIf(!existsSync(ENGINE_CORE_BIN))(
  "PreToolUse compound safe Bash native fast-path",
  () => {
    test("handles safe compound chains, quotes, and read-only pipe sinks natively without spawning Bun", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-native-bash-"));
      try {
        const env = cleanEnv(home, { CC_BUN_BIN: NO_BUN });
        for (const command of [
          "git status -sb && git diff --stat",
          "git log --oneline -n 5 | head -n 5",
          'git log --format="%h %s" -n 5 | head -n 5',
          "git status -sb; git rev-parse --short HEAD",
          "git status --porcelain | wc -l",
          "git ls-files | sort -u | head -n 10",
          "git status -sb | cut -d ' ' -f 2 | sort -u",
          "git branch --show-current",
          'bun test "tests/foo.test.ts" && bun run typecheck',
        ]) {
          const res = await spawnCapture(dispatchArgs("PreToolUse"), {
            stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
            env,
          });
          expect(res.exit, `command: ${command} stdout=${res.stdout}`).toBe(0);
          expect(res.stdout, `command: ${command}`).toBe("");
        }
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });

    test("delegates unsafe compound commands, file-reading sinks, expansions, and redirects to Bun", async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-native-bash-unsafe-"));
      try {
        const realEnv = cleanEnv(home);
        for (const command of [
          "git status && rm -rf /",
          "git log | cat .env",
          "head .env",
          "git diff .env",
          "git log | head -n 5 .env",
        ]) {
          const res = await spawnCapture(dispatchArgs("PreToolUse"), {
            stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
            env: realEnv,
          });
          expect(res.exit, `expected block: ${command}`).toBe(2);
          expect(JSON.parse(res.stdout).decision).toBe("block");
        }

        const testProtect = await spawnCapture(dispatchArgs("PreToolUse"), {
          stdin: JSON.stringify({
            tool_name: "Bash",
            tool_input: { command: "git status && rm tests/example.test.ts" },
          }),
          env: realEnv,
        });
        expect(testProtect.exit).toBe(0);
        expect(JSON.parse(testProtect.stdout).hookSpecificOutput.permissionDecision).toBe("ask");

        // Confirm delegation happens (NO_BUN fails with exit 2) for expansions, redirects, and output sinks.
        const noBunEnv = cleanEnv(home, { CC_BUN_BIN: NO_BUN });
        for (const command of [
          "git status && echo $SECRET",
          "git status && `whoami`",
          "git status > /tmp/out",
          "git log | sort -o /tmp/out",
          "git log | head -n 5 README.md",
        ]) {
          const res = await spawnCapture(dispatchArgs("PreToolUse"), {
            stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
            env: noBunEnv,
          });
          expect(res.exit, `expected delegation: ${command}`).toBe(2);
          expect(res.stdout).toContain("failed to delegate hook");
        }
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(!existsSync(ENGINE_CORE_BIN))("UserPromptSubmit native fast-path", () => {
  test("stays native on warm prompt with normal quota and no escalation, and delegates on cold/elevated/escalate/state-write", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-native-ups-"));
    const tmpDir = join(home, ".claude", "tmp");
    await mkdir(tmpDir, { recursive: true });
    try {
      const now = Date.now();
      const warmTranscript = join(home, "warm.jsonl");
      await writeFile(
        warmTranscript,
        `${JSON.stringify({
          type: "assistant",
          timestamp: new Date(now - 60_000).toISOString(),
          message: {
            model: "claude-sonnet-4-6",
            usage: {
              input_tokens: 1_000,
              cache_read_input_tokens: 140_000,
              cache_creation_input_tokens: 0,
            },
          },
        })}\n`,
      );
      const coldTranscript = join(home, "cold.jsonl");
      await writeFile(
        coldTranscript,
        `${JSON.stringify({
          type: "assistant",
          timestamp: new Date(now - 2 * 60 * 60_000).toISOString(),
          message: {
            model: "claude-sonnet-4-6",
            usage: {
              input_tokens: 1_000,
              cache_read_input_tokens: 150_000,
              cache_creation_input_tokens: 0,
            },
          },
        })}\n`,
      );

      // 1. Warm prompt, no rate-limits.json, no signatures -> native fast-path (no Bun spawn).
      const warmPayload = JSON.stringify({
        session_id: "sess-warm",
        prompt: "run tests",
        transcript_path: warmTranscript,
      });
      const warmRes = await spawnCapture(dispatchArgs("UserPromptSubmit"), {
        stdin: warmPayload,
        env: cleanEnv(home, { CC_BUN_BIN: NO_BUN }),
      });
      expect(warmRes.exit).toBe(0);
      expect(warmRes.stdout).toBe("");

      // 2. Slash command on cold transcript -> native fast-path.
      const slashRes = await spawnCapture(dispatchArgs("UserPromptSubmit"), {
        stdin: JSON.stringify({
          session_id: "sess-warm",
          prompt: "/clear",
          transcript_path: coldTranscript,
        }),
        env: cleanEnv(home, { CC_BUN_BIN: NO_BUN }),
      });
      expect(slashRes.exit).toBe(0);
      expect(slashRes.stdout).toBe("");

      // 3. Cold transcript -> delegates to Bun and emits [Cache] systemMessage.
      const coldRes = await spawnCapture(dispatchArgs("UserPromptSubmit"), {
        stdin: JSON.stringify({
          session_id: "sess-warm",
          prompt: "continue",
          transcript_path: coldTranscript,
        }),
        env: cleanEnv(home),
      });
      expect(coldRes.exit).toBe(0);
      expect(JSON.parse(coldRes.stdout).systemMessage).toContain("[Cache]");

      // 4. Normal rate-limits without quota-steer-state.json -> delegates so Bun writes state.
      const resetSec = String(Math.floor(now / 1000) + 3600);
      await writeFile(
        join(tmpDir, "rate-limits.json"),
        JSON.stringify({
          updated_at: now,
          sessions: {
            s1: {
              updated_at: now,
              five_hour: { used_percentage: 20, resets_at: resetSec },
            },
          },
        }),
      );
      const firstNormal = await spawnCapture(dispatchArgs("UserPromptSubmit"), {
        stdin: warmPayload,
        env: cleanEnv(home),
      });
      expect(firstNormal.exit).toBe(0);
      expect(firstNormal.stdout).toBe("");
      const steerState = JSON.parse(
        await readFile(join(tmpDir, "quota-steer-state.json"), "utf8"),
      ) as { band: string };
      expect(steerState.band).toBe("normal");

      // 5. Subsequent warm prompt with quota-steer-state.json at normal -> native fast-path!
      const secondNormal = await spawnCapture(dispatchArgs("UserPromptSubmit"), {
        stdin: warmPayload,
        env: cleanEnv(home, { CC_BUN_BIN: NO_BUN }),
      });
      expect(secondNormal.exit).toBe(0);
      expect(secondNormal.stdout).toBe("");

      // 6. Elevated quota -> delegates to Bun and emits [quota:elevated].
      await writeFile(
        join(tmpDir, "rate-limits.json"),
        JSON.stringify({
          updated_at: now,
          sessions: {
            s1: {
              updated_at: now,
              five_hour: { used_percentage: 72, resets_at: resetSec },
            },
          },
        }),
      );
      const elevatedRes = await spawnCapture(dispatchArgs("UserPromptSubmit"), {
        stdin: warmPayload,
        env: cleanEnv(home),
      });
      expect(elevatedRes.exit).toBe(0);
      expect(JSON.parse(elevatedRes.stdout).hookSpecificOutput.additionalContext).toContain(
        "[quota:elevated]",
      );

      // 7. Reset quota back to normal; add problem-signatures at threshold -> delegates and emits [escalate].
      await writeFile(
        join(tmpDir, "rate-limits.json"),
        JSON.stringify({
          updated_at: now,
          sessions: {
            s1: {
              updated_at: now,
              five_hour: { used_percentage: 20, resets_at: resetSec },
            },
          },
        }),
      );
      await writeFile(
        join(tmpDir, "quota-steer-state.json"),
        JSON.stringify({ band: "normal", lastEmit: 0 }),
      );
      await writeFile(
        join(tmpDir, "problem-signatures-sess-warm"),
        JSON.stringify({
          "Bash:err": { tool: "Bash", count: 3, sample: "Command failed with exit code 1" },
        }),
      );
      const escalateRes = await spawnCapture(dispatchArgs("UserPromptSubmit"), {
        stdin: warmPayload,
        env: cleanEnv(home),
      });
      expect(escalateRes.exit).toBe(0);
      expect(JSON.parse(escalateRes.stdout).hookSpecificOutput.additionalContext).toContain(
        "[escalate]",
      );

      // 8. Cache-cold resume flag exists -> delegates so Bun deletes the flag.
      await rm(join(tmpDir, "problem-signatures-sess-warm"), { force: true });
      const flagPath = join(tmpDir, `cache-cold-resume-${sha256("sess-warm")}.flag`);
      await writeFile(flagPath, JSON.stringify({ kind: "warned", gap: "x" }));
      const flagRes = await spawnCapture(dispatchArgs("UserPromptSubmit"), {
        stdin: warmPayload,
        env: cleanEnv(home),
      });
      expect(flagRes.exit).toBe(0);
      expect(existsSync(flagPath)).toBe(false);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!existsSync(ENGINE_CORE_BIN))("PostToolUse native fast-path", () => {
  test("fast-paths read-only git Bash and non-formattable Edit/Write, delegates commits/TS/memory/Agent", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-native-post-"));
    const tmpDir = join(home, ".claude", "tmp");
    await mkdir(tmpDir, { recursive: true });
    try {
      const noBunEnv = cleanEnv(home, { CC_BUN_BIN: NO_BUN });

      // 1. Read-only git Bash commands -> native fast-path.
      for (const command of [
        "git status -sb",
        "git status -sb && git diff --stat",
        "git log --oneline -n 5 | head -n 5",
        "git branch --show-current",
      ]) {
        const res = await spawnCapture(dispatchArgs("PostToolUse"), {
          stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
          env: noBunEnv,
        });
        expect(res.exit, `command: ${command}`).toBe(0);
        expect(res.stdout).toBe("");
      }

      // 2. Non-formattable Edit/Write -> native fast-path.
      for (const filePath of ["README.md", "Cargo.toml", "crates/engine-core/src/main.rs"]) {
        const res = await spawnCapture(dispatchArgs("PostToolUse"), {
          stdin: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: filePath } }),
          env: noBunEnv,
        });
        expect(res.exit, `file: ${filePath}`).toBe(0);
        expect(res.stdout).toBe("");
      }

      // 3. Mutating git commit -> delegates and drains review-queue.json.
      await writeFile(
        join(tmpDir, "review-queue.json"),
        JSON.stringify({ awaiting: 3, firstSpawnAt: Date.now() - 120_000 }),
      );
      const commitRes = await spawnCapture(dispatchArgs("PostToolUse"), {
        stdin: JSON.stringify({
          tool_name: "Bash",
          tool_input: { command: 'git commit -m "feat: ok"' },
          tool_response: { stdout: "[main 1234567] feat: ok\n" },
          cwd: ROOT,
        }),
        env: cleanEnv(home),
      });
      expect(commitRes.exit).toBe(0);
      const queueAfter = JSON.parse(await readFile(join(tmpDir, "review-queue.json"), "utf8")) as {
        awaiting: number;
      };
      expect(queueAfter.awaiting).toBe(0);

      // 4. Component .tsx Edit -> delegates and emits [review] banner.
      const tsxRes = await spawnCapture(dispatchArgs("PostToolUse"), {
        stdin: JSON.stringify({
          tool_name: "Edit",
          tool_input: { file_path: join(home, "Button.tsx") },
        }),
        env: cleanEnv(home),
      });
      expect(tsxRes.exit).toBe(0);
      expect(JSON.parse(tsxRes.stdout).hookSpecificOutput.additionalContext).toContain("[review]");

      // 5. Auto-memory Write -> delegates and emits /share-learning nudge (Darkroom enabled).
      const memFile = join(home, ".claude", "projects", "demo", "memory", "feedback_rule.md");
      await mkdir(join(home, ".claude", "projects", "demo", "memory"), { recursive: true });
      await writeFile(
        memFile,
        "---\nname: test-learning\nmetadata:\n  type: feedback\n---\nAlways check.\n",
      );
      const memRes = await spawnCapture(dispatchArgs("PostToolUse"), {
        stdin: JSON.stringify({
          tool_name: "Write",
          tool_input: { file_path: memFile },
          session_id: "sess-mem",
        }),
        env: cleanEnv(home, { CC_DARKROOM: "1" }),
      });
      expect(memRes.exit).toBe(0);
      expect(JSON.parse(memRes.stdout).hookSpecificOutput.additionalContext).toContain(
        "/share-learning",
      );

      // 6. Non-formattable file with llm-tldr explicitly configured -> delegates (NO_BUN fails).
      const tldrRes = await spawnCapture(dispatchArgs("PostToolUse"), {
        stdin: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: "README.md" } }),
        env: cleanEnv(home, { CC_BUN_BIN: NO_BUN, CC_CODE_INTEL_ENGINE: "llm-tldr" }),
      });
      expect(tldrRes.exit).toBe(2);
      expect(tldrRes.stdout).toContain("failed to delegate hook");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!existsSync(ENGINE_CORE_BIN))("Stop native fast-path", () => {
  test("exits 0 natively for non-question turns and delegates questions, empty messages, and stop-gate env", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-native-stop-"));
    try {
      // 1. Non-question message -> native fast-path (no Bun spawn).
      const ok = await spawnCapture(dispatchArgs("Stop", ASK_GATE_TS), {
        stdin: JSON.stringify({
          stop_hook_active: false,
          last_assistant_message: "Done. All tests pass.",
        }),
        env: cleanEnv(home, { CC_BUN_BIN: NO_BUN }),
      });
      expect(ok.exit).toBe(0);
      expect(ok.stdout).toBe("");

      // 2. Question message -> delegates to ask-gate.ts and blocks.
      const transcript = join(home, "t.jsonl");
      await writeFile(
        transcript,
        [
          JSON.stringify({ type: "user", message: { role: "user", content: "go" } }),
          JSON.stringify({
            type: "assistant",
            message: { role: "assistant", content: [{ type: "text", text: "Should I push?" }] },
          }),
        ].join("\n"),
      );
      const q = await spawnCapture(dispatchArgs("Stop", ASK_GATE_TS), {
        stdin: JSON.stringify({
          stop_hook_active: false,
          transcript_path: transcript,
          last_assistant_message: "Should I push?",
        }),
        env: cleanEnv(home),
      });
      expect(q.exit).toBe(0);
      expect(JSON.parse(q.stdout).decision).toBe("block");

      // 3. Empty last_assistant_message -> delegates to ask-gate.ts and reads transcript.
      const emptyMsg = await spawnCapture(dispatchArgs("Stop", ASK_GATE_TS), {
        stdin: JSON.stringify({
          stop_hook_active: false,
          transcript_path: transcript,
          last_assistant_message: "",
        }),
        env: cleanEnv(home),
      });
      expect(emptyMsg.exit).toBe(0);
      expect(JSON.parse(emptyMsg.stdout).decision).toBe("block");

      // 4. ENGINE_STOP_GATE=1 -> delegates (verified via NO_BUN).
      const gated = await spawnCapture(dispatchArgs("Stop", ASK_GATE_TS), {
        stdin: JSON.stringify({
          stop_hook_active: false,
          last_assistant_message: "Done. All tests pass.",
        }),
        env: cleanEnv(home, { CC_BUN_BIN: NO_BUN, ENGINE_STOP_GATE: "1" }),
      });
      expect(gated.exit).toBe(2);
      expect(gated.stdout).toContain("failed to delegate hook");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("settings-merge native wiring for UserPromptSubmit and PostToolUse", () => {
  test("upgrades PreToolUse, UserPromptSubmit, and PostToolUse dispatch hooks and supersedes old Bun entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-native-merge-events-"));
    const prevHome = process.env.CC_SETTINGS_HOME;
    try {
      process.env.CC_SETTINGS_HOME = dir;
      const binPath = join(
        dir,
        "bin",
        process.platform === "win32" ? "engine-core.exe" : "engine-core",
      );
      const stubBytes = new TextEncoder().encode("#!/bin/sh\nexit 0\n");
      await Bun.write(binPath, stubBytes);
      if (process.platform !== "win32") await Bun.spawn(["chmod", "+x", binPath]).exited;
      const digest = new Bun.CryptoHasher("sha256").update(stubBytes).digest("hex");
      await Bun.write(`${binPath}.sha256`, `${digest}\n`);

      const bunUps =
        'bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/dispatch.ts" UserPromptSubmit';
      const bunPost =
        'bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/dispatch.ts" PostToolUse';
      const bunStop =
        'bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/ask-gate.ts"';

      const existing = {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: bunUps, timeout: 3 }] }],
          PostToolUse: [
            {
              matcher: "Write|Edit|Agent|Task|EnterWorktree",
              hooks: [{ type: "command", command: bunPost }],
            },
          ],
        },
      };
      await writeFile(join(dir, "existing.json"), JSON.stringify(existing));

      const team = {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: bunUps, timeout: 3 }] }],
          PostToolUse: [
            {
              matcher: "Write|Edit|Agent|Task|EnterWorktree",
              hooks: [{ type: "command", command: bunPost }],
            },
            {
              matcher: "Bash",
              hooks: [{ type: "command", if: "Bash(git *)", command: bunPost }],
            },
          ],
          Stop: [{ hooks: [{ type: "command", command: bunStop, timeout: 5 }] }],
        },
      };

      const outPath = join(dir, "out.json");
      const accounting = await mergeSettings(join(dir, "existing.json"), team, outPath);
      expect(accounting?.hooksSuperseded).toBe(2);

      const merged = JSON.parse(await readFile(outPath, "utf8")) as {
        hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>;
      };

      const upsCmd = merged.hooks.UserPromptSubmit?.[0]?.hooks[0]?.command ?? "";
      const postEditCmd = merged.hooks.PostToolUse?.[0]?.hooks[0]?.command ?? "";
      const postBashCmd = merged.hooks.PostToolUse?.[1]?.hooks[0]?.command ?? "";
      const stopCmd = merged.hooks.Stop?.[0]?.hooks[0]?.command ?? "";

      expect(merged.hooks.UserPromptSubmit?.length).toBe(1);
      expect(merged.hooks.PostToolUse?.length).toBe(2);
      expect(upsCmd).toBe(
        '"$HOME/.claude/bin/engine-core" dispatch --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/dispatch.ts" UserPromptSubmit',
      );
      expect(postEditCmd).toBe(
        '"$HOME/.claude/bin/engine-core" dispatch --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/dispatch.ts" PostToolUse',
      );
      expect(postBashCmd).toBe(postEditCmd);
      expect(stopCmd).toBe(bunStop);

      const files = new Map([
        ["hooks/dispatch.ts", true],
        ["bunfig.toml", true],
      ]);
      const integrity = { files, fileExists: (rel: string) => files.has(rel) };
      for (const cmd of [upsCmd, postEditCmd, postBashCmd]) {
        expect(parseHookCommand(cmd).managed).toBe(true);
        expect(classifyHookCommand(cmd, integrity).severity).toBe("trusted");
      }
    } finally {
      if (prevHome === undefined) delete process.env.CC_SETTINGS_HOME;
      else process.env.CC_SETTINGS_HOME = prevHome;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
