/**
 * LIVE OpenRouteService smoke test — OPT-IN ONLY.
 *
 * Runs ONLY when explicitly enabled AND configured:
 *
 *   RUN_LIVE_ORS_SMOKE=1  ORS_API_KEY=...  \
 *   NAV_PLACES_PROVIDER=ors  NAV_ROUTES_PROVIDER=ors \
 *   node backend/tests/live-ors-smoke.mjs
 *
 * Without RUN_LIVE_ORS_SMOKE=1 (or without an API key) the script prints a
 * notice and exits 0 WITHOUT touching the network, so the normal suite stays
 * fully hermetic. Never run in CI by default. Never logs the API key.
 *
 * The origin can be overridden with LIVE_ORIGIN=lat,lng — otherwise a
 * desktop-agnostic default (central Berlin) is used ONLY here, in this
 * opt-in script, never in production code paths.
 */

const enabled =
  process.env.RUN_LIVE_ORS_SMOKE === "1" &&
  process.env.ORS_API_KEY &&
  process.env.ORS_API_KEY.trim().length > 0;

if (!enabled) {
  console.log(
    "live-ors-smoke: skipped (set RUN_LIVE_ORS_SMOKE=1 + ORS_API_KEY + " +
      "NAV_*_PROVIDER=ors to run against the real OpenRouteService)",
  );
  process.exit(0);
}

import { PeliasPlacesProvider } from "../providers/peliasPlaces.js";
import { OrsRouteProvider } from "../providers/orsRoutes.js";
import { PlaceSearchService } from "../services/placeSearch.js";
import { RoutePlanningService } from "../services/routePlanning.js";
import { computeTrackingUpdates } from "../services/routeProgress.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

const [defaultLat, defaultLng] = [52.5188, 13.4058]; // Berlin Mitte
const custom = String(process.env.LIVE_ORIGIN || "");
const [lat, lng] = custom
  ? custom.split(",").map((v) => Number(v.trim()))
  : [defaultLat, defaultLng];

const origin = { lat, lng };

const apiKey = process.env.ORS_API_KEY.trim();
const placeSearch = new PlaceSearchService(
  new PeliasPlacesProvider(apiKey),
);
const routePlanning = new RoutePlanningService(
  new OrsRouteProvider(apiKey),
);

const CATEGORIES = ["pharmacy", "hospital", "restaurant", "cafe", "supermarket"];

/* ------------------------- real place search -------------------------- */

let firstWorkingCategory = null;
let firstPlace = null;

for (const category of CATEGORIES) {
  try {
    const search = await placeSearch.searchPlaces({
      query: category,
      origin,
      limit: 5,
    });

    const count = search.candidates.length;

    report(
      `live Pelias: "${category}" -> ${count} candidate(s)`,
      count > 0,
      search.candidates
        .slice(0, 3)
        .map((c) => c.name)
        .join(" | "),
    );

    if (count > 0 && !firstWorkingCategory) {
      firstWorkingCategory = category;
      firstPlace = search.candidates[0];
    }
  } catch (error) {
    report(
      `live Pelias: "${category}" -> PROVIDER ERROR`,
      false,
      `${error.code || "NO-CODE"}: ${String(error.message).slice(0, 80)}`,
    );
  }
}

/* ------------------------- real walking route ------------------------- */

if (firstPlace) {
  try {
    const route = await routePlanning.routeForCandidate({
      origin,
      destination: { lat: firstPlace.lat, lng: firstPlace.lng },
    });

    const hasGeometry =
      typeof route.geometry === "string" && route.geometry.length > 0;

    report(
      `live directions: route to ${firstPlace.name}`,
      route.distanceM > 0 && route.durationS > 0 && hasGeometry,
      `${route.distanceM} m, ${route.durationS} s, ` +
        `${route.steps.length} steps, geometry=${route.geometry.length} chars`,
    );

    /* Real progress sanity: origin projects onto the route near its start. */
    const tracking = computeTrackingUpdates(route, origin);

    report(
      "live progress: origin projects onto the real route",
      tracking &&
        tracking.offRouteDistanceM < 100 &&
        tracking.progress < 0.2,
      `offRoute=${Math.round(tracking.offRouteDistanceM)}m ` +
        `along=${Math.round(tracking.alongRouteM)}m`,
    );

    report(
      "live maneuvers: instructions exist for the real route",
      route.steps.some((s) => s.instruction) &&
        route.steps.some((s) => s.maneuver),
      route.steps
        .slice(0, 4)
        .map((s) => s.maneuver)
        .join(","),
    );
  } catch (error) {
    report(
      "live directions: PROVIDER ERROR",
      false,
      `${error.code || "NO-CODE"}: ${String(error.message).slice(0, 80)}`,
    );
  }
} else {
  report(
    "live directions: skipped — no place found for any category near the origin",
    false,
    "try LIVE_ORIGIN=lat,lng in a denser area",
  );
}

console.log(
  `\nlive-ors-smoke: ${pass} passed, ${fail} failed  ` +
    `(REAL HeiGIT Pelias + ORS Directions calls were made)`,
);
process.exit(fail === 0 ? 0 : 1);
