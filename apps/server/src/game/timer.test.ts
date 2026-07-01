import { describe, it, expect } from "vitest";
import { FULL_DECK, type Card } from "@felt/engine";
import type { Clock, TimerHandle } from "./clock";
import { Table } from "./table";

class ManualClock implements Clock {
  t = 0;
  private timers: { at: number; cb: () => void; id: number }[] = [];
  private seq = 0;
  now() {
    return this.t;
  }
  schedule(ms: number, cb: () => void): TimerHandle {
    const id = this.seq++;
    this.timers.push({ at: this.t + ms, cb, id });
    return id;
  }
  cancel(h: TimerHandle) {
    this.timers = this.timers.filter((x) => x.id !== h);
  }
  advance(ms: number) {
    this.t += ms;
    const due = this.timers.filter((x) => x.at <= this.t).sort((a, b) => a.at - b.at);
    this.timers = this.timers.filter((x) => x.at > this.t);
    for (const x of due) x.cb();
  }
}

function deckWith(prefix: string[]): Card[] {
  const p = prefix as Card[];
  return [...p, ...FULL_DECK.filter((c) => !p.includes(c))];
}

const cfg = { smallBlind: 1, bigBlind: 2, maxSeats: 9, actionMs: 20_000, timeBankMs: 30_000 };

function seat3(clock: Clock) {
  const t = new Table("t", cfg, clock);
  t.sit("u0", "A", 0, 100);
  t.sit("u1", "B", 1, 100);
  t.sit("u2", "C", 2, 100);
  return t;
}

function seat2(clock: Clock) {
  const t = new Table("t", cfg, clock);
  t.sit("u0", "A", 0, 100);
  t.sit("u1", "B", 1, 100);
  return t;
}

describe("action timer + time bank", () => {
  it("exposes a deadline = base + time bank on the current actor", () => {
    const clock = new ManualClock();
    const t = seat3(clock);
    t.startHand("u0", deckWith([]));
    const v = t.viewFor("u0");
    expect(v.toActSeat).toBe(0);
    expect(v.serverNow).toBe(0);
    expect(v.deadlineTs).toBe(50_000); // 20s base + 30s bank
  });

  it("auto-folds when the clock expires facing a bet", () => {
    const clock = new ManualClock();
    const t = seat3(clock);
    t.startHand("u0", deckWith([])); // seat 0 (UTG) faces the big blind
    clock.advance(50_001);
    expect(t.hand!.players.find((p) => p.seat === 0)!.status).toBe("folded");
    expect(t.hand!.toAct).toBe(1);
    expect(t.timeBankOf("u0")).toBe(0);
  });

  it("auto-checks when the clock expires and checking is free", () => {
    const clock = new ManualClock();
    const t = seat3(clock);
    t.startHand("u0", deckWith([]));
    t.act("u0", { kind: "call" });
    t.act("u1", { kind: "call" });
    t.act("u2", { kind: "check" }); // -> flop, seat 1 first to act, no bet
    expect(t.hand!.street).toBe("flop");
    expect(t.hand!.toAct).toBe(1);

    clock.advance(50_001);
    // seat 1 auto-checked (did not fold); action passed on, still on the flop
    expect(t.hand!.players.find((p) => p.seat === 1)!.status).toBe("active");
    expect(t.hand!.street).toBe("flop");
    expect(t.hand!.toAct).toBe(2);
  });

  it("charges the time bank only for time used beyond the base grant", () => {
    const clock = new ManualClock();
    const t = seat3(clock);
    t.startHand("u0", deckWith([]));
    clock.advance(25_000); // 5s past the 20s base grant
    t.act("u0", { kind: "call" });
    expect(t.timeBankOf("u0")).toBe(25_000); // 30s bank - 5s used
  });

  it("does not charge the bank when acting within the base grant", () => {
    const clock = new ManualClock();
    const t = seat3(clock);
    t.startHand("u0", deckWith([]));
    clock.advance(10_000); // within 20s
    t.act("u0", { kind: "call" });
    expect(t.timeBankOf("u0")).toBe(30_000);
  });

  it("keeps the turn timer armed after a rejected (stale/duplicate) action — B2", () => {
    const clock = new ManualClock();
    const t = seat2(clock); // heads-up: calling closes the street and the caller acts again
    t.startHand("u0", deckWith([]));
    t.act("u0", { kind: "call" }); // button/SB completes
    t.act("u1", { kind: "check" }); // BB checks -> flop, u1 (non-button) first to act, no bet
    expect(t.hand!.street).toBe("flop");
    expect(t.hand!.toAct).toBe(1);

    // A stale/duplicate action (e.g. a double-clicked "call") is illegal on a fresh
    // street and throws — but it must NOT disarm u1's clock.
    expect(() => t.act("u1", { kind: "call" })).toThrow();

    // The clock is still live: on expiry u1 auto-checks and the hand progresses,
    // instead of hanging with no timer.
    clock.advance(50_001);
    expect(t.hand!.players.find((p) => p.seat === 1)!.status).toBe("active");
    expect(t.hand!.toAct).toBe(0);
  });
});
