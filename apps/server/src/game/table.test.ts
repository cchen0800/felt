import { describe, it, expect } from "vitest";
import { FULL_DECK, type Card } from "@felt/engine";
import { Table } from "./table";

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
  it("rejects seat changes mid-hand but allows top-up / new seats once complete, resetting state", () => {
    const t = new Table("t1", cfg, stub);
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.startHand("u0", deckWith([]));

    // During an active hand: no seat changes at all.
    expect(() => t.sit("u2", "Cara", 2, 100)).toThrow();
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

    // Seat a brand-new player in an empty seat after the completed hand.
    t.sit("u2", "Cara", 2, 100);
    expect(t.seatedCount()).toBe(3);

    // Next hand deals the new player in and resets lastPayouts + reveal.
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
