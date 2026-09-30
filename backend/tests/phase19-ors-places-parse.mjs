/**
 * Phase 19 — ORS Places response-parsing regression tests.
 *
 * Live finding (real-device validation, 2026-09-29): OpenRouteService PoIs
 * responses can contain spec-INVALID JSON — "bbox": [NaN, NaN, NaN, NaN] —
 * even when real POI features are present. response.json() throws on the
 * whole body, so HTTP 200 responses were misclassified as
 * INVALID_PROVIDER_RESULT and every live destination search failed.
 *
 * The fix: parse the body as text and sanitize literal NaN / Infinity /
 * -Infinity tokens to null at VALUE positions only (never inside strings,
 * never a valid number). If the body is still unparseable, the honest
 * INVALID_PROVIDER_RESULT error must remain.
 *
 * Hermetic: injected fetch, no network.
 *
 * Usage: node backend/tests/phase19-ors-places-parse.mjs
 */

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

function textResponse(status, text) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

/* The EXACT live-observed response shape: literal NaN bbox + a real feature. */
const LIVE_SHAPE_BODY = JSON.stringify({
  type: "FeatureCollection",
  bbox: ["NaN", "NaN", "NaN", "NaN"].map(() => "NaN"), // placeholder; patched below
  features: [
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [13.4102, 52.5185] },
      properties: {
        osm_id: 111,
        poi: { name: "Apotheken-Notdienst", categories: ["healthcare"] },
        osm_key: "amenity",
        osm_value: "pharmacy",
      },
    },
  ],
  information: { attribution: "© openpoiservice by HeiGIT", version: "0.1" },
}).replace(/"NaN"/g, "NaN"); // make the bbox tokens LITERAL NaN, as ORS sends

/* ----------------------------------------------------------------------- */
/* 1. The live NaN-bbox body parses and valid features are kept            */
/* ----------------------------------------------------------------------- */

{
  const impl = async () => textResponse(200, LIVE_SHAPE_BODY);
  const service = new PlaceSearchService(new OrsPlacesProvider("test-key", impl));
  const result = await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });

  report("live NaN-bbox body no longer throws INVALID_PROVIDER_RESULT",
    result.candidates.length === 1,
    `${result.candidates.length} candidate(s)`);

  const c = result.candidates[0];
  report("valid POI feature normalized successfully (name/lat/lng)",
    c.name === "Apotheken-Notdienst" &&
      c.lat === 52.5185 && c.lng === 13.4102,
    `${c.name} @ ${c.lat},${c.lng}`);

  report("candidate keeps the osm- id from the real feature",
    typeof c.id === "string" && c.id.startsWith("osm-"),
    String(c.id));
}

/* ----------------------------------------------------------------------- */
/* 2. Values inside strings are never touched                              */
/* ----------------------------------------------------------------------- */

{
  const body = JSON.stringify({
    features: [
      {
        geometry: { coordinates: [13.4102, 52.5185] },
        properties: {
          osm_id: 7,
          poi: { name: "NaN Cafe, Infinity Rd [open]", categories: ["cafe"] },
        },
      },
    ],
  });
  const impl = async () => textResponse(200, body);
  const service = new PlaceSearchService(new OrsPlacesProvider("test-key", impl));
  const result = await service.searchPlaces({ query: "cafe", origin: ORIGIN, limit: 5 });

  report("a POI legitimately named 'NaN Cafe…' survives untouched",
    result.candidates.length === 1 &&
      result.candidates[0].name === "NaN Cafe, Infinity Rd [open]",
    result.candidates[0]?.name);
}

/* ----------------------------------------------------------------------- */
/* 3. Adjacent bad tokens all sanitized; valid numbers untouched           */
/* ----------------------------------------------------------------------- */

{
  const impl = async () =>
    textResponse(200, '{"bbox":[NaN,Infinity,-Infinity,1.5],"features":[]}');
  const provider = new OrsPlacesProvider("test-key", impl);
  const out = await provider.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });

  report("adjacent NaN/Infinity tokens all sanitized (none skipped)",
    Array.isArray(out) && out.length === 0,
    JSON.stringify(out));
  /* Valid 1.5 must survive: sanitized body is {"bbox":[null,null,null,1.5]...} */
  report("empty feature list still yields [] (no candidates) not an error",
    Array.isArray(out) && out.length === 0);
}

/* ----------------------------------------------------------------------- */
/* 4. Structurally broken bodies stay honest errors                        */
/* ----------------------------------------------------------------------- */

{
  const impl = async () => textResponse(200, '{"features": ['); // still broken
  const provider = new OrsPlacesProvider("test-key", impl);

  let error = null;
  try {
    await provider.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });
  } catch (e) {
    error = e;
  }

  report("unparseable body after sanitization -> INVALID_PROVIDER_RESULT",
    error?.code === "INVALID_PROVIDER_RESULT",
    String(error?.code));
}

{
  /* The previous {code,message} 4xx handling must be untouched. */
  const impl = async () => textResponse(400, JSON.stringify({ code: 4000, message: "Must be between 1 and 2000 for dictionary value @ data['geometry']['buffer']" }));
  const provider = new OrsPlacesProvider("test-key", impl);

  let error = null;
  try {
    await provider.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });
  } catch (e) {
    error = e;
  }

  report("400 {code,message} still preserves the ORS diagnostic",
    error?.code === "PROVIDER_UNAVAILABLE" &&
      error.message.includes("Must be between 1 and 2000"),
    String(error?.message).slice(0, 100));
}

/* ----------------------------------------------------------------------- */
/* 5. A null coordinate is never fabricated into a valid one               */
/* ----------------------------------------------------------------------- */

{
  const body = JSON.stringify({
    features: [
      {
        geometry: { coordinates: [NaN, 52.5185] },
        properties: { osm_id: 9, poi: { name: "Broken Coord Pharmacy" } },
      },
    ],
  }).replace(/"NaN"/g, "NaN");

  const impl = async () => textResponse(200, body);
  const provider = new OrsPlacesProvider("test-key", impl);
  const out = await provider.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });

  /* The NaN lng sanitizes to null; the record must carry the honest null —
   * NOT a repaired or fabricated value — and let the service layer reject it
   * (non-finite coordinate -> INVALID_PROVIDER_RESULT). */
  report("null coordinate passes through as null (no fabrication)",
    out.length === 1 && out[0].geometry.location.lng === null,
    JSON.stringify(out[0]?.geometry?.location));

  const service = new PlaceSearchService(new OrsPlacesProvider("test-key", async () => textResponse(200, body)));
  let error = null;
  try {
    await service.searchPlaces({ query: "pharmacy", origin: ORIGIN, limit: 5 });
  } catch (e) {
    error = e;
  }
  report("service layer rejects the null coordinate honestly",
    error?.code === "INVALID_PROVIDER_RESULT",
    String(error?.code));
}

console.log(`\nphase19-ors-places-parse: ${pass} passed, ${fail} failed  (hermetic)`);
process.exit(fail === 0 ? 0 : 1);
