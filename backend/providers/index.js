/**
 * Provider selection — the SINGLE place mock vs real providers are decided.
 * Extracted from server/index.js so the mode-transition rules are unit-testable.
 *
 * Guarantees:
 *  - Providers are chosen ONCE from resolved config at boot.
 *  - There is no runtime path that swaps a failing real provider for a mock:
 *    provider failures propagate as errors (502) and are surfaced honestly.
 *  - Mock is used only when the resolved configuration says mock.
 */
import { CloudinaryMediaProvider } from "./cloudinaryMedia.js";
import { GroqVisionMediaProvider } from "./groqVisionMedia.js";
import { MockMediaProvider } from "./mockMedia.js";
import { GeminiReasoner } from "./geminiReasoner.js";
import { GroqReasoner } from "./groqReasoner.js";
import { MockPlacesProvider } from "./mockPlaces.js";
import { MockRouteProvider } from "./mockRoutes.js";
import { MockReasoner } from "./mockReasoner.js";
import { PeliasPlacesProvider } from "./peliasPlaces.js";
import { OrsRouteProvider } from "./orsRoutes.js";

export function selectProviders(config) {
  const media =
    config.mediaProvider === "cloudinary"
      ? new CloudinaryMediaProvider(config.cloudinary)
      : config.mediaProvider === "groq-vision"
        ? new GroqVisionMediaProvider(config.groq.apiKey, config.groq.visionModel)
        : new MockMediaProvider();

  const reasoner =
    config.reasonerProvider === "gemini"
      ? new GeminiReasoner(config.gemini.apiKey, config.gemini.model)
      : config.reasonerProvider === "groq"
        ? new GroqReasoner(
            config.groq.apiKey,
            config.groq.textModel,
            config.groq.visionModel,
          )
        : new MockReasoner();

  /*
   * Navigation providers (places + walking routes), selected independently
   * of the perception stack. "ors" requires config.ors.apiKey (validated in
   * config.js — the resolver only reports "ors" when a key is present).
   * Places searches venues via HeiGIT Pelias (the ORS PoIs endpoint on the
   * deprecated api.openrouteservice.org host returns no usable results
   * since the 2026-04 deprecation); routes use ORS Directions on the same
   * unified HeiGIT host.
   */
  /* Optional base-URL overrides (ORS_PELIAS_BASE_URL /
   * ORS_DIRECTIONS_BASE_URL) exist ONLY for local demo/testing against a
   * fixture server. They default to the real HeiGIT endpoints and are never
   * set in production.
   */
  const places =
    config.navPlacesProvider === "ors" && config.ors && config.ors.apiKey
      ? new PeliasPlacesProvider(
          config.ors.apiKey,
          undefined,
          undefined,
          config.ors.poiBaseUrl,
        )
      : new MockPlacesProvider();

  const routes =
    config.navRoutesProvider === "ors" && config.ors && config.ors.apiKey
      ? new OrsRouteProvider(
          config.ors.apiKey,
          undefined,
          undefined,
          config.ors.directionsBaseUrl,
        )
      : new MockRouteProvider();

  return { media, reasoner, places, routes };
}
