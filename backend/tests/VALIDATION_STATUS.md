# Sarthi Validation Status (evidence record)

**Last updated: end of Phase 11/12A.** This file records what has actually been
verified, using only these labels: `PASS` / `FAIL` / `BLOCKED` / `NOT TESTED`.
It is maintained by hand from real test runs — never edit it to claim a result
that was not observed.

## Summary of claims (read this first)

- Invalid credentials produced **real Cloudinary and Gemini rejection
  responses** (Cloudinary HTTP 401 "Unknown API key"; Gemini 400
  "API key not valid"). These establish **failure-path behavior only** — they
  are NOT successful live integration.
- **Phase 10A — first successful real Cloudinary upload verified**: with the
  developer's valid credentials, a plain (no add-on) upload to their cloud
  **SUCCEEDED** (real 200 response, diagnostic asset deleted afterwards).
  This proves authentication + upload path — **not** detection/captioning.
- **Cloudinary AI Content Analysis add-on is NOT subscribed** on the account:
  upload with `detection=coco_v2`/`captioning=cloudinary_ai` is rejected by the
  live API ("You don't have an active subscription for Cloudinary AI Content
  Analysis"). Real-mode frame analysis therefore fails honestly (502, no
  fabricated observation) until the add-on is enabled.
- **Gemini removed; provider switched to Groq.** Gemini previously returned
  HTTP 403 `PERMISSION_DENIED` / `API_KEY_SERVICE_BLOCKED` (the Generative
  Language API was not enabled for the key's project). The project now
  selects `REASONER_PROVIDER=groq`.
- **Phase 10B — successful live Groq requests verified (text + vision).**
  With the developer's configured key, real requests against
  `https://api.groq.com/openai/v1/chat/completions` succeeded: `parseIntent`
  (real Marathi utterance → `intent=FIND_OBJECT lang=mr`), `mobilityGuidance`
  (text-only world state → safety-gated uncertainty wording), and
  `answerAboutFrame` (base64 image → accurate description of the probe image).
  The originally configured text model `llama-3.3-70b-versatile` was **retired
  by Groq** (live HTTP 404 "model does not exist or you do not have access")
  and was replaced with **`openai/gpt-oss-120b`**, confirmed accessible via a
  real `GET /openai/v1/models` (HTTP 200) on the account. Vision model
  **`qwen/qwen3.8-27b`** is confirmed accessible on the account and one real
  vision request succeeded; a second run exceeded the previous 8 s shared
  timeout, so vision now has its own 20 s default (text stays 8 s).
  **Live image understanding has ONE successful observation (a synthetic
  solid-color probe image) — it is NOT a real-image evaluation.**
  All Groq adapter failure behavior (401/403/429/5xx/404/malformed/timeout) is
  additionally verified by hermetic unit tests with an injected fetch (no
  network) in `test:phase6`.
- **Two code defects were found and fixed in Phase 10A** (see below): granular
  Cloudinary credentials never reached the SDK ("Must supply api_key"), and
  object-shaped provider errors were logged as `[object Object]`.
- The perception test suite (`perception-set.mjs`) uses **synthetic fixtures**
  and is a pipeline-behavior check, **not a real-world benchmark**.
- **No real-image evaluation has been completed** (no image assets exist).
- **Desktop browser testing does not establish physical Android readiness.**
- **Phase 11/12A — Cloudinary-independent real perception path implemented and
  live-verified.** New `MEDIA_PROVIDER=groq-vision` sends frames directly to
  Groq's vision model (no Cloudinary AI Content Analysis needed; Cloudinary
  remains optional for storage/delivery). Capability probes against the real
  API verified: strict-JSON structured output (`response_format=json_object`),
  honest empty `objects[]` on a blank scene, and real-photo detections
  (person conf 0.95, bbox fractions in [0,1]). The complete pipeline was then
  verified END TO END with real providers: real photo → /api/frame →
  groq-vision → 4 detections → world state (path=obstructed) →
  SafetyPriorityEngine → speech decision ("Stop, person ahead at 2.6 meters"),
  `mock:false` throughout, 3.5 s round-trip. **This is one controlled probe
  image (a portrait), NOT a real-image mobility evaluation** — the evaluation
  set in `backend/tests/images/` remains BLOCKED. Known model limitations:
  coarse bboxes, occasional over-segmentation (absorbed conservatively by the
  confidence threshold and role-splitting).

## Test inventory

| Test | Result | Type | Evidence |
|---|---|---|---|
| Smoke (`test:smoke`) | PASS | Automated, mock | Full API loop against a live server |
| Phase 3 (`test:phase3`) | PASS | Automated, mock | 17/0 — frame validation, 502 propagation, no-evidence guards, no-frame ask refusal |
| Phase 4 (`test:phase4`) | PASS | Automated | 25/0 — PWA files + served assets |
| Phase 5 (`test:phase5`) | PASS | Automated, mock-only | 21/0 — safety gates; no real perception claimed |
| Phase 6 (`test:phase6`) | PASS | Automated, unit + mock-only | 49/0 — parser, config notices, timeout wrapper, URL helper, credential propagation, Groq adapter (24 checks), **Groq Vision media provider (8 checks: parser/clamps, honest failure states, typed 401/403/429/5xx/404, timeout, JSON-mode request shape, sceneConfidence degradation, selection + loud mock degradation)** |
| Perception (`test:perception`) | PASS | Automated, **synthetic fixtures** | 8/8 scenarios — pipeline behavior, not perception evidence |
| Live dry-run (`test:live`) | PASS (Groq) / FAIL (Cloudinary) / BLOCKED (Gemini) | Integration, **real credentials** | Groq: **3/3 real requests succeeded** (intent, guidance, vision) — latest run. Cloudinary core check **FAIL** — account lacks the **AI Content Analysis add-on** (live API rejection, reported precisely); OCR entitlement probed separately. Gemini **BLOCKED** (key removed during the Groq switch). **Superseded for perception by `MEDIA_PROVIDER=groq-vision` (Phase 11): end-to-end real perception verified separately.** |
| Live pipeline probe (`MEDIA_PROVIDER=groq-vision`) | PASS | Integration, **real providers** | Real photo → groq-vision → 4 detections → obstructed path → GUIDANCE speech decision; `mock:false`; 3.5 s. One controlled image — not a benchmark. |
| Negative-credential probe (`test:negative`) | PASS | **Real network, deliberately invalid credentials** | 4/0 — Cloudinary 401, Gemini 400; failure-path evidence only |
| Real-image evaluation (`test:images`) | BLOCKED | Integration | Exits 2 — no images in `backend/tests/images/`, no credentials |
| Production build (`npm run build`) | PASS | Automated | Vite build OK; secret scan of bundle: clean |
| Browser (desktop Chrome) | PASS | Manual | Camera start/stream/release, dark-frame gate, honest Q&A, End; a11y tree checked |
| Physical Android device | NOT TESTED | — | No device or HTTPS deployment available |

## What this means

1. **Failure paths are proven against the real provider endpoints.** The app
   surfaces typed provider errors (401/400/403) instead of crashing or fabricating
   observations.
2. **Upload success path is verified; analysis success path is not.** A real
   plain upload succeeded (Phase 10A). Detection/captioning awaits the AI
   Content Analysis add-on; Gemini awaits API enablement on the key's project.
3. Every spoken-wording guarantee tested so far (never "safe to cross", no
   invented distances/objects, uncertainty on stale/empty perception) was
   verified with **mock providers and stub reasoners only**.
4. Documentation (`PROVIDER_SETUP.md`, `REAL_IMAGE_PROTOCOL.md`,
   `DEMO_RUNBOOK.md`) explains how to convert BLOCKED/FAIL rows into evidence.

## Phase 10A defect record

| Defect | File | Fix | Regression |
|---|---|---|---|
| Granular `CLOUDINARY_*` env vars never reached the SDK — `config(true)` only parses `CLOUDINARY_URL`, so real mode always threw "Must supply api_key" | `backend/providers/cloudinaryMedia.js` (constructor now applies validated creds), `backend/providers/index.js` (passes `config.cloudinary` through) | Smallest change: explicit `cloudinary.config({...})` from validated config | `test:phase6` subprocess case: granular-only env → SDK configured |
| Object-shaped Cloudinary API errors logged/responded as `[object Object]` | `backend/index.js` (`errorMessage` helper; all 6 sites) | Extract `.message`/`.error`/`result.error` | Covered by live-dryrun + probes showing the real add-on message |

## Phase 11/12A changes

| Change | File | Notes |
|---|---|---|
| **Groq Vision media provider** (Cloudinary-independent perception) | `backend/providers/groqVisionMedia.js` (new) | Strict-JSON structured observation via the vision model; frame sent as base64 data URI; failures throw (honest 502); malformed model output → `detectionUnavailable`, never fabricated detections; `sceneConfidence<0.5` degrades the observation. Coarse-bbox limitation documented in-file. |
| Provider selection + config | `backend/providers/index.js`, `backend/config.js` | `MEDIA_PROVIDER=groq-vision` (explicit opt-in); missing key degrades to mock **with a visible notice**; never silently. |
| Scene-level degradation in observation building | `backend/index.js` (`toObservation`) | Uncertain model readings preserve uncertainty downstream. |
| Android reachability | `frontend/vite.config.js` (`host: true`), `backend/index.js` (health now reports bound port) | Phone on same Wi-Fi reaches the dev UI; camera/mic still require a secure context (see DEMO_RUNBOOK for adb-reverse / HTTPS options). |
| Device diagnostics | `frontend/src/App.jsx`, `frontend/src/components/Live.jsx` | World-state rail now shows active perception provider, reasoner, and last capture quality (ok/dark/obstructed/unusable) — honest values, failures visible. |
| `live-dryrun.mjs` used `config(true)` only → failed with "Must supply api_key" even with valid creds | `backend/tests/live-dryrun.mjs` | Same explicit granular config as the provider | Re-run with real creds → failure reason is now the add-on entitlement |
