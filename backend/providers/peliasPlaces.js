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
 * - VERBATIM-FIRST, RADIUS-ESCALATED search: the extracted destination
 *   query ("flower shop", "bookstore", "Starbucks", "Pune railway
 *   station", ...) IS the primary Pelias text — there is no primary
 *   category table. Discovery generality comes from geometry, not
 *   vocabulary: only when an attempt has ZERO usable records does the
 *   search continue (a) down a SHORT bounded text chain (natural-language
 *   venue-name aliases like "chemist" -> "pharmacy", live-verified local
 *   venue names like "pharmacy" -> "apotheke" — every fallback a REAL
 *   Pelias text search for venues actually NAMED that way, never a
 *   synthetic or interpolated result), then (b) to ONE wide-radius pass
 *   (WIDE_RADIUS_KM) over the same words, because the 2 km circle — not
 *   missing synonyms — is the dominant zero-result cause near a boundary.
 *   Any provider error still throws immediately.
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

/** How far from the user (metres) venues are searched FIRST. Matches the
 * previous ORS PoIs radius (2 km) so primary behavior is unchanged. */
export const SEARCH_RADIUS_M = 2000;

/**
 * Wide-net radius (km) for the LAST-RESORT second stage, used only when the
 * entire 2 km chain produced zero usable records.
 *
 * WHY (live-verified 2026-10, HeiGIT Pelias, Berlin Mitte): the 2 km
 * boundary.circle is the dominant zero-result cause for venue names that
 * exist just beyond it — text=temple returns 0 features at 2 km but a real
 * Zen temple at 2.27 km as soon as the circle widens, and several other
 * category words only resolve beyond 5 km. Text rewrites are NOT the
 * general fix (a synonym dictionary is unbounded); widening the SAME words
 * is. 10 km stays a walkable-mobility scale for a blind traveler and keeps
 * focus.point biasing ordering toward the user. Every widened candidate
 * still faces real walking-route selection (P5), so the wide net can
 * surface a farther-but-valid venue; it can never fabricate one.
 */
export const WIDE_RADIUS_KM = 10;

/** Max results requested from Pelias (Pelias caps size at 40). */
export const MAX_PELIAS_RESULTS = 20;

/**
 * Fallback texts used ONLY when the primary (verbatim) query produced zero
 * usable records. This is NOT the destination taxonomy — the intent parser
 * is category-free and the primary search is always the user's own words —
 * it is provider-search vocabulary refinement:
 *
 *   - natural-language venue-name aliases the user may say but venues are
 *     rarely NAMED ("coffee" -> "cafe", "groceries" -> "supermarket",
 *     "bus" -> "bus stop");
 *   - live-verified local venue-name chains (2026-09-29, HeiGIT Pelias,
 *     Berlin Mitte): Pelias text search matches venue NAMES, and generic
 *     English category words are not venue names outside anglophone
 *     regions. With the exact production params (layers=venue, 2 km
 *     boundary circle): text=pharmacy -> 0 features, text=hospital -> 0
 *     features, text=clinic -> 0 features, while text=restaurant/cafe/
 *     supermarket/bakery/atm/bank/hotel/park return candidates. The venues
 *     DO exist under their local names: text=apotheke -> 8 pharmacies
 *     <=2 km, text=krankenhaus -> a real hospital 999 m away, text=klinik
 *     -> a clinic 1.2 km away. Every local name listed here was live-probed
 *     to be a valid HTTP 200 query.
 *
 * Canonical keys inherit their target's chain transitively (one level:
 * "chemist" -> "pharmacy" -> apotheke/farmacia/...), so the whole table
 * stays bounded. Keep it small: a miss here just means the verbatim query
 * alone was searched — never a wrong answer.
 */
const FALLBACK_TEXTS = {
  pharmacy: ["apotheke", "farmacia", "pharmacie", "apteka"],
  hospital: ["krankenhaus", "ospedale", "hôpital"],
  clinic: ["klinik"],
  bookstore: ["bookshop", "buchhandlung", "librería", "librairie"],
  chemist: ["pharmacy"],
  drugstore: ["pharmacy"],
  coffee: ["cafe"],
  food: ["restaurant"],
  grocery: ["supermarket"],
  groceries: ["supermarket"],
  restroom: ["toilet"],
  toilets: ["toilet"],
  bus: ["bus stop"],
  train: ["train station"],
};

/**
 * Generic English singular form (morphology, not vocabulary): "hospitals"
 * -> "hospital", "groceries" -> "grocery", "buses" -> "bus", "cafes" ->
 * "cafe". Used only to widen a zero-result primary search; the verbatim
 * query is always tried first, so a wrong guess costs one request, never a
 * wrong answer.
 */
function singularize(word) {
  if (/(?<![^\s])\w{4,}ies$/i.test(word)) return word.slice(0, -3) + "y";
  if (/(?:ses|xes|zes|ches|shes)$/i.test(word)) return word.slice(0, -2);
  if (/\w{3,}s$/i.test(word) && !/ss$/i.test(word)) return word.slice(0, -1);
  return word;
}

/**
 * Build the ordered list of Pelias texts for one query:
 *
 *   1. the query VERBATIM (always first — this is the general free-text
 *      search; nothing is rewritten)
 *   2. its singular form (generic English pluralization, not a category:
 *      "hospitals" -> "hospital")
 *   3. the bounded FALLBACK_TEXTS chain for the head word, following one
 *      canonical step transitively ("chemist" -> "pharmacy" -> local names)
 *
 * An empty query keeps the historical single broad venue search (text
 * omitted once, no fallbacks). Object.hasOwn guards keep prototype
 * properties ("constructor", "toString") out of every lookup.
 */
function buildSearchTexts(query) {
  const wanted = String(query || "").trim().toLowerCase();

  if (!wanted) return [null];

  const texts = [wanted];
  const push = (text) => {
    if (text && !texts.includes(text)) texts.push(text);
  };

  const head = wanted.split(/\s+/)[0] || "";
  const singular = singularize(head);
  if (singular !== head) push(singular);

  const chainKey = Object.hasOwn(FALLBACK_TEXTS, singular)
    ? singular
    : Object.hasOwn(FALLBACK_TEXTS, head)
      ? head
      : null;
  /* chainKey is a single key (singular form preferred over the head), so
   * this loop walks that key's whole chain. */
  if (chainKey) {
    for (const text of FALLBACK_TEXTS[chainKey]) {
      push(text);
      /* One transitive step: a canonical venue-name alias inherits the
       * live-proven local-name chain of its target (chemist -> pharmacy
       * -> apotheke/...). Object.hasOwn-guarded like every lookup. */
      if (Object.hasOwn(FALLBACK_TEXTS, text)) {
        for (const nested of FALLBACK_TEXTS[text]) push(nested);
      }
    }
  }

  return texts;
}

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

    /* VERBATIM-FIRST: the user's extracted destination words are the primary
     * search text. Fallback texts (venue-name aliases + live-proven local
     * names) are appended by buildSearchTexts and only ever reached when the
     * primary answer contains zero usable records. */
    const searchTexts = buildSearchTexts(wanted);

    const params = new URLSearchParams();
    params.set("layers", "venue");
    params.set("size", String(Math.max(1, Math.min(limit || 5, MAX_PELIAS_RESULTS))));
    /* Pelias/HeiGIT convention: the key travels as the api_key query
     * parameter (verified live: without it the gateway answers 401
     * "Authorization field missing"). Sent only to the configured host,
     * never logged. */
    params.set("api_key", this.apiKey);

    /* The user's actual position focuses and bounds the search. Sent only
     * when a valid fix exists — there is no default location. The boundary
     * RADIUS is set per attempt (two-stage escalation below). */
    const lat = Number(origin?.lat);
    const lng = Number(origin?.lng);
    const hasFocus = Number.isFinite(lat) && Number.isFinite(lng);
    if (hasFocus) {
      params.set("focus.point.lat", String(lat));
      params.set("focus.point.lon", String(lng));
      params.set("boundary.circle.lat", String(lat));
      params.set("boundary.circle.lon", String(lng));
    }

    /* TWO-STAGE ESCALATION over the SAME extracted words (no new text
     * vocabulary in the wide stage):
     *
     *   Stage A — production radius (SEARCH_RADIUS_M = 2 km): verbatim ->
     *   singular -> bounded fallback chain, exactly as before. Anything
     *   found here wins and the wide stage never runs.
     *
     *   Stage B — WIDE_RADIUS_KM (10 km), ONLY when stage A found zero
     *   usable records: the same texts, capped to the verbatim query, its
     *   singular form and the first two chain entries (a wide net is a last
     *   resort, not a trawl). focus.point still biases ordering toward the
     *   user and every candidate still faces REAL walking-route selection
     *   in P5, so the wider circle can surface a farther-but-valid venue
     *   without ever fabricating one or enabling a false "nearest" claim.
     *
     * Within a stage, each next text runs only while attempts stay empty. A
     * provider error (auth, 4xx/5xx, network, timeout) propagates
     * immediately from _request() in BOTH stages and is never retried or
     * converted into an empty result. Every text is a real Pelias venue
     * search; features without finite coordinates are dropped — a page of
     * only unusable features is NOT a usable answer. A null text (broad
     * search, empty query) and a search without a valid fix stay single-
     * stage, unchanged. */
    const stageRadii = hasFocus && wanted
      ? [SEARCH_RADIUS_M / 1000, WIDE_RADIUS_KM]
      : [SEARCH_RADIUS_M / 1000];
    const WIDE_STAGE_TEXT_CAP = 4;

    let records = [];
    for (let stage = 0; stage < stageRadii.length && records.length === 0; stage++) {
      const radiusKm = stageRadii[stage];
      const texts =
        stage === 0 ? searchTexts : searchTexts.slice(0, WIDE_STAGE_TEXT_CAP);

      for (const text of texts) {
        const attemptParams = new URLSearchParams(params);
        if (text) attemptParams.set("text", text);
        else attemptParams.delete("text");
        if (hasFocus) {
          /* Pelias boundary.circle.radius is in KILOMETRES. */
          attemptParams.set("boundary.circle.radius", String(radiusKm));
        }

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
         * a page consisting only of unusable features is NOT a usable
         * answer, so the chain continues to the next text. */
        for (const feature of features) {
          const record = this._toRecord(feature, wanted);
          if (record) records.push(record);
        }

        if (records.length > 0) break;
      }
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
