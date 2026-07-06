import React from "react";
import { createRoot } from "react-dom/client";
import { MotionConfig } from "framer-motion";
import { App } from "./App";
import "./styles.css";
import { applyTheme, loadThemeId } from "./themes";

applyTheme(loadThemeId()); // theme :root before first paint (no flash)

// iOS Safari's floating URL bar makes `100dvh` under-report the visible area,
// leaving a dead strip below the table. Drive the app height from the real
// visual viewport (ground truth) into `--app-h`, and re-measure whenever it
// changes (toolbar show/hide, rotate, keyboard, bfcache restore). CSS falls back
// to `100dvh` until this first runs.
function syncAppHeight(): void {
  const h = window.visualViewport?.height ?? window.innerHeight;
  document.documentElement.style.setProperty("--app-h", `${Math.round(h)}px`);
}
syncAppHeight();
window.visualViewport?.addEventListener("resize", syncAppHeight);
window.addEventListener("orientationchange", syncAppHeight);
window.addEventListener("load", syncAppHeight);
window.addEventListener("pageshow", syncAppHeight);

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <MotionConfig reducedMotion="user">
      <App />
    </MotionConfig>
  </React.StrictMode>,
);
