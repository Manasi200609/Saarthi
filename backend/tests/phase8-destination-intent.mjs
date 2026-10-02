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
// 2b. Question forms + politeness wrappers (live Android regression)
// ---------------------------------------------------------------------------
// On a real device, "which is the nearest pharmacy to me" and "can you find
// me a hotel" fell through to the LLM FIND_OBJECT path and were answered
// with "I can't find that (...) in the current view." These forms must
// classify deterministically as destinations.
{
  assertDestination(
    parseDestinationIntent("which is the nearest pharmacy to me"),
    "pharmacy",
    "which is the nearest X to me",
  );
  assertDestination(
    parseDestinationIntent("Which is the nearest pharmacy to me?"),
    "pharmacy",
    "spoken question mark must not pollute the query",
  );
  assertDestination(
    parseDestinationIntent("Which is the nearest hotel?"),
    "hotel",
    "which is the nearest X",
  );
  assertDestination(
    parseDestinationIntent("where is the nearest hospital"),
    "hospital",
    "where is the nearest X",
  );
  assertDestination(
    parseDestinationIntent("nearest cafe"),
    "cafe",
    "bare nearest X",
  );
  assertDestination(
    parseDestinationIntent("can you find me a hotel"),
    "hotel",
    "can-you politeness wrapper",
  );
  assertDestination(
    parseDestinationIntent("could you please find me a restaurant"),
    "restaurant",
    "could-you-please wrapper",
  );
  assertDestination(
    parseDestinationIntent("Can you take me to the nearest pharmacy"),
    "pharmacy",
    "can-you + take me to the nearest",
  );

  // Anchored to "nearest": generic where/what questions stay non-destinations.
  assertNull(parseDestinationIntent("where am I?"), "where am I (question branch)");
  assertNull(parseDestinationIntent("nearest the road"), "nearest + strong non-destination");
  assertNull(parseDestinationIntent("nearest here"), "nearest + vague locator");
  assertNull(parseDestinationIntent("nearest somewhere"), "nearest + vague somewhere");
}

// ---------------------------------------------------------------------------
// 2c. General natural-language destination requests (no category table)
// ---------------------------------------------------------------------------
// The parser must extract the user's OWN words as the query for any
// reasonable real-world destination, without a hard-coded category list.
// Wrapper-language recognition is generic; the query is verbatim.
{
  assertDestination(
    parseDestinationIntent("which is the nearest pharmacy to me"),
    "pharmacy",
    "general: which is the nearest pharmacy to me",
  );
  assertDestination(
    parseDestinationIntent("where is the nearest flower shop"),
    "flower shop",
    "general: where is the nearest flower shop",
  );
  assertDestination(
    parseDestinationIntent("find the nearest bookstore"),
    "bookstore",
    "general: find the nearest bookstore",
  );
  assertDestination(
    parseDestinationIntent("can you find a hospital"),
    "hospital",
    "general: can you find a hospital",
  );
  assertDestination(
    parseDestinationIntent("take me to Starbucks"),
    "Starbucks",
    "general: take me to Starbucks (named place)",
  );
  assertDestination(
    parseDestinationIntent("I need a petrol pump"),
    "petrol pump",
    "general: I need a petrol pump",
  );
  assertDestination(
    parseDestinationIntent("find a grocery store"),
    "grocery store",
    "general: find a grocery store",
  );
  assertDestination(
    parseDestinationIntent("take me to Pune railway station"),
    "Pune railway station",
    "general: take me to Pune railway station (named place)",
  );
  assertDestination(
    parseDestinationIntent("find a temple"),
    "temple",
    "general: find a temple",
  );
  assertDestination(
    parseDestinationIntent("find McDonald's"),
    "McDonald's",
    "general: find McDonald's (named place)",
  );
  assertDestination(
    parseDestinationIntent("find a place to eat"),
    "place to eat",
    "general: find a place to eat",
  );
  assertDestination(
    parseDestinationIntent("I need to go to the railway station"),
    "railway station",
    "general: I need to go to the railway station",
  );
  assertDestination(
    parseDestinationIntent("I want to go to a specific named place"),
    "specific named place",
    "general: I want to go to a specific named place",
  );

  // Purchase/need questions WITHOUT "nearest" (previously fell through).
  assertDestination(
    parseDestinationIntent("where can I buy flowers"),
    "flowers",
    "general: where can I buy flowers",
  );
  assertDestination(
    parseDestinationIntent("where can I get coffee"),
    "coffee",
    "general: where can I get coffee",
  );
  assertDestination(
    parseDestinationIntent("where could I buy medicine"),
    "medicine",
    "general: where could I buy medicine",
  );
  assertDestination(
    parseDestinationIntent("can I get coffee"),
    "coffee",
    "general: can I get coffee",
  );
  assertDestination(
    parseDestinationIntent("can I buy some groceries"),
    "groceries",
    "general: can I buy some groceries",
  );
  assertDestination(
    parseDestinationIntent("need a hospital"),
    "hospital",
    "general: need a hospital (bare need fragment)",
  );

  // Existence questions qualify ONLY with a proximity qualifier...
  assertDestination(
    parseDestinationIntent("is there a pharmacy near me?"),
    "pharmacy",
    "general: is there a pharmacy near me",
  );
  assertDestination(
    parseDestinationIntent("is there a hospital nearby"),
    "hospital",
    "general: is there a hospital nearby",
  );
  assertDestination(
    parseDestinationIntent("are there any cafes nearby?"),
    "cafes",
    "general: are there any cafes nearby",
  );
  // ...including vehicle destination compounds that contain guard words.
  assertDestination(
    parseDestinationIntent("is there a bus stop near me"),
    "bus stop",
    "general: is there a bus stop near me (vehicle compound)",
  );
  assertDestination(
    parseDestinationIntent("is there a petrol pump nearby"),
    "petrol pump",
    "general: is there a petrol pump nearby (vehicle compound)",
  );

  // STT contraction noise must not break question recognition.
  assertDestination(
    parseDestinationIntent("where's the nearest pharmacy"),
    "pharmacy",
    "general: where's contraction",
  );
  assertDestination(
    parseDestinationIntent("wheres the nearest pharmacy"),
    "pharmacy",
    "general: wheres (apostrophe dropped by STT)",
  );
  assertDestination(
    parseDestinationIntent("whats the nearest cafe"),
    "cafe",
    "general: whats (apostrophe dropped by STT)",
  );
}

// ---------------------------------------------------------------------------
// 2d. Guards still hold for the new general question forms
// ---------------------------------------------------------------------------
// Perception questions — with or without proximity qualifiers — must never
// become destination searches, and maneuver requests must never either.
{
  assertNull(parseDestinationIntent("what is ahead?"), "guard: what is ahead");
  assertNull(parseDestinationIntent("are there stairs?"), "guard: are there stairs");
  assertNull(parseDestinationIntent("what do you see?"), "guard: what do you see");
  assertNull(
    parseDestinationIntent("are there any stairs near me?"),
    "guard: stairs near me is perception, not a place",
  );
  assertNull(
    parseDestinationIntent("is there a car coming near me"),
    "guard: car near me is a hazard report, not a destination",
  );
  assertNull(
    parseDestinationIntent("is there a crossing nearby"),
    "guard: crossing nearby is perception, not a venue",
  );
  assertNull(
    parseDestinationIntent("is there a door near me"),
    "guard: door near me is perception, not a venue",
  );
  assertNull(parseDestinationIntent("where am I?"), "guard: where am I");
  assertNull(parseDestinationIntent("take the next left"), "guard: maneuver next left");
  assertNull(parseDestinationIntent("go straight"), "guard: maneuver go straight");
  assertNull(parseDestinationIntent("turn right"), "guard: maneuver turn right");
  assertNull(
    parseDestinationIntent("navigate to the next left"),
    "guard: navigate to the next left is a maneuver",
  );
  assertNull(parseDestinationIntent("stop navigation"), "guard: stop navigation");
  assertNull(parseDestinationIntent("what's the time"), "guard: what's the time");
  assertNull(parseDestinationIntent("can you help me"), "guard: can you help me");
  assertNull(
    parseDestinationIntent("i want to go there"),
    "guard: vague there",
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
