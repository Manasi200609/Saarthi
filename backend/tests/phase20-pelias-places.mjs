/**
 * Phase 20 — Pelias (HeiGIT) place-search adapter tests.
 *
 * The 2026-04 deprecation of api.openrouteservice.org moved ORS geocoding to
 * api.heigit.org/pelias/v1; the legacy /pois endpoint returns no usable
 * results for this key. These tests lock in the new real provider:
 *
 *   1. happy path: valid GeoJSON -> normalized Sarthi place contract
 *   2. the user's GPS fix drives focus.point / boundary.circle (km)
 *   3. VERBATIM-FIRST general free-text search: the extracted query reaches
 *      Pelias exactly as spoken — no primary category table
 *   4. malformed / structurally-broken responses are rejected honestly
 *   5. HTTP 4xx / 5xx map to PROVIDER_UNAVAILABLE with the provider detail
 *   6. features without finite coordinates are dropped — never fabricated
 *   7. destination intent "Take me to the nearest pharmacy" -> pharmacy ->
 *      the new provider is invoked
 *   8. route planning is unchanged by a normalized place (selection math)
 *   9. local-name fallback chain: when the primary category word matches no
 *      venue NAME locally (live: text=pharmacy/hospital -> 0 features in
 *      Berlin; text=apotheke/krankenhaus -> real venues), the provider
 *      retries the SAME endpoint with verified local venue-name texts and
 *      never retries a primary answer that already has candidates
 *
 * Hermetic: injected fetch, no network.
 *
 * Usage: node backend/tests/phase20-pelias-places.mjs
 */

import { PeliasPlacesProvider, SEARCH_RADIUS_M } from "../providers/peliasPlaces.js";
import { PlaceSearchService } from "../services/placeSearch.js";
import { RoutePlanningService } from "../services/routePlanning.js";
import { parseDestinationIntent } from "../services/destinationIntent.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

const ORIGIN = { lat: 52.5188, lng: 13.4058 };

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function textResponse(status, text) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(text),
    text: async () => text,
  };
}

/** Injected-fetch seam capturing every request URL. */
function captureFetch(responseFactory) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init });
    return responseFactory(calls.length);
  };
  return { impl, calls };
}

const PELIAS_OK = {
  geocoding: { version: "0.2" },
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [13.4102, 52.5185] },
      properties: {
        gid: "openstreetmap:venue:way/111",
        layer: "venue",
        source: "openstreetmap",
        name: "Rossmann Pharmacy",
        label: "Rossmann Pharmacy, Berlin, Germany",
        distance: 0.351,
        geocoding: {
          name: "Rossmann Pharmacy",
          label: "Rossmann Pharmacy, Berlin, Germany",
          layer: "venue",
          source: "openstreetmap",
          categories: ["healthcare", "pharmacy"],
        },
      },
    },
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [13.416, 52.5211] },
      properties: {
        gid: "openstreetmap:venue:node/222",
        layer: "venue",
        name: "Apotheken-Notdienst",
        label: "Apotheken-Notdienst, Berlin, Germany",
        distance: 0.62,
        geocoding: {
          name: "Apotheken-Notdienst",
          layer: "venue",
          categories: ["healthcare"],
        },
      },
    },
  ],
};

/* ---------------------------------------------------------------------- */
/* 1. Happy path: valid response -> normalized Sarthi place contract      */
/* ---------------------------------------------------------------------- */

{
  const { impl, calls } = captureFetch(() => jsonResponse(PELIAS_OK));
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  const result = await service.searchPlaces({
    query: "pharmacy",
    origin: ORIGIN,
    limit: 5,
  });

  report("search returns multiple normalized candidates",
    result.candidates.length === 2,
    `${result.candidates.length}`);

  const first = result.candidates[0];
  report("first candidate matches the Sarthi place contract",
    first.id === "osm-way/111" &&
      first.name === "Rossmann Pharmacy" &&
      first.category === "healthcare" &&
      first.address === "Rossmann Pharmacy, Berlin, Germany" &&
      Math.abs(first.lat - 52.5185) < 1e-9 &&
      Math.abs(first.lng - 13.4102) < 1e-9,
    JSON.stringify(first));

  report("exactly one request was sent", calls.length === 1);

  const url = new URL(calls[0].url);
  report("request hits /pelias/v1/search with text + layers=venue",
    url.pathname.endsWith("/pelias/v1/search") &&
      url.searchParams.get("text") === "pharmacy" &&
      url.searchParams.get("layers") === "venue",
    url.pathname);
  report("the api_key travels as a query parameter",
    url.searchParams.get("api_key") === "test-key");
  report("result size is bounded by the requested limit",
    url.searchParams.get("size") === "5",
    url.searchParams.get("size"));
}

/* ---------------------------------------------------------------------- */
/* 2. Location / focus handling                                           */
/* ---------------------------------------------------------------------- */

{
  const { impl, calls } = captureFetch(() => jsonResponse(PELIAS_OK));
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });

  const params = new URL(calls[0].url).searchParams;
  report("focus.point uses the user's real GPS fix",
    params.get("focus.point.lat") === "52.5188" &&
      params.get("focus.point.lon") === "13.4058",
    `${params.get("focus.point.lat")},${params.get("focus.point.lon")}`);
  report("boundary.circle matches the focus point",
    params.get("boundary.circle.lat") === "52.5188" &&
      params.get("boundary.circle.lon") === "13.4058");
  report("boundary.circle.radius is in kilometres (2km radius)",
    params.get("boundary.circle.radius") === String(SEARCH_RADIUS_M / 1000),
    params.get("boundary.circle.radius"));
}

{
  const { impl, calls } = captureFetch(() => jsonResponse(PELIAS_OK));
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  await service.searchPlaces({
    query: "pharmacy",
    origin: { lat: 48.8584, lng: 2.2945 },
    limit: 5,
  });

  const params = new URL(calls[0].url).searchParams;
  report("a different origin changes the focus (no hardcoded city)",
    params.get("focus.point.lat") === "48.8584" &&
      params.get("focus.point.lon") === "2.2945");
}

/* ---------------------------------------------------------------------- */
/* 3. VERBATIM-FIRST general free-text search (architectural contract)     */
/* The extracted destination query reaches Pelias EXACTLY as spoken — no   */
/* primary category table. Category words keep their fallback chains, but  */
/* those run only on a zero-result primary answer (section 3b).            */
/* ---------------------------------------------------------------------- */

for (const spoken of [
  "pharmacy",
  "hospitals",
  "cafe",
  "coffee",
  "restaurants",
  "flower shop",
  "bookstore",
  "petrol pump",
  "temple",
  "starbucks",
]) {
  const { impl, calls } = captureFetch(() => jsonResponse(PELIAS_OK));
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);
  await service.searchPlaces({ query: spoken, origin: ORIGIN, limit: 5 });
  const text = new URL(calls[0].url).searchParams.get("text");
  report(`query "${spoken}" reaches Pelias VERBATIM as the primary text`,
    text === spoken, text);
}

{
  /* Multi-word destinations are searched verbatim, not truncated. */
  const { impl, calls } = captureFetch(() => jsonResponse(PELIAS_OK));
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);
  await service.searchPlaces({ query: "Pune station", origin: ORIGIN, limit: 5 });
  report("multi-word destination searched verbatim",
    new URL(calls[0].url).searchParams.get("text") === "pune station",
    new URL(calls[0].url).searchParams.get("text"));
}

/* ---------------------------------------------------------------------- */
/* 3b. Local-name fallback chain (pharmacy/hospital NO_RESULTS fix)        */
/* ---------------------------------------------------------------------- */

const PELIAS_EMPTY = {
  geocoding: { version: "0.2" },
  type: "FeatureCollection",
  features: [],
};

{
  /* The user's live smoke: text=pharmacy / text=hospital match zero venue
   * names in non-anglophone regions. The provider must fall back to verified
   * local venue-name searches — same endpoint, same focus/boundary params,
   * only the text changes — never fabricate a result. */
  const { impl, calls } = captureFetch((n) =>
    n === 1 ? jsonResponse(PELIAS_EMPTY) : jsonResponse(PELIAS_OK),
  );
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  const result = await service.searchPlaces({
    query: "pharmacy",
    origin: ORIGIN,
    limit: 5,
  });

  report("pharmacy with an empty primary answer falls back to local venue names",
    result.candidates.length === 2,
    `${result.candidates.length} candidate(s)`);

  const urls = calls.map((c) => new URL(c.url));
  report("fallback re-queries the SAME endpoint with only the text changed",
    calls.length === 2 &&
      urls[0].pathname.endsWith("/pelias/v1/search") &&
      urls[1].pathname === urls[0].pathname &&
      urls[1].searchParams.get("text") === "apotheke" &&
      urls[1].searchParams.get("layers") === "venue" &&
      urls[1].searchParams.get("boundary.circle.radius") === String(SEARCH_RADIUS_M / 1000),
    calls.map((c) => urls[calls.indexOf(c)].searchParams.get("text")).join(" -> "));

  report("fallback requests keep focus/boundary/api_key/size identical",
    urls[1].searchParams.get("focus.point.lat") === "52.5188" &&
      urls[1].searchParams.get("focus.point.lon") === "13.4058" &&
      urls[1].searchParams.get("boundary.circle.lat") === "52.5188" &&
      urls[1].searchParams.get("boundary.circle.lon") === "13.4058" &&
      urls[1].searchParams.get("api_key") === "test-key" &&
      urls[1].searchParams.get("size") === "5");
}

{
  /* A primary answer with candidates is never retried: one request only. */
  const { impl, calls } = captureFetch(() => jsonResponse(PELIAS_OK));
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  await service.searchPlaces({ query: "restaurant", origin: ORIGIN, limit: 5 });

  report("a primary answer with candidates is never retried (1 request)",
    calls.length === 1,
    `${calls.length} request(s)`);
}

/* Stage expectations under the TWO-STAGE radius contract: every query runs
 * its text chain first at r=2; ONLY if all of that came back empty does the
 * SAME text prefix repeat once at r=10 (WIDE_RADIUS_KM), capped at 4 texts. */
for (const [spoken, narrow, wide] of [
  ["hospital", ["hospital", "krankenhaus", "ospedale", "hôpital"], ["hospital", "krankenhaus", "ospedale", "hôpital"]],
  ["hospitals", ["hospitals", "hospital", "krankenhaus", "ospedale", "hôpital"], ["hospitals", "hospital", "krankenhaus", "ospedale"]],
  ["clinics", ["clinics", "clinic", "klinik"], ["clinics", "clinic", "klinik"]],
  ["coffee", ["coffee", "cafe"], ["coffee", "cafe"]],
  ["groceries", ["groceries", "grocery", "supermarket"], ["groceries", "grocery", "supermarket"]],
  ["chemist", ["chemist", "pharmacy", "apotheke", "farmacia", "pharmacie", "apteka"], ["chemist", "pharmacy", "apotheke", "farmacia"]],
  ["flower shop", ["flower shop"], ["flower shop"]],
]) {
  const { impl, calls } = captureFetch(() => jsonResponse(PELIAS_EMPTY));
  const provider = new PeliasPlacesProvider("test-key", impl);
  await provider.searchPlaces({ query: spoken, origin: ORIGIN, limit: 5 });
  const texts = calls.map((c) => new URL(c.url).searchParams.get("text"));
  const radii = calls.map((c) => new URL(c.url).searchParams.get("boundary.circle.radius"));
  report(
    `"${spoken}": r=2 chain [${narrow.join(" -> ")}] then r=10 chain [${wide.join(" -> ")}]`,
    JSON.stringify(texts) === JSON.stringify([...narrow, ...wide]) &&
      radii.slice(0, narrow.length).every((r) => r === "2") &&
      radii.slice(narrow.length).every((r) => r === "10"),
    `${texts.map((t, i) => `${t}@r${radii[i]}`).join(" -> ")}`,
  );
}

{
  /* Queries whose canonical text has NO fallback entry are searched verbatim
   * at r=2, then — still empty — once more at r=10 (wide stage). NEVER with
   * a rewritten text (prototype-name-safe): the fallback words below must
   * never appear. */
  const { impl, calls } = captureFetch(() => jsonResponse(PELIAS_EMPTY));
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  await service.searchPlaces({ query: "Pune station", origin: ORIGIN, limit: 5 }).catch(() => {});
  await service.searchPlaces({ query: "constructor", origin: ORIGIN, limit: 5 }).catch(() => {});
  const bakeryIntent = parseDestinationIntent("find the nearest bakery");
  await service.searchPlaces({ query: bakeryIntent.query, origin: ORIGIN, limit: 5 }).catch(() => {});

  const texts = calls.map((c) => new URL(c.url).searchParams.get("text"));
  const radii = calls.map((c) => new URL(c.url).searchParams.get("boundary.circle.radius"));
  report(
    "verbatim/unknown words never trigger text fallbacks (2 requests each: r=2, r=10)",
    calls.length === 6 &&
      texts[0] === "pune station" && texts[1] === "pune station" &&
      texts[2] === "constructor" && texts[3] === "constructor" &&
      texts[4] === "bakery" && texts[5] === "bakery" &&
      radii.every((r, i) => r === (i % 2 === 0 ? "2" : "10")),
    texts.join(" -> "),
  );
}

{
  /* Provider failures stay provider failures: the chain stops at the first
   * error, never retries it, and never converts it into NO_RESULTS. */
  const { impl, calls } = captureFetch(() =>
    textResponse(503, JSON.stringify({ error: "upstream unavailable" })),
  );
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  try {
    await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });
    report("fallback chain does not mask a provider failure", false, "did not throw");
  } catch (error) {
    report("fallback chain does not mask a provider failure (stops at first error)",
      error.code === "PROVIDER_UNAVAILABLE" &&
        error.message.includes("upstream unavailable") &&
        calls.length === 1,
      `${error.code} after ${calls.length} request(s)`);
  }
}

{
  /* A page consisting only of unusable features is NOT a usable answer: the
   * chain must continue to the next text instead of returning zero. */
  const unusable = {
    type: "FeatureCollection",
    features: [
      { geometry: { coordinates: [Number.NaN, 52.5] }, properties: { name: "NaN Pharmacy" } },
    ],
  };
  const { impl, calls } = captureFetch((n) =>
    n === 1 ? jsonResponse(unusable) : jsonResponse(PELIAS_OK),
  );
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  const result = await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });

  report("a page of only unusable features falls through to the next text",
    result.candidates.length === 2 && calls.length === 2,
    `${result.candidates.length} candidate(s) after ${calls.length} request(s)`);
}

{
  /* Intent path: "Take me to the nearest hospital" reaches the fallback too. */
  const intent = parseDestinationIntent("Take me to the nearest hospital");
  report("utterance still resolves to the hospital destination intent",
    intent && intent.type === "DESTINATION_REQUEST" && intent.query === "hospital",
    JSON.stringify(intent));

  const { impl, calls } = captureFetch((n) =>
    n === 1 ? jsonResponse(PELIAS_EMPTY) : jsonResponse(PELIAS_OK),
  );
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  const result = await service.searchPlaces({ query: intent.query, origin: ORIGIN, limit: 5 });

  report("hospital resolves from the intent path via the fallback chain",
    result.candidates.length === 2 &&
      new URL(calls[0].url).searchParams.get("text") === "hospital" &&
      new URL(calls[1].url).searchParams.get("text") === "krankenhaus",
    calls.map((c) => new URL(c.url).searchParams.get("text")).join(" -> "));
}

{
  /* WIDE-STAGE SUCCESS: when the r=2 attempt is empty, the SAME verbatim
   * text runs once at r=10 and those features are returned — never dropped,
   * never re-sorted, never fabricated. "temple" has no fallback entry, so
   * the whole flow is exactly 2 requests: r=2 empty -> r=10 hits. */
  const { impl, calls } = captureFetch((n) =>
    n === 1 ? jsonResponse(PELIAS_EMPTY) : jsonResponse(PELIAS_OK),
  );
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  const result = await service.searchPlaces({ query: "temple", origin: ORIGIN, limit: 5 });

  const radii = calls.map((c) => new URL(c.url).searchParams.get("boundary.circle.radius"));
  report("wide stage returns real candidates when the 2km search is empty",
    result.candidates.length === 2 &&
      calls.length === 2 &&
      new URL(calls[0].url).searchParams.get("text") === "temple" &&
      new URL(calls[1].url).searchParams.get("text") === "temple" &&
      radii[0] === "2" && radii[1] === "10",
    `${result.candidates.length} candidate(s); radii=${radii.join(",")}`);
}

{
  /* NO FIX -> NO WIDE STAGE: without a valid focus there is no circle to
   * widen, so the search stays single-attempt with no boundary params. */
  const { impl, calls } = captureFetch(() => jsonResponse(PELIAS_EMPTY));
  const provider = new PeliasPlacesProvider("test-key", impl);

  await provider.searchPlaces({ query: "temple", limit: 5 }).catch(() => {});

  report("search without a GPS fix stays single-stage (no boundary params)",
    calls.length === 1 &&
      new URL(calls[0].url).searchParams.get("boundary.circle.lat") === null,
    `${calls.length} request(s)`);
}

/* ---------------------------------------------------------------------- */
/* 4. Malformed / structurally-broken responses                           */
/* ---------------------------------------------------------------------- */

{
  /* Provider boundary: the adapter classifies a broken body as
   * INVALID_PROVIDER_RESULT (the service layer then wraps every provider
   * throw as PROVIDER_UNAVAILABLE — the same two-level semantics as the ORS
   * adapters in phase15/19). */
  const { impl } = captureFetch(() => textResponse(200, '{"geocoding":'));
  const provider = new PeliasPlacesProvider("test-key", impl);

  try {
    await provider.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });
    report("malformed JSON -> honest error", false, "did not throw");
  } catch (error) {
    report("malformed JSON -> INVALID_PROVIDER_RESULT at the provider boundary",
      error.code === "INVALID_PROVIDER_RESULT" &&
        /non-JSON/.test(error.message),
      `${error.code}`);
  }

  /* Service boundary: the same failure surfaces honestly, never as data. */
  const service = new PlaceSearchService(
    new PeliasPlacesProvider("test-key", captureFetch(() => textResponse(200, '{"geocoding":')).impl),
  );
  try {
    await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });
    report("malformed JSON surfaces as an error at the service layer", false, "did not throw");
  } catch (error) {
    report("malformed JSON surfaces as an error at the service layer",
      error.code === "PROVIDER_UNAVAILABLE", error.code);
  }
}

{
  /* Valid JSON but no features array: an honest empty answer, not a fake. */
  const { impl } = captureFetch(() => jsonResponse({ geocoding: {} }));
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  try {
    await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });
    report("body without features -> NO_RESULTS (not fabricated)", false, "did not throw");
  } catch (error) {
    report("body without features -> NO_RESULTS (not fabricated)",
      error.code === "NO_RESULTS", error.code);
  }
}

/* ---------------------------------------------------------------------- */
/* 5. HTTP errors                                                         */
/* ---------------------------------------------------------------------- */

{
  const { impl } = captureFetch(() =>
    textResponse(403, JSON.stringify({ error: "Access to this API has been disallowed" })),
  );
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  try {
    await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });
    report("HTTP 403 -> error", false, "did not throw");
  } catch (error) {
    report("HTTP 403 -> PROVIDER_UNAVAILABLE with the provider detail",
      error.code === "PROVIDER_UNAVAILABLE" &&
        error.message.includes("Access to this API has been disallowed"),
      String(error.message).slice(0, 90));
  }
}

{
  const { impl } = captureFetch(() =>
    textResponse(400, JSON.stringify({ geocoding: { errors: ["text parameter is required"] } })),
  );
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  try {
    await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });
    report("HTTP 400 -> error", false, "did not throw");
  } catch (error) {
    report("HTTP 400 {geocoding.errors} preserves the Pelias diagnostic",
      error.code === "PROVIDER_UNAVAILABLE" &&
        error.message.includes("text parameter is required"),
      String(error.message).slice(0, 90));
  }
}

for (const status of [429, 500, 502]) {
  const { impl } = captureFetch(() =>
    textResponse(status, JSON.stringify({ error: "upstream" })),
  );
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  try {
    await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });
    report(`HTTP ${status} -> error`, false, "did not throw");
  } catch (error) {
    report(`HTTP ${status} -> PROVIDER_UNAVAILABLE`,
      error.code === "PROVIDER_UNAVAILABLE", `${error.code}`);
  }
}

{
  const provider = new PeliasPlacesProvider("test-key", async () => {
    throw new TypeError("fetch failed");
  });
  const service = new PlaceSearchService(provider);

  try {
    await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });
    report("network failure -> error", false, "did not throw");
  } catch (error) {
    report("network failure -> PROVIDER_UNAVAILABLE",
      error.code === "PROVIDER_UNAVAILABLE", error.code);
  }
}

/* ---------------------------------------------------------------------- */
/* 6. Missing / invalid coordinates: rejected, never fabricated           */
/* ---------------------------------------------------------------------- */

{
  const body = {
    type: "FeatureCollection",
    features: [
      { geometry: null, properties: { name: "No Geometry Pharmacy" } },
      { geometry: { coordinates: [] }, properties: { name: "Empty Coords Pharmacy" } },
      {
        geometry: { coordinates: [Number.NaN, 52.5] },
        properties: { name: "NaN Pharmacy" },
      },
      {
        type: "Feature",
        geometry: { coordinates: [13.4102, 52.5185] },
        properties: { gid: "openstreetmap:venue:way/333", name: "Good Pharmacy" },
      },
    ],
  };

  const { impl } = captureFetch(() => jsonResponse(body));
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);
  const result = await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });

  report("features without usable coordinates are dropped, valid ones kept",
    result.candidates.length === 1 &&
      result.candidates[0].name === "Good Pharmacy",
    JSON.stringify(result.candidates.map((c) => c.name)));
}

/* ---------------------------------------------------------------------- */
/* 7. Destination intent -> pharmacy -> the new provider                  */
/* ---------------------------------------------------------------------- */

{
  const intent = parseDestinationIntent("Take me to the nearest pharmacy");
  report("utterance still resolves to the pharmacy destination intent",
    intent && intent.type === "DESTINATION_REQUEST" && intent.query === "pharmacy",
    JSON.stringify(intent));

  const { impl, calls } = captureFetch(() => jsonResponse(PELIAS_OK));
  const provider = new PeliasPlacesProvider("test-key", impl);
  const service = new PlaceSearchService(provider);

  const result = await service.searchPlaces({
    query: intent.query,
    origin: ORIGIN,
    limit: 5,
  });

  report("the new place-search provider is invoked from the intent path",
    calls.length === 1 &&
      new URL(calls[0].url).searchParams.get("text") === "pharmacy" &&
      result.candidates.length === 2,
    `${result.candidates.length} candidate(s)`);
}

/* ---------------------------------------------------------------------- */
/* 8. Route planning unchanged by a normalized place                      */
/* ---------------------------------------------------------------------- */

{
  const routeFeature = {
    geometry: {
      coordinates: [
        [13.4058, 52.5188],
        [13.408, 52.5186],
        [13.4102, 52.5185],
      ],
    },
    properties: {
      summary: { distance: 420, duration: 350 },
      segments: [
        {
          distance: 420,
          duration: 350,
          steps: [
            { type: "depart", distance: 200, duration: 167, way_points: [0] },
            { type: "turn", modifier: "right", distance: 220, duration: 183, way_points: [1] },
            { type: "arrived", distance: 0, duration: 0, way_points: [2] },
          ],
        },
      ],
    },
  };

  const { impl: routeImpl, calls: routeCalls } = captureFetch(() =>
    jsonResponse({ features: [routeFeature] }),
  );
  const routeProvider = new (await import("../providers/orsRoutes.js")).OrsRouteProvider(
    "test-key",
    routeImpl,
  );

  const service = new RoutePlanningService(routeProvider);
  const planned = await service.selectDestinationByRoute({
    origin: ORIGIN,
    candidates: [
      { id: "osm-way/111", name: "Rossmann Pharmacy", lat: 52.5185, lng: 13.4102 },
      { id: "osm-node/222", name: "Apotheken-Notdienst", lat: 52.5211, lng: 13.416 },
    ],
  });

  report("route selection returns the nearest-by-walking candidate unchanged",
    planned.selectedPlace.id === "osm-way/111" &&
      planned.selectedRoute.distanceM === 420 &&
      planned.selectedRoute.steps.length === 3 &&
      planned.selectedRoute.steps[1].instruction === "Turn right" &&
      planned.selectedRoute.steps[1].maneuver === "turn-right",
    `${planned.selectedPlace.name} @ ${planned.selectedRoute.distanceM}m`);

  report("route provider still receives [lng,lat] coordinates + Bearer auth",
    JSON.parse(routeCalls[0].init.body).coordinates[0][0] === 13.4058 &&
      routeCalls[0].init.headers.Authorization === "test-key");

  report("directions request targets the new HeiGIT host",
    new URL(routeCalls[0].url).pathname ===
      "/openrouteservice/v2/directions/foot-walking/geojson" &&
      new URL(routeCalls[0].url).hostname === "api.heigit.org",
    new URL(routeCalls[0].url).host + new URL(routeCalls[0].url).pathname);
}

console.log(`\nphase20-pelias-places: ${pass} passed, ${fail} failed  (hermetic)`);
process.exit(fail === 0 ? 0 : 1);
