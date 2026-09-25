/** Camera helpers — getUserMedia with rear camera preference. */

/** Mean luma below this (0..255) is treated as darkness, not a scene. */
export const DARK_LUMA = 18;
/** Pixel-variance below this means an almost-uniform image: covered lens,
 *  pocket, or wall an inch away. Not a usable observation. */
export const UNIFORM_VARIANCE = 40;

/** Cheap luma statistics over a downscaled sample grid. */
function frameStats(context, width, height) {
  const step = Math.max(4, Math.floor(Math.min(width, height) / 32));
  const data = context.getImageData(0, 0, width, height).data;
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4;
      const luma = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      sum += luma;
      sumSq += luma * luma;
      count++;
    }
  }
  if (count === 0) return { meanLuma: 0, variance: 0 };
  const meanLuma = sum / count;
  const variance = sumSq / count - meanLuma * meanLuma;
  return { meanLuma, variance };
}

export class CameraController {
  constructor() {
    this.stream = null;
    this.video = null;
  }

  /**
   * Request the camera and start the stream. Always stops any previous
   * stream first, so restarting assistance can never stack duplicate streams.
   * `onEnded` fires once if the stream dies (device unplug, OS revocation).
   */
  async start(video, onEnded) {
    this.stop();
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });
    this.stream = stream;
    if (typeof onEnded === "function") {
      for (const track of stream.getVideoTracks()) {
        track.addEventListener("ended", onEnded, { once: true });
      }
    }
    this.attach(video);
  }

  /**
   * Attach the live stream to a video element. Idempotent, and safe to call
   * again when the visible element swaps (landing -> live view) — the stream
   * itself is never restarted here.
   */
  attach(video) {
    if (!this.stream || !video) return;
    if (this.video && this.video !== video) {
      this.video.srcObject = null; // detach the old element only
    }
    if (video.srcObject !== this.stream) {
      video.srcObject = this.stream;
    }
    this.video = video;
    if (video.paused) {
      video.play().catch(() => {
        /* play may fail without a user gesture on some browsers */
      });
    }
  }

  /**
   * Export the current video frame as base64 JPEG at reduced size for upload.
   * Returns null whenever a real frame is not available — never a blank or
   * placeholder image.
   *
   * `status` (optional out-param object) receives {quality: string} describing
   * the frame: "ok" | "dark" | "obstructed" | "unusable", so the UI can tell
   * the user WHY nothing useful is being perceived instead of silently
   * uploading a black rectangle and calling the scene clear.
   */
  captureFrame(maxWidth, quality, status) {
    maxWidth = maxWidth || 640;
    quality = quality == null ? 0.7 : quality;
    const setStatus = (q) => {
      if (status && typeof status === "object") status.quality = q;
    };
    const video = this.video;
    if (!video || video.readyState < 2) {
      setStatus("unusable");
      return null;
    }
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) {
      setStatus("unusable"); // dimensions not ready — no fallback dims
      return null;
    }
    try {
      const scale = Math.min(1, maxWidth / vw);
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(vw * scale);
      canvas.height = Math.round(vh * scale);
      if (canvas.width < 2 || canvas.height < 2) {
        setStatus("unusable");
        return null;
      }
      const context = canvas.getContext("2d");
      if (!context) {
        setStatus("unusable");
        return null;
      }
      context.drawImage(video, 0, 0, canvas.width, canvas.height);

      // Image-quality gate: an almost-uniform frame is a covered lens,
      // a pocket, or a black void. Reject it BEFORE it can be mistaken for
      // "nothing detected".
      const stats = frameStats(context, canvas.width, canvas.height);
      if (stats.meanLuma < DARK_LUMA) {
        setStatus("dark");
        return null;
      }
      if (stats.variance < UNIFORM_VARIANCE) {
        setStatus("obstructed");
        return null;
      }
      setStatus("ok");

      const base64 = canvas
        .toDataURL("image/jpeg", quality)
        .replace(/^data:image\/jpeg;base64,/, "");
      return base64.length > 100 ? base64 : null;
    } catch {
      setStatus("unusable");
      return null; // drawing/encoding failure — caller retries, no mock frame
    }
  }

  stop() {
    if (this.stream) {
      this.stream
        .getTracks()
        .forEach((track) => track.stop());
      this.stream = null;
    }
    if (this.video) {
      this.video.srcObject = null;
      this.video = null;
    }
  }

  get isActive() {
    if (!this.stream) return false;
    const tracks = this.stream.getVideoTracks();
    for (const track of tracks) {
      if (track.readyState === "live") return true;
    }
    return false;
  }
}
