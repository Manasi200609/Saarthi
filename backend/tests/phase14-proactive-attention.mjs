/**
 * Phase 14 — Proactive attention tests.
 *
 * Hazards must be announced WITHOUT the user asking. Deterministic only,
 * derived from observed world state; stale perception never speaks; the
 * SafetyPriorityEngine class itself remains untouched.
 *
 * Usage: node backend/tests/phase14-proactive-attention.mjs
 */

import {
  evaluateAttention,
  ATTENTION_TEMPLATES,
  ATTENTION_COOLDOWN_MS,
  ATTENTION_STALE_MS,
} from "../services/guidance.js";
import { SafetyPriorityEngine } from "../services/guidance.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

const NOW = Date.now();

function world(overrides = {}) {
  return {
    sessionId: "sess_test",
    language: "en",
    lastUpdate: NOW,
    frameId: "frame_1",
    obstacles: [],
    vehicles: [],
    ...overrides,
  };
}

/* --------------------------- staircase -------------------------------- */

{
  const r = evaluateAttention(world({
    obstacles: [{ class: "staircase", side: "center", distanceMeters: 2.0, confidence: 0.9 }],
  }));
  report("staircase within 2.5 m -> CRITICAL announcement",
    r && r.priority === "CRITICAL" && r.key === "staircaseAhead",
    JSON.stringify(r && r.key));
}
{
  const r = evaluateAttention(world({
    obstacles: [{ class: "staircase", side: "center", distanceMeters: 2.0, confidence: 0.9 }],
  }));
  report("staircase message is the exact template",
    r.message === "Stop. Stairs ahead.", r.message);
}
{
  const r = evaluateAttention(world({
    lastUpdate: NOW - ATTENTION_STALE_MS - 1,
    obstacles: [{ class: "staircase", side: "center", distanceMeters: 1, confidence: 0.9 }],
  }));
  report("stale world state never announces", r === null);
}
{
  const r = evaluateAttention(world(), { stale: true });
  report("stale frame flag never announces", r === null);
}
{
  const r = evaluateAttention(world({
    obstacles: [{ class: "staircase", side: "center", distanceMeters: 10, confidence: 0.9 }],
  }));
  report("distant staircase (10 m) does not announce", r === null);
}

/* --------------------------- other obstacles -------------------------- */

{
  const r = evaluateAttention(world({
    obstacles: [{ class: "potted plant", side: "center", distanceMeters: 1.5, confidence: 0.8 }],
  }));
  report("obstacle directly ahead <= 2 m -> CAUTION",
    r && r.priority === "CAUTION" && r.key === "obstructionAhead", JSON.stringify(r && r.key));
}
{
  const r = evaluateAttention(world({
    obstacles: [{ class: "chair", side: "left", distanceMeters: 1, confidence: 0.9 }],
  }));
  report("side obstacle does not preempt (center path only)", r === null);
}
{
  const r = evaluateAttention(world({
    obstacles: [{ class: "potted plant", side: "center", distanceMeters: 5, confidence: 0.9 }],
  }));
  report("obstacle beyond 2 m does not announce", r === null);
}
{
  const r = evaluateAttention(world({
    language: "hi",
    obstacles: [{ class: "staircase", side: "center", distanceMeters: 2, confidence: 0.9 }],
  }));
  report("hi: staircase announcement in Hindi",
    r.message === ATTENTION_TEMPLATES.staircaseAhead.hi(), r.message);
}
{
  const r = evaluateAttention(world({
    language: "mr",
    obstacles: [{ class: "staircase", side: "center", distanceMeters: 2, confidence: 0.9 }],
  }));
  report("mr: staircase announcement in Marathi",
    r.message === ATTENTION_TEMPLATES.staircaseAhead.mr(), r.message);
}
{
  const r = evaluateAttention(null);
  report("null world -> null", r === null);
}

/* ------------- engine class untouched (safety authority) -------------- */

{
  report("SafetyPriorityEngine class still exports and constructs",
    typeof SafetyPriorityEngine === "function" &&
    typeof SafetyPriorityEngine.prototype.evaluateRules === "function" &&
    typeof SafetyPriorityEngine.prototype.shouldSpeak === "function" &&
    typeof SafetyPriorityEngine.prototype.decideWithLlm === "function");
}
{
  const before = SafetyPriorityEngine.prototype.evaluateRules.length;
  report("evaluateRules signature unchanged (2 params)", before === 2);
}

/* ---------------- no user question in the pipeline -------------------- */

{
  /* The whole point of Phase 9: attention fires from world state alone —
   * no utterance input exists on the function at all. */
  report("attention takes no user utterance (world-only signature)",
    evaluateAttention.length === 2);
}

console.log(`\nphase14-proactive-attention: ${pass} passed, ${fail} failed  (hermetic)`);
process.exit(fail === 0 ? 0 : 1);
