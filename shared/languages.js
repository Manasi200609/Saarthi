/** Languages supported in the MVP. Adding a language = adding one entry. */
export const LANGUAGES = ["en", "hi", "mr"];

export function isSupportedLanguage(value) {
  if (typeof value !== "string") return false;
  return LANGUAGES.indexOf(value) !== -1;
}

/**
 * Returns the language config object for a code.
 * Guaranteed to return an object (falling back to en).
 */
export function languageConfigFor(code) {
  if (!isSupportedLanguage(code)) code = "en";
  return {
    en: {
      code: "en",
      name: "English",
      nativeName: "English",
      bcp47: "en-IN",
      voiceFallbacks: ["en-IN", "en-GB", "en-US"],
    },
    hi: {
      code: "hi",
      name: "Hindi",
      nativeName: "\u0939\u093F\u0928\u094D\u0926\u0940",
      bcp47: "hi-IN",
      voiceFallbacks: ["hi-IN"],
    },
    mr: {
      code: "mr",
      name: "Marathi",
      nativeName: "मराठी",
      bcp47: "mr-IN",
      voiceFallbacks: ["mr-IN", "hi-IN"],
    },
  }[code];
}
