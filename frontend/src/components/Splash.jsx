import { useEffect, useState } from "react";

/**
 * Splash — the app's own brief opening screen.
 *
 * Reuses the EXISTING Sarthi identity: the project's logo asset (public/
 * Sarthi-logo.png, served at the site root exactly like /icons/*) and the
 * established palette (--sarthi-bg warm black, --sarthi-gold accent, ivory
 * text — see styles.css).
 *
 * Purely visual: it requests no permissions, touches no API, holds no state
 * Sarthi depends on, and never traps focus (no focusable elements; marked
 * aria-hidden so screen readers hear the same landing page as before).
 *
 * Lifecycle: App mounts it, then flips `done` after ~1.5 s. A brief fade-in
 * on mount and fade-out on leave — both disabled under
 * prefers-reduced-motion. It disappears on its own; nothing waits on it.
 */

const SPLASH_MS = 1500;
const FADE_MS = 350;

export function Splash({ onDone }) {
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    const fadeTimer = window.setTimeout(
      () => setLeaving(true),
      SPLASH_MS - FADE_MS,
    );
    const doneTimer = window.setTimeout(() => onDone(), SPLASH_MS);

    return () => {
      window.clearTimeout(fadeTimer);
      window.clearTimeout(doneTimer);
    };
  }, [onDone]);

  return (
    <div
      className={`splash${leaving ? " splash--leaving" : ""}`}
      role="presentation"
      aria-hidden="true"
    >
      <img
        className="splash-logo"
        src="/Sarthi-logo.png"
        alt=""
        draggable="false"
      />
      <div className="splash-name">Sarthi</div>
      <div className="splash-tagline">
        You choose the destination. Sarthi figures out the way.
      </div>
    </div>
  );
}
