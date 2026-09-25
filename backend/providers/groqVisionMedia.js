/**
 * MediaProvider over Groq Vision — Cloudinary-independent real perception.
 *
 * Implements the exact MediaProvider contract (analyseFrame/deleteSessionAssets)
 * so it is a drop-in alternative to CloudinaryMediaProvider for the perception
 * half of the pipeline. Cloudinary's AI Content Analysis add-on is NOT required:
 * the frame is sent directly to Groq's vision model as a base64 data URI and the
 * model returns a STRICT JSON observation:
 *
 *   { objects: [{ class, confidence, bbox {x,y,w,h} }], caption, sceneConfidence }
 *
 * Verified live on this account (Phase 11 probes, real API):
 *  - valid strict JSON via response_format=json_object
 *  - honest EMPTY objects array on a blank scene (no hallucinated objects)
 *  - real photo: person/hat detected, bbox fractions within [0,1]
 * Known limitations (documented, not hidden): bboxes are coarse model
 * estimates — NOT pixel-accurate detector boxes; the model may over-segment;
 * classes are open-vocabulary (unknown classes are ignored by the world
 * state's obstacle/vehicle role sets — conservative by design).
 *
 * Failure behavior: transport/auth/rate-limit/server errors THROW (the frame
 * loop surfaces them as an honest 502). A structurally invalid model response
 * never fabricates detections — it yields detectionUnavailable=true.
 */
import { makeDetectedObject } from "../domain.js";
import { withTimeout } from "./geminiReasoner.js";

const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_VISION_TIMEOUT_MS = 20000;

const PERCEPTION_PROMPT = `You are the perception module of a mobility assistant for a blind user.
Analyse the image and return STRICT JSON only:
{"objects":[{"class":"<short lowercase name>","confidence":<0..1>,"bbox":{"x":<0..1>,"y":<0..1>,"w":<0..1>,"h":<0..1>}}],"caption":"<one sentence>","sceneConfidence":<0..1>}
Rules: bbox is the rough region of the object (left/top origin, fractions of the frame).
Report only what is actually visible. If nothing mobility-relevant is visible, return an empty objects array — never invent objects.
Never claim the scene is safe.`;

const clamp01 = (n) => Math.min(1, Math.max(0, n));

/**
 * Pure parser: model JSON content -> MediaAnalysis fields.
 * Exported for unit testing. Defensive: any malformed structure yields an
 * empty detections array + detectionUnavailable=true — never a fabricated
 * object and never a throw.
 */
export function parseGroqVisionResult(content) {
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { detections: [], detectionUnavailable: true, caption: undefined, sceneConfidence: undefined };
  }
  if (!parsed || typeof parsed !== "object") {
    return { detections: [], detectionUnavailable: true, caption: undefined, sceneConfidence: undefined };
  }
  const rawObjects = Array.isArray(parsed.objects) ? parsed.objects : undefined;
  if (!rawObjects) {
    // Missing objects array = the model did not deliver a usable observation.
    return { detections: [], detectionUnavailable: true, caption: undefined, sceneConfidence: undefined };
  }

  const detections = [];
  for (const object of rawObjects) {
    if (!object || typeof object !== "object") continue;
    const cls = String(object.class ?? "").trim().toLowerCase();
    if (cls.length === 0) continue;
    const b = object.bbox && typeof object.bbox === "object" ? object.bbox : {};
    const x = typeof b.x === "number" ? b.x : NaN;
    const y = typeof b.y === "number" ? b.y : NaN;
    const w = typeof b.w === "number" ? b.w : NaN;
    const h = typeof b.h === "number" ? b.h : NaN;
    // A detection without a usable region cannot feed side/distance logic —
    // skip it rather than inventing a bbox.
    if (![x, y, w, h].every(Number.isFinite)) continue;
    detections.push(
      makeDetectedObject({
        class: cls,
        confidence:
          typeof object.confidence === "number" ? clamp01(object.confidence) : 0,
        bbox: { x: clamp01(x), y: clamp01(y), w: clamp01(w), h: clamp01(h) },
      }),
    );
  }

  return {
    detections,
    // An empty array IS a valid "model saw the frame, nothing mobility-
    // relevant detected" result — availability stays true only when the
    // objects array itself was present.
    detectionUnavailable: false,
    caption:
      typeof parsed.caption === "string" && parsed.caption.trim().length > 0
        ? parsed.caption.trim()
        : undefined,
    sceneConfidence:
      typeof parsed.sceneConfidence === "number"
        ? clamp01(parsed.sceneConfidence)
        : undefined,
  };
}

export class GroqVisionMediaProvider {
  /**
   * @param {string} apiKey GROQ_API_KEY (server-side only; never logged).
   * @param {string} [visionModel] overrides the default vision model.
   * @param {typeof fetch} [fetchImpl] test seam for hermetic failure tests.
   * @param {number} [timeoutMs] per-call timeout (default 20000).
   */
  constructor(apiKey, visionModel, fetchImpl, timeoutMs) {
    if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
      throw new Error(
        "GROQ_API_KEY is missing — cannot construct GroqVisionMediaProvider",
      );
    }
    this.name = "groq-vision";
    this.isMock = false;
    this.apiKey = apiKey.trim();
    // Same model as the reasoner's answerAboutFrame path (kept separate and
    // configurable so the two roles can diverge later without a code change).
    this.visionModel = visionModel || "qwen/qwen3.8-27b";
    this.fetchImpl = fetchImpl || fetch;
    this.timeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : GROQ_VISION_TIMEOUT_MS;
  }

  async analyseFrame(upload) {
    if (!upload || typeof upload.dataBase64 !== "string" || upload.dataBase64.length < 100) {
      throw new Error("groq-vision: missing or too-short frame payload");
    }
    const response = await withTimeout(
      () =>
        this.fetchImpl(GROQ_API_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            // Sent only to https://api.groq.com — never logged, never echoed.
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.visionModel,
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: PERCEPTION_PROMPT },
                  {
                    type: "image_url",
                    image_url: { url: `data:image/jpeg;base64,${upload.dataBase64}` },
                  },
                ],
              },
            ],
            temperature: 0.1,
            max_completion_tokens: 500,
            response_format: { type: "json_object" },
          }),
        }),
      this.timeoutMs,
      "groq-vision analyseFrame",
    );

    if (!response.ok) {
      let detail = "";
      try {
        const errBody = await response.json();
        detail = String(errBody?.error?.message || "").slice(0, 160);
      } catch {
        // Non-JSON error body — status is the signal.
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(
          `groq-vision auth error (HTTP ${response.status}): ${detail || "API key rejected"}`,
        );
      }
      if (response.status === 429) {
        throw new Error(`groq-vision rate limited (HTTP 429): ${detail}`);
      }
      if (response.status >= 500) {
        throw new Error(`groq-vision server error (HTTP ${response.status}): ${detail}`);
      }
      throw new Error(`groq-vision request failed (HTTP ${response.status}): ${detail}`);
    }

    let payload;
    try {
      payload = await response.json();
    } catch {
      // Transport succeeded but the body is not JSON — no observation exists.
      return {
        publicId: undefined,
        width: 0,
        height: 0,
        detections: [],
        detectionUnavailable: true,
        caption: undefined,
        ocrLines: undefined,
        secureUrl: undefined,
      };
    }
    const content = payload?.choices?.[0]?.message?.content;
    const parsed =
      typeof content === "string"
        ? parseGroqVisionResult(content)
        : { detections: [], detectionUnavailable: true, caption: undefined, sceneConfidence: undefined };

    // Scene-level confidence: a model that is unsure of its own reading of
    // the frame must not produce a high-confidence observation downstream.
    const degraded =
      typeof parsed.sceneConfidence === "number" && parsed.sceneConfidence < 0.5;

    return {
      publicId: undefined,
      width: 0,
      height: 0,
      detections: parsed.detections,
      detectionUnavailable: parsed.detectionUnavailable || degraded,
      caption: parsed.caption,
      ocrLines: undefined,
      secureUrl: undefined,
      // Extra field consumed by toObservation's degraded path (index.js).
      sceneConfidence: parsed.sceneConfidence,
    };
  }

  /** No provider-side assets exist to clean up (frames are not stored). */
  async deleteSessionAssets(_sessionId) {}
}
