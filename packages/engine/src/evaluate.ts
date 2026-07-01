/// <reference path="./pokersolver.d.ts" />
import pokersolver from "pokersolver";
import type { Card } from "./card";

const { Hand } = pokersolver;

/**
 * Best-5-of-7 evaluation, wrapped around the battle-tested `pokersolver`
 * (docs/PLAN.md §6.7). The engine compares opaque `Evaluated` handles and never
 * re-implements hand ranking. Swappable for a 2+2 lookup later with no caller
 * change. Reveal/muck is presentation — this only decides who wins.
 */
export interface Evaluated {
  /** Opaque solved-hand handle from pokersolver. */
  readonly _h: import("pokersolver").SolvedHand;
  /** Human-readable category, e.g. "Flush", "Two Pair". */
  readonly name: string;
}

/** Evaluate a player's 5-7 cards (hole + board). */
export function evaluate7(cards: Card[]): Evaluated {
  const h = Hand.solve(cards as unknown as string[]);
  return { _h: h, name: h.name };
}

/**
 * Given evaluated hands, return the indices of the winner(s). Ties (identical
 * best-5, e.g. both playing the board) return multiple indices — the caller
 * splits the pot.
 */
export function winnerIndices(hands: Evaluated[]): number[] {
  if (hands.length === 0) return [];
  const winning = Hand.winners(hands.map((h) => h._h));
  const out: number[] = [];
  hands.forEach((h, i) => {
    if (winning.includes(h._h)) out.push(i);
  });
  return out;
}

/**
 * Convenience for showdown: given each eligible seat's 7 cards, return the
 * winning seats. Used as the `winnersOf` callback to award a pot layer.
 */
export function showdownWinners(seatCards: { seat: number; cards: Card[] }[]): number[] {
  const evals = seatCards.map((s) => evaluate7(s.cards));
  return winnerIndices(evals).map((i) => seatCards[i]!.seat);
}
