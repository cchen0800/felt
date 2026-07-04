import { describe, it, expect } from "vitest";
import { FULL_DECK, type Card } from "@kig/engine";
import type { Clock, TimerHandle } from "./clock";
import { Table } from "./table";

/** Deterministic, advanceable clock (mirrors session-features' harness). */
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

const base = { smallBlind: 1, bigBlind: 2, maxSeats: 9, actionMs: 20_000, timeBankMs: 30_000 };

// ---------------------------------------------------------------------------
// Bomb pots
// ---------------------------------------------------------------------------

describe("bomb pots (server)", () => {
  it("host arms a flop bomb pot: no blinds, everyone antes, straight to the flop", () => {
    const t = new Table("t", { ...base, bombPotAnte: 10 }, new ManualClock());
    t.sit("u0", "A", 0, 100);
    t.sit("u1", "B", 1, 100);
    t.sit("u2", "C", 2, 100);
    t.armBombPot("u0", "flop");
    t.startHand("u0", deckWith([]));

    const h = t.hand!;
    expect(h.bombPot).toEqual({ ante: 10n, mode: "flop" });
    expect(h.street).toBe("flop");
    expect(h.board.length).toBe(3);
    expect(h.events.some((e) => e.type === "BLIND_POSTED")).toBe(false);
    for (const p of h.players) {
      expect(p.committedTotal).toBe(10n);
      expect(p.stack).toBe(90n);
    }
    expect(t.viewFor("u0").bombPotMode).toBe("flop");
    expect(t.viewFor("u0").pot).toBe(30);
  });

  it("host arms a river bomb pot: runs the whole board out, no betting", () => {
    const t = new Table("t", { ...base, bombPotAnte: 10 }, new ManualClock());
    t.sit("u0", "A", 0, 100);
    t.sit("u1", "B", 1, 100);
    t.armBombPot("u0", "river");
    t.startHand("u0", deckWith([]));

    const h = t.hand!;
    expect(h.street).toBe("complete");
    expect(h.board.length).toBe(5);
    const paid = Object.values(h.payouts).reduce((a, v) => a + v, 0n);
    expect(paid).toBe(20n); // two antes of 10
    const view = t.viewFor("u0");
    expect(view.seats.reduce((a, s) => a + s.stack, 0)).toBe(200); // chips conserved
  });

  it("auto-deals a bomb pot on the every-N cadence", () => {
    const t = new Table("t", { ...base, bombPotEvery: 1, bombPotAnte: 5 }, new ManualClock());
    t.sit("u0", "A", 0, 100);
    t.sit("u1", "B", 1, 100);
    t.startHand("u0", deckWith([]));
    expect(t.hand!.bombPot?.mode).toBe("flop"); // default mode
  });

  it("only the host can arm a bomb pot", () => {
    const t = new Table("t", base, new ManualClock());
    t.sit("u0", "A", 0, 100);
    t.sit("u1", "B", 1, 100);
    expect(() => t.armBombPot("u1", "flop")).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Straddle
// ---------------------------------------------------------------------------

describe("straddle (server)", () => {
  it("the UTG player auto-posts a straddle when opted in", () => {
    const t = new Table("t", { ...base, straddleAllowed: true }, new ManualClock());
    t.sit("u0", "A", 0, 100);
    t.sit("u1", "B", 1, 100);
    t.sit("u2", "C", 2, 100);
    // 3-handed, button seat 0 → UTG is seat 0.
    t.toggleStraddle("u0", true);
    t.startHand("u0", deckWith([]));

    const h = t.hand!;
    expect(h.straddleSeat).toBe(0);
    expect(h.currentBet).toBe(4n); // 2× big blind
    expect(t.viewFor("u0").straddleSeat).toBe(0);
    expect(t.viewFor("u0").youStraddle).toBe(true);
  });

  it("does not straddle when the table disallows it", () => {
    const t = new Table("t", { ...base, straddleAllowed: false }, new ManualClock());
    t.sit("u0", "A", 0, 100);
    t.sit("u1", "B", 1, 100);
    t.sit("u2", "C", 2, 100);
    t.toggleStraddle("u0", true);
    t.startHand("u0", deckWith([]));
    expect(t.hand!.straddleSeat).toBeNull();
    expect(t.hand!.currentBet).toBe(2n);
  });
});

// ---------------------------------------------------------------------------
// Run it twice
// ---------------------------------------------------------------------------

describe("run it twice (server)", () => {
  function allInHeadsUp() {
    const t = new Table("t", { ...base, runItTwice: true }, new ManualClock());
    t.sit("u0", "A", 0, 100);
    t.sit("u1", "B", 1, 100);
    t.startHand("u0", deckWith([]));
    t.act("u0", { kind: "raise", to: 100 }); // button/SB shoves
    t.act("u1", { kind: "call" }); // BB calls all-in
    return t;
  }

  it("offers the choice to both all-in players and runs twice on mutual opt-in", () => {
    const t = allInHeadsUp();
    // Paused on the runout, not yet complete — both see the prompt.
    expect(t.hand!.pendingRunout).toBe(true);
    const p0 = t.viewFor("u0").runoutPrompt;
    expect(p0).not.toBeNull();
    expect(p0!.waiting).toBe(2);
    expect(t.viewFor("u1").runoutPrompt).not.toBeNull();

    t.chooseRunout("u0", "twice");
    expect(t.viewFor("u0").runoutPrompt!.youChoice).toBe("twice");
    expect(t.viewFor("u0").runoutPrompt!.waiting).toBe(1); // waiting on u1
    t.chooseRunout("u1", "twice");

    const v = t.viewFor("u0");
    expect(t.hand!.street).toBe("complete");
    expect(v.runs).toBe(2);
    expect(v.boards.length).toBe(2);
    expect(v.runoutPrompt).toBeNull();
    expect(v.seats.reduce((a, s) => a + s.stack, 0)).toBe(200); // conserved
  });

  it("runs once if either player declines", () => {
    const t = allInHeadsUp();
    t.chooseRunout("u0", "twice");
    t.chooseRunout("u1", "once"); // one decline → single board
    expect(t.hand!.street).toBe("complete");
    expect(t.hand!.runs).toBe(1);
  });

  it("auto-resolves to a single run when the offer times out", () => {
    const clock = new ManualClock();
    const t = new Table("t", { ...base, runItTwice: true }, clock);
    t.sit("u0", "A", 0, 100);
    t.sit("u1", "B", 1, 100);
    t.startHand("u0", deckWith([]));
    t.act("u0", { kind: "raise", to: 100 });
    t.act("u1", { kind: "call" });
    expect(t.hand!.pendingRunout).toBe(true);
    clock.advance(15_001); // past the offer deadline
    expect(t.hand!.street).toBe("complete");
    expect(t.hand!.runs).toBe(1);
  });

  it("cannot resolve the offer while the table is paused (freeze holds)", () => {
    const t = allInHeadsUp();
    t.setPaused("u0", true);
    expect(() => t.chooseRunout("u0", "once")).toThrow(/paused/);
    // The all-in stays frozen — no board dealt, no chips moved.
    expect(t.hand!.pendingRunout).toBe(true);
    expect(t.hand!.street).not.toBe("complete");
    // Resuming re-arms the offer and a choice resolves it normally.
    t.setPaused("u0", false);
    t.chooseRunout("u0", "once");
    expect(t.hand!.street).toBe("complete");
  });

  it("does not pause when run-it-twice is disabled (auto single run)", () => {
    const t = new Table("t", { ...base, runItTwice: false }, new ManualClock());
    t.sit("u0", "A", 0, 100);
    t.sit("u1", "B", 1, 100);
    t.startHand("u0", deckWith([]));
    t.act("u0", { kind: "raise", to: 100 });
    t.act("u1", { kind: "call" });
    expect(t.hand!.street).toBe("complete");
    expect(t.hand!.runs).toBe(1);
  });
});
