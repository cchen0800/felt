import type { Card } from "./card";
import { showdownWinners } from "./evaluate";
import type { Chips } from "./index";
import { awardPots, buildPots, clockwiseFrom, type Contribution } from "./pots";

/**
 * The NLH hand-lifecycle state machine (docs/PLAN.md §6.2–6.7). Pure and
 * deterministic: the shuffled deck is passed IN as data, no I/O, no clock, no
 * RNG. `applyAction` returns a NEW state (via structuredClone) so history and
 * replay fall out for free.
 *
 * v1 scope: blinds-only cash game (antes/straddles are Phase 2 per the roadmap).
 * The subtle rules that ARE implemented here: correct betting-round closure with
 * the big-blind option, the short-all-in min-raise RE-OPEN rule (per-seat), side
 * pots + uncalled-bet return via `./pots`, all-in run-out, and uncontested wins
 * that never reveal cards.
 */

export type Street = "preflop" | "flop" | "turn" | "river" | "complete";
export type SeatStatus = "active" | "folded" | "allin";

export interface Player {
  seat: number;
  holeCards: [Card, Card] | null;
  stack: bigint;
  committedThisRound: bigint;
  committedTotal: bigint;
  status: SeatStatus;
  hasActed: boolean; // has acted at least once this betting round
  canReopen: boolean; // may raise (hasn't acted since the last FULL raise)
  /** What this seat last did THIS betting round, for the UI action badge
   *  (RAISE/CALL/CHECK/…). `amount` is the total chips committed this round.
   *  Cleared on every street advance and at the start of a new hand. */
  lastAction: { kind: "fold" | "check" | "call" | "bet" | "raise" | "allin"; amount: bigint } | null;
}

export interface HandConfig {
  smallBlind: bigint;
  bigBlind: bigint;
}

export type Action =
  | { kind: "fold" }
  | { kind: "check" }
  | { kind: "call" }
  | { kind: "raise"; to: number | bigint }; // total committedThisRound to reach (a "bet" when currentBet==0)

export interface HandEvent {
  seq: number;
  type: string;
  seat?: number;
  data?: Record<string, unknown>;
}

export interface HandState {
  config: HandConfig;
  buttonSeat: number;
  street: Street;
  players: Player[]; // sorted by seat ascending
  board: Card[];
  deck: Card[];
  deckIndex: number;
  currentBet: bigint;
  minRaise: bigint;
  toAct: number | null;
  lastAggressor: number | null;
  payouts: Record<number, bigint>;
  events: HandEvent[];
}

export interface SeatInput {
  seat: number;
  stack: number | bigint;
}

const asChips = (b: bigint): Chips => b as unknown as Chips;

// ---- seat-ring helpers (clockwise = ascending seat order, wrapping) ----

function ringFrom(seats: number[], startSeat: number): number[] {
  const sorted = [...seats].sort((a, b) => a - b);
  const idx = sorted.indexOf(startSeat);
  if (idx !== -1) return [...sorted.slice(idx), ...sorted.slice(0, idx)];
  const i2 = sorted.findIndex((x) => x > startSeat);
  const st = i2 === -1 ? 0 : i2;
  return [...sorted.slice(st), ...sorted.slice(0, st)];
}

function nextSeatAfter(seats: number[], seat: number): number {
  const r = ringFrom(seats, seat);
  return r[1 % r.length]!;
}

const seatNumbers = (s: HandState): number[] => s.players.map((p) => p.seat);
const player = (s: HandState, seat: number): Player => s.players.find((p) => p.seat === seat)!;

function emit(s: HandState, type: string, seat?: number, data?: Record<string, unknown>) {
  s.events.push({ seq: s.events.length, type, seat, data });
}

function needsToAct(s: HandState, p: Player): boolean {
  return p.status === "active" && (p.committedThisRound < s.currentBet || !p.hasActed);
}

function firstNeeding(s: HandState, startSeat: number): number | null {
  for (const seat of ringFrom(seatNumbers(s), startSeat)) {
    if (needsToAct(s, player(s, seat))) return seat;
  }
  return null;
}

// ---- dealing ----

function burn(s: HandState) {
  s.deckIndex += 1;
}
function draw(s: HandState, n: number): Card[] {
  const cards = s.deck.slice(s.deckIndex, s.deckIndex + n);
  s.deckIndex += n;
  return cards;
}
function dealStreetCards(s: HandState) {
  burn(s);
  s.board.push(...draw(s, s.board.length === 0 ? 3 : 1));
}

function dealHoles(s: HandState, startSeat: number) {
  const order = ringFrom(seatNumbers(s), startSeat);
  const hands = new Map<number, Card[]>(order.map((seat) => [seat, []]));
  for (let pass = 0; pass < 2; pass++) {
    for (const seat of order) hands.get(seat)!.push(draw(s, 1)[0]!);
  }
  for (const seat of order) {
    const h = hands.get(seat)!;
    player(s, seat).holeCards = [h[0]!, h[1]!];
  }
}

function postBlind(s: HandState, seat: number, amount: bigint) {
  const p = player(s, seat);
  const pay = amount < p.stack ? amount : p.stack;
  p.stack -= pay;
  p.committedThisRound += pay;
  p.committedTotal += pay;
  if (p.stack === 0n) p.status = "allin";
  emit(s, "BLIND_POSTED", seat, { amount: pay.toString() });
}

// ---- setup ----

export function createHand(
  config: { smallBlind: number | bigint; bigBlind: number | bigint },
  seats: SeatInput[],
  buttonSeat: number,
  deck: Card[],
): HandState {
  const players: Player[] = seats
    .map((si) => ({
      seat: si.seat,
      holeCards: null,
      stack: BigInt(si.stack),
      committedThisRound: 0n,
      committedTotal: 0n,
      status: "active" as SeatStatus,
      hasActed: false,
      canReopen: true,
      lastAction: null,
    }))
    .sort((a, b) => a.seat - b.seat);

  if (players.length < 2) throw new Error("need at least 2 players");

  const bb = BigInt(config.bigBlind);
  const s: HandState = {
    config: { smallBlind: BigInt(config.smallBlind), bigBlind: bb },
    buttonSeat,
    street: "preflop",
    players,
    board: [],
    deck,
    deckIndex: 0,
    currentBet: bb,
    minRaise: bb,
    toAct: null,
    lastAggressor: null,
    payouts: {},
    events: [],
  };
  emit(s, "HAND_STARTED", undefined, { button: buttonSeat });

  const seatIds = seatNumbers(s);
  let sbSeat: number;
  let bbSeat: number;
  let firstToAct: number;
  if (players.length === 2) {
    // Heads-up: button posts SB and acts first preflop.
    sbSeat = buttonSeat;
    bbSeat = nextSeatAfter(seatIds, buttonSeat);
    firstToAct = buttonSeat;
  } else {
    const after = ringFrom(seatIds, nextSeatAfter(seatIds, buttonSeat)); // [SB, BB, UTG, ...]
    sbSeat = after[0]!;
    bbSeat = after[1]!;
    firstToAct = after[2] ?? after[0]!;
  }

  postBlind(s, sbSeat, s.config.smallBlind);
  postBlind(s, bbSeat, s.config.bigBlind);
  dealHoles(s, sbSeat);

  s.toAct = firstNeeding(s, firstToAct);
  if (s.toAct === null) settle(s); // everyone already all-in from blinds
  return s;
}

// ---- legal actions for the seat to act ----

export interface LegalActions {
  seat: number;
  canFold: boolean;
  canCheck: boolean;
  canCall: boolean;
  callAmount: bigint;
  canRaise: boolean;
  minRaiseTo: bigint;
  maxRaiseTo: bigint;
}

export function legalActions(s: HandState): LegalActions | null {
  if (s.toAct === null) return null;
  const p = player(s, s.toAct);
  const toCall = s.currentBet - p.committedThisRound;
  const callAmount = toCall < p.stack ? toCall : p.stack;
  const maxRaiseTo = p.committedThisRound + p.stack;
  const canRaise = p.canReopen && p.stack > toCall;
  let minRaiseTo = s.currentBet + s.minRaise;
  if (minRaiseTo > maxRaiseTo) minRaiseTo = maxRaiseTo; // only a short all-in is possible
  return {
    seat: s.toAct,
    canFold: true,
    canCheck: toCall === 0n,
    canCall: toCall > 0n,
    callAmount,
    canRaise,
    minRaiseTo,
    maxRaiseTo,
  };
}

// ---- apply an action ----

export function applyAction(prev: HandState, action: Action): HandState {
  const s = structuredClone(prev);
  if (s.toAct === null) throw new Error("no seat to act");
  const seat = s.toAct;
  const p = player(s, seat);
  const la = legalActions(s)!;
  // Captured before the raise case mutates s.currentBet: with no bet yet to
  // match, an aggressive action is a "bet"; otherwise it's a "raise".
  const opening = s.currentBet === 0n;

  switch (action.kind) {
    case "fold":
      p.status = "folded";
      break;
    case "check":
      if (!la.canCheck) throw new Error("cannot check facing a bet");
      break;
    case "call": {
      if (!la.canCall) throw new Error("nothing to call");
      p.stack -= la.callAmount;
      p.committedThisRound += la.callAmount;
      p.committedTotal += la.callAmount;
      if (p.stack === 0n) p.status = "allin";
      break;
    }
    case "raise": {
      const to = BigInt(action.to);
      if (!la.canRaise) throw new Error("raise not allowed (action not reopened)");
      if (to <= s.currentBet) throw new Error("raise must exceed current bet");
      if (to > la.maxRaiseTo) throw new Error("raise exceeds stack");
      if (to < la.minRaiseTo && to !== la.maxRaiseTo)
        throw new Error("raise below minimum");
      const need = to - p.committedThisRound;
      p.stack -= need;
      p.committedThisRound = to;
      p.committedTotal += need;
      if (p.stack === 0n) p.status = "allin";
      const increment = to - s.currentBet;
      s.currentBet = to;
      if (increment >= s.minRaise) {
        // full raise: reopens action for everyone else still live
        s.minRaise = increment;
        s.lastAggressor = seat;
        for (const o of s.players) if (o.seat !== seat && o.status === "active") o.canReopen = true;
      }
      // short all-in: currentBet rose but minRaise + others' reopen unchanged
      break;
    }
  }

  // Record what the seat just did, for the client's action badge. `amount` is the
  // running total committed this round, so it matches the chips shown in front.
  const allin = p.status === "allin";
  p.lastAction =
    action.kind === "fold"
      ? { kind: "fold", amount: 0n }
      : action.kind === "check"
        ? { kind: "check", amount: 0n }
        : action.kind === "call"
          ? { kind: allin ? "allin" : "call", amount: p.committedThisRound }
          : { kind: allin ? "allin" : opening ? "bet" : "raise", amount: p.committedThisRound };

  p.hasActed = true;
  p.canReopen = false; // the actor cannot act again until a later full raise reopens them
  emit(s, "ACTION", seat, { kind: action.kind, to: (action as { to?: number | bigint }).to?.toString() });

  // A fold that leaves a single player ends the hand immediately — the last
  // player standing never gets a betting "option".
  if (s.players.filter((pl) => pl.status !== "folded").length <= 1) {
    settle(s);
    return s;
  }

  s.toAct = firstNeeding(s, nextSeatAfter(seatNumbers(s), seat));
  if (s.toAct === null) settle(s);
  return s;
}

// ---- round closure / street advance / showdown ----

function settle(s: HandState) {
  const nonFolded = s.players.filter((p) => p.status !== "folded");
  if (nonFolded.length <= 1) {
    awardUncontested(s, nonFolded[0]!);
    return;
  }
  const canAct = s.players.filter((p) => p.status === "active");
  if (s.street === "river") {
    showdown(s);
    return;
  }
  if (canAct.length <= 1) {
    while (s.board.length < 5) dealStreetCards(s);
    s.street = "river";
    showdown(s);
    return;
  }
  advanceStreet(s);
}

function advanceStreet(s: HandState) {
  for (const p of s.players) {
    p.committedThisRound = 0n;
    p.lastAction = null; // a new street: last-round action badges clear
    if (p.status === "active") {
      p.hasActed = false;
      p.canReopen = true;
    }
  }
  s.currentBet = 0n;
  s.minRaise = s.config.bigBlind;
  s.lastAggressor = null;
  dealStreetCards(s);
  s.street = s.street === "preflop" ? "flop" : s.street === "flop" ? "turn" : "river";
  emit(s, "STREET_DEALT", undefined, { street: s.street, board: s.board.join(" ") });

  const firstActor = nextSeatAfter(seatNumbers(s), s.buttonSeat); // first seat left of button
  s.toAct = firstNeeding(s, firstActor);
  if (s.toAct === null) settle(s);
}

function contributions(s: HandState): Contribution[] {
  return s.players.map((p) => ({
    seat: p.seat,
    committed: asChips(p.committedTotal),
    folded: p.status === "folded",
  }));
}

function awardUncontested(s: HandState, winner: Player) {
  const total = s.players.reduce((a, p) => a + p.committedTotal, 0n);
  winner.stack += total;
  s.payouts = { [winner.seat]: total };
  s.street = "complete";
  s.toAct = null;
  emit(s, "HAND_ENDED", winner.seat, { uncontested: true, won: total.toString() });
}

function showdown(s: HandState) {
  const pots = buildPots(contributions(s));
  const board = s.board;
  const winnersOf = (eligible: number[]): number[] => {
    const seatCards = eligible.map((seat) => {
      const pl = player(s, seat);
      return { seat, cards: [...pl.holeCards!, ...board] as Card[] };
    });
    return showdownWinners(seatCards);
  };
  const order = clockwiseFrom(s.buttonSeat, seatNumbers(s));
  const awarded = awardPots(pots, winnersOf, order);

  for (const [seat, amt] of awarded) player(s, seat).stack += amt as bigint;
  s.payouts = Object.fromEntries([...awarded].map(([k, v]) => [k, v as bigint]));
  s.street = "complete";
  s.toAct = null;
  emit(s, "HAND_ENDED", undefined, { showdown: true });
}

// ---- read helpers ----

export const stackOf = (s: HandState, seat: number): bigint => player(s, seat).stack;
export const potSize = (s: HandState): bigint =>
  s.players.reduce((a, p) => a + p.committedTotal, 0n);
