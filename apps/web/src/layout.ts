/**
 * Table-layout preference — how the live table is drawn, independent of the raw
 * viewport width. The player's choice is persisted in localStorage and read on
 * boot; it's applied only to the table view (App.tsx).
 *
 *  - "standard"   → the full, spatial poker table — the phone oval on a narrow
 *                   screen, the wide casino stadium on a desktop. The default.
 *  - "simplified" → the compact, stripped-down single-column view (opponents in a
 *                   row, a boxed board, your cards + a name pill). Phone-first, but
 *                   works on any width.
 */
export type LayoutPref = "standard" | "simplified";

const KEY = "felt.layout";

export function loadLayout(): LayoutPref {
  // "auto" was the old default (viewport-decides stadium-vs-oval); it now maps to
  // "standard", which is itself responsive, so nothing is lost on the migration.
  const v = localStorage.getItem(KEY);
  return v === "simplified" ? "simplified" : "standard";
}

export function setLayout(v: LayoutPref): void {
  localStorage.setItem(KEY, v);
}
