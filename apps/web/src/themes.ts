/**
 * Three table themes from the Claude-design pass. Each is a full map of `--f-*`
 * CSS variables applied to :root. The player's choice is persisted in
 * localStorage and re-applied on every load.
 */
export type ThemeId = "neon" | "luxe" | "clean";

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
  // Tint the browser chrome (status bar / address bar) to match the table so it
  // reads as full-bleed with no black bands top and bottom.
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", t.themeColor);
}

export function setTheme(id: ThemeId): void {
  localStorage.setItem(KEY, id);
  applyTheme(id);
}
