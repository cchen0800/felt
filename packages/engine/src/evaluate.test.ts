import { describe, it, expect } from "vitest";
import type { Card } from "./card";
import { evaluate7, showdownWinners } from "./evaluate";

const cards = (s: string): Card[] => s.split(" ") as Card[];

describe("evaluate7 (golden vectors)", () => {
  it("names hands correctly", () => {
    expect(evaluate7(cards("As Ks Qs Js Ts 2c 7d")).name).toMatch(/Straight Flush|Royal/i);
    expect(evaluate7(cards("Ah Ad Ac As Kd 3c 8h")).name).toMatch(/Four/i);
    expect(evaluate7(cards("Ah Ad Ac Kd Ks 3c 8h")).name).toMatch(/Full House/i);
    expect(evaluate7(cards("Ah Th 7h 4h 2h 9c 8s")).name).toMatch(/Flush/i);
  });
});

describe("showdownWinners", () => {
  it("higher flush beats lower flush", () => {
    // Board makes both a flush; seat 1 has the ace-high flush.
    const board = "Kh Qh 2h 5c 8d";
    const w = showdownWinners([
      { seat: 1, cards: cards(`Ah 3h ${board}`) }, // A-high heart flush
      { seat: 2, cards: cards(`Jh 4h ${board}`) }, // J-high heart flush
    ]);
    expect(w).toEqual([1]);
  });

  it("splits when both play the board", () => {
    const board = "As Ks Qs Js Ts"; // royal flush on the board
    const w = showdownWinners([
      { seat: 3, cards: cards(`2c 3d ${board}`) },
      { seat: 5, cards: cards(`4h 6h ${board}`) },
    ]);
    expect(w.sort((a, b) => a - b)).toEqual([3, 5]);
  });

  it("kicker decides", () => {
    const board = "Ah Kd 7c 2s 9h";
    const w = showdownWinners([
      { seat: 1, cards: cards(`As Qc ${board}`) }, // pair aces, Q kicker
      { seat: 2, cards: cards(`Ad Jc ${board}`) }, // pair aces, J kicker
    ]);
    expect(w).toEqual([1]);
  });

  it("set beats two pair", () => {
    const board = "Kc 9h 7h 4d 2s"; // unpaired board
    const w = showdownWinners([
      { seat: 1, cards: cards(`Ks Kd ${board}`) }, // set of kings
      { seat: 2, cards: cards(`9c 7c ${board}`) }, // two pair, nines and sevens
    ]);
    expect(w).toEqual([1]);
  });
});
