import { describe, it, expect } from "vitest";
import { FULL_DECK, type Card } from "./card";
import { mulberry32, shuffle } from "./shuffle";
import {
  createHand,
  applyAction,
  legalActions,
  runOut,
  stackOf,
  potSize,
  type HandState,
} from "./hand";

/** Build a 52-card deck whose first cards are exactly `prefix`, rest arbitrary. */
function deckWith(prefix: string[]): Card[] {
  const p = prefix as Card[];
  const rest = FULL_DECK.filter((c) => !p.includes(c));
  return [...p, ...rest];
}

// ---------------------------------------------------------------------------
// Bomb pots
// ---------------------------------------------------------------------------

describe("bomb pot — flop mode", () => {
  it("everyone antes, skips preflop, opens betting on the flop", () => {
    let s = createHand(
      { smallBlind: 1, bigBlind: 2 },
      [
        { seat: 0, stack: 100 },
        { seat: 1, stack: 100 },
        { seat: 2, stack: 100 },
      ],
      0,
      deckWith([]),
      { bombPot: { ante: 10, mode: "flop" } },
    );

    // No blinds — every seat posted the same 10-chip ante into the pot.
    for (const seat of [0, 1, 2]) {
      expect(stackOf(s, seat)).toBe(90n);
      expect(s.players.find((p) => p.seat === seat)!.committedTotal).toBe(10n);
    }
    expect(s.street).toBe("flop");
    expect(s.board.length).toBe(3);
    expect(potSize(s)).toBe(30n);
    expect(s.currentBet).toBe(0n); // a fresh betting round opens on the flop
    expect(s.bombPot).toEqual({ ante: 10n, mode: "flop" });
    // First to act on the flop is the first live seat left of the button.
    expect(s.toAct).toBe(1);
    const la = legalActions(s)!;
    expect(la.canCheck).toBe(true);
    expect(la.canRaise).toBe(true);
  });
});

describe("bomb pot — river mode", () => {
  it("runs the whole board out with no betting and awards the antes", () => {
    // holes: s1=[d0,d3], s2=[d1,d4], s0=[d2,d5]; board = d7 d8 d9 d11 d13
    const deck = deckWith([
      "2c", "3h", "As", "7d", "8c", "Ks", // s1=2c7d, s2=3h8c, s0=AsKs
      "4d", "Qs", "Js", "Ts", "5c", "2d", "6c", "9h",
    ]);
    // Board = Qs Js Ts 2d 9h → seat0 (As Ks) makes a royal flush.
    const s = createHand(
      { smallBlind: 1, bigBlind: 2 },
      [
        { seat: 0, stack: 100 },
        { seat: 1, stack: 100 },
        { seat: 2, stack: 100 },
      ],
      0,
      deck,
      { bombPot: { ante: 10, mode: "river" } },
    );

    expect(s.street).toBe("complete");
    expect(s.board.join(" ")).toBe("Qs Js Ts 2d 9h");
    expect(s.payouts[0]).toBe(30n);
    expect(stackOf(s, 0)).toBe(120n); // 90 behind + 30 pot
    expect(stackOf(s, 1)).toBe(90n);
    expect(stackOf(s, 2)).toBe(90n);
    expect(stackOf(s, 0) + stackOf(s, 1) + stackOf(s, 2)).toBe(300n);
  });

  it("a short stack antes all-in for less → correct side pot", () => {
    // seat1 has only 5, ante is 10 → all-in for 5. holes: s1=AhAd,s2=QhQd,s0=KhKd
    const deck = deckWith([
      "Ah", "Qh", "Kh", "Ad", "Qd", "Kd",
      "3c", "2c", "5d", "7s", "4c", "9h", "6c", "Jc",
    ]);
    // Board = 2c 5d 7s 9h Jc → main: s1 (AA); side: s0 (KK) over s2 (QQ).
    const s = createHand(
      { smallBlind: 1, bigBlind: 2 },
      [
        { seat: 0, stack: 100 },
        { seat: 1, stack: 5 },
        { seat: 2, stack: 100 },
      ],
      0,
      deck,
      { bombPot: { ante: 10, mode: "river" } },
    );

    expect(s.street).toBe("complete");
    // main pot 15 (5×3) → seat1; side pot 10 (5×2) → seat0.
    expect(stackOf(s, 1)).toBe(15n); // all-in 5, wins main 15
    expect(stackOf(s, 0)).toBe(100n); // 90 behind + 10 side
    expect(stackOf(s, 2)).toBe(90n); // 90 behind, loses
    expect(stackOf(s, 0) + stackOf(s, 1) + stackOf(s, 2)).toBe(205n);
  });
});

// ---------------------------------------------------------------------------
// UTG straddle
// ---------------------------------------------------------------------------

describe("UTG straddle", () => {
  it("posts a live 2×BB, makes min re-raise 2× straddle, gives the straddler the option", () => {
    // 4-handed, button 0 → SB 1, BB 2, UTG 3. seat 3 straddles.
    let s = createHand(
      { smallBlind: 1, bigBlind: 2 },
      [
        { seat: 0, stack: 200 },
        { seat: 1, stack: 200 },
        { seat: 2, stack: 200 },
        { seat: 3, stack: 200 },
      ],
      0,
      deckWith([]),
      { straddleSeat: 3 },
    );

    expect(s.straddleSeat).toBe(3);
    expect(s.currentBet).toBe(4n); // 2× BB
    expect(s.players.find((p) => p.seat === 3)!.committedThisRound).toBe(4n);
    // Action starts left of the straddler (the button, here).
    expect(s.toAct).toBe(0);
    const la0 = legalActions(s)!;
    expect(la0.callAmount).toBe(4n);
    expect(la0.minRaiseTo).toBe(8n); // currentBet 4 + minRaise 4 = 2× straddle

    // Everyone just calls the straddle; action returns to the straddler's OPTION.
    s = applyAction(s, { kind: "call" }); // btn calls 4
    s = applyAction(s, { kind: "call" }); // SB completes to 4
    s = applyAction(s, { kind: "call" }); // BB completes to 4
    expect(s.toAct).toBe(3); // the straddler still has the option
    const la3 = legalActions(s)!;
    expect(la3.canCheck).toBe(true);
    expect(la3.canRaise).toBe(true);

    s = applyAction(s, { kind: "check" }); // straddler checks → flop
    expect(s.street).toBe("flop");
    expect(potSize(s)).toBe(16n); // 4 seats × 4
  });

  it("is ignored heads-up (no UTG)", () => {
    const s = createHand(
      { smallBlind: 1, bigBlind: 2 },
      [
        { seat: 0, stack: 200 },
        { seat: 1, stack: 200 },
      ],
      0,
      deckWith([]),
      { straddleSeat: 0 },
    );
    expect(s.straddleSeat).toBeNull();
    expect(s.currentBet).toBe(2n); // just the big blind
  });
});

// ---------------------------------------------------------------------------
// Run it twice
// ---------------------------------------------------------------------------

describe("run it twice", () => {
  it("pauses at an all-in runout when offerRunout is set", () => {
    let s = createHand(
      { smallBlind: 1, bigBlind: 2 },
      [
        { seat: 0, stack: 100 },
        { seat: 1, stack: 100 },
      ],
      0,
      deckWith([]),
      { offerRunout: true },
    );
    s = applyAction(s, { kind: "raise", to: 100 }); // btn/SB shoves
    s = applyAction(s, { kind: "call" }); // BB calls all-in

    expect(s.pendingRunout).toBe(true);
    expect(s.toAct).toBeNull();
    expect(s.street).not.toBe("complete");
    expect(() => applyAction(s, { kind: "check" })).toThrow(); // no action while paused
  });

  it("splits the pot across two DISTINCT boards, one each", () => {
    // HU. holes: s0=[d0,d2]=As Ah, s1=[d1,d3]=Ks Kh.
    // Board0 = d5 d6 d7 d9 d11 = 2c 5d 7s 9h Jc → AA beats KK (seat0).
    // Board1 = d13 d14 d15 d17 d19 = Kd Kc 2h 5s 8d → quad K (seat1).
    const deck = deckWith([
      "As", "Ks", "Ah", "Kh", // holes
      "2d", "2c", "5d", "7s", "3d", "9h", "4d", "Jc", // run0: burn,flop,burn,turn,burn,river
      "6d", "Kd", "Kc", "2h", "7d", "5s", "8s", "8d", // run1: burn,flop,burn,turn,burn,river
    ]);
    let s = createHand(
      { smallBlind: 1, bigBlind: 2 },
      [
        { seat: 0, stack: 100 },
        { seat: 1, stack: 100 },
      ],
      0,
      deck,
      { offerRunout: true },
    );
    s = applyAction(s, { kind: "raise", to: 100 });
    s = applyAction(s, { kind: "call" });
    expect(s.pendingRunout).toBe(true);

    s = runOut(s, 2);
    expect(s.street).toBe("complete");
    expect(s.runs).toBe(2);
    expect(s.boards.length).toBe(2);
    expect(s.boards[0]!.join(" ")).toBe("2c 5d 7s 9h Jc");
    expect(s.boards[1]!.join(" ")).toBe("Kd Kc 2h 5s 8d");
    // Distinct cards: the two boards share nothing (preflop all-in).
    expect(s.boards[0]!.some((c) => s.boards[1]!.includes(c))).toBe(false);
    // Pot 200 → half each board: seat0 wins run 1 (100), seat1 wins run 2 (100).
    expect(s.payouts[0]).toBe(100n);
    expect(s.payouts[1]).toBe(100n);
    expect(stackOf(s, 0)).toBe(100n);
    expect(stackOf(s, 1)).toBe(100n);
  });

  it("run it ONCE via runOut(1) matches a normal single-board showdown", () => {
    const deck = deckWith([
      "As", "Ks", "Ah", "Kh",
      "2d", "2c", "5d", "7s", "3d", "9h", "4d", "Jc",
    ]);
    let s = createHand(
      { smallBlind: 1, bigBlind: 2 },
      [
        { seat: 0, stack: 100 },
        { seat: 1, stack: 100 },
      ],
      0,
      deck,
      { offerRunout: true },
    );
    s = applyAction(s, { kind: "raise", to: 100 });
    s = applyAction(s, { kind: "call" });
    s = runOut(s, 1);
    expect(s.runs).toBe(1);
    expect(s.board.join(" ")).toBe("2c 5d 7s 9h Jc"); // AA holds
    expect(s.payouts[0]).toBe(200n);
    expect(stackOf(s, 0)).toBe(200n);
    expect(stackOf(s, 1)).toBe(0n);
  });

  it("never records a 0-chip payout when a run's chopped share rounds away (seed-3 repro)", () => {
    // A blind all-in for 1 vs a full stack, run twice: the 2-chip main pot halves
    // to 1 chip per board; a chop on a board can't split 1 chip, so the odd-chip
    // rule hands it to one winner and the other must NOT appear as a 0 payout.
    const deck = ["6d","Jc","Js","6s","8c","4s","9d","9c","Ts","4d","5h","Qc","Kc","Kd","Qd","Jh","4h","3h","Td","5s","8s","7h","2s","Tc","Ac","7c","7s","As","8h","3s","Ad","5c","9h","9s","3d","5d","Qh","Ah","2d","4c","2h","Ks","Th","Kh","3c","6c","2c","8d","6h","Jd","Qs","7d"] as Card[];
    let s = createHand(
      { smallBlind: 1, bigBlind: 2 },
      [
        { seat: 0, stack: 1 }, // all-in from the small blind
        { seat: 1, stack: 20 },
      ],
      0,
      deck,
      { offerRunout: true },
    );
    s = applyAction(s, { kind: "check" }); // BB checks its option → all-in runout
    expect(s.pendingRunout).toBe(true);
    s = runOut(s, 2);
    expect(s.street).toBe("complete");
    for (const amt of Object.values(s.payouts)) expect(amt > 0n).toBe(true); // no 0 entries
    const paid = Object.values(s.payouts).reduce((a, v) => a + v, 0n);
    expect(paid).toBe(3n); // the whole pot (1 + 2)
    expect(stackOf(s, 0) + stackOf(s, 1)).toBe(21n); // chips conserved
  });

  it("without offerRunout, an all-in still auto-runs a single board (back-compat)", () => {
    let s = createHand(
      { smallBlind: 1, bigBlind: 2 },
      [
        { seat: 0, stack: 100 },
        { seat: 1, stack: 100 },
      ],
      0,
      deckWith([]),
    );
    s = applyAction(s, { kind: "raise", to: 100 });
    s = applyAction(s, { kind: "call" });
    expect(s.street).toBe("complete");
    expect(s.pendingRunout).toBe(false);
    expect(s.runs).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Property: run-it-twice conserves chips exactly (incl. odd pots + side pots)
// ---------------------------------------------------------------------------

describe("fuzz: run-it-twice conserves chips across boards", () => {
  it("500 seeded all-in hands run twice: pot fully paid, nothing created or lost", () => {
    for (let seed = 1; seed <= 500; seed++) {
      const rand = mulberry32(seed);
      const nPlayers = 2 + rand(5); // 2..6
      const seats = Array.from({ length: nPlayers }, (_, i) => ({
        seat: i,
        // Include blind all-ins (stack 1) and tiny stacks → sub-winner run shares
        // and odd chips, the fragile run-it-twice granularity cases.
        stack: 1 + rand(300),
      }));
      const total = seats.reduce((a, x) => a + BigInt(x.stack), 0n);
      const button = seats[rand(nPlayers)]!.seat;
      let s: HandState = createHand({ smallBlind: 1, bigBlind: 2 }, seats, button, shuffle(FULL_DECK, rand), {
        offerRunout: true,
      });

      // Drive everyone all-in preflop (shove if you can, else call).
      let guard = 0;
      while (!s.pendingRunout && s.street !== "complete") {
        if (++guard > 200) throw new Error(`seed ${seed}: did not resolve`);
        const la = legalActions(s)!;
        if (la.canRaise) s = applyAction(s, { kind: "raise", to: la.maxRaiseTo });
        else if (la.canCall) s = applyAction(s, { kind: "call" });
        else s = applyAction(s, { kind: "check" });
      }

      const runs = 1 + rand(2); // 1 or 2
      if (s.pendingRunout) s = runOut(s, runs);

      expect(s.street).toBe("complete");
      // Chips conserved exactly.
      expect(s.players.reduce((a, p) => a + p.stack, 0n)).toBe(total);
      for (const p of s.players) expect(p.stack >= 0n).toBe(true);
      // The whole pot was paid out, and no winner is recorded with a 0 share.
      const paid = Object.values(s.payouts).reduce((a, v) => a + v, 0n);
      expect(paid).toBe(s.players.reduce((a, p) => a + p.committedTotal, 0n));
      for (const amt of Object.values(s.payouts)) expect(amt > 0n).toBe(true);
      // Each run's board is internally 5 distinct cards.
      for (const b of s.boards) {
        expect(b.length).toBe(5);
        expect(new Set(b).size).toBe(5);
      }
      if (s.runs === 2) {
        // Preflop all-in → the two boards are fully disjoint.
        expect(s.boards[0]!.some((c) => s.boards[1]!.includes(c))).toBe(false);
      }
    }
  }, 60_000);
});
