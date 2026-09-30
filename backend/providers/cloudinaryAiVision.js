/**
 * CLOUDINARY AI VISION — targeted hazard interrogation + open questions.
 *
 * Sarthi's perception roles (complementary, not duplicated):
 *   Groq Vision            — broad scene perception (world state)
 *   Cloudinary AI Vision   — mobility-critical hazard interrogation (THIS)
 *   Cloudinary OCR         — on-demand sign reading (existing, untouched)
 *
 * Implemented against the verified Analyze API (Beta) contract
 * (https://cloudinary.com/documentation/analyze_api_reference):
 *   POST https://api.cloudinary.com/v2/analysis/{cloud_name}/analyze/ai_vision_moderation
 *        body { source:{uri}, rejection_questions: ["...", ...] }  (1..10)
 *   POST https://api.cloudinary.com/v2/analysis/{cloud_name}/analyze/ai_vision_general
 *        body { source:{uri}, prompts: ["...", ...] }              (1..10)
 *   Basic auth with the account API key/secret; never logged.
 *   Moderation response: data.analysis.responses[] = { prompt, value: "yes"|"no"|"unknown" }
 *   General response:    data.analysis.responses[] = { value: "<answer text>" }
 *   Errors: { error: { message, code, ... } }
 *
 * The installed cloudinary SDK (2.8.2) cannot express these payloads (its
 * analysis client only supports parameterless analysis types), so this
 * adapter calls the REST API directly with global fetch + withTimeout —
 * the same I/O pattern as every other provider in this repo. Credentials
 * come from config.js and are only ever placed in the Authorization header
 * or a signature; they are never logged or echoed.
 *
 * HONESTY RULES (safety-critical, enforced here):
 *   - answer mapping is exactly Cloudinary's: yes / no / unknown. An
 *     "unknown" is NEVER rewritten to "no", and a missing answer NEVER
 *     becomes "no" — missing answers are "unknown" with a reason.
 *   - no confidence values exist in this API, so none are invented.
 *   - no coordinates exist in this API, so none are invented.
 *   - failure/timeout produce status "unavailable", never "no hazard".
 *
 * This module is PERCEPTION ONLY. It returns evidence; it never returns
 * safety verdicts, guidance wording, or corridor decisions. Downstream,
 * routeRelevance.js + guidance.js remain the only safety authorities.
 */

import { withTimeout } from "./geminiReasoner.js";

export const AI_VISION_BASE_URL =
  "https://api.cloudinary.com/v2/analysis";

export const DEFAULT_AI_VISION_TIMEOUT_MS = 12000;

/** Analyze API hard limit: at most 10 questions/prompts per request. */
export const MAX_QUESTIONS_PER_REQUEST = 10;

/** The five answer states Sarthi distinguishes. NEVER collapse these. */
export const HAZARD_ANSWER_STATES = ["yes", "no", "unknown", "unavailable", "stale"];

/**
 * Centralized mobility-hazard question set (the ONLY place these strings
 * live). Yes/no phrasing, one hazard per question, ≤10 by API contract.
 * Each question carries a hazard key the world-state/safety layers map on.
 * Configurable via env (CLOUDINARY_AI_VISION_QUESTIONS, JSON array) —
 * validation happens in config.js; the default set is defined here so the
 * provider works without any configuration.
 */
export const DEFAULT_HAZARD_QUESTIONS = Object.freeze([
  {
    key: "stairs",
    question: "Are there stairs or steps visible in this image?",
  },
  {
    key: "curb",
    question: "Is there a curb or step-down at ground level?",
  },
  {
    key: "pothole",
    question: "Is there a pothole or hole in the walking surface?",
  },
  {
    key: "path_obstacle",
    question: "Is there an obstacle directly in the walking path?",
  },
  {
    key: "large_blocker",
    question: "Is there a large object blocking the walking path?",
  },
  {
    key: "uneven_surface",
    question: "Is the walking surface visibly damaged or uneven?",
  },
]);

/** General-mode prompts for descriptive/contextual questions (NOT safety). */
export const DEFAULT_GENERAL_PROMPTS = Object.freeze([
  "Describe what is directly ahead in the walking path.",
  "Is there a doorway or entrance visible?",
]);

function normalizeQuestionEntry(entry) {
  if (typeof entry === "string") {
    const question = entry.trim();
    return question.length > 0 ? { key: slug(question), question } : null;
  }
  if (entry && typeof entry === "object") {
    const key = typeof entry.key === "string" ? entry.key.trim() : "";
    const question = typeof entry.question === "string" ? entry.question.trim() : "";
    if (key && question) return { key, question };
  }
  return null;
}

function slug(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "hazard";
}

/**
 * Validate a caller-supplied question list against the API limit.
 * Returns the entries to send (≤ MAX_QUESTIONS_PER_REQUEST) — the adapter
 * never silently drops beyond the cap without the caller knowing: callers
 * that send more than 10 get the first 10 AND a `truncatedQuestions` flag
 * in the result so nothing is hidden.
 */
export function capQuestions(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const normalized = [];
  for (const entry of list) {
    const n = normalizeQuestionEntry(entry);
    if (n) normalized.push(n);
    if (normalized.length >= MAX_QUESTIONS_PER_REQUEST) break;
  }
  return {
    entries: normalized,
    truncated: list.length > MAX_QUESTIONS_PER_REQUEST,
  };
}

/* -------------------------------------------------------------------------- */
/* Response normalization (pure, exported for hermetic tests)                 */
/* -------------------------------------------------------------------------- */

const VALID_VALUES = new Set(["yes", "no", "unknown"]);

function errorDetail(bodyText) {
  const raw = String(bodyText || "");
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw);
    const message = parsed?.error?.message ?? parsed?.message;
    if (typeof message === "string" && message.length > 0) {
      return message.slice(0, 200);
    }
  } catch {
    /* non-JSON body */
  }
  return raw.slice(0, 200);
}

/**
 * Normalize a successful moderation response body into the Sarthi contract.
 * Malformed structures yield "unknown" per-question (with a reason) — a
 * broken response is never allowed to look like negative evidence.
 */
export function parseModerationResponse(payload, questions) {
  const responses = payload?.data?.analysis?.responses;

  if (!Array.isArray(responses)) {
    return questions.map((q) => ({
      key: q.key,
      question: q.question,
      answer: "unknown",
      reason: "malformed_response",
    }));
  }

  return questions.map((q) => {
    const match = responses.find(
      (r) => r && typeof r === "object" && String(r.prompt ?? "") === q.question,
    );
    const rawValue = match ? String(match.value ?? "").trim().toLowerCase() : null;

    if (rawValue === null) {
      return { key: q.key, question: q.question, answer: "unknown", reason: "missing_answer" };
    }
    if (VALID_VALUES.has(rawValue)) {
      // Exactly the API's own vocabulary — no translation, no reinterpretation.
      return { key: q.key, question: q.question, answer: rawValue };
    }
    // Any unexpected value is uncertainty, never silently "no".
    return { key: q.key, question: q.question, answer: "unknown", reason: `unexpected_value:${rawValue}` };
  });
}

/**
 * Normalize a successful general-mode response body. Malformed entries are
 * dropped from `answers` but the overall status stays "ok" only when at
 * least one usable answer exists — never an empty fake answer.
 */
export function parseGeneralResponse(payload, prompts) {
  const responses = payload?.data?.analysis?.responses;

  if (!Array.isArray(responses)) {
    return {
      status: "unavailable",
      reason: "malformed_response",
      answers: prompts.map((prompt) => ({ prompt, answer: null })),
    };
  }

  const answers = prompts.map((prompt, i) => {
    const match = responses.find(
      (r) => r && typeof r === "object" && String(r.prompt ?? "") === prompt,
    ) || responses[i];
    const value = match ? match.value : null;
    return {
      prompt,
      answer: typeof value === "string" && value.trim().length > 0 ? value.trim() : null,
    };
  });

  const anyUsable = answers.some((a) => a.answer !== null);
  return {
    status: anyUsable ? "ok" : "unavailable",
    reason: anyUsable ? undefined : "no_usable_answers",
    answers,
  };
}

/* -------------------------------------------------------------------------- */
/* Provider                                                                   */
/* -------------------------------------------------------------------------- */

export class CloudinaryAiVisionProvider {
  /**
   * @param {object} atts
   * @param {string} atts.cloudName   CLOUDINARY_CLOUD_NAME
   * @param {string} atts.apiKey      CLOUDINARY_API_KEY
   * @param {string} atts.apiSecret   CLOUDINARY_API_SECRET
   * @param {Array<{key,question}|string>} [atts.questions] hazard set override
   * @param {typeof fetch} [atts.fetchImpl] hermetic test seam
   * @param {number} [atts.timeoutMs]
   * @param {string} [atts.baseUrl]   override for tests/fixture servers
   * @param {object} [atts.logger]
   * @param {(ms:number)=>Promise<void>} [atts.sleep] injected for stale tests
   */
  constructor(atts = {}) {
    const { cloudName, apiKey, apiSecret } = atts;
    if (
      typeof cloudName !== "string" || cloudName.trim().length === 0 ||
      typeof apiKey !== "string" || apiKey.trim().length === 0 ||
      typeof apiSecret !== "string" || apiSecret.trim().length === 0
    ) {
      throw new Error(
        "Cloudinary AI Vision requires CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET",
      );
    }

    this.cloudName = cloudName.trim();
    this.apiKey = apiKey.trim();
    this.apiSecret = apiSecret.trim();
    this.name = "cloudinary-ai-vision";
    this.isMock = false;
    this.fetchImpl = atts.fetchImpl || fetch;
    this.timeoutMs =
      Number.isFinite(atts.timeoutMs) && atts.timeoutMs > 0
        ? atts.timeoutMs
        : DEFAULT_AI_VISION_TIMEOUT_MS;
    this.baseUrl = String(atts.baseUrl || AI_VISION_BASE_URL).replace(/\/+$/, "");
    this.logger = atts.logger || console;
    this.sleep = typeof atts.sleep === "function" ? atts.sleep : null;

    const questionOverride = Array.isArray(atts.questions) ? atts.questions : null;
    const configured = (questionOverride || DEFAULT_HAZARD_QUESTIONS)
      .map(normalizeQuestionEntry)
      .filter(Boolean);

    // The configured set is capped at construction: more than 10 questions
    // can never be sent (API limit), and the truncation is made LOUD here —
    // silently trimming a safety question set would be dishonest.
    if (configured.length > MAX_QUESTIONS_PER_REQUEST) {
      this.logger.error(
        `[hazard-vision] configured question set has ${configured.length} entries; ` +
          `the Analyze API accepts at most ${MAX_QUESTIONS_PER_REQUEST} — only the first ` +
          `${MAX_QUESTIONS_PER_REQUEST} will be sent. Trim CLOUDINARY_AI_VISION_QUESTIONS.`,
      );
    }
    this.questions = configured.slice(0, MAX_QUESTIONS_PER_REQUEST);

    // Basic auth is computed once; the header is built per request from
    // these fields and is never logged.
    this._authHeader = `Basic ${Buffer.from(
      `${this.apiKey}:${this.apiSecret}`,
    ).toString("base64")}`;
  }

  _endpoint(analysisType) {
    return `${this.baseUrl}/${encodeURIComponent(this.cloudName)}/analyze/${analysisType}`;
  }

  /**
   * One Analyze API exchange with latency capture. Time-boxed: a hung call
   * resolves to { status: "unavailable", reason: "timeout" } — NEVER to a
   * hazard-free answer.
   */
  async _analyze(analysisType, body) {
    const startedAt = Date.now();

    let response;
    try {
      response = await withTimeout(
        () =>
          this.fetchImpl(this._endpoint(analysisType), {
            method: "POST",
            headers: {
              // Server-only credentials; sent only to api.cloudinary.com.
              Authorization: this._authHeader,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
          }),
        this.timeoutMs,
        "cloudinary-ai-vision",
      );
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      const timedOut = /timed out/i.test(message);
      return {
        status: "unavailable",
        reason: timedOut ? "timeout" : "network_error",
        detail: message.slice(0, 200),
        httpStatus: null,
        latencyMs: Date.now() - startedAt,
      };
    }

    const latencyMs = Date.now() - startedAt;

    if (!response.ok) {
      let detail = "";
      try {
        detail = errorDetail(await response.text());
      } catch {
        // unreadable body — status alone is the signal
      }
      return {
        status: "unavailable",
        reason:
          response.status === 401 || response.status === 403
            ? "auth_error"
            : response.status === 429
              ? "rate_limited"
              : response.status >= 500
                ? "server_error"
                : "request_error",
        detail,
        httpStatus: response.status,
        latencyMs,
      };
    }

    let payload;
    try {
      payload = JSON.parse(await response.text());
    } catch (error) {
      return {
        status: "unavailable",
        reason: "malformed_response",
        detail: error && error.message ? error.message : String(error),
        httpStatus: response.status,
        latencyMs,
      };
    }

    return { status: "ok", httpStatus: response.status, latencyMs, payload };
  }

  /**
   * Targeted mobility-hazard interrogation of one frame.
   *
   * @param {object} atts
   * @param {string} atts.frameUrl      Cloudinary-hosted frame URI (the SAME
   *                                    asset the media pipeline uploaded — no
   *                                    duplicate upload happens here)
   * @param {string} [atts.frameId]     Sarthi frame/reference id to preserve
   * @param {string} [atts.captureAt]   ISO time the frame was captured
   * @param {Array<{key,question}|string>} [atts.questions] override the set
   * @returns normalized hazard result (see module docblock)
   */
  async checkHazards(atts = {}) {
    const frameUrl = typeof atts.frameUrl === "string" ? atts.frameUrl.trim() : "";
    if (frameUrl.length === 0) {
      throw new Error("checkHazards requires frameUrl (the Cloudinary-hosted frame URI)");
    }

    const { entries, truncated } = capQuestions(
      Array.isArray(atts.questions) ? atts.questions : this.questions,
    );

    const base = {
      provider: this.name,
      mode: "moderation",
      sourceFrameId: atts.frameId ?? null,
      capturedAt: atts.captureAt ?? null,
      checkedAt: null,
      latencyMs: null,
      questionCount: entries.length,
      truncatedQuestions: truncated,
    };

    if (entries.length === 0) {
      return {
        ...base,
        status: "unavailable",
        reason: "no_questions",
        results: [],
      };
    }

    const outcome = await this._analyze("ai_vision_moderation", {
      source: { uri: frameUrl },
      rejection_questions: entries.map((e) => e.question),
    });
    const checkedAt = new Date().toISOString();

    if (outcome.status !== "ok") {
      return {
        ...base,
        status: "unavailable",
        reason: outcome.reason,
        detail: outcome.detail,
        httpStatus: outcome.httpStatus,
        results: entries.map((e) => ({
          key: e.key,
          question: e.question,
          answer: "unknown",
          reason: outcome.reason,
        })),
        checkedAt,
        latencyMs: outcome.latencyMs,
      };
    }

    return {
      ...base,
      status: "ok",
      results: parseModerationResponse(outcome.payload, entries),
      checkedAt,
      latencyMs: outcome.latencyMs,
    };
  }

  /**
   * Open-ended / contextual visual questions (descriptive, NOT safety).
   * Returns evidence text; callers must not treat it as a safety decision.
   */
  async askGeneral(atts = {}) {
    const frameUrl = typeof atts.frameUrl === "string" ? atts.frameUrl.trim() : "";
    if (frameUrl.length === 0) {
      throw new Error("askGeneral requires frameUrl (the Cloudinary-hosted frame URI)");
    }

    const prompts = (Array.isArray(atts.prompts) && atts.prompts.length > 0
      ? atts.prompts
      : [...DEFAULT_GENERAL_PROMPTS]
    )
      .map((p) => String(p).trim())
      .filter((p) => p.length > 0)
      .slice(0, MAX_QUESTIONS_PER_REQUEST);

    const base = {
      provider: this.name,
      mode: "general",
      sourceFrameId: atts.frameId ?? null,
      capturedAt: atts.captureAt ?? null,
      promptCount: prompts.length,
    };

    if (prompts.length === 0) {
      return { ...base, status: "unavailable", reason: "no_prompts", answers: [] };
    }

    const outcome = await this._analyze("ai_vision_general", {
      source: { uri: frameUrl },
      prompts,
    });

    if (outcome.status !== "ok") {
      return {
        ...base,
        status: "unavailable",
        reason: outcome.reason,
        detail: outcome.detail,
        httpStatus: outcome.httpStatus,
        checkedAt: new Date().toISOString(),
        latencyMs: outcome.latencyMs,
        answers: prompts.map((prompt) => ({ prompt, answer: null })),
      };
    }

    return {
      ...base,
      checkedAt: new Date().toISOString(),
      latencyMs: outcome.latencyMs,
      ...parseGeneralResponse(outcome.payload, prompts),
    };
  }
}
