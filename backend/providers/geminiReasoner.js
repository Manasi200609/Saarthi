/**
 * ReasonerProvider over Google Gemini (@google/genai).
 * Two jobs: multilingual intent parsing, and grounded mobility guidance.
 */
import { GoogleGenAI } from "@google/genai";
import {
  INTENT_SYSTEM_PROMPT,
  MOBILITY_SYSTEM_PROMPT,
  buildMobilityUserPrompt,
} from "./prompts.js";

const VALID_INTENTS = new Set([
  "START_ASSISTANCE",
  "STOP_ASSISTANCE",
  "WHAT_AHEAD",
  "FIND_OBJECT",
  "READ_SIGN",
  "PATH_CLEAR",
  "GUIDE_ME",
  "IS_ANYONE_NEAR",
  "SET_LANGUAGE",
  "UNKNOWN",
]);

const VALID_LANGUAGES = new Set(["en", "hi", "mr"]);

/** Bound every Gemini call: a hung provider must never stall the frame loop.
 *  Exported for reuse/testing. */
export async function withTimeout(promiseFactory, ms, label) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promiseFactory(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const GEMINI_TIMEOUT_MS = 8000;

/** Tolerant JSON extraction: fences stripped, embedded-object fallback.
 *  Exported so the Groq adapter reuses it instead of duplicating it. */
export function parseJsonLoose(text) {
  const trimmed =
    text
      .trim()
      .replace(/^```(?:json)?/i, "")
      .replace(/```$/, "")
      .trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed;
    }
    return {};
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (!match) return {};
    try {
      const parsed = JSON.parse(match[0]);
      if (typeof parsed === "object" && parsed !== null) {
        return parsed;
      }
      return {};
    } catch {
      return {};
    }
  }
}

export class GeminiReasoner {
  constructor(apiKey, model) {
    this.name = "gemini";
    this.isMock = false;
    this.client = new GoogleGenAI({ apiKey });
    this.model = model || "gemini-2.5-flash";
  }

  async parseIntent(utterance) {
    const response = await withTimeout(
      () =>
        this.client.models.generateContent({
          model: this.model,
          contents: [
            { role: "user", parts: [{ text: `UTTERANCE: ${utterance}` }] },
          ],
          config: {
            systemInstruction: INTENT_SYSTEM_PROMPT,
            temperature: 0,
            maxOutputTokens: 200,
          },
        }),
      GEMINI_TIMEOUT_MS,
      "parseIntent",
    );
    const raw = response.text || "";
    const parsed = parseJsonLoose(raw);
    const intentId = String(parsed.intentId || "UNKNOWN");
    const language = String(parsed.language || "en");
    return {
      intentId: VALID_INTENTS.has(intentId) ? intentId : "UNKNOWN",
      target:
        typeof parsed.target === "string" && parsed.target.length > 0
          ? parsed.target
          : undefined,
      language: VALID_LANGUAGES.has(language) ? language : "en",
      confidence: typeof parsed.confidence === "number" ? parsed.confidence : 0.7,
    };
  }

  async answerAboutFrame(query, question) {
    const parts = [
      {
        text: `You are Sarthi's visual question answerer for a blind user. Answer in at most 25 words, plainly, from the image only. If you cannot tell from the image, say so honestly. Do not claim anything is safe. QUESTION: ${question}`,
      },
    ];
    if (query.imageUrl) {
      parts.push({ fileData: { fileUri: query.imageUrl } });
    } else if (query.imageBase64) {
      parts.push({
        inlineData: { mimeType: "image/jpeg", data: query.imageBase64 },
      });
    }
    const response = await withTimeout(
      () =>
        this.client.models.generateContent({
          model: this.model,
          contents: [
            {
              role: "user",
              parts: [
                ...parts.map((part) => {
                  if (part.fileData) {
                    return {
                      fileData: { fileUri: part.fileData.fileUri },
                    };
                  }
                  if (part.inlineData) {
                    return {
                      inlineData: {
                        mimeType: part.inlineData.mimeType,
                        data: part.inlineData.data,
                      },
                    };
                  }
                  return { text: part.text };
                }),
              ],
            },
          ],
          config: {
            temperature: 0.2,
            maxOutputTokens: 200,
          },
        }),
      GEMINI_TIMEOUT_MS,
      "answerAboutFrame",
    );
    const answer = (response.text || "").trim();
    return { answer, confidence: 0.75 };
  }

  async mobilityGuidance(input) {
    const prompt = buildMobilityUserPrompt({
      observation: input.observation,
      worldSummary: input.worldSummary,
      language: input.language,
      userIntentSummary: input.userIntentSummary,
      pathStatus: input.pathStatus,
    });
    const response = await withTimeout(
      () =>
        this.client.models.generateContent({
          model: this.model,
          contents: [
            {
              role: "user",
              parts: [{ text: prompt }],
            },
          ],
          config: {
            systemInstruction: MOBILITY_SYSTEM_PROMPT.replace("{LANGUAGE}", input.language),
            temperature: 0.3,
            maxOutputTokens: 300,
            responseMimeType: "application/json",
          },
        }),
      GEMINI_TIMEOUT_MS,
      "mobilityGuidance",
    );
    const parsed = parseJsonLoose(response.text || "");
    const message = String(parsed.message || "").trim();
    return {
      message:
        message.length > 0
          ? message
          : "I cannot assess the scene right now.",
      confidence:
        typeof parsed.confidence === "number" ? parsed.confidence : 0.6,
      rationale: String(parsed.rationale || "Gemini reasoning").slice(0, 120),
    };
  }
}
