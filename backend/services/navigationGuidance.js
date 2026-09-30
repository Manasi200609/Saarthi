/**
 * Deterministic turn-by-turn navigation guidance.
 *
 * NO LLM. Navigation instructions are pure threshold logic over the
 * NavigationSessionStore's tracking fields. The LLM-based SafetyPriorityEngine
 * stays authoritative for physical-world safety; this engine only voices
 * route progress.
 *
 * Guarantees:
 * - a message is spoken only on a real event: step change, maneuver band
 *   entry (80/40/15 m), arrival, rerouting, reroute result
 * - band messages are deduplicated per (step, band) and reset on reroute
 * - a minimum interval separates ordinary announcements; event messages
 *   (arrival, reroute) always win
 * - trilingual via the shared language codes (en/hi/mr)
 */

import { isSupportedLanguage } from "../../shared/languages.js";

export const MANEUVER_BANDS_M = [80, 40, 15];
export const MIN_GUIDANCE_INTERVAL_MS = 3000;

const TEMPLATES = {
  arrived: {
    en: () => "You have arrived.",
    hi: () => "आप पहुँच गए हैं।",
    mr: () => "तुम्ही पोहोचला आहात.",
  },

  recalculating: {
    en: () => "You went off the route. Recalculating.",
    hi: () => "आप रास्ते से हट गए हैं। रास्ता फिर से तय किया जा रहा है।",
    mr: () => "तुम्ही रूटवरून बाहे गेला आहात. रूट पुन्हा तय केला जात आहे.",
  },

  rerouted: {
    en: ({ dist }) => `New route ready. ${dist} remaining.`,
    hi: ({ dist }) => `नया रास्ता तैयार। ${dist} बाकी।`,
    mr: ({ dist }) => `नवीन रूट तयार. ${dist} बाकी.`,
  },

  rerouteFailedRetry: {
    en: () =>
      "I couldn't find a new route yet. Continuing with the current route.",
    hi: () =>
      "मुझे अभी नया रास्ता नहीं मिला। वर्तमान रास्ते पर चलते रहें।",
    mr: () =>
      "मला अजून नवीन रूट सापडला नाही. सध्याच्या रूटवर चालू ठेवा.",
  },

  rerouteFailedFinal: {
    en: () =>
      "I couldn't find a new route. Navigation has stopped. Please ask for a new destination.",
    hi: () =>
      "मुझे नया रास्ता नहीं मिला। नेविगेशन बंद हो गया है। कृपया नया गंतव्य बोलें।",
    mr: () =>
      "मला नवीन रूट सापडला नाही. नेव्हिगेशन बंद झाले आहे. कृपया नवीन गंतव्य सांगा.",
  },

  stepNow: {
    en: ({ instruction }) => instruction,
    hi: ({ instruction }) => instruction,
    mr: ({ instruction }) => instruction,
  },

  nextManeuver: {
    en: ({ dist, instruction }) =>
      `In ${dist}, ${stripEnd(lower(instruction))}.`,
    hi: ({ dist, instruction }) => `${dist} में, ${stripEnd(instruction)}।`,
    mr: ({ dist, instruction }) => `${dist}वर, ${stripEnd(instruction)}.`,
  },

  approachingDestination: {
    en: ({ dist }) => `In ${dist}, you will reach your destination.`,
    hi: ({ dist }) => `${dist} में, आप अपने गंतव्य पर पहुँच जाएँगे।`,
    mr: ({ dist }) => `${dist}वर, तुम्ही तुमच्या गंतव्यापर्यंत पोहोचाल.`,
  },

  continueStraight: {
    en: () => "Continue straight.",
    hi: () => "सीधे चलते रहें।",
    mr: () => "सरळ चालू राहा.",
  },
};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

export function lower(text) {
  const str = String(text ?? "");
  if (str.length === 0) return str;
  return str[0].toLowerCase() + str.slice(1);
}

/**
 * Spoken distance: metres below 1 km, kilometres above (one decimal).
 */
export function spokenDistance(meters) {
  if (typeof meters !== "number" || !Number.isFinite(meters) || meters < 0) {
    return "an unknown distance";
  }
  if (meters < 1000) {
    return `${Math.max(1, Math.round(meters))} metres`;
  }
  return `${(meters / 1000).toFixed(1)} kilometres`;
}

/** Strip trailing sentence punctuation so composed templates never double it. */
function stripEnd(text) {
  return String(text ?? "").replace(/[.।]+$/, "");
}

function templateFor(language, key) {
  const table = TEMPLATES[key];
  if (!table) return null;
  const lang = isSupportedLanguage(language) ? language : "en";
  return table[lang] || table.en;
}


/* -------------------------------------------------------------------------- */
/* NavigationGuidanceEngine — engine class                                     */
/* -------------------------------------------------------------------------- */

export class NavigationGuidanceEngine {
  constructor(options = {}) {
    this.minIntervalMs =
      typeof options.minIntervalMs === "number" &&
      options.minIntervalMs >= 0
        ? options.minIntervalMs
        : MIN_GUIDANCE_INTERVAL_MS;

    this.reset();
  }

  reset() {
    this._spokenBands = new Set();
    this._lastStep = null;
    this._lastSpokenAt = 0;
    this._lastKey = null;
  }

  /* ------------------------- event handlers --------------------------- */

  onTracking(tracking, language, now) {
    const at = typeof now === "number" ? now : Date.now();
    const lang = isSupportedLanguage(language) ? language : "en";

    const step = tracking.currentStep;
    const distance = tracking.distanceToNextM;

    if (tracking.arrived === true) {
      return this._speak(
        "arrival",
        templateFor(lang, "arrived")(undefined),
        "GUIDANCE",
        at,
      );
    }

    if (typeof step !== "number" || step < 0) {
      return { speak: false, message: null, priority: null, reason: "no-step" };
    }

    /* Step changed -> announce the new current instruction once. */
    if (this._lastStep !== null && step !== this._lastStep) {
      const instruction =
        tracking.currentInstruction ||
        templateFor(lang, "continueStraight")(undefined);

      this._lastStep = step;

      return this._speak(
        "step:" + step,
        templateFor(lang, "stepNow")({ instruction }),
        "GUIDANCE",
        at,
      );
    }

    this._lastStep = step;

    if (typeof distance !== "number" || !Number.isFinite(distance)) {
      return { speak: false, message: null, priority: null, reason: "no-distance" };
    }

    /* Maneuver band entry for the CURRENT step. */
    for (const band of MANEUVER_BANDS_M) {
      const key = "band:" + step + ":" + band;

      if (distance <= band && !this._spokenBands.has(key)) {
        this._spokenBands.add(key);

        const isLast = tracking.nextStep === -1;
        const instruction =
          tracking.nextInstruction ||
          templateFor(lang, "continueStraight")(undefined);

        const message = isLast
          ? templateFor(lang, "approachingDestination")({
              dist: spokenDistance(distance),
            })
          : templateFor(lang, "nextManeuver")({
              dist: spokenDistance(distance),
              instruction,
            });

        return this._speak(key, message, "GUIDANCE", at);
      }
    }

    return { speak: false, message: null, priority: null, reason: "no-event" };
  }

  onStepChange(step, instruction, language, now) {
    const at = typeof now === "number" ? now : Date.now();
    const lang = isSupportedLanguage(language) ? language : "en";

    const safeInstruction =
      instruction || templateFor(lang, "continueStraight")(undefined);

    const key = "step:" + step;

    if (key === this._lastKey) {
      return { speak: false, message: null, priority: null, reason: "duplicate" };
    }

    if (at - this._lastSpokenAt < this.minIntervalMs) {
      return { speak: false, message: null, priority: null, reason: "interval" };
    }

    this._lastStep = step;

    return this._speak(key, safeInstruction, "GUIDANCE", at);
  }

  onOffRoute(language, now) {
    const at = typeof now === "number" ? now : Date.now();
    const lang = isSupportedLanguage(language) ? language : "en";

    /* Off-route transitions are event-critical: never swallowed by the
     * ordinary guidance interval.
     */
    return this._speak(
      "rerouting:" + at,
      templateFor(lang, "recalculating")(undefined),
      "GUIDANCE",
      at,
      true,
    );
  }

  onRerouted(remainingMeters, language, now) {
    const at = typeof now === "number" ? now : Date.now();
    const lang = isSupportedLanguage(language) ? language : "en";

    return this._speak(
      "rerouted:" + at,
      templateFor(lang, "rerouted")({ dist: spokenDistance(remainingMeters) }),
      "GUIDANCE",
      at,
      true,
    );
  }

  onRerouteFailed(retried, language, now) {
    const at = typeof now === "number" ? now : Date.now();
    const lang = isSupportedLanguage(language) ? language : "en";

    const key = retried ? "reroute-fail-final" : "reroute-fail-retry";
    const templateKey = retried
      ? "rerouteFailedFinal"
      : "rerouteFailedRetry";

    return this._speak(
      key,
      templateFor(lang, templateKey)(undefined),
      "CAUTION",
      at,
    );
  }

  onArrival(language, now) {
    const at = typeof now === "number" ? now : Date.now();
    const lang = isSupportedLanguage(language) ? language : "en";

    /* Arrival is a milestone: always announced, never swallowed by the
     * ordinary guidance interval. */
    return this._speak(
      "arrival:" + at,
      templateFor(lang, "arrived")(undefined),
      "GUIDANCE",
      at,
      true,
    );
  }

  /* ------------------------------ core -------------------------------- */

  _speak(key, message, priority, at, force) {
    if (!force && key === this._lastKey && priority !== "CAUTION") {
      return { speak: false, message: null, priority: null, reason: "duplicate" };
    }

    if (
      !force &&
      priority !== "CAUTION" &&
      at - this._lastSpokenAt < this.minIntervalMs &&
      this._lastSpokenAt !== 0
    ) {
      return { speak: false, message: null, priority: null, reason: "interval" };
    }

    this._lastKey = key;
    this._lastSpokenAt = at;

    return { speak: true, message, priority, reason: key };
  }
}

/* -------------------------------------------------------------------------- */
/* Off-route decision (pure threshold logic)                                   */
/* -------------------------------------------------------------------------- */

export const OFF_ROUTE_ENTER_M = 35;
export const OFF_ROUTE_EXIT_M = 20;
export const OFF_ROUTE_COOLDOWN_MS = 30000;

/**
 * Hysteresis: enter off-route beyond ENTER metres, leave only within EXIT
 * metres, and never re-enter within COOLDOWN of the last reroute start.
 */
export function offRouteDecision(prevOffRoute, distanceM, now, lastRerouteAt) {
  if (typeof distanceM !== "number" || !Number.isFinite(distanceM)) {
    return { offRoute: prevOffRoute === true, transition: false };
  }

  const at = typeof now === "number" ? now : Date.now();
  const cooled =
    typeof lastRerouteAt === "number" &&
    at - lastRerouteAt < OFF_ROUTE_COOLDOWN_MS;

  if (!prevOffRoute && distanceM > OFF_ROUTE_ENTER_M) {
    if (cooled) {
      return { offRoute: false, transition: false, suppressed: true };
    }

    return { offRoute: true, transition: true };
  }

  if (prevOffRoute && distanceM <= OFF_ROUTE_EXIT_M) {
    return { offRoute: false, transition: true };
  }

  return { offRoute: prevOffRoute === true, transition: false };
}
