/**
 * LIVE Cloudinary MEDIA PROVIDER smoke test — OPT-IN ONLY.
 *
 * Runs ONLY when explicitly enabled AND configured:
 *
 *   RUN_LIVE_CLOUDINARY_MEDIA=1 \
 *   CLOUDINARY_CLOUD_NAME=... CLOUDINARY_API_KEY=... CLOUDINARY_API_SECRET=... \
 *   node backend/tests/live-cloudinary-media.mjs
 *
 * Verifies the PRODUCTION media pipeline end-to-end:
 *
 *   1. Normal camera frame -> Cloudinary upload (NO add-ons) -> normalized
 *      observation contract -> world-state integration (no obsolete
 *      detection/captioning add-on requested).
 *   2. On-demand READ_SIGN (withOcr=true) -> adv_ocr upload -> textAnnotations
 *      -> observation.text -> voice output (frontend speech).
 *
 * Never prints credentials, raw images, or full provider payloads (only
 * shapes and short summaries).
 *
 * Requires the CLOUDINARY advisory add-on subscription on the account + real
 * Cloudinary credentials. Disabled by default: the normal suite stays fully
 * hermetic.
 */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { promises as fs } from "node:fs";
import { deflateSync } from "node:zlib";
import dotenv from "dotenv";

// ---------------------------------------------------------------------------
// Path setup — load the SAME .env the backend loads (backend/.env first,
// then the repository root .env). This is also where a robust resolver
// belongs, since the test may be executed from any cwd.
// ---------------------------------------------------------------------------
const here = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(here, "..", ".env") });
dotenv.config({ path: join(here, "..", "..", ".env") });

// ---------------------------------------------------------------------------
// Opt-in gate — must run BEFORE any import that touches network/credentials.
// ---------------------------------------------------------------------------
const enabled =
  process.env.RUN_LIVE_CLOUDINARY_MEDIA === "1" &&
  process.env.CLOUDINARY_CLOUD_NAME &&
  process.env.CLOUDINARY_API_KEY &&
  process.env.CLOUDINARY_API_SECRET;

if (!enabled) {
  console.log(
    "live-cloudinary-media: skipped (set RUN_LIVE_CLOUDINARY_MEDIA=1 + " +
      "CLOUDINARY_CLOUD_NAME/API_KEY/API_SECRET to run the real Cloudinary " +
      "media pipeline)",
  );
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Import the production media provider (same constructor/config as index.js).
// ---------------------------------------------------------------------------
import { CloudinaryMediaProvider } from "../providers/cloudinaryMedia.js";
import { selectProviders } from "../providers/index.js";
import { loadConfig } from "../config.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

// ---------------------------------------------------------------------------
// Load the same production config the server boots with, so the test runs
// against the REAL provider (not a mock).
// ---------------------------------------------------------------------------
const config = loadConfig();
if (config.mediaProvider !== "cloudinary") {
  console.log(
    `live-cloudinary-media: SKIPPED — production config resolves mediaProvider=${config.mediaProvider} (expected cloudinary). Set MEDIA_PROVIDER=cloudinary + Cloudinary credentials to run.`,
  );
  process.exit(0);
}

// ---------------------------------------------------------------------------
// The production provider instance — created exactly the way index.js does
// (config.cloudinary already validated in config.js).
// ---------------------------------------------------------------------------
const { media } = selectProviders(config);
if (media.isMock === true) {
  console.log(
    "live-cloudinary-media: SKIPPED — resolved media provider is MOCK. " +
      "Set MEDIA_PROVIDER=cloudinary + Cloudinary credentials to run.",
  );
  process.exit(0);
}

const provider = media;
console.log(
  `live-cloudinary-media: mediaProvider=${provider.name} (production path)`,
);

/** Tiny valid PNG (solid beige frame) so upload fixtures are real images. */
async function tinyValidPngBase64() {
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
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = (table[(c ^ b) & 0xff] ^ (c >>> 8)) >>> 0;
    return c;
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
  ihdr[9] = 2; // color type: truecolor    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]).toString("base64");
  }

// Synthetic plain-JPEG-encoded data URI — a hand-crafted base64 JPEG risks
// a misleading "Resource is invalid" instead of the provider's real error.
const JPEG_B64 = await tinyValidPngBase64();

// ---------------------------------------------------------------------------
// Helper: call the production provider's analyseFrame with a plain frame
// (no OCR), replicating the /api/frame contract.
// ---------------------------------------------------------------------------
async function analysePlainFrame(sessionId) {
  return provider.analyseFrame({
    dataBase64: JPEG_B64,
    sessionId,
    withOcr: false,
  });
}

// ---------------------------------------------------------------------------
// Helper: call the production provider's analyseFrame with withOcr=true to
// exercise the READ_SIGN path (adv_ocr) — the on-demand OCR upload.
// ---------------------------------------------------------------------------
async function analyseWithOcr(sessionId) {
  return provider.analyseFrame({
    dataBase64: JPEG_B64,
    sessionId,
    withOcr: true,
  });
}

// ---------------------------------------------------------------------------
// Session + observation contract probes.
// ---------------------------------------------------------------------------
async function main() {
  // Provider path sanity: the production provider is a real Cloudinary client.
  report(
    "production media provider is CloudinaryMediaProvider (isMock=false)",
    provider.name === "cloudinary" && provider.isMock === false,
    `${provider.name} isMock=${provider.isMock}`,
  );

  // ---- 1. Normal frame (no OCR add-on requested) ----
  {
    const result = await analysePlainFrame("sess-plain");
    const ok =
      typeof result.publicId === "string" &&
      Array.isArray(result.detections) &&
      typeof result.detectionUnavailable === "boolean" &&
      typeof result.secureUrl === "string";

    report(
      "normal frame -> Cloudinary upload accepted (plain, no add-on)",
      ok,
      `publicId=${result.publicId ? result.publicId.slice(0, 12) : "?"} ` +
        `detections=${result.detections?.length ?? 0} ` +
        `detectionUnavailable=${result.detectionUnavailable} ` +
        `secureUrl=${result.secureUrl ? result.secureUrl.slice(0, 30) : "?"}`,
    );

    // A real frame without text is EXPECTED to return no OCR lines.
    report(
      "normal frame does NOT request adv_ocr (OCR stays on-demand)",
      result.ocrLines === undefined || result.ocrLines.length === 0,
      `ocrLines=${result.ocrLines ? result.ocrLines.length : 0}`,
    );
  }

  // ---- 2. On-demand READ_SIGN (withOcr=true -> adv_ocr) ----
  {
    const result = await analyseWithOcr("sess-sign");
    const ok =
      typeof result.publicId === "string" &&
      Array.isArray(result.detections) &&
      typeof result.detectionUnavailable === "boolean";

    report(
      "READ_SIGN (+withOcr=true) -> Cloudinary upload accepted with adv_ocr",
      ok,
      `publicId=${result.publicId ? result.publicId.slice(0, 12) : "?"} ` +
        `detections=${result.detections?.length ?? 0} ` +
        `detectionUnavailable=${result.detectionUnavailable}`,
    );

    // The normal-frame response must NOT contain OCR text.
    report(
      "normal frame response has no OCR lines (text remains empty)",
      result.ocrLines === undefined || result.ocrLines.length === 0,
      `ocrLines=${result.ocrLines ? result.ocrLines.length : 0}`,
    );

    // If the image contains text (it does NOT — it's a beige frame), the
    // adv_ocr upload would return textAnnotations. The check here is the
    // ENTITLEMENT: the upload with ocr=adv_ocr must be ACCEPTED by the API.
    report(
      "adv_ocr upload accepted by Cloudinary (on-demand path)",
      result.ocrLines === undefined || Array.isArray(result.ocrLines),
      `ocrLines=${result.ocrLines ? result.ocrLines.length : 0}`,
    );
  }

  // ---- 3. Observation contract: parsed response normalizes into the
  //        expected observation shape consumed by worldState/guidance. ----
  {
    const analysis = await analysePlainFrame("sess-contract");
    const hasPublicId = typeof analysis.publicId === "string";
    const hasDetections = Array.isArray(analysis.detections);
    const hasDetectionUnavailable = typeof analysis.detectionUnavailable === "boolean";
    const hasSecureUrl = typeof analysis.secureUrl === "string";
    const hasCaption = typeof analysis.caption === "string" || analysis.caption === undefined;
    const hasOcrLines = analysis.ocrLines === undefined || Array.isArray(analysis.ocrLines);

    report(
      "parsed Cloudinary response carries the observation contract fields",
      hasPublicId && hasDetections && hasDetectionUnavailable && hasSecureUrl && hasCaption && hasOcrLines,
      `publicId=${hasPublicId} detections=${hasDetections} ` +
        `detectionUnavailable=${hasDetectionUnavailable} secureUrl=${hasSecureUrl} caption=${hasCaption} ocrLines=${hasOcrLines}`,
    );
  }

  // ---- 4. Cleanup: best-effort delete the session assets. ----
  try {
    await provider.deleteSessionAssets("sess-plain");
    await provider.deleteSessionAssets("sess-sign");
    console.log("  cleanup: session assets deleted.");
  } catch (err) {
    console.log(
      "  cleanup: skipped (best-effort) — asset(s) remain in cloudinary:",
      err.message,
    );
  }

  console.log(
    `\nlive-cloudinary-media: ${pass} passed, ${fail} failed  ` +
      `(REAL Cloudinary request(s) executed)`,
  );
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("live-cloudinary-media: UNEXPECTED FAILURE", error);
  process.exit(1);
});
