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
import { MockReasoner } from "./mockReasoner.js";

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

  return { media, reasoner };
}
