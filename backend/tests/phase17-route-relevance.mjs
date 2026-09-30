/**
 * Phase 17 — Route-aware perception (world-to-route reconciliation) tests.
 *
 * The route-relevance gate must ensure camera detections are not treated as
 * isolated object captions: while Sarthi navigates a route, proactive
 * attention considers only hazards plausibly in the current travel corridor.
 * Without navigation context the gate is a strict pass-through — relevance is
 * never fabricated, and nothing is ever promoted to "clear" or "safe".
 *
 * Hermetic: pure functions only. No network, no LLM, no timers beyond
 * deterministic Date.now() usage. Scenarios A–H map to the audit request.
 *
 * Usage: node backend/tests/phase17-route-relevance.mjs
 */

import {
  corridorContext,
  corridorFilter,
  CORRIDOR_HALF_WIDTH_M,
  CORRIDOR_OFF_ROUTE_M,
  CORRIDOR_FIX_MAX_AGE_MS,
} from "../services/routeRelevance.js";
import { evaluateAttention } from "../services/guidance.js";
import { WorldStateStore } from "../services/worldState.js";
import {
  NavigationGuidanceEngine,
  MIN_GUIDANCE_INTERVAL_MS,
} from "../services/navigationGuidance.js";
import { SafetyPriorityEngine } from "../services/guidance.js";
import { decodePolyline } from "../services/routeProgress.js";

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
    sessionId: "sess_p17",
    language: "en",
    lastUpdate: NOW,
    frameId: "frame_p17",
    obstacles: [],
    vehicles: [],
    landmarks: [],
    walkablePath: { status: "clear" },
    perceptionDegraded: false,
    ...overrides,
  };
}

const ON_ROUTE = { onRoute: true, offRouteDistanceM: 1 };
const OFF_ROUTE = { onRoute: false, offRouteDistanceM: 60 };

/** Deterministic attention outcome exactly as /api/frame applies the gate. */
function gatedAttention(w, context) {
  return evaluateAttention(corridorFilter(w, context) || w);
}

/* ----------------------------------------------------------------------- */
/* Corridor context from REAL route geometry                               */
/* ----------------------------------------------------------------------- */

/* Straight north-south route: [52.5000,13.4] -> [52.5020,13.4] (~222 m). */
const LINE = [
  [52.5, 13.4],
  [52.502, 13.4],
];
const ROUTE = {
  distanceM: 230,
  durationS: 190,
  geometry: LINE,
  steps: [
    { instruction: "Head towards the destination", distanceM: 115, durationS: 95 },
    { instruction: "Arrive at the destination", distanceM: 115, durationS: 95 },
  ],
};

{
  const ctx = corridorContext(ROUTE, { lat: 52.501, lng: 13.4, at: NOW });
  report("context: fix on the route line -> corridor active",
    ctx !== null && ctx.onRoute === true && ctx.offRouteDistanceM < 1,
    JSON.stringify(ctx));
}
{
  /* ~13.6 m east of the line: off the centerline but still on-route. */
  const ctx = corridorContext(ROUTE, { lat: 52.501, lng: 13.4002, at: NOW });
  report("context: user slightly off centerline -> corridor still active",
    ctx !== null && ctx.onRoute === true && ctx.offRouteDistanceM > 5 && ctx.offRouteDistanceM < CORRIDOR_OFF_ROUTE_M,
    JSON.stringify(ctx));
}
{
  /* ~68 m east of the line: beyond the off-route threshold. */
  const ctx = corridorContext(ROUTE, { lat: 52.501, lng: 13.401, at: NOW });
  report("context: user far from route -> no corridor (onRoute false)",
    ctx !== null && ctx.onRoute === false,
    JSON.stringify(ctx));
}
{
  /* Encoded-polyline geometry (ORS adapter output shape) must work too. */
  const encoded = encodePolyline(LINE);
  report("sanity: local encoder matches routeProgress decoder",
    JSON.stringify(decodePolyline(encoded)) === JSON.stringify([
      { lat: 52.5, lng: 13.4 },
      { lat: 52.502, lng: 13.4 },
    ]));
  const ctx = corridorContext(
    { ...ROUTE, geometry: encoded },
    { lat: 52.501, lng: 13.4, at: NOW },
  );
  report("context: encoded polyline geometry -> corridor active",
    ctx !== null && ctx.onRoute === true,
    JSON.stringify(ctx));
}
{
  /* Geometry-less route with located steps: axis from step locations. */
  const ctx = corridorContext(
    {
      distanceM: 200,
      durationS: 170,
      steps: [
        { instruction: "a", distanceM: 100, durationS: 85, location: { lat: 52.5, lng: 13.4 } },
        { instruction: "b", distanceM: 100, durationS: 85, location: { lat: 52.502, lng: 13.4 } },
      ],
    },
    { lat: 52.501, lng: 13.4, at: NOW },
  );
  report("context: located steps substitute for geometry",
    ctx !== null && ctx.onRoute === true,
    JSON.stringify(ctx));
}
{
  const ctx = corridorContext(
    {
      distanceM: 200,
      durationS: 170,
      steps: [{ instruction: "a", distanceM: 200, durationS: 170 }],
    },
    { lat: 52.501, lng: 13.4, at: NOW },
  );
  report("context: route without geometry or located steps -> null",
    ctx === null);
}

/* ----------------------------------------------------------------------- */
/* Honest failure modes of the context itself                              */
/* ----------------------------------------------------------------------- */

{
  const noRoute = corridorContext(null, { lat: 52.501, lng: 13.4, at: NOW });
  const noFix = corridorContext(ROUTE, null);
  const badFix = corridorContext(ROUTE, { lat: NaN, lng: 13.4, at: NOW });
  report("context: missing route/fix or non-finite fix -> null (never fabricated)",
    noRoute === null && noFix === null && badFix === null);
}
{
  const staleFix = corridorContext(ROUTE, {
    lat: 52.501,
    lng: 13.4,
    at: NOW - CORRIDOR_FIX_MAX_AGE_MS - 1,
  });
  report("context: stale GPS fix -> no corridor opinion",
    staleFix === null);
}

/* ----------------------------------------------------------------------- */
/* A. Object clearly irrelevant to the travel corridor                     */
/* ----------------------------------------------------------------------- */

{
  const w = world({
    obstacles: [{ class: "person", side: "left", distanceMeters: 8, confidence: 0.9 }],
  });
  const filtered = corridorFilter(w, ON_ROUTE);
  report("A: person 8 m to the side removed from corridor view",
    filtered !== null && filtered.obstacles.length === 0 &&
      filtered.obstacles !== w.obstacles && w.obstacles.length === 1,
    JSON.stringify(filtered && filtered.obstacles));
  report("A: gated attention announces nothing (no interruption)",
    gatedAttention(w, ON_ROUTE) === null);
}
{
  /* The sharp regression case: a side detection with UNKNOWN distance used
   * to fire a CRITICAL staircase announcement during navigation. */
  const w = world({
    obstacles: [{ class: "staircase", side: "left", distanceMeters: null, confidence: 0.8 }],
  });
  report("A: side staircase with unknown distance filtered while navigating",
    corridorFilter(w, ON_ROUTE) !== null &&
      corridorFilter(w, ON_ROUTE).obstacles.length === 0 &&
      gatedAttention(w, ON_ROUTE) === null);
}
{
  const w = world({
    obstacles: [{ class: "person", side: "left", distanceMeters: 8, confidence: 0.9 }],
  });
  report("A: filter is per-hazard (center hazard kept alongside a filtered side one)",
    corridorFilter(
      world({
        obstacles: [
          { class: "person", side: "left", distanceMeters: 8, confidence: 0.9 },
          { class: "chair", side: "center", distanceMeters: 1.5, confidence: 0.8 },
        ],
      }),
      ON_ROUTE,
    ).obstacles.length === 1);
}

/* ----------------------------------------------------------------------- */
/* B. Relevant obstruction ahead -> proactive guidance still generated     */
/* ----------------------------------------------------------------------- */

{
  const w = world({
    obstacles: [{ class: "chair", side: "center", distanceMeters: 1.5, confidence: 0.8 }],
  });
  const r = gatedAttention(w, ON_ROUTE);
  report("B: center obstruction within 2 m -> CAUTION preserved",
    r !== null && r.priority === "CAUTION" && r.key === "obstructionAhead",
    JSON.stringify(r && r.key));
  report("B: gate passes through when every hazard is on-corridor (no churn)",
    corridorFilter(w, ON_ROUTE) === null);
}
{
  const w = world({
    obstacles: [{ class: "person", side: "left", distanceMeters: 1, confidence: 0.9 }],
  });
  report("B: close side hazard within corridor half-width stays relevant",
    corridorFilter(w, ON_ROUTE) === null);
  const r = gatedAttention(w, ON_ROUTE);
  report("B: close side person is not announced by attention (not center, not stairs)",
    r === null);
}

/* ----------------------------------------------------------------------- */
/* C. Critical hazard interrupts ordinary navigation guidance              */
/* ----------------------------------------------------------------------- */

{
  const w = world({
    obstacles: [{ class: "staircase", side: "center", distanceMeters: 2, confidence: 0.9 }],
  });
  const r = gatedAttention(w, ON_ROUTE);
  report("C: in-corridor staircase -> CRITICAL, exact template",
    r !== null && r.priority === "CRITICAL" && r.message === "Stop. Stairs ahead.",
    JSON.stringify(r && r.message));
}
{
  /* Criticality survives the corridor gate and outranks the guidance band
   * machinery: priorities are ordered CRITICAL > CAUTION > GUIDANCE. */
  const nav = new NavigationGuidanceEngine();
  const guidance = nav.onTracking(
    { currentStep: 0, nextStep: 1, distanceToNextM: 80 },
    "en",
    1000,
  );
  const w = world({
    obstacles: [{ class: "staircase", side: "center", distanceMeters: 1, confidence: 0.9 }],
  });
  report("C: critical attention coexists with an ordinary GUIDANCE message",
    guidance.priority === "GUIDANCE" &&
      gatedAttention(w, ON_ROUTE).priority === "CRITICAL");
}

/* ----------------------------------------------------------------------- */
/* D. Stale perception is never treated as current                         */
/* ----------------------------------------------------------------------- */

{
  const w = world({
    lastUpdate: NOW - 7000,
    obstacles: [{ class: "staircase", side: "center", distanceMeters: 1, confidence: 0.9 }],
  });
  report("D: stale world state never announces (regression lock)",
    evaluateAttention(w) === null && gatedAttention(w, ON_ROUTE) === null);
}
{
  /* A stale FIX must not anchor a corridor; the gate falls back to
   * pass-through so stale position never suppresses fresh hazards. */
  const w = world({
    obstacles: [{ class: "chair", side: "left", distanceMeters: 9, confidence: 0.9 }],
  });
  report("D: corridorFilter with no context is a strict pass-through",
    corridorFilter(w, null) === null);
}

/* ----------------------------------------------------------------------- */
/* E. Camera movement / unstable frame -> no unjustified strong warning    */
/* ----------------------------------------------------------------------- */

{
  const store = new WorldStateStore();
  const sessionId = store.createSession("en");
  const mkObs = (xShift) => ({
    frameId: `f_${xShift}`,
    timestamp: NOW,
    confidence: 0.7,
    objects: [
      { id: "a", class: "person", confidence: 0.9, bbox: { x: 0.1 + xShift, y: 0.4, w: 0.2, h: 0.3 }, side: "left", distanceMeters: null },
      { id: "b", class: "chair", confidence: 0.9, bbox: { x: 0.7 + xShift, y: 0.5, w: 0.15, h: 0.2 }, side: "right", distanceMeters: null },
    ],
  });
  store.integrate(sessionId, mkObs(0));
  store.integrate(sessionId, mkObs(0.08)); // whole scene slid right: a pan
  const state = store.get(sessionId);
  const motions = state.obstacles.map((o) => o.motion?.direction);
  report("E: uniform lateral drift downgraded to static (camera moved, not objects)",
    motions.every((d) => d === "static" || d === undefined),
    JSON.stringify(motions));

  /* The same pan produces side detections of unknown distance; while
   * navigating, the corridor gate must keep them from interrupting. */
  report("E: unstable-frame side detections do not produce a warning while navigating",
    gatedAttention(state, ON_ROUTE) === null);
}

/* ----------------------------------------------------------------------- */
/* F. No detections is NEVER interpreted as "path clear" or "safe"         */
/* ----------------------------------------------------------------------- */

{
  const store = new WorldStateStore();
  const sessionId = store.createSession("en");
  store.integrate(sessionId, { frameId: "f1", timestamp: NOW, confidence: 0.3, objects: [] });
  const state = store.get(sessionId);
  report("F: no detections + low confidence -> path unknown (never clear)",
    state.walkablePath.status === "unknown",
    state.walkablePath.status);
}
{
  const w = world({ obstacles: [], vehicles: [] });
  report("F: gate on an empty scene is a pass-through (never fabricates 'clear')",
    corridorFilter(w, ON_ROUTE) === null);
  report("F: gated attention on empty scene is silence, not a clearance message",
    gatedAttention(w, ON_ROUTE) === null);
}

/* ----------------------------------------------------------------------- */
/* G. Route unavailable -> perception must not fabricate route relevance   */
/* ----------------------------------------------------------------------- */

{
  const w = world({
    obstacles: [{ class: "staircase", side: "left", distanceMeters: null, confidence: 0.8 }],
  });
  report("G: without a route the gate has no opinion",
    corridorContext(null, { lat: 52.501, lng: 13.4, at: NOW }) === null &&
      corridorFilter(w, null) === null);
  report("G: without a route, side hazards keep full (pre-gate) coverage",
    gatedAttention(w, null) !== null &&
      gatedAttention(w, null).priority === "CRITICAL");
}
{
  const w = world({
    obstacles: [{ class: "chair", side: "left", distanceMeters: 9, confidence: 0.9 }],
  });
  report("G: off-route user -> no filtering (no fabricated corridor)",
    corridorFilter(w, OFF_ROUTE) === null);
}

/* ----------------------------------------------------------------------- */
/* H. Priority system prevents conflicting speech                          */
/* ----------------------------------------------------------------------- */

{
  const nav = new NavigationGuidanceEngine();
  const first = nav.onTracking(
    { currentStep: 0, nextStep: 1, distanceToNextM: 80 },
    "en",
    1000,
  );
  const repeat = nav.onTracking(
    { currentStep: 0, nextStep: 1, distanceToNextM: 75 },
    "en",
    1000 + 200,
  );
  const forced = nav.onOffRoute("en", 1000 + 300);
  report("H: ordinary guidance dedupes within the minimum interval",
    first.speak === true && repeat.speak === false,
    `${first.reason} -> ${repeat.reason}`);
  report("H: reroute event is never swallowed by the guidance interval",
    forced.speak === true,
    forced.reason);
  report("H: minimum interval matches the documented constant",
    MIN_GUIDANCE_INTERVAL_MS === 3000);
}
{
  const engine = new SafetyPriorityEngine({ mobilityGuidance: async () => ({ message: "x" }) });
  const obs = { frameId: "f_h", timestamp: NOW, objects: [], confidence: 0.7 };
  const cautiousWorld = world({
    walkablePath: {
      status: "obstructed",
      nearestObstacle: { class: "chair", side: "center", distanceMeters: 2 },
    },
    obstacles: [{ class: "chair", side: "center", distanceMeters: 2, confidence: 0.8 }],
  });
  const caution = engine.evaluateRules(cautiousWorld, obs);
  const criticalWorld = world({
    vehicles: [
      { class: "car", side: "right", distanceMeters: 3, confidence: 0.9, motion: { direction: "towards", speed: 1 } },
    ],
  });
  const critical = engine.evaluateRules(criticalWorld, obs);
  report("H: CAUTION does not suppress a later CRITICAL (rules engine)",
    caution?.decision.priority === "CAUTION" &&
      critical?.decision.priority === "CRITICAL" &&
      critical.speak === true);
}
{
  /* Perception CAUTION and navigation GUIDANCE are separate channels: a
   * corridor hazard fires even while navigation is mid-announcement. */
  const nav = new NavigationGuidanceEngine();
  nav.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 40 }, "en", 1000);
  const w = world({
    obstacles: [{ class: "staircase", side: "center", distanceMeters: 1.2, confidence: 0.9 }],
  });
  report("H: in-corridor CRITICAL fires independently of navigation state",
    gatedAttention(w, ON_ROUTE).priority === "CRITICAL");
}

/* ----------------------------------------------------------------------- */
/* Constants sanity                                                        */
/* ----------------------------------------------------------------------- */

report("constants: corridor thresholds are the documented values",
  CORRIDOR_HALF_WIDTH_M === 4 && CORRIDOR_OFF_ROUTE_M === 35 &&
    CORRIDOR_FIX_MAX_AGE_MS === 10000);

console.log(`\nphase17-route-relevance: ${pass} passed, ${fail} failed  (hermetic)`);
process.exit(fail === 0 ? 0 : 1);

/* Minimal standard Google precision-5 polyline encoder (test helper). */
function encodePolyline(points) {
  let out = "";
  let prevLat = 0;
  let prevLng = 0;
  for (const [lat, lng] of points) {
    const iLat = Math.round(lat * 1e5);
    const iLng = Math.round(lng * 1e5);
    out += encodeValue(iLat - prevLat);
    out += encodeValue(iLng - prevLng);
    prevLat = iLat;
    prevLng = iLng;
  }
  return out;
}

function encodeValue(value) {
  let v = value < 0 ? ~(value << 1) : value << 1;
  let out = "";
  do {
    let digit = v & 0x1f;
    v >>>= 5;
    if (v > 0) digit |= 0x20;
    out += String.fromCharCode(digit + 63);
  } while (v > 0);
  return out;
}
