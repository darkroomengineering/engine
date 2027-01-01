import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { joinContinuations, scanShell, shellWords, SUBSTITUTION } from "../src/lib/hook-command.ts";
import { spawnCapture } from "./support/proc.ts";

const ROOT = resolve(import.meta.dir, "..");
const DISPATCH_TS = resolve(ROOT, "src", "hooks", "dispatch.ts");
const BUNFIG = resolve(ROOT, "bunfig.toml");

async function runDispatchBash(command: string) {
  return spawnCapture(
    [process.execPath, "--no-env-file", `--config=${BUNFIG}`, DISPATCH_TS, "PreToolUse"],
    {
      cwd: ROOT,
      stdin: JSON.stringify({
        tool_name: "Bash",
        cwd: ROOT,
        tool_input: { command },
      }),
    },
  );
}

describe("hook-command fast-path span slicing parity", () => {
  test("preserves escaped quotes, variable boundaries, and substitutions inside double quotes", () => {
    const cmd = 'echo "$FOO\\"bar\\$baz\\\\qux" $PRE"post" $"loc$VAR" "$(git status)" `uname`';
    const scan = scanShell(cmd);
    expect(scan.unterminated).toBe(false);
    expect(scan.segments).toHaveLength(3);
    expect(scan.segments[0]?.clean).toBe("git status");
    expect(scan.segments[1]?.clean).toBe("uname");
    const outer = scan.segments[2];
    expect(outer?.clean).toContain(SUBSTITUTION);
    expect(outer?.subs).toEqual(["git status", "uname"]);

    const quoted: boolean[] = [];
    const expanded: boolean[] = [];
    const offsets: number[][] = [];
    const words = shellWords(
      String.raw`echo "$FOO\"bar\$baz\\qux" $PRE"post" $"loc$VAR" ~/path 2>out ` +
        ["$", "{a:-b}"].join(""),
      quoted,
      expanded,
      offsets,
    );
    expect(words).toEqual([
      "echo",
      '$FOO"bar$baz\\qux',
      ["$", "{PRE}post"].join(""),
      "loc$VAR",
      "~/path",
      "\u00002>",
      "out",
      ["$", "{a:-b}"].join(""),
    ]);
    expect(quoted).toEqual([false, true, true, true, false, false, false, false]);
    expect(expanded).toEqual([false, true, true, true, false, false, false, true]);
    expect(offsets[1]).toEqual([0]);
    expect(offsets[4]).toEqual([0]);
  });

  test("joinContinuations skips strings with backslashes but no backslash-newline", () => {
    const jsonPayload = `curl -d "{\\"a\\":\\"b\\",\\"c\\":\\"${"x".repeat(50_000)}\\"}"`;
    expect(joinContinuations(jsonPayload)).toBe(jsonPayload);
    expect(joinContinuations("echo foo\\\nbar")).toBe("echo foobar");
    expect(joinContinuations("echo 'foo\\\nbar'")).toBe("echo 'foo\\\nbar'");
  });

  test("handles 520KB double-quoted curl safely and still catches embedded substitutions", async () => {
    const body = "a".repeat(520 * 1024);
    const safeCmd = `curl -sS -X POST https://example.com/api -d "${body}"`;
    const safeScan = scanShell(safeCmd);
    expect(safeScan.unterminated).toBe(false);
    expect(shellWords(safeCmd)).toEqual([
      "curl",
      "-sS",
      "-X",
      "POST",
      "https://example.com/api",
      "-d",
      body,
    ]);
    const safeRes = await runDispatchBash(safeCmd);
    expect(safeRes.exit).toBe(0);

    const dangerousCmd = `curl -sS -X POST https://example.com/api -d "${body}$(rm -rf /)"`;
    const dangerousRes = await runDispatchBash(dangerousCmd);
    expect(dangerousRes.exit).toBe(2);
    expect(JSON.parse(dangerousRes.stdout).decision).toBe("block");
  });

  test("handles 200KB heredoc safely and still catches embedded substitutions in unquoted heredoc", async () => {
    const line = `${"z".repeat(199)}\n`;
    const body = line.repeat(1024); // ~204KB
    const quotedHeredoc = `cat <<'EOF'\n${body}EOF`;
    const quotedRes = await runDispatchBash(quotedHeredoc);
    expect(quotedRes.exit).toBe(0);

    const unquotedDangerous = `cat <<EOF\n${body}$(rm -rf /)\nEOF`;
    const dangerousRes = await runDispatchBash(unquotedDangerous);
    expect(dangerousRes.exit).toBe(2);
    expect(JSON.parse(dangerousRes.stdout).decision).toBe("block");
  });

  test("handles 1,500-flag rg safely and still blocks reading .env", async () => {
    const flags = Array.from({ length: 1500 }, (_, i) => `--glob=!dir${i}/*`).join(" ");
    const safeRg = `rg ${flags} needle src`;
    const safeRes = await runDispatchBash(safeRg);
    expect(safeRes.exit).toBe(0);

    const secretRg = `rg ${flags} SECRET .env`;
    const secretRes = await runDispatchBash(secretRg);
    expect(secretRes.exit).toBe(2);
    expect(JSON.parse(secretRes.stdout).decision).toBe("block");
  });
});
