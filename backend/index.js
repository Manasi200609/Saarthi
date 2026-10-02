/**
 * Sarthi server — orchestrates:
 *
 * frame -> media pipeline -> observation -> world state
 *      -> priority engine -> speech decision
 *
 * and, independently:
 *
 * voice destination -> place search -> route planning
 *      -> navigation state -> map/voice guidance
 *
 * World state and navigation state are intentionally separate truths.
 */

import express from "express";
import cors from "cors";

import { loadConfig } from "./config.js";

import { WorldStateStore } from "./services/worldState.js";
import {
  SafetyPriorityEngine,
  evaluateAttention,
  ATTENTION_COOLDOWN_MS,
} from "./services/guidance.js";

import {
  corridorContext,
  corridorFilter,
} from "./services/routeRelevance.js";

import {
  CloudinaryAiVisionProvider,
} from "./providers/cloudinaryAiVision.js";

import {
  hazardCheckPolicy,
  summarizeHazardResult,
  hazardAttentionCandidate,
  corridorGateHazardCandidate,
  HAZARD_RESULT_MAX_AGE_MS,
} from "./services/hazardReconciliation.js";

import { NavigationSessionStore } from "./services/navigationState.js";
import {
  parseDestinationIntent,
} from "./services/destinationIntent.js";

import {
  PlaceSearchService,
} from "./services/placeSearch.js";

import {
  RoutePlanningService,
} from "./services/routePlanning.js";

import {
  computeTrackingUpdates,
  ARRIVAL_THRESHOLD_M,
} from "./services/routeProgress.js";

import {
  NavigationGuidanceEngine,
  offRouteDecision,
} from "./services/navigationGuidance.js";

import {
  RoutePlanningError,
} from "./services/routePlanning.js";

import {
  CrossingSafetyMachine,
} from "./services/crossingSafety.js";

import { selectProviders } from "./providers/index.js";
import { MockReasoner } from "./providers/mockReasoner.js";

import {
  isSupportedLanguage,
} from "../shared/languages.js";

import {
  makeObservation,
  makeDetectedObject,
} from "./domain.js";

const config = loadConfig();

/* -------------------------------------------------------------------------- */
/* Providers                                                                  */
/* -------------------------------------------------------------------------- */

const { media, reasoner, places, routes } =
  selectProviders(config);

/*
 * Navigation providers come from config-driven selection (mock by default,
 * OpenRouteService when ORS_API_KEY + NAV_*_PROVIDER=ors are configured).
 * Both plug into the SAME service contracts — the navigation state model
 * does not know or care which one is active.
 */
const placesProvider = places;
const routesProvider = routes;

const placeSearch = new PlaceSearchService(
  placesProvider,
);

const routePlanning = new RoutePlanningService(
  routesProvider,
);

/* -------------------------------------------------------------------------- */
/* State                                                                      */
/* -------------------------------------------------------------------------- */

const store = new WorldStateStore();

const navigationStore =
  new NavigationSessionStore();

const engine =
  new SafetyPriorityEngine(reasoner);

const lastFrames = new Map();

/*
 * Per-session navigation runtime (deterministic guidance + rerouting logic).
 * Separate from NavigationSessionStore: this holds no journey truth, only
 * speech-dedup and off-route hysteresis bookkeeping.
 */
const navigationRuntime = new Map();

/*
 * Crossing safety state machines, one per session. Entirely deterministic:
 * an LLM is never consulted about crossing safety.
 */
const crossingMachines = new Map();

/*
 * Proactive-attention bookkeeping: last attention key spoken per session,
 * with a cooldown so the user is not narrated at constantly.
 */
const attentionState = new Map();

/*
 * Latest validated GPS fix per session, for route-aware perception. The
 * /api/navigation endpoint already validates and staleness-checks fixes; the
 * frame loop reuses the cached one so perception can reason about the current
 * travel corridor WITHOUT a duplicate geolocation request.
 */
const corridorFixes = new Map();

/*
 * Perception-outage speech bookkeeping: when the perception provider is
 * TEMPORARILY unavailable (rate limit / timeout / server error), the user is
 * told at most once per cooldown — a Groq 429 lasting a minute must not
 * narrate "I can't see right now" on every frame. The outage itself remains
 * fully visible in world state (unknown status) and server logs.
 */
const perceptionOutageSpokenAt = new Map();
const PERCEPTION_OUTAGE_SPEAK_COOLDOWN_MS = 20000;

/*
 * Bounded outage retry/backoff bookkeeping: consecutive transient failures
 * per session drive (a) the single-flight retry delay handed back to the
 * client (retryAfterMs — exponential with a hard cap, so the frontend backs
 * off instead of hammering a rate-limited provider) and (b) a ONE-TIME
 * escalation of the outage wording after a sustained failure streak. The
 * counter resets on the first successful analysis and is cleared when the
 * session ends.
 */
const perceptionOutageConsecutive = new Map();
const PERCEPTION_RETRY_BASE_MS = 2000;
const PERCEPTION_RETRY_MAX_MS = 15000;
const PERCEPTION_OUTAGE_SUSTAINED_FRAMES = 3;

/*
 * Cloudinary AI Vision — targeted mobility-hazard interrogation.
 * Perception evidence only: results feed the SAME route-relevance gate and
 * guidance bookkeeping as proactive attention; they never bypass safety
 * rules. OFF unless CLOUDINARY_AI_VISION=on AND Cloudinary credentials are
 * complete (config.js resolves this); when off, every code path below is
 * inert and behavior is exactly as before this integration.
 */
const hazardVisionProvider =
  config.hazardVision === "on"
    ? new CloudinaryAiVisionProvider({
        cloudName: config.cloudinary.cloudName,
        apiKey: config.cloudinary.apiKey,
        apiSecret: config.cloudinary.apiSecret,
        ...(config.hazardVisionBaseUrl
          ? { baseUrl: config.hazardVisionBaseUrl }
          : {}),
        ...(config.hazardVisionQuestions
          ? { questions: parseJsonQuestions(config.hazardVisionQuestions) }
          : {}),
      })
    : null;

/**
 * Parse the optional CLOUDINARY_AI_VISION_QUESTIONS override (a JSON array
 * of {key, question} entries). Invalid JSON or wrong shape disables the
 * override LOUDLY (a notice is printed) and the built-in default set is
 * used — the feature is never silently broken by a typo in env.
 */
function parseJsonQuestions(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error("must be a non-empty JSON array");
    }
    for (const entry of parsed) {
      const okShape =
        (typeof entry === "string" && entry.trim().length > 0) ||
        (entry &&
          typeof entry === "object" &&
          typeof entry.key === "string" &&
          typeof entry.question === "string" &&
          entry.key.trim().length > 0 &&
          entry.question.trim().length > 0);
      if (!okShape) {
        throw new Error("entries must be strings or {key, question} objects");
      }
    }
    return parsed;
  } catch (error) {
    console.error(
      "[hazard-vision] CLOUDINARY_AI_VISION_QUESTIONS is invalid:",
      error && error.message ? error.message : error,
      "— using the built-in default question set.",
    );
    return undefined; // fall back to the provider's default set
  }
}

/*
 * Per-session hazard-vision bookkeeping: the last result (with source frame
 * metadata), when a check last ran (trigger policy), and the monotonic
 * frame counter used for frame-continuity staleness.
 */
const hazardVisionState = new Map(); // sessionId -> { last, lastCheck, frameNo }

function hazardVisionStateFor(sessionId) {
  let state = hazardVisionState.get(sessionId);
  if (!state) {
    state = { last: null, lastCheck: { at: 0 }, frameNo: 0, lastReviewAt: 0 };
    hazardVisionState.set(sessionId, state);
  }
  return state;
}

/**
 * Run one Cloudinary hazard check for the current frame (fire-and-forget
 * with respect to the frame response — the result is folded into the NEXT
 * frame's decision, since the check takes seconds). NEVER throws into the
 * frame loop: a Cloudinary failure must not break perception.
 */
function runHazardCheck(sessionId, state, frameMeta) {
  const checkStartedAt = Date.now();

  hazardVisionProvider
    .checkHazards({
      frameUrl: frameMeta.secureUrl,
      frameId: frameMeta.frameId,
      captureAt: frameMeta.capturedAt,
    })
    .then((hazardResult) => {
      state.last = hazardResult;
      state.lastCheck = { at: Date.now() };
      /* Record the frame number the check completed on: the corridor gate
       * uses it to decide whether the result still describes the view in
       * front of the user (HAZARD_MAX_FRAMES_BEHIND). */
      state.checkFrameNo = state.frameNo;

      const summary = summarizeHazardResult(hazardResult, {
        nowMs: Date.now(),
      });

      console.log(
        `[hazard-vision] session=${sessionId} mode=moderation status=${hazardResult.status} ` +
          `latencyMs=${hazardResult.latencyMs ?? "?"} ` +
          `confirmed=${summary.confirmedHazards.join(",") || "none"} ` +
          `unknown=${summary.unknownHazards.join(",") || "none"} ` +
          `frameNo=${state.checkFrameNo ?? "?"}`,
      );
    })
    .catch((error) => {
      // Provider threw (e.g. no frame URL available): record honestly as
      // unavailable rather than leaving a stale result current.
      state.last = {
        status: "unavailable",
        reason: "provider_error",
        detail: errorMessage(error).slice(0, 200),
        checkedAt: new Date().toISOString(),
        latencyMs: Date.now() - checkStartedAt,
        sourceFrameId: frameMeta.frameId ?? null,
      };
      state.lastCheck = { at: Date.now() };
      console.error(
        "[hazard-vision] check failed:",
        errorMessage(error),
      );
    });
}

/** Minimum delay between reroute provider attempts. */
const REROUTE_RETRY_MS = 5000;

function navigationRuntimeFor(sessionId) {
  let runtime = navigationRuntime.get(sessionId);

  if (!runtime) {
    runtime = {
      guidance: new NavigationGuidanceEngine(),
      offRoute: false,
      lastRerouteAt: 0,
      lastRerouteAttemptAt: 0,
      rerouteRetried: false,
    };

    navigationRuntime.set(sessionId, runtime);
  }

  return runtime;
}

function stepInstruction(route, stepIndex) {
  if (!route || !Array.isArray(route.steps)) return null;
  const step = route.steps[stepIndex];
  return step && typeof step.instruction === "string" ? step.instruction : null;
}

const MAX_FRAME_BASE64 =
  4 * 1024 * 1024;

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function state_ok(sessionId) {
  return (
    typeof sessionId === "string" &&
    sessionId.length > 0
  );
}

/**
 * Human-readable message for thrown values.
 */
function errorMessage(error) {
  if (error instanceof Error) {
    return error.message;
  }

  if (
    error &&
    typeof error === "object"
  ) {
    const m =
      error.message ??
      error.error ??
      error.reason;

    if (
      typeof m === "string" &&
      m.length > 0
    ) {
      return m;
    }

    if (
      error.result &&
      typeof error.result.error === "string"
    ) {
      return error.result.error;
    }

    try {
      return JSON.stringify(error).slice(
        0,
        300,
      );
    } catch {
      return "Unknown error";
    }
  }

  return String(error);
}

/**
 * Normalize and validate a GPS location received from the frontend.
 *
 * No fallback coordinates are used.
 */
function normalizeLocation(location) {
  if (
    !location ||
    typeof location !== "object"
  ) {
    return null;
  }

  const lat = Number(location.lat);
  const lng = Number(location.lng);

  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return null;
  }

  const normalized = {
    lat,
    lng,
  };

  if (
    location.accuracyM !== undefined
  ) {
    const accuracyM =
      Number(location.accuracyM);

    if (
      !Number.isFinite(accuracyM) ||
      accuracyM < 0
    ) {
      return null;
    }

    normalized.accuracyM =
      accuracyM;
  }

  if (
    location.timestamp !== undefined
  ) {
    const timestamp =
      Number(location.timestamp);

    if (
      !Number.isFinite(timestamp) ||
      timestamp <= 0
    ) {
      return null;
    }

    normalized.timestamp =
      timestamp;
  }

  return normalized;
}

/* -------------------------------------------------------------------------- */
/* Express                                                                    */
/* -------------------------------------------------------------------------- */

const app = express();

app.use(
  express.json({
    limit: "10mb",
  }),
);

const LOCAL_ORIGIN =
  /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

app.use(
  cors({
    origin(origin, callback) {
      const requested = String(
        origin || "",
      )
        .toLowerCase()
        .replace(/\/+$/, "");

      if (
        !requested ||
        (config.frontendOrigins || []).includes(
          requested,
        ) ||
        LOCAL_ORIGIN.test(requested)
      ) {
        callback(null, true);
        return;
      }

      callback(null, false);
    },
    // TEMPORARY DIAGNOSTIC: let deployed-frontend JS read the identity
    // headers (custom headers are invisible to fetch without this).
    exposedHeaders: [
      "X-Sarthi-Backend",
      "X-Sarthi-Places-Provider",
      "X-Sarthi-Routes-Provider",
    ],
  }),
);

/*
 * TEMPORARY DIAGNOSTIC (deployed-connection audit — remove once the
 * production origin is verified): tags every /api response with the
 * backend's deployment identity and the RESOLVED navigation providers,
 * so a phone hearing a synthetic destination name can be traced to the
 * exact instance serving it. Names/ids/booleans only — never secrets.
 */
const SARTHI_DEPLOYMENT_ID =
  process.env.RENDER_SERVICE_ID ||
  process.env.RENDER_GIT_COMMIT ||
  process.env.SARTHI_DEPLOYMENT_ID ||
  "local-dev";

app.use(
  "/api",
  (req, res, next) => {
    res.setHeader(
      "X-Sarthi-Backend",
      String(SARTHI_DEPLOYMENT_ID).slice(0, 60),
    );

    res.setHeader(
      "X-Sarthi-Places-Provider",
      placesProvider.name,
    );

    res.setHeader(
      "X-Sarthi-Routes-Provider",
      routesProvider.name,
    );

    next();
  },
);

/* -------------------------------------------------------------------------- */
/* Health                                                                     */
/* -------------------------------------------------------------------------- */

app.get(
  "/api/health",
  (_req, res) => {
    res.json({
      ok: true,
      port: config.port,

      media: {
        name: media.name,
        mock: media.isMock,
      },

      reasoner: {
        name: reasoner.name,
        mock: reasoner.isMock,
      },

      navigation: {
        places: {
          name: placesProvider.name,
          mock: placesProvider.isMock,
        },

        routes: {
          name: routesProvider.name,
          mock: routesProvider.isMock,
        },
      },

      hazardVision: {
        // Honest capability reporting: "off" when unconfigured, and the
        // add-on entitlement itself is only proven by the first real call.
        enabled: hazardVisionProvider !== null,
        provider: hazardVisionProvider
          ? hazardVisionProvider.name
          : null,
      },

      languages: [
        "en",
        "hi",
        "mr",
      ],

      notices:
        config.notices || [],
    });
  },
);

/* -------------------------------------------------------------------------- */
/* Sessions                                                                   */
/* -------------------------------------------------------------------------- */

app.post(
  "/api/session",
  (req, res) => {
    const requested = String(
      req.body?.language ?? "en",
    );

    const language =
      isSupportedLanguage(requested)
        ? requested
        : "en";

    const sessionId =
      store.createSession(language);

    /*
     * Navigation deliberately uses the SAME session ID
     * as the perception/world-state session.
     */
    navigationStore.create(
      sessionId,
    );

    if (
      reasoner instanceof MockReasoner
    ) {
      reasoner.setLanguage(
        language,
      );
    }

    res.json({
      sessionId,
      language,

      media: media.name,
      reasoner: reasoner.name,

      navigation: {
        places:
          placesProvider.name,

        routes:
          routesProvider.name,

        mock:
          placesProvider.isMock ||
          routesProvider.isMock,
      },

      mock:
        media.isMock ||
        reasoner.isMock ||
        placesProvider.isMock ||
        routesProvider.isMock,
    });
  },
);

app.delete(
  "/api/session/:id",
  async (req, res) => {
    const id = String(
      req.params.id || "",
    );

    await media.deleteSessionAssets(
      id,
    );

    lastFrames.delete(id);

    navigationRuntime.delete(id);
    crossingMachines.delete(id);
    attentionState.delete(id);
    corridorFixes.delete(id);
    hazardVisionState.delete(id);

    perceptionOutageSpokenAt.delete(id);
    perceptionOutageConsecutive.delete(id);

    navigationStore.delete(id);

    res.json({
      ok: store.endSession(id),
    });
  },
);

/* -------------------------------------------------------------------------- */
/* Frame loop                                                                 */
/* -------------------------------------------------------------------------- */

app.post(
  "/api/frame",
  async (req, res) => {
    try {
      if (
        !req.body ||
        typeof req.body !== "object"
      ) {
        res.status(400).json({
          error:
            "request body must be a JSON object",
        });
        return;
      }

      const sessionId = String(
        req.body?.sessionId ?? "",
      );

      const withOcr = Boolean(
        req.body?.withOcr,
      );

      const rawImage = String(
        req.body?.imageBase64 ?? "",
      );

      const dataBase64 =
        rawImage.replace(
          /^data:[^,]*,/,
          "",
        );

      if (!state_ok(sessionId)) {
        res.status(400).json({
          error:
            "invalid session or frame",
        });
        return;
      }

      if (
        rawImage.length === 0 ||
        !/^[A-Za-z0-9+/=\r\n]+$/.test(
          dataBase64,
        ) ||
        dataBase64.length < 100 ||
        dataBase64.length >
          MAX_FRAME_BASE64
      ) {
        res.status(400).json({
          error:
            "malformed image data",
        });
        return;
      }

      const state =
        store.get(sessionId);

      if (!state) {
        res.status(400).json({
          error:
            "invalid session or frame",
        });
        return;
      }

      const previousAt =
        lastFrames.get(
          sessionId,
        )?.at || 0;

      if (Date.now() < previousAt) {
        res.status(409).json({
          error:
            "out-of-order frame ignored",
        });
        return;
      }

      const upload = {
        dataBase64,
        sessionId,
        withOcr,
      };

      let analysis;

      try {
        analysis =
          await media.analyseFrame(
            upload,
          );
      } catch (error) {
        const failure =
          errorMessage(error);

        /* Keep the full provider detail in server diagnostics — it is never
         * hidden, only kept away from the user. */
        console.error(
          "[frame] provider failure:",
          failure,
        );

        /*
         * TRANSIENT provider failures (rate limit, timeout, upstream server
         * error, network blip) are NOT fatal frame failures: perception is
         * temporarily unavailable, but nothing is wrong with the user or the
         * journey. Respond 200 with an honest degraded/unavailable frame so
         * the existing frontend loop (single-flight + interval + backoff
         * cadence) keeps running and navigation continues uninterrupted.
         * Permanent configuration failures (auth/403) still fail fast as
         * 502 so the misconfiguration stays loud.
         *
         * Honesty: the synthesized observation is degraded evidence of
         * NOTHING — empty detections + detectionUnavailable + low confidence,
         * which the world state reads as "unknown", never "clear" and never
         * "no hazard". No perception is fabricated.
         */
        const transientFailure =
          /rate limit|HTTP 429|timed out|HTTP 5[0-9][0-9]|fetch failed|network/i.test(
            failure,
          );

        if (!transientFailure) {
          res.status(502).json({
            error:
              "perception provider failed",
            detail:
              failure,
          });

          return;
        }

        /*
         * Bounded outage bookkeeping: count CONSECUTIVE transient failures
         * so the wording can escalate once, and derive the single-flight
         * retry delay the client should honor before sending its next
         * frame (exponential: 2s, 4s, 8s, capped at 15s). The FIRST
         * failure drops the cached last-good frame (an outage frame is
         * worthless as recovery context); later consecutive failures keep
         * whatever last-success context existed so recovery builds on it.
         */
        const consecutive =
          (perceptionOutageConsecutive.get(sessionId) || 0) + 1;

        perceptionOutageConsecutive.set(
          sessionId,
          consecutive,
        );

        if (consecutive === 1) {
          lastFrames.set(
            sessionId,
            {
              publicId: undefined,
              secureUrl: undefined,
              base64: undefined,
              at: Date.now(),
            },
          );
        }

        const retryAfterMs = Math.min(
          PERCEPTION_RETRY_BASE_MS * 2 ** (consecutive - 1),
          PERCEPTION_RETRY_MAX_MS,
        );

        const observation =
          toObservation(
            {
              detections: [],
              detectionUnavailable: true,
            },
            false,
          );

        store.integrate(
          sessionId,
          observation,
        );

        const updated =
          store.get(sessionId);

        if (!updated) {
          res.status(500).json({
            error: "session lost",
          });

          return;
        }

        const lastSpokenAt =
          perceptionOutageSpokenAt.get(
            sessionId,
          ) || 0;

        const shouldAnnounce =
          Date.now() - lastSpokenAt >=
          PERCEPTION_OUTAGE_SPEAK_COOLDOWN_MS;

        if (shouldAnnounce) {
          perceptionOutageSpokenAt.set(
            sessionId,
            Date.now(),
          );
        }

        /*
         * Voice UX: the standard outage line speaks at most once per
         * cooldown; a SUSTAINED outage (>= PERCEPTION_OUTAGE_SUSTAINED_FRAMES
         * consecutive failures) upgrades the wording exactly once, at the
         * next cooldown-eligible frame — one honest "still degraded,
         * navigation continues" update instead of a repeated apology.
         * Navigation instructions keep the channel between these sparse
         * outage messages.
         */
        const sustainedOutage =
          consecutive >= PERCEPTION_OUTAGE_SUSTAINED_FRAMES;

        const outageMessage = sustainedOutage
          ? t3(updated.language, {
              en: "I still can't look around. Navigation continues — I'll resume watching as soon as I can.",
              hi: "मैं अभी भी आस-पास नहीं देख पा रहा हूँ। नेविगेशन जारी है — जैसे ही होगा, मैं देखना शुरू कर दूँगा।",
              mr: "मी अजून आजूबाजूला पाहू शकत नाही. नेव्हिगेशन सुरू आहे — शक्य होताच मी पुन्हा पाहण्यास सुरुवात करेन.",
            })
          : t3(updated.language, {
              en: "I can't look around right now. Please pause while I try again.",
              hi: "मैं अभी आस-पास नहीं देख पा रहा हूँ। कृपया रुकें, मैं दोबारा कोशिश करता हूँ।",
              mr: "मी आता आजूबाजूला पाहू शकत नाही. कृपया थांबा, मी पुन्हा प्रयत्न करतो.",
            });

        res.json({
          frameId:
            observation.frameId,

          observedAt:
            observation.timestamp,

          detectionUnavailable: true,

          perceptionDegraded: true,

          mock:
            media.isMock ||
            reasoner.isMock,

          worldState:
            publicWorld(updated),

          observation,

          decision: {
            priority: "CAUTION",

            language:
              updated.language,

            message: outageMessage,

            rationale:
              "Perception temporarily unavailable — navigation continues; watching for recovery.",

            confidence: 0.4,

            source: "rules",

            frameId:
              observation.frameId,
          },

          speak: shouldAnnounce,

          /* Echo the announcement decision explicitly: the client's speech
           * guard keys on this field (a degraded frame speaks ONLY when the
           * backend says announce — once per cooldown, plus the one-time
           * sustained-outage escalation). */
          shouldAnnounce,

          perceptionUnavailable: true,

          retryAfterMs,

          crossing: null,

          navigation:
            navigationStore.get(
              sessionId,
            ),
        });

        return;
      }

      /*
       * A successful analysis ends all outage bookkeeping: the next
       * transient failure counts from one again, the standard (not the
       * sustained) wording applies, and the client's retry delay resets.
       * Recovery requires no user action and no session restart.
       */
      perceptionOutageConsecutive.delete(sessionId);

      lastFrames.set(
        sessionId,
        {
          publicId:
            analysis.publicId,

          secureUrl:
            analysis.secureUrl,

          base64:
            dataBase64.length <
            900000
              ? dataBase64
              : undefined,

          at: Date.now(),
        },
      );

      /*
       * Cloudinary AI Vision trigger policy (event-driven, never per-frame).
       * Evaluated BEFORE the main perception pipeline so a check fires as
       * soon as a meaningful event occurs; its result is folded into THIS
       * response only when already available (checks are async and take
       * seconds — the frame loop never waits on Cloudinary).
       */
      const hazardState = hazardVisionProvider
        ? hazardVisionStateFor(sessionId)
        : null;

      if (hazardState) {
        hazardState.frameNo += 1;
      }

      const hazardFrameMeta = hazardVisionProvider
        ? {
            frameId: null, // set below once the observation exists
            secureUrl: analysis.secureUrl,
            capturedAt: new Date().toISOString(),
          }
        : null;

      const observation =
        toObservation(
          analysis,
          state.perceptionDegraded,
        );

      store.integrate(
        sessionId,
        observation,
      );

      const updated =
        store.get(sessionId);

      if (!updated) {
        res.status(500).json({
          error: "session lost",
        });
        return;
      }

      let result;

      /*
       * Crossing safety machine (deterministic) observes every usable frame
       * while an assessment is in progress. Its prompts are spoken ahead of
       * ordinary perception guidance.
       */
      const crossingMachine =
        crossingMachines.get(sessionId) ||
        (() => {
          const machine = new CrossingSafetyMachine();
          crossingMachines.set(sessionId, machine);
          return machine;
        })();

      const crossingEvent =
        crossingMachine.status() === "IDLE"
          ? null
          : crossingMachine.onFrame(
              {
                frameId: observation.frameId,
                observedAt: observation.timestamp,
              },
              updated,
              updated.language,
            );

      /*
       * Proactive attention (Phase 9), now route-aware: while a route is
       * being navigated with a recent validated GPS fix, attention considers
       * only hazards in the current travel corridor. Without navigation
       * context the gate has no opinion and behavior is exactly as before
       * (pass-through — relevance is never fabricated). Deterministic,
       * derived from observed world state only, with a per-session cooldown.
       * Rules decisions keep precedence; attention preempts the LLM branch.
       */
      const navigationSnapshot =
        navigationStore.get(
          sessionId,
        );

      const corridor =
        corridorContext(
          navigationSnapshot?.route || null,
          corridorFixes.get(sessionId) || null,
        );

      const attention =
        evaluateAttention(
          corridorFilter(updated, corridor) || updated,
        );

      /*
       * Cloudinary hazard evidence -> attention candidate. The result of an
       * in-flight/previous check is folded in here: it passes the SAME
       * corridor context as proactive attention (route relevance is never
       * bypassed) and the SAME cooldown bookkeeping. The frame-loop response
       * is never delayed by the check itself (async, fire-and-forget).
       */
      let hazardCandidate = null;
      let hazardSummary = null;

      if (hazardState && hazardState.last) {
        hazardSummary = summarizeHazardResult(hazardState.last, {
          nowMs: Date.now(),
        });

        const rawCandidate = hazardAttentionCandidate(hazardState.last, {
          nowMs: Date.now(),
          confidenceBase: 0.6,
        });

        if (rawCandidate) {
          hazardCandidate = corridorGateHazardCandidate(rawCandidate, corridor, {
            frameNo: hazardState.frameNo,
            checkedFrameNo: hazardState.checkFrameNo,
          });
        }
      }

      /*
       * Trigger the next check when the policy says a meaningful event
       * happened (attention checkpoint / scheduled checkpoint). The actual
       * trigger decision runs AFTER attentionActive is computed below, so
       * an attention checkpoint can request a fresh hazard interrogation.
       */
      const hazardCheckTrigger = () => {
        if (
          hazardVisionProvider &&
          hazardFrameMeta &&
          analysis.secureUrl
        ) {
          hazardFrameMeta.frameId = observation.frameId;
          runHazardCheck(sessionId, hazardState, hazardFrameMeta);
        }
      };

      const attentionBook =
        attentionState.get(sessionId) ||
        { key: null, at: 0 };

      const attentionActive = Boolean(
        attention &&
          !(
            attentionBook.key === attention.key &&
            Date.now() - attentionBook.at < ATTENTION_COOLDOWN_MS
          ),
      );

      if (attention && attentionActive) {
        attentionState.set(sessionId, {
          key: attention.key,
          at: Date.now(),
        });
      }

      /*
       *       /* Cloudinary hazard check trigger (event-driven + proactive). Event-driven
       * cadence (attention checkpoint / scheduled checkpoint) still applies, and
       * is never on every frame. Separately, when a route-relevant hazard is
       * plainly visible in the CURRENT frame AND navigation is active, a
       * targeted Cloudinary interrogation of THIS frame is requested on a
       * bounded review cadence (PROLIFIC_REVIEW_MS). This ensures a hazard that
       * sits in consecutive frames still gets a Cloudinary check even when no
       * attention event or scheduled checkpoint fires. Cloudinary is always
       * called with the current frame's full secureUrl (never a public ID), is
       * never called on every frame, and duplicate-call protection still
       * applies via the existing cooldown/freshness rules through
       * hazardState.lastCheck and hazardState.lastReviewAt.
       */
      if (hazardState) {
        const intent = hazardCheckPolicy({
          explicit: false,
          last: hazardState.lastCheck,
          navigating: true,
          attentionActive: attentionActive === true,
        });

        if (intent.check) {
          hazardCheckTrigger();
        } else if (
          hazardVisionProvider &&
          navigationSnapshot?.status === "NAVIGATING"
        ) {
          const review = shouldProactivelyReviewCurrentFrame({
            enabled: true,
            navigating: true,
            attentionActive: attentionActive === true,
            lastReviewAt: hazardState.lastReviewAt,
            nowMs: Date.now(),
          });
          if (review.due) {
            hazardCheckTrigger();
            hazardState.lastReviewAt = Date.now();
          }
        }
      }

      const rulesDecision =
        engine.evaluateRules(
          updated,
          observation,
        );

      if (rulesDecision) {
        let decision =
          rulesDecision.decision;

        if (
          decision.priority ===
          "CAUTION"
        ) {
          decision =
            await engine.enrich(
              updated,
              observation,
              decision,
            );
        }

        result = {
          frameId:
            observation.frameId,

          observedAt:
            observation.timestamp,

          detectionUnavailable:
            analysis.detectionUnavailable ===
            true,

          cloudinaryPublicId:
            analysis.publicId,

          mock:
            media.isMock ||
            reasoner.isMock,

          worldState:
            publicWorld(updated),

          observation,

          decision,

          speak:
            rulesDecision.speak,

          crossing:
            crossingEvent,

          hazardVision: hazardSummary
            ? {
                status: hazardSummary.status,
                confirmedHazards: hazardSummary.confirmedHazards,
                unknownHazards: hazardSummary.unknownHazards,
                attention: hazardCandidate
                  ? {
                      key: hazardCandidate.key,
                      message: hazardCandidate.message,
                      priority: hazardCandidate.priority,
                    }
                  : null,
              }
            : undefined,

          navigation:
            navigationStore.get(
              sessionId,
            ),
        };
      } else if (attentionActive) {
        result = {
          frameId:
            observation.frameId,

          observedAt:
            observation.timestamp,

          detectionUnavailable:
            analysis.detectionUnavailable ===
            true,

          cloudinaryPublicId:
            analysis.publicId,

          mock:
            media.isMock ||
            reasoner.isMock,

          worldState:
            publicWorld(updated),

          observation,

          decision: {
            priority:
              attention.priority,

            language:
              updated.language,

            message:
              attention.message,

            rationale:
              attention.rationale,

            confidence:
              attention.confidence,

            source: "rules",

            frameId:
              observation.frameId,
          },

          speak: true,

          crossing:
            crossingEvent,

          hazardVision: hazardSummary
            ? {
                status: hazardSummary.status,
                confirmedHazards: hazardSummary.confirmedHazards,
                unknownHazards: hazardSummary.unknownHazards,
                attention: hazardCandidate
                  ? {
                      key: hazardCandidate.key,
                      message: hazardCandidate.message,
                      priority: hazardCandidate.priority,
                    }
                  : null,
              }
            : undefined,

          navigation:
            navigationStore.get(
              sessionId,
            ),
        };
      } else {
        const llm =
          await engine.decideWithLlm(
            updated,
            observation,
          );

        result = {
          frameId:
            observation.frameId,

          observedAt:
            observation.timestamp,

          detectionUnavailable:
            analysis.detectionUnavailable ===
            true,

          cloudinaryPublicId:
            analysis.publicId,

          mock:
            media.isMock ||
            reasoner.isMock,

          worldState:
            publicWorld(updated),

          observation,

          decision:
            llm.decision,

          speak:
            llm.speak,

          crossing:
            crossingEvent,

          hazardVision: hazardSummary
            ? {
                status: hazardSummary.status,
                confirmedHazards: hazardSummary.confirmedHazards,
                unknownHazards: hazardSummary.unknownHazards,
                attention: hazardCandidate
                  ? {
                      key: hazardCandidate.key,
                      message: hazardCandidate.message,
                      priority: hazardCandidate.priority,
                    }
                  : null,
              }
            : undefined,

          navigation:
            navigationStore.get(
              sessionId,
            ),
        };
      }

      res.json(result);
    } catch (error) {
      console.error(
        "[frame]",
        error,
      );

      res.status(500).json({
        error:
          "frame analysis failed",

        detail:
          errorMessage(error),
      });
    }
  },
);

/* -------------------------------------------------------------------------- */
/* Voice intent                                                               */
/* -------------------------------------------------------------------------- */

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

/* -------------------------------------------------------------------------- */
/* Destination navigation                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Handles:
 *
 * "Take me to the nearest pharmacy"
 * "Navigate to Pune station"
 * "Find me a coffee shop"
 *
 * Navigation planning is deterministic.
 *
 * The LLM does NOT invent:
 * - coordinates
 * - route distance
 * - duration
 * - maneuvers
 */
async function handleDestinationRequest({
  sessionId,
  state,
  utterance,
  language,
  location,
}) {
  const destinationIntent =
    parseDestinationIntent(
      utterance,
    );

  if (!destinationIntent) {
    return null;
  }

  if (!location) {
    return {
      ok: false,
      code: "LOCATION_REQUIRED",

      response: t3(language, {
        en: "I need your current location to plan a walking route.",

        hi: "रास्ता तय करने के लिए मुझे आपकी वर्तमान लोकेशन चाहिए।",

        mr: "Walking route tayar karanyasathi mala tumchi sadhyachi location havi.",
      }),
    };
  }

  const origin =
    normalizeLocation(location);

  if (!origin) {
    return {
      ok: false,
      code: "INVALID_LOCATION",

      response: t3(language, {
        en: "I couldn't use your current location to plan the route.",

        hi: "मैं आपकी वर्तमान लोकेशन से रास्ता तय नहीं कर सका।",

        mr: "Tumchya current location varun mi route tayar karu shaklo nahi.",
      }),
    };
  }

  /*
   * Optional freshness protection.
   *
   * If the frontend sends a timestamp, reject obviously stale GPS.
   * No timestamp means we simply rely on the frontend's LocationService.
   */
  if (
    origin.timestamp &&
    Date.now() -
      origin.timestamp >
      30000
  ) {
    return {
      ok: false,
      code: "STALE_LOCATION",

      response: t3(language, {
        en: "Your location is too old to plan a reliable route. Please wait for a fresh location.",

        hi: "आपकी लोकेशन बहुत पुरानी है। भरोसेमंद रास्ते के लिए मुझे नई लोकेशन चाहिए।",

        mr: "Tumchi location khup juni ahe. Vishwasarh route sathi mala navin location havi.",
      }),
    };
  }

  try {
    const search =
      await placeSearch.searchPlaces({
        query:
          destinationIntent.query,

        origin: {
          lat: origin.lat,
          lng: origin.lng,
        },

        limit: 5,
      });

    if (
      !search ||
      !Array.isArray(search.candidates) ||
      search.candidates.length === 0
    ) {
      return {
        ok: false,
        code: "NO_PLACES",

        response: t3(language, {
          en: `I couldn't find a ${destinationIntent.query} nearby.`,

          hi: `मुझे पास में ${destinationIntent.query} नहीं मिला।`,

          mr: `Mala javal ${destinationIntent.query} sapadale nahi.`,
        }),
      };
    }

    const planned =
      await routePlanning.selectDestinationByRoute(
        {
          origin: {
            lat: origin.lat,
            lng: origin.lng,
          },

          candidates: search.candidates,
        },
      );

    const selectedPlace =
      planned.selectedPlace;

    const selectedRoute =
      planned.selectedRoute;

    if (
      !selectedPlace ||
      !selectedRoute
    ) {
      return {
        ok: false,
        code: "NO_ROUTE",

        response: t3(language, {
          en: "I found places, but I couldn't find a walking route to them.",

          hi: "मुझे जगहें मिलीं, लेकिन वहाँ पैदल जाने का रास्ता नहीं मिला।",

          mr: "Mala thikane sapadali, pan tithe chalun janaysathi route sapadala nahi.",
        }),
      };
    }

    const navigation =
      navigationStore.get(
        sessionId,
      );

    if (!navigation) {
      return {
        ok: false,
        code:
          "NAVIGATION_SESSION_MISSING",

        response: t3(language, {
          en: "Navigation is not available for this session.",

          hi: "इस सेशन में नेविगेशन उपलब्ध नहीं है।",

          mr: "Ya session sathi navigation uplabdh nahi.",
        }),
      };
    }

    /*
     * A future phase can explicitly support replacing an active route.
     * For now, a new destination only starts from IDLE.
     */
    if (
      navigation.status !== "IDLE"
    ) {
      return {
        ok: false,
        code:
          "NAVIGATION_ALREADY_ACTIVE",

        response: t3(language, {
          en: "A navigation journey is already active.",

          hi: "एक नेविगेशन यात्रा पहले से चल रही है।",

          mr: "Ek navigation journey aadhich suru ahe.",
        }),
      };
    }

    const started =
      navigationStore.start(
        sessionId,
        {
          origin,

          destination: {
            query:
              destinationIntent.query,

            lat:
              selectedPlace.lat,

            lng:
              selectedPlace.lng,
          },

          selectedPlace,

          route:
            selectedRoute,
        },
      );

    return {
      ok: true,

      code:
        "NAVIGATION_STARTED",

      /* TEMPORARY DIAGNOSTIC (deployed-connection audit — remove once
       * verified): proves WHICH backend answered and whether its places
       * provider is mock, distinguishable from any client-side caching
       * or stale-bundle effect. Names/booleans only — never secrets. */
      diagnostic: {
        backend: String(SARTHI_DEPLOYMENT_ID).slice(0, 60),
        placesProvider: placesProvider.name,
        routesProvider: routesProvider.name,
        placesMock: placesProvider.isMock === true,
        routesMock: routesProvider.isMock === true,
        at: new Date().toISOString(),
      },

      navigation:
        started,

      response: t3(language, {
        en: `Route started. ${selectedPlace.name} is approximately ${formatDistance(selectedRoute.distanceM)} away.`,

        hi: `रास्ता शुरू हो गया है। ${selectedPlace.name} लगभग ${formatDistance(selectedRoute.distanceM)} दूर है।`,

        mr: `Route suru zala. ${selectedPlace.name} andaje ${formatDistance(selectedRoute.distanceM)} antaravar ahe.`,
      }),
    };
  } catch (error) {
    console.error(
      "[navigation]",
      errorMessage(error),
    );

    /*
     * Provider errors carry deterministic codes. "No places found" and "no
     * walking route exists" are honest answers, not failures — only a
     * broken/unconfigured provider is reported as a failure.
     */
    const code = error && error.code;

    if (code === "NO_RESULTS") {
      return {
        ok: false,
        code: "NO_PLACES",

        response: t3(language, {
          en: `I couldn't find a ${destinationIntent.query} nearby.`,

          hi: `मुझे पास में ${destinationIntent.query} नहीं मिला।`,

          mr: `Mala javal ${destinationIntent.query} sapadale nahi.`,
        }),
      };
    }

    if (code === "NO_ROUTE") {
      return {
        ok: false,
        code: "NO_ROUTE",

        response: t3(language, {
          en: "I found places, but I couldn't find a walking route to them.",

          hi: "मुझे जगहें मिलीं, लेकिन वहाँ पैदल जाने का रास्ता नहीं मिला।",

          mr: "Mala thikane sapadali, pan tithe chalun janaysathi route sapadala nahi.",
        }),
      };
    }

    return {
      ok: false,
      code:
        "NAVIGATION_PROVIDER_FAILED",

      response: t3(language, {
        en: "I couldn't plan the route right now.",

        hi: "मैं अभी रास्ता तय नहीं कर सका।",

        mr: "Mi atta route tayar karu shaklo nahi.",
      }),
    };
  }
}

app.post(
  "/api/intent",
  async (req, res) => {
    try {
      const utterance =
        String(
          req.body?.utterance ?? "",
        ).trim();

      let sessionId =
        String(
          req.body?.sessionId ?? "",
        );

      const location =
        normalizeLocation(
          req.body?.location,
        );

      if (
        utterance.length === 0
      ) {
        res.status(400).json({
          error:
            "empty utterance",
        });
        return;
      }

      /*
       * Destination intent is deterministic and is checked BEFORE
       * the generic LLM intent parser.
       */
      const destinationIntent =
        parseDestinationIntent(
          utterance,
        );

      if (
        destinationIntent &&
        sessionId
      ) {
        const state =
          store.get(sessionId);

        if (!state) {
          res.status(400).json({
            error:
              "invalid session",
          });

          return;
        }

        const language =
          state.language || "en";

        const navigationResult =
          await handleDestinationRequest({
            sessionId,
            state,
            utterance,
            language,
            location,
          });

        if (navigationResult) {
          res.json({
            intent: {
              id:
                "DESTINATION_REQUEST",

              utterance,

              language,

              target:
                destinationIntent.query,

              confidence: 1,
            },

            language,

            response:
              navigationResult.response,

            navigation:
              navigationResult.navigation ??
              navigationStore.get(
                sessionId,
              ),

            navigationResult: {
              ok:
                navigationResult.ok,

              code:
                navigationResult.code,
            },

            /* TEMPORARY DIAGNOSTIC (deployed-connection audit — remove
             * once verified): surfaces on the /api/intent response the
             * phone actually receives. */
            diagnostic:
              navigationResult.diagnostic,

            ocrRequested: false,

            mock:
              reasoner.isMock ||
              placesProvider.isMock ||
              routesProvider.isMock,
          });

          return;
        }
      }

      const parsed =
        await reasoner
          .parseIntent(
            utterance,
          )
          .catch(
            (error) => {
              console.error(
                "[intent] parser failure:",
                errorMessage(error),
              );

              return null;
            },
          );

      if (
        !parsed ||
        typeof parsed.intentId !==
          "string"
      ) {
        res.json({
          intent: {
            id: "UNKNOWN",

            utterance,

            language: "en",

            target:
              undefined,

            confidence: 0.1,
          },

          language: "en",

          response:
            undefined,

          ocrRequested:
            false,

          mock:
            reasoner.isMock,
        });

        return;
      }

      const intentId =
        parsed.intentId;

      const language =
        isSupportedLanguage(
          parsed.language,
        )
          ? parsed.language
          : "en";

      if (
        !sessionId &&
        intentId ===
          "START_ASSISTANCE"
      ) {
        sessionId =
          store.createSession(
            language,
          );

        navigationStore.create(
          sessionId,
        );
      }

      const state =
        store.get(sessionId);

      if (
        intentId ===
          "SET_LANGUAGE" &&
        parsed.target &&
        isSupportedLanguage(
          parsed.target,
        ) &&
        state
      ) {
        store.setLanguage(
          sessionId,
          parsed.target,
        );

        if (
          reasoner instanceof
          MockReasoner
        ) {
          reasoner.setLanguage(
            parsed.target,
          );
        }

        const result = {
          intent: {
            id: intentId,

            utterance,

            language:
              parsed.target,

            target:
              parsed.target,

            confidence:
              parsed.confidence,
          },

          language:
            parsed.target,

          response:
            INTENT_CONFIRMATIONS[
              parsed.target
            ]?.[
              parsed.target
            ] ||
            "Switching language.",

          navigation:
            navigationStore.get(
              sessionId,
            ),

          mock:
            reasoner.isMock,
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

            target:
              parsed.target,

            confidence:
              parsed.confidence,
          },

          language,

          response:
            'Say "start assistance" first.',

          mock:
            reasoner.isMock,
        };

        res.json(result);
        return;
      }

      if (
        language !==
        state.language
      ) {
        store.setLanguage(
          sessionId,
          language,
        );

        state.language =
          language;

        if (
          reasoner instanceof
          MockReasoner
        ) {
          reasoner.setLanguage(
            language,
          );
        }
      }

      store.setUserIntent(
        sessionId,
        {
          id: intentId,

          utterance,

          language:
            state.language,

          target:
            parsed.target,

          confidence:
            parsed.confidence,
        },
      );

      const staleWorld =
        Date.now() -
          (state.lastUpdate || 0) >
        6000;

      let response =
        undefined;

      let ocrRequested =
        false;

      switch (intentId) {
        case "START_ASSISTANCE":
          response = t3(
            state.language,
            {
              en: "Assistance started. Camera is active.",

              hi: "Sahayata shuru. Camera sakriya hai.",

              mr: "Madat suru zali. Camera suru ahe.",
            },
          );

          break;

        case "PATH_CLEAR":
          /*
           * A crossing request ("is it safe to cross?") never gets an
           * opinion: it starts the deterministic scan interaction, whose
           * first output is a mandatory full stop.
           */
          if (utterance.toLowerCase().includes("cross") || utterance.includes("पार")) {
            const machine =
              crossingMachines.get(sessionId) ||
              (() => {
                const created = new CrossingSafetyMachine();
                crossingMachines.set(sessionId, created);
                return created;
              })();

            const started = machine.requestCrossing(state.language);

            response = started.speak;

            break;
          }

          response =
            pathClearAnswer(
              state.language,

              staleWorld
                ? "unknown"
                : state
                    .walkablePath
                    .status,

              staleWorld
                ? true
                : state
                    .vehicles
                    .length >
                  0,
            );

          break;

        case "WHAT_AHEAD":
          response =
            staleWorld ||
            state.walkablePath
              .status ===
              "unknown"
              ? pathClearAnswer(
                  state.language,
                  "unknown",
                  false,
                )
              : aheadAnswer(
                  state,
                );

          break;

        case "IS_ANYONE_NEAR": {
          const people =
            state.obstacles.filter(
              (o) =>
                o.class ===
                "person",
            );

          response =
            staleWorld ||
            state.walkablePath
              .status ===
              "unknown"
              ? pathClearAnswer(
                  state.language,
                  "unknown",
                  false,
                )
              : peopleAnswer(
                  state.language,
                  people.length,
                  people[0]?.side,
                );

          break;
        }

        case "FIND_OBJECT": {
          const target =
            (
              parsed.target ??
              ""
            ).toLowerCase();

          const landmark =
            findLandmark(
              state,
              target,
            );

          response =
            landmark
              ? findAnswer(
                  state.language,
                  landmark.class,
                  landmark.side,
                  landmark.distanceMeters,
                )
              : notFoundAnswer(
                  state.language,
                  target,
                );

          break;
        }

        case "READ_SIGN":
          ocrRequested =
            true;

          response = t3(
            state.language,
            {
              en: "Reading the sign.",

              hi: "Sain padh raha hoon.",

              mr: "Falak vachat ahe.",
            },
          );

          break;

        case "GUIDE_ME":
          response = t3(
            state.language,
            {
              en: "Guidance is active. I will alert you when your attention is needed.",

              hi: "Margdarshan sakriya hai. Jab dhyan dene ki zaroorat hogi, main bataunga.",

              mr: "Margadarshan sakriya ahe. Laksh denechi garaj asel tevha mi sangen.",
            },
          );

          break;

        case "STOP_ASSISTANCE":
          await media.deleteSessionAssets(
            sessionId,
          );

          navigationStore.delete(
            sessionId,
          );

          store.endSession(
            sessionId,
          );

          lastFrames.delete(
            sessionId,
          );

          response = t3(
            state.language,
            {
              en: "Assistance ended. Take care.",

              hi: "Sahayata band. Apna dhyan rakhein.",

              mr: "Madat band hui. Kalyan ghya.",
            },
          );

          break;

        default:
          response =
            undefined;
      }

      const result = {
        intent: {
          id: intentId,

          utterance,

          language:
            state.language,

          target:
            parsed.target,

          confidence:
            parsed.confidence,
        },

        language:
          state.language,

        response,

        ocrRequested,

        navigation:
          navigationStore.get(
            sessionId,
          ),

        mock:
          reasoner.isMock,
      };

      res.json(result);
    } catch (error) {
      console.error(
        "[intent]",
        error,
      );

      res.status(500).json({
        error:
          "intent handling failed",

        detail:
          errorMessage(error),
      });
    }
  },
);

/* -------------------------------------------------------------------------- */
/* Navigation tracking                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Frontend sends validated GPS information here.
 *
 * For this phase:
 * - GPS is validated
 * - navigation state is returned
 * - route-progress calculation remains inside the navigation integration phase
 *
 * The endpoint intentionally does not accept arbitrary navigation statuses.
 */
app.post(
  "/api/navigation",
  async (req, res) => {
    try {
      const sessionId =
        String(
          req.body?.sessionId ?? "",
        );

      const state =
        store.get(sessionId);

      if (!state) {
        res.status(400).json({
          error:
            "invalid session",
        });

        return;
      }

      const navigation =
        navigationStore.get(
          sessionId,
        );

      if (!navigation) {
        res.status(400).json({
          error:
            "navigation session unavailable",
        });

        return;
      }

      const location =
        normalizeLocation(
          req.body?.location,
        );

      if (!location) {
        res.status(400).json({
          error:
            "valid navigation location is required",
        });

        return;
      }

      /*
       * A stale GPS fix must never be presented as the current position.
       * Matches the 30 s staleness rule used for destination planning.
       */
      if (
        location.timestamp &&
        Date.now() - location.timestamp > 30000
      ) {
        res.status(400).json({
          error:
            "stale navigation location",
        });

        return;
      }

      /*
       * Cache the validated fix for route-aware perception: the frame loop
       * reasons about the travel corridor without issuing its own GPS
       * request (no duplicate geolocation churn).
       */
      corridorFixes.set(sessionId, {
        lat: location.lat,
        lng: location.lng,
        at: Date.now(),
      });

      /*
       * Compute REAL route progress from the validated GPS fix against the
       * stored route. Nothing is fabricated: without a route, without usable
       * geometry, or with an unusable fix, progress is null and the store is
       * left untouched.
       */
      const runtime = navigationRuntimeFor(sessionId);

      let progress = navigation.route
        ? computeTrackingUpdates(navigation.route, location)
        : null;

      const tracking =
        progress && navigation.status === "NAVIGATING"
          ? {
              currentStep: progress.currentStep,
              nextStep: progress.nextStep,
              distanceToNextM: progress.distanceToNextM,
              progress: progress.progress,
            }
          : undefined;

      const updated =
        tracking !== undefined
          ? navigationStore.updateTracking(sessionId, tracking)
          : navigation;

      const speakQueue = [];
      let reroutedNow = false;

      /* Deterministic arrival: geographic distance to the destination. */
      const arrival =
        progress &&
        navigation.status === "NAVIGATING" &&
        typeof progress.destinationDistanceM === "number" &&
        progress.destinationDistanceM <= ARRIVAL_THRESHOLD_M
          ? navigationStore.markReached(sessionId)
          : null;

      /* Arrival is a milestone: announced once, exactly when REACHED. */
      if (arrival) {
        speakQueue.push(
          runtime.guidance.onArrival(state.language).message,
        );
      }

      /*
       * Off-route detection with hysteresis, then at most one reroute
       * provider attempt per request. REROUTING preserves the last valid
       * route; a second consecutive failed attempt ends navigation with a
       * clear failure state instead of pretending a new route exists.
       */
      if (
        !arrival &&
        progress &&
        navigation.status === "NAVIGATING" &&
        typeof progress.offRouteDistanceM === "number"
      ) {
        const decision = offRouteDecision(
          runtime.offRoute,
          progress.offRouteDistanceM,
          Date.now(),
          runtime.lastRerouteAt,
        );

        if (decision.transition && decision.offRoute) {
          runtime.offRoute = true;
          runtime.lastRerouteAt = Date.now();
          runtime.lastRerouteAttemptAt = 0;
          runtime.rerouteRetried = false;

          navigationStore.beginRerouting(sessionId);

          speakQueue.push(
            runtime.guidance.onOffRoute(state.language).message,
          );
        }
      }

      if (!arrival && navigationStore.get(sessionId)?.status === "REROUTING") {
        const sinceAttempt =
          Date.now() - (runtime.lastRerouteAttemptAt || 0);

        if (sinceAttempt >= REROUTE_RETRY_MS) {
          runtime.lastRerouteAttemptAt = Date.now();

          const dest = navigationStore.get(sessionId)?.destination;

          if (dest && Number.isFinite(dest.lat) && Number.isFinite(dest.lng)) {
            try {
              const newRoute = await routePlanning.routeForCandidate({
                origin: { lat: location.lat, lng: location.lng },
                destination: { lat: dest.lat, lng: dest.lng },
              });

              navigationStore.completeRerouting(sessionId, newRoute);

              runtime.offRoute = false;
              runtime.rerouteRetried = false;
              reroutedNow = true;
              runtime.guidance.reset();

              speakQueue.push(
                runtime.guidance.onRerouted(
                  newRoute.distanceM,
                  state.language,
                ).message,
              );
            } catch (rerouteError) {
              console.error(
                "[reroute]",
                errorMessage(rerouteError),
              );

              if (!runtime.rerouteRetried) {
                runtime.rerouteRetried = true;

                speakQueue.push(
                  runtime.guidance.onRerouteFailed(false, state.language)
                    .message,
                );
              } else {
                navigationStore.markFailed(sessionId, "reroute-failed");

                speakQueue.push(
                  runtime.guidance.onRerouteFailed(true, state.language)
                    .message,
                );
              }
            }
          }
        }
      }

      const currentNavigation =
        navigationStore.get(sessionId) || updated;

      /* After a successful reroute, progress is recomputed against the NEW
       * route so the response reflects the journey the user is now on.
       */
      if (reroutedNow && currentNavigation.route) {
        progress = computeTrackingUpdates(currentNavigation.route, location);
      }

      const guidanceEvent =
        arrival ||
        reroutedNow ||
        currentNavigation.status !== "NAVIGATING"
          ? null
          : progress
            ? runtime.guidance.onTracking(
                {
                  currentStep: progress.currentStep,
                  nextStep: progress.nextStep,
                  distanceToNextM: progress.distanceToNextM,
                  currentInstruction: stepInstruction(
                    currentNavigation.route,
                    progress.currentStep,
                  ),
                  nextInstruction: stepInstruction(
                    currentNavigation.route,
                    progress.nextStep,
                  ),
                },
                state.language,
              )
            : null;

      if (guidanceEvent && guidanceEvent.speak) {
        speakQueue.push(guidanceEvent.message);
      }

      res.json({
        ok: true,

        navigation: currentNavigation,

        progress: progress
          ? {
              offRouteDistanceM: progress.offRouteDistanceM,
              destinationDistanceM: progress.destinationDistanceM,
              alongRouteM: progress.alongRouteM ?? null,
              distanceRemainingM: progress.distanceRemainingM ?? null,
            }
          : null,

        speak: speakQueue.filter(Boolean),
      });
    } catch (error) {
      console.error(
        "[navigation]",
        error,
      );

      res.status(500).json({
        error:
          "navigation update failed",

        detail:
          errorMessage(error),
      });
    }
  },
);

/* Ask the World                                                              */
/* -------------------------------------------------------------------------- */

app.post(
  "/api/ask",
  async (req, res) => {
    try {
      const sessionId =
        String(
          req.body?.sessionId ?? "",
        );

      const question =
        String(
          req.body?.question ?? "",
        ).trim();

      const state =
        store.get(sessionId);

      if (
        !state ||
        question.length === 0
      ) {
        res.status(400).json({
          error:
            "invalid session or question",
        });

        return;
      }

      const last =
        lastFrames.get(
          sessionId,
        ) || null;

      const frameAgeMs =
        last?.at
          ? Date.now() -
            last.at
          : null;

      const stale =
        frameAgeMs !== null &&
        frameAgeMs > 6000;

      if (!last) {
        res.status(409).json({
          error:
            "no frame available",

          answer:
            "I don't have any camera view yet, so I can't answer that. The camera hasn't produced a frame.",

          confidence: 0,

          mock:
            reasoner.isMock,

          frameId:
            null,

          frameAgeMs:
            null,

          stale: true,
        });

        return;
      }

      const answer =
        await reasoner.answerAboutFrame(
          {
            imageUrl:
              last?.secureUrl ||
              null,

            imageBase64:
              last?.secureUrl
                ? undefined
                : last?.base64 ||
                  null,
          },

          question,
        );

      res.json({
        answer:
          answer.answer,

        confidence:
          answer.confidence,

        mock:
          reasoner.isMock,

        frameId:
          state.frameId,

        frameAgeMs,

        stale,
      });
    } catch (error) {
      console.error(
        "[ask]",
        error,
      );

      res.status(500).json({
        error: "ask failed",

        detail:
          errorMessage(error),
      });
    }
  },
);

/* -------------------------------------------------------------------------- */
/* Observation building                                                       */
/* -------------------------------------------------------------------------- */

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

function estimateDistance(
  objectClass,
  bboxHeight,
) {
  const realHeight =
    REAL_HEIGHT_M[
      objectClass
    ];

  if (
    !realHeight ||
    bboxHeight <= 0.01
  ) {
    return null;
  }

  const distance =
    realHeight /
    (bboxHeight * 1.2);

  return Math.min(
    Math.max(distance, 0.3),
    20,
  );
}

function toSide(bbox) {
  const centerX =
    bbox.x + bbox.w / 2;

  if (centerX < 0.4) {
    return "left";
  }

  if (centerX > 0.6) {
    return "right";
  }

  return "center";
}

function toObservation(
  analysis,
  stateDegraded,
) {
  /* A provider that returned NO usable detection data (quota failure,
   * malformed body, low scene confidence) is EVIDENCE OF NOTHING: it must
   * land in world state as degraded/unknown, never as a confident empty
   * scene (which the world state would otherwise be entitled to read as
   * "path clear"). Same low-confidence constant the degraded path uses. */
  const detectionUnavailable =
    analysis.detectionUnavailable === true;

  /* Degradation hysteresis WITH an exit: a previously degraded world may
   * stay degraded only while THIS analysis still carries no usable
   * evidence (empty or weak detections). A frame with confident detections
   * clears it — without this exit, a single transient outage would keep
   * the world degraded forever (confidence pinned at 0.4), making real
   * recovery impossible. detectionUnavailable still dominates. */
  const usableEvidence =
    Array.isArray(analysis.detections) &&
    analysis.detections.some(
      (d) =>
        typeof d.confidence === "number" &&
        d.confidence >= 0.5,
    );

  const degraded =
    detectionUnavailable ||
    (stateDegraded && !usableEvidence) ||
    (
      typeof analysis.sceneConfidence ===
        "number" &&
      analysis.sceneConfidence < 0.5
    );

  const objects =
    analysis.detections
      .filter(
        (d) =>
          d.confidence >=
          0.35,
      )
      .map(
        (d, index) =>
          makeDetectedObject({
            id: `d${index}`,

            class:
              d.class,

            confidence:
              d.confidence,

            bbox:
              d.bbox,

            side:
              toSide(
                d.bbox,
              ),

            distanceMeters:
              estimateDistance(
                d.class,
                d.bbox.h,
              ),
          }),
      );

  return makeObservation({
    frameId:
      randomId("frame"),

    cloudinaryPublicId:
      analysis.publicId,

    timestamp:
      Date.now(),

    objects,

    caption:
      analysis.caption,

    text:
      analysis.ocrLines,

    confidence:
      degraded
        ? 0.4
        : objects.length > 0
          ? Math.min(
              0.9,
              0.5 +
                objects.length *
                  0.1,
              )
          : detectionUnavailable
            ? 0.45
            : 0.55,
  });
}

/* -------------------------------------------------------------------------- */
/* Answer templates                                                           */
/* -------------------------------------------------------------------------- */

function pathClearAnswer(
  language,
  status,
  vehiclesPresent,
) {
  if (vehiclesPresent) {
    return t3(language, {
      en: "I detect moving vehicles. I cannot confirm that it is safe to cross.",

      hi: "Mujhe chalti gaadiya dikhai hain. Main yah pusti nahi kar sakta ki paar karna surakshit hai.",

      mr: "Mala halati vaahane disat ahet. Rasta olandane surakshit ahe he mi nishchit karu shakto nahi.",
    });
  }

  if (status === "clear") {
    return t3(language, {
      en: "The path is clear. Continue.",

      hi: "Rasta khali hai. Aage badhein.",

      mr: "Marg rickama ahe. Pude ja.",
    });
  }

  if (
    status ===
    "obstructed"
  ) {
    return t3(language, {
      en: "Something is blocking the path ahead.",

      hi: "Aage raaste mein kuch avrodh hai.",

      mr: "Pude margat adthala ahe.",
    });
  }

  return t3(language, {
    en: "I can't confidently identify the path ahead.",

    hi: "Main aage ka rasta spasht roop se nahi dekh pa raha.",

    mr: "Mala pudhil marg spashtapane disat nahi.",
  });
}

function aheadAnswer(state) {
  const bits = [];

  if (
    state.vehicles.length >
    0
  ) {
    bits.push(
      t3(state.language, {
        en: `A ${
          state.vehicles[0]?.class ||
          "vehicle"
        } on your ${
          state.vehicles[0]?.side ||
          "front"
        }.`,

        hi: `Aapki ${sideLabel(
          state.language,
          state.vehicles[0]?.side,
        )} ${objectWordHi(
          state.vehicles[0]?.class ||
            "vehicle",
        )} hai.`,

        mr: `Tumchya ${sideLabelMr(
          state.language,
          state.vehicles[0]?.side,
        )} ${objectWordMr(
          state.vehicles[0]?.class ||
            "vehicle",
        )} ahe.`,
      }),
    );
  }

  const nearest =
    state.walkablePath
      .nearestObstacle;

  if (nearest) {
    bits.push(
      t3(state.language, {
        en: `${capitalize(
          nearest.class,
        )} ahead, about ${Math.round(
          nearest.distanceMeters ??
            2,
        )} metres.`,

        hi: `Aage ${objectWordHi(
          nearest.class,
        )} hai, lagbhag ${Math.round(
          nearest.distanceMeters ??
            2,
        )} meetar.`,

        mr: `Pude ${objectWordMr(
          nearest.class,
        )} ahe, anadaze ${Math.round(
          nearest.distanceMeters ??
            2,
        )} meetar.`,
      }),
    );
  }

  if (
    state.landmarks.length >
    0
  ) {
    const l =
      state.landmarks[0];

    bits.push(
      t3(state.language, {
        en: `A ${l?.class} on your ${l?.side}.`,

        hi: `Aapki ${
          l?.side === "left"
            ? "baiyn"
            : l?.side === "right"
              ? "daiyin"
              : "samne"
        } or ${objectWordHi(
          l?.class ||
            "door",
        )} hai.`,

        mr: `Tumchya ${
          l?.side === "left"
            ? "davikade"
            : l?.side === "right"
              ? "ujvikade"
              : "samor"
        } ${objectWordMr(
          l?.class ||
            "door",
        )} ahe.`,
      }),
    );
  }

  if (
    bits.length ===
    0
  ) {
    return t3(
      state.language,
      {
        en: "The path looks clear ahead.",

        hi: "Aage ka rasta khali lag raha hai.",

        mr: "Pudhil marg rickama disato ahe.",
      },
    );
  }

  return bits
    .slice(0, 2)
    .join(" ");
}

function peopleAnswer(
  language,
  count,
  side,
) {
  if (count === 0) {
    return t3(language, {
      en: "I don't see anyone near you.",

      hi: "Main aapke aas-paas kisi ko nahi dekh raha.",

      mr: "Mala tumchya jval koni disat nahi.",
    });
  }

  return t3(language, {
    en: `Yes, a person near you on your ${
      side || "front"
    }.`,

    hi: `Haan, aapke ${
      side === "left"
        ? "baiyn"
        : side === "right"
          ? "daiyin"
          : "samne"
    } or ek vyakti hai.`,

    mr: `Ho, tumchya ${
      side === "left"
        ? "davikade"
        : side === "right"
          ? "ujvikade"
          : "samor"
    } ek vyakti ahe.`,
  });
}

function findLandmark(
  state,
  target,
) {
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

  const classes =
    aliases[target] || [];

  return state.landmarks.find(
    (l) =>
      classes.indexOf(
        l.class,
      ) !== -1,
  );
}

function findAnswer(
  language,
  objectClass,
  side,
  distance,
) {
  const distanceBit =
    distance !== null
      ? ` about ${Math.round(
          distance,
        )} metres`
      : "";

  return t3(language, {
    en: `The ${objectClass} is on your ${side},${distanceBit}.`,

    hi: `${objectWordHi(
      objectClass,
    )} aapki ${
      side === "left"
        ? "baiyn"
        : side === "right"
          ? "daiyin"
          : "samne"
    } or hai${
      distance !== null
        ? `, lagbhag ${Math.round(
            distance,
          )} meetar`
        : ""
    }.`,

    mr: `${objectWordMr(
      objectClass,
    )} tumchya ${
      side === "left"
        ? "davikade"
        : side === "right"
          ? "ujvikade"
          : "samor"
    } ahe${
      distance !== null
        ? `, anadaze ${Math.round(
            distance,
          )} meetar`
        : ""
    }.`,
  });
}

function notFoundAnswer(
  language,
  target,
) {
  const label =
    target.length > 0
      ? ` (“${target}”)`
      : "";

  return t3(language, {
    en: `I can't find that${label} in the current view.`,

    hi: `Main ise${label} abhi nahi dekh pa raha.`,

    mr: `Mala he${label} sadhya disat nahi.`,
  });
}

function objectWordHi(
  objectClass,
) {
  const table = {
    person: "व्यक्ति",
    car: "गाड़ी",
    motorcycle: "बाइक",
    bus: "बस",
    truck: "ट्रक",
    bicycle: "साइकिल",
    chair: "कुर्सी",
    "potted plant":
      "गमला",
    bench: "बेंच",
    door: "दरवाज़ा",
    staircase: "सीढ़ियाँ",
    sign: "साइन",
    pole: "खंभा",
  };

  return (
    table[objectClass] ||
    objectClass
  );
}

function objectWordMr(
  objectClass,
) {
  const table = {
    person: "व्यक्ती",
    car: "गाडी",
    motorcycle:
      "मोटारसायकल",
    bus: "बस",
    truck: "ट्रक",
    bicycle: "सायकल",
    chair: "खुर्ची",
    "potted plant":
      "भांडे",
    bench: "बाक",
    door: "दार",
    staircase: "जिना",
    sign: "फलक",
    pole: "उभा खांब",
  };

  return (
    table[objectClass] ||
    objectClass
  );
}

function t3(
  language,
  table,
) {
  return (
    table[language] ||
    table.en
  );
}

function formatDistance(
  meters,
) {
  if (
    typeof meters !==
      "number" ||
    !Number.isFinite(meters)
  ) {
    return "an unknown distance";
  }

  if (meters < 1000) {
    return `${Math.round(
      meters,
    )} metres`;
  }

  return `${(
    meters / 1000
  ).toFixed(1)} kilometres`;
}

function capitalize(text) {
  return (
    text.charAt(0).toUpperCase() +
    text.slice(1)
  );
}

function sideLabel(
  language,
  side,
) {
  if (language === "hi") {
    return side === "left"
      ? "बाईं ओर"
      : side === "right"
        ? "दाईं ओर"
        : "सामने";
  }

  return side === "left"
    ? "bain"
    : side === "right"
      ? "dain"
      : "samne";
}

function sideLabelMr(
  language,
  side,
) {
  if (language === "mr") {
    return side === "left"
      ? "डावीकडे"
      : side === "right"
        ? "उजवीकडे"
        : "समोर";
  }

  return side === "left"
    ? "davikade"
    : side === "right"
      ? "ujvikade"
      : "samor";
}

/* -------------------------------------------------------------------------- */
/* Public world                                                               */
/* -------------------------------------------------------------------------- */

function publicWorld(state) {
  const clone =
    structuredClone(state) ||
    null;

  if (clone) {
    // Freshness is judged against the last USEFUL observation
    // (lastSuccessfulAt), not the last frame arrival. During a perception
    // outage, degraded frames keep lastUpdate fresh but cannot extend the
    // validity of the last real observation — the world goes stale when the
    // last success grows old, so old visual facts are never presented as
    // current just because frames keep flowing.
    const visualAt =
      typeof clone.lastSuccessfulAt === "number"
        ? clone.lastSuccessfulAt
        : clone.lastUpdate || 0;

    const ageMs =
      Date.now() -
      visualAt;

    clone.perceptionAgeMs =
      Math.max(0, ageMs);

    clone.stale =
      ageMs > 6000;
  }

  return clone;
}

function randomId(prefix) {
  return (
    prefix +
    "_" +
    Date.now().toString(36) +
    Math.random()
      .toString(36)
      .slice(2, 8)
  );
}

/* -------------------------------------------------------------------------- */
/* Server                                                                     */
/* -------------------------------------------------------------------------- */

app.listen(
  config.port,
  () => {
    console.log(
      `[sarthi] API on http://localhost:${config.port} · media=${media.name} reasoner=${reasoner.name}`,
    );

    console.log(
      `[sarthi] navigation · places=${placesProvider.name} routes=${routesProvider.name}`,
    );

    console.log(
      `[sarthi] CORS: ${
        (config.frontendOrigins || [])
          .length > 0
          ? config.frontendOrigins.join(
              ", ",
            )
          : "localhost/dev only — set FRONTEND_ORIGIN to the deployed frontend origin"
      }`,
    );

    console.log(
      "[sarthi] languages: English · हिन्दी · मराठी",
    );
  },
);