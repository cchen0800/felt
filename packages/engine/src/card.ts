/**
 * Card model. A card is a two-character string `${Rank}${Suit}` (e.g. "Ah",
 * "Td", "2c") — human-readable, directly loggable in the event stream, and
 * exactly the format the evaluator expects. Ranks use "T" for ten.
 */

export const RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "T", "J", "Q", "K", "A"] as const;
export const SUITS = ["c", "d", "h", "s"] as const;

export type Rank = (typeof RANKS)[number];
export type Suit = (typeof SUITS)[number];
export type Card = `${Rank}${Suit}`;

/** The ordered 52-card deck (unshuffled, deterministic). */
export const FULL_DECK: readonly Card[] = SUITS.flatMap((s) => RANKS.map((r) => `${r}${s}` as Card));

const CARD_SET = new Set<string>(FULL_DECK);

export function isCard(s: string): s is Card {
  return CARD_SET.has(s);
}

export function rankOf(c: Card): Rank {
  return c[0] as Rank;
}

export function suitOf(c: Card): Suit {
  return c[1] as Suit;
}

/** 2..14 rank value (ace high) — for tiebreak inspection/tests, not evaluation. */
export function rankValue(c: Card): number {
  return RANKS.indexOf(rankOf(c)) + 2;
}
