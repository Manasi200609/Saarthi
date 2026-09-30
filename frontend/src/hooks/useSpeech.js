import { useCallback, useEffect, useRef, useState } from "react";
import { WebSpeechStt, WebSpeechTts } from "../services/speech.js";
import { languageConfigFor, isSupportedLanguage } from "../../../shared/languages.js";

export function useSpeech(defaultLanguage) {
  defaultLanguage = defaultLanguage || "en";
  if (!isSupportedLanguage(defaultLanguage)) defaultLanguage = "en";

  const sttRef = useRef(null);
  const ttsRef = useRef(null);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [lastHeard, setLastHeard] = useState("");
  const languageRef = useRef(defaultLanguage);
  const onUtteranceRef = useRef(null);

  useEffect(() => {
    sttRef.current = new WebSpeechStt();
    ttsRef.current = new WebSpeechTts();

    return () => {
      sttRef.current && sttRef.current.stop();
      ttsRef.current && ttsRef.current.cancel();
    };
  }, []);

  useEffect(() => {
    languageRef.current = isSupportedLanguage(defaultLanguage) ? defaultLanguage : "en";
  }, [defaultLanguage]);

  const speak = useCallback(
    (text, language, onEnd) => {
      if (!text) {
        onEnd && onEnd();
        return;
      }
      const lang =
        language && isSupportedLanguage(language)
          ? language
          : languageRef.current;
      // While speaking we pause listening to avoid hearing ourselves.
      sttRef.current && sttRef.current.stop();
      ttsRef.current && ttsRef.current.speak(text, lang, onEnd);
    },
    [],
  );

  const startListening = useCallback((onUtterance) => {
    const stt = sttRef.current;
    if (!stt || !stt.supported) return;
    onUtteranceRef.current = onUtterance;
    setListening(true);
    setInterim("");
    stt.start(
      languageRef.current,
      (result) => {
        if (result.isFinal && result.transcript.trim().length > 0) {
          setLastHeard(result.transcript.trim());
          setInterim("");
          onUtteranceRef.current && onUtteranceRef.current(
            result.transcript.trim(),
          );
        } else {
          setInterim(result.transcript);
        }
      },
      () => {
        setListening(false);
        setInterim("");
      },
    );
  }, []);

  const stopListening = useCallback(() => {
    sttRef.current && sttRef.current.stop();
    setListening(false);
  }, []);

  /** Immediate TTS interruption — used when a CRITICAL hazard must
   * preempt whatever is currently being spoken. */
  const cancel = useCallback(() => {
    ttsRef.current && ttsRef.current.cancel();
  }, []);

  return {
    speak,
    cancel,
    startListening,
    stopListening,
    listening,
    interim,
    lastHeard,
  };
}
