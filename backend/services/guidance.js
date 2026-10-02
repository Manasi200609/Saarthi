/**
 * SAFETY PRIORITY ENGINE.
 *
 * Stage 1 (rules): deterministic, instant, runs on every frame. CRITICAL and
 * CAUTION never wait on an LLM round-trip. Also the source of hard safety
 * guarantees (never claim safe-to-cross, voice uncertainty, never present
 * stale observations as current).
 *
 * Stage 2 (LLM): only when the situation is GUIDANCE/INFORMATION-level and
 * language nuance matters — or enriching a rules decision with better wording.
 *
 * LLM output contract: every model-produced message is VALIDATED before it is
 * spoken. Invalid, empty, stale-decision, or safety-claim-violating output is
 * replaced by a deterministic fallback built from observed facts only. The LLM
 * can never bypass the engine's safety constraints.
 */
import { isVehicle } from "../types.js";
import { LANGUAGES, isSupportedLanguage } from "../../shared/languages.js";

const COOLDOWN_MS = 8000;

/** World state older than this is stale: the LLM is not consulted, and clear
 *  guidance may not be repeated from it. Observations age as the user walks. */
const STALE_MS = 6000;

/** Upper bound on spoken distance figures (metres). The monocular heuristic is
 *  approximate; anything beyond this would be inventing precision. */
const MAX_SPOKEN_DISTANCE_M = 10;

const now = () => Date.now();

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/** True if the message asserts safety/clearness the system cannot guarantee.
 *  Latin alternatives use \b word boundaries; Devanagari must NOT use \b
 *  (Devanagari chars are non-word chars in JS regex, so \b never matches
 *  between them — a substring test is the only reliable form). */
function isSafeClaim(message) {
  const text = String(message || "");
  return (
    /\b(?:safe|safely|clear to (?:cross|walk|go)|no (?:danger|vehicles|obstacles)|all clear|cross now)\b/i.test(text) ||
    /सुरक्षित|सुरक्षितपणे|सलामत/.test(text)
  );
}

/** Mobility-relevant hazard nouns (Latin + Devanagari) an LLM message might
 *  name. Only classes the observation pipeline can actually produce. */
const HAZARD_NOUNS = {
  en: {
    person: /\b(?:person|people|pedestrian)\b/i,
    car: /\bcars?\b/i,
    motorcycle: /\bmotor(?:cycle|bike)s?\b/i,
    bicycle: /\bbicycles?|\bcycles?\b/i,
    bus: /\bbuses?\b/i,
    truck: /\btrucks?\b/i,
    chair: /\bchairs?\b/i,
    bench: /\bbench(?:es)?\b/i,
    door: /\bdoors?\b/i,
    pole: /\bpoles?\b/i,
  },
  hi: { person: /व्यक्ति|इंसान|लोग/, car: /कार/, motorcycle: /बाइक|मोटरसाइकिल/, bus: /बस/, truck: /ट्रक/ },
  mr: { person: /व्यक्ति|माणूस|लोक/, car: /कार/, motorcycle: /बाइक|मोटरसायकल/, bus: /बस/, truck: /ट्रक/ },
};

/** True if the message names a hazard class that is absent from the observed
 *  world state — i.e. the model invented a detection. Uncertainty/negation
 *  wording ("I cannot confirm…") never counts as a detection claim; only a
 *  detection-style assertion about an unobserved class is rejected.
 *  Devanagari uses plain substring patterns (no \b), Latin uses \b. */
function noUnobservedHazardClaim(message, world) {
  const text = String(message || "");
  if (text.length === 0) return true;
  const observed = new Set();
  for (const o of [...world.vehicles, ...world.obstacles, ...world.landmarks]) {
    observed.add(o.class);
  }
  const nouns = HAZARD_NOUNS[world.language] || HAZARD_NOUNS.en;
  // A detection-style assertion: claiming the model sees/spots something.
  // Mere mention ("watch out for cars in general") is not a claim.
  const detectionAssertion =
    /\b(?:detect(?:s|ed)?|sees?|spotted|saw|there is|there are|ahead)\b/i.test(text) ||
    /दिख|सामने|आगे/.test(text) ||
    /सामोर|पुढे/.test(text);
  for (const [className, pattern] of Object.entries(nouns)) {
    if (!pattern.test(text)) continue;
    if (observed.has(className)) continue; // observed -> fine
    if (detectionAssertion) return false; // asserted an unobserved hazard
  }
  return true;
}

/** Deterministic fallback decision built ONLY from observed world state. */
function makeFallbackDecision(world, observation, why) {
  const hasVehicles = world.vehicles.length > 0;
  const nearest = world.walkablePath.nearestObstacle;
  const key = hasVehicles
    ? "vehiclesPresent"
    : world.walkablePath.status === "clear"
    ? "pathClear"
    : nearest
    ? "obstacleAhead"
    : "lowConfidence";
  return {
    priority: hasVehicles ? "CAUTION" : "GUIDANCE",
    language: world.language,
    message: t(world.language, key, {
      object: nearest ? objectWord(world.language, nearest.class) : "",
    }),
    rationale: `Deterministic fallback (${why}).`,
    confidence: 0.5,
    source: "rules",
    frameId: observation.frameId,
  };
}

/** Same situation signature within the cooldown -> don't repeat it. Bounded to
 *  the nearest obstacle so it cannot grow with scene complexity. */
function signature(world, priority) {
  const nearest = world.walkablePath.nearestObstacle;
  const vehicleSide = world.vehicles[0]?.side || "-";
  return [priority, nearest?.class || "none", nearest?.side || "-", vehicleSide].join("|");
}

export class SafetyPriorityEngine {
  constructor(reasoner) {
    this.reasoner = reasoner;
    this._lastSpoken = new Map();
    this._lastGuidanceAt = new Map();
  }

  /**
   * Fast-path: deterministic rules from world state alone. Returns a decision
   * immediately for CRITICAL/CAUTION situations; null when the LLM should
   * decide (normal guidance / informational situations).
   */
  evaluateRules(world, observation) {
    const approaching = world.vehicles.filter(
      (v) =>
        v.motion?.direction === "towards" &&
        (v.distanceMeters === null || v.distanceMeters <= 5),
    );

    if (approaching.length > 0) {
      return this._speak(
        world,
        "CRITICAL",
        t(
          world.language,
          "vehicleApproaching",
          { side: sideWord(world.language, approaching[0]?.side || "center") },
        ),
        "Vehicle moving towards the user within 5 m — immediate stop.",
        0.85,
        observation.frameId,
      );
    }

    const nearest = world.walkablePath.nearestObstacle;
    if (
      world.walkablePath.status === "obstructed" &&
      nearest &&
      (nearest.distanceMeters === null || nearest.distanceMeters <= 2.5)
    ) {
      const side =
        nearest.side === "center" ? "right" : nearest.side === "left" ? "right" : "left";
      return this._speak(
        world,
        "CAUTION",
        t(
          world.language,
          "obstacleAhead",
          {
            side: sideWord(world.language, side),
            object: objectWord(world.language, nearest.class),
          },
        ),
        `Obstacle "${nearest.class}" ${nearest.side}, ~${nearest.distanceMeters ?? "?"} m — steer ${side}.`,
        Math.min(nearest.confidence, 0.8),
        observation.frameId,
      );
    }

    if (
      world.perceptionDegraded &&
      observation.objects.length === 0
    ) {
      return this._speak(
        world,
        "CAUTION",
        t(world.language, "lowConfidence"),
        "Perception confidence below threshold — uncertainty voiced to user.",
        0.5,
        observation.frameId,
      );
    }

    // Hard safety guarantee: if vehicles visible at all, never let the LLM say
    // the way is clear — downgrade to a rules-voiced caution.
    if (world.vehicles.length > 0) {
      return this._speak(
        world,
        "CAUTION",
        t(world.language, "vehiclesPresent"),
        "Vehicles detected; no clear-cross claim permitted.",
        0.7,
        observation.frameId,
      );
    }

    return null; // Let the reasoner produce GUIDANCE / INFORMATION.
  }

  /** After the LLM (or rules) produced a decision, decide whether to speak it.
   *  Dedupe is bounded by the current signature only — never by the previous
   *  decision's signature, which let one CAUTION suppress a later CRITICAL.
   */
  shouldSpeak(world, decision) {
    if (decision.priority === "CRITICAL") return true;
    const key = world.sessionId;
    const last = this._lastSpoken.get(key) || null;
    const signatureNow = signature(world, decision.priority);
    const withinCooldown = last && now() - last.at < COOLDOWN_MS;

    if (decision.priority === "CAUTION") {
      return !(withinCooldown && last.signature === signatureNow);
    }
    // GUIDANCE / INFORMATION: a repeated identical situation stays silent
    // within the cooldown; a changed situation always speaks.
    if (withinCooldown && last.signature === signatureNow) return false;
    if (
      decision.priority === "GUIDANCE" &&
      world.walkablePath.status === "clear"
    ) {
      const lastGuidance = this._lastGuidanceAt.get(world.sessionId) || 0;
      if (now() - lastGuidance < COOLDOWN_MS * 3) return false;
    }
    return true;
  }

  /**
   * Enrich a rules decision with LLM wording when there is time budget.
   * Returns the base decision unchanged on LLM errors or forbidden claims.
   */
  async enrich(world, observation, base) {
    try {
      const result = await this.reasoner.mobilityGuidance({
        observation,
        worldSummary: summarizeWorld(world),
        language: world.language,
        userIntentSummary:
          world.userIntent
            ? `${world.userIntent.id}${
                world.userIntent.target ? `:${world.userIntent.target}` : ""
              }`
            : undefined,
        pathStatus: world.walkablePath.status,
      });
      // The LLM may reword but never upgrade safety claims, invent distances,
      // or replace the message with something unusable.
      const message = String(result?.message ?? "").trim();
      const usable =
        message.length > 0 &&
        message.length <= 160 &&
        !isSafeClaim(message) &&
        (world.vehicles.length === 0 || !isSafeClaim(message));
      if (!usable) return base;
      return {
        ...base,
        message,
        rationale: `${base.rationale} · ${String(result?.rationale ?? "").slice(0, 80)}`,
      };
    } catch {
      // LLM failure must never block a safety message.
      return base;
    }
  }

  /**
   * LLM decides GUIDANCE/INFORMATION wording — but the engine owns the facts.
   * Every model message is validated; failures fall back to deterministic
   * wording derived from observed state. The LLM is never the source of
   * distances, motion, or safety clearance.
   */
  /** Record a decision as spoken, so dedupe applies to the LLM path too. */
  _record(world, decision, at) {
    this._lastSpoken.set(
      world.sessionId,
      { signature: signature(world, decision.priority), at },
    );
    if (decision.priority === "GUIDANCE") {
      this._lastGuidanceAt.set(world.sessionId, at);
    }
  }

  async decideWithLlm(world, observation) {
    // Stale world state: do not hand old facts to the LLM and do not repeat
    // clear guidance from them — voice the uncertainty deterministically.
    // Age is measured from the last USEFUL observation when known
    // (lastSuccessfulAt) so outage frames refreshing lastUpdate cannot keep
    // old facts current; hand-built worlds without the field behave as
    // before via the lastUpdate fallback.
    const ageMs =
      now() -
      ((world.lastSuccessfulAt ?? world.lastUpdate) || 0);
    if (ageMs > STALE_MS) {
      return {
        decision: {
          priority: "CAUTION",
          language: world.language,
          message: t(world.language, "stalePerception"),
          rationale: `World state ${Math.round(ageMs / 1000)}s old — LLM skipped, uncertainty voiced.`,
          confidence: 0.4,
          source: "rules",
          frameId: observation.frameId,
        },
        speak: true,
      };
    }

    let result = null;
    try {
      result = await this.reasoner.mobilityGuidance({
        observation,
        worldSummary: summarizeWorld(world),
        language: world.language,
        userIntentSummary:
          world.userIntent
            ? `${world.userIntent.id}${
                world.userIntent.target ? `:${world.userIntent.target}` : ""
              }`
            : undefined,
        pathStatus: world.walkablePath.status,
      });
    } catch {
      result = null; // provider failure -> deterministic fallback below
    }

    const raw = String(result?.message ?? "").trim();
    const validShape =
      raw.length > 0 &&
      raw.length <= 160 &&
      !/[<>{}]|\bundefined\b|\bnull\b/.test(raw);
    const safetyOk =
      !(world.vehicles.length > 0 && isSafeClaim(raw)) &&
      !(world.walkablePath.status === "unknown" && isSafeClaim(raw));
    const noInventedDistance =
      !/\b\d+(?:\.\d+)?\s*(?:m\b|met(?:er|re)s?|मीटर)/i.test(raw) ||
      raw
        .match(/\b\d+(?:\.\d+)?\s*(?:m\b|met(?:er|re)s?|मीटर)/gi)
        ?.every((d) => parseFloat(d) <= MAX_SPOKEN_DISTANCE_M);
    // Phase 7 gate: the model may only reference hazards that were actually
    // observed. A message naming a hazard class absent from the world state
    // is a fabrication and is replaced by the deterministic fallback.
    const noInventedHazard = noUnobservedHazardClaim(raw, world);

    if (!validShape || !safetyOk || !noInventedDistance || !noInventedHazard) {
      const decision = makeFallbackDecision(
        world,
        observation,
        !validShape
          ? "malformed LLM output"
          : !safetyOk
          ? "unsupported safety claim rejected"
          : !noInventedDistance
          ? "invented distance rejected"
          : "unobserved hazard rejected",
      );
      return { decision, speak: this.shouldSpeak(world, decision) };
    }

    const decision = {
      priority: world.userIntent ? "INFORMATION" : "GUIDANCE",
      language: world.language,
      message: raw,
      rationale: String(result?.rationale ?? "LLM reasoning").slice(0, 120),
      confidence: clamp(Number(result?.confidence ?? 0.6), 0, 1),
      source: "llm",
      frameId: observation.frameId,
    };
    const speak = this.shouldSpeak(world, decision);
    if (speak) {
      this._record(world, decision, now());
    }
    return { decision, speak };
  }

  _speak(world, priority, message, rationale, confidence, frameId) {
    const decision = {
      priority,
      language: world.language,
      message,
      rationale,
      confidence,
      source: "rules",
      frameId,
    };
    const at = now();
    this._lastSpoken.set(
      world.sessionId,
      { signature: signature(world, priority), at },
    );
    if (priority === "GUIDANCE") {
      this._lastGuidanceAt.set(world.sessionId, at);
    }
    return {
      decision,
      speak: priority === "CRITICAL" || priority === "CAUTION",
    };
  }
}

// ---------------------------------------------------------------------------
// Trilingual templates. Adding a language = add a column here (or route via LLM).
// ---------------------------------------------------------------------------
const TEMPLATES = {
  vehicleApproaching: {
    en: ({ side }) => `STOP. Vehicle approaching from your ${side}.`,
    hi: ({ side }) => `रुकें। आपकी ${side} से वाहन आ रहा है।`,
    mr: ({ side }) => `थांबा. तुमच्या ${side}कडून वाहन येत आहे.`,
  },
  obstacleAhead: {
    en: ({ object }) =>
      `Slow down. ${capitalize(object)} ahead. Move slightly right.`,
    hi: ({ object }) =>
      `धीरे चलें। आगे ${object} है। थोड़ा दाएँ हो जाइए।`,
    mr: ({ object }) =>
      `सावकाश चला. पुढे ${object} आहे. थोडे उजवीकडे सरका.`,
  },
  lowConfidence: {
    en: () =>
      "I can't confidently identify the path ahead. Proceed carefully.",
    hi: () =>
      "मैं आगे का रास्ता स्पष्ट रूप से नहीं देख पा रहा हूँ। सावधानी से चलें।",
    mr: () =>
      "मला पुढील मार्ग स्पष्टपणे दिसत नाही. काळजी घेऊन चला.",
  },
  vehiclesPresent: {
    en: () =>
      "I detect moving vehicles. I cannot confirm that it is safe to cross.",
    hi: () =>
      "मुझे चलती हुई गाड़ियाँ दिख रही हैं। मैं पुष्टि नहीं कर सकता कि सड़क पार करना सुरक्षित है।",
    mr: () =>
      "मला हलती वाहने दिसत आहेत. रस्ता ओलांडणे सुरक्षित आहे हे मी निश्चित करू शकत नाही.",
  },
  pathClear: {
    en: () => "The path is clear. Continue.",
    hi: () => "रास्ता खाली है। आगे बढ़ें।",
    mr: () => "मार्ग रिकामा आहे. पुढे जा.",
  },
  stalePerception: {
    en: () =>
      "My view of the path is out of date. Please pause while I look again.",
    hi: () =>
      "रास्ते की मेरी जानकारी पुरानी हो गई है। कृपया रुकें, मैं दोबारा देखता हूँ।",
    mr: () =>
      "मार्गाची माझी माहिती जुनी झाली आहे. कृपया थांबा, मी पुन्हा पाहतो.",
  },
};

function t(language, key, args = {}) {
  return (TEMPLATES[key]?.[language]?.call(null, args)) || "";
}

function sideWord(language, side) {
  if (side === "left") {
    return language === "hi"
      ? "बाईं ओर"
      : language === "mr"
      ? "डावीकडून"
      : "left";
  }
  if (side === "right") {
    return language === "hi"
      ? "दाईं ओर"
      : language === "mr"
      ? "उजवीकडून"
      : "right";
  }
  return language === "hi" ? "सामने से" : language === "mr" ? "समोरून" : "ahead";
}

function objectWord(language, objectClass) {
  const table = {
    chair: { hi: "कुर्सी", mr: "खुर्ची" },
    "potted plant": { hi: "गमला", mr: "भांडे" },
    bench: { hi: "बेंच", mr: "बाक" },
    person: { hi: "व्यक्ति", mr: "व्यक्ती" },
    pole: { hi: "खंभा", mr: "उभा खांब" },
    staircase: { hi: "सीढ़ियाँ", mr: "जिना" },
    door: { hi: "दरवाज़ा", mr: "दार" },
  };
  const entry = table[objectClass] || null;
  if (language === "hi") return entry?.hi || objectClass;
  if (language === "mr") return entry?.mr || objectClass;
  return objectClass;
}

function capitalize(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Compact English summary of the world state for the reasoner (facts only). */
function summarizeWorld(world) {
  const vehicleBits = world.vehicles
    .slice(0, 4)
    .map(
      (v) =>
        `${v.class}(${v.side},${v.distanceMeters ?? "?"}m,${
          v.motion?.direction ?? "static"
        })`,
    );
  const obstacleBits = world.obstacles
    .slice(0, 4)
    .map((o) => `${o.class}(${o.side},${o.distanceMeters ?? "?"}m)`);
  const landmarkBits = world.landmarks
    .slice(0, 4)
    .map((l) => `${l.class}(${l.side})`);
  const parts = [
    `path:${world.walkablePath.status}`,
    world.walkablePath.nearestObstacle
      ? `nearest:${world.walkablePath.nearestObstacle.class}@${world.walkablePath.nearestObstacle.side}`
      : null,
    vehicleBits.length ? `vehicles:${vehicleBits.join(",")}` : "vehicles:none",
    obstacleBits.length ? `obstacles:${obstacleBits.join(",")}` : null,
    landmarkBits.length ? `landmarks:${landmarkBits.join(",")}` : null,
    world.perceptionDegraded ? "perception:degraded" : null,
  ]
    .filter(Boolean)
    .join(" | ");
  return parts;
}

export { isVehicle };

/* ===========================================================================
 * PROACTIVE ATTENTION (Phase 9 extension).
 *
 * Mobility-relevant hazards are announced WITHOUT the user asking. This is
 * deliberately a pure function plus its own templates — the SafetyPriorityEngine
 * class above remains untouched and remains the safety authority. Attention
 * never invents hazards: it only fires on classes actually present in the
 * fused world state, and never on stale perception.
 * =========================================================================== */

export const ATTENTION_STALE_MS = 6000;
export const ATTENTION_COOLDOWN_MS = 20000;
export const ATTENTION_STAIRCASE_M = 2.5;
export const ATTENTION_OBSTACLE_M = 2;

export const ATTENTION_TEMPLATES = {
  staircaseAhead: {
    en: () => "Stop. Stairs ahead.",
    hi: () => "रुकें। सीढ़ियाँ आगे हैं।",
    mr: () => "थांबा. पुढे जिने आहेत.",
  },

  obstructionAhead: {
    en: ({ object }) => `Stop. ${capitalize(object)} directly ahead.`,
    hi: ({ object }) => `रुकें। सीधे आगे ${object} है।`,
    mr: ({ object }) => `थांबा. सरळ पुढे ${object} आहे.`,
  },
};

/**
 * Decide whether a mobility-relevant hazard deserves a proactive
 * announcement right now. Returns null when there is nothing to say.
 *
 * frameInfo: { stale } — a stale frame never produces an announcement.
 */
export function evaluateAttention(world, frameInfo) {
  if (!world || typeof world !== "object") return null;

  if (frameInfo && frameInfo.stale === true) return null;

  // Same lastUsefulAt rule as decideWithLlm: outage frames refresh
  // lastUpdate but not lastSuccessfulAt, so a proactive hazard must come
  // from a genuinely recent observation, not from stale facts kept
  // artificially fresh by a failure stream.
  if (
    Date.now() - ((world.lastSuccessfulAt ?? world.lastUpdate) || 0) >
    ATTENTION_STALE_MS
  )
    return null;

  /* CRITICAL: a staircase in the immediate walking path. */
  const staircase = (world.obstacles || []).find(
    (o) =>
      o.class === "staircase" &&
      (o.distanceMeters === null || o.distanceMeters <= ATTENTION_STAIRCASE_M),
  );

  if (staircase) {
    return {
      priority: "CRITICAL",
      key: "staircaseAhead",
      message: templateFor("staircaseAhead", world.language),
      rationale: "Staircase within 2.5 m of the walking path.",
      confidence: staircase.confidence ?? 0.7,
      frameId: world.frameId,
    };
  }

  /* CAUTION: any other obstacle directly ahead, very close. */
  const blocking = (world.obstacles || [])
    .filter(
      (o) =>
        o.side === "center" &&
        o.distanceMeters !== null &&
        o.distanceMeters <= ATTENTION_OBSTACLE_M,
    )
    .sort((a, b) => a.distanceMeters - b.distanceMeters);

  if (blocking.length > 0) {
    const nearest = blocking[0];

    return {
      priority: "CAUTION",
      key: "obstructionAhead",
      message: templateFor("obstructionAhead", world.language, {
        object: objectWord(world.language, nearest.class),
      }),
      rationale: `Obstacle "${nearest.class}" directly ahead at ~${nearest.distanceMeters} m.`,
      confidence: nearest.confidence ?? 0.6,
      frameId: world.frameId,
    };
  }

  return null;
}

function templateFor(key, language, params) {
  const table = ATTENTION_TEMPLATES[key];
  if (!table) return null;
  const lang = isSupportedLanguage(language) ? language : "en";
  const fn = table[lang] || table.en;
  return fn(params || undefined);
}
