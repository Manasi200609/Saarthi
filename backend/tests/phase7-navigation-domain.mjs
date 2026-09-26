/**
 * P1 — Navigation domain tests.
 *
 * LABEL: UNIT + MOCK-ONLY. Fully hermetic: no internet, no maps, no GPS, no
 * Cloudinary, no Groq, no Gemini, no MongoDB, no server. Exercises the
 * navigation domain (model, validation, transitions, freshness, store) and
 * its separation from the perception world state.
 *
 * Usage: node backend/tests/phase7-navigation-domain.mjs
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NavigationSessionStore,
  NavigationValidationError,
  NAVIGATION_STATUSES,
  VALID_TRANSITIONS,
  ROUTE_FRESH_MS,
  makeOrigin,
  makeDestination,
  makeSelectedPlace,
  makeRoute,
  makeRouteStep,
  makeNavigationState,
  routeFreshness,
  isRouteFresh,
} from "../services/navigationState.js";
import { WorldStateStore } from "../services/worldState.js";

let pass = 0;
let fail = 0;
function report(name, ok, detail) {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

const expectThrows = (fn, pattern, label) => {
  try {
    fn();
    report(label, false, "no error thrown");
    return null;
  } catch (e) {
    const ok =
      e instanceof NavigationValidationError &&
      (!pattern || pattern.test(e.message));
    report(label, ok, ok ? "" : String(e));
    return e;
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Valid fixtures reused across tests.
const ORIGIN = { lat: 18.5204, lng: 73.8567, accuracyM: 12, timestamp: Date.now() };
const DEST = { query: "pharmacy", lat: 18.5215, lng: 73.857 };
const PLACE = { id: "p1", name: "City Pharmacy", category: "pharmacy", lat: 18.5215, lng: 73.857, address: "MG Road" };
const ROUTE = {
  distanceM: 610,
  durationS: 480,
  geometry: [[18.5204, 73.8567], [18.521, 73.8568], [18.5215, 73.857]],
  steps: [
    { instruction: "Head north", distanceM: 120, durationS: 90, maneuver: "depart", location: { lat: 18.5204, lng: 73.8567 } },
    { instruction: "Turn right", distanceM: 310, durationS: 250, maneuver: "turn-right", location: { lat: 18.521, lng: 73.8568 } },
    { instruction: "Arrive at destination", distanceM: 180, durationS: 140, maneuver: "arrive", location: { lat: 18.5215, lng: 73.857 } },
  ],
};

// ---------------------------------------------------------------------------
// 1. Session creation
// ---------------------------------------------------------------------------
{
  const store = new NavigationSessionStore();
  const s = store.create();
  report("1. create IDLE navigation session", s.status === "IDLE" && typeof s.sessionId === "string" && s.sessionId.startsWith("nav_"), s.sessionId);
  const got = store.get(s.sessionId);
  report("1b. created session retrievable via get()", got !== null && got.status === "IDLE");
  report("1c. session model has the full contracted shape", ["sessionId", "status", "origin", "destination", "selectedPlace", "route", "currentStep", "nextStep", "distanceToNextM", "progress", "lastRouteAt", "routeFreshnessMs", "createdAt", "updatedAt"].every((k) => k in got));
}

// ---------------------------------------------------------------------------
// 2–5. Origin / coordinate validation
// ---------------------------------------------------------------------------
{
  report("2. valid origin accepted", (() => { const o = makeOrigin(ORIGIN); return o.lat === 18.5204 && o.accuracyM === 12 && typeof o.timestamp === "number"; })());
  expectThrows(() => makeOrigin({ ...ORIGIN, lat: 91 }), /outside valid range/, "3. invalid latitude rejected (91)");
  expectThrows(() => makeOrigin({ ...ORIGIN, lat: -90.5 }), /outside valid range/, "3b. invalid latitude rejected (-90.5)");
  expectThrows(() => makeOrigin({ ...ORIGIN, lng: 181 }), /outside valid range/, "4. invalid longitude rejected (181)");
  expectThrows(() => makeOrigin({ ...ORIGIN, lng: -180.1 }), /outside valid range/, "4b. invalid longitude rejected (-180.1)");
  expectThrows(() => makeOrigin({ ...ORIGIN, lat: NaN }), /finite number/, "5. NaN latitude rejected");
  expectThrows(() => makeOrigin({ ...ORIGIN, lng: Infinity }), /finite number/, "5b. infinite longitude rejected");
  expectThrows(() => makeOrigin({ ...ORIGIN, lat: "18.5" }), /finite number/, "5c. string latitude rejected (no coercion)");
  expectThrows(() => makeOrigin(null), /must be an object/, "5d. non-object origin rejected");
  // Boundary values must be accepted.
  let boundaryOk = true;
  try {
    makeOrigin({ lat: 90, lng: 180 });
    makeOrigin({ lat: -90, lng: -180 });
  } catch { boundaryOk = false; }
  report("5e. boundary coordinates (+90/-90, +180/-180) accepted", boundaryOk);
}

// ---------------------------------------------------------------------------
// 6–9. Route validation
// ---------------------------------------------------------------------------
{
  expectThrows(() => makeRoute({ ...ROUTE, distanceM: -5 }), /must be >= 0/, "6. negative route distance rejected");
  expectThrows(() => makeRoute({ ...ROUTE, durationS: -1 }), /must be >= 0/, "7. negative route duration rejected");
  expectThrows(() => makeRouteStep({ ...ROUTE.steps[0], distanceM: -3 }), /must be >= 0/, "7b. negative step distance rejected");
  expectThrows(() => makeRoute({ ...ROUTE, steps: "not-an-array" }), /steps must be an array/, "8. malformed route rejected (steps not array)");
  expectThrows(() => makeRoute({ ...ROUTE, steps: [{ distanceM: 10, durationS: 5 }] }), /instruction/, "8b. malformed route rejected (step without instruction)");
  expectThrows(() => makeRoute({ ...ROUTE, geometry: 42 }), /geometry/, "8c. malformed route rejected (garbage geometry type)");
  const r = makeRoute(ROUTE);
  report("9. valid route accepted", r.distanceM === 610 && r.steps.length === 3 && r.steps[1].maneuver === "turn-right" && r.steps[2].location.lat === 18.5215);
  const r2 = makeRoute({ distanceM: 610, durationS: 480, geometry: "u`zFfpcB??_" });
  report("9b. encoded-polyline string geometry accepted", r2.geometry === "u`zFfpcB??_" && r2.steps.length === 0);
  expectThrows(() => makeDestination({ ...DEST, query: "  " }), /non-empty string/, "9c. empty destination query rejected");
  expectThrows(() => makeSelectedPlace({ ...PLACE, name: "" }), /non-empty string/, "9d. empty place name rejected");
}

// ---------------------------------------------------------------------------
// 10–14. Transitions
// ---------------------------------------------------------------------------
{
  const store = new NavigationSessionStore();
  const id = store.create().sessionId;
  const started = store.start(id, { origin: ORIGIN, destination: DEST, selectedPlace: PLACE, route: ROUTE });
  report("10. IDLE -> NAVIGATING with journey data", started.status === "NAVIGATING" && started.origin.lat === 18.5204 && started.destination.query === "pharmacy" && started.selectedPlace.name === "City Pharmacy");
  report("10b. start anchors tracking to first step", started.currentStep === -1 && started.nextStep === 0 && started.distanceToNextM === 120);
  const rerouting = store.beginRerouting(id);
  report("11. NAVIGATING -> REROUTING", rerouting.status === "REROUTING");
  const back = store.completeRerouting(id, { ...ROUTE, distanceM: 540 });
  report("12. REROUTING -> NAVIGATING with a new route", back.status === "NAVIGATING" && back.route.distanceM === 540 && back.lastRouteAt !== null);
  report("12b. new route re-anchors maneuver tracking", back.currentStep === -1 && back.nextStep === 0 && back.distanceToNextM === 120);
  const reached = store.markReached(id);
  report("13. NAVIGATING -> REACHED", reached.status === "REACHED");

  const id2 = store.create().sessionId;
  store.start(id2, { origin: ORIGIN, destination: DEST });
  const failed = store.markFailed(id2, "route provider unavailable");
  report("14. NAVIGATING -> FAILED with reason", failed.status === "FAILED" && failed.failureReason === "route provider unavailable");
}

// ---------------------------------------------------------------------------
// 15. Invalid transitions
// ---------------------------------------------------------------------------
{
  const store = new NavigationSessionStore();
  const id = store.create().sessionId;
  store.start(id, { origin: ORIGIN, destination: DEST });
  store.markReached(id);
  expectThrows(() => store.start(id, { origin: ORIGIN, destination: DEST }), /illegal transition REACHED -> NAVIGATING/, "15. REACHED -> NAVIGATING rejected without explicit reset");
  expectThrows(() => store.beginRerouting(id), /illegal transition REACHED -> REROUTING/, "15b. REACHED -> REROUTING rejected");
  expectThrows(() => store.markReached(id), /illegal transition REACHED -> REACHED/, "15c. REACHED -> REACHED rejected");
  expectThrows(() => store.markFailed(id, "x"), /illegal transition REACHED -> FAILED/, "15d. REACHED -> FAILED rejected");
  expectThrows(() => store.markReached(store.create().sessionId), /illegal transition IDLE -> REACHED/, "15e. IDLE -> REACHED rejected");
  const id2 = store.create().sessionId;
  store.start(id2, { origin: ORIGIN, destination: DEST });
  store.markFailed(id2, "down");
  expectThrows(() => store.completeRerouting(id2, ROUTE), /illegal transition FAILED -> NAVIGATING/, "15f. FAILED -> NAVIGATING rejected");
  // Transition table itself has no leaks.
  const tableOk = NAVIGATION_STATUSES.every((s) => Array.isArray(VALID_TRANSITIONS[s]) && VALID_TRANSITIONS[s].every((t) => NAVIGATION_STATUSES.includes(t)));
  report("15g. transition table is closed over declared statuses", tableOk);
}

// ---------------------------------------------------------------------------
// 16–17. Route freshness (route only — never a GPS concept)
// ---------------------------------------------------------------------------
{
  const store = new NavigationSessionStore();
  const id = store.create().sessionId;
  const idleState = store.get(id);
  report("16. no route yet -> freshness 'unavailable'", routeFreshness(idleState) === "unavailable" && isRouteFresh(idleState) === false);
  store.start(id, { origin: ORIGIN, destination: DEST, route: ROUTE });
  const t0 = Date.now();
  const started = store.get(id);
  report("16b. route just set -> 'fresh'", routeFreshness(started, t0) === "fresh" && isRouteFresh(started, t0) === true);
  const tStale = t0 + ROUTE_FRESH_MS + 1;
  report("17. route older than threshold -> 'stale' (deterministic injected now)", routeFreshness(started, tStale) === "stale" && isRouteFresh(started, tStale) === false);
  const store2 = new NavigationSessionStore();
  const id2 = store2.create().sessionId;
  store2.start(id2, { origin: ORIGIN, destination: DEST, route: ROUTE });
  store2.updateTracking(id2, {}); // no-op touch; freshness must not reset without a route change
  await sleep(40);
  const s2 = store2.get(id2);
  report("17b. freshness threshold is per-session configurable (30ms here)", (() => {
    const st = makeNavigationState({ sessionId: "x", status: "NAVIGATING", routeFreshnessMs: 30, lastRouteAt: Date.now() - 60, route: makeRoute(ROUTE) });
    return routeFreshness(st) === "stale";
  })());
  report("17c. freshness is computed, not stored", !("routeFreshness" in s2) && s2.lastRouteAt !== null);
}

// ---------------------------------------------------------------------------
// 18–20. Session store
// ---------------------------------------------------------------------------
{
  const store = new NavigationSessionStore();
  report("18. unknown session -> get() null", store.get("nav_missing") === null && store.get("") === null && store.get(42) === null);
  expectThrows(() => store.start("nav_missing", { origin: ORIGIN, destination: DEST }), /unknown navigation session/, "18b. operations on unknown session throw");

  const id = store.create().sessionId;
  store.start(id, { origin: ORIGIN, destination: DEST, route: ROUTE });
  const updated = store.updateTracking(id, { currentStep: 0, nextStep: 1, distanceToNextM: 250, progress: 0.4 });
  report("19. updateTracking applies partial updates", updated.currentStep === 0 && updated.nextStep === 1 && updated.distanceToNextM === 250 && updated.progress === 0.4);
  expectThrows(() => store.updateTracking(id, { currentStep: 9 }), /outside route/, "19b. step index outside route rejected");
  expectThrows(() => store.updateTracking(id, { progress: 1.5 }), /within \[0, 1\]/, "19c. progress > 1 rejected");
  expectThrows(() => store.updateTracking(id, { progress: -0.1 }), /within \[0, 1\]/, "19d. negative progress rejected");
  expectThrows(() => store.updateTracking(store.create().sessionId, { progress: 0.1 }), /not valid from status IDLE/, "19e. tracking invalid outside NAVIGATING");

  const snap = store.get(id);
  snap.status = "REACHED"; // simulate an LLM/outside mutation of a handed-out copy
  const after = store.get(id);
  report("20. get() returns defensive copies — status cannot be mutated externally", after.status === "NAVIGATING");
  const reset = store.reset(id);
  report("20b. reset from terminal journey returns fresh IDLE (same handle)", reset.status === "IDLE" && reset.sessionId === id && reset.route === undefined && reset.destination === undefined && reset.selectedPlace === undefined && reset.origin === undefined && reset.progress === 0 && reset.lastRouteAt === null);
  report("20c. after reset the session can start a NEW journey", store.start(id, { origin: ORIGIN, destination: DEST }).status === "NAVIGATING");
  report("20d. delete removes the session", store.delete(id) === true && store.get(id) === null && store.delete(id) === false);
}

// ---------------------------------------------------------------------------
// 21. Independence from WorldState
// ---------------------------------------------------------------------------
{
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(join(here, "..", "services", "navigationState.js"), "utf8");
  report("21. navigation domain imports nothing from the perception pipeline", !/worldState|guidance\.js/.test(source));
  const navStore = new NavigationSessionStore();
  const wsStore = new WorldStateStore();
  const navId = navStore.create().sessionId;
  const wsId = wsStore.createSession("en");
  report("21b. stores are separate: a navigation session is not a world state", wsStore.get(navId) === null && navStore.get(wsId) === null && navId !== wsId);
  const navState = makeNavigationState({ sessionId: "x" });
  report("21c. navigation state carries no perception fields (different truths)", !("walkablePath" in navState) && !("vehicles" in navState) && !("obstacles" in navState) && !("perceptionDegraded" in navState));
}

// ---------------------------------------------------------------------------
// 22. Start-time validation is atomic (no partial state on bad input)
// ---------------------------------------------------------------------------
{
  const store = new NavigationSessionStore();
  const id = store.create().sessionId;
  expectThrows(() => store.start(id, { origin: { ...ORIGIN, lat: 999 }, destination: DEST }), /outside valid range/, "22. invalid start input rejected");
  const s = store.get(id);
  report("22b. failed start leaves the session untouched (still IDLE, no partial data)", s.status === "IDLE" && s.origin === undefined && s.destination === undefined);
  expectThrows(() => store.start(id, { origin: ORIGIN }), /destination/, "22c. start without destination rejected");
  expectThrows(() => store.start(id, { destination: DEST }), /origin/, "22d. start without origin rejected");
  expectThrows(() => store.completeRerouting(store.create().sessionId), /requires a route/, "22e. reroute completion without a route rejected");
  expectThrows(() => store.markFailed(id, ""), /non-empty string/, "22f. failure requires a reason");
  expectThrows(() => makeNavigationState({ status: "WARPING" }), /must be one of/, "22g. invalid status rejected");
}

console.log(`\nphase7-navigation-domain: ${pass} passed, ${fail} failed  (unit + mock-only — fully hermetic)`);
process.exit(fail === 0 ? 0 : 1);
