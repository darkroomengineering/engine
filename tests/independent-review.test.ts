import { afterAll, beforeAll, expect, test } from "bun:test";
import { link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "../src/lib/schema.ts";
import { envWithoutPath, prependTestPath } from "./support/portable-process.ts";

const CLI = resolve(import.meta.dir, "../src/scripts/independent-review.ts");
const AUDIT_CLI = resolve(import.meta.dir, "../src/scripts/audit-route.ts");
const traceEntry = z.object({
  name: z.string(),
  args: z.array(z.string()),
  input: z.string(),
  cwd: z.string(),
  nested: z.literal("1"),
});
type TraceEntry = z.infer<typeof traceEntry>;

function firstCall(trace: TraceEntry[]): TraceEntry {
  const call = trace.at(0);
  if (!call) throw new Error("Expected a provider invocation.");
  return call;
}

// Windows batch wrappers cannot carry the bridge's JSON arguments verbatim.
let bin: string;
beforeAll(async () => {
  bin = await mkdtemp(join(tmpdir(), "cc-review-providers-"));
  const source = join(bin, "model.js");
  const suffix = process.platform === "win32" ? ".exe" : "";
  const executable = join(bin, `agy${suffix}`);
  await writeFile(
    source,
    `import { appendFileSync, copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const name = basename(process.execPath, ".exe");
const args = process.argv.slice(2);

const defaults = {
  claude: { mode: "verified", email: "claude-default@example.invalid", accountId: "acct-claude-1" },
  codex: {
    mode: "verified",
    email: "codex-default@example.invalid",
    accountId: "acct-codex-1",
    type: "chatgpt",
    planType: "pro",
  },
  agy: { mode: "verified", email: "agy-default@example.invalid", accountId: "acct-agy-1" },
};

function readState() {
  const statePath = process.env.PROVIDER_ACCOUNT_STATE;
  if (statePath && existsSync(statePath)) {
    try {
      return JSON.parse(readFileSync(statePath, "utf8"));
    } catch {}
  }
  return {};
}

function providerConfig() {
  const state = readState();
  return { ...defaults[name], ...(state[name] ?? {}) };
}

if (name === "codex" && args[0] === "login") process.exit(0);

if (name === "claude" && args[0] === "auth" && args[1] === "status") {
  const cfg = providerConfig();
  if (cfg.mode === "hang") await new Promise(() => {});
  if (cfg.rawStdout !== undefined) {
    console.log(cfg.rawStdout);
    process.exit(cfg.exitCode ?? 0);
  }
  if (cfg.mode === "unauthenticated") {
    console.log(JSON.stringify({ loggedIn: false }));
    process.exit(cfg.exitCode ?? 0);
  }
  if (cfg.mode === "unverifiable") {
    console.log(JSON.stringify({ loggedIn: true }));
    process.exit(cfg.exitCode ?? 0);
  }
  console.log(
    JSON.stringify({
      loggedIn: true,
      email: cfg.email,
      accountId: cfg.accountId,
      orgId: cfg.orgId,
    }),
  );
  process.exit(cfg.exitCode ?? 0);
}

if (name === "codex" && args[0] === "app-server") {
  const cfg = providerConfig();
  if (cfg.mode === "hang") await new Promise(() => {});
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buf += decoder.decode(chunk.value, { stream: true });
    let nl = buf.indexOf("\\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "codex-stub" } }) + "\\n",
          );
        } else if (msg.method === "account/read") {
          const account =
            "accountOverride" in cfg
              ? cfg.accountOverride
              : cfg.mode === "unauthenticated"
                ? null
                : cfg.mode === "unverifiable"
                  ? { type: "apiKey" }
                  : {
                      type: cfg.type ?? "chatgpt",
                      email: cfg.email,
                      accountId: cfg.accountId,
                      orgId: cfg.orgId,
                      planType: cfg.planType,
                    };
          process.stdout.write(
            JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { account } }) + "\\n",
          );
          await new Promise(() => {});
        }
      }
      nl = buf.indexOf("\\n");
    }
  }
  process.exit(0);
}

if (name === "agy" && args[0] === "login" && args[1] === "--status") {
  const cfg = providerConfig();
  if (cfg.mode === "hang") await new Promise(() => {});
  if (cfg.rawStdout !== undefined) {
    console.log(cfg.rawStdout);
    process.exit(cfg.exitCode ?? 0);
  }
  if (cfg.mode === "unauthenticated") {
    console.log("Not logged in");
    process.exit(cfg.exitCode ?? 1);
  }
  if (cfg.mode === "unverifiable") {
    console.log("Logged in");
    process.exit(cfg.exitCode ?? 0);
  }
  if (cfg.format === "kv") {
    console.log(\`Logged in\\nEmail: \${cfg.email}\\nAccount ID: \${cfg.accountId}\`);
    process.exit(cfg.exitCode ?? 0);
  }
  console.log(
    JSON.stringify({
      loggedIn: true,
      email: cfg.email,
      accountId: cfg.accountId,
      orgId: cfg.orgId,
    }),
  );
  process.exit(cfg.exitCode ?? 0);
}

const input = await Bun.stdin.text();
appendFileSync(process.env.REVIEW_TRACE, JSON.stringify({
  name, args, input, cwd: process.cwd(), nested: process.env.CC_SETTINGS_INDEPENDENT_REVIEW,
}) + "\\n");

const cfg = providerConfig();
if (cfg.snapshotVerdictFrom && cfg.snapshotVerdictTo && existsSync(cfg.snapshotVerdictFrom)) {
  copyFileSync(cfg.snapshotVerdictFrom, cfg.snapshotVerdictTo);
}
if (cfg.afterExecState && process.env.PROVIDER_ACCOUNT_STATE) {
  writeFileSync(process.env.PROVIDER_ACCOUNT_STATE, JSON.stringify(cfg.afterExecState));
}

if (name === "agy") {
  if (process.env.GEMINI_REPLY !== undefined) {
    console.log(process.env.GEMINI_REPLY);
  } else {
    const modelIndex = args.indexOf("--model");
    const model = modelIndex !== -1 ? args[modelIndex + 1] : "gemini-4-hydrogen-medium";
    console.log(
      [
        JSON.stringify({ event: "init", init: { model, permission_mode: "strict" } }),
        JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Opinion from agy" } }),
      ].join("\\n"),
    );
  }
} else {
  console.log(\`Opinion from \${name}\`);
}
`,
  );
  const build = Bun.spawn(
    [process.execPath, "build", "--compile", source, "--outfile", executable],
    {
      // `bun build --compile` writes a temporary file into its cwd. Outside the
      // repo, concurrent tests that copy the checkout never see it vanish.
      cwd: bin,
      stderr: "inherit",
    },
  );
  if ((await build.exited) !== 0) throw new Error("Failed to build review fixture");
  for (const name of ["claude", "codex"]) await link(executable, join(bin, name + suffix));
}, 30_000);

afterAll(async () => {
  if (bin) await rm(bin, { recursive: true, force: true });
});

// Runs a public audit script in a child whose PATH holds only the provider stubs
// and whose home is `dir`, so no real provider CLI or user state is reachable.
async function auditChild(
  dir: string,
  code: string,
  extraEnv: Record<string, string | undefined> = {},
) {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--eval", code], {
    cwd: resolve(import.meta.dir, ".."),
    env: {
      PATH: bin,
      HOME: dir,
      USERPROFILE: dir,
      TMPDIR: dir,
      TEMP: dir,
      TMP: dir,
      CC_SETTINGS_HOME: dir,
      REVIEW_TRACE: join(dir, "trace.jsonl"),
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
  });
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  expect(exit, stderr).toBe(0);
  return { stdout: stdout.trim(), launched: await Bun.file(join(dir, "trace.jsonl")).exists() };
}

const AUDIT_PROVIDERS = [
  ["codex", "gpt-6.3-astra"],
  ["claude", "claude-opus-5-6"],
  ["agy", "gemini-4-hydrogen-medium"],
] as const;

// Shared by the child scripts: an approved route whose policy `profile` the caller picks.
const AUDIT_FIXTURE = (harness: string, model: string) => `
  import { runPublicAudit } from "./src/scripts/audit-route.ts";
  const available = [{ harness: ${JSON.stringify(harness)}, account: "current", models: [${JSON.stringify(model)}] }];
  const route = (profile) => ({
    project: "demo", performance: false, available,
    evidenceSha256: Bun.SHA256.hash("fixture", "hex"),
    policy: { project: "demo", revision: "r7", expiresAt: Number.MAX_SAFE_INTEGER, allowed: available, profile },
  });
`;

test.each([
  ["codex", "gpt-6.3-astra"],
  ["claude", "claude-opus-5-6"],
] as const)(
  "public audit still reaches a single approved %s harness while approval stands",
  async (harness, model) => {
    const dir = await mkdtemp(join(tmpdir(), "cc-public-"));
    try {
      const code = `
        ${AUDIT_FIXTURE(harness, model)}
        const result = await runPublicAudit("demo", "r7", async () => route("approved-cloud"), async () => "fixture");
        console.log(JSON.stringify(result.report));
      `;
      const { stdout, launched } = await auditChild(dir, code);
      expect(launched).toBe(true);
      expect(JSON.parse(stdout)).toBe(`Opinion from ${harness}`);
      const trace = (await readFile(join(dir, "trace.jsonl"), "utf8")).trim().split("\n");
      expect(trace).toHaveLength(1);
      expect(traceEntry.parse(JSON.parse(trace[0] ?? "")).input).toContain("fixture");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.each(AUDIT_PROVIDERS)(
  "public audit stops on withdrawal during %s setup",
  async (harness, model) => {
    const dir = await mkdtemp(join(tmpdir(), "cc-public-"));
    try {
      // Withdraw only once the real bridge has prepared its isolated context or login verdict.
      const code = `
        import { existsSync, readdirSync } from "node:fs";
        import { join } from "node:path";
        ${AUDIT_FIXTURE(harness, model)}
        const home = process.env.CC_SETTINGS_HOME;
        function prepared() {
          if (${JSON.stringify(harness)} === "codex") return existsSync(join(home, "tmp", "codex-verdict.json"));
          const dir = readdirSync(home).find(name => name.startsWith("engine-audit-"));
          if (!dir || ${JSON.stringify(harness)} === "claude") return Boolean(dir);
          return existsSync(join(home, dir, ".agents", "agents", "darkroom-independent-review.md"));
        }
        try {
          await runPublicAudit("demo", "r7", async () => route(prepared() ? "disabled" : "approved-cloud"), async () => "fixture");
        } catch (error) {
          console.log(error.message);
        }
      `;
      const { stdout, launched } = await auditChild(dir, code);
      expect(launched).toBe(false);
      expect(stdout).toBe("Unavailable route");
      expect((await readdir(dir)).filter((name) => name.startsWith("engine-audit-"))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.each(AUDIT_PROVIDERS)(
  "public audit never delivers the prompt to %s when approval is withdrawn at launch",
  async (harness, model) => {
    const dir = await mkdtemp(join(tmpdir(), "cc-public-"));
    try {
      // A fresh "available" verdict skips the login probe, so only a launch could change it.
      const verdict = join(dir, "tmp", "codex-verdict.json");
      const seeded = `${JSON.stringify({ state: "available", checkedAt: new Date().toISOString() })}\n`;
      await mkdir(join(dir, "tmp"));
      await writeFile(verdict, seeded);
      // Reads 1 and 2 are the plan and the pre-send check; read 3 is the launch recheck.
      const code = `
        ${AUDIT_FIXTURE(harness, model)}
        let reads = 0;
        try {
          await runPublicAudit("demo", "r7", async () => route(++reads < 3 ? "approved-cloud" : "disabled"), async () => "fixture");
        } catch (error) {
          console.log(JSON.stringify({ message: error.message, reads }));
        }
      `;
      const { stdout, launched } = await auditChild(dir, code);
      expect(JSON.parse(stdout)).toEqual({ message: "Unavailable route", reads: 3 });
      expect(launched).toBe(false);
      expect(await readFile(verdict, "utf8")).toBe(seeded);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.each(AUDIT_PROVIDERS)(
  "public audit never delivers the prompt to %s when the approval file is deleted at launch",
  async (harness, model) => {
    const dir = await mkdtemp(join(tmpdir(), "cc-public-"));
    try {
      // A missing file raises ENOENT, which Codex's failure handling would record as
      // "not installed". The denial must leave the seeded verdict untouched.
      const verdict = join(dir, "tmp", "codex-verdict.json");
      const seeded = `${JSON.stringify({ state: "available", checkedAt: new Date().toISOString() })}\n`;
      await mkdir(join(dir, "tmp"));
      await writeFile(verdict, seeded);
      await mkdir(join(dir, ".engine"));
      const code = `
        import { rm } from "node:fs/promises";
        import { join } from "node:path";
        import { readSettings } from "./src/scripts/audit-route.ts";
        ${AUDIT_FIXTURE(harness, model)}
        const engine = join(process.env.CC_SETTINGS_HOME, ".engine");
        const policyFile = join(engine, "public-audit.json");
        await Bun.write(policyFile, JSON.stringify(route("approved-cloud")));
        let reads = 0;
        try {
          await runPublicAudit("demo", "r7", async () => {
            if (++reads === 3) await rm(policyFile);
            return readSettings(engine);
          }, async () => "fixture");
        } catch (error) {
          console.log(JSON.stringify({ code: error.code, reads }));
        }
      `;
      const { stdout, launched } = await auditChild(dir, code);
      expect(JSON.parse(stdout)).toEqual({ code: "ENOENT", reads: 3 });
      expect(launched).toBe(false);
      expect(await readFile(verdict, "utf8")).toBe(seeded);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.each(AUDIT_PROVIDERS)(
  "public audit never delivers the prompt to %s when approval is withdrawn during the capacity read",
  async (harness, model) => {
    const dir = await mkdtemp(join(tmpdir(), "cc-public-"));
    try {
      await mkdir(join(dir, ".engine"));
      // The third settings read is the launch recheck. The approval is withdrawn while
      // that read is still loading the separate capacity snapshot.
      const code = `
        import { spyOn } from "bun:test";
        import * as fs from "node:fs/promises";
        import { join } from "node:path";
        import { readSettings } from "./src/scripts/audit-route.ts";
        ${AUDIT_FIXTURE(harness, model)}
        const engine = join(process.env.CC_SETTINGS_HOME, ".engine");
        const policyFile = join(engine, "public-audit.json");
        const snapshot = join(engine, "programa-capacity.json");
        const write = (profile) =>
          Bun.write(policyFile, JSON.stringify({ ...route(profile), capacitySource: "programa" }));
        await Bun.write(snapshot, JSON.stringify({ capacity: [] }));
        await write("approved-cloud");
        let reads = 0;
        let snapshotReads = 0;
        const open = fs.open;
        spyOn(fs, "open").mockImplementation(async (file, ...args) => {
          if (file === snapshot && ++snapshotReads === 3) await write("disabled");
          return open(file, ...args);
        });
        try {
          await runPublicAudit("demo", "r7", () => { reads++; return readSettings(engine); }, async () => "fixture");
        } catch (error) {
          console.log(JSON.stringify({ message: error.message, reads, snapshotReads }));
        }
      `;
      const { stdout, launched } = await auditChild(dir, code);
      expect(JSON.parse(stdout)).toEqual({
        message: "Settings changed",
        reads: 3,
        snapshotReads: 3,
      });
      expect(launched).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.each([
  ["codex", "codex"],
  ["claude", "claude"],
  ["gemini", "agy"],
] as const)(
  "stand-in accounts on %s yield distinct opaque fingerprints with zero identifier leakage",
  async (provider, binKey) => {
    const dir = await mkdtemp(join(tmpdir(), "cc-account-probe-"));
    try {
      const stateFile = join(dir, "accounts.json");
      const verdict = join(dir, "tmp", "codex-verdict.json");
      const seeded = `${JSON.stringify({ state: "available", checkedAt: new Date().toISOString() })}\n`;
      await mkdir(join(dir, "tmp"));
      await writeFile(verdict, seeded);
      const code = `
        import { randomBytes } from "node:crypto";
        import { writeFileSync } from "node:fs";
        import { probeProviderAccount } from "./src/lib/audit-account.ts";
        const stateFile = process.env.PROVIDER_ACCOUNT_STATE;
        const key = randomBytes(32);
        writeFileSync(stateFile, JSON.stringify({
          [${JSON.stringify(binKey)}]: {
            mode: "verified",
            email: "alpha-secret@tenant-a.invalid",
            accountId: "acct-alpha-111",
            orgId: "org-alpha-222",
            format: ${JSON.stringify(binKey)} === "agy" ? "kv" : undefined,
          },
        }));
        const first = await probeProviderAccount(${JSON.stringify(provider)}, { key });
        writeFileSync(stateFile, JSON.stringify({
          [${JSON.stringify(binKey)}]: {
            mode: "verified",
            email: "beta-secret@tenant-b.invalid",
            accountId: "acct-beta-333",
            orgId: "org-beta-444",
          },
        }));
        const second = await probeProviderAccount(${JSON.stringify(provider)}, { key });
        console.log(JSON.stringify({ first, second }));
      `;
      const { stdout, launched } = await auditChild(dir, code, {
        PROVIDER_ACCOUNT_STATE: stateFile,
      });
      expect(launched).toBe(false);
      expect(await readFile(verdict, "utf8")).toBe(seeded);
      const { first, second } = JSON.parse(stdout);
      expect(first.status).toBe("verified");
      expect(second.status).toBe("verified");
      expect(first.provider).toBe(provider);
      expect(second.provider).toBe(provider);
      expect(first.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(second.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(first.fingerprint).not.toBe(second.fingerprint);
      expect(stdout).not.toMatch(
        /alpha-secret|beta-secret|tenant-a|tenant-b|acct-alpha-111|acct-beta-333|org-alpha-222|org-beta-444/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test("3-stage audit blocks synthesis before spawn when director account switches after stage 2", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cc-account-switch-3stage-"));
  try {
    const stateFile = join(dir, "accounts.json");
    const verdict = join(dir, "tmp", "codex-verdict.json");
    const verdictAfterStage2 = join(dir, "verdict-after-stage2.json");
    const seeded = `${JSON.stringify({ state: "available", checkedAt: new Date().toISOString() })}\n`;
    await mkdir(join(dir, "tmp"));
    await writeFile(verdict, seeded);
    await writeFile(
      stateFile,
      JSON.stringify({
        codex: {
          mode: "verified",
          email: "director-one@tenant.invalid",
          accountId: "acct-director-1",
        },
        agy: {
          mode: "verified",
          email: "perf-one@tenant.invalid",
          accountId: "acct-perf-1",
          snapshotVerdictFrom: verdict,
          snapshotVerdictTo: verdictAfterStage2,
          afterExecState: {
            codex: {
              mode: "verified",
              email: "director-two@tenant.invalid",
              accountId: "acct-director-2",
            },
            agy: {
              mode: "verified",
              email: "perf-one@tenant.invalid",
              accountId: "acct-perf-1",
            },
          },
        },
      }),
    );
    const code = `
        import { AuditAccountError } from "./src/lib/audit-account.ts";
        import { runPublicAudit } from "./src/scripts/audit-route.ts";
        const available = [
          { harness: "codex", account: "current", models: ["gpt-6.3-astra"] },
          { harness: "agy", account: "current", models: ["gemini-4-neon-high"] },
        ];
        const settings = {
          project: "demo",
          performance: true,
          available,
          evidenceSha256: Bun.SHA256.hash("fixture", "hex"),
          policy: {
            project: "demo",
            revision: "r7",
            profile: "approved-cloud",
            expiresAt: Number.MAX_SAFE_INTEGER,
            allowed: available,
          },
        };
        try {
          await runPublicAudit("demo", "r7", async () => settings, async () => "fixture");
        } catch (error) {
          console.log(JSON.stringify({
            isAccountError: error instanceof AuditAccountError,
            code: error instanceof AuditAccountError ? error.code : null,
            provider: error instanceof AuditAccountError ? error.provider : null,
            message: error.message,
          }));
        }
      `;
    const { stdout, launched } = await auditChild(dir, code, {
      PROVIDER_ACCOUNT_STATE: stateFile,
    });
    expect(launched).toBe(true);
    const result = JSON.parse(stdout);
    expect(result).toMatchObject({
      isAccountError: true,
      code: "account-changed",
      provider: "codex",
    });
    expect(result.message).not.toMatch(/director-one|director-two|acct-director/);
    const trace = (await readFile(join(dir, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => traceEntry.parse(JSON.parse(line)));
    expect(trace.map((entry) => entry.name)).toEqual(["codex", "agy"]);
    expect(await readFile(verdict, "utf8")).toBe(await readFile(verdictAfterStage2, "utf8"));
    expect(JSON.parse(await readFile(verdict, "utf8")).state).toBe("available");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

test.each(AUDIT_PROVIDERS)(
  "pre-spawn account switch right before stage 1 %s launch leaves zero trace entries",
  async (harness, model) => {
    const dir = await mkdtemp(join(tmpdir(), "cc-account-race-"));
    try {
      const stateFile = join(dir, "accounts.json");
      const verdict = join(dir, "tmp", "codex-verdict.json");
      const seeded = `${JSON.stringify({ state: "available", checkedAt: new Date().toISOString() })}\n`;
      await mkdir(join(dir, "tmp"));
      await writeFile(verdict, seeded);
      await writeFile(
        stateFile,
        JSON.stringify({
          [harness]: {
            mode: "verified",
            email: "before-launch@tenant.invalid",
            accountId: "acct-before-1",
          },
        }),
      );
      // Reads 1 and 2 are plan and pre-send; read 3 runs inside beforeSend right before Bun.spawn.
      const code = `
        import { writeFileSync } from "node:fs";
        import { AuditAccountError } from "./src/lib/audit-account.ts";
        ${AUDIT_FIXTURE(harness, model)}
        let reads = 0;
        try {
          await runPublicAudit("demo", "r7", async () => {
            if (++reads === 3) {
              writeFileSync(process.env.PROVIDER_ACCOUNT_STATE, JSON.stringify({
                [${JSON.stringify(harness)}]: {
                  mode: "verified",
                  email: "swapped-at-launch@tenant.invalid",
                  accountId: "acct-swapped-2",
                },
              }));
            }
            return route("approved-cloud");
          }, async () => "fixture");
        } catch (error) {
          console.log(JSON.stringify({
            isAccountError: error instanceof AuditAccountError,
            code: error instanceof AuditAccountError ? error.code : null,
            message: error.message,
            reads,
          }));
        }
      `;
      const { stdout, launched } = await auditChild(dir, code, {
        PROVIDER_ACCOUNT_STATE: stateFile,
      });
      const result = JSON.parse(stdout);
      expect(result).toMatchObject({ isAccountError: true, code: "account-changed", reads: 3 });
      expect(result.message).not.toMatch(
        /before-launch|swapped-at-launch|acct-before|acct-swapped/,
      );
      expect(launched).toBe(false);
      expect(await readFile(verdict, "utf8")).toBe(seeded);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.each(AUDIT_PROVIDERS)(
  "unverifiable %s CLI blocks --run-public with clear limitation while previews remain usable",
  async (harness, model) => {
    const dir = await mkdtemp(join(tmpdir(), "cc-account-unverifiable-"));
    try {
      const stateFile = join(dir, "accounts.json");
      const traceFile = join(dir, "trace.jsonl");
      const available = [{ harness, account: "current", models: [model] }];
      const settings = {
        project: "demo",
        performance: false,
        available,
        evidenceSha256: Bun.SHA256.hash("fixture", "hex"),
        policy: {
          project: "demo",
          revision: "r7",
          profile: "approved-cloud",
          expiresAt: Number.MAX_SAFE_INTEGER,
          allowed: available,
        },
      };
      await mkdir(join(dir, ".engine"));
      await writeFile(join(dir, ".engine", "public-audit.json"), JSON.stringify(settings));
      await writeFile(stateFile, JSON.stringify({ [harness]: { mode: "unverifiable" } }));

      const env = {
        PATH: bin,
        HOME: dir,
        USERPROFILE: dir,
        TMPDIR: dir,
        TEMP: dir,
        TMP: dir,
        CC_SETTINGS_HOME: dir,
        REVIEW_TRACE: traceFile,
        PROVIDER_ACCOUNT_STATE: stateFile,
      };
      const runCli = async (args: string[], stdin: string) => {
        const proc = Bun.spawn([process.execPath, "--no-env-file", AUDIT_CLI, ...args], {
          cwd: resolve(import.meta.dir, ".."),
          env,
          stdin: new Blob([stdin]),
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15_000,
        });
        const [exit, stdout, stderr] = await Promise.all([
          proc.exited,
          proc.stdout.text(),
          proc.stderr.text(),
        ]);
        return { exit, stdout, stderr };
      };

      const run = await runCli(["--run-public", "demo", "r7"], "fixture");
      expect(run.exit).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(
        `The installed ${harness} CLI cannot prove which account is signed in.`,
      );
      expect(run.stderr).toContain("--preview-public");
      expect(run.stderr).toContain("--explain");
      expect(await Bun.file(traceFile).exists()).toBe(false);

      const previewRes = await runCli(["--preview-public", "demo", "r7"], "");
      expect(previewRes.exit, previewRes.stderr).toBe(0);
      expect(JSON.parse(previewRes.stdout).director.model).toBe(model);

      const explainRes = await runCli(["--explain", "demo", "r7"], "");
      expect(explainRes.exit, explainRes.stderr).toBe(0);
      expect(JSON.parse(explainRes.stdout).outcome).toBe("review");
      expect(await Bun.file(traceFile).exists()).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test.each([
  ["codex", "codex", "gpt-6.3-astra"],
  ["claude", "claude", "claude-opus-5-6"],
  ["gemini", "agy", "gemini-4-hydrogen-medium"],
] as const)(
  "signed-out and hung %s stand-in probes kill cleanly and block launch",
  async (provider, harness, model) => {
    const dir = await mkdtemp(join(tmpdir(), "cc-account-fail-"));
    try {
      const stateFile = join(dir, "accounts.json");
      await writeFile(stateFile, JSON.stringify({ [harness]: { mode: "unauthenticated" } }));
      const signedOutCode = `
        import { AuditAccountError } from "./src/lib/audit-account.ts";
        ${AUDIT_FIXTURE(harness, model)}
        try {
          await runPublicAudit("demo", "r7", async () => route("approved-cloud"), async () => "fixture");
        } catch (error) {
          console.log(JSON.stringify({
            isAccountError: error instanceof AuditAccountError,
            code: error instanceof AuditAccountError ? error.code : null,
            provider: error instanceof AuditAccountError ? error.provider : null,
          }));
        }
      `;
      const signedOut = await auditChild(dir, signedOutCode, {
        PROVIDER_ACCOUNT_STATE: stateFile,
      });
      expect(JSON.parse(signedOut.stdout)).toEqual({
        isAccountError: true,
        code: "unauthenticated",
        provider,
      });
      expect(signedOut.launched).toBe(false);

      await writeFile(stateFile, JSON.stringify({ [harness]: { mode: "hang" } }));
      const hungCode = `
        import { AuditAccountError, probeProviderAccount } from "./src/lib/audit-account.ts";
        ${AUDIT_FIXTURE(harness, model)}
        const started = Date.now();
        let caught = null;
        try {
          await runPublicAudit(
            "demo",
            "r7",
            async () => route("approved-cloud"),
            async () => "fixture",
            undefined,
            (p, key) => probeProviderAccount(p, { key, timeoutMs: 250 }),
          );
        } catch (error) {
          caught = {
            isAccountError: error instanceof AuditAccountError,
            code: error instanceof AuditAccountError ? error.code : null,
            provider: error instanceof AuditAccountError ? error.provider : null,
            elapsedMs: Date.now() - started,
          };
        }
        console.log(JSON.stringify(caught));
      `;
      const hung = await auditChild(dir, hungCode, { PROVIDER_ACCOUNT_STATE: stateFile });
      const hungResult = JSON.parse(hung.stdout);
      expect(hungResult).toMatchObject({
        isAccountError: true,
        code: "unverifiable",
        provider,
      });
      expect(hungResult.elapsedMs).toBeLessThan(4_000);
      expect(hung.launched).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

test("org-only and project-only identities are unverifiable; agy status lines and non-zero exits are enforced", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cc-account-edge-cases-"));
  try {
    const stateFile = join(dir, "accounts.json");
    const code = `
      import { randomBytes } from "node:crypto";
      import { writeFileSync } from "node:fs";
      import { probeProviderAccount } from "./src/lib/audit-account.ts";
      const stateFile = process.env.PROVIDER_ACCOUNT_STATE;
      const key = randomBytes(32);

      async function runCase(provider, state) {
        writeFileSync(stateFile, JSON.stringify(state));
        return probeProviderAccount(provider, { key });
      }

      const claudeOrgOnly = await runCase("claude", {
        claude: { rawStdout: JSON.stringify({ loggedIn: true, orgId: "org-1" }), exitCode: 0 },
      });
      const codexOrgOnly = await runCase("codex", {
        codex: { accountOverride: { type: "chatgpt", orgId: "org-1" } },
      });
      const agyProjectOnly = await runCase("gemini", {
        agy: { rawStdout: JSON.stringify({ loggedIn: true, projectId: "proj-1" }), exitCode: 0 },
      });
      const agyLoggedInAs = await runCase("gemini", {
        agy: { rawStdout: "Logged in as: synthetic@example.test", exitCode: 0 },
      });
      const agyStatusSpaced = await runCase("gemini", {
        agy: { rawStdout: "Status: Logged in\\nEmail: synthetic@example.test", exitCode: 0 },
      });
      const agyStatusNoUser = await runCase("gemini", {
        agy: { rawStdout: "Status: Logged in\\nProject ID: proj-1", exitCode: 0 },
      });
      const agyNonZeroLoggedIn = await runCase("gemini", {
        agy: {
          rawStdout: JSON.stringify({ loggedIn: true, email: "synthetic@example.test" }),
          exitCode: 1,
        },
      });
      const agyNonZeroLoggedOut = await runCase("gemini", {
        agy: { rawStdout: JSON.stringify({ loggedIn: false }), exitCode: 1 },
      });
      const claudeNonZeroLoggedIn = await runCase("claude", {
        claude: {
          rawStdout: JSON.stringify({ loggedIn: true, email: "synthetic@example.test" }),
          exitCode: 1,
        },
      });
      const claudeNonZeroLoggedOut = await runCase("claude", {
        claude: { rawStdout: JSON.stringify({ loggedIn: false }), exitCode: 1 },
      });

      console.log(JSON.stringify({
        claudeOrgOnly,
        codexOrgOnly,
        agyProjectOnly,
        agyLoggedInAs,
        agyStatusSpaced,
        agyStatusNoUser,
        agyNonZeroLoggedIn,
        agyNonZeroLoggedOut,
        claudeNonZeroLoggedIn,
        claudeNonZeroLoggedOut,
      }));
    `;
    const { stdout, launched } = await auditChild(dir, code, {
      PROVIDER_ACCOUNT_STATE: stateFile,
    });
    expect(launched).toBe(false);
    const results = JSON.parse(stdout);
    expect(results.claudeOrgOnly.status).toBe("unverifiable");
    expect(results.codexOrgOnly.status).toBe("unverifiable");
    expect(results.agyProjectOnly.status).toBe("unverifiable");
    expect(results.agyLoggedInAs.status).toBe("verified");
    expect(results.agyStatusSpaced.status).toBe("verified");
    expect(results.agyLoggedInAs.fingerprint).toBe(results.agyStatusSpaced.fingerprint);
    expect(results.agyStatusNoUser.status).toBe("unverifiable");
    expect(results.agyNonZeroLoggedIn.status).toBe("unverifiable");
    expect(results.agyNonZeroLoggedOut.status).toBe("unauthenticated");
    expect(results.claudeNonZeroLoggedIn.status).toBe("unverifiable");
    expect(results.claudeNonZeroLoggedOut.status).toBe("unauthenticated");
    expect(stdout).not.toContain("synthetic@example.test");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

async function fixture(
  args: string[],
  options: {
    geminiReply?: string;
    repo?: boolean;
    nested?: boolean;
    host?: "claude" | "codex";
    dotenv?: "staged" | "unstaged" | "committed" | "renamed" | "example";
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "cc-independent-review-"));
  try {
    const traceFile = join(dir, "trace.jsonl");
    const env = {
      ...envWithoutPath(),
      PATH: prependTestPath(bin),
      HOME: dir,
      USERPROFILE: dir,
      CLAUDECODE: options.host === "claude" ? "1" : undefined,
      CODEX_SANDBOX: undefined,
      CODEX_THREAD_ID: options.host === "codex" ? "fixture" : undefined,
      CODEX_SANDBOX_NETWORK_DISABLED: undefined,
      CC_SETTINGS_HOME: dir,
      CC_SETTINGS_INDEPENDENT_REVIEW: options.nested ? "1" : undefined,
      REVIEW_TRACE: traceFile,
      AGY_REVIEW_MODEL: undefined,
      GEMINI_REPLY:
        options.geminiReply ??
        [
          JSON.stringify({
            event: "init",
            init: { model: "gemini-4-hydrogen-medium", permission_mode: "strict" },
          }),
          JSON.stringify({
            event: "result",
            result: { status: "SUCCESS", response: "Gemini reply" },
          }),
        ].join("\n"),
    };
    async function git(...command: string[]) {
      const proc = Bun.spawn(["git", ...command], {
        cwd: dir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      if ((await proc.exited) !== 0) throw new Error(stderr);
      return stdout.trim();
    }
    if (options.repo) {
      await git("init", "-q");
      await writeFile(join(dir, "tracked.txt"), "staged example\n");
      await git("add", "--", "tracked.txt");
      const blob = await git("hash-object", "tracked.txt");
      await git("update-ref", "refs/tags/blob-ref", blob);
      await writeFile(join(dir, "tracked.txt"), "unstaged example\n");
      await writeFile(join(dir, "untracked.txt"), "private untracked example\n");
      if (options.dotenv) {
        const commit = (subject: string) =>
          git(
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.org",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            subject,
          );
        await commit("base");
        await git("branch", "base-ref");
        const folder = "nested config";
        await mkdir(join(dir, folder));
        const name = options.dotenv === "example" ? ".env.example" : ".env.local";
        const path = `${folder}/${name}`;
        await writeFile(
          join(dir, path),
          "DATABASE_URL=postgres://fixture:fake@localhost/synthetic\n",
        );
        await git("add", "-f", "--", path);
        if (options.dotenv === "unstaged" || options.dotenv === "renamed") {
          await commit("fixture dotenv");
          if (options.dotenv === "renamed") {
            await git("mv", "--", path, "ordinary.txt");
          } else {
            await writeFile(join(dir, path), "CONFIG=fixture update\n");
          }
        } else if (options.dotenv === "committed") {
          await commit("fixture dotenv");
        }
      }
    }
    const proc = Bun.spawn([process.execPath, "--no-env-file", CLI, ...args], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const trace = await readFile(traceFile, "utf8").catch(() => "");
    return {
      stdout,
      stderr,
      exit,
      dir,
      trace: trace
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((entry) => traceEntry.parse(JSON.parse(entry))),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("an OpenAI author's advisor is Claude and a Claude author's advisor is read-only Codex", async () => {
  const [claude, codex] = await Promise.all([
    fixture(["ask", "--author", "codex", "--", "question"], { host: "claude" }),
    fixture(["ask", "--author", "claude", "--", "question"], { host: "codex" }),
  ]);
  expect(claude.exit, claude.stderr).toBe(0);
  expect(claude.stdout).toContain("Provider: claude");
  expect(firstCall(claude.trace).args).toEqual(
    expect.arrayContaining(["--permission-mode", "dontAsk", "--tools", "", "--safe-mode"]),
  );
  expect(codex.exit, codex.stderr).toBe(0);
  expect(codex.stdout).toContain("Provider: codex");
  expect(firstCall(codex.trace).args).toEqual(
    expect.arrayContaining([
      "--sandbox",
      "read-only",
      "--ignore-user-config",
      "features.shell_tool=false",
      "gpt-6.3-astra",
    ]),
  );
}, 30_000);

test("an OpenAI author's Gemini review uses an isolated workspace and only sends the selected patch", async () => {
  const result = await fixture(["review", "--author", "codex", "--staged"], { repo: true });
  expect(result.exit, result.stderr).toBe(0);
  expect(result.stdout).toContain("Provider: gemini");
  expect(result.trace).toHaveLength(1);
  const call = firstCall(result.trace);
  expect(call.cwd).not.toBe(result.dir);
  expect(call.args).toEqual(
    expect.arrayContaining(["--model", "gemini-4-hydrogen-medium", "--disable-slash-commands"]),
  );
  const settingsFlag = call.args[call.args.indexOf("--settings") + 1];
  if (!settingsFlag) throw new Error("Expected Antigravity session settings.");
  const settings = JSON.parse(settingsFlag);
  expect(settings.toolPermission).toBe("strict");
  expect(settings.permissions.deny).toEqual(
    expect.arrayContaining(["command(*)", "read_file(*)", "write_file(*)", "mcp(*)"]),
  );
  expect(call.input).toContain("+staged example");
  expect(call.input).not.toContain("unstaged example");
  expect(call.input).not.toContain("private untracked");
  expect(call.args.join(" ")).not.toContain("staged example");
}, 30_000);

test("an invalid answer falls back once, but an explicit provider failure stays explicit", async () => {
  const [fallback, explicit] = await Promise.all([
    fixture(["review", "--author", "codex"], { geminiReply: "bad event", repo: true }),
    fixture(["review", "--author", "codex", "--provider", "gemini"], {
      geminiReply: "bad event",
      repo: true,
    }),
  ]);
  expect(fallback.exit, fallback.stderr).toBe(0);
  expect(fallback.stdout).toContain("Provider: claude");
  expect(fallback.trace.map(({ name }) => name)).toEqual(["agy", "claude"]);
  const geminiPrompt = JSON.parse(firstCall(fallback.trace).input).message.content;
  expect(fallback.trace.at(1)?.input).toBe(geminiPrompt);
  expect(explicit.exit).toBe(1);
  expect(explicit.trace.map(({ name }) => name)).toEqual(["agy"]);
}, 30_000);

test("excludes co-authors and refuses to call a model bridge recursively", async () => {
  const [excluded, nested] = await Promise.all([
    fixture(["ask", "--author", "gemini", "--exclude", "codex", "--", "question"]),
    fixture(["ask", "--author", "gemini", "--", "question"], { nested: true }),
  ]);
  expect(excluded.exit, excluded.stderr).toBe(0);
  expect(excluded.trace.map(({ name }) => name)).toEqual(["claude"]);
  expect(nested.exit).toBe(2);
  expect(nested.trace).toEqual([]);
}, 30_000);

test("redacts recognized credentials before the evidence reaches a model", async () => {
  const syntheticApiKey = ["sk", "test", "fake", "credential"].join("-");
  const syntheticSlackToken = ["xoxb", "FAKE", "SLACK", "TOKEN"].join("-");
  const result = await fixture([
    "ask",
    "--author",
    "codex",
    "--provider",
    "claude",
    "--",
    [
      `Synthetic credentials: API_KEY=${syntheticApiKey} and ${syntheticSlackToken}`,
      "AWS_SECRET_ACCESS_KEY=fake-cloud-credential",
      '{"password": "fake-json-password"}',
    ].join("\n"),
  ]);
  expect(result.exit, result.stderr).toBe(0);
  expect(result.stderr).toContain("Recognized secret patterns were redacted");
  expect(firstCall(result.trace).input).toContain("API_KEY=[redacted]");
  expect(firstCall(result.trace).input).not.toContain(syntheticApiKey);
  expect(firstCall(result.trace).input).not.toContain(syntheticSlackToken);
  expect(firstCall(result.trace).input).toContain("AWS_SECRET_ACCESS_KEY=[redacted]");
  expect(firstCall(result.trace).input).not.toContain("fake-cloud-credential");
  expect(firstCall(result.trace).input).toContain('"password": "[redacted]"');
  expect(firstCall(result.trace).input).not.toContain("fake-json-password");
}, 30_000);

test("blocks the request before launching any model if it contains a private key header", async () => {
  const syntheticKeyHeader = ["-----BEGIN", "EXAMPLE", "PRIVATE KEY-----"].join(" ");
  const result = await fixture([
    "ask",
    "--author",
    "codex",
    "--",
    `Synthetic marker: ${syntheticKeyHeader}`,
  ]);
  expect(result.exit).toBe(1);
  expect(result.stderr).toContain("No provider was called.");
  expect(result.stderr).not.toContain(syntheticKeyHeader);
  expect(result.trace).toEqual([]);
}, 30_000);

test("rejects a Git ref to a blob in commit review scope", async () => {
  const result = await fixture(["review", "--author", "codex", "--commit", "blob-ref"], {
    repo: true,
  });
  expect(result.exit).toBe(1);
  expect(result.stderr).toContain("git rev-parse exited");
  expect(result.trace).toEqual([]);
}, 30_000);

test.each([
  ["staged", ["--staged"]],
  ["unstaged", []],
  ["committed", ["--base", "base-ref"]],
  ["committed", ["--commit", "HEAD"]],
  ["renamed", ["--staged"]],
] as const)("blocks %s dotenv changes before contacting a provider", async (dotenv, scope) => {
  const result = await fixture(["review", "--author", "codex", ...scope], { repo: true, dotenv });
  expect(result.exit).toBe(1);
  expect(result.stderr).toContain("dotenv file");
  expect(result.stderr).not.toContain("postgres://");
  expect(result.trace).toEqual([]);
});

test("allows dotenv templates and redacts recognized credential fields in review input", async () => {
  const result = await fixture(["review", "--author", "codex", "--staged"], {
    repo: true,
    dotenv: "example",
  });
  expect(result.exit, result.stderr).toBe(0);
  expect(firstCall(result.trace).input).toContain("DATABASE_URL=[redacted]");
  expect(firstCall(result.trace).input).not.toContain("postgres://");
});
