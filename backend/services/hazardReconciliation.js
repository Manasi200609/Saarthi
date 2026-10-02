/**
 * HAZARD PERCEPTION RECONCILIATION (pure, deterministic).
 *
 * Bridges Cloudinary AI Vision evidence into Sarthi's existing pipeline:
 *
 *   Cloudinary evidence (yes/no/unknown/unavailable)
 *     -> freshness check (reuse the 6 s world-state staleness policy)
 *     -> trigger policy (event-driven, NEVER per-frame)
 *     -> corridor relevance (the SAME corridor context the proactive-
 *        attention path computes via routeRelevance.corridorContext;
 *        route relevance is never bypassed)
 *     -> attention candidate (still only a CANDIDATE — guidance.js remains
 *        the safety authority; nothing here speaks by itself)
 *
 * Honesty rules encoded here (mirrors guidance.js / worldState.js policy):
 *   - YES            -> hazard evidence
 *   - NO             -> negative evidence from THIS question only
 *   - UNKNOWN        -> insufficient information (never rewritten to "no")
 *   - UNAVAILABLE    -> provider failed/timed out (never "no hazard")
 *   - STALE          -> result older than the freshness policy
 *
 * Frame continuity: Sarthi frame ids are random, so "how far behind the
 * current view is this result?" is expressed with a caller-supplied
 * monotonic per-session frame NUMBER (index.js counts frames). A hazard
 * observed on an old frame must not interrupt an active route as if it
 * were in front of the user right now.
 *
 * The output is an ATTENTION CANDIDATE in exactly the shape
 * guidance.evaluateAttention returns, so the caller feeds it through the
 * SAME dedupe/cooldown bookkeeping — no second scheduling system.
 * No distances, sides, or coordinates are ever fabricated here.
 */

/** Cloudinary results older than this are stale — same policy as the
 * world-state frame staleness (guidance.js STALE_MS). */
export const HAZARD_RESULT_MAX_AGE_MS = 6000;

/** On an active route, a hazard result more than this many frames behind
 * the current one is treated as no longer "the view in front of the user".
 * Frames arrive every ~2 s, so 2 frames ≈ 4 s of camera continuity, always
 * bounded by the 6 s freshness policy above. */
export const HAZARD_MAX_FRAMES_BEHIND = 2;

/** Human-readable hazard labels for candidate wording (deterministic). */
const HAZARD_LABELS = Object.freeze({
  stairs: "stairs",
  curb: "a curb or step-down",
  pothole: "a hole in the walking surface",
  path_obstacle: "an obstacle directly ahead",
  large_blocker: "a large object blocking the path",
  uneven_surface: "an uneven walking surface",
});

/* -------------------------------------------------------------------------- */
/* Trigger policy (event-driven cadence — the anti "call on every frame" rule)*/
/* -------------------------------------------------------------------------- */

/** Background checkpoint cadence while navigating (credits + latency aware). */
export const HAZARD_CHECK_MIN_INTERVAL_MS = 30000;

/** Event-driven cadence: a fresh check when navigation attention fires. */
export const HAZARD_ATTENTION_CHECK_MIN_INTERVAL_MS = 10000;

/** Cadence for proactively reviewing the CURRENT frame for a Cloudinary
 * hazard check. A review is due only when navigation is active, a
 * route-relevant hazard is plausibly in the current view, and the review
 * interval has elapsed — so a hazard visible across consecutive frames is
 * still reviewed WITHOUT one Cloudinary call per frame. */
export const PROLIFIC_REVIEW_MS = 5000;

/**
 * Decide whether the CURRENT frame should be proactively reviewed for a
 * Cloudinary hazard check. Pure; the caller (frame loop in index.js)
 * executes the review. Returns { due, reason }:
 *   due === true  -> the current frame is due for a Cloudinary check
 *   reason        -> the human-readable reason it is not due
 *
 * A review fires on the same bounded cadence every time it is due, so the
 * anti-per-frame rule is preserved while a currently visible hazard is
 * never left un-interrogated while navigation is active.
 */
export function shouldProactivelyReviewCurrentFrame(atts = {}) {
  const nowMs =
    Number.isFinite(atts.nowMs) && atts.nowMs > 0 ? atts.nowMs : Date.now();
  const lastReviewAt =
    Number.isFinite(atts.lastReviewAt) ? atts.lastReviewAt : 0;
  const enabled = atts.enabled === true;
  const navigating = atts.navigating === true;
  const attentionActive = atts.attentionActive === true;

  if (!enabled) return { due: false, reason: "disabled" };
  if (!navigating || !attentionActive) return { due: false, reason: "no_attention" };

  if (nowMs - lastReviewAt < PROLIFIC_REVIEW_MS) {
    return { due: false, reason: "interval_pending" };
  }

  return { due: true, reason: "review_due" };
}

/**
 * Decide whether THIS frame should trigger a Cloudinary hazard check.
 * Pure; the caller executes the check. Triggers map to the product's
 * meaningful events:
 *   explicit            — user/system explicitly asked (always allowed)
 *   attention_checkpoint — navigation attention fired (hazard signal)
 *   scheduled_checkpoint — periodic navigation checkpoint (slow cadence)
 *   idle / interval_pending — no check now
 */
export function hazardCheckPolicy(atts = {}) {
  const nowMs =
    Number.isFinite(atts.nowMs) && atts.nowMs > 0 ? atts.nowMs : Date.now();

  if (atts.explicit === true) {
    return { check: true, reason: "explicit" };
  }

  const lastAt = atts.last && Number.isFinite(atts.last.at) ? atts.last.at : 0;
  const navigating = atts.navigating === true;
  const attentionActive = atts.attentionActive === true;

  if (!navigating && !attentionActive) {
    return { check: false, reason: "idle" };
  }

  if (attentionActive) {
    if (nowMs - lastAt >= HAZARD_ATTENTION_CHECK_MIN_INTERVAL_MS) {
      return { check: true, reason: "attention_checkpoint" };
    }
    return { check: false, reason: "interval_pending" };
  }

  if (nowMs - lastAt >= HAZARD_CHECK_MIN_INTERVAL_MS) {
    return { check: true, reason: "scheduled_checkpoint" };
  }
  return { check: false, reason: "interval_pending" };
}

/* -------------------------------------------------------------------------- */
/* Freshness                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Is a stored hazard result still current? Stale = too old (age policy) or,
 * when requireSameFrame is set, produced for a different frame. Anything
 * not status "ok" is never current evidence either way.
 */
export function isHazardResultCurrent(result, atts = {}) {
  if (!result || typeof result !== "object") return false;
  if (result.status !== "ok") return false;

  const nowMs =
    Number.isFinite(atts.nowMs) && atts.nowMs > 0 ? atts.nowMs : Date.now();

  // Age policy: prefer checkedAt (result timestamp); fall back to captureAt.
  const atMs = Date.parse(result.checkedAt || result.capturedAt || "");
  if (Number.isFinite(atMs) && nowMs - atMs > HAZARD_RESULT_MAX_AGE_MS) {
    return false;
  }

  if (
    atts.requireSameFrame === true &&
    atts.currentFrameId !== undefined &&
    result.sourceFrameId !== undefined &&
    result.sourceFrameId !== null &&
    String(result.sourceFrameId) !== String(atts.currentFrameId)
  ) {
    return false;
  }

  return true;
}

/* -------------------------------------------------------------------------- */
/* Summarization                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Fold a Cloudinary hazard result into a compact summary for the world
 * state / logs. Distinct states are preserved verbatim; nothing is merged
 * into a single boolean.
 */
export function summarizeHazardResult(result, atts = {}) {
  if (!result || typeof result !== "object") {
    return {
      hazards: [],
      confirmedHazards: [],
      unknownHazards: [],
      status: "unavailable",
      stale: false,
      available: false,
    };
  }

  const stale = !isHazardResultCurrent(result, atts) && result.status === "ok";
  const unavailable = result.status !== "ok";

  const hazards = Array.isArray(result.results)
    ? result.results
        .filter((r) => r && typeof r === "object")
        .map((r) => ({
          key: String(r.key ?? "hazard"),
          // Preserve the raw state exactly; unknown keeps its reason.
          answer: r.answer === "yes" || r.answer === "no" ? r.answer : "unknown",
          ...(r.reason && r.answer !== "yes" && r.answer !== "no"
            ? { reason: String(r.reason) }
            : {}),
        }))
    : [];

  return {
    hazards,
    confirmedHazards: hazards.filter((h) => h.answer === "yes").map((h) => h.key),
    unknownHazards: hazards.filter((h) => h.answer === "unknown").map((h) => h.key),
    status: stale ? "stale" : unavailable ? result.status : "ok",
    stale,
    available: !unavailable && !stale,
  };
}

/* -------------------------------------------------------------------------- */
/* Attention candidate                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Turn a CURRENT hazard result into an attention candidate — the SAME shape
 * guidance.evaluateAttention returns ({priority, key, message, rationale,
 * confidence, frameId}).
 *
 * ONLY answer === "yes" produces a candidate. "unknown"/"unavailable" never
 * do: absence of evidence is not evidence of absence, and a provider
 * failure must never fabricate a warning about nothing.
 *
 * confidence derives ONLY from an explicit caller base (e.g. the frame's
 * observed perception level); this module never invents a number.
 */
export function hazardAttentionCandidate(result, atts = {}) {
  if (!result || typeof result !== "object" || result.status !== "ok") return null;
  if (!isHazardResultCurrent(result, atts)) return null;

  const confirmed = Array.isArray(result.results)
    ? result.results.filter((r) => r && r.answer === "yes")
    : [];

  if (confirmed.length === 0) return null;

  const first = confirmed[0];
  const label = HAZARD_LABELS[first.key] || String(first.key || "hazard").replace(/_/g, " ");

  return {
    priority: "CAUTION",
    key: `hazard:${first.key}`,
    message: `Caution. I can see ${label} in your path.`,
    rationale: `Cloudinary AI Vision answered "yes" to: ${first.question || first.key}`,
    confidence: Number.isFinite(atts.confidenceBase) ? atts.confidenceBase : 0.5,
    frameId: result.sourceFrameId ?? null,
    hazardKey: first.key,
    hazardAnswer: "yes",
  };
}

/* -------------------------------------------------------------------------- */
/* Corridor gate                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Corridor gate for a hazard attention candidate. Consumes the corridor
 * context produced by routeRelevance.corridorContext (the SAME context the
 * frame loop computes for proactive attention) so a hazard check can never
 * bypass route relevance.
 *
 * Semantics (fail-safe, mirrors corridorFilter's direction):
 *   - no corridor context (no route / no fix) -> keep (pass-through:
 *     route-free sessions keep full hazard coverage)
 *   - off-route                               -> keep (no corridor opinion)
 *   - on-route                                -> keep ONLY while the result's
 *     frame is within HAZARD_MAX_FRAMES_BEHIND of the current frame (the
 *     camera is still effectively looking at the checked view)
 *
 * atts: { frameNo, checkedFrameNo } — caller-tracked monotonic numbers.
 * Returns the candidate unchanged, or null when suppressed.
 */
export function corridorGateHazardCandidate(candidate, corridor, atts = {}) {
  if (!candidate) return null;
  if (!corridor) return candidate; // pass-through: no corridor opinion
  if (corridor.onRoute === false) return candidate; // off-route: keep

  const frameNo = Number.isFinite(atts.frameNo) ? atts.frameNo : null;
  const checkedFrameNo = Number.isFinite(atts.checkedFrameNo) ? atts.checkedFrameNo : null;

  // Unknown frame positions: fail-safe keep (freshness is enforced by age).
  if (frameNo === null || checkedFrameNo === null) return candidate;

  return frameNo - checkedFrameNo <= HAZARD_MAX_FRAMES_BEHIND ? candidate : null;
}
