import { describe, it, expect } from "vitest";
import { FULL_DECK, isCard, rankOf, suitOf, rankValue } from "./card";
import { shuffle, mulberry32 } from "./shuffle";

describe("deck", () => {
  it("has 52 unique cards", () => {
    expect(FULL_DECK).toHaveLength(52);
    expect(new Set(FULL_DECK).size).toBe(52);
  });
  it("validates card strings", () => {
    expect(isCard("Ah")).toBe(true);
    expect(isCard("Tc")).toBe(true);
    expect(isCard("1h")).toBe(false);
    expect(isCard("Ax")).toBe(false);
  });
  it("reads rank and suit", () => {
    expect(rankOf("Ah")).toBe("A");
    expect(suitOf("Ah")).toBe("h");
    expect(rankValue("Ah")).toBe(14);
    expect(rankValue("2c")).toBe(2);
  });
});

describe("shuffle", () => {
  it("is a permutation (no cards lost or duplicated)", () => {
    const s = shuffle(FULL_DECK, mulberry32(123));
    expect(s).toHaveLength(52);
    expect(new Set(s).size).toBe(52);
    expect([...s].sort()).toEqual([...FULL_DECK].sort());
  });
  it("is deterministic for a given seed and does not mutate input", () => {
    const before = [...FULL_DECK];
    const a = shuffle(FULL_DECK, mulberry32(999));
    const b = shuffle(FULL_DECK, mulberry32(999));
    expect(a).toEqual(b);
    expect(FULL_DECK).toEqual(before);
  });
});
