/**
 * Phase 24 — PERCEPTION RESILIENCE over the REAL HTTP API (hermetic).
 *
 * Real-device finding (task B): on a phone, Groq Vision transient failures
 * (HTTP 429 / timeout / 5xx / network) made Sarthi repeat
 *   "I can't look around, pause till I..."
 * every ~20 s for the whole outage, because the frontend kept posting frames
 * every 4.5 s, the backend only throttled speech (20 s cooldown) with wording
 * that invited the user to pause, and outage frames kept refreshing world
 * freshness so degraded facts never went stale.
 *
 * Contract locked here (15 requirements):
 *   1.  A single transient 429 -> HTTP 200 honest degraded frame:
 *       perceptionUnavailable + retryAfterMs (~2000) + detectionUnavailable,
 *       announced ONCE (speak true).
 *   2.  Repeated 429s -> bounded exponential backoff 2s -> 4s -> 8s -> 15s cap.
 *   3.  Timeout -> classified transient (HTTP 200 degraded, never fatal).
 *   4.  Transient 5xx -> classified transient.
 *   5.  Network failure -> classified transient.
 *   6.  Recovery after failure: a successful frame ends the outage and RESETS
 *       the consecutive-failure counter (next failure backs off from 2s again).
 *   7.  Repeated failures do not repeatedly speak: speak true only on the
 *       cooldown-eligible frame; immediate repeats are silent.
 *   8.  Perception failure does not stop navigation: EVERY degraded frame
 *       carries the live navigation snapshot; sustained outage upgrades the
 *       wording exactly once (>= 3 consecutive failures) without nagging.
 *   9.  Perception failure does not stop GPS: a location update DURING an
 *       outage is accepted and tracking continues.
 *   10. Cloudinary hazard checks remain independent: the degraded path
 *       completes and returns BEFORE any hazard-trigger logic runs.
 *   11. A failed frame NEVER becomes "no obstacle": world state is unknown +
 *       degraded, observation has empty detections + unavailable flag.
 *   12. Stale perception eventually becomes STALE: outage frames refresh
 *       lastUpdate but NOT lastSuccessfulAt, so the world goes stale when the
 *       last SUCCESS grows old — both in publicWorld over HTTP and in the
 *       guidance engine (which voices the uncertainty) — while hand-built
 *       worlds without the field keep working via the lastUpdate fallback.
 *   13. Only one perception request at a time: frontend single-flight +
 *       backoff gate (source), and backend per-session counting stays
 *       consistent under concurrent frames.
 *   14. Successful recovery restores NORMAL perception (detections, non-
 *       degraded world state, no outage fields).
 *   15. Permanent 401/403 stays a hard 502 ("perception provider failed"),
 *       distinguishable from the transient HTTP 200, and does not pollute the
 *       transient outage counter.
 *
 * Hermetic: the mock media provider reproduces the EXACT Groq adapter error
 * signatures via base64 sentinel prefixes (padded past the 100-char frame
 * floor), so every transient class and the recovery path are exercised over
 * real HTTP end-to-end. No network, no LLM, no Cloudinary.
 *
 * Usage: node backend/tests/phase24-perception-resilience.mjs
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

const here = dirname(fileURLToPath(import.meta.url));

/* Sentinel base64 prefixes understood by the mock media provider. */
const SENTINEL = {
  RATELIMIT: "UkFURUxJTUlU", // groq-vision rate limited (HTTP 429): ... TPM
  TIMEOUT: "VElNRU9VVA==", // groq-vision analyseFrame timed out after 20000ms
  SERVER5: "U0VSVkVSNQ==", // groq-vision server error (HTTP 503): ...
  FETCH: "RkVUQ0g=", // fetch failed: network unreachable
  AUTH: "QVVUSA==", // groq-vision auth error (HTTP 401): API key rejected
  RECOVER: "UkVDT1ZF", // base64("RECOVER..."): falls through to normal scenes
};

/* Pad sentinels past the server's 100-char base64 validation floor. */
function payload(sentinel) {
  return sentinel + "A".repeat(120);
}

/* Ephemeral port + EXPLICIT mock providers BEFORE importing
 * backend/index.js (config.js reads env at module load, and its dotenv pass
 * never overwrites already-set variables — so the suite is hermetic even
 * when backend/.env configures real providers; note the real device runs
 * CLOUDINARY_AI_VISION=on, which is exactly why it is pinned off here). */
process.env.PORT = String(34000 + Math.floor(Math.random() * 20000));
process.env.MEDIA_PROVIDER = "mock";
process.env.REASONER_PROVIDER = "mock";
process.env.NAV_PLACES_PROVIDER = "mock";
process.env.NAV_ROUTES_PROVIDER = "mock";
process.env.CLOUDINARY_AI_VISION = "off";

await import("../index.js");

const BASE = `http://127.0.0.1:${process.env.PORT}`;

let healthy = false;
for (let i = 0; i < 50 && !healthy; i++) {
  try {
    const h = await fetch(`${BASE}/api/health`).then((r) => r.json());
    healthy = h.ok === true;
  } catch {
    await new Promise((r) => setTimeout(r, 100));
  }
}
if (!healthy) {
  console.error("server did not become healthy — aborting");
  process.exit(1);
}

async function newSession() {
  return fetch(`${BASE}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ language: "en" }),
  }).then((r) => r.json());
}

async function postFrame(sessionId, imagePayload) {
  const res = await fetch(`${BASE}/api/frame`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, imageBase64: imagePayload }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const ORIGIN = { lat: 52.5188, lng: 13.4058, accuracyM: 8, timestamp: Date.now() };

async function postIntent(sessionId, utterance, location) {
  return fetch(`${BASE}/api/intent`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, utterance, location }),
  }).then((r) => r.json());
}

async function postNavigation(sessionId, location) {
  const res = await fetch(`${BASE}/api/navigation`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, location }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* --------------------------------------------------------------------- */
/* 1. Single transient 429 -> honest degraded frame, announced once       */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();
  const r = await postFrame(sessionId, payload(SENTINEL.RATELIMIT));

  const body = r.body;
  report(
    "1. single 429 -> HTTP 200 degraded frame with perceptionUnavailable + retryAfterMs=2000 + speak:true",
    r.status === 200 &&
      body.perceptionUnavailable === true &&
      body.retryAfterMs === 2000 &&
      body.detectionUnavailable === true &&
      body.speak === true &&
      body.shouldAnnounce === true,
    `status=${r.status} retryAfterMs=${body.retryAfterMs} speak=${body.speak}`,
  );
}

/* --------------------------------------------------------------------- */
/* 2. Repeated 429s -> bounded exponential backoff (2s,4s,8s,15s cap)     */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();
  const delays = [];
  for (let i = 0; i < 4; i++) {
    const r = await postFrame(sessionId, payload(SENTINEL.RATELIMIT));
    delays.push(r.body.retryAfterMs);
  }
  report(
    "2. repeated 429s -> retryAfterMs escalates 2000,4000,8000 then caps at 15000",
    delays[0] === 2000 &&
      delays[1] === 4000 &&
      delays[2] === 8000 &&
      delays[3] === 15000,
    delays.join(","),
  );
}

/* --------------------------------------------------------------------- */
/* 3-5. Timeout / 5xx / network are all transient (HTTP 200, never fatal) */
/* --------------------------------------------------------------------- */

for (const [name, sentinel, label] of [
  ["timeout", SENTINEL.TIMEOUT, "timed out"],
  ["5xx", SENTINEL.SERVER5, "server error"],
  ["network", SENTINEL.FETCH, "fetch failed"],
]) {
  const { sessionId } = await newSession();
  const r = await postFrame(sessionId, payload(sentinel));
  const n = { timeout: 3, "5xx": 4, network: 5 }[name];
  report(
    `${n}. ${label} -> transient: HTTP 200 degraded frame (perceptionUnavailable, CAUTION, retryAfterMs=2000)`,
    r.status === 200 &&
      r.body.perceptionUnavailable === true &&
      r.body.retryAfterMs === 2000 &&
      r.body.decision?.priority === "CAUTION" &&
      r.body.detectionUnavailable === true,
    `status=${r.status} retryAfterMs=${r.body.retryAfterMs}`,
  );
}

/* --------------------------------------------------------------------- */
/* 6. Recovery: success ends the outage AND resets the backoff counter    */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();
  await postFrame(sessionId, payload(SENTINEL.RATELIMIT));
  await postFrame(sessionId, payload(SENTINEL.RATELIMIT));

  const rec = await postFrame(sessionId, payload(SENTINEL.RECOVER));

  /* After recovery, a NEW failure must back off from the base again. */
  const after = await postFrame(sessionId, payload(SENTINEL.RATELIMIT));

  report(
    "6. recovery after failure: success frame ends outage, next failure backs off from 2000 again (counter reset)",
    rec.status === 200 &&
      rec.body.perceptionUnavailable === undefined &&
      after.status === 200 &&
      after.body.retryAfterMs === 2000,
    `recovered=${rec.body.perceptionUnavailable === undefined} retryAfterMs=${after.body.retryAfterMs}`,
  );
}

/* --------------------------------------------------------------------- */
/* 7. Repeated failures do not repeatedly speak (cooldown discipline)     */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();
  const speaks = [];
  for (let i = 0; i < 3; i++) {
    const r = await postFrame(sessionId, payload(SENTINEL.RATELIMIT));
    speaks.push(r.body.speak);
  }
  report(
    "7. repeated failures speak ONCE (true, false, false) — no frame-by-frame nagging",
    speaks[0] === true && speaks[1] === false && speaks[2] === false,
    speaks.join(","),
  );
}

/* --------------------------------------------------------------------- */
/* 8. Navigation survives the outage + sustained wording upgrades once    */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();
  const r1 = await postFrame(sessionId, payload(SENTINEL.RATELIMIT));
  const r2 = await postFrame(sessionId, payload(SENTINEL.RATELIMIT));
  const r3 = await postFrame(sessionId, payload(SENTINEL.RATELIMIT));

  const navOk =
    r1.body.navigation &&
    r2.body.navigation &&
    r3.body.navigation &&
    typeof r1.body.navigation === "object";

  const standard = /Please pause while I try again/.test(r1.body.decision?.message || "");
  const sustained = /I still can't look around/.test(r3.body.decision?.message || "");

  report(
    "8. every degraded frame carries the navigation snapshot; sustained outage upgrades wording once at >=3 failures",
    navOk && standard && sustained,
    `nav=${Boolean(navOk)} standard=${standard} sustained=${sustained}`,
  );
}

/* --------------------------------------------------------------------- */
/* 9. GPS keeps working DURING an outage                                  */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();

  const nav = await postIntent(sessionId, "which is the nearest pharmacy to me", ORIGIN);
  const navigating = nav?.navigationResult?.ok === true;

  /* Outage frame: perception dies, GPS must not. */
  await postFrame(sessionId, payload(SENTINEL.RATELIMIT));

  const gps = await postNavigation(sessionId, {
    lat: 52.519,
    lng: 13.406,
    accuracyM: 8,
    timestamp: Date.now(),
  });

  report(
    "9. perception failure does not stop GPS: location update during outage accepted, tracking continues",
    navigating &&
      gps.status === 200 &&
      gps.body.error === undefined &&
      gps.body.navigation?.status === "NAVIGATING",
    `intent=${navigating} gps=${gps.status} status=${gps.body.navigation?.status}`,
  );
}

/* --------------------------------------------------------------------- */
/* 10. Cloudinary hazard checks are independent of the degraded path      */
/* --------------------------------------------------------------------- */

{
  const serverSource = readFileSync(join(here, "..", "index.js"), "utf8");

  const degradedAt = serverSource.indexOf("perceptionUnavailable: true");
  const hazardAt = serverSource.indexOf("Cloudinary AI Vision trigger policy");

  /* The whole transient branch (classification -> counting -> response)
   * must not touch the hazard pipeline. */
  const branchStart = serverSource.indexOf("const transientFailure");
  const branch = serverSource.slice(branchStart, degradedAt);
  const branchClean = !/hazardVision|hazardState/i.test(branch);

  report(
    "10. Cloudinary hazard independence: degraded path completes and returns BEFORE any hazard-trigger logic",
    degradedAt > 0 &&
      hazardAt > degradedAt &&
      branchClean,
    `degraded@${degradedAt} hazard@${hazardAt} branchClean=${branchClean}`,
  );
}

/* --------------------------------------------------------------------- */
/* 11. A failed frame NEVER becomes "no obstacle"                         */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();
  const r = await postFrame(sessionId, payload(SENTINEL.RATELIMIT));

  const ws = r.body.worldState || {};
  report(
    "11. failed perception -> world UNKNOWN + degraded, empty detections (never clear, never 'no obstacle')",
    ws.walkablePath?.status === "unknown" &&
      ws.perceptionDegraded === true &&
      r.body.detectionUnavailable === true &&
      (r.body.observation?.objects?.length ?? -1) === 0 &&
      (r.body.observation?.confidence ?? 1) < 0.5,
    `status=${ws.walkablePath?.status} degraded=${ws.perceptionDegraded} objects=${r.body.observation?.objects?.length}`,
  );
}

/* --------------------------------------------------------------------- */
/* 12. Stale perception eventually becomes STALE (lastSuccessfulAt)       */
/* --------------------------------------------------------------------- */

{
  /* (a) Over HTTP: a success at t0, an outage at t0+6.5s — the world must
   * be stale even though outage frames kept lastUpdate fresh. */
  const { sessionId } = await newSession();
  await postFrame(sessionId, payload(SENTINEL.RECOVER));
  await sleep(6500);
  const r = await postFrame(sessionId, payload(SENTINEL.RATELIMIT));
  const ws = r.body.worldState || {};

  report(
    "12a. over HTTP: outage frames cannot keep old visual facts current — world goes stale after last SUCCESS ages past 6s",
    r.status === 200 &&
      ws.stale === true &&
      (ws.perceptionAgeMs ?? 0) >= 6000,
    `stale=${ws.stale} ageMs=${ws.perceptionAgeMs}`,
  );

  /* (b) Unit: the guidance engine voices the uncertainty from
   * lastSuccessfulAt (outage frames refresh lastUpdate only). */
  const { SafetyPriorityEngine } = await import("../services/guidance.js");
  const { makeWorldState, makeObservation } = await import("../domain.js");

  const engine = new SafetyPriorityEngine(null);
  const obs = makeObservation({
    frameId: "f_stale",
    timestamp: Date.now(),
    objects: [],
    confidence: 0.45,
  });

  let b1 = false;
  try {
    const outageWorld = makeWorldState({
      sessionId: "w_outage",
      language: "en",
      lastUpdate: Date.now(), // fresh: outage frames keep flowing
      lastSuccessfulAt: Date.now() - 7000, // old: last real success
    });
    const out = await engine.decideWithLlm(outageWorld, obs);
    b1 =
      out?.decision?.priority === "CAUTION" &&
      /out of date/i.test(out.decision.message);
  } catch {
    b1 = false;
  }

  /* (c) Fallback preserved: hand-built worlds WITHOUT lastSuccessfulAt
   * (phase5/6/14/17 shape) still go stale via lastUpdate. */
  let b2 = false;
  try {
    const legacyWorld = makeWorldState({
      sessionId: "w_legacy",
      language: "en",
      lastUpdate: Date.now() - 7000,
    });
    const out = await engine.decideWithLlm(legacyWorld, obs);
    b2 =
      out?.decision?.priority === "CAUTION" &&
      /out of date/i.test(out.decision.message);
  } catch {
    b2 = false;
  }

  report(
    "12b. guidance engine: stale voicing keyed on lastSuccessfulAt; hand-built worlds without it keep working via lastUpdate",
    b1 && b2,
    `outageKeyed=${b1} legacyFallback=${b2}`,
  );

  /* (d) Proactive attention: a hazard announcement must come from a
   * genuinely recent observation, not from facts kept fresh by a failure
   * stream — and the no-field fallback must stay non-stale. */
  const { evaluateAttention } = await import("../services/guidance.js");

  const staircaseWorld = (atts) =>
    makeWorldState({
      sessionId: "w_att",
      language: "en",
      obstacles: [{ class: "staircase", distanceMeters: 2, confidence: 0.8 }],
      ...atts,
    });

  const d1 =
    evaluateAttention(
      staircaseWorld({ lastSuccessfulAt: Date.now() - 7000, lastUpdate: Date.now() }),
      undefined,
    ) === null;
  const d2 =
    evaluateAttention(
      staircaseWorld({ lastUpdate: Date.now() }), // no lastSuccessfulAt
      undefined,
    ) !== null;

  report(
    "12c. proactive attention: outage-fresh lastUpdate cannot keep a hazard announcement alive; legacy worlds unaffected",
    d1 && d2,
    `outageSilenced=${d1} legacyAlive=${d2}`,
  );
}

/* --------------------------------------------------------------------- */
/* 13. Single-flight: frontend never queues frames; backend stays sane    */
/* --------------------------------------------------------------------- */

{
  /* (a) Frontend source: single-flight guard + backoff gate + finally
   * release + bounded backoff arming. */
  const appSource = readFileSync(join(here, "..", "..", "frontend", "src", "App.jsx"), "utf8");

  const busyGuard = /if \(busyRef\.current\) \{\s*\n\s*scheduleTick\(\);\s*\n\s*return;/.test(appSource);
  const backoffGate =
    /if \(Date\.now\(\) < perceptionRetryUntilRef\.current\) \{\s*\n\s*scheduleTick\(\);\s*\n\s*return;/.test(
      appSource,
    );
  const busySet = /busyRef\.current = true;/.test(appSource);
  const busyRelease = /finally \{\s*\n\s*setStage\("idle"\);\s*\n\s*busyRef\.current = false;/.test(
    appSource,
  );
  const capConstant = /const PERCEPTION_RETRY_MAX_MS = 15000;/.test(appSource);
  const armOnOutage =
    /perceptionRetryUntilRef\.current =\s*\n?\s*Date\.now\(\) \+ clampedMs;/.test(appSource);
  const armOnThrow =
    /perceptionRetryUntilRef\.current =\s*\n?\s*Date\.now\(\) \+ PERCEPTION_RETRY_MAX_MS;/.test(
      appSource,
    );
  const clamp = /Math\.min\(retryAfterMs, PERCEPTION_RETRY_MAX_MS\)/.test(appSource);
  const speakGuard = /!\(result\.perceptionUnavailable === true && !result\.shouldAnnounce\)/.test(
    appSource,
  );

  report(
    "13a. frontend single-flight + backoff gate: busy guard, retry gate, finally release, bounded clamped arming, speak discipline",
    busyGuard &&
      backoffGate &&
      busySet &&
      busyRelease &&
      capConstant &&
      armOnOutage &&
      armOnThrow &&
      clamp &&
      speakGuard,
    `busy=${busyGuard} gate=${backoffGate} release=${busyRelease} arm=${armOnOutage}/${armOnThrow} guard=${speakGuard}`,
  );

  /* (b) Backend: concurrent frames on one session keep per-session
   * counting consistent — 3 concurrent failures + 1 sequential must count
   * as 4 consecutive (2s * 2^3 = 16s -> capped 15s). */
  const { sessionId } = await newSession();
  const results = await Promise.all([
    postFrame(sessionId, payload(SENTINEL.RATELIMIT)),
    postFrame(sessionId, payload(SENTINEL.RATELIMIT)),
    postFrame(sessionId, payload(SENTINEL.RATELIMIT)),
  ]);
  const allDegraded = results.every(
    (r) => r.status === 200 && r.body.perceptionUnavailable === true,
  );
  const fourth = await postFrame(sessionId, payload(SENTINEL.RATELIMIT));

  report(
    "13b. concurrent degraded frames all answer 200 and count consistently (4th consecutive -> capped 15000)",
    allDegraded &&
      fourth.status === 200 &&
      fourth.body.retryAfterMs === 15000,
    `allDegraded=${allDegraded} fourth=${fourth.body.retryAfterMs}`,
  );
}

/* --------------------------------------------------------------------- */
/* 14. Successful recovery restores NORMAL perception                     */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();
  await postFrame(sessionId, payload(SENTINEL.RATELIMIT));

  const rec = await postFrame(sessionId, payload(SENTINEL.RECOVER));
  const ws = rec.body.worldState || {};

  report(
    "14. recovery restores normal perception: detections return, world non-degraded + fresh, no outage fields",
    rec.status === 200 &&
      rec.body.perceptionUnavailable === undefined &&
      rec.body.retryAfterMs === undefined &&
      rec.body.detectionUnavailable === false &&
      (rec.body.observation?.objects?.length ?? 0) > 0 &&
      ws.perceptionDegraded === false &&
      ws.stale === false,
    `objects=${rec.body.observation?.objects?.length} degraded=${ws.perceptionDegraded}`,
  );
}

/* --------------------------------------------------------------------- */
/* 15. Permanent 401/403 stays 502, distinct from transient 200           */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();

  const auth = await postFrame(sessionId, payload(SENTINEL.AUTH));

  /* The 502 must not pollute the outage counter: the NEXT transient
   * failure on the same session backs off from the base again. */
  const next = await postFrame(sessionId, payload(SENTINEL.RATELIMIT));

  report(
    "15. auth 401/403 -> hard 502 'perception provider failed' (no degraded frame), transient path unaffected afterwards",
    auth.status === 502 &&
      auth.body.error === "perception provider failed" &&
      /auth error \(HTTP 401\)/i.test(auth.body.detail || "") &&
      auth.body.perceptionUnavailable === undefined &&
      next.status === 200 &&
      next.body.retryAfterMs === 2000,
    `auth=${auth.status} next=${next.status}/${next.body.retryAfterMs}`,
  );
}

/* --------------------------------------------------------------------- */
/* Summary                                                                */
/* --------------------------------------------------------------------- */

console.log(`\nphase24: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
