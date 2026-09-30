/**
 * DESTINATION INTENT (P3)
 *
 * Deterministic destination-request extraction.
 *
 * Converts a user utterance into a validated destination-intent object
 * only when the utterance clearly asks Sarthi to go to a place.
 *
 * Examples:
 *   "take me to the pharmacy"          -> { type, query: "pharmacy" }
 *   "take me to the nearest pharmacy"  -> { type, query: "pharmacy" }
 *   "navigate to Pune station"         -> { type, query: "Pune station" }
 *   "find me a hospital"               -> { type, query: "hospital" }
 *   "which is the nearest pharmacy to me" -> { type, query: "pharmacy" }
 *   "can you find me a hotel"          -> { type, query: "hotel" }
 *
 * Non-destination examples:
 *   "where am I?"                      -> null
 *   "stop navigation"                  -> null
 *   "tell me about this sign"          -> null
 *   "take the next left"               -> null
 *   "go straight"                      -> null
 *
 * This module is intentionally deterministic.
 * It does not use an LLM, network, maps API, or location data.
 */

/** Destination-intent type label. */
export const DESTINATION_INTENT_TYPE = "DESTINATION_REQUEST";

/**
 * Explicit destination-request preambles.
 *
 * Order matters: more specific phrases appear before broader ones.
 */
const DESTINATION_PREAMBLES = [
  /^find\s+the\s+nearest\b/i,
  /^find\s+a\b/i,
  /^find\s+an\b/i,
  /^take\s+me\s+to\s+the\s+nearest\b/i,
  /^take\s+me\s+to\b/i,

  /^navigate\s+to\s+the\s+nearest\b/i,
  /^navigate\s+to\b/i,

  /^i\s+want\s+to\s+go\s+to\s+the\s+nearest\b/i,
  /^i\s+want\s+to\s+go\s+to\b/i,

  /^i\s+need\s+to\s+go\s+to\s+the\s+nearest\b/i,
  /^i\s+need\s+to\s+go\s+to\b/i,

  /^i\s+would\s+like\s+to\s+go\s+to\s+the\s+nearest\b/i,
  /^i\s+would\s+like\s+to\s+go\s+to\b/i,

  /^get\s+me\s+to\s+the\s+nearest\b/i,
  /^get\s+me\s+to\b/i,

  /^bring\s+me\s+to\s+the\s+nearest\b/i,
  /^bring\s+me\s+to\b/i,

  /^drive\s+me\s+to\s+the\s+nearest\b/i,
  /^drive\s+me\s+to\b/i,

  /^lead\s+me\s+to\s+the\s+nearest\b/i,
  /^lead\s+me\s+to\b/i,

  /^guide\s+me\s+to\s+the\s+nearest\b/i,
  /^guide\s+me\s+to\b/i,

  /^show\s+me\s+the\s+way\s+to\s+the\s+nearest\b/i,
  /^show\s+me\s+the\s+way\s+to\b/i,

  /^let'?s\s+go\s+to\s+the\s+nearest\b/i,
  /^let'?s\s+go\s+to\b/i,

  /^go\s+to\s+the\s+nearest\b/i,
  /^go\s+to\b/i,

  /^head\s+to\s+the\s+nearest\b/i,
  /^head\s+to\b/i,

  /^start\s+navigating\s+to\s+the\s+nearest\b/i,
  /^start\s+navigating\s+to\b/i,

  /^find\s+me\s+the\s+nearest\b/i,
  /^find\s+me\s+a\b/i,
  /^find\s+me\s+an\b/i,
  /^find\s+me\s+the\b/i,
  /^find\s+me\b/i,
  /^find\b/i,

  /^locate\s+the\s+nearest\b/i,
  /^locate\b/i,
];

/**
 * Subject-anchored destination sentences.
 *
 * Examples:
 *   "I want the pharmacy"
 *   "I need a hospital"
 *   "I am looking for a pharmacy"
 */
const SUBJECT_DESTINATION = [
  /^i\s+(?:want|need)\s+(?:the\s+|a\s+|an\s+)?(.+)$/i,

  /^i\s+am\s+looking\s+for\s+(?:the\s+|a\s+|an\s+)?(.+)$/i,

  /^i\s+am\s+trying\s+to\s+find\s+(?:the\s+|a\s+|an\s+)?(.+)$/i,
];

/**
 * Signals that strongly indicate this is NOT a destination request.
 */
const NON_DESTINATION_SIGNALS = [
  /\b(?:where|what|who|why|when|how)\b/i,

  /\b(?:stop|end|quit|cancel|finish)\b/i,

  /\b(?:assistance|help\s+me)\b/i,

  /\b(?:camera|see|look|read|sign|text|photo|picture)\b/i,

  /\b(?:anyone|anybody|people|person|vehicle|car|bus|truck|motorcycle|bicycle)\b/i,

  /\b(?:what'?s|what\s+is|around\s+here|near\s+me)\b/i,

  /\b(?:speak|languages?|voice)\b/i,

  /\b(?:time|clock|weather|temperature|directions|address)\b/i,

  /\b(?:hello|hi|hey)\b/i,

  /\b(?:thanks|thank\s+you)\b/i,

  /\b(?:wait|hold\s+on|pause)\b/i,
];

/**
 * These phrases describe movement along an existing route rather than
 * selecting a destination.
 */
const MANEUVER_REQUEST_SIGNALS = [
  /\b(?:turn\s+(?:left|right|around))\b/i,

  /\b(?:go\s+(?:straight|left|right))\b/i,

  /\b(?:keep\s+(?:left|right))\b/i,

  /\b(?:continue\s+(?:straight|ahead))\b/i,

  /\b(?:next\s+(?:left|right|intersection|crossing|crosswalk))\b/i,

  /\b(?:u[-\s]?turn)\b/i,
];

/**
 * Strong phrases that indicate the user is talking about the current
 * route/path rather than requesting a destination.
 */
const STRONG_NON_DESTINATION_WORDS = [
  /\b(?:the\s+path|the\s+road|the\s+way|the\s+route|the\s+journey)\b/i,

  /\b(?:this\s+place|here)\b/i,
];

/**
 * Queries that are too vague to send to a place-search provider.
 */
const NON_DESTINATION_QUERY_PATTERNS = [
  /^\s*(?:there|here|this|that|it)\s*$/i,

  /^\s*(?:something|somewhere|anywhere|someplace|some\s+place)\s*$/i,

  /^\s*(?:place)\s*$/i,

  /^\s*\w+\s+(?:around|here|there)\s*$/i,

  /^[^\w]+$/i,
];

/**
 * Politeness wrappers some speakers put in front of the request
 * ("Can you find me a hotel", "Could you please take me to ...").
 * Leading-anchored only, so mid-sentence "can you" is never touched.
 */
const POLITE_PREFIX =
  /^(?:can|could|would|will)\s+you\s+(?:please\s+)?/i;

/**
 * Question-form destination requests ("which is the nearest pharmacy to
 * me", "where is the nearest hospital", "nearest cafe"). Every pattern is
 * tightly anchored to "nearest" so generic questions ("where am I?",
 * "what is around here?", "what's ahead?") keep their existing
 * non-destination classification; these forms are checked BEFORE the
 * non-destination signal scan (which would otherwise discard "where ...").
 */
const QUESTION_DESTINATION_PATTERNS = [
  /^(?:which|what)(?:'s|\s+is|\s+are|\s+was)\s+the\s+nearest\s+(.+)$/i,
  /^where\s+(?:is|are)\s+the\s+nearest\s+(.+)$/i,
  /^nearest\s+(.+)$/i,
];

/** Trailing locator phrases that carry WHERE, not WHAT. */
const TRAILING_LOCATOR =
  /\s+(?:to\s+me|from\s+here|from\s+my\s+(?:current\s+)?location)\s*$/i;

/**
 * Extract a destination from a question-form request, or null.
 */
function extractQuestionDestination(text) {
  for (const pattern of QUESTION_DESTINATION_PATTERNS) {
    const match = text.match(pattern);

    if (!match) continue;

    /* Trailing punctuation FIRST: spoken questions arrive as "...to me?",
     * and the locator strip is end-anchored — a trailing "?" would block it
     * and pollute the query ("pharmacy to me"). */
    let candidate = match[1]
      .replace(TRAILING_PUNCTUATION, "")
      .replace(TRAILING_LOCATOR, "")
      .trim();

    if (!candidate) return null;

    /* Guard the RAW candidate: normalizeQuery strips a leading "the", but
     * the strong non-destination signals are phrase-based ("the road",
     * "the path") and must be tested against what was actually said. */
    if (
      hasStrongNonDestinationSignal(candidate) ||
      hasManeuverSignal(candidate)
    ) {
      return null;
    }

    return normalizeQuery(candidate);
  }

  return null;
}

const TRAILING_PUNCTUATION = /[.,;:!?\-–—]+$/;

/**
 * Normalize only wrapper language.
 *
 * We do NOT try to semantically rewrite the destination.
 * The place-search provider receives the user's actual query.
 */
function normalizeQuery(raw) {
  let query = String(raw ?? "").trim();

  query = query.replace(/\s+/g, " ");

  query = query
    .replace(/^["'‘’“”]+/, "")
    .replace(/["'‘’“”]+$/, "")
    .trim();

  // "please" is conversational wrapper language.
  query = query
    .replace(/[\s,]*\bplease\b[\s.,;:!?]*$/i, "")
    .trim();

  // Remove trailing punctuation after politeness was removed.
  query = query.replace(TRAILING_PUNCTUATION, "").trim();

  // Articles / "nearest" can remain after certain preambles.
  query = query.replace(/^the\s+/i, "").trim();
  query = query.replace(/^nearest\s+/i, "").trim();

  // Fully-uppercase speech recognition output is usually casing noise.
  // Preserve normal mixed-case place names.
  if (/^[A-Z0-9\s&.\-]+$/.test(query) && /[A-Z]/.test(query)) {
    query = query.toLowerCase();
  }

  return query;
}

/**
 * Extract the text following an explicit destination preamble.
 */
function extractAfterPreamble(text) {
  for (const pattern of DESTINATION_PREAMBLES) {
    const match = text.match(pattern);

    if (!match) continue;

    let candidate = text.slice(match[0].length).trim();

    if (!candidate) return null;

    candidate = candidate
      .replace(/^(?:the\s+|a\s+|an\s+)/i, "")
      .trim();

    if (!candidate) return null;

    return normalizeQuery(candidate);
  }

  return null;
}

/**
 * Extract destination from subject-anchored requests.
 */
function extractSubjectDestination(text) {
  for (const pattern of SUBJECT_DESTINATION) {
    const match = text.match(pattern);

    if (!match) continue;

    let candidate = match[1]?.trim();

    if (!candidate) return null;

    /**
     * Reject things like:
     *
     * "I want to go there"
     * "I need to go to the hospital"
     *
     * The first is not a concrete destination and the second belongs
     * to the explicit "go to" preambles.
     */
    if (/^to\s+/i.test(candidate)) {
      return null;
    }

    return normalizeQuery(candidate);
  }

  return null;
}

function isValidDestinationQuery(query) {
  if (!query) return false;

  if (query.length < 2) return false;

  const normalized = query.toLowerCase().replace(/\s+/g, " ");

  for (const pattern of NON_DESTINATION_QUERY_PATTERNS) {
    if (pattern.test(normalized)) {
      return false;
    }
  }

  return true;
}

function hasNonDestinationSignal(text) {
  return NON_DESTINATION_SIGNALS.some((pattern) =>
    pattern.test(text),
  );
}

function hasManeuverSignal(text) {
  return MANEUVER_REQUEST_SIGNALS.some((pattern) =>
    pattern.test(text),
  );
}

function hasStrongNonDestinationSignal(text) {
  return STRONG_NON_DESTINATION_WORDS.some((pattern) =>
    pattern.test(text),
  );
}

/**
 * Parse a user utterance into a destination request.
 *
 * Returns:
 *
 * {
 *   type: "DESTINATION_REQUEST",
 *   query: "pharmacy"
 * }
 *
 * or null when the utterance is not clearly a destination request.
 */
export function parseDestinationIntent(text) {
  if (text == null) return null;

  const raw = String(text);

  if (raw.trim().length === 0) {
    return null;
  }

  const normalizedText = raw.replace(/\s+/g, " ").trim();

  /*
   * Proximity qualifiers ("near me", "nearby", ...) say WHERE to search,
   * not WHAT the utterance is. Strip them before the non-destination checks
   * so "find a hospital near me" stays a destination request while
   * "what is around here" still is not.
   */
  const searchScope = normalizedText
    .replace(
      /\b(?:near\s+me|nearby|near\s+here|close\s+to\s+me|around\s+here)\b/gi,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();

  /*
   * Strip a leading politeness wrapper ("can you ...") so question forms
   * and preambles see the request itself: "Can you find me a hotel" must
   * classify exactly like "find me a hotel".
   */
  const request = searchScope
    .replace(POLITE_PREFIX, "")
    .replace(/\s+/g, " ")
    .trim();

  /*
   * Question-form destinations ("which is the nearest pharmacy to me") are
   * classified FIRST and deterministically: every pattern is anchored to
   * "nearest", so generic questions ("where am I?", "what's ahead?") never
   * match here and keep their non-destination classification below. This
   * branch must precede the signal scan, whose generic "where/what" rule
   * would otherwise discard genuine destination questions.
   */
  const questionQuery = extractQuestionDestination(request);

  if (
    questionQuery &&
    isValidDestinationQuery(questionQuery) &&
    !hasManeuverSignal(questionQuery) &&
    !hasStrongNonDestinationSignal(questionQuery)
  ) {
    return {
      type: DESTINATION_INTENT_TYPE,
      query: questionQuery,
    };
  }

  // Reject obvious non-navigation questions before extracting anything.
  if (hasNonDestinationSignal(request)) {
    return null;
  }

  // Movement instructions are not destination requests.
  if (hasManeuverSignal(request)) {
    return null;
  }

  // Do not interpret "the road", "the route", etc. as destinations.
  if (hasStrongNonDestinationSignal(request)) {
    return null;
  }

  // First try explicit navigation language.
  let query = extractAfterPreamble(request);

  if (query && isValidDestinationQuery(query)) {
    return {
      type: DESTINATION_INTENT_TYPE,
      query,
    };
  }

  // Then try subject-anchored requests.
  query = extractSubjectDestination(request);

  if (query && isValidDestinationQuery(query)) {
    return {
      type: DESTINATION_INTENT_TYPE,
      query,
    };
  }

  return null;
}