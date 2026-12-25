// The per-project TypeSafe opt-in and the install-time disclosure. A key alone
// must never send project-gated data. Drift scoring tests live in drift-fuse.test.ts.

import { afterEach, describe, expect, test } from "bun:test";
import {
  ENGINE_JEV_PROJECT_INSTALL_COMMAND,
  NATIVE_DEFAULT_SUMMARY,
  TYPESAFE_DISCLOSURE,
} from "../src/lib/claude-install-settings.ts";
import {
  CONSENT_ENV_KEY,
  ENGINE_JEV_PLUGIN_ID,
  FAST_JEV_PLUGIN_ID,
  resolveCompactionConsent,
} from "../src/lib/compaction-consent.ts";
import { TYPESAFE_OPT_IN_VAR, typesafeKey, typesafeProjectOptedIn } from "../src/lib/jev.ts";

const saved = {
  key: process.env.TYPESAFE_API_KEY,
  optIn: process.env[TYPESAFE_OPT_IN_VAR],
};

afterEach(() => {
  for (const [name, value] of [
    ["TYPESAFE_API_KEY", saved.key],
    [TYPESAFE_OPT_IN_VAR, saved.optIn],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("typesafeKey — project opt-in", () => {
  test("a key in the environment is withheld until the project opts in", async () => {
    process.env.TYPESAFE_API_KEY = "k";
    delete process.env[TYPESAFE_OPT_IN_VAR];
    expect(await typesafeKey()).toBeUndefined();
    process.env[TYPESAFE_OPT_IN_VAR] = "1";
    expect(await typesafeKey()).toBe("k");
  });

  test("only the value 1 opts in", () => {
    expect(typesafeProjectOptedIn({})).toBe(false);
    for (const value of ["", "0", "true", "yes"]) {
      expect(typesafeProjectOptedIn({ [TYPESAFE_OPT_IN_VAR]: value })).toBe(false);
    }
    expect(typesafeProjectOptedIn({ [TYPESAFE_OPT_IN_VAR]: "1" })).toBe(true);
  });
});

describe("TYPESAFE_DISCLOSURE", () => {
  const text = TYPESAFE_DISCLOSURE.join("\n");

  test("names the recipient, every sender (including legacy payload warning) and the opt-in", () => {
    expect(text).toContain("api.typesafe.ai");
    expect(text).toContain("drift-fuse");
    expect(text).toContain(ENGINE_JEV_PLUGIN_ID);
    expect(text).toContain(FAST_JEV_PLUGIN_ID);
    expect(text).toContain("tool results");
    expect(text).toContain(TYPESAFE_OPT_IN_VAR);
    expect(text).toContain("Touch ID");
  });

  test("says both senders are off at user scope and steers projects to engine-jev", () => {
    expect(text).toContain(
      "Setup never installs engine-jev or legacy fast-jev-compaction and keeps both off in ~/.claude/settings.json.",
    );
    expect(text).toContain(`"${ENGINE_JEV_PLUGIN_ID}": true`);
    expect(text).toContain("compacts natively");
    expect(text).not.toContain(`claude plugin install ${FAST_JEV_PLUGIN_ID}`);
  });
});

// Setup's guidance and setup --status must name the same opt-in: what setup
// tells a project to do resolves to "engine-jev", and the plugin alone stays native.
describe("the opt-in setup describes is the one status reports as engine-jev", () => {
  const userAfterSetup = {
    enabledPlugins: { [FAST_JEV_PLUGIN_ID]: false, [ENGINE_JEV_PLUGIN_ID]: false },
  };
  const enabled = { enabledPlugins: { [ENGINE_JEV_PLUGIN_ID]: true } };

  test("setup names engine-jev project install, Touch ID, the consent variable and drift scoring", () => {
    for (const text of [NATIVE_DEFAULT_SUMMARY, TYPESAFE_DISCLOSURE.join("\n")]) {
      expect(text).toContain(ENGINE_JEV_PROJECT_INSTALL_COMMAND);
      expect(text).toContain(CONSENT_ENV_KEY);
      expect(text).toContain("Touch ID");
      expect(text).toContain("drift scoring");
      expect(text).not.toContain(`claude plugin install ${FAST_JEV_PLUGIN_ID}`);
    }
  });

  test("the install plus the variable is approved (engine-jev)", () => {
    const project = { ...enabled, env: { [CONSENT_ENV_KEY]: "1" } };
    expect(resolveCompactionConsent({ user: userAfterSetup, project, local: null }).kind).toBe(
      "engine-jev",
    );
  });

  test("the plugin alone stays native", () => {
    expect(
      resolveCompactionConsent({ user: userAfterSetup, project: enabled, local: null }).kind,
    ).toBe("native");
  });
});
