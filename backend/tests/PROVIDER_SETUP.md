# Provider Setup Guide (Cloudinary + Groq/Gemini + groq-vision)

Configure real providers locally in five minutes. **Configuration alone does
not prove integration works** — after setup, run the validation commands below
and read the actual results.

> **Current selection: `REASONER_PROVIDER=groq`.** Gemini was blocked by
> `403 API_KEY_SERVICE_BLOCKED` (the Generative Language API is not enabled
> for its key's project), so the project switched to Groq. Gemini support
> remains in the codebase; only the selected provider changed.
>
> **Current media selection: `MEDIA_PROVIDER=groq-vision`.** The Cloudinary
> AI Content Analysis add-on is not subscribed on this account (detection,
> captioning and OCR are rejected by the API), so frame perception runs
> through **Groq vision** (`qwen/qwen3.8-27b`) instead — no Cloudinary
> add-on needed. Plain Cloudinary upload/delivery still works if you switch
> back, but OCR ("read this sign") only exists on the Cloudinary path.

## 1. Where the `.env` file belongs

```
backend/.env        ← create this file (never commit it)
```

`backend/config.js` loads `backend/.env` first, then the repo-root `.env`.
Either works; `backend/.env` is the conventional place. `.env` is already in
`.gitignore` — keep it that way.

## 2. Required variables (exact names from `backend/config.js`)

```ini
# Cloudinary (console.cloudinary.com → Dashboard → Product environment credentials)
CLOUDINARY_CLOUD_NAME=your-cloud-name
CLOUDINARY_API_KEY=your-api-key
CLOUDINARY_API_SECRET=your-api-secret

# Gemini (Google AI Studio → Get API key) — currently NOT the selected provider
GEMINI_API_KEY=your-gemini-key

# Groq (console.groq.com → API Keys) — CURRENT selection
GROQ_API_KEY=your-groq-key

# Provider selection (omit MEDIA_PROVIDER/REASONER_PROVIDER to stay in mock mode)
# media perception — pick ONE:
#   cloudinary   : upload + AI Content Analysis add-ons (detection/captioning/OCR).
#                  Needs CLOUDINARY_* creds AND the AI add-on subscribed.
#   groq-vision  : Cloudinary-independent perception via Groq vision model.
#                  Needs only GROQ_API_KEY (no Cloudinary add-on). OCR not available.
#   mock         : scripted scenes for tests/demos (default when omitted)
MEDIA_PROVIDER=groq-vision
REASONER_PROVIDER=groq

# Optional
# GEMINI_MODEL=gemini-2.5-flash            (Gemini default)
# GROQ_TEXT_MODEL=openai/gpt-oss-120b      (Groq text default; llama-3.3-70b-versatile was retired by Groq — live 404)
# GROQ_VISION_MODEL=qwen/qwen3.8-27b       (Groq vision default, used for ask-about-frame)
# PORT=8787
```

Rules:
- Put secrets **only** in `backend/.env` — never in `frontend/`, never in any
  source file, never pasted into chat. The frontend bundle never receives them
  (verified by the secret scan in every regression run).
- Never commit `.env`. If a secret ever lands in Git history, rotate it in the
  provider console.

## 3. Verify configuration

```bash
npm run start            # or: npm run dev:backend
curl http://localhost:8787/api/health
```

Reading the health response:

| `media` / `reasoner` | `notices` | Meaning |
|---|---|---|
| `mock` | `[]` | Mock mode by choice (no provider requested) — normal dev mode |
| `mock` | ≥1 entry | You requested a real provider but its credentials are missing — **degraded, loudly reported** |
| `cloudinary` / `groq` (or `gemini`) | `[]` | Real mode selected with credentials present |
| `groq-vision` / `groq` | `[]` | Groq-vision perception selected with `GROQ_API_KEY` present — no Cloudinary involvement |
| `mock` + notice mentioning `groq-vision` | ≥1 entry | `MEDIA_PROVIDER=groq-vision` requested but `GROQ_API_KEY` missing — degraded to mock, loudly reported (never silently) |

A boot with requested-but-missing credentials also prints the same notices to
the server log. Degradation is never silent.

## 4. Run validation

```bash
npm run test:live        # success-path integration checks
npm run test:negative    # failure-path probe (safe to run any time)
```

Interpreting results:

- **PASS** — the check actually ran against the live provider and its output
  passed validation. Only then may it be cited as evidence.
- **FAIL** — the provider was reachable but something real is wrong (bad
  credentials, unavailable add-on, malformed response). Fix before demoing.
- **BLOCKED** — the check did not run (missing credentials or assets). A
  BLOCKED result is never a pass and must be reported as BLOCKED.

`test:negative` uses deliberately invalid credentials against the real
endpoints; it proves failures surface honestly (401/400) and should always
PASS. It is **not** evidence of working integration.

## 4b. The `groq-vision` media provider (Cloudinary-independent perception)

`MEDIA_PROVIDER=groq-vision` sends each camera frame (base64 JPEG data-URI)
directly to the configured Groq vision model and asks for strict JSON:
objects (class/confidence/bbox 0–1), caption and sceneConfidence. It needs
**no Cloudinary credentials and no Cloudinary add-on** — only `GROQ_API_KEY`.

Behavior contract (implemented and hermetically tested, phase6 section G):

- Malformed or missing `objects` in the model response →
  `detectionUnavailable: true` — never fabricated detections; a valid empty
  array stays a valid empty observation (not an error).
- `sceneConfidence < 0.5` → the observation is marked degraded and the world
  state treats it as uncertain.
- Typed errors: auth (401/403), rate limit (429), server (5xx), request
  (404), timeout, and missing/too-short frame payload. Failures are returned
  honestly — there is **no silent fallback to mock** in real mode.
- No stored media assets; frames are transient request payloads.
- Vision model default `qwen/qwen3.8-27b`, 20 s timeout (override with
  `GROQ_VISION_MODEL`).

Verification status (honest): hermetically tested (49/0 in phase6) and one
controlled end-to-end live probe passed (`/api/frame` → detections → world
state → deterministic safety → spoken guidance). **Real-image mobility
evaluation and physical-device testing have NOT been done.** See
`VALIDATION_STATUS.md`.

Known limits: bounding boxes are coarse, the model can over-segment
(absorbed by the 0.35 confidence threshold and role-splitting), and unknown
object classes are ignored by world state. OCR ("read this sign") is only
available on the Cloudinary path.

## 5. Cloudinary add-ons

The implementation requests `coco_v2` (detection), `cloudinary_ai`
(captioning), and `adv_ocr` (OCR, only when the user asks to read a sign).
If your account lacks an add-on, the upload fails or returns no add-on data —
`parseCloudinaryResult()` reports that as `detectionUnavailable: true` (never
as a clear scene). Either enable the add-on for the account or accept and
communicate the degraded mode honestly; do not claim detections the account
cannot produce.

**Phase 10A status for this account:** the **AI Content Analysis add-on is
not subscribed**. Verified against the live API: a plain upload succeeds
(credentials valid), while an upload with `detection=coco_v2` fails with
"You don't have an active subscription for Cloudinary AI Content Analysis".
Enable the add-on from the Cloudinary console (Add-ons → AI Content Analysis)
before real-mode frame analysis can succeed.

## 6. Removing credentials afterwards

Delete `backend/.env` (or just the provider lines) and restart the backend.
Health returns to `mock/mock` with `notices: []`. For stronger hygiene, rotate
the API secret in the Cloudinary console and delete the Gemini key in AI
Studio when you are done testing.

## 7. If live checks still fail after correct setup

1. Re-run `curl http://localhost:8787/api/health` — is real mode actually
   selected?
2. `npm run test:negative` — confirms the network path and error surfacing.
3. Check the exact provider error text in the FAIL output (secrets are never
   printed; only classes and messages).
4. Record the outcome in `VALIDATION_STATUS.md` — whatever it is.

### Phase 10A: the two conditions currently failing on this machine

| Live error (masked) | Meaning | Fix (developer side) |
|---|---|---|
| `You don't have an active subscription for Cloudinary AI Content Analysis` | The cloud works (uploads succeed); the account lacks the detection/captioning add-on. | Cloudinary console → Add-ons → subscribe/enable **AI Content Analysis** for this cloud. |
| `403 PERMISSION_DENIED — API_KEY_SERVICE_BLOCKED` (Gemini) | The Gemini key authenticates, but the Generative Language API is not enabled for its project (or the key is restricted from this API). | Resolved by switching to `REASONER_PROVIDER=groq`. To use Gemini instead: enable the **Generative Language API** for the key's project, or create a new key without API restrictions. |
| `You don't have an active subscription for OCR Text Detection and Extraction` (separate probe) | The OCR add-on is also unsubscribed. | Only needed for the "read this sign" feature — enable the OCR add-on or accept that READ_SIGN returns `detectionUnavailable` honestly. |
