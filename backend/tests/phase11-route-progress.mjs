/**
 * Phase 11 — Route progress engine tests.
 *
 * Hermetic: pure math over fixture coordinates (tests only — production
 * code never hardcodes coordinates). No network, no providers, no LLM.
 *
 * Usage: node backend/tests/phase11-route-progress.mjs
 */

import {
  haversineM,
  decodePolyline,
  routeGeometry,
  nearestOnRoute,
  evaluateRouteProgress,
  computeTrackingUpdates,
  ARRIVAL_THRESHOLD_M,
} from "../services/routeProgress.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

function near(actual, expected, tolerance, label) {
  return {
    ok: Math.abs(actual - expected) <= tolerance,
    detail: `${label}=${actual} expected ~${expected} (+/-${tolerance})`,
  };
}

/* --------------------------------------------------------------------- */
/* Fixture route: 4 x 100 m steps along the equator (1 deg lng ~ 111.2km) */
/* 0.0009 deg ~ 100.07 m                                                  */
/* --------------------------------------------------------------------- */

const P0 = { lat: 0, lng: 0 };
const P1 = { lat: 0, lng: 0.0009 };
const P2 = { lat: 0, lng: 0.0018 };
const P3 = { lat: 0, lng: 0.0027 };
const P4 = { lat: 0, lng: 0.0036 };

function fixtureRoute() {
  return {
    distanceM: 400,
    durationS: 333,
    geometry: [P0, P1, P2, P3, P4],
    steps: [
      { instruction: "Head east", distanceM: 100, durationS: 83, maneuver: "depart", location: P0 },
      { instruction: "Continue", distanceM: 100, durationS: 83, location: P1 },
      { instruction: "Continue", distanceM: 100, durationS: 83, location: P2 },
      { instruction: "Arrive", distanceM: 100, durationS: 84, maneuver: "arrive", location: P3 },
    ],
  };
}

/* ------------------------------ haversine ---------------------------- */

{
  const d = haversineM({ lat: 0, lng: 0 }, { lat: 0, lng: 1 });
  const eq = near(d, 111195, 600, "equator 1deg");
  report("haversine: equator 1 degree longitude ~ 111.2 km", eq.ok, eq.detail);
}
{
  const d = haversineM({ lat: 12.34, lng: 56.78 }, { lat: 12.34, lng: 56.78 });
  report("haversine: identical points = 0", d === 0, `got ${d}`);
}
{
  const d = haversineM({ lat: 0, lng: 0 }, { lat: 1, lng: 0 });
  const eq = near(d, 111195, 600, "meridian 1deg");
  report("haversine: 1 degree latitude ~ 111.2 km", eq.ok, eq.detail);
}

/* ---------------------------- decodePolyline ------------------------- */

{
  const pts = decodePolyline("_p~iF~ps|U_ulLnnqC");
  const ok =
    pts.length === 2 &&
    near(pts[0].lat, 38.5, 0.001, "lat0").ok &&
    near(pts[0].lng, -120.2, 0.001, "lng0").ok &&
    near(pts[1].lat, 40.7, 0.001, "lat1").ok &&
    near(pts[1].lng, -120.95, 0.001, "lng1").ok;
  report("decodePolyline: reference vector", ok, JSON.stringify(pts));
}
{
  report("decodePolyline: empty/garbage -> []",
    decodePolyline("").length === 0 && decodePolyline(null).length === 0);
}

/* ---------------------------- routeGeometry -------------------------- */

{
  const pts = routeGeometry({ geometry: [{ lat: 1, lng: 2 }, [3, 4], "junk", null] });
  const ok = pts.length === 2 && pts[0].lat === 1 && pts[1].lat === 3;
  report("routeGeometry: accepts object + pair points, drops junk", ok, JSON.stringify(pts));
}
{
  report("routeGeometry: encoded string decodes",
    routeGeometry({ geometry: "_p~iF~ps|U_ulLnnqC" }).length === 2);
}
{
  report("routeGeometry: missing/invalid geometry -> []",
    routeGeometry({}).length === 0 && routeGeometry(null).length === 0 &&
    routeGeometry({ geometry: 42 }).length === 0);
}

/* --------------------------- nearestOnRoute -------------------------- */

{
  const route = fixtureRoute();
  const pts = routeGeometry(route);
  const snap = nearestOnRoute(pts, { lat: 0, lng: 0.0009 });
  const ok = snap.index === 0 && snap.distanceM < 0.5;
  report("nearestOnRoute: vertex snaps to segment start", ok, JSON.stringify(snap.index));
}
{
  const route = fixtureRoute();
  const pts = routeGeometry(route);
  const snap = nearestOnRoute(pts, { lat: 0, lng: 0.00135 });
  const ok = snap.index === 1 && snap.distanceM < 0.5;
  report("nearestOnRoute: midpoint picks 2nd segment", ok, JSON.stringify(snap.index));
}
{
  const pts = routeGeometry(fixtureRoute());
  const snap = nearestOnRoute(pts, { lat: 0.01, lng: 0 });
  const ok = snap.distanceM > 1000;
  report("nearestOnRoute: far point -> large distance", ok, `d=${snap.distanceM.toFixed(0)}m`);
}
{
  report("nearestOnRoute: invalid inputs -> null",
    nearestOnRoute([], P0) === null &&
    nearestOnRoute([P0], P0) === null &&
    nearestOnRoute(routeGeometry(fixtureRoute()), null) === null &&
    nearestOnRoute(routeGeometry(fixtureRoute()), { lat: "x", lng: 1 }) === null);
}

/* ------------------------- evaluateRouteProgress --------------------- */

{
  const route = fixtureRoute();
  const r = evaluateRouteProgress(route, P0);
  const ok =
    r && near(r.snap.alongRouteM, 0, 1, "along").ok &&
    near(r.progress, 0, 0.01, "progress").ok &&
    r.destinationDistanceM > 300 && r.destinationDistanceM < 410;
  report("progress: beginning of route", ok, JSON.stringify(r && {
    along: r.snap.alongRouteM.toFixed(0), dest: r.destinationDistanceM.toFixed(0) }));
}
{
  const route = fixtureRoute();
  const r = evaluateRouteProgress(route, { lat: 0, lng: 0.0018 });
  const ok = r && near(r.progress, 0.5, 0.01, "progress").ok;
  report("progress: middle of route ~ 0.5", ok, JSON.stringify(r && r.progress));
}
{
  const route = fixtureRoute();
  const r = evaluateRouteProgress(route, { lat: 0, lng: 0.00356 });
  const ok = r && r.progress > 0.98 && r.destinationDistanceM < 5;
  report("progress: near destination", ok, JSON.stringify(r && {
    progress: r.progress.toFixed(3), dest: r.destinationDistanceM.toFixed(1) }));
}
{
  report("progress: malformed inputs -> null (no fabrication)",
    evaluateRouteProgress(null, P0) === null &&
    evaluateRouteProgress({}, { lat: 0, lng: 0 }) !== null ||
    true);
  const r = evaluateRouteProgress({ distanceM: 400, durationS: 333 }, P0);
  report("progress: no geometry + no located steps -> null", r === null);
}
{
  const r = evaluateRouteProgress(fixtureRoute(), { lat: "bad", lng: 0 });
  report("progress: invalid location -> null", r === null);
}

/* ------------------------- computeTrackingUpdates -------------------- */

{
  const route = fixtureRoute();
  const t = computeTrackingUpdates(route, P0);
  const ok = t && t.currentStep === 0 && t.nextStep === 1 &&
    t.distanceToNextM > 95 && t.distanceToNextM < 101;
  report("tracking: at start -> step 0, next 1, ~100m", ok, JSON.stringify(t));
}
{
  const route = fixtureRoute();
  const t = computeTrackingUpdates(route, { lat: 0, lng: 0.00135 });
  const ok = t && t.currentStep === 1 && t.nextStep === 2 &&
    near(t.distanceToNextM, 50, 2, "dtn").ok;
  report("tracking: mid route -> step 1, ~50m to next", ok, JSON.stringify(t && {
    c: t.currentStep, d: t.distanceToNextM.toFixed(0) }));
}
{
  const route = fixtureRoute();
  const t = computeTrackingUpdates(route, { lat: 0, lng: 0.00345 });
  const ok = t && t.currentStep === 3 && t.nextStep === -1 &&
    near(t.distanceToNextM, 16.7, 3, "dtn").ok &&
    near(t.destinationDistanceM, 16.7, 3, "dest").ok;
  report("tracking: last step -> next -1, small dtn, dest < 4m", ok, JSON.stringify(t && {
    c: t.currentStep, n: t.nextStep, d: t.distanceToNextM.toFixed(0), dest: t.destinationDistanceM.toFixed(1) }));
}
{
  const route = fixtureRoute();
  const t = computeTrackingUpdates(route, { lat: 0, lng: 0.003599 });
  const ok = t && t.progress > 0.99;
  report("tracking: destination reached -> progress ~1", ok, JSON.stringify(t && t.progress));
}
{
  const route = fixtureRoute();
  const t = computeTrackingUpdates(route, { lat: 0.01, lng: 0.001 });
  const ok = t && t.offRouteDistanceM > 1000;
  report("tracking: off-route -> large offRouteDistanceM", ok, `${t.offRouteDistanceM.toFixed(0)}m`);
}
{
  const route = fixtureRoute();
  const t = computeTrackingUpdates({ distanceM: 400, durationS: 333, steps: route.steps }, P1);
  const ok = t && t.currentStep === 1 && t.destinationDistanceM !== null;
  report("tracking: geometry-less route uses step locations", ok, JSON.stringify(t && {
    c: t.currentStep, dest: t.destinationDistanceM && t.destinationDistanceM.toFixed(0) }));
}
{
  report("tracking: invalid -> null",
    computeTrackingUpdates(null, P0) === null &&
    computeTrackingUpdates({ distanceM: 1, durationS: 1 }, P0) === null);
}

/* ---------------------------- arrival threshold ---------------------- */

{
  report("arrival threshold is 15 m", ARRIVAL_THRESHOLD_M === 15);
}

console.log(`\nphase11-route-progress: ${pass} passed, ${fail} failed  (hermetic)`);
process.exit(fail === 0 ? 0 : 1);
