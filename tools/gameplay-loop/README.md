# Felt — Gameplay Critique Loop

A **deterministic self-play harness** that fuzzes randomized full NLH cash-game
hands through the real `@felt/engine`, asserts hard invariants after every
action, and writes a critique report. It is a bug-finder for the poker core — it
**reads** the engine and never changes game rules.

## Run

```bash
pnpm felt:gameplay-loop --seed 123 --players 6 --hands 100
```

Options (all optional):

| flag | default | meaning |
| --- | --- | --- |
| `--seed <n>` | `1` | seeds the whole run; same seed → identical hands |
| `--players <2..6>` | `6` | **max** players; each hand seats 2..N (seeded) to cover heads-up → full-ring |
| `--hands <n>` | `100` | number of hands to play |
| `--action-limit <n>` | `400` | actions before a hand is judged non-terminating |
| `--timeout-prob <p>` | `0.12` | (table mode) chance a decision is a forced timeout |
| `--table-smoke` | off | drive the authoritative `Table` (timers, reveal + `lastPayouts` reset) instead of the pure engine |
| `--no-stop` | off | keep going after the first violation instead of stopping to minimize |
| `--out <path>` | `GAMEPLAY_LOOP_REPORT.md` | report destination |

Exit code is non-zero if any invariant was violated. The run writes
`GAMEPLAY_LOOP_REPORT.md` every time; on failure it also drops a paste-ready
`regression.generated.test.ts` with a minimized, engine-only repro.

## What it checks (after every action)

- total chips conserved (stacks + live pot == start; stacks == start once complete)
- no negative stack / commitment; `committedThisRound ≤ committedTotal`
- side-pot layers sum to exactly the total committed
- `toAct` is null or a live `active` seat (folded / all-in seats never act)
- `legalActions` is self-consistent; only legal actions are applied
- raises stay within `[minRaiseTo, maxRaiseTo]` (short all-in excepted)
- completed payouts sum to the pot, are all positive, and never pay a folded seat
- final stacks sum to starting stacks; the hand terminates within the action limit

## Fragile scenarios it targets

Skewed, uneven starting stacks and an aggressive/station bot mix make these
happen often, and the report counts how many hands hit each:

- 3+ player all-ins with different stacks → nested side pots
- split pots and odd-chip distribution
- short all-ins that may or may not reopen action
- blinds causing an all-in before anyone acts
- heads-up button/blind order
- (table mode) timeout-forced check/fold, and reveal/`lastPayouts` reset between hands

## Bots (`bots.ts`)

`random` (uniform over legal actions), `station` (never folds/raises),
`aggressive` (raises/shoves relentlessly), `nit` (checks or folds). Every policy
picks **only** from `legalActions(state)`.

## Files

- `run-session.ts` — CLI + `runSession` (pure engine) and `runTableSmoke` (Table)
- `bots.ts` — the four bot policies
- `invariants.ts` — `checkState` / `checkActionLegal`, the assertions
- `critique.ts` — coverage aggregation + `GAMEPLAY_LOOP_REPORT.md` writer
- `session.test.ts` — regression guard (self-play stays clean across seeds) +
  unit tests proving the checker fires on corrupted states

## Loop discipline

This harness **finds** bugs; it does not fix them autonomously. On a violation:
minimize the repro, write a failing test, make the **smallest** engine fix,
re-run the suite, update the report + memory, then stop for human review. It
never touches auth, deploy, or the frontend, and never changes poker rules
without citing the exact rule assumption in `invariants.ts`.
