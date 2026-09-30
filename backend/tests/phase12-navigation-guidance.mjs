/**
 * Phase 12 — Deterministic navigation guidance + off-route decision tests.
 *
 * Hermetic: pure logic, injected timestamps, no network, no LLM.
 *
 * Usage: node backend/tests/phase12-navigation-guidance.mjs
 */

import {
  NavigationGuidanceEngine,
  offRouteDecision,
  spokenDistance,
  MANEUVER_BANDS_M,
  MIN_GUIDANCE_INTERVAL_MS,
  OFF_ROUTE_ENTER_M,
  OFF_ROUTE_EXIT_M,
  OFF_ROUTE_COOLDOWN_MS,
} from "../services/navigationGuidance.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

function engine() {
  return new NavigationGuidanceEngine({ minIntervalMs: 0 });
}

/* --------------------------- constants ------------------------------- */

report("bands are 80/40/15 m",
  MANEUVER_BANDS_M.join(",") === "80,40,15");
report("min guidance interval is 3000 ms", MIN_GUIDANCE_INTERVAL_MS === 3000);
report("off-route enter 35 / exit 20 / cooldown 30s",
  OFF_ROUTE_ENTER_M === 35 && OFF_ROUTE_EXIT_M === 20 &&
  OFF_ROUTE_COOLDOWN_MS === 30000);

/* ------------------------- spokenDistance ---------------------------- */

report("spokenDistance: metres", spokenDistance(80) === "80 metres");
report("spokenDistance: rounds", spokenDistance(79.6) === "80 metres");
report("spokenDistance: kilometres", spokenDistance(1234) === "1.2 kilometres");
report("spokenDistance: invalid", spokenDistance(NaN) === "an unknown distance");

/* ------------------------ step-change announcements ------------------ */

{
  const e = engine();
  const r = e.onStepChange(0, "Head east on Station Road", "en", 1000);
  report("step change announces new instruction", r.speak === true &&
    r.message === "Head east on Station Road", r.message);
}
{
  const e = engine();
  e.onStepChange(0, "A", "en", 1000);
  const r = e.onStepChange(0, "A", "en", 2000);
  report("same step announcement is deduplicated", r.speak === false);
}
{
  const e = new NavigationGuidanceEngine({ minIntervalMs: 5000 });
  e.onStepChange(0, "A", "en", 1000);
  const r = e.onStepChange(1, "B", "en", 3000);
  report("step change respects min interval", r.speak === false &&
    r.reason === "interval");
}

/* --------------------------- maneuver bands -------------------------- */

{
  const e = engine();
  const first = e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 100 }, "en", 1000);
  const b80 = e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 80 }, "en", 1100);
  report("80 m band announces", b80.speak === true &&
    b80.message === "In 80 metres, continue straight.", b80.message);
  report("no announcement before any band", first.speak === false);
}
{
  const e = engine();
  e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 80 }, "en", 1000);
  const again = e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 75 }, "en", 1100);
  report("same band not repeated on every GPS update", again.speak === false);
}
{
  const e = engine();
  e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 80 }, "en", 1000);
  const b40 = e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 40 }, "en", 1100);
  const b15 = e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 15 }, "en", 1200);
  report("40 m and 15 m bands announce", b40.speak && b15.speak);
}
{
  const e = engine();
  e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 80 }, "en", 1000);
  e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 40 }, "en", 1100);
  e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 15 }, "en", 1200);
  const again = e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 10 }, "en", 1300);
  report("bands never repeat within a step", again.speak === false);
}
{
  const e = engine();
  e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 15 }, "en", 1000);
  const r = e.onTracking({ currentStep: 1, nextStep: -1, distanceToNextM: 14 }, "en", 1100);
  report("new step re-announces (step-change wins over band)", r.speak === true &&
    r.reason === "step:1", r.reason);
}
{
  const e = engine();
  const r = e.onTracking({ currentStep: 1, nextStep: -1, distanceToNextM: 14 }, "en", 1000);
  report("last-step 15 m band announces destination approach",
    r.speak === true && /destination/.test(r.message), r.message);
}

/* ------------------------ multilingual guidance ---------------------- */

{
  const e = engine();
  e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 40 }, "hi", 1000);
  const r = e.onTracking({ currentStep: 0, nextStep: 1, distanceToNextM: 15 }, "hi", 1100);
  report("hi: maneuver band in Hindi", r.speak === true &&
    /40 metres/.test(r.message) === false && r.message.length > 0, r.message);
}
{
  const e = engine();
  const r = e.onTracking({ arrived: true }, "mr", 1000);
  report("mr: arrival in Marathi", r.speak === true &&
    r.message === "तुम्ही पोहोचला आहात.", r.message);
}
{
  const e = engine();
  const r = e.onTracking({ arrived: true }, "fr", 1000);
  report("unsupported language falls back to English arrival",
    r.message === "You have arrived.", r.message);
}

/* ------------------------ rerouting announcements -------------------- */

{
  const e = engine();
  const r = e.onOffRoute("en", 1000);
  report("off-route announces recalculation", r.speak === true &&
    /Recalculating/.test(r.message), r.message);
}
{
  const e = engine();
  const r = e.onRerouted(350, "en", 1000);
  report("reroute success announces remaining distance",
    r.speak === true && /350 metres/.test(r.message), r.message);
}
{
  const e = engine();
  const r1 = e.onRerouteFailed(false, "en", 1000);
  const r2 = e.onRerouteFailed(true, "en", 2000);
  report("reroute failure: retry message first, final message second",
    r1.speak && r2.speak && r1.message !== r2.message &&
    /stopped/.test(r2.message), r2.message);
}
{
  const e = engine();
  const r1 = e.onRerouteFailed(false, "en", 1000);
  const r2 = e.onRerouteFailed(false, "en", 2000);
  report("reroute failure CAUTION repeats (safety overrides dedup)",
    r1.speak && r2.speak);
}

/* ------------------------ off-route decision ------------------------- */

{
  const r = offRouteDecision(false, 40, 1000, null);
  report("off-route: enters beyond 35 m", r.offRoute === true &&
    r.transition === true, JSON.stringify(r));
}
{
  const r = offRouteDecision(false, 10, 1000, null);
  report("slight GPS deviation does not trigger off-route",
    r.offRoute === false && r.transition === false);
}
{
  const r = offRouteDecision(true, 25, 2000, null);
  report("hysteresis: 25 m keeps off-route (exit needs <= 20 m)",
    r.offRoute === true && r.transition === false);
}
{
  const r = offRouteDecision(true, 20, 2000, null);
  report("hysteresis: back within 20 m clears off-route",
    r.offRoute === false && r.transition === true);
}
{
  const r = offRouteDecision(false, 50, 2000, 1000);
  report("cooldown suppresses re-entry right after a reroute",
    r.offRoute === false && r.suppressed === true, JSON.stringify(r));
}
{
  const r = offRouteDecision(false, 50, 40000, 1000);
  report("off-route allowed again after cooldown", r.offRoute === true);
}
{
  const r = offRouteDecision(false, NaN, 1000, null);
  report("invalid distance keeps previous state", r.offRoute === false &&
    r.transition === false);
}

console.log(`\nphase12-navigation-guidance: ${pass} passed, ${fail} failed  (hermetic)`);
process.exit(fail === 0 ? 0 : 1);
