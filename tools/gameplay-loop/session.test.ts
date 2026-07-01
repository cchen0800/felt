import { describe, expect, it } from "vitest";
import { createHand, FULL_DECK, type Card, type HandState } from "@felt/engine";
import { checkActionLegal, checkState, type HandContext } from "./invariants";
import { runSession, runTableSmoke, type SessionOptions } from "./run-session";

const base: Omit<SessionOptions, "seed"> = {
  players: 6,
  hands: 150,
  actionLimit: 400,
  stopOnViolation: false,
  timeoutProb: 0,
  generatedAt: "test",
};

describe("engine self-play holds every invariant", () => {
  it("runs a full session (seed 123) with zero violations and exercises fragile paths", () => {
    const r = runSession({ ...base, seed: 123, hands: 250 });
    expect(r.violations).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.totalActions).toBeGreaterThan(0);
    // The run must actually reach the scenarios we care about, else "0 violations"
    // is meaningless.
    expect(r.coverage.showdown).toBeGreaterThan(0);
    expect(r.coverage.headsup).toBeGreaterThan(0);
    expect(r.coverage.sidepot).toBeGreaterThan(0);
  });

  it.each([1, 2, 7, 42, 999, 20260701])("holds for seed %i", (seed) => {
    const r = runSession({ ...base, seed, hands: 120 });
    expect(r.violations).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

describe("Table smoke loop (timers + reveal/lastPayouts reset)", () => {
  it("plays hands on a persistent Table with zero violations", () => {
    const r = runTableSmoke({ ...base, seed: 5, hands: 40, timeoutProb: 0.15 });
    expect(r.violations).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

// The checker must FAIL on bad states — otherwise a green run proves nothing.
describe("invariant checker fires on corrupted states", () => {
  const seats = [
    { seat: 0, stack: 100n },
    { seat: 1, stack: 100n },
    { seat: 2, stack: 100n },
  ];
  const ctx: HandContext = { startingTotal: 300n, actionLimit: 400 };
  const fresh = (): HandState => createHand({ smallBlind: 1, bigBlind: 2 }, seats, 0, [...FULL_DECK] as Card[]);
  const codes = (vs: { code: string }[]) => vs.map((v) => v.code);

  it("flags a negative stack", () => {
    const s = structuredClone(fresh());
    s.players[0]!.stack = -1n;
    expect(codes(checkState(s, ctx, 1))).toContain("NEGATIVE_STACK");
  });

  it("flags non-conserved chips", () => {
    const s = structuredClone(fresh());
    s.players[0]!.stack += 1000n;
    expect(codes(checkState(s, ctx, 1))).toContain("CHIPS_NOT_CONSERVED");
  });

  it("flags toAct pointing at a folded seat", () => {
    const s = structuredClone(fresh());
    s.players.find((p) => p.seat === s.toAct)!.status = "folded";
    expect(codes(checkState(s, ctx, 1))).toContain("TOACT_NOT_ACTIVE");
  });

  it("flags an illegal check facing a bet", () => {
    const s = fresh(); // UTG faces the big blind — cannot check
    expect(codes(checkActionLegal(s, { kind: "check" }))).toContain("ILLEGAL_CHECK");
  });

  it("flags a raise above the max", () => {
    const s = fresh();
    expect(codes(checkActionLegal(s, { kind: "raise", to: 101n }))).toContain("RAISE_OVER_MAX");
  });
});
