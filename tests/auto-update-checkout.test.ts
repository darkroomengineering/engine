import { expect, test } from "bun:test";
import {
  chmod,
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  claudeManagedAllowedPaths,
  CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
} from "../src/lib/claude-managed-files.ts";
import { sha256 } from "../src/lib/platform.ts";
import {
  autoUpdateLogPath,
  buildPlist,
  plistPath,
  validateAutoUpdateStateSnapshot,
} from "../src/lib/schedule.ts";
import { git } from "./support/git.ts";

const mac = test.skipIf(process.platform !== "darwin");
const updater = "src/scripts/auto-update.ts";
const origin = "https://github.com/darkroomengineering/engine.git";

async function checkout(home: string, wrapped = false) {
  const root = join(import.meta.dir, "..");
  const repo = join(home, "engine");
  const alias = join(home, "cc-settings");
  const claude = join(home, ".claude");
  const sentinel = join(claude, ".cc-settings-version");
  const plist = plistPath(home);
  const bin = join(home, "bin");
  const config = join(repo, ".git", "config");
  await mkdir(repo);
  await git(repo, ["init", "-q", "-b", "main"]);
  await git(repo, [
    "remote",
    "add",
    "origin",
    wrapped ? "git@github.com:darkroomengineering/engine.git" : origin,
  ]);
  await Promise.all([
    cp(join(root, "src"), join(repo, "src"), { recursive: true }),
    symlink(join(root, "node_modules"), join(repo, "node_modules")),
    symlink(wrapped ? repo : "engine", alias),
    mkdir(dirname(join(claude, updater)), { recursive: true }),
    mkdir(dirname(plist), { recursive: true }),
    mkdir(bin),
  ]);
  const installed = "fixture installed updater";
  await writeFile(join(claude, updater), installed);
  const paths = await claudeManagedAllowedPaths(repo, "light");
  paths.add(".cc-settings-hooks-fingerprint");
  paths.add(".cc-settings-src-manifest");
  const record = {
    version: "17.1.0",
    profile: "light",
    managed_files_manifest_version: CURRENT_CLAUDE_MANAGED_FILES_MANIFEST_VERSION,
    managed_files: Object.fromEntries([...paths].map((path) => [path, sha256(installed)])),
    repo_path: alias,
    auto_update: true,
    custom: { repo_path: alias, preserve: ["unchanged", 42] },
  };
  function job(repoPath: string) {
    return buildPlist({
      bunPath: process.execPath,
      scriptPath: join(claude, updater),
      logPath: autoUpdateLogPath(claude),
      repoPath,
      ...(wrapped
        ? {
            wrapperPath: join(home, ".hammerspoon", "helpers", "darkroom-run"),
            associatedBundleId: "com.darkroom.helpers",
          }
        : {}),
    });
  }
  await writeFile(sentinel, JSON.stringify(record));
  await chmod(sentinel, wrapped ? 0o600 : 0o640);
  await writeFile(plist, job(alias), { mode: 0o600 });
  async function validateSnapshot() {
    return validateAutoUpdateStateSnapshot(
      {
        loaded: true,
        restoreMode: "managed-restorable",
        repoPath: JSON.parse(await readFile(sentinel, "utf8")).repo_path,
        plist: {
          present: true,
          bytes: await readFile(plist),
          mode: (await lstat(plist)).mode & 0o777,
        },
      },
      home,
      claude,
    );
  }
  // Only local origin inspection is available. Any launchctl or clone attempt fails the test.
  const reject = 'echo unexpected >> "$HOME/calls"; exit 95';
  await writeFile(join(bin, "launchctl"), `#!/bin/sh\n${reject}\n`, { mode: 0o755 });
  await writeFile(
    join(bin, "git"),
    `#!/bin/sh
case " $* " in
  *" config "*) exec "${Bun.which("git")}" "$@" ;;
  *) ${reject} ;;
esac
`,
    { mode: 0o755 },
  );
  async function repair(
    fault?: "crash" | "edit-record" | "edit-plist" | "write-error" | "wrong-owner",
    args = ["--repair-checkout"],
  ) {
    const preload = join(home, "fault.ts");
    if (fault) {
      await writeFile(
        preload,
        `
        import {mock} from "bun:test";
        import fs from "node:fs/promises";
        const { open, rename } = fs;
        const fault = ${JSON.stringify(fault)};
        mock.module("node:fs/promises", () => ({ ...fs, open: async (path, ...args) => {
          const file = await open(path, ...args);
          if (fault === "wrong-owner" && path === ${JSON.stringify(plist)}) {
            const metadata = await file.stat();
            metadata.uid++;
            file.stat = async () => metadata;
          }
          return file;
        }, rename: async (src, dest) => {
          const sentinel = ${JSON.stringify(sentinel)};
          if (fault === "write-error" && dest === sentinel) throw new Error("fixture write error");
          await rename(src, dest);
          if (dest !== ${JSON.stringify(plist)}) return;
          if (fault === "crash") process.exit(88);
          if (fault === "edit-record") await fs.writeFile(sentinel, "edited");
          if (fault === "edit-plist") await fs.writeFile(dest, "edited");
        }}));
      `,
      );
    }
    const proc = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        ...(fault ? ["--preload", preload] : []),
        join(repo, updater),
        ...args,
      ],
      {
        cwd: repo,
        env: { HOME: wrapped ? home : `${home}/`, PATH: bin, CI: "true" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exit, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(await Bun.file(join(home, "calls")).exists()).toBe(false);
    expect(await Bun.file(join(claude, "tmp", "auto-update-last-run.json")).exists()).toBe(false);
    return { exit, stderr };
  }
  return { repo, alias, claude, config, record, sentinel, plist, job, repair, validateSnapshot };
}

async function fixture(
  run: (state: Awaited<ReturnType<typeof checkout>>) => Promise<void>,
  wrapped = false,
) {
  const home = await mkdtemp(join(await realpath(tmpdir()), "engine & repair-"));
  try {
    await run(await checkout(home, wrapped));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

for (const wrapped of [false, true]) {
  mac(`repair-checkout preserves ${wrapped ? "wrapped" : "plain"} job, metadata and modes`, () =>
    fixture(async ({ repair, record, sentinel, plist, repo, job, validateSnapshot }) => {
      const before = await Promise.all([lstat(sentinel), lstat(plist)]);
      await expect(validateSnapshot()).rejects.toThrow(
        "Unsafe auto-update snapshot repository path",
      );
      const { exit, stderr } = await repair();
      expect(exit, stderr).toBe(0);
      await validateSnapshot();
      expect(JSON.parse(await readFile(sentinel, "utf8"))).toEqual({ ...record, repo_path: repo });
      expect(await readFile(plist, "utf8")).toBe(job(repo));
      const after = await Promise.all([lstat(sentinel), lstat(plist)]);
      const identity = ({ mode, uid, gid }: Awaited<ReturnType<typeof lstat>>) => [mode, uid, gid];
      expect(after.map(identity)).toEqual(before.map(identity));
      expect((await repair()).exit).toBe(0);
      expect((await lstat(plist)).ino).toBe(after[1].ino);
      expect((await lstat(sentinel)).ino).toBe(after[0].ino);
    }, wrapped),
  );
}

mac("repair-checkout resumes the sole interruption state after the plist was replaced", () =>
  fixture(async ({ repair, sentinel, record, plist, job, repo, claude }) => {
    const interrupted = await repair("crash");
    expect(interrupted.exit, interrupted.stderr).toBe(88);
    expect(await readFile(plist, "utf8")).toBe(job(repo));
    expect(await readFile(sentinel, "utf8")).toBe(JSON.stringify(record));
    expect((await repair()).exit).toBe(1);
    // A dead holder is reclaimable after the install lock's ten-minute grace period.
    const stale = new Date(Date.now() - 11 * 60_000);
    await utimes(join(claude, "tmp", "install.lock"), stale, stale);
    const retried = await repair();
    expect(retried.exit, retried.stderr).toBe(0);
    expect(JSON.parse(await readFile(sentinel, "utf8"))).toEqual({ ...record, repo_path: repo });
  }),
);

mac("repair-checkout rejects a writable ancestor with a trailing slash in HOME", () =>
  fixture(async ({ repair, sentinel, record, plist, job, alias }) => {
    const library = dirname(dirname(plist));
    await chmod(library, 0o770);
    const result = await repair();
    expect(result.exit).toBe(1);
    expect(result.stderr).toContain(`Unsafe checkout repair directory: ${library}`);
    expect(await readFile(plist, "utf8")).toBe(job(alias));
    expect(await readFile(sentinel, "utf8")).toBe(JSON.stringify(record));
  }),
);

mac("repair-checkout restores the exact pair after a failed sentinel rename", () =>
  fixture(async ({ repair, sentinel, record, plist, job, alias }) => {
    const failed = await repair("write-error");
    expect(failed.exit).toBe(1);
    expect(failed.stderr).toContain("fixture write error");
    expect(await readFile(sentinel, "utf8")).toBe(JSON.stringify(record));
    expect(await readFile(plist, "utf8")).toBe(job(alias));
  }),
);

mac("repair-checkout rolls the plist back without overwriting a concurrent sentinel edit", () =>
  fixture(async ({ repair, sentinel, plist, job, alias }) => {
    expect((await repair("edit-record")).exit).toBe(1);
    expect(await readFile(sentinel, "utf8")).toBe("edited");
    expect(await readFile(plist, "utf8")).toBe(job(alias));
  }),
);

mac("repair-checkout refuses to overwrite a concurrent plist edit during rollback", () =>
  fixture(async ({ repair, sentinel, record, plist }) => {
    expect((await repair("edit-plist")).exit).toBe(1);
    expect(await readFile(sentinel, "utf8")).toBe(JSON.stringify(record));
    expect(await readFile(plist, "utf8")).toBe("edited");
  }),
);

mac(
  "repair-checkout refuses unsafe and unrelated enrollments without writing either file",
  () =>
    fixture(async ({ repair, record, sentinel, plist, repo, alias, config, claude, job }) => {
      async function refused(label: string, args?: string[]) {
        const before = await Promise.all([readFile(sentinel), readFile(plist)]);
        const { exit, stderr } = await repair(undefined, args);
        expect(exit, `${label} ${stderr}`).not.toBe(0);
        expect(await Promise.all([readFile(sentinel), readFile(plist)]), label).toEqual(before);
      }
      await refused("unexpected argument", ["--repair-checkout", repo]);
      const foreign = await repair("wrong-owner");
      expect(foreign.exit).toBe(1);
      expect(foreign.stderr).toContain(`Unsafe checkout repair file: ${plist}`);
      await rm(plist);
      expect((await repair()).exit).toBe(1);
      expect(await Bun.file(plist).exists()).toBe(false);
      await writeFile(plist, job(alias), { mode: 0o600 });
      await rename(join(repo, ".git", "objects"), join(repo, "objects"));
      await refused("incomplete Git directory");
      await rename(join(repo, "objects"), join(repo, ".git", "objects"));
      for (const change of [
        { auto_update: false },
        { auto_update: undefined },
        { repo_path: repo },
        { repo_path: `${alias}-other` },
        { managed_files: undefined },
        { managed_files: {} },
        { managed_files_manifest_version: 999999 },
        { managed_files_state: "managed-absent" },
        { managed_files: { ...record.managed_files, [updater]: "0".repeat(64) } },
      ]) {
        await writeFile(sentinel, JSON.stringify({ ...record, ...change }));
        await refused(JSON.stringify(Object.keys(change)));
      }
      await writeFile(sentinel, JSON.stringify(record));
      for (const invalid of [
        `${job(alias)} `,
        job(`${repo}-other`),
        job(alias).replace("<integer>10</integer>", "<integer>11</integer>"),
      ]) {
        await writeFile(plist, invalid);
        await refused("foreign or edited plist");
      }
      await writeFile(plist, job(alias));
      await chmod(plist, 0o644);
      await refused("unsafe mode");
      await chmod(plist, 0o600);
      const original = await readFile(config);
      for (const url of [
        `${origin}.evil`,
        origin.replace("engine.git", "cc-settings.git"),
        `${origin}\nurl = ${origin}`,
      ]) {
        await writeFile(config, `[remote "origin"]\nurl = ${url}\n`);
        await refused("foreign or ambiguous origin");
      }
      await writeFile(config, original);
      for (const file of [sentinel, plist, config, join(claude, updater)]) {
        const saved = `${file}.saved`;
        await rename(file, saved);
        await symlink(saved, file);
        await refused("symlink");
        await rename(saved, file);
      }
      await link(plist, `${plist}.link`);
      await refused("hard link");
      await rm(`${plist}.link`);
      await rm(alias);
      await refused("no alias");
      await symlink("engine", `${alias}.other`);
      await symlink("cc-settings.other", alias);
      await refused("indirect alias");
    }),
  20_000,
);
