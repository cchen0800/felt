import type { Action, LegalActions, RandomInt } from "@kig/engine";
import type { BotStyle } from "@kig/protocol";

/**
 * Bot decision policies for the in-app computer opponents. Mirrors the self-play
 * harness in tools/gameplay-loop/bots.ts, but decides over the SERVER's legal
 * actions and draws from the same unbiased `crypto.randomInt` the shuffle uses.
 *
 * The one invariant that matters: EVERY policy chooses only from the options the
 * engine reports in `LegalActions` and never sizes a raise outside
 * [minRaiseTo, maxRaiseTo]. A bot can never submit an illegal action — if the
 * engine ever accepts one, that's the engine's bug, not the bot's.
 */

const chance = (rnd: RandomInt, p: number): boolean => rnd(10_000) < Math.floor(p * 10_000);
const pick = <T>(rnd: RandomInt, arr: T[]): T => arr[rnd(arr.length)]!;

/** A raise size in [minRaiseTo, maxRaiseTo] (bigint); `shove` forces the all-in ceiling. */
function raiseTo(la: LegalActions, rnd: RandomInt, shove: boolean, bigBlind: bigint): Action {
  if (shove) return { kind: "raise", to: la.maxRaiseTo };
  const span = la.maxRaiseTo - la.minRaiseTo;
  let to = span > 0n ? la.minRaiseTo + BigInt(rnd(Number(span) + 1)) : la.minRaiseTo;
  // Humans bet round numbers. A raw draw lands on amounts like $53.31 (chips are
  // cents), which reads as noise at the table — snap to a big-blind multiple,
  // clamped back inside the legal window so the snap can never go illegal.
  if (bigBlind > 0n) {
    const snapped = ((to + bigBlind / 2n) / bigBlind) * bigBlind;
    to = snapped < la.minRaiseTo ? la.minRaiseTo : snapped > la.maxRaiseTo ? la.maxRaiseTo : snapped;
  }
  return { kind: "raise", to };
}

/**
 * Choose an action for a bot of `style` from the currently-legal options.
 *  - station: never folds — checks when free, else calls (calls off all-ins too).
 *  - aggressive: raises at almost every opportunity (often shoves), else calls.
 *  - nit: checks when free, folds to nearly any bet (rarely flats a small one).
 *  - random: uniform over the legal action kinds (fuzzes everything in between).
 */
export function decideBotAction(style: BotStyle, la: LegalActions, rnd: RandomInt, bigBlind: bigint = 0n): Action {
  switch (style) {
    case "station":
      if (la.canCheck) return { kind: "check" };
      if (la.canCall) return { kind: "call" };
      return { kind: "fold" };

    case "aggressive":
      if (la.canRaise && chance(rnd, 0.8)) return raiseTo(la, rnd, chance(rnd, 0.45), bigBlind);
      if (la.canCall) return { kind: "call" };
      if (la.canCheck) return { kind: "check" };
      return { kind: "fold" };

    case "nit":
      if (la.canCheck) return { kind: "check" };
      if (la.canCall && chance(rnd, 0.12)) return { kind: "call" };
      return la.canFold ? { kind: "fold" } : { kind: "check" };

    case "random":
    default: {
      const kinds: Action["kind"][] = [];
      if (la.canFold) kinds.push("fold");
      if (la.canCheck) kinds.push("check");
      if (la.canCall) kinds.push("call");
      if (la.canRaise) kinds.push("raise");
      const kind = pick(rnd, kinds);
      if (kind === "raise") return raiseTo(la, rnd, chance(rnd, 0.3), bigBlind);
      if (kind === "call") return { kind: "call" };
      if (kind === "check") return { kind: "check" };
      return { kind: "fold" };
    }
  }
}

// ---- bot identity (style is encoded in the userId so it persists for free) ----

const STYLES: BotStyle[] = ["station", "aggressive", "nit", "random"];
const NAME_POOL = [
  "Rocky", "Ace", "Bluffy", "Chips", "Doyle", "Gus", "Lucky", "Maverick",
  "Riva", "Slick", "Tilt", "Vegas", "Ivey", "Cadillac", "Scotty", "Fossil",
];

/** A short opaque userId that also records the bot's style: `bot_<style>_<rand>`. */
export function botUserId(style: BotStyle, rnd: RandomInt): string {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 6; i++) s += abc[rnd(abc.length)];
  return `bot_${style}_${s}`;
}

/** Recover a bot's style from its userId, or null if the id isn't a bot's. */
export function parseBot(userId: string): BotStyle | null {
  if (!userId.startsWith("bot_")) return null;
  const style = userId.split("_")[1] as BotStyle;
  return STYLES.includes(style) ? style : "random";
}

/** A table-display name not already in use, so two bots never share a name. */
export function botName(taken: Set<string>, rnd: RandomInt): string {
  const free = NAME_POOL.filter((n) => !taken.has(n));
  return pick(rnd, free.length ? free : NAME_POOL);
}
