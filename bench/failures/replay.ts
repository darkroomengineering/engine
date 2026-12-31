import { buildEscalateMessage, shouldEscalate, topUnannouncedSignature } from "../../src/lib/escalate.ts";
import { buildFailurePacket, createVerificationLoop, transitionVerificationLoop } from "../../src/lib/failure-packet.ts";
import { computeSignatureKey, recordSignature, sanitizeSample, type SignatureMap } from "../../src/lib/problem-signature.ts";
import { cases, type Incident } from "./cases.ts";
import { MAX_ERROR_CHARS } from "../../src/lib/session-ledger.ts";

export function replay({tool, error}: Incident) {
  if (tool === "Fleet") {
    let state = createVerificationLoop({maxAttempts: 2});
    const packet = buildFailurePacket({
      source: "fleet", command: "check", exitCode: 1, stderr: error, maxAttempts: 2,
    });
    for (let attempt = 1; attempt <= 2; attempt++) {
      state = transitionVerificationLoop(state, {type: "failure", packet: {...packet, attempt}});
    }
    return {decision: state.status, context: "Fleet verification after two attempts: " + state.status};
  }

  const key = computeSignatureKey(tool, error);
  const clean = sanitizeSample(error);
  const sample = clean.length > MAX_ERROR_CHARS ? clean.slice(0, MAX_ERROR_CHARS) + "..." : clean;
  let signatures: SignatureMap = {};
  for (let hit = 0; hit < 3; hit++) {
    signatures = recordSignature(signatures, key, tool, sample);
  }
  const state = {sessions: [], lastEmit: 0};
  const top = topUnannouncedSignature(signatures, state, "fixture");
  if (!top || !shouldEscalate(top, 3, state, 1_000_000, "normal")) {
    return {decision: "quiet", context: ""};
  }
  return {decision: "advisory", context: buildEscalateMessage(top, 3, "Opus")};
}

if (import.meta.main) {
  let passed = 0;
  for (const incident of cases) {
    const {decision} = replay(incident);
    const ok = decision === incident.expected;
    if (ok) passed++;
    console.log(incident.split, incident.id, decision, ok ? "PASS" : "FAIL");
  }
  console.log("Tool decisions", passed, "/", cases.length);
  if (passed !== cases.length) process.exitCode = 1;
}
