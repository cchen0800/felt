/**
 * Three table themes from the Claude-design pass. Each is a full map of `--f-*`
 * CSS variables applied to :root. The player's choice is persisted in
 * localStorage and re-applied on every load.
 */
export type ThemeId = "neon" | "luxe" | "clean" | "claret" | "dusk" | "terminal" | "sandstone" | "marin";

export interface ThemeMeta {
  label: string;
  sub: string;
  /** Solid color for the iOS/Android browser chrome (status bar + address bar) so
   *  it blends into the table's top edge instead of showing a black band. Matches
   *  the page background at the very top of the viewport. */
  themeColor: string;
  vars: Record<string, string>;
}

export const THEMES: Record<ThemeId, ThemeMeta> = {
  neon: {
    label: "Midnight Neon",
    sub: "Glassy dark · cyan glow",
    themeColor: "#0d1a22",
    vars: {
      "--f-chrome-bottom": "#05060a",
      "--f-bg": "radial-gradient(130% 80% at 50% 0%,#0d1a22 0%,#080b10 46%,#05060a 100%)",
      "--f-blob": "radial-gradient(circle,rgba(34,211,238,.20),transparent 70%)",
      "--f-ink": "#eaf6f8", "--f-muted": "rgba(234,246,248,.55)", "--f-faint": "rgba(234,246,248,.34)",
      "--f-accent": "#22d3ee", "--f-accent-ink": "#04161a",
      "--f-surface": "rgba(255,255,255,.05)", "--f-surface-border": "rgba(255,255,255,.11)",
      "--f-elevated": "#111d26",
      "--f-card-face": "linear-gradient(155deg,#ffffff,#e6ecf1)", "--f-card-ink": "#111", "--f-card-red": "#e23636",
      "--f-card-border": "0px solid transparent", "--f-card-shadow": "0 5px 14px rgba(0,0,0,.55)",
      "--f-hero-shadow": "0 8px 22px rgba(0,0,0,.6),0 0 0 1px rgba(34,211,238,.25)",
      "--f-back": "repeating-linear-gradient(-45deg,#0a141b 0 5px,#18313f 5px 10px)", "--f-back-border": "rgba(34,211,238,.3)",
      "--f-chip": "#22d3ee", "--f-chip-ink": "#05171b",
      "--f-font": "'Hanken Grotesk',sans-serif", "--f-num-font": "'IBM Plex Mono',monospace",
      "--f-brand-font": "'Hanken Grotesk',sans-serif", "--f-brand-style": "normal", "--f-brand-color": "#eaf6f8",
      "--f-primary": "linear-gradient(180deg,#3ee2f5,#12b6cf)", "--f-primary-ink": "#04161a", "--f-primary-shadow": "0 6px 20px rgba(34,211,238,.4)",
      "--f-dock-fade": "linear-gradient(to top,#05060a 60%,transparent)", "--f-status": "#22d3ee",
      "--f-up": "#34d399", "--f-down": "#f26d6d", "--f-danger": "#f26d6d", "--f-warn": "#fbbf24",
      "--f-avatar-bg": "rgba(34,211,238,.14)", "--f-avatar-ink": "#7fe6f4",
      "--f-track": "rgba(255,255,255,.07)", "--f-track-fill": "linear-gradient(90deg,#12b6cf,#3ee2f5)",
      "--f-slot": "rgba(255,255,255,.03)", "--f-slot-border": "rgba(34,211,238,.28)",
      "--f-slider-track": "rgba(255,255,255,.06)", "--f-slider-fill": "linear-gradient(90deg,#12b6cf,#3ee2f5)", "--f-thumb-ring": "rgba(34,211,238,.3)",
      "--f-tick": "rgba(255,255,255,.2)", "--f-thumb": "#dbe4ea", "--f-bubble-bg": "#0e2029", "--f-bubble-ink": "#eaf6f8",
      "--f-glow-soft": "0 0 0 1px rgba(34,211,238,.55),0 0 22px rgba(34,211,238,.32)", "--f-glow-strong": "0 0 0 2px rgba(34,211,238,.9),0 0 34px rgba(34,211,238,.6)",
      "--f-acting-bg": "rgba(34,211,238,.06)", "--f-acting-border": "1px solid rgba(34,211,238,.3)",
      "--f-pot-num": "#22d3ee", "--f-frame-border": "rgba(34,211,238,.14)", "--f-robby-name": "#eaf6f8",
      "--f-felt-bg": "radial-gradient(ellipse at center,rgba(34,211,238,.05),rgba(5,6,10,.4))", "--f-felt-border": "rgba(34,211,238,.2)", "--f-felt-inner": "rgba(255,255,255,.05)", "--f-felt-logo": "rgba(234,246,248,.05)",
    },
  },
  luxe: {
    label: "Luxe Felt",
    sub: "Emerald · real gold",
    themeColor: "#0a2b1f",
    vars: {
      "--f-chrome-bottom": "#061a12",
      "--f-bg": "radial-gradient(120% 85% at 50% 32%,#15543f 0%,#0d3a2b 46%,#061a12 100%)",
      "--f-blob": "radial-gradient(circle,rgba(212,175,55,.14),transparent 70%)",
      "--f-ink": "#f4ecd8", "--f-muted": "rgba(244,236,216,.58)", "--f-faint": "rgba(244,236,216,.42)",
      "--f-accent": "#e6c667", "--f-accent-ink": "#2c2004",
      "--f-surface": "rgba(255,255,255,.05)", "--f-surface-border": "rgba(212,175,55,.22)",
      "--f-elevated": "#0e3829",
      "--f-card-face": "linear-gradient(155deg,#fffdf6,#f1e7cf)", "--f-card-ink": "#161307", "--f-card-red": "#c0392b",
      "--f-card-border": "0px solid transparent", "--f-card-shadow": "0 5px 14px rgba(0,0,0,.5)",
      "--f-hero-shadow": "0 8px 22px rgba(0,0,0,.55)",
      "--f-back": "repeating-linear-gradient(-45deg,#551419 0 5px,#8c3036 5px 10px)", "--f-back-border": "rgba(212,175,55,.4)",
      "--f-chip": "linear-gradient(180deg,#f0d67a,#d4af37)", "--f-chip-ink": "#3a2a06",
      "--f-font": "'Hanken Grotesk',sans-serif", "--f-num-font": "'Playfair Display',serif",
      "--f-brand-font": "'Playfair Display',serif", "--f-brand-style": "italic", "--f-brand-color": "#e6c667",
      "--f-primary": "linear-gradient(180deg,#f0d67a,#d4af37)", "--f-primary-ink": "#2c2004", "--f-primary-shadow": "0 6px 20px rgba(212,175,55,.35)",
      "--f-dock-fade": "linear-gradient(to top,#061a12 60%,transparent)", "--f-status": "#5fd0a3",
      "--f-up": "#5fd0a3", "--f-down": "#e08b7e", "--f-danger": "#e08b7e", "--f-warn": "#e0a52c",
      "--f-avatar-bg": "rgba(212,175,55,.16)", "--f-avatar-ink": "#efd489",
      "--f-track": "rgba(0,0,0,.28)", "--f-track-fill": "linear-gradient(90deg,#c99a2e,#f0d67a)",
      "--f-slot": "rgba(0,0,0,.22)", "--f-slot-border": "rgba(212,175,55,.3)",
      "--f-slider-track": "rgba(0,0,0,.28)", "--f-slider-fill": "linear-gradient(90deg,#c99a2e,#f0d67a)", "--f-thumb-ring": "rgba(212,175,55,.38)",
      "--f-tick": "rgba(244,236,216,.24)", "--f-thumb": "#efe6cf", "--f-bubble-bg": "#0c2e22", "--f-bubble-ink": "#f4ecd8",
      "--f-glow-soft": "0 0 0 1px rgba(212,175,55,.6),0 0 20px rgba(212,175,55,.22)", "--f-glow-strong": "0 0 0 2px rgba(212,175,55,1),0 0 30px rgba(212,175,55,.5)",
      "--f-acting-bg": "rgba(212,175,55,.08)", "--f-acting-border": "1px solid rgba(212,175,55,.35)",
      "--f-pot-num": "#e6c667", "--f-frame-border": "rgba(212,175,55,.22)", "--f-robby-name": "#f4ecd8",
      "--f-felt-bg": "radial-gradient(ellipse at center,#0f4230,#08281c)", "--f-felt-border": "rgba(212,175,55,.3)", "--f-felt-inner": "rgba(212,175,55,.12)", "--f-felt-logo": "rgba(230,198,103,.13)",
    },
  },
  clean: {
    label: "Clean Light",
    sub: "Airy minimal · indigo",
    themeColor: "#f3f3f0",
    vars: {
      "--f-chrome-bottom": "#f3f3f0",
      "--f-bg": "#f3f3f0",
      "--f-blob": "radial-gradient(circle,rgba(79,70,229,.05),transparent 70%)",
      "--f-ink": "#18181b", "--f-muted": "#71717a", "--f-faint": "#a1a1aa",
      "--f-accent": "#4f46e5", "--f-accent-ink": "#ffffff",
      "--f-surface": "#ffffff", "--f-surface-border": "#d5d5ce",
      "--f-elevated": "#ffffff",
      "--f-card-face": "#ffffff", "--f-card-ink": "#18181b", "--f-card-red": "#e23636",
      "--f-card-border": "1px solid #d3d6cd", "--f-card-shadow": "0 4px 14px rgba(0,0,0,.16)",
      "--f-hero-shadow": "0 10px 26px rgba(0,0,0,.14)",
      "--f-back": "repeating-linear-gradient(-45deg,#e4e4ee 0 5px,#c2c2d4 5px 10px)", "--f-back-border": "#bcbccb",
      "--f-chip": "#4f46e5", "--f-chip-ink": "#ffffff",
      "--f-font": "'Hanken Grotesk',sans-serif", "--f-num-font": "'Hanken Grotesk',sans-serif",
      "--f-brand-font": "'Hanken Grotesk',sans-serif", "--f-brand-style": "normal", "--f-brand-color": "#18181b",
      "--f-primary": "#4f46e5", "--f-primary-ink": "#ffffff", "--f-primary-shadow": "0 8px 20px rgba(79,70,229,.3)",
      "--f-dock-fade": "linear-gradient(to top,#f3f3f0 55%,transparent)", "--f-status": "#22c55e",
      "--f-up": "#16a34a", "--f-down": "#dc2626", "--f-danger": "#dc2626", "--f-warn": "#d97706",
      "--f-avatar-bg": "#eef0ff", "--f-avatar-ink": "#4f46e5",
      "--f-track": "#ecece8", "--f-track-fill": "linear-gradient(90deg,#6d64f5,#4f46e5)",
      "--f-slot": "#f0f0ec", "--f-slot-border": "#d4d4cd",
      "--f-slider-track": "#ecece8", "--f-slider-fill": "linear-gradient(90deg,#6d64f5,#4f46e5)", "--f-thumb-ring": "rgba(79,70,229,.28)",
      "--f-tick": "rgba(0,0,0,.16)", "--f-thumb": "#4f46e5", "--f-bubble-bg": "#18181b", "--f-bubble-ink": "#ffffff",
      "--f-glow-soft": "0 4px 14px rgba(0,0,0,.12)", "--f-glow-strong": "0 0 0 3px rgba(79,70,229,.45),0 6px 18px rgba(0,0,0,.16)",
      "--f-acting-bg": "#eef0ff", "--f-acting-border": "1px solid #d9dcff",
      "--f-pot-num": "#18181b", "--f-frame-border": "#e3e3de", "--f-robby-name": "#18181b",
      "--f-felt-bg": "radial-gradient(ellipse at center,#eaeee8 0%,#dde3da 100%)", "--f-felt-border": "#c6ccc0", "--f-felt-inner": "rgba(0,0,0,.05)", "--f-felt-logo": "rgba(0,0,0,.045)",
    },
  },
  claret: {
    label: "Claret Room",
    sub: "Wine felt · brass & ivory",
    themeColor: "#3d101b",
    vars: {
      "--f-chrome-bottom": "#12060a",
      "--f-bg": "radial-gradient(120% 85% at 50% 30%,#4a1420 0%,#2a0c14 46%,#12060a 100%)",
      "--f-blob": "radial-gradient(circle,rgba(198,138,63,.16),transparent 70%)",
      "--f-ink": "#f2e3cf", "--f-muted": "rgba(242,227,207,.56)", "--f-faint": "rgba(242,227,207,.4)",
      "--f-accent": "#c68a3f", "--f-accent-ink": "#23130a",
      "--f-surface": "rgba(255,255,255,.05)", "--f-surface-border": "rgba(198,138,63,.22)",
      "--f-elevated": "#2b0f16",
      "--f-card-face": "linear-gradient(155deg,#fffaf0,#f0e4cf)", "--f-card-ink": "#1a1109", "--f-card-red": "#b3202a",
      "--f-card-border": "0px solid transparent", "--f-card-shadow": "0 5px 14px rgba(0,0,0,.55)",
      "--f-hero-shadow": "0 8px 22px rgba(0,0,0,.6)",
      "--f-back": "repeating-linear-gradient(-45deg,#3a0f18 0 5px,#611a24 5px 10px)", "--f-back-border": "rgba(198,138,63,.4)",
      "--f-chip": "linear-gradient(180deg,#d9a35a,#b8792f)", "--f-chip-ink": "#2a1607",
      "--f-font": "'Hanken Grotesk',sans-serif", "--f-num-font": "'Cormorant Garamond',serif",
      "--f-brand-font": "'Cormorant Garamond',serif", "--f-brand-style": "italic", "--f-brand-color": "#d9a35a",
      "--f-primary": "linear-gradient(180deg,#d9a35a,#b8792f)", "--f-primary-ink": "#23130a", "--f-primary-shadow": "0 6px 20px rgba(198,138,63,.4)",
      "--f-dock-fade": "linear-gradient(to top,#12060a 60%,transparent)", "--f-status": "#6cc09a",
      "--f-up": "#6cc09a", "--f-down": "#e08b7e", "--f-danger": "#e08b7e", "--f-warn": "#d99a3c",
      "--f-avatar-bg": "rgba(198,138,63,.16)", "--f-avatar-ink": "#e2b276",
      "--f-track": "rgba(0,0,0,.3)", "--f-track-fill": "linear-gradient(90deg,#b8792f,#d9a35a)",
      "--f-slot": "rgba(0,0,0,.24)", "--f-slot-border": "rgba(198,138,63,.3)",
      "--f-slider-track": "rgba(0,0,0,.3)", "--f-slider-fill": "linear-gradient(90deg,#b8792f,#d9a35a)", "--f-thumb-ring": "rgba(198,138,63,.4)",
      "--f-tick": "rgba(242,227,207,.24)", "--f-thumb": "#f0e2cc", "--f-bubble-bg": "#2b0f16", "--f-bubble-ink": "#f2e3cf",
      "--f-glow-soft": "0 0 0 1px rgba(198,138,63,.55),0 0 20px rgba(198,138,63,.24)", "--f-glow-strong": "0 0 0 2px rgba(198,138,63,1),0 0 30px rgba(198,138,63,.5)",
      "--f-acting-bg": "rgba(198,138,63,.08)", "--f-acting-border": "1px solid rgba(198,138,63,.35)",
      "--f-pot-num": "#d9a35a", "--f-frame-border": "rgba(198,138,63,.2)", "--f-robby-name": "#f2e3cf",
      "--f-felt-bg": "radial-gradient(ellipse at center,#5a1826,#360e18)", "--f-felt-border": "rgba(198,138,63,.3)", "--f-felt-inner": "rgba(198,138,63,.12)", "--f-felt-logo": "rgba(217,163,90,.12)",
    },
  },
  dusk: {
    label: "Vegas Dusk",
    sub: "Sunset amber · hot magenta",
    themeColor: "#341446",
    vars: {
      "--f-chrome-bottom": "#0c0716",
      "--f-bg": "radial-gradient(130% 90% at 50% 8%,#3a1546 0%,#1e0e2e 46%,#0c0716 100%)",
      "--f-blob": "radial-gradient(circle,rgba(255,138,76,.18),transparent 70%)",
      "--f-ink": "#ffeede", "--f-muted": "rgba(255,238,222,.58)", "--f-faint": "rgba(255,238,222,.4)",
      "--f-accent": "#ff8a4c", "--f-accent-ink": "#2a1103",
      "--f-surface": "rgba(255,255,255,.05)", "--f-surface-border": "rgba(255,138,76,.22)",
      "--f-elevated": "#2a1338",
      "--f-card-face": "linear-gradient(155deg,#fff7f0,#ffe9dc)", "--f-card-ink": "#201017", "--f-card-red": "#e23670",
      "--f-card-border": "0px solid transparent", "--f-card-shadow": "0 5px 16px rgba(0,0,0,.5)",
      "--f-hero-shadow": "0 8px 22px rgba(0,0,0,.55),0 0 0 1px rgba(255,138,76,.25)",
      "--f-back": "repeating-linear-gradient(-45deg,#2a1338 0 5px,#5a2a5e 5px 10px)", "--f-back-border": "rgba(255,138,76,.4)",
      "--f-chip": "linear-gradient(180deg,#ff9f5a,#ff5fa2)", "--f-chip-ink": "#2a0d1a",
      "--f-font": "'Hanken Grotesk',sans-serif", "--f-num-font": "'Space Grotesk',sans-serif",
      "--f-brand-font": "'Righteous',sans-serif", "--f-brand-style": "normal", "--f-brand-color": "#ff8a4c",
      "--f-primary": "linear-gradient(180deg,#ff9f5a,#ff6a3d)", "--f-primary-ink": "#2a1103", "--f-primary-shadow": "0 6px 20px rgba(255,110,61,.45)",
      "--f-dock-fade": "linear-gradient(to top,#0c0716 60%,transparent)", "--f-status": "#ff5fa2",
      "--f-up": "#4bd6a0", "--f-down": "#ff6a8a", "--f-danger": "#ff6a8a", "--f-warn": "#ffb547",
      "--f-avatar-bg": "rgba(255,138,76,.16)", "--f-avatar-ink": "#ffb98a",
      "--f-track": "rgba(255,255,255,.07)", "--f-track-fill": "linear-gradient(90deg,#ff6a3d,#ff5fa2)",
      "--f-slot": "rgba(255,255,255,.03)", "--f-slot-border": "rgba(255,138,76,.28)",
      "--f-slider-track": "rgba(255,255,255,.07)", "--f-slider-fill": "linear-gradient(90deg,#ff6a3d,#ff5fa2)", "--f-thumb-ring": "rgba(255,138,76,.35)",
      "--f-tick": "rgba(255,255,255,.2)", "--f-thumb": "#ffe0cc", "--f-bubble-bg": "#2a1338", "--f-bubble-ink": "#ffeede",
      "--f-glow-soft": "0 0 0 1px rgba(255,138,76,.55),0 0 22px rgba(255,95,162,.3)", "--f-glow-strong": "0 0 0 2px rgba(255,138,76,.9),0 0 34px rgba(255,95,162,.55)",
      "--f-acting-bg": "rgba(255,138,76,.07)", "--f-acting-border": "1px solid rgba(255,138,76,.32)",
      "--f-pot-num": "#ff8a4c", "--f-frame-border": "rgba(255,138,76,.16)", "--f-robby-name": "#ffeede",
      "--f-felt-bg": "radial-gradient(ellipse at center,rgba(255,95,162,.07),rgba(12,7,22,.5))", "--f-felt-border": "rgba(255,138,76,.24)", "--f-felt-inner": "rgba(255,255,255,.05)", "--f-felt-logo": "rgba(255,238,222,.05)",
    },
  },
  terminal: {
    label: "Terminal",
    sub: "Pure black · phosphor mono",
    themeColor: "#04140a",
    vars: {
      "--f-chrome-bottom": "#000000",
      "--f-bg": "radial-gradient(120% 80% at 50% 0%,#04140a 0%,#020a05 50%,#000000 100%)",
      "--f-blob": "radial-gradient(circle,rgba(52,231,140,.14),transparent 70%)",
      "--f-ink": "#c8f7d8", "--f-muted": "rgba(200,247,216,.55)", "--f-faint": "rgba(200,247,216,.34)",
      "--f-accent": "#34e78c", "--f-accent-ink": "#02160b",
      "--f-surface": "rgba(52,231,140,.05)", "--f-surface-border": "rgba(52,231,140,.18)",
      "--f-elevated": "#06180d",
      "--f-card-face": "linear-gradient(155deg,#0c2416,#071a0f)", "--f-card-ink": "#7dffb0", "--f-card-red": "#ff5c5c",
      "--f-card-border": "1px solid rgba(52,231,140,.35)", "--f-card-shadow": "0 4px 14px rgba(0,0,0,.6)",
      "--f-hero-shadow": "0 0 0 1px rgba(52,231,140,.4),0 0 22px rgba(52,231,140,.25)",
      "--f-back": "repeating-linear-gradient(-45deg,#04140a 0 5px,#0c2416 5px 10px)", "--f-back-border": "rgba(52,231,140,.4)",
      "--f-chip": "#34e78c", "--f-chip-ink": "#02160b",
      "--f-font": "'JetBrains Mono',monospace", "--f-num-font": "'JetBrains Mono',monospace",
      "--f-brand-font": "'JetBrains Mono',monospace", "--f-brand-style": "normal", "--f-brand-color": "#34e78c",
      "--f-primary": "linear-gradient(180deg,#4dffa0,#22c56f)", "--f-primary-ink": "#02160b", "--f-primary-shadow": "0 0 20px rgba(52,231,140,.4)",
      "--f-dock-fade": "linear-gradient(to top,#000 60%,transparent)", "--f-status": "#34e78c",
      "--f-up": "#34e78c", "--f-down": "#ff5c5c", "--f-danger": "#ff5c5c", "--f-warn": "#ffd24d",
      "--f-avatar-bg": "rgba(52,231,140,.14)", "--f-avatar-ink": "#7dffb0",
      "--f-track": "rgba(52,231,140,.08)", "--f-track-fill": "linear-gradient(90deg,#22c56f,#4dffa0)",
      "--f-slot": "rgba(52,231,140,.04)", "--f-slot-border": "rgba(52,231,140,.3)",
      "--f-slider-track": "rgba(52,231,140,.08)", "--f-slider-fill": "linear-gradient(90deg,#22c56f,#4dffa0)", "--f-thumb-ring": "rgba(52,231,140,.35)",
      "--f-tick": "rgba(52,231,140,.25)", "--f-thumb": "#4dffa0", "--f-bubble-bg": "#06180d", "--f-bubble-ink": "#c8f7d8",
      "--f-glow-soft": "0 0 0 1px rgba(52,231,140,.55),0 0 18px rgba(52,231,140,.3)", "--f-glow-strong": "0 0 0 2px rgba(52,231,140,1),0 0 30px rgba(52,231,140,.6)",
      "--f-acting-bg": "rgba(52,231,140,.07)", "--f-acting-border": "1px solid rgba(52,231,140,.4)",
      "--f-pot-num": "#34e78c", "--f-frame-border": "rgba(52,231,140,.16)", "--f-robby-name": "#c8f7d8",
      "--f-felt-bg": "radial-gradient(ellipse at center,rgba(52,231,140,.06),rgba(0,0,0,.6))", "--f-felt-border": "rgba(52,231,140,.25)", "--f-felt-inner": "rgba(52,231,140,.08)", "--f-felt-logo": "rgba(200,247,216,.05)",
    },
  },
  sandstone: {
    label: "Sandstone",
    sub: "Warm parchment · terracotta",
    themeColor: "#f4ecdb",
    vars: {
      "--f-chrome-bottom": "#f4ecdb",
      "--f-bg": "#f4ecdb",
      "--f-blob": "radial-gradient(circle,rgba(193,102,58,.06),transparent 70%)",
      "--f-ink": "#2e2116", "--f-muted": "#7a6a58", "--f-faint": "#ab9a86",
      "--f-accent": "#c1663a", "--f-accent-ink": "#ffffff",
      "--f-surface": "#fffaf0", "--f-surface-border": "#e4d8c2",
      "--f-elevated": "#fffaf0",
      "--f-card-face": "#fffdf7", "--f-card-ink": "#2e2116", "--f-card-red": "#c0392b",
      "--f-card-border": "1px solid #e2d6c0", "--f-card-shadow": "0 4px 14px rgba(90,60,30,.16)",
      "--f-hero-shadow": "0 10px 26px rgba(90,60,30,.16)",
      "--f-back": "repeating-linear-gradient(-45deg,#e8dcc4 0 5px,#d3c3a3 5px 10px)", "--f-back-border": "#cbb99a",
      "--f-chip": "#c1663a", "--f-chip-ink": "#ffffff",
      "--f-font": "'Hanken Grotesk',sans-serif", "--f-num-font": "'Hanken Grotesk',sans-serif",
      "--f-brand-font": "'Cormorant Garamond',serif", "--f-brand-style": "normal", "--f-brand-color": "#c1663a",
      "--f-primary": "#c1663a", "--f-primary-ink": "#ffffff", "--f-primary-shadow": "0 8px 20px rgba(193,102,58,.3)",
      "--f-dock-fade": "linear-gradient(to top,#f4ecdb 55%,transparent)", "--f-status": "#3fa66b",
      "--f-up": "#2e8b57", "--f-down": "#c0392b", "--f-danger": "#c0392b", "--f-warn": "#c77d16",
      "--f-avatar-bg": "#f3e2d5", "--f-avatar-ink": "#c1663a",
      "--f-track": "#e8ddc8", "--f-track-fill": "linear-gradient(90deg,#d17b4c,#c1663a)",
      "--f-slot": "#efe6d3", "--f-slot-border": "#ddd0b8",
      "--f-slider-track": "#e8ddc8", "--f-slider-fill": "linear-gradient(90deg,#d17b4c,#c1663a)", "--f-thumb-ring": "rgba(193,102,58,.3)",
      "--f-tick": "rgba(60,40,20,.16)", "--f-thumb": "#c1663a", "--f-bubble-bg": "#2e2116", "--f-bubble-ink": "#fffaf0",
      "--f-glow-soft": "0 4px 14px rgba(90,60,30,.14)", "--f-glow-strong": "0 0 0 3px rgba(193,102,58,.4),0 6px 18px rgba(90,60,30,.16)",
      "--f-acting-bg": "#f7e9de", "--f-acting-border": "1px solid #ecd3c2",
      "--f-pot-num": "#2e2116", "--f-frame-border": "#e6dbc6", "--f-robby-name": "#2e2116",
      "--f-felt-bg": "radial-gradient(ellipse at center,#efe6d0 0%,#e2d5ba 100%)", "--f-felt-border": "#cdbf9f", "--f-felt-inner": "rgba(90,60,30,.06)", "--f-felt-logo": "rgba(90,60,30,.05)",
    },
  },
  // An anime theme built around Marin Kitagawa — blonde/pink ombre hair, hot-pink
  // bandana, sunny sky-blue. Kawaii but readable: a deep plum night felt so the
  // white cards + pink accents pop, gold chips, and (via styles.css [data-theme=
  // "marin"]) drifting sakura petals + a shimmer. Decorative art vars point at the
  // bundled /marin/*.jpeg photos, surfaced by the MarinDecor overlay.
  marin: {
    label: "Marin ✿",
    sub: "Anime · sakura pink & gold",
    themeColor: "#1c0716",
    vars: {
      "--f-chrome-bottom": "#12040e",
      "--f-bg": "radial-gradient(130% 92% at 50% 4%,#4a123a 0%,#2a0b24 44%,#12040e 100%)",
      "--f-blob": "radial-gradient(circle,rgba(255,95,162,.26),transparent 70%)",
      "--f-ink": "#ffe9f3", "--f-muted": "rgba(255,233,243,.6)", "--f-faint": "rgba(255,233,243,.4)",
      "--f-accent": "#ff5fa2", "--f-accent-ink": "#2a0715",
      "--f-surface": "rgba(255,255,255,.06)", "--f-surface-border": "rgba(255,95,162,.28)",
      "--f-elevated": "#2c0f24",
      "--f-card-face": "linear-gradient(155deg,#fffdff,#ffe7f3)", "--f-card-ink": "#20101a", "--f-card-red": "#ff3d7f",
      "--f-card-border": "0px solid transparent", "--f-card-shadow": "0 5px 16px rgba(0,0,0,.5)",
      "--f-hero-shadow": "0 8px 22px rgba(0,0,0,.55),0 0 0 1px rgba(255,95,162,.35)",
      "--f-back": "repeating-linear-gradient(-45deg,#3a0f2e 0 5px,#7a2a5e 5px 10px)", "--f-back-border": "rgba(255,95,162,.45)",
      "--f-chip": "linear-gradient(180deg,#ffd76a,#ff5fa2)", "--f-chip-ink": "#2a0d1a",
      "--f-font": "'Hanken Grotesk',sans-serif", "--f-num-font": "'Space Grotesk',sans-serif",
      "--f-brand-font": "'Baloo 2','Hanken Grotesk',sans-serif", "--f-brand-style": "normal", "--f-brand-color": "#ff8ac0",
      "--f-primary": "linear-gradient(180deg,#ff8ac0,#ff4d8d)", "--f-primary-ink": "#2a0715", "--f-primary-shadow": "0 6px 20px rgba(255,77,141,.5)",
      "--f-dock-fade": "linear-gradient(to top,#12040e 60%,transparent)", "--f-status": "#ff5fa2",
      "--f-up": "#4bd6a0", "--f-down": "#ff6a8a", "--f-danger": "#ff6a8a", "--f-warn": "#ffcf5a",
      "--f-avatar-bg": "rgba(255,95,162,.18)", "--f-avatar-ink": "#ffb0d4",
      "--f-track": "rgba(255,255,255,.07)", "--f-track-fill": "linear-gradient(90deg,#ff4d8d,#ffd76a)",
      "--f-slot": "rgba(255,255,255,.04)", "--f-slot-border": "rgba(255,95,162,.3)",
      "--f-slider-track": "rgba(255,255,255,.07)", "--f-slider-fill": "linear-gradient(90deg,#ff4d8d,#ffd76a)", "--f-thumb-ring": "rgba(255,95,162,.4)",
      "--f-tick": "rgba(255,233,243,.22)", "--f-thumb": "#ffe0ee", "--f-bubble-bg": "#3a1230", "--f-bubble-ink": "#ffe9f3",
      "--f-glow-soft": "0 0 0 1px rgba(255,95,162,.6),0 0 22px rgba(255,95,162,.34)", "--f-glow-strong": "0 0 0 2px rgba(255,95,162,.95),0 0 34px rgba(255,138,192,.6)",
      "--f-acting-bg": "rgba(255,95,162,.08)", "--f-acting-border": "1px solid rgba(255,95,162,.34)",
      "--f-pot-num": "#ff8ac0", "--f-frame-border": "rgba(255,95,162,.18)", "--f-robby-name": "#ffe9f3",
      "--f-felt-bg": "radial-gradient(ellipse at center,rgba(255,95,162,.09),rgba(18,4,14,.55))", "--f-felt-border": "rgba(255,95,162,.28)", "--f-felt-inner": "rgba(255,138,192,.1)", "--f-felt-logo": "rgba(255,233,243,.06)",
      // --- marin-only decorative art (used by MarinDecor + styles.css) ---
      "--f-petal": "#ff9ec9",
      "--f-marin-lobby": "url('/marin/field.jpeg')",
      "--f-marin-corner": "url('/marin/face.jpeg')",
    },
  },
};

const KEY = "felt.theme";

export function loadThemeId(): ThemeId {
  const saved = localStorage.getItem(KEY);
  return saved && saved in THEMES ? (saved as ThemeId) : "neon";
}

export function applyTheme(id: ThemeId): void {
  const t = THEMES[id];
  if (!t) return;
  const root = document.documentElement;
  for (const [k, v] of Object.entries(t.vars)) root.style.setProperty(k, v);
  root.dataset.theme = id;
  // Tint the browser chrome (status bar / toolbar) to match the felt so it reads
  // as full-bleed. iOS 26 Safari (Liquid Glass) IGNORES the theme-color meta and
  // instead samples a solid `background-color` from a fixed element at each edge —
  // a gradient's background-color is transparent, which sampled as black. So the
  // CSS paints a solid strip at each edge: `--f-chrome-top` (this theme's bright
  // top color) for the status bar and the per-theme `--f-chrome-bottom` (dark felt
  // edge, in vars) for the toolbar — so each bar blends with the felt it touches.
  // The meta still helps Android Chrome / older iOS, so we keep setting it too.
  root.style.setProperty("--f-chrome-top", t.themeColor);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", t.themeColor);
}

export function setTheme(id: ThemeId): void {
  localStorage.setItem(KEY, id);
  applyTheme(id);
}
