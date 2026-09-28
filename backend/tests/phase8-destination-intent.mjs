/** P3 — Destination intent extraction tests.

LABEL: UNIT + MOCKONLY. Fully hermetic: no LLM, no maps, no routing, no
places provider, no GPS, no network. Tests the deterministic destination-
intent parser only.

Usage: node backend/tests/phase8-destination-intent.mjs
*/

import {
  parseDestinationIntent,
  DESTINATION_INTENT_TYPE,
} from "../services/destinationIntent.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

function assertDestination(result, expectedQuery, detail = "") {
  const ok =
    result != null &&
    result.type === DESTINATION_INTENT_TYPE &&
    result.query === expectedQuery;
  report(`destination: "${expectedQuery}"`, ok, detail);
}

function assertNull(result, detail = "") {
  const ok = result == null;
  report(`null (no destination intent)`, ok, detail);
}

// ---------------------------------------------------------------------------
// 1. Valid destination requests
// ---------------------------------------------------------------------------
{
  assertDestination(
    parseDestinationIntent("Take me to the nearest pharmacy"),
    "pharmacy",
    "take me to the nearest pharmacy",
  );
  assertDestination(
    parseDestinationIntent("Take me to a hospital"),
    "hospital",
    "take me to a hospital",
  );
  assertDestination(
    parseDestinationIntent("Take me to Starbucks"),
    "Starbucks",
    "take me to Starbucks",
  );
  assertDestination(
    parseDestinationIntent("Navigate to the bank"),
    "bank",
    "navigate to the bank",
  );
  assertDestination(
    parseDestinationIntent("I want to go to the post office"),
    "post office",
    "i want to go to the post office",
  );
  assertDestination(
    parseDestinationIntent("Get me to the nearest cafe"),
    "cafe",
    "get me to the nearest cafe",
  );
  assertDestination(
    parseDestinationIntent("Find a pharmacy"),
    "pharmacy",
    "find a pharmacy",
  );
  assertDestination(
    parseDestinationIntent("Find Starbucks"),
    "Starbucks",
    "find Starbucks",
  );
  assertDestination(
    parseDestinationIntent("Find me the nearest gas station"),
    "gas station",
    "find me the nearest gas station",
  );
  assertDestination(
    parseDestinationIntent("Locate a grocery store"),
    "grocery store",
    "locate a grocery store",
  );
  assertDestination(
    parseDestinationIntent("I need the nearest hospital"),
    "hospital",
    "i need the nearest hospital",
  );
  assertDestination(
    parseDestinationIntent("I want the nearest pharmacy"),
    "pharmacy",
    "i want the nearest pharmacy",
  );
}

// ---------------------------------------------------------------------------
// 2. "Nearest" phrasing
// ---------------------------------------------------------------------------
{
  assertDestination(
    parseDestinationIntent("Take me to the nearest pharmacy"),
    "pharmacy",
    "nearest with take me to",
  );
  assertDestination(
    parseDestinationIntent("Navigate to the nearest gas station"),
    "gas station",
    "nearest with navigate to",
  );
  assertDestination(
    parseDestinationIntent("I need the nearest hospital"),
    "hospital",
    "nearest with i need",
  );
}

// ---------------------------------------------------------------------------
// 3. Named places
// ---------------------------------------------------------------------------
{
  assertDestination(
    parseDestinationIntent("Take me to Starbucks"),
    "Starbucks",
    "named place Starbucks",
  );
  assertDestination(
    parseDestinationIntent("Take me to Lakeside Hospital"),
    "Lakeside Hospital",
    "named place multiword",
  );
  assertDestination(
    parseDestinationIntent("Find the British Museum"),
    "British Museum",
    "named place the British Museum",
  );
}

// ---------------------------------------------------------------------------
// 4. Non-navigation utterances
// ---------------------------------------------------------------------------
{
  assertNull(
    parseDestinationIntent("Where am I?"),
    "where am I",
  );
  assertNull(
    parseDestinationIntent("Stop navigation"),
    "stop navigation",
  );
  assertNull(
    parseDestinationIntent("Tell me about this sign"),
    "tell me about this sign",
  );
  assertNull(
    parseDestinationIntent("Take the next left"),
    "take the next left",
  );
  assertNull(
    parseDestinationIntent("Is the path clear?"),
    "is the path clear",
  );
  assertNull(
    parseDestinationIntent("Help me navigate"),
    "help me navigate",
  );
  assertNull(
    parseDestinationIntent("Read this sign"),
    "read this sign",
  );
  assertNull(
    parseDestinationIntent("What's ahead?"),
    "what's ahead",
  );
  assertNull(
    parseDestinationIntent("Is anyone near me?"),
    "is anyone near me",
  );
  assertNull(
    parseDestinationIntent("Switch to Hindi"),
    "switch to hindi",
  );
}

// ---------------------------------------------------------------------------
// 5. Empty input
// ---------------------------------------------------------------------------
{
  assertNull(parseDestinationIntent(""), "empty string");
  assertNull(parseDestinationIntent("   "), "whitespace only");
  assertNull(parseDestinationIntent(null), "null input");
}

// ---------------------------------------------------------------------------
// 6. Whitespace / casing robustness
// ---------------------------------------------------------------------------
{
  assertDestination(
    parseDestinationIntent("  take   me  to   the  pharmacy  "),
    "pharmacy",
    "extra whitespace",
  );
  assertDestination(
    parseDestinationIntent("TAKE ME TO HOSPITAL"),
    "hospital",
    "uppercase",
  );
  assertDestination(
    parseDestinationIntent("take me to hospital please"),
    "hospital",
    "trailing please",
  );
  assertDestination(
    parseDestinationIntent("Take me to the nearest pharmacy, please"),
    "pharmacy",
    "trailing punctuation",
  );
}

// ---------------------------------------------------------------------------
// 7. Ambiguous / not-a-destination input
// ---------------------------------------------------------------------------
{
  assertNull(
    parseDestinationIntent("I want to go there"),
    "ambiguous there",
  );
  assertNull(
    parseDestinationIntent("Take me to the way"),
    "take me to the way",
  );
  assertNull(
    parseDestinationIntent("Take me to the road"),
    "take me to the road",
  );
  assertNull(
    parseDestinationIntent("I need to go to the place"),
    "i need to go to the place",
  );
  assertNull(
    parseDestinationIntent("Take me to somewhere"),
    "take me to somewhere",
  );
  assertNull(
    parseDestinationIntent("Go to here please"),
    "go to here please",
  );
}

// ---------------------------------------------------------------------------
// 8. Extraction correctness (no query mutation beyond normalization)
// ---------------------------------------------------------------------------
{
  const result = parseDestinationIntent("Take me to a hospital");
  if (result && result.type === DESTINATION_INTENT_TYPE) {
    report(
      "extraction returns validated query shape",
      result.query === "hospital" &&
        typeof result.query === "string" &&
        result.query.trim().length > 0,
      "shape",
    );
  } else {
    report("extraction returns validated query shape", false, "no result");
  }
}

// ---------------------------------------------------------------------------
// 9. Instructional phrases with "to" are NOT destinations
// ---------------------------------------------------------------------------
{
  assertNull(
    parseDestinationIntent("Turn left to the corner"),
    "turn left to the corner",
  );
  assertNull(
    parseDestinationIntent("Keep going to the end"),
    "keep going to the end",
  );
}

// ---------------------------------------------------------------------------
// SUMMARY
// ---------------------------------------------------------------------------
console.log(`\ndestination-intent: ${pass} passed, ${fail} failed  (mock-only)`);
process.exit(fail === 0 ? 0 : 1);
