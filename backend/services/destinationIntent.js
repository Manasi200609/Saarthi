/** DESTINATION INTENT (P3) — deterministic destination-request extraction.

Deterministic, not an LLM. Converts a user utterance into a validated
destination-intent object only when the utterance clearly asks to go TO a
place.

IMPORTANT: not every sentence containing "to" is navigation.
  "where am I?"            -> null
  "stop navigation"        -> null
  "tell me about this sign"-> null
  "take the next left"     -> null (maneuver request, not a destination)

This module is intentionally small, deterministic, and easy to reason about.
Later phases may enrich it, but P3 is only about extracting a clean,
minimal destination query from obvious destination-request phrasing.
*/

/** Destination-intent type label. Only this value is a destination intent. */
export const DESTINATION_INTENT_TYPE = "DESTINATION_REQUEST";

/** Phrase prefixes that strongly indicate a destination request. */
const DESTINATION_PREAMBLE = [
  /^take\s+me\s+to\b/i,
  /^take\s+me\s+to\s+the\s+nearest\b/i,
  /^navigate\s+to\b/i,
  /^i\s+want\s+to\s+go\s+to\b/i,
  /^get\s+me\s+to\b/i,
  /^bring\s+me\s+to\b/i,
  /^drive\s+me\s+to\b/i,
  /^lead\s+me\s+to\b/i,
  /^guide\s+me\s+to\b/i,
  /^show\s+me\s+the\s+way\s+to\b/i,
  /^i\s+need\s+to\s+go\s+to\b/i,
  /^i\s+would\s+like\s+to\s+go\s+to\b/i,
  /^lets?\s+go\s+to\b/i,
  /^go\s+to\b/i,
  /^head\s+to\b/i,
  /^start\s+navigating\s+to\b/i,
  /^find\s+me\b/i,
  /^find\s+(?:me\s+)?(?:a\s+|an\s+|the\s+)?/i,
  /^locate\b/i,
];

/** Subject-anchored destination sentences. */
const SUBJECT_DESTINATION = [
  /^i\s+(?:want|need|am\s+looking\s+for|am\s+trying\s+to\s+find)\s+(?:the\s+)?(.+)$/i,
];

/** Hard rejection signals for destination classification. */
const NON_DESTINATION_SIGNALS = [
  /\b(?:where|what|who|why|when|how)\b/i,
  /\b(?:stop|end|quit|cancel|finish)\b/i,
  /\b(?:assistance|help me|guide me)\b/i,
  /\b(?:left|right|straight|ahead|turn|continue|u-turn|uturn)\b/i,
  /\b(?:camera|see|look|read|sign|text|photo|picture)\b/i,
  /\b(?:anyone|anybody|people|vehicle|car|bus|truck|motorcycle|bicycle)\b/i,
  /\b(?:what's|whats|what is|what's ahead|around here|near me)\b/i,
  /\b(?:speak|languages|language|voice)\b/i,
  /\b(?:time|clock|weather|temperature|directions|address)\b/i,
  /\b(?:hello|hi\b|hey)\b/i,
  /\b(?:thanks|thank you)\b/i,
  /\b(?:wait|hold on|pause)\b/i,
];

/** Strong non-destination phrases that override destination preambles. */
const STRONG_NON_DESTINATION_WORDS = [
  /\b(?:the\s+path|the\s+road|the\s+way|the\s+route|the\s+journey|this\s+place|here)\b/i,
];

/** Maneuver/direction request signals. */
const MANEUVER_REQUEST_SIGNALS = [
  /\b(?:turn\s+(?:left|right|around)|go\s+(?:straight|left|right)|keep\s+(?:left|right)|continue\s+(?:straight|ahead))\b/i,
  /\b(?:next\s+(?:left|right|intersection|crossing|crosswalk))\b/i,
];

/** Generic query patterns we do not accept as a destination. */
const NON_DESTINATION_QUERY_PATTERNS = [
  /^\s*(?:there|here|this|that|it|something|somewhere|anywhere|someplace|some place)\s*$/i,
  /^\s*(?:some\s+|\w+\s+)?place\s*$/i,
  /^\s*\w+\s+(?:around|here|there)\s*$/i,
  /^[^\w]+$/,
];

const TRAILING_PUNCTUATION = /[.,;:!?\-–—]+$/;

function normalizeQuery(raw) {
  let q = String(raw || "").trim();
  q = q.replace(/\s+/g, " ");
  q = q.replace(/^["'‘’“”]+/, "").replace(/["'‘’“”]+$/, "");
  // Trailing politeness is wrapper language, never the destination
  // ("take me to hospital please", "... , please"). Strip it, with any
  // preceding comma, before punctuation normalization.
  q = q.replace(/[\s,]*\bplease\b[\s.,;:!?]*$/i, "").trim();
  q = q.replace(TRAILING_PUNCTUATION, "").trim();
  // A leading article or the "nearest" modifier left by a preamble
  // variant is wrapper language, not the destination
  // ("the nearest pharmacy" -> "pharmacy").
  q = q.replace(/^the\s+/i, "").trim();
  q = q.replace(/^nearest\s+/i, "").trim();
  // Fully-uppercase input ("TAKE ME TO HOSPITAL") is a casing artifact of
  // the utterance, not a stylized place name: normalize to lowercase.
  // Mixed-case names ("Starbucks", "Lakeside Hospital") are preserved.
  if (/^[A-Z0-9\s&.\-]+$/.test(q) && /[A-Z]/.test(q)) {
    q = q.toLowerCase();
  }
  return q;
}

function extractAfterPreamble(text) {
  for (const pattern of DESTINATION_PREAMBLE) {
    const m = text.match(pattern);
    if (!m) continue;

    let candidate;

    if (pattern === /^take\s+me\s+to\s+the\s+nearest\b/i) {
      candidate = text.slice(m[0].length).trim();
      if (!candidate) return null;
      return normalizeQuery(candidate);
    }

    if (pattern === /^find\s+(?:me\s+)?(?:a\s+|an\s+|the\s+)?/i) {
      candidate = text.slice(m[0].length).trim();
      if (!candidate) return null;
      return normalizeQuery(candidate);
    }

    candidate = text.slice(m[0].length).trim();
    if (!candidate) return null;

    const cleaned = candidate.replace(/^(?:the\s+|a\s+|an\s+)/i, "").trim();
    if (!cleaned) return null;
    return normalizeQuery(cleaned);
  }

  return null;
}

function extractSubjectDestination(text) {
  for (const pattern of SUBJECT_DESTINATION) {
    const m = text.match(pattern);
    if (!m) continue;
    const candidate = m[1] ? m[1].trim() : null;
    if (!candidate) return null;
    // Subject anchoring captures the rest of the sentence; an infinitive
    // residue ("to go there", "to go to the place") is a verb phrase,
    // not a destination. Reject deterministically.
    if (/^to\s/i.test(candidate)) return null;
    return normalizeQuery(candidate);
  }
  return null;
}

function isValidDestinationQuery(query) {
  if (!query) return false;
  if (query.length < 2) return false;

  const normalized = query.toLowerCase().replace(/\s+/g, " ");

  for (const pattern of NON_DESTINATION_QUERY_PATTERNS) {
    if (pattern.test(normalized)) return false;
  }

  return true;
}

function hasNonDestinationSignal(text) {
  for (const pattern of NON_DESTINATION_SIGNALS) {
    if (pattern.test(text)) return true;
  }
  return false;
}

function hasManeuverSignal(text) {
  for (const pattern of MANEUVER_REQUEST_SIGNALS) {
    if (pattern.test(text)) return true;
  }
  return false;
}

export function parseDestinationIntent(text) {
  if (text == null) return null;
  const raw = String(text);
  if (raw.trim().length === 0) return null;

  const normalizedText = raw.replace(/\s+/g, " ").trim();

  if (hasNonDestinationSignal(normalizedText)) return null;
  if (hasManeuverSignal(normalizedText)) return null;

  if (STRONG_NON_DESTINATION_WORDS.some((pattern) => pattern.test(normalizedText))) {
    return null;
  }

  let query = extractAfterPreamble(normalizedText);
  if (query && isValidDestinationQuery(query)) {
    return {
      type: DESTINATION_INTENT_TYPE,
      query,
    };
  }

  query = extractSubjectDestination(normalizedText);
  if (query && isValidDestinationQuery(query)) {
    return {
      type: DESTINATION_INTENT_TYPE,
      query,
    };
  }

  return null;
}
