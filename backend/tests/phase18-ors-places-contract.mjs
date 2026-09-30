/**
 * Phase 18 — ORS Places request-contract regression tests.
 *
 * Live blocker (real-device validation, 2026-09-29): the provider sent
 * geometry.buffer = 3000, but OpenRouteService's openpoiservice validates
 * buffer to 1..2000 and rejected the search with HTTP 400 (code 4000) —
 * every destination request failed with "couldn't plan the route".
 *
 * These tests are HERMETIC (injected fetch, no network) and lock in:
 *   1. the PoIs request never sends geometry.buffer > 2000;
 *   2. ORS { code, message } 4xx bodies keep their real diagnostic text
 *      instead of collapsing to an empty detail.
 *
 * Usage: node backend/tests/phase18-ors-places-contract.mjs
 */

import assert from "node:assert/strict";
import { OrsPlacesProvider } from "../providers/orsPlaces.js";
import { PlaceSearchService } from "../services/placeSearch.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

const ORIGIN = { lat: 52.5188, lng: 13.4058 };

/** Injected-fetch seam: capture the exact outgoing request body. */
function captureFetch(responseFactory) {
  const calls = [];
  const impl = async (_url, init) => {
    calls.push({ url: _url, body: JSON.parse(init.body) });
    return responseFactory(calls.length);
  };
  return { impl, calls };
}

function okResponse(payload) {
  return {
    ok: true,
    status: 200,
    json: async () => payload,
    /* Real Response contract: text() must exist — the provider reads text()
     * to sanitize ORS's literal-NaN bodies before parsing. */
    text: async () => JSON.stringify(payload),
  };
}

function errorResponse(status, payload) {
  return {
    ok: false,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

const POIS_OK = {
  type: "FeatureCollection",
  features: [
    {
      geometry: { coordinates: [13.4102, 52.5185] },
      properties: {
        osm_id: 111,
        poi: { name: "Rossmann Pharmacy", categories: ["healthcare"] },
        osm_key: "amenity",
        osm_value: "pharmacy",
      },
    },
  ],
};

/* ----------------------------------------------------------------------- */
/* 1. geometry.buffer never exceeds the ORS-validated maximum              */
/* ----------------------------------------------------------------------- */

{
  const { impl, calls } = captureFetch(() => okResponse(POIS_OK));
  const provider = new OrsPlacesProvider("test-key", impl);

  await provider.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });

  const body = calls[0]?.body;
  const buffer = body?.geometry?.buffer;

  report("searchPlaces sends exactly one PoIs request", calls.length === 1);
  report("request targets /pois with a Point geometry",
    Array.isArray(body?.geometry?.geojson?.coordinates) &&
      body.geometry.geojson.type === "Point");
  report("geometry.buffer present and <= 2000 (ORS validates 1..2000)",
    Number.isFinite(buffer) && buffer > 0 && buffer <= 2000,
    `buffer=${buffer}`);
  report("geometry.buffer equals the documented SEARCH_RADIUS (2000)",
    buffer === 2000,
    `buffer=${buffer}`);

  /* Same guarantee through the service layer, i.e. the exact path a spoken
   * destination request takes (handleDestinationRequest -> searchPlaces). */
  const { impl: impl2, calls: calls2 } = captureFetch(() => okResponse(POIS_OK));
  const service = new PlaceSearchService(new OrsPlacesProvider("test-key", impl2));
  await service.searchPlaces({ query: "hospital", origin: ORIGIN, limit: 5 });
  report("service-layer destination path also respects the buffer cap",
    calls2[0]?.body?.geometry?.buffer <= 2000,
    `buffer=${calls2[0]?.body?.geometry?.buffer}`);
}

/* ----------------------------------------------------------------------- */
/* 2. ORS { code, message } 4xx bodies keep their diagnostic               */
/* ----------------------------------------------------------------------- */

{
  const { impl } = captureFetch(() =>
    errorResponse(400, { code: 4000, message: "Must be between 1 and 2000 for dictionary value @ data['geometry']['buffer']" }),
  );
  const provider = new OrsPlacesProvider("test-key", impl);

  let error = null;
  try {
    await provider.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });
  } catch (e) {
    error = e;
  }

  report("400 {code,message} -> PlaceSearchError PROVIDER_UNAVAILABLE",
    error?.code === "PROVIDER_UNAVAILABLE",
    String(error?.code));
  report("the real ORS message is preserved in the error detail",
    typeof error?.message === "string" &&
      error.message.includes("Must be between 1 and 2000") &&
      error.message.includes("geometry']['buffer"),
    String(error?.message).slice(0, 120));
}

{
  /* { error: { message } } gateway shape must still work. */
  const { impl } = captureFetch(() =>
    errorResponse(429, { error: { message: "quota exceeded" } }),
  );
  const provider = new OrsPlacesProvider("test-key", impl);

  let error = null;
  try {
    await provider.searchPlaces({ query: "cafe", origin: ORIGIN, limit: 5 });
  } catch (e) {
    error = e;
  }

  report("429 {error:{message}} shape still yields a detail",
    error?.code === "PROVIDER_UNAVAILABLE" &&
      error.message.includes("quota exceeded"),
    String(error?.message).slice(0, 80));
}

{
  /* Non-JSON body: no crash, honest PROVIDER_UNAVAILABLE. */
  const impl = async () => ({
    ok: false,
    status: 502,
    json: async () => {
      throw new SyntaxError("not json");
    },
  });
  const provider = new OrsPlacesProvider("test-key", impl);

  let error = null;
  try {
    await provider.searchPlaces({ query: "supermarket", origin: ORIGIN, limit: 5 });
  } catch (e) {
    error = e;
  }

  report("non-JSON 5xx -> PROVIDER_UNAVAILABLE without throwing raw",
    error?.code === "PROVIDER_UNAVAILABLE",
    String(error?.code));
}

/* ----------------------------------------------------------------------- */
/* 3. Happy path unchanged by the fix                                      */
/* ----------------------------------------------------------------------- */

{
  const { impl } = captureFetch(() => okResponse(POIS_OK));
  const service = new PlaceSearchService(new OrsPlacesProvider("test-key", impl));
  const result = await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });

  report("normal search still returns mapped candidates",
    result.candidates.length === 1 &&
      result.candidates[0].name === "Rossmann Pharmacy" &&
      result.candidates[0].lat === 52.5185 &&
      result.candidates[0].lng === 13.4102);
}

console.log(`\nphase18-ors-places-contract: ${pass} passed, ${fail} failed  (hermetic)`);
process.exit(fail === 0 ? 0 : 1);
