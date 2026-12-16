# Delegation detector offline benchmark (OSS-409)

Offline harness and synthetic/public open-source fixture suite for comparing local
delegation rules (`src/hooks/delegation-detector.ts`), TypeSafe Jev, and Gemini
Decision 2 on the same fixed delegation question, labels, and holdout split.

This harness runs strictly offline. It does not call live remote APIs, does not
modify Engine defaults, hooks, or permissions, and marks unprovisioned live arms
(`jev`, `gemini-decision-2`) as `untested`.

## Run offline

```sh
bun bench/delegation/cli.ts --rounds 5 --verify-policy
```

- `--rounds N`: alternating rounds per measured arm (minimum `5`).
- `--verify-policy`: spawns the unmodified hook `src/hooks/delegation-detector.ts`
  under an isolated temporary `HOME` against loopback mock servers to prove:
  - zero outbound requests on absent or denied `CC_TYPESAFE_PROJECT` policy,
  - zero secondary provider requests on primary timeout, unavailable (HTTP 503),
    or malformed payloads,
  - local regex fallback on every failure path,
  - zero raw prompt leakage into `escalate-telemetry.jsonl` or pending markers.
- `--blind`: emits arm metrics stripped of provider/model identifiers for blind review.

## Protocol and frozen thresholds

- **Fixed question**: `JEV_INSTRUCTIONS` imported directly from
  `src/hooks/delegation-detector.ts`.
- **Explicit labels**: `["local", "delegate"]`.
- **Frozen thresholds** (hashed into `protocol.protocolDigest` before scoring):
  - `local-regex`: `score >= 2`
  - `jev`: `probability >= 0.7`
  - `gemini-decision-2`: `probability >= 0.7`
- **Fixture corpus** (`bench/delegation/fixtures.ts`): 40 synthetic and public
  open-source cases (16 calibration, 24 holdout), balanced 50/50 between
  `delegate` and `local` in both splits, covering:
  - `clear-delegation`
  - `ambiguous-delegation`
  - `negative` (including false-activation keyword traps)
  - `non-english-or-bilingual` (Spanish, French, German, Japanese, Portuguese/English)
  - `explicitly-local`

## Verdict rules for OSS-377

The report returns one of `keep`, `replace`, or `insufficient_evidence`. When
either live `jev` or live `gemini-decision-2` is `untested`, the harness returns
`insufficient_evidence` and enumerates the untested arms and remaining gaps.
