import { describe, it, expect } from "vitest";
import { FULL_DECK, type Card } from "@kig/engine";
import type { Clock, TimerHandle } from "./clock";
import { InMemoryGameStore } from "./gameStore";
import { Table, TableRegistry } from "./table";

/** Deterministic, advanceable clock (mirrors timer.test's harness). */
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

/** u0 is the first to sit → the host. */
function seat2(clock: Clock) {
  const t = new Table("t", cfg, clock);
  t.sit("u0", "Alice", 0, 100);
  t.sit("u1", "Bob", 1, 100);
  return t;
}
function seat3(clock: Clock) {
  const t = new Table("t", cfg, clock);
  t.sit("u0", "Alice", 0, 100);
  t.sit("u1", "Bob", 1, 100);
  t.sit("u2", "Cara", 2, 100);
  return t;
}

// A rigged deck: everyone calls preflop, checks down; total pot = 6 (2 each).
const showdownDeck = () =>
  deckWith(["2c", "3h", "As", "7d", "8c", "Ks", "4d", "Qs", "Js", "Ts", "5c", "2d", "6c", "9h"]);
function playShowdown(t: Table) {
  t.startHand("u0", showdownDeck());
  t.act("u0", { kind: "call" });
  t.act("u1", { kind: "call" });
  t.act("u2", { kind: "check" });
  for (let street = 0; street < 3; street++) {
    t.act("u1", { kind: "check" });
    t.act("u2", { kind: "check" });
    t.act("u0", { kind: "check" });
  }
}

describe("auto-deal", () => {
  it("deals the next hand automatically after one completes (when enabled)", () => {
    const clock = new ManualClock();
    const t = seat2(clock);
    t.setAutoDeal("u0", true);
    t.startHand("u0", deckWith([]));
    t.act("u0", { kind: "fold" }); // heads-up: button/SB folds, hand completes
    expect(t.handNo).toBe(1);
    expect(t.hand!.street).toBe("complete");

    clock.advance(3999);
    expect(t.handNo).toBe(1); // not yet — still within the read-the-result beat
    clock.advance(2);
    expect(t.handNo).toBe(2); // auto-dealt
    expect(t.hand!.street).not.toBe("complete");
  });

  it("starts a hand when toggled on while the table sits idle", () => {
    const clock = new ManualClock();
    const t = seat2(clock);
    t.setAutoDeal("u0", true); // no hand in progress, 2 players with chips
    expect(t.handNo).toBe(0);
    clock.advance(4000);
    expect(t.handNo).toBe(1);
  });

  it("stops auto-dealing once turned off", () => {
    const clock = new ManualClock();
    const t = seat2(clock);
    t.setAutoDeal("u0", true);
    t.startHand("u0", deckWith([]));
    t.act("u0", { kind: "fold" });
    t.setAutoDeal("u0", false); // cancels the pending auto-deal
    clock.advance(10_000);
    expect(t.handNo).toBe(1);
  });

  it("does not auto-deal past the last hand", () => {
    const clock = new ManualClock();
    const t = seat2(clock);
    t.setAutoDeal("u0", true);
    t.callLastHand("u0", true); // next hand is the final one
    clock.advance(4000);
    expect(t.handNo).toBe(1); // the one allowed hand
    t.act("u0", { kind: "fold" });
    clock.advance(10_000);
    expect(t.handNo).toBe(1); // session ended — no further auto-deal
    expect(t.viewFor("u0").sessionEnded).toBe(true);
  });

  it("is host-only", () => {
    const t = seat2(new ManualClock());
    expect(() => t.setAutoDeal("u1", true)).toThrow();
  });

  it("is exposed in the view", () => {
    const t = seat2(new ManualClock());
    expect(t.viewFor("u0").autoDeal).toBe(false);
    t.setAutoDeal("u0", true);
    expect(t.viewFor("u0").autoDeal).toBe(true);
  });
});

describe("pause", () => {
  it("freezes the action clock — the actor is not auto-folded", () => {
    const clock = new ManualClock();
    const t = seat3(clock);
    t.startHand("u0", deckWith([]));
    expect(t.viewFor("u0").deadlineTs).not.toBeNull();
    t.setPaused("u0", true);
    expect(t.viewFor("u0").deadlineTs).toBeNull();
    clock.advance(200_000); // long past any deadline
    expect(t.hand!.players.find((p) => p.seat === 0)!.status).toBe("active");
    expect(t.hand!.toAct).toBe(0);

    t.setPaused("u0", false); // resume re-arms the current actor's clock
    expect(t.viewFor("u0").deadlineTs).not.toBeNull();
  });

  it("suspends auto-deal until resumed", () => {
    const clock = new ManualClock();
    const t = seat2(clock);
    t.setAutoDeal("u0", true);
    t.startHand("u0", deckWith([]));
    t.act("u0", { kind: "fold" }); // completes, schedules auto-deal
    t.setPaused("u0", true); // cancels the pending auto-deal
    clock.advance(4000);
    expect(t.handNo).toBe(1);
    t.setPaused("u0", false); // resume re-queues it
    clock.advance(4000);
    expect(t.handNo).toBe(2);
  });

  it("is host-only and exposed in the view", () => {
    const t = seat2(new ManualClock());
    expect(() => t.setPaused("u1", true)).toThrow();
    expect(t.viewFor("u0").paused).toBe(false);
    t.setPaused("u0", true);
    expect(t.viewFor("u0").paused).toBe(true);
  });
});

describe("turn clock", () => {
  it("is host-only and exposed in the view (seconds)", () => {
    const t = seat2(new ManualClock());
    expect(t.viewFor("u0").actionSeconds).toBe(20); // cfg base = 20_000ms
    expect(() => t.setActionTime("u1", 45)).toThrow();
    t.setActionTime("u0", 45);
    expect(t.viewFor("u0").actionSeconds).toBe(45);
  });

  it("applies on the next turn, never yanking the clock mid-decision", () => {
    const clock = new ManualClock();
    const t = seat3(clock);
    t.startHand("u0", deckWith([]));
    // The actor already on the clock: 20s base + 30s bank, armed at t=0.
    expect(t.viewFor("u0").deadlineTs).toBe(50_000);
    t.setActionTime("u0", 30); // must NOT re-arm the current actor
    expect(t.viewFor("u0").deadlineTs).toBe(50_000); // unchanged mid-decision
    t.act("u" + t.hand!.toAct, { kind: "call" }); // hand off to the next actor
    // Next actor arms at t=0 with the new base: 30s + 30s bank.
    expect(t.viewFor("u0").deadlineTs).toBe(60_000);
  });

  it("clamps out-of-range values (defense in depth past the wire schema)", () => {
    const t = seat2(new ManualClock());
    t.setActionTime("u0", 3); // below the 10s floor
    expect(t.viewFor("u0").actionSeconds).toBe(10);
    t.setActionTime("u0", 999); // above the 120s ceiling
    expect(t.viewFor("u0").actionSeconds).toBe(120);
  });

  it("round-trips through a snapshot", () => {
    const clock = new ManualClock();
    const t = seat2(clock);
    t.setActionTime("u0", 45);
    const restored = Table.restore(t.snapshot(), clock);
    expect(restored.viewFor("u0").actionSeconds).toBe(45);
  });
});

describe("session summary stats", () => {
  it("tracks the biggest pot across the session", () => {
    const clock = new ManualClock();
    const t = seat3(clock);
    expect(t.viewFor("u0").biggestPot).toBe(0);
    playShowdown(t); // 3 players call 2 each → pot 6
    expect(t.viewFor("u0").biggestPot).toBe(6);
  });

  it("exposes a session start timestamp that survives a restart", () => {
    const clock = new ManualClock();
    clock.t = 5000; // construct the table at t=5000
    const t = seat2(clock);
    expect(t.viewFor("u0").startedTs).toBe(5000);
    clock.advance(60_000);
    expect(t.viewFor("u0").startedTs).toBe(5000); // unchanged as the session runs

    const restored = Table.restore(t.snapshot(), clock);
    expect(restored.viewFor("u0").startedTs).toBe(5000);
  });

  it("round-trips biggest pot + auto-deal through a snapshot", () => {
    const clock = new ManualClock();
    const t = seat3(clock);
    t.setAutoDeal("u0", true);
    playShowdown(t);
    const restored = Table.restore(t.snapshot(), clock);
    expect(restored.viewFor("u0").biggestPot).toBe(6);
    expect(restored.viewFor("u0").autoDeal).toBe(true);
  });
});

describe("table chat", () => {
  it("appends messages and exposes them per-viewer with isYou", () => {
    const t = seat2(new ManualClock());
    t.postChat("u0", "Alice", "hey all");
    t.postChat("u1", "Bob", "yo");
    const a = t.viewFor("u0").chat;
    expect(a.map((m) => m.text)).toEqual(["hey all", "yo"]);
    expect(a[0]!.isYou).toBe(true); // u0 sent the first
    expect(a[1]!.isYou).toBe(false);
    // Same messages, opposite perspective for u1.
    const b = t.viewFor("u1").chat;
    expect(b[0]!.isYou).toBe(false);
    expect(b[1]!.isYou).toBe(true);
  });

  it("trims blank messages and caps length", () => {
    const t = seat2(new ManualClock());
    t.postChat("u0", "Alice", "   "); // whitespace only → dropped
    t.postChat("u0", "Alice", "x".repeat(400)); // capped at 280
    const chat = t.viewFor("u0").chat;
    expect(chat).toHaveLength(1);
    expect(chat[0]!.text.length).toBe(280);
  });

  it("keeps only the most recent lines", () => {
    const t = seat2(new ManualClock());
    for (let i = 0; i < 80; i++) t.postChat("u0", "Alice", `m${i}`);
    const chat = t.viewFor("u0").chat;
    expect(chat.length).toBeLessThanOrEqual(60);
    expect(chat[chat.length - 1]!.text).toBe("m79"); // newest retained
  });
});

describe("audit fixes: pause × act, paused sweep, showdown auto-deal pacing", () => {
  it("rejects actions while paused, and the pause never drains the actor's time bank", () => {
    const clock = new ManualClock();
    const t = seat3(clock);
    t.startHand("u0", deckWith([]));
    t.setPaused("u0", true);
    clock.advance(300_000); // a long dinner break
    expect(() => t.act("u0", { kind: "call" })).toThrow(/paused/);
    t.setPaused("u0", false); // resume re-arms with a fresh grant
    clock.advance(1000);
    t.act("u0", { kind: "call" }); // 1s into a 20s grant — the pause cost nothing
    expect(t.timeBankOf("u0")).toBe(30_000);
  });

  it("the idle sweep never deletes a paused table (pause overnight, settle tomorrow)", () => {
    const clock = new ManualClock();
    const reg = new TableRegistry(new InMemoryGameStore(), clock);
    const t = reg.getOrCreate("A");
    t.sit("u0", "Alice", 0, 100);
    t.setPaused("u0", true);
    clock.advance(100 * 60 * 60 * 1000); // far past any TTL
    expect(reg.sweepIdle(3 * 60 * 60 * 1000)).toEqual([]);
    expect(reg.get("A")).toBeDefined();
    t.setPaused("u0", false); // resumed (touches activity) — normal aging applies again
    clock.advance(4 * 60 * 60 * 1000);
    expect(reg.sweepIdle(3 * 60 * 60 * 1000)).toEqual(["A"]);
  });

  it("waits longer before auto-dealing after a contested showdown (payoff choreography)", () => {
    const clock = new ManualClock();
    const t = seat3(clock);
    t.setAutoDeal("u0", true);
    playShowdown(t); // 3 players check it down → contested showdown
    expect(t.handNo).toBe(1);
    clock.advance(4001);
    expect(t.handNo).toBe(1); // 4s would stomp the run-out/award animation
    clock.advance(3000);
    expect(t.handNo).toBe(2); // dealt on the 7s showdown beat
  });

  it("keeps departed players' display names through snapshot → restore", () => {
    const clock = new ManualClock();
    const t = seat3(clock);
    playShowdown(t);
    t.leave("u2"); // Cara cashes out — she stays in the ledger
    const restored = Table.restore(t.snapshot(), clock);
    const names = restored
      .settleView("u0")
      .players.map((p) => p.name)
      .sort();
    expect(names).toEqual(["Alice", "Bob", "Cara"]); // no raw userId shown (or leaked)
  });
});

describe("closing a table cancels its pending timers (no resurrection)", () => {
  it("a queued auto-deal never fires (or re-persists) after the table is removed", async () => {
    const clock = new ManualClock();
    const store = new InMemoryGameStore();
    const reg = new TableRegistry(store, clock);
    const t = reg.getOrCreate("main");
    t.sit("u0", "Alice", 0, 100);
    t.sit("u1", "Bob", 1, 100);
    t.setAutoDeal("u0", true);
    t.startHand("u0", deckWith([]));
    t.act("u0", { kind: "fold" }); // completes → queues an auto-deal at +4000, persists
    await reg.flush();
    expect((await store.loadTables()).length).toBe(1);

    reg.remove("main"); // dispose() must cancel the pending auto-deal timer
    await reg.flush();
    expect((await store.loadTables()).length).toBe(0);

    clock.advance(10_000); // the orphaned timer must NOT deal or re-save the deleted table
    await reg.flush();
    expect((await store.loadTables()).length).toBe(0);
    expect(t.handNo).toBe(1); // no hand auto-dealt on the disposed table
  });
});
