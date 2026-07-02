import type { Transition, Variants } from "framer-motion";

/**
 * One motion vocabulary for the whole app, so every transition shares the same
 * timing and feel — subtle, settled, casino-professional (never bouncy). Only
 * transform/opacity is animated (GPU-friendly); `MotionConfig reducedMotion`
 * in main.tsx honors the OS "reduce motion" setting for free.
 */

// easeOutQuint — quick to move, gently settles. The house easing.
export const ease = [0.22, 1, 0.36, 1] as const;

export const smooth: Transition = { duration: 0.34, ease };
export const quick: Transition = { duration: 0.2, ease };
/** Snappy, low-bounce spring for taps / small interactive moves. */
export const snappy: Transition = { type: "spring", stiffness: 460, damping: 34, mass: 0.7 };
/** Softer spring for layout shifts (rows reflowing, pods moving). */
export const soft: Transition = { type: "spring", stiffness: 320, damping: 32 };

/** Top-level screen swap (inside <AnimatePresence mode="wait">). */
export const screenV: Variants = {
  initial: { opacity: 0, y: 12 },
  animate: { opacity: 1, y: 0, transition: smooth },
  exit: { opacity: 0, y: -8, transition: quick },
};

/** Stagger container — children reveal in sequence. */
export const staggerV: Variants = {
  initial: {},
  animate: { transition: { staggerChildren: 0.05, delayChildren: 0.03 } },
  exit: {},
};

/** A staggered child (list row, gate field, seat, theme card). */
export const itemV: Variants = {
  initial: { opacity: 0, y: 14 },
  animate: { opacity: 1, y: 0, transition: soft },
  exit: { opacity: 0, y: -8, scale: 0.98, transition: quick },
};

/** A card being dealt (hole/board). */
export const cardV: Variants = {
  initial: { opacity: 0, y: -18, scale: 0.86, rotateZ: -6 },
  animate: { opacity: 1, y: 0, scale: 1, rotateZ: 0, transition: { type: "spring", stiffness: 380, damping: 26 } },
  exit: { opacity: 0, scale: 0.9, transition: quick },
};

/** Dock / panel sliding up from the bottom. */
export const dockV: Variants = {
  initial: { opacity: 0, y: 22 },
  animate: { opacity: 1, y: 0, transition: { type: "spring", stiffness: 380, damping: 34 } },
  exit: { opacity: 0, y: 16, transition: quick },
};

/**
 * Bet-sizing tray: unfurls upward from the Raise button (pivot the bottom edge
 * via `transformOrigin: bottom`), its rows cascading in just behind it. Low-key —
 * a small scale + slide on a low-bounce spring, never a bounce.
 */
export const betTrayV: Variants = {
  initial: { opacity: 0, y: 12, scale: 0.97 },
  animate: {
    opacity: 1,
    y: 0,
    scale: 1,
    transition: { type: "spring", stiffness: 440, damping: 34, mass: 0.7, staggerChildren: 0.05, delayChildren: 0.04 },
  },
  exit: { opacity: 0, y: 8, scale: 0.985, transition: quick },
};

/** A row inside the bet tray (readout / slider / presets), revealed in sequence. */
export const betTrayRowV: Variants = {
  initial: { opacity: 0, y: 7 },
  animate: { opacity: 1, y: 0, transition: soft },
  exit: { opacity: 0, transition: quick },
};

/** Toast dropping in from the top. */
export const toastV: Variants = {
  initial: { opacity: 0, y: -16, scale: 0.96 },
  animate: { opacity: 1, y: 0, scale: 1, transition: snappy },
  exit: { opacity: 0, y: -12, scale: 0.96, transition: quick },
};

/** Tactile feedback shared by every button. */
export const tap = { scale: 0.95 };
export const liftHover = { y: -2, transition: snappy };
