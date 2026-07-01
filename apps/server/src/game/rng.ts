import { randomInt } from "node:crypto";
import type { RandomInt } from "@felt/engine";

/**
 * Production randomness lives HERE, in the orchestrator — never inside the pure
 * engine. `crypto.randomInt` is rejection-sampled and unbiased (docs/PLAN.md
 * §6.10). The engine receives an already-shuffled deck as data.
 */
export const cryptoRandomInt: RandomInt = (maxExclusive: number) => randomInt(maxExclusive);
