/**
 * ReasonerProvider over Groq (OpenAI-compatible chat.completions).
 * Adapts the exact Gemini reasoner contract — no architecture change:
 *
 *   parseIntent(utterance)          -> text-only  -> validated intent JSON
 *   mobilityGuidance(structured)    -> text-only  -> JSON message through the
 *                                                    deterministic safety gates
 *   answerAboutFrame({imageUrl|imageBase64}, q) -> vision model, image NOT discarded
 *
 * Uses Node's global fetch (no new dependency). `fetchImpl` is injectable for
 * hermetic failure-path tests. Images: base64 becomes a data: URI; the
 * Cloudinary https URL is passed through (Groq accepts both via image_url).
 * The output passes through the same validation layers as before — Groq can
 * no more bypass the deterministic gates than Gemini could.
 */
import {
  INTENT_SYSTEM_PROMPT,
  MOBILITY_SYSTEM_PROMPT,
  buildMobilityUserPrompt,
} from "./prompts.js";
import { withTimeout, parseJsonLoose } from "./geminiReasoner.js";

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

const GROQ_TIMEOUT_MS = 8000;
/** Vision generation is empirically slower than text (one live run exceeded
 *  8 s and timed out; a retry succeeded). Text keeps the tight profile. */
const GROQ_VISION_TIMEOUT_MS = 20000;
const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";

/** gpt-oss models are reasoning models: some completion budget is consumed
 *  by reasoning before content, so the small legacy caps (200/300) can yield
 *  empty content. reasoning_effort="low" keeps latency near the old profile. */
const GPT_OSS_PATTERN = /^openai\/gpt-oss/;

/** Per-request parameter set compatible with the selected model family. */
function completionParams(model, maxTokens, effort) {
  const params = {
    max_completion_tokens: GPT_OSS_PATTERN.test(model) ? 1024 : maxTokens,
  };
  if (GPT_OSS_PATTERN.test(model)) params.reasoning_effort = effort;
  return params;
}

export class GroqReasoner {
  /**
   * @param {string} apiKey GROQ_API_KEY (server-side only; never logged).
   * @param {string} [textModel] overrides the default text model.
   * @param {string} [visionModel] overrides the default vision model.
   * @param {typeof fetch} [fetchImpl] test seam for hermetic failure tests.
   * @param {number} [timeoutMs] per-call timeout (default 8000; lower in tests).
   * @param {number} [visionTimeoutMs] answerAboutFrame timeout (default 20000).
   */
  constructor(apiKey, textModel, visionModel, fetchImpl, timeoutMs, visionTimeoutMs) {
    if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
      throw new Error(
        "GROQ_API_KEY is missing — cannot construct GroqReasoner",
      );
    }
    this.name = "groq";
    this.isMock = false;
    this.apiKey = apiKey.trim();
    // Default text model: openai/gpt-oss-120b. llama-3.3-70b-versatile was
    // retired by Groq (live 404 "model does not exist or you do not have
    // access"); gpt-oss-120b was verified accessible on the account via
    // GET /openai/v1/models (HTTP 200).
    this.textModel = textModel || "openai/gpt-oss-120b";
    // Vision stays separate: current Groq vision docs list qwen/qwen3.8-27b
    // as the supported multimodal model (image_url content parts; JSON mode
    // supported); verified accessible on the account.
    this.visionModel = visionModel || "qwen/qwen3.8-27b";
    this.fetchImpl = fetchImpl || fetch;
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : GROQ_TIMEOUT_MS;
    this.visionTimeoutMs =
      Number.isFinite(visionTimeoutMs) && visionTimeoutMs > 0
        ? visionTimeoutMs
        : GROQ_VISION_TIMEOUT_MS;
  }

  /** Shared HTTP core. Throws on transport/auth/rate-limit/server errors. */
  async _chat(body, label, timeoutMs = this.timeoutMs) {
    const response = await withTimeout(
      () =>
        this.fetchImpl(GROQ_API_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            // Sent only to https://api.groq.com — never logged, never echoed.
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify(body),
        }),
      timeoutMs,
      label,
    );

    if (!response.ok) {
      let detail = "";
      try {
        const errBody = await response.json();
        detail = String(errBody?.error?.message || "").slice(0, 160);
      } catch {
        // Non-JSON error body — keep detail empty, status is the signal.
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(
          `groq auth error (HTTP ${response.status}): ${detail || "API key rejected"}`,
        );
      }
      if (response.status === 429) {
        throw new Error(`groq rate limited (HTTP 429): ${detail}`);
      }
      if (response.status >= 500) {
        throw new Error(`groq server error (HTTP ${response.status}): ${detail}`);
      }
      throw new Error(`groq request failed (HTTP ${response.status}): ${detail}`);
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      throw new Error("groq malformed response: body is not JSON");
    }
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== "string") {
      throw new Error("groq malformed response: missing choices[0].message.content");
    }
    return content;
  }

  async parseIntent(utterance) {
    const raw = await this._chat(
      {
        model: this.textModel,
        messages: [
          { role: "system", content: INTENT_SYSTEM_PROMPT },
          { role: "user", content: `UTTERANCE: ${utterance}` },
        ],
        temperature: 0,
        ...completionParams(this.textModel, 200, "low"),
        response_format: { type: "json_object" },
      },
      "parseIntent",
    );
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
    const content = [
      {
        type: "text",
        text: `You are Sarthi's visual question answerer for a blind user. Answer in at most 25 words, plainly, from the image only. If you cannot tell from the image, say so honestly. Do not claim anything is safe. QUESTION: ${question}`,
      },
    ];
    // Image is NEVER silently discarded: exactly one of the two paths carries it.
    if (query.imageUrl) {
      content.push({ type: "image_url", image_url: { url: query.imageUrl } });
    } else if (query.imageBase64) {
      content.push({
        type: "image_url",
        image_url: { url: `data:image/jpeg;base64,${query.imageBase64}` },
      });
    }
    const answer = (
      await this._chat(
        {
          model: this.visionModel,
          messages: [{ role: "user", content }],
          temperature: 0.2,
          // Vision model is not gpt-oss: keep the plain small cap, no
          // reasoning_effort parameter.
          max_completion_tokens: 200,
        },
        "answerAboutFrame",
        this.visionTimeoutMs,
      )
    ).trim();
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
    const raw = await this._chat(
      {
        model: this.textModel,
        messages: [
          {
            role: "system",
            content: MOBILITY_SYSTEM_PROMPT.replace("{LANGUAGE}", input.language),
          },
          { role: "user", content: prompt },
        ],
        temperature: 0.3,
        ...completionParams(this.textModel, 300, "low"),
        response_format: { type: "json_object" },
      },
      "mobilityGuidance",
    );
    const parsed = parseJsonLoose(raw);
    const message = String(parsed.message || "").trim();
    return {
      message:
        message.length > 0
          ? message
          : "I cannot assess the scene right now.",
      confidence:
        typeof parsed.confidence === "number" ? parsed.confidence : 0.6,
      rationale: String(parsed.rationale || "Groq reasoning").slice(0, 120),
    };
  }
}
