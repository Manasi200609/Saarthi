/**
 * P5 - Route planning tests. Fully hermetic: no network, no maps API, no LLM.
 *
 * Usage: node backend/tests/phase10-route-planning.mjs
 */
import {
  RoutePlanningService,
  RoutePlanningError,
  ROUTE_ERROR_CODES,
  validateOrigin,
  validateDestination,
  makeWalkingRoute,
} from "../services/routePlanning.js";
import { MockRouteProvider } from "../providers/mockRoutes.js";
import {
  NavigationSessionStore,
  makeRoute as p1MakeRoute,
  routeFreshness,
} from "../services/navigationState.js";
import {
  parseDestinationIntent,
} from "../services/destinationIntent.js";
import {
  PlaceSearchService,
} from "../services/placeSearch.js";
import { MockPlacesProvider } from "../providers/mockPlaces.js";
import { readFileSync } from "node:fs";

import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const backendDir = join(here, "..");

// Resolve production-source paths from this file's own location — the test
// is meant to run from the backend/tests directory (node --test) or the
// backend directory, never from an arbitrary cwd.
const resolveProdSrc = (p) => join(backendDir, p);

let pass = 0;
let fail = 0;
function report(name, ok, detail) {
  if (ok) pass++;
  else fail++;
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? " - " + detail : ""));
}

async function expectCode(name, fn, code) {
  try {
    await fn();
    report(name, false, "expected RoutePlanningError " + code + ", none thrown");
  } catch (err) {
    const ok =
      err instanceof RoutePlanningError &&
      err.code === code &&
      ROUTE_ERROR_CODES.indexOf(code) !== -1;
    report(name, ok, ok ? err.code : "got " + (err && err.code ? err.code : String(err)));
  }
}

// Fixture origin: an explicit TEST input, never a production default.
const ORIGIN = { lat: 10, lng: 20 };

function makeCandidate(id, name, lat, lng) {
  return { id: id, name: name, lat: lat, lng: lng, address: "Test address" };
}

async function main() {
  const mockRoutes = new MockRouteProvider();
  const service = new RoutePlanningService(mockRoutes);

  // 1. Valid origin + destination -> valid walking route
  {
    const route = await service.routeForCandidate({
      origin: ORIGIN,
      destination: { lat: 10.01, lng: 20.01 },
    });
    report(
      "1. valid origin+destination returns validated route",
      route.distanceM > 0 && route.durationS > 0 &&
        Array.isArray(route.steps) && route.steps.length === 2,
      "distanceM=" + route.distanceM,
    );
  }

  // 2. Route output normalization (P1 makeRoute equivalence)
  {
    const raw = {
      distanceM: 480,
      durationS: 400,
      geometry: [[10, 20], [10.005, 20.005]],
      steps: [
        { instruction: "Head north", distanceM: 300, durationS: 250 },
        { instruction: "Arrive", distanceM: 180, durationS: 150,
          maneuver: "arrive", location: { lat: 10.01, lng: 20.01 } },
      ],
    };
    const viaP5 = makeWalkingRoute(raw);
    const viaP1 = p1MakeRoute(raw);
    report(
      "2. P5 route validation matches P1 canonical output exactly",
      JSON.stringify(viaP5) === JSON.stringify(viaP1),
    );
  }

  // 3. Invalid origin rejected
  await expectCode("3a. missing origin -> INVALID_ORIGIN",
    () => service.routeForCandidate({ destination: { lat: 10.01, lng: 20.01 } }), "INVALID_ORIGIN");
  await expectCode("3b. NaN origin lat -> INVALID_ORIGIN",
    () => service.routeForCandidate({ origin: { lat: NaN, lng: 20 }, destination: { lat: 10.01, lng: 20.01 } }), "INVALID_ORIGIN");
  await expectCode("3c. out-of-range origin -> INVALID_ORIGIN",
    () => service.routeForCandidate({ origin: { lat: 95, lng: 20 }, destination: { lat: 10.01, lng: 20.01 } }), "INVALID_ORIGIN");

  // 4. Invalid destination rejected
  await expectCode("4a. missing destination -> INVALID_DESTINATION",
    () => service.routeForCandidate({ origin: ORIGIN }), "INVALID_DESTINATION");
  await expectCode("4b. Infinity destination lng -> INVALID_DESTINATION",
    () => service.routeForCandidate({ origin: ORIGIN, destination: { lat: 10.01, lng: Infinity } }), "INVALID_DESTINATION");

  // 5. Provider unavailable (no provider / non-function provider)
  const noProvider = new RoutePlanningService(null);
  await expectCode("5a. no provider -> PROVIDER_UNAVAILABLE",
    () => noProvider.routeForCandidate({ origin: ORIGIN, destination: { lat: 10.01, lng: 20.01 } }), "PROVIDER_UNAVAILABLE");
  const badProvider = new RoutePlanningService({ getWalkingRoute: 42 });
  await expectCode("5b. provider without function -> PROVIDER_UNAVAILABLE",
    () => badProvider.routeForCandidate({ origin: ORIGIN, destination: { lat: 10.01, lng: 20.01 } }), "PROVIDER_UNAVAILABLE");

  // 6. Provider throws -> PROVIDER_UNAVAILABLE (NOT no-route)
  await expectCode("6. provider throws -> PROVIDER_UNAVAILABLE",
    () => service.routeForCandidate({ origin: { lat: 0, lng: 0 }, destination: { lat: 10.01, lng: 20.01 } }), "PROVIDER_UNAVAILABLE");

  // 7. Malformed provider route
  await expectCode("7a. non-object route -> INVALID_PROVIDER_RESULT",
    () => service.routeForCandidate({ origin: ORIGIN, destination: { lat: 42, lng: 7 } }), "INVALID_PROVIDER_RESULT");
  await expectCode("7b. missing distance -> INVALID_PROVIDER_RESULT",
    () => makeWalkingRoute({ durationS: 100 }), "INVALID_PROVIDER_RESULT");
  await expectCode("7c. NaN distance -> INVALID_PROVIDER_RESULT",
    () => makeWalkingRoute({ distanceM: NaN, durationS: 100 }), "INVALID_PROVIDER_RESULT");
  await expectCode("7d. Infinity distance -> INVALID_PROVIDER_RESULT",
    () => makeWalkingRoute({ distanceM: Infinity, durationS: 100 }), "INVALID_PROVIDER_RESULT");

  // 8. Negative distance rejected
  await expectCode("8. negative distance -> INVALID_PROVIDER_RESULT",
    () => makeWalkingRoute({ distanceM: -5, durationS: 100 }), "INVALID_PROVIDER_RESULT");

  // 9. Negative duration rejected
  await expectCode("9. negative duration -> INVALID_PROVIDER_RESULT",
    () => makeWalkingRoute({ distanceM: 500, durationS: -1 }), "INVALID_PROVIDER_RESULT");

  // 10. Invalid geometry rejected
  await expectCode("10. non-array non-string geometry -> INVALID_PROVIDER_RESULT",
    () => makeWalkingRoute({ distanceM: 500, durationS: 400, geometry: { bad: true } }), "INVALID_PROVIDER_RESULT");

  // 11. Invalid steps rejected
  await expectCode("11a. non-array steps -> INVALID_PROVIDER_RESULT",
    () => makeWalkingRoute({ distanceM: 500, durationS: 400, steps: "nope" }), "INVALID_PROVIDER_RESULT");
  await expectCode("11b. negative step distance -> INVALID_PROVIDER_RESULT",
    () => makeWalkingRoute({ distanceM: 500, durationS: 400, steps: [{ instruction: "x", distanceM: -1, durationS: 1 }] }), "INVALID_PROVIDER_RESULT");
  await expectCode("11c. malformed step location -> INVALID_PROVIDER_RESULT",
    () => makeWalkingRoute({
      distanceM: 500, durationS: 400,
      steps: [{ instruction: "x", distanceM: 1, durationS: 1, location: { lat: 999, lng: 0 } }],
    }), "INVALID_PROVIDER_RESULT");

  // 12. No route for a candidate (provider returns null)
  {
    const got = await service.routeForCandidate({
      origin: ORIGIN,
      destination: { lat: 0, lng: 0 },
    }).then(() => false).catch((err) => err.code === "NO_ROUTE" ? true : err);
    report("12. provider-null destination -> NO_ROUTE", got === true);
  }

  // 18. Zero candidates -> no routing attempted (checked BEFORE provider use)
  await expectCode("18. zero candidates -> NO_RESULTS, no routing",
    () => service.selectDestinationByRoute({ origin: ORIGIN, candidates: [] }), "NO_RESULTS");

  // 19. All candidates unreachable -> NO_ROUTE
  await expectCode("19. all candidates unreachable -> NO_ROUTE",
    () => service.selectDestinationByRoute({
      origin: ORIGIN,
      candidates: [makeCandidate("a", "A", 0, 0), makeCandidate("b", "B", 0, 0)],
    }), "NO_ROUTE");

  // 20. Selected result contains selectedPlace + selectedRoute (+ full audit)
  {
    const selection = await service.selectDestinationByRoute({
      origin: ORIGIN,
      candidates: [makeCandidate("a", "A", 10.01, 20.01), makeCandidate("b", "B", 10.02, 20.02)],
    });
    report(
      "20. selection contains selectedPlace + selectedRoute + audit trail",
      selection.selectedPlace && selection.selectedPlace.id === "a" &&
        selection.selectedRoute && selection.selectedRoute.distanceM > 0 &&
        Array.isArray(selection.routes) && selection.routes.length === 2 &&
        Array.isArray(selection.routes) && selection.routes.length === 2 &&
        selection.routes.every((r) => r.candidate && r.route),
    );
  }
}

/**
 * Remaining test areas (13-17, 21-24), run by main() below. Exported as a
 * separate function so the file can be written reliably in two parts.
 */
export async function mainPart2(service) {
  // 13. Multiple candidates are evaluated (all routes fetched)
  {
    const selection = await service.selectDestinationByRoute({
      origin: ORIGIN,
      candidates: [
        makeCandidate("a", "A", 10.01, 20.01),
        makeCandidate("b", "B", 10.02, 20.02),
        makeCandidate("c", "C", 10.03, 20.03),
      ],
    });
    report(
      "13. multiple candidates each evaluated with a route",
      selection.routes.length === 3 &&
        selection.routes.every((r) => r.route && r.route.distanceM > 0),
      "evaluated=" + selection.routes.length,
    );
  }

  // 14. Shortest walking route wins
  {
    const selection = await service.selectDestinationByRoute({
      origin: ORIGIN,
      candidates: [
        makeCandidate("far", "Far", 10.09, 20.09),
        makeCandidate("near", "Near", 10.001, 20.001),
        makeCandidate("mid", "Mid", 10.05, 20.05),
      ],
    });
    report(
      "14. shortest walking route wins",
      selection.selectedPlace.id === "near",
      "winner=" + selection.selectedPlace.id,
    );
  }

  // 15. Straight-line distance does NOT determine winner
  {
    // farRouteWin: geographically FAR (large deltas) but with a SHORT walking
    // distance injected by a bespoke stub; geoNear: geographically NEAR.
    const stub = {
      isMock: true,
      getWalkingRoute: async ({ destination }) => {
        if (destination.lat === 10.09) {
          return { distanceM: 150, durationS: 125, steps: [] };
        }
        return { distanceM: 900, durationS: 750, steps: [] };
      },
    };
    const svc = new RoutePlanningService(stub);
    const selection = await svc.selectDestinationByRoute({
      origin: ORIGIN,
      candidates: [makeCandidate("geoNear", "Near", 10.001, 20.001), makeCandidate("farRouteWin", "Far", 10.09, 20.09)],
    });
    report(
      "15. route distance decides, not straight-line proximity",
      selection.selectedPlace.id === "farRouteWin",
      "winner=" + selection.selectedPlace.id,
    );
  }

  // 16. Walking duration is the deterministic tie-breaker
  {
    const stub = {
      isMock: true,
      getWalkingRoute: async ({ destination }) => {
        if (destination.lat === 10.02) {
          return { distanceM: 500, durationS: 420, steps: [] };
        }
        return { distanceM: 500, durationS: 300, steps: [] };
      },
    };
    const svc = new RoutePlanningService(stub);
    const selection = await svc.selectDestinationByRoute({
      origin: ORIGIN,
      candidates: [makeCandidate("slowTie", "Slow", 10.02, 20.02), makeCandidate("fastTie", "Fast", 10.03, 20.03)],
    });
    report(
      "16. equal distance -> lower walking duration wins",
      selection.selectedPlace.id === "fastTie",
      "winner=" + selection.selectedPlace.id,
    );
  }

  // 17. Provider result ordering does NOT determine winner
  {
    const selection = await service.selectDestinationByRoute({
      origin: ORIGIN,
      candidates: [
        makeCandidate("firstFar", "FirstFar", 10.09, 20.09),
        makeCandidate("secondNear", "SecondNear", 10.001, 20.001),
      ],
    });
    report(
      "17. P4 result order does not decide (nearest wins regardless of position)",
      selection.selectedPlace.id === "secondNear",
      "winner=" + selection.selectedPlace.id,
    );
  }

  // 21. P3 -> P4 -> P5 seam with real services
  {
    const intent = parseDestinationIntent("Take me to the nearest pharmacy");
    const places = new PlaceSearchService(new MockPlacesProvider());
    const search = await places.searchPlaces({ query: intent.query, origin: ORIGIN });
    const selection = await service.selectDestinationByRoute({
      origin: ORIGIN,
      candidates: search.candidates,
    });
    report(
      "21. full seam: intent -> places -> route-aware selection",
      intent.type === "DESTINATION_REQUEST" && intent.query === "pharmacy" &&
        search.candidates.length > 0 && selection.selectedPlace &&
        selection.selectedRoute.distanceM > 0,
      "selected=" + selection.selectedPlace.id,
    );
  }

  // 22. NavigationState receives the selected route (existing contract)
  {
    const selection = await service.selectDestinationByRoute({
      origin: ORIGIN,
      candidates: [makeCandidate("a", "A", 10.01, 20.01), makeCandidate("b", "B", 10.02, 20.02)],
    });
    const store = new NavigationSessionStore();
    const session = store.create();
    const started = store.start(session.sessionId, {
      origin: ORIGIN,
      destination: {
        query: selection.selectedPlace.name,
        lat: selection.selectedPlace.lat,
        lng: selection.selectedPlace.lng,
      },
      selectedPlace: selection.selectedPlace,
      route: selection.selectedRoute,
    });
    report(
      "22a. store.start accepts P5 selection via existing contract",
      started.status === "NAVIGATING" &&
        started.route.distanceM === selection.selectedRoute.distanceM &&
        started.selectedPlace.id === "a",
    );
    report(
      "22b. P1 freshness model tracks the P5 route (single freshness source)",
      routeFreshness(started) === "fresh",
    );
  }

  // 23. No LLM/network call occurs in domain tests
  {
    const seen = [];
    const spy = {
      isMock: true,
      getWalkingRoute: async (req) => {
        seen.push(req);
        return { distanceM: 100, durationS: 80, steps: [] };
      },
    };
    const svc = new RoutePlanningService(spy);
    await svc.selectDestinationByRoute({
      origin: ORIGIN,
      candidates: [makeCandidate("only", "Only", 10.01, 20.01)],
    });
    report(
      "23. exactly one provider call per candidate, no LLM involved",
      seen.length === 1 && Object.keys(seen[0]).sort().join(",") === "destination,origin",
    );
  }

  // 24. No hardcoded real-world location in production route code
  {
    const routeSrc = readFileSync(resolveProdSrc("services/routePlanning.js"), "utf8");
    const mockSrc = readFileSync(resolveProdSrc("providers/mockRoutes.js"), "utf8");
    const coordLiteral = /[^0-9.]([0-9]{2,3}\.[0-9]{3,})/g;
    const cityLeak = /pune|mumbai|delhi|bangalore/i;
    report(
      "24. no hardcoded coordinates or city names in production P5 sources",
      !coordLiteral.test(routeSrc) && !cityLeak.test(routeSrc) &&
        !coordLiteral.test(mockSrc) && !cityLeak.test(mockSrc),
    );
  }
}

async function run() {
  const service = new RoutePlanningService(new MockRouteProvider());
  await main(service);
  await mainPart2(service);
  console.log("\nphase10-route-planning: " + pass + " passed, " + fail + " failed  (unit + mock-only - no network)");
  process.exit(fail === 0 ? 0 : 1);
}

run().catch((err) => {
  console.error("FATAL: " + (err && err.stack ? err.stack : String(err)));
  process.exit(1);
});
