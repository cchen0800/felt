import { describe, it, expect } from "vitest";
import { FULL_DECK, type Card } from "./card";
import { mulberry32, shuffle } from "./shuffle";
import {
  createHand,
  applyAction,
  legalActions,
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

// Deal order (starts at SB = first seat left of button), two passes:
//   pass0: sb, next, ...   pass1: sb, next, ...
// then burn+flop(3), burn+turn(1), burn+river(1).

describe("blinds & uncontested win", () => {
  it("3-handed fold-around gives the BB the blinds", () => {
    // seats 0(btn),1(SB),2(BB), stacks 100, blinds 1/2
    let s = createHand({ smallBlind: 1, bigBlind: 2 }, [
      { seat: 0, stack: 100 },
      { seat: 1, stack: 100 },
      { seat: 2, stack: 100 },
    ], 0, deckWith([]));

    expect(s.toAct).toBe(0); // UTG = button in 3-handed
    s = applyAction(s, { kind: "fold" }); // seat 0 folds
    expect(s.toAct).toBe(1);
    s = applyAction(s, { kind: "fold" }); // SB folds -> BB wins uncontested

    expect(s.street).toBe("complete");
    expect(stackOf(s, 2)).toBe(101n); // BB: 100 - 2 posted + 3 pot = 101 (won SB's 1)
    expect(stackOf(s, 1)).toBe(99n); // SB lost 1
    expect(stackOf(s, 0)).toBe(100n); // button untouched
    expect(s.payouts[2]).toBe(3n);
  });
});

describe("heads-up ordering", () => {
  it("button posts SB and acts first preflop", () => {
    let s = createHand({ smallBlind: 1, bigBlind: 2 }, [
      { seat: 0, stack: 100 },
      { seat: 1, stack: 100 },
    ], 0, deckWith([]));
    expect(s.toAct).toBe(0); // button/SB acts first preflop
    const la = legalActions(s)!;
    expect(la.callAmount).toBe(1n); // SB owes 1 to match BB
  });
});

describe("full hand to showdown (rigged deck)", () => {
  it("awards the whole pot to the best hand, checked down", () => {
    // holes: seat1=[deck0,deck3], seat2=[deck1,deck4], seat0=[deck2,deck5]
    // board: burn d6, flop d7 d8 d9, burn d10, turn d11, burn d12, river d13
    const deck = deckWith([
      "2c", "3h", "As", "7d", "8c", "Ks", // holes: s1=2c7d, s2=3h8c, s0=AsKs
      "4d", "Qs", "Js", "Ts", "5c", "2d", "6c", "9h", // burn/flop/burn/turn/burn/river
    ]);
    // Board = Qs Js Ts 2d 9h ; seat0 = As Ks -> Royal flush in spades.
    let s = createHand({ smallBlind: 1, bigBlind: 2 }, [
      { seat: 0, stack: 100 },
      { seat: 1, stack: 100 },
      { seat: 2, stack: 100 },
    ], 0, deck);

    s = applyAction(s, { kind: "call" }); // seat0 calls 2
    s = applyAction(s, { kind: "call" }); // seat1(SB) completes
    s = applyAction(s, { kind: "check" }); // seat2(BB) option
    expect(s.street).toBe("flop");
    expect(potSize(s)).toBe(6n);

    // check down every street (postflop order: seat1, seat2, seat0)
    for (const _ of ["flop", "turn", "river"]) {
      s = applyAction(s, { kind: "check" });
      s = applyAction(s, { kind: "check" });
      s = applyAction(s, { kind: "check" });
    }

    expect(s.street).toBe("complete");
    expect(s.board.join(" ")).toBe("Qs Js Ts 2d 9h");
    expect(stackOf(s, 0)).toBe(104n); // 98 behind + 6 pot
    expect(stackOf(s, 1)).toBe(98n);
    expect(stackOf(s, 2)).toBe(98n);
    expect(s.payouts[0]).toBe(6n);
    // chips conserved
    expect(stackOf(s, 0) + stackOf(s, 1) + stackOf(s, 2)).toBe(300n);
  });
});

describe("all-in side pot (rigged deck)", () => {
  it("short stack wins main, another wins the side pot", () => {
    // seat1 short (20). holes: s1=Ah Ad, s2=Qh Qd, s0=Kh Kd
    const deck = deckWith([
      "Ah", "Qh", "Kh", "Ad", "Qd", "Kd", // holes
      "3c", "2c", "5d", "7s", "4c", "9h", "6c", "Jc", // burn/flop/burn/turn/burn/river
    ]);
    // Board = 2c 5d 7s 9h Jc ; pairs hold: s1 AA (main), s0 KK (side), s2 QQ.
    let s = createHand({ smallBlind: 1, bigBlind: 2 }, [
      { seat: 0, stack: 100 },
      { seat: 1, stack: 20 },
      { seat: 2, stack: 100 },
    ], 0, deck);

    s = applyAction(s, { kind: "raise", to: 40 }); // seat0 raises to 40
    s = applyAction(s, { kind: "call" }); // seat1 all-in for 20
    s = applyAction(s, { kind: "call" }); // seat2 calls 40

    // preflop done; seat1 all-in -> seats 0 & 2 check down flop/turn/river
    for (const _ of ["flop", "turn", "river"]) {
      s = applyAction(s, { kind: "check" }); // seat2 (first left of button among live)
      s = applyAction(s, { kind: "check" }); // seat0
    }

    expect(s.street).toBe("complete");
    // main pot 60 -> seat1 (AA); side pot 40 -> seat0 (KK)
    expect(stackOf(s, 1)).toBe(60n); // 0 behind + 60
    expect(stackOf(s, 0)).toBe(100n); // 60 behind + 40 side
    expect(stackOf(s, 2)).toBe(60n); // 60 behind + 0
    expect(stackOf(s, 0) + stackOf(s, 1) + stackOf(s, 2)).toBe(220n);
  });
});

describe("lastAction (UI action badges)", () => {
  const la = (s: HandState, seat: number) => s.players.find((p) => p.seat === seat)!.lastAction;

  it("classifies raise/call/check/bet/fold and clears on street advance", () => {
    // 3-handed, blinds 1/2, stacks 100. Preflop toAct = seat0 (btn = UTG).
    let s: HandState = createHand({ smallBlind: 1, bigBlind: 2 }, [
      { seat: 0, stack: 100 },
      { seat: 1, stack: 100 },
      { seat: 2, stack: 100 },
    ], 0, deckWith([]));

    s = applyAction(s, { kind: "raise", to: 6 }); // over the BB → a raise
    expect(la(s, 0)).toEqual({ kind: "raise", amount: 6n });

    s = applyAction(s, { kind: "call" }); // SB completes to 6
    expect(la(s, 1)).toEqual({ kind: "call", amount: 6n });

    s = applyAction(s, { kind: "call" }); // BB calls to 6 → flop
    expect(s.street).toBe("flop");
    // Every seat's badge clears when the street turns over.
    for (const seat of [0, 1, 2]) expect(la(s, seat)).toBeNull();

    // Postflop order: seat1, seat2, seat0.
    s = applyAction(s, { kind: "check" });
    expect(la(s, 1)).toEqual({ kind: "check", amount: 0n });

    s = applyAction(s, { kind: "raise", to: 10 }); // no bet yet this street → a bet
    expect(la(s, 2)).toEqual({ kind: "bet", amount: 10n });

    s = applyAction(s, { kind: "fold" });
    expect(la(s, 0)).toEqual({ kind: "fold", amount: 0n });
  });

  it("marks a call that puts a seat all-in as 'allin'", () => {
    // seat1 has only 20 behind; calling seat0's raise-to-40 puts them all-in.
    let s: HandState = createHand({ smallBlind: 1, bigBlind: 2 }, [
      { seat: 0, stack: 100 },
      { seat: 1, stack: 20 },
      { seat: 2, stack: 100 },
    ], 0, deckWith([]));
    s = applyAction(s, { kind: "raise", to: 40 });
    s = applyAction(s, { kind: "call" }); // seat1 all-in for 20
    expect(la(s, 1)).toEqual({ kind: "allin", amount: 20n });
  });
});

describe("short all-in does NOT reopen betting (audit C1/C2/C3)", () => {
  it("a player who already raised cannot re-raise a short all-in, but can call", () => {
    // seats 0(btn,200),1(SB,200),2(BB,28). blinds 1/2.
    let s: HandState = createHand({ smallBlind: 1, bigBlind: 2 }, [
      { seat: 0, stack: 200 },
      { seat: 1, stack: 200 },
      { seat: 2, stack: 28 },
    ], 0, deckWith([]));

    s = applyAction(s, { kind: "raise", to: 6 }); // seat0 full raise (min-raise now 4)
    s = applyAction(s, { kind: "raise", to: 20 }); // seat1 full raise (min-raise now 14)
    // seat2 can only shove 28 (< min-raise-to of 34) => short all-in
    const la2 = legalActions(s)!;
    expect(la2.seat).toBe(2);
    expect(la2.maxRaiseTo).toBe(28n);
    s = applyAction(s, { kind: "raise", to: 28 }); // short all-in

    // seat0 has NOT acted since seat1's full raise -> may re-raise
    const la0 = legalActions(s)!;
    expect(la0.seat).toBe(0);
    expect(la0.canRaise).toBe(true);
    s = applyAction(s, { kind: "call" }); // seat0 just calls to 28

    // seat1 already made the last full raise; the short all-in did NOT reopen them
    const la1 = legalActions(s)!;
    expect(la1.seat).toBe(1);
    expect(la1.canRaise).toBe(false); // <- the whole point
    expect(la1.canCall).toBe(true);
    expect(la1.callAmount).toBe(8n); // 28 - 20 already in
  });
});

describe("chip conservation at showdown (audit E1 regression)", () => {
  it("deep open-folds over two shorter all-ins destroy no chips", () => {
    // seats 0(btn,500), 1(SB,500), 2(BB,100), 3(UTG,80). blinds 1/2.
    // Preflop: UTG shoves 80, seat0 re-raises 200, SB calls, BB calls all-in 100.
    // Flop: SB and seat0 open-fold — the 100→200 layer now belongs only to
    // folders. Those 200 chips must flow to the top live pot, never vanish.
    let s: HandState = createHand({ smallBlind: 1, bigBlind: 2 }, [
      { seat: 0, stack: 500 },
      { seat: 1, stack: 500 },
      { seat: 2, stack: 100 },
      { seat: 3, stack: 80 },
    ], 0, deckWith([]));
    s = applyAction(s, { kind: "raise", to: 80 }); // UTG all-in (full raise)
    s = applyAction(s, { kind: "raise", to: 200 }); // seat0 re-raises
    s = applyAction(s, { kind: "call" }); // SB calls 200
    s = applyAction(s, { kind: "call" }); // BB all-in for 100
    expect(s.street).toBe("flop");
    s = applyAction(s, { kind: "fold" }); // SB open-folds
    s = applyAction(s, { kind: "fold" }); // seat0 open-folds → run-out + showdown

    expect(s.street).toBe("complete");
    const endTotal = s.players.reduce((a, p) => a + p.stack, 0n);
    expect(endTotal).toBe(1180n); // exactly the chips that sat down
    const paid = Object.values(s.payouts).reduce((a, v) => a + v, 0n);
    expect(paid).toBe(580n); // the whole pot, folded overage included
  });
});

describe("fuzz: random legal hands conserve chips and terminate", () => {
  it("1000 seeded hands: terminates, no negative stacks, pot fully paid", () => {
    for (let seed = 1; seed <= 1000; seed++) {
      const rand = mulberry32(seed);
      const nPlayers = 2 + rand(5); // 2..6
      const seats = Array.from({ length: nPlayers }, (_, i) => ({
        seat: i * 2, // gappy seat numbers
        stack: 20 + rand(400),
      }));
      const total = seats.reduce((a, x) => a + BigInt(x.stack), 0n);
      const button = seats[rand(nPlayers)]!.seat;
      let s: HandState = createHand(
        { smallBlind: 1, bigBlind: 2 },
        seats,
        button,
        shuffle(FULL_DECK, rand),
      );

      let guard = 0;
      while (s.toAct !== null) {
        if (++guard > 500) throw new Error(`seed ${seed}: hand did not terminate`);
        const laf = legalActions(s)!;
        const choices: Parameters<typeof applyAction>[1][] = [{ kind: "fold" }];
        if (laf.canCheck) choices.push({ kind: "check" });
        if (laf.canCall) choices.push({ kind: "call" });
        if (laf.canRaise) {
          const span = Number(laf.maxRaiseTo - laf.minRaiseTo);
          choices.push({ kind: "raise", to: laf.minRaiseTo + BigInt(span > 0 ? rand(span + 1) : 0) });
        }
        s = applyAction(s, choices[rand(choices.length)]!);
      }

      expect(s.street).toBe("complete");
      expect(s.players.reduce((a, p) => a + p.stack, 0n)).toBe(total);
      for (const p of s.players) expect(p.stack >= 0n).toBe(true);
      const paid = Object.values(s.payouts).reduce((a, v) => a + v, 0n);
      expect(paid).toBe(s.players.reduce((a, p) => a + p.committedTotal, 0n));
    }
  }, 60_000);
});
