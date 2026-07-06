import { evaluate7, FULL_DECK, winnerIndices, type Action, type Card, type HandState, type LegalActions, type RandomInt } from "@kig/engine";
import { BOT_PERSONAS, type BotStyle } from "@kig/protocol";

/**
 * Bot decision policies for the in-app computer opponents.
 *
 * Unlike a reactive "always call / always raise" bot, every style here reads the
 * bot's ACTUAL hand: it estimates equity by rolling the hand out with the same
 * evaluator the showdown uses (a quick Monte-Carlo vs the live opponents), then
 * decides on pot odds. The `style` is only a personality on top of that shared,
 * competent baseline — how tight, how aggressive, how bluffy — so a table of
 * bots plays like a table of different people, not four broken robots.
 *
 * The one invariant that still matters: EVERY policy chooses only from the
 * options the engine reports in `LegalActions` and never sizes a raise outside
 * [minRaiseTo, maxRaiseTo]. A bot can never submit an illegal action.
 */

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);
const chance = (rnd: RandomInt, p: number): boolean => rnd(10_000) < Math.floor(clamp01(p) * 10_000);
const pick = <T>(rnd: RandomInt, arr: T[]): T => arr[rnd(arr.length)]!;

/** A personality: dials over the equity-aware baseline. Nothing here overrides
 *  the pot-odds math — it only shifts how loose, aggressive, and bluffy a bot is. */
interface Personality {
  /** Extra equity required to call over raw pot odds. + = tighter (folds more),
   *  − = looser (a calling station makes thin/−EV calls). */
  tight: number;
  /** How often a made hand actually bets when checked to (vs pot control). */
  valueBet: number;
  /** How often a strong hand raises for value instead of just calling. */
  valueRaise: number;
  /** Base bluff frequency with a weak hand (stab / bluff-raise). */
  bluff: number;
  /** Preferred bet/raise size as a fraction of the pot. */
  size: number;
  /** Perceived-equity jitter — the Wildcard misreads its hand both ways. */
  noise: number;
}

const PERSONALITY: Record<BotStyle, Personality> = {
  // Solid, balanced reg — the default. Plays pot odds, values position lightly.
  balanced: { tight: 0.0, valueBet: 0.72, valueRaise: 0.5, bluff: 0.13, size: 0.66, noise: 0 },
  // Loose-passive: calls too much, almost never raises or bluffs. Very human leak.
  station: { tight: -0.06, valueBet: 0.22, valueRaise: 0.08, bluff: 0.03, size: 0.5, noise: 0 },
  // Loose-aggressive maniac: bets/raises and bluffs a lot — but still folds priced-out air.
  aggressive: { tight: -0.02, valueBet: 0.9, valueRaise: 0.75, bluff: 0.4, size: 0.82, noise: 0 },
  // Tight rock: only commits chips with real strength; barely bluffs.
  nit: { tight: 0.1, valueBet: 0.6, valueRaise: 0.45, bluff: 0.03, size: 0.62, noise: 0 },
  // Wildcard: competent core, but misjudges its equity and gets frisky.
  random: { tight: -0.03, valueBet: 0.55, valueRaise: 0.45, bluff: 0.26, size: 0.72, noise: 0.22 },
};

/** Total chips in the middle (all streets), used for pot odds + bet sizing. */
const potOf = (hand: HandState): bigint => hand.players.reduce((s, p) => s + p.committedTotal, 0n);

/**
 * Estimate the bot's chance of winning the hand by Monte-Carlo rollout: deal the
 * opponents random hole cards + finish the board many times and count wins (split
 * pots score fractionally). Uses the real evaluator, so the number reflects made
 * hands AND draws correctly. Iterations scale with how much board is unknown, and
 * the field is capped at 5 so a full ring stays cheap enough for the act-delay.
 */
function estimateEquity(hole: [Card, Card], board: Card[], opponents: number, rnd: RandomInt): number {
  const oppN = Math.min(Math.max(opponents, 1), 5);
  const known = new Set<string>([hole[0], hole[1], ...board]);
  const pool = FULL_DECK.filter((c) => !known.has(c));
  const needBoard = 5 - board.length;
  const draw = oppN * 2 + needBoard;
  if (draw > pool.length) return 0.5; // degenerate table — shouldn't happen in a real hand
  const iters = board.length >= 4 ? 180 : board.length === 3 ? 150 : 110;
  let score = 0;
  for (let it = 0; it < iters; it++) {
    // Partial Fisher–Yates: uniformly sample the first `draw` cards of the pool.
    for (let i = 0; i < draw; i++) {
      const j = i + rnd(pool.length - i);
      const tmp = pool[i]!;
      pool[i] = pool[j]!;
      pool[j] = tmp;
    }
    const runout = board.concat(pool.slice(oppN * 2, oppN * 2 + needBoard));
    const evals = [evaluate7([hole[0], hole[1], ...runout])];
    for (let k = 0; k < oppN; k++) evals.push(evaluate7([pool[2 * k]!, pool[2 * k + 1]!, ...runout]));
    const winners = winnerIndices(evals);
    if (winners.includes(0)) score += 1 / winners.length;
  }
  return score / iters;
}

/** Snap a raise target to a big-blind multiple (humans bet round numbers), then
 *  clamp back inside the legal window so the snap can never go illegal. */
function raiseAction(to: bigint, la: LegalActions, bb: bigint): Action {
  let t = to;
  if (bb > 0n) t = ((t + bb / 2n) / bb) * bb;
  if (t < la.minRaiseTo) t = la.minRaiseTo;
  else if (t > la.maxRaiseTo) t = la.maxRaiseTo;
  return { kind: "raise", to: t };
}

/** An opening bet of ~`fraction` of the pot (currentBet is 0 in this spot). */
function sizeBet(pot: bigint, la: LegalActions, fraction: number, rnd: RandomInt, bb: bigint): Action {
  const jitter = 0.85 + rnd(31) / 100; // 0.85–1.15, so sizes aren't robotic
  let to = BigInt(Math.round(Number(pot) * fraction * jitter));
  if (to < bb) to = bb; // never open smaller than a big blind
  return raiseAction(to, la, bb);
}

/** A raise to ~`fraction` of the post-call pot on top of the current bet. */
function sizeRaise(hand: HandState, pot: bigint, la: LegalActions, fraction: number, rnd: RandomInt, bb: bigint): Action {
  const jitter = 0.85 + rnd(31) / 100;
  const to = hand.currentBet + BigInt(Math.round(Number(pot + la.callAmount) * fraction * jitter));
  return raiseAction(to, la, bb);
}

/**
 * Choose an action for a bot of `style` from the currently-legal options, reading
 * its real equity against the live field and pricing the decision on pot odds.
 */
export function decideBotAction(style: BotStyle, hand: HandState, la: LegalActions, rnd: RandomInt): Action {
  const bb = hand.config.bigBlind;
  const me = hand.players.find((p) => p.seat === la.seat);
  // No hole cards yet (shouldn't happen once dealt) → minimal safe fallback.
  if (!me || !me.holeCards) {
    if (la.canCheck) return { kind: "check" };
    return la.canCall ? { kind: "call" } : { kind: "fold" };
  }
  const p = PERSONALITY[style] ?? PERSONALITY.balanced;
  const opponents = hand.players.filter((q) => q.seat !== me.seat && q.status !== "folded").length;
  if (opponents === 0) return la.canCheck ? { kind: "check" } : { kind: "call" };

  const pot = potOf(hand);
  let eq = estimateEquity(me.holeCards, hand.board, opponents, rnd);
  if (p.noise > 0) eq = clamp01(eq + ((rnd(2001) - 1000) / 1000) * p.noise); // wildcard misread

  // ---- Nobody has bet: check, or take the lead with a value/protection/bluff bet ----
  if (la.canCheck) {
    if (la.canRaise) {
      if (eq >= 0.66 && chance(rnd, p.valueBet)) return sizeBet(pot, la, p.size, rnd, bb);
      if (eq >= 0.5 && chance(rnd, p.valueBet * 0.5)) return sizeBet(pot, la, p.size * 0.85, rnd, bb);
      if (eq < 0.45 && chance(rnd, p.bluff)) return sizeBet(pot, la, p.size * 0.8, rnd, bb);
    }
    return { kind: "check" };
  }

  // ---- Facing a bet: raise the strong ones, bluff a few, call on price, else fold ----
  const potOdds = Number(la.callAmount) / Number(pot + la.callAmount); // equity the call needs
  if (la.canRaise && eq >= 0.72 && chance(rnd, p.valueRaise)) return sizeRaise(hand, pot, la, p.size, rnd, bb);
  if (la.canRaise && eq < 0.55) {
    const bluffP = p.bluff * (eq > 0.33 ? 1 : 0.4); // a draw bluff-raises more than pure air
    if (chance(rnd, bluffP)) return sizeRaise(hand, pot, la, p.size * 0.9, rnd, bb);
  }
  if (eq >= potOdds + p.tight) return { kind: "call" };
  return la.canFold ? { kind: "fold" } : { kind: "check" };
}

// ---- bot identity (style is encoded in the userId so it persists for free) ----

const STYLES: BotStyle[] = ["balanced", "station", "aggressive", "nit", "random"];
const NAME_POOL = BOT_PERSONAS.map((persona) => persona.name);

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
