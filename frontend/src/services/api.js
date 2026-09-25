/**
 * API client.
 *
 * Development (unchanged behavior): VITE_API_BASE_URL is unset, so every path
 * stays relative ("/api/...") and rides the Vite dev proxy to localhost:8787.
 *
 * Production: the deployer sets VITE_API_BASE_URL at build time (e.g.
 * "https://sarthi-api.onrender.com") and every request becomes
 * "${API_BASE}/api/...". The base is normalized so a trailing slash or a
 * mistaken "/api" suffix can never produce a duplicated /api/api path.
 *
 * Every request is bounded by a timeout so a hung server call surfaces as a
 * normal error instead of stalling the frame loop forever.
 */
const DEFAULT_TIMEOUT_MS = 15000;

const API_BASE = String(import.meta.env.VITE_API_BASE_URL ?? "")
  .trim()
  .replace(/\/+$/, "") // trailing slashes
  .replace(/\/api$/i, ""); // base that already ends in /api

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
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`${path} timed out after ${limit} ms`);
    }
    throw new Error(
      `${path} network error: ${err && err.message ? err.message : err}`,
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
    return fetch(url("/api/health")).then((r) => r.json());
  },

  startSession(language) {
    return postJson("/api/session", { language });
  },

  sendFrame(sessionId, imageBase64, withOcr) {
    return postJson(
      "/api/frame",
      { sessionId, imageBase64, withOcr: withOcr || false },
      20000,
    );
  },

  sendIntent(sessionId, utterance) {
    return postJson("/api/intent", { sessionId, utterance });
  },

  ask(sessionId, question) {
    return postJson("/api/ask", { sessionId, question });
  },

  endSession(sessionId) {
    return fetch(url(`/api/session/${sessionId}`), {
      method: "DELETE",
    }).then((r) => {
      if (!r.ok) return r.text().then((t) => {
        throw new Error(`/api/session/${sessionId} -> ${r.status} ${t}`);
      });
    });
  },
};
