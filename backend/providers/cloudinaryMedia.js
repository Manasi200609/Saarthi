/**
 * MediaProvider over Cloudinary. The frame IS a Cloudinary asset: the
 * upload is PLAIN (no AI Content Analysis add-ons — see below), and the
 * delivery URL (f_auto,q_auto) is what downstream consumers analyse: the
 * reasoner image and the Cloudinary AI Vision targeted hazard check.
 *
 * ADD-ON NOTE (AI Content Analysis removed, 2026-09): the account does NOT
 * subscribe to the AI Content Analysis add-on, and every upload that
 * requested it failed with "You don't have an active subscription for
 * Cloudinary AI Content Analysis" — the media pipeline could not host a
 * single frame. The architecture is intentional: Cloudinary upload provides
 * the hosted image; Cloudinary AI Vision (cloudinaryAiVision.js) provides
 * the targeted visual interrogation of that URL. Broad scene perception
 * remains
 * the media provider's own path (groq-vision / add-on detection if ever
 * subscribed). parseCloudinaryResult stays defensive: with plain uploads
 * info.detection is absent -> detections=[] + detectionUnavailable=true,
 * which downstream reads as "unknown", never "no hazard".
 */
import { v2 as cloudinary } from "cloudinary";
import { makeObservation, makeDetectedObject } from "../domain.js";

cloudinary.config(true); // also honours the CLOUDINARY_URL env var if set

const OCR_ADDON = { ocr: "adv_ocr" };

/** COCO add-on classes are snake_cased; normalize to our ObjectClass names. */
function normalizeClassName(raw) {
  return raw.replace(/_/g, " ").trim().toLowerCase();
}

/**
 * Pure parser: Cloudinary upload-with-add-ons result -> MediaAnalysis fields.
 * Exported for unit testing. Defensive against malformed responses: any
 * missing/odd add-on structure yields empty arrays + detectionUnavailable,
 * never a fabricated detection and never a thrown error here.
 */
export function parseCloudinaryResult(result) {
  const info =
    result && typeof result === "object" ? result.info || {} : {};

  const rawObjects =
    Array.isArray(info?.detection?.data?.objects)
      ? info.detection.data.objects
      : Array.isArray(info?.detection?.data?.[0]?.objects)
      ? info.detection.data[0].objects
      : undefined;
  const detectionUnavailable = !Array.isArray(rawObjects);
  const coco = Array.isArray(rawObjects) ? rawObjects : [];

  const detections = coco.flatMap((object) => {
    if (!object || typeof object !== "object") return [];
    const box = Array.isArray(object.bounding_box) ? object.bounding_box : null;
    if (!box || box.length < 4) return [];
    const categories = Array.isArray(object.categories) ? object.categories : [];
    if (categories.length === 0) return [];
    return categories.map((category) =>
      makeDetectedObject({
        class: normalizeClassName(String(category?.name ?? "unknown")),
        confidence: typeof category?.score === "number" ? category.score : 0,
        bbox: {
          x: Number(box[0]) || 0,
          y: Number(box[1]) || 0,
          w: Number(box[2]) || 0,
          h: Number(box[3]) || 0,
        },
      }),
    );
  });

  const caption =
    typeof info?.captioning?.data?.caption === "string"
      ? info.captioning.data.caption
      : undefined;

  const annotations = Array.isArray(info?.ocr?.adv_ocr?.data?.textAnnotations)
    ? info.ocr.adv_ocr.data.textAnnotations
    : [];
  const ocrLines = annotations
    .map((annotation) => (typeof annotation?.description === "string" ? annotation.description : ""))
    .filter((line) => line.length > 0);
  const ocrLinesResult = ocrLines.length > 0 ? ocrLines : undefined;

  return {
    publicId: typeof result?.public_id === "string" ? result.public_id : undefined,
    width: typeof result?.width === "number" ? result.width : 0,
    height: typeof result?.height === "number" ? result.height : 0,
    detections,
    detectionUnavailable,
    caption,
    ocrLines: ocrLinesResult,
  };
}

/**
 * Pure helper: delivery URL for an uploaded frame (f_auto/q_auto, 640px cap).
 * Exported for unit testing. Defensive: undefined for a missing publicId, and
 * undefined (never a throw) when the SDK is unconfigured — an unconfigured
 * account must degrade to "no reasoner image", not crash the frame loop.
 */
export function secureUrlFor(publicId) {
  if (typeof publicId !== "string" || publicId.length === 0) return undefined;
  try {
    return cloudinary.url(publicId, {
      secure: true,
      transformation: [
        {
          width: 640,
          crop: "limit",
          fetch_format: "auto",
          quality: "auto",
        },
      ],
    });
  } catch {
    // Unconfigured cloud name or SDK error: no URL is safer than a bad URL.
    return undefined;
  }
}

export class CloudinaryMediaProvider {
  /**
   * `creds` is the validated config.cloudinary object (granular
   * CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET).
   * The SDK's config(true) auto-read does NOT understand those granular
   * names — it only parses CLOUDINARY_URL — so they MUST be applied
   * explicitly here, or the first upload fails with "Must supply api_key".
   */
  constructor(creds) {
    this.name = "cloudinary";
    this.isMock = false;
    const c = creds || {};
    if (c.cloudName || c.apiKey || c.apiSecret) {
      cloudinary.config({
        cloud_name: c.cloudName || undefined,
        api_key: c.apiKey || undefined,
        api_secret: c.apiSecret || undefined,
      });
    }
  }

  async analyseFrame(upload) {
    const result = await cloudinary.uploader.upload(
      `data:image/jpeg;base64,${upload.dataBase64}`,
      {
        folder: `sarthi/${upload.sessionId}`,
        resource_type: "image",
        // Only request OCR when the user actually asked to read text — the
        // add-on has separate quota/credits. NO detection/captioning add-ons
        // here: they are unentitled (see module docblock) and requesting
        // them made every frame upload fail.
        ...(upload.withOcr ? { ocr: OCR_ADDON.ocr } : {}),
      },
    );

    const parsed = parseCloudinaryResult(result);

    return {
      publicId: parsed.publicId,
      width: parsed.width,
      height: parsed.height,
      detections: parsed.detections,
      detectionUnavailable: parsed.detectionUnavailable,
      caption: parsed.caption,
      ocrLines: parsed.ocrLines,
      secureUrl: secureUrlFor(parsed.publicId),
    };
  }

  async deleteSessionAssets(sessionId) {
    try {
      await cloudinary.api.delete_resources_by_prefix(`sarthi/${sessionId}`);
    } catch (err) {
      // Best-effort cleanup; quota hygiene, not correctness.
    }
  }
}
