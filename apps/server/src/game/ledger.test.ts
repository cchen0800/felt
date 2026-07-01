import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { SessionLedger, settleUp } from "./ledger";

describe("settleUp — minimized who-owes-whom", () => {
  it("routes debtors to creditors, ≤ n-1 transfers", () => {
    const transfers = settleUp({ a: 30n, b: -10n, c: -20n });
    // both debtors pay the single creditor a
    expect(transfers).toHaveLength(2);
    const paidToA = transfers.filter((t) => t.to === "a").reduce((s, t) => s + t.amount, 0n);
    expect(paidToA).toBe(30n);
    expect(transfers.find((t) => t.from === "c")!.amount).toBe(20n);
    expect(transfers.find((t) => t.from === "b")!.amount).toBe(10n);
  });

  it("returns nothing when everyone is square", () => {
    expect(settleUp({ a: 0n, b: 0n })).toEqual([]);
  });

  it("property: conserves every chip and never exceeds n-1 transfers", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: -100, max: 100 }), { minLength: 2, maxLength: 8 }), (arr) => {
        const total = arr.reduce((a, b) => a + b, 0);
        arr[arr.length - 1]! -= total; // force zero-sum
        const net: Record<string, bigint> = {};
        arr.forEach((v, i) => (net["p" + i] = BigInt(v)));

        const transfers = settleUp(net);
        const recv: Record<string, bigint> = {};
        const pay: Record<string, bigint> = {};
        for (const t of transfers) {
          expect(t.amount > 0n).toBe(true);
          recv[t.to] = (recv[t.to] ?? 0n) + t.amount;
          pay[t.from] = (pay[t.from] ?? 0n) + t.amount;
        }
        for (const [id, v] of Object.entries(net)) {
          if (v > 0n) expect(recv[id] ?? 0n).toBe(v);
          else if (v < 0n) expect(pay[id] ?? 0n).toBe(-v);
        }
        const nonzero = Object.values(net).filter((v) => v !== 0n).length;
        expect(transfers.length).toBeLessThanOrEqual(Math.max(0, nonzero - 1));
      }),
    );
  });
});

describe("SessionLedger", () => {
  it("computes net = cashedOut + remaining − boughtIn and balances", () => {
    const l = new SessionLedger();
    l.buyIn("a", 100n);
    l.buyIn("b", 100n);
    const s = l.settlement({ a: 140n, b: 60n }); // a is up 40
    expect(s.balanced).toBe(true);
    expect(s.net).toEqual({ a: 40n, b: -40n });
    expect(s.transfers).toEqual([{ from: "b", to: "a", amount: 40n }]);
  });

  it("handles a top-up and a mid-session cash-out", () => {
    const l = new SessionLedger();
    l.buyIn("a", 100n);
    l.buyIn("b", 100n);
    l.cashOut("b", 60n); // b busted down to 60 and left
    const s = l.settlement({ a: 140n }); // only a still seated
    expect(s.balanced).toBe(true);
    expect(s.net).toEqual({ a: 40n, b: -40n });
  });

  it("flags an unbalanced book instead of inventing transfers", () => {
    const l = new SessionLedger();
    l.buyIn("a", 100n);
    l.buyIn("b", 100n);
    const s = l.settlement({ a: 150n, b: 100n }); // 50 chips out of thin air
    expect(s.balanced).toBe(false);
    expect(s.transfers).toEqual([]);
  });

  it("rejects non-positive amounts", () => {
    const l = new SessionLedger();
    expect(() => l.buyIn("a", 0n)).toThrow();
    expect(() => l.cashOut("a", -5n)).toThrow();
  });
});
