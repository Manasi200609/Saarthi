/**
 * NAVIGATION DOMAIN (P1) — "Where are we in the planned journey?"
 *
 * Deliberately separate from the perception pipeline's world state, which
 * answers "what does Sarthi currently perceive about the physical world?".
 * The two are different truths: a planned route can be perfectly valid while
 * perception sees an obstacle on it, and vice versa. A later navigation
 * agent will reconcile them. This module deliberately imports nothing from
 * the perception services so the boundary is enforceable, not just agreed.
 *
 * Data ownership rules:
 *  - Route geometry, distances, durations, maneuver order, destination
 *    coordinates and progress are PROVIDER-owned data. A future
 *    routesProvider/placesProvider supplies them; an LLM never becomes the
 *    source of these values and never mutates navigation status (status only
 *    changes through this store's explicit transition methods).
 *  - Validation is strict: invalid data throws NavigationValidationError.
 *    Nothing is silently coerced into valid-looking navigation data.
 *
 * Safety note: this domain models a journey. It is NOT a safety system and
 * contains no judgment about roads, hazards, or whether to proceed. That
 * remains the responsibility of the perception pipeline + priority engine.
 *
 * Route freshness describes the ROUTE only (how long ago the provider
 * produced it). It says nothing about location/GPS freshness, which is a
 * separate concept owned by a later phase.
 *
 * Plain JavaScript, no dependencies, fully hermetic.
 */

/** Explicit navigation statuses. No others without an architectural reason. */
export const NAVIGATION_STATUSES = [
  "IDLE",
  "NAVIGATING",
  "REROUTING",
  "REACHED",
  "FAILED",
];

/**
 * Allowed status transitions. REACHED and FAILED are terminal: the only way
 * out is an explicit NavigationSessionStore.reset() (a new journey on the
 * same session handle). There is no transition path that resurrects a
 * finished journey implicitly.
 */
export const VALID_TRANSITIONS = {
  IDLE: ["NAVIGATING"],
  NAVIGATING: ["REROUTING", "REACHED", "FAILED"],
  REROUTING: ["NAVIGATING", "FAILED"],
  REACHED: [],
  FAILED: [],
};

/** A route older than this (ms since lastRouteAt) is "stale", not "fresh". */
export const ROUTE_FRESH_MS = 30000;

/** Thrown for every invalid navigation input or illegal transition. */
export class NavigationValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "NavigationValidationError";
  }
}

// ---------------------------------------------------------------------------
// Validation primitives — strict, no coercion.
// ---------------------------------------------------------------------------

function assertPlainObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new NavigationValidationError(`${label} must be an object`);
  }
}

function assertFiniteNumber(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new NavigationValidationError(`${label} must be a finite number`);
  }
}

function assertNonNegativeNumber(value, label) {
  assertFiniteNumber(value, label);
  if (value < 0) {
    throw new NavigationValidationError(`${label} must be >= 0`);
  }
}

function assertLatitude(value, label = "latitude") {
  assertFiniteNumber(value, label);
  if (value < -90 || value > 90) {
    throw new NavigationValidationError(
      `${label} outside valid range [-90, 90]: ${value}`,
    );
  }
}

function assertLongitude(value, label = "longitude") {
  assertFiniteNumber(value, label);
  if (value < -180 || value > 180) {
    throw new NavigationValidationError(
      `${label} outside valid range [-180, 180]: ${value}`,
    );
  }
}

function assertNonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new NavigationValidationError(`${label} must be a non-empty string`);
  }
}

function assertStatus(value, label = "status") {
  if (NAVIGATION_STATUSES.indexOf(value) === -1) {
    throw new NavigationValidationError(
      `${label} must be one of [${NAVIGATION_STATUSES.join(", ")}]`,
    );
  }
}

// ---------------------------------------------------------------------------
// Factories — every navigation object enters the system validated.
// ---------------------------------------------------------------------------

/** Origin: {lat, lng, accuracyM, timestamp}. */
export function makeOrigin(atts) {
  assertPlainObject(atts, "origin");
  assertLatitude(atts.lat, "origin.lat");
  assertLongitude(atts.lng, "origin.lng");
  const origin = {
    lat: atts.lat,
    lng: atts.lng,
    accuracyM: null,
    timestamp: Date.now(),
  };
  if (atts.accuracyM !== undefined && atts.accuracyM !== null) {
    assertNonNegativeNumber(atts.accuracyM, "origin.accuracyM");
    origin.accuracyM = atts.accuracyM;
  }
  if (atts.timestamp !== undefined && atts.timestamp !== null) {
    assertNonNegativeNumber(atts.timestamp, "origin.timestamp");
    origin.timestamp = atts.timestamp;
  }
  return origin;
}

/** Destination: {query, lat, lng}. */
export function makeDestination(atts) {
  assertPlainObject(atts, "destination");
  assertNonEmptyString(atts.query, "destination.query");
  assertLatitude(atts.lat, "destination.lat");
  assertLongitude(atts.lng, "destination.lng");
  return { query: atts.query.trim(), lat: atts.lat, lng: atts.lng };
}

/** Selected place: {id, name, category, lat, lng, address}. */
export function makeSelectedPlace(atts) {
  assertPlainObject(atts, "selectedPlace");
  assertNonEmptyString(atts.id, "selectedPlace.id");
  assertNonEmptyString(atts.name, "selectedPlace.name");
  assertLatitude(atts.lat, "selectedPlace.lat");
  assertLongitude(atts.lng, "selectedPlace.lng");
  return {
    id: atts.id,
    name: atts.name,
    category: typeof atts.category === "string" ? atts.category : undefined,
    lat: atts.lat,
    lng: atts.lng,
    address: typeof atts.address === "string" ? atts.address : undefined,
  };
}

/** One route step: {instruction, distanceM, durationS, maneuver, location}. */
export function makeRouteStep(atts) {
  assertPlainObject(atts, "route step");
  assertNonEmptyString(atts.instruction, "route step instruction");
  assertNonNegativeNumber(atts.distanceM, "route step distanceM");
  assertNonNegativeNumber(atts.durationS, "route step durationS");
  const step = {
    instruction: atts.instruction,
    distanceM: atts.distanceM,
    durationS: atts.durationS,
    maneuver: undefined,
    location: undefined,
  };
  if (atts.maneuver !== undefined && atts.maneuver !== null) {
    assertNonEmptyString(atts.maneuver, "route step maneuver");
    step.maneuver = atts.maneuver;
  }
  if (atts.location !== undefined && atts.location !== null) {
    assertPlainObject(atts.location, "route step location");
    assertLatitude(atts.location.lat, "route step location.lat");
    assertLongitude(atts.location.lng, "route step location.lng");
    step.location = { lat: atts.location.lat, lng: atts.location.lng };
  }
  return step;
}

/**
 * Route: provider-owned {distanceM, durationS, geometry, steps}.
 * geometry is provider-owned too: an array (e.g. coordinate pairs) or a
 * string (e.g. an encoded polyline). Its internal semantics belong to the
 * future provider — this model only rejects obviously wrong types so
 * garbage cannot masquerade as a route.
 */
export function makeRoute(atts) {
  assertPlainObject(atts, "route");
  assertNonNegativeNumber(atts.distanceM, "route distanceM");
  assertNonNegativeNumber(atts.durationS, "route durationS");
  if (atts.steps !== undefined && !Array.isArray(atts.steps)) {
    throw new NavigationValidationError("route steps must be an array");
  }
  if (
    atts.geometry !== undefined &&
    atts.geometry !== null &&
    !Array.isArray(atts.geometry) &&
    typeof atts.geometry !== "string"
  ) {
    throw new NavigationValidationError(
      "route geometry must be an array or a provider-encoded string",
    );
  }
  const route = {
    distanceM: atts.distanceM,
    durationS: atts.durationS,
    geometry: atts.geometry === undefined ? undefined : atts.geometry,
    steps: [],
  };
  for (const raw of atts.steps || []) {
    route.steps.push(makeRouteStep(raw));
  }
  return route;
}

/**
 * Full navigation state. routeFreshness is COMPUTED (routeFreshness()),
 * never stored — a stored freshness value would be a lie the moment time
 * passes. routeFreshnessMs is the per-session threshold used by that
 * computation.
 */
export function makeNavigationState(atts = {}) {
  assertPlainObject(atts, "navigation state");
  const state = {
    sessionId: atts.sessionId ?? "",
    status: atts.status ?? "IDLE",
    origin: undefined,
    destination: undefined,
    selectedPlace: undefined,
    route: undefined,
    currentStep: -1,
    nextStep: -1,
    distanceToNextM: null,
    progress: 0,
    lastRouteAt: null,
    routeFreshnessMs: atts.routeFreshnessMs ?? ROUTE_FRESH_MS,
    failureReason: undefined,
    createdAt: atts.createdAt ?? Date.now(),
    updatedAt: atts.updatedAt ?? Date.now(),
  };
  assertStatus(state.status);
  assertNonNegativeNumber(state.routeFreshnessMs, "routeFreshnessMs");
  // Optional journey objects are accepted only through their validating
  // makers, so a reconstructed state can never bypass validation.
  if (atts.origin !== undefined && atts.origin !== null) {
    state.origin = makeOrigin(atts.origin);
  }
  if (atts.destination !== undefined && atts.destination !== null) {
    state.destination = makeDestination(atts.destination);
  }
  if (atts.selectedPlace !== undefined && atts.selectedPlace !== null) {
    state.selectedPlace = makeSelectedPlace(atts.selectedPlace);
  }
  if (atts.route !== undefined && atts.route !== null) {
    state.route = makeRoute(atts.route);
  }
  if (atts.lastRouteAt !== undefined && atts.lastRouteAt !== null) {
    assertNonNegativeNumber(atts.lastRouteAt, "lastRouteAt");
    state.lastRouteAt = atts.lastRouteAt;
  }
  if (state.currentStep !== -1) {
    assertNonNegativeNumber(state.currentStep, "currentStep");
  }
  if (state.nextStep !== -1) {
    assertNonNegativeNumber(state.nextStep, "nextStep");
  }
  if (state.distanceToNextM !== null) {
    assertNonNegativeNumber(state.distanceToNextM, "distanceToNextM");
  }
  assertProgress(state.progress, "progress");
  return state;
}

function assertProgress(value, label = "progress") {
  assertFiniteNumber(value, label);
  if (value < 0 || value > 1) {
    throw new NavigationValidationError(`${label} must be within [0, 1]`);
  }
}

// ---------------------------------------------------------------------------
// Route freshness — about the ROUTE only, never about location/GPS freshness.
// ---------------------------------------------------------------------------

/**
 * "fresh" | "stale" | "unavailable" for the session's route.
 * unavailable: no route (or no route timestamp) exists yet.
 * fresh: now - lastRouteAt <= the session's freshness threshold.
 * stale: older than that — the route no longer reflects the provider's view.
 */
export function routeFreshness(state, now = Date.now()) {
  if (!state || !state.route || state.lastRouteAt === null) {
    return "unavailable";
  }
  assertFiniteNumber(now, "now");
  return now - state.lastRouteAt <= (state.routeFreshnessMs ?? ROUTE_FRESH_MS)
    ? "fresh"
    : "stale";
}

/** Convenience boolean over routeFreshness(); false when unavailable. */
export function isRouteFresh(state, now = Date.now()) {
  return routeFreshness(state, now) === "fresh";
}

// ---------------------------------------------------------------------------
// NavigationSessionStore — in-memory, like the world-state store.
// Status changes ONLY through these methods (deterministic transition
// table); nothing else — human, agent, or model output — can mutate status,
// because get() hands out defensive copies, never the live object.
// ---------------------------------------------------------------------------

export class NavigationSessionStore {
  constructor() {
    this._sessions = new Map();
  }

  /** Create a new journey session in IDLE status. */
  create() {
    const sessionId = this._randomId("nav");
    const state = makeNavigationState({ sessionId, status: "IDLE" });
    this._sessions.set(sessionId, state);
    return this._snapshot(state);
  }

  /** Snapshot of the session, or null for an unknown/invalid id. */
  get(sessionId) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return null;
    const state = this._sessions.get(sessionId);
    return state ? this._snapshot(state) : null;
  }

  /**
   * IDLE -> NAVIGATING. Requires a validated origin and destination;
   * selectedPlace and route are optional (a real provider arrives later —
   * the domain must not require it to exist).
   */
  start(sessionId, journey) {
    assertPlainObject(journey, "journey");
    // Validate and build EVERYTHING before touching any state: a bad origin,
    // destination, place, or route must leave the session exactly as it was
    // (no half-started journeys, no status flip on invalid input).
    const origin = makeOrigin(journey.origin);
    const destination = makeDestination(journey.destination);
    const selectedPlace =
      journey.selectedPlace !== undefined && journey.selectedPlace !== null
        ? makeSelectedPlace(journey.selectedPlace)
        : undefined;
    const route =
      journey.route !== undefined && journey.route !== null
        ? makeRoute(journey.route)
        : undefined;

    const state = this._live(sessionId);
    this._transition(state, "NAVIGATING");
    state.origin = origin;
    state.destination = destination;
    state.selectedPlace = selectedPlace;
    state.currentStep = -1;
    state.nextStep = -1;
    state.distanceToNextM = null;
    state.progress = 0;
    if (route) {
      this._applyRoute(state, route);
    }
    state.updatedAt = Date.now();
    return this._snapshot(state);
  }

  /**
   * Set/replace the route while NAVIGATING or REROUTING. Provider data only:
   * the route must come from the routesProvider, never from generated text.
   */
  setRoute(sessionId, route) {
    const state = this._live(sessionId);
    if (state.status !== "NAVIGATING" && state.status !== "REROUTING") {
      throw new NavigationValidationError(
        `setRoute is not valid from status ${state.status}`,
      );
    }
    this._applyRoute(state, makeRoute(route));
    state.updatedAt = Date.now();
    return this._snapshot(state);
  }

  /** NAVIGATING -> REROUTING (route/progress preserved while re-planning). */
  beginRerouting(sessionId) {
    const state = this._live(sessionId);
    this._transition(state, "REROUTING");
    return this._snapshot(state);
  }

  /** REROUTING -> NAVIGATING. A reroute completes only with a fresh route. */
  completeRerouting(sessionId, route) {
    if (!route) {
      throw new NavigationValidationError(
        "completeRerouting requires a route from the provider",
      );
    }
    const state = this._live(sessionId);
    this._transition(state, "NAVIGATING");
    this._applyRoute(state, makeRoute(route));
    state.updatedAt = Date.now();
    return this._snapshot(state);
  }

  /** NAVIGATING -> REACHED. Terminal until reset(). */
  markReached(sessionId) {
    const state = this._live(sessionId);
    this._transition(state, "REACHED");
    return this._snapshot(state);
  }

  /** NAVIGATING/REROUTING -> FAILED with a reason. Terminal until reset(). */
  markFailed(sessionId, reason) {
    assertNonEmptyString(reason, "failure reason");
    const state = this._live(sessionId);
    this._transition(state, "FAILED");
    state.failureReason = reason;
    state.updatedAt = Date.now();
    return this._snapshot(state);
  }

  /**
   * Push position-derived tracking updates (current/next step indices,
   * distance to the next maneuver, journey progress). Valid in NAVIGATING
   * only; step indices must fit the current route (or be -1). Partial
   * updates are allowed — only provided keys change.
   */
  updateTracking(sessionId, tracking) {
    assertPlainObject(tracking, "tracking");
    const state = this._live(sessionId);
    if (state.status !== "NAVIGATING") {
      throw new NavigationValidationError(
        `updateTracking is not valid from status ${state.status}`,
      );
    }
    const stepCount = state.route ? state.route.steps.length : 0;
    if (tracking.currentStep !== undefined) {
      this._assertStepIndex(tracking.currentStep, stepCount, "currentStep");
      state.currentStep = tracking.currentStep;
    }
    if (tracking.nextStep !== undefined) {
      this._assertStepIndex(tracking.nextStep, stepCount, "nextStep");
      state.nextStep = tracking.nextStep;
    }
    if (tracking.distanceToNextM !== undefined) {
      if (tracking.distanceToNextM === null) {
        state.distanceToNextM = null;
      } else {
        assertNonNegativeNumber(
          tracking.distanceToNextM,
          "tracking.distanceToNextM",
        );
        state.distanceToNextM = tracking.distanceToNextM;
      }
    }
    if (tracking.progress !== undefined) {
      assertProgress(tracking.progress, "tracking.progress");
      state.progress = tracking.progress;
    }
    state.updatedAt = Date.now();
    return this._snapshot(state);
  }

  /**
   * Explicit reset: the only exit from REACHED/FAILED. Returns the session
   * to a fresh IDLE journey (same handle, journey data cleared).
   */
  reset(sessionId) {
    const state = this._live(sessionId);
    const fresh = makeNavigationState({
      sessionId: state.sessionId,
      status: "IDLE",
      createdAt: state.createdAt,
    });
    this._sessions.set(state.sessionId, fresh);
    return this._snapshot(fresh);
  }

  /** Remove the session entirely. True if it existed. */
  delete(sessionId) {
    if (typeof sessionId !== "string" || sessionId.length === 0) return false;
    return this._sessions.delete(sessionId);
  }

  // -- internals ------------------------------------------------------------

  _live(sessionId) {
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new NavigationValidationError("invalid navigation session id");
    }
    const state = this._sessions.get(sessionId);
    if (!state) {
      throw new NavigationValidationError(
        `unknown navigation session: ${sessionId}`,
      );
    }
    return state;
  }

  /** Enforce the transition table, then apply the status change. */
  _transition(state, toStatus) {
    assertStatus(toStatus);
    const allowed = VALID_TRANSITIONS[state.status] || [];
    if (allowed.indexOf(toStatus) === -1) {
      throw new NavigationValidationError(
        `illegal transition ${state.status} -> ${toStatus}`,
      );
    }
    state.status = toStatus;
    state.updatedAt = Date.now();
  }

  _applyRoute(state, route) {
    state.route = route;
    state.lastRouteAt = Date.now();
    // A new route re-anchors maneuver tracking: nothing begun yet, the first
    // step (if any) is next, and the distance to it comes from the provider.
    state.currentStep = -1;
    state.nextStep = route.steps.length > 0 ? 0 : -1;
    state.distanceToNextM =
      route.steps.length > 0 ? route.steps[0].distanceM : null;
  }

  _assertStepIndex(index, stepCount, label) {
    if (index === -1) return;
    assertNonNegativeNumber(index, `tracking.${label}`);
    if (!Number.isInteger(index)) {
      throw new NavigationValidationError(`tracking.${label} must be an integer`);
    }
    if (index >= stepCount) {
      throw new NavigationValidationError(
        `tracking.${label} index ${index} outside route (${stepCount} steps)`,
      );
    }
  }

  _snapshot(state) {
    return structuredClone(state);
  }

  _randomId(prefix) {
    return (
      prefix +
      "_" +
      Date.now().toString(36) +
      Math.random().toString(36).slice(2, 8)
    );
  }
}
