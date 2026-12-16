import {
  breadthScore,
  JEV_THRESHOLD,
  JEV_TIMEOUT_MS,
} from "../../src/hooks/delegation-detector.ts";
import { JEV_MODEL } from "../../src/lib/jev.ts";
import type {
  ArmId,
  BlindedCase,
  DecisionArmContext,
  DecisionOutcome,
  DecisionRecord,
  DelegationDecision,
  MeasuredDecisionArm,
  UntestedDecisionArm,
} from "./types.ts";

export const LOCAL_REGEX_THRESHOLD = 2;
export const DECISION_2_DEFAULT_THRESHOLD = 0.7;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Offline guard: rejects any non-loopback URL when using real fetch.
 * Injected in-memory `fetchFn` mocks never touch the network.
 */
export function assertLoopbackEndpoint(endpoint: string): void {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error(`Invalid endpoint URL: ${endpoint}`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(
      `Offline benchmark refuses non-loopback endpoint host "${parsed.hostname}"`,
    );
  }
}

export function localRegexDecision(
  prompt: string,
  minScore: number = LOCAL_REGEX_THRESHOLD,
): { decision: DelegationDecision; score: number } {
  const { score } = breadthScore(prompt);
  return {
    decision: score >= minScore ? "delegate" : "local",
    score,
  };
}

export function createLocalRegexArm(
  minScore: number = LOCAL_REGEX_THRESHOLD,
): MeasuredDecisionArm {
  return {
    kind: "measured",
    id: "local-regex",
    label: "Local regex heuristic (src/hooks/delegation-detector.ts)",
    provenance: "local",
    producesProbability: false,
    threshold: minScore,
    async evaluate(item: BlindedCase, ctx: DecisionArmContext): Promise<DecisionRecord> {
      const start = performance.now();
      const { decision, score } = localRegexDecision(item.prompt, ctx.thresholds.localRegexMinScore);
      const latencyMs = performance.now() - start;
      return {
        caseId: item.caseId,
        promptDigest: item.promptDigest,
        backend: "local-regex",
        outcome: {
          kind: "decided",
          decision,
          probability: null,
          rawScore: score,
        },
        actionTaken: decision,
        fallbackUsed: false,
        outboundRequests: 0,
        secondaryRequests: 0,
        latencyMs,
        costUsd: 0,
      };
    },
  };
}

export function createUntestedArm(opts: {
  id: ArmId;
  label: string;
  producesProbability: boolean;
  threshold: number;
  reason: string;
}): UntestedDecisionArm {
  return {
    kind: "untested",
    id: opts.id,
    label: opts.label,
    producesProbability: opts.producesProbability,
    threshold: opts.threshold,
    reason: opts.reason,
  };
}

export interface RemoteAdapterOptions {
  id?: ArmId;
  label?: string;
  endpoint: string;
  apiKey: string;
  timeoutMs?: number;
  threshold?: number;
  costPerDecisionUsd?: number | null;
  fetchFn?: typeof fetch;
}

function classifyFetchError(err: unknown): DecisionOutcome {
  const name = err instanceof Error ? err.name : "";
  const msg = err instanceof Error ? err.message : String(err);
  if (name === "TimeoutError" || name === "AbortError" || /timed?\s*out|abort/i.test(msg)) {
    return { kind: "failed", category: "timeout", detail: name || "timeout" };
  }
  return { kind: "failed", category: "unavailable", detail: name || "network_error" };
}

/**
 * Offline/loopback Jev adapter preserving the exact request/response contract of `src/lib/jev.ts`
 * while classifying unavailable vs timeout vs malformed separately and falling back locally
 * without invoking any secondary provider.
 */
export function createJevOfflineAdapter(opts: RemoteAdapterOptions): MeasuredDecisionArm {
  if (!opts.fetchFn) assertLoopbackEndpoint(opts.endpoint);
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? JEV_TIMEOUT_MS;
  const threshold = opts.threshold ?? JEV_THRESHOLD;
  const id = opts.id ?? "jev";
  const label = opts.label ?? "Jev (offline loopback / synthetic transport)";

  return {
    kind: "measured",
    id,
    label,
    provenance: "synthetic-loopback",
    producesProbability: true,
    threshold,
    async evaluate(item: BlindedCase, ctx: DecisionArmContext): Promise<DecisionRecord> {
      const start = performance.now();
      const fallback = localRegexDecision(item.prompt, ctx.thresholds.localRegexMinScore);

      if (!ctx.policyApproved) {
        return {
          caseId: item.caseId,
          promptDigest: item.promptDigest,
          backend: id,
          outcome: {
            kind: "policy_denied",
            detail: "project processing permission absent or denied",
          },
          actionTaken: fallback.decision,
          fallbackUsed: true,
          outboundRequests: 0,
          secondaryRequests: 0,
          latencyMs: performance.now() - start,
          costUsd: 0,
        };
      }

      let outcome: DecisionOutcome = {
        kind: "failed",
        category: "unavailable",
        detail: "uninitialized",
      };
      let outboundRequests = 0;

      try {
        outboundRequests = 1;
        const resp = await fetchFn(opts.endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            authorization: `Bearer ${opts.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: JEV_MODEL,
            state: { user_prompt: item.prompt },
            questions: { q: { type: "noul", instructions: ctx.question } },
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (!resp.ok) {
          outcome = {
            kind: "failed",
            category: "unavailable",
            detail: `http_${resp.status}`,
          };
        } else {
          let parsed: unknown;
          let parseFailed = false;
          try {
            parsed = await resp.json();
          } catch (bodyErr) {
            if (bodyErr instanceof SyntaxError) {
              parseFailed = true;
              outcome = {
                kind: "failed",
                category: "malformed",
                detail: "invalid_json",
              };
            } else {
              throw bodyErr;
            }
          }

          if (!parseFailed) {
            const p = (parsed as { answers?: { q?: { noul?: unknown } } })?.answers?.q?.noul;
            if (typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1) {
              outcome = {
                kind: "decided",
                decision: p >= ctx.thresholds.jevMinProbability ? "delegate" : "local",
                probability: p,
              };
            } else {
              outcome = {
                kind: "failed",
                category: "malformed",
                detail: "invalid_noul_probability",
              };
            }
          }
        }
      } catch (err) {
        outcome = classifyFetchError(err);
      }

      const finalOutcome: DecisionOutcome = outcome;
      const latencyMs = performance.now() - start;
      const fallbackUsed = finalOutcome.kind !== "decided";
      const actionTaken =
        finalOutcome.kind === "decided" ? finalOutcome.decision : fallback.decision;

      return {
        caseId: item.caseId,
        promptDigest: item.promptDigest,
        backend: id,
        outcome: finalOutcome,
        actionTaken,
        fallbackUsed,
        outboundRequests,
        secondaryRequests: 0,
        latencyMs,
        costUsd: opts.costPerDecisionUsd ?? null,
      };
    },
  };
}

/**
 * Offline/loopback Gemini Decision 2 adapter using a Freefall-inspired typed decision payload
 * (`{ decision: "delegate" | "local", probability: number }`), enforcing the same policy gate,
 * failure taxonomy, local fallback, and zero secondary provider invariant.
 */
export function createDecision2OfflineAdapter(opts: RemoteAdapterOptions): MeasuredDecisionArm {
  if (!opts.fetchFn) assertLoopbackEndpoint(opts.endpoint);
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? JEV_TIMEOUT_MS;
  const threshold = opts.threshold ?? DECISION_2_DEFAULT_THRESHOLD;
  const id = opts.id ?? "gemini-decision-2";
  const label = opts.label ?? "Gemini Decision 2 (offline loopback / synthetic transport)";

  return {
    kind: "measured",
    id,
    label,
    provenance: "synthetic-loopback",
    producesProbability: true,
    threshold,
    async evaluate(item: BlindedCase, ctx: DecisionArmContext): Promise<DecisionRecord> {
      const start = performance.now();
      const fallback = localRegexDecision(item.prompt, ctx.thresholds.localRegexMinScore);

      if (!ctx.policyApproved) {
        return {
          caseId: item.caseId,
          promptDigest: item.promptDigest,
          backend: id,
          outcome: {
            kind: "policy_denied",
            detail: "project processing permission absent or denied",
          },
          actionTaken: fallback.decision,
          fallbackUsed: true,
          outboundRequests: 0,
          secondaryRequests: 0,
          latencyMs: performance.now() - start,
          costUsd: 0,
        };
      }

      let outcome: DecisionOutcome = {
        kind: "failed",
        category: "unavailable",
        detail: "uninitialized",
      };
      let outboundRequests = 0;

      try {
        outboundRequests = 1;
        const resp = await fetchFn(opts.endpoint, {
          method: "POST",
          redirect: "error",
          headers: {
            authorization: `Bearer ${opts.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            question: ctx.question,
            options: ["local", "delegate"],
            prompt: item.prompt,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (!resp.ok) {
          outcome = {
            kind: "failed",
            category: "unavailable",
            detail: `http_${resp.status}`,
          };
        } else {
          let parsed: unknown;
          let parseFailed = false;
          try {
            parsed = await resp.json();
          } catch (bodyErr) {
            if (bodyErr instanceof SyntaxError) {
              parseFailed = true;
              outcome = {
                kind: "failed",
                category: "malformed",
                detail: "invalid_json",
              };
            } else {
              throw bodyErr;
            }
          }

          if (!parseFailed) {
            const obj = parsed as { decision?: unknown; probability?: unknown } | null;
            const validDecision = obj?.decision === "delegate" || obj?.decision === "local";
            const prob = obj?.probability;
            const validProb =
              typeof prob === "number" && Number.isFinite(prob) && prob >= 0 && prob <= 1;

            if (validDecision && validProb) {
              // Threshold is frozen by the benchmark protocol before scoring.
              outcome = {
                kind: "decided",
                decision:
                  prob >= ctx.thresholds.decision2MinProbability ? "delegate" : "local",
                probability: prob,
              };
            } else {
              outcome = {
                kind: "failed",
                category: "malformed",
                detail: "invalid_decision2_payload",
              };
            }
          }
        }
      } catch (err) {
        outcome = classifyFetchError(err);
      }

      const finalOutcome: DecisionOutcome = outcome;
      const latencyMs = performance.now() - start;
      const fallbackUsed = finalOutcome.kind !== "decided";
      const actionTaken =
        finalOutcome.kind === "decided" ? finalOutcome.decision : fallback.decision;

      return {
        caseId: item.caseId,
        promptDigest: item.promptDigest,
        backend: id,
        outcome: finalOutcome,
        actionTaken,
        fallbackUsed,
        outboundRequests,
        secondaryRequests: 0,
        latencyMs,
        costUsd: opts.costPerDecisionUsd ?? null,
      };
    },
  };
}
