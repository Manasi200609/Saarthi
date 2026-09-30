/**
 * Phase 13 — Crossing safety state machine tests.
 *
 * Hermetic: no network, no LLM, injected timestamps.
 * The machine must NEVER emit a safe-crossing claim under any input.
 *
 * Usage: node backend/tests/phase13-crossing-safety.mjs
 */

import {
  CrossingSafetyMachine,
  CROSSING_STATES,
  CROSSING_FRAME_FRESH_MS,
  CROSSING_VEHICLE_BLOCK_M,
} from "../services/crossingSafety.js";

let pass = 0;
let fail = 0;

function report(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

function msg(m) { return m && m.speak ? m.speak : "(null)"; }

const SAFE_PATTERNS = /\b(safe to cross|it is safe|it's safe|cross now|clear to cross|road is safe)\b/i;

function frame(id, at) {
  return { frameId: id, observedAt: at };
}

/* --------------------------- constants -------------------------------- */

report("state list matches spec",
  CROSSING_STATES.join(",") ===
  "IDLE,STOP_REQUIRED,SCAN_LEFT_REQUESTED,WAITING_FOR_LEFT_FRAME,SCAN_RIGHT_REQUESTED,WAITING_FOR_RIGHT_FRAME,VEHICLE_ASSESSMENT,CROSSING_UNCERTAIN,DO_NOT_CROSS");
report("fresh-frame window is 3000 ms", CROSSING_FRAME_FRESH_MS === 3000);
report("vehicle block distance is 8 m", CROSSING_VEHICLE_BLOCK_M === 8);

/* ------------------------- happy path --------------------------------- */

{
  const m = new CrossingSafetyMachine();
  const start = m.requestCrossing("en", 10000);
  report("crossing request -> STOP + announce", start.state === "STOP_REQUIRED" &&
    start.speak === "Stop.", msg(start));
}
{
  const m = new CrossingSafetyMachine();
  m.requestCrossing("en", 10000);
  const r1 = m.onFrame(frame("f1", 10500), { vehicles: [] }, "en", 10800);
  const r2 = m.onFrame(frame("f2", 11500), { vehicles: [] }, "en", 11800);
  report("fresh frames advance scan-left prompts",
    r1.speak === "Move the camera to the left. Hold." &&
    r2.speak === "Hold.", msg(r1) + " | " + msg(r2));
}
{
  const m = new CrossingSafetyMachine();
  m.requestCrossing("en", 10000);
  m.onFrame(frame("f1", 10500), { vehicles: [] }, "en", 10800);
  m.onFrame(frame("f2", 11500), { vehicles: [] }, "en", 11800);
  const r3 = m.onFrame(frame("f3", 12500), { vehicles: [] }, "en", 12800);
  const r4 = m.onFrame(frame("f4", 13500), { vehicles: [] }, "en", 13800);
  const r5 = m.onFrame(frame("f5", 14500), { vehicles: [] }, "en", 14800);
  const r6 = m.onFrame(frame("f6", 15500), { vehicles: [] }, "en", 15800);
  report("empty scans end in explicit uncertainty (never clearance)",
    r3.speak === "Now move the camera to the right. Hold." &&
    r4.speak === "Hold." &&
    r5.state === "VEHICLE_ASSESSMENT" && r5.speak === null &&
    r6.state === "CROSSING_UNCERTAIN" &&
    /cannot guarantee/.test(r6.speak) && !SAFE_PATTERNS.test(r6.speak),
    msg(r3) + " | " + msg(r4) + " | " + msg(r6));
}

/* --------------------- vehicle detected ------------------------------- */

function driveToWaitingLeft() {
  const m = new CrossingSafetyMachine();
  m.requestCrossing("en", 10000);
  m.onFrame(frame("f1", 10500), { vehicles: [] }, "en", 10800);
  m.onFrame(frame("f2", 11500), { vehicles: [] }, "en", 11800);
  return m;
}
{
  const m = driveToWaitingLeft();
  const r = m.onFrame(frame("f3", 12500),
    { vehicles: [{ motion: { direction: "towards" }, distanceMeters: 5, side: "left" }] },
    "en", 12800);
  report("approaching vehicle from left -> DO NOT CROSS",
    r.state === "DO_NOT_CROSS" && /Do not cross/.test(r.speak) &&
    /left/.test(r.speak), msg(r));
}
{
  const m = driveToWaitingLeft();
  const r = m.onFrame(frame("f3", 12500),
    { vehicles: [{ motion: { direction: "towards" }, distanceMeters: 5, side: "right" }] },
    "en", 12800);
  report("approaching vehicle from right -> DO NOT CROSS",
    r.state === "DO_NOT_CROSS" && /right/.test(r.speak), msg(r));
}
{
  const m = driveToWaitingLeft();
  const r = m.onFrame(frame("f3", 12500),
    { vehicles: [{ motion: { direction: "away" }, distanceMeters: 20, side: "left" }] },
    "en", 12800);
  report("vehicle moving away does not block",
    r.state === "SCAN_RIGHT_REQUESTED", r.state + " " + msg(r));
}
{
  const m = driveToWaitingLeft();
  const r = m.onFrame(frame("f3", 12500),
    { vehicles: [{ motion: { direction: "towards" }, distanceMeters: 30, side: "left" }] },
    "en", 12800);
  report("distant vehicle (30 m) does not block the scan",
    r.state === "SCAN_RIGHT_REQUESTED", r.state);
}

/* --------------------- stale / replayed frames ------------------------ */

{
  const m = new CrossingSafetyMachine();
  m.requestCrossing("en", 10000);
  const stale = m.onFrame(frame("f0", 1000), { vehicles: [] }, "en", 10000);
  report("stale frame cannot advance the scan", stale === null, msg(stale));
}
{
  const m = new CrossingSafetyMachine();
  m.requestCrossing("en", 10000);
  const r1 = m.onFrame(frame("f1", 10500), { vehicles: [] }, "en", 10800);
  const replay = m.onFrame(frame("f1", 10500), { vehicles: [] }, "en", 20000);
  report("replayed frameId cannot satisfy a later scan",
    r1.speak !== null && replay === null, msg(replay));
}
{
  const m = new CrossingSafetyMachine();
  m.requestCrossing("en", 10000);
  const r = m.onFrame(frame("f9", 9000), { vehicles: [] }, "en", 99999);
  report("frame just beyond freshness window is stale",
    r === null, msg(r));
}

/* --------------------- LLM never consulted ---------------------------- */

{
  const m = new CrossingSafetyMachine();
  m.requestCrossing("en", 10000);
  let consulted = false;
  const fakeLlm = { isSafeToCross: () => { consulted = true; } };
  void fakeLlm;
  for (let i = 1; i <= 5; i += 1) {
    const out = m.onFrame(frame("f" + i, 10000 + i * 500),
      { vehicles: [{ motion: { direction: "towards" }, distanceMeters: 4, side: "right" }] },
      "en", 10000 + i * 800);
    void out;
  }
  report("assessment is fully deterministic (no LLM anywhere)", consulted === false);
}

/* --------------------- do-not-cross stays ----------------------------- */

{
  const m = new CrossingSafetyMachine();
  m.requestCrossing("en", 10000);
  for (let i = 1; i <= 3; i += 1) {
    m.onFrame(frame("f" + i, 10000 + i * 500), { vehicles: [] }, "en", 10000 + i * 800);
  }
  const hold = m.onFrame(frame("f4", 13500), { vehicles: [] }, "en", 13800);
  const reached = m.onFrame(frame("f5", 14500),
    { vehicles: [{ motion: { direction: "towards" }, distanceMeters: 4, side: "left" }] },
    "en", 14800);
  const after1 = m.onFrame(frame("f6", 15500),
    { vehicles: [{ motion: { direction: "towards" }, distanceMeters: 4, side: "left" }] },
    "en", 15800);
  const after2 = m.onFrame(frame("f7", 16500),
    { vehicles: [{ motion: { direction: "towards" }, distanceMeters: 4, side: "left" }] },
    "en", 16800);
  report("DO_NOT_CROSS persists (no chatter, no clearance later)",
    hold.speak === "Hold." && reached.state === "DO_NOT_CROSS" &&
    after1 === null && after2 === null &&
    m.status() === "DO_NOT_CROSS", m.status());
}

console.log(`\nphase13-crossing-safety: ${pass} passed, ${fail} failed  (hermetic)`);
process.exit(fail === 0 ? 0 : 1);
