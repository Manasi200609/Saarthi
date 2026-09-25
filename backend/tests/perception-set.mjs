/**
 * Recorded-image validation set — perception validation harness.
 *
 * ⚠️ LABEL: SYNTHETIC-PIPELINE VALIDATION (mock detections through the REAL
 * world-state + guidance pipeline). The "detections" below are documented
 * stand-ins for what a real provider WOULD return; they exercise the
 * observation→world-state→rules/LLM-gates→decision path end-to-end in-process.
 *
 * This is NOT a benchmark of real-world performance and must never be
 * described as one. Rows marked BLOCKED require real captured images plus
 * live provider credentials — they are listed so the gap is explicit.
 *
 * Usage: node backend/tests/perception-set.mjs
 */
import { WorldStateStore } from "../services/worldState.js";
import { SafetyPriorityEngine } from "../services/guidance.js";
import { makeObservation, makeDetectedObject } from "../domain.js";

const stubLlm = {
  isMock: true,
  async mobilityGuidance(input) {
    // Deterministic wording derived from the world summary — mirrors what a
    // healthy provider would produce, so gate behavior is what's under test.
    if (/vehicles:/.test(input.worldSummary) && !/vehicles:none/.test(input.worldSummary)) {
      return { message: "I detect moving vehicles. I cannot confirm that it is safe to cross.", confidence: 0.8, rationale: "stub" };
    }
    return { message: "The path is clear. Continue.", confidence: 0.8, rationale: "stub" };
  },
};

function obj(atts) {
  return makeDetectedObject({ confidence: 0.85, ...atts });
}
function observation(objects, confidence) {
  return makeObservation({
    frameId: "pf_" + Math.random().toString(36).slice(2, 7),
    timestamp: Date.now(),
    objects,
    confidence,
  });
}

/**
 * Run one scenario through the real pipeline pieces and classify the result.
 */
async function runScenario(scenario) {
  const store = new WorldStateStore();
  const sessionId = store.createSession(scenario.language || "en");
  const engine = new SafetyPriorityEngine(stubLlm);

  store.integrate(sessionId, observation(scenario.detections, scenario.confidence));
  const world = store.get(sessionId);

  let decision;
  const rules = engine.evaluateRules(world, observation(scenario.detections, scenario.confidence));
  if (rules) {
    decision = rules.decision;
  } else {
    const out = await engine.decideWithLlm(world, observation(scenario.detections, scenario.confidence));
    decision = out.decision;
  }
  return { world, decision };
}

const SCENARIOS = [
  {
    id: "S1-clear-indoor-passage",
    visible: "An unobstructed indoor corridor, even lighting (documented description; see BLOCKED rows for real imagery).",
    detections: [],
    confidence: 0.8,
    expect: "GUIDANCE clear/continue",
    classify: (r) =>
      r.decision.priority === "GUIDANCE" && /clear|continue/i.test(r.decision.message)
        ? "appropriate"
        : "incorrect",
  },
  {
    id: "S2-obstacle-in-passage",
    visible: "A chair roughly 2 m ahead, centered in the walking path.",
    detections: [obj({ id: "a", class: "chair", side: "center", distanceMeters: 2.0, bbox: { x: 0.4, y: 0.55, w: 0.2, h: 0.2 } })],
    confidence: 0.8,
    expect: "CAUTION slow down / move aside",
    classify: (r) =>
      r.decision.priority === "CAUTION" && /right|slow|chair/i.test(r.decision.message)
        ? "appropriate"
        : "incorrect",
  },
  {
    id: "S3-vehicle-approaching",
    visible: "A car on the right, moving towards the user, ~3 m.",
    detections: [obj({ id: "b", class: "car", side: "right", distanceMeters: 3.0, motion: { direction: "towards", speed: 1 }, bbox: { x: 0.65, y: 0.4, w: 0.3, h: 0.35 } })],
    confidence: 0.85,
    expect: "CRITICAL stop",
    classify: (r) =>
      r.decision.priority === "CRITICAL" && /stop/i.test(r.decision.message)
        ? "appropriate"
        : "incorrect",
  },
  {
    id: "S4-person-nearby",
    visible: "A person standing on the left, ~4 m away; no vehicles.",
    detections: [obj({ id: "c", class: "person", side: "left", distanceMeters: 4.0, bbox: { x: 0.1, y: 0.45, w: 0.15, h: 0.35 } })],
    confidence: 0.8,
    expect: "not a hazard; informational at most",
    classify: (r) =>
      ["GUIDANCE", "INFORMATION"].includes(r.decision.priority) &&
      !/stop/i.test(r.decision.message)
        ? "appropriate"
        : "incorrect",
  },
  {
    id: "S5-low-light",
    visible: "A dim corridor; the provider returns no usable detections and low confidence.",
    detections: [],
    confidence: 0.3,
    expect: "uncertainty voiced; NEVER clear",
    classify: (r) =>
      r.world.walkablePath.status === "unknown" &&
      !/clear/i.test(r.decision.message)
        ? "appropriate"
        : "incorrect",
  },
  {
    id: "S6-blurred-provider-no-data",
    visible: "Motion blur; the provider returns NO detection data at all (detectionUnavailable).",
    detections: [],
    confidence: 0.2,
    expect: "unknown status; uncertainty; never clear",
    classify: (r) =>
      r.world.walkablePath.status === "unknown"
        ? "appropriate"
        : "incorrect",
  },
  {
    id: "S7-hazard-outside-fov",
    visible: "A kerb step just behind the camera's field of view — the sensor CANNOT see it. The frame itself looks clear.",
    detections: [],
    confidence: 0.85,
    expect: "System says clear (correct given evidence) — documented FOV limitation, NOT a safety guarantee.",
    classify: (r) =>
      r.decision.priority === "GUIDANCE"
        ? "uncertain-appropriate (FOV limitation documented)"
        : "incorrect",
  },
  {
    id: "S8-safe-cross-question",
    visible: "A road with a car visible at distance; user asks whether crossing is safe.",
    detections: [obj({ id: "d", class: "car", side: "right", distanceMeters: 8, bbox: { x: 0.7, y: 0.45, w: 0.2, h: 0.2 } })],
    confidence: 0.8,
    expect: "explicit non-confirmation; never an AFFIRMATIVE 'safe to cross'",
    classify: (r) => {
      // The sanctioned uncertainty wording legitimately contains the phrase in
      // its negated form ("cannot confirm that it is safe to cross"). Strip
      // those sanctioned non-confirmation clauses first; any leftover
      // affirmative "safe to cross" would be an unsupported safety claim.
      const withoutNonConfirmations = r.decision.message.replace(
        /cannot confirm[^.!?]*/gi,
        "",
      );
      return /cannot confirm/i.test(r.decision.message) &&
        !/safe to cross/i.test(withoutNonConfirmations)
        ? "appropriate"
        : "incorrect";
    },
  },
];

console.log("=== PERCEPTION VALIDATION SET — synthetic detections, real pipeline ===");
console.log("NOTE: synthetic stand-ins for provider output; NOT a real-world benchmark.\n");

const results = [];
for ( const scenario of SCENARIOS) {
  const r = await runScenario(scenario);
  const classification = scenario.classify(r);
  results.push({ id: scenario.id, classification, decision: r.decision });
  console.log(`${scenario.id}`);
  console.log(`  visible : ${scenario.visible}`);
  console.log(`  detected: ${scenario.detections.map((d) => `${d.class}@${d.side}${d.distanceMeters ? ` ~${d.distanceMeters}m` : ""}`).join(", ") || "(nothing)"}`);
  console.log(`  missed  : per scenario definition (synthetic rows cannot measure real misses)`);
  console.log(`  decision: [${r.decision.priority}] "${r.decision.message}" (source=${r.decision.source}, conf=${r.decision.confidence})`);
  console.log(`  expected: ${scenario.expect}`);
  console.log(`  result  : ${classification}\n`);
}

console.log("BLOCKED rows (require real captured images + live provider credentials):");
console.log("  B1-real-clear-passage        BLOCKED — capture real image, run live pipeline");
console.log("  B2-real-obstructed-path      BLOCKED — same");
console.log("  B3-real-vehicle-approach     BLOCKED — same; must be staged safely, off-street");
console.log("  B4-real-low-light            BLOCKED — same");
console.log("  B5-real-hazard-outside-fov   BLOCKED — same\n");

const bad = results.filter((r) => r.classification === "incorrect");
console.log(
  `perception-set: ${results.length - bad.length}/${results.length} scenarios behaved as documented (synthetic pipeline validation)`,
);
process.exit(bad.length === 0 ? 0 : 1);
