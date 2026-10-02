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

  /*
   * Cloudinary AI Vision — targeted mobility-hazard interrogation.
   * OPTIONAL and separate from the media pipeline (which uses the SAME
   * Cloudinary account/credentials): the media path needs an upload
   * subscription; AI Vision needs its own add-on. If the add-on is not
   * subscribed, the provider reports an honest 401/403 at request time and
   * hazard checks surface as UNAVAILABLE — the perception pipeline itself
   * is unaffected (Groq Vision continues to work).
   * Hazards are OFF unless explicitly requested via CLOUDINARY_AI_VISION=on.
   */
  const hazardVisionRequested = env("CLOUDINARY_AI_VISION") === "on";
  const hazardVision =
    hazardVisionRequested && cloudinaryComplete ? "on" : "off";

  if (hazardVisionRequested && !cloudinaryComplete) {
    notices.push(
      "CLOUDINARY_AI_VISION=on requested but Cloudinary credentials are missing or incomplete — hazard checks disabled. Set CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET.",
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

  /*
   * Navigation providers: PLACES and ROUTES are selected independently.
   * NAV_PLACES_PROVIDER / NAV_ROUTES_PROVIDER accept "ors" or "mock".
   * Requesting "ors" without a usable ORS_API_KEY degrades to mock LOUDLY
   * (a notice), never silently.
   */
  const requestedNavPlaces = env("NAV_PLACES_PROVIDER");
  const requestedNavRoutes = env("NAV_ROUTES_PROVIDER");
  const orsApiKey = env("ORS_API_KEY");

  const navPlacesProvider =
    requestedNavPlaces === "ors" && orsApiKey ? "ors" : "mock";

  const navRoutesProvider =
    requestedNavRoutes === "ors" && orsApiKey ? "ors" : "mock";

  if (requestedNavPlaces === "ors" && !orsApiKey) {
    notices.push(
      "NAV_PLACES_PROVIDER=ors requested but ORS_API_KEY is missing — places degraded to MOCK mode. Set ORS_API_KEY to enable real place search.",
    );
  }

  if (requestedNavRoutes === "ors" && !orsApiKey) {
    notices.push(
      "NAV_ROUTES_PROVIDER=ors requested but ORS_API_KEY is missing — routes degraded to MOCK mode. Set ORS_API_KEY to enable real walking routes.",
    );
  }

  /*
   * Real-device regression lock (Synthetic-medical bug): an UNSET
   * NAV_PLACES_PROVIDER silently degraded place search to the mock
   * provider, whose clearly-labelled synthetic candidates
   * ("Synthetic medical #1") were then SELECTED as the user's real
   * destination by the deterministic planner and SPOKEN verbatim because
   * it is the honest, correct provider name for the route it plannably
   * built. Honesty failed at CONFIG level, not at the speech layer.
   *
   * A bare default boot (a campus demo, a smoke test) with no real stack
   * configured anywhere stays QUIET — that is the working test default.
   * But if the deployment clearly intends real providers anywhere else
   * (real vision, real reasoner, or explicitly requested ors places/routes)
   * while place search would still be mock SILENTLY, that is a
   * misconfiguration on a safety-critical device and is announced loudly
   * here (boot log + /api/health.notices[]).
   */
  const someRealNavigationStackIsConfigured =
    resolvedMedia === "cloudinary" ||
    resolvedMedia === "groq-vision" ||
    resolvedReasoner === "gemini" ||
    resolvedReasoner === "groq" ||
    ((requestedNavPlaces === "ors" || requestedNavRoutes === "ors") &&
      Boolean(orsApiKey));

  if (
    navPlacesProvider === "mock" &&
    requestedNavPlaces !== "mock" &&
    someRealNavigationStackIsConfigured
  ) {
    notices.push(
      'NAV_PLACES_PROVIDER unset — place search degraded to MOCK mode: spoken destinations will be synthetic ("Synthetic …"), not real venues. Set NAV_PLACES_PROVIDER=ors + ORS_API_KEY for real place search.',
    );
  }

  /*
   * Sieve scrape API (https://scrape.usesieve.com). OPTIONAL and inert by
   * default: without SIEVE_API_KEY the feature is simply disabled (no notice
   * is emitted — unlike the perception stack, an absent scrape key is not a
   * degradation of Sarthi's core guidance loop). The key is server-only and
   * must never reach a browser bundle.
   */
  const sieveApiKey = env("SIEVE_API_KEY");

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
    hazardVision,
    hazardVisionQuestions: env("CLOUDINARY_AI_VISION_QUESTIONS") || undefined,
    hazardVisionBaseUrl: env("CLOUDINARY_AI_VISION_BASE_URL") || undefined,
    groq,
    navPlacesProvider,
    navRoutesProvider,
    ors: {
      apiKey: orsApiKey,
      // Demo/test-only overrides; undefined in normal production setups.
      // Places defaults to HeiGIT Pelias, routes to HeiGIT openrouteservice
      // (api.openrouteservice.org was deprecated/shut off 2026-08).
      poiBaseUrl: env("ORS_PELIAS_BASE_URL") || env("ORS_POI_BASE_URL") || undefined,
      directionsBaseUrl: env("ORS_DIRECTIONS_BASE_URL") || undefined,
    },
    sieve: {
      apiKey: sieveApiKey,
      enabled: Boolean(sieveApiKey),
      // Override exists ONLY for tests/a fixture server; defaults to the real
      // Sieve endpoint and is never set in production.
      baseUrl: env("SIEVE_BASE_URL") || undefined,
      // Durable run journal so a crash resumes polling a queued/running run
      // instead of starting a duplicate (duplicate runs spend credits).
      runsFile: env("SIEVE_RUNS_FILE") || join(here, ".sieve-runs.json"),
    },
    notices,
  };
}
