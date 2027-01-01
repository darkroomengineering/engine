import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { classifyHookCommand } from "../src/lib/audit-hooks.ts";
import { parseHookCommand } from "../src/lib/hook-command.ts";
import { writeFingerprint, writeSrcManifest } from "../src/lib/hooks-fingerprint.ts";
import { mergeSettings } from "../src/lib/settings-merge.ts";

const ROOT = resolve(import.meta.dir, "..");
const BIN = join(
  ROOT,
  "target",
  "release",
  process.platform === "win32" ? "engine-core.exe" : "engine-core",
);
const VERIFY_SCRIPT = join(ROOT, "src", "hooks", "verify-hooks.ts");
const PRIORITY_SCRIPT = join(ROOT, "src", "hooks", "agent-priority.ts");
const BUNFIG = join(ROOT, "src", "bunfig.toml");

function spawnSync(
  cmd: string[],
  opts: { env?: Record<string, string | undefined>; stdin?: string } = {},
) {
  const proc = Bun.spawnSync(cmd, {
    cwd: ROOT,
    env: { ...process.env, ...opts.env },
    stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : undefined,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

describe("MANAGED_NATIVE_HOOK_CMD & settings-merge for verify-hooks and agent-priority", () => {
  const verifyNativeCmd =
    '"$HOME/.claude/bin/engine-core" verify-hooks --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/verify-hooks.ts"';
  const capNativeCmd =
    '"$HOME/.claude/bin/engine-core" agent-priority --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/agent-priority.ts" cap';
  const prioNativeCmd =
    '"$HOME/.claude/bin/engine-core" agent-priority --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/agent-priority.ts" priority';

  test("parseHookCommand and classifyHookCommand accept exact native verify-hooks and agent-priority commands and reject tampering", () => {
    for (const [cmd, expectedRel] of [
      [verifyNativeCmd, "hooks/verify-hooks.ts"],
      [capNativeCmd, "hooks/agent-priority.ts"],
      [prioNativeCmd, "hooks/agent-priority.ts"],
    ] as const) {
      const parsed = parseHookCommand(cmd);
      expect(parsed.managed).toBe(true);
      expect(parsed.relPath).toBe(expectedRel);
      expect(parsed.usesConfig).toBe(true);

      // Reject shell injection, extra args, or wrong subcommand/script pairings
      expect(parseHookCommand(`${cmd}\necho pwned`).managed).toBe(false);
      expect(parseHookCommand(`${cmd}; echo pwned`).managed).toBe(false);
      expect(parseHookCommand(`${cmd} extra`).managed).toBe(false);
    }

    // Wrong subcommand/script pairings must be rejected
    expect(
      parseHookCommand(
        '"$HOME/.claude/bin/engine-core" verify-hooks --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/agent-priority.ts"',
      ).managed,
    ).toBe(false);
    expect(
      parseHookCommand(
        '"$HOME/.claude/bin/engine-core" agent-priority --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/verify-hooks.ts" cap',
      ).managed,
    ).toBe(false);
    expect(
      parseHookCommand(
        '"$HOME/.claude/bin/engine-core" agent-priority --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/agent-priority.ts" unknown',
      ).managed,
    ).toBe(false);

    const files = new Map([
      ["hooks/verify-hooks.ts", true],
      ["hooks/agent-priority.ts", true],
      ["bunfig.toml", true],
    ]);
    const integrity = { files, fileExists: (rel: string) => files.has(rel) };
    expect(classifyHookCommand(verifyNativeCmd, integrity).severity).toBe("trusted");
    expect(classifyHookCommand(capNativeCmd, integrity).severity).toBe("trusted");
    expect(classifyHookCommand(prioNativeCmd, integrity).severity).toBe("trusted");
  });

  test("mergeSettings upgrades verify-hooks and agent-priority when verified engine-core is installed and supersedes older Bun entries", async () => {
    const dir = join(tmpdir(), `cc-native-vp-merge-${process.pid}-${Date.now()}`);
    mkdirSync(join(dir, "bin"), { recursive: true });
    const prevHome = process.env.CC_SETTINGS_HOME;
    try {
      process.env.CC_SETTINGS_HOME = dir;
      const binPath = join(
        dir,
        "bin",
        process.platform === "win32" ? "engine-core.exe" : "engine-core",
      );
      const stub = new TextEncoder().encode("#!/bin/sh\nexit 0\n");
      writeFileSync(binPath, stub);
      if (process.platform !== "win32") Bun.spawnSync(["chmod", "+x", binPath]);
      const digest = new Bun.CryptoHasher("sha256").update(stub).digest("hex");
      writeFileSync(`${binPath}.sha256`, `${digest}\n`);

      const bunVerify =
        'bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/verify-hooks.ts"';
      const bunPrio =
        'bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/agent-priority.ts" priority';
      const bunCap =
        'bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/agent-priority.ts" cap';

      const existing = {
        hooks: {
          SessionStart: [
            {
              hooks: [
                { type: "command", command: bunVerify, timeout: 3 },
                { type: "command", command: bunPrio, timeout: 3 },
              ],
            },
          ],
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: bunCap, timeout: 3630 }],
            },
          ],
        },
      };
      const existingPath = join(dir, "existing.json");
      const outPath = join(dir, "out.json");
      writeFileSync(existingPath, JSON.stringify(existing));

      await mergeSettings(existingPath, structuredClone(existing), outPath);
      const merged = JSON.parse(await Bun.file(outPath).text()) as typeof existing;
      expect(merged.hooks.SessionStart).toHaveLength(1);
      expect(merged.hooks.SessionStart[0]?.hooks[0]?.command).toBe(verifyNativeCmd);
      expect(merged.hooks.SessionStart[0]?.hooks[1]?.command).toBe(prioNativeCmd);
      expect(merged.hooks.PreToolUse).toHaveLength(1);
      expect(merged.hooks.PreToolUse[0]?.hooks[0]?.command).toBe(capNativeCmd);
    } finally {
      if (prevHome === undefined) delete process.env.CC_SETTINGS_HOME;
      else process.env.CC_SETTINGS_HOME = prevHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!existsSync(BIN))(
  "native engine-core verify-hooks & agent-priority end-to-end",
  () => {
    const workRoot = join(tmpdir(), `cc-native-vp-e2e-${process.pid}-${Date.now()}`);
    const fakeHome = join(workRoot, "home");
    const claudeDir = join(fakeHome, ".claude");
    const srcDir = join(claudeDir, "src");

    beforeAll(async () => {
      mkdirSync(claudeDir, { recursive: true });
      cpSync(join(ROOT, "src"), srcDir, { recursive: true });
      const settings = {
        enabledPlugins: { "context-report@cc-settings": true },
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: "command",
                  command:
                    '"$HOME/.claude/bin/engine-core" verify-hooks --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/verify-hooks.ts"',
                  timeout: 3,
                },
              ],
            },
          ],
        },
      };
      writeFileSync(join(claudeDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`);
      await writeSrcManifest(srcDir, claudeDir);
      await writeFingerprint(settings, claudeDir);
    });

    afterAll(() => {
      rmSync(workRoot, { recursive: true, force: true });
    });

    test("verify-hooks exits 0 silently without spawning Bun on a clean install", () => {
      const res = spawnSync([BIN, "verify-hooks", `--config=${BUNFIG}`, VERIFY_SCRIPT], {
        env: {
          HOME: fakeHome,
          CC_SETTINGS_HOME: claudeDir,
          CC_BUN_BIN: "/nonexistent/bun-must-not-be-spawned",
        },
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("");
      expect(res.stderr).toBe("");
    });

    test("verify-hooks delegates to Bun on tampered src file, unexpected file, symlink, or tampered settings", () => {
      const targetFile = join(srcDir, "hooks", "verify-hooks.ts");
      const original = Bun.file(targetFile);
      const origBytes = readFileSync(targetFile);
      expect(original.size).toBeGreaterThan(0);

      // 1. Tampered file -> delegates to Bun and prints mismatch banner
      writeFileSync(targetFile, `${origBytes.toString("utf8")}\n// tampered\n`);
      try {
        const res = spawnSync([BIN, "verify-hooks", `--config=${BUNFIG}`, VERIFY_SCRIPT], {
          env: { HOME: fakeHome, CC_SETTINGS_HOME: claudeDir, CC_BUN_BIN: process.execPath },
        });
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("installed runtime differs from install manifest");
      } finally {
        writeFileSync(targetFile, origBytes);
      }

      // 2. Unexpected extra .ts file -> delegates to Bun and reports unmanifested file
      const extraFile = join(srcDir, "hooks", "rogue.ts");
      writeFileSync(extraFile, "export const bad = 1;\n");
      try {
        const res = spawnSync([BIN, "verify-hooks", `--config=${BUNFIG}`, VERIFY_SCRIPT], {
          env: { HOME: fakeHome, CC_SETTINGS_HOME: claudeDir, CC_BUN_BIN: process.execPath },
        });
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toContain("unexpected new file(s): hooks/rogue.ts");
      } finally {
        rmSync(extraFile, { force: true });
      }

      // 3. Symlink replacement -> delegates to Bun
      if (process.platform !== "win32") {
        const decoy = join(workRoot, "decoy.ts");
        writeFileSync(decoy, origBytes);
        rmSync(targetFile);
        symlinkSync(decoy, targetFile);
        try {
          const res = spawnSync([BIN, "verify-hooks", `--config=${BUNFIG}`, VERIFY_SCRIPT], {
            env: { HOME: fakeHome, CC_SETTINGS_HOME: claudeDir, CC_BUN_BIN: process.execPath },
          });
          expect(res.exitCode).toBe(0);
          expect(res.stdout).toContain("installed runtime differs from install manifest");
        } finally {
          rmSync(targetFile, { force: true });
          writeFileSync(targetFile, origBytes);
        }
      }
    });

    test("agent-priority cap exits 0 without spawning Bun for non-heavy commands and delegates heavy commands", () => {
      for (const cmd of [
        "bun --version",
        "bun fmt",
        "bun run lint",
        "bun test --watch",
        "cargo fmt",
        "env FOO=bar ls",
      ]) {
        const res = spawnSync(
          [BIN, "agent-priority", `--config=${BUNFIG}`, PRIORITY_SCRIPT, "cap"],
          {
            stdin: JSON.stringify({ tool_input: { command: cmd } }),
            env: { CC_BUN_BIN: "/nonexistent/bun-must-not-be-spawned", CC_AGENT_PRIORITY: "" },
          },
        );
        expect(res.exitCode).toBe(0);
        expect(res.stderr).toBe("");
      }

      // Heavy command must attempt Bun delegation (visible via nonexistent CC_BUN_BIN stderr notice)
      const heavy = spawnSync(
        [BIN, "agent-priority", `--config=${BUNFIG}`, PRIORITY_SCRIPT, "cap"],
        {
          stdin: JSON.stringify({ tool_input: { command: "bun test" } }),
          env: { CC_BUN_BIN: "/nonexistent/bun-must-be-called", CC_AGENT_PRIORITY: "" },
        },
      );
      expect(heavy.exitCode).toBe(0);
      expect(heavy.stderr).toContain("failed to delegate advisory hook");
    });
  },
);
