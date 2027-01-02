import { describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { getContext, getImpact, getStatus, getStructure } from "../src/codemap/index.ts";
import { resetEngineCoreBinCache } from "../src/codemap/program.ts";
import { classifyHookCommand } from "../src/lib/audit-hooks.ts";
import { renderProgressBar, withProgressBar } from "../src/lib/colors.ts";
import {
  ENGINE_CORE_BIN_NAME,
  installedEngineCoreDigestPath,
  installEngineCoreBinary,
  isLocalPrebuiltFresh,
  isVerifiedEngineCoreInstalled,
  parseSha256Sums,
  releaseAssetName,
} from "../src/lib/engine-core-bin.ts";
import { parseHookCommand } from "../src/lib/hook-command.ts";
import { z } from "../src/lib/schema.ts";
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
const BUNFIG = resolve(ROOT, "bunfig.toml");

describe("CLI progress bars", () => {
  test("renderProgressBar clamps bounds and renders percentage", () => {
    const zero = Bun.stripANSI(renderProgressBar(0, 10, 10));
    const half = Bun.stripANSI(renderProgressBar(5, 10, 10));
    const full = Bun.stripANSI(renderProgressBar(20, 10, 10));
    expect(zero).toContain("0%");
    expect(half).toContain("50%");
    expect(full).toContain("100%");
  });

  test("withProgressBar executes work and passes an update controller", async () => {
    const seen: number[] = [];
    const value = await withProgressBar("Test step", 3, async (bar) => {
      for (let i = 1; i <= 3; i++) {
        bar.update(i, 3, `${i}/3`);
        seen.push(i);
      }
      return "ok";
    });
    expect(value).toBe("ok");
    expect(seen).toEqual([1, 2, 3]);
  });
});

describe("engine-core binary distribution", () => {
  test("maps supported OS/arch pairs to release asset names", () => {
    expect(releaseAssetName("darwin", "arm64")).toBe("engine-core-darwin-arm64");
    expect(releaseAssetName("darwin", "x64")).toBe("engine-core-darwin-x64");
    expect(releaseAssetName("linux", "x64")).toBe("engine-core-linux-x64");
    expect(releaseAssetName("linux", "arm64")).toBe("engine-core-linux-arm64");
    expect(releaseAssetName("win32", "x64")).toBe("engine-core-win32-x64.exe");
    expect(releaseAssetName("freebsd", "x64")).toBeNull();
  });

  test("parseSha256Sums parses standard checksum manifests", () => {
    const hash = "a".repeat(64);
    const parsed = parseSha256Sums(`# comment\n${hash}  engine-core-darwin-arm64\n`);
    expect(parsed.get("engine-core-darwin-arm64")).toBe(hash);
  });

  test("downloads and verifies SHA-256 checksum, rejecting tampered bytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-core-dl-"));
    const src = join(dir, "empty-src");
    const claude = join(dir, "claude");
    const prevSkip = process.env.CC_SKIP_DEPS;
    const prevForce = process.env.CC_INSTALL_NATIVE_BIN;
    const prevNoBuild = process.env.CC_SKIP_NATIVE_BUILD;
    try {
      process.env.CC_SKIP_DEPS = "0";
      process.env.CC_INSTALL_NATIVE_BIN = "1";
      process.env.CC_SKIP_NATIVE_BUILD = "1";
      const asset = releaseAssetName();
      if (!asset) return;
      const payload = new TextEncoder().encode("#!/bin/sh\necho ok\n");
      const hasher = new Bun.CryptoHasher("sha256");
      hasher.update(payload);
      const digest = hasher.digest("hex");

      const mockFetch = (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith("SHA256SUMS.txt")) return new Response(`${digest}  ${asset}\n`);
        if (u.endsWith(asset)) return new Response(payload);
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const ok = await installEngineCoreBinary(src, "17.10.0", claude, mockFetch);
      expect(ok.installed).toBe(true);
      expect(ok.source).toBe("release-download");
      expect(ok.path && existsSync(ok.path)).toBe(true);

      // Tampered payload fails SHA-256 verification and is never installed.
      const badFetch = (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith("SHA256SUMS.txt")) return new Response(`${"0".repeat(64)}  ${asset}\n`);
        if (u.endsWith(asset)) return new Response(payload);
        return new Response("not found", { status: 404 });
      }) as typeof fetch;
      const claude2 = join(dir, "claude-bad");
      const bad = await installEngineCoreBinary(src, "17.10.0", claude2, badFetch);
      expect(bad.installed).toBe(false);
      expect(bad.reason).toContain("SHA-256 mismatch");
    } finally {
      if (prevSkip === undefined) delete process.env.CC_SKIP_DEPS;
      else process.env.CC_SKIP_DEPS = prevSkip;
      if (prevForce === undefined) delete process.env.CC_INSTALL_NATIVE_BIN;
      else process.env.CC_INSTALL_NATIVE_BIN = prevForce;
      if (prevNoBuild === undefined) delete process.env.CC_SKIP_NATIVE_BUILD;
      else process.env.CC_SKIP_NATIVE_BUILD = prevNoBuild;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("skips rewriting when already-verified local prebuilt or release binary matches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-core-skip-"));
    const src = join(dir, "src");
    const claude = join(dir, "claude");
    const prevSkip = process.env.CC_SKIP_DEPS;
    const prevForce = process.env.CC_INSTALL_NATIVE_BIN;
    const prevNoBuild = process.env.CC_SKIP_NATIVE_BUILD;
    try {
      process.env.CC_SKIP_DEPS = "0";
      process.env.CC_INSTALL_NATIVE_BIN = "1";
      process.env.CC_SKIP_NATIVE_BUILD = "1";

      // 1. Local prebuilt unchanged skips rewrite.
      const prebuiltDir = join(src, "target", "release");
      await mkdir(prebuiltDir, { recursive: true });
      const prebuiltPath = join(prebuiltDir, ENGINE_CORE_BIN_NAME);
      await writeFile(prebuiltPath, "#!/bin/sh\necho v1\n");

      const first = await installEngineCoreBinary(src, "17.17.0", claude);
      expect(first.installed).toBe(true);
      expect(first.source).toBe("local-prebuilt");
      expect(isVerifiedEngineCoreInstalled(claude)).toBe(true);
      const binStat1 = statSync(first.path as string);
      const digestStat1 = statSync(installedEngineCoreDigestPath(claude));

      const second = await installEngineCoreBinary(src, "17.17.0", claude);
      expect(second.installed).toBe(true);
      expect(second.source).toBe("local-prebuilt");
      expect(statSync(second.path as string).ino).toBe(binStat1.ino);
      expect(statSync(installedEngineCoreDigestPath(claude)).ino).toBe(digestStat1.ino);

      // 2. Updated prebuilt triggers reinstall.
      await writeFile(prebuiltPath, "#!/bin/sh\necho v2\n");
      const third = await installEngineCoreBinary(src, "17.17.0", claude);
      expect(third.installed).toBe(true);
      expect(await readFile(third.path as string, "utf8")).toContain("echo v2");
      expect(isVerifiedEngineCoreInstalled(claude)).toBe(true);

      // 3. Corrupted digest sidecar triggers repair.
      await writeFile(installedEngineCoreDigestPath(claude), `${"0".repeat(64)}\n`);
      expect(isVerifiedEngineCoreInstalled(claude)).toBe(false);
      const repaired = await installEngineCoreBinary(src, "17.17.0", claude);
      expect(repaired.installed).toBe(true);
      expect(isVerifiedEngineCoreInstalled(claude)).toBe(true);

      // 4. Release download skips fetching asset bytes when SHA256SUMS.txt matches installed digest.
      const asset = releaseAssetName();
      if (asset) {
        const emptySrc = join(dir, "empty-src");
        const claudeRel = join(dir, "claude-rel");
        const payload = new TextEncoder().encode("#!/bin/sh\necho release-v1\n");
        const digest = new Bun.CryptoHasher("sha256").update(payload).digest("hex");
        let sumsCalls = 0;
        let assetCalls = 0;
        const mockFetch = (async (url: string | URL | Request) => {
          const u = String(url);
          if (u.endsWith("SHA256SUMS.txt")) {
            sumsCalls++;
            return new Response(`${digest}  ${asset}\n`);
          }
          if (u.endsWith(asset)) {
            assetCalls++;
            return new Response(payload);
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch;

        const dl1 = await installEngineCoreBinary(emptySrc, "17.17.0", claudeRel, mockFetch);
        expect(dl1.installed).toBe(true);
        expect(dl1.source).toBe("release-download");
        expect(sumsCalls).toBe(1);
        expect(assetCalls).toBe(1);

        const dl2 = await installEngineCoreBinary(emptySrc, "17.17.0", claudeRel, mockFetch);
        expect(dl2.installed).toBe(true);
        expect(dl2.source).toBe("release-download");
        expect(sumsCalls).toBe(2);
        expect(assetCalls).toBe(1);
      }
    } finally {
      if (prevSkip === undefined) delete process.env.CC_SKIP_DEPS;
      else process.env.CC_SKIP_DEPS = prevSkip;
      if (prevForce === undefined) delete process.env.CC_INSTALL_NATIVE_BIN;
      else process.env.CC_INSTALL_NATIVE_BIN = prevForce;
      if (prevNoBuild === undefined) delete process.env.CC_SKIP_NATIVE_BUILD;
      else process.env.CC_SKIP_NATIVE_BUILD = prevNoBuild;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "prefers verified release download before cargo build and falls back to cargo when download fails",
    async () => {
      const asset = releaseAssetName();
      if (!asset) return;
      const dir = await mkdtemp(join(tmpdir(), "cc-core-order-"));
      const src = join(dir, "src");
      const fakeBin = join(dir, "bin");
      const cargoLog = join(dir, "cargo.log");
      const prevSkip = process.env.CC_SKIP_DEPS;
      const prevForce = process.env.CC_INSTALL_NATIVE_BIN;
      const prevNoBuild = process.env.CC_SKIP_NATIVE_BUILD;
      const prevPath = process.env.PATH;
      try {
        await Promise.all([
          mkdir(join(src, "crates", "engine-core"), { recursive: true }),
          mkdir(fakeBin, { recursive: true }),
        ]);
        await writeFile(join(src, "crates", "engine-core", "Cargo.toml"), '[package]\nname="x"\n');
        const stubCargo = join(fakeBin, "cargo");
        await writeFile(
          stubCargo,
          `#!/bin/sh
printf '%s\\n' "$*" >> "${cargoLog}"
mkdir -p target/release
printf '#!/bin/sh\\necho cargo-built\\n' > target/release/${ENGINE_CORE_BIN_NAME}
chmod +x target/release/${ENGINE_CORE_BIN_NAME}
exit 0
`,
        );
        await chmod(stubCargo, 0o755);

        process.env.PATH = `${fakeBin}${delimiter}${prevPath ?? ""}`;
        process.env.CC_SKIP_DEPS = "0";
        process.env.CC_INSTALL_NATIVE_BIN = "1";
        process.env.CC_SKIP_NATIVE_BUILD = "0";

        // 1. Release download succeeds -> cargo is NEVER invoked.
        const releaseBytes = new TextEncoder().encode("#!/bin/sh\necho from-release\n");
        const releaseDigest = new Bun.CryptoHasher("sha256").update(releaseBytes).digest("hex");
        const okFetch = (async (url: string | URL | Request) => {
          const u = String(url);
          if (u.endsWith("SHA256SUMS.txt")) return new Response(`${releaseDigest}  ${asset}\n`);
          if (u.endsWith(asset)) return new Response(releaseBytes);
          return new Response("not found", { status: 404 });
        }) as typeof fetch;

        const claude1 = join(dir, "claude-1");
        const res1 = await installEngineCoreBinary(src, "17.17.0", claude1, okFetch);
        expect(res1.installed).toBe(true);
        expect(res1.source).toBe("release-download");
        expect(existsSync(cargoLog)).toBe(false);
        expect(isVerifiedEngineCoreInstalled(claude1)).toBe(true);

        // 2. Release download unavailable (404) + CC_SKIP_NATIVE_BUILD=1 -> cargo is skipped.
        const missFetch = (async (_url: string | URL | Request) =>
          new Response("not found", { status: 404 })) as typeof fetch;
        process.env.CC_SKIP_NATIVE_BUILD = "1";
        const claude2 = join(dir, "claude-2");
        const res2 = await installEngineCoreBinary(src, "17.17.0", claude2, missFetch);
        expect(res2.installed).toBe(false);
        expect(res2.source).toBe("unavailable");
        expect(existsSync(cargoLog)).toBe(false);

        // 3. Release download unavailable (404) + Cargo allowed -> falls back to cargo build --release --locked.
        process.env.CC_SKIP_NATIVE_BUILD = "0";
        const claude3 = join(dir, "claude-3");
        const res3 = await installEngineCoreBinary(src, "17.17.0", claude3, missFetch);
        expect(res3.installed).toBe(true);
        expect(res3.source).toBe("cargo-build");
        expect(await readFile(cargoLog, "utf8")).toContain("build --release --locked");
        expect(isVerifiedEngineCoreInstalled(claude3)).toBe(true);
      } finally {
        if (prevSkip === undefined) delete process.env.CC_SKIP_DEPS;
        else process.env.CC_SKIP_DEPS = prevSkip;
        if (prevForce === undefined) delete process.env.CC_INSTALL_NATIVE_BIN;
        else process.env.CC_INSTALL_NATIVE_BIN = prevForce;
        if (prevNoBuild === undefined) delete process.env.CC_SKIP_NATIVE_BUILD;
        else process.env.CC_SKIP_NATIVE_BUILD = prevNoBuild;
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  test("ignores a stale local prebuilt older than crates/engine-core sources", async () => {
    const asset = releaseAssetName();
    if (!asset) return;
    const dir = await mkdtemp(join(tmpdir(), "cc-core-stale-"));
    const src = join(dir, "src");
    const claude = join(dir, "claude");
    const prevSkip = process.env.CC_SKIP_DEPS;
    const prevForce = process.env.CC_INSTALL_NATIVE_BIN;
    const prevNoBuild = process.env.CC_SKIP_NATIVE_BUILD;
    try {
      await Promise.all([
        mkdir(join(src, "target", "release"), { recursive: true }),
        mkdir(join(src, "crates", "engine-core", "src"), { recursive: true }),
      ]);
      const prebuiltPath = join(src, "target", "release", ENGINE_CORE_BIN_NAME);
      const rsPath = join(src, "crates", "engine-core", "src", "main.rs");
      await writeFile(prebuiltPath, "#!/bin/sh\necho stale-old\n");
      await writeFile(rsPath, "fn main() {}\n");
      const oldTime = new Date(Date.now() - 60_000);
      await utimes(prebuiltPath, oldTime, oldTime);

      expect(isLocalPrebuiltFresh(src, prebuiltPath)).toBe(false);

      const freshBytes = new TextEncoder().encode("#!/bin/sh\necho fresh-release\n");
      const digest = new Bun.CryptoHasher("sha256").update(freshBytes).digest("hex");
      const mockFetch = (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.endsWith("SHA256SUMS.txt")) return new Response(`${digest}  ${asset}\n`);
        if (u.endsWith(asset)) return new Response(freshBytes);
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      process.env.CC_SKIP_DEPS = "0";
      process.env.CC_INSTALL_NATIVE_BIN = "1";
      process.env.CC_SKIP_NATIVE_BUILD = "1";

      const res = await installEngineCoreBinary(src, "18.0.1", claude, mockFetch);
      expect(res.installed).toBe(true);
      expect(res.source).toBe("release-download");
      expect(await readFile(res.path as string, "utf8")).toContain("fresh-release");
    } finally {
      if (prevSkip === undefined) delete process.env.CC_SKIP_DEPS;
      else process.env.CC_SKIP_DEPS = prevSkip;
      if (prevForce === undefined) delete process.env.CC_INSTALL_NATIVE_BIN;
      else process.env.CC_INSTALL_NATIVE_BIN = prevForce;
      if (prevNoBuild === undefined) delete process.env.CC_SKIP_NATIVE_BUILD;
      else process.env.CC_SKIP_NATIVE_BUILD = prevNoBuild;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("zero-dep codemap fallback when engine-core is absent", () => {
  test("resolves renamed imports and generic class methods without native binary", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-codemap-fb-"));
    const prevBin = process.env.CC_ENGINE_CORE_BIN;
    try {
      process.env.CC_ENGINE_CORE_BIN = "";
      resetEngineCoreBinCache();
      await writeFile(join(dir, "a.ts"), "export function alpha() { return 1; }\n");
      await writeFile(
        join(dir, "b.ts"),
        'import { alpha as renamed } from "./a";\nexport function run() { return renamed(); }\n',
      );
      await writeFile(
        join(dir, "box.ts"),
        'export class Box<T> { use(v: T) { return v; } }\nconst b = new Box<string>();\nexport function callBox() { return b.use("hi"); }\n',
      );

      expect((await getStatus(dir)).available).toBe(true);
      expect((await getStructure(dir))?.symbols.some((s) => s.name === "alpha")).toBe(true);
      const impact = await getImpact(dir, "alpha");
      expect(impact?.references.some((r) => r.file === "b.ts" && r.line === 2)).toBe(true);
      const ctx = await getContext(dir, "Box.use");
      expect(ctx?.callers.some((c) => c.file === "box.ts" && c.line === 3)).toBe(true);
    } finally {
      if (prevBin === undefined) delete process.env.CC_ENGINE_CORE_BIN;
      else process.env.CC_ENGINE_CORE_BIN = prevBin;
      resetEngineCoreBinCache();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("hot hook native cutover & security invariants", () => {
  const nativeCmd =
    '"$HOME/.claude/bin/engine-core" dispatch --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/dispatch.ts" PreToolUse';

  test("parseHookCommand and classifyHookCommand trust exact native dispatch and reject tampering", () => {
    const parsed = parseHookCommand(nativeCmd);
    expect(parsed.managed).toBe(true);
    expect(parsed.relPath).toBe("hooks/dispatch.ts");
    expect(parsed.usesConfig).toBe(true);

    // Reject newline / shell injection
    expect(parseHookCommand(`${nativeCmd}\necho pwned`).managed).toBe(false);
    expect(parseHookCommand(`${nativeCmd}; echo pwned`).managed).toBe(false);

    const files = new Map([
      ["hooks/dispatch.ts", true],
      ["bunfig.toml", true],
    ]);
    const integrity = { files, fileExists: (rel: string) => files.has(rel) };
    expect(classifyHookCommand(nativeCmd, integrity).severity).toBe("trusted");

    files.set("hooks/dispatch.ts", false);
    expect(classifyHookCommand(nativeCmd, integrity).severity).toBe("suspicious");
  });

  test("mergeSettings upgrades PreToolUse Bash/Edit hooks to engine-core when binary is installed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cc-native-merge-"));
    const prevHome = process.env.CC_SETTINGS_HOME;
    try {
      process.env.CC_SETTINGS_HOME = dir;
      await writeFile(join(dir, "existing.json"), "{}\n");
      const binDir = join(dir, "bin");
      const binPath = join(
        binDir,
        process.platform === "win32" ? "engine-core.exe" : "engine-core",
      );
      const stubBytes = new TextEncoder().encode("#!/bin/sh\nexit 0\n");
      await Bun.write(binPath, stubBytes);
      if (process.platform !== "win32") await Bun.spawn(["chmod", "+x", binPath]).exited;
      const outPath = join(dir, "out.json");
      const team = {
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  command:
                    'bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/dispatch.ts" PreToolUse',
                },
              ],
            },
            {
              matcher: "Edit|Write",
              hooks: [
                {
                  type: "command",
                  command:
                    'bun --no-env-file --config="$HOME/.claude/src/bunfig.toml" "$HOME/.claude/src/hooks/dispatch.ts" PreToolUse',
                },
              ],
            },
          ],
        },
      };
      // Without a matching .sha256 sidecar, mergeSettings refuses to activate native dispatch.
      await mergeSettings(join(dir, "existing.json"), team, outPath);
      const unverified = JSON.parse(await readFile(outPath, "utf8")) as typeof team;
      expect(unverified.hooks.PreToolUse[0]?.hooks[0]?.command).toContain("bun --no-env-file");

      // With a matching .sha256 sidecar and executable permissions, mergeSettings upgrades hot hooks.
      const digest = new Bun.CryptoHasher("sha256").update(stubBytes).digest("hex");
      await Bun.write(`${binPath}.sha256`, `${digest}\n`);
      await mergeSettings(join(dir, "existing.json"), team, outPath);
      const written = JSON.parse(await readFile(outPath, "utf8")) as typeof team;
      expect(written.hooks.PreToolUse[0]?.hooks[0]?.command).toBe(nativeCmd);
      expect(written.hooks.PreToolUse[1]?.hooks[0]?.command).toBe(nativeCmd);
    } finally {
      if (prevHome === undefined) delete process.env.CC_SETTINGS_HOME;
      else process.env.CC_SETTINGS_HOME = prevHome;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!existsSync(ENGINE_CORE_BIN))(
    "engine-core dispatch fast-paths safe/blocked Bash and delegates advisory hooks to Bun",
    async () => {
      const home = await mkdtemp(join(tmpdir(), "cc-native-dispatch-"));
      try {
        const env = { HOME: home, USERPROFILE: home, CC_SETTINGS_HOME: join(home, ".claude") };
        const baseArgs = [
          ENGINE_CORE_BIN,
          "dispatch",
          `--config=${BUNFIG}`,
          DISPATCH_TS,
          "PreToolUse",
        ];

        // 1. Safe Bash fast-path (handled natively in Rust)
        const safe = await spawnCapture(baseArgs, {
          stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git status -sb" } }),
          env,
        });
        expect(safe.exit).toBe(0);
        expect(safe.stdout).toBe("");

        // 2. Destructive Bash fast-path block (handled natively in Rust)
        const blocked = await spawnCapture(baseArgs, {
          stdin: JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf /etc/x" } }),
          env,
        });
        expect(blocked.exit).toBe(2);
        expect(JSON.parse(blocked.stdout).decision).toBe("block");

        // 3. Test-protect ask (delegated seamlessly to Bun dispatch.ts)
        const ask = await spawnCapture(baseArgs, {
          stdin: JSON.stringify({
            tool_name: "Bash",
            tool_input: { command: "rm tests/x.test.ts" },
          }),
          env,
        });
        expect(ask.exit).toBe(0);
        const askOut = JSON.parse(ask.stdout).hookSpecificOutput;
        expect(askOut.permissionDecision).toBe("ask");
        expect(askOut.permissionDecisionReason).toContain("[Test Guard]");

        // 4. Missing Edit target (delegated seamlessly to Bun pre-edit-validate)
        const missing = await spawnCapture(baseArgs, {
          stdin: JSON.stringify({
            tool_name: "Edit",
            tool_input: { file_path: join(home, "does-not-exist.ts"), old_string: "a" },
          }),
          env,
        });
        expect(missing.exit).toBe(2);
        expect(JSON.parse(missing.stdout).reason).toContain("[Harness] File does not exist");

        // 5. Malformed JSON in standalone native mode fails closed
        const malformed = await spawnCapture([ENGINE_CORE_BIN, "dispatch", "PreToolUse"], {
          stdin: "{not valid json",
          env,
        });
        expect(malformed.exit).toBe(2);
        expect(JSON.parse(malformed.stdout).decision).toBe("block");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );
});

describe("schema security hardening", () => {
  test("passthrough objects and records define __proto__ as own data without mutating prototype", () => {
    const raw = JSON.parse('{"known":"ok","__proto__":{"polluted":true}}') as unknown;
    const obj = z.looseObject({ known: z.string() }).parse(raw) as Record<string, unknown>;
    expect(Object.getPrototypeOf(obj)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.hasOwn(obj, "__proto__")).toBe(true);

    const rec = z.record(z.string(), z.unknown()).parse(raw);
    expect(Object.getPrototypeOf(rec)).toBe(Object.prototype);
    expect(Object.hasOwn(rec, "__proto__")).toBe(true);
  });

  test("iso.datetime rejects impossible calendar dates and out-of-range times", () => {
    const dt = z.iso.datetime({ offset: true });
    expect(dt.safeParse("2026-12-23T01:02:03Z").success).toBe(true);
    expect(dt.safeParse("2026-12-23T01:02:03-03:00").success).toBe(true);
    expect(dt.safeParse("2026-02-30T12:00:00Z").success).toBe(false);
    expect(dt.safeParse("2026-12-23T25:00:00Z").success).toBe(false);
    expect(dt.safeParse("2026-12-23T12:00:00+25:00").success).toBe(false);
  });
});
