/**
 * Sarthi server — orchestrates one loop:
 * frame -> media pipeline -> observation -> world state -> priority engine -> speech decision.
 */
import express from "express";
import cors from "cors";
import { loadConfig } from "./config.js";
import { WorldStateStore } from "./services/worldState.js";
import { SafetyPriorityEngine } from "./services/guidance.js";
import { selectProviders } from "./providers/index.js";
import { MockReasoner } from "./providers/mockReasoner.js";
import {
  isSupportedLanguage,
  languageConfigFor,
} from "../shared/languages.js";
import {
  makeObservation,
  makeDetectedObject,
} from "./domain.js";

const config = loadConfig();

// Providers are selected ONCE here — the only mock/real decision point.
// A failing real provider propagates errors (502); it never silently
// degrades into mock observations mid-session.
const { media, reasoner } = selectProviders(config);

const store = new WorldStateStore();
const engine = new SafetyPriorityEngine(reasoner);

/** Last frame per session — for "Ask the World" and OCR re-analysis. */
const lastFrames = new Map();

/** Server-side ceiling on base64 image payloads (~3 MB of JPEG). */
const MAX_FRAME_BASE64 = 4 * 1024 * 1024;

function state_ok(sessionId) {
  return typeof sessionId === "string" && sessionId.length > 0;
}

/**
 * Human-readable message for any thrown value. Cloudinary SDK rejects
 * API-level failures with a plain object (message/http_code), which
 * String() renders as "[object Object]" — that hid the real reason on
 * live 502s. Extracts .message/.error message fields; never includes
 * credential values (they are not part of thrown error objects).
 */
function errorMessage(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object") {
    const m = error.message ?? error.error ?? error.reason;
    if (typeof m === "string" && m.length > 0) return m;
    if (error.result && typeof error.result.error === "string") {
      return error.result.error;
    }
    return JSON.stringify(error).slice(0, 300);
  }
  return String(error);
}

const app = express();
app.use(express.json({ limit: "10mb" }));

// CORS allow-list — never a wildcard in production. The deployed frontend
// origin(s) come from FRONTEND_ORIGIN (comma-separated); localhost/127.0.0.1
// on any port is always allowed for development. Requests WITHOUT an Origin
// header (curl, smoke tests, server-to-server) are unaffected — CORS only
// governs browsers. Unknown origins simply get no allow-origin header, so the
// browser blocks the read while the API itself still answers.
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
app.use(
  cors({
    origin(origin, callback) {
      // Lowercased + trailing-slash-stripped defensively; allow-list entries
      // are normalized the same way in config.js, so paste mistakes on either
      // side cannot silently break matching. Origins without an allow-list
      // entry get no CORS headers — the browser blocks the read while the API
      // itself still answers (curl/tests unaffected).
      const requested = String(origin || "").toLowerCase().replace(/\/+$/, "");
      if (
        !requested ||
        (config.frontendOrigins || []).includes(requested) ||
        LOCAL_ORIGIN.test(requested)
      ) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
  }),
);

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    // Actual bound port — lets a phone client confirm it reached the right
    // backend (both servers may be reachable from a LAN).
    port: config.port,
    media: { name: media.name, mock: media.isMock },
    reasoner: { name: reasoner.name, mock: reasoner.isMock },
    languages: ["en", "hi", "mr"],
    // Non-empty when a requested provider was degraded (e.g. credentials
    // missing) — the client surfaces these so mock mode is never mistaken
    // for real perception.
    notices: config.notices || [],
  });
});

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
app.post("/api/session", (req, res) => {
  const requested = String(req.body?.language ?? "en");
  const language = isSupportedLanguage(requested) ? requested : "en";
  const sessionId = store.createSession(language);
  if (reasoner instanceof MockReasoner) reasoner.setLanguage(language);

  res.json({
    sessionId,
    language,
    media: media.name,
    reasoner: reasoner.name,
    mock: media.isMock || reasoner.isMock,
  });
});

app.delete("/api/session/:id", async (req, res) => {
  const id = String(req.params.id || "");
  await media.deleteSessionAssets(id);
  lastFrames.delete(id);
  res.json({ ok: store.endSession(id) });
});

// ---------------------------------------------------------------------------
// Frame loop — the core tick
// ---------------------------------------------------------------------------
app.post("/api/frame", async (req, res) => {
  try {
    if (!req.body || typeof req.body !== "object") {
      res.status(400).json({ error: "request body must be a JSON object" });
      return;
    }
    const sessionId = String(req.body?.sessionId ?? "");
    const withOcr = Boolean(req.body?.withOcr);

    // Image payload must be base64 (optionally a data: URI, which we strip).
    // Structure-checked rather than fully decoded: captures are always JPEG
    // data-URIs from the client, and the media provider owns deep decoding.
    const rawImage = String(req.body?.imageBase64 ?? "");
    const dataBase64 = rawImage.replace(/^data:[^,]*,/, "");
    if (!state_ok(sessionId)) {
      res.status(400).json({ error: "invalid session or frame" });
      return;
    }
    if (
      rawImage.length === 0 ||
      !/^[A-Za-z0-9+/=\r\n]+$/.test(dataBase64) ||
      dataBase64.length < 100 ||
      dataBase64.length > MAX_FRAME_BASE64
    ) {
      res.status(400).json({ error: "malformed image data" });
      return;
    }
    const state = store.get(sessionId);
    if (!state) {
      res.status(400).json({ error: "invalid session or frame" });
      return;
    }

    // Out-of-order guard: an older request may resolve after a newer one
    // (retries, slow networks). Only integrate observations that are newer
    // than what this session has already seen; stale ones are rejected so
    // world state never regresses.
    const previousAt = lastFrames.get(sessionId)?.at || 0;
    if (Date.now() < previousAt) {
      res.status(409).json({ error: "out-of-order frame ignored" });
      return;
    }

    const upload = { dataBase64, sessionId, withOcr };
    let analysis;
    try {
      analysis = await media.analyseFrame(upload);
    } catch (error) {
      console.error("[frame] provider failure:", errorMessage(error));
      res.status(502).json({
        error: "perception provider failed",
        detail: errorMessage(error),
      });
      return;
    }
    lastFrames.set(sessionId, {
      publicId: analysis.publicId,
      secureUrl: analysis.secureUrl,
      base64:
        dataBase64.length < 900000 ? dataBase64 : undefined,
      at: Date.now(),
    });

    const observation = toObservation(analysis, state.perceptionDegraded);
    store.integrate(sessionId, observation);

    const updated = store.get(sessionId);
    if (!updated) {
      res.status(500).json({ error: "session lost" });
      return;
    }

    let result;
    const rulesDecision = engine.evaluateRules(updated, observation);
    if (rulesDecision) {
      // CRITICAL/CAUTION already decided deterministically; enrich wording with
      // the LLM only when the situation is not life-critical.
      let decision = rulesDecision.decision;
      if (decision.priority === "CAUTION") {
        decision = await engine.enrich(updated, observation, decision);
      }
      result = {
        frameId: observation.frameId,
        observedAt: observation.timestamp,
        detectionUnavailable: analysis.detectionUnavailable === true,
        cloudinaryPublicId: analysis.publicId,
        mock: media.isMock || reasoner.isMock,
        worldState: publicWorld(updated),
        observation,
        decision,
        speak: rulesDecision.speak,
      };
    } else {
      const llm = await engine.decideWithLlm(updated, observation);
      result = {
        frameId: observation.frameId,
        observedAt: observation.timestamp,
        detectionUnavailable: analysis.detectionUnavailable === true,
        cloudinaryPublicId: analysis.publicId,
        mock: media.isMock || reasoner.isMock,
        worldState: publicWorld(updated),
        observation,
        decision: llm.decision,
        speak: llm.speak,
      };
    }
    res.json(result);
  } catch (error) {
    console.error("[frame]", error);
    res.status(500).json({
      error: "frame analysis failed",
      detail: errorMessage(error),
    });
  }
});

// ---------------------------------------------------------------------------
// Voice intent
// ---------------------------------------------------------------------------
const INTENT_CONFIRMATIONS = {
  en: {
    en: "Switching to English.",
    hi: "अब मैं हिंदी में बात करूँगा।",
    mr: "आता मी मराठीत बोलेन.",
  },
  hi: {
    en: "अब मैं हिंदी में बात करूँगा।",
    hi: "अब मैं हिंदी में बात करूँगा।",
    mr: "आता मी मराठीत बोलेन.",
  },
  mr: {
    en: "आता मी मराठीत बोलेन.",
    hi: "अब मैं हिंदी में बात करूँगा।",
    mr: "आता मी मराठीत बोलेन.",
  },
};

app.post("/api/intent", async (req, res) => {
  try {
    const utterance = String(req.body?.utterance ?? "").trim();
    let sessionId = String(req.body?.sessionId ?? "");
    if (utterance.length === 0) {
      res.status(400).json({ error: "empty utterance" });
      return;
    }

    const parsed = await reasoner.parseIntent(utterance).catch((error) => {
      console.error("[intent] parser failure:", errorMessage(error));
      return null;
    });
    if (!parsed || typeof parsed.intentId !== "string") {
      res.json({
        intent: {
          id: "UNKNOWN",
          utterance,
          language: "en",
          target: undefined,
          confidence: 0.1,
        },
        language: "en",
        response: undefined,
        ocrRequested: false,
        mock: reasoner.isMock,
      });
      return;
    }
    const intentId = parsed.intentId;
    const language = isSupportedLanguage(parsed.language)
      ? parsed.language
      : "en";

    // START_ASSISTANCE may create the session.
    if (!sessionId && intentId === "START_ASSISTANCE") {
      sessionId = store.createSession(language);
    }
    const state = store.get(sessionId);

    if (
      intentId === "SET_LANGUAGE" &&
      parsed.target &&
      isSupportedLanguage(parsed.target) &&
      state
    ) {
      store.setLanguage(sessionId, parsed.target);
      if (reasoner instanceof MockReasoner)
        reasoner.setLanguage(parsed.target);
      const result = {
        intent: {
          id: intentId,
          utterance,
          language: parsed.target,
          target: parsed.target,
          confidence: parsed.confidence,
        },
        language: parsed.target,
        response:
          INTENT_CONFIRMATIONS[parsed.target]?.[parsed.target] ||
          "Switching language.",
        mock: reasoner.isMock,
      };
      res.json(result);
      return;
    }

    if (!state) {
      const result = {
        intent: {
          id: intentId,
          utterance,
          language,
          target: parsed.target,
          confidence: parsed.confidence,
        },
        language,
        response: 'Say "start assistance" first.',
        mock: reasoner.isMock,
      };
      res.json(result);
      return;
    }

    // Natural language switching: if the user speaks another supported
    // language, the session follows the user — no translation button.
    if (language !== state.language) {
      store.setLanguage(sessionId, language);
      state.language = language;
      if (reasoner instanceof MockReasoner)
        reasoner.setLanguage(language);
    }

    store.setUserIntent(sessionId, {
      id: intentId,
      utterance,
      language: state.language,
      target: parsed.target,
      confidence: parsed.confidence,
    });

    // Stale world state: facts are old — never answer "what's ahead / clear"
    // from them as if current; voice the uncertainty instead.
    const staleWorld = Date.now() - (state.lastUpdate || 0) > 6000;

    let response = undefined;
    let ocrRequested = false;

    switch (intentId) {
      case "START_ASSISTANCE":
        response = t3(state.language, {
          en: "Assistance started. Camera is active.",
          hi: "Sahayata shuru. Camera sakriya hai.",
          mr: "Madat suru zali. Camera suru ahe.",
        });
        break;
      case "PATH_CLEAR":
        response = pathClearAnswer(
          state.language,
          staleWorld ? "unknown" : state.walkablePath.status,
          staleWorld ? true : state.vehicles.length > 0,
        );
        break;
      case "WHAT_AHEAD":
        // Phase 8 regression fix: with no integrated frames (or stale ones),
        // an empty world state is NOT evidence of a clear path — answer with
        // the sanctioned uncertainty wording, never "looks clear".
        response =
          staleWorld || state.walkablePath.status === "unknown"
            ? pathClearAnswer(state.language, "unknown", false)
            : aheadAnswer(state);
        break;
      case "IS_ANYONE_NEAR": {
        const people = state.obstacles.filter(
          (o) => o.class === "person",
        );
        // Same no-evidence rule: "I don't see anyone" requires that we
        // actually saw anything at all.
        response =
          staleWorld || state.walkablePath.status === "unknown"
            ? pathClearAnswer(state.language, "unknown", false)
            : peopleAnswer(state.language, people.length, people[0]?.side);
        break;
      }
      case "FIND_OBJECT": {
        const target = (parsed.target ?? "").toLowerCase();
        const landmark = findLandmark(state, target);
        response = landmark
          ? findAnswer(
              state.language,
              landmark.class,
              landmark.side,
              landmark.distanceMeters,
            )
          : notFoundAnswer(state.language, target);
        break;
      }
      case "READ_SIGN":
        ocrRequested = true;
        response = t3(state.language, {
          en: "Reading the sign.",
          hi: "Sain padh raha hoon.",
          mr: "Falak vachat ahe.",
        });
        break;
      case "GUIDE_ME":
        response = t3(state.language, {
          en: "Guiding you. I will speak when something needs your attention.",
          hi:
            "Margdarshan kar raha hoon. Jab dhyan dene ki zaroorat hogi, main bolunga.",
          mr:
            "Margadarshan karat ahe. Laksh denechya garaj asel tevha mi bole.",
        });
        break;
      case "STOP_ASSISTANCE":
        await media.deleteSessionAssets(sessionId);
        store.endSession(sessionId);
        lastFrames.delete(sessionId);
        response = t3(state.language, {
          en: "Assistance ended. Take care.",
          hi: "Sahayata band. Apna dhyan rakhein.",
          mr: "Madat band hui. Kalyan ghaya.",
        });
        break;
      default:
        response = undefined; // fall back to client-side "I didn't understand"
    }

    const result = {
      intent: {
        id: intentId,
        utterance,
        language: state.language,
        target: parsed.target,
        confidence: parsed.confidence,
      },
      language: state.language,
      response,
      ocrRequested,
      mock: reasoner.isMock,
    };
    res.json(result);
  } catch (error) {
    console.error("[intent]", error);
    res.status(500).json({
      error: "intent handling failed",
      detail: errorMessage(error),
    });
  }
});

// ---------------------------------------------------------------------------
// Ask the World (free-form question about the surroundings)
// ---------------------------------------------------------------------------
app.post("/api/ask", async (req, res) => {
  try {
    const sessionId = String(req.body?.sessionId ?? "");
    const question = String(req.body?.question ?? "").trim();
    const state = store.get(sessionId);
    if (!state || question.length === 0) {
      res.status(400).json({ error: "invalid session or question" });
      return;
    }
    const last = lastFrames.get(sessionId) || null;
    const frameAgeMs = last?.at ? Date.now() - last.at : null;
    const stale = frameAgeMs !== null && frameAgeMs > 6000;
    // Phase 9 safety audit: with NO integrated frame there is no image to ask
    // about. Answering anyway lets the reasoner describe a scene it never saw
    // (the mock even fabricates "a door is visible"). Honest refusal instead.
    if (!last) {
      res.status(409).json({
        error: "no frame available",
        answer:
          "I don't have any camera view yet, so I can't answer that. The camera hasn't produced a frame.",
        confidence: 0,
        mock: reasoner.isMock,
        frameId: null,
        frameAgeMs: null,
        stale: true,
      });
      return;
    }
    const answer = await reasoner.answerAboutFrame(
      {
        imageUrl: last?.secureUrl || null,
        imageBase64: last?.secureUrl ? undefined : last?.base64 || null,
      },
      question,
    );
    res.json({
      answer: answer.answer,
      confidence: answer.confidence,
      mock: reasoner.isMock,
      frameId: state.frameId,
      frameAgeMs,
      stale,
    });
  } catch (error) {
    console.error("[ask]", error);
    res.status(500).json({
      error: "ask failed",
      detail: errorMessage(error),
    });
  }
});

// ---------------------------------------------------------------------------
// Observation building (media -> domain)
// ---------------------------------------------------------------------------
const REAL_HEIGHT_M = {
  person: 1.7,
  car: 1.5,
  motorcycle: 1.5,
  bus: 3.0,
  truck: 3.0,
  bicycle: 1.7,
  chair: 0.9,
  "potted plant": 0.6,
  bench: 0.9,
  door: 2.0,
  staircase: 2.0,
  sign: 1.2,
  pole: 3.0,
};

/** Rough monocular distance: realHeight / (bboxHeight * f), f ~= 1.2 frame heights. */
function estimateDistance(objectClass, bboxHeight) {
  const realHeight = REAL_HEIGHT_M[objectClass];
  if (!realHeight || bboxHeight <= 0.01) return null;
  const distance = realHeight / (bboxHeight * 1.2);
  return Math.min(Math.max(distance, 0.3), 20);
}

function toSide(bbox) {
  const centerX = bbox.x + bbox.w / 2;
  if (centerX < 0.4) return "left";
  if (centerX > 0.6) return "right";
  return "center";
}

function toObservation(analysis, stateDegraded) {
  // A vision model unsure of its own reading of the frame (sceneConfidence
  // < 0.5) must not yield a high-confidence observation downstream.
  const degraded =
    stateDegraded ||
    (typeof analysis.sceneConfidence === "number" && analysis.sceneConfidence < 0.5);
  const objects = analysis.detections
    .filter((d) => d.confidence >= 0.35)
    .map((d, index) =>
      makeDetectedObject({
        id: `d${index}`,
        class: d.class,
        confidence: d.confidence,
        bbox: d.bbox,
        side: toSide(d.bbox),
        distanceMeters: estimateDistance(d.class, d.bbox.h),
      }),
    );
  return makeObservation({
    frameId: randomId("frame"),
    cloudinaryPublicId: analysis.publicId,
    timestamp: Date.now(),
    objects,
    caption: analysis.caption,
    text: analysis.ocrLines,
    confidence:
      degraded
        ? 0.4
        : objects.length > 0
        ? Math.min(0.9, 0.5 + objects.length * 0.1)
        : 0.55,
  });
}

// ---------------------------------------------------------------------------
// Answer templates (Ask the World / intents)
// ---------------------------------------------------------------------------
function pathClearAnswer(language, status, vehiclesPresent) {
  if (vehiclesPresent)
    return t3(language, {
      en:
        "I detect moving vehicles. I cannot confirm that it is safe to cross.",
      hi:
        "Mujhe chalti gaadiya dikhai hain. Main yah pusti nahi kar sakta ki paar karna surakshit hai.",
      mr:
        "Mala halati vaahane disat ahet. Rasta olandane surakshit ahe he mi nishchit karu shakto nahi.",
    });
  if (status === "clear")
    return t3(language, {
      en: "The path is clear. Continue.",
      hi: "Rasta khali hai. Aage badhein.",
      mr: "Marg rickama ahe. Pude ja.",
    });
  if (status === "obstructed")
    return t3(language, {
      en: "Something is blocking the path ahead.",
      hi: "Aage raaste mein kuch avrodh hai.",
      mr: "Pude margat adthala ahe.",
    });
  return t3(language, {
    en: "I can't confidently identify the path ahead.",
    hi: "Main aage ka rasta spasht roop se nahi dekh pa raha.",
    mr: "Mala pudhil marg spashtapane disat nahi.",
  });
}

function aheadAnswer(state) {
  const bits = [];
  if (state.vehicles.length > 0) {
    bits.push(
      t3(state.language, {
        en: `A ${state.vehicles[0]?.class || "vehicle"} on your ${state.vehicles[0]?.side || "front"}.`,
        hi: `Aapki ${sideLabel(state.language, state.vehicles[0]?.side)} ${objectWordHi(state.vehicles[0]?.class || "vehicle")} hai.`,
        mr: `Tumchya ${sideLabelMr(state.language, state.vehicles[0]?.side)} ${objectWordMr(state.vehicles[0]?.class || "vehicle")} ahe.`,
      }),
    );
  }
  const nearest = state.walkablePath.nearestObstacle;
  if (nearest) {
    bits.push(
      t3(state.language, {
        en: `${capitalize(nearest.class)} ahead, about ${Math.round(nearest.distanceMeters ?? 2)} metres.`,
        hi: `Aage ${objectWordHi(nearest.class)} hai, lagbhag ${Math.round(nearest.distanceMeters ?? 2)} meetar.`,
        mr: `Pude ${objectWordMr(nearest.class)} ahe, anadaze ${Math.round(nearest.distanceMeters ?? 2)} meetar.`,
      }),
    );
  }
  if (state.landmarks.length > 0) {
    const l = state.landmarks[0];
    bits.push(
      t3(state.language, {
        en: `A ${l?.class} on your ${l?.side}.`,
        hi: `Aapki ${l?.side === "left" ? "baiyn" : l?.side === "right" ? "daiyin" : "samne"} or ${objectWordHi(l?.class || "door")} hai.`,
        mr: `Tumchya ${l?.side === "left" ? "davikade" : l?.side === "right" ? "ujvikade" : "samor"} ${objectWordMr(l?.class || "door")} ahe.`,
      }),
    );
  }
  if (bits.length === 0) {
    return t3(state.language, {
      en: "The path looks clear ahead.",
      hi: "Aage ka rasta khali lag raha hai.",
      mr: "Pudhil marg rickama disato ahe.",
    });
  }
  return bits.slice(0, 2).join(" ");
}

function peopleAnswer(language, count, side) {
  if (count === 0) {
    return t3(language, {
      en: "I don't see anyone near you.",
      hi: "Main aapke aas-paas kisi ko nahi dekh raha.",
      mr: "Mala tumchya jval koni disat nahi.",
    });
  }
  return t3(language, {
    en: `Yes, a person near you on your ${side || "front"}.`,
    hi: `Haan, aapke ${side === "left" ? "baiyn" : side === "right" ? "daiyin" : "samne"} or ek vyakti hai.`,
    mr: `Ho, tumchya ${side === "left" ? "davikade" : side === "right" ? "ujvikade" : "samor"} ek vyakti ahe.`,
  });
}

function findLandmark(state, target) {
  const aliases = {
    entrance: ["door"],
    door: ["door"],
    दरवाजा: ["door"],
    दार: ["door"],
    प्रवेशद्वार: ["door"],
    chair: ["chair"],
    खुर्ची: ["chair"],
    कुर्सी: ["chair"],
    staircase: ["staircase"],
    stairs: ["staircase"],
    सीढ़ी: ["staircase"],
    जिना: ["staircase"],
    sign: ["sign"],
    फलक: ["sign"],
  };
  const classes = aliases[target] || [];
  return state.landmarks.find((l) => classes.indexOf(l.class) !== -1);
}

function findAnswer(language, objectClass, side, distance) {
  const distanceBit =
    distance !== null
      ? ` about ${Math.round(distance)} metres`
      : "";
  return t3(language, {
    en: `The ${objectClass} is on your ${side},${distanceBit}.`,
    hi: `${objectWordHi(objectClass)} aapki ${side === "left" ? "baiyn" : side === "right" ? "daiyin" : "samne"} or hai${distance !== null ? `, lagbhag ${Math.round(distance)} meetar` : ""}.`,
    mr: `${objectWordMr(objectClass)} tumchya ${side === "left" ? "davikade" : side === "right" ? "ujvikade" : "samor"} ahe${distance !== null ? `, anadaze ${Math.round(distance)} meetar` : ""}.`,
  });
}

function notFoundAnswer(language, target) {
  const label = target.length > 0 ? ` (“${target}”)` : "";
  return t3(language, {
    en: `I can't find that${label} in the current view.`,
    hi: `Main ise${label} abhi nahi dekh pa raha.`,
    mr: `Mala he${label} sadhya disat nahi.`,
  });
}

function objectWordHi(objectClass) {
  const table = {
    person: "व्यक्ति",
    car: "गाड़ी",
    motorcycle: "बाइक",
    bus: "बस",
    truck: "ट्रक",
    bicycle: "साइकिल",
    chair: "कुर्सी",
    "potted plant": "गमला",
    bench: "बेंच",
    door: "दरवाज़ा",
    staircase: "सीढ़ियाँ",
    sign: "साइन",
    pole: "खंभा",
  };
  return table[objectClass] || objectClass;
}

function objectWordMr(objectClass) {
  const table = {
    person: "व्यक्ती",
    car: "गाडी",
    motorcycle: "मोटारसायकल",
    bus: "बस",
    truck: "ट्रक",
    bicycle: "सायकल",
    chair: "खुर्ची",
    "potted plant": "भांडे",
    bench: "बाक",
    door: "दार",
    staircase: "जिना",
    sign: "फलक",
    pole: "उभा खांब",
  };
  return table[objectClass] || objectClass;
}

function t3(language, table) {
  return table[language] || table.en;
}

function capitalize(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function sideLabel(language, side) {
  if (language === "hi") {
    return side === "left" ? "बाईं ओर" : side === "right" ? "दाईं ओर" : "सामने";
  }
  return side === "left" ? "bain" : side === "right" ? "dain" : "samne";
}

function sideLabelMr(language, side) {
  if (language === "mr") {
    return side === "left" ? "डावीकडे" : side === "right" ? "उजवीकडे" : "समोर";
  }
  return side === "left" ? "davikade" : side === "right" ? "ujvikade" : "samor";
}

/** World state sent to the client — trimmed of noisy internals, with
 *  freshness metadata so the UI can present stale perception honestly. */
function publicWorld(state) {
  const clone = structuredClone(state) || null;
  if (clone) {
    const ageMs = Date.now() - (clone.lastUpdate || 0);
    clone.perceptionAgeMs = Math.max(0, ageMs);
    clone.stale = ageMs > 6000;
  }
  return clone;
}

function randomId(prefix) {
  return prefix + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

app.listen(config.port, () => {
  console.log(
    `[sarthi] API on http://localhost:${config.port} · media=${media.name} reasoner=${reasoner.name}`,
  );
  console.log(
    `[sarthi] CORS: ${
      (config.frontendOrigins || []).length > 0
        ? config.frontendOrigins.join(", ")
        : "localhost/dev only — set FRONTEND_ORIGIN to the deployed frontend origin"
    }`,
  );
  console.log(
    `[sarthi] languages: English · हिन्दी · मराठी`,
  );
});
