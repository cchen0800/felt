/**
 * A tiny clock abstraction so the action timer is deterministic in tests.
 * Production uses wall-clock + setTimeout; tests inject a ManualClock and
 * advance time by hand. The server is single-threaded, so timer callbacks and
 * player actions never interleave mid-reduce (docs/PLAN.md §7.1/§7.4).
 */
export type TimerHandle = unknown;

export interface Clock {
  now(): number;
  schedule(ms: number, cb: () => void): TimerHandle;
  cancel(handle: TimerHandle): void;
}

export const realClock: Clock = {
  now: () => Date.now(),
  schedule: (ms, cb) => setTimeout(cb, ms),
  cancel: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};
