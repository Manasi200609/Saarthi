/**
 * ROUTE PLANNING DOMAIN (P5) - "Which candidate is actually nearest by WALKING?"
 *
 * Deterministic bridge between place discovery (P4) and the navigation domain
 * (P1). Responsibilities:
 *   - validate origin/destination pairs
 *   - delegate walking-route computation to an injected route provider
 *   - validate provider routes STRICTLY, reusing the P1 route contract
 *     (makeRoute / makeRouteStep) so Sarthi has ONE route representation
 *   - select a destination by lowest walking distance, with walking duration
 *     as the deterministic tie-breaker
 *
 * Deliberately NOT done here:
 *   - straight-line/haversine selection: a geographically close place can be
 *     far by walking (roads, barriers, crossings, one-ways). Only route
 *     distance decides; coordinates are never compared.
 *   - LLM judgment, name similarity, provider order, arbitrary scoring
 *   - language rendering: routes are structured data; wording belongs to the
 *     later navigation-voice layer
 *   - a second freshness model: P1 routeFreshness()/lastRouteAt is the only
 *     freshness contract; this module just preserves the provider data P1
 *     needs (route + destination + selectedPlace)
 *   - second-guessing P4: zero candidates means NO_RESULTS is thrown BEFORE
 *     any routing attempt
 *
 * Provider contract (duck-typed, mirroring mockPlaces.js conventions):
 *   provider.getWalkingRoute({ origin, destination })
 *     -> Promise of a raw route record:
 *        { distanceM, durationS, geometry?, steps? }
 *        steps: [{ instruction, distanceM, durationS, maneuver?, location? }]
 *        (the exact shapes P1 makeRoute/makeRouteStep already validate)
 *   - throwing => PROVIDER_UNAVAILABLE (a failure is NOT "no route")
 *   - returning null/undefined => NO_ROUTE (that destination is unreachable)
 *
 * Plain JavaScript, no dependencies, no network calls in this module.
 */

import {
  makeRoute,
} from "./navigationState.js";

export const ROUTE_ERROR_CODES = [
  "INVALID_ORIGIN",
  "INVALID_DESTINATION",
  "PROVIDER_UNAVAILABLE",
  "INVALID_PROVIDER_RESULT",
  "NO_RESULTS",
  "NO_ROUTE",
];

/**
 * Thrown for every invalid route request, provider failure, or malformed
 * provider route. Deterministic: identical input -> identical code.
 */
export class RoutePlanningError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RoutePlanningError";
    this.code = code;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Validate a point pair { lat, lng } with the same strictness as P1
 * makeOrigin: finite numbers within globe ranges. No default location, no
 * IP fallback, no hardcoded city - an invalid point is an error.
 */
export function validatePoint(atts, label, code) {
  if (!isPlainObject(atts)) {
    throw new RoutePlanningError(code, label + " must be an object");
  }
  if (!isFiniteNumber(atts.lat)) {
    throw new RoutePlanningError(code, label + ".lat must be a finite number");
  }
  if (!isFiniteNumber(atts.lng)) {
    throw new RoutePlanningError(code, label + ".lng must be a finite number");
  }
  if (atts.lat < -90 || atts.lat > 90) {
    throw new RoutePlanningError(
      code,
      label + ".lat outside valid range [-90, 90]: " + atts.lat,
    );
  }
  if (atts.lng < -180 || atts.lng > 180) {
    throw new RoutePlanningError(
      code,
      label + ".lng outside valid range [-180, 180]: " + atts.lng,
    );
  }
  return { lat: atts.lat, lng: atts.lng };
}

/** Validate the origin point. */
export function validateOrigin(atts) {
  return validatePoint(atts, "origin", "INVALID_ORIGIN");
}

/** Validate a destination point. */
export function validateDestination(atts) {
  return validatePoint(atts, "destination", "INVALID_DESTINATION");
}

/**
 * Validate one provider route STRICTLY by handing it to P1 makeRoute.
 * Rejections include: missing/negative/NaN/Infinity distance or duration,
 * non-array steps, malformed steps, malformed step locations, non-array
 * geometry. The returned object is the canonical P1 route shape.
 */
export function makeWalkingRoute(raw) {
  if (!isPlainObject(raw)) {
    throw new RoutePlanningError(
      "INVALID_PROVIDER_RESULT",
      "route must be an object",
    );
  }
  try {
    return makeRoute(raw);
  } catch (err) {
    // Preserve P1 rejection reason; classify as a provider-contract
    // violation since raw routes come from the route provider.
    throw new RoutePlanningError(
      "INVALID_PROVIDER_RESULT",
      "provider route failed P1 validation: " +
        (err && err.message ? err.message : String(err)),
    );
  }
}

/** Validate one P4 candidate for routing purposes (point + identity). */
function candidatePoint(candidate) {
  if (!isPlainObject(candidate)) {
    throw new RoutePlanningError(
      "INVALID_PROVIDER_RESULT",
      "candidate must be an object",
    );
  }
  return validatePoint(candidate, "candidate", "INVALID_PROVIDER_RESULT");
}

/**
 * RoutePlanning application service. The route provider is injected at
 * construction (same DI pattern as SafetyPriorityEngine/PlaceSearchService).
 */
export class RoutePlanningService {
  constructor(routeProvider) {
    this.routeProvider = routeProvider;
  }

  /**
   * Obtain a validated walking route for one origin/destination pair.
   * Throws:
   *   INVALID_ORIGIN / INVALID_DESTINATION - bad points
   *   PROVIDER_UNAVAILABLE                 - provider missing/broken/threw
   *   INVALID_PROVIDER_RESULT              - provider returned garbage
   *   NO_ROUTE                             - provider says unreachable
   */
  async routeForCandidate(request) {
    const req = request || {};
    const origin = validateOrigin(req.origin);
    const destination = validateDestination(req.destination);

    if (
      !this.routeProvider ||
      typeof this.routeProvider.getWalkingRoute !== "function"
    ) {
      throw new RoutePlanningError(
        "PROVIDER_UNAVAILABLE",
        "no route provider is configured",
      );
    }

    let raw;
    try {
      raw = await this.routeProvider.getWalkingRoute({
        origin: origin,
        destination: destination,
      });
    } catch (err) {
      // Provider failure is a distinct state from "unreachable" and is never
      // converted into a fallback route or into NO_RESULTS.
      const cause = err && err.message ? err.message : String(err);
      throw new RoutePlanningError(
        "PROVIDER_UNAVAILABLE",
        "route provider failed: " + cause,
      );
    }

    // null/undefined = provider explicitly says: no walking route exists.
    // Anything else must pass strict validation.
    if (raw === null || raw === undefined) {
      throw new RoutePlanningError("NO_ROUTE", "no walking route to this destination");
    }
    return makeWalkingRoute(raw);
  }

  /**
   * Route-aware destination selection.
   * Input: validated origin + P4 place candidates.
   * Output: { selectedPlace, selectedRoute, candidates, routes }
   *
   * Selection is DETERMINISTIC:
   *   1. lowest route distanceM wins
   *   2. tie -> lowest route durationS wins
   *   3. tie -> lowest candidate index (P4 order), final deterministic
   *      tie-breaker of last resort
   * Straight-line distance is never consulted. Candidates without a walking
   * route are not selectable; if ALL candidates lack routes -> NO_ROUTE.
   */
  async selectDestinationByRoute(request) {
    const req = request || {};
    const origin = validateOrigin(req.origin);
    if (!Array.isArray(req.candidates)) {
      throw new RoutePlanningError(
        "INVALID_PROVIDER_RESULT",
        "candidates must be an array",
      );
    }
    if (req.candidates.length === 0) {
      // P4 owns NO_RESULTS for empty discovery; routing is never attempted.
      throw new RoutePlanningError("NO_RESULTS", "no place candidates to route to");
    }
    if (
      !this.routeProvider ||
      typeof this.routeProvider.getWalkingRoute !== "function"
    ) {
      throw new RoutePlanningError(
        "PROVIDER_UNAVAILABLE",
        "no route provider is configured",
      );
    }

    const routes = [];
    const routable = [];
    for (const candidate of req.candidates) {
      const destination = candidatePoint(candidate);
      let route = null;
      try {
        route = await this.routeForCandidate({
          origin: origin,
          destination: destination,
        });
      } catch (err) {
        // Unroutable candidates are excluded, not fatal - EXCEPT when the
        // provider itself is broken/failing, which must surface honestly
        // rather than silently shrinking the candidate set.
        const code = err && err.code ? err.code : null;
        if (code === "NO_ROUTE") {
          routes.push({ candidate: candidate, route: null });
          continue;
        }
        throw err;
      }
      routes.push({ candidate: candidate, route: route });
      routable.push({
        index: routes.length - 1,
        distanceM: route.distanceM,
        durationS: route.durationS,
      });
    }

    if (routable.length === 0) {
      // No candidate was silently substituted with a straight-line fallback.
      throw new RoutePlanningError(
        "NO_ROUTE",
        "no candidate has a walking route",
      );
    }

    // Deterministic minimum: distance, then duration, then P4 order.
    let best = routable[0];
    for (const entry of routable) {
      if (
        entry.distanceM < best.distanceM ||
        (entry.distanceM === best.distanceM &&
          entry.durationS < best.durationS)
      ) {
        best = entry;
      }
    }

    return {
      selectedPlace: req.candidates[best.index],
      selectedRoute: routes[best.index].route,
      candidates: req.candidates,
      routes: routes,
    };
  }
}
