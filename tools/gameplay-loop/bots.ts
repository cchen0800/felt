import type { Action, LegalActions } from "@felt/engine";
import type { Rng } from "./rng";

/**
 * Bot policies for self-play. EVERY policy chooses only from the options the
 * engine reports in `LegalActions` — a bot never invents an action or a raise
 * size outside [minRaiseTo, maxRaiseTo]. That keeps the harness honest: if the
 * engine ever accepts something illegal, it is the engine's bug, not the bot's.
 *
 * The mix is chosen to hit the fragile scenarios the critique targets: the
 * aggressive bot manufactures all-ins and side pots, the calling station drags
 * short stacks to showdown, the nit produces uncontested wins and fold-arounds,
 * and the random-legal bot fuzzes everything in between (including short all-ins
 * that may or may not reopen action).
 */
export interface Bot {
  readonly name: string;
  act(la: LegalActions, rng: Rng): Action;
}

/** A raise size in [minRaiseTo, maxRaiseTo]; `shove` forces the all-in ceiling. */
function raiseTo(la: LegalActions, rng: Rng, shove: boolean): Action {
  const to = shove ? la.maxRaiseTo : rng.bigintBetween(la.minRaiseTo, la.maxRaiseTo);
  return { kind: "raise", to };
}

/** Uniformly random over the currently-legal action kinds. */
export const randomLegalBot: Bot = {
  name: "random",
  act(la, rng) {
    const kinds: Action["kind"][] = [];
    if (la.canFold) kinds.push("fold");
    if (la.canCheck) kinds.push("check");
    if (la.canCall) kinds.push("call");
    if (la.canRaise) kinds.push("raise");
    const kind = rng.pick(kinds);
    if (kind === "raise") return raiseTo(la, rng, rng.chance(0.3));
    if (kind === "call") return { kind: "call" };
    if (kind === "check") return { kind: "check" };
    return { kind: "fold" };
  },
};

/** Never folds, never raises: checks when free, otherwise calls (calls off all-ins). */
export const callingStation: Bot = {
  name: "station",
  act(la) {
    if (la.canCheck) return { kind: "check" };
    if (la.canCall) return { kind: "call" };
    return { kind: "fold" }; // unreachable while it has chips, but stays legal
  },
};

/** Raises at almost every opportunity (often all-in), else calls — drives side pots. */
export const aggressiveBot: Bot = {
  name: "aggressive",
  act(la, rng) {
    if (la.canRaise && rng.chance(0.85)) return raiseTo(la, rng, rng.chance(0.55));
    if (la.canCall) return { kind: "call" };
    if (la.canCheck) return { kind: "check" };
    return { kind: "fold" };
  },
};

/** Very tight: checks when free, folds to any bet (rarely flats a tiny one). */
export const nitBot: Bot = {
  name: "nit",
  act(la, rng) {
    if (la.canCheck) return { kind: "check" };
    // Rarely flats a bet so the nit occasionally reaches showdown; otherwise folds.
    if (la.canCall && rng.chance(0.08)) return { kind: "call" };
    return la.canFold ? { kind: "fold" } : { kind: "check" };
  },
};

export const ALL_BOTS: readonly Bot[] = [randomLegalBot, callingStation, aggressiveBot, nitBot];

const byName = new Map(ALL_BOTS.map((b) => [b.name, b]));
export function botByName(name: string): Bot {
  return byName.get(name) ?? randomLegalBot;
}

/**
 * Assign a bot to each seat for one hand. With some probability the table is
 * "action-heavy" (aggressive + station only) so multiway all-ins and nested
 * side pots actually occur; otherwise it is a random mix of all four policies.
 */
export function assignBots(rng: Rng, seatCount: number): Bot[] {
  const actionHeavy = rng.chance(0.35);
  const pool: readonly Bot[] = actionHeavy ? [aggressiveBot, callingStation] : ALL_BOTS;
  return Array.from({ length: seatCount }, () => rng.pick(pool));
}
