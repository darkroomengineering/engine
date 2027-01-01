import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitBlobSha256Batch } from "../src/lib/claude-install-ownership.ts";
import { sha256 } from "../src/lib/platform.ts";
import { GIT_ISOLATION_ENV } from "./support/git.ts";

function gitSync(cwd: string, args: string[]): Buffer {
  const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
    env: { ...process.env, ...GIT_ISOLATION_ENV },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${Buffer.from(result.stderr).toString("utf8")}`);
  }
  return Buffer.from(result.stdout);
}

async function runOwnershipSnippet(
  home: string,
  script: string,
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
}> {
  const proc = Bun.spawn([process.execPath, "-e", script], {
    cwd: join(import.meta.dir, ".."),
    env: {
      ...process.env,
      ...GIT_ISOLATION_ENV,
      HOME: home,
      USERPROFILE: home,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("gitBlobSha256Batch", () => {
  test("matches git show byte-for-byte across 220+ files including binary, empty, and duplicate blobs", async () => {
    const repo = await mkdtemp(join(tmpdir(), "cc-cat-file-batch-"));
    try {
      gitSync(repo, ["init", "-b", "main"]);
      gitSync(repo, ["config", "user.name", "Engine Tests"]);
      gitSync(repo, ["config", "user.email", "tests@invalid.example"]);

      // Binary payloads containing NULs, invalid UTF-8 sequences, CR/LF runs, and trailing newlines.
      const binaryFiles: Record<string, Uint8Array> = {
        "bin/empty.bin": new Uint8Array([]),
        "bin/nuls.bin": new Uint8Array([0x00, 0x0a, 0x0d, 0x00, 0xff, 0xfe, 0x80, 0x0a]),
        "bin/random-like.bin": Uint8Array.from({ length: 4096 }, (_, i) => (i * 31 + 17) & 0xff),
        "bin/dup-a.bin": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
        "bin/dup-b.bin": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
      };
      for (const [rel, bytes] of Object.entries(binaryFiles)) {
        const full = join(repo, rel);
        await mkdir(dirname(full), { recursive: true });
        await writeFile(full, bytes);
      }

      // 220 text files (including duplicates sharing OIDs) to exercise multi-buffer batch parsing.
      for (let i = 0; i < 220; i++) {
        const rel = `files/dir-${i % 10}/file-${i}.txt`;
        const full = join(repo, rel);
        await mkdir(dirname(full), { recursive: true });
        const content = i % 15 === 0 ? "shared-duplicate-payload\n" : `file-${i}\nline-${i * 7}\n`;
        await writeFile(full, content);
      }

      gitSync(repo, ["add", "."]);
      gitSync(repo, ["commit", "-m", "fixture"]);

      const listing = gitSync(repo, ["ls-tree", "-r", "HEAD"])
        .toString("utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
      expect(listing.length).toBeGreaterThanOrEqual(225);

      const entries = listing.map((line) => {
        const match = /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/.exec(line);
        if (!match) throw new Error(`Unexpected ls-tree line: ${line}`);
        return { oid: match[2] as string, path: match[3] as string };
      });

      const batchHashes = await gitBlobSha256Batch(
        repo,
        entries.map((entry) => entry.oid),
      );

      // Verify exact SHA-256 parity with on-disk bytes across all 225 files, plus `git show` on all binary files + samples.
      for (const entry of entries) {
        const actual = batchHashes.get(entry.oid);
        expect(actual).toBeDefined();
        const diskHash = sha256(await Bun.file(join(repo, entry.path)).bytes());
        expect(actual, entry.path).toBe(diskHash);
        if (
          entry.path.startsWith("bin/") ||
          entry.path === "files/dir-0/file-0.txt" ||
          entry.path === "files/dir-7/file-217.txt"
        ) {
          const expected = sha256(gitSync(repo, ["show", `HEAD:${entry.path}`]));
          expect(actual, entry.path).toBe(expected);
        }
      }
      // Binary files with identical bytes share one OID and hash identically.
      const dupA = entries.find((entry) => entry.path === "bin/dup-a.bin");
      const dupB = entries.find((entry) => entry.path === "bin/dup-b.bin");
      expect(dupA?.oid).toBe(dupB?.oid);
      const dupBytes = binaryFiles["bin/dup-a.bin"];
      expect(dupBytes).toBeDefined();
      expect(batchHashes.get(dupA?.oid as string)).toBe(sha256(dupBytes as Uint8Array));
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("rejects missing blob OIDs cleanly", async () => {
    const repo = await mkdtemp(join(tmpdir(), "cc-cat-file-missing-"));
    try {
      gitSync(repo, ["init", "-b", "main"]);
      gitSync(repo, ["config", "user.name", "Engine Tests"]);
      gitSync(repo, ["config", "user.email", "tests@invalid.example"]);
      await writeFile(join(repo, "a.txt"), "hello\n");
      gitSync(repo, ["add", "."]);
      gitSync(repo, ["commit", "-m", "init"]);

      await expect(gitBlobSha256Batch(repo, ["0".repeat(40)])).rejects.toThrow(
        /Cannot inspect historical Claude ownership/i,
      );
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

describe("historicalClaudeOwnership & validateClaudeInstallBoundaries", () => {
  test("prepareClaudeInstallOwnership verifies 200+ historical files including binary blobs and fails on deletion", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-hist-unit-"));
    const repo = join(home, "source");
    const claudeDir = join(home, ".claude");
    try {
      await mkdir(repo, { recursive: true });
      gitSync(repo, ["init", "-b", "main"]);
      gitSync(repo, ["config", "user.name", "Engine Tests"]);
      gitSync(repo, ["config", "user.email", "tests@invalid.example"]);

      const version = "0.0.0-batch-unit";
      await writeFile(
        join(repo, "package.json"),
        `${JSON.stringify({ name: "engine", version })}\n`,
      );
      await writeFile(join(repo, "tsconfig.json"), "{}\n");
      await writeFile(join(repo, "bun.lock"), "{}\n");
      await writeFile(join(repo, "CLAUDE-FULL.md"), "# CLAUDE\n");
      await mkdir(join(repo, "standards"), { recursive: true });
      await writeFile(join(repo, "standards", "AGENTS.md"), "# AGENTS\n");

      // 205 historical files under skills/ and rules/ including binary data.
      for (let i = 0; i < 200; i++) {
        const rel = `skills/skill-${i % 20}/file-${i}.md`;
        await mkdir(dirname(join(repo, rel)), { recursive: true });
        await writeFile(join(repo, rel), `historical skill content ${i}\n`);
      }
      await mkdir(join(repo, "rules"), { recursive: true });
      await writeFile(
        join(repo, "rules", "binary.bin"),
        new Uint8Array([0x00, 0xff, 0x0a, 0x0d, 0x42, 0x00, 0xfe]),
      );

      gitSync(repo, ["add", "."]);
      gitSync(repo, ["commit", "-m", "historical"]);

      // Copy every historical file to ~/.claude at its installed destination directly from repo.
      const listing = gitSync(repo, ["ls-tree", "-r", "HEAD"])
        .toString("utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
      await Promise.all(
        listing.map(async (line) => {
          const match = /^(100644|100755) blob [a-f0-9]+\t(.+)$/.exec(line);
          if (!match) return;
          const srcPath = match[2] as string;
          const dest =
            srcPath === "CLAUDE-FULL.md"
              ? "CLAUDE.md"
              : srcPath === "standards/AGENTS.md"
                ? "AGENTS.md"
                : ["package.json", "tsconfig.json", "bun.lock"].includes(srcPath)
                  ? `src/${srcPath}`
                  : srcPath;
          const fullDest = join(claudeDir, dest);
          await mkdir(dirname(fullDest), { recursive: true });
          await writeFile(fullDest, await Bun.file(join(repo, srcPath)).bytes());
        }),
      );

      const verifyScript = `
        import { prepareClaudeInstallOwnership } from "./src/lib/claude-install-ownership.ts";
        const prepared = await prepareClaudeInstallOwnership(
          ${JSON.stringify(repo)},
          "full",
          {
            version: ${JSON.stringify(version)},
            profile: "full",
            repo_path: ${JSON.stringify(repo)},
            ownership: { kind: "legacy" },
          },
          { validateTargetCollisions: false },
          true,
        );
        console.log(JSON.stringify({ count: Object.keys(prepared.files).length, binHash: prepared.files["rules/binary.bin"] }));
      `;

      const okRun = await runOwnershipSnippet(home, verifyScript);
      expect(okRun.exitCode, okRun.stderr).toBe(0);
      const parsed = JSON.parse(okRun.stdout.trim()) as { count: number; binHash: string };
      expect(parsed.count).toBe(206);
      expect(parsed.binHash).toBe(
        sha256(new Uint8Array([0x00, 0xff, 0x0a, 0x0d, 0x42, 0x00, 0xfe])),
      );

      // Deleting one historical file must fail closed.
      await rm(join(claudeDir, "skills", "skill-5", "file-45.md"));
      const failRun = await runOwnershipSnippet(home, verifyScript);
      expect(failRun.exitCode).not.toBe(0);
      expect(failRun.stderr).toMatch(/Historical Claude managed file is missing/i);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 30_000);

  test("validateClaudeInstallBoundaries caches ancestors without missing directory or leaf symlink escapes", async () => {
    const home = await mkdtemp(join(tmpdir(), "cc-boundary-cache-"));
    const claudeDir = join(home, ".claude");
    const outsideDir = join(home, "outside");
    try {
      await Promise.all([
        mkdir(claudeDir, { recursive: true }),
        mkdir(outsideDir, { recursive: true }),
      ]);
      await writeFile(join(outsideDir, "target.md"), "outside\n");

      const checkScript = `
        import { validateClaudeInstallBoundaries } from "./src/lib/claude-install-ownership.ts";
        await validateClaudeInstallBoundaries();
        console.log("ok");
      `;

      // Clean tree passes.
      const clean = await runOwnershipSnippet(home, checkScript);
      expect(clean.exitCode, clean.stderr).toBe(0);
      expect(clean.stdout.trim()).toBe("ok");

      // Directory symlink escape under ~/.claude/skills must still be rejected.
      await symlink(outsideDir, join(claudeDir, "skills"));
      const dirEscape = await runOwnershipSnippet(home, checkScript);
      expect(dirEscape.exitCode).not.toBe(0);
      expect(dirEscape.stderr).toMatch(/Unsafe Claude install boundary symlink/i);
      await rm(join(claudeDir, "skills"));

      // Leaf file symlink escape at ~/.claude/CLAUDE.md must still be rejected.
      await symlink(join(outsideDir, "target.md"), join(claudeDir, "CLAUDE.md"));
      const fileEscape = await runOwnershipSnippet(home, checkScript);
      expect(fileEscape.exitCode).not.toBe(0);
      expect(fileEscape.stderr).toMatch(/Unsafe Claude install boundary symlink/i);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
