/**
 * Deterministic mock media provider. Generates plausible moving scenes so the
 * full pipeline (world state -> rules -> guidance -> client speech) can be
 * developed and demoed with zero API keys. Clearly labelled `mock: true`
 * everywhere so no one mistakes it for real perception.
 */
export class MockMediaProvider {
  constructor() {
    this.name = "mock";
    this.isMock = true;
    this._counters = new Map();
  }

  async analyseFrame(upload) {
    const sessionId = upload.sessionId;
    // Test hooks: sentinel-prefixed payloads (padded past the 100-char
    // validation floor by the tests) simulate provider failures and a
    // successful-but-empty analysis, so all paths are exercisable without
    // real credentials. base64("FAIL")=RkFJTA==, base64("EMPTY")=RU1QVFk=.
    // The typed sentinels reproduce the EXACT error signatures the real
    // Groq adapter produces for each transient class, so the server's
    // transient classifier and the whole degraded-frame path can be
    // exercised over real HTTP end-to-end.
    if (upload.dataBase64.startsWith("UkFURUxJTUlU")) {
      // base64("RATELIMIT") — Groq-shaped 429.
      throw new Error(
        "groq-vision rate limited (HTTP 429): Rate limit reached for model qwen/qwen3.8-27b on tokens per min (TPM)",
      );
    }
    if (upload.dataBase64.startsWith("VElNRU9VVA==")) {
      // base64("TIMEOUT") — adapter timeout.
      throw new Error("groq-vision analyseFrame timed out after 20000ms");
    }
    if (upload.dataBase64.startsWith("U0VSVkVSNQ==")) {
      // base64("SERVER5") — transient upstream 5xx.
      throw new Error("groq-vision server error (HTTP 503): upstream overloaded");
    }
    if (upload.dataBase64.startsWith("RkVUQ0g=")) {
      // base64("FETCH") — network-level failure.
      throw new Error("fetch failed: network unreachable");
    }
    if (upload.dataBase64.startsWith("QVVUSA==")) {
      // base64("AUTH") — permanent misconfiguration; must stay a hard 502.
      throw new Error("groq-vision auth error (HTTP 401): API key rejected");
    }
    if (upload.dataBase64.startsWith("UkVDT1ZF")) {
      // base64("RECOVER...") — a no-op marker: this sentinel frame falls
      // through to normal scene generation, so a test drives failure ->
      // failure -> recovery simply by switching which sentinel it sends.
    }
    if (upload.dataBase64.startsWith("RkFJTA==")) {
      throw new Error("mock media provider: simulated provider failure");
    }
    if (upload.dataBase64.startsWith("RU1QVFk=")) {
      return {
        publicId: `sarthi/${sessionId}/mock_empty`,
        width: 640,
        height: 480,
        detections: [],
        detectionUnavailable: false,
        caption: "An empty corridor",
        ocrLines: undefined,
      };
    }
    const tick = (this._counters.get(sessionId) ?? 0) + 1;
    this._counters.set(sessionId, tick);
    const scene = SCENES[(tick - 1) % SCENES.length] || [];

    return {
      publicId: `sarthi/${sessionId}/mock_frame_${tick}`,
      width: 640,
      height: 480,
      detections: scene.map((actor) => ({
        class: actor.class,
        confidence: actor.confidence,
        bbox: {
          x: actor.x,
          y: actor.y,
          w: Math.min(actor.w * (1 + actor.drift * 0.15), 0.95),
          h: Math.min(actor.h * (1 + actor.drift * 0.15), 0.95),
        },
      })),
      caption:
        tick % 2 === 0
          ? "A person walking on a street with a motorcycle nearby"
          : "A street scene with objects along the path",
      ocrLines: upload.withOcr
        ? ["EXIT", "सब\/साठी खुले"]
        : undefined,
    };
  }

  async deleteSessionAssets(sessionId) {
    this._counters.delete(sessionId);
  }
}

const SCENES = [
  [
    { class: "motorcycle", x: 0.62, y: 0.45, w: 0.2, h: 0.3, confidence: 0.91, drift: +1 },
    { class: "person", x: 0.15, y: 0.5, w: 0.12, h: 0.35, confidence: 0.88, drift: 0 },
  ],
  [
    { class: "motorcycle", x: 0.58, y: 0.4, w: 0.28, h: 0.38, confidence: 0.93, drift: +1 },
    { class: "person", x: 0.15, y: 0.5, w: 0.12, h: 0.35, confidence: 0.87, drift: 0 },
  ],
  [
    { class: "motorcycle", x: 0.5, y: 0.3, w: 0.4, h: 0.5, confidence: 0.95, drift: +1 },
    { class: "person", x: 0.15, y: 0.5, w: 0.12, h: 0.35, confidence: 0.86, drift: 0 },
  ],
  [
    { class: "chair", x: 0.42, y: 0.55, w: 0.16, h: 0.2, confidence: 0.82, drift: 0 },
    { class: "potted plant", x: 0.85, y: 0.5, w: 0.14, h: 0.28, confidence: 0.78, drift: 0 },
  ],
  [
    { class: "door", x: 0.08, y: 0.3, w: 0.18, h: 0.5, confidence: 0.74, drift: 0 },
    { class: "sign", x: 0.7, y: 0.2, w: 0.15, h: 0.12, confidence: 0.69, drift: 0 },
  ],
];
