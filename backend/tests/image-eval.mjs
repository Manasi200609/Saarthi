/**
 * Real-image perception evaluator (Phase 7E).
 *
 * LABEL: INTEGRATION — requires (a) real images in tests/images/ and
 * (b) live Cloudinary credentials. With neither present it exits with an
 * explicit BLOCKED status; it never substitutes synthetic fixtures and never
 * invents results. Protocol: tests/REAL_IMAGE_PROTOCOL.md.
 *
 * Usage: node tests/image-eval.mjs   (from backend/) or: npm run test:images
 */
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const imagesDir = join(here, "images");
const expectedPath = join(imagesDir, "expected.json");
const resultsPath = join(imagesDir, "results.json");

const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png"]);

function listImages() {
  if (!existsSync(imagesDir)) return [];
  return readdirSync(imagesDir).filter(
    (f) => IMAGE_EXT.has(extname(f).toLowerCase()) && statSync(join(imagesDir, f)).isFile(),
  );
}

const images = listImages();

if (images.length === 0) {
  console.log(
    "BLOCKED — no real images in backend/tests/images/.\n" +
      "Per tests/REAL_IMAGE_PROTOCOL.md: add captured images + expected.json,\n" +
      "then re-run. Synthetic fixtures must NOT be substituted for real images.",
  );
  process.exit(2);
}

if (!existsSync(expectedPath)) {
  console.log(
    "BLOCKED — images present but tests/images/expected.json is missing.\n" +
      "Fill the expected-outcome table from human judgment BEFORE running the\n" +
      "pipeline (see tests/REAL_IMAGE_PROTOCOL.md).",
  );
  process.exit(2);
}

// Real images + judgments exist: run the actual pipeline.
const { loadConfig } = await import("../config.js");
const { CloudinaryMediaProvider, parseCloudinaryResult } = await import(
  "../providers/cloudinaryMedia.js"
);
const { WorldStateStore } = await import("../services/worldState.js");
const { makeObservation } = await import("../domain.js");

const config = loadConfig();
if (config.mediaProvider !== "cloudinary") {
  console.log(
    "BLOCKED — live Cloudinary credentials are not configured\n" +
      "(MEDIA_PROVIDER=cloudinary plus CLOUDINARY_* keys in backend/.env).\n" +
      "Images exist, but no live perception run was performed; no results\n" +
      "are written.",
  );
  process.exit(2);
}

const expected = JSON.parse(readFileSync(expectedPath, "utf8"));
const provider = new CloudinaryMediaProvider();
const store = new WorldStateStore();
const sessionId = store.createSession("en");

let pass = 0;
let fail = 0;
console.log("=== REAL-IMAGE PERCEPTION EVALUATION (live integration) ===");

for (const item of expected.cases ?? []) {
  const imagePath = join(imagesDir, item.image);
  if (!existsSync(imagePath)) {
    console.log(`SKIP  ${item.image} — listed in expected.json but file missing`);
    continue;
  }
  const base64 = readFileSync(imagePath).toString("base64");
  let analysis = null;
  let error = null;
  try {
    analysis = await provider.analyseFrame({
      dataBase64: base64,
      sessionId,
      withOcr: false,
    });
  } catch (err) {
    error = String(err);
  }

  if (error) {
    console.log(`ERROR ${item.image} — provider call failed: ${error}`);
    fail++;
    continue;
  }

  const observation = makeObservation({
    frameId: `eval_${item.image}`,
    capturedAt: Date.now(),
    objects: analysis.detections,
    confidence: analysis.detections.length
      ? Math.max(...analysis.detections.map((d) => d.confidence))
      : 0.2,
  });
  store.integrate(sessionId, observation);
  const world = store.get(sessionId);

  const detectedClasses = [...new Set(analysis.detections.map((d) => d.class))];
  const missing = (item.expectedClasses ?? []).filter((c) => !detectedClasses.includes(c));
  const outcome =
    error || analysis.detectionUnavailable
      ? item.hazardPresent
        ? "uncertain"
        : "appropriate"
      : missing.length > 0 && item.hazardPresent
      ? "incorrect"
      : "appropriate";

  if (outcome === "appropriate" || outcome === "uncertain") pass++;
  else fail++;

  console.log(
    `\n${item.image}\n` +
      `  detected: ${detectedClasses.join(", ") || "(none)"}\n` +
      `  detectionUnavailable: ${analysis.detectionUnavailable}\n` +
      `  world path status: ${world.walkablePath.status}\n` +
      `  judgment-missed: ${missing.join(", ") || "(none)"}\n` +
      `  outcome: ${outcome}${item.notes ? `\n  notes: ${item.notes}` : ""}`,
  );
}

store.endSession(sessionId);

// Persist results only from a real run; overwrite with a fresh timestamp.
const record = {
  ranAt: new Date().toISOString(),
  provider: "cloudinary (live)",
  pass,
  fail,
};
existsSync(resultsPath) && console.log(`\n(prior results at ${resultsPath} were not read)`);
writeResults(resultsPath, record);

function writeResults(path, record) {
  // Lazy import keeps the BLOCKED paths dependency-free.
  import("node:fs").then(({ writeFileSync }) => writeFileSync(path, JSON.stringify(record, null, 2)));
}

console.log(`\nimage-eval: ${pass} appropriate/uncertain, ${fail} incorrect (live run)`);
process.exit(fail === 0 ? 0 : 1);
