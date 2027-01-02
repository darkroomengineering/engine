// Native `engine-core` (Rust + SIMD) binary resolution, checksum-verified
// GitHub Release download, local Cargo build, and installation into
// `~/.claude/bin/engine-core(.exe)`. Fail-open: when neither a local build nor
// a verified release binary is available, callers fall back to zero-dep JS/TS.

import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { progressOk, progressWarn, withProgress, withProgressBar } from "./colors.ts";

export const ENGINE_CORE_BIN_NAME =
  process.platform === "win32" ? "engine-core.exe" : "engine-core";
const REPO = "darkroomengineering/engine";
const DOWNLOAD_TIMEOUT_MS = 30_000;

export function releaseAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const key = `${platform}-${arch}`;
  switch (key) {
    case "darwin-arm64":
      return "engine-core-darwin-arm64";
    case "darwin-x64":
      return "engine-core-darwin-x64";
    case "linux-x64":
      return "engine-core-linux-x64";
    case "linux-arm64":
      return "engine-core-linux-arm64";
    case "win32-x64":
      return "engine-core-win32-x64.exe";
    default:
      return null;
  }
}

export function installedEngineCorePath(
  claudeDir: string = process.env.CC_SETTINGS_HOME ?? join(homedir(), ".claude"),
): string {
  return join(claudeDir, "bin", ENGINE_CORE_BIN_NAME);
}

export function installedEngineCoreDigestPath(
  claudeDir: string = process.env.CC_SETTINGS_HOME ?? join(homedir(), ".claude"),
): string {
  return `${installedEngineCorePath(claudeDir)}.sha256`;
}

/**
 * Return the verified lowercase SHA-256 digest of `<claudeDir>/bin/engine-core(.exe)`
 * when it is a regular (non-symlink) executable file matching its `.sha256` sidecar,
 * or null otherwise.
 */
function readVerifiedInstalledDigest(
  claudeDir: string = process.env.CC_SETTINGS_HOME ?? join(homedir(), ".claude"),
): string | null {
  const binPath = installedEngineCorePath(claudeDir);
  const digestPath = installedEngineCoreDigestPath(claudeDir);
  try {
    const st = lstatSync(binPath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const dst = lstatSync(digestPath);
    if (!dst.isFile() || dst.isSymbolicLink()) return null;
    if (process.platform !== "win32") accessSync(binPath, constants.X_OK);
    const expected = readFileSync(digestPath, "utf8").trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expected)) return null;
    const actual = sha256Bytes(new Uint8Array(readFileSync(binPath)));
    return actual === expected ? expected : null;
  } catch {
    return null;
  }
}

/**
 * Verify that `<claudeDir>/bin/engine-core(.exe)` is a regular (non-symlink)
 * executable file whose SHA-256 matches the installer-recorded `.sha256` sidecar.
 */
export function isVerifiedEngineCoreInstalled(
  claudeDir: string = process.env.CC_SETTINGS_HOME ?? join(homedir(), ".claude"),
): boolean {
  return readVerifiedInstalledDigest(claudeDir) !== null;
}

/** Parse a standard `sha256sum` / `shasum -a 256` manifest (`<hex>  <filename>`). */
export function parseSha256Sums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (match?.[1] && match[2]) {
      map.set(match[2].trim(), match[1].toLowerCase());
    }
  }
  return map;
}

function sha256Bytes(bytes: Uint8Array): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

async function writeDigestSidecar(digest: string, destPath: string): Promise<void> {
  const digestPath = `${destPath}.sha256`;
  const tmp = `${digestPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmp, `${digest}\n`, { mode: 0o600 });
    await rename(tmp, digestPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function atomicInstallBinary(
  bytes: Uint8Array,
  destPath: string,
  digest: string = sha256Bytes(bytes),
): Promise<void> {
  await mkdir(dirname(destPath), { recursive: true });
  const tmp = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmp, bytes);
    if (process.platform !== "win32") await chmod(tmp, 0o755);
    await rename(tmp, destPath);
    await writeDigestSidecar(digest, destPath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function installLocalBinaryIfChanged(
  srcPath: string,
  destPath: string,
  installedDigest: string | null,
): Promise<{ unchanged: boolean }> {
  const bytes = new Uint8Array(await readFile(srcPath));
  const digest = sha256Bytes(bytes);
  if (installedDigest !== null && installedDigest === digest) {
    return { unchanged: true };
  }
  await atomicInstallBinary(bytes, destPath, digest);
  return { unchanged: false };
}

async function downloadVerifiedReleaseBinary(
  version: string,
  destPath: string,
  fetchImpl: typeof fetch = fetch,
  installedDigest: string | null = null,
): Promise<{ installed: boolean; unchanged?: boolean; reason?: string }> {
  const asset = releaseAssetName();
  if (!asset) {
    return {
      installed: false,
      reason: `no prebuilt engine-core binary for ${process.platform}-${process.arch}`,
    };
  }
  const baseUrl =
    process.env.CC_ENGINE_CORE_RELEASE_URL ??
    `https://github.com/${REPO}/releases/download/v${version}`;

  const sumsRes = await fetchImpl(`${baseUrl}/SHA256SUMS.txt`, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  }).catch(() => null);
  if (!sumsRes?.ok) {
    return {
      installed: false,
      reason: `release checksums unavailable (${sumsRes ? `HTTP ${sumsRes.status}` : "network error"})`,
    };
  }
  const expected = parseSha256Sums(await sumsRes.text()).get(asset);
  if (!expected) {
    return { installed: false, reason: `no SHA-256 entry for ${asset}` };
  }
  if (installedDigest !== null && installedDigest === expected) {
    return { installed: true, unchanged: true };
  }

  const bytes = await withProgressBar(`Downloading ${asset}`, 100, async (bar) => {
    const res = await fetchImpl(`${baseUrl}/${asset}`, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const contentLength = Number(res.headers.get("content-length") ?? "0");
    if (!res.body) {
      const buf = new Uint8Array(await res.arrayBuffer());
      bar.update(buf.byteLength, buf.byteLength, formatBytes(buf.byteLength));
      return buf;
    }
    const chunks: Uint8Array[] = [];
    let received = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.byteLength;
        const total = contentLength > 0 ? contentLength : Math.max(received, 1);
        const detail =
          contentLength > 0
            ? `${formatBytes(received)} / ${formatBytes(contentLength)}`
            : formatBytes(received);
        bar.update(received, total, detail);
      }
    }
    const merged = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }).catch(() => null);

  if (!bytes) {
    return { installed: false, reason: `failed to download ${asset}` };
  }
  const actual = sha256Bytes(bytes);
  if (actual !== expected) {
    return {
      installed: false,
      reason: `SHA-256 mismatch for ${asset} (expected ${expected.slice(0, 12)}, got ${actual.slice(0, 12)})`,
    };
  }

  await atomicInstallBinary(bytes, destPath, actual);
  return { installed: true };
}

function latestSourceMtimeMs(path: string): number {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? 0 : Number.POSITIVE_INFINITY;
  }
  if (st.isSymbolicLink()) return Number.POSITIVE_INFINITY;
  if (st.isFile()) return st.mtimeMs;
  if (!st.isDirectory()) return 0;
  let latest = 0;
  try {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.name === "target") continue;
      const child = latestSourceMtimeMs(join(path, entry.name));
      if (child > latest) latest = child;
      if (latest === Number.POSITIVE_INFINITY) return latest;
    }
  } catch {
    return Number.POSITIVE_INFINITY;
  }
  return latest;
}

/**
 * Return true when `<prebuiltPath>` is a regular file whose mtime is at least
 * as new as the Rust crate sources under `<sourceDir>`. Prevents `setup.sh`
 * from installing a stale `target/release/engine-core` left over from an
 * earlier checkout after Rust subcommands or policies change.
 */
export function isLocalPrebuiltFresh(sourceDir: string, prebuiltPath: string): boolean {
  let binMtime: number;
  try {
    const st = lstatSync(prebuiltPath);
    if (!st.isFile() || st.isSymbolicLink()) return false;
    binMtime = st.mtimeMs;
  } catch {
    return false;
  }
  for (const srcPath of [
    resolve(sourceDir, "Cargo.toml"),
    resolve(sourceDir, "Cargo.lock"),
    resolve(sourceDir, "crates", "engine-core"),
  ]) {
    if (latestSourceMtimeMs(srcPath) > binMtime) return false;
  }
  return true;
}

export interface InstallEngineCoreResult {
  installed: boolean;
  path: string | null;
  source: "local-prebuilt" | "cargo-build" | "release-download" | "skipped" | "unavailable";
  reason?: string;
}

/**
 * Provision the native Rust + SIMD `engine-core` binary into `<claudeDir>/bin/`.
 * Order:
 *   1. Already-built `<sourceDir>/target/release/engine-core(.exe)`
 *   2. Checksum-verified download from GitHub Releases for `v<version>`
 *   3. Local `cargo build --release --locked` fallback when Cargo + crate sources are present
 *   4. Fail open (zero-dep JS/TS fallback covers both codemap and hooks)
 */
export async function installEngineCoreBinary(
  sourceDir: string,
  version: string,
  claudeDir: string = process.env.CC_SETTINGS_HOME ?? join(homedir(), ".claude"),
  fetchImpl: typeof fetch = fetch,
): Promise<InstallEngineCoreResult> {
  if (process.env.CC_SKIP_DEPS === "1" && process.env.CC_INSTALL_NATIVE_BIN !== "1") {
    return { installed: false, path: null, source: "skipped" };
  }

  const dest = installedEngineCorePath(claudeDir);
  const installedDigest = readVerifiedInstalledDigest(claudeDir);
  const prebuilt = resolve(sourceDir, "target", "release", ENGINE_CORE_BIN_NAME);
  if (existsSync(prebuilt) && isLocalPrebuiltFresh(sourceDir, prebuilt)) {
    const { unchanged } = await installLocalBinaryIfChanged(prebuilt, dest, installedDigest);
    progressOk(
      unchanged
        ? "engine-core (Rust + SIMD) already up to date"
        : "engine-core (Rust + SIMD) installed from local build",
    );
    return { installed: true, path: dest, source: "local-prebuilt" };
  }

  const downloaded = await downloadVerifiedReleaseBinary(version, dest, fetchImpl, installedDigest);
  if (downloaded.installed) {
    progressOk(
      downloaded.unchanged
        ? "engine-core (Rust + SIMD) already up to date"
        : "engine-core (Rust + SIMD) verified and installed",
    );
    return { installed: true, path: dest, source: "release-download" };
  }

  const cargoManifest = resolve(sourceDir, "crates", "engine-core", "Cargo.toml");
  const cargoBin = Bun.which("cargo", { PATH: process.env.PATH });
  if (existsSync(cargoManifest) && cargoBin && process.env.CC_SKIP_NATIVE_BUILD !== "1") {
    const built = await withProgress("Building native engine-core (Rust + SIMD)", async () => {
      const env = { ...process.env };
      // Avoid stale sccache wrappers in sandboxed environments when building locally.
      if (env.RUSTC_WRAPPER === undefined) env.RUSTC_WRAPPER = "";
      const proc = Bun.spawn([cargoBin, "build", "--release", "--locked"], {
        cwd: sourceDir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      return (await proc.exited) === 0;
    });
    if (built && existsSync(prebuilt)) {
      await installLocalBinaryIfChanged(prebuilt, dest, installedDigest);
      progressOk("engine-core (Rust + SIMD) built and installed");
      return { installed: true, path: dest, source: "cargo-build" };
    }
  }

  progressWarn(
    `engine-core native binary unavailable (${downloaded.reason ?? "offline"}); using zero-dep JS fallback`,
  );
  return {
    installed: false,
    path: null,
    source: "unavailable",
    reason: downloaded.reason,
  };
}
