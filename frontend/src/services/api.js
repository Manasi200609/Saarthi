/**
 * API client.
 *
 * Development: VITE_API_BASE_URL is unset, so every path stays relative
 * ("/api/...") and uses the Vite dev proxy to localhost:8787.
 *
 * Production: VITE_API_BASE_URL is set at build time and every request
 * becomes "${API_BASE}/api/...".
 *
 * Every request is bounded by a timeout so a hung server call surfaces
 * as a normal error instead of stalling the frame loop forever.
 */

const DEFAULT_TIMEOUT_MS = 15000;

const API_BASE = String(import.meta.env.VITE_API_BASE_URL ?? "")
  .trim()
  .replace(/\/+$/, "")
  .replace(/\/api$/i, "");

function url(path) {
  return `${API_BASE}${path}`;
}

async function postJson(path, body, timeoutMs) {
  const limit = timeoutMs || DEFAULT_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limit);

  let res;

  try {
    res = await fetch(url(path), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`${path} timed out after ${limit} ms`);
    }

    throw new Error(
      `${path} network error: ${
        err && err.message ? err.message : err
      }`,
    );
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${path} -> ${res.status} ${text}`);
  }

  return res.json();
}

export const api = {
  health() {
    return fetch(url("/api/health")).then((res) => res.json());
  },

  startSession(language) {
    return postJson("/api/session", {
      language,
    });
  },

  sendFrame(sessionId, imageBase64, withOcr) {
    return postJson(
      "/api/frame",
      {
        sessionId,
        imageBase64,
        withOcr: withOcr || false,
      },
      20000,
    );
  },

  /**
   * Send a voice/user intent to the backend.
   *
   * location is the actual browser GPS position:
   * {
   *   lat,
   *   lng,
   *   accuracyM,
   *   timestamp
   * }
   *
   * It is optional so existing non-navigation intents continue to work.
   */
  sendIntent(sessionId, utterance, location = null) {
    return postJson("/api/intent", {
      sessionId,
      utterance,
      location,
    });
  },

  /**
   * Update the active navigation session with the user's current GPS
   * position.
   *
   * This will be used by the live navigation loop to keep the route,
   * current step, distance and progress updated.
   */
  updateNavigation(sessionId, location, tracking = true) {
    return postJson("/api/navigation", {
      sessionId,
      location,
      tracking,
    });
  },

  ask(sessionId, question) {
    return postJson("/api/ask", {
      sessionId,
      question,
    });
  },

  endSession(sessionId) {
    return fetch(url(`/api/session/${sessionId}`), {
      method: "DELETE",
    }).then((res) => {
      if (!res.ok) {
        return res.text().then((text) => {
          throw new Error(
            `/api/session/${sessionId} -> ${res.status} ${text}`,
          );
        });
      }
    });
  },
};