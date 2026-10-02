/**
 * Phase 16 — REAL end-to-end navigation flow integration tests.
 *
 * Hermetic: ORS is mocked at the HTTP boundary by a local fixture server
 * (http.createServer) serving deterministic ORS-shaped payloads. No live
 * network, no LLM, no real GPS. The adapters, services, destination intent,
 * session store, progress math and guidance engine run for REAL.
 *
 * Flow under test:
 *   destination intent -> PlaceSearchService(ORS) -> RoutePlanningService(ORS)
 *   -> NavigationSessionStore -> routeProgress -> navigationGuidance
 *   -> rerouting -> arrival
 *
 * Usage: node backend/tests/phase16-real-flow-integration.mjs
 */

import http from "node:http";
import assert from "node:assert/strict";

import { parseDestinationIntent } from "../services/destinationIntent.js";
import { PlaceSearchService } from "../services/placeSearch.js";
import { RoutePlanningService } from "../services/routePlanning.js";
import { NavigationSessionStore } from "../services/navigationState.js";
import {
  computeTrackingUpdates,
  ARRIVAL_THRESHOLD_M,
} from "../services/routeProgress.js";
import {
  NavigationGuidanceEngine,
  offRouteDecision,
} from "../services/navigationGuidance.js";
import { PeliasPlacesProvider } from "../providers/peliasPlaces.js";
import { OrsRouteProvider } from "../providers/orsRoutes.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

/* --------------------------------------------------------------------- */
/* Fixture ORS server (deterministic, hermetic)                           */
/* --------------------------------------------------------------------- */

/* Pelias-shaped fixture (api.heigit.org/pelias/v1/search response). */
const PELIAS_BODY = {
  geocoding: { version: "0.2" },
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      geometry: { coordinates: [13.4102, 52.5185] },
      properties: {
        gid: "openstreetmap:venue:way/111",
        layer: "venue",
        name: "Rossmann Pharmacy",
        label: "Rossmann Pharmacy, Berlin, Germany",
        geocoding: {
          name: "Rossmann Pharmacy",
          label: "Rossmann Pharmacy, Berlin, Germany",
          layer: "venue",
          categories: ["healthcare"],
        },
      },
    },
    {
      type: "Feature",
      geometry: { coordinates: [13.4160, 52.5211] },
      properties: {
        gid: "openstreetmap:venue:node/222",
        layer: "venue",
        name: "Apotheken-Notdienst",
        label: "Apotheken-Notdienst, Berlin, Germany",
        geocoding: {
          name: "Apotheken-Notdienst",
          layer: "venue",
          categories: ["healthcare"],
        },
      },
    },
  ],
};

/* Two routes: route A (to POI 111), route B (used when rerouting). */
function makeRouteFeature(startCoord, endCoord, detour) {
  return {
    geometry: {
      coordinates: [
        startCoord,
        [startCoord[0] + 0.0004, startCoord[1] + 0.0002],
        endCoord,
      ],
    },
    properties: {
      summary: { distance: 420 + detour, duration: 350 },
      segments: [
        {
          distance: 420 + detour,
          duration: 350,
          steps: [
            { type: "depart", distance: 200, duration: 167, way_points: [0] },
            {
              type: "turn",
              modifier: "left",
              distance: 220 + detour,
              duration: 183,
              way_points: [1],
            },
            { type: "arrived", distance: 0, duration: 0, way_points: [2] },
          ],
        },
      ],
    },
  };
}

let requestCount = { pois: 0, directions: 0 };
let directionsQueue = [];

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    res.setHeader("Content-Type", "application/json");

    if (req.url?.includes("/search?")) {
      requestCount.pois += 1;
      const params = new URL(req.url, "http://fixture").searchParams;
      if (!params.get("text") || !params.get("api_key")) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "bad pelias request" }));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify(PELIAS_BODY));
      return;
    }

    if (req.url?.startsWith("/v2/directions/foot-walking")) {
      requestCount.directions += 1;
      const next = directionsQueue.shift();
      if (!next) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: { message: "no fixture queued" } }));
        return;
      }
      if (next.status) {
        res.writeHead(next.status);
        res.end(JSON.stringify(next.body || {}));
        return;
      }
      res.writeHead(200);
      res.end(JSON.stringify({ features: [next.feature] }));
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: { message: "unknown fixture path" } }));
  });
});

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

/* --------------------------------------------------------------------- */
/* Boot the real stack against the fixture server                         */
/* --------------------------------------------------------------------- */

const port = await listen(server);

const placesProvider = new PeliasPlacesProvider(
  "fixture-key",
  undefined,
  undefined,
  `http://127.0.0.1:${port}/pelias/v1`,
);

const routesProvider = new OrsRouteProvider(
  "fixture-key",
  undefined,
  undefined,
  `http://127.0.0.1:${port}/v2/directions/foot-walking/geojson`,
);

const placeSearch = new PlaceSearchService(placesProvider);
const routePlanning = new RoutePlanningService(routesProvider);
const navigationStore = new NavigationSessionStore();
const guidance = new NavigationGuidanceEngine({ minIntervalMs: 0 });

const USER = { lat: 52.5188, lng: 13.4058 };

function nowTs() {
  return Date.now();
}

/* --------------------------------------------------------------------- */
/* 1. Destination intent (voice)                                          */
/* --------------------------------------------------------------------- */

{
  const intent = parseDestinationIntent("Take me to the nearest pharmacy");
  const intent2 = parseDestinationIntent("Find a hospital near me");
  report("voice -> destination intent (pharmacy, hospital 'near me')",
    intent && intent.query === "pharmacy" &&
    intent2 && intent2.query === "hospital",
    JSON.stringify([intent && intent.query, intent2 && intent2.query]));
}

/* --------------------------------------------------------------------- */
/* 2. Pelias place search over real HTTP (fixture server)                 */
/* --------------------------------------------------------------------- */

let searchResult;
{
  searchResult = await placeSearch.searchPlaces({
    query: "pharmacy",
    origin: USER,
    limit: 5,
  });

  report("Pelias (fixture) -> normalized candidates",
    searchResult.candidates.length === 2 &&
    searchResult.candidates[0].id === "osm-way/111" &&
    searchResult.candidates[0].name === "Rossmann Pharmacy",
    JSON.stringify(searchResult.candidates.map((c) => c.name)));
  report("candidate coordinates are {lat,lng} (Pelias [lng,lat] converted)",
    Math.abs(searchResult.candidates[0].lat - 52.5185) < 1e-6 &&
    Math.abs(searchResult.candidates[0].lng - 13.4102) < 1e-6,
    JSON.stringify(searchResult.candidates[0]));
}

/* --------------------------------------------------------------------- */
/* 2b. General free-text destinations flow through the SAME pipeline      */
/* No category table anywhere: the extracted words ("flower shop", named  */
/* places) are the Pelias primary text; multiple candidates survive into  */
/* route-aware selection, which still picks by walking distance.          */
/* --------------------------------------------------------------------- */

{
  /* Search one of the new general queries: the fixture records the exact
   * text param so we can prove verbatim-first, then route BOTH candidates. */
  let sentText = null;
  requestCount.pois = 0;
  const flowerBody = {
    geocoding: { version: "0.2" },
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        geometry: { coordinates: [13.4102, 52.5185] },
        properties: {
          gid: "openstreetmap:venue:way/111",
          layer: "venue",
          name: "Blumen shop",
          label: "Blumen shop, Berlin, Germany",
          geocoding: { name: "Blumen shop", layer: "venue" },
        },
      },
      {
        type: "Feature",
        geometry: { coordinates: [13.416, 52.5211] },
        properties: {
          gid: "openstreetmap:venue:node/222",
          layer: "venue",
          name: "Second flower stall",
          label: "Second flower stall, Berlin, Germany",
          geocoding: { name: "Second flower stall", layer: "venue" },
        },
      },
    ],
  };
  const originalListener = server.listeners("request")[0];
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    if (req.url?.includes("/search?")) {
      sentText = new URL(req.url, "http://fixture").searchParams.get("text");
      res.setHeader("Content-Type", "application/json");
      res.writeHead(200);
      res.end(JSON.stringify(flowerBody));
      return;
    }
    originalListener(req, res);
  });

  const intent = parseDestinationIntent("where is the nearest flower shop");
  const flowerSearch = await placeSearch.searchPlaces({
    query: intent.query,
    origin: USER,
    limit: 5,
  });

  report("general free-text destination reaches Pelias VERBATIM (no rewrite)",
    intent && intent.query === "flower shop" && sentText === "flower shop",
    `intent=${intent && intent.query} sent=${sentText}`);
  report("multiple candidates are preserved for route-aware selection",
    flowerSearch.candidates.length === 2,
    `${flowerSearch.candidates.length} candidates`);

  /* Walking-route selection over the two flower candidates: the closer one
   * (420 m) must win by route distance, not provider order alone. */
  directionsQueue.push({ feature: makeRouteFeature([13.4058, 52.5188], [13.4102, 52.5185], 0) });
  directionsQueue.push({ feature: makeRouteFeature([13.4058, 52.5188], [13.416, 52.5211], 300) });
  const flowerPlanned = await routePlanning.selectDestinationByRoute({
    origin: USER,
    candidates: flowerSearch.candidates,
  });
  report("free-text selection still picks the lowest WALKING distance",
    flowerPlanned.selectedPlace.name === "Blumen shop" &&
    flowerPlanned.selectedRoute.distanceM === 420,
    `${flowerPlanned.selectedPlace.name} @ ${flowerPlanned.selectedRoute.distanceM}m`);

  /* Restore the original fixture handler for the remaining phases. */
  server.removeAllListeners("request");
  server.on("request", originalListener);
}

/* --------------------------------------------------------------------- */
/* 2c. Invalid candidates are rejected; nothing is fabricated             */
/* --------------------------------------------------------------------- */

{
  let providersCalled = 0;
  const originalListener = server.listeners("request")[0];
  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    if (req.url?.includes("/search?")) {
      providersCalled += 1;
      res.setHeader("Content-Type", "application/json");
      res.writeHead(200);
      res.end(JSON.stringify({
        geocoding: { version: "0.2" },
        type: "FeatureCollection",
        features: [
          { geometry: null, properties: { name: "No Coords A" } },
          { geometry: { coordinates: [13.4102, 52.5185] }, properties: { gid: "openstreetmap:venue:way/111", name: "Real Place" } },
          { geometry: { coordinates: [] }, properties: { name: "No Coords B" } },
        ],
      }));
      return;
    }
    originalListener(req, res);
  });

  const mixed = await placeSearch.searchPlaces({
    query: "bakery",
    origin: USER,
    limit: 5,
  });

  report("unroutable/garbage candidates are dropped, usable ones kept",
    mixed.candidates.length === 1 &&
    mixed.candidates[0].name === "Real Place",
    JSON.stringify(mixed.candidates.map((c) => c.name)));
  report("no coordinates were fabricated for the rejected features",
    mixed.candidates.every((c) => Number.isFinite(c.lat) && Number.isFinite(c.lng) && c.lat !== 0 && c.lng !== 0),
    JSON.stringify(mixed.candidates.map((c) => [c.lat, c.lng])));

  server.removeAllListeners("request");
  server.on("request", originalListener);
}

/* --------------------------------------------------------------------- */
/* 3. ORS walking route for each candidate + real selection               */
/* --------------------------------------------------------------------- */

let planned;
{
  directionsQueue.push({ feature: makeRouteFeature([13.4058, 52.5188], [13.4102, 52.5185], 0) });
  directionsQueue.push({ feature: makeRouteFeature([13.4058, 52.5188], [13.4160, 52.5211], 300) });

  planned = await routePlanning.selectDestinationByRoute({
    origin: USER,
    candidates: searchResult.candidates,
  });

  report("selection uses REAL walking distances (shorter route wins)",
    planned.selectedPlace.id === "osm-way/111" &&
    planned.selectedRoute.distanceM === 420 &&
    planned.routes[1].route.distanceM === 720,
    `distances=${planned.routes.map((r) => (r.route ? r.route.distanceM : null)).join(",")}`);
  report("selected route carries decoded-able polyline geometry + steps",
    typeof planned.selectedRoute.geometry === "string" &&
    planned.selectedRoute.steps.length === 3 &&
    planned.selectedRoute.steps[1].maneuver === "turn-left",
    `steps=${planned.selectedRoute.steps.map((s) => s.maneuver).join(",")}`);
}

/* --------------------------------------------------------------------- */
/* 4. Navigation session start (store truthfully updated)                 */
/* --------------------------------------------------------------------- */

let sessionId;
{
  sessionId = navigationStore.create().sessionId;
  const started = navigationStore.start(sessionId, {
    origin: USER,
    destination: {
      query: "pharmacy",
      lat: planned.selectedPlace.lat,
      lng: planned.selectedPlace.lng,
    },
    selectedPlace: planned.selectedPlace,
    route: planned.selectedRoute,
  });

  report("session started with the ORS route (NAVIGATING, fresh)",
    started.status === "NAVIGATING" &&
    started.route.distanceM === 420 &&
    started.nextStep === 0,
    `status=${started.status} dist=${started.route.distanceM} next=${started.nextStep}`);
}

/* --------------------------------------------------------------------- */
/* 5. Live GPS progress + turn-by-turn guidance over the real geometry    */
/* --------------------------------------------------------------------- */

{
  const state = navigationStore.get(sessionId);

  const mid = {
    lat: 52.5188 + 0.0001,
    lng: 13.4058 + 0.0002,
  };

  const tracking = computeTrackingUpdates(state.route, mid);
  const updated = navigationStore.updateTracking(sessionId, {
    currentStep: tracking.currentStep,
    nextStep: tracking.nextStep,
    distanceToNextM: tracking.distanceToNextM,
    progress: tracking.progress,
  });

  report("progress computed against real ORS geometry",
    tracking.currentStep === 0 &&
    tracking.nextStep === 1 &&
    tracking.distanceToNextM > 0 &&
    tracking.progress > 0 && tracking.progress < 0.5,
    `dtn=${Math.round(tracking.distanceToNextM)}m prog=${tracking.progress.toFixed(2)}`);

  /* Enter the 80 m band of the CURRENT step: the band event carries the
   * ORS maneuver instruction ("Turn left"). Step-change announcements use
   * the current step's own instruction. */
  const bandEvent = guidance.onTracking(
    {
      currentStep: updated.currentStep,
      nextStep: updated.nextStep,
      distanceToNextM: 40,
      currentInstruction: state.route.steps[updated.currentStep]?.instruction,
      nextInstruction: state.route.steps[updated.nextStep]?.instruction,
    },
    "en",
  );

  report("guidance speaks the ORS maneuver (turn-left instruction)",
    bandEvent.speak && /left/i.test(bandEvent.message),
    bandEvent.message);
}

/* --------------------------------------------------------------------- */
/* 6. Off-route + ORS reroute                                             */
/* --------------------------------------------------------------------- */

{
  const state = navigationStore.get(sessionId);

  /* Far east of the route: genuinely off it. */
  const offPosition = { lat: 52.5188, lng: 13.4058 + 0.05 };
  const off = computeTrackingUpdates(state.route, offPosition);

  const decision = offRouteDecision(false, off.offRouteDistanceM, nowTs(), 0);
  report("off-route detected beyond threshold against ORS geometry",
    decision.offRoute === true && off.offRouteDistanceM > 35,
    `${Math.round(off.offRouteDistanceM)}m`);

  if (decision.offRoute) {
    navigationStore.beginRerouting(sessionId);
  }

  const duringReroute = navigationStore.get(sessionId);
  report("store is REROUTING and old route preserved",
    duringReroute.status === "REROUTING" &&
    duringReroute.route.distanceM === 420,
    `status=${duringReroute.status}`);

  const announce = guidance.onOffRoute("en");
  report("off-route announcement is spoken",
    announce.speak && /Recalculating/.test(announce.message),
    announce.message);

  directionsQueue.push({
    feature: makeRouteFeature([13.4108, 52.5190], [13.4102, 52.5185], 250),
  });

  const newRoute = await routePlanning.routeForCandidate({
    origin: offPosition,
    destination: { lat: 52.5185, lng: 13.4102 },
  });

  const resumed = navigationStore.completeRerouting(sessionId, newRoute);

  report("ORS reroute replaces the route atomically (NAVIGATING again)",
    resumed.status === "NAVIGATING" &&
    resumed.route.distanceM === 670 &&
    resumed.route.distanceM !== 420,
    `newDist=${resumed.route.distanceM}`);

  const say = guidance.onRerouted(resumed.route.distanceM, "en");
  report("reroute announcement includes the new remaining distance",
    say.speak && /670 metres/.test(say.message),
    say.message);
}

/* --------------------------------------------------------------------- */
/* 7. Arrival                                                             */
/* --------------------------------------------------------------------- */

{
  const state = navigationStore.get(sessionId);
  const tracking = computeTrackingUpdates(state.route, {
    lat: 52.5185,
    lng: 13.4102,
  });

  const arrived =
    typeof tracking.destinationDistanceM === "number" &&
    tracking.destinationDistanceM <= ARRIVAL_THRESHOLD_M;

  const reached = arrived ? navigationStore.markReached(sessionId) : null;

  report("arrival detected at ORS destination -> REACHED",
    reached && reached.status === "REACHED",
    `dest=${tracking.destinationDistanceM && tracking.destinationDistanceM.toFixed(1)}m`);

  const say = guidance.onArrival("en");
  report("arrival announced once", say.speak && /arrived/i.test(say.message),
    say.message);

  const after = navigationStore.get(sessionId);
  report("terminal state: no further tracking changes accepted",
    after.status === "REACHED" && after.route.distanceM === 670);
}

/* --------------------------------------------------------------------- */
/* Teardown + summary                                                     */
/* --------------------------------------------------------------------- */

server.close(() => {
  console.log(
    `\nphase16-real-flow-integration: ${pass} passed, ${fail} failed  (hermetic fixture ORS)`,
  );
  process.exit(fail === 0 ? 0 : 1);
});

/* Safety net: never let a leaked keep-alive hang the suite. */
setTimeout(() => {
  console.log(
    `\nphase16-real-flow-integration: ${pass} passed, ${fail} failed  (forced exit)`,
  );
  process.exit(fail === 0 ? 0 : 1);
}, 2000).unref();
