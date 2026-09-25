# Sarthi — Real-time, Multilingual AI Mobility Companion

> **Assistive, not authoritative.** Sarthi is a research prototype for the HackIndia ×
> Cloudinary "Pixels to Products" AI Hackathon 2026. It is **not** a replacement for a
> white cane, a guide dog, or trained orientation & mobility instruction.

**PERCEIVE → UNDERSTAND → REASON → PRIORITIZE → GUIDE → RECHECK**

The camera observes the surroundings. Cloudinary stores and analyses every frame (object
detection + AI captioning add-ons). A deterministic safety rule engine reacts instantly
to hazards; Gemini reasons about scene semantics and the user's intent in their own
language (English / Hindi / Marathi). Only priority-filtered guidance is spoken aloud.

## Project structure

```
frontend/            React 19 + JSX + Vite PWA (mobile-first)
  public/            manifest.webmanifest, sw.js, icons/
  src/
    components/      Landing.jsx, Live.jsx (views)
    services/        camera.js, speech.js, api.js
    hooks/           useSpeech.js
    App.jsx main.jsx styles.css
backend/             Node.js + Express API
  providers/         cloudinaryMedia, geminiReasoner, mockMedia, mockReasoner, prompts
  services/          worldState.js, guidance.js (deterministic safety engine)
  tests/             smoke, phase3–6, perception-set, live-dryrun, make-icons
  config.js index.js domain.js types.js
shared/              languages.js — single source of truth for the language
                     contract, imported by BOTH frontend and backend (kept at the
                     root deliberately to avoid duplicating domain definitions)
```

## Providers (pluggable)

| Capability | Real | Mock |
|---|---|---|
| Media pipeline | Cloudinary (signed upload, `detection:coco_v2`, `captioning:cloudinary_ai`, `ocr:adv_ocr`) | `MEDIA_PROVIDER=mock` |
| Reasoner | Gemini (`@google/genai`) | `REASONER_PROVIDER=mock` |
| Speech | Web Speech API (browser; hi-IN / mr-IN) | — |

Missing or invalid credentials degrade to mock mode **loudly**: the reason is printed
at boot and returned in `/api/health.notices`, and the UI badges mock perception as
"MOCK PERCEPTION". Real mode is requested explicitly via the `MEDIA_PROVIDER` /
`REASONER_PROVIDER` env vars. Mock providers never run unless selected or degraded.

## Setup & run

```bash
npm install                  # installs frontend/ + backend/ via npm workspaces
npm run dev                  # backend http://localhost:8787 · frontend http://localhost:5173
```

Individually:

```bash
npm run dev:backend          # or: cd backend && npm run dev
npm run dev:frontend         # or: cd frontend && npm run dev
```

Production:

```bash
npm run build                # frontend production build → frontend/dist
npm start                    # backend on :8787
```

Configuration: copy `.env.example` → `.env` (repo root) or `backend/.env`, then fill in
`CLOUDINARY_*` and/or `GEMINI_API_KEY`. Both locations are read; `backend/.env` wins.

## Tests

With the backend running (`npm run dev:backend`):

```bash
npm run test:smoke           # end-to-end mock-mode API loop
npm run test:phase3          # frame validation + mock/real metadata
npm run test:phase4          # PWA manifest/SW/icons (pass the preview URL for served checks)
npm run test:phase5          # reasoning-engine safety gates (mock-only)
npm run test:phase6          # provider integration boundaries (unit + mock-only)
npm run test:perception      # synthetic perception scenarios (mock-only)
npm run test:live            # REAL-provider dry-run — BLOCKED without credentials
```

Voice: say **"Start assistance"** or tap Start. Then: *"What's ahead?", "Find the
entrance", "Read this sign", "Is the path clear?", "Guide me"*. Say **"Stop
assistance"** to end the session.
