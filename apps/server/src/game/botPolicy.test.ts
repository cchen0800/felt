import { describe, it, expect } from "vitest";
import { mulberry32, type Card, type HandState, type LegalActions } from "@kig/engine";
import { decideBotAction } from "./botPolicy";

// A minimal heads-up spot for exercising decideBotAction directly. It reads only
// the acting player's hole cards, the board, committedTotal (pot), currentBet and
// config — and it is handed the legal actions — so we can craft exact scenarios
// without driving a whole hand. Seat 0 is the bot to act; seat 1 is a live villain.
function spot(hole: [Card, Card], board: Card[], pot: bigint, currentBet: bigint): HandState {
  const half = pot / 2n;
  return {
    config: { smallBlind: 100n, bigBlind: 200n },
    buttonSeat: 0,
    street: board.length >= 3 ? "flop" : "preflop",
    players: [
      { seat: 0, holeCards: hole, stack: 1_000_000n, committedThisRound: 0n, committedTotal: half, status: "active", hasActed: false, canReopen: true, lastAction: null },
      { seat: 1, holeCards: null, stack: 1_000_000n, committedThisRound: currentBet, committedTotal: half, status: "active", hasActed: true, canReopen: true, lastAction: null },
    ],
    board,
    deck: [],
    deckIndex: 0,
    currentBet,
    minRaise: 200n,
    toAct: 0,
    lastAggressor: 1,
    payouts: {},
    events: [],
    bombPot: null,
    straddleSeat: null,
    offerRunout: false,
    pendingRunout: false,
    runs: 1,
    boards: [],
  } as unknown as HandState;
}

/** Legal actions for facing a bet of `toCall` (raising still open). */
const facingBet = (toCall: bigint): LegalActions => ({
  seat: 0,
  canFold: true,
  canCheck: false,
  canCall: true,
  callAmount: toCall,
  canRaise: true,
  minRaiseTo: toCall * 2n,
  maxRaiseTo: 1_000_000n,
});

/** Tally the action kinds a style takes in a spot across many seeds (deterministic). */
function kindsOver(seeds: number, style: Parameters<typeof decideBotAction>[0], hand: HandState, la: LegalActions) {
  const t = { fold: 0, check: 0, call: 0, bet: 0, raise: 0 };
  for (let s = 1; s <= seeds; s++) {
    const a = decideBotAction(style, hand, la, mulberry32(s * 7919));
    if (a.kind === "raise") t[hand.currentBet === 0n ? "bet" : "raise"]++;
    else t[a.kind]++;
  }
  return t;
}

describe("decideBotAction reads the actual hand", () => {
  it("never folds the nuts to a bet (royal flush)", () => {
    // A♥K♥ on Q♥J♥T♥ is the stone nuts — equity ≈ 1.0.
    const hand = spot(["Ah", "Kh"], ["Qh", "Jh", "Th"], 2000n, 1000n);
    const la = facingBet(1000n);
    for (const style of ["nit", "station", "balanced", "aggressive", "random"] as const) {
      const t = kindsOver(40, style, hand, la);
      expect(t.fold).toBe(0); // it always continues (calls or value-raises)
      expect(t.call + t.bet + t.raise).toBe(40);
    }
  });

  it("a rock never calls an overbet with air (7-high, no draw)", () => {
    // 7♣2♦ on A♥K♠Q♦ is ~7-high with no pair and no draw — a trivial fold.
    const hand = spot(["7c", "2d"], ["Ah", "Ks", "Qd"], 2000n, 3000n); // 1.5× pot overbet
    const t = kindsOver(60, "nit", hand, facingBet(3000n));
    expect(t.call).toBe(0); // a disciplined bot never flats an overbet with nothing
    expect(t.fold).toBeGreaterThan(50); // and folds it the overwhelming majority of the time
  });

  it("a calling station calls far more than a rock in the same thin spot", () => {
    // Weak holding facing a small (quarter-pot) bet: the price is the same, but the
    // personalities diverge — the station peels, the rock lets it go.
    const hand = spot(["7c", "2d"], ["Ah", "Ks", "Qd"], 2000n, 500n);
    const la = facingBet(500n);
    const nit = kindsOver(200, "nit", hand, la);
    const station = kindsOver(200, "station", hand, la);
    expect(station.call).toBeGreaterThan(nit.call);
    expect(nit.fold).toBeGreaterThan(station.fold);
  });
});
