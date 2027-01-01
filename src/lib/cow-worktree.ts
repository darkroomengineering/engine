import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"];
const ARG_BYTES = 64 * 1024;
const CLONE_CONCURRENCY = 32;
const NON_COW_ERROR_CODES = new Set(["EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL"]);

async function runWithConcurrency<T>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<void>,
  limit = CLONE_CONCURRENCY,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  let failed = false;
  const count = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (!failed) {
        const index = next++;
        if (index >= items.length) return;
        const item = items[index];
        if (item === undefined) return;
        try {
          await worker(item, index);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
}

async function run(argv: string[], input?: string): Promise<{ exit: number; output: string }> {
  const proc = Bun.spawn(argv, {
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "inherit",
  });
  const [bytes, exit] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
  return { exit, output: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
}

async function git(cwd: string, args: string[], input?: string): Promise<string> {
  const result = await run(["git", "-C", cwd, ...args], input);
  if (result.exit !== 0) throw new Error(`git ${args[0]} exited ${result.exit}`);
  return result.output;
}

function paths(output: string): string[] {
  return output.split("\0").slice(0, -1);
}

function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as NodeJS.ErrnoException).code)
    : undefined;
}

async function entry(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
}

async function localFile(path: string): Promise<boolean> {
  if ((await entry(path))?.isFile() !== true) return false;
  return realpath(path).then(
    (resolved) => resolved === path,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
      throw error;
    },
  );
}

function isLocalDir(dir: string, cache: Map<string, Promise<boolean>>): Promise<boolean> {
  let pending = cache.get(dir);
  if (!pending) {
    pending = realpath(dir).then(
      (resolved) => resolved === dir,
      () => false,
    );
    cache.set(dir, pending);
  }
  return pending;
}

async function localFileWithDirCache(
  path: string,
  dirCache: Map<string, Promise<boolean>>,
): Promise<boolean> {
  if ((await entry(path))?.isFile() !== true) return false;
  return isLocalDir(dirname(path), dirCache);
}

type Clone = (sources: string[], destination: string, recursive: boolean) => Promise<void>;
type CopyFileImpl = (source: string, destination: string, mode?: number) => Promise<void>;

// clonefile(2) clones a whole directory tree in one call: about 1.5 s for a
// 27k-file node_modules, where cp -c -R clones file by file in about 10 s.
async function cloneTree(source: string, destination: string): Promise<boolean> {
  try {
    const { dlopen, FFIType, ptr } = await import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      clonefile: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    });
    const cstr = (s: string) => ptr(Buffer.from(`${s}\0`));
    const ok = lib.symbols.clonefile(cstr(source), cstr(destination), 0) === 0;
    lib.close();
    return ok;
  } catch {
    return false;
  }
}

async function copyRegularExclusive(
  source: string,
  destination: string,
  mode: number,
  copyImpl: CopyFileImpl,
): Promise<void> {
  try {
    await copyImpl(source, destination, mode);
  } catch (error) {
    if (errnoCode(error) === "EEXIST") {
      await unlink(destination);
      await copyImpl(source, destination, mode);
      return;
    }
    throw error;
  }
}

/** Clones one file in-process using CoW reflink (with fallback on non-CoW
 *  filesystems) and preserves symlinks verbatim without dereferencing (`cp -P`).
 *  Returns without throwing if `source` disappears mid-clone so Git restores it. */
export async function cloneFile(
  source: string,
  destination: string,
  copyImpl: CopyFileImpl = copyFile,
): Promise<void> {
  const stat = await entry(source);
  if (!stat) return;
  if (stat.isSymbolicLink()) {
    let target: string;
    try {
      target = await readlink(source);
    } catch (error) {
      const code = errnoCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw error;
    }
    try {
      await symlink(target, destination);
    } catch (error) {
      if (errnoCode(error) === "EEXIST") {
        await unlink(destination);
        await symlink(target, destination);
        return;
      }
      throw error;
    }
    return;
  }
  if (!stat.isFile()) return;
  try {
    await copyRegularExclusive(
      source,
      destination,
      constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL,
      copyImpl,
    );
  } catch (error) {
    const code = errnoCode(error);
    if ((code === "ENOENT" || code === "ENOTDIR") && !(await entry(source))) return;
    if (code && NON_COW_ERROR_CODES.has(code)) {
      try {
        await copyRegularExclusive(source, destination, constants.COPYFILE_EXCL, copyImpl);
      } catch (fallbackError) {
        const fallbackCode = errnoCode(fallbackError);
        if ((fallbackCode === "ENOENT" || fallbackCode === "ENOTDIR") && !(await entry(source)))
          return;
        throw fallbackError;
      }
      return;
    }
    throw error;
  }
}

const clone: Clone = async (sources, destination, recursive) => {
  const [only] = sources;
  if (process.platform === "darwin" && recursive && sources.length === 1 && only) {
    if (await cloneTree(only, destination)) return;
    await rm(destination, { recursive: true, force: true });
  }
  if (!recursive) {
    await runWithConcurrency(
      sources,
      (source) => cloneFile(source, join(destination, basename(source))),
      CLONE_CONCURRENCY,
    );
    return;
  }
  const flags = process.platform === "darwin" ? ["-c"] : ["--reflink=always"];
  const result = await run(["cp", ...flags, "-P", "-R", "--", ...sources, destination]);
  if (result.exit !== 0) throw new Error(`cp exited ${result.exit} cloning into ${destination}`);
};

function leafDirectories(path: string, candidates: readonly string[]): string[] {
  const uniqueDirs = new Set<string>();
  for (const rel of candidates) {
    const dir = dirname(join(path, rel));
    if (dir !== path) uniqueDirs.add(dir);
  }
  const leaves: string[] = [];
  const covered = new Set<string>([path]);
  for (const dir of [...uniqueDirs].sort((a, b) => b.length - a.length)) {
    if (covered.has(dir)) continue;
    leaves.push(dir);
    let current = dir;
    while (current !== path && !covered.has(current)) {
      covered.add(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return leaves;
}

async function cloneTracked(root: string, path: string, candidates: string[], copy: Clone) {
  if (candidates.length === 0) return;

  if (copy === clone) {
    const dirs = leafDirectories(path, candidates);
    await runWithConcurrency(
      dirs,
      async (dir) => {
        await mkdir(dir, { recursive: true });
      },
      CLONE_CONCURRENCY,
    );
    await runWithConcurrency(
      candidates,
      (rel) => cloneFile(join(root, rel), join(path, rel)),
      CLONE_CONCURRENCY,
    );
    return;
  }

  const groups = new Map<string, string[]>();
  for (const rel of candidates) {
    const dir = dirname(rel);
    const group = groups.get(dir) ?? [];
    group.push(join(root, rel));
    groups.set(dir, group);
  }

  for (const [dir, sources] of groups) {
    const destination = join(path, dir);
    await mkdir(destination, { recursive: true });
    let batch: string[] = [];
    let size = 0;
    for (const source of sources) {
      const bytes = Buffer.byteLength(source) + 1;
      if (size + bytes > ARG_BYTES && batch.length) {
        await copy(batch, destination, false);
        batch = [];
        size = 0;
      }
      batch.push(source);
      size += bytes;
    }
    await copy(batch, destination, false);
  }
}

async function matchingLock(source: string, destination: string): Promise<string | undefined> {
  let matched: string | undefined;
  for (const lock of LOCKFILES) {
    const from = join(source, lock);
    const to = join(destination, lock);
    if (!(await entry(from)) && !(await entry(to))) continue;
    if (!(await localFile(from)) || !(await localFile(to))) return;
    if (!(await readFile(from)).equals(await readFile(to))) return;
    matched = from;
  }
  return matched;
}

async function probeClone(source: string, dir: string, copy: Clone) {
  // macOS cp -c silently falls back to copying bytes on unsupported filesystems.
  if (copy === clone) {
    const stat = await entry(source);
    if (!stat?.isFile()) throw new Error(`probe source is not a regular file: ${source}`);
    await copyFile(
      source,
      join(dir, basename(source)),
      constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL,
    );
  } else {
    await copy([source], dir, false);
  }
}

async function cloneDependencies(
  root: string,
  path: string,
  lockPaths: string[],
  copy: Clone,
  probed: boolean,
) {
  for (const dir of new Set(lockPaths.map(dirname))) {
    const source = join(root, dir);
    const destination = join(path, dir);
    const modules = join(source, "node_modules");
    const to = join(destination, "node_modules");
    if (!(await entry(modules))?.isDirectory() || (await realpath(modules)) !== modules) continue;
    if (await entry(to)) continue;
    const lock = await matchingLock(source, destination);
    if (!lock) continue;
    if (!probed) {
      const scratch = await mkdtemp(join(destination, ".cow-probe-"));
      try {
        await probeClone(lock, scratch, copy);
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
      probed = true;
    }
    await copy([modules], to, true);
    if (!(await matchingLock(source, destination))) {
      throw new Error(`lockfiles changed while cloning ${modules}`);
    }
  }
}

export async function createCowWorktree(
  root: string,
  path: string,
  target: string[],
  copy: Clone = clone,
  onRegistered?: () => Promise<void>,
): Promise<void> {
  const add = async (args: string[]) => {
    const output = await git(root, ["worktree", "add", "--no-checkout", ...args]);
    await onRegistered?.();
    if (output) process.stderr.write(output);
  };
  const postCheckout = async (commit: string) => {
    const hook = await run([
      "git",
      "-C",
      path,
      "hook",
      "run",
      "--ignore-missing",
      "post-checkout",
      "--",
      "0".repeat(commit.length),
      commit,
      "1",
    ]);
    if (hook.output) process.stderr.write(hook.output);
    return hook.exit;
  };
  const addAndCheckout = async (args: string[]) => {
    await add(args);
    // Match worktree add's checkout after the caller marks the registration.
    const output = await git(path, ["reset", "--hard", "--no-recurse-submodules"]);
    if (output) process.stderr.write(output);
    const hookExit = await postCheckout((await git(path, ["rev-parse", "HEAD"])).trim());
    if (hookExit !== 0) throw new Error(`post-checkout exited ${hookExit}`);
  };
  if (process.platform !== "darwin" && process.platform !== "linux") {
    await addAndCheckout(target);
    return;
  }
  const sparse = await run(["git", "-C", root, "config", "--bool", "--get", "core.sparseCheckout"]);
  if (sparse.output.trim() === "true") {
    await addAndCheckout(target);
    return;
  }

  await add(target);
  let commit: string;
  try {
    root = await realpath(root);
    path = await realpath(path);
    commit = (await git(path, ["rev-parse", "HEAD"])).trim();
    // Let Git validate every index path (`read-tree`) before creating any directories.
    const [changed, dirty, tree] = await Promise.all([
      git(root, ["diff", "--name-only", "--no-renames", "-z", "HEAD", commit, "--"]),
      git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=no"]),
      git(path, ["ls-tree", "-r", "-z", commit]),
      git(path, ["read-tree", commit]),
    ]);
    const excluded = new Set([...paths(changed), ...paths(dirty).map((record) => record.slice(3))]);
    const lockPaths: string[] = [];
    const files: string[] = [];
    const eligible: string[] = [];
    for (const record of paths(tree)) {
      const rel = record.slice(record.indexOf("\t") + 1);
      files.push(rel);
      if (!record.startsWith("100644 ") && !record.startsWith("100755 ")) continue;
      if (LOCKFILES.includes(basename(rel))) lockPaths.push(rel);
      if (!excluded.has(rel)) eligible.push(rel);
    }

    const dirCache = new Map<string, Promise<boolean>>([[root, Promise.resolve(true)]]);
    const isLocal: boolean[] = [];
    await runWithConcurrency(
      eligible,
      async (rel, index) => {
        isLocal[index] = await localFileWithDirCache(join(root, rel), dirCache);
      },
      CLONE_CONCURRENCY,
    );
    const candidates: string[] = [];
    for (let i = 0; i < eligible.length; i++) {
      const rel = eligible[i];
      if (isLocal[i] && rel !== undefined) candidates.push(rel);
    }

    const probe = candidates[0];
    if (probe) {
      const dir = dirname(join(path, probe));
      await mkdir(dir, { recursive: true });
      await probeClone(join(root, probe), dir, copy);
      await cloneTracked(root, path, candidates.slice(1), copy);
    }

    // A fresh index has no stat cache. Refresh makes Git check cloned content;
    // checkout-index then writes only missing or mismatched files.
    const refreshed = await run(["git", "-C", path, "update-index", "-q", "--refresh"]);
    if (refreshed.exit > 1) throw new Error(`git update-index exited ${refreshed.exit}`);
    const cloned = new Set(candidates);
    const differing = paths(await git(path, ["diff-files", "--name-only", "-z"]));
    const checkout = new Set([...files.filter((rel) => !cloned.has(rel)), ...differing]);
    if (checkout.size) {
      await git(
        path,
        ["checkout-index", "--force", "-z", "--stdin"],
        `${[...checkout].join("\0")}\0`,
      );
    }
    await cloneDependencies(root, path, lockPaths, copy, probe !== undefined);
  } catch (error) {
    process.stderr.write(`[worktree-cow] ${String(error)}; retrying with git worktree add\n`);
    await git(root, ["worktree", "remove", "--force", path]);
    // The no-checkout add already created the branch. Reuse it on retry.
    const [flag, branch] = target;
    await addAndCheckout(flag === "-b" && branch ? [path, branch] : target);
    return;
  }

  const hookExit = await postCheckout(commit);
  if (hookExit !== 0) process.stderr.write(`[worktree-cow] post-checkout exited ${hookExit}\n`);
}
