// `/engine-jev on` and `/engine-jev off`. The first is the only thing in this plugin
// that raises a Touch ID dialog, once for each time it is typed.
import { type ConfirmationEngine, lookUpFolder, makeRecord, recordKey } from "./confirmation";
import type { Consent } from "./consent";
import { askTouchId, MAX_SHOWN, shown } from "./touchid";

export type CommandEngine = Omit<ConfirmationEngine, "store"> & {
  session: { root: () => Promise<string> };
  env: { get: (name: string) => Promise<string | undefined> };
  store: ConfirmationEngine["store"] & {
    set: (key: string, value: unknown) => Promise<void>;
    delete: (key: string) => Promise<void>;
  };
};

const NO_CHANGE = "Nothing changed: Claude Code compacts natively here.";
const REFUSE = 'set "CC_TYPESAFE_PROJECT": "0" under "env" in .claude/settings.local.json';
const USAGE = `/engine-jev on asks for Touch ID, then lets this folder's conversations go to api.typesafe.ai when they compact. /engine-jev off takes that back. To refuse for good, ${REFUSE}.`;
const ALLOWED = `Conversations in this folder can now go to api.typesafe.ai when they compact. /engine-jev off takes that back. Touch ID stops a project's settings, a scheduled prompt or Claude's use of the command from confirming a folder for you. It does not stop code you have already trusted: a project's hooks or plugins, or a shell command you allowed, can fake or write the confirmation. Such code could also read the conversation and send it itself.`;

/** What the command says, and whether a send became possible. Claude Code puts the
 *  plugin's name before the text. */
type Answer = { text: string; isAllowed: boolean };
const no = (why: string): Answer => ({ text: `Not confirmed: ${why}. ${NO_CHANGE}`, isAllowed: false });

/** Whether the session came in over SSH. A project's settings can set these to
 *  nothing but cannot take them away, so one that is there at all counts. */
async function isRemote($: CommandEngine): Promise<boolean> {
  const set = [await $.env.get("SSH_CONNECTION"), await $.env.get("SSH_CLIENT"), await $.env.get("SSH_TTY")];
  return set.some((value) => value !== undefined);
}

/** Why the dialog must not name `path`, if it must not. */
async function whyNotShown($: CommandEngine, path: string): Promise<string | undefined> {
  // Without the quotes, which are not part of the path.
  if (shown(path).length - 2 > MAX_SHOWN) return "this folder's path is too long to show in full";
  const home = await $.env.get("HOME");
  const { realPath } = home ? await $.fs.stat(home, { resolve: true }) : {};
  if (!realPath) return "it could not tell where your home folder is";
  const isAbove = `${realPath}/`.startsWith(path.endsWith("/") ? path : `${path}/`);
  if (isAbove || /^\/\.vol(\/|$)/i.test(path)) return "this folder holds more than one project";
  return undefined;
}

/** Asks once for a touch, and saves it for the folder the dialog named. `judge` says
 *  what else stands in the way. */
async function allow($: CommandEngine, judge: () => Promise<Consent>): Promise<Answer> {
  if (await isRemote($)) return no("Touch ID needs you at this Mac, and this session came in over SSH");
  const consent = await judge();
  if (consent.kind === "granted") return { text: ALLOWED, isAllowed: true };
  if (consent.kind !== "unconfirmed") return no(consent.reason);
  if (consent.userKey === undefined) return no("user settings hold no TypeSafe key");
  const folder = await lookUpFolder($, consent.root).catch(() => undefined);
  if (!folder) return no("it could not identify this folder, or this is not a Mac");
  const why = await whyNotShown($, folder.path);
  if (why) return no(why);
  if (!(await askTouchId($, folder.path))) return no("Touch ID did not confirm it");
  // Everything can have changed while the dialog was up.
  const later = await judge();
  if (later.kind !== "unconfirmed") return no("something else changed while the dialog was up");
  const now = later.root === folder.path ? await lookUpFolder($, folder.path) : undefined;
  if (JSON.stringify(now) !== JSON.stringify(folder)) return no("the folder changed while the dialog was up");
  await $.store.set(recordKey(folder.path), makeRecord(folder));
  return { text: ALLOWED, isAllowed: true };
}

/** Deletes the folder's record. */
async function withdraw($: CommandEngine): Promise<Answer> {
  const isDeleted = await $.session
    .root()
    .then((root) => $.store.delete(recordKey(root)))
    .then(
      () => true,
      () => false,
    );
  const said = isDeleted ? "This folder has no confirmation now, and requests that have not left stay on this Mac" : "This folder's confirmation could not be deleted";
  return { text: `${said}. A program that kept a copy could put it back. To refuse in a way it cannot undo, ${REFUSE}.`, isAllowed: false };
}

/** Answers `/engine-jev <args>`. Anything but Enter at this terminal can only withdraw.
 *  Claude or another program can open a session and press it too, so it is no proof of a
 *  person: the touch is. */
export async function runCommand(
  $: CommandEngine,
  { args, origin }: { args: string; origin: { kind: string } },
  judge: () => Promise<Consent>,
): Promise<Answer> {
  const wanted = args.trim();
  if (wanted === "off") return withdraw($);
  if (wanted !== "on") return { text: USAGE, isAllowed: false };
  if (origin.kind !== "composer") return no("this has to be typed at the terminal");
  return allow($, judge).catch(() => no("Claude Code could not finish the check"));
}
