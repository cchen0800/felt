# Game-feel & backend audit — 2026-07-03

How this was produced: played a full session locally (created a table, played 6 hands vs bots
on a 375×812 mobile viewport, exercised raise tray, host controls, auto-deal, refresh mid-hand,
settle-up), plus three deep code audits (engine, server, frontend). Every item below is either
**observed live** or **confirmed in code** at the cited location. Working tree untouched.

---

## Why the game feels non-fluid (ranked by impact on feel)

### 1. Dead-tap window on the most common interaction — ✅ FIXED 2026-07-03
`apps/web/src/socket.ts:184` + `apps/web/src/choreograph.ts:124` + `apps/web/src/components.tsx:949`.
When an opponent's action passes the turn to you, the choreography's first frame renders your
Fold/Call/Raise buttons **live** but with `toActSeat: null`; the spotlight frame lands 360–750ms
later. `act()` validates against the *displayed* frame, so a tap in that window is **silently
dropped** — no send, no optimism, no error. Feel: "buttons appeared, I tapped, nothing happened,
tapped again and it worked."
**Fix (applied):** `act()` now validates against `latestReal` (the newest real server view),
dedupes per decision point instead of per displayed frame, fast-forwards a running script on
hero input, and refuses to paint optimistically while the socket is down (shows a "reconnecting"
toast instead). Verified live: an instant tap in the old dead-tap window sends synchronously,
and rapid double-taps produce exactly one action.

### 2. Auto-deal stomps the showdown payoff — ✅ FIXED 2026-07-03
(client: `play()` holds `BEAT.award` = 2.2s after a choreographed completion before flushing the
queued next hand; completion staircases no longer replay on complete→complete broadcasts.
server: contested showdowns auto-deal at 7s instead of 4s. Verified live: full run-out → reveal
→ award → count-up plays, next hand at the 7s beat.)
`apps/server/src/game/table.ts:27` (`AUTO_DEAL_DELAY_MS = 4000`) vs client run-out+award
choreography ≈ 5–6s (`choreograph.ts:92-101` + award slide/count-up in `components.tsx`).
The next hand's view arrives mid-script and flushes the moment the script drains — opponent's
revealed cards, the WON badge, the pot slide and count-up all get cut. You literally can't see
what you beat.
**Fix:** scale auto-deal delay by hand-end type (showdown/all-in needs ~7s), or let the client
hold the new-hand view until the award script completes.

### 3. The whole table reflows whenever the dock changes height — ✅ FIXED 2026-07-03
(DockWrap 90px floor + safe-area inset; waiting state is one row; complete-state controls stay
collapsed until the award settles. Verified live: pot pill pixel-stable through an entire
all-in hand including the award.)
`apps/web/src/App.tsx:130-134`, `components.tsx:739` (OvalTable `flex:1`), `components.tsx:2342`.
The dock is in the same flex column as the felt and its height differs across states
(waiting text / 3 buttons / hand-complete stack of 4 rows), so every seat/pot/chip —
%-positioned inside the table layer — shifts vertically on every turn change, and lurches
mid-pot-award. Feel: the table "breathes"/jumps constantly.
**Fix:** reserve a fixed dock height (max state) or absolutely overlay the dock.

### 4. Raise flow friction — ✅ MOSTLY FIXED 2026-07-03 (disarm + pot math; cards-fade & steppers remain)
- 300ms disarmed confirm: after tapping Raise, the confirm renders **disabled at ~0.77 opacity**
  (measured live at 80ms and 230ms) — fast players' taps get eaten. `components.tsx:876-900,991`.
  **Fix:** arm on first `pointerup` after open instead of a timer.
- Pot-preset math is wrong: preflop on the button ($1/$2, pot $3) "Pot" produced **Raise to $5**;
  a real pot raise is $7. It computes `currentBet + pot` where pot already holds live bets.
  `components.tsx:1006-1094`.
- Your hole cards fade to `opacity: 0` while the tray is open (`components.tsx:773`) — you size a
  raise with your hand invisible.
- No ± steppers, no 2.5x/3x BB presets, no typed amount, no last-size memory; slider maps ~200
  steps across ~340px.

### 5. Refresh / reconnect mid-hand is a scramble — ✅ MOSTLY FIXED 2026-07-03
(rejoin-on-reload via per-tab sessionStorage, 15s keepalive ping, offline taps rejected with a
toast. Remaining: the timer's stale first render on rejoin.)
- Reload mid-hand → **lobby**, not your seat (`socket.ts:132-143` only honors `?t=` invites).
  The lobby card then says "Take a seat →" even though you're seated in a live hand.
- On rejoin the turn timer's first render showed **4s** before snapping to the true ~53s
  (anchor from a stale view; `components.tsx:267-281`).
- No client keepalive: nobody sends `{t:"ping"}` (server only answers, `ws/connection.ts:134`).
  CLAUDE.md's "ping every 15s" is aspirational — in prod a quiet table will hit Cloudflare's
  ~100s idle timeout → offline blips.
- Tapping while the socket is down paints a full successful action, then rewinds on reconnect
  (`socket.ts:116-118,180-217`).
**Fix:** persist `{tableId}` and rejoin on load; gate `act()` + buttons on `status==="online"`;
add the 15s ping.

### 6. Waiting feels dead — ✅ MOSTLY FIXED 2026-07-03
(vibrate + hidden-tab title flash on turn open; Check/Fold pre-select fires itself when the turn
opens — verified live; guests now see "Waiting for {host} to deal…". Remaining: sound, "call any".)
No sound/vibration/title-flash/notification anywhere when it's your turn (grep-confirmed).
No check/fold pre-select, no auto-check-when-free, no "call any". With bots pacing 1.6–3.4s per
move plus beats, pre-select would erase most perceived waiting. Guests (non-hosts) also get no
"waiting for host to deal" line between hands with auto-deal off (`components.tsx:909-947`).

### 7. Money amounts read as garbage — ✅ MOSTLY FIXED 2026-07-03 (bot raises snap to BB multiples — verified "RAISE $126"; buy-in presets still show cents)
Bots bet cent-precision amounts: a bot raised to **$53.31**, min-raise then reads
"Raise to $104.62"; buy-in presets show $94/$146. For a $1/$2 game everything should snap to
whole dollars (bot policy sizing + preset rounding). It makes every decision harder to parse.

### 8. Smaller feel items
- Seat picker shows an empty felt — pre-seated bots/players aren't visible when choosing buy-in
  (observed; you buy in blind).
- Busted bot sits at $0 with no "busted" cue and no auto-handling; host must notice and remove it
  (observed with Bluffy).
- Bet chips overlap the owner's stack pill; "WON $402" badge overlaps the pot pill (observed).
- ActionBadge shows the verb but not the amount ("RAISE", not "RAISE $12") — `components.tsx:311`.
- Action dock lacks `env(safe-area-inset-bottom)` — sits in the iPhone swipe-up zone in the
  installed PWA (`components.tsx:2344`).
- Settings/Host detour unmounts the table; returning replays every entrance animation
  (`App.tsx:110-163`).
- Folded players' chips vanish, then re-materialize to sweep at street close (`components.tsx:396,419`).
- Fold is offered when Check is free (ungated, `components.tsx:987`) — accidental-fold risk, and
  it's also the trigger for engine bug #1 below.
- With auto-deal on, the host has only the 4s window to use host controls between hands (observed:
  got dealt into hand #5 while trying to close the table).
- Table name overlaps the HOST chip in the top bar on mobile (observed).

---

## Engine (packages/engine) — money integrity

### E1. CRITICAL — chips are destroyed at showdown when the top pot layer belongs only to folders — ✅ FIXED 2026-07-03
`packages/engine/src/pots.ts:52-64` builds layers from **all** contributions (including folded
players'); `pots.ts:83` silently skips pots with no eligible winner. If the deepest contributors
fold (open-fold is one ungated tap away) over ≥2 all-ins that reach showdown, that layer's chips
**vanish** — stacks no longer sum to buy-ins and the settle-up ledger is silently wrong.
Fuzz found it too (seed 195: 142/1359 chips destroyed). Inconsistently, the same overage IS paid
when only one player remains (`hand.ts:381-388`).
**Fix (applied):** `buildPots` now folds eligible-less top layers into the highest pot that has
an eligible winner. Regression tests added: golden cases, an end-to-end hand replaying the audit
scenario, a strengthened conservation property (the old one dodged this case by construction),
and a 1000-seed random-legal-action fuzz asserting conservation/termination/full payout.

### E2. MAJOR — odd chip misawarded when the button is the highest occupied seat — ✅ FIXED 2026-07-03
`packages/engine/src/pots.ts:113`: `findIndex(s => s > buttonSeat)` returns −1 → the priority
ring starts AT the button instead of wrapping to the lowest seat. The button gets the odd chip
that belongs to the first winner on its left, deterministically, ~1/n of odd splits.
**Fix (applied):** wrap to index 0 when the button holds the highest seat; golden test added.

### E3. Minor
- Multiple short all-ins that *cumulatively* exceed a full raise don't reopen action
  (`hand.ts:289-297`) — deviates from TDA/major sites; defensible but undocumented.
- `lastAggressor` is write-only dead state (matters if reveal ordering is ever built).
- HU deal order starts at the button (convention: non-button first); zero fairness impact.

Everything else verified correct: blinds/HU order, min-raise incl. short-all-in edge, side pots,
uncalled-bet return, board runout, action legality, evaluator edge ranks (wheel/steel wheel/
board-plays/kickers), Fisher-Yates over `crypto.randomInt`. 1000-hand fuzz: always terminates,
no negative stacks.

## Server (apps/server) — session boundaries

### S1. MAJOR — idle sweep deletes paused tables with humans and a live ledger — ✅ FIXED 2026-07-03 (paused tables exempt; test added)
`table.ts:922-927` + `ws/connection.ts:18` (3h TTL) + `table.ts:908-914` (cascading DB delete).
"Pause overnight, settle tomorrow" = table, ledger, and history erased at hour 3.
**Fix:** exempt paused tables (or tables with human chips) from the sweep, or archive instead of delete.

### S2. MAJOR — after a restart, departed players show as raw UUIDs in settle-up — ✅ FIXED 2026-07-03 (`departed` jsonb column, migration 0005; test added)
`table.ts:656-674` persists names only for *seated* players; `nameOf` falls back to the userId
(`table.ts:613`). Breaks the settle screen and leaks user UUIDs to every client, violating the
"no userId leaves the server" invariant.

### S3. MAJOR — no invite gate: any Google account on earth can sign up, see all tables, and sit — ✅ MECHANISM ADDED 2026-07-03
(`ALLOWED_GOOGLE_EMAILS` env var rejects non-listed Google accounts before signup; unset = open.
**Not yet armed in prod** — add the list to `kig.env` on the Mini to turn it on.)

### S4. MAJOR — no WS rate limiting and no `maxPayload` — ✅ FIXED 2026-07-03
(per-connection token bucket, burst 30 / 15 per s, socket closed on sustained abuse; frames
capped at 16 KiB. Verified live with a 300-frame blast.)

### S5. MAJOR — acting while paused drains the actor's entire time bank — ✅ FIXED 2026-07-03 (act() rejects while paused; resume re-arms fresh; test added)
`table.ts:376-389` freezes the clock but `act()` has no paused guard and `chargeTimeBank`
(`table.ts:537-540`) bills wall-clock including the pause. Reproduced: 5-min pause → bank 30000→0.

### S6. Minor
- `topUp` ignores `maxBuyIn` (`table.ts:250-258`) — reproduced stack of $1,000,200 on a $200 table.
- Auto-deal never resumes after restart (nothing re-arms it in `restore`/`rehydrate`).
- Persistence is fire-and-forget with no SIGTERM flush — a `kickstart -k` right after a hand can
  revert stacks one hand (ledger stays zero-sum; the winner silently loses the pot).
- No host tool to remove/sit-out a disconnected human (only bots are removable) — a rage-quitter
  blinds away forever.
- Stale `conn.tableId` after table deletion → `REJECTED "Cannot read properties of undefined..."`
  errors surfaced to clients.
- Bots are settle-up counterparties ("Rocky → Chris $30") — zero-sum holds but human nets don't
  close among humans; consider netting bots out through the host.

## What's genuinely solid (verified, don't touch)
Turn atomicity (fully synchronous mutation paths — no interleaving races), redacted per-viewer
views (hole cards never leak, even in DB archives), CSPRNG shuffle, bigint ledger (zero-sum
verified), the B2 stale-action guard, timer disposal on table removal, the optimistic paint for
your own actions (complete and flicker-free when it fires), 88 server + 29 engine tests passing.

## Recommended fix order
1. **E1** side-pot chip destruction (money integrity — can silently corrupt a real night's ledger).
2. **#1 + #4** dead-tap window + raise-tray disarm/pot-math (the "it ignores my taps" feel).
3. **#2** auto-deal vs award choreography (the payoff moment).
4. **#3** fixed-height/overlay dock (the constant table jump).
5. **#5** rejoin-on-reload + keepalive ping + offline act() gating.
6. **#6** turn alerts (vibrate/sound/title) + check/fold pre-select.
7. **S1/S2/S5** paused-sweep, restart names, pause×timebank; then S3/S4 perimeter; E2 odd chip.
8. **#7** whole-dollar bot sizing/presets and the smaller feel items.
