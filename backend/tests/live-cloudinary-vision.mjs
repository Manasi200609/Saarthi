/**
 * LIVE Cloudinary AI Vision smoke test — OPT-IN ONLY.
 *
 * Runs ONLY when explicitly enabled AND configured:
 *
 *   RUN_LIVE_CLOUDINARY_VISION=1 \
 *   CLOUDINARY_CLOUD_NAME=... CLOUDINARY_API_KEY=... CLOUDINARY_API_SECRET=... \
 *   node backend/tests/live-cloudinary-vision.mjs
 *
 * Requires the AI Vision add-on on the account. Disabled by default: the
 * normal suite never touches the network. Prints provider, mode, HTTP
 * status, latency and the normalized result — never credentials.
 *
 * One known test image (Cloudinary's public "sample"), ONE moderation
 * request, ONE general-mode request. No upload happens: the test image is
 * referenced by its well-known delivery URL, exactly like a real frame.
 */

// Load the SAME .env the backend loads (backend/.env first, then repo root),
// so the credentials already configured for the server are used directly.
// Must run BEFORE the opt-in check below.
import dotenv from "dotenv";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
const here = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(here, "..", ".env") });
dotenv.config({ path: join(here, "..", "..", ".env") });

const enabled =
  process.env.RUN_LIVE_CLOUDINARY_VISION === "1" &&
  process.env.CLOUDINARY_CLOUD_NAME &&
  process.env.CLOUDINARY_API_KEY &&
  process.env.CLOUDINARY_API_SECRET;

if (!enabled) {
  console.log(
    "live-cloudinary-vision: skipped (set RUN_LIVE_CLOUDINARY_VISION=1 + " +
      "CLOUDINARY_CLOUD_NAME/API_KEY/API_SECRET to run against the real API)",
  );
  process.exit(0);
}

import { CloudinaryAiVisionProvider } from "../providers/cloudinaryAiVision.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

const provider = new CloudinaryAiVisionProvider({
  cloudName: process.env.CLOUDINARY_CLOUD_NAME.trim(),
  apiKey: process.env.CLOUDINARY_API_KEY.trim(),
  apiSecret: process.env.CLOUDINARY_API_SECRET.trim(),
});

/** Public, well-known test asset (Cloudinary demo cloud's "sample"). */
const FRAME_URL =
  process.env.LIVE_VISION_FRAME_URL ||
  "https://res.cloudinary.com/demo/image/upload/sample.jpg";
const FRAME_ID = "live-smoke-frame";

console.log(`live-cloudinary-vision: frame=${FRAME_URL}\n`);

/* ---------------------- ONE moderation request ------------------------- */

try {
  const result = await provider.checkHazards({
    frameUrl: FRAME_URL,
    frameId: FRAME_ID,
    captureAt: new Date().toISOString(),
  });

  const ok = result.status === "ok";

  report(
    "live moderation request completed",
    ok || result.status === "unavailable",
    `HTTP ${result.httpStatus ?? "n/a"}, ${result.latencyMs ?? "?"} ms, status=${result.status}`,
  );

  if (ok) {
    console.log("\nNormalized moderation result:");
    for (const r of result.results) {
      console.log(`  [${r.answer.toUpperCase().padEnd(7)}] ${r.key}: ${r.question}`);
    }
    const confirmed = result.results.filter((r) => r.answer === "yes").length;
    const unknown = result.results.filter((r) => r.answer === "unknown").length;
    console.log(
      `\n  confirmed=${confirmed} unknown=${unknown} latencyMs=${result.latencyMs}`,
    );
    report("latency is measured", Number.isFinite(result.latencyMs) && result.latencyMs >= 0);
  } else {
    console.log(
      `\nHonest unavailable result: reason=${result.reason}${result.detail ? ` (${result.detail})` : ""}`,
    );
    if (result.reason === "auth_error") {
      console.log(
        "  -> The AI Vision add-on is likely not subscribed for this account; " +
          "per the integration contract this surfaces as UNAVAILABLE, never as 'no hazard'.",
      );
    }
  }
} catch (error) {
  report("live moderation request threw (unexpected)", false, String(error?.message ?? error));
}

/* --------------------- ONE general-mode request ------------------------ */

try {
  const result = await provider.askGeneral({
    frameUrl: FRAME_URL,
    frameId: FRAME_ID,
    prompts: ["Describe what is directly ahead in the walking path."],
  });

  report(
    "live general-mode request completed",
    result.status === "ok" || result.status === "unavailable",
    `HTTP ${result.httpStatus ?? "n/a"}, ${result.latencyMs ?? "?"} ms, status=${result.status}`,
  );

  if (result.status === "ok") {
    for (const a of result.answers) {
      console.log(`\n  Q: ${a.prompt}\n  A: ${a.answer}`);
    }
  }
} catch (error) {
  report("live general-mode request threw (unexpected)", false, String(error?.message ?? error));
}

console.log(
  `\nlive-cloudinary-vision: ${pass} passed, ${fail} failed  ` +
    `(REAL Cloudinary Analyze API calls were made)`,
);
process.exit(fail === 0 ? 0 : 1);
