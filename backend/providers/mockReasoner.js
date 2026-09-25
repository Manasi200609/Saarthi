/**
 * Mock ReasonerProvider — scripted behaviour mirroring the real Gemini adapter
 * so the entire loop runs with zero keys. Every response is deterministic.
 */
import { isSupportedLanguage } from "../../shared/languages.js";

const FIND_OBJECT_TRIGGERS = [
  "find",
  "where is",
  "look for",
  "धुंडा",
  "शोध",
  "द्या",
  "कहाँ",
  "कहां",
  "कुठे",
];
const SET_LANGUAGE_TRIGGERS = [
  "speak",
  "language",
  "बोल",
  "भाषा",
  "बोला",
];

const SCRIPTED_GUIDANCE = {
  en: [
    "STOP. Motorcycle approaching from your right.",
    "Move slightly right. Chair ahead.",
    "The path is clear. Continue.",
    "The door is on your left, about three metres.",
  ],
  hi: [
    "रुकें। आपकी दाईं ओर से बाइक आ रही है।",
    "थोड़ा दाएँ हो जाइए। आगे कुर्सी है।",
    "रास्ता खाली है। आगे बढ़ें।",
    "दरवाज़ा आपकी बाईं ओर है, लगभग तीन मीटर।",
  ],
  mr: [
    "थांबा. तुमच्या उजवीकडून मोटारसायकल येत आहे.",
    "थोडे उजवीकडे सरका. पुढे खुर्ची आहे.",
    "मार्ग रिकामा आहे. पुढे जा.",
    "दार तुमच्या डावीकडे आहे, अंदाजे तीन मीटर.",
  ],
};

export class MockReasoner {
  constructor() {
    this.name = "mock";
    this.isMock = true;
    this._counters = new Map();
    this._language = "en";
  }

  setLanguage(language) {
    this._language = isSupportedLanguage(language) ? language : "en";
  }

  async parseIntent(utterance) {
    const text = utterance.toLowerCase();
    let language = "en";
    if (/[\u0900-\u097F]/.test(utterance)) {
      language =
        /(आहे|आहेस|मला|माझ|तुमच|शोध|दाखव|द्या|कुठे|सांग|प्रवेश|खुर्ची|दार|मराठी)/.test(
          utterance,
        )
          ? "mr"
          : "hi";
    }

    if (/(start|शुरू|सुरू|सुरु|चालू)/.test(text)) {
      return { intentId: "START_ASSISTANCE", language, confidence: 0.9 };
    }
    if (/(stop|बंद|थांब|रोक)/.test(text)) {
      return { intentId: "STOP_ASSISTANCE", language, confidence: 0.9 };
    }
    if (SET_LANGUAGE_TRIGGERS.some((trigger) => text.includes(trigger))) {
      let target;
      if (/marathi|मराठी/.test(text)) {
        target = "mr";
      } else if (/hindi|हिन्दी|हिंदी/.test(text)) {
        target = "hi";
      } else if (/english|अंग्रेज़ी|इंग्रजी/.test(text)) {
        target = "en";
      }
      return { intentId: "SET_LANGUAGE", target, language, confidence: 0.9 };
    }
    if (/(read|sign|पढ़|पढ|वाच|फलक)/.test(text)) {
      return { intentId: "READ_SIGN", language, confidence: 0.85 };
    }
    if (/(ahead|around|सामने|आसपास|समोर|पुढे)/.test(text)) {
      return { intentId: "WHAT_AHEAD", language, confidence: 0.85 };
    }
    if (
      /(clear|safe|cross|खाली|रिकामा|रिकाम|खुला|सुरक्षित|पार)/.test(text)
    ) {
      // "Is it safe to cross?" must reach PATH_CLEAR so the answer is the
      // sanctioned non-confirmation, not an UNKNOWN shrug.
      return { intentId: "PATH_CLEAR", language, confidence: 0.85 };
    }
    if (/(guide|navigate|मार्गदर्शन|मार्गदर्शन कर|मला चल|रास्ता दिखा)/.test(text)) {
      return { intentId: "GUIDE_ME", language, confidence: 0.85 };
    }
    if (/(anyone|anybody|near|कोई|कोणी|जवळ|पास)/.test(text)) {
      return { intentId: "IS_ANYONE_NEAR", language, confidence: 0.85 };
    }
    const findTrigger = FIND_OBJECT_TRIGGERS.find((trigger) => text.includes(trigger));
    if (findTrigger) {
      const target = extractTarget(utterance);
      return { intentId: "FIND_OBJECT", target, language, confidence: 0.85 };
    }
    return { intentId: "UNKNOWN", language, confidence: 0.4 };
  }

  async answerAboutFrame(_query, question) {
    return {
      answer:
        `[mock] Based on the last frame: a door is visible on the left. (question: "${question}")`,
      confidence: 0.5,
    };
  }

  async guidance(input) {
    const sessionId = input.sessionId || "default";
    const tick = (this._counters.get(sessionId) ?? 0) + 1;
    this._counters.set(sessionId, tick);
    const language =
      isSupportedLanguage(input.language) ? input.language : "en";
    const script = SCRIPTED_GUIDANCE[language] || SCRIPTED_GUIDANCE.en || [];
    const message = script[(tick - 1) % script.length] || script[0] || "Continue.";
    return {
      message,
      confidence: 0.7,
      rationale: "Mock reasoner scripted guidance",
    };
  }

  async mobilityGuidance(input) {
    return this.guidance({
      sessionId: input.sessionId,
      worldSummary: input.worldSummary,
      language: isSupportedLanguage(input.language) ? input.language : "en",
    });
  }
}

function extractTarget(utterance) {
  const words = utterance.split(/\s+/);
  const objects = [
    "entrance",
    "door",
    "chair",
    "sign",
    "staircase",
    "stairs",
    "table",
    "प्रवेशद्वार",
    "दरवाजा",
    "दरवाज़ा",
    "खुर्ची",
    "कुर्सी",
    "दार",
    "सीढ़ी",
    "सीढ़ियाँ",
  ];
  for (const word of words) {
    const cleaned = word.replace(/[.,!?।]/g, "").toLowerCase();
    if (objects.indexOf(cleaned) !== -1) return cleaned;
  }
  return undefined;
}
