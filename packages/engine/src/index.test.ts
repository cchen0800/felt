import { describe, it, expect } from "vitest";
import { chips, ENGINE_VERSION } from "./index";

describe("chips (money is integers, never floats)", () => {
  it("wraps whole numbers as bigint", () => {
    expect(chips(100)).toBe(100n);
    expect(chips(0)).toBe(0n);
  });
  it("rejects negatives", () => {
    expect(() => chips(-1)).toThrow();
  });
  it("rejects non-integers", () => {
    expect(() => chips(1.5)).toThrow();
  });
});

describe("engine stamp", () => {
  it("exposes a version", () => {
    expect(ENGINE_VERSION).toContain("phase0");
  });
});
