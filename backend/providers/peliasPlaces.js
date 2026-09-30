/**
 * Pelias place-search provider (HeiGIT) — REAL provider adapter.
 *
 * After the 2026-04 deprecation of api.openrouteservice.org, ORS geocoding
 * moved to api.heigit.org/pelias/v1 and the legacy openpoiservice /pois
 * endpoint stopped returning usable results for this key. Sarthi's spoken
 * destination flow therefore searches venues with Pelias instead of the ORS
 * PoIs API, keeping services/placeSearch.js (P4) and route selection (P5)
 * completely unchanged: this adapter maps Pelias GeoJSON into the raw-record
 * shape placeSearch.normalizeRawPlace() already consumes:
 *   { place_id, display_name, geometry: { location: { lat, lng } },
 *     formatted_address, category }
 *
 * Endpoint (GET, documented Pelias API):
 *   ${base}/search?text=<query>&size=<n>
 *     &focus.point.lat=<lat>&focus.point.lon=<lng>        (proximity boost)
 *     &boundary.circle.lat=<lat>&boundary.circle.lon=<lng>&boundary.circle.radius=<km>
 *     &layers=venue,address                               (POIs + addresses)
 * Response: GeoJSON FeatureCollection —
 *   features[].geometry.coordinates = [lng, lat]
 *   features[].properties           = { name, label, gid, layer, source,
 *                                       distance, ... }
 *   features[].properties.geocoding = { name, label, layer, category?, ... }
 * Errors: {"error": "..."} or {"geocoding": {"errors": ["..."]}} with 4xx/5xx.
 *
 * Guarantees (same discipline as providers/orsPlaces.js):
 * - global fetch only (no new dependency), injectable fetchImpl for tests
 * - the user's real GPS fix is the geographic focus; nothing is hardcoded
 * - never fabricates coordinates: a feature without finite [lng, lat] is
 *   skipped, and an empty/unusable answer becomes an empty list (NO_RESULTS
 *   at the service layer), never a made-up point
 * - generic category words ("pharmacy", "hospital", ...) get a bounded
 *   local-language fallback chain (verified live: see FALLBACK_TERMS): the
 *   primary term is always tried first and every fallback is a REAL Pelias
 *   text search for venues actually NAMED that way — never a synthetic or
 *   interpolated result. A fallback only runs when the primary answer has
 *   zero usable records; any provider error still throws immediately.
 * - explicit failures: auth (401/403), rate limit (429), server (5xx),
 *   network and timeout all throw PlaceSearchError PROVIDER_UNAVAILABLE —
 *   this adapter never hides a failure
 * - provider diagnostics ({ "error" } / geocoding.errors) are preserved in
 *   the thrown message instead of collapsing to an empty detail
 * - API key travels as api_key query parameter (Pelias convention), is sent
 *   only to the configured HeiGIT host and is never logged
 */

import { PlaceSearchError } from "../services/placeSearch.js";
import { withTimeout } from "./geminiReasoner.js";

const PELIAS_SEARCH_URL = "https://api.heigit.org/pelias/v1/search";

const DEFAULT_TIMEOUT_MS = 8000;

/** How far from the user (metres) venues are searched. Matches the previous
 * ORS PoIs radius (2 km) so downstream navigation behavior is unchanged. */
export const SEARCH_RADIUS_M = 2000;

/** Max results requested from Pelias (Pelias caps size at 40). */
export const MAX_PELIAS_RESULTS = 20;

/**
 * Natural-language destinations -> Pelias query terms + layer hints.
 * The first word of the spoken query carries the destination sense
 * ("pharmacy", "hospital", ...). Multi-word destinations like "Pune station"
 * are searched verbatim — Pelias is a text search, not a category table.
 */
const DESTINATION_TERMS = {
  pharmacy: { text: "pharmacy", layers: "venue" },
  chemist: { text: "pharmacy", layers: "venue" },
  drugstore: { text: "pharmacy", layers: "venue" },
  hospital: { text: "hospital", layers: "venue" },
  clinic: { text: "clinic", layers: "venue" },
  doctor: { text: "doctor", layers: "venue" },
  restaurant: { text: "restaurant", layers: "venue" },
  food: { text: "restaurant", layers: "venue" },
  cafe: { text: "cafe", layers: "venue" },
  coffee: { text: "cafe", layers: "venue" },
  supermarket: { text: "supermarket", layers: "venue" },
  grocery: { text: "supermarket", layers: "venue" },
  bakery: { text: "bakery", layers: "venue" },
  atm: { text: "atm", layers: "venue" },
  bank: { text: "bank", layers: "venue" },
  bus: { text: "bus stop", layers: "venue" },
  train: { text: "train station", layers: "venue" },
  station: { text: "station", layers: "venue" },
  hotel: { text: "hotel", layers: "venue" },
  park: { text: "park", layers: "venue" },
  toilet: { text: "toilet", layers: "venue" },
  restroom: { text: "toilet", layers: "venue" },
};

/** Broad mobility-relevant venue search when the query matches nothing. */
const BROAD_TERM = { text: null, layers: "venue" };

/**
 * Local-language venue-name fallbacks for generic category words, keyed by
 * the CANONICAL search text (so aliases like chemist/drugstore -> "pharmacy"
 * inherit them automatically).
 *
 * WHY (live-verified 2026-09-29, HeiGIT Pelias, Berlin Mitte): Pelias text
 * search matches venue NAMES, and generic English category words are not
 * venue names outside anglophone regions. With the exact production params
 * (layers=venue, 2 km boundary circle):
 *   text=pharmacy  -> 0 features,  text=hospital -> 0 features,
 *   text=clinic    -> 0 features
 * while text=restaurant/cafe/supermarket/bakery/atm/bank/hotel/park return
 * candidates. The same probe showed the venues DO exist under their local
 * names: text=apotheke -> 8 pharmacies <=2 km, text=krankenhaus -> a real
 * hospital 999 m away, text=klinik -> a clinic 1.2 km away. Every fallback
 * listed here was live-probed to be a valid HTTP 200 query (the German ones
 * resolve in Berlin; the Romance-language ones extend coverage to regions
 * where they are the local name). The chain tries the primary term FIRST so
 * anglophone/Indian regions ("Apollo Pharmacy", "City Hospital") resolve in
 * a single request exactly as before.
 */
const FALLBACK_TERMS = {
  pharmacy: ["apotheke", "farmacia", "pharmacie", "apteka"],
  hospital: ["krankenhaus", "ospedale", "hôpital"],
  clinic: ["klinik"],
};

/**
 * Pelias can emit non-finite numbers in JSON (same as ORS directions bodies
 * did). Sanitize literal NaN / Infinity / -Infinity tokens to null at VALUE
 * positions only, then parse; a null is never turned into a coordinate.
 */
function parsePeliasJson(text) {
  const sanitized = String(text).replace(
    /([:,\[]\s*)(NaN|-?Infinity)(?=\s*[,\]}])/g,
    "$1null",
  );
  return JSON.parse(sanitized);
}

/**
 * Read the human-readable diagnostic out of Pelias error bodies without
 * losing it:
 *   { "error": "..." }                      (401/403 gateway)
 *   { "geocoding": { "errors": ["..."] } }  (Pelias 400s)
 *   anything else -> the raw text, truncated
 */
function extractErrorDetail(text) {
  const raw = String(text || "");
  if (raw.length === 0) return "";
  try {
    const body = parsePeliasJson(raw);
    if (typeof body?.error === "string" && body.error.length > 0) {
      return body.error.slice(0, 160);
    }
    const geocodingErrors = body?.geocoding?.errors;
    if (Array.isArray(geocodingErrors) && geocodingErrors.length > 0) {
      return String(geocodingErrors[0]).slice(0, 160);
    }
    if (typeof body?.message === "string" && body.message.length > 0) {
      return body.message.slice(0, 160);
    }
  } catch {
    /* Non-JSON error body — the raw text is the signal. */
  }
  return raw.slice(0, 160);
}

export class PeliasPlacesProvider {
  /**
   * @param {string} apiKey ORS_API_KEY (server-side only; never logged)
   * @param {typeof fetch} [fetchImpl] test seam for hermetic adapter tests
   * @param {number} [timeoutMs]
   * @param {string} [baseUrl] base WITHOUT /search, e.g. the ORS_PELIAS_BASE_URL
   *                           override; defaults to the real HeiGIT endpoint
   */
  constructor(apiKey, fetchImpl, timeoutMs, baseUrl) {
    if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
      throw new Error(
        "ORS_API_KEY is missing — cannot construct PeliasPlacesProvider",
      );
    }

    this.apiKey = apiKey.trim();
    this.name = "pelias-places";
    this.isMock = false;
    this.fetchImpl = fetchImpl || fetch;
    this.baseUrl = (
      baseUrl ||
      PELIAS_SEARCH_URL.replace(/\/search$/, "")
    ).replace(/\/+$/, "");
    this.searchUrl = `${this.baseUrl}/search`;
    this.timeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_TIMEOUT_MS;
  }

  async searchPlaces({ query, origin, limit }) {
    const wanted = String(query || "").trim().toLowerCase();

    /* Whitespace-separated first word carries the destination sense;
     * multi-word queries ("Pune station") are searched verbatim. Own-property
     * lookups only: a verbatim query like "constructor" or "toString" must
     * not resolve to an inherited Object.prototype member (which would send
     * a text-less search). */
    const head = wanted.split(/\s+/)[0] || "";
    const stripped = head.replace(/s$/, "");
    const term =
      (stripped && Object.hasOwn(DESTINATION_TERMS, stripped)
        ? DESTINATION_TERMS[stripped]
        : null) ||
      (head && Object.hasOwn(DESTINATION_TERMS, head)
        ? DESTINATION_TERMS[head]
        : null) ||
      { text: wanted || null, layers: BROAD_TERM.layers };

    const params = new URLSearchParams();
    if (term.text) params.set("text", term.text);
    params.set("layers", term.layers);
    params.set("size", String(Math.max(1, Math.min(limit || 5, MAX_PELIAS_RESULTS))));
    /* Pelias/HeiGIT convention: the key travels as the api_key query
     * parameter (verified live: without it the gateway answers 401
     * "Authorization field missing"). Sent only to the configured host,
     * never logged. */
    params.set("api_key", this.apiKey);

    /* The user's actual position focuses and bounds the search. Sent only
     * when a valid fix exists — there is no default location. */
    const lat = Number(origin?.lat);
    const lng = Number(origin?.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      params.set("focus.point.lat", String(lat));
      params.set("focus.point.lon", String(lng));
      params.set("boundary.circle.lat", String(lat));
      params.set("boundary.circle.lon", String(lng));
      /* Pelias boundary.circle.radius is in KILOMETRES. */
      params.set(
        "boundary.circle.radius",
        String(SEARCH_RADIUS_M / 1000),
      );
    }

    /* Primary query first (unchanged param shape), then — ONLY when the
     * primary answer contains zero usable records — the verified local-name
     * fallbacks for generic category words. A provider error (auth, 4xx/5xx,
     * network, timeout) propagates immediately from _request() and is never
     * retried or converted into an empty result. A fallback text is a real
     * Pelias venue search, never a synthetic or interpolated point. A null
     * text (broad search, no destination word) still runs ONCE, unchanged,
     * and has no fallbacks (FALLBACK_TERMS lookup on null yields []). */
    const searchTexts = [
      term.text,
      /* Own-property lookup only: a verbatim query like "constructor" must
       * not resolve to an inherited Object.prototype member. */
      ...(term.text && Object.hasOwn(FALLBACK_TERMS, term.text)
        ? FALLBACK_TERMS[term.text]
        : []),
    ];

    let records = [];
    for (const text of searchTexts) {
      const attemptParams = new URLSearchParams(params);
      if (text) attemptParams.set("text", text);
      else attemptParams.delete("text");

      const response = await this._request(
        `${this.searchUrl}?${attemptParams.toString()}`,
      );

      const features = Array.isArray(response?.features)
        ? response.features
        : [];

      /* Pelias already returns distance (km) from focus.point when a focus
       * was supplied; pass it through when present so callers get honest
       * ordering hints without recomputing straight-line distance (P5
       * forbids that). Features without finite coordinates are dropped —
       * a page consisting only of unusable features is NOT a usable answer,
       * so the chain continues to the next text. */
      for (const feature of features) {
        const record = this._toRecord(feature, wanted);
        if (record) records.push(record);
      }

      if (records.length > 0) break;
    }

    return records;
  }

  async _request(url) {
    let response;

    try {
      response = await withTimeout(
        () =>
          this.fetchImpl(url, {
            method: "GET",
            headers: {
              // The key travels as the api_key query parameter (see above);
              // no secret headers, nothing logged.
              Accept: "application/json",
            },
          }),
        this.timeoutMs,
        "pelias places",
      );
    } catch (error) {
      throw new PlaceSearchError(
        "PROVIDER_UNAVAILABLE",
        `pelias places request failed: ${error && error.message ? error.message : error}`,
      );
    }

    if (!response.ok) {
      let detail = "";
      try {
        detail = extractErrorDetail(await response.text());
      } catch {
        // Unreadable body — the status alone is the signal.
      }

      if (response.status === 401 || response.status === 403) {
        throw new PlaceSearchError(
          "PROVIDER_UNAVAILABLE",
          `pelias places auth error (HTTP ${response.status}): ${detail || "API key rejected"}`,
        );
      }

      if (response.status === 429) {
        throw new PlaceSearchError(
          "PROVIDER_UNAVAILABLE",
          `pelias places rate limited (HTTP 429): ${detail}`,
        );
      }

      if (response.status >= 500) {
        throw new PlaceSearchError(
          "PROVIDER_UNAVAILABLE",
          `pelias places server error (HTTP ${response.status}): ${detail}`,
        );
      }

      throw new PlaceSearchError(
        "PROVIDER_UNAVAILABLE",
        `pelias places request failed (HTTP ${response.status}): ${detail}`,
      );
    }

    let payload;

    try {
      payload = parsePeliasJson(await response.text());
    } catch (error) {
      throw new PlaceSearchError(
        "INVALID_PROVIDER_RESULT",
        `pelias places returned non-JSON body: ${error && error.message ? error.message : error}`,
      );
    }

    return payload;
  }

  /**
   * Map one Pelias feature to the raw record placeSearch.js consumes.
   * Features without a finite NUMBER coordinate pair are DROPPED (never
   * repaired, never coerced: Number(null) is 0, so a null coordinate must
   * not be accepted — it would fabricate a point at lat/lng 0). Returns
   * null for unusable features.
   */
  _toRecord(feature, wanted) {
    if (!feature || typeof feature !== "object") return null;

    const geom = feature.geometry || {};
    const coords = Array.isArray(geom.coordinates)
      ? geom.coordinates
      : [];
    const lng = coords[0];
    const lat = coords[1];

    if (
      typeof lng !== "number" ||
      !Number.isFinite(lng) ||
      typeof lat !== "number" ||
      !Number.isFinite(lat)
    ) {
      return null;
    }

    const props = feature.properties || {};
    const geo = props.geocoding || {};

    /* The venue's own name wins; label is the human-readable fallback. */
    const name =
      (geo.name && String(geo.name)) ||
      (props.name && String(props.name)) ||
      (props.label && String(props.label)) ||
      wanted ||
      "Unnamed place";

    const category =
      (Array.isArray(geo.categories) && geo.categories[0]) ||
      (geo.layer && String(geo.layer)) ||
      (props.layer && String(props.layer)) ||
      undefined;

    const gid =
      typeof props.gid === "string" && props.gid.length > 0
        ? props.gid
        : null;

    /* gid shape: "<source>:<layer>:<id>" (e.g. openstreetmap:venue:way/111).
     * OSM features keep the project's existing osm- id convention; other
     * sources keep an honest source-prefixed id instead of pretending to be
     * OSM. A feature with neither keeps a random-but-unique id. */
    let osmId = null;
    if (gid) {
      const parts = gid.split(":");
      const localId = parts[parts.length - 1];
      const source = parts[0] || geo.source || props.source || "";
      osmId =
        source === "openstreetmap"
          ? `osm-${localId}`
          : source
            ? `pelias-${source}-${localId}`
            : null;
    } else if (props.osm_id) {
      osmId = `osm-${props.osm_id}`;
    }

    const address =
      (props.label && String(props.label)) ||
      undefined;

    return {
      place_id: osmId || `pelias-${Math.random().toString(36).slice(2, 10)}`,
      display_name: name,
      geometry: {
        location: {
          lat,
          lng,
        },
      },
      formatted_address: address,
      category,
    };
  }
}
