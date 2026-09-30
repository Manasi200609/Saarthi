/**
 * Phase 23 — TRANSIENT PERCEPTION OUTAGE (e.g. Groq 429/ITPM) regression.
 *
 * Live-device finding: a temporary Groq rate limit surfaced in the UI as
 *   /api/frame -> 502 {"error":"perception provider failed","detail":"groq-vision
 *   rate limited (HTTP 429): Rate limit reached ... (ITPM)"}
 * turning a transient perception outage into a fatal frame error.
 *
 * Contract locked here:
 *   1. The provider adapter still THROWS on 429 (typed, detail preserved)
 *      — a failure is never converted into detections or "no hazard".
 *   2. The server classifies rate-limit/timeout/5xx/network as TRANSIENT and
 *      answers /api/frame with HTTP 200 + the honest degraded representation:
 *      detectionUnavailable + perceptionDegraded + CAUTION decision + the
 *      CURRENT navigation snapshot — so the frontend's existing single-flight
 *      loop keeps ticking and an active journey is never interrupted.
 *   3. Permanent misconfiguration (auth 401/403) still fails fast as 502.
 *   4. The outage is spoken at most once per cooldown (no nagging), while
 *      remaining fully visible in world state (unknown) and server logs.
 *   5. The frontend keeps its loop alive on the degraded frame (finally ->
 *      scheduleTick) and never renders raw provider payloads as user text.
 *
 * Hermetic: injected fetch seams + source assertions; no network, no LLM.
 *
 * Usage: node backend/tests/phase23-perception-outage.mjs
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { GroqVisionMediaProvider } from "../providers/groqVisionMedia.js";
import { WorldStateStore } from "../services/worldState.js";
import { makeObservation } from "../domain.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

const here = dirname(fileURLToPath(import.meta.url));

/* --------------------------------------------------------------------- */
/* 1. Provider seam: a real Groq-shaped 429 throws a typed rate-limit err */
/* --------------------------------------------------------------------- */

{
  const groq429Body = JSON.stringify({
    error: {
      message:
        "Rate limit reached for model qwen/qwen3.8-27b on tokens per min (TPM): Limit 6000, Used 5912, Requested 1344.",
    },
  });

  const provider = new GroqVisionMediaProvider(
    "test-key",
    undefined,
    async () => ({
      ok: false,
      status: 429,
      json: async () => JSON.parse(groq429Body),
    }),
  );

  try {
    await provider.analyseFrame({ dataBase64: "a".repeat(200) });
    report("provider: Groq 429 throws (never becomes data)", false, "did not throw");
  } catch (error) {
    report(
      "provider: Groq 429 throws a typed rate-limit error with the ITPM detail",
      error instanceof Error &&
        /rate limited \(HTTP 429\)/i.test(error.message) &&
        /tokens per min/i.test(error.message),
      String(error.message).slice(0, 100),
    );
  }
}

/* --------------------------------------------------------------------- */
/* 2. Server routing of the failure: transient -> degraded 200, auth -> 502 */
/* --------------------------------------------------------------------- */

{
  const server = readFileSync(join(here, "..", "index.js"), "utf8");

  const transientBranch =
    /const\s+transientFailure\s*=\s*\n?\s*\/rate limit\|HTTP 429\|timed out\|HTTP 5\[0-9\]\[0-9\]\|fetch failed\|network\/i\.test\(/.test(
      server,
    );
  report(
    "server: transient classifier covers 429 / rate limit / timeout / 5xx / network",
    transientBranch,
  );

  const degradedBefore502 =
    server.indexOf("if (!transientFailure)") > -1 &&
    server.indexOf("if (!transientFailure)") < server.indexOf('"perception provider failed"');
  report(
    "server: 502 is reserved for NON-transient failures (auth/config), degraded path first",
    degradedBefore502,
  );

  const degradedPayload =
    /perceptionDegraded:\s*true/.test(server) &&
    /speak:\s*shouldAnnounce/.test(server) &&
    /PERCEPTION_OUTAGE_SPEAK_COOLDOWN_MS\s*=\s*20000/.test(server) &&
    /Please pause while I try again/.test(server) &&
    /कृपया रुकें, मैं दोबारा कोशिश करता हूँ/.test(server);
  report(
    "server: degraded frame carries perceptionDegraded + once-per-cooldown speech (trilingual)",
    degradedPayload,
  );

  const navSnapshotInDegraded =
    server.indexOf("speak: shouldAnnounce") > -1 &&
    server.indexOf("navigation:\n            navigationStore.get(") >
      server.indexOf("speak: shouldAnnounce");
  report(
    "server: degraded frame includes the CURRENT navigation snapshot (journey continues)",
    navSnapshotInDegraded,
  );

  const noFabrication =
    /detections:\s*\[\],\s*\n\s*detectionUnavailable:\s*true,/.test(server) ||
    (/detections:\s*\[\]/.test(server) && /detectionUnavailable:\s*true/.test(server));
  report(
    "server: degraded observation is empty + unavailable — no fabricated detections",
    noFabrication,
  );

  report(
    "server: provider detail still logged for diagnostics (failure not hidden)",
    /\[frame\] provider failure:/.test(server),
  );
}

/* --------------------------------------------------------------------- */
/* 3. Real modules: the degraded observation reads as UNKNOWN, never clear */
/* --------------------------------------------------------------------- */

{
  const store = new WorldStateStore();
  const sessionId = store.createSession("en");

  /* Exactly the observation the degraded path synthesizes: zero objects,
   * detectionUnavailable, low confidence. */
  const outageObservation = makeObservation({
    frameId: "frame_outage",
    timestamp: Date.now(),
    objects: [],
    confidence: 0.45,
  });

  store.integrate(sessionId, outageObservation);
  const state = store.get(sessionId);

  report(
    "world state during outage: walkablePath UNKNOWN (never clear, never no-hazard)",
    state.walkablePath.status === "unknown" && state.perceptionDegraded === true,
    `status=${state.walkablePath.status}`,
  );

  /* Freshness: a later recovery frame with real detections replaces the
   * outage state — the outage never sticks as stale-forever. */
  const recovery = makeObservation({
    frameId: "frame_recovered",
    timestamp: Date.now(),
    objects: [
      {
        id: "c",
        class: "person",
        confidence: 0.9,
        side: "left",
        distanceMeters: 4,
        bbox: { x: 0.1, y: 0.45, w: 0.15, h: 0.35 },
      },
    ],
    confidence: 0.8,
  });
  store.integrate(sessionId, recovery);
  report(
    "recovery frame restores real perception after the outage",
    store.get(sessionId).walkablePath.status === "obstructed" &&
      store.get(sessionId).perceptionDegraded === false,
    `status=${store.get(sessionId).walkablePath.status}`,
  );
}

/* --------------------------------------------------------------------- */
/* 4. Frontend: the loop survives the degraded frame and keeps navigating  */
/* --------------------------------------------------------------------- */

{
  const app = readFileSync(join(here, "..", "..", "frontend", "src", "App.jsx"), "utf8");

  /* tick(): scheduleTick() lives in finally — a degraded (200) frame or a
   * caught error both lead to the next tick; one-flight guard preserved. */
  const finallySchedules =
    app.indexOf("busyRef.current = false;") > -1 &&
    app.indexOf("if (liveRef.current) {") > app.indexOf("busyRef.current = false;") &&
    /if \(busyRef\.current\) \{\s*\n\s*scheduleTick\(\);/.test(app);
  report(
    "frontend: frame loop keeps ticking after degraded frames (finally -> scheduleTick, single-flight kept)",
    finallySchedules,
  );

  const noRawProviderText =
    /* The calm replacement exists... */
    /Perception is temporarily unavailable/.test(app) &&
    /* ...and provider-payload signatures are explicitly filtered. */
    /perception provider failed\|rate limited\|timed out\/i/.test(app);
  report(
    "frontend: raw provider payload is classified away, calm message shown",
    noRawProviderText,
  );

  report(
    "frontend: navigation updates are independent of perception frames (separate single-flight)",
    /navigationUpdateRef/.test(app) && /api\.updateNavigation/.test(app),
  );
}

console.log(
  `\nphase23-perception-outage: ${pass} passed, ${fail} failed  (hermetic)`,
);
process.exit(fail === 0 ? 0 : 1);
