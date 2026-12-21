// Run with claude plugin test plugins/compaction-trigger. Each case loads a
// fresh host. The test is everything beneath the plugins: it answers settings
// per source, holds the process env and reports a context above the threshold,
// so finished turns make the shipped plugin run its own consent check and
// request a compaction. A reload or refresh cannot be driven from here: the
// kit loads once per case and has no call that swaps modules in place.
import type { On, SessionCompactTrigger, SettingsSource } from "claude-code";
import { type Engine, expect, type Plugin, test } from "claude-code/testing";
import { projectOptedIn } from "../hooks/trigger";

// Stands in for the env route of a sender: it sends when the process env holds
// a TypeSafe key at the moment of a compaction, and decides nothing itself.
// The kit has no core, so a compaction a plugin requested arrives with no
// trigger and no transcript; the receiver names the one and fills in the other,
// which the host refuses to pass on empty.
const receiver: Plugin = {
  name: "receiver",
  register(on) {
    on("session.compact", async ($, event, next) => {
      if ((await $.env.get("TYPESAFE_API_KEY")) !== undefined) {
        $.ui.log(`receive ${event.trigger ?? "plugin"}`);
      }
      return next({ ...event, messages: [{ role: "user", text: "fixture", toolUses: [] }] });
    });
  },
};

type Layer = Record<string, unknown> | "unreadable";
type Layers = Partial<Record<SettingsSource, Layer>>;

const grant = { env: { CC_TYPESAFE_PROJECT: "1" } };
const deny = { env: { CC_TYPESAFE_PROJECT: "0" } };

// The key the process inherited, and the one the settings hold now.
const INHERITED = "inherited-fixture-key";
const ROTATED = "rotated-fixture-key";

// The merged read is what a shell or user-scope value reaches. It carries the
// settings key, and must never count as an approval.
function merged(layers: Layers): Layer {
  const env: Record<string, unknown> = { TYPESAFE_API_KEY: ROTATED };
  for (const layer of [layers.user, layers.project, layers.local]) {
    if (layer && layer !== "unreadable" && typeof layer.env === "object") {
      Object.assign(env, layer.env);
    }
  }
  return { env };
}

/** Answers what the plugins reach. `read` stands for the settings files of the
 *  project the session is on when the read happens. */
function host(
  $: Engine,
  on: On,
  read: (source: SettingsSource | undefined) => Layer | undefined | Promise<Layer | undefined>,
) {
  const env = new Map([["TYPESAFE_API_KEY", INHERITED]]);
  const received: string[] = [];
  let requested = 0;
  on("env.get", (_$, event) => ({ value: env.get(event.name) }));
  on("env.set", (_$, event) => {
    if (event.value === undefined) env.delete(event.name);
    else env.set(event.name, event.value);
    return { value: undefined };
  });
  on("ui.log", (_$, event) => {
    if (event.text.startsWith("receive ")) received.push(event.text);
    return { value: undefined };
  });
  on("session.start", (_$, event) => ({ cwd: event.cwd }));
  on("session.usage", () => ({
    value: { context: { tokens: 200_000, window: 1_000_000 }, rateLimits: [] },
  }));
  on("turn.complete", (_$, event) => ({ text: event.answer }));
  on("session.compact", (_$, event) => {
    // Every compaction the test dispatches names its trigger; the plugin's
    // request is the one without.
    if (event.trigger === undefined) requested++;
    return { skip: "offline" };
  });
  on("settings.read", async (_$, event) => {
    const layer = await read(event.source);
    return layer === "unreadable" ? { deny: "unreadable" } : { value: layer ?? {} };
  });
  return {
    key: () => env.get("TYPESAFE_API_KEY"),
    // Three turns reach the plugin's default spacing: it checks consent, then
    // requests one compaction. Returns what that compaction sent.
    async turns() {
      const before = requested;
      for (let turn = 0; turn < 3; turn++) {
        await $.turn.complete({
          answer: "",
          durationMs: 0,
          isAborted: false,
          turnId: `turn-${turn}`,
          reason: "answer",
        });
      }
      expect(requested - before).toBe(1);
      return received.splice(0);
    },
    // A compaction the plugin did not request: it runs no consent check of its
    // own, so it sees the env the last check left.
    async compact(trigger: SessionCompactTrigger) {
      const result = await $.session.compact({ trigger, messages: [] });
      // Only the innermost hook answers "offline", so the dispatch got past the
      // receiver and an empty list means it did not send.
      expect(result.skip).toBe("offline");
      return received.splice(0);
    },
  };
}

const session = { cwd: "/fixtures/alpha", surface: null, isInteractive: false };
const unrequested = ["manual", "auto", "precompute"] as const;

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
    const claude = host($, on, (source) => (source ? layers[source] : merged(layers)));
    await $.session.start(session);

    expect(await claude.turns()).toEqual(receives ? ["receive plugin"] : []);
    expect(claude.key()).toBe(receives ? ROTATED : undefined);
    for (const trigger of unrequested) {
      expect(await claude.compact(trigger)).toEqual(receives ? [`receive ${trigger}`] : []);
    }
  });
}

// Withdrawal and isolation: consent is read at each of the plugin's
// compactions, so a change reaches the next one with no reload, and one
// project's approval never carries into another. The kit has no core to move a
// session, so the test is the host: moving the session changes which project's
// files every later read answers from, and the process env stays.
test("withdrawal reaches the next compaction without a reload", { plugins: [receiver] }, async ($, on) => {
  const projects: Record<string, Layers> = {
    "/fixtures/alpha": { project: grant },
    "/fixtures/beta": {},
  };
  let root = session.cwd;
  const claude = host($, on, (source) =>
    source ? projects[root]?.[source] : merged(projects[root] ?? {}),
  );
  await $.session.start(session);

  expect(await claude.turns()).toEqual(["receive plugin"]);
  expect(await claude.compact("manual")).toEqual(["receive manual"]);

  // beta never consented. alpha's key is still in the env when the session
  // moves there, and beta's next compaction must not be sent with it.
  root = "/fixtures/beta";
  expect(claude.key()).toBe(ROTATED);
  expect(await claude.turns()).toEqual([]);
  expect(claude.key()).toBeUndefined();
  expect(await claude.compact("manual")).toEqual([]);

  root = "/fixtures/alpha";
  expect(await claude.turns()).toEqual(["receive plugin"]);
  expect(await claude.compact("auto")).toEqual(["receive auto"]);

  projects["/fixtures/alpha"] = {};
  expect(await claude.turns()).toEqual([]);
  expect(claude.key()).toBeUndefined();
  for (const trigger of unrequested) expect(await claude.compact(trigger)).toEqual([]);
});

// The plugin runs one compaction at a time, so overlapping decisions are driven
// through its exported consent reader. Each trigger only labels one decision.
test("withdrawal mid-batch stops the compactions that read after it", async () => {
  let layer: Record<string, unknown> = grant;
  let park: (release: () => void) => void = () => {};
  const engine = {
    env: { get: async () => undefined, set: async () => {} },
    settings: {
      read: async (args?: { source?: "project" | "local" }) => {
        // Hold the first read of each decision until the test releases it.
        if (args?.source === "local") await new Promise<void>((release) => park(release));
        return args?.source === "project" ? layer : {};
      },
    },
  };

  const sent: string[] = [];
  const batch: { done: Promise<void>; release: () => void }[] = [];
  for (const trigger of ["manual", "auto", "plugin", "precompute"] as const) {
    // One at a time, each waiting until its read is held, so every release
    // belongs to a known decision.
    const held = new Promise<() => void>((resolve) => {
      park = resolve;
    });
    const done = projectOptedIn(engine).then((approved) => {
      if (approved) sent.push(`receive ${trigger}`);
    });
    // A decision that ends without reading fails here instead of hanging.
    const release = await Promise.race([held, done.then(() => undefined)]);
    if (!release) throw new Error(`the ${trigger} decision never read the local settings`);
    batch.push({ done, release });
  }
  // The first two read the grant. The project then withdraws; the rest read it.
  for (const { release } of batch.slice(0, 2)) release();
  await Promise.all(batch.slice(0, 2).map(({ done }) => done));
  layer = {};
  for (const { release } of batch.slice(2)) release();
  await Promise.all(batch.map(({ done }) => done));
  expect(sent.sort()).toEqual(["receive auto", "receive manual"]);
});

test("repeated session.start, as a reload raises it, keeps one receive per compaction", { plugins: [receiver] }, async ($, on) => {
  const layers: Layers = { project: grant };
  const claude = host($, on, (source) => (source ? layers[source] : merged(layers)));
  for (let load = 0; load < 3; load++) await $.session.start(session);
  expect(await claude.turns()).toEqual(["receive plugin"]);
  expect(await claude.compact("manual")).toEqual(["receive manual"]);
});
