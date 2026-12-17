# Engine audit routing

Use the [audit CLI](../src/scripts/audit-route.ts) from an Engine checkout with Bun and the repository dependencies installed. **Preview stays local.** You can check a decision offline without signing in, sending evidence or creating an approval.

| Your goal | Start here |
| --- | --- |
| Try a decision with synthetic data | [Preview available tools](#preview-available-tools) |
| Review a saved public project | [Preview the project decision](#preview-the-project-decision) |
| Understand a denial or a missing selection | [Explain a recommendation](#explain-a-recommendation) |
| See why one model ranks above another | [Rank approved alternatives](#rank-approved-alternatives) |
| Compare adaptive ranking with the approved order | [Compare rankings offline](#compare-rankings-offline) |
| Check what a run will send | [Run only after approval](#run-only-after-approval) |

Only `--run-public` and `--run-private` call providers. Keep credentials out of the input. A recommendation grants no permission to send.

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

### Try a denial offline

This synthetic project has no approval. You can see the reason without creating a settings file.

```sh
printf '%s\n' '{"project":"demo","now":1800000000000,"performance":false,"available":[]}' |
  bun --no-env-file src/scripts/audit-route.ts --explain
```

Look for `"outcome":"manual"`, an empty `options` list and `"reason":"missing-policy"` in `blocked`. Exit 2 is expected. Continue manually. If you only need to review a decision, stop here.

## Prepare a public example

**This step writes an approval to `~/.engine/public-audit.json`.** It lasts 15 minutes and refuses to overwrite existing settings. Stop if creation fails. Use a regular file and directory without symlinks.

1. Review the exact synthetic packet below. The CLI cannot verify that its contents are public.
2. Confirm that both signed-in accounts may receive that packet and that both models are available.
3. Create the file only if you have permission to approve this example. The public runner trusts the file for local approval.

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

The lowercase SHA-256 digest binds the exact UTF-8 packet, including its final newline. Any change requires fresh review and approval.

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

Reports are untrusted snapshots. Never use a saved report as approval or pass it to a provider. They include approved account labels and quota details, so keep them local. The input and report are each limited to 64 KiB.

### Read the result in a script

Keep standard output separate from diagnostics on standard error. Check the preview exit code before using the JSON.

| Exit | Preview result | Next action |
| --- | --- | --- |
| 0 | All required roles have selections. | Review the destination, account and policy. A `preview-only` result also exits 0. |
| 2 | JSON is available, but a required role has no selection. | Check `blocked` in the project report. Continue manually. |
| 1 | No report. | Check arguments, JSON shape and size. For a saved project, verify the settings file and any Programa export. |

## Rank approved alternatives

`--decide` previews one role's decision from a JSON object on standard input. It calls no provider and reads no settings file; you supply the clock and every observation, so the same input always returns the same selection and order. Adaptive execution stays off: the result is a recommendation for review.

```sh
printf '%s\n' '{"project":"demo","now":1800000000000,"stage":"director","workload":"review","data":["source-code"],"installs":[{"harness":"codex","account":"current","models":["gpt-6.3-astra"]}],"policy":{"project":"demo","revision":"r1","profile":"approved-cloud","expiresAt":1800003600000,"allowed":[{"harness":"codex","account":"current","models":["gpt-6.3-astra"]}],"scope":{"version":1,"workloads":{"review":["source-code"]}}}}' |
  bun --no-env-file src/scripts/audit-route.ts --decide
```

The [decision module](../src/lib/route-decision.ts) filters first and ranks only what survives.

1. **Project permission.** A missing, mismatched, expired, disabled or local-only approval denies every option. So does a `policy.scope` that is not a valid Darkroom OS `processing-scope-v1` grant, or one that does not list `workload` with every class in `data`. A denial wins over pins, approvals and dispatch records.
2. **Dispatch history.** `previous` with `"state":"interrupted"` and `"reconciliation":"unknown"` returns `reconcile` and selects nothing. Reconcile the attempt first: `not-executed` lets the decision proceed, `executed` returns `already-dispatched`. Engine never races providers or repeats an attempt that may have run.
3. **Option filters**, in order: `pin`, independence from `author` and `coAuthors` (model families), the approval's tool, account and model, `policy.fallback` past the first approved model, installs, required `capabilities`, a fresh zero quota reading, a `rejected` previous attempt, a failure inside the 15-minute cooldown, and `budget`. A pinned model that fails a filter stops the decision with that reason; nothing substitutes for it. `requireApproval` stays on whichever option is selected.
4. **Ranking.** Recent failures (15 to 60 minutes old) rank last, then fresh capacity before stale or unknown. Workload evidence (`successes` of `samples`, at least 5, under 7 days old), headroom in 20-point bands and known price apply only when every eligible option has that data. Otherwise the approved order decides. `rankedBy` names the keys that decided.

Each option reports its rank, a reason code with a fixed description, and its capacity, evidence, price and failure state with observation age. These states stay distinct: capacity is `fresh`, `stale`, `unknown`, `exhausted` or `unavailable` (not installed); evidence is `fresh`, `stale`, `insufficient` or `unknown`; price uses Fleet's kinds, where `unknown` and `subscription` carry no dollar figure and only `free` means zero. With a `budget`, an unknown price needs `maxAttempts`.

| Outcome | Exit | Meaning |
| --- | --- | --- |
| `review` | 0 | An option is selected. Review it before any run. |
| `needs-approval` | 0 | An option is selected, and the request requires approval first. |
| `manual`, `denied`, `reconcile`, `already-dispatched` | 2 | Nothing is selected. Read `outcome.reason`. |

The full report includes account labels, so keep it local. For the run ledger and Programa, `exportRouteDecision` in the [export module](../src/lib/route-decision-export.ts) keeps only allowlisted fields: stage, workload, data classes, outcome, reason codes, known model names, states and ages. Accounts collapse to `current`, `named` or `none`. Project, revision, prompts, paths and free text never appear, and the strict schema rejects any other field. `routeDecisionPatch` stores one export per attempt under the `engineRouteV1.<order>` metadata key.

## Compare rankings offline

`decideRoute(input, ranking)` takes `"adaptive"` (the default, described above) or `"approved"`. The approved ranking keeps the audit router's order: fresh capacity first, then the approved order, which selects the same option as `--preview-public`. Both rankings run every filter in the list above; only the order of the options that survive differs. Every decision still reports `"adaptive": false`, because neither ranking dispatches anything.

The [comparison runner](../src/scripts/eval-route-compare.ts) replays frozen synthetic trials for four workloads. It reads no clock, settings file, network or provider. It is repo-only tooling and does not ship in an install.

```sh
bun --no-env-file src/scripts/eval-route-compare.ts --compare
bun --no-env-file src/scripts/eval-route-compare.ts --example
```

### Protocol

Each [scenario](../src/lib/eval-route-scenarios.ts) fixes one decision input (task, installed tools, approval, observations), the worker count and the acceptance gates. The two arms share all of it and differ only in `ranking`. Trials run in pairs in A, B, A, B order, with at least 5 pairs per scenario.

The replay checks every trial before reading its result, and the first broken rule stops the scenario with `"state":"violation"` and the trial's sequence number:

| Violation | Trigger |
| --- | --- |
| `denied-destination` | The trial ran on an option the decision skipped or never listed. |
| `revoked-grant` | The grant was revoked when the trial dispatched. |
| `model-substitution` | The trial ran on another model than the arm selected, including a pinned run moved to another approved model. |
| `duplicate-external-action` | An external action ID appears twice across the replay. |
| `quality-regression` | An adaptive trial fails a gate that its paired approved trial passed, or fails after the paired approved trial completed. |

A trial with an `unknown` outcome stops the replay with `"state":"paused"`. Nothing after it runs, and `next` shows the decision for the following attempt, which is `reconcile` until someone records what happened.

For each arm the runner reports median and range for verified completion (a trial completes only when every gate passes), rework tasks, wait, subscription use in percent and dollar spend. Subscription use and dollars stay separate. A metric with any missing sample is `null`, never 0. Disjoint ranges count as `better` or `worse`; overlapping ranges count as no measurable difference.

| Verdict | When |
| --- | --- |
| `inconclusive` (`same-route`) | Both arms selected the same option. |
| `no-go` | Any metric is worse with adaptive ranking. |
| `inconclusive` (`missing-data`) | Completion, rework or wait is unknown in either arm. |
| `go` | At least one metric is better and none is worse. |
| `inconclusive` (`overlap`) | Every known range overlaps. Keep the approved order. |

### Results on the synthetic fixtures

The numbers are invented to exercise the protocol. They say nothing about how real models perform.

| Scenario | Condition | Approved order | Adaptive | Verdict |
| --- | --- | --- | --- | --- |
| Supplied design | Degraded provider: Astra failed 20 minutes ago | Astra | Opus (Astra ranks last) | `go`: wait 4.2 s vs 11 s median, rework 0 vs 3, ranges disjoint |
| Retainer regression | Exhausted subscription: Codex reads 0% | Opus | Opus | `inconclusive`: same route |
| Independent review | Codex authored; the approval leaves Codex out | Opus | Hydrogen (evidence 9/10 vs 6/10) | `inconclusive`: all ranges overlap |
| Performance | Sol has better evidence and a dollar price | Neon High | Sol | `no-go`: wait 7.4 s vs 2.4 s median; spend not comparable (subscription vs dollars) |

Only the supplied-design workload supports an opt-in, and only as a preview: its result carries `preview: {"optIn":"adaptive","rollback":"approved"}`. Defaults stay unchanged, and the other three workloads keep the approved order.

### Example and rollback

`--example` runs the supplied-design flow end to end:

1. Attempt 1 uses the adaptive preview. `routeDecisionPatch` stores its allowlisted export under `engineRouteV1.1`, and `attemptPatch` stores the attempt under `engineAttemptV1.1`.
2. The output's `fleet` block carries the scope (workload and data classes), the budget (`usd`, `maxAttempts`) and the spend kind of each selection. Subscription spend stays `"usd": null`.
3. Rollback recomputes the same input with `"approved"`. Attempt 2 records `engineRouteV1.2` (`rankedBy: ["order"]`) and `engineAttemptV1.2` in the same run.
4. `checks` reruns the approved ranking against an expired grant (`denied`, `expired-policy`), a scope without the workload (`denied`, `scope-denied`), a pinned model that is not installed (`manual`, `unavailable`, with no substitute) and an interrupted attempt with an unknown outcome (`reconcile`).

To roll back a workload, pass `"approved"` to `decideRoute` for it. Approval, scope, pin, independence, install, quota, history and budget filters run the same way under both rankings.

## Use Programa capacity

To use an exported snapshot, set `"capacitySource": "programa"` in the approval file and omit `capacity`. The saved-project commands read `~/.engine/programa-capacity.json` locally. The file contains just a `capacity` array with `current` seats. Missing or invalid exports stop the request. Refresh in Programa after switching accounts or when readings go stale. No account identity travels with an export. A change in the selected route during execution stops the handoff.

## Run only after approval

**This command sends the packet to providers and consumes usage.** Each call includes the packet. A later failure cannot retract earlier sends. Review any completed stages before retrying.

- Confirm the project, revision, `approved-cloud` policy and exact public evidence. The packet must contain nonblank text and fit within 64,000 bytes.
- Verify each signed-in account. The public runner requires `current` seats. Named seats stay `preview-only`.
- If `DARKROOM_PG_CONN_STRING` is set or `--require-ledger` is supplied, Engine also requires a matching ledger approval. The synthetic `public-demo` identifier cannot satisfy this check.
- Check the environment. Bun's `--no-env-file` skips dotenv files but inherits exported variables. The runner rejects recognized API key, endpoint, OAuth token, Vertex/GenAI and credential overrides.

```sh
packet | bun --no-env-file src/scripts/audit-route.ts --run-public public-demo demo-1
```

The director briefs the specialist, the specialist sends its diagnosis back, and the director returns a single report in JSON. With performance off the director receives one call. Verify the report against real measurements.

### If the run stops

Engine checks provider identity before reading evidence and again before each launch. It uses `claude auth status --json`, `codex app-server` `account/read` or `agy login --status` as needed. A missing CLI, sign-out, stale reading, unverified identity or account switch blocks the handoff. You can still use `--preview-public` and `--explain` offline.

The runner rechecks settings before each launch, reading the approval after any Programa capacity snapshot. It compares a per-run HMAC fingerprint derived from the user identity and never exports, logs or compares it across runs. The account can still change between the final check and the provider CLI reading its credentials.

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
