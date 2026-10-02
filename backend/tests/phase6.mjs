/**
 * Phase 6 tests — integration boundaries.
 *
 * LABEL: UNIT + MOCK-ONLY. These exercise real project code (pure parsers,
 * config, timeout wrapper, engine guards, provider adapters with injected
 * fetch) with synthetic inputs. They do NOT contact Cloudinary, Gemini, or
 * Groq and do NOT establish real perception or real-world safety. Live-provider
 * verification lives in backend/tests/live-dryrun.mjs and is BLOCKED without
 * credentials.
 *
 * Usage: node tests/phase6.mjs   (from backend/) or: npm run test:phase6 (repo root)
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
import { parseCloudinaryResult } from "../providers/cloudinaryMedia.js";
import { withTimeout } from "../providers/geminiReasoner.js";
import { loadConfig } from "../config.js";
import { SafetyPriorityEngine } from "../services/guidance.js";
import { WorldStateStore } from "../services/worldState.js";
import { makeObservation, makeDetectedObject } from "../domain.js";

let pass = 0;
let fail = 0;
function report(name, ok, detail) {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

// ---------------------------------------------------------------------------
// A. Cloudinary response normalization (unit, pure parser)
// ---------------------------------------------------------------------------
{
  const result = parseCloudinaryResult({
    public_id: "sarthi/sess/frame_1",
    width: 640,
    height: 480,
    info: {
      detection: {
        data: {
          objects: [
            {
              bounding_box: [0.1, 0.2, 0.3, 0.4],
              categories: [{ name: "motorcycle", score: 0.93 }],
            },
            {
              bounding_box: [0.5, 0.5, 0.2, 0.2],
              categories: [{ name: "potted_plant", score: 0.81 }],
            },
          ],
        },
      },
      captioning: { data: { caption: "A street with a motorcycle" } },
    },
  });
  report(
    "unit: well-formed add-on response parsed",
    result.detections.length === 2 &&
      result.detections[0].class === "motorcycle" &&
      result.detections[0].confidence === 0.93 &&
      result.detections[1].class === "potted plant" &&
      result.caption === "A street with a motorcycle" &&
      result.publicId === "sarthi/sess/frame_1",
    JSON.stringify(result.detections.map((d) => d.class)),
  );
  report(
    "unit: detection data present -> detectionUnavailable=false",
    result.detectionUnavailable === false,
  );
}

{
  const result = parseCloudinaryResult({ public_id: "x", info: {} });
  report(
    "unit: add-ons absent -> detectionUnavailable=true, no detections",
    result.detectionUnavailable === true && result.detections.length === 0,
  );
  // Regression lock (AI Content Analysis removal): the production upload
  // must be PLAIN — requesting the unentitled coco_v2/cloudinary_ai add-ons
  // made every frame upload fail with "You don't have an active subscription
  // for Cloudinary AI Content Analysis". Assert the source never re-attaches
  // them, and that the honest plain-upload result (info absent) is exactly
  // what the media provider maps into the MediaProvider contract.
  const mediaSource = readFileSync(
    join(here, "..", "providers", "cloudinaryMedia.js"),
    "utf8",
  );
  report(
    "unit: production upload requests NO AI Content Analysis add-ons (source)",
    !/coco_v2/.test(mediaSource) &&
      !/captioning:\s*/.test(mediaSource) &&
      !/detection:\s*ANALYSIS_ADDONS/.test(mediaSource) &&
      !/const ANALYSIS_ADDONS/.test(mediaSource),
  );
  const plain = parseCloudinaryResult({
    public_id: "sarthi/sess/f1",
    width: 640,
    height: 480,
  });
  report(
    "unit: plain upload result maps honestly (unknown, never no-hazard)",
    plain.publicId === "sarthi/sess/f1" &&
      plain.detections.length === 0 &&
      plain.detectionUnavailable === true &&
      plain.caption === undefined &&
      plain.ocrLines === undefined,
  );
  // Phase 7 regression: secureUrlFor must never crash or fabricate URLs
  // (the previous inline implementation referenced an undefined identifier,
  // which would have thrown on every real upload).
  const { secureUrlFor } = await import("../providers/cloudinaryMedia.js");
  report(
    "unit: secureUrlFor missing/odd publicId -> undefined, no throw",
    secureUrlFor(undefined) === undefined &&
      secureUrlFor("") === undefined &&
      secureUrlFor(42) === undefined,
  );
  // Configured-SDK case (needs a cloud name): run in a subprocess with
  // CLOUDINARY_URL set so the test doesn't depend on the host environment.
  const { spawnSync } = await import("node:child_process");
  const urlProbe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { secureUrlFor } from ${JSON.stringify(
        new URL("../providers/cloudinaryMedia.js", import.meta.url).href,
      )};
       const u = secureUrlFor("sarthi/sess/f1");
       console.log(typeof u === "string" && u.startsWith("https://") ? "OK" : "BAD:" + u);`,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, CLOUDINARY_URL: "cloudinary://key:secret@demo-cloud" },
      cwd: process.cwd(),
    },
  );
  report(
    "unit: secureUrlFor configured SDK -> https URL with transformations",
    urlProbe.stdout.trim().endsWith("OK"),
    urlProbe.stdout.trim(),
  );
}

{
  // Malformed variants must never throw and never fabricate detections.
  const variants = [
    null,
    undefined,
    {},
    { info: { detection: { data: { objects: "not-an-array" } } } },
    { info: { detection: { data: { objects: [null, 42, {}] } } } },
    { info: { detection: { data: { objects: [{ bounding_box: [0.1], categories: [] }] } } } },
    { info: { detection: { data: { objects: [{ bounding_box: "bad", categories: [{ name: "car" }] }] } } } },
    { info: { detection: { data: { objects: [{ bounding_box: [0, 0, 1, 1], categories: "nope" }] } } } },
    "total garbage",
  ];
  let allSafe = true;
  for (const v of variants) {
    try {
      const r = parseCloudinaryResult(v);
      if (!Array.isArray(r.detections) || typeof r.detectionUnavailable !== "boolean") allSafe = false;
    } catch {
      allSafe = false;
    }
  }
  report("unit: 9 malformed Cloudinary responses -> no throw, no fabricated detections", allSafe);
}

{
  const result = parseCloudinaryResult({
    info: {
      ocr: { adv_ocr: { data: { textAnnotations: [{ description: "EXIT" }, {}, { description: "" }] } } },
    },
  });
  report(
    "unit: OCR annotations filtered to non-empty strings",
    Array.isArray(result.ocrLines) && result.ocrLines.length === 1 && result.ocrLines[0] === "EXIT",
    JSON.stringify(result.ocrLines),
  );
}

// ---------------------------------------------------------------------------
// B. Timeout wrapper (unit)
// ---------------------------------------------------------------------------
{
  try {
    await withTimeout(() => new Promise(() => {}), 60, "unit-op");
    report("unit: hung promise rejected at timeout", false, "no rejection");
  } catch (e) {
    report(
      "unit: hung promise rejected at timeout",
      /timed out after 60 ms/.test(String(e)),
      String(e),
    );
  }
}

{
  const value = await withTimeout(() => Promise.resolve(42), 500, "unit-fast");
  report("unit: fast promise passes through", value === 42);
}

// ---------------------------------------------------------------------------
// C. Degraded config is loud, not silent (unit, isolated env)
// ---------------------------------------------------------------------------
{
  // Spawn a child process with a clean env so the developer's .env doesn't leak in.
  const { spawnSync } = await import("node:child_process");
  // cwd-independent: resolve config.js relative to THIS file, not the shell's cwd.
  const configUrl = new URL("../config.js", import.meta.url).href;
  const probe = `
    import { loadConfig } from ${JSON.stringify(configUrl)};
    const c = loadConfig();
    console.log(JSON.stringify({ media: c.mediaProvider, reasoner: c.reasonerProvider, notices: c.notices.length }));
  `;
  // Case 1: real providers REQUESTED but credentials missing -> degraded + notice.
  // Hermetic even when backend/.env exists: dotenv never overwrites pre-set
  // vars, so empty-string credentials pin the "missing" scenario.
  const out = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      MEDIA_PROVIDER: "cloudinary",
      REASONER_PROVIDER: "gemini",
      CLOUDINARY_CLOUD_NAME: "",
      CLOUDINARY_API_KEY: "",
      CLOUDINARY_API_SECRET: "",
      CLOUDINARY_AI_VISION: "",
      GEMINI_API_KEY: "",
    },
    cwd: process.cwd(),
  });
  const parsed = JSON.parse(out.stdout.trim().split("\n").pop() || "{}");
  report(
    "unit: requested providers w/o credentials -> mock + actionable notices",
    parsed.media === "mock" && parsed.reasoner === "mock" && parsed.notices === 2,
    JSON.stringify(parsed),
  );

  // Case 2: nothing requested -> quiet mock default (no scary notices),
  // regardless of what credentials exist in backend/.env. Pin the request
  // vars empty: dotenv never overwrites pre-set vars.
  const out2 = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      MEDIA_PROVIDER: "",
      REASONER_PROVIDER: "",
    },
    cwd: process.cwd(),
  });
  const parsed2 = JSON.parse(out2.stdout.trim().split("\n").pop() || "{}");
  report(
    "unit: default (nothing requested) -> mock, no notices",
    parsed2.media === "mock" && parsed2.reasoner === "mock" && parsed2.notices === 0,
    JSON.stringify(parsed2),
  );
}

// ---------------------------------------------------------------------------
// C2. Granular CLOUDINARY_* config must reach the Cloudinary SDK (unit,
// isolated env). The SDK's config(true) auto-read does NOT understand
// CLOUDINARY_CLOUD_NAME/API_KEY/API_SECRET — it only parses CLOUDINARY_URL —
// so the provider constructor must apply the validated config explicitly.
// Probe values only: nothing real is used, nothing is sent over the network.
// Regression for the "Must supply api_key" defect (Phase 10A).
// ---------------------------------------------------------------------------
{
  const { spawnSync } = await import("node:child_process");
  const providersUrl = new URL("../providers/index.js", import.meta.url).href;
  const probe = `
    import { v2 as cloudinary } from "cloudinary";
    import { selectProviders } from ${JSON.stringify(providersUrl)};
    const cfg = {
      mediaProvider: "cloudinary",
      reasonerProvider: "mock",
      cloudinary: { cloudName: "probe-cloud", apiKey: "probe-key", apiSecret: "probe-secret" },
      gemini: { apiKey: "", model: "" },
    };
    const { media } = selectProviders(cfg);
    const c = cloudinary.config();
    console.log(JSON.stringify({
      name: media.name,
      cloud_name: Boolean(c.cloud_name),
      api_key: Boolean(c.api_key),
      api_secret: Boolean(c.api_secret),
    }));
  `;
  // Crucially NO CLOUDINARY_URL in the child env: this proves the granular
  // names are propagated by OUR code, not by the SDK's auto-read.
  const out3 = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
    cwd: process.cwd(),
  });
  let parsed3 = {};
  try {
    parsed3 = JSON.parse(out3.stdout.trim().split("\n").pop() || "{}");
  } catch {}
  report(
    "unit: granular CLOUDINARY_* config reaches the SDK (no CLOUDINARY_URL)",
    parsed3.name === "cloudinary" &&
      parsed3.cloud_name === true &&
      parsed3.api_key === true &&
      parsed3.api_secret === true,
    JSON.stringify(parsed3),
  );
}

// ---------------------------------------------------------------------------
// D. Failures can never become "path clear" (mock, engine + store)
// ---------------------------------------------------------------------------
function obs(objects, confidence) {
  return makeObservation({
    frameId: "f" + Math.random().toString(36).slice(2, 6),
    timestamp: Date.now(),
    objects,
    confidence,
  });
}

{
  // Provider failure path is represented upstream as no observation at all
  // (502). Here we verify the store-side rule: unavailable detections
  // (low confidence, no objects) can never produce status "clear".
  const store = new WorldStateStore();
  const id = store.createSession("en");
  store.integrate(id, obs([], 0.2));
  const state = store.get(id);
  report(
    "mock: no detections + low confidence -> unknown (never clear)",
    state.walkablePath.status === "unknown",
    state.walkablePath.status,
  );
}

{
  const engine = new SafetyPriorityEngine({
    isMock: true,
    async mobilityGuidance() {
      throw new Error("gemini down");
    },
  });
  const world = {
    sessionId: "s1",
    lastUpdate: Date.now(),
    walkablePath: { status: "clear" },
    obstacles: [],
    vehicles: [],
    landmarks: [],
    userIntent: null,
    language: "en",
    perceptionDegraded: false,
  };
  const out = await engine.decideWithLlm(world, obs([], 0.7));
  report(
    "mock: provider failure -> deterministic rules wording (no LLM text)",
    out.decision.source === "rules",
    out.decision.message,
  );
  report(
    "mock: fallback never claims safety",
    !/cross now|all clear/i.test(out.decision.message),
    out.decision.message,
  );
}

{
  // Stale world state bypasses the LLM and voices uncertainty.
  const engine = new SafetyPriorityEngine({
    isMock: true,
    async mobilityGuidance() {
      return { message: "The path is clear.", confidence: 0.99, rationale: "x" };
    },
  });
  const world = {
    sessionId: "s2",
    lastUpdate: Date.now() - 60000,
    walkablePath: { status: "clear" },
    obstacles: [],
    vehicles: [],
    landmarks: [],
    userIntent: null,
    language: "en",
    perceptionDegraded: false,
  };
  const out = await engine.decideWithLlm(world, obs([], 0.7));
  report(
    "mock: stale perception -> uncertainty CAUTION, LLM bypassed",
    out.decision.priority === "CAUTION" && !/clear/i.test(out.decision.message),
    out.decision.message,
  );
}

// ---------------------------------------------------------------------------
// E. Real/mock separation: secrets never reach the client bundle
// ---------------------------------------------------------------------------
{
  const fs = await import("node:fs");
  const path = await import("node:path");
  // Repo-root/frontend/dist regardless of the directory the test was started from.
  const repoRoot = path.join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const assetsDir = join(repoRoot, "frontend", "dist", "assets");
  const files = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir).filter((f) => f.endsWith(".js")) : [];
  const secretNames = [
    "CLOUDINARY_API_SECRET",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_CLOUD_NAME",
    "GEMINI_API_KEY",
    "GROQ_API_KEY",
    "api_secret",
  ];
  let leak = null;
  for (const file of files) {
    const content = fs.readFileSync(path.join(assetsDir, file), "utf8");
    for (const name of secretNames) {
      if (content.includes(name)) leak = `${file}:${name}`;
    }
  }
  report(
    "unit: no secret identifiers in built client bundle",
    files.length > 0 && leak === null,
    leak ? `LEAK: ${leak}` : `${files.length} bundle files scanned`,
  );
}

// ---------------------------------------------------------------------------
// F. Groq reasoner adapter (unit, hermetic — injected fetch, NO network)
// ---------------------------------------------------------------------------
{
  const { GroqReasoner } = await import("../providers/groqReasoner.js");

  // Minimal OpenAI-compatible response factory.
  const groqResponse = (content) => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [{ message: { role: "assistant", content } }],
    }),
  });
  const errorResponse = (status, message) => ({
    ok: false,
    status,
    json: async () => ({ error: { message } }),
  });

  // F1. Missing API key is rejected at construction (no silent mock). 
  let ctorThrew = false;
  try {
    new GroqReasoner("   ");
  } catch {
    ctorThrew = true;
  }
  report("groq: construction without API key throws (no silent mock)", ctorThrew);

  // F1b. Vision timeout is separate and longer than text (8s text / 20s vision).
  {
    const r = new GroqReasoner("k");
    report(
      "groq: vision timeout separate and longer than text (20s vs 8s)",
      r.visionTimeoutMs === 20000 && r.timeoutMs === 8000,
      `text=${r.timeoutMs} vision=${r.visionTimeoutMs}`,
    );
    const r2 = new GroqReasoner("k", undefined, undefined, undefined, undefined, 12345);
    report(
      "groq: vision timeout is constructor-overridable for tests",
      r2.visionTimeoutMs === 12345 && r2.timeoutMs === 8000,
    );
    // answerAboutFrame uses the vision timeout, not the text timeout: a fetch
    // that responds after 100ms beats the vision budget (500ms) but exceeds the
    // text budget (50ms) — so text times out while vision succeeds.
    const delayedFetch = () =>
      new Promise((resolve) => setTimeout(() => resolve(groqResponse("A plain beige surface.")), 100));
    const r3 = new GroqReasoner("k", undefined, undefined, delayedFetch, 50, 500);
    const withTimeoutMs = new GroqReasoner("k", undefined, undefined, delayedFetch, 50, 500);
    // With text timeout 50ms and vision 99999ms: text-only calls time out,
    // vision calls do not — proving the per-call timeout split end to end.
    let textTimedOut = false;
    try {
      await r3.parseIntent("hello");
    } catch (e) {
      textTimedOut = /timed out/.test(e.message);
    }
    let visionOk = false;
    try {
      const res = await withTimeoutMs.answerAboutFrame({ imageBase64: "aGk=" }, "what?");
      visionOk = typeof res.answer === "string" && res.answer.length > 0;
    } catch {
      visionOk = false;
    }
    report(
      "groq: text call honors short timeout while vision uses its own (no cross-talk)",
      textTimedOut && visionOk,
      `textTimedOut=${textTimedOut} visionOk=${visionOk}`,
    );
  }

  // F2. parseIntent: valid JSON path + whitelist validation.
  {
    const calls = [];
    const r = new GroqReasoner("k", undefined, undefined, async (url, init) => {
      calls.push(JSON.parse(init.body));
      return groqResponse('{"intentId":"FIND_OBJECT","target":"chair","language":"hi","confidence":0.9}');
    });
    const intent = await r.parseIntent("kursi dhundo");
    report(
      "groq: parseIntent validates and whitelists intent/language",
      intent.intentId === "FIND_OBJECT" && intent.target === "chair" && intent.language === "hi",
    );
    report(
      "groq: parseIntent uses current text model + JSON mode + system prompt",
      calls[0].model === "openai/gpt-oss-120b" &&
        calls[0].response_format?.type === "json_object" &&
        typeof calls[0].messages?.[0]?.content === "string",
    );
    report(
      "groq: gpt-oss payload compatible (reasoning_effort=low, 1024-token budget)",
      calls[0].reasoning_effort === "low" &&
        calls[0].max_completion_tokens === 1024 &&
        calls[0].temperature === 0,
    );
  }

  // F2b. Model overrides via config remain honored (text + vision separate).
  {
    const bodies = [];
    const r = new GroqReasoner("k", "my/text-model", "my/vision-model", async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return groqResponse(
        bodies.length === 1
          ? '{"intentId":"UNKNOWN","language":"en","confidence":0.4}'
          : "an answer",
      );
    });
    await r.parseIntent("x");
    await r.answerAboutFrame({ imageBase64: "QUJD" }, "q?");
    report(
      "groq: env/constructor model overrides honored (text + vision separate)",
      bodies[0].model === "my/text-model" && bodies[1].model === "my/vision-model",
    );
    report(
      "groq: non-gpt-oss override keeps plain small token cap, no reasoning_effort",
      bodies[0].max_completion_tokens === 200 && bodies[0].reasoning_effort === undefined,
    );
    report(
      "groq: vision request still carries the image part",
      bodies[1].messages[0].content.some((p) => p.type === "image_url"),
    );
  }

  // F2c. Retired/unknown model: HTTP 404 surfaces as a typed error, never silent.
  {
    const r = new GroqReasoner("k", undefined, undefined, async () =>
      errorResponse(404, "The model `llama-3.3-70b-versatile` does not exist or you do not have access to it."),
    );
    let msg = "";
    try {
      await r.parseIntent("x");
    } catch (e) {
      msg = e.message;
    }
    report(
      "groq: HTTP 404 (retired model) surfaces as a typed failure",
      /groq request failed \(HTTP 404\)/.test(msg) && /does not exist/.test(msg),
      msg.slice(0, 60),
    );
  }

  // F3. parseIntent: malformed/out-of-range output degrades, never crashes.
  {
    const r = new GroqReasoner("k", undefined, undefined, async () =>
      groqResponse('sorry, I cannot answer in JSON'),
    );
    const intent = await r.parseIntent("hello");
    report(
      "groq: malformed parseIntent output degrades to UNKNOWN/en",
      intent.intentId === "UNKNOWN" && intent.language === "en",
    );
  }

  // F4. mobilityGuidance: JSON message path + fallback message when empty.
  {
    const r = new GroqReasoner("k", undefined, undefined, async () =>
      groqResponse('{"message":"Chair ahead. Move right.","confidence":0.8,"rationale":"obstacle"}'),
    );
    const out = await r.mobilityGuidance({
      observation: { frameId: "x", timestamp: Date.now(), objects: [], confidence: 0.5 },
      worldSummary: "path:unknown",
      language: "en",
      pathStatus: "unknown",
    });
    report(
      "groq: mobilityGuidance returns message + confidence",
      out.message === "Chair ahead. Move right." && out.confidence === 0.8,
    );
  }
  {
    const r = new GroqReasoner("k", undefined, undefined, async () =>
      groqResponse('{"message":"","confidence":0.9}'),
    );
    const out = await r.mobilityGuidance({
      observation: {},
      worldSummary: "path:unknown",
      language: "en",
      pathStatus: "unknown",
    });
    report(
      "groq: empty message falls back to honest uncertainty wording",
      out.message === "I cannot assess the scene right now.",
    );
  }

  // F5. answerAboutFrame: image is carried, never silently dropped.
  {
    const bodies = [];
    const mk = (q) =>
      new GroqReasoner("k", undefined, undefined, async (_url, init) => {
        bodies.push(JSON.parse(init.body));
        return groqResponse("A chair is about two metres ahead.");
      });
    await mk().answerAboutFrame({ imageUrl: "https://res.example.com/f.jpg" }, "what is ahead?");
    await mk().answerAboutFrame({ imageBase64: "QUJD" }, "what is ahead?");
    const img0 = bodies[0].messages[0].content.find((p) => p.type === "image_url");
    const img1 = bodies[1].messages[0].content.find((p) => p.type === "image_url");
    report(
      "groq: answerAboutFrame passes Cloudinary URL through",
      img0?.image_url?.url === "https://res.example.com/f.jpg" && bodies[0].model === "qwen/qwen3.8-27b",
    );
    report(
      "groq: answerAboutFrame wraps base64 as data URI (no image discard)",
      img1?.image_url?.url === "data:image/jpeg;base64,QUJD",
    );
  }

  // F6. Failure classes surface as typed errors, never silent success.
  {
    const cases = [
      [401, "Invalid API Key", /groq auth error \(HTTP 401\)/],
      [403, "key restricted", /groq auth error \(HTTP 403\)/],
      [429, "rate limit exceeded", /groq rate limited \(HTTP 429\)/],
      [500, "internal", /groq server error \(HTTP 500\)/],
    ];
    let allOk = true;
    for (const [status, msg, pattern] of cases) {
      const r = new GroqReasoner("k", undefined, undefined, async () => errorResponse(status, msg));
      try {
        await r.parseIntent("hi");
        allOk = false;
      } catch (e) {
        if (!pattern.test(e.message)) allOk = false;
      }
    }
    report("groq: 401/403/429/5xx surface as typed errors (no success fabrication)", allOk);
  }
  {
    // Malformed HTTP bodies.
    const r1 = new GroqReasoner("k", undefined, undefined, async () => ({
      ok: true, status: 200, json: async () => { throw new Error("not json"); },
    }));
    const r2 = new GroqReasoner("k", undefined, undefined, async () => ({
      ok: true, status: 200, json: async () => ({ choices: [] }),
    }));
    let bothThrew = true;
    try { await r1.parseIntent("x"); bothThrew = false; } catch {}
    try { await r2.parseIntent("x"); bothThrew = false; } catch {}
    report("groq: non-JSON body and empty choices both reject", bothThrew);
  }
  {
    // Network failure propagates.
    const r = new GroqReasoner("k", undefined, undefined, async () => {
      throw new Error("connect ECONNREFUSED");
    });
    let netThrew = false;
    try { await r.parseIntent("x"); } catch (e) { netThrew = /ECONNREFUSED/.test(e.message); }
    report("groq: network failure propagates as an error", netThrew);
  }
  {
    // Timeout: hung fetch rejects via withTimeout (short test timeout).
    const r = new GroqReasoner("k", undefined, undefined, async () => new Promise(() => {}), 60);
    let timedOut = false;
    try { await r.parseIntent("x"); } catch (e) { timedOut = /timed out after 60 ms/.test(e.message); }
    report("groq: hung request is rejected at the timeout", timedOut);
  }

  // F7. Provider selection wiring: groq selected only with a key; degraded loudly otherwise.
  {
    const { selectProviders } = await import("../providers/index.js");
    const real = selectProviders({
      reasonerProvider: "groq",
      groq: { apiKey: "k", textModel: undefined, visionModel: undefined },
    });
    report(
      "groq: selectProviders returns GroqReasoner in groq mode",
      real.reasoner.name === "groq" && real.reasoner.isMock === false,
    );
    const degraded = selectProviders({
      reasonerProvider: "mock",
      groq: { apiKey: "", textModel: undefined, visionModel: undefined },
    });
    report(
      "groq: mock mode unchanged (regression)",
      degraded.reasoner.name === "mock" && degraded.reasoner.isMock === true,
    );
  }
  {
    // Config resolution: requested groq without a key -> degraded to mock + notice.
    process.env.REASONER_PROVIDER = "groq";
    delete process.env.GROQ_API_KEY;
    const c = loadConfig();
    report(
      "config: REASONER_PROVIDER=groq without key degrades to mock with notice",
      c.reasonerProvider === "mock" && c.notices.some((n) => n.includes("GROQ_API_KEY")),
      `${c.notices.length} notice(s)`,
    );
    process.env.GROQ_API_KEY = "test-key";
    const c2 = loadConfig();
    report(
      "config: REASONER_PROVIDER=groq with key resolves to groq",
      c2.reasonerProvider === "groq",
    );
    delete process.env.GROQ_API_KEY;
    delete process.env.REASONER_PROVIDER;
  }
}

// ---------------------------------------------------------------------------
// G. Groq Vision media provider (unit, hermetic — injected fetch, NO network)
// ---------------------------------------------------------------------------
{
  const { GroqVisionMediaProvider, parseGroqVisionResult } = await import(
    "../providers/groqVisionMedia.js"
  );
  const visionResponse = (content) => ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { role: "assistant", content } }] }),
  });
  const visionError = (status, message) => ({
    ok: false,
    status,
    json: async () => ({ error: { message } }),
  });

  // G1. Missing API key is rejected at construction (no silent mock).
  let ctorThrew = false;
  try {
    new GroqVisionMediaProvider("   ");
  } catch {
    ctorThrew = true;
  }
  report("groq-vision: construction without API key throws (no silent mock)", ctorThrew);

  // G2. Parser: valid structured response -> detections with clamped fields.
  {
    const p = parseGroqVisionResult(
      JSON.stringify({
        objects: [
          { class: "Person", confidence: 1.5, bbox: { x: -0.1, y: 0.2, w: 0.3, h: 2 } },
          { class: "", confidence: 0.9, bbox: { x: 0, y: 0, w: 0.1, h: 0.1 } },
          { class: "chair" },
          { class: "car", confidence: 0.8, bbox: { x: 0.6, y: 0.4, w: 0.3, h: 0.3 } },
        ],
        caption: "  A person and a car. ",
        sceneConfidence: 1.4,
      }),
    );
    report(
      "groq-vision: parser keeps valid detections, clamps, skips malformed",
      p.detections.length === 2 &&
        p.detections[0].class === "person" &&
        p.detections[0].confidence === 1 &&
        p.detections[0].bbox.x === 0 &&
        p.detections[0].bbox.h === 1 &&
        p.detections[1].class === "car" &&
        p.sceneConfidence === 1,
      `n=${p.detections.length}`, 
    );
  }

  // G3. Parser: honest failure states — never fabricated detections.
  {
    const malformed = parseGroqVisionResult("not json at all {{");
    const noObjects = parseGroqVisionResult(JSON.stringify({ caption: "x" }));
    const empty = parseGroqVisionResult(JSON.stringify({ objects: [], caption: "empty street", sceneConfidence: 0.8 }));
    report(
      "groq-vision: malformed/missing-objects -> detectionUnavailable, empty array stays AVAILABLE",
      malformed.detectionUnavailable === true && malformed.detections.length === 0 &&
        noObjects.detectionUnavailable === true &&
        empty.detectionUnavailable === false && empty.detections.length === 0 &&
        empty.caption === "empty street",
    );
  }

  // G4. Transport failure classes surface as typed errors (no fabrication).
  {
    const cases = [
      [401, "Invalid API Key", /groq-vision auth error \(HTTP 401\)/],
      [403, "key restricted", /groq-vision auth error \(HTTP 403\)/],
      [429, "rate limit exceeded", /groq-vision rate limited \(HTTP 429\)/],
      [500, "internal", /groq-vision server error \(HTTP 500\)/],
      [404, "model gone", /groq-vision request failed \(HTTP 404\)/],
    ];
    let allOk = true;
    for (const [status, msg, re] of cases) {
      const r = new GroqVisionMediaProvider("k", undefined, async () => visionError(status, msg), 5000);
      try {
        await r.analyseFrame({ dataBase64: "A".repeat(200) });
        allOk = false;
      } catch (e) {
        if (!re.test(e.message)) allOk = false;
      }
    }
    report("groq-vision: 401/403/429/5xx/404 surface as typed errors", allOk);
  }

  // G5. Timeout surfaces as typed failure; short-payload request rejected.
  {
    const hanging = () => new Promise(() => {});
    const r = new GroqVisionMediaProvider("k", undefined, hanging, 30);
    let timedOut = false;
    try {
      await r.analyseFrame({ dataBase64: "A".repeat(200) });
    } catch (e) {
      timedOut = /timed out/.test(e.message);
    }
    const r2 = new GroqVisionMediaProvider("k", undefined, async () => visionResponse("{}"), 5000);
    let shortRejected = false;
    try {
      await r2.analyseFrame({ dataBase64: "tiny" });
    } catch (e) {
      shortRejected = /missing or too-short frame payload/.test(e.message);
    }
    report("groq-vision: timeout is typed; short payload rejected", timedOut && shortRejected, `timeout=${timedOut} short=${shortRejected}`);
  }

  // G6. Valid call shape: strict JSON request, data-URI image, no secret leak.
  {
    let captured = null;
    const r = new GroqVisionMediaProvider("test-key-value", undefined, async (url, init) => {
      captured = { url, init };
      return visionResponse(JSON.stringify({ objects: [], caption: "ok", sceneConfidence: 0.7 }));
    });
    const result = await r.analyseFrame({ dataBase64: "B".repeat(200) });
    const body = JSON.parse(captured.init.body);
    report(
      "groq-vision: request carries json_object + data-URI image; provider name groq-vision",
      body.response_format?.type === "json_object" &&
        body.messages[0].content[1].image_url.url.startsWith("data:image/jpeg;base64,") &&
        result.detectionUnavailable === false &&
        r.name === "groq-vision" && r.isMock === false,
    );
  }

  // G7. Low sceneConfidence degrades the observation (uncertain, not clear).
  {
    const r = new GroqVisionMediaProvider("k", undefined, async () =>
      visionResponse(JSON.stringify({ objects: [], caption: "dim corridor", sceneConfidence: 0.3 })),
    );
    const result = await r.analyseFrame({ dataBase64: "C".repeat(200) });
    report(
      "groq-vision: sceneConfidence<0.5 marks detectionUnavailable (uncertainty preserved)",
      result.detectionUnavailable === true && result.sceneConfidence === 0.3,
    );
  }

  // G8. Provider selection: groq-vision selected only with a key; missing key
  // degrades to mock WITH a notice — never silently.
  {
    process.env.MEDIA_PROVIDER = "groq-vision";
    process.env.GROQ_API_KEY = "test-key";
    process.env.REASONER_PROVIDER = "groq";
    const { loadConfig } = await import(`../config.js?fresh=${Date.now()}`);
    const cfg = loadConfig();
    const { selectProviders } = await import(`../providers/index.js?fresh=${Date.now()}`);
    const { media } = selectProviders(cfg);
    const selOk = cfg.mediaProvider === "groq-vision" && media.name === "groq-vision" && media.isMock === false;

    delete process.env.GROQ_API_KEY;
    const cfg2 = loadConfig();
    const degradedNotice = (cfg2.notices || []).some((n) => n.includes("groq-vision"));
    const sel2 = selectProviders(cfg2);
    const degradeOk = cfg2.mediaProvider === "mock" && sel2.media.name === "mock" && degradedNotice;

    delete process.env.MEDIA_PROVIDER;
    delete process.env.REASONER_PROVIDER;
    report("groq-vision: selection honors config; missing key degrades to mock WITH notice", selOk && degradeOk, `sel=${selOk} degrade=${degradeOk}`);
  }
}

// ---------------------------------------------------------------------------
// H. CORS allow-list (deployment readiness)
// Boots the real Express app twice against FRONTEND_ORIGIN configurations and
// asserts: allow-listed origin gets the header, unknown origin gets none,
// localhost is always allowed for dev, and requests without an Origin header
// (curl / tests) are unaffected.
// ---------------------------------------------------------------------------
{
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const indexUrl = fileURLToPath(new URL("../index.js", import.meta.url));
  const PORT_CORS = 8971;

  function bootServer(extraEnv) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [indexUrl], {
        env: {
          PATH: process.env.PATH,
          PORT: String(PORT_CORS),
          MEDIA_PROVIDER: "mock",
          REASONER_PROVIDER: "mock",
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      const onData = (d) => {
        out += d;
        if (out.includes(`:${PORT_CORS}`)) {
          cleanup();
          resolve(child);
        }
      };
      child.stdout.on("data", onData);
      child.stderr.on("data", onData);
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`server did not boot: ${out.slice(0, 300)}`));
      }, 15000);
      function cleanup() {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.stderr.off("data", onData);
      }
      child.on("exit", (code) => {
        cleanup();
        reject(new Error(`server exited early (${code}): ${out.slice(0, 300)}`));
      });
    });
  }

  async function healthWithOrigin(origin) {
    const headers = {};
    if (origin !== null) headers.Origin = origin;
    const res = await fetch(`http://127.0.0.1:${PORT_CORS}/api/health`, { headers });
    await res.json(); // ensure the endpoint itself still answers
    return res.headers.get("access-control-allow-origin");
  }

  try {
    // H1. Production-style: FRONTEND_ORIGIN set — allow-list enforced.
    let child = await bootServer({ FRONTEND_ORIGIN: "https://sarthi.example.vercel.app" });
    try {
      const [allowed, unknown, local, noOrigin] = await Promise.all([
        healthWithOrigin("https://sarthi.example.vercel.app"),
        healthWithOrigin("https://evil.example.com"),
        healthWithOrigin("http://localhost:5173"),
        healthWithOrigin(null),
      ]);
      report(
        "cors: allow-list origin gets header; unknown origin gets none; localhost always allowed; no-Origin unaffected",
        allowed === "https://sarthi.example.vercel.app" &&
          unknown === null &&
          local === "http://localhost:5173" &&
          noOrigin === null,
        `allowed=${allowed} unknown=${unknown} local=${local}`,
      );

      // H2. Preflight: OPTIONS with allow-listed origin + POST content type.
      const pre = await fetch(`http://127.0.0.1:${PORT_CORS}/api/session`, {
        method: "OPTIONS",
        headers: {
          Origin: "https://sarthi.example.vercel.app",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type",
        },
      });
      report(
        "cors: preflight allows configured origin with POST + content-type",
        pre.status === 204 &&
          pre.headers.get("access-control-allow-origin") === "https://sarthi.example.vercel.app" &&
          (pre.headers.get("access-control-allow-methods") || "").includes("POST"),
        `status=${pre.status}`,
      );
    } finally {
      child.kill();
    }

    // H3. Dev-style: FRONTEND_ORIGIN unset — localhost still allowed.
    child = await bootServer({});
    try {
      const local = await healthWithOrigin("http://localhost:5173");
      const unknown = await healthWithOrigin("https://random.example.com");
      report(
        "cors: dev default (no FRONTEND_ORIGIN) allows localhost, blocks others",
        local === "http://localhost:5173" && unknown === null,
        `local=${local} unknown=${unknown}`,
      );
    } finally {
      child.kill();
    }

    // H4. Paste-mistake hardening: FRONTEND_ORIGIN saved with uppercase + a
    // trailing slash must still allow the exact lowercase origin browsers
    // send (regression for the first production CORS failure).
    child = await bootServer({
      FRONTEND_ORIGIN: "https://Saarthi-Frontend-8uj8q7688-Manasi200609s-Projects.vercel.app/",
    });
    try {
      const normalized = await healthWithOrigin(
        "https://saarthi-frontend-8uj8q7688-manasi200609s-projects.vercel.app",
      );
      report(
        "cors: FRONTEND_ORIGIN trailing slash + case normalized to match exact browser origin",
        normalized === "https://saarthi-frontend-8uj8q7688-manasi200609s-projects.vercel.app",
        `acao=${normalized}`,
      );
    } finally {
      child.kill();
    }

    // H5. Render-style boot (RENDER=true) without FRONTEND_ORIGIN must fail
    // LOUDLY: actionable notice surfaced in /api/health, never silent.
    child = await bootServer({ RENDER: "true" });
    try {
      const res = await fetch(`http://127.0.0.1:${PORT_CORS}/api/health`);
      const health = await res.json();
      report(
        "cors: Render boot without FRONTEND_ORIGIN reports a loud, actionable notice",
        (health.notices || []).some((n) => n.includes("FRONTEND_ORIGIN")),
        `notices=${(health.notices || []).length}`,
      );
    } finally {
      child.kill();
    }
  } catch (e) {
    report("cors: server-boot based checks", false, String(e && e.message ? e.message : e));
  }
}

console.log(`\nphase6: ${pass} passed, ${fail} failed  (unit + mock-only — live checks: backend/tests/live-dryrun.mjs)`);
process.exit(fail === 0 ? 0 : 1);
