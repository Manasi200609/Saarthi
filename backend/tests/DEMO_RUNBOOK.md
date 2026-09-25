# Sarthi Demo Runbook (truthful demonstration)

A script for demonstrating Sarthi to judges **without overstating what has
been verified**. Evidence state: see `VALIDATION_STATUS.md`.

## 1. Setup (before judges arrive)

```bash
npm install           # workspaces: frontend/ + backend/
npm run dev           # backend on :8787, frontend on :5173
```

Open `http://localhost:5173` in Chrome. Allow camera + microphone when
prompted (desktop Chrome works; a physical phone is NOT TESTED — see
section 7 for how to run it on Android).

## 2. Know your mode — and say it out loud

The landing page footer states the pipeline mode explicitly, e.g.
`Pipeline: mock (mock) → mock (mock)`. The live view shows `media: mock` and
the `MOCK PERCEPTION · NOT A REAL CAMERA VIEW` badge.

- **Mock mode (default, no credentials):** scripted scenes exercise the full
  reasoning/safety pipeline. Say: *"This is the mock provider — it exercises
  the decision and safety logic, not real perception."*
- **Real mode — groq-vision (`MEDIA_PROVIDER=groq-vision`):** health shows
  `media: groq-vision`, `reasoner: groq`. Frames are perceived by the Groq
  vision model — no Cloudinary involvement, no add-on needed. Say: *"One
  controlled live probe passed end-to-end; real-image mobility evaluation
  and physical-device testing are still pending."*
- **Real mode — cloudinary (`MEDIA_PROVIDER=cloudinary`):** health shows
  `media: cloudinary`. Frames currently fail honestly (502) on this account
  until the Cloudinary AI Content Analysis add-on is subscribed; Groq
  reasoning is still exercised through its live checks.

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

- **Perception (groq-vision)** is the *eyes*: each frame goes to the Groq
  vision model (`qwen/qwen3.8-27b`), which must return strict JSON — objects
  with class/confidence/bbox, a caption, and sceneConfidence. Detection
  classes are COCO-like — the camera cannot see stairs, kerbs, or potholes,
  and we say so. (If `MEDIA_PROVIDER=cloudinary` is selected instead,
  Cloudinary's AI add-ons do the same job — but that entitlement is missing
  on this account, and OCR only exists on that path.)
- **Groq** is the *voice and phrasing*: it turns validated observations into
  natural, multilingual guidance (`openai/gpt-oss-120b` for text; Llama
  3.3 70B was retired by Groq) — but every message passes a deterministic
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

- Groq text reasoning is live-verified (intent parsing, mobility guidance
  through deterministic safety validation). Groq vision passed **one
  controlled end-to-end probe** (real photo → detections → world state →
  spoken guidance) — that is NOT a real-image mobility evaluation.
- No successful live Cloudinary detection/captioning request has been
  validated (the account lacks the AI Content Analysis add-on; OCR add-on
  also unsubscribed).
- No real-image evaluation has been run (`backend/tests/images/` is empty;
  protocol in `REAL_IMAGE_PROTOCOL.md`).
- No physical Android device testing (rear camera, permission flow, hi/mr
  voices) — section 7 is the procedure, unexecuted.
- Accessibility beyond keyboard/screen-reader basics is untested with real
  blind users.

## 7. Testing on a physical Android phone (NOT TESTED — audit run, not a demo)

Never present this as verified until it has actually been run on a phone.
Both devices on the same Wi-Fi; find the PC's LAN IP with `ipconfig`
(IPv4 Address, e.g. `192.168.1.20`). Camera and microphone require a
**secure context** on Chrome/Android — that drives the choice below.

**Option A — `adb reverse` (recommended, no certificates):** connect the
phone by USB with USB debugging enabled, then

```bash
adb reverse tcp:5173 tcp:5173
adb reverse tcp:8787 tcp:8787
```

Open `http://localhost:5173` in Chrome on the phone. `adb reverse` forwards
the phone's localhost ports to the PC, so the page IS a secure context and
permission prompts work. The Vite proxy still targets
`http://localhost:8787` inside the PC, so the backend needs no CORS or host
changes.

**Option B — same Wi-Fi over plain HTTP:** `npm run dev` prints a Network
URL (`http://<pc-lan-ip>:5173`; Vite is configured with `server.host: true`).
The UI and API work, but Chrome blocks camera/microphone on insecure
origins — the app will honestly report unusable camera input rather than
invent a scene. Allow Node.js through Windows Firewall if prompted.

**Option C — same Wi-Fi over HTTPS:** only if you need the camera on a
non-localhost URL. Create a locally trusted cert (mkcert) and add
`server.https` to `frontend/vite.config.js`, or use
`@vitejs/plugin-basic-ssl` and accept the certificate warning on the phone.
The proxy target can stay `http://localhost:8787` — the proxy runs inside
the Vite process on the PC, so the phone never talks to the backend
directly.

Phone-side checklist:

- Tap once before expecting speech — Android requires a user gesture before
  audio can start.
- Confirm the mode from the PC: `curl http://localhost:8787/api/health`
  should show `media: groq-vision`, `reasoner: groq`, `notices: []`.
- The live view shows the Perception / Reasoner provider names and the last
  frame-capture status (`ok` / `dark` / `obstructed` / `unusable`) — use
  these to diagnose, never to fake success.
- Record exactly what happens (permission prompts, capture statuses, spoken
  output, errors) in `VALIDATION_STATUS.md` — whatever the outcome is.

## 8. Claims we must not make

Never say or imply any of the following, in any language, on slides, or in
answers to judges:

- ❌ "Sarthi detects every mobility hazard." — coco_v2 cannot see stairs,
  kerbs, potholes, or glass.
- ❌ "Sarthi guarantees safe navigation." — it is an assistive prototype.
- ❌ "Sarthi can safely tell users when to cross a road." — the engine is
  built to refuse exactly this.
- ❌ "The complete real pipeline is verified end-to-end on real images and
  devices." — one controlled live probe passed with a synthetic probe photo;
  real-image evaluation and physical Android testing are still pending.
- ❌ "The application has passed physical Android testing." — NOT TESTED.
- ❌ "The app replaces a cane, guide dog, or human mobility support." — the
  landing page itself states it does not.

The honest one-line pitch: **"Sarthi is a voice-first, safety-first prototype
that demonstrates how an AI mobility companion must behave when it is unsure:
it says so — and it never calls a road safe."**
