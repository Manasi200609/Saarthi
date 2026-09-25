import { useCallback, useEffect, useRef, useState } from "react";
import { CameraController } from "./services/camera.js";
import { api } from "./services/api.js";
import { useSpeech } from "./hooks/useSpeech.js";
import {
  LANGUAGES,
  languageConfigFor,
  isSupportedLanguage,
} from "../../shared/languages.js";
import { Landing } from "./components/Landing.jsx";
import { Live } from "./components/Live.jsx";

const FRAME_INTERVAL_MS = 4500;

export function App() {
  const [phase, setPhase] = useState("landing");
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
  // Device diagnostics: why the last capture was skipped (dark/obstructed/…).
  const [frameQuality, setFrameQuality] = useState("");

  const videoRef = useRef(null);
  const cameraRef = useRef(null);
  const sessionIdRef = useRef(null);
  const liveRef = useRef(false);
  const liveEndedRef = useRef(false);
  const busyRef = useRef(false);
  const speakingRef = useRef(false);
  const languageRef = useRef("en");
  const phaseRef = useRef(phase);
  const timerRef = useRef(null);

  const speech = useSpeech("en");

  useEffect(() => {
    api.health()
      .then((h) => {
        setHealth(h);
        // Provider degradation notices (e.g. credentials missing -> mock)
        // must be visible so mock mode is never mistaken for real perception.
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

  const pushTranscript = useCallback((who, text) => {
    setTranscript((prev) => {
      const next = prev.concat({ who, text });
      const keep = next.slice(-40);
      return keep;
    });
  }, []);

  // --------------------------------------------------------------- camera ---
  /** Surface camera death/errors; tear the live session down only if one is active. */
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

  /** The Live view mounts a fresh <video>; re-attach the running stream to it. */
  const handleLiveVideoRef = useCallback((element) => {
    if (element && cameraRef.current) {
      cameraRef.current.attach(element);
    }
  }, []);

  // ------------------------------------------------------------------ loop --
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
    if (busyRef.current || speakingRef.current) {
      scheduleTick();
      return;
    }
    const sessionId = sessionIdRef.current;
    const frameStatus = {};
    const frame =
      cameraRef.current && cameraRef.current.captureFrame(null, null, frameStatus);
    setFrameQuality(frameStatus.quality || "");
    if (!sessionId) return;
    if (!frame) {
      if (cameraRef.current && !cameraRef.current.isActive) {
        handleCameraError("Camera stopped — no live video is available.");
      } else {
        setErrorKind("camera");
        // Honest reason, not a generic failure: a dark or covered lens is
        // environmental, not a broken camera.
        const reasons = {
          dark: "The camera sees almost no light. Move to a better-lit area or uncover the lens.",
          obstructed: "The camera view is blocked or too uniform. Uncover the lens and point it along your path.",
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
      setStage("decide");
      await sleep(400);
      if (liveRef.current && result.speak) {
        setStage("speak");
        await speakAsync(result.decision.message, result.decision.language);
        pushTranscript("system", result.decision.message);
      }
    } catch (err) {
      // Transient loop error (network/timeout/502): surfaced, never hidden;
      // the loop continues so recovery is visible on the next tick.
      setError(err && err.message ? err.message : String(err));
      setErrorKind("transient");
    } finally {
      setStage("idle");
      busyRef.current = false;
      if (liveRef.current) scheduleTick();
    }
  }, [pushTranscript, setError, scheduleTick]);

  const applyFrameResult = useCallback((result) => {
    setWorld(result.worldState);
    setLastFrame(result);
    setMock(Boolean(result.mock));
  }, []);

  const speakAsync = useCallback(
    (text, lang) =>
      new Promise((resolve) => {
        speakingRef.current = true;
        speech.speak(
          text,
          lang || languageRef.current,
          () => {
            speakingRef.current = false;
            resolve();
          },
        );
      }),
    [speech],
  );

  const sleep = (ms) =>
    new Promise((resolve) => {
      window.setTimeout(resolve, ms);
    });

  // ----------------------------------------------------------------- start --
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
      const greeting = greetingFor(languageRef.current);
      pushTranscript("system", greeting);
      setStage("speak");
      await speakAsync(greeting, languageRef.current);
      setStage("idle");
      scheduleTick();
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      if (/permission|denied|NotAllowed|NotAllowedError/i.test(message)) {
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
  }, [handleCameraEnded, pushTranscript, scheduleTick, speakAsync]);

  const endAssistance = useCallback(async () => {
    if (liveEndedRef.current) return;
    liveEndedRef.current = true;
    liveRef.current = false;
    phaseRef.current = "landing";
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const sessionId = sessionIdRef.current;
    sessionIdRef.current = null;
    // Stop the camera before speaking the farewell so tracks are released
    // promptly, then clean the server session up.
    cameraRef.current && cameraRef.current.stop();
    speech.stopListening();
    speech.speak(farewellFor(languageRef.current), languageRef.current);
    setWorld(null);
    setLastFrame(null);
    setMock(false);
    setStage("idle");
    setPhase("landing");
    if (sessionId) {
      await api.endSession(sessionId).catch(() => {});
    }
  }, [speech]);

  // ------------------------------------------------------------------ voice --
  const handleUtterance = useCallback(
    async (utterance) => {
      setHeard(utterance);
      pushTranscript("user", utterance);
      const lower = utterance.toLowerCase();
      if (phaseRef.current !== "live") {
        if (/(start|शुरू|सुरू|सुरु|चालू)/.test(lower)) {
          await startAssistance();
        }
        return;
      }
      const sessionId = sessionIdRef.current;
      if (!sessionId || liveEndedRef.current) return;
      try {
        const result = await api.sendIntent(sessionId, utterance);
        if (result.language) {
          const newLang = isSupportedLanguage(result.language)
            ? result.language
            : "en";
          if (newLang !== languageRef.current) {
            setLanguage(newLang);
            languageRef.current = newLang;
          }
        }
        if (result.intent.id === "STOP_ASSISTANCE") {
          if (result.response) {
            await speakAsync(result.response, result.intent.language);
          }
          pushTranscript("system", result.response || "");
          await endAssistance();
          return;
        }
        if (result.ocrRequested) {
          setStage("observe");
          const frame = cameraRef.current && cameraRef.current.captureFrame();
          if (frame) {
            const analysed = await api.sendFrame(sessionId, frame, true);
            applyFrameResult(analysed);
            const signText = analysed.observation.text
              ? analysed.observation.text
                  .filter((line) => line.length > 1)
                  .slice(0, 4)
                  .join(". ")
              : "";
            const message = signText
              ? `${result.response || ""} ${signText}`.trim()
              : analysed.decision.message || result.response || "";
            pushTranscript("system", message);
            setStage("speak");
            await speakAsync(message, analysed.decision.language);
          }
        } else if (result.response) {
          pushTranscript("system", result.response);
          setStage("speak");
          await speakAsync(result.response, result.intent.language);
        }
      } catch (err) {
        setError(
          err && err.message ? err.message : String(err),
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

  // ------------------------------------------------------------------- view --
  const hudObjects =
    world
      ? world.vehicles.concat(world.obstacles).concat(world.landmarks)
      : [];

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
      videoRef={videoRef}
      onLiveVideoRef={handleLiveVideoRef}
      onMic={() => toggleMic()}
      onQuickCommand={(u) => handleUtterance(u)}
      onEnd={() => endAssistance()}
    />
  );
}

function greetingFor(language) {
  switch (language) {
    case "hi":
      return "सहायता शुरू। कैमरा सक्रिय है।";
    case "mr":
      return "मदत सुरू झाली. कॅमेरा सुरू आहे.";
    default:
      return "Assistance started. Camera is active.";
  }
}

function farewellFor(language) {
  switch (language) {
    case "hi":
      return "सहायता बंद। अपना ध्यान रखें।";
    case "mr":
      return "मदत बंद झाली. काळजी घ्या.";
    default:
      return "Assistance ended. Take care.";
  }
}
