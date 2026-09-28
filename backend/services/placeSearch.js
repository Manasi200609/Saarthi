/**
 * PLACE SEARCH DOMAIN (P4) - "Where could the user be trying to go?"
 *
 * Deterministic place-candidate discovery between destination intent (P3)
 * and route-aware destination selection (P5). Responsibilities:
 *   - validate the search request: query, origin, limit
 *   - delegate discovery to an injected places provider (no vendor coupling)
 *   - normalize provider raw records into the canonical place shape
 *   - enforce a bounded result limit and deterministic de-duplication
 *
 * Deliberately NOT done here:
 *   - natural-language parsing (P3 owns it; the query arrives pre-extracted)
 *   - distance computation, ranking, or winner selection (P5 owns that;
 *     straight-line distance is NOT walking distance and P4 must not guess)
 *   - any default or fallback origin: a search without a trustworthy current
 *     position is INVALID_ORIGIN, never a hardcoded city
 *   - converting a provider failure into "no results": distinct states,
 *     distinct error codes
 *
 * Provider contract (duck-typed, mirroring providers/*.js conventions):
 *   provider.searchPlaces({ query, origin: { lat, lng }, limit })
 *     -> Promise of an array of raw place records
 *
 * Raw record shape consumed by normalizeRawPlace (the mock provider emits
 * exactly this; a future vendor adapter maps its vendor payload into it):
 *   {
 *     place_id: string,
 *     display_name: string,
 *     geometry: { location: { lat: number, lng: number } },
 *     formatted_address: string | undefined,
 *     category: string | undefined,
 *     ...vendor-only extra fields are allowed and are dropped
 *   }
 *
 * Plain JavaScript, no dependencies, no network calls in this module:
 * providers own all I/O, so the domain stays fully hermetic and testable.
 */

export const PLACE_ERROR_CODES = [
  "INVALID_QUERY",
  "INVALID_ORIGIN",
  "INVALID_LIMIT",
  "PROVIDER_UNAVAILABLE",
  "INVALID_PROVIDER_RESULT",
  "NO_RESULTS",
];

/**
 * Thrown for every invalid place-search request, provider failure, or
 * malformed provider result. Deterministic: identical input produces an
 * identical code.
 */
export class PlaceSearchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PlaceSearchError";
    this.code = code;
  }
}

/** Default and maximum result counts. A search never returns an
 *  unbounded provider response: the service always slices. */
export const DEFAULT_RESULT_LIMIT = 5;
export const MAX_RESULT_LIMIT = 20;

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate the search origin. Returns a normalized { lat, lng } pair.
 * There is no default origin and no IP-based or hardcoded fallback.
 */
export function validateOrigin(atts) {
  if (!isPlainObject(atts)) {
    throw new PlaceSearchError("INVALID_ORIGIN", "origin must be an object");
  }
  if (!isFiniteNumber(atts.lat)) {
    throw new PlaceSearchError("INVALID_ORIGIN", "origin.lat must be a finite number");
  }
  if (!isFiniteNumber(atts.lng)) {
    throw new PlaceSearchError("INVALID_ORIGIN", "origin.lng must be a finite number");
  }
  if (atts.lat < -90 || atts.lat > 90) {
    throw new PlaceSearchError(
      "INVALID_ORIGIN",
      "origin.lat outside valid range [-90, 90]: " + atts.lat,
    );
  }
  if (atts.lng < -180 || atts.lng > 180) {
    throw new PlaceSearchError(
      "INVALID_ORIGIN",
      "origin.lng outside valid range [-180, 180]: " + atts.lng,
    );
  }
  return { lat: atts.lat, lng: atts.lng };
}

/**
 * Validate the destination query produced by destinationIntent (P3).
 * This is NOT a second natural-language parser: the query arrives already
 * extracted and is only trimmed and required to be non-empty here.
 */
export function validateQuery(query) {
  if (!isNonEmptyString(query)) {
    throw new PlaceSearchError("INVALID_QUERY", "query must be a non-empty string");
  }
  return query.trim();
}

/**
 * Validate the requested result count. Absent limit -> DEFAULT_RESULT_LIMIT;
 * non-integer or non-positive -> INVALID_LIMIT; above MAX_RESULT_LIMIT is
 * clamped (a caller asking for too many still gets a bounded, usable answer).
 */
export function validateLimit(limit) {
  if (limit === undefined || limit === null) {
    return DEFAULT_RESULT_LIMIT;
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new PlaceSearchError("INVALID_LIMIT", "limit must be a positive integer");
  }
  return Math.min(limit, MAX_RESULT_LIMIT);
}

/**
 * Build one canonical place. Strict validation, no coercion: malformed
 * provider data throws instead of being silently repaired.
 * Canonical shape (exactly these fields, nothing else):
 *   { id, name, category, lat, lng, address }
 */
export function makePlace(atts) {
  if (!isPlainObject(atts)) {
    throw new PlaceSearchError("INVALID_PROVIDER_RESULT", "place must be an object");
  }
  if (!isNonEmptyString(atts.id)) {
    throw new PlaceSearchError("INVALID_PROVIDER_RESULT", "place.id must be a non-empty string");
  }
  if (!isNonEmptyString(atts.name)) {
    throw new PlaceSearchError("INVALID_PROVIDER_RESULT", "place.name must be a non-empty string");
  }
  if (!isFiniteNumber(atts.lat)) {
    throw new PlaceSearchError("INVALID_PROVIDER_RESULT", "place.lat must be a finite number");
  }
  if (!isFiniteNumber(atts.lng)) {
    throw new PlaceSearchError("INVALID_PROVIDER_RESULT", "place.lng must be a finite number");
  }
  if (atts.lat < -90 || atts.lat > 90) {
    throw new PlaceSearchError(
      "INVALID_PROVIDER_RESULT",
      "place.lat outside valid range [-90, 90]: " + atts.lat,
    );
  }
  if (atts.lng < -180 || atts.lng > 180) {
    throw new PlaceSearchError(
      "INVALID_PROVIDER_RESULT",
      "place.lng outside valid range [-180, 180]: " + atts.lng,
    );
  }
  const place = {
    id: atts.id,
    name: atts.name,
    category: undefined,
    lat: atts.lat,
    lng: atts.lng,
    address: undefined,
  };
  if (atts.category !== undefined && atts.category !== null) {
    if (typeof atts.category !== "string") {
      throw new PlaceSearchError(
        "INVALID_PROVIDER_RESULT",
        "place.category must be a string when present",
      );
    }
    place.category = atts.category;
  }
  if (atts.address !== undefined && atts.address !== null) {
    if (typeof atts.address !== "string") {
      throw new PlaceSearchError(
        "INVALID_PROVIDER_RESULT",
        "place.address must be a string when present",
      );
    }
    place.address = atts.address;
  }
  return place;
}

/**
 * Map one provider raw record onto the canonical place shape. Vendor-only
 * fields are dropped here so they never leak downstream.
 */
export function normalizeRawPlace(raw) {
  if (!isPlainObject(raw)) {
    throw new PlaceSearchError("INVALID_PROVIDER_RESULT", "provider record must be an object");
  }
  const location = raw.geometry && raw.geometry.location;
  return makePlace({
    id: raw.place_id,
    name: raw.display_name,
    lat: location ? location.lat : undefined,
    lng: location ? location.lng : undefined,
    address: raw.formatted_address,
    category: raw.category,
  });
}

/**
 * Canonical result of one search. Candidates are returned in provider order
 * with no ranking: P4 discovers, P5 selects.
 */
export function makePlaceSearchResult(atts) {
  return Object.assign(
    {
      query: "",
      origin: { lat: 0, lng: 0 },
      candidates: [],
      limit: DEFAULT_RESULT_LIMIT,
      mock: false,
    },
    atts,
  );
}

/**
 * Place search application service. The provider is injected at construction
 * (the same dependency-injection pattern as SafetyPriorityEngine receiving a
 * reasoner); provider selection itself belongs to providers/index.js in a
 * later wiring step.
 */
export class PlaceSearchService {
  constructor(provider) {
    this.provider = provider;
  }

  /**
   * Search for place candidates near a validated origin.
   * Throws PlaceSearchError with a deterministic code on every failure:
   *   INVALID_QUERY, INVALID_ORIGIN, INVALID_LIMIT,
   *   PROVIDER_UNAVAILABLE, INVALID_PROVIDER_RESULT, NO_RESULTS.
   */
  async searchPlaces(request) {
    const req = request || {};
    const query = validateQuery(req.query);
    const origin = validateOrigin(req.origin);
    const limit = validateLimit(req.limit);

    if (!this.provider || typeof this.provider.searchPlaces !== "function") {
      throw new PlaceSearchError("PROVIDER_UNAVAILABLE", "no places provider is configured");
    }

    let rawRecords;
    try {
      rawRecords = await this.provider.searchPlaces({
        query: query,
        origin: origin,
        limit: limit,
      });
    } catch (err) {
      // A provider failure is a distinct state from zero results and is never
      // silently converted into an empty candidate list. The cause message is
      // preserved so logs show WHY the provider failed.
      const cause = err && err.message ? err.message : String(err);
      throw new PlaceSearchError("PROVIDER_UNAVAILABLE", "places provider failed: " + cause);
    }

    if (!Array.isArray(rawRecords)) {
      throw new PlaceSearchError(
        "INVALID_PROVIDER_RESULT",
        "provider returned a non-array response",
      );
    }

    const candidates = [];
    const seenIds = new Set();
    for (const record of rawRecords) {
      const place = normalizeRawPlace(record);
      if (seenIds.has(place.id)) {
        continue; // deterministic de-duplication: first occurrence wins
      }
      seenIds.add(place.id);
      candidates.push(place);
    }

    if (candidates.length === 0) {
      throw new PlaceSearchError("NO_RESULTS", "no places matched the query");
    }

    return makePlaceSearchResult({
      query: query,
      origin: origin,
      limit: limit,
      candidates: candidates.slice(0, limit),
      mock: Boolean(this.provider.isMock),
    });
  }
}
