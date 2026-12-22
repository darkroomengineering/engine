// Run with claude plugin test plugins/compaction-trigger. Each case loads a
// fresh host. A reload or refresh can report only the changed modules.
import { expect, type Plugin, test } from "claude-code/testing";

const observer: Plugin = {
  name: "observer",
  register(on) {
    let modules: readonly string[] = [];
    on("engine.create", (_$, event, next) => {
      modules = event.plugins;
      return next(event);
    });
    on("session.start", ($, event, next) => {
      $.ui.log(modules.join(","));
      return next(event);
    });
    on("session.compact", ($, event, next) => {
      $.ui.log(`defer ${event.trigger}`);
      return next(event);
    });
  },
};

// A peer may act even if an earlier hook declines to do anything itself.
const receiver: Plugin = {
  name: "receiver",
  register(on) {
    on("session.compact", ($, event, next) => {
      $.ui.log(`receive ${event.trigger}`);
      return next(event);
    });
  },
};

for (const { cwd, plugins, receives } of [
  { cwd: "/fixtures/alpha", plugins: [observer, receiver], receives: true },
  { cwd: "/fixtures/beta", plugins: [observer], receives: false },
]) {
  test(`cold load and compaction dispatch in ${cwd}`, { plugins }, async ($, on) => {
    const reports: string[] = [];
    on("ui.log", (_$, event) => {
      reports.push(event.text);
      return { value: undefined };
    });
    on("session.start", (_$, event) => ({ cwd: event.cwd }));
    on("session.compact", () => ({ skip: "offline" }));

    await $.session.start({ cwd, surface: null, isInteractive: false });
    const loaded = reports.shift()?.split(",").sort();
    // The host registers the test's own hooks as the innermost module.
    expect(loaded).toEqual(["compaction-trigger", "test", ...plugins.map((p) => p.name)].sort());

    for (const trigger of ["manual", "auto", "plugin", "precompute"] as const) {
      const result = await $.session.compact({ trigger, messages: [] });
      expect(result.skip).toBe("offline");
      const expected = [`defer ${trigger}`];
      if (receives) expected.push(`receive ${trigger}`);
      expect(reports.splice(0)).toEqual(expected);
    }
  });
}
