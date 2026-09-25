/**
 * Provider contracts.
 * Swapping Cloudinary for another media pipeline, or Gemini for another LLM,
 * means implementing one of these builder functions — nothing else changes.
 */

/**
 * A camera frame uploaded by the client.
 */
export function makeFrameUpload(atts) {
  return Object.assign(
    {
      dataBase64: "",
      sessionId: "",
      withOcr: false,
    },
    atts,
  );
}

/**
 * Raw result of media-pipeline analysis, before normalization.
 */
export function makeMediaAnalysis(atts) {
  return Object.assign(
    {
      publicId: undefined,
      width: 0,
      height: 0,
      detections: [],
      caption: undefined,
      ocrLines: undefined,
      secureUrl: undefined,
    },
    atts,
  );
}

/**
 * Canonical vehicle set lives in domain.js (isVehicle re-exported below).
 */
import { isVehicle as _isVehicle } from "./domain.js";

/**
 * Vision query — used for "Ask the World".
 */
export function makeVisionQuery(atts) {
  return Object.assign(
    {
      imageUrl: undefined,
      imageBase64: undefined,
    },
    atts,
  );
}

/**
 * Vision answer — plain JS.
 */
export function makeVisionAnswer(atts) {
  return Object.assign(
    {
      answer: "",
      confidence: 0.5,
    },
    atts,
  );
}

export { _isVehicle as isVehicle };
