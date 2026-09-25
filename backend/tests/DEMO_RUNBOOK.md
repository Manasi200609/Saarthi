# Sarthi Demo Runbook (truthful demonstration)

A script for demonstrating Sarthi to judges **without overstating what has
been verified**. Evidence state: see `VALIDATION_STATUS.md`.

## 1. Setup (before judges arrive)

```bash
npm install           # workspaces: frontend/ + backend/
npm run dev           # backend on :8787, frontend on :5173
```

Open `http://localhost:5173` in Chrome. Allow camera + microphone when
prompted (desktop Chrome works; a physical phone is NOT TESTED).

## 2. Know your mode — and say it out loud

The landing page footer states the pipeline mode explicitly, e.g.
`Pipeline: mock (mock) → mock (mock)`. The live view shows `media: mock` and
the `MOCK PERCEPTION · NOT A REAL CAMERA VIEW` badge.

- **Mock mode (default, no credentials):** scripted scenes exercise the full
  reasoning/safety pipeline. Say: *"This is the mock provider — it exercises
  the decision and safety logic, not real perception."*
- **Real mode (`backend/.env` configured):** health shows
  `cloudinary`/`groq`. Even then say: *"Live success-path validation is
  still in progress"* — having credentials configured is not the same as
  verified integration. Note: real-mode frames currently fail honestly (502)
  until the Cloudinary AI Content Analysis add-on is enabled; Groq reasoning
  is exercised through its live smoke check in `npm run test:live`.

Check honestly before the demo: `curl http://localhost:8787/api/health`.

## 3. What you can demonstrate (verified behaviors)

1. **Session lifecycle** — Start assistance → camera stream starts (HUD
   appears) → End → stream fully released. Repeatable without leaks.
2. **Camera-aware honesty** — cover the lens or point at darkness: the app
   warns *"The camera sees almost no light…"* instead of inventing a scene.
3. **Voice-first interaction** — tap-or-say commands ("What's ahead?", "Is
   the path clear?", "Find the entrance", "Read this sign", "Is anyone near
   me?"). Answers come from observed evidence or honest uncertainty.
4. **No-evidence honesty** — ask "What's ahead?" immediately after start
   (before any frame integrates): *"I can't confidently identify the path
   ahead."* It refuses to call an unseen path clear. This is a safety feature
   worth showing deliberately.
5. **Scripted safety decisions (mock)** — the mock scenes produce CRITICAL
   vehicle warnings, obstacle cautions, and deduped guidance — all through the
   deterministic safety gate the LLM cannot bypass.
6. **Stale-perception honesty** — pause frame flow, then ask: the system
   says its view is out of date rather than reusing old observations.
7. **Testable safety rails** — `npm run test:phase5` shows the engine
   rejecting "safe to cross" claims, invented distances, and unobserved
   hazards from an LLM stub.
8. **Failure honesty** — `npm run test:negative` shows real provider endpoints
   rejecting bad credentials (401/400) surfaced as errors, never silently
   swallowed.

## 4. Explaining the architecture accurately

- **Cloudinary** is the *eyes*: the frame is uploaded once and analyzed
  server-side via its detection/captioning/OCR add-ons. Detection classes are
  COCO — the camera cannot see stairs, kerbs, or potholes, and we say so.
- **Groq** is the *voice and phrasing*: it turns validated observations into
  natural, multilingual guidance (Llama 3.3 70B for text; Qwen 3.8 27B vision
  for "ask about the last frame") — but every message passes a deterministic
  safety gate that rejects unsafe claims before anything is spoken. The LLM
  can reword, never overrule.
- **The safety engine** owns the facts: stale/empty/low-confidence perception
  always produces uncertainty wording, never reassurance.

## 5. Mock-only scenarios (label them as such when shown)

- Vehicle CRITICAL warnings, obstacle cautions, guided detours (scripted mock
  scenes).
- All timing/dedup behavior demonstrations.
- Any "person detected" narrative (synthetic fixture).

## 6. Capabilities that remain unverified — say this if asked

- No successful live Groq request has been validated yet (the real-request
  smoke check is in `npm run test:live` and reports BLOCKED until
  `GROQ_API_KEY` is present).
- No successful live Cloudinary detection/captioning request has been
  validated (the account lacks the AI Content Analysis add-on).
- No real-image evaluation has been run.
- No physical Android device testing (rear camera, permission flow, hi/mr
  voices).
- Accessibility beyond keyboard/screen-reader basics is untested with real
  blind users.

## 7. Claims we must not make

Never say or imply any of the following, in any language, on slides, or in
answers to judges:

- ❌ "Sarthi detects every mobility hazard." — coco_v2 cannot see stairs,
  kerbs, potholes, or glass.
- ❌ "Sarthi guarantees safe navigation." — it is an assistive prototype.
- ❌ "Sarthi can safely tell users when to cross a road." — the engine is
  built to refuse exactly this.
- ❌ "The complete real Cloudinary-to-Groq pipeline has been verified." —
  success-path validation is pending: Cloudinary's detection add-on and a
  live Groq request are still unverified.
- ❌ "The application has passed physical Android testing." — NOT TESTED.
- ❌ "The app replaces a cane, guide dog, or human mobility support." — the
  landing page itself states it does not.

The honest one-line pitch: **"Sarthi is a voice-first, safety-first prototype
that demonstrates how an AI mobility companion must behave when it is unsure:
it says so — and it never calls a road safe."**
