/**
 * Speech providers. Web Speech now (on-device, instant, free); a cloud provider
 * (Sarvam/Google) can slot in behind the same interfaces later.
 */
import {
  languageConfigFor,
  isSupportedLanguage,
} from "../../../shared/languages.js";

// ---------------------------------------------------------------------------
// Web Speech implementations
// ---------------------------------------------------------------------------
function getRecognitionCtor() {
  const w = window;
  const ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
  if (typeof ctor === "function") return ctor;
  return null;
}

export class WebSpeechStt {
  constructor() {
    this.supported = getRecognitionCtor() !== null;
    this._recognition = null;
    this._active = false;
    /* Monotonic generation token: a dying recognition's late onend/onerror
     * must not clobber the state of a NEWER start() — on Android Chrome a
     * stop() does not always synchronously end the old engine, and that race
     * would clear the listening state of the session that just began. */
    this._generation = 0;
  }

  start(language, onResult, onEnd) {
    const Ctor = getRecognitionCtor();
    if (!Ctor) return;
    this.stop();
    const generation = ++this._generation;
    const recognition = new Ctor();
    recognition.lang = languageConfigFor(language).bcp47;
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onresult = (event) => {
      if (generation !== this._generation) return; // stale session
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (!result) continue;
        const transcript = result[0]?.transcript || "";
        onResult({ transcript, isFinal: result.isFinal });
      }
    };
    recognition.onerror = () => {
      if (generation !== this._generation) return; // stale session
      this._active = false;
      onEnd && onEnd();
    };
    recognition.onend = () => {
      if (generation !== this._generation) return; // stale session
      if (!this._active) return; // onerror already ended this session
      this._active = false;
      onEnd && onEnd();
    };

    this._recognition = recognition;
    this._active = true;
    try {
      recognition.start();
    } catch {
      this._active = false;
    }
  }

  stop() {
    this._generation += 1; // invalidate every callback of the old session
    if (this._recognition) {
      this._active = false;
      try {
        this._recognition.stop();
      } catch {
        /* already stopped */
      }
      this._recognition = null;
    }
  }
}

export class WebSpeechTts {
  constructor() {
    this._voiceCache = [];
    this._lastVoiceLookup = 0;
  }

  speak(text, language, onEnd) {
    if (!("speechSynthesis" in window)) {
      onEnd && onEnd();
      return;
    }
    this.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    const voice = this._pickVoice(language);
    if (voice) utterance.voice = voice;
    utterance.lang =
      voice?.lang || languageConfigFor(language).bcp47;
    utterance.rate = 1.02;
    utterance.onend = () => onEnd && onEnd();
    utterance.onerror = () => onEnd && onEnd();
    window.speechSynthesis.speak(utterance);
  }

  cancel() {
    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  }

  _pickVoice(language) {
    if (
      this._voiceCache.length === 0 ||
      Date.now() - this._lastVoiceLookup > 3000
    ) {
      this._voiceCache = window.speechSynthesis.getVoices();
      this._lastVoiceLookup = Date.now();
    }
    const prefixes = languageConfigFor(language).voiceFallbacks;
    for (const prefix of prefixes) {
      for (const voice of this._voiceCache) {
        if (
          voice.lang
            .replace(/_/g, "-")
            .toLowerCase()
            .startsWith(prefix.toLowerCase())
        ) {
          return voice;
        }
      }
      for (const voice of this._voiceCache) {
        if (
          voice.lang.toLowerCase().startsWith(
            prefix.slice(0, 2).toLowerCase(),
          )
        ) {
          return voice;
        }
      }
    }
    return null;
  }
}
