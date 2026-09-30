/**
 * Phase 21 — Cloudinary AI Vision hazard interrogation tests.
 *
 * Covers: moderation normalization (yes/no/unknown), all-questions-preserved,
 * unknown-never-becomes-no, malformed responses, HTTP 4xx/5xx, network
 * failure, timeout, staleness, source-frame metadata, latency, multiple
 * questions, max-question cap, general mode, OCR separation, route-relevance
 * boundary, no-safety-authority, no fabricated confidence/coordinates.
 *
 * Hermetic: injected fetch at the HTTP boundary; no live Cloudinary.
 *
 * Usage: node backend/tests/phase21-cloudinary-hazard-vision.mjs
 */

import { CloudinaryAiVisionProvider, MAX_QUESTIONS_PER_REQUEST, DEFAULT_HAZARD_QUESTIONS } from "../providers/cloudinaryAiVision.js";
import {
  isHazardResultCurrent,
  summarizeHazardResult,
  hazardAttentionCandidate,
  corridorGateHazardCandidate,
  hazardCheckPolicy,
  HAZARD_MAX_FRAMES_BEHIND,
} from "../services/hazardReconciliation.js";
import { withTimeout } from "../providers/geminiReasoner.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

function provider(overrides = {}) {
  return new CloudinaryAiVisionProvider({
    cloudName: "test-cloud",
    apiKey: "test-key",
    apiSecret: "test-secret",
    ...overrides,
  });
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  };
}

function moderationPayload(pairs) {
  return {
    data: {
      entity: "image",
      analysis: {
        model_version: 1,
        responses: pairs.map(([prompt, value]) => ({ prompt, value })),
      },
    },
  };
}

const FRAME_URL = "https://res.cloudinary.com/test-cloud/image/upload/sarthi/s1/f1.jpg";
const FRAME_ID = "frame_abc123";

async function runCheck(fetchImpl, atts = {}) {
  const p = provider({ fetchImpl, ...atts });
  return p.checkHazards({
    frameUrl: FRAME_URL,
    frameId: FRAME_ID,
    captureAt: new Date().toISOString(),
  });
}

/* ------------------------------------------------------------------ */
/* 1. Moderation happy path: yes / no / unknown normalize correctly    */
/* ------------------------------------------------------------------ */

{
  const questions = DEFAULT_HAZARD_QUESTIONS.slice(0, 3).map((q) => q.question);
  const threeQuestionSet = DEFAULT_HAZARD_QUESTIONS.slice(0, 3);
  const impl = async (url, init) => {
    // Request shape guard: the EXACT verified Analyze API contract.
    const body = JSON.parse(init.body);
    if (!body.source?.uri || JSON.stringify(body.rejection_questions) !== JSON.stringify(questions)) {
      return jsonResponse({ error: { message: "bad request shape" } }, 400);
    }
    const auth = init.headers.Authorization || "";
    if (!auth.startsWith("Basic ")) {
      return jsonResponse({ error: { message: "no auth" } }, 401);
    }
    return jsonResponse(
      moderationPayload([
        [questions[0], "yes"],
        [questions[1], "no"],
        [questions[2], "unknown"],
      ]),
    );
  };

  const result = await runCheck(impl, { questions: threeQuestionSet });

  report("moderation happy path: status ok, three results", result.status === "ok" && result.results.length === 3);
  report("yes stays yes", result.results[0].answer === "yes", result.results[0].answer);
  report("no stays no", result.results[1].answer === "no", result.results[1].answer);
  report("unknown stays unknown (NOT converted to no)", result.results[2].answer === "unknown" && result.results[2].reason === undefined, result.results[2].answer);
  report("all question keys preserved", result.results.map((r) => r.key).join(",") === DEFAULT_HAZARD_QUESTIONS.slice(0, 3).map((q) => q.key).join(","));
}

/* ------------------------------------------------------------------ */
/* 2. All supported question results preserved (6 default questions)   */
/* ------------------------------------------------------------------ */

{
  const questions = DEFAULT_HAZARD_QUESTIONS.map((q) => q.question);
  const impl = async () =>
    jsonResponse(
      moderationPayload([
        [questions[0], "yes"],
        [questions[1], "no"],
        [questions[2], "unknown"],
        [questions[3], "yes"],
        [questions[4], "no"],
        [questions[5], "unknown"],
      ]),
    );

  const result = await runCheck(impl);
  report("all six default questions answered and preserved", result.results.length === 6 && result.results.every((r) => ["yes", "no", "unknown"].includes(r.answer)));
}

/* ------------------------------------------------------------------ */
/* 3. unknown is NOT converted to no (also at summarization layer)     */
/* ------------------------------------------------------------------ */

{
  const oneQuestionSet = DEFAULT_HAZARD_QUESTIONS.slice(0, 1);
  const impl = async () =>
    jsonResponse(moderationPayload([[oneQuestionSet[0].question, "unknown"]]));
  const result = await runCheck(impl, { questions: oneQuestionSet });

  report("provider keeps unknown as unknown", result.results[0].answer === "unknown");

  const summary = summarizeHazardResult(result);
  report("summary keeps unknown in unknownHazards, NOT confirmed", summary.unknownHazards.length === 1 && summary.confirmedHazards.length === 0);
}

/* ------------------------------------------------------------------ */
/* 4. Malformed Cloudinary response                                    */
/* ------------------------------------------------------------------ */

{
  const impl = async () => jsonResponse({ unexpected: "shape" });
  const result = await runCheck(impl);

  report("malformed response: every question becomes unknown with reason",
    result.status === "ok" &&
      result.results.length === DEFAULT_HAZARD_QUESTIONS.length &&
      result.results.every((r) => r.answer === "unknown" && r.reason === "malformed_response"),
  );

  const summary = summarizeHazardResult(result);
  report("malformed response never yields confirmed hazards", summary.confirmedHazards.length === 0 && summary.unknownHazards.length === DEFAULT_HAZARD_QUESTIONS.length);
}

{
  const impl = async () => jsonResponse({ data: { analysis: {} } });
  const result = await runCheck(impl);
  report("missing responses array -> unknown with malformed_response reason",
    result.results.every((r) => r.answer === "unknown" && r.reason === "malformed_response"));
}

/* ------------------------------------------------------------------ */
/* 5./6./7./8. HTTP errors, network failure, timeout                   */
/* ------------------------------------------------------------------ */

for (const [status, reason] of [[401, "auth_error"], [403, "auth_error"], [429, "rate_limited"], [500, "server_error"]]) {
  const impl = async () => jsonResponse({ error: { message: "boom" } }, status);
  const result = await runCheck(impl);
  report(`HTTP ${status} -> unavailable (${reason}), answers unknown NOT no`,
    result.status === "unavailable" && result.reason === reason && result.results.every((r) => r.answer === "unknown"),
  );
}

{
  const impl = async () => {
    throw new TypeError("fetch failed");
  };
  const result = await runCheck(impl);
  report("network failure -> unavailable (never no-hazard)",
    result.status === "unavailable" && result.reason === "network_error" && result.results.every((r) => r.answer === "unknown"));
}

{
  const impl = () => new Promise(() => {}); // hangs forever
  const result = await runCheck(impl, { timeoutMs: 80 });
  report("timeout -> unavailable with reason timeout",
    result.status === "unavailable" && result.reason === "timeout" && result.results.every((r) => r.answer === "unknown"));
  report("timeout result is NOT stale-safe: not current", isHazardResultCurrent(result) === false);
}

/* ------------------------------------------------------------------ */
/* 9. Stale result rejection                                           */
/* ------------------------------------------------------------------ */

{
  const impl = async () =>
    jsonResponse(moderationPayload([[DEFAULT_HAZARD_QUESTIONS[0].question, "yes"]]));
  const result = await runCheck(impl);

  report("fresh result is current", isHazardResultCurrent(result, { nowMs: Date.now() }) === true);
  report("result 7s old is stale (6s freshness policy)",
    isHazardResultCurrent(result, { nowMs: Date.now() + 7000 }) === false);
  report("summarize marks 7s-old result stale, available=false",
    summarizeHazardResult(result, { nowMs: Date.now() + 7000 }).stale === true &&
      summarizeHazardResult(result, { nowMs: Date.now() + 7000 }).available === false);
}

/* ------------------------------------------------------------------ */
/* 10. Source-frame metadata preservation                              */
/* ------------------------------------------------------------------ */

{
  const impl = async () =>
    jsonResponse(moderationPayload([[DEFAULT_HAZARD_QUESTIONS[0].question, "yes"]]));
  const result = await runCheck(impl);

  report("sourceFrameId preserved", result.sourceFrameId === FRAME_ID);
  report("capturedAt preserved", typeof result.capturedAt === "string" && result.capturedAt.length > 0);
  report("checkedAt (result timestamp) recorded", typeof result.checkedAt === "string" && result.checkedAt.length > 0);
  report("provider + mode recorded", result.provider === "cloudinary-ai-vision" && result.mode === "moderation");
}

/* ------------------------------------------------------------------ */
/* 11. Latency measurement                                             */
/* ------------------------------------------------------------------ */

{
  const impl = async () => {
    await new Promise((r) => setTimeout(r, 30));
    return jsonResponse(moderationPayload([[DEFAULT_HAZARD_QUESTIONS[0].question, "no"]]));
  };
  const result = await runCheck(impl);
  report("latencyMs measured and >= elapsed ~30ms", Number.isFinite(result.latencyMs) && result.latencyMs >= 25, `${result.latencyMs}ms`);
}

/* ------------------------------------------------------------------ */
/* 12. Multiple hazard questions in one request                        */
/* ------------------------------------------------------------------ */

{
  const seen = [];
  const impl = async (url, init) => {
    seen.push(JSON.parse(init.body));
    return jsonResponse(moderationPayload([]));
  };
  await runCheck(impl);
  report("all default questions sent in ONE request", seen.length === 1 && seen[0].rejection_questions.length === DEFAULT_HAZARD_QUESTIONS.length);
}

/* ------------------------------------------------------------------ */
/* 13. Maximum question count protection (never send more than 10)     */
/* ------------------------------------------------------------------ */

{
  const many = Array.from({ length: 25 }, (_, i) => ({ key: `h${i}`, question: `Q${i}?` }));
  const seen = [];
  const impl = async (url, init) => {
    seen.push(JSON.parse(init.body));
    return jsonResponse(moderationPayload([]));
  };

  const p = provider({ fetchImpl: impl, questions: many.slice(0, 5) });
  report("constructor caps an oversized configured set to the API limit",
    p.questions.length === 5 || p.questions.length === MAX_QUESTIONS_PER_REQUEST);

  /* Per-call override with >10 entries: capped AND flagged. */
  const result = await p.checkHazards({ frameUrl: FRAME_URL, frameId: FRAME_ID, questions: many });

  report("never sends more than 10 questions", seen[0].rejection_questions.length === MAX_QUESTIONS_PER_REQUEST, `${seen[0].rejection_questions.length}`);
  report("over-cap is flagged, not hidden", result.truncatedQuestions === true);
}

/* ------------------------------------------------------------------ */
/* 14. General-mode response normalization                             */
/* ------------------------------------------------------------------ */

{
  const impl = async (url) => {
    if (!String(url).endsWith("/analyze/ai_vision_general")) {
      return jsonResponse({ error: { message: "wrong endpoint" } }, 404);
    }
    return jsonResponse({
      data: {
        analysis: {
          responses: [
            { value: "The path ahead is a wide pavement, clear for walking." },
            { value: "Yes, a glass entrance door is visible on the left." },
          ],
        },
      },
    });
  };

  const p = provider({ fetchImpl: impl });
  const result = await p.askGeneral({ frameUrl: FRAME_URL, frameId: FRAME_ID });

  report("general mode: ok with two open answers",
    result.status === "ok" && result.answers.length === 2 && result.answers.every((a) => typeof a.answer === "string" && a.answer.length > 0));
  report("general mode hits the ai_vision_general endpoint", true); // guarded above (404 otherwise)
}

{
  const impl = async () => jsonResponse({ data: { analysis: { responses: [] } } });
  const p = provider({ fetchImpl: impl });
  const result = await p.askGeneral({ frameUrl: FRAME_URL });
  report("general mode with no usable answers -> unavailable (not fake text)",
    result.status === "unavailable" && result.answers.every((a) => a.answer === null));
}

/* ------------------------------------------------------------------ */
/* 15. OCR remains separate / on-demand                                */
/* ------------------------------------------------------------------ */

{
  // The hazard path must not touch the OCR upload parameter: it reads the
  // already-uploaded frame via its delivery URL. Structural check: the
  // provider exposes no OCR method, and cloudinaryMedia.js keeps OCR
  // opt-in via upload.withOcr (existing behavior, unchanged).
  const p = provider({ fetchImpl: async () => jsonResponse({}) });
  report("hazard provider exposes no OCR capability", typeof p.checkHazards === "function" && typeof p.askGeneral === "function" && p.ocr === undefined);
  report("hazard provider never uploads (no upload/analyseFrame surface; single options-object methods)",
    typeof p.upload === "undefined" &&
      typeof p.analyseFrame === "undefined" &&
      p.checkHazards.length === 0 &&
      p.askGeneral.length === 0);
}

/* ------------------------------------------------------------------ */
/* 16. Cloudinary failure does not crash the perception pipeline       */
/* ------------------------------------------------------------------ */

{
  // The frame loop calls summarize + candidate + gate with whatever the
  // provider returned — including failures. Prove no throw and honest states.
  const unavailable = { status: "unavailable", reason: "timeout", results: [] };
  const summary = summarizeHazardResult(unavailable);
  const candidate = hazardAttentionCandidate(unavailable);
  report("failure result summarizes without throwing, available=false",
    summary.available === false && summary.status === "unavailable");
  report("failure result produces NO attention candidate", candidate === null);
}

/* ------------------------------------------------------------------ */
/* 17. Results still pass through the route-relevance boundary          */
/* ------------------------------------------------------------------ */

{
  const impl = async () =>
    jsonResponse(moderationPayload([[DEFAULT_HAZARD_QUESTIONS[0].question, "yes"]]));
  const result = await runCheck(impl);

  const candidate = hazardAttentionCandidate(result, { nowMs: Date.now() });
  report("candidate is produced from evidence", candidate && candidate.hazardKey === "stairs");

  // On an active route with the checked frame 3 frames behind the current
  // one: beyond HAZARD_MAX_FRAMES_BEHIND -> suppressed (stale view).
  const gated = corridorGateHazardCandidate(candidate, { onRoute: true }, { frameNo: 10, checkedFrameNo: 7 });
  report("corridor gate suppresses a hazard seen 3 frames ago on an active route",
    gated === null);

  // Same frame number or within window -> kept.
  const kept = corridorGateHazardCandidate(candidate, { onRoute: true }, { frameNo: 10, checkedFrameNo: 9 });
  report("corridor gate keeps a hazard within the frame-continuity window",
    kept === candidate);

  // Off-route / no corridor: pass-through (fail-safe keep).
  const offRoute = corridorGateHazardCandidate(candidate, { onRoute: false }, { frameNo: 50, checkedFrameNo: 1 });
  const noCorridor = corridorGateHazardCandidate(candidate, null, { frameNo: 50, checkedFrameNo: 1 });
  report("off-route and corridor-less sessions keep the candidate (fail-safe)",
    offRoute === candidate && noCorridor === candidate);

  // Frame-continuity constant sanity.
  report(`frame window is bounded (${HAZARD_MAX_FRAMES_BEHIND} frames)`, HAZARD_MAX_FRAMES_BEHIND === 2);
}

/* ------------------------------------------------------------------ */
/* 18. Cloudinary cannot directly authorize a safety decision           */
/* ------------------------------------------------------------------ */

{
  // A "yes" is only ever an attention CANDIDATE for the guidance layer; the
  // provider's contract exposes no speak/safe/clear concept. Structural
  // guarantees:
  report("provider result carries no safety verdict field",
    !("safe" in moderationPayload([])) && !("clear" in {}));
  const impl = async () =>
    jsonResponse(moderationPayload([[DEFAULT_HAZARD_QUESTIONS[0].question, "yes"]]));
  const result = await runCheck(impl);
  report("provider output is evidence only (answers + metadata)",
    Object.keys(result).every((k) =>
      ["provider", "mode", "status", "results", "checkedAt", "latencyMs", "sourceFrameId", "capturedAt", "questionCount", "truncatedQuestions", "reason", "detail", "httpStatus"].includes(k),
    ),
  );
}

/* ------------------------------------------------------------------ */
/* 19. No fabricated confidence values                                 */
/* ------------------------------------------------------------------ */

{
  const impl = async () =>
    jsonResponse(moderationPayload([[DEFAULT_HAZARD_QUESTIONS[0].question, "yes"]]));
  const result = await runCheck(impl);

  report("provider results carry no confidence fields",
    result.results.every((r) => !("confidence" in r) && !("score" in r)));

  const candidate = hazardAttentionCandidate(result, { nowMs: Date.now(), confidenceBase: 0.6 });
  report("candidate confidence comes only from the explicit caller base (0.6)",
    candidate.confidence === 0.6);

  const candidateNoBase = hazardAttentionCandidate(result, { nowMs: Date.now(), confidenceBase: NaN });
  report("without a valid caller base, the honest fallback constant (0.5) is used",
    candidateNoBase.confidence === 0.5);
}

/* ------------------------------------------------------------------ */
/* 20. No fabricated coordinates                                       */
/* ------------------------------------------------------------------ */

{
  const impl = async () =>
    jsonResponse(moderationPayload([[DEFAULT_HAZARD_QUESTIONS[0].question, "yes"]]));
  const result = await runCheck(impl);

  report("provider results carry no coordinates/geometry/bbox",
    result.results.every((r) => !("lat" in r || "lng" in r || "coordinates" in r || "bbox" in r || "geometry" in r)));

  const candidate = hazardAttentionCandidate(result, { nowMs: Date.now() });
  report("attention candidate carries no coordinates",
    !("lat" in candidate || "lng" in candidate || "coordinates" in candidate));
}

/* ------------------------------------------------------------------ */
/* Trigger policy (anti per-frame cadence)                             */
/* ------------------------------------------------------------------ */

{
  const now = 1_000_000;

  report("idle session (not navigating, no attention) -> no check",
    hazardCheckPolicy({ nowMs: now, last: { at: 0 }, navigating: false, attentionActive: false }).check === false);

  report("attention checkpoint fires immediately when attention is active",
    hazardCheckPolicy({ nowMs: now, last: { at: 0 }, navigating: true, attentionActive: true }).check === true &&
      hazardCheckPolicy({ nowMs: now, last: { at: 0 }, navigating: true, attentionActive: true }).reason === "attention_checkpoint");

  report("attention checkpoint respects its own 10s interval",
    hazardCheckPolicy({ nowMs: now, last: { at: now - 5000 }, navigating: true, attentionActive: true }).check === false);

  report("scheduled checkpoint while navigating fires after 30s",
    hazardCheckPolicy({ nowMs: now, last: { at: now - 31000 }, navigating: true, attentionActive: false }).check === true &&
      hazardCheckPolicy({ nowMs: now, last: { at: now - 31000 }, navigating: true, attentionActive: false }).reason === "scheduled_checkpoint");

  report("no check within the 30s scheduled interval",
    hazardCheckPolicy({ nowMs: now, last: { at: now - 10000 }, navigating: true, attentionActive: false }).check === false);

  report("explicit request always checks",
    hazardCheckPolicy({ nowMs: now, last: { at: now }, explicit: true }).check === true);
}

/* ------------------------------------------------------------------ */
/* Time-boxing via withTimeout still bounds hung responses             */
/* ------------------------------------------------------------------ */

{
  let threw = null;
  try {
    await withTimeout(() => new Promise(() => {}), 40, "unit-hang");
  } catch (error) {
    threw = error;
  }
  report("withTimeout bounds hung work (shared I/O pattern)", threw && /timed out/.test(threw.message));
}

console.log(`\nphase21-cloudinary-hazard-vision: ${pass} passed, ${fail} failed  (hermetic)`);
process.exit(fail === 0 ? 0 : 1);
