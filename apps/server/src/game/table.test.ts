import { describe, it, expect } from "vitest";
import { FULL_DECK, type Card } from "@kig/engine";
import { Table, TableRegistry } from "./table";
import { InMemoryGameStore } from "./gameStore";

function deckWith(prefix: string[]): Card[] {
  const p = prefix as Card[];
  const rest = FULL_DECK.filter((c) => !p.includes(c));
  return [...p, ...rest];
}

const cfg = { smallBlind: 1, bigBlind: 2, maxSeats: 9, actionMs: 20_000, timeBankMs: 30_000 };
// stub clock: these tests drive actions directly, so no real timers should fire
const stub = { now: () => 0, schedule: () => 0, cancel: () => {} };

describe("Table seating", () => {
  it("first to sit becomes host; rejects taken seats and double-sitting", () => {
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    expect(t.isHost("u0")).toBe(true);
    expect(t.isHost("u1")).toBe(false);
    expect(() => t.sit("u2", "Cara", 0, 100)).toThrow(); // seat taken
    expect(() => t.sit("u0", "Alice", 3, 100)).toThrow(); // already seated
  });
});

describe("redaction — hole cards never leak to other players", () => {
  it("during a live hand each player sees only their own cards", () => {
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.sit("u2", "Cara", 2, 100);
    t.startHand("u0", deckWith([]));

    const viewForBob = t.viewFor("u1");
    const seat0 = viewForBob.seats.find((s) => s.seatNo === 0)!;
    const seat1 = viewForBob.seats.find((s) => s.seatNo === 1)!;
    // Bob sees his own two cards...
    expect(seat1.isYou).toBe(true);
    expect(seat1.holeCards).toHaveLength(2);
    // ...but Alice's are hidden (hasCards true, values null).
    expect(seat0.hasCards).toBe(true);
    expect(seat0.holeCards).toBeNull();
  });
});

describe("only the seat to act may act", () => {
  it("rejects out-of-turn actions", () => {
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.sit("u2", "Cara", 2, 100);
    t.startHand("u0", deckWith([]));
    expect(t.hand!.toAct).toBe(0);
    expect(() => t.act("u1", { kind: "call" })).toThrow(); // not Bob's turn
    expect(() => t.act("u0", { kind: "call" })).not.toThrow();
  });
});

describe("full hand settles chips back to seats + reveals at showdown", () => {
  it("best hand wins the pot, checked down", () => {
    const deck = deckWith([
      "2c", "3h", "As", "7d", "8c", "Ks", // holes: seat1=2c7d, seat2=3h8c, seat0=AsKs
      "4d", "Qs", "Js", "Ts", "5c", "2d", "6c", "9h",
    ]);
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.sit("u2", "Cara", 2, 100);
    t.startHand("u0", deck); // button seat 0 (first hand)

    t.act("u0", { kind: "call" });
    t.act("u1", { kind: "call" });
    t.act("u2", { kind: "check" });
    for (let street = 0; street < 3; street++) {
      t.act("u1", { kind: "check" });
      t.act("u2", { kind: "check" });
      t.act("u0", { kind: "check" });
    }

    const view = t.viewFor("u1");
    expect(view.phase).toBe("complete");
    expect(view.payouts).toEqual({ "0": 6 });
    // seat balances updated
    expect(view.seats.find((s) => s.seatNo === 0)!.stack).toBe(104);
    // showdown reveals contesting players' cards to everyone
    expect(view.seats.find((s) => s.seatNo === 0)!.holeCards).toEqual(["As", "Ks"]);

    // a second hand advances the button and can be dealt
    t.startHand("u0");
    expect(t.buttonSeat).toBe(1);
    expect(t.handNo).toBe(2);
  });
});

describe("hand history — the previous-hands log", () => {
  it("records a contested showdown with shown cards, ranks and nets (newest first, per-viewer)", () => {
    const deck = deckWith([
      "2c", "3h", "As", "7d", "8c", "Ks", // holes: seat1=2c7d, seat2=3h8c, seat0=AsKs
      "4d", "Qs", "Js", "Ts", "5c", "2d", "6c", "9h", // board → Qs Js Ts 2d 9h
    ]);
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.sit("u2", "Cara", 2, 100);
    t.startHand("u0", deck);
    t.act("u0", { kind: "call" });
    t.act("u1", { kind: "call" });
    t.act("u2", { kind: "check" });
    for (let street = 0; street < 3; street++) {
      t.act("u1", { kind: "check" });
      t.act("u2", { kind: "check" });
      t.act("u0", { kind: "check" });
    }

    const log = t.historyFor("u1");
    expect(log).toHaveLength(1);
    const h = log[0]!;
    expect(h.handNo).toBe(1);
    expect(h.pot).toBe(6);
    expect(h.wentToShowdown).toBe(true);
    expect(h.boards).toHaveLength(1);
    expect(h.boards[0]).toEqual(["Qs", "Js", "Ts", "2d", "9h"]);

    const alice = h.players.find((p) => p.seatNo === 0)!;
    expect(alice.holeCards).toEqual(["As", "Ks"]); // she showed
    expect(alice.handRank).toBe("Straight Flush"); // A-K-Q-J-T all spades
    expect(alice.won).toBe(6);
    expect(alice.net).toBe(4); // won 6, put in 2
    expect(alice.isYou).toBe(false); // viewer is u1 (Bob)

    const bob = h.players.find((p) => p.seatNo === 1)!;
    expect(bob.holeCards).toEqual(["2c", "7d"]);
    expect(bob.won).toBe(0);
    expect(bob.net).toBe(-2);
    expect(bob.isYou).toBe(true); // this log was built for u1
  });

  it("never records cards when the hand ends uncontested (privacy, same as live)", () => {
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.sit("u2", "Cara", 2, 100);
    t.startHand("u0", deckWith([]));
    // seat0 (UTG) folds, seat1 (SB) folds → seat2 (BB) wins the blinds uncontested.
    t.act("u0", { kind: "fold" });
    t.act("u1", { kind: "fold" });

    const h = t.historyFor("u2")[0]!;
    expect(h.wentToShowdown).toBe(false);
    // NOBODY's cards are ever exposed on an uncontested win — not even the winner's.
    expect(h.players.every((p) => p.holeCards === null)).toBe(true);
    const winner = h.players.find((p) => p.won > 0)!;
    expect(winner.seatNo).toBe(2);
    expect(winner.net).toBe(1); // won the 3 pot, had 2 in as the BB
  });

  it("keeps hands newest-first across a session", () => {
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    const foldToWin = () => {
      t.startHand("u0");
      // heads-up: button (u0/u1 alternating) posts SB and acts first — just fold it.
      t.act(t.hand!.toAct === 0 ? "u0" : "u1", { kind: "fold" });
    };
    t.startHand("u0", deckWith([]));
    t.act("u0", { kind: "fold" });
    foldToWin();
    const log = t.historyFor("u0");
    expect(log.map((h) => h.handNo)).toEqual([2, 1]); // newest first
  });
});

describe("voluntary show — flashing a folded/mucked hand", () => {
  // seat0=AsKs, seat1=2c7d, seat2=3h8c (from the shared prefix); button=seat0 →
  // sb=1, bb=2, UTG=0. u0 folds, u1 folds → u2 wins uncontested, hand complete.
  const foldToUncontested = () => {
    const deck = deckWith(["2c", "3h", "As", "7d", "8c", "Ks", "4d", "Qs", "Js", "Ts", "5c", "2d", "6c", "9h"]);
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.sit("u2", "Cara", 2, 100);
    t.startHand("u0", deck);
    t.act("u0", { kind: "fold" });
    t.act("u1", { kind: "fold" });
    return t;
  };

  it("flashing BOTH cards reveals them to the whole table + the hand log", () => {
    const t = foldToUncontested();
    expect(t.hand!.street).toBe("complete");
    // Before showing, Alice's folded hand is hidden from Bob.
    expect(t.viewFor("u1").seats.find((s) => s.seatNo === 0)!.holeCards).toBeNull();

    t.showCards("u0", "both");
    const s0 = t.viewFor("u1").seats.find((s) => s.seatNo === 0)!;
    expect(s0.holeCards).toEqual(["As", "Ks"]);
    expect(s0.shown).toEqual([true, true]);
    // It also lands in this hand's history for everyone.
    const logSeat = t.historyFor("u1")[0]!.players.find((p) => p.seatNo === 0)!;
    expect(logSeat.holeCards).toEqual(["As", "Ks"]);
  });

  it("flashing ONE card reveals only that card (partner stays face-down, no rank)", () => {
    const t = foldToUncontested();
    t.showCards("u0", "first");
    const s0 = t.viewFor("u1").seats.find((s) => s.seatNo === 0)!;
    expect(s0.holeCards).toEqual(["As", null]); // partner hidden
    expect(s0.shown).toEqual([true, false]);
    expect(s0.handRank).toBeNull(); // one card can't name a hand
    // The owner still sees both of their own cards, with the public mask.
    const own = t.viewFor("u0").seats.find((s) => s.seatNo === 0)!;
    expect(own.holeCards).toEqual(["As", "Ks"]);
    expect(own.shown).toEqual([true, false]);
  });

  it("rejects showing mid-hand and by someone who wasn't dealt in", () => {
    const deck = deckWith([]);
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.startHand("u0", deck); // live hand
    expect(() => t.showCards("u0", "both")).toThrow(); // not complete
    const done = foldToUncontested();
    expect(() => done.showCards("u9", "both")).toThrow(); // never sat / dealt in
  });

  it("clears the show on the next hand (you can't re-flash a past hand)", () => {
    const t = foldToUncontested();
    t.showCards("u0", "both");
    t.startHand("u0"); // next hand deals — reveal + voluntary shows reset
    expect(t.hand!.street).not.toBe("complete");
    // Seat 0's cards are its NEW hidden hand, not the flashed AsKs.
    const s0 = t.viewFor("u1").seats.find((s) => s.seatNo === 0)!;
    expect(s0.holeCards).toBeNull();
    expect(s0.shown).toEqual([false, false]);
  });
});

describe("settlement after a hand", () => {
  it("nets each player against their buy-in and minimizes transfers", () => {
    const deck = deckWith([
      "2c", "3h", "As", "7d", "8c", "Ks",
      "4d", "Qs", "Js", "Ts", "5c", "2d", "6c", "9h",
    ]);
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.sit("u2", "Cara", 2, 100);
    t.startHand("u0", deck);

    t.act("u0", { kind: "call" });
    t.act("u1", { kind: "call" });
    t.act("u2", { kind: "check" });
    for (let street = 0; street < 3; street++) {
      t.act("u1", { kind: "check" });
      t.act("u2", { kind: "check" });
      t.act("u0", { kind: "check" });
    }
    // Alice won the 6 pot (started 100 each): Alice 104, Bob 98, Cara 98.
    const s = t.settlement();
    expect(s.balanced).toBe(true);
    expect(s.net).toEqual({ u0: 4n, u1: -2n, u2: -2n });
    const toAlice = s.transfers.filter((x) => x.to === "u0").reduce((a, x) => a + x.amount, 0n);
    expect(toAlice).toBe(4n);
    expect(s.transfers.length).toBeLessThanOrEqual(2);
  });
});

describe("seating & re-buys after a completed hand", () => {
  it("lets a new player sit mid-hand (dealt in next hand) but blocks top-up / leave, and allows top-up / new seats once complete", () => {
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.startHand("u0", deckWith([]));

    // A brand-new player can take an empty seat mid-hand — they watch this hand
    // and are dealt in on the next one, so they sit idle with no cards for now.
    t.sit("u2", "Cara", 2, 100);
    expect(t.seatedCount()).toBe(3);
    const midHand = t.viewFor("u2").seats.find((s) => s.seatNo === 2)!;
    expect(midHand.status).toBe("idle");
    expect(midHand.hasCards).toBe(false);
    // But mutating a seat that could be live in the hand stays blocked mid-hand.
    expect(() => t.topUp("u0", 50)).toThrow();
    expect(() => t.leave("u1")).toThrow();

    // Heads-up: the button/SB folds preflop -> BB wins uncontested -> complete.
    t.act("u0", { kind: "fold" });
    expect(t.hand!.street).toBe("complete");
    expect(t.viewFor("u0").payouts).toBeDefined(); // results linger for display

    // Re-buy / top-up a seated player now that the hand is done.
    const before = t.viewFor("u0").seats.find((s) => s.seatNo === 0)!.stack;
    t.topUp("u0", 40);
    expect(t.viewFor("u0").seats.find((s) => s.seatNo === 0)!.stack).toBe(before + 40);

    // Cara (who sat mid-hand) is still seated; the next hand deals her in and
    // resets lastPayouts + reveal.
    t.startHand("u0");
    const v = t.viewFor("u2");
    expect(v.payouts).toBeUndefined();
    expect(v.seats.find((s) => s.seatNo === 2)!.hasCards).toBe(true);
    expect(v.seats.filter((s) => !s.isYou && s.holeCards !== null)).toHaveLength(0);
  });

  it("counts a top-up in settlement and keeps the books balanced", () => {
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.startHand("u0", deckWith([]));
    t.act("u0", { kind: "fold" }); // heads-up fold -> complete
    t.topUp("u1", 50); // Bob re-buys 50 after the hand
    const s = t.settlement();
    expect(s.balanced).toBe(true);
    expect(Object.values(s.net).reduce((a, b) => a + b, 0n)).toBe(0n);
  });

  it("rejects a top-up for someone who is not seated", () => {
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    expect(() => t.topUp("ghost", 50)).toThrow();
  });
});

describe("bots", () => {
  it("only the host manages bots, and only bot seats can be removed", () => {
    const t = new Table("bt", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    expect(() => t.addBot("u1", 2, "nit", 100)).toThrow(); // Bob isn't the host
    t.addBot("u0", 2, "nit", 100);
    expect(t.seatedCount()).toBe(3);
    const bot = t.viewFor("u0").seats.find((s) => s.seatNo === 2)!;
    expect(bot.isBot).toBe(true);
    expect(bot.stack).toBe(100);
    expect(() => t.removeBot("u0", 0)).toThrow(); // seat 0 is a human, not a bot
    t.removeBot("u0", 2);
    expect(t.seatedCount()).toBe(2);
  });

  it("a bot on the clock acts on its own, so a hand vs a bot completes with no human input for it", () => {
    // Manual clock: fireNext() runs the single armed timer (there is always
    // exactly one — arm() disarms the previous before scheduling the next).
    let seq = 0;
    let now = 0;
    const timers: { id: number; at: number; cb: () => void }[] = [];
    const clock = {
      now: () => now,
      schedule: (ms: number, cb: () => void) => {
        const id = ++seq;
        timers.push({ id, at: now + ms, cb });
        return id;
      },
      cancel: (h: unknown) => {
        const i = timers.findIndex((x) => x.id === h);
        if (i >= 0) timers.splice(i, 1);
      },
    };
    const fireNext = () => {
      expect(timers.length).toBe(1); // only the current actor's timer is armed
      const next = timers.shift()!;
      now = next.at;
      next.cb();
    };

    const t = new Table("bt2", cfg, clock);
    t.sit("u0", "Alice", 0, 100);
    t.addBot("u0", 1, "station", 100); // a calling station: never folds, checks/calls
    t.startHand("u0", deckWith([]));

    let guard = 0;
    while (t.hand!.street !== "complete") {
      if (++guard > 200) throw new Error("hand did not converge");
      if (t.hand!.toAct === 1) {
        fireNext(); // the bot acts by itself — we never call t.act for seat 1
      } else {
        const la = t.legalFor("u0")!;
        t.act("u0", la.canCheck ? { kind: "check" } : { kind: "call" });
      }
    }
    expect(t.hand!.street).toBe("complete");
    expect(t.viewFor("u0").payouts).toBeDefined();
  });

  it("a bot-only table auto-starts its first hand — an unseated host can just fill and watch", () => {
    // Manual clock so we can fire the queued auto-deal ourselves.
    let seq = 0;
    let now = 0;
    const timers: { id: number; at: number; cb: () => void }[] = [];
    const clock = {
      now: () => now,
      schedule: (ms: number, cb: () => void) => {
        const id = ++seq;
        timers.push({ id, at: now + ms, cb });
        return id;
      },
      cancel: (h: unknown) => {
        const i = timers.findIndex((x) => x.id === h);
        if (i >= 0) timers.splice(i, 1);
      },
    };
    const fireDue = () => {
      timers.sort((a, b) => a.at - b.at);
      const nx = timers.shift()!;
      now = nx.at;
      nx.cb();
    };

    const t = new Table("spectate", cfg, clock);
    t.hostUserId = "host"; // the creator owns the table without taking a seat
    t.autoDeal = true; // real created tables default auto-deal on (TableRegistry.create)
    t.addBot("host", 0, "balanced", 100);
    expect(t.hand).toBeNull(); // one bot can't start a hand
    t.addBot("host", 1, "station", 100); // now two bots can play → a deal is queued
    expect(t.hand).toBeNull(); // ...but only after the auto-deal delay
    fireDue(); // the queued auto-deal fires with no human ever clicking "Deal"
    expect(t.hand).not.toBeNull();
    // The bots carry the hand to showdown on their own clocks.
    let guard = 0;
    while (t.hand!.street !== "complete") {
      if (++guard > 400) throw new Error("bot-only hand did not converge");
      fireDue();
    }
    expect(t.hand!.street).toBe("complete");
  });

  it("a reused seat sheds ALL of the departed player's lingering display (cards, commit, button, payout)", () => {
    // Manual clock so the button bot can auto-act (heads-up, the button acts first).
    let seq = 0;
    let now = 0;
    const timers: { id: number; at: number; cb: () => void }[] = [];
    const clock = {
      now: () => now,
      schedule: (ms: number, cb: () => void) => {
        const id = ++seq;
        timers.push({ id, at: now + ms, cb });
        return id;
      },
      cancel: (h: unknown) => {
        const i = timers.findIndex((x) => x.id === h);
        if (i >= 0) timers.splice(i, 1);
      },
    };
    const fireNext = () => {
      timers.sort((a, b) => a.at - b.at);
      const nx = timers.shift()!;
      now = nx.at;
      nx.cb();
    };

    const t = new Table("bt5", cfg, clock);
    t.sit("u0", "Alice", 1, 100); // host, seat 1 (BB heads-up)
    t.addBot("u0", 0, "station", 100); // bot at seat 0 (button/SB), acts first
    t.startHand("u0", deckWith([]));
    expect(t.hand!.toAct).toBe(0);
    fireNext(); // the bot auto-completes the small blind
    expect(t.hand!.toAct).toBe(1);
    t.act("u0", { kind: "fold" }); // Alice folds -> the bot wins, hand complete
    expect(t.hand!.street).toBe("complete");

    // While the winning bot still sits there, its seat carries the lingering hand.
    const before = t.viewFor("u0");
    expect(before.payouts?.["0"]).toBeGreaterThan(0);
    expect(before.seats.find((s) => s.seatNo === 0)!.isButton).toBe(true);

    // Swap the occupant; the fresh bot inherits none of it.
    t.removeBot("u0", 0);
    t.addBot("u0", 0, "nit", 100);
    const after = t.viewFor("u0");
    const s0 = after.seats.find((s) => s.seatNo === 0)!;
    expect(s0.hasCards).toBe(false);
    expect(s0.holeCards).toBeNull();
    expect(s0.handRank).toBeNull();
    expect(s0.committedThisRound).toBe(0);
    expect(s0.status).toBe("idle");
    expect(s0.isButton).toBe(false);
    expect(after.payouts?.["0"]).toBeUndefined();
  });

  it("re-sitting the SAME seat after a showdown does not re-leak the previous hand's hole cards", () => {
    // The occupant gate keys on userId; a human's id is stable, so leaving and
    // re-sitting the same seat between hands must NOT resurrect the revealed cards.
    const deck = deckWith([
      "2c", "3h", "As", "7d", "8c", "Ks",
      "4d", "Qs", "Js", "Ts", "5c", "2d", "6c", "9h",
    ]);
    const t = new Table("leak", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.sit("u2", "Cara", 2, 100);
    t.startHand("u0", deck);
    t.act("u0", { kind: "call" });
    t.act("u1", { kind: "call" });
    t.act("u2", { kind: "check" });
    for (let street = 0; street < 3; street++) {
      t.act("u1", { kind: "check" });
      t.act("u2", { kind: "check" });
      t.act("u0", { kind: "check" });
    }
    // Contested showdown: Cara's cards are revealed to everyone.
    expect(t.viewFor("u1").seats.find((s) => s.seatNo === 2)!.holeCards).not.toBeNull();
    // Cara leaves and immediately re-sits the same seat (no new hand dealt).
    t.leave("u2");
    t.sit("u2", "Cara", 2, 100);
    const seat2 = t.viewFor("u1").seats.find((s) => s.seatNo === 2)!;
    expect(seat2.holeCards).toBeNull();
    expect(seat2.hasCards).toBe(false);
    expect(seat2.handRank).toBeNull();
    expect(seat2.status).toBe("idle");
    expect(seat2.isButton).toBe(false);
    expect(t.viewFor("u1").payouts?.["2"]).toBeUndefined();
  });

  it("marks the host seat with isHost in the view", () => {
    const t = new Table("host", cfg, stub);
    t.sit("u0", "Alice", 0, 100); // first to sit → host
    t.sit("u1", "Bob", 1, 100);
    t.addBot("u0", 2, "nit", 100);
    const seats = t.viewFor("u1").seats;
    expect(seats.find((s) => s.seatNo === 0)!.isHost).toBe(true);
    expect(seats.find((s) => s.seatNo === 1)!.isHost).toBe(false);
    expect(seats.find((s) => s.seatNo === 2)!.isHost).toBe(false); // a bot is never host
  });

  it("create() pre-seats bots into the lowest free seats, always leaving one for the creator", () => {
    const reg = new TableRegistry(new InMemoryGameStore(), stub);
    const t = reg.create({
      name: "Botville",
      smallBlind: 1,
      bigBlind: 2,
      maxSeats: 3,
      minBuyIn: 40,
      maxBuyIn: 200,
      bots: ["nit", "aggressive", "station"], // 3 requested, but maxSeats-1 = 2 seated
    });
    expect(t.seatedCount()).toBe(2);
    const view = t.viewFor("creator");
    expect(view.seats.map((s) => s.seatNo)).toEqual([0, 1]);
    expect(view.seats.every((s) => s.isBot)).toBe(true);
    expect(view.seats.every((s) => s.stack === 200)).toBe(true); // full stacks at maxBuyIn
    // No human has sat yet, so nobody hosts (a bot must never become host).
    expect(view.seats.some((s) => s.isYou)).toBe(false);
    expect(t.isHost(view.seats[0]!.name)).toBe(false);
  });

  it("last hand: after the announced final hand, no more can be dealt", () => {
    const t = new Table("lh", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.callLastHand("u0", true); // between hands → the NEXT hand is the last
    expect(t.viewFor("u0").lastCall).toBe(true);
    expect(t.viewFor("u0").sessionEnded).toBe(false);
    t.startHand("u0", deckWith([])); // deal the final hand
    t.act("u0", { kind: "fold" }); // heads-up: button/SB folds → complete
    expect(t.viewFor("u0").sessionEnded).toBe(true);
    expect(t.viewFor("u0").lastCall).toBe(false);
    expect(() => t.startHand("u0")).toThrow(); // no dealing after the last hand
  });

  it("last hand called mid-hand can be cancelled to keep playing", () => {
    const t = new Table("lh2", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.startHand("u0", deckWith([]));
    t.callLastHand("u0", true); // the current hand is the last
    expect(t.viewFor("u0").lastCall).toBe(true);
    t.callLastHand("u0", false); // …then cancel it
    t.act("u0", { kind: "fold" });
    expect(t.viewFor("u0").sessionEnded).toBe(false);
    expect(() => t.startHand("u0")).not.toThrow();
  });

  it("only the host can call the last hand", () => {
    const t = new Table("lh3", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    expect(() => t.callLastHand("u1", true)).toThrow();
  });

  it("an ended session stays ended across snapshot/restore", () => {
    const t = new Table("lh4", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.callLastHand("u0", true);
    t.startHand("u0", deckWith([]));
    t.act("u0", { kind: "fold" }); // the final hand completes
    expect(t.viewFor("u0").sessionEnded).toBe(true);
    const restored = Table.restore(t.snapshot(), stub);
    expect(restored.viewFor("u0").sessionEnded).toBe(true);
    expect(() => restored.startHand("u0")).toThrow(); // still can't deal after a restart
  });

  it("create() makes the creator the owner immediately (deletable before sitting)", () => {
    const reg = new TableRegistry(new InMemoryGameStore(), stub);
    const t = reg.create({ name: "Mine", smallBlind: 1, bigBlind: 2, maxSeats: 6, minBuyIn: 40, maxBuyIn: 200 }, "creator");
    expect(t.isHost("creator")).toBe(true);
    expect(t.lobbyView("creator").isHost).toBe(true);
    expect(t.lobbyView("someone-else").isHost).toBe(false);
    // A later sitter does NOT steal host from the creator.
    t.sit("other", "Other", 0, 100);
    expect(t.isHost("creator")).toBe(true);
    expect(t.isHost("other")).toBe(false);
  });

  it("lobbyView flags isHost only for the table's owner", () => {
    const t = new Table("lv", cfg, stub);
    t.sit("u0", "Alice", 0, 100); // first to sit → host
    t.sit("u1", "Bob", 1, 100);
    expect(t.lobbyView("u0").isHost).toBe(true);
    expect(t.lobbyView("u1").isHost).toBe(false);
    expect(t.lobbyView(null).isHost).toBe(false); // anonymous lobby viewer
    expect(t.lobbyView().isHost).toBe(false);
  });

  it("registry.remove() deletes a table from memory and the store", async () => {
    const store = new InMemoryGameStore();
    const reg = new TableRegistry(store, stub);
    const t = reg.create({ name: "Doomed", smallBlind: 1, bigBlind: 2, maxSeats: 6, minBuyIn: 40, maxBuyIn: 200 });
    await reg.flush();
    expect((await store.loadTables()).some((s) => s.id === t.id)).toBe(true);
    reg.remove(t.id);
    await reg.flush();
    expect(reg.get(t.id)).toBeUndefined();
    expect(reg.list().some((x) => x.id === t.id)).toBe(false);
    expect((await store.loadTables()).some((s) => s.id === t.id)).toBe(false);
  });
});
