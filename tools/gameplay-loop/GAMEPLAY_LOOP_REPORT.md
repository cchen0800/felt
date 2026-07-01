# Felt — Gameplay Loop Report

_Generated 2026-07-01T20:33:11.535Z · mode `engine` · seed `123` · 80 hands · 530 actions_

## Verdict: ✅ PASS

No invariant violations across **530 actions** in **80 hands**. Reproduce with:

```bash
pnpm felt:gameplay-loop --seed 123 --players 6 --hands 80
```

## Scenario coverage

| Scenario | Hands |
| --- | ---: |
| Reached showdown | 67 |
| Won uncontested (no showdown) | 13 |
| Heads-up (button/blind order) | 23 |
| Blind(s) all-in before action | 5 |
| All-in from blinds → instant settle | 0 |
| Short all-in that did NOT reopen | 11 |
| 3+ players all-in | 32 |
| Side pot(s) formed (≥2 layers) | 58 |
| Multiple winners (split/side) | 34 |
| Odd-chip split | 19 |
| Timeout forced check/fold (Table) | 0 |

## Invariants asserted after every action

- Total chips conserved (stacks + live pot == starting total; stacks == starting total once complete)
- No negative stack or commitment; committedThisRound ≤ committedTotal
- Side-pot layers sum to exactly the total committed (no chips created/lost)
- `toAct` is null or a live `active` seat (folded / all-in seats never act)
- `legalActions` self-consistent (raise bounds ordered, call ≥ 0, check ⇒ nothing owed)
- Only legal actions applied; raises within [minRaiseTo, maxRaiseTo] (short all-in excepted)
- Completed payouts sum to the pot; every payout positive; no folded seat paid
- Final stacks sum to starting stacks; hand terminates within the action limit

## Notable hands (fragile scenarios exercised)

| Hand | Players | Pots | Flags | Board | Payouts |
| ---: | ---: | ---: | --- | --- | --- |
| 24 | 6 | 6 | short-allin-no-reopen, showdown, allin-3plus, sidepot, multi-winner, odd-chip | `Ad 5d Ac Tc 5c` | 0:250, 1:85, 2:45, 3:215 |
| 30 | 6 | 6 | short-allin-no-reopen, showdown, allin-3plus, sidepot | `7h 8h 3h Kc 4c` | 0:681 |
| 38 | 6 | 6 | showdown, allin-3plus, sidepot, multi-winner, odd-chip | `Th 2s 9d Ad As` | 0:61, 1:258, 2:39, 4:39 |
| 72 | 6 | 6 | showdown, allin-3plus, sidepot | `Ac 6h Kh Qs Jh` | 4:369 |
| 28 | 5 | 5 | showdown, allin-3plus, sidepot | `5s 5h As Js 2h` | 3:432 |
| 40 | 6 | 5 | showdown, allin-3plus, sidepot, multi-winner | `6d 7s 4d Qc Qs` | 2:193, 4:227 |
| 61 | 5 | 5 | showdown, allin-3plus, sidepot, multi-winner, odd-chip | `Kd 3c 5s Kh Qc` | 0:243, 3:58, 4:51 |
| 68 | 6 | 5 | showdown, allin-3plus, sidepot, multi-winner | `9d 8h Jd Td Kd` | 0:210, 1:146 |

---

_Written by `tools/gameplay-loop`. This harness reads the engine; it does not modify game rules._
