/**
 * Phase 22 — voice intent ROUTING over the REAL HTTP API (hermetic).
 *
 * Boots the actual Express server (backend/index.js) in deterministic mock
 * mode and asserts WHICH handler each spoken utterance reaches. This locks
 * in the live-device regression where destination questions
 * ("which is the nearest pharmacy to me", "can you find me a hotel") fell
 * through the deterministic parser into the LLM FIND_OBJECT/current-view
 * path and were answered with "I can't find that (...) in the current view."
 *
 * Contract locked here:
 *   - destination questions/phrases reach the DESTINATION flow: the response
 *     carries navigationResult.ok === true and the navigation snapshot is
 *     NAVIGATING with the spoken category as the destination query.
 *   - current-view questions ("what's ahead?") keep reaching the
 *     perception/ask path: no navigationResult, navigation stays IDLE.
 *   - the deterministic parser classifies — no LLM decides destinationhood.
 *
 * Hermetic: mock providers forced via env (mock places emit deterministic
 * synthetic candidates), no real network, no LLM. The server runs on an
 * ephemeral port.
 *
 * Usage: node backend/tests/phase22-intent-routing.mjs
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

/* --------------------------------------------------------------------- */
/* 0. SAFETY REGRESSION: unavailable detection must never read as clear   */
/* A provider failure (quota/parse/low-confidence) produces an observation
   with zero objects. The world state may only call a scene "clear" when
   the frame was USABLE — so the server must map detectionUnavailable into
   the degraded/low-confidence path, and the store must answer "unknown".  */
/* --------------------------------------------------------------------- */

{
  const serverSource = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "index.js"),
    "utf8",
  );

  report(
    "toObservation maps detectionUnavailable into the degraded (low-confidence) path",
    /detectionUnavailable[\s\S]{0,400}?const degraded\s*=[\s\S]{0,80}detectionUnavailable/s.test(
      serverSource,
    ),
    "source assertion (index.js)",
  );

  const { WorldStateStore } = await import("../services/worldState.js");
  const { makeObservation } = await import("../domain.js");

  const store = new WorldStateStore();

  /* The exact shape a failed provider yields after the fix: empty objects,
   * sub-threshold confidence. */
  const unavailable = makeObservation({
    frameId: "f_unavail",
    timestamp: Date.now(),
    objects: [],
    confidence: 0.45,
  });
  const s1 = store.createSession("en");
  store.integrate(s1, unavailable);
  report(
    "unavailable detection + empty scene -> world state UNKNOWN (never clear)",
    store.get(s1).walkablePath.status === "unknown" &&
      store.get(s1).perceptionDegraded === true,
    store.get(s1).walkablePath.status,
  );

  /* A genuinely confident empty scene (fresh base64, no detections) stays
   * clear — documented FOV behavior, unchanged. */
  const confidentEmpty = makeObservation({
    frameId: "f_confident",
    timestamp: Date.now(),
    objects: [],
    confidence: 0.85,
  });
  const s2 = store.createSession("en");
  store.integrate(s2, confidentEmpty);
  report(
    "confident empty scene (0.85) remains CLEAR (no behavior change)",
    store.get(s2).walkablePath.status === "clear",
    store.get(s2).walkablePath.status,
  );
}

/* Ephemeral port + EXPLICIT mock providers BEFORE importing
 * backend/index.js (config.js reads env at module load, and its dotenv pass
 * never overwrites already-set variables — so setting the values here (not
 * deleting them) guarantees the suite is hermetic even when backend/.env
 * configures real providers). */
process.env.PORT = String(34000 + Math.floor(Math.random() * 20000));
process.env.MEDIA_PROVIDER = "mock";
process.env.REASONER_PROVIDER = "mock";
process.env.NAV_PLACES_PROVIDER = "mock";
process.env.NAV_ROUTES_PROVIDER = "mock";
process.env.CLOUDINARY_AI_VISION = "off";

await import("../index.js");

const BASE = `http://127.0.0.1:${process.env.PORT}`;

/* Wait for the server to accept connections. */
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

async function postIntent(sessionId, utterance, location) {
  return fetch(`${BASE}/api/intent`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, utterance, location }),
  }).then((r) => r.json());
}

const ORIGIN = { lat: 52.5188, lng: 13.4058, accuracyM: 8, timestamp: Date.now() };

async function newSession() {
  return fetch(`${BASE}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ language: "en" }),
  }).then((r) => r.json());
}

/* --------------------------------------------------------------------- */
/* 1. The two live-device failures must reach the DESTINATION flow        */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();

  const r1 = await postIntent(
    sessionId,
    "which is the nearest pharmacy to me",
    ORIGIN,
  );

  report(
    '"which is the nearest pharmacy to me" reaches the destination flow',
    r1.navigationResult?.ok === true &&
      r1.intent?.id === "DESTINATION_REQUEST" &&
      r1.intent?.target === "pharmacy",
    JSON.stringify({
      intentId: r1.intent?.id,
      navOk: r1.navigationResult?.ok,
      response: r1.response,
    }),
  );

  report(
    "pharmacy question starts a real (mock) navigation journey",
    r1.navigation?.status === "NAVIGATING" &&
      r1.navigation?.destination?.query === "pharmacy" &&
      Number.isFinite(r1.navigation?.destination?.lat),
    `status=${r1.navigation?.status} dest=${JSON.stringify(r1.navigation?.destination)}`,
  );

  report(
    "the response is the route confirmation, not a current-view answer",
    typeof r1.response === "string" &&
      !/current view/i.test(r1.response),
    r1.response,
  );
}

{
  const { sessionId } = await newSession();

  const r2 = await postIntent(sessionId, "can you find me a hotel", ORIGIN);

  report(
    '"can you find me a hotel" reaches the destination flow (politeness stripped)',
    r2.navigationResult?.ok === true &&
      r2.intent?.id === "DESTINATION_REQUEST" &&
      r2.intent?.target === "hotel",
    JSON.stringify({
      intentId: r2.intent?.id,
      navOk: r2.navigationResult?.ok,
      response: r2.response,
    }),
  );

  report(
    "hotel question starts navigation to a hotel destination",
    r2.navigation?.status === "NAVIGATING" &&
      r2.navigation?.destination?.query === "hotel",
    `status=${r2.navigation?.status}`,
  );
}

/* --------------------------------------------------------------------- */
/* 2. Same families: other question forms / categories / politeness       */
/* --------------------------------------------------------------------- */

for (const [utterance, expectedTarget] of [
  ["where is the nearest hospital", "hospital"],
  ["which is the nearest supermarket", "supermarket"],
  ["can you take me to the nearest cafe", "cafe"],
  ["nearest restaurant", "restaurant"],
  /* General natural-language destinations (no category table): the
   * extracted words become the navigation destination query. */
  ["where can I buy flowers", "flowers"],
  ["where can I get coffee", "coffee"],
  ["I need a petrol pump", "petrol pump"],
  ["take me to Pune railway station", "Pune railway station"],
  ["find a place to eat", "place to eat"],
  ["take me to Starbucks", "Starbucks"],
  ["find the nearest bookstore", "bookstore"],
  ["is there a bus stop near me", "bus stop"],
]) {
  const { sessionId } = await newSession();
  const r = await postIntent(sessionId, utterance, ORIGIN);

  report(
    `"${utterance}" -> destination flow (${expectedTarget})`,
    r.navigationResult?.ok === true &&
      r.intent?.target === expectedTarget &&
      r.navigation?.status === "NAVIGATING",
    `intent=${r.intent?.id} target=${r.intent?.target} nav=${r.navigation?.status}`,
  );
}

/* --------------------------------------------------------------------- */
/* 3. Current-view questions STILL reach the perception path (regression) */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();

  const q1 = await postIntent(sessionId, "what's ahead?", null);
  report(
    '"what\'s ahead?" does NOT enter the destination flow',
    q1.navigationResult === undefined &&
      q1.intent?.id === "WHAT_AHEAD" &&
      q1.navigation?.status !== "NAVIGATING",
    `intent=${q1.intent?.id} navResult=${JSON.stringify(q1.navigationResult)}`,
  );

  const q2 = await postIntent(sessionId, "where am I?", null);
  report(
    '"where am I?" is not a destination request',
    q2.navigationResult === undefined &&
      q2.navigation?.status !== "NAVIGATING",
    `intent=${q2.intent?.id}`,
  );

  const q3 = await postIntent(sessionId, "is the path clear?", null);
  report(
    '"is the path clear?" does NOT enter the destination flow',
    q3.navigationResult === undefined &&
      q3.navigation?.status !== "NAVIGATING",
    `intent=${q3.intent?.id}`,
  );
}

/* --------------------------------------------------------------------- */
/* 4. STALE GPS is rejected by the destination flow, not misrouted        */
/*    (proves the request truly reached the destination handler and was   */
/*    evaluated by ITS guards, rather than the perception path)           */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();
  const stale = { ...ORIGIN, timestamp: Date.now() - 60000 };
  const r = await postIntent(
    sessionId,
    "which is the nearest pharmacy to me",
    stale,
  );

  report(
    "stale GPS reaches the destination handler and is rejected there",
    r.navigationResult?.ok === false &&
      r.navigationResult?.code === "STALE_LOCATION" &&
      /fresh location/i.test(r.response || ""),
    `code=${r.navigationResult?.code} response=${r.response}`,
  );
}

/* --------------------------------------------------------------------- */
/* 5. Missing location likewise hits the destination handler's guard      */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();
  const r = await postIntent(sessionId, "can you find me a hotel", null);

  report(
    "no GPS reaches the destination handler and asks for location",
    r.navigationResult?.ok === false &&
      r.navigationResult?.code === "LOCATION_REQUIRED",
    `code=${r.navigationResult?.code} response=${r.response}`,
  );
}

/* --------------------------------------------------------------------- */
/* 6. Mock-places honesty ("Synthetic medical" device regression lock):   */
/*    the spoken destination is ALWAYS the selected provider's own name   */
/*    — verbatim, no category rewrite — and a deployment that silently    */
/*    falls back to mock places while configuring a real stack elsewhere  */
/*    must announce it (boot notice + /api/health.notices[]).             */
/* --------------------------------------------------------------------- */

{
  const { sessionId } = await newSession();
  const r = await postIntent(
    sessionId,
    "take me to the nearest medical store",
    ORIGIN,
  );

  const spoken = String(r.response || "");
  const dest = r.navigation?.destination || {};

  report(
    '"medical store" speaks the SELECTED PROVIDER name verbatim (mock: "Synthetic medical #1")',
    r.navigationResult?.ok === true && spoken.includes("Synthetic medical #1"),
    `response=${JSON.stringify(spoken)}`,
  );

  report(
    "selected destination keeps the user's query verbatim (no category rewrite)",
    dest.query === "medical store",
    `query=${JSON.stringify(dest.query)}`,
  );
}

{
  /* Config-level regression lock, hermetic via the same spawnSync probe
   * pattern phase6 uses (dotenv never overwrites pre-set vars). */
  const { spawnSync } = await import("node:child_process");
  const configUrl = new URL("../config.js", import.meta.url).href;
  const probe = `
    import { loadConfig } from ${JSON.stringify(configUrl)};
    const c = loadConfig();
    console.log(JSON.stringify({
      places: c.navPlacesProvider,
      notices: c.notices.length,
      synthetic: c.notices.some((n) => n.includes("Synthetic")),
    }));
  `;

  /* (a) Deployed-device shape: real vision + real reasoner configured,
   * NAV_PLACES_PROVIDER unset, no ORS key -> mock places must be LOUD. */
  const out = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", probe],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        MEDIA_PROVIDER: "groq-vision",
        REASONER_PROVIDER: "groq",
        GROQ_API_KEY: "test-key",
        NAV_PLACES_PROVIDER: "",
        NAV_ROUTES_PROVIDER: "",
        ORS_API_KEY: "",
      },
      cwd: process.cwd(),
    },
  );
  const parsed = JSON.parse(
    out.stdout.trim().split("\n").pop() || "{}",
  );
  report(
    "config: real stack configured + NAV_PLACES_PROVIDER unset -> loud synthetic-places notice",
    parsed.places === "mock" &&
      parsed.notices > 0 &&
      parsed.synthetic === true,
    JSON.stringify(parsed),
  );

  /* (b) Bare demo boot (nothing configured anywhere) keeps the quiet
   * mock default — tests and demos stay hermetic and unnoisy. */
  const out2 = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", probe],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        MEDIA_PROVIDER: "",
        REASONER_PROVIDER: "",
        GROQ_API_KEY: "",
        NAV_PLACES_PROVIDER: "",
        NAV_ROUTES_PROVIDER: "",
        ORS_API_KEY: "",
      },
      cwd: process.cwd(),
    },
  );
  const parsed2 = JSON.parse(
    out2.stdout.trim().split("\n").pop() || "{}",
  );
  report(
    "config: bare demo boot (nothing configured) stays a quiet mock default",
    parsed2.places === "mock" && parsed2.notices === 0,
    JSON.stringify(parsed2),
  );
}

console.log(
  `\nphase22-intent-routing: ${pass} passed, ${fail} failed  (hermetic, real HTTP server in mock mode)`,
);
process.exit(fail === 0 ? 0 : 1);
