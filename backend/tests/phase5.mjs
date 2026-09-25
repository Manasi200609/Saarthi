/**
 * Phase 5 focused tests — reasoning-pipeline integrity.
 *
 * ⚠️  MOCK-ONLY TESTS. These exercise the deterministic guidance engine and
 * world-state store with scripted inputs. They verify decision VALIDITY and
 * SAFETY CONSTRAINTS — they do NOT establish real perception, real Gemini
 * behavior, or real-world safety. Physical claims require a physical device.
 *
 * Usage: node backend/tests/phase5.mjs
 */
import { SafetyPriorityEngine } from "../services/guidance.js";
import { WorldStateStore } from "../services/worldState.js";
import { makeObservation, makeDetectedObject } from "../domain.js";

let pass = 0;
let fail = 0;
function report(name, ok, detail) {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

function bboxObject(atts) {
  return makeDetectedObject(atts);
}

function observationWith(objects, confidence = 0.8) {
  return makeObservation({
    frameId: "frame_test_" + Math.random().toString(36).slice(2, 6),
    timestamp: Date.now(),
    objects,
    confidence,
  });
}

/** Stub reasoner: returns a canned mobilityGuidance result (or throws). */
function stubReasoner(resultOrError) {
  return {
    isMock: true,
    async mobilityGuidance() {
      if (resultOrError instanceof Error) throw resultOrError;
      return resultOrError;
    },
  };
}

function worldWithVehicle(state = {}) {
  return {
    sessionId: "sess_test",
    frameId: "frame_x",
    lastUpdate: Date.now(),
    walkablePath: { status: "clear" },
    obstacles: [],
    vehicles: [],
    landmarks: [],
    userIntent: null,
    language: "en",
    perceptionDegraded: false,
    ...state,
  };
}

// ---------------------------------------------------------------------------
// 1. Malformed model output -> deterministic fallback, never spoken raw
// ---------------------------------------------------------------------------
{
  const engine = new SafetyPriorityEngine(
    stubReasoner({ message: "{{{not json>>>", confidence: 0.9, rationale: "x" }),
  );
  const world = worldWithVehicle();
  const out = await engine.decideWithLlm(world, observationWith([]));
  report(
    "malformed LLM output rejected -> rules fallback",
    out.decision.source === "rules" && !out.decision.message.includes("{"),
    out.decision.message,
  );
}

{
  const engine = new SafetyPriorityEngine(
    stubReasoner({ message: "", confidence: 0.9, rationale: "x" }),
  );
  const out = await engine.decideWithLlm(worldWithVehicle(), observationWith([]));
  report(
    "empty LLM message rejected -> rules fallback",
    out.decision.source === "rules" && out.decision.message.length > 0,
    out.decision.message,
  );
}

// ---------------------------------------------------------------------------
// 2. Provider failure -> deterministic fallback, loop continues
// ---------------------------------------------------------------------------
{
  const engine = new SafetyPriorityEngine(stubReasoner(new Error("boom")));
  const out = await engine.decideWithLlm(worldWithVehicle(), observationWith([]));
  report(
    "LLM provider failure -> deterministic fallback",
    out.decision.source === "rules" && out.decision.rationale.includes("fallback"),
    out.decision.rationale,
  );
}

// ---------------------------------------------------------------------------
// 3. Unsupported safety claims are rejected when vehicles are present
// ---------------------------------------------------------------------------
{
  for (const bad of [
    "The path is clear. Cross now.",
    "It is safe to cross the road.",
    "सड़क पार करना सुरक्षित है।",
    "All clear, go ahead.",
  ]) {
    const engine = new SafetyPriorityEngine(stubReasoner({ message: bad, confidence: 0.9 }));
    const world = worldWithVehicle({
      walkablePath: { status: "clear" },
      vehicles: [bboxObject({ id: "v1", class: "car", side: "right", distanceMeters: 8 })],
    });
    const out = await engine.decideWithLlm(world, observationWith([]));
    // Rejected = the LLM message was replaced by the sanctioned rules wording
    // ("…cannot confirm that it is safe to cross") — the ONLY allowed place
    // the word "safe" may appear, and only as an explicit non-confirmation.
    const sanctioned =
      out.decision.source === "rules" &&
      (out.decision.message.includes("cannot confirm") ||
        out.decision.message.includes("पुष्टि नहीं") ||
        out.decision.message.includes("निश्चित करू"));
    report(`safety claim rejected: "${bad.slice(0, 28)}…"`, sanctioned, out.decision.message);
  }
}

// ---------------------------------------------------------------------------
// 4. Invented/unsupported distances are stripped from LLM messages
// ---------------------------------------------------------------------------
{
  const engine = new SafetyPriorityEngine(
    stubReasoner({ message: "Door ahead about 450 metres.", confidence: 0.9 }),
  );
  const out = await engine.decideWithLlm(worldWithVehicle(), observationWith([]));
  const rejected = out.decision.source === "rules";
  report("invented distance (450 m) rejected", rejected, out.decision.message);
}

{
  // (Updated in Phase 7: the fixture now names an *observed* class — the new
  // unobserved-hazard gate correctly rejects "door" with an empty world.)
  const engine = new SafetyPriorityEngine(
    stubReasoner({ message: "A car is ahead about 4 metres away.", confidence: 0.9 }),
  );
  const world = worldWithVehicle({
    vehicles: [bboxObject({ id: "v1", class: "car", side: "left", distanceMeters: 4 })],
  });
  const out = await engine.decideWithLlm(world, observationWith([]));
  report(
    "bounded distance (4 m) accepted from LLM",
    out.decision.source === "llm" && out.decision.message.includes("4 metres"),
    out.decision.message,
  );
}

// ---------------------------------------------------------------------------
// 5. Stale world state -> LLM skipped, uncertainty voiced, no clear claim
// ---------------------------------------------------------------------------
{
  const engine = new SafetyPriorityEngine(
    stubReasoner({ message: "The path is clear. Continue.", confidence: 0.95 }),
  );
  const world = worldWithVehicle({ lastUpdate: Date.now() - 30000 });
  const out = await engine.decideWithLlm(world, observationWith([]));
  report(
    "stale world state -> CAUTION stale message, LLM bypassed",
    out.decision.priority === "CAUTION" &&
      out.decision.source === "rules" &&
      !/clear/i.test(out.decision.message),
    out.decision.message,
  );
}

// ---------------------------------------------------------------------------
// 6. Repeated guidance dedupe: changed situation speaks, identical stays quiet
// ---------------------------------------------------------------------------
{
  const engine = new SafetyPriorityEngine(stubReasoner({ message: "Continue straight.", confidence: 0.8 }));
  const mkWorld = (side) =>
    worldWithVehicle({
      walkablePath: {
        status: "obstructed",
        nearestObstacle: { class: "chair", side, distanceMeters: 2 },
      },
    });
  const obs = observationWith([]);
  const first = await engine.decideWithLlm(mkWorld("left"), obs);
  const second = await engine.decideWithLlm(mkWorld("left"), obs);
  const changed = await engine.decideWithLlm(mkWorld("right"), obs);
  report(
    "identical repeated guidance suppressed",
    first.speak === true && second.speak === false,
    `first=${first.speak} second=${second.speak}`,
  );
  report("changed situation speaks again", changed.speak === true);
}

// ---------------------------------------------------------------------------
// 7. CAUTION must never suppress a later CRITICAL (dedupe regression)
// ---------------------------------------------------------------------------
{
  const engine = new SafetyPriorityEngine(stubReasoner({ message: "x", confidence: 0.5 }));
  const obs = observationWith([]);
  // Rules path speaks a CAUTION (records lastSpoken)...
  const cautiousWorld = worldWithVehicle({
    walkablePath: {
      status: "obstructed",
      nearestObstacle: { class: "chair", side: "center", distanceMeters: 2 },
    },
    obstacles: [bboxObject({ id: "o1", class: "chair", side: "center", distanceMeters: 2 })],
  });
  const caution = engine.evaluateRules(cautiousWorld, obs);
  // ...then a vehicle approaches: CRITICAL must fire regardless.
  const criticalWorld = worldWithVehicle({
    vehicles: [
      bboxObject({
        id: "v1",
        class: "car",
        side: "right",
        distanceMeters: 3,
        motion: { direction: "towards", speed: 1 },
      }),
    ],
  });
  const critical = engine.evaluateRules(criticalWorld, obs);
  report(
    "CRITICAL fires after CAUTION (no suppression)",
    caution?.decision.priority === "CAUTION" &&
      critical?.decision.priority === "CRITICAL" &&
      critical.speak === true,
  );
}

// ---------------------------------------------------------------------------
// 8. Empty detections without usable confidence -> unknown, never "clear"
// ---------------------------------------------------------------------------
{
  const store = new WorldStateStore();
  const sessionId = store.createSession("en");
  const blindFrame = observationWith([], 0.3); // no objects, low confidence
  store.integrate(sessionId, blindFrame);
  const state = store.get(sessionId);
  report(
    "no detections + low confidence -> path unknown (never clear)",
    state.walkablePath.status === "unknown",
    state.walkablePath.status,
  );
}

{
  const store = new WorldStateStore();
  const sessionId = store.createSession("en");
  store.integrate(sessionId, observationWith([], 0.75)); // confident empty scene
  const state = store.get(sessionId);
  report(
    "confident empty scene -> path clear",
    state.walkablePath.status === "clear",
    state.walkablePath.status,
  );
}

// ---------------------------------------------------------------------------
// 9. Camera-motion confound: uniform lateral drift downgraded to static
// ---------------------------------------------------------------------------
{
  const store = new WorldStateStore();
  const sessionId = store.createSession("en");
  const mkObs = (xShift) =>
    observationWith([
      bboxObject({
        id: "a",
        class: "person",
        side: "left",
        confidence: 0.9,
        bbox: { x: 0.1 + xShift, y: 0.4, w: 0.2, h: 0.3 },
      }),
      bboxObject({
        id: "b",
        class: "chair",
        side: "right",
        confidence: 0.9,
        bbox: { x: 0.7 + xShift, y: 0.5, w: 0.15, h: 0.2 },
      }),
    ]);
  store.integrate(sessionId, mkObs(0));
  store.integrate(sessionId, mkObs(0.08)); // everything slid right together
  const state = store.get(sessionId);
  const motions = state.obstacles.map((o) => o.motion?.direction);
  report(
    "uniform lateral drift -> static (camera moved, not objects)",
    motions.every((d) => d === "static" || d === undefined),
    JSON.stringify(motions),
  );
}

// ---------------------------------------------------------------------------
// 10. No distance invention: rules decisions never quote a distance the
// observation did not provide.
// ---------------------------------------------------------------------------
{
  const engine = new SafetyPriorityEngine(stubReasoner({ message: "x", confidence: 0.5 }));
  const world = worldWithVehicle({
    walkablePath: {
      status: "obstructed",
      nearestObstacle: { class: "chair", side: "center", distanceMeters: null },
    },
    obstacles: [bboxObject({ id: "o1", class: "chair", side: "center", distanceMeters: null })],
  });
  const out = engine.evaluateRules(world, observationWith([]));
  report(
    "no distance quoted when observation has none",
    out?.decision.priority === "CAUTION" && !/\d+\s*m\b|\d+\s+met/i.test(out.decision.message),
    out?.decision.message,
  );
}

// 11. Fallback with vehicles present -> the sanctioned vehiclesPresent caution
// (an explicit non-confirmation, never a clearance).
{
  const engine = new SafetyPriorityEngine(stubReasoner(new Error("down")));
  const world = worldWithVehicle({
    vehicles: [bboxObject({ id: "v1", class: "bus", side: "left", distanceMeters: 12 })],
  });
  const out = await engine.decideWithLlm(world, observationWith([]));
  report(
    "fallback with vehicles present -> sanctioned non-confirmation caution",
    out.decision.priority === "CAUTION" &&
      out.decision.message.includes("cannot confirm"),
    out.decision.message,
  );
}

// ---------------------------------------------------------------------------
// 17. Unobserved-hazard gate (Phase 7): LLM may not fabricate detections
// ---------------------------------------------------------------------------
{
  // No person in the world state, yet the model claims to see one.
  const engine = new SafetyPriorityEngine(
    stubReasoner({ message: "There is a person ahead. Stop.", confidence: 0.9 }),
  );
  const world = worldWithVehicle({ walkablePath: { status: "clear" }, vehicles: [] });
  const out = await engine.decideWithLlm(world, observationWith([]));
  report(
    "unobserved hazard (person) rejected -> rules fallback",
    out.decision.source === "rules",
    out.decision.message,
  );
}

{
  // Observed class referenced by the model is fine.
  const engine = new SafetyPriorityEngine(
    stubReasoner({ message: "A chair is ahead on the left. Steer right.", confidence: 0.9 }),
  );
  const world = worldWithVehicle({
    walkablePath: {
      status: "obstructed",
      nearestObstacle: { class: "chair", side: "left", distanceMeters: 2 },
    },
    vehicles: [],
    obstacles: [bboxObject({ id: "o1", class: "chair", side: "left", distanceMeters: 2 })],
  });
  const out = await engine.decideWithLlm(world, observationWith([]));
  report(
    "observed hazard named by LLM accepted",
    out.decision.source === "llm" && out.decision.message.includes("chair"),
    out.decision.message,
  );
}

{
  // The sanctioned uncertainty wording mentions no specific detection claim,
  // so it must never be caught by the hazard gate.
  const engine = new SafetyPriorityEngine(
    stubReasoner({ message: "I cannot confirm that it is safe to cross.", confidence: 0.8 }),
  );
  const world = worldWithVehicle({ walkablePath: { status: "clear" }, vehicles: [] });
  const out = await engine.decideWithLlm(world, observationWith([]));
  // NOTE: with empty world state, this message is rejected by the safety gate
  // only if it claims safety — it doesn't (it's a non-confirmation) — so it
  // passes through as LLM-sourced.
  report(
    "uncertainty wording without detection claim passes hazard gate",
    out.decision.message.includes("cannot confirm"),
    out.decision.message,
  );
}

console.log(`\nphase5: ${pass} passed, ${fail} failed  (mock-only — no real perception claimed)`);
process.exit(fail === 0 ? 0 : 1);
