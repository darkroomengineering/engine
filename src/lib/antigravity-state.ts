import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { lstatOrNull, SHARED_BACKUP_ID } from "./codex-install-state.ts";
import { readJsonOrNull } from "./json-io.ts";
import { type ConcurrencyLimiter, createConcurrencyLimiter } from "./platform.ts";
import { z } from "./schema.ts";

export const ANTIGRAVITY_PLUGIN = "darkroom";
export const PLUGIN_PATH = `config/plugins/${ANTIGRAVITY_PLUGIN}`;
export const RUNTIME_PATH = "config/cc-settings-runtime";
export const BACKUP_ID = SHARED_BACKUP_ID;
const UNIT_PATH =
  /^config\/(?:plugins\/darkroom|cc-settings-runtime|skills\/[a-z0-9-]+|agents\/[a-z0-9-]+\.md|rules\/darkroom-(?:agents|antigravity|org)\.md)$/;

const OwnedSettings = z.object({
  values: z.record(z.string(), z.json()),
  createdFile: z.boolean(),
  createdContainer: z.boolean(),
  createdDeny: z.boolean().optional(),
});

export const Release = z.object({
  id: z.string().regex(BACKUP_ID),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  repo_path: z.string().min(1).optional(),
  darkroom: z.boolean().optional(),
  files: z.record(z.string().regex(UNIT_PATH), z.string().regex(/^[\da-f]{64}$/)),
  hooks: OwnedSettings,
  mcp: OwnedSettings,
  permissions: OwnedSettings,
  statusLine: OwnedSettings.optional(),
});
export type Release = z.infer<typeof Release>;
export type OwnedSettings = z.infer<typeof OwnedSettings>;

/** Whether a persisted Antigravity release enabled the Darkroom layer (pre-split releases did). */
export function antigravityReleaseDarkroom(release: Release): boolean {
  return release.darkroom ?? true;
}

export const Snapshot = z.object({
  release: Release.nullable(),
  enabled: z.boolean().optional(),
});
export type Snapshot = z.infer<typeof Snapshot>;

export function antigravityPaths() {
  const home = homedir();
  const root = join(home, ".gemini");
  const state = join(root, "cc-settings");
  return {
    root,
    state,
    sentinel: join(state, "installed.json"),
    backups: join(state, "backups"),
    releases: join(state, "releases"),
    lock: join(state, "install.lock"),
  };
}

export async function safeAntigravityPath(
  path: string,
  leaf: "file" | "directory" | "either",
): Promise<string> {
  if (
    path.split("/").some((part) => !part || part === "." || part === ".." || /[\\:]/.test(part))
  ) {
    throw new Error(`Invalid Antigravity relative path: ${path}`);
  }
  let current = antigravityPaths().root;
  const parts = ["", ...path.split("/")];
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const metadata = await lstatOrNull(current);
    if (!metadata) break;
    const type = index === parts.length - 1 ? leaf : "directory";
    if (
      metadata.isSymbolicLink() ||
      (type !== "file" && !metadata.isDirectory() && !(type === "either" && metadata.isFile())) ||
      (type === "file" && !metadata.isFile())
    ) {
      throw new Error(`Unsafe Antigravity path: ${current}`);
    }
  }
  return join(antigravityPaths().root, path);
}

export async function readAntigravityRelease(): Promise<Release | null> {
  const path = await safeAntigravityPath("cc-settings/installed.json", "file");
  return Release.nullable().parse(await readJsonOrNull(path));
}

export async function validateAntigravityStatePaths(): Promise<void> {
  for (const path of ["cc-settings", "cc-settings/releases", "cc-settings/backups"]) {
    await safeAntigravityPath(path, "directory");
  }
  await safeAntigravityPath("cc-settings/install.lock", "file");
  await safeAntigravityPath("cc-settings/install.lock.guard", "file");
}

async function unitDigestNode(
  path: string,
  knownKind: "file" | "dir" | "unknown",
  limiter: ConcurrencyLimiter,
  abort: { failure: { error: unknown } | null },
): Promise<string> {
  const entry = await limiter.run(async () => {
    if (abort.failure !== null) throw abort.failure.error;
    try {
      let kind = knownKind;
      if (kind === "unknown") {
        const metadata = await lstat(path);
        if (metadata.isFile()) kind = "file";
        else if (metadata.isDirectory()) kind = "dir";
        else throw new Error(`Unsafe Antigravity artifact: ${path}`);
      }
      if (kind === "file") {
        return {
          kind: "file" as const,
          digest: new Bun.CryptoHasher("sha256")
            .update("file\0")
            .update(await readFile(path))
            .digest("hex"),
        };
      }
      const dirents = await readdir(path, { withFileTypes: true });
      dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const children: Array<{ name: string; kind: "file" | "dir" | "unknown" }> = [];
      for (const dirent of dirents) {
        if (dirent.isSymbolicLink()) {
          throw new Error(`Unsafe Antigravity artifact: ${join(path, dirent.name)}`);
        }
        if (dirent.isFile()) {
          children.push({ name: dirent.name, kind: "file" });
        } else if (dirent.isDirectory()) {
          children.push({ name: dirent.name, kind: "dir" });
        } else if (
          dirent.isFIFO() ||
          dirent.isSocket() ||
          dirent.isBlockDevice() ||
          dirent.isCharacterDevice()
        ) {
          throw new Error(`Unsafe Antigravity artifact: ${join(path, dirent.name)}`);
        } else {
          children.push({ name: dirent.name, kind: "unknown" });
        }
      }
      return { kind: "dir" as const, children };
    } catch (error) {
      abort.failure ??= { error };
      throw error;
    }
  });
  if (entry.kind === "file") return entry.digest;
  const settled = await Promise.allSettled(
    entry.children.map((child) =>
      unitDigestNode(join(path, child.name), child.kind, limiter, abort),
    ),
  );
  if (abort.failure !== null) throw abort.failure.error;
  const hash = new Bun.CryptoHasher("sha256");
  for (let index = 0; index < entry.children.length; index++) {
    const result = settled[index];
    if (!result || result.status === "rejected") {
      throw result?.status === "rejected" ? result.reason : new Error(`Missing digest for ${path}`);
    }
    hash.update(JSON.stringify([entry.children[index]?.name, result.value]));
  }
  return hash.update("directory").digest("hex");
}

export async function unitDigest(
  path: string,
  limiter: ConcurrencyLimiter = createConcurrencyLimiter(32),
  abort: { failure: { error: unknown } | null } = { failure: null },
): Promise<string> {
  return await unitDigestNode(path, "unknown", limiter, abort);
}
