/**
 * @felt/engine — the pure, deterministic No-Limit Hold'em core.
 *
 * The whole design (docs/PLAN.md §6) hinges on this package being a pure
 * reducer with ZERO I/O: `reduce(state, event) -> { state, effects }`.
 * No sockets, no DB, no clock, no RNG live in here — the shuffled deck and
 * any randomness are passed IN as data. That is what makes hand history,
 * replay, and crash recovery fall out for free, and lets us prove
 * correctness headless (property tests) BEFORE any UI exists.
 *
 * Phase 0 ships only the foundational invariant — money is integers, never
 * floats — plus the version stamp. Phase 1 builds the state machine.
 */

/** Chips are integers in the smallest chip unit, carried as bigint (PLAN §5.1). */
export type Chips = bigint & { readonly __brand: "Chips" };

/** Construct chips from a non-negative integer amount. Throws on floats/negatives. */
export function chips(n: number | bigint): Chips {
  if (typeof n === "number" && !Number.isInteger(n)) {
    throw new Error(`chips must be an integer, got ${n}`);
  }
  const v = typeof n === "bigint" ? n : BigInt(n);
  if (v < 0n) throw new Error(`chips must be non-negative, got ${v}`);
  return v as Chips;
}

/** A 52-card deck is represented as 0..51; suit = card >> 2, rank = card & 3-ish (Phase 1). */
export const DECK_SIZE = 52;

export const ENGINE_VERSION = "0.0.0-phase0";
