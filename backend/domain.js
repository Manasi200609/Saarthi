/**
 * Shared domain contracts (plain JS).
 * Imports exported get/set helpers imported from shared/languages.
 */
import {
  LANGUAGES,
  isSupportedLanguage,
} from "../shared/languages.js";

/**
 * Mobility-relevant object classes (string literals, no enum).
 */
const OBJECT_CLASSES = [
  "person",
  "bicycle",
  "car",
  "motorcycle",
  "bus",
  "truck",
  "chair",
  "potted plant",
  "bench",
  "door",
  "staircase",
  "sign",
  "pole",
];

/**
 * Coarse spatial zones relative to the walking direction (camera frame).
 */
const SIDES = ["left", "center", "right"];

/**
 * Four-level safety priority. Higher = more urgent.
 */
const PRIORITIES = [
  "CRITICAL",
  "CAUTION",
  "GUIDANCE",
  "INFORMATION",
];

/** Snapshot of one analysed camera frame, normalized for the reasoner. */
export function makeObservation(atts) {
  return Object.assign(
    {
      frameId: "",
      cloudinaryPublicId: undefined,
      timestamp: 0,
      objects: [],
      caption: undefined,
      text: undefined,
      sceneSummary: undefined,
      confidence: 0.5,
    },
    atts,
  );
}

export function makeDetectedObject(atts) {
  return Object.assign(
    {
      id: "",
      class: "person",
      confidence: 0.5,
      bbox: { x: 0, y: 0, w: 0, h: 0 },
      side: "center",
      distanceMeters: null,
      motion: undefined,
    },
    atts,
  );
}

export function makePathClearness(atts) {
  return Object.assign(
    { status: "unknown", nearestObstacle: undefined },
    atts,
  );
}

/**
 * Structured world state — the persistent "understanding" between frames.
 */
export function makeWorldState(atts) {
  return Object.assign(
    {
      sessionId: "",
      frameId: null,
      lastUpdate: 0,
      walkablePath: makePathClearness({}),
      obstacles: [],
      vehicles: [],
      landmarks: [],
      userIntent: null,
      language: "en",
      perceptionDegraded: false,
    },
    atts,
  );
}

/** Intent kinds handled by the system. */
export const INTENT_IDS = [
  "START_ASSISTANCE",
  "STOP_ASSISTANCE",
  "WHAT_AHEAD",
  "FIND_OBJECT",
  "READ_SIGN",
  "PATH_CLEAR",
  "GUIDE_ME",
  "IS_ANYONE_NEAR",
  "SET_LANGUAGE",
  "UNKNOWN",
];

export function makeUserIntent(atts) {
  return Object.assign(
    {
      id: "UNKNOWN",
      utterance: "",
      language: "en",
      target: undefined,
      confidence: 0.5,
    },
    atts,
  );
}

/**
 * Output of the reasoner: what to say, at what priority, in which language.
 */
export function makeGuidanceDecision(atts) {
  return Object.assign(
    {
      priority: "GUIDANCE",
      language: "en",
      message: "",
      rationale: "",
      confidence: 0.5,
      source: "rules",
      frameId: undefined,
    },
    atts,
  );
}

/** Response for POST /api/frame — one full loop tick. */
export function makeFrameAnalysisResult(atts) {
  return Object.assign(
    {
      frameId: "",
      cloudinaryPublicId: undefined,
      mock: false,
      worldState: makeWorldState({}),
      observation: makeObservation({}),
      decision: makeGuidanceDecision({}),
      speak: true,
    },
    atts,
  );
}

/** Response for /api/intent — voice command handling. */
export function makeIntentResult(atts) {
  return Object.assign(
    {
      intent: makeUserIntent({}),
      language: "en",
      response: undefined,
      ocrRequested: false,
      mock: false,
    },
    atts,
  );
}

// Convenience predicates (plain functions).
/**
 * Vehicle classes (COCO classes 1-5 here — "person" is never a vehicle).
 * Canonical definition; types.js re-exports it.
 */
const VEHICLE_CLASSES = new Set(["car", "motorcycle", "bus", "truck", "bicycle"]);

export function isVehicle(object) {
  return VEHICLE_CLASSES.has(object.class);
}

export function isSupported(thing, valid) {
  return valid.indexOf(thing) !== -1;
}

// Re-export the language helpers so consumers don't have to import twice.
export { LANGUAGES, isSupportedLanguage };
