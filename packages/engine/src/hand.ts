import type { Card } from "./card";
import { showdownWinners } from "./evaluate";
import type { Chips } from "./index";
import { buildPots, clockwiseFrom, type Contribution } from "./pots";

/**
 * The NLH hand-lifecycle state machine (docs/PLAN.md §6.2–6.7). Pure and
 * deterministic: the shuffled deck is passed IN as data, no I/O, no clock, no
 * RNG. `applyAction` returns a NEW state (via structuredClone) so history and
 * replay fall out for free.
 *
 * Implemented rules: correct betting-round closure with the big-blind (and
 * straddler) option, the short-all-in min-raise RE-OPEN rule (per-seat), side
 * pots + uncalled-bet return via `./pots`, all-in run-out, uncontested wins that
 * never reveal cards, plus the Phase-2 action features:
 *   - BOMB POTS (`opts.bombPot`): no blinds; every seat antes; straight to the
 *     flop; then either normal flop betting ("flop") or a full no-betting runout
 *     to showdown ("river").
 *   - UTG STRADDLE (`opts.straddleSeat`): a live 2×BB posted before the deal that
 *     sets the current bet, makes the min re-raise 2× the straddle, and gives the
 *     straddler the last option preflop.
 *   - RUN IT TWICE (`opts.offerRunout` + `runOut`): an all-in runout PAUSES at
 *     `pendingRunout` so the caller can collect a run-it-once/twice choice, then
 *     `runOut(state, n)` deals the remaining board n times and splits each pot.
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

/**
 * How a hand may be dealt beyond the default blinds-only cash hand.
 */
export interface CreateHandOptions {
  /** UTG straddle: this seat (must be first-to-act preflop = UTG, 3+ handed)
   *  posts a live straddle before the deal. */
  straddleSeat?: number;
  /** Straddle size; defaults to 2× the big blind. */
  straddleAmount?: number | bigint;
  /** Bomb pot: no blinds; every seat antes; deal straight to the flop. In "flop"
   *  mode normal betting resumes on the flop; in "river" mode the whole board runs
   *  out with no betting to showdown. */
  bombPot?: { ante: number | bigint; mode: "flop" | "river" };
  /** When true, an all-in runout (≥2 contesting with cards to come) PAUSES at
   *  `pendingRunout` so the caller can offer run-it-twice, then call `runOut`.
   *  When false (default) the runout deals a single board immediately. */
  offerRunout?: boolean;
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
  // ---- Phase-2 feature state ----
  /** A bomb-pot hand (surfaced as a client marker); null on a normal hand. */
  bombPot: { ante: bigint; mode: "flop" | "river" } | null;
  /** The seat that posted a UTG straddle this hand, or null. */
  straddleSeat: number | null;
  /** The caller wants all-in runouts to pause for a run-it-twice choice. */
  offerRunout: boolean;
  /** True while the hand is all-in and waiting for `runOut` (run-it-N choice). */
  pendingRunout: boolean;
  /** How many boards the hand was run (1 normally, 2 when run twice). */
  runs: number;
  /** The full board of each run (`boards[0] === board`). Empty until showdown. */
  boards: Card[][];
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
function draw(s: HandState, count: number): Card[] {
  const cards = s.deck.slice(s.deckIndex, s.deckIndex + count);
  s.deckIndex += count;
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

/**
 * A bomb-pot ante: a dead, equal forced contribution straight into the pot
 * (`committedTotal`), NOT part of the upcoming flop betting round. A seat too
 * short for the full ante posts what it has and is all-in for less (→ side pot).
 */
function postAnte(s: HandState, seat: number, amount: bigint) {
  const p = player(s, seat);
  const pay = amount < p.stack ? amount : p.stack;
  p.stack -= pay;
  p.committedTotal += pay;
  if (p.stack === 0n) p.status = "allin";
  emit(s, "ANTE_POSTED", seat, { amount: pay.toString() });
}

// ---- setup ----

export function createHand(
  config: { smallBlind: number | bigint; bigBlind: number | bigint },
  seats: SeatInput[],
  buttonSeat: number,
  deck: Card[],
  opts: CreateHandOptions = {},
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
    bombPot: null,
    straddleSeat: null,
    offerRunout: opts.offerRunout ?? false,
    pendingRunout: false,
    runs: 1,
    boards: [],
  };
  emit(s, "HAND_STARTED", undefined, { button: buttonSeat });

  const seatIds = seatNumbers(s);

  // ---- Bomb pot: no blinds; everyone antes; straight to the flop. ----
  if (opts.bombPot) {
    const ante = BigInt(opts.bombPot.ante);
    if (ante <= 0n) throw new Error("bomb-pot ante must be positive");
    s.bombPot = { ante, mode: opts.bombPot.mode };
    const first = nextSeatAfter(seatIds, buttonSeat); // first seat left of the button

    for (const seat of ringFrom(seatIds, first)) postAnte(s, seat, ante);
    dealHoles(s, first);

    // Deal the flop, then open a fresh betting round on it.
    burn(s);
    s.board.push(...draw(s, 3));
    s.street = "flop";
    emit(s, "STREET_DEALT", undefined, { street: "flop", board: s.board.join(" "), bombPot: true });
    s.currentBet = 0n;
    s.minRaise = bb;
    for (const p of s.players) {
      p.committedThisRound = 0n;
      if (p.status === "active") {
        p.hasActed = false;
        p.canReopen = true;
      }
    }

    if (opts.bombPot.mode === "river") {
      // No betting at all — run the remaining board out and show down.
      _runOut(s, 1);
    } else {
      s.toAct = firstNeeding(s, first);
      if (s.toAct === null) settle(s); // e.g. everyone short all-in from antes
    }
    return s;
  }

  // ---- Normal hand: blinds (+ optional UTG straddle). ----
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

  // UTG straddle (3+ handed; the straddler must be UTG = the preflop first-actor,
  // and must be able to cover more than the straddle so they keep chips behind).
  if (opts.straddleSeat != null && players.length >= 3 && opts.straddleSeat === firstToAct) {
    const straddle = opts.straddleAmount != null ? BigInt(opts.straddleAmount) : bb * 2n;
    const straddler = player(s, opts.straddleSeat);
    if (straddle > s.currentBet && straddle < straddler.stack) {
      postBlind(s, opts.straddleSeat, straddle);
      emit(s, "STRADDLE_POSTED", opts.straddleSeat, { amount: straddle.toString() });
      s.currentBet = straddle;
      s.minRaise = straddle; // min re-raise-to = currentBet + minRaise = 2× straddle
      s.straddleSeat = opts.straddleSeat;
      firstToAct = nextSeatAfter(seatIds, opts.straddleSeat); // action moves left of the straddler
    }
  }

  dealHoles(s, sbSeat);

  s.toAct = firstNeeding(s, firstToAct);
  if (s.toAct === null) settle(s); // everyone already all-in from blinds/straddle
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
  if (s.pendingRunout) throw new Error("hand is awaiting a run-it-twice choice");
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
  // River complete (all-in on the river, or a river check-down): show down now.
  if (s.board.length >= 5 || s.street === "river") {
    _runOut(s, 1);
    return;
  }
  const canAct = s.players.filter((p) => p.status === "active");
  if (canAct.length <= 1) {
    // Action is closed with ≥2 contesting and cards still to come — an all-in
    // runout. Pause for a run-it-twice choice if the caller asked; else run once.
    if (s.offerRunout) {
      s.pendingRunout = true;
      s.toAct = null;
      emit(s, "RUNOUT_PENDING", undefined, { cardsToCome: 5 - s.board.length });
      return;
    }
    _runOut(s, 1);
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
  s.pendingRunout = false;
  s.runs = 1;
  s.boards = s.board.length ? [[...s.board]] : [];
  emit(s, "HAND_ENDED", winner.seat, { uncontested: true, won: total.toString() });
}

/** Best 5-of-7 winners among an eligible set on a SPECIFIC board (per run). */
function winnersOnBoard(s: HandState, board: Card[], eligible: number[]): number[] {
  const seatCards = eligible.map((seat) => ({
    seat,
    cards: [...player(s, seat).holeCards!, ...board] as Card[],
  }));
  return showdownWinners(seatCards);
}

/**
 * Deal the remaining board `runs` times and award the pots. Mutates `s` in place
 * (callers clone first). Handles the ordinary single-board showdown (board
 * already complete → no cards drawn, just evaluate) and multi-board run-it-twice.
 *
 * Chip conservation (property-tested): each pot layer P split into `runs` shares
 * of `floor(P/runs)` with the `P mod runs` odd chips going to the EARLIER runs;
 * within a run the layer is split among that board's winners with the odd chip
 * walked clockwise from the button. Both remainders sum back to exactly P.
 */
function _runOut(s: HandState, runs: number) {
  const n = runs < 1 ? 1 : runs;
  s.pendingRunout = false;
  s.runs = n;

  const pots = buildPots(contributions(s));
  const order = clockwiseFrom(s.buttonSeat, seatNumbers(s));
  const prefix = [...s.board]; // cards already on the felt are shared across runs
  const boards: Card[][] = [];
  const agg: Record<number, bigint> = {};
  const add = (seat: number, amt: bigint) => {
    agg[seat] = (agg[seat] ?? 0n) + amt;
  };

  for (let r = 0; r < n; r++) {
    // Complete this run's board from the shared prefix, dealing each remaining
    // street with a burn — distinct cards per run (the deck advances between runs).
    const board = [...prefix];
    while (board.length < 5) {
      burn(s);
      board.push(...draw(s, board.length === 0 ? 3 : 1));
    }
    boards.push(board);
    if (n > 1) emit(s, "RUN_BOARD", undefined, { run: r + 1, board: board.join(" ") });

    for (const pot of pots) {
      const potAmt = pot.amount as bigint;
      if (pot.eligible.length === 0 || potAmt <= 0n) continue;
      const base = potAmt / BigInt(n);
      const rem = potAmt % BigInt(n);
      const runPot = base + (BigInt(r) < rem ? 1n : 0n); // odd chip → earlier runs
      if (runPot <= 0n) continue;
      const winners = winnersOnBoard(s, board, pot.eligible);
      if (winners.length === 0) continue;
      const w = BigInt(winners.length);
      const wbase = runPot / w;
      let wrem = runPot % w;
      for (const seat of order(winners)) {
        let share = wbase;
        if (wrem > 0n) {
          share += 1n;
          wrem -= 1n;
        }
        // A per-run pot share smaller than the number of tied winners leaves some
        // winners with 0 (the odd chip already went to the earlier button seats) —
        // don't record a 0 payout; the chips that exist are fully distributed.
        if (share > 0n) add(seat, share);
      }
    }
  }

  for (const [seat, amt] of Object.entries(agg)) player(s, Number(seat)).stack += amt;
  s.payouts = agg;
  s.boards = boards;
  s.board = boards[0]!;
  s.street = "complete";
  s.toAct = null;
  emit(s, "HAND_ENDED", undefined, { showdown: true, runs: n });
}

/**
 * Resolve a paused all-in runout by dealing the remaining board `runs` times.
 * Only valid when `state.pendingRunout` is true (an all-in with ≥1 card to come
 * and `offerRunout` was set). Returns a NEW completed state.
 */
export function runOut(prev: HandState, runs: number): HandState {
  const s = structuredClone(prev);
  if (!s.pendingRunout) throw new Error("no runout pending");
  _runOut(s, runs);
  return s;
}

// ---- read helpers ----

export const stackOf = (s: HandState, seat: number): bigint => player(s, seat).stack;
export const potSize = (s: HandState): bigint =>
  s.players.reduce((a, p) => a + p.committedTotal, 0n);
