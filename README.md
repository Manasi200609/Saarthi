# 🧭 Sarthi — Real-time, Multilingual AI Mobility Companion

> **You choose the destination. Sarthi figures out the way.**
Live Application Link : https://saarthi-frontend-neon.vercel.app/

Sarthi is an AI-powered mobility companion designed for **blind and visually impaired users**.

It combines **voice interaction, GPS, walking routes, computer vision, and AI reasoning** to understand both the user's journey and the environment around them — then provides relevant guidance through voice.

> **Assistive, not authoritative.** Sarthi is a research prototype and is not a replacement for a white cane, guide dog, or trained orientation & mobility instruction.

---

## ☁️ Cloudinary Integration

We wanted to use **Cloudinary in a different way** — not just for storing or transforming images, but as part of an AI pipeline that turns visual media into actionable navigation intelligence.

```text
Camera Frame
     ↓
Cloudinary AI Vision
     ↓
Visual Understanding
     ↓
Route & Safety Context
     ↓
Priority Filtering
     ↓
Voice Guidance

Sarthi uses Cloudinary AI Vision for targeted analysis of mobility-related visual information such as:

🪜 Stairs and steps
⚠️ Obstacles in the walking path
🕳️ Potholes and holes
↘️ Curbs and step-downs
🚪 Entrances and doorways

Cloudinary's visual output is combined with GPS, route context, and deterministic safety logic so Sarthi can prioritize what matters to the user.

✨ Key Features
🎙️ Voice-first interaction
📍 GPS & location awareness
🗺️ Walking route planning
👁️ Real-time computer vision
⚠️ Proactive hazard detection
🧠 Route-aware AI reasoning
🔄 Continuous navigation & adaptive guidance
🔊 Real-time voice guidance
🌐 English, Hindi & Marathi foundations
📱 Mobile-first PWA
🛠️ Tech Stack

Frontend: React 19, Vite, JavaScript, Leaflet
Backend: Node.js, Express
AI: Groq Vision + LLM reasoning
Cloudinary: AI Vision + media pipeline
Navigation: HeiGIT/OpenRouteService + Pelias
Voice: Web Speech API
Platform: PWA

🚀 How It Works
Voice Intent
     ↓
Destination Search
     ↓
Walking Route
     ↓
GPS + Camera
     ↓
Visual Perception
     ↓
Route-Aware Safety
     ↓
Voice Guidance
     ↓
Recheck & Adapt

For example, instead of simply saying:

"There are stairs ahead."

Sarthi considers the route and context to provide relevant guidance:

"Stop. Stairs ahead."

⚙️ Setup
npm install
npm run dev

Frontend: http://localhost:5173
Backend: http://localhost:8787

Copy .env.example to .env and configure the required API keys.

Never commit API keys or other secrets.

🎤 Try Sarthi

Start with:

"Start assistance"

Then try:

"What's ahead?"
"Find the nearest pharmacy."
"Find the entrance."
"Guide me."

Say "Stop assistance" to end the session.
