# Engine audit routing

Use the [audit CLI](../src/scripts/audit-route.ts) from an Engine checkout with Bun and the repository dependencies installed. **Preview stays local.** Only `--run-public` and `--run-private` make provider calls. `--run-public` accepts approved public evidence (`approved-cloud`); `--run-private` requires an active `restricted` PostgreSQL ledger approval in `DARKROOM_PG_CONN_STRING` before reading `~/.engine/private-audit.json` or evidence. Keep credentials out of both examples.

## Preview available tools

Pass a JSON object on standard input. You supply the allowed, available and optionally exhausted tools. This quick preview does no discovery, quota lookup or project authorization.

```sh
printf '%s\n' '{"performance":true,"allowed":["codex","agy","claude"],"available":["codex","agy"]}' |
  bun --no-env-file src/scripts/audit-route.ts
```

Expect `gpt-6.3-astra` as director and synthesizer and `gemini-4-neon-high` for performance. Set `performance` to `false` to omit the specialist.

| Role | Default preference in the [router](../src/lib/audit-routing.ts) |
| --- | --- |
| Direction and synthesis | Codex Astra, Claude Opus, Antigravity Hydrogen |
| Performance investigation | Antigravity Neon High, Codex Sol, Claude Sonnet |

## Prepare a public example

The following shell examples use synthetic data. Review the literal packet first. Only create this approval if the example can go to both signed-in accounts and those models are available. The CLI trusts this file for policy approval and cannot check that the contents are public. Named seats stay `preview-only`. The operator still confirms which account is signed in: before `--run-public` launches a provider for a `current` seat, Engine verifies that the installed CLI proves an active user identity and binds the run to an ephemeral per-run fingerprint (never exported or compared across runs) so any mid-run account change stops handoff.

```sh
packet() {
  printf '%s\n' 'Synthetic example. A 60 Hz animation has a 22 ms frame on a trace with 15 ms of layout. What should we measure next?'
}
packet | bun --no-env-file -e '
  import { mkdirSync, writeFileSync } from "node:fs"
  import { homedir } from "node:os"
  import { join } from "node:path"
  const dir = join(homedir(), ".engine")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const available = [
    { harness: "codex", account: "current", models: ["gpt-6.3-astra"] },
    { harness: "agy", account: "current", models: ["gemini-4-neon-high"] }
  ]
  const settings = {
    project: "public-demo", performance: true, available,
    policy: {
      project: "public-demo", revision: "demo-1", profile: "approved-cloud",
      expiresAt: Date.now() + 900000, allowed: available
    },
    evidenceSha256: Bun.SHA256.hash(await Bun.stdin.text(), "hex")
  }
  writeFileSync(join(dir, "public-audit.json"), JSON.stringify(settings, null, 2),
    { flag: "wx", mode: 0o600 })
'
```

This creates `~/.engine/public-audit.json` with a 15-minute expiration and refuses to overwrite existing settings. Stop if creation fails. Use a regular file and directory without symlinks. The lowercase SHA-256 digest binds the exact UTF-8 packet, including its final newline. Any change requires fresh review and approval.

## Preview the project decision

Read the saved metadata with an expected project and revision. The preview uses the system clock and receives no evidence packet.

```sh
bun --no-env-file src/scripts/audit-route.ts --preview-public public-demo demo-1
```

Check `project`, `revision`, both selections and `blocked`. The example returns the same pair with `unknown` capacity. Denied alternatives are normal. Exit 2 indicates a missing required selection. Invalid input exits 1.

- Project policy and availability must match on tool, account and model. An explicit `requested.director` or `requested.performance` model disables fallback for that role.
- Each role uses only its highest-ranked approved model unless the policy sets `"fallback": true`. Without it, lower-ranked approved models are reported as `denied`, and the role has no selection when its approved model is unavailable or exhausted. An approval with one model per role works the same either way.
- Optional `capacity` entries contain `account`, `pool`, `observedAt` in Unix milliseconds and `remaining` as a percentage. Pools are `codex`, `claude`, `agy-gemini` and `agy-claude`. Fresh positive readings take priority. Fresh zero excludes that account and pool. Readings older than ten minutes are stale. Unknown and stale capacity remain eligible.
- Missing, mismatched, inactive, expired, disabled and local-only policies block selection. Restricted policies, named accounts and Claude hosted through Antigravity can appear in preview. The public runner excludes them.

## Explain a recommendation

Use `--explain` with the same project and expected revision for a local report. With no additional arguments, this option reads a project routing input on stdin, including the fixture clock `now`. It accepts no evidence. The compact preview without this option keeps its usual shape.

```sh
bun --no-env-file src/scripts/audit-route.ts --explain public-demo demo-1
```

Version 1 records the project, policy profile, revision, expiry and snapshot time (`asOf`). Times are Unix milliseconds. Each option lists its stage, tool, model, account, quota pool, last reading and selection status. The director also synthesizes the report. The two stages can share a quota pool. Count its remaining percentage once. Missing readings have null values. Options cover the approved models a stage may use. Without `fallback`, approved models ranked below the first one appear in `blocked` as `denied`, the same reason an unapproved model gets. The `blocked` list explains model-level decisions.

| Outcome | What to do |
| --- | --- |
| `review` | Confirm which accounts each provider CLI has signed in, the policy and the exact public evidence before running the CLI. `--run-public` checks that each installed CLI proves an active user identity, binds an ephemeral per-run fingerprint (never exported or compared across runs), and blocks handoff if identity cannot be proved or changes between pre-launch checks. |
| `preview-only` | The policy, named seat or delegated model requires an executor that can verify it. Named accounts (`account` other than `current`) remain `preview-only`. |
| `manual` | At least one required role lacks a selection. Keep working manually. The CLI exits 2. |

Reports are untrusted snapshots. Never use a saved report as approval or pass it to a provider. They include approved account labels and quota details, so keep them local. The input and report are each limited to 64 KiB. Invalid input or oversized output exits 1 without a report.

## Use Programa capacity

To use an exported snapshot, set `"capacitySource": "programa"` in the approval file and omit `capacity`. The saved-project commands read `~/.engine/programa-capacity.json` locally. The file contains just a `capacity` array with `current` seats. Missing or invalid exports stop the request. Refresh in Programa after switching accounts or when readings go stale. No account identity travels with an export. A change in the selected route during execution stops the handoff.

## Run only after approval

**This command sends the packet to providers and consumes usage.** The operator still confirms which account each provider CLI has signed in, and runs this command only for the approved example. Executable availability alone does not prove account identity: before reading evidence and again immediately before each provider launch, `--run-public` probes each required provider CLI (`claude auth status --json`, `codex app-server` `account/read`, and `agy login --status`), binds the run to an ephemeral per-run HMAC fingerprint (never exported, logged, or compared across runs) derived from a per-user identity, and blocks launch when a CLI is missing, signed out, cannot prove an active user identity, returns stale evidence, or switches accounts between pre-launch checks. An unprovable CLI blocks `--run-public`, while `--preview-public` and `--explain` stay offline and remain usable. An unavoidable race window remains between the final pre-spawn check and the provider CLI reading its own credentials. The runner rejects recognized API key, endpoint, OAuth token, Vertex/GenAI and credential overrides in the environment. Bun's `--no-env-file` skips dotenv files but still inherits exported variables.

```sh
packet | bun --no-env-file src/scripts/audit-route.ts --run-public public-demo demo-1
```

The runner requires `approved-cloud`, `current` accounts, matching project and revision, verified provider account identity, and nonblank evidence up to 64,000 bytes. It rechecks settings and re-probes the target provider's account identity immediately before each provider launch, reading the approval after any Programa capacity snapshot. The director briefs the specialist, the specialist sends its diagnosis back, and the director returns a single report in JSON. Each call includes the packet. With performance off the director receives one call. A later failure cannot retract earlier sends. A successful report still needs verification against real measurements.

## Run a private client audit with the PostgreSQL ledger

`--run-private` requires `DARKROOM_PG_CONN_STRING` pointing at the primary Darkroom OS PostgreSQL ledger (`project_processing_approvals`), a canonical lowercase Linear project UUID, a matching positive integer revision, and local route metadata in `~/.engine/private-audit.json` with profile `restricted`. It fails closed before reading local settings or evidence when the ledger is missing, unavailable, a replica, expired, revoked, `approved-cloud`, `local-only`, or `ai-disabled`. Both `allowed_destinations` and `allowed_seats` must be non-empty and match every selected stage. Engine re-queries PostgreSQL uncached and re-probes provider account identity before every provider launch, and strips `DARKROOM_PG_CONN_STRING` from all child spawns. A later revocation stops subsequent stages and cannot retract an already-launched provider call.

```sh
packet | bun --no-env-file src/scripts/audit-route.ts --run-private <project-uuid> <revision>
```

## Studio handoffs

The CLI reads an optional Programa file locally. These are the proposed service responsibilities.

- Darkroom OS and Darky own project permissions and task records. Mesinyer carries selected references, feedback and status. Programa and Ultron handle local approvals and usage display.
- Engine recommends eligible destinations. Fleet would enforce worker placement and verification. Each executor must enforce its own permissions. Direct CLI use and outbound network access need separate controls.
- Browsee supplies scoped browser evidence. Verify device-specific claims on hardware. Nulla supplies measurement constraints and Backbone retains approved decisions. Designers can review authorized previews without choosing a model.
