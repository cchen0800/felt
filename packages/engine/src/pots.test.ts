import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { chips, type Chips } from "./index";
import {
  buildPots,
  awardPots,
  clockwiseFrom,
  potsTotal,
  type Contribution,
} from "./pots";

const c = (seat: number, committed: number, folded = false): Contribution => ({
  seat,
  committed: chips(committed),
  folded,
});

const sum = (m: Map<number, Chips>) =>
  [...m.values()].reduce((s, v) => s + (v as bigint), 0n);

describe("buildPots — golden cases", () => {
  it("single pot when everyone matches", () => {
    const pots = buildPots([c(0, 100), c(1, 100), c(2, 100)]);
    expect(pots).toHaveLength(1);
    expect(pots[0]!.amount).toBe(300n);
    expect(pots[0]!.eligible.sort()).toEqual([0, 1, 2]);
  });

  it("uncalled bet becomes a single-eligible top pot (returned on award)", () => {
    // seat 0 shoves 100, seat 1 calls all-in for 40.
    const pots = buildPots([c(0, 100), c(1, 40)]);
    expect(pots).toEqual([
      { amount: 80n, eligible: [0, 1] },
      { amount: 60n, eligible: [0] },
    ]);
    // Seat 1 wins the contested main pot; seat 0's uncalled 60 comes back to seat 0.
    const winByHigh = (elig: number[]) => [Math.max(...elig)];
    const awarded = awardPots(pots, winByHigh, (s) => s);
    expect(awarded.get(0)).toBe(60n); // uncalled bet returned to the over-bettor
    expect(awarded.get(1)).toBe(80n); // won the contested pot
  });

  it("three-way all-in with different stacks: main + side pot", () => {
    const pots = buildPots([c(0, 50), c(1, 100), c(2, 100)]);
    expect(pots).toEqual([
      { amount: 150n, eligible: [0, 1, 2] },
      { amount: 100n, eligible: [1, 2] },
    ]);
  });

  it("folded chips stay in the pot but the folder is never eligible", () => {
    const pots = buildPots([c(0, 100), c(1, 30, true), c(2, 100)]);
    expect(potsTotal(pots)).toBe(230n);
    for (const p of pots) expect(p.eligible).not.toContain(1);
  });

  it("folders out-committing every live player: dead overage joins the highest live pot", () => {
    // Two deep folders (207 each) over a single live all-in (136). The 142 of
    // folded chips above 136 must NOT form an eligible-less pot that awarding
    // would drop — they belong to the top pot with an eligible winner.
    const pots = buildPots([c(0, 207, true), c(2, 136), c(6, 207, true)]);
    expect(pots).toEqual([{ amount: 550n, eligible: [2] }]);
    const awarded = awardPots(pots, (elig) => [elig[0]!], (s) => s);
    expect(awarded.get(2)).toBe(550n); // every chip paid out
  });

  it("dead overage with two live all-ins keeps main/side pot split intact", () => {
    // s0/s1 fold after committing 200 each; s2 all-in 100, s3 all-in 80.
    // Main pot (to 80): 4 × 80. Side pot: s2's 20 above s3 + folders' 240 above 80.
    const pots = buildPots([c(0, 200, true), c(1, 200, true), c(2, 100), c(3, 80)]);
    expect(pots).toEqual([
      { amount: 320n, eligible: [2, 3] },
      { amount: 260n, eligible: [2] },
    ]);
    expect(potsTotal(pots)).toBe(580n);
  });
});

describe("awardPots — odd chip goes clockwise from the button", () => {
  it("splits a 5-chip pot 3/2 with the extra to the first winner left of button", () => {
    const pot = [{ amount: chips(5), eligible: [2, 4] }];
    const order = clockwiseFrom(2, [0, 2, 4, 6]); // button on seat 2 => seat 4 is first
    const awarded = awardPots(pot, () => [2, 4], order);
    expect(awarded.get(4)).toBe(3n); // odd chip to seat 4 (left of button)
    expect(awarded.get(2)).toBe(2n);
    expect((awarded.get(2)! as bigint) + (awarded.get(4)! as bigint)).toBe(5n);
  });

  it("wraps to the lowest seat when the button holds the highest seat", () => {
    // Button on seat 2 of {0,1,2}: first left of the button is seat 0, so among
    // winners {1,2} the odd chip belongs to seat 1 — never back to the button.
    const pot = [{ amount: chips(5), eligible: [1, 2] }];
    const order = clockwiseFrom(2, [0, 1, 2]);
    const awarded = awardPots(pot, () => [1, 2], order);
    expect(awarded.get(1)).toBe(3n);
    expect(awarded.get(2)).toBe(2n);
  });
});

describe("buildPots / awardPots — property tests (chips conserved exactly)", () => {
  const contribArb = fc
    .array(
      fc.record({ committed: fc.nat({ max: 500 }), folded: fc.boolean() }),
      { minLength: 1, maxLength: 9 },
    )
    .map((rows) => rows.map((r, seat) => c(seat, r.committed, r.folded)));

  it("pots total equals total contributed", () => {
    fc.assert(
      fc.property(contribArb, (contribs) => {
        const total = contribs.reduce((s, x) => s + (x.committed as bigint), 0n);
        expect(potsTotal(buildPots(contribs))).toBe(total as Chips);
      }),
    );
  });

  it("every pot has a positive amount", () => {
    fc.assert(
      fc.property(contribArb, (contribs) => {
        for (const p of buildPots(contribs)) expect((p.amount as bigint) > 0n).toBe(true);
      }),
    );
  });

  it("awarding conserves every chip for ANY fold pattern with a live contributor", () => {
    fc.assert(
      fc.property(contribArb, (contribs) => {
        // Only guarantee the minimum a real showdown guarantees: at least one
        // live player with chips in. Folders may out-commit everyone.
        const fixed = contribs.map((x, i) =>
          i === 0 ? { ...x, committed: x.committed > 0n ? x.committed : chips(1), folded: false } : x,
        );
        const pots = buildPots(fixed);
        const awarded = awardPots(pots, (elig) => [elig[0]!], (s) => s);
        expect(sum(awarded)).toBe(potsTotal(pots) as bigint);
        for (const p of pots) expect(p.eligible.length).toBeGreaterThan(0);
      }),
    );
  });
});
