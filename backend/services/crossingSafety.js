/**
 * Crossing safety state machine.
 *
 * DETERMINISTIC. An LLM is never asked whether a crossing is safe.
 *
 * HARD SAFETY RULES:
 * - a missing vehicle detection is NEVER evidence of a safe crossing
 * - the machine never emits any "safe to cross" claim — the best possible
 *   outcome is explicit uncertainty
 * - a stale frame never satisfies a fresh scan request: frames must carry a
 *   new frameId and a recent timestamp
 * - camera movement requested by the machine must be answered by a fresh
 *   frame before any assessment happens
 */

import { isSupportedLanguage } from "../../shared/languages.js";

export const CROSSING_STATES = [
  "IDLE",
  "STOP_REQUIRED",
  "SCAN_LEFT_REQUESTED",
  "WAITING_FOR_LEFT_FRAME",
  "SCAN_RIGHT_REQUESTED",
  "WAITING_FOR_RIGHT_FRAME",
  "VEHICLE_ASSESSMENT",
  "CROSSING_UNCERTAIN",
  "DO_NOT_CROSS",
];

/** Frames older than this can never satisfy a scan request. */
export const CROSSING_FRAME_FRESH_MS = 3000;

/** A vehicle at or nearer than this (metres) blocks the crossing. */
export const CROSSING_VEHICLE_BLOCK_M = 8;

const TEMPLATES = {
  stop: {
    en: () => "Stop.",
    hi: () => "रुकें।",
    mr: () => "थांबा.",
  },

  scanLeft: {
    en: () => "Move the camera to the left. Hold.",
    hi: () => "कैमरा बाईं ओर घुमाएँ। रुकें।",
    mr: () => "कॅमेरा डावीकडे वळवा. थांबा.",
  },

  scanRight: {
    en: () => "Now move the camera to the right. Hold.",
    hi: () => "अब कैमरा दाईं ओर घुमाएँ। रुकें।",
    mr: () => "आता कॅमेरा उजवीकडे वळवा. थांबा.",
  },

  hold: {
    en: () => "Hold.",
    hi: () => "रुकें।",
    mr: () => "थांबा.",
  },

  doNotCrossLeft: {
    en: () => "Do not cross. Vehicle approaching from the left.",
    hi: () => "सड़क पार न करें। बाईं ओर से वाहन आ रहा है।",
    mr: () => "रस्ता ओलांडू नका. डावीकडून वाहन येत आहे.",
  },

  doNotCrossRight: {
    en: () => "Do not cross. Vehicle approaching from the right.",
    hi: () => "सड़क पार न करें। दाईं ओर से वाहन आ रहा है।",
    mr: () => "रस्ता ओलांडू नका. उजवीकडून वाहन येत आहे.",
  },

  uncertain: {
    en: () =>
      "I don't detect an approaching vehicle in the scanned views. I cannot guarantee the crossing is safe.",
    hi: () =>
      "स्कैन किए गए दृश्यों में मुझे कोई आने वाला वाहन नहीं दिखा। मैं इस बात की गारंटी नहीं दे सकता कि सड़क पार करना सुरक्षित है।",
    mr: () =>
      "स्कॅन केलेल्या दृश्यांमध्ये मला येणारे वाहन दिसले नाही. रस्ता ओलांडणे सुरक्षित आहे याची मी हमी देऊ शकत नाही.",
  },

  needFreshFrame: {
    en: () => "I need a fresh camera view. Hold the camera steady.",
    hi: () => "मुझे एक नया कैमरा दृश्य चाहिए। कैमरा स्थिर रखें।",
    mr: () => "मला कॅमेर्‍याचे नवीन दृश्य हवे आहे. कॅमेरा स्थिर ठेवा.",
  },
};

function templateFor(language, key) {
  const table = TEMPLATES[key];
  if (!table) return null;
  const lang = isSupportedLanguage(language) ? language : "en";
  const fn = table[lang] || table.en;
  return typeof fn === "function" ? fn(undefined) : fn;
}

function frameIsFresh(frame, now) {
  if (!frame || typeof frame !== "object") return false;

  const at = Number(frame.observedAt);

  return (
    typeof frame.frameId === "string" &&
    frame.frameId.length > 0 &&
    Number.isFinite(at) &&
    at > 0 &&
    now - at <= CROSSING_FRAME_FRESH_MS
  );
}

function vehicleSide(state) {
  if (!state || !Array.isArray(state.vehicles)) return null;

  const blocking = state.vehicles.filter(
    (v) =>
      v.motion?.direction === "towards" &&
      (v.distanceMeters === null || v.distanceMeters <= CROSSING_VEHICLE_BLOCK_M),
  );

  if (blocking.length === 0) return null;

  const side = blocking[0].side;

  return side === "left" ? "left" : side === "right" ? "right" : "center";
}

/**
 * The machine. One instance per session. Every transition is explicit and
 * every message is deterministic.
 */
export class CrossingSafetyMachine {
  constructor() {
    this.reset();
  }

  reset() {
    this.state = "IDLE";
    this.lastFrameId = null;
    this.lastFrameAt = 0;
  }

  /**
   * Entry point (voice or automatic). From IDLE (or after a completed
   * assessment) the only next step is a mandatory full stop.
   */
  requestCrossing(language, now) {
    const at = typeof now === "number" ? now : Date.now();

    this.state = "STOP_REQUIRED";

    return {
      state: this.state,
      speak: templateFor(language, "stop"),
    };
  }

  /**
   * Called on every usable frame. Drives the scan -> assess flow and
   * produces the interaction prompts. Returns null when the machine has
   * nothing to say.
   */
  onFrame(frame, worldState, language, now) {
    const at = typeof now === "number" ? now : Date.now();
    const fresh = frameIsFresh(frame, at);
    const isNew = !this.lastFrameId || frame.frameId !== this.lastFrameId;

    if (fresh && isNew) {
      this.lastFrameId = frame.frameId;
      this.lastFrameAt = at;
    }

    switch (this.state) {
      case "STOP_REQUIRED":
        if (!fresh) return null;
        this.state = "SCAN_LEFT_REQUESTED";
        return {
          state: this.state,
          speak: templateFor(language, "scanLeft"),
        };

      case "SCAN_LEFT_REQUESTED":
        if (!fresh) return null;
        this.state = "WAITING_FOR_LEFT_FRAME";
        return {
          state: this.state,
          speak: templateFor(language, "hold"),
        };

      case "WAITING_FOR_LEFT_FRAME": {
        if (!fresh) return null;
        const side = vehicleSide(worldState);
        if (side) {
          this.state = "DO_NOT_CROSS";
          return {
            state: this.state,
            speak:
              templateFor(language, side === "left" ? "doNotCrossLeft" : "doNotCrossRight"),
          };
        }
        this.state = "SCAN_RIGHT_REQUESTED";
        return {
          state: this.state,
          speak: templateFor(language, "scanRight"),
        };
      }

      case "SCAN_RIGHT_REQUESTED":
        if (!fresh) return null;
        this.state = "WAITING_FOR_RIGHT_FRAME";
        return {
          state: this.state,
          speak: templateFor(language, "hold"),
        };

      case "WAITING_FOR_RIGHT_FRAME": {
        if (!fresh) return null;
        const side = vehicleSide(worldState);
        if (side) {
          this.state = "DO_NOT_CROSS";
          return {
            state: this.state,
            speak:
              templateFor(language, side === "left" ? "doNotCrossLeft" : "doNotCrossRight"),
          };
        }
        this.state = "VEHICLE_ASSESSMENT";
        return {
          state: this.state,
          speak: null,
        };
      }

      case "VEHICLE_ASSESSMENT": {
        /* No vehicle detected in EITHER scanned view. The honest answer is
         * explicit uncertainty — never a clearance claim. */
        this.state = "CROSSING_UNCERTAIN";
        return {
          state: this.state,
          speak: templateFor(language, "uncertain"),
        };
      }

      case "DO_NOT_CROSS":
        return null;

      case "CROSSING_UNCERTAIN":
      default:
        return null;
    }
  }

  /** Voice-facing state label (never interpreted as safety clearance). */
  status() {
    return this.state;
  }
}
