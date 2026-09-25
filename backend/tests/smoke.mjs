/**
 * End-to-end smoke test against a running server (mock providers).
 * Usage: node backend/tests/smoke.mjs [baseUrl]
 */
const base = process.argv[2] ?? "http://localhost:8787";

const post = async (path, body) => {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path} → ${res.status}: ${await res.text()}`);
  return res.json();
};

const health = await fetch(`${base}/api/health`).then((r) => r.json());
console.log("health:", JSON.stringify(health));
if (!health.ok) throw new Error("health not ok");

const session = await post("/api/session", { language: "en" });
console.log("session:", JSON.stringify(session));

// 1x1 red JPEG (tiny valid image) — mock provider ignores content anyway.
const PIXEL_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a" +
  "HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIy" +
  "MjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIA" +
  "AhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQA" +
  "AAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3" +
  "ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWm" +
  "p6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEA" +
  "AwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSEx" +
  "BhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElK" +
  "U1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3" +
  "uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD3+iii" +
  "gD//2Q==";

let lastDecision = null;
for (let i = 0; i < 6; i++) {
  const result = await post("/api/frame", { sessionId: session.sessionId, imageBase64: PIXEL_JPEG_BASE64 });
  lastDecision = result;
  console.log(
    `frame ${i + 1}: path=${result.worldState.walkablePath.status} vehicles=${result.worldState.vehicles.length} ` +
      `obstacles=${result.worldState.obstacles.length} → [${result.decision.priority}] "${result.decision.message}" speak=${result.speak} mock=${result.mock}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 120));
}

if (!lastDecision?.worldState) throw new Error("no frame result");
if (lastDecision.worldState.vehicles.length === 0) throw new Error("expected scripted vehicles in early ticks");

// Marathi voice command (mock reasoner language detection + FIND_OBJECT).
const intentMr = await post("/api/intent", { sessionId: session.sessionId, utterance: "मला प्रवेशद्वार शोधून दे." });
console.log("intent(mr):", JSON.stringify(intentMr));

const ask = await post("/api/ask", { sessionId: session.sessionId, question: "What's near me?" });
console.log("ask:", JSON.stringify(ask));

const del = await fetch(`${base}/api/session/${session.sessionId}`, { method: "DELETE" });
console.log("delete session:", del.status, await del.text());

console.log("\nSMOKE OK");
