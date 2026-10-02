/**
 * P4 - Place search tests. Fully hermetic: no network, no maps API, no LLM.
 * The mock provider emits origin-relative synthetic candidates; fixture
 * origins below are explicit TEST inputs (never production defaults).
 *
 * Usage: node backend/tests/phase9-place-search.mjs
 */
import {
  PlaceSearchService,
  PlaceSearchError,
  PLACE_ERROR_CODES,
  validateOrigin,
  validateLimit,
  DEFAULT_RESULT_LIMIT,
  MAX_RESULT_LIMIT,
  makePlace,
  normalizeRawPlace,
} from "../services/placeSearch.js";
import { MockPlacesProvider } from "../providers/mockPlaces.js";
import { parseDestinationIntent } from "../services/destinationIntent.js";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const backendDir = join(here, "..");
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
    report(name, false, "expected PlaceSearchError " + code + ", none thrown");
  } catch (err) {
    const ok =
      err instanceof PlaceSearchError &&
      err.code === code &&
      PLACE_ERROR_CODES.indexOf(code) !== -1;
    report(name, ok, ok ? err.code : "got " + (err && err.code ? err.code : String(err)));
  }
}

const ORIGIN_A = { lat: 10, lng: 20 };
const ORIGIN_B = { lat: -33.9, lng: 151.2 };

async function main() {
  const mock = new MockPlacesProvider();
  const service = new PlaceSearchService(mock);

  // 1. Valid query + valid origin -> normalized places
  {
    const result = await service.searchPlaces({ query: "pharmacy", origin: ORIGIN_A });
    const c0 = result.candidates[0];
    report(
      "1. valid search returns normalized candidates",
      Array.isArray(result.candidates) &&
        result.candidates.length === 3 &&
        typeof c0.id === "string" && c0.id.length > 0 &&
        typeof c0.name === "string" && c0.name.length > 0 &&
        typeof c0.lat === "number" && Number.isFinite(c0.lat) &&
        typeof c0.lng === "number" && Number.isFinite(c0.lng),
      "count=" + result.candidates.length,
    );
    report(
      "1a. result echoes request context and mock flag",
      result.query === "pharmacy" &&
        result.origin.lat === 10 && result.origin.lng === 20 &&
        result.limit === DEFAULT_RESULT_LIMIT &&
        result.mock === true,
    );
    report(
      "1b. canonical shape: exactly the six contract fields",
      Object.keys(c0).sort().join(",") === "address,category,id,lat,lng,name",
      Object.keys(c0).sort().join(","),
    );
  }

  // 2 + 3. Query validation
  await expectCode("2. empty query -> INVALID_QUERY",
    () => service.searchPlaces({ query: "   ", origin: ORIGIN_A }), "INVALID_QUERY");
  await expectCode("3. missing query -> INVALID_QUERY",
    () => service.searchPlaces({ origin: ORIGIN_A }), "INVALID_QUERY");

  // 4 + 5. Origin validation (missing / NaN / infinite / out of range)
  await expectCode("4a. missing origin -> INVALID_ORIGIN",
    () => service.searchPlaces({ query: "pharmacy" }), "INVALID_ORIGIN");
  await expectCode("4b. NaN latitude -> INVALID_ORIGIN",
    () => service.searchPlaces({ query: "pharmacy", origin: { lat: NaN, lng: 20 } }), "INVALID_ORIGIN");
  await expectCode("4c. infinite latitude -> INVALID_ORIGIN",
    () => service.searchPlaces({ query: "pharmacy", origin: { lat: Infinity, lng: 20 } }), "INVALID_ORIGIN");
  await expectCode("4d. latitude > 90 -> INVALID_ORIGIN",
    () => service.searchPlaces({ query: "pharmacy", origin: { lat: 90.5, lng: 20 } }), "INVALID_ORIGIN");
  await expectCode("5a. longitude < -180 -> INVALID_ORIGIN",
    () => service.searchPlaces({ query: "pharmacy", origin: { lat: 10, lng: -180.5 } }), "INVALID_ORIGIN");
  await expectCode("5b. longitude > 180 -> INVALID_ORIGIN",
    () => service.searchPlaces({ query: "pharmacy", origin: { lat: 10, lng: 181 } }), "INVALID_ORIGIN");
  report(
    "5c. boundary coordinates (-90/90, -180/180) are valid origins",
    validateOrigin({ lat: -90, lng: -180 }).lat === -90 &&
      validateOrigin({ lat: 90, lng: 180 }).lng === 180,
  );

  // 6. Malformed provider result
  await expectCode("6. malformed provider place -> INVALID_PROVIDER_RESULT",
    () => service.searchPlaces({ query: "MALFORMED:pharmacy", origin: ORIGIN_A }),
    "INVALID_PROVIDER_RESULT");

  // 7. Provider unavailable (missing provider AND throwing provider)
  const noProvider = new PlaceSearchService(null);
  await expectCode("7a. no provider configured -> PROVIDER_UNAVAILABLE",
    () => noProvider.searchPlaces({ query: "pharmacy", origin: ORIGIN_A }),
    "PROVIDER_UNAVAILABLE");
  await expectCode("7b. provider throws -> PROVIDER_UNAVAILABLE",
    () => service.searchPlaces({ query: "FAIL:pharmacy", origin: ORIGIN_A }),
    "PROVIDER_UNAVAILABLE");
  const badProvider = new PlaceSearchService({ searchPlaces: "not a function" });
  await expectCode("7c. provider without search function -> PROVIDER_UNAVAILABLE",
    () => badProvider.searchPlaces({ query: "pharmacy", origin: ORIGIN_A }),
    "PROVIDER_UNAVAILABLE");

  // 8. Zero results is distinct from failure
  await expectCode("8. zero provider results -> NO_RESULTS",
    () => service.searchPlaces({ query: "EMPTY:pharmacy", origin: ORIGIN_A }),
    "NO_RESULTS");

  // 9. Limit validation and enforcement
  {
    const limited = await service.searchPlaces({ query: "pharmacy", origin: ORIGIN_A, limit: 2 });
    report(
      "9a. limit=2 respected",
      limited.candidates.length === 2 && limited.limit === 2,
      "got " + limited.candidates.length,
    );
  }
  await expectCode("9b. limit=0 -> INVALID_LIMIT",
    () => service.searchPlaces({ query: "pharmacy", origin: ORIGIN_A, limit: 0 }), "INVALID_LIMIT");
  await expectCode("9c. fractional limit -> INVALID_LIMIT",
    () => service.searchPlaces({ query: "pharmacy", origin: ORIGIN_A, limit: 1.5 }), "INVALID_LIMIT");
  await expectCode("9d. negative limit -> INVALID_LIMIT",
    () => service.searchPlaces({ query: "pharmacy", origin: ORIGIN_A, limit: -3 }), "INVALID_LIMIT");
  {
    const clamped = await service.searchPlaces({ query: "pharmacy", origin: ORIGIN_A, limit: 999 });
    report(
      "9e. oversized limit clamped to MAX_RESULT_LIMIT",
      clamped.limit === MAX_RESULT_LIMIT,
      "limit=" + clamped.limit,
    );
  }
  {
    const defaulted = await service.searchPlaces({ query: "pharmacy", origin: ORIGIN_A });
    report(
      "9f. absent limit defaults to " + DEFAULT_RESULT_LIMIT,
      defaulted.limit === DEFAULT_RESULT_LIMIT,
    );
  }

  // 10. Provider-specific response is normalized (vendor fields dropped)
  {
    const raw = {
      place_id: "raw-1",
      display_name: "Example Pharmacy",
      geometry: { location: { lat: 10.001, lng: 20.002 } },
      formatted_address: "1 Example Street",
      category: "pharmacy",
      vendor_rating: 4.5,
      vendor_opening_hours: "9-5",
      vendor_pricing: "expensive",
    };
    const place = normalizeRawPlace(raw);
    report(
      "10. vendor-only fields dropped during normalization",
      place.id === "raw-1" && place.name === "Example Pharmacy" &&
        place.lat === 10.001 && place.lng === 20.002 &&
        place.address === "1 Example Street" && place.category === "pharmacy" &&
        place.vendor_rating === undefined && place.vendor_opening_hours === undefined,
    );
    report(
      "10a. optional category/address may be absent",
      (() => {
        const p = makePlace({ id: "x1", name: "Bare Place", lat: 1, lng: 2 });
        return p.category === undefined && p.address === undefined &&
          Object.keys(p).length === 6;
      })(),
    );
  }

  // 11. Duplicate records handled deterministically (first occurrence wins)
  {
    const result = await service.searchPlaces({ query: "DUP:pharmacy", origin: ORIGIN_A });
    const ids = result.candidates.map((c) => c.id);
    report(
      "11. duplicate ids de-duplicated, first wins",
      ids.length === 2 &&
        ids[0] === "dup-a" && ids[1] === "dup-b" &&
        result.candidates[0].name === "First Duplicate Pharmacy",
      ids.join(","),
    );
  }

  // 12. No hardcoded geographic location: candidates move with the origin
  {
    const a = await service.searchPlaces({ query: "pharmacy", origin: ORIGIN_A });
    const b = await service.searchPlaces({ query: "pharmacy", origin: ORIGIN_B });
    const a0 = a.candidates[0];
    const b0 = b.candidates[0];
    report(
      "12a. candidates are origin-relative (same offsets, different origins)",
      Math.abs(a0.lat - (ORIGIN_A.lat + 0.0005)) < 1e-9 &&
        Math.abs(a0.lng - (ORIGIN_A.lng + 0.0005)) < 1e-9 &&
        Math.abs(b0.lat - (ORIGIN_B.lat + 0.0005)) < 1e-9 &&
        Math.abs(b0.lng - (ORIGIN_B.lng + 0.0005)) < 1e-9,
    );
    report(
      "12b. different origins produce different absolute results",
      a0.lat !== b0.lat && a0.lng !== b0.lng,
    );
    // Source-level guarantee: no real-looking absolute coordinate literal
    // (2-3 integer digits + 3+ fraction digits) in production P4 files.
    const serviceSrc = readFileSync(resolveProdSrc("services/placeSearch.js"), "utf8");
    const mockSrc = readFileSync(resolveProdSrc("providers/mockPlaces.js"), "utf8");
    const coordLiteral = /[^0-9.]([0-9]{2,3}\.[0-9]{3,})/g;
    report(
      "12c. no hardcoded coordinate literals in production P4 sources",
      !coordLiteral.test(serviceSrc) && !coordLiteral.test(mockSrc),
    );
  }

  // 13. P3 -> P4 seam: intent query feeds place search unchanged (P1-P3 files untouched)
  {
    const intent = parseDestinationIntent("Take me to the nearest pharmacy");
    const result = await service.searchPlaces({ query: intent.query, origin: ORIGIN_A });
    report(
      "13. destination intent query drives place search",
      intent.type === "DESTINATION_REQUEST" &&
        intent.query === "pharmacy" &&
        result.candidates.length > 0 &&
        result.query === "pharmacy",
      intent.query,
    );
  }
}

main()
  .then(() => {
    console.log("\nphase9-place-search: " + pass + " passed, " + fail + " failed  (unit + mock-only - no network)");
    process.exit(fail === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error("FATAL: " + (err && err.stack ? err.stack : String(err)));
    process.exit(1);
  });
