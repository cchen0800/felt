/**
 * Fisher-Yates shuffle over an injected uniform RNG. The engine stays PURE:
 * it never calls crypto or Math.random itself — the orchestrator supplies a
 * CSPRNG in production (docs/PLAN.md §6.10), and tests supply a seeded PRNG so
 * every shuffle is reproducible. NEVER shuffle via `sort(() => rand)` (biased).
 */

/** Returns a uniformly random integer in [0, maxExclusive). */
export type RandomInt = (maxExclusive: number) => number;

/** Returns a NEW shuffled array; the input is not mutated. */
export function shuffle<T>(arr: readonly T[], rand: RandomInt): T[] {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = rand(i + 1); // 0..i inclusive
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

/**
 * Small deterministic PRNG (mulberry32) — for TESTS ONLY. Production randomness
 * is the orchestrator's rejection-sampled crypto.randomInt.
 */
export function mulberry32(seed: number): RandomInt {
  let a = seed >>> 0;
  return (maxExclusive: number) => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const r = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    return Math.floor(r * maxExclusive);
  };
}
