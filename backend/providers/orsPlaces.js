/**
 * OpenRouteService (POIs) places provider — REAL provider adapter.
 *
 * Maps ORS POI + geocoding responses into the raw-record shape consumed by
 * services/placeSearch.js normalizeRawPlace():
 *   { place_id, display_name, geometry: { location: { lat, lng } },
 *     formatted_address, category }
 *
 * Guarantees:
 * - global fetch only (no new dependency), injectable fetchImpl for tests
 * - explicit failures: auth (401/403), rate limit (429), server (5xx),
 *   network and timeout all throw PlaceSearchError PROVIDER_UNAVAILABLE —
 *   the service layer classifies, this adapter never hides a failure
 * - never fabricates results: an empty ORS answer is an empty candidate
 *   list, which the service reports as NO_RESULTS
 * - no built-in coordinates of any kind
 */

import { PlaceSearchError } from "../services/placeSearch.js";
import { withTimeout } from "./geminiReasoner.js";

const ORS_POI_URL =
  "https://api.openrouteservice.org/pois";

const DEFAULT_TIMEOUT_MS = 8000;

/** How far from the user (metres) POIs are searched. OpenRouteService's
 * openpoiservice validates geometry.buffer to 1..2000 — a 3000 m buffer
 * is rejected server-side with HTTP 400 (code 4000). */
const SEARCH_RADIUS_M = 2000;

/**
 * Natural-language destinations -> ORS PoIs category IDs.
 * Numbers are the official openpoiservice categories.yml IDs
 * (https://github.com/GIScience/openpoiservice). Grouped so an utterance can
 * widen a search (e.g. "restaurant" also matches fast food), and unknown
 * queries still search a broad, mobility-relevant superset instead of
 * failing the whole flow.
 */
const DESTINATION_CATEGORY_IDS = {
  pharmacy: [208, 443],
  chemist: [208, 443],
  hospital: [206, 202, 204, 203],
  clinic: [202, 204, 203, 206],
  doctor: [204, 203, 202, 206],
  restaurant: [570, 566, 564],
  food: [570, 566, 564, 561],
  cafe: [564, 566, 570],
  coffee: [564, 566, 570],
  supermarket: [518, 451, 456, 493],
  grocery: [518, 451, 456],
  bakery: [426],
  atm: [191, 192],
  bank: [192, 191],
  bus: [588, 587, 589, 590],
  train: [589, 590, 588, 587],
};

/** Broad fallback when the query matches nothing in the table above. */
const BROAD_CATEGORY_IDS = [
  208, 443, 206, 202, 204, 203, 570, 566, 564, 518, 451, 456, 426, 191, 192,
  588, 587, 589, 590,
];

/**
 * OpenRouteService emits spec-INVALID JSON whenever a computed value is not
 * finite — observed live: "bbox": [NaN, NaN, NaN, NaN]. JSON.parse rejects
 * the whole body, so an HTTP 200 with real features was misclassified as
 * INVALID_PROVIDER_RESULT. Sanitize such tokens to null at VALUE positions
 * only (directly after `:`, `,` or `[`) so words inside strings — a POI
 * legitimately named "NaN Cafe" — are never touched, and no valid number is
 * altered. A null never becomes a coordinate: the adapter consumes
 * geometry.coordinates and downstream validation rejects non-finite values
 * instead of fabricating a replacement.
 */
function parseOrsJson(text) {
  const sanitized = String(text).replace(
    /([:,\[]\s*)(NaN|-?Infinity)(?=\s*[,\]}])/g,
    "$1null",
  );
  return JSON.parse(sanitized);
}

export class OrsPlacesProvider {
  /**
   * @param {string} apiKey ORS_API_KEY (server-side only; never logged)
   * @param {typeof fetch} [fetchImpl] test seam for hermetic adapter tests
   * @param {number} [timeoutMs]
   */
  constructor(apiKey, fetchImpl, timeoutMs, baseUrl) {
    if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
      throw new Error(
        "ORS_API_KEY is missing — cannot construct OrsPlacesProvider",
      );
    }

    this.apiKey = apiKey.trim();
    this.name = "ors-places";
    this.isMock = false;
    this.fetchImpl = fetchImpl || fetch;
this.baseUrl = baseUrl || ORS_POI_URL;
    this.timeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_TIMEOUT_MS;
  }

  async searchPlaces({ query, origin, limit }) {
    const wanted = String(query || "").trim().toLowerCase();

    /* Whitespace-separated first word carries the destination sense
     * ("pharmacy", "hospital", ...). Multi-word rest is ignored for category
     * matching — PoIs filtering is category-based, not free-text. */
    const head = wanted.split(/\s+/)[0] || "";
    const stripped = head.replace(/s$/, "");

    const categoryIds =
      DESTINATION_CATEGORY_IDS[stripped] ||
      DESTINATION_CATEGORY_IDS[head] ||
      BROAD_CATEGORY_IDS;

    const response = await this._request({
      request: "pois",
      geometry: {
        geojson: {
          type: "Point",
          coordinates: [origin.lng, origin.lat],
        },
        buffer: SEARCH_RADIUS_M,
      },
      filters: {
        category_ids: categoryIds,
      },
      limit: Math.max(1, Math.min(limit || 5, 20)),
      sortby: "distance",
    });

    const features = Array.isArray(response?.features)
      ? response.features
      : [];

    return features.map((feature) => this._toRecord(feature, wanted));
  }

  async _request(body) {
    let response;

    try {
      response = await withTimeout(
        () =>
          this.fetchImpl(this.baseUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              // Sent only to api.openrouteservice.org — never logged.
              Authorization: this.apiKey,
            },
            body: JSON.stringify(body),
          }),
        this.timeoutMs,
        "ors places",
      );
    } catch (error) {
      throw new PlaceSearchError(
        "PROVIDER_UNAVAILABLE",
        `ors places request failed: ${error && error.message ? error.message : error}`,
      );
    }

    if (!response.ok) {
      let detail = "";

      try {
        const errBody = await response.json();
        /* ORS error bodies: openpoiservice/directions return
         * { code, message }; some gateway errors use { error: { message } }.
         * Read both — never lose the server's actual diagnostic. */
        detail = String(
          errBody?.message || errBody?.error?.message || "",
        ).slice(0, 160);
      } catch {
        // Non-JSON error body — the status alone is the signal.
      }

      if (response.status === 401 || response.status === 403) {
        throw new PlaceSearchError(
          "PROVIDER_UNAVAILABLE",
          `ors places auth error (HTTP ${response.status}): ${detail || "API key rejected"}`,
        );
      }

      if (response.status === 429) {
        throw new PlaceSearchError(
          "PROVIDER_UNAVAILABLE",
          `ors places rate limited (HTTP 429): ${detail}`,
        );
      }

      if (response.status >= 500) {
        throw new PlaceSearchError(
          "PROVIDER_UNAVAILABLE",
          `ors places server error (HTTP ${response.status}): ${detail}`,
        );
      }

      throw new PlaceSearchError(
        "PROVIDER_UNAVAILABLE",
        `ors places request failed (HTTP ${response.status}): ${detail}`,
      );
    }

    let payload;

    try {
      /* text() first: response.json() cannot recover a body containing
       * literal NaN tokens (see parseOrsJson). */
      payload = parseOrsJson(await response.text());
    } catch (error) {
      throw new PlaceSearchError(
        "INVALID_PROVIDER_RESULT",
        `ors places returned non-JSON body: ${error && error.message ? error.message : error}`,
      );
    }

    return payload;
  }

  _toRecord(feature, wanted) {
    const props = feature.properties || {};
    const geom = feature.geometry || {};
    const coords = Array.isArray(geom.coordinates)
      ? geom.coordinates
      : [];

    /* The venue's own name (poi.name) wins; the POI group is only a
     * category-level fallback. */
    const name =
      (props.poi && props.poi.name) ||
      (props.poi_group && props.poi_group.name) ||
      wanted ||
      "Unnamed place";

    const category =
      (props.poi_group && props.poi_group.name) ||
      (props.poi && props.poi.categories && props.poi.categories[0]) ||
      undefined;

    const osmId = (props.osm_id ?? props.id ?? "").toString();

    return {
      place_id: osmId ? `osm-${osmId}` : `ors-${Math.random().toString(36).slice(2, 10)}`,
      display_name: name,
      geometry: {
        location: {
          lat: coords[1],
          lng: coords[0],
        },
      },
      formatted_address:
        (props.osm_key && props.osm_value
          ? `${props.osm_key}: ${props.osm_value}`
          : undefined) || name,
      category,
    };
  }
}
