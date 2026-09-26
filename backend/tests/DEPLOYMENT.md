# Sarthi Deployment (Vercel + Render)

Deployment configuration for the current architecture: **Vercel** serves the
static React/Vite frontend, **Render** runs the Node/Express API. Nothing in
the safety pipeline changes in deployment — same providers, same deterministic
safety engine, same honest failure behavior.

> **Status: NOT YET DEPLOYED.** Everything below is the prepared procedure.
> Do not describe the deployed app as working or verified until these steps
> have actually been executed and the outcomes recorded in
> `VALIDATION_STATUS.md`.

## 1. Local behavior (unchanged)

```bash
npm install
npm run dev        # backend :8787 (tsx watch), frontend :5173 (Vite)
```

- `VITE_API_BASE_URL` is unset locally → the frontend calls relative `/api/...`
  paths that ride the Vite proxy to `http://localhost:8787` (proxy target from
  `PORT`, default 8787).
- `FRONTEND_ORIGIN` is unset locally → the backend allow-lists
  `localhost`/`127.0.0.1` on any port only.
- Everything else (sessions, frame loop, safety engine, mock mode) behaves
  exactly as before. Phase4 is still run with a separate `vite preview` on
  port 4199 (`http://localhost:4199`).

## 2. Render — backend (exact settings)

Option A — Blueprint: after pushing the repo, Render → **New + → Blueprint**,
select the repo; `render.yaml` at the repo root defines the `sarthi-api`
service and prompts for the secret values. No other configuration needed.

Option B — manual: Render dashboard → **New + → Web Service**, connect the
repo, then set **exactly**:

| Setting | Value |
|---|---|
| Runtime | Node |
| Root Directory | `backend` |
| Build Command | `npm install` |
| Start Command | `npm start` |
| Health Check Path | `/api/health` |
| Node version | 22 (env var `NODE_VERSION=22`) |

Notes:
- `npm start` runs `tsx index.js` inside `backend/` with `backend/` as cwd —
  the same entry point used locally. It does NOT build or run the frontend.
- Render injects `PORT` automatically; `config.js` uses it (local default
  8787 is preserved when `PORT` is unset).
- The Express 5 + `cors` dependency set installs cleanly on Node 22.
- `import.meta.url`-based `.env` loading in `config.js` is cwd-independent;
  on Render there is no `.env` file, so all configuration comes from the
  dashboard env vars.

**Render environment variables:**

| Key | Value | Notes |
|---|---|---|
| `GROQ_API_KEY` | *secret — your Groq key* | Missing key → boot notice + `notices[]` in `/api/health`; providers degrade to mock **loudly, never silently** |
| `FRONTEND_ORIGIN` | `https://<vercel-app-url>` after the first Vercel deploy | Comma-separated list allowed; no trailing slash (trailing slash / `/api` suffix / letter case are normalized defensively, but set it exactly) |
| `MEDIA_PROVIDER` | `groq-vision` | Real perception via Groq vision; no Cloudinary add-on needed |
| `REASONER_PROVIDER` | `groq` | |
| `NODE_ENV` | `production` | |
| `NODE_VERSION` | `22` | |
| `GROQ_TEXT_MODEL` / `GROQ_VISION_MODEL` | optional overrides | Defaults: `openai/gpt-oss-120b` / `qwen/qwen3.8-27b` |
| `CLOUDINARY_*`, `GEMINI_API_KEY` | only if you re-enable those paths | AI Content Analysis/OCR add-ons remain unentitled on this account |

**Deploy order matters:** deploy the backend first (any URL works), then the
frontend; then set `FRONTEND_ORIGIN` on Render to the real Vercel URL and
redeploy the backend (CORS allow-list goes live).

## 3. Vercel — frontend (exact settings)

Vercel auto-detects Vite. Verify/set:

| Setting | Value |
|---|---|
| Root Directory | `frontend` |
| Framework Preset | Vite |
| Build Command | `npm run build` (runs inside `frontend/`) |
| Output Directory | `dist` |
| Install Command | `npm install` |
| Node version | 22 (`NODE_VERSION=22`) |

**Vercel environment variable (Production + Preview):**

| Key | Value | Notes |
|---|---|---|
| `VITE_API_BASE_URL` | `https://<render-backend-url>` | No trailing slash; a mistaken `/api` suffix is normalized away |

Because the app is a single-route SPA with no client router, deep links are
not an issue; Vercel's default static serving of `dist/` is sufficient, so
**no `vercel.json` is needed**. The production bundle never contains the dev
proxy — that exists only in `vite.config.js` `server` (dev server) config.

## 4. Environment variables — where each belongs

| Variable | Render (server-only) | Vercel (frontend, public) |
|---|---|---|
| `GROQ_API_KEY` | ✅ secret | ❌ never |
| `FRONTEND_ORIGIN` | ✅ | — |
| `MEDIA_PROVIDER`, `REASONER_PROVIDER` | ✅ | — |
| `GROQ_TEXT_MODEL`, `GROQ_VISION_MODEL` | ✅ optional | — |
| `CLOUDINARY_*`, `GEMINI_API_KEY` | ✅ optional | ❌ never |
| `PORT` | (Render injects) | — |
| `VITE_API_BASE_URL` | — | ✅ |
| Local `backend/.env` | ✅ (gitignored) | — |

Every `VITE_*` variable is compiled into the public JS bundle — never place a
secret behind a `VITE_` name. `.env` / `.env.*` are gitignored while
`.env.example` stays committed as the template.

## 5. Phone (Android) — deployed HTTPS URL

1. Open the Vercel URL in Chrome on the phone (HTTPS — camera/microphone
   secure-context requirement is satisfied by Vercel's TLS).
2. Grant camera + microphone when prompted (Chrome remembers per-origin).
3. Tap once before expecting speech — Android requires a user gesture before
   audio playback/autoplay is allowed.
4. Check the on-screen diagnostics rail: Perception should read `groq-vision`,
   Reasoner `groq`, and the last capture status `ok` — any `dark` /
   `obstructed` / `unusable` reading means the camera produced nothing
   usable, and the app will say so rather than invent a scene.
5. Record what actually happened (permissions, statuses, spoken output,
   errors) in `VALIDATION_STATUS.md` — physical-device results are still
   **NOT TESTED**.

## 6. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| API answers curl/health checks but the browser shows "blocked by CORS policy / No Access-Control-Allow-Origin", and the app shows a network error on session start | `FRONTEND_ORIGIN` not set (or mismatched) in the **Render environment** — CORS only affects browsers, so curl looks fine | Render dashboard → sarthi-api → Environment → add `FRONTEND_ORIGIN=https://<exact-vercel-origin>` (no trailing slash, no `/api`) → Save (auto-redeploys). A Render boot with the variable missing now also prints a loud notice at boot and in `/api/health.notices[]` |
| Every API call 404s | Wrong/nonexistent `VITE_API_BASE_URL`, or a double `/api/api` from a bad base | Set the base to the backend root (`https://<render-url>`, no `/api` suffix) and rebuild on Vercel |
| Calls hang then time out; Render logs show nothing | Backend asleep (free tier spins down) or crashed | First request after idle can take ~30–60 s; if persistent, check Render logs and the `/api/health` endpoint |
| Health shows `media: mock` + notice about `GROQ_API_KEY` | Key missing/empty in Render env | Add the key, redeploy; **do not demo in this state** — mock never silently pretends to be real perception |
| Health unreachable entirely | Wrong health path or service failed to boot | Render health check path must be `/api/health`; read boot logs for config notices |
| Camera prompt never appears | Not a secure context, or permissions blocked at browser/OS level | Confirm the URL is `https://` (adb reverse `http://localhost` also counts as secure); check Chrome site settings → Permissions |
| Camera permission granted but frames fail with `dark`/`obstructed` | Lens covered, darkness, or the quality gate rejecting a unusable image | Point at a lit scene; these statuses are the app being honest, not a bug |
| Microphone not recognized | Permission denied or wrong mic | Chrome site settings → Microphone → allow; check the phone's app permissions |
| "Safe to cross"-style promises | Should be impossible — the deterministic safety engine rejects them | If ever observed, capture it and stop the demo; that would be a safety defect to file |

## 7. What remains honestly BLOCKED / NOT TESTED

- The deployment itself (never executed by the agent): **NOT TESTED**.
- Physical Android testing against the deployed URL: **NOT TESTED**.
- Real-image mobility evaluation (`backend/tests/images/` empty): **BLOCKED**
  pending a controlled image set per `REAL_IMAGE_PROTOCOL.md`.
- Cloudinary AI Content Analysis / OCR add-ons: **BLOCKED** on account
  entitlement (groq-vision perception path does not need them).
