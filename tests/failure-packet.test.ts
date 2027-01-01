import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildEscalationPayload,
  buildFailurePacket,
  capUtf8Bytes,
  collectGitFailureContext,
  computeFailureSignature,
  createVerificationLoop,
  DEFAULT_MAX_ATTEMPTS,
  evaluateFailureHistory,
  extractAffectedFilesFromDiff,
  formatEscalationSummary,
  formatFailurePacket,
  loadLoopState,
  runCommandWithFailurePacket,
  saveLoopState,
  transitionVerificationLoop,
} from "../src/lib/failure-packet.ts";
import { FailurePacketSchema, VerificationLoopStateSchema } from "../src/schemas/failure-packet.ts";
import { parseFailurePacketCliArgs, runFailurePacketCli } from "../src/scripts/failure-packet.ts";
import { quoteFixturePath } from "./support/portable-process.ts";

describe("capUtf8Bytes", () => {
  test("passes short strings through unchanged", () => {
    const res = capUtf8Bytes("hello world", 64, "tail");
    expect(res).toEqual({ text: "hello world", bytes: 11, truncated: false });
  });

  test("enforces exact UTF-8 byte cap in tail mode with truncation banner", () => {
    const longText = Array.from({ length: 100 }, (_, i) => `line-${i}: failure detail`).join("\n");
    const res = capUtf8Bytes(longText, 128, "tail");
    expect(res.truncated).toBe(true);
    expect(res.bytes).toBeLessThanOrEqual(128);
    expect(Buffer.byteLength(res.text, "utf8")).toBe(res.bytes);
    expect(res.text).toContain("[... truncated ");
    expect(res.text).toContain("line-99: failure detail");
  });

  test("enforces exact UTF-8 byte cap in head mode with truncation banner", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "+++ b/src/a.ts",
      ...Array.from({ length: 80 }, (_, i) => `+const v${i} = ${i};`),
    ].join("\n");
    const res = capUtf8Bytes(diff, 140, "head");
    expect(res.truncated).toBe(true);
    expect(res.bytes).toBeLessThanOrEqual(140);
    expect(Buffer.byteLength(res.text, "utf8")).toBe(res.bytes);
    expect(res.text.startsWith("diff --git a/src/a.ts b/src/a.ts")).toBe(true);
    expect(res.text).toContain("[... truncated ");
  });

  test("never splits multi-byte UTF-8 characters in head or tail mode", () => {
    const multiByte = "✗✓→🔥".repeat(20); // 3-4 byte code points
    for (const cap of [0, 1, 2, 3, 5, 10, 48, 65]) {
      for (const mode of ["head", "tail"] as const) {
        const res = capUtf8Bytes(multiByte, cap, mode);
        expect(res.bytes).toBeLessThanOrEqual(cap);
        expect(Buffer.byteLength(res.text, "utf8")).toBe(res.bytes);
        expect(res.text).not.toContain("\uFFFD");
      }
    }
  });
});

describe("buildFailurePacket — extraction, redaction, signatures", () => {
  test("extracts schema-valid packet and derives affected files from diff when omitted", () => {
    const diff = [
      "diff --git a/src/auth.ts b/src/auth.ts",
      "--- a/src/auth.ts",
      "+++ b/src/auth.ts",
      "@@ -1,2 +1,2 @@",
      "-export const ok = true;",
      "+export const ok = false;",
    ].join("\n");

    const packet = buildFailurePacket({
      command: "bun run test",
      checkName: "test",
      source: "proof-of-work",
      exitCode: 1,
      stdout: "Running tests...",
      stderr: "AssertionError: expected false to be true",
      diff,
    });

    expect(FailurePacketSchema.safeParse(packet).success).toBe(true);
    expect(packet.schemaVersion).toBe(1);
    expect(packet.command).toBe("bun run test");
    expect(packet.checkName).toBe("test");
    expect(packet.source).toBe("proof-of-work");
    expect(packet.exitCode).toBe(1);
    expect(packet.attempt).toBe(1);
    expect(packet.maxAttempts).toBe(DEFAULT_MAX_ATTEMPTS);
    expect(packet.affectedFiles).toEqual(["src/auth.ts"]);
    expect(packet.signature).toMatch(/^[0-9a-f]{12}$/);
    expect(packet.output).toContain("AssertionError: expected false to be true");
  });

  test("redacts tokens, bearer headers, API keys, and private keys across command, output, and diff", () => {
    // Build synthetic fixtures dynamically so static secret scanners do not flag test literals.
    const ghp = ["ghp", "1234567890abcdefghijklmnop"].join("_");
    const ghPat = `github_pat_${"Z".repeat(30)}`;
    const slack = ["xoxb", "1234567890", "abcdefghijkl"].join("-");
    const aws = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const openai = ["sk", "proj1234567890abcdefghij"].join("-");
    const bearer = "eyJhbGciOiJSUzI1NiJ9.payload.signature";
    const privKeyBody = "MIIEpAIBAAKCAQEAsupersecretkeymaterial1234567890";
    const pemKey = [
      ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "),
      privKeyBody,
      ["-----END", "RSA PRIVATE KEY-----"].join(" "),
    ].join("\n");
    const truncatedPem = `${["-----BEGIN", "OPENSSH PRIVATE KEY-----"].join(" ")}\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU`;

    const packet = buildFailurePacket({
      command: `OPENAI_API_KEY=${openai} curl -H "Authorization: Bearer ${bearer}" https://api.test`,
      exitCode: 2,
      stderr: [
        `github: ${ghp}`,
        `fine-grained: ${ghPat}`,
        `slack: ${slack}`,
        `aws: ${aws}`,
        `header: Authorization: secret-auth-value`,
        `password=supersecretpassword`,
        pemKey,
        "after-key-safe-line",
      ].join("\n"),
      diff: [
        "diff --git a/src/config.ts b/src/config.ts",
        "+++ b/src/config.ts",
        `+const token = "${ghp}";`,
        `+const key = \`${truncatedPem}\`;`,
      ].join("\n"),
    });

    const serialized = JSON.stringify(packet);
    for (const secret of [
      ghp,
      ghPat,
      slack,
      aws,
      openai,
      bearer,
      "secret-auth-value",
      "supersecretpassword",
      privKeyBody,
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmU",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(packet.output).toContain("[redacted private key]");
    expect(packet.output).toContain("after-key-safe-line");
    expect(packet.diffHunk).toContain("[redacted private key]");
  });

  test("redacts secrets BEFORE byte-capping so truncated output never leaks partial keys", () => {
    const secret = ["sk", "THISSECRETVALUE1234567890ABCDEF"].join("-");
    const output = `${"x".repeat(400)}\nerror with ${secret}`;
    const packet = buildFailurePacket({
      command: "bun test",
      exitCode: 1,
      output,
      outputByteCap: 60,
    });
    expect(packet.outputTruncated).toBe(true);
    expect(packet.outputBytes).toBeLessThanOrEqual(60);
    expect(packet.output).not.toContain("THISSECRETVALUE");
  });

  test("10 MiB log + 10 MiB diff redacts secrets straddling the 8 KiB cap boundary and preserves exact signature & affectedFiles", () => {
    const cap = 8_192;
    const fillerLine = `${"a".repeat(99)}\n`; // 100 bytes per line
    const bigPrefix = fillerLine.repeat(105_000); // ~10.5 MiB

    // Place a secret token and a multi-line PEM private key right across the 8 KiB tail cap boundary.
    const boundaryToken = ["sk", "BOUNDARYSECRETTOKEN9876543210ZYXWVU"].join("-");
    const pemBody = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQBOUNDARYPEMBODY";
    const boundaryPem = [
      ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "),
      pemBody,
      ["-----END", "RSA PRIVATE KEY-----"].join(" "),
    ].join("\n");
    const tailAfterBoundary = [
      ...Array.from(
        { length: 78 },
        (_, i) => `tail-line-${String(i).padStart(2, "0")}: ${"z".repeat(82)}`,
      ),
      "2026-12-14T10:11:12.123Z FAIL tests/huge.test.ts:42:9",
      "AssertionError: expected 1 to equal 2 [18.40ms]",
    ].join("\n");
    const hugeOutput = `${bigPrefix}prefix-leak ${boundaryToken}\n${boundaryPem}\n${tailAfterBoundary}`;

    // Build a 10 MiB multi-file diff with a secret right across the 8 KiB head cap boundary
    // and a second file near the end of the 10 MiB diff.
    const diffSecret = ["ghp", "DIFFBOUNDARYSECRET1234567890ABCDEF"].join("_");
    const diffHeadLines = Array.from(
      { length: 80 },
      (_, i) => `+const headLine${i} = "${"h".repeat(80)}";`,
    ).join("\n");
    const diffTailFiller = `+const pad = "${"p".repeat(84)}";\n`.repeat(105_000); // ~10.5 MiB
    const hugeDiff = [
      "diff --git a/src/first.ts b/src/first.ts",
      "+++ b/src/first.ts",
      diffHeadLines,
      `+const leaked = "${diffSecret}";`,
      diffTailFiller,
      "diff --git a/src/last-in-10mb.ts b/src/last-in-10mb.ts",
      "+++ b/src/last-in-10mb.ts",
      "+export const tail = true;",
    ].join("\n");

    const packet = buildFailurePacket({
      command: "bun test",
      checkName: "huge-suite",
      exitCode: 1,
      output: hugeOutput,
      diff: hugeDiff,
      outputByteCap: cap,
      diffByteCap: cap,
    });

    expect(packet.outputTruncated).toBe(true);
    expect(packet.outputBytes).toBeLessThanOrEqual(cap);
    expect(packet.diffTruncated).toBe(true);
    expect(packet.diffBytes).toBeLessThanOrEqual(cap);

    // Zero secret fragments survive across the 8 KiB cap boundary in either output or diff.
    const serialized = JSON.stringify(packet);
    expect(serialized).not.toContain("BOUNDARYSECRETTOKEN");
    expect(serialized).not.toContain("BOUNDARYPEMBODY");
    expect(serialized).not.toContain("DIFFBOUNDARYSECRET");

    // Affected files include files from both start and end of the 10 MiB diff.
    expect(packet.affectedFiles).toEqual(["src/first.ts", "src/last-in-10mb.ts"]);

    // Exact signature parity against the last 20 lines directly.
    const expectedSig = computeFailureSignature({
      command: "bun test",
      checkName: "huge-suite",
      exitCode: 1,
      output: tailAfterBoundary,
    });
    expect(packet.signature).toBe(expectedSig);
  });

  test("redacts an unclosed PEM private key that began megabytes before the tail cap", () => {
    const pemHeader = ["-----BEGIN", "EC PRIVATE KEY-----"].join(" ");
    const unclosedBody = `${"SUPERSECRETBASE64KEYMATERIAL".repeat(3)}\n`.repeat(30_000); // ~2.5 MiB
    const packet = buildFailurePacket({
      command: "bun test",
      exitCode: 1,
      output: `prelude\n${pemHeader}\n${unclosedBody}`,
      outputByteCap: 8_192,
    });
    expect(packet.output).not.toContain("SUPERSECRETBASE64KEYMATERIAL");
    expect(packet.output).toContain("[redacted private key]");
  });

  test("produces deterministic signatures across varying paths, timestamps, and durations", () => {
    const sig1 = computeFailureSignature({
      command: "bun test",
      checkName: "test",
      exitCode: 1,
      output: [
        "2026-12-14T10:11:12.123Z FAIL /Users/alice/repo/src/foo.ts:12:4",
        "Expected 42, received 99 (req 550e8400-e29b-41d4-a716-446655440000)",
        "Ran 1 test across 1 file. [14.20ms]",
      ].join("\n"),
    });
    const sig2 = computeFailureSignature({
      command: "bun test",
      checkName: "test",
      exitCode: 1,
      output: [
        "2026-12-14T18:59:01.999Z FAIL /home/runner/work/repo/src/foo.ts:88:19",
        "Expected 42, received 99 (req 11111111-2222-3333-4444-555555555555)",
        "Ran 1 test across 1 file. [98.50ms]",
      ].join("\n"),
    });
    const sigDifferentExit = computeFailureSignature({
      command: "bun test",
      checkName: "test",
      exitCode: 137,
      output: "Expected 42, received 99",
    });
    const sigDifferentError = computeFailureSignature({
      command: "bun test",
      checkName: "test",
      exitCode: 1,
      output: "TypeError: Cannot read properties of undefined",
    });

    expect(sig1).toBe(sig2);
    expect(sig1).not.toBe(sigDifferentExit);
    expect(sig1).not.toBe(sigDifferentError);
  });

  test("extractAffectedFilesFromDiff deduplicates and sorts paths", () => {
    const diff = [
      "diff --git a/src/b.ts b/src/b.ts",
      "+++ b/src/b.ts",
      "diff --git a/src/a.ts b/src/a.ts",
      "+++ b/src/a.ts",
    ].join("\n");
    expect(extractAffectedFilesFromDiff(diff)).toEqual(["src/a.ts", "src/b.ts"]);
  });
});

describe("bounded self-correction loop state machine", () => {
  function makePacket(error: string, attempt = 1, maxAttempts = DEFAULT_MAX_ATTEMPTS) {
    return buildFailurePacket({
      command: "bun run typecheck",
      checkName: "typecheck",
      source: "proof-of-work",
      exitCode: 1,
      stderr: error,
      affectedFiles: ["src/index.ts"],
      attempt,
      maxAttempts,
    });
  }

  test("default maxAttempts=2: attempt 1 continues, attempt 2 escalates with repeated premise", () => {
    let state = createVerificationLoop();
    expect(state.status).toBe("idle");
    expect(state.maxAttempts).toBe(2);

    state = transitionVerificationLoop(state, {
      type: "failure",
      packet: makePacket("error TS2322: Type 'string' is not assignable to type 'number'", 1),
    });
    expect(state.status).toBe("continue");
    if (state.status === "continue") {
      expect(state.attempt).toBe(1);
      expect(state.remainingAttempts).toBe(1);
    }

    state = transitionVerificationLoop(state, {
      type: "failure",
      packet: makePacket("error TS2322: Type 'string' is not assignable to type 'number'", 2),
    });
    expect(state.status).toBe("escalate");
    if (state.status === "escalate") {
      expect(state.escalation.reason).toBe("max_attempts_and_repeated_premise");
      expect(state.escalation.attempts).toBe(2);
      expect(state.escalation.maxAttempts).toBe(2);
      expect(state.escalation.repeatedSignatureCount).toBe(2);
      expect(state.escalation.history).toHaveLength(2);
    }
    expect(VerificationLoopStateSchema.safeParse(state).success).toBe(true);
  });

  test("default maxAttempts=2 with distinct errors escalates with max_attempts_reached", () => {
    const state = evaluateFailureHistory([
      makePacket("error TS2322: first error", 1),
      makePacket("error TS2345: second distinct error", 2),
    ]);
    expect(state.status).toBe("escalate");
    if (state.status === "escalate") {
      expect(state.escalation.reason).toBe("max_attempts_reached");
      expect(state.escalation.repeatedSignatureCount).toBe(1);
    }
  });

  test("custom maxAttempts=4: triggers change_approach on 2nd identical failure, escalates on 3rd identical failure", () => {
    let state = createVerificationLoop({ maxAttempts: 4 });
    const sameErr = "AssertionError: expected 200 to equal 500";

    state = transitionVerificationLoop(state, {
      type: "failure",
      packet: makePacket(sameErr, 1, 4),
    });
    expect(state.status).toBe("continue");

    state = transitionVerificationLoop(state, {
      type: "failure",
      packet: makePacket(sameErr, 2, 4),
    });
    expect(state.status).toBe("change_approach");
    if (state.status === "change_approach") {
      expect(state.repeatedSignatureCount).toBe(2);
      expect(state.remainingAttempts).toBe(2);
    }

    state = transitionVerificationLoop(state, {
      type: "failure",
      packet: makePacket(sameErr, 3, 4),
    });
    expect(state.status).toBe("escalate");
    if (state.status === "escalate") {
      expect(state.escalation.reason).toBe("repeated_premise");
      expect(state.attempt).toBe(3);
      expect(state.repeatedSignatureCount).toBe(3);
    }
  });

  test("custom maxAttempts=4: switching approach to a new signature returns to continue until cap", () => {
    let state = createVerificationLoop({ maxAttempts: 4 });
    state = transitionVerificationLoop(state, {
      type: "failure",
      packet: makePacket("err A", 1, 4),
    });
    expect(state.status).toBe("continue");
    state = transitionVerificationLoop(state, {
      type: "failure",
      packet: makePacket("err A", 2, 4),
    });
    expect(state.status).toBe("change_approach");

    // Approach changed — new failure signature gets a fresh continue budget.
    state = transitionVerificationLoop(state, {
      type: "failure",
      packet: makePacket("err B", 3, 4),
    });
    expect(state.status).toBe("continue");
    if (state.status === "continue") {
      expect(state.remainingAttempts).toBe(1);
    }

    state = transitionVerificationLoop(state, { type: "pass" });
    expect(state.status).toBe("resolved");
    if (state.status === "resolved") {
      expect(state.attempts).toBe(3);
    }
  });

  test("maxAttempts=1 escalates on first failure and stays terminal on extra failures", () => {
    let state = createVerificationLoop({ maxAttempts: 1 });
    state = transitionVerificationLoop(state, {
      type: "failure",
      packet: makePacket("boom", 1, 1),
    });
    expect(state.status).toBe("escalate");
    const firstEscalation = state;
    state = transitionVerificationLoop(state, {
      type: "failure",
      packet: makePacket("other", 2, 1),
    });
    expect(state).toBe(firstEscalation);
  });

  test("formatEscalationSummary and formatFailurePacket render clear redacted output", () => {
    const packet = buildFailurePacket({
      command: "bun run test",
      checkName: "test",
      exitCode: 1,
      stderr: "Bearer supersecretjwt failed assertion",
      diff: "diff --git a/src/x.ts b/src/x.ts\n+++ b/src/x.ts\n+const k = 'ghp_1234567890abcdef1234';",
      affectedFiles: ["src/x.ts"],
      attempt: 2,
      maxAttempts: 2,
    });
    const payload = buildEscalationPayload({
      reason: "max_attempts_reached",
      packets: [packet],
      maxAttempts: 2,
      repeatedSignatureCount: 1,
    });
    const packetText = formatFailurePacket(packet);
    const escalationText = formatEscalationSummary(payload);

    expect(packetText).toContain(`Failure packet [${packet.signature}]`);
    expect(escalationText).toContain("## Escalation: Human Gate Required");
    expect(escalationText).toContain("max_attempts_reached");
    expect(escalationText).toContain("src/x.ts");
    expect(escalationText).toContain("```diff");
    expect(escalationText).not.toContain("supersecretjwt");
    expect(escalationText).not.toContain("ghp_1234567890abcdef1234");
  });
});

describe("quoted failure packet commands", () => {
  test("cmd fixture paths preserve drive, UNC and extended prefixes without touching a share", () => {
    for (const path of [
      String.raw`C:\Tools\bun.exe`,
      String.raw`C:\Program Files\Bun\bun.exe`,
      String.raw`\\fixture\tools\Bun CLI\bun.exe`,
      String.raw`\\?\C:\Program Files\Bun\bun.exe`,
      String.raw`\\?\UNC\fixture\tools\Bun CLI\bun.exe`,
    ]) {
      expect(quoteFixturePath(path, "win32")).toBe(`"${path}"`);
    }
  });

  test("a shell command preserves the child's arguments, exit code and original packet label", async () => {
    const dir = await mkdtemp(join(tmpdir(), "engine packet "));
    try {
      const script = join(dir, "read arguments.js");
      await writeFile(
        script,
        "console.log(JSON.stringify(process.argv.slice(2))); process.exit(37);",
      );
      const command = `${quoteFixturePath(process.execPath)} ${quoteFixturePath(script)} "two words" "nested 'single quotes'"`;
      const result = await runCommandWithFailurePacket({ command, cwd: dir, collectGit: false });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.packet.exitCode).toBe(37);
        expect(result.packet.output).toBe(JSON.stringify(["two words", "nested 'single quotes'"]));
        expect(result.packet.command).toBe(command);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("explicit argv takes precedence and preserves literal quotes", async () => {
    const args = ["two words", 'nested "double quotes"'];
    const result = await runCommandWithFailurePacket({
      argv: [process.execPath, "-e", "console.log(JSON.stringify(process.argv.slice(1)))", ...args],
      command: "exit 39",
      collectGit: false,
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.stdout.trim()).toBe(JSON.stringify(args));
  });
});

describe("git context, persistence, and failure-packet CLI", () => {
  test("collectGitFailureContext fails open outside a git repository", async () => {
    const dir = await mkdtemp(join(tmpdir(), "engine-fp-nogit-"));
    try {
      const ctx = await collectGitFailureContext(dir);
      expect(ctx).toEqual({ affectedFiles: [], diffHunk: "" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("collectGitFailureContext collects redacted diff and affected files in a git repo", async () => {
    const dir = await mkdtemp(join(tmpdir(), "engine-fp-git-"));
    try {
      const git = (args: string[]) =>
        Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      git(["init", "-b", "main"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      await writeFile(join(dir, "app.ts"), "export const v = 1;\n");
      git(["add", "app.ts"]);
      git(["commit", "-m", "init"]);

      const fakeKey = ["sk", "1234567890abcdefghij"].join("-");
      await writeFile(join(dir, "app.ts"), `export const v = "${fakeKey}";\n`);
      const ctx = await collectGitFailureContext(dir);
      expect(ctx.affectedFiles).toContain("app.ts");
      expect(ctx.diffHunk).toContain("app.ts");
      expect(ctx.diffHunk).toContain("sk-[redacted]");
      expect(ctx.diffHunk).not.toContain(fakeKey);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runCommandWithFailurePacket packages failed commands and passes on exit 0", async () => {
    const dir = await mkdtemp(join(tmpdir(), "engine-fp-cmd-"));
    try {
      const ok = await runCommandWithFailurePacket({
        argv: [process.execPath, "-e", 'console.log("ok")'],
        cwd: dir,
        collectGit: false,
      });
      expect(ok.ok).toBe(true);

      const fail = await runCommandWithFailurePacket({
        argv: [process.execPath, "-e", 'console.error("fatal: Bearer secret123"); process.exit(2)'],
        checkName: "unit",
        source: "fleet",
        cwd: dir,
        collectGit: false,
      });
      expect(fail.ok).toBe(false);
      if (!fail.ok) {
        expect(fail.packet.exitCode).toBe(2);
        expect(fail.packet.checkName).toBe("unit");
        expect(fail.packet.source).toBe("fleet");
        expect(fail.packet.output).toContain("Bearer [redacted]");
        expect(fail.packet.output).not.toContain("secret123");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("CLI run + state enforces 2-attempt bound (exit 1 -> continue, exit 2 -> escalate) and reset clears it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "engine-fp-cli-"));
    const statePath = join(dir, "loop.json");
    const outPath = join(dir, "last.json");
    try {
      const outputs1: string[] = [];
      const code1 = await runFailurePacketCli(
        [
          "run",
          "--name",
          "ci-test",
          "--source",
          "fleet",
          "--state",
          statePath,
          "--out",
          outPath,
          "--cwd",
          dir,
          "--no-git",
          "--json",
          "--",
          process.execPath,
          "-e",
          'console.error("boom identical"); process.exit(1)',
        ],
        { stdout: (s) => outputs1.push(s) },
      );
      expect(code1).toBe(1);
      const res1 = JSON.parse(outputs1.join("\n")) as {
        decision: string;
        packet: { attempt: number };
      };
      expect(res1.decision).toBe("continue");
      expect(res1.packet.attempt).toBe(1);

      const outputs2: string[] = [];
      const code2 = await runFailurePacketCli(
        [
          "run",
          "--name",
          "ci-test",
          "--source",
          "fleet",
          "--state",
          statePath,
          "--out",
          outPath,
          "--cwd",
          dir,
          "--no-git",
          "--json",
          "--",
          process.execPath,
          "-e",
          'console.error("boom identical"); process.exit(1)',
        ],
        { stdout: (s) => outputs2.push(s) },
      );
      expect(code2).toBe(2);
      const res2 = JSON.parse(outputs2.join("\n")) as {
        decision: string;
        state: { status: string; escalation: { reason: string } };
      };
      expect(res2.decision).toBe("escalate");
      expect(res2.state.status).toBe("escalate");
      expect(res2.state.escalation.reason).toBe("max_attempts_and_repeated_premise");

      const writtenOut = JSON.parse(await readFile(outPath, "utf8")) as { decision: string };
      expect(writtenOut.decision).toBe("escalate");

      const resetCode = await runFailurePacketCli(["reset", "--state", statePath], {
        stdout: () => {},
      });
      expect(resetCode).toBe(0);
      const loaded = await loadLoopState(statePath);
      expect(loaded.status).toBe("idle");
      expect(loaded.packets).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("CLI package subcommand reads log-file/stdin for /land CI babysitting and tracks change_approach -> escalate", async () => {
    const dir = await mkdtemp(join(tmpdir(), "engine-fp-pkg-"));
    const statePath = join(dir, "land-ci.json");
    const logPath = join(dir, "ci.log");
    await writeFile(logPath, "FAIL test/api.test.ts\nToken=supersecret\nAssertion failed\n");
    try {
      const runPkg = async () => {
        const lines: string[] = [];
        const code = await runFailurePacketCli(
          [
            "package",
            "--command",
            "ci-gate",
            "--name",
            "ci-gate",
            "--source",
            "land-ci",
            "--exit-code",
            "1",
            "--log-file",
            logPath,
            "--files",
            "src/api.ts,tests/api.test.ts",
            "--max-attempts",
            "3",
            "--state",
            statePath,
            "--no-git",
            "--json",
          ],
          { stdout: (s) => lines.push(s) },
        );
        return {
          code,
          payload: JSON.parse(lines.join("\n")) as {
            decision: string;
            packet: { output: string; affectedFiles: string[] };
          },
        };
      };

      const a1 = await runPkg();
      expect(a1.code).toBe(1);
      expect(a1.payload.decision).toBe("continue");
      expect(a1.payload.packet.output).not.toContain("supersecret");
      expect(a1.payload.packet.affectedFiles).toEqual(["src/api.ts", "tests/api.test.ts"]);

      const a2 = await runPkg();
      expect(a2.code).toBe(1);
      expect(a2.payload.decision).toBe("change_approach");

      const a3 = await runPkg();
      expect(a3.code).toBe(2);
      expect(a3.payload.decision).toBe("escalate");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("CLI returns exit 3 on invalid arguments and loadLoopState/saveLoopState roundtrip", async () => {
    const errors: string[] = [];
    const code = await runFailurePacketCli(["bogus"], { stderr: (s) => errors.push(s) });
    expect(code).toBe(3);
    expect(errors.join("\n")).toContain("Usage:");
    expect(() => parseFailurePacketCliArgs(["run"])).toThrow();

    const dir = await mkdtemp(join(tmpdir(), "engine-fp-state-"));
    const statePath = join(dir, "nested", "state.json");
    try {
      const state = createVerificationLoop({ maxAttempts: 3 });
      await saveLoopState(statePath, state);
      const loaded = await loadLoopState(statePath);
      expect(loaded).toEqual(state);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
