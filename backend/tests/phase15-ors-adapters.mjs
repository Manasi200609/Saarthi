/**
 * Phase 15 — OpenRouteService provider adapter tests.
 *
 * Fully hermetic: injected fetchImpl returns deterministic fixtures.
 * No live network access anywhere in this suite.
 *
 * Usage: node backend/tests/phase15-ors-adapters.mjs
 */

import { OrsPlacesProvider } from "../providers/orsPlaces.js";
import { OrsRouteProvider } from "../providers/orsRoutes.js";
import { PlaceSearchService } from "../services/placeSearch.js";
import { RoutePlanningService, makeWalkingRoute } from "../services/routePlanning.js";
import { decodePolyline } from "../services/routeProgress.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

/* -------------------------------------------------------------- helpers */

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    /* Real Response contract: text() must exist too — the places provider
     * reads text() so it can sanitize ORS's literal-NaN bodies. */
    text: async () => JSON.stringify(body),
  };
}

const ORIGIN = { lat: 52.52, lng: 13.405 };

const POI_FIXTURE = {
  features: [
    {
      geometry: { coordinates: [13.4061, 52.5208] },
      properties: {
        osm_id: 240109189,
        poi_group: { name: "Healthcare" },
        poi: { name: "Apotheke Mitte", categories: ["healthcare"] },
        osm_key: "amenity",
        osm_value: "pharmacy",
      },
    },
    {
      geometry: { coordinates: [13.4102, 52.5185] },
      properties: {
        osm_id: 987654321,
        poi_group: { name: "Healthcare" },
        osm_key: "amenity",
        osm_value: "pharmacy",
      },
    },
  ],
};

const ROUTE_FIXTURE = {
  features: [
    {
      geometry: {
        coordinates: [
          [13.405, 52.52],
          [13.40555, 52.5202],
          [13.4061, 52.5208],
        ],
      },
      properties: {
        summary: { distance: 84.6, duration: 70.5 },
        segments: [
          {
            distance: 84.6,
            duration: 70.5,
            steps: [
              {
                type: "depart",
                distance: 40.2,
                duration: 33.5,
                way_points: [0],
              },
              {
                type: "turn",
                modifier: "right",
                distance: 44.4,
                duration: 37.0,
                way_points: [1],
              },
              {
                type: "arrived",
                distance: 0,
                duration: 0,
                way_points: [2],
              },
            ],
          },
        ],
      },
    },
  ],
};

/* --------------------------------- places ------------------------------ */

{
  let captured;
  const provider = new OrsPlacesProvider(
    "test-key",
    async (url, init) => {
      captured = { url, init };
      return jsonResponse(POI_FIXTURE);
    },
  );

  const service = new PlaceSearchService(provider);
  const result = await service.searchPlaces({
    query: "pharmacy",
    origin: ORIGIN,
    limit: 5,
  });

  report("places: search returns normalized candidates",
    Array.isArray(result.candidates) && result.candidates.length === 2,
    `${result.candidates && result.candidates.length}`);
  report("places: first candidate carries OSM identity + location",
    result.candidates[0].id === "osm-240109189" &&
    result.candidates[0].name === "Apotheke Mitte" &&
    Math.abs(result.candidates[0].lat - 52.5208) < 1e-6 &&
    Math.abs(result.candidates[0].lng - 13.4061) < 1e-6,
    JSON.stringify(result.candidates[0]));
  report("places: request body uses official PoIs schema + auth header",
    captured.init.headers.Authorization === "test-key" &&
    JSON.parse(captured.init.body).request === "pois" &&
    JSON.parse(captured.init.body).geometry.geojson.coordinates[0] === 13.405 &&
    JSON.parse(captured.init.body).geometry.geojson.coordinates[1] === 52.52 &&
    JSON.parse(captured.init.body).geometry.buffer === 2000);
}

{
  const provider = new OrsPlacesProvider(
    "test-key",
    async () => jsonResponse({ features: [] }),
  );
  const service = new PlaceSearchService(provider);

  try {
    await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });
    report("places: empty features -> NO_RESULTS (truthful)", false, "did not throw");
  } catch (error) {
    report("places: empty features -> NO_RESULTS (truthful)",
      error.code === "NO_RESULTS", error.code);
  }
}

for (const [label, status] of [["auth", 403], ["rate limit", 429], ["server", 500]]) {
  const provider = new OrsPlacesProvider(
    "test-key",
    async () => jsonResponse({ error: { message: "boom" } }, status),
  );
  const service = new PlaceSearchService(provider);

  try {
    await service.searchPlaces({ query: "x", origin: ORIGIN, limit: 5 });
    report(`places: HTTP ${status} -> PROVIDER_UNAVAILABLE`, false, "did not throw");
  } catch (error) {
    report(`places: HTTP ${status} -> PROVIDER_UNAVAILABLE`,
      error.code === "PROVIDER_UNAVAILABLE" &&
      new RegExp(label.split(" ")[0], "i").test(error.message),
      `${error.code}: ${error.message.slice(0, 60)}`);
  }
}

{
  const provider = new OrsPlacesProvider(
    "test-key",
    async () => {
      throw new TypeError("fetch failed");
    },
  );
  const service = new PlaceSearchService(provider);

  try {
    await service.searchPlaces({ query: "x", origin: ORIGIN, limit: 5 });
    report("places: network failure -> PROVIDER_UNAVAILABLE", false, "did not throw");
  } catch (error) {
    report("places: network failure -> PROVIDER_UNAVAILABLE",
      error.code === "PROVIDER_UNAVAILABLE", error.code);
  }
}

{
  const provider = new OrsPlacesProvider(
    "test-key",
    async () => jsonResponse({ not: "json" }),
  );
  const service = new PlaceSearchService(provider);

  try {
    await service.searchPlaces({ query: "x", origin: ORIGIN, limit: 5 });
    report("places: malformed body (no features) -> NO_RESULTS not fabricated", false, "did not throw");
  } catch (error) {
    report("places: malformed body (no features) -> NO_RESULTS not fabricated",
      error.code === "NO_RESULTS", error.code);
  }
}

{
  let threw = false;
  try {
    new OrsPlacesProvider("", async () => ({}));
  } catch {
    threw = true;
  }
  report("places: missing API key rejected at construction", threw);
}

/* --------------------------------- routes ------------------------------ */

{
  let captured;
  const provider = new OrsRouteProvider(
    "test-key",
    async (url, init) => {
      captured = { url, init };
      return jsonResponse(ROUTE_FIXTURE);
    },
  );

  const service = new RoutePlanningService(provider);
  const route = await service.routeForCandidate({
    origin: ORIGIN,
    destination: { lat: 52.5208, lng: 13.4061 },
  });

  report("routes: P1-validated route returned",
    route && route.distanceM === 85 && route.durationS === 71,
    JSON.stringify(route && { d: route.distanceM, t: route.durationS }));
  report("routes: steps carry instructions + maneuvers",
    route.steps.length === 3 &&
    route.steps[0].instruction === "Head towards the destination" &&
    route.steps[0].maneuver === "depart" &&
    route.steps[1].instruction === "Turn right" &&
    route.steps[1].maneuver === "turn-right" &&
    route.steps[2].instruction === "Arrive at the destination" &&
    route.steps[2].maneuver === "arrive",
    JSON.stringify(route.steps.map((s) => s.instruction)));
  report("routes: step locations anchored at way-point coordinates",
    Math.abs(route.steps[1].location.lat - 52.5202) < 1e-6 &&
    Math.abs(route.steps[1].location.lng - 13.40555) < 1e-6,
    JSON.stringify(route.steps[1].location));
  report("routes: request body converts to [lng,lat] order + auth",
    captured.init.headers.Authorization === "test-key" &&
    JSON.parse(captured.init.body).coordinates[0][0] === 13.405);
  report("routes: geometry is a decodable encoded polyline",
    typeof route.geometry === "string" &&
    decodePolyline(route.geometry).length === 3 &&
    Math.abs(decodePolyline(route.geometry)[2].lat - 52.5208) < 1e-5,
    `${typeof route.geometry} len=${route.geometry.length}`);
}

{
  const provider = new OrsRouteProvider(
    "test-key",
    async () => jsonResponse({ error: { message: "x" } }, 401),
  );

  const service = new RoutePlanningService(provider);

  try {
    await service.routeForCandidate({
      origin: ORIGIN,
      destination: { lat: 52.5208, lng: 13.4061 },
    });
    report(`routes: HTTP 401 -> PROVIDER_UNAVAILABLE`, false, "did not throw");
  } catch (error) {
    report(`routes: HTTP 401 -> PROVIDER_UNAVAILABLE`,
      error.code === "PROVIDER_UNAVAILABLE", error.code);
  }
}

for (const status of [429, 500]) {
  const provider = new OrsRouteProvider(
    "test-key",
    async () => jsonResponse({ error: { message: "x" } }, status),
  );

  const service = new RoutePlanningService(provider);

  try {
    await service.routeForCandidate({
      origin: ORIGIN,
      destination: { lat: 52.5208, lng: 13.4061 },
    });
    report(`routes: HTTP ${status} -> PROVIDER_UNAVAILABLE`, false, "did not throw");
  } catch (error) {
    report(`routes: HTTP ${status} -> PROVIDER_UNAVAILABLE`,
      error.code === "PROVIDER_UNAVAILABLE", error.code);
  }
}

{
  const provider = new OrsRouteProvider("test-key", async () => {
    throw new TypeError("fetch failed");
  });

  const service = new RoutePlanningService(provider);

  try {
    await service.routeForCandidate({
      origin: ORIGIN,
      destination: { lat: 52.5208, lng: 13.4061 },
    });
    report("routes: network failure -> PROVIDER_UNAVAILABLE", false, "did not throw");
  } catch (error) {
    report("routes: network failure -> PROVIDER_UNAVAILABLE",
      error.code === "PROVIDER_UNAVAILABLE", error.code);
  }
}

{
  const provider = new OrsRouteProvider(
    "test-key",
    async () => jsonResponse({ features: [{ properties: {} }] }),
  );

  const service = new RoutePlanningService(provider);

  try {
    await service.routeForCandidate({
      origin: ORIGIN,
      destination: { lat: 52.5208, lng: 13.4061 },
    });
    report("routes: feature missing summary/geometry -> INVALID_PROVIDER_RESULT", false, "did not throw");
  } catch (error) {
    report("routes: feature missing summary/geometry -> INVALID_PROVIDER_RESULT",
      error.code === "INVALID_PROVIDER_RESULT", error.code);
  }
}

{
  let threw = false;
  try {
    new OrsRouteProvider(undefined, async () => ({}));
  } catch {
    threw = true;
  }
  report("routes: missing API key rejected at construction", threw);
}

/* --------------------- no silent mock substitution --------------------- */

{
  /* The adapter is selected once at boot (providers/index.js). A failing
   * real call must propagate — here we prove the SERVICE layer rethrows
   * rather than substituting any fallback data. */
  const failing = new OrsRouteProvider("test-key", async () => {
    throw new TypeError("fetch failed");
  });

  const service = new RoutePlanningService(failing);
  let propagated = false;

  try {
    await service.routeForCandidate({
      origin: ORIGIN,
      destination: { lat: 52.5208, lng: 13.4061 },
    });
  } catch (error) {
    propagated = error.code === "PROVIDER_UNAVAILABLE";
  }

  report("no silent fallback: provider failure propagates as error", propagated);
}

console.log(`
phase15-ors-adapters: ${pass} passed, ${fail} failed  (hermetic fixtures)`);
process.exit(fail === 0 ? 0 : 1);
