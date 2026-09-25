import { LANGUAGES, languageConfigFor } from "../../../shared/languages.js";

// ---------------------------------------------------------------------------
// Landing
// ---------------------------------------------------------------------------
export function Landing(props) {
  return (
    <div className="landing">
      <div className="kicker">
        AI MOBILITY COMPANION · HACKINDIA × CLOUDINARY 2026
      </div>
      <h1>
        The city,{" "}
        <span className="accent">spoken</span>
        <br />
        to you.
      </h1>
      <p className="lede">
        Sarthi watches the path ahead, understands what matters for your
        safety, and tells you — out loud, in your language. Voice-first: no
        screen needed to start.
      </p>

      <div className="actions">
        <button
          className="btn-primary"
          onClick={props.onStart}
          disabled={props.phase === "starting"}
        >
          {props.phase === "starting" ? "Starting…" : "Start assistance"}
        </button>
        <button
          className={`btn-ghost${props.listening ? " listening" : ""}`}
          onClick={props.onMic}
        >
          {props.listening
            ? "Listening… say “start assistance”"
            : "Or say “Start assistance”"}
        </button>
      </div>
      {props.heard && (
        <p className="mic-hint" style={{ marginTop: 10, textAlign: "left" }}>
          Heard: “{props.heard}”
        </p>
      )}        <div className="lang-picker">
          {LANGUAGES.map((code) => (
            <button
              key={code}
              className={props.language === code ? "active" : ""}
              onClick={() => props.onLanguage(code)}
            >
              {languageConfigFor(code).nativeName}
            </button>
          ))}
          <style>{`
            .lang-picker button:nth-child(3) {
              font-family: var(--font-mono);
              direction: ltr;
            }
          `}</style>
        </div>

      {props.error && (
        <p className={`error-note ${props.errorKind === "camera" ? "camera" : ""}`}>
          {props.error}
        </p>
      )}

      <p className="footnote">
        <strong>Assistive, not authoritative.</strong> A hackathon
        prototype. Sarthi does not replace a white cane, a guide dog, or
        trained orientation & mobility instruction. It never declares a road
        safe to cross. Pipeline:{" "}
        {props.health
          ? `${
              props.health.media.name +
              (props.health.media.mock ? " (mock)" : "") +
              " → " +
              props.health.reasoner.name +
              (props.health.reasoner.mock ? " (mock)" : "")
            }`
          : "offline"}.
      </p>

      {/* Pre-mount the video element so the camera can attach before the live view renders. */}
      <video
        ref={props.videoRef}
        playsInline
        muted
        style={{ display: "none" }}
      />
    </div>
  );
}
