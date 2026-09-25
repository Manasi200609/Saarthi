import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.jsx";
import "./styles.css";

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

/**
 * Service worker registration — production builds only.
 *
 * Deliberate behavior:
 *  - In dev (vite server) we do not register: Vite's own module graph and the
 *    service worker would fight over the same URLs and stale-cache bugs in
 *    development are miserable to debug.
 *  - Registration failures are logged, never thrown — the app must not crash
 *    because a service worker is blocked (private mode, permissions, etc.).
 *  - Browsers without serviceWorker support simply skip this block.
 *  - We never call updatefound-triggered reloads: an active mobility session
 *    must not be interrupted. New versions activate after all tabs close
 *    (the worker itself never skipWaiting()s).
 */
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((error) => {
      console.warn("[pwa] service worker registration failed:", error);
    });
  });
}
