/**
 * LIVE general destination-search validation — OPT-IN ONLY.
 *
 * Runs ONLY when explicitly enabled AND configured:
 *
 *   RUN_LIVE_ORS_SMOKE=1 NAV_PLACES_PROVIDER=ors NAV_ROUTES_PROVIDER=ors \
 *   node --env-file=backend/.env backend/tests/live-destination-search.mjs
 *
 * Without the flag it exits 0 without touching the network (same discipline
 * as live-ors-smoke.mjs). Never run in CI by default. Never logs the key.
 *
 * What it validates (the general destination-search task):
 *   - the EXTRACTED query (parseDestinationIntent output) is sent VERBATIM
 *     to HeiGIT Pelias as the primary text (no category rewrite)
 *   - multiple real candidates come back and survive into selection
 *   - selection = real ORS foot-walking routes, lowest route.distanceM
 *   - reports: query sent, candidate count, names, route distances,
 *     selected destination, final walking distance
 * Kept as the standing opt-in live check for the general
 * destination-search flow, alongside live-ors-smoke.mjs.
 */

const enabled =
  process.env.RUN_LIVE_ORS_SMOKE === "1" &&
  process.env.ORS_API_KEY &&
  process.env.ORS_API_KEY.trim().length > 0;

if (!enabled) {
  console.log(
    "live-destination-search: skipped (set RUN_LIVE_ORS_SMOKE=1 + ORS_API_KEY + NAV_*_PROVIDER=ors)",
  );
  process.exit(0);
}

import { parseDestinationIntent } from "../services/destinationIntent.js";
import { PeliasPlacesProvider } from "../providers/peliasPlaces.js";
import { OrsRouteProvider } from "../providers/orsRoutes.js";
import { PlaceSearchService } from "../services/placeSearch.js";
import { RoutePlanningService } from "../services/routePlanning.js";

const origin = { lat: 52.5188, lng: 13.4058 }; // Berlin Mitte (smoke default)

const apiKey = process.env.ORS_API_KEY.trim();
const placeSearch = new PlaceSearchService(new PeliasPlacesProvider(apiKey));
const routePlanning = new RoutePlanningService(new OrsRouteProvider(apiKey));

/* Five different destination FAMILIES, per the task: a category, two
 * general free-text shop types, a drink ask, and a named place. */
const UTTERANCES = [
  "which is the nearest pharmacy to me",
  "where is the nearest flower shop",
  "find the nearest bookstore",
  "where can I get coffee",
  "find a temple",
  "I need a petrol pump",
  "take me to Brandenburger Tor",
];

let failures = 0;

for (const utterance of UTTERANCES) {
  const intent = parseDestinationIntent(utterance);

  if (!intent) {
    console.log(`\n=== "${utterance}"`);
    console.log("  FAIL: parseDestinationIntent returned null");
    failures += 1;
    continue;
  }

  console.log(`\n=== "${utterance}"`);
  console.log(`  extracted query (verbatim primary): "${intent.query}"`);

  let search;
  try {
    search = await placeSearch.searchPlaces({
      query: intent.query,
      origin,
      limit: 5,
    });
  } catch (error) {
    console.log(
      `  SEARCH ERROR: ${error.code || "NO-CODE"}: ${String(error.message).slice(0, 120)}`,
    );
    failures += 1;
    continue;
  }

  console.log(`  candidates returned: ${search.candidates.length}`);
  for (const c of search.candidates) {
    console.log(`    - ${c.name} (${c.lat.toFixed(5)}, ${c.lng.toFixed(5)})`);
  }

  if (search.candidates.length === 0) {
    console.log("  FAIL: no candidates (honest NO_RESULTS)");
    failures += 1;
    continue;
  }

  let planned;
  try {
    planned = await routePlanning.selectDestinationByRoute({
      origin,
      candidates: search.candidates,
    });
  } catch (error) {
    console.log(
      `  ROUTE ERROR: ${error.code || "NO-CODE"}: ${String(error.message).slice(0, 120)}`,
    );
    failures += 1;
    continue;
  }

  console.log("  walking route distances:");
  for (const entry of planned.routes) {
    console.log(
      `    - ${entry.candidate.name}: ${entry.route ? entry.route.distanceM + " m" : "NO ROUTE"}`,
    );
  }
  console.log(
    `  SELECTED: ${planned.selectedPlace.name} — ${planned.selectedRoute.distanceM} m walk (${Math.round(planned.selectedRoute.durationS / 60)} min)`,
  );
}

console.log(
  `\nlive-destination-search: done (${failures} failure(s))`,
);
process.exit(failures === 0 ? 0 : 1);
