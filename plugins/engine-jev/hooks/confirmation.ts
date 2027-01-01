// The record that a person confirmed a folder with Touch ID on this Mac. It names the
// folder, not what is in it: another repository pulled into it stays confirmed. Code
// that runs as the person can write a record, or put an old one back.
import { type ProcessEngine, runClean } from "./touchid";

/** Where a compaction goes. A confirmation is for this address alone. */
export const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";

/** Raise it when what a compaction sends changes: everyone is asked again. */
const VERSION = 1;

export type ConfirmationEngine = ProcessEngine & {
  fs: { stat: (path: string, options?: { resolve: boolean }) => Promise<{ kind: string; realPath?: string }> };
  store: { get: (key: string) => Promise<unknown> };
};

/** A folder on this Mac. A folder put in its place has another file id or another
 *  creation time. `machine` is a hash of the hardware id, so a record copied to a new
 *  Mac does not count there. */
export type Folder = { path: string; fileId: string; createdAt: string; machine: string };

/** What a check read: the saved record, and the folder it is to match. */
export type Confirmation = { record: unknown; folder?: Folder };

/** The store key of a folder's record. Each worktree is a folder of its own. */
export const recordKey = (path: string): string => `confirmed:${path}`;

// Cache the hashed hardware UUID per process host instance. IOPlatformUUID is
// immutable for a Mac; keying by `$.process` keeps isolated test hosts separate
// and evicts failed lookups so errors are never cached.
const machineIdCache = new WeakMap<ConfirmationEngine["process"], Promise<string>>();

function readMachineId($: ConfirmationEngine): Promise<string> {
  const cached = machineIdCache.get($.process);
  if (cached !== undefined) return cached;
  const pending = (async (): Promise<string> => {
    const about = await runClean($, ["/usr/sbin/ioreg", "-rd1", "-c", "IOPlatformExpertDevice"]);
    const [, hardware] = /"IOPlatformUUID" = "([0-9A-Fa-f-]{36})"/.exec(about) ?? [];
    if (!hardware) throw new Error("the folder or the Mac could not be identified");
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(hardware)));
    return [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  })().catch((error: unknown) => {
    machineIdCache.delete($.process);
    throw error;
  });
  machineIdCache.set($.process, pending);
  return pending;
}

/** The folder at `root`. Throws for a link, or when the Mac cannot say. */
export async function lookUpFolder($: ConfirmationEngine, root: string): Promise<Folder> {
  const { kind, realPath } = await $.fs.stat(root, { resolve: true });
  if (kind !== "dir" || realPath !== root) throw new Error("not a folder of its own");
  const [statOut, machine] = await Promise.all([
    runClean($, ["/usr/bin/stat", "-f", "%i %B", root]),
    readMachineId($),
  ]);
  const [, fileId, createdAt] = /^(\d+) (\d+)\n$/.exec(statOut) ?? [];
  if (!fileId || !createdAt) throw new Error("the folder or the Mac could not be identified");
  return { path: root, fileId, createdAt, machine };
}

/** Reads the record for `root`, and only when there is one, the folder. Whatever
 *  cannot be read is left out. */
export async function readConfirmation($: ConfirmationEngine, root: string): Promise<Confirmation> {
  const record = await $.store.get(recordKey(root)).catch(() => undefined);
  if (record === undefined) return { record };
  return { record, folder: await lookUpFolder($, root).catch(() => undefined) };
}

/** What a touch for `folder` saves. */
export const makeRecord = (folder: Folder) => ({ version: VERSION, ...folder, destination: JEV_ENDPOINT });

/** Whether the record is, whole, the one a touch for this very folder leaves. */
export const isConfirmed = ({ record, folder }: Confirmation): boolean =>
  folder !== undefined && JSON.stringify(record) === JSON.stringify(makeRecord(folder));
