import type { Chips } from "./index";

/**
 * Side-pot construction + awarding (docs/PLAN.md §6.6). This is the single most
 * bug-prone function in a poker app, so it is pure, integer-only (bigint), and
 * property-tested to conserve chips exactly.
 *
 * Pots are recomputed from each seat's TOTAL contribution, never mutated
 * incrementally. The mandatory ordering is baked in:
 *   1. layer by every distinct contribution level (incl. folded partials),
 *   2. an uncalled top layer naturally falls out as a single-eligible pot,
 *      which awards straight back to the over-bettor (= uncalled-bet return),
 *   3. side pots stack on top, each carrying its own eligible set.
 */

export interface Contribution {
  readonly seat: number;
  /** Total chips this seat put in the pot this hand. */
  readonly committed: Chips;
  /** Folded seats' chips stay in the pot but can never win a layer. */
  readonly folded: boolean;
}

export interface Pot {
  readonly amount: Chips;
  /** Seats (not folded) eligible to win this layer. */
  readonly eligible: number[];
}

const ZERO = 0n as Chips;

function asChips(n: bigint): Chips {
  return n as Chips;
}

/** Build the ordered list of pots (main first, then side pots). */
export function buildPots(contribs: Contribution[]): Pot[] {
  const levels = [...new Set(contribs.filter((c) => c.committed > ZERO).map((c) => c.committed))].sort(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  );

  const layers: { amount: bigint; eligible: number[]; key: string }[] = [];
  let prev = 0n;

  for (const lvl of levels) {
    const slice = lvl - prev;
    const contributors = contribs.filter((c) => c.committed >= lvl);
    const amount = slice * BigInt(contributors.length);
    prev = lvl;
    if (amount <= 0n) continue;

    const eligible = contributors
      .filter((c) => !c.folded)
      .map((c) => c.seat)
      .sort((a, b) => a - b);
    const key = eligible.join(",");

    // Merge consecutive layers with an identical eligible set (minimal pot list).
    const last = layers[layers.length - 1];
    if (last && last.key === key) last.amount += amount;
    else layers.push({ amount, eligible, key });
  }

  // Folders can out-commit every live player (a deep open-fold over shorter
  // all-ins), leaving top layer(s) with an empty eligible set. Those chips are
  // dead money and belong to the highest pot that HAS an eligible winner —
  // dropping them would destroy chips and desync the settle-up ledger.
  // (Eligibility only shrinks as levels rise, so empty layers are a suffix.)
  while (layers.length > 1 && layers[layers.length - 1]!.eligible.length === 0) {
    const orphan = layers.pop()!;
    layers[layers.length - 1]!.amount += orphan.amount;
  }

  return layers.map((l) => ({ amount: asChips(l.amount), eligible: l.eligible }));
}

/**
 * Award every pot. `winnersOf(eligible)` returns the tied winners among an
 * eligible set (a single-eligible pot returns to that seat — the uncalled bet).
 * `clockwiseFromButton` orders seats so the odd chip goes to the first eligible
 * winner clockwise from the button, per layer (docs/PLAN.md §6.6).
 */
export function awardPots(
  pots: Pot[],
  winnersOf: (eligible: number[]) => number[],
  clockwiseFromButton: (seats: number[]) => number[],
): Map<number, Chips> {
  const out = new Map<number, Chips>();
  const add = (seat: number, amt: bigint) =>
    out.set(seat, asChips(((out.get(seat) as bigint | undefined) ?? 0n) + amt));

  for (const pot of pots) {
    if (pot.eligible.length === 0 || pot.amount <= ZERO) continue;
    const winners = winnersOf(pot.eligible);
    if (winners.length === 0) continue;

    const n = BigInt(winners.length);
    const base = (pot.amount as bigint) / n;
    let remainder = (pot.amount as bigint) % n;

    for (const seat of clockwiseFromButton(winners)) {
      let share = base;
      if (remainder > 0n) {
        share += 1n;
        remainder -= 1n;
      }
      add(seat, share);
    }
  }
  return out;
}

/**
 * Order seats clockwise starting from the seat immediately left of the button
 * (the standard odd-chip rule). `seatOrder` is the table's seating order
 * (ascending seat numbers); `buttonSeat` is the current button.
 */
export function clockwiseFrom(
  buttonSeat: number,
  seatOrder: number[],
): (seats: number[]) => number[] {
  const ring = [...seatOrder].sort((a, b) => a - b);
  // First seat strictly left of the button; when the button holds the highest
  // seat number, "left of the button" wraps to the lowest seat — index 0, NOT
  // `(-1 + length) % length`, which would start the ring at the button itself.
  const found = ring.findIndex((s) => s > buttonSeat);
  const startIdx = found === -1 ? 0 : found;
  const priority = new Map<number, number>();
  for (let k = 0; k < ring.length; k++) {
    priority.set(ring[(startIdx + k) % ring.length]!, k);
  }
  return (seats: number[]) =>
    [...seats].sort((a, b) => (priority.get(a) ?? 0) - (priority.get(b) ?? 0));
}

/** Total chips across all pots — used by conservation checks. */
export function potsTotal(pots: Pot[]): Chips {
  return asChips(pots.reduce((s, p) => s + (p.amount as bigint), 0n));
}
