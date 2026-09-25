/**
 * Phase 3 focused checks — server-side frame validation and
 * mock-vs-real distinction. Pure request/response level; no browser needed.
 *
 * Usage: node backend/tests/phase3.mjs [baseUrl]
 */
const base = process.argv[2] ?? "http://localhost:8787";

let pass = 0;
let fail = 0;
function report(name, ok, detail) {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

const post = async (path, body) => {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};

// A real 1x1 JPEG in data-URI form (the exact client capture format).
const JPEG_DATA_URI =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a" +
  "HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAEC" +
  "AwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRo" +
  "lJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztL" +
  "W2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iiigD//2Q==";

const health = await fetch(`${base}/api/health`).then((r) => r.json());
report("health", health.ok === true);

const session = await post("/api/session", { language: "en" });
const sessionId = session.body?.sessionId;
report("session created", Boolean(sessionId));

// --- validation: rejected inputs -------------------------------------------
const badSession = await post("/api/frame", { sessionId: "sess_nonexistent", imageBase64: JPEG_DATA_URI });
report("unknown session rejected 400", badSession.status === 400);

const noImage = await post("/api/frame", { sessionId, imageBase64: "" });
report("empty image rejected 400", noImage.status === 400);

const notBase64 = await post("/api/frame", { sessionId, imageBase64: "not a base64 string!!!" });
report("non-base64 image rejected 400", notBase64.status === 400);

const tiny = await post("/api/frame", { sessionId, imageBase64: "QUJD" });
report("tiny payload rejected 400", tiny.status === 400);

const noBody = await fetch(`${base}/api/frame`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: "12",
});
report("non-object body rejected 400", noBody.status === 400);

const oversized = await post("/api/frame", { sessionId, imageBase64: "A".repeat(5 * 1024 * 1024) });
report("oversized image rejected 400", oversized.status === 400);

// --- validation: accepted input --------------------------------------------
const okFrame = await post("/api/frame", { sessionId, imageBase64: JPEG_DATA_URI });
report("valid data-URI frame accepted 200", okFrame.status === 200);
report(
  "result carries mock-vs-real metadata",
  typeof okFrame.body?.mock === "boolean" &&
    okFrame.body?.worldState != null &&
    okFrame.body?.decision != null,
);

const bareB64 = JPEG_DATA_URI.replace(/^data:[^,]*,/, "");
const okBare = await post("/api/frame", { sessionId, imageBase64: bareB64 });
report("bare base64 frame accepted 200", okBare.status === 200);

// --- no-evidence ask/intent guard (Phase 8) ---------------------------------
// A session with ZERO integrated frames must never answer "what's ahead?" or
// "anyone near me?" with a clearance claim — only sanctioned uncertainty.
const fresh = await post("/api/session", { language: "en" });
const freshId = fresh.body?.sessionId;
const askAhead = await post("/api/intent", { sessionId: freshId, utterance: "What's ahead?" });
report(
  "WHAT_AHEAD with no evidence -> uncertainty, never 'clear'",
  askAhead.body?.response != null &&
    !/clear|khali|rickama/i.test(askAhead.body.response) &&
    /can't confidently|nahi dekh|spasht/i.test(askAhead.body.response),
  askAhead.body?.response,
);
const askNear = await post("/api/intent", { sessionId: freshId, utterance: "Is anyone near me?" });
report(
  "IS_ANYONE_NEAR with no evidence -> uncertainty, never 'no one'",
  askNear.body?.response != null &&
    !/don't see anyone|nahi dekh raha/i.test(askNear.body.response),
  askNear.body?.response,
);
const askNoFrame = await post("/api/ask", { sessionId: freshId, question: "What do you see?" });
report(
  "/api/ask with no integrated frame -> honest refusal 409, no fabricated scene",
  askNoFrame.status === 409 &&
    /can't answer|hasn't produced/i.test(askNoFrame.body?.answer ?? "") &&
    !/door is visible/i.test(askNoFrame.body?.answer ?? ""),
  askNoFrame.body?.answer,
);
await fetch(`${base}/api/session/${freshId}`, { method: "DELETE" });

// --- provider-failure propagation (Phase 7) ---------------------------------
// The mock media provider throws on payloads whose base64 decodes to a
// "FAIL..." prefix ("RkFJTA==" + padding to pass the 100-char floor) —
// confirming a provider error surfaces as 502 and NEVER fabricates an
// observation. (In mock mode this exercises the error path; with real
// providers the same handler wraps analyseFrame failures.)
const failFrame = await post("/api/frame", {
  sessionId,
  imageBase64: "RkFJTA==" + "A".repeat(120),
});
report("provider failure -> 502, no fabricated observation", failFrame.status === 502);
report(
  "502 body names the failure without leaking the image",
  failFrame.body?.error === "perception provider failed" &&
    !JSON.stringify(failFrame.body).includes("/9j/"),
);

// --- cleanup ----------------------------------------------------------------
const del = await fetch(`${base}/api/session/${sessionId}`, { method: "DELETE" });
report("session deleted", del.status === 200);

console.log(`\nphase3: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
