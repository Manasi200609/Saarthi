/**
 * Route progress engine — navigation-progress math.
 *
 * Pure, deterministic calculations over an EXISTING route from the
 * NavigationSessionStore. It never invents geometry and never invents
 * user coordinates: callers pass what they have; invalid inputs produce
 * a documented failure result, never a fabricated one.
 *
 * Geographic distances use a spherical Earth model (haversine formula)
 * with the mean Earth radius — NOT Euclidean distance on lat/lng.
 */

import { makeRouteStep } from "./navigationState.js";

const EARTH_RADIUS_M = 6371008.8;

export function haversineM(a, b) {
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);

  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;

  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

/* -------------------------------------------------------------------------- */
/* Provider-encoded polyline decoding (standard Google precision, factor 1e5)  */
/* -------------------------------------------------------------------------- */

export function decodePolyline(encoded, factor = 1e5) {
  const points = [];

  if (typeof encoded !== "string" || encoded.length === 0) {
    return points;
  }

  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let result = 1;
    let shift = 0;
    let b;

    do {
      b = encoded.charCodeAt(index++) - 63 - 1;
      result += b << shift;
      shift += 5;
    } while (b >= 0x1f);

    lat += result & 1 ? ~(result >> 1) : result >> 1;

    result = 1;
    shift = 0;

    do {
      b = encoded.charCodeAt(index++) - 63 - 1;
      result += b << shift;
      shift += 5;
    } while (b >= 0x1f);

    lng += result & 1 ? ~(result >> 1) : result >> 1;

    points.push({ lat: lat / factor, lng: lng / factor });
  }

  return points;
}

/* -------------------------------------------------------------------------- */
/* Geometry extraction from a makeRoute-shaped route                           */
/* -------------------------------------------------------------------------- */

export function routeGeometry(route) {
  if (!route || typeof route !== "object") return [];
  const geom = route.geometry;

  if (Array.isArray(geom)) {
    const points = [];

    for (const p of geom) {
      if (Array.isArray(p) && p.length >= 2 &&
          Number.isFinite(p[0]) && Number.isFinite(p[1])) {
        points.push({ lat: p[0], lng: p[1] });
      } else if (p && typeof p === "object" &&
          Number.isFinite(p.lat) && Number.isFinite(p.lng)) {
        points.push({ lat: p.lat, lng: p.lng });
      }
    }

    return points;
  }

  if (typeof geom === "string") {
    return decodePolyline(geom, 1e5);
  }

  return [];
}

/* -------------------------------------------------------------------------- */
/* Nearest point on route                                                      */
/* -------------------------------------------------------------------------- */

/** Cumulative along-route length (metres) at each geometry point. */
export function cumulativeDistances(points) {
  const cum = [0];

  for (let i = 1; i < points.length; i += 1) {
    cum.push(cum[i - 1] + haversineM(points[i - 1], points[i]));
  }

  return cum;
}

/**
 * Locate the point on the route polyline nearest to `location`.
 *
 * Returns null only when the route has no usable geometry. Otherwise:
 *   index      — geometry index of the segment START
 *   segmentEnd — geometry index of the segment END (index + 1)
 *   point      — {lat,lng} of the nearest point ON the segment
 *   distanceM  — geographic distance location -> that point
 *   alongRouteM — travelled distance from route start to that point
 */
export function nearestOnRoute(points, location) {
  if (!Array.isArray(points) || points.length < 2) return null;

  if (!location || typeof location !== "object") return null;
  if (!Number.isFinite(location.lat) || !Number.isFinite(location.lng)) {
    return null;
  }

  let best = null;

  for (let i = 0; i < points.length - 1; i += 1) {
    const proj = projectOnSegment(points[i], points[i + 1], location);

    if (!best || proj.distanceM < best.distanceM) {
      best = {
        index: i,
        segmentEnd: i + 1,
        point: proj.point,
        distanceM: proj.distanceM,
      };
    }
  }

  best.alongRouteM = projectAlongRouteM(points, best);
  return best;
}

/** Perpendicular (clamped) projection of p onto segment a->b. */
function projectOnSegment(a, b, p) {
  const ax = a.lng;
  const ay = a.lat;
  const bx = b.lng;
  const by = b.lat;
  const px = p.lng;
  const py = p.lat;

  const dx = bx - ax;
  const dy = by - ay;

  const lenSq = dx * dx + dy * dy;

  const t =
    lenSq === 0
      ? 0
      : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));

  const point = { lat: ay + t * dy, lng: ax + t * dx };

  return { point, distanceM: haversineM(p, point) };
}

/** Travelled distance from route start to the projected point. */
function projectAlongRouteM(points, best) {
  const cum = cumulativeDistances(points);
  const segLen = cum[best.segmentEnd] - cum[best.index];

  const whole =
    haversineM(points[best.index], points[best.segmentEnd]);

  const fraction =
    whole > 0
      ? haversineM(points[best.index], best.point) / whole
      : 0;

  return cum[best.index] + segLen * Math.min(1, Math.max(0, fraction));
}

/* -------------------------------------------------------------------------- */
/* Step-level progress                                                         */
/* -------------------------------------------------------------------------- */

export const ARRIVAL_THRESHOLD_M = 15;

/**
 * Step-relative progress for the step the user is currently on.
 *
 * stepIndex must be a valid step index (-1 allowed: before the first step).
 * Distances come from the route's own step distances (provider truth),
 * positioned along the route by the geometry projection.
 */
export function routeStepProgress(route, stepIndex, snap) {
  const steps = (route && Array.isArray(route.steps)) ? route.steps : [];
  const count = steps.length;

  const result = {
    stepIndex: -1,
    nextStep: -1,
    distanceToNextM: null,
    distanceRemainingM: null,
    stepOffsetM: 0,
  };

  if (count === 0) {
    if (route && Number.isFinite(route.distanceM)) {
      result.distanceRemainingM = route.distanceM;
    }
    return result;
  }

  const index =
    Number.isInteger(stepIndex) && stepIndex >= 0 && stepIndex < count
      ? stepIndex
      : 0;

  let startAlong = 0;
  for (let i = 0; i < index; i += 1) {
    startAlong += steps[i].distanceM;
  }

  const offset = snap
    ? Math.max(0, snap.alongRouteM - startAlong)
    : 0;

  const stepDistance = steps[index].distanceM;

  let remainingStepsM = 0;
  for (let i = index + 1; i < count; i += 1) {
    remainingStepsM += steps[i].distanceM;
  }

  result.stepIndex = index;
  result.nextStep = index + 1 < count ? index + 1 : -1;
  result.stepOffsetM = Math.min(offset, stepDistance);
  result.distanceToNextM = Math.max(0, stepDistance - offset);
  result.distanceRemainingM = result.distanceToNextM + remainingStepsM;

  return result;
}

/**
 * Map a step to its nearest geometry point index, so progress math can
 * anchor steps to the polyline. Returns null when the step has no location
 * or the route has no geometry — callers then fall back to plain scanning.
 */
export function stepLocationIndex(route, points, stepIndex) {
  if (!route || !Array.isArray(route.steps)) return null;
  const step = route.steps[stepIndex];

  if (!step || !step.location || !Array.isArray(points) || points.length === 0) {
    return null;
  }

  let best = 0;
  let bestD = Infinity;

  for (let i = 0; i < points.length; i += 1) {
    const d = haversineM(points[i], step.location);

    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }

  return best;
}

/* -------------------------------------------------------------------------- */
/* Main evaluation                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Full progress evaluation for one GPS update.
 *
 * route must be a makeRoute-shaped object (as stored by
 * NavigationSessionStore). location must be {lat,lng} with real numbers.
 *
 * Returns null when progress cannot be computed from REAL data:
 * - no usable route geometry AND no usable step locations
 * - location invalid (never fabricates coordinates)
 */
export function evaluateRouteProgress(route, location) {
  if (!route || typeof route !== "object") return null;

  if (!location || typeof location !== "object") return null;
  if (!Number.isFinite(location.lat) || !Number.isFinite(location.lng)) {
    return null;
  }

  const points = routeGeometry(route);
  const steps = Array.isArray(route.steps) ? route.steps : [];

  if (points.length >= 2) {
    const snap = nearestOnRoute(points, location);
    if (!snap) return null;

    return finishFromGeometry(
      route, points, snap, location,
    );
  }

  /* ------------------------------------------------------------------ */
  /* Geometry-less fallback: steps with locations only.                  */
  /* ------------------------------------------------------------------ */

  if (steps.length === 0) return null;

  const located = steps
    .map((step, i) => ({ step, i }))
    .filter((entry) => entry.step.location);

  if (located.length === 0) return null;

  const stepDists = located.map((entry) =>
    haversineM(location, entry.step.location),
  );

  const minD = Math.min(...stepDists);
  const nearestIdx = located[stepDists.indexOf(minD)].i;

  const snap = {
    alongRouteM: 0,
    distanceM: minD,
  };

  for (let i = 0; i < nearestIdx; i += 1) {
    snap.alongRouteM += steps[i].distanceM;
  }

  return finishFromGeometry(route, points, snap, location);
}

/* -------------------------------------------------------------------------- */
/* Result assembly                                                             */
/* -------------------------------------------------------------------------- */

function routeDestination(route, points) {
  if (Array.isArray(points) && points.length > 0) {
    return points[points.length - 1];
  }
  return null;
}

function finishFromGeometry(route, points, snap, location) {
  const steps = Array.isArray(route.steps) ? route.steps : [];
  const dest = routeDestination(route, points);

  /* Without geometry, the nearest located step is the best available proxy
   * for destination proximity (never a fabricated distance). */
  const destinationDistanceM = dest
    ? haversineM(location, dest)
    : Number.isFinite(snap.distanceM)
      ? snap.distanceM
      : null;

  const progress =
    route.distanceM > 0
      ? Math.min(1, snap.alongRouteM / route.distanceM)
      : 0;

  return {
    snap,
    destinationDistanceM,
    progress,
  };
}

/* -------------------------------------------------------------------------- */
/* Store-compatible tracking computation                                       */
/* -------------------------------------------------------------------------- */

/**
 * Compute NavigationSessionStore-compatible tracking fields for one GPS
 * update against the session's stored route.
 *
 * Returns null when nothing real can be computed (no route, no geometry,
 * no located steps, invalid location). Callers must NOT update the store
 * with fabricated values.
 */
export function computeTrackingUpdates(route, location) {
  if (!route || typeof route !== "object") return null;

  const evaluation = evaluateRouteProgress(route, location);
  if (!evaluation) return null;

  const steps = Array.isArray(route.steps) ? route.steps : [];
  const { snap, destinationDistanceM, progress } = evaluation;

  if (steps.length === 0) {
    return {
      currentStep: -1,
      nextStep: -1,
      distanceToNextM: null,
      progress,
      destinationDistanceM,
      offRouteDistanceM: snap.distanceM ?? null,
    };
  }

  /* Current step: bracket the along-route position within the cumulative
   * step distances. Step distances are provider truth about how the route
   * is partitioned; the geometry projection only positions the user along
   * that partition. The nearest-located-step heuristic is deliberately NOT
   * used when geometry exists: equally-distant step endpoints (ties, long
   * straight steps) mis-anchor the current step.
   */

  const along = snap.alongRouteM;
  let currentStep = steps.length - 1;
  let covered = 0;

  for (let i = 0; i < steps.length; i += 1) {
    if (along < covered + steps[i].distanceM || i === steps.length - 1) {
      currentStep = i;
      break;
    }
    covered += steps[i].distanceM;
  }

  const stepLen = steps[currentStep].distanceM;
  const nextStep = currentStep + 1 < steps.length ? currentStep + 1 : -1;
  const distanceToNextM = Math.max(0, stepLen - (along - covered));

  /* Clamp the along-route position to provider truth: never let the sum of
   * step distances imply the user is past the end of the planned route.
   */
  const stepTotalM = steps.reduce((sum, step) => sum + step.distanceM, 0);
  const clampedAlong = Math.min(along, stepTotalM);

  return {
    currentStep,
    nextStep,
    distanceToNextM,
    progress,
    destinationDistanceM,
    offRouteDistanceM: snap.distanceM,
    alongRouteM: clampedAlong,
    distanceRemainingM: Math.max(0, stepTotalM - clampedAlong),
  };
}
