// Run with claude plugin test plugins/compaction-trigger. Each case loads a
// fresh host and answers `$.settings.read` beneath the plugins, so the
// receiver reads the project's consent the way a real session does, at the
// moment of each compaction. A reload or refresh cannot be driven from here:
// the kit loads once per case and has no call that swaps modules in place.
import { expect, type Plugin, test } from "claude-code/testing";

// Stands in for a sender. It decides at every compaction and logs a receive
// only for a project that approved itself: CC_TYPESAFE_PROJECT exactly "1" in
// .claude/settings.local.json, else .claude/settings.json. The user file and
// the merged read are never an approval, and an unreadable or malformed
// source withholds. Mirrors projectOptedIn in hooks/trigger.ts (the module
// cannot be imported into a register()).
const receiver: Plugin = {
	name: "receiver",
	register(on) {
		on("session.compact", async ($, event, next) => {
			let approved = false;
			try {
				for (const source of ["local", "project"] as const) {
					const layer = await $.settings.read({ source });
					const block = (layer as { env?: unknown }).env;
					if (block === undefined) continue;
					if (!block || typeof block !== "object" || Array.isArray(block))
						break;
					if (!("CC_TYPESAFE_PROJECT" in block)) continue;
					approved =
						(block as Record<string, unknown>).CC_TYPESAFE_PROJECT === "1";
					break;
				}
			} catch {
				approved = false;
			}
			if (approved) $.ui.log(`receive ${event.trigger}`);
			return next(event);
		});
	},
};

type Layer = Record<string, unknown> | "unreadable";
type Layers = Partial<Record<"user" | "project" | "local" | "flag" | "policy", Layer>>;

const grant = { env: { CC_TYPESAFE_PROJECT: "1" } };
const deny = { env: { CC_TYPESAFE_PROJECT: "0" } };

function merged(layers: Layers): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const layer of [layers.user, layers.project, layers.local]) {
		if (layer && layer !== "unreadable") Object.assign(out, layer);
	}
	return out;
}

// Scope coverage: which settings files hold the grant or the denial, and what
// the receiver sees. A file with no entry has no file.
const scopes: { name: string; layers: Layers; receives: boolean }[] = [
	{ name: "project grant alone", layers: { project: grant }, receives: true },
	{ name: "local grant alone", layers: { local: grant }, receives: true },
	{ name: "no consent anywhere", layers: {}, receives: false },
	{
		name: "project grant with a local denial",
		layers: { project: grant, local: deny },
		receives: false,
	},
	{
		name: "local grant over a project denial",
		layers: { project: deny, local: grant },
		receives: true,
	},
	{ name: "user grant only", layers: { user: grant }, receives: false },
	{
		name: "user grant with a project denial",
		layers: { user: grant, project: deny },
		receives: false,
	},
	{
		name: "project grant with an unreadable local file",
		layers: { project: grant, local: "unreadable" },
		receives: false,
	},
	{
		name: "unreadable project file, nothing local",
		layers: { project: "unreadable" },
		receives: false,
	},
	{
		name: "local denial with an unreadable project file",
		layers: { local: deny, project: "unreadable" },
		receives: false,
	},
	{
		name: "a value other than the string 1",
		layers: { project: { env: { CC_TYPESAFE_PROJECT: true } } },
		receives: false,
	},
	{
		name: "malformed env block",
		layers: { project: { env: "1" } },
		receives: false,
	},
];

for (const { name, layers, receives } of scopes) {
	test(`scope: ${name}`, { plugins: [receiver] }, async ($, on) => {
		const reports: string[] = [];
		on("ui.log", (_$, event) => {
			reports.push(event.text);
			return { value: undefined };
		});
		on("session.start", (_$, event) => ({ cwd: event.cwd }));
		on("session.compact", () => ({ skip: "offline" }));
		on("settings.read", (_$, event) => {
			// The merged read is what a shell or user-scope value reaches; the
			// receiver must not use it as an approval.
			const layer =
				event.source === undefined ? merged(layers) : layers[event.source];
			return layer === "unreadable"
				? { deny: "unreadable" }
				: { value: layer ?? {} };
		});

		await $.session.start({
			cwd: "/fixtures/alpha",
			surface: null,
			isInteractive: false,
		});
		for (const trigger of ["manual", "auto", "plugin", "precompute"] as const) {
			await $.session.compact({ trigger, messages: [] });
			expect(reports.splice(0)).toEqual(receives ? [`receive ${trigger}`] : []);
		}
	});
}

const triggers = ["manual", "auto", "plugin", "precompute"] as const;

// Withdrawal and isolation: the project's file is read at each compaction, so
// a change reaches the next one with no reload, and another project's file
// never answers for this one.
test("withdrawal reaches the next compaction without a reload", { plugins: [receiver] }, async ($, on) => {
  const reports: string[] = [];
  const projects: Record<string, Layers> = { "/fixtures/alpha": { project: grant }, "/fixtures/beta": {} };
  let cwd = "/fixtures/alpha";
  on("ui.log", (_$, event) => {
    reports.push(event.text);
    return { value: undefined };
  });
  on("session.start", (_$, event) => ({ cwd: event.cwd }));
  on("session.compact", () => ({ skip: "offline" }));
  on("settings.read", (_$, event) => {
    const layer = event.source && projects[cwd]?.[event.source];
    return { value: layer && layer !== "unreadable" ? layer : {} };
  });
  await $.session.start({ cwd, surface: null, isInteractive: false });

  const compact = async (trigger: (typeof triggers)[number]) => {
    await $.session.compact({ trigger, messages: [] });
    return reports.splice(0);
  };
  expect(await compact("manual")).toEqual(["receive manual"]);
  // beta never consented, even while alpha has
  cwd = "/fixtures/beta";
  expect(await compact("manual")).toEqual([]);
  cwd = "/fixtures/alpha";
  expect(await compact("auto")).toEqual(["receive auto"]);
  projects["/fixtures/alpha"] = {};
  for (const trigger of triggers) expect(await compact(trigger)).toEqual([]);
});

test("withdrawal mid-batch stops the compactions that read after it", { plugins: [receiver] }, async ($, on) => {
  const reports: string[] = [];
  let park: (release: () => void) => void = () => {};
  let layer: Record<string, unknown> = grant;
  on("ui.log", (_$, event) => {
    reports.push(event.text);
    return { value: undefined };
  });
  on("session.start", (_$, event) => ({ cwd: event.cwd }));
  on("session.compact", () => ({ skip: "offline" }));
  on("settings.read", async (_$, event) => {
    // Hold the first read of each compaction so the batch is in flight.
    if (event.source === "local") await new Promise<void>((release) => park(release));
    return { value: event.source === "project" ? layer : {} };
  });
  await $.session.start({ cwd: "/fixtures/alpha", surface: null, isInteractive: false });

  // One at a time, each waiting until its read is held, so every release
  // belongs to a known compaction.
  const batch: { done: Promise<unknown>; release: () => void }[] = [];
  for (const trigger of triggers) {
    const held = new Promise<() => void>((resolve) => {
      park = resolve;
    });
    const done = $.session.compact({ trigger, messages: [] });
    batch.push({ done, release: await held });
  }
  // The first two read the grant. The project then withdraws; the rest read it.
  for (const { release } of batch.slice(0, 2)) release();
  await Promise.all(batch.slice(0, 2).map(({ done }) => done));
  layer = {};
  for (const { release } of batch.slice(2)) release();
  await Promise.all(batch.map(({ done }) => done));
  expect(reports.sort()).toEqual(["receive auto", "receive manual"]);
});

test("repeated session.start, as a reload raises it, keeps one receive per compaction", { plugins: [receiver] }, async ($, on) => {
  const reports: string[] = [];
  on("ui.log", (_$, event) => {
    reports.push(event.text);
    return { value: undefined };
  });
  on("session.start", (_$, event) => ({ cwd: event.cwd }));
  on("session.compact", () => ({ skip: "offline" }));
  on("settings.read", (_$, event) => ({ value: event.source === "project" ? grant : {} }));
  for (let load = 0; load < 3; load++) {
    await $.session.start({ cwd: "/fixtures/alpha", surface: null, isInteractive: false });
  }
  await $.session.compact({ trigger: "manual", messages: [] });
  expect(reports).toEqual(["receive manual"]);
});
