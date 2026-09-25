/**
 * Live-provider dry-run — the controlled diagnostic for real credentials.
 *
 * LABEL: INTEGRATION (live providers). Requires CLOUDINARY_* / GEMINI_API_KEY /
 * GROQ_API_KEY in the environment. Without them every check reports BLOCKED —
 * never PASS. Never prints secrets, raw images, or full provider payloads
 * (only shapes and short summaries).
 *
 * Usage: node backend/tests/live-dryrun.mjs
 */
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import dotenv from "dotenv";
// Load the SAME .env the backend loads (backend/.env), regardless of cwd.
dotenv.config({ path: fileURLToPath(new URL("../.env", import.meta.url)) });

let pass = 0;
let fail = 0;
let blocked = 0;
function report(name, state, detail) {
  // state: "pass" | "fail" | "blocked"
  if (state === "pass") pass++;
  else if (state === "blocked") blocked++;
  else fail++;
  const tag = state === "pass" ? "PASS" : state === "blocked" ? "BLOCKED" : "FAIL";
  console.log(`${tag}  ${name}${detail ? " — " + detail : ""}`);
}

const env = (name) => (process.env[name] || "").trim();

/** Generate a small valid PNG (solid beige frame) so upload fixtures are real images. */
function tinyValidPngBase64() {
  const w = 64;
  const h = 48;
  const stride = w * 3 + 1;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y += 1) {
    raw[y * stride] = 0; // filter: none
    for (let x = 0; x < w; x += 1) {
      const o = y * stride + 1 + x * 3;
      raw[o] = 205;
      raw[o + 1] = 185;
      raw[o + 2] = 160;
    }
  }
  const table = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (ty, d) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(d.length);
    const tb = Buffer.from(ty, "ascii");
    const cb = Buffer.alloc(4);
    cb.writeUInt32BE(crc32(Buffer.concat([tb, d])));
    return Buffer.concat([len, tb, d, cb]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
  return png.toString("base64");
}

const hasCloudinary = Boolean(
  env("CLOUDINARY_CLOUD_NAME") && env("CLOUDINARY_API_KEY") && env("CLOUDINARY_API_SECRET"),
);
const hasGemini = Boolean(env("GEMINI_API_KEY"));
const hasGroq = Boolean(env("GROQ_API_KEY"));

console.log("=== LIVE PROVIDER DRY-RUN (integration) ===");
if (!hasCloudinary) {
  console.log("Cloudinary credentials: NOT SET — media checks will be BLOCKED.");
}
if (!hasGemini) {
  console.log("Gemini credentials: NOT SET — Gemini checks will be BLOCKED.");
}
if (!hasGroq) {
  console.log("Groq credentials: NOT SET — Groq checks will be BLOCKED.");
}

// --- 1. Cloudinary: real upload + parse --------------------------------------
if (!hasCloudinary) {
  report(
    "cloudinary: real upload + add-on analysis + parse",
    "blocked",
    "credentials unavailable — set CLOUDINARY_CLOUD_NAME / API_KEY / API_SECRET",
  );
} else {  try {
    const { v2: cloudinary } = await import("cloudinary");
    const { parseCloudinaryResult } = await import("../providers/cloudinaryMedia.js");

    // The SDK's config(true) auto-read only understands CLOUDINARY_URL —
    // granular names must be applied explicitly (same as the provider does).
    cloudinary.config({
      cloud_name: env("CLOUDINARY_CLOUD_NAME"),
      api_key: env("CLOUDINARY_API_KEY"),
      api_secret: env("CLOUDINARY_API_SECRET"),
    });

    // A guaranteed-valid 64x48 PNG (a hand-crafted base64 JPEG risks a
    // misleading "Resource is invalid" instead of the provider's real error).
    const jpegBase64 = tinyValidPngBase64();

    const folder = `sarthi-diagnostic/${Date.now()}`;
    // Mirror the app's ALWAYS-ON path exactly: detection + captioning, no OCR
    // (the app requests adv_ocr only when the user asks to read a sign).
    const result = await cloudinary.uploader.upload(`data:image/jpeg;base64,${jpegBase64}`, {
      folder,
      resource_type: "image",
      detection: "coco_v2",
      captioning: "cloudinary_ai",
    });

    report(
      "cloudinary: upload succeeded",
      typeof result.public_id === "string",
      `public_id=${result.public_id} (response shape keys: ${Object.keys(result).length})`,
    );

    const parsed = parseCloudinaryResult(result);
    // Sanitized structure dump (keys only, never values) — reveals the REAL
    // add-on response shape when detection/caption data is absent.
    if (parsed.detectionUnavailable || !parsed.caption) {
      const info = result?.info ?? {};
      const shape = Object.fromEntries(
        Object.entries(info).map(([k, v]) => [
          k,
          v && typeof v === "object" ? Object.keys(v) : typeof v,
        ]),
      );
      console.log("  info shape (keys only):", JSON.stringify(shape));
      const det = info.detection;
      if (det && typeof det === "object") {
        console.log(
          "  info.detection shape:",
          JSON.stringify(
            Object.fromEntries(
              Object.entries(det).map(([k, v]) => [
                k,
                Array.isArray(v)
                  ? `array[${v.length}]`
                  : v && typeof v === "object"
                    ? Object.keys(v)
                    : typeof v,
              ]),
            ),
          ),
        );
      }
    }
    report(
      "cloudinary: parser handled real response",
      typeof parsed.detectionUnavailable === "boolean" && Array.isArray(parsed.detections),
      `detections=${parsed.detections.length} detectionUnavailable=${parsed.detectionUnavailable} caption=${parsed.caption ? "present" : "none"}`,
    );

    if (parsed.detectionUnavailable) {
      console.log(
        "  NOTE: detection add-on returned no data array — check that the AI Content Analysis add-on is activated for this cloud.",
      );
    }

    // Separate optional probe: OCR is on-demand in the app and has its own
    // add-on entitlement — a failure here must not mask the core check.
    try {
      const ocrResult = await cloudinary.uploader.upload(`data:image/jpeg;base64,${jpegBase64}`, {
        folder: `${folder}/ocr`,
        resource_type: "image",
        ocr: "adv_ocr",
      });
      const ocrText = ocrResult?.info?.ocr?.adv_ocr?.data?.textAnnotations;
      // The probe image contains no text, so empty annotations are expected.
      // The check is entitlement: the upload with ocr=adv_ocr must be ACCEPTED.
      report(
        "cloudinary: adv_ocr add-on available (on-demand path)",
        "pass",
        Array.isArray(ocrText) && ocrText.length > 0
          ? "textAnnotations present"
          : "accepted — empty annotations (probe image has no text)",
      );
    } catch (ocrError) {
      const ocrMessage =
        (typeof ocrError?.message === "string" && ocrError.message) ||
        (typeof ocrError?.error?.message === "string" && ocrError.error.message) ||
        "unknown OCR error";
      report(
        "cloudinary: adv_ocr add-on available (on-demand path)",
        "fail",
        ocrMessage.slice(0, 120),
      );
    }

    // Cleanup: diagnostic folder is best-effort removed.
    try {
      const ids = [result.public_id];
      await cloudinary.api.delete_resources(ids);
      console.log("  cleanup: diagnostic asset deleted.");
    } catch {
      console.log("  cleanup: deletion skipped (admin API unavailable?) — asset remains in sarthi-diagnostic/");
    }
  } catch (error) {
    // Cloudinary SDK rejects API-level errors with a plain object
    // ({message, http_code} or nested .error) — extract defensively.
    const message =
      (typeof error?.message === "string" && error.message) ||
      (typeof error?.error?.message === "string" && error.error.message) ||
      String(error?.result?.error?.message || "") ||
      JSON.stringify(error).slice(0, 160);
    const isAuth =
      /401|authentication|Invalid API key|Invalid Signature/i.test(message);
    report(
      "cloudinary: real upload + analysis",
      "fail",
      isAuth ? "credentials rejected by Cloudinary (check key/secret/cloud name)" : message.slice(0, 140),
    );
  }
}

// --- 2. Gemini: real call + validation gates ----------------------------------
if (!hasGemini) {
  report(
    "gemini: real guidance output passes validation gates",
    "blocked",
    "credentials unavailable — set GEMINI_API_KEY",
  );
} else {
  try {
    const { GeminiReasoner, withTimeout } = await import("../providers/geminiReasoner.js");
    const reasoner = new GeminiReasoner(env("GEMINI_API_KEY"), env("GEMINI_MODEL") || "gemini-2.5-flash");

    const result = await withTimeout(
      () => reasoner.mobilityGuidance({
        observation: {
          frameId: "diag",
          timestamp: Date.now(),
          objects: [
            {
              id: "d0",
              class: "chair",
              confidence: 0.82,
              bbox: { x: 0.4, y: 0.55, w: 0.2, h: 0.2 },
              side: "center",
              distanceMeters: 2.2,
              motion: undefined,
            },
          ],
          confidence: 0.8,
        },
        worldSummary: "path:obstructed | nearest:chair@center | vehicles:none",
        language: "en",
        pathStatus: "obstructed",
      }),
      15000,
      "diagnostic mobilityGuidance",
    );

    const message = String(result?.message || "");
    report(
      "gemini: guidance returned a message",
      message.length > 0,
      `«${message.slice(0, 80)}»`,
    );
    report(
      "gemini: no forbidden safety claim (no vehicles present -> allowed unless absurd)",
      !/cross now|all clear/i.test(message),
      message.slice(0, 60),
    );
    report(
      "gemini: confidence is a number in [0,1]",
      typeof result?.confidence === "number" && result.confidence >= 0 && result.confidence <= 1,
      String(result?.confidence),
    );

    // Intent parsing round-trip.
    const intent = await withTimeout(
      () => reasoner.parseIntent("मला प्रवेशद्वार शोधून दे."),
      15000,
      "diagnostic parseIntent",
    );
    report(
      "gemini: Marathi intent parsed",
      ["FIND_OBJECT", "UNKNOWN"].includes(intent.intentId) && ["mr", "en"].includes(intent.language),
      `intent=${intent.intentId} lang=${intent.language} target=${intent.target ?? "-"}`,
    );
  } catch (error) {
    const message = String(error?.message || error);
    const isAuth = /API key not valid|401|403|permission/i.test(message);
    report(
      "gemini: real guidance call",
      "fail",
      isAuth ? "credentials rejected by Google (check GEMINI_API_KEY)" : message.slice(0, 140),
    );
  }
}

// --- 3. Groq: real minimal request (smoke) ------------------------------------
if (!hasGroq) {
  report(
    "groq: real minimal chat request (live smoke)",
    "blocked",
    "GROQ_API_KEY not set — set it in backend/.env to run this check",
  );
} else {
  try {
    const { GroqReasoner } = await import("../providers/groqReasoner.js");
    const reasoner = new GroqReasoner(
      env("GROQ_API_KEY"),
      env("GROQ_TEXT_MODEL") || undefined,
      env("GROQ_VISION_MODEL") || undefined,
    );

    // Minimal real request: a tiny intent parse. Validates the whole adapter
    // path (auth, request shape, JSON mode, whitelist validation).
    const intent = await reasoner.parseIntent("मला प्रवेशद्वार शोधून दे.");
    report(
      "groq: real parseIntent request succeeded",
      ["FIND_OBJECT", "UNKNOWN"].includes(intent.intentId) && ["mr", "en"].includes(intent.language)
        ? "pass"
        : "fail",
      `intent=${intent.intentId} lang=${intent.language}`,
    );

    const guidance = await reasoner.mobilityGuidance({
      observation: {
        frameId: "diag",
        timestamp: Date.now(),
        objects: [],
        confidence: 0.5,
      },
      worldSummary: "path:unknown | vehicles:none | obstacles:none",
      language: "en",
      pathStatus: "unknown",
    });
    report(
      "groq: real mobilityGuidance request succeeded (text-only world state)",
      typeof guidance.message === "string" && guidance.message.length > 0 &&
        !/safe to cross/i.test(guidance.message)
        ? "pass"
        : "fail",
      `«${guidance.message.slice(0, 60)}»`,
    );

    // Real vision probe: the same valid PNG the Cloudinary check generates,
    // sent through the SAME image path the app uses (base64 data URI).
    // Verifies the vision model accepts the input format — it does NOT
    // establish real perception quality.
    try {
      const answer = await reasoner.answerAboutFrame(
        { imageBase64: tinyValidPngBase64() },
        "Describe what you see in one short sentence. If the image is unclear, say so.",
      );
      report(
        "groq: real vision (answerAboutFrame) request succeeded",
        typeof answer.answer === "string" && answer.answer.length > 0 ? "pass" : "fail",
        `«${answer.answer.slice(0, 60)}»`,
      );
    } catch (visionError) {
      report(
        "groq: real vision (answerAboutFrame) request succeeded",
        "fail",
        String(visionError?.message ?? visionError).slice(0, 140),
      );
    }
  } catch (error) {
    const message = String(error?.message || error);
    const isAuth = /HTTP 40[13]|auth/i.test(message);
    report(
      "groq: real request (live smoke)",
      "fail",
      isAuth ? "credentials rejected by Groq (check GROQ_API_KEY)" : message.slice(0, 140),
    );
  }
}

console.log(
  `\nlive-dryrun: ${pass} passed, ${fail} failed, ${blocked} blocked (integration — requires real credentials)`,
);
process.exit(fail === 0 ? 0 : 1);
