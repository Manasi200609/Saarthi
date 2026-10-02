import { useCallback, useEffect, useRef, useState } from "react";
import { CameraController } from "./services/camera.js";
import { api } from "./services/api.js";
import { LocationService } from "./services/location.js";
import { useSpeech } from "./hooks/useSpeech.js";
import {
  languageConfigFor,
  isSupportedLanguage,
} from "../../shared/languages.js";
import { Landing } from "./components/Landing.jsx";
import { Live } from "./components/Live.jsx";
import { Splash } from "./components/Splash.jsx";

const FRAME_INTERVAL_MS = 4500;

/* Hard ceiling for the perception retry delay honored from the backend's
 * retryAfterMs during a provider outage. The backend caps it at 15 s; this
 * local bound is defense-in-depth against a malicious/buggy value and is
 * independent of any user input. */
const PERCEPTION_RETRY_MAX_MS = 15000;

export function App() {
  // The app's own brief splash screen precedes the landing phase. Purely
  // visual: it delays no permission prompt, API call, or state Sarthi
  // depends on — every hook below runs normally while it shows.
  const [phase, setPhase] = useState("splash");
  const [language, setLanguage] = useState("en");
  const [health, setHealth] = useState(null);
  const [error, setError] = useState(null);
  const [errorKind, setErrorKind] = useState("transient");

  const [stage, setStage] = useState("idle");
  const [world, setWorld] = useState(null);
  const [lastFrame, setLastFrame] = useState(null);
  const [latencyMs, setLatencyMs] = useState(null);
  const [transcript, setTranscript] = useState([]);
  const [heard, setHeard] = useState("");
  const [mock, setMock] = useState(false);
  const [notice, setNotice] = useState("");

  // Device diagnostics.
  const [frameQuality, setFrameQuality] = useState("");

  // Device GPS state.
  const [position, setPosition] = useState(null);
  const [locationStatus, setLocationStatus] = useState("idle");

  // Navigation state.
  const [navigation, setNavigation] = useState({
    status: "IDLE",
    destination: null,
    selectedPlace: null,
    route: null,
    currentStep: null,
    nextStep: null,
    distanceToNextM: null,
    progress: 0,
  });

  const videoRef = useRef(null);
  const cameraRef = useRef(null);
  const sessionIdRef = useRef(null);
  const liveRef = useRef(false);
  const liveEndedRef = useRef(false);
  const busyRef = useRef(false);
  const speakingRef = useRef(false);

  /*
   * Perception-outage UX state (driven by the backend's HTTP 200 degraded
   * frame): the backend returns a single bounded retry delay per
   * consecutive failure (exponential 2 s..15 s). Until it elapses the
   * frame loop idles WITHOUT capturing or uploading anything — no queue of
   * stale frames builds up and a rate-limited provider gets breathing
   * space. Recovery needs no user action: the loop keeps ticking and the
   * next eligible tick simply succeeds. GPS updates and navigation run on
   * their own independent single-flight loops and are unaffected.
   */
  const perceptionRetryUntilRef = useRef(0);

  // One navigation update in flight at a time; never overlapping requests.
  const navigationUpdateRef = useRef(false);
  const navLastSentRef = useRef(null);
  const navStatusRef = useRef("IDLE");
  // While set, a CRITICAL hazard owns the audio channel: queued navigation
  // messages are dropped instead of talking over it.
  const criticalUntilRef = useRef(0);

  // GPS service.
  const locationRef = useRef(null);

  // Keep the latest GPS position available synchronously.
  // React state updates are asynchronous, so navigation intent handling
  // should read from this ref rather than relying only on `position`.
  const positionRef = useRef(null);

  const languageRef = useRef("en");
  const phaseRef = useRef(phase);
  const timerRef = useRef(null);

  const endSplash = useCallback(() => {
    setPhase((current) => (current === "splash" ? "landing" : current));
  }, []);

  /* The speech hook tracks the SELECTED language so speech recognition uses
   * the matching model (hi-IN / mr-IN / en-IN). Hardcoding "en" here would
   * make Hindi/Marathi voice commands unrecognizable regardless of the
   * language picker. */
  const speech = useSpeech(language);

  useEffect(() => {
    api.health()
      .then((h) => {
        setHealth(h);

        if (Array.isArray(h?.notices) && h.notices.length > 0) {
          setNotice(h.notices.join(" "));
        }
      })
      .catch(() => setHealth(null));

    return () => {
      liveRef.current = false;

      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }

      cameraRef.current && cameraRef.current.stop();
    };
  }, []);

  useEffect(() => {
    languageRef.current = language;
  }, [language]);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  // -------------------------------------------------------------- GPS setup ---

  useEffect(() => {
    locationRef.current = new LocationService({
      enableHighAccuracy: true,
      timeoutMs: 10000,
      maximumAgeMs: 5000,
    });

    return () => {
      locationRef.current?.stopWatch();
      locationRef.current = null;
      positionRef.current = null;
    };
  }, []);

  // ---------------------------------------------------------- GPS live watch ---

  useEffect(() => {
    if (phase !== "live") return;

    const locationService = locationRef.current;

    if (!locationService) {
      setLocationStatus("unavailable");
      return;
    }

    let pollTimer = null;
    let cancelled = false;

    const updateLocation = () => {
      if (cancelled) return;

      const currentPosition = locationService.position;

      if (currentPosition) {
        // Keep both state and ref synchronized.
        positionRef.current = currentPosition;
        setPosition(currentPosition);

        setLocationStatus(
          locationService.isFresh() ? "active" : "stale",
        );
      }

      pollTimer = window.setTimeout(updateLocation, 1000);
    };

    const startLocation = async () => {
      setLocationStatus("requesting");

      const permission = await locationService.requestPermission();

      if (cancelled) return;

      if (permission !== "ACTIVE") {
        setLocationStatus(permission.toLowerCase());
        return;
      }

      if (locationService.position) {
        positionRef.current = locationService.position;
        setPosition(locationService.position);
      }

      setLocationStatus("active");

      locationService.startWatch();
      updateLocation();
    };

    startLocation();

    return () => {
      cancelled = true;

      if (pollTimer) {
        window.clearTimeout(pollTimer);
        pollTimer = null;
      }

      locationService.stopWatch();
    };
  }, [phase]);

  const pushTranscript = useCallback((who, text) => {
    setTranscript((prev) => {
      const next = prev.concat({ who, text });
      return next.slice(-40);
    });
  }, []);

  // --------------------------------------------------------------- camera ---

  const handleCameraError = useCallback(
    (message) => {
      if (liveEndedRef.current) return;

      setErrorKind("camera");
      setError(message);

      if (!liveRef.current) return;

      liveEndedRef.current = true;
      liveRef.current = false;

      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }

      const sessionId = sessionIdRef.current;
      sessionIdRef.current = null;

      speech.stopListening();
      cameraRef.current && cameraRef.current.stop();

      setWorld(null);
      setLastFrame(null);
      setMock(false);
      setStage("idle");
      setPhase("landing");

      if (sessionId) {
        api.endSession(sessionId).catch(() => {});
      }
    },
    [speech],
  );

  const handleCameraEnded = useCallback(() => {
    handleCameraError("Camera stopped — the stream ended unexpectedly.");
  }, [handleCameraError]);

  const handleLiveVideoRef = useCallback((element) => {
    if (element && cameraRef.current) {
      cameraRef.current.attach(element);
    }
  }, []);

  // ------------------------------------------------------------------ loop ---

  const scheduleTick = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }

    timerRef.current = window.setTimeout(() => {
      tick();
    }, FRAME_INTERVAL_MS);
  }, []);

  const tick = useCallback(async () => {
    if (!liveRef.current || liveEndedRef.current) return;

    // Perception continues even while a navigation instruction is being
    // spoken: a hazard must never wait for navigation audio to finish.
    if (busyRef.current) {
      scheduleTick();
      return;
    }

    /*
     * Outage backoff: during a transient perception failure the backend
     * returned HTTP 200 + retryAfterMs. Until it elapses (bounded locally
     * by PERCEPTION_RETRY_MAX_MS) the loop captures and uploads NOTHING;
     * the tick itself continues, so recovery is picked up on the very next
     * slot with no user action.
     */
    if (Date.now() < perceptionRetryUntilRef.current) {
      scheduleTick();
      return;
    }

    const sessionId = sessionIdRef.current;

    const frameStatus = {};

    const frame =
      cameraRef.current &&
      cameraRef.current.captureFrame(null, null, frameStatus);

    setFrameQuality(frameStatus.quality || "");

    if (!sessionId) return;

    if (!frame) {
      if (cameraRef.current && !cameraRef.current.isActive) {
        handleCameraError("Camera stopped — no live video is available.");
      } else {
        setErrorKind("camera");

        const reasons = {
          dark: "The camera sees almost no light. Move to a better-lit area or uncover the lens.",
          obstructed:
            "The camera view is blocked or too uniform. Uncover the lens and point it along your path.",
        };

        setError(
          reasons[frameStatus.quality] ||
            "Waiting for a usable camera frame…",
        );
      }

      scheduleTick();
      return;
    }

    busyRef.current = true;

    const startedAt = performance.now();

    setStage("observe");

    try {
      const result = await api.sendFrame(sessionId, frame);

      setLatencyMs(Math.round(performance.now() - startedAt));

      applyFrameResult(result);
      navigationUpdate("movement");

      const critical =
        result.decision && result.decision.priority === "CRITICAL";

      if (critical) {
        // CRITICAL hazards preempt whatever is on the audio channel right
        // now, including navigation instructions mid-sentence.
        criticalUntilRef.current = Date.now() + 10000;

        speech.cancel();
        speakingRef.current = false;
      }

      setStage("decide");

      if (!critical) {
        await sleep(400);
      }

      if (liveRef.current && result.speak) {
        /*
         * Outage speech discipline: the backend's shouldAnnounce already
         * encodes the full policy (once per 20 s cooldown + one-time
         * sustained-outage escalation), so a degraded frame speaks only
         * when the backend says so; repeated degraded frames carry
         * speak:false and stay silent here. Recovery is silent — normal
         * perception output (and navigation instructions) simply resumes,
         * so perception messages never drown navigation.
         */
        if (!(result.perceptionUnavailable === true && !result.shouldAnnounce)) {
          setStage("speak");

          await speakAsync(
            result.decision.message,
            result.decision.language,
          );

          pushTranscript("system", result.decision.message);
        }
      }

      // Crossing interaction prompts are spoken ahead of everything else
      // except CRITICAL decisions.
      const crossingMsg =
        result.crossing && result.crossing.speak;

      if (liveRef.current && crossingMsg) {
        setStage("speak");

        if (!critical) {
          speech.cancel();
          speakingRef.current = false;
        }

        await speakAsync(crossingMsg, languageRef.current);

        pushTranscript("system", crossingMsg);
      }
    } catch (err) {
      /* Transient provider failures (429 / timeout / 5xx) arrive as the
       * backend's honest degraded frame — they never throw here. Anything
       * that DOES throw is surfaced calmly: a raw provider payload is
       * diagnostic noise for a blind user, not a message. The frame loop
       * continues either way (finally: scheduleTick). */
      const message = err && err.message ? err.message : String(err);

      /* Bound the retry wait if this failure is a perception outage; a
       * non-perception error leaves the existing retryUntil alone. The
       * frame loop keeps ticking either way (finally -> scheduleTick). */
      const isPerceptionOutage =
        /\{\\?"error|perception provider failed|rate limited|timed out/i.test(
          message,
        ) || /timed out after|network error/i.test(message);

      if (isPerceptionOutage) {
        perceptionRetryUntilRef.current =
          Date.now() + PERCEPTION_RETRY_MAX_MS;
      }

      setError(
        isPerceptionOutage
          ? "Perception is temporarily unavailable. Keeping you guided — trying again."
          : message,
      );
      setErrorKind("transient");
    } finally {
      setStage("idle");
      busyRef.current = false;

      if (liveRef.current) {
        scheduleTick();
      }
    }
  }, [
    handleCameraError,
    pushTranscript,
    scheduleTick,
  ]);

  const applyFrameResult = useCallback((result) => {
    setWorld(result.worldState);
    setLastFrame(result);
    setMock(Boolean(result.mock));

    /*
     * Perception-outage bookkeeping (HTTP 200 honest degraded frame):
     * arm the bounded backoff from the backend's retryAfterMs (clamped —
     * never trust an unbounded value). Normal frames carry no
     * retryAfterMs and leave the (already elapsed) gate alone.
     */
    if (result.perceptionUnavailable === true) {
      const retryAfterMs = Number(result.retryAfterMs);
      const clampedMs =
        Number.isFinite(retryAfterMs) && retryAfterMs > 0
          ? Math.min(retryAfterMs, PERCEPTION_RETRY_MAX_MS)
          : PERCEPTION_RETRY_MAX_MS;

      perceptionRetryUntilRef.current = Date.now() + clampedMs;
    }

    // The backend may include navigation state alongside perception.
    if (result.navigation) {
      setNavigation(normalizeNavigation(result.navigation));
      navStatusRef.current = result.navigation.status || "IDLE";
    }
  }, []);

  const speakNow = useCallback(
    (text, lang) =>
      new Promise((resolve) => {
        speakingRef.current = true;

        /* Watchdog: some Android Chrome speech engines occasionally never
         * fire onend/onerror. Without this, the awaiting caller (frame loop
         * or session start) would stall FOREVER and the perception loop
         * would freeze mid-demo. 12 s comfortably exceeds the longest
         * scripted message; a late real onend is a no-op after resolve. */
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          speakingRef.current = false;
          resolve();
        };
        const watchdog = setTimeout(finish, 12000);

        speech.speak(text, lang || languageRef.current, () => {
          clearTimeout(watchdog);
          finish();
        });
      }),
    [speech],
  );

  /*
   * Send ONE navigation update when warranted:
   * - never concurrently (single-flight guard)
   * - never with stale GPS (freshness checked against device timestamp)
   * - stationary sessions throttle to one update per 15 s
   * - terminal states (REACHED/FAILED) stop navigation traffic entirely
   */
  const navigationUpdate = useCallback(
    async (reason) => {
      const sessionId = sessionIdRef.current;
      const locationService = locationRef.current;

      if (!sessionId || !locationService) return;
      if (navigationUpdateRef.current) return;

      if (
        navStatusRef.current === "REACHED" ||
        navStatusRef.current === "FAILED"
      ) {
        return;
      }

      const fix = locationService.position;

      if (!fix || !locationService.isFresh()) return;

      const now = Date.now();

      if (reason === "movement" && navLastSentRef.current) {
        const last = navLastSentRef.current;
        const moved =
          Math.abs(fix.lat - last.lat) + Math.abs(fix.lng - last.lng);
        const elapsed = now - last.at;

        if (moved < 0.00005 && elapsed < 15000) return;
      } else if (
        reason !== "movement" &&
        navLastSentRef.current &&
        now - navLastSentRef.current.at < 2000
      ) {
        return;
      }

      navigationUpdateRef.current = true;

      try {
        navLastSentRef.current = { lat: fix.lat, lng: fix.lng, at: now };

        const result = await api.updateNavigation(sessionId, {
          lat: fix.lat,
          lng: fix.lng,
          accuracyM: fix.accuracyM,
          timestamp: fix.timestamp,
        });

        if (!liveRef.current) return;

        if (result.navigation) {
          setNavigation(normalizeNavigation(result.navigation));
          navStatusRef.current = result.navigation.status || "IDLE";
        }

        if (Array.isArray(result.speak)) {
          for (const message of result.speak) {
            if (!message) continue;

            // A recent CRITICAL hazard owns the channel; drop stale
            // navigation chatter instead of talking over it.
            if (Date.now() < criticalUntilRef.current) break;

            pushTranscript("system", message);
            await speakNow(message);
          }
        }
      } catch {
        // Navigation updates are best-effort; perception remains primary.
      } finally {
        navigationUpdateRef.current = false;
      }
    },
    [pushTranscript, speakNow],
  );

  const speakAsync = useCallback(
    (text, lang) =>
      new Promise((resolve) => {
        speakingRef.current = true;

        /* Same Android-Chrome missing-onend watchdog as speakNow: without
         * it a hung utterance never resolves and startAssistance never
         * reaches scheduleTick() — the demo would sit silent and dead. */
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          speakingRef.current = false;
          resolve();
        };
        const watchdog = setTimeout(finish, 12000);

        speech.speak(text, lang || languageRef.current, () => {
          clearTimeout(watchdog);
          finish();
        });
      }),
    [speech],
  );

  const sleep = (ms) =>
    new Promise((resolve) => {
      window.setTimeout(resolve, ms);
    });

  // ----------------------------------------------------------------- start ---

  const startAssistance = useCallback(async () => {
    setError(null);
    setErrorKind("transient");
    setPhase("starting");

    const camera = new CameraController();

    try {
      await camera.start(
        videoRef.current,
        () => handleCameraEnded(),
      );

      cameraRef.current = camera;

      const session = await api.startSession(languageRef.current);

      sessionIdRef.current = session.sessionId;
      liveRef.current = true;
      liveEndedRef.current = false;

      phaseRef.current = "live";

      setPhase("live");
      setTranscript([]);

      setNavigation(emptyNavigation());
      navStatusRef.current = "IDLE";
      navLastSentRef.current = null;
      navigationUpdateRef.current = false;

      const greeting = greetingFor(languageRef.current);

      pushTranscript("system", greeting);

      setStage("speak");

      await speakAsync(
        greeting,
        languageRef.current,
      );

      setStage("idle");

      scheduleTick();
    } catch (err) {
      const message =
        err && err.message
          ? err.message
          : String(err);

      if (
        /permission|denied|NotAllowed|NotAllowedError/i.test(
          message,
        )
      ) {
        setError(
          "Camera permission was denied. Allow camera access in your browser settings, then start assistance again.",
        );
      } else {
        setError(`Camera failed to start. ${message}`);
      }

      setErrorKind("camera");
      setPhase("landing");

      camera.stop();
      cameraRef.current = null;
    }
  }, [
    handleCameraEnded,
    pushTranscript,
    scheduleTick,
    speakAsync,
  ]);

  const endAssistance = useCallback(async () => {
    if (liveEndedRef.current) return;

    liveEndedRef.current = true;
    liveRef.current = false;
    phaseRef.current = "landing";

    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    navStatusRef.current = "IDLE";
    navLastSentRef.current = null;
    navigationUpdateRef.current = false;

    const sessionId = sessionIdRef.current;
    sessionIdRef.current = null;

    cameraRef.current && cameraRef.current.stop();

    speech.stopListening();

    speech.speak(
      farewellFor(languageRef.current),
      languageRef.current,
    );

    locationRef.current?.stopWatch();

    positionRef.current = null;
    setPosition(null);
    setLocationStatus("idle");

    setNavigation(emptyNavigation());

    setWorld(null);
    setLastFrame(null);
    setMock(false);
    setStage("idle");
    setPhase("landing");

    if (sessionId) {
      await api.endSession(sessionId).catch(() => {});
    }
  }, [speech]);

  // ------------------------------------------------------------------ voice ---

  const handleUtterance = useCallback(
    async (utterance) => {
      setHeard(utterance);
      pushTranscript("user", utterance);

      const lower = utterance.toLowerCase();

      if (phaseRef.current !== "live") {
        if (
          /(start|शुरू|सुरू|सुरु|चालू)/.test(lower)
        ) {
          await startAssistance();
        }

        return;
      }

      const sessionId = sessionIdRef.current;

      if (!sessionId || liveEndedRef.current) return;

      try {
        /*
         * Use the LocationService's current position rather than the
         * React `position` state. This guarantees we send the latest
         * GPS reading available at the exact moment the user asks
         * for navigation.
         */
        const currentLocation =
          getFreshLocation(locationRef.current, positionRef.current);

        const result = await api.sendIntent(
          sessionId,
          utterance,
          currentLocation,
        );

        /*
         * Navigation responses contain the complete navigation state.
         * Store it immediately so Live.jsx / SarthiMap.jsx can render:
         *
         * - destination
         * - selected place
         * - route
         * - next maneuver
         * - distance
         * - progress
         */
        if (result.navigation) {
          setNavigation(
            normalizeNavigation(result.navigation),
          );
        }

        if (result.language) {
          const newLang = isSupportedLanguage(
            result.language,
          )
            ? result.language
            : "en";

          if (newLang !== languageRef.current) {
            setLanguage(newLang);
            languageRef.current = newLang;
          }
        }

        if (
          result.intent?.id === "STOP_ASSISTANCE"
        ) {
          if (result.response) {
            await speakAsync(
              result.response,
              result.intent.language,
            );
          }

          pushTranscript(
            "system",
            result.response || "",
          );

          await endAssistance();

          return;
        }

        if (result.ocrRequested) {
          setStage("observe");

          const frame =
            cameraRef.current &&
            cameraRef.current.captureFrame();

          if (frame) {
            const analysed = await api.sendFrame(
              sessionId,
              frame,
              true,
            );

            applyFrameResult(analysed);

            const signText =
              analysed.observation?.text
                ? analysed.observation.text
                    .filter(
                      (line) => line.length > 1,
                    )
                    .slice(0, 4)
                    .join(". ")
                : "";

            const message = signText
              ? `${result.response || ""} ${signText}`.trim()
              : analysed.decision?.message ||
                result.response ||
                "";

            pushTranscript(
              "system",
              message,
            );

            setStage("speak");

            await speakAsync(
              message,
              analysed.decision?.language,
            );
          }
        } else if (result.response) {
          pushTranscript(
            "system",
            result.response,
          );

          setStage("speak");

          await speakAsync(
            result.response,
            result.intent?.language,
          );
        }
      } catch (err) {
        setError(
          err && err.message
            ? err.message
            : String(err),
        );
      } finally {
        setStage("idle");
      }
    },
    [
      applyFrameResult,
      endAssistance,
      pushTranscript,
      speakAsync,
      startAssistance,
    ],
  );

  const toggleMic = useCallback(() => {
    if (speech.listening) {
      speech.stopListening();
    } else {
      speech.startListening((utterance) => {
        handleUtterance(utterance);
      });
    }
  }, [handleUtterance, speech]);

  // ------------------------------------------------------------------- view ---

  const hudObjects = world
    ? world.vehicles
        .concat(world.obstacles)
        .concat(world.landmarks)
    : [];

  if (phase === "splash") {
    return <Splash onDone={endSplash} />;
  }

  return phase !== "live" ? (
    <Landing
      phase={phase}
      language={language}
      health={health}
      error={error}
      errorKind={errorKind}
      heard={heard}
      listening={speech.listening}
      onLanguage={(l) => setLanguage(l)}
      onStart={() => startAssistance()}
      onMic={() => toggleMic()}
      videoRef={videoRef}
    />
  ) : (
    <Live
      stage={stage}
      world={world}
      lastFrame={lastFrame}
      latencyMs={latencyMs}
      hudObjects={hudObjects}
      transcript={transcript}
      heard={heard}
      interim={speech.interim}
      listening={speech.listening}
      language={language}
      health={health}
      error={error}
      errorKind={errorKind}
      mock={mock}
      notice={notice}
      frameQuality={frameQuality}
      position={position}
      locationStatus={locationStatus}
      navigation={navigation}
      videoRef={videoRef}
      onLiveVideoRef={handleLiveVideoRef}
      onMic={() => toggleMic()}
      onQuickCommand={(u) => handleUtterance(u)}
      onEnd={() => endAssistance()}
    />
  );
}

function emptyNavigation() {
  return {
    status: "IDLE",
    destination: null,
    selectedPlace: null,
    route: null,
    currentStep: null,
    nextStep: null,
    distanceToNextM: null,
    progress: 0,
  };
}

function normalizeNavigation(navigation) {
  if (!navigation || typeof navigation !== "object") {
    return emptyNavigation();
  }

  return {
    status: navigation.status || "IDLE",
    destination: navigation.destination || null,
    selectedPlace: navigation.selectedPlace || null,
    route: navigation.route || null,
    currentStep: navigation.currentStep || null,
    nextStep: navigation.nextStep || null,
    distanceToNextM:
      Number.isFinite(navigation.distanceToNextM)
        ? navigation.distanceToNextM
        : null,
    progress:
      Number.isFinite(navigation.progress)
        ? Math.max(0, Math.min(1, navigation.progress))
        : 0,
  };
}

/**
 * Only send GPS to navigation when it is actually fresh.
 *
 * A stale GPS position must never silently become the origin for a
 * navigation request.
 */
function getFreshLocation(locationService, fallbackPosition) {
  if (locationService?.position && locationService.isFresh()) {
    return locationService.position;
  }

  if (fallbackPosition && locationService?.isFresh?.()) {
    return fallbackPosition;
  }

  return null;
}

function greetingFor(language) {
  switch (language) {
    case "hi":
      return "सहायता शुरू। कैमरा सक्रिय है.";

    case "mr":
      return "मदत सुरू झाली. कॅमेरा सुरू आहे.";

    default:
      return "Assistance started. Camera is active.";
  }
}

function farewellFor(language) {
  switch (language) {
    case "hi":
      return "सहायता बंद। अपना ध्यान रखें.";

    case "mr":
      return "मदत बंद झाली. काळजी घ्या.";

    default:
      return "Assistance ended. Take care.";
  }
}