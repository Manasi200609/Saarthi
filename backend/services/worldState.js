/**
 * Deterministic world-state store: fuses observations across frames, derives
 * path clearness, and tracks motion of vehicles/pedestrians between frames.
 * Pure data — no provider calls — so it stays fast and testable.
 */
import { makeWorldState, makeObservation, isVehicle } from "../domain.js";
import { isSupportedLanguage } from "../../shared/languages.js";

/**
 * Classes we treat as "things that block a walking path".
 * (Plain array — no enum.)
 */
const OBSTACLE_CLASSES = new Set([
  "chair",
  "potted plant",
  "bench",
  "pole",
  "staircase",
  "person",
  "door",
]);

/** Classes useful as navigation landmarks. */
const LANDMARK_CLASSES = new Set([
  "door",
  "sign",
  "staircase",
  "chair",
  "bench",
]);

const FRAME_TTL_MS = 4000;
/** World state older than this is presented as "unknown", never "clear". */
const STATE_STALE_MS = 6000;
/** Lateral bbox delta that indicates the CAMERA (not the object) moved. */
const CAMERA_MOTION_THRESHOLD = 0.05;

export class WorldStateStore {
  constructor() {
    this._states = new Map();
    this._previousDetections = new Map();
  }

  createSession(language) {
    if (!isSupportedLanguage(language)) language = "en";
    const sessionId = this._randomId("sess");
    this._states.set(sessionId, makeWorldState({
      sessionId,
      language,
      perceptionDegraded: false,
      // Wall-clock of the last observation that carried USABLE visual data.
      // A degraded outage frame (detectionUnavailable / sub-threshold) must
      // never extend this timestamp — the last real observation has to age
      // out towards STALE even while outage frames keep arriving. Seeded to
      // Date.now() so a session that has never seen a frame is "fresh of
      // nothing" rather than instantly stale.
      lastSuccessfulAt: Date.now(),
    }));
    this._previousDetections.set(sessionId, []);
    return sessionId;
  }

  get(sessionId) {
    return this._states.get(sessionId) || null;
  }

  endSession(sessionId) {
    const removed = this._states.delete(sessionId);
    this._previousDetections.delete(sessionId);
    return removed;
  }

  setLanguage(sessionId, language) {
    const state = this._states.get(sessionId) || null;
    if (!state) return false;
    state.language = isSupportedLanguage(language) ? language : "en";
    state.lastUpdate = Date.now();
    return true;
  }

  setUserIntent(sessionId, intent) {
    const state = this._states.get(sessionId) || null;
    if (!state) return false;
    state.userIntent = intent;
    state.lastUpdate = Date.now();
    return true;
  }

  /**
   * Fuse a new observation into the world state: motion tracking against the
   * previous frame, path clearness derivation, obstacle/vehicle/landmark split.
   */
  integrate(sessionId, observation) {
    const state = this._states.get(sessionId) || null;
    if (!state) return null;

    const previous = this._previousDetections.get(sessionId) || [];

    // --- Tracking: link detections to previous frame, estimate motion. ---
    for (const object of observation.objects) {
      const match = this._nearestPrevious(previous, object);
      if (match) {
        const dx = object.bbox.x - match.bbox.x;
        const dy = object.bbox.y - match.bbox.y;
        const scaleChange =
          (object.bbox.w * object.bbox.h) /
          Math.max(match.bbox.w * match.bbox.h, 1e-4);
        let direction;
        if (scaleChange > 1.15 || dy > 0.03) {
          direction = "towards";
        } else if (scaleChange < 0.85 || dy < -0.03) {
          direction = "away";
        } else if (dx > 0.02) {
          direction = "right";
        } else if (dx < -0.02) {
          direction = "left";
        } else {
          direction = "static";
        }
        // Frames are ~2s apart; speed is a heuristic, not physics.
        object.motion = {
          direction,
          speed: Math.min(
            Math.abs(dx) + Math.abs(dy) + Math.abs(scaleChange - 1),
            2,
          ),
        };
      }
    }

    // --- Detection availability: distinguishes "nothing detected" from
    // "the model returned no usable detections" (quota/parse failure). Only
    // a confident empty scene may be called clear. ---
    const detectionsUsable =
      observation.objects.length > 0 || observation.confidence >= 0.5;

    // --- Camera-motion confound: if EVERY tracked object drifted the same
    // lateral direction, the user (holding the phone) panned — not the
    // objects moving. Downgrade to static; never infer sideways vehicles
    // from the user's own walking. ---
    const tracked = observation.objects.filter((o) => o.motion);
    const lateralDirs = new Set(
      tracked
        .filter((o) => o.motion.direction === "left" || o.motion.direction === "right")
        .map((o) => o.motion.direction),
    );
    const allLateralSameWay =
      tracked.length >= 2 &&
      tracked.every(
        (o) => o.motion.direction === "left" || o.motion.direction === "right",
      ) &&
      lateralDirs.size === 1;
    if (allLateralSameWay) {
      for (const o of tracked) {
        o.motion = { direction: "static", speed: 0 };
      }
    }

    // --- Split by role. ---
    const vehicles = observation.objects.filter((o) => isVehicle(o));
    const obstacles = observation.objects.filter(
      (o) => !isVehicle(o) && OBSTACLE_CLASSES.has(o.class),
    );
    const landmarks = observation.objects.filter((o) =>
      LANDMARK_CLASSES.has(o.class),
    );

    // --- Path clearness: nearest center-ish obstacle/vehicle. ---
    const blocking = [...obstacles, ...vehicles].filter(
      (o) =>
        o.side === "center" ||
        o.distanceMeters === null ||
        o.distanceMeters <= 4,
    );
    blocking.sort((a, b) => (a.distanceMeters ?? 99) - (b.distanceMeters ?? 99));
    const nearest = blocking[0];
    state.walkablePath = nearest
      ? {
          status: "obstructed",
          nearestObstacle: {
            class: nearest.class,
            side: nearest.side,
            distanceMeters: nearest.distanceMeters,
            confidence: nearest.confidence,
          },
        }
      : detectionsUsable
        ? { status: "clear" }
        : { status: "unknown" };

    state.obstacles = obstacles;
    state.vehicles = vehicles;
    state.landmarks = landmarks;
    state.frameId = observation.frameId;
    state.lastUpdate = Date.now();
    state.perceptionDegraded = observation.confidence < 0.5;

    // Freshness is measured against the last USEFUL observation, not the
    // last arrival: outage frames (detectionUnavailable or sub-threshold
    // confidence) update lastUpdate (so the pipeline knows frames still
    // flow) but never push lastSuccessfulAt forward — an outage cannot
    // silently keep old visual facts "current" forever.
    const outageFrame =
      observation.detectionUnavailable === true ||
      observation.confidence < 0.5;
    if (!outageFrame) {
      state.lastSuccessfulAt = Date.now();
    }

    this._previousDetections.set(sessionId, observation.objects);
    return state;
  }

  /** Vehicles that are moving towards the user right now. */
  approachingVehicles(state) {
    if (!state) return [];
    return state.vehicles.filter(
      (v) =>
        v.motion?.direction === "towards" ||
        (v.motion?.direction === "static" &&
          (v.distanceMeters === null || v.distanceMeters < 3)),
    );
  }

  _nearestPrevious(previous, object) {
    let best = null;
    let bestDistance = Infinity;
    for (const candidate of previous) {
      if (candidate.class !== object.class) continue;
      const dx = candidate.bbox.x - object.bbox.x;
      const dy = candidate.bbox.y - object.bbox.y;
      const distance = Math.hypot(dx, dy);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = candidate;
      }
    }
    return bestDistance < 0.2 ? best : null;
  }

  _randomId(prefix) {
    return prefix + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
}
