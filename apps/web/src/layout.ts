/**
 * Table-layout preference — decouples the "standard (stadium) vs simplified
 * (oval)" table from the raw viewport width. The player's choice is persisted in
 * localStorage and read on boot; the effective boolean is resolved in App.tsx.
 *
 *  - "auto"       → viewport decides (≥900px → stadium, else oval) — the default.
 *  - "standard"   → always the full casino stadium table (desktop layout).
 *  - "simplified" → always the compact phone oval, even on a wide screen.
 */
export type LayoutPref = "auto" | "standard" | "simplified";

const KEY = "felt.layout";

export function loadLayout(): LayoutPref {
  const v = localStorage.getItem(KEY);
  return v === "standard" || v === "simplified" || v === "auto" ? v : "auto";
}

export function setLayout(v: LayoutPref): void {
  localStorage.setItem(KEY, v);
}

/** Resolve the layout preference against the live viewport into the `desktop`
 *  boolean every table component already understands. */
export function resolveDesktop(pref: LayoutPref, viewportDesktop: boolean): boolean {
  return pref === "auto" ? viewportDesktop : pref === "standard";
}
