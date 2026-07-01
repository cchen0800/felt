import type { RandomInt } from "@felt/engine";

/**
 * A tiny seeded PRNG (mulberry32 core, the same algorithm the engine ships for
 * its test shuffles). ONE instance drives an entire session — deck shuffles and
 * every bot decision draw from the same stream — so a `(seed)` fully determines
 * the run and any failure is exactly reproducible.
 *
 * This lives in the harness, never in the engine: the engine stays pure and
 * receives an already-shuffled deck as data (docs/PLAN.md §6.10).
 */
export class Rng {
  private a: number;

  constructor(seed: number) {
    this.a = seed >>> 0;
  }

  /** Uniform float in [0, 1). */
  float(): number {
    this.a |= 0;
    this.a = (this.a + 0x6d2b79f5) | 0;
    let t = Math.imul(this.a ^ (this.a >>> 15), 1 | this.a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Uniform integer in [0, maxExclusive). */
  int(maxExclusive: number): number {
    return Math.floor(this.float() * maxExclusive);
  }

  /** Uniform integer in [min, max] inclusive. */
  intBetween(min: number, max: number): number {
    if (max <= min) return min;
    return min + this.int(max - min + 1);
  }

  /**
   * Uniform bigint in [lo, hi] inclusive. The harness keeps stacks well within
   * Number's safe-integer range, so the span is always exactly representable.
   */
  bigintBetween(lo: bigint, hi: bigint): bigint {
    if (hi <= lo) return lo;
    return lo + BigInt(this.int(Number(hi - lo) + 1));
  }

  pick<T>(arr: readonly T[]): T {
    return arr[this.int(arr.length)]!;
  }

  chance(p: number): boolean {
    return this.float() < p;
  }

  /** Adapter for `@felt/engine`'s `shuffle(deck, RandomInt)`. */
  readonly randomInt: RandomInt = (maxExclusive: number) => this.int(maxExclusive);
}
