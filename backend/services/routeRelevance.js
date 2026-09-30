/**
 * ROUTE-RELEVANCE GATE (deterministic, pure).
 *
 * The question this module answers: "Is a perceived hazard plausibly in the
 * user's CURRENT travel corridor, given the navigation route?" Camera
 * detections must not automatically become warnings merely because an object
 * exists — while Sarthi is actively navigating a route, proactive attention
 * is reserved for hazards in the corridor the user is actually walking.
 *
 * Design rules:
 * - Pure threshold logic over a corridor half-width and the perception
 *   side/distance estimate. No LLM, no randomness, no invented distances.
 * - PASS-THROUGH: without navigation context (no route, no usable GPS fix)
 *   the gate returns null — "no opinion" — so perception behavior is exactly
 *   what it was before this module existed. Relevance is never fabricated
 *   from missing data, and route-free sessions keep full hazard coverage.
 * - The gate only ever SUPPRESSES proactive attention. It is never applied to
 *   the crossing-safety machine, the rules engine, or the LLM path — those
 *   consume the unfiltered world state and remain the safety authority.
 * - Fail-safe by direction: anything plausibly AHEAD ("center") is always
 *   in-corridor. Only a hazard that is (a) to the side AND (b) provably
 *   beyond the corridor half-width, or (c) to the side with an unknown
 *   distance, is filtered — "far to the side" or "side, distance unknown"
 *   must not interrupt an active navigation.
 */

import { routeGeometry, nearestOnRoute } from "./routeProgress.js";

/** Objects within this lateral distance of the route line are "on-corridor". */
export const CORRIDOR_HALF_WIDTH_M = 4;

/** Beyond this distance from the route the user is off-route: no corridor. */
export const CORRIDOR_OFF_ROUTE_M = 35;

/** A cached GPS fix older than this is stale: no corridor opinion. */
export const CORRIDOR_FIX_MAX_AGE_MS = 10000;

/* -------------------------------------------------------------------------- */
/* Corridor context from REAL navigation data                                 */
/* -------------------------------------------------------------------------- */

/**
 * Build the corridor context for one session from the stored route and the
 * most recent validated GPS fix. Returns null when either side is missing —
 * the gate then has no opinion (pass-through, never fabricated relevance).
 *
 * route    — a makeRoute-shaped object. The corridor axis uses REAL route
 *            evidence only, in strict order: decoded geometry > located step
 *            positions. A route with neither yields null.
 * location — {lat, lng, at?} of the latest validated fix (`at` = cached-at
 *            epoch ms; a fix older than CORRIDOR_FIX_MAX_AGE_MS yields null).
 */
export function corridorContext(route, location) {
  if (!route || typeof route !== "object") return null;
  if (!location || typeof location !== "object") return null;
  if (!Number.isFinite(location.lat) || !Number.isFinite(location.lng)) {
    return null;
  }

  if (
    Number.isFinite(location.at) &&
    location.at > 0 &&
    Date.now() - location.at > CORRIDOR_FIX_MAX_AGE_MS
  ) {
    return null; // stale fix: never anchor a corridor to an old position
  }

  let points = routeGeometry(route);

  /* Geometry-less fallback: located steps are the same provider truth the
   * route-progress engine uses when no polyline exists. */
  if (!Array.isArray(points) || points.length < 2) {
    points = [];
    const steps = Array.isArray(route.steps) ? route.steps : [];
    for (const step of steps) {
      const loc = step && step.location;
      if (loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lng)) {
        points.push({ lat: loc.lat, lng: loc.lng });
      }
    }
  }

  if (!Array.isArray(points) || points.length < 2) return null;

  const snap = nearestOnRoute(points, location);
  if (!snap || !Number.isFinite(snap.distanceM)) return null;

  return {
    onRoute: snap.distanceM <= CORRIDOR_OFF_ROUTE_M,
    offRouteDistanceM: snap.distanceM,
  };
}

/* -------------------------------------------------------------------------- */
/* The gate                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Filter a fused world state down to hazards plausibly in the travel corridor.
 *
 * Returns null when there is nothing to change:
 * - no navigation context (pass-through: identical behavior to pre-gate),
 * - the user is off-route (no corridor -> no filtering),
 * - no hazards exist (nothing to filter — and never a fabricated "clear"),
 * - every hazard is on-corridor (no change needed).
 *
 * Otherwise returns a NEW world object with out-of-corridor obstacles removed.
 * The input world is never mutated.
 */
export function corridorFilter(world, context) {
  if (!world || typeof world !== "object") return null;
  if (!context) return null;
  if (context.onRoute === false) return null;

  const hazards = Array.isArray(world.obstacles) ? world.obstacles : [];
  if (hazards.length === 0) return null;

  const onCorridor = hazards.filter((hazard) => isOnCorridor(hazard));
  if (onCorridor.length === hazards.length) return null;

  return { ...world, obstacles: onCorridor };
}

/**
 * Corridor membership for one hazard. Deterministic thresholds:
 * - anything ahead of the user ("center") is in the corridor by definition;
 * - a side hazard is in the corridor only while its estimated distance keeps
 *   it within the corridor half-width (a person 1 m to the left may be walking
 *   the same pavement; one 8 m left is scenery);
 * - a side hazard with an unknown distance is NOT provably in the corridor:
 *   while navigating, it may not preempt guidance (the honest reading of
 *   "side" is "not ahead"); with no corridor active it is untouched.
 */
function isOnCorridor(hazard) {
  if (!hazard || typeof hazard !== "object") return false;
  if (hazard.side !== "left" && hazard.side !== "right") return true;

  const distance = hazard.distanceMeters;

  return typeof distance === "number" &&
    Number.isFinite(distance) &&
    distance <= CORRIDOR_HALF_WIDTH_M;
}
