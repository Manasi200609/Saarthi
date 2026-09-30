/**
 * OpenRouteService directions (foot-walking) routes provider — REAL adapter.
 *
 * Maps an ORS /v2/directions/foot-walking/geojson response into the raw
 * route shape consumed by services/routePlanning.js makeWalkingRoute():
 *   { distanceM, durationS, geometry, steps: [{ instruction, distanceM,
 *     durationS, maneuver?, location? }] }
 *
 * Guarantees:
 * - global fetch only (no new dependency), injectable fetchImpl for tests
 * - explicit failures: auth, rate limit, server errors, network and timeout
 *   throw RoutePlanningError PROVIDER_UNAVAILABLE — never silently swallowed
 * - provider "no route" (empty features) maps to null -> NO_ROUTE
 * - geometry is an encoded-polyline-compatible coordinate string; the
 *   route-progress engine decodes it. No coordinate is invented here.
 * - steps carry real ORS maneuver data; no synthetic maneuvers
 */

import { RoutePlanningError } from "../services/routePlanning.js";
import { withTimeout } from "./geminiReasoner.js";

/* api.openrouteservice.org is deprecated (shut off 2026-08-24); Directions
 * now lives on the unified HeiGIT host under /openrouteservice. The request
 * and response contract is unchanged — only the host moved. */
const ORS_DIRECTIONS_URL =
  "https://api.heigit.org/openrouteservice/v2/directions/foot-walking/geojson";

const DEFAULT_TIMEOUT_MS = 10000;

const MANEUVER_WORDS = {
  left: "Turn left",
  right: "Turn right",
  "slight left": "Bear left",
  "slight right": "Bear right",
  "sharp left": "Turn sharp left",
  "sharp right": "Turn sharp right",
  straight: "Continue straight",
  "slight left": "Bear left",
  "slight right": "Bear right",
};

const FINISH_MANEUVERS = new Set(["arrived", "finish"]);

export class OrsRouteProvider {
  /**
   * @param {string} apiKey ORS_API_KEY (server-side only; never logged)
   * @param {typeof fetch} [fetchImpl] test seam for hermetic adapter tests
   * @param {number} [timeoutMs]
   */
  constructor(apiKey, fetchImpl, timeoutMs, baseUrl) {
    if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
      throw new Error(
        "ORS_API_KEY is missing — cannot construct OrsRouteProvider",
      );
    }

    this.apiKey = apiKey.trim();
    this.name = "ors-routes";
    this.isMock = false;
    this.fetchImpl = fetchImpl || fetch;
this.baseUrl = baseUrl || ORS_DIRECTIONS_URL;
    this.timeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_TIMEOUT_MS;
  }

  async getWalkingRoute({ origin, destination }) {
    const body = {
      coordinates: [
        [origin.lng, origin.lat],
        [destination.lng, destination.lat],
      ],
      elevation: false,
      instructions: true,
      preference: "shortest",
    };

    const response = await this._request(body);

    const features = Array.isArray(response?.features)
      ? response.features
      : [];

    /* An empty feature list is the provider saying no walking route exists.
     * Returning null (not throwing) is the documented NO_ROUTE signal. */
    if (features.length === 0) {
      return null;
    }

    return this._toRoute(features[0]);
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
              // Sent only to api.heigit.org — never logged.
              Authorization: this.apiKey,
            },
            body: JSON.stringify(body),
          }),
        this.timeoutMs,
        "ors directions",
      );
    } catch (error) {
      throw new RoutePlanningError(
        "PROVIDER_UNAVAILABLE",
        `ors directions request failed: ${error && error.message ? error.message : error}`,
      );
    }

    if (!response.ok) {
      let detail = "";

      try {
        const errBody = await response.json();
        detail = String(errBody?.error?.message || "").slice(0, 160);
      } catch {
        // Non-JSON error body — the status alone is the signal.
      }

      if (response.status === 401 || response.status === 403) {
        throw new RoutePlanningError(
          "PROVIDER_UNAVAILABLE",
          `ors directions auth error (HTTP ${response.status}): ${detail || "API key rejected"}`,
        );
      }

      if (response.status === 429) {
        throw new RoutePlanningError(
          "PROVIDER_UNAVAILABLE",
          `ors directions rate limited (HTTP 429): ${detail}`,
        );
      }

      if (response.status >= 500) {
        throw new RoutePlanningError(
          "PROVIDER_UNAVAILABLE",
          `ors directions server error (HTTP ${response.status}): ${detail}`,
        );
      }

      throw new RoutePlanningError(
        "PROVIDER_UNAVAILABLE",
        `ors directions request failed (HTTP ${response.status}): ${detail}`,
      );
    }

    try {
      return await response.json();
    } catch (error) {
      throw new RoutePlanningError(
        "INVALID_PROVIDER_RESULT",
        `ors directions returned non-JSON body: ${error && error.message ? error.message : error}`,
      );
    }
  }

  _toRoute(feature) {
    const props = feature.properties || {};
    const summary = props.summary || {};
    const segments = Array.isArray(props.segments)
      ? props.segments
      : [];
    const coords = Array.isArray(feature?.geometry?.coordinates)
      ? feature.geometry.coordinates
      : [];

    /* A feature without usable coordinates or a summary cannot yield a
     * truthful route. It is returned UNMAPPED so the service layer's
     * makeWalkingRoute() classifies it as INVALID_PROVIDER_RESULT — the
     * single classification point for malformed provider bodies (the same
     * pattern as the mock provider's garbage sentinel). The adapter never
     * fabricates a hollow 0 m route for it. */
    if (coords.length < 2 || Number(summary.distance) <= 0) {
      return feature;
    }

    const distanceM = Math.round(Number(summary.distance) || 0);
    const durationS = Math.round(Number(summary.duration) || 0);

    const steps = [];
    for (const segment of segments) {
      const segSteps = Array.isArray(segment.steps) ? segment.steps : [];

      for (const step of segSteps) {
        const way = Array.isArray(step.way_points)
          ? step.way_points
          : [];

        const firstIdx = way.length > 0 ? way[0] : -1;
        const coordPair =
          firstIdx >= 0 && Array.isArray(coords[firstIdx])
            ? coords[firstIdx]
            : null;

        steps.push({
          instruction: this._instructionFor(step),
          distanceM: Math.round(Number(step.distance) || 0),
          durationS: Math.round(Number(step.duration) || 0),
          maneuver: this._maneuverFor(step),
          location: coordPair
            ? { lat: coordPair[1], lng: coordPair[0] }
            : undefined,
        });
      }
    }

    return {
      distanceM,
      durationS,
      geometry: this._encodeGeometry(coords),
      steps,
    };
  }

  _instructionFor(step) {
    const type = String(step?.type || "continue");
    const modifier = String(step?.modifier || "").toLowerCase();

    if (FINISH_MANEUVERS.has(type) || modifier === "arrive") {
      return "Arrive at the destination";
    }

    if (type === "depart") {
      return "Head towards the destination";
    }

    if (MANEUVER_WORDS[modifier]) {
      return MANEUVER_WORDS[modifier];
    }

    return "Continue along the route";
  }

  _maneuverFor(step) {
    const type = String(step?.type || "continue");
    const modifier = String(step?.modifier || "").toLowerCase();

    if (FINISH_MANEUVERS.has(type) || modifier === "arrive") {
      return "arrive";
    }

    if (type === "depart") {
      return "depart";
    }

    if (modifier === "left" || modifier === "right" || modifier === "straight") {
      return `turn-${modifier}`;
    }

    return "continue";
  }

  /**
   * Encode the coordinate list as a polyline string (precision 5), the same
   * format the route-progress engine decodes. Pairs with a non-finite member
   * are dropped — never replaced with fabricated values.
   */
  _encodeGeometry(coords) {
    let result = "";

    let prevLat = 0;
    let prevLng = 0;

    for (const pair of coords) {
      if (!Array.isArray(pair) || pair.length < 2) continue;

      const lat = Number(pair[1]);
      const lng = Number(pair[0]);

      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

      const iLat = Math.round(lat * 1e5);
      const iLng = Math.round(lng * 1e5);

      result += this._encodeValue(iLat - prevLat);
      result += this._encodeValue(iLng - prevLng);

      prevLat = iLat;
      prevLng = iLng;
    }

    return result;
  }

  _encodeValue(value) {
    let v = value < 0 ? ~(value << 1) : value << 1;
    let out = "";

    do {
      let digit = v & 0x1f;
      v >>>= 5;

      if (v > 0) {
        digit |= 0x20;
      }

      out += String.fromCharCode(digit + 63);
    } while (v > 0);

    return out;
  }
}
