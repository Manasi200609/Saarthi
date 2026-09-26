import dotenv from "dotenv";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Load .env deterministically regardless of the start command's working
// directory: backend/.env (local overrides) first, then the repository-root
// .env. dotenv never overwrites variables that are already set.
const here = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(here, ".env") });
dotenv.config({ path: join(here, "..", ".env") });

/**
 * App config. Reads env, falls back to mock when keys are missing — but
 * NEVER silently: every degradation is reported as a notice (surfaced via
 * /api/health and the client) and printed loudly at boot.
 * Plain JS — no types, no interfaces.
 */
function env(name) {
  const value = process.env[name];
  if (typeof value !== "string") return "";
  return value.trim();
}

export function loadConfig() {
  const notices = [];

  // Deployed frontend origin(s) allowed by CORS (comma-separated), e.g.
  // "https://sarthi.vercel.app,https://sarthi-git-main.vercel.app".
  // Entries are normalized defensively so benign paste mistakes cannot
  // silently break the allow-list: surrounding spaces, trailing slashes, a
  // trailing "/api" suffix and letter case are stripped/lowered (browser
  // origins are always lowercase with no path). Empty in local development —
  // the server then allow-lists only localhost/127.0.0.1 origins, which covers
  // the Vite dev server on any port.
  const frontendOrigins = env("FRONTEND_ORIGIN")
    .split(",")
    .map((s) =>
      s
        .trim()
        .toLowerCase()
        .replace(/\/+$/, "")
        .replace(/\/api$/i, ""),
    )
    .filter(Boolean);

  // Render injects RENDER=true into every service it hosts. A missing
  // FRONTEND_ORIGIN there silently blocks ONLY the browser frontend — curl
  // and server-to-server calls keep working, so the failure appears solely as
  // a browser CORS error. Make it loud at boot and visible in /api/health.
  if (process.env.RENDER === "true" && frontendOrigins.length === 0) {
    notices.push(
      "FRONTEND_ORIGIN is not set on this Render service — browser calls from the deployed frontend will be blocked by CORS. Set it to the exact frontend origin (e.g. https://your-app.vercel.app), no trailing slash, no /api.",
    );
  }

  const rawMedia = env("MEDIA_PROVIDER");
  const mediaProvider =
    rawMedia === "cloudinary"
      ? "cloudinary"
      : rawMedia === "groq-vision"
        ? "groq-vision"
        : "mock";
  const requestedReasoner = env("REASONER_PROVIDER");
  const reasonerProvider =
    requestedReasoner === "gemini" || requestedReasoner === "groq"
      ? requestedReasoner
      : "mock";

  const cloudinary = {
    cloudName: env("CLOUDINARY_CLOUD_NAME"),
    apiKey: env("CLOUDINARY_API_KEY"),
    apiSecret: env("CLOUDINARY_API_SECRET"),
  };
  const cloudinaryComplete = Boolean(
    cloudinary.cloudName && cloudinary.apiKey && cloudinary.apiSecret,
  );

  if (mediaProvider === "cloudinary" && !cloudinaryComplete) {
    notices.push(
      "MEDIA_PROVIDER=cloudinary requested but Cloudinary credentials are missing or incomplete — media pipeline degraded to MOCK mode. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET to enable real perception.",
    );
  }

  const gemini = {
    apiKey: env("GEMINI_API_KEY"),
    model: env("GEMINI_MODEL") || "gemini-2.5-flash",
  };

  if (reasonerProvider === "gemini" && !gemini.apiKey) {
    notices.push(
      "REASONER_PROVIDER=gemini requested but GEMINI_API_KEY is missing — reasoning degraded to MOCK mode. Set GEMINI_API_KEY to enable real reasoning.",
    );
  }

  const groq = {
    apiKey: env("GROQ_API_KEY"),
    textModel: env("GROQ_TEXT_MODEL") || undefined,
    visionModel: env("GROQ_VISION_MODEL") || undefined,
  };

  if (reasonerProvider === "groq" && !groq.apiKey) {
    notices.push(
      "REASONER_PROVIDER=groq requested but GROQ_API_KEY is missing — reasoning degraded to MOCK mode. Set GROQ_API_KEY to enable real reasoning.",
    );
  }

  if (mediaProvider === "groq-vision" && !groq.apiKey) {
    notices.push(
      "MEDIA_PROVIDER=groq-vision requested but GROQ_API_KEY is missing — perception degraded to MOCK mode. Set GROQ_API_KEY to enable real visual perception (no Cloudinary add-on needed).",
    );
  }

  const resolvedMedia =
    mediaProvider === "cloudinary" && cloudinaryComplete
      ? "cloudinary"
      : mediaProvider === "groq-vision" && groq.apiKey
        ? "groq-vision"
        : "mock";
  const resolvedReasoner =
    (reasonerProvider === "gemini" && gemini.apiKey) ||
    (reasonerProvider === "groq" && groq.apiKey)
      ? reasonerProvider
      : "mock";

  if (notices.length > 0) {
    for (const notice of notices) {
      console.error("[config]", notice);
    }
  }

  const parsedPort = Number.parseInt(env("PORT") || "", 10);
  const port =
    Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 8787;

  return {
    port,
    frontendOrigins,
    mediaProvider: resolvedMedia,
    reasonerProvider: resolvedReasoner,
    cloudinary,
    gemini,
    groq,
    notices,
  };
}
