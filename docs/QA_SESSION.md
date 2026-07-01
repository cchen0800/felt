# Felt — QA Session Log

Living document. Exploratory QA driving the **live** deployment
(`https://felt.leveragedxlabs.com`) through Chrome, like a real player. Updated
continuously.

## Method / environment
- **Interface:** Chrome (claude-in-chrome), UI-only for all gameplay.
- **Multiple players:** one Chrome profile → distinct identities are simulated by
  setting `localStorage` (`felt.userId` / `felt.name`) per tab *before* it loads
  (the app reads them once at init; reconnects use the in-memory id). All betting
  actions are performed via the UI, never via raw sockets.
- **Server restarts** (durability tests only): `launchctl kickstart -k gui/$(id -u)/com.chris.felt` on the Mini.
- Backend just shipped: Postgres durability (v1) active; 74 tests green.

## Production readiness (running verdict)
- **Engine/game logic: strong.** Blinds, button + blind rotation (incl. skipping a
  busted seat), action order, bet sizing + raise math, multiway 3-handed, all-in
  side pots (chips conserved), showdown eval + full reveal, uncontested wins — all
  verified correct across many hands, heads-up and 3-way.
- **Durability + reconnect: strong.** Checkpoint A (complete → restart → restore) and
  Checkpoint B (mid-hand restart → void → restore) both pass live; tabs auto-reconnect
  and rehydrate exactly (stacks/seats/button) with no chips lost.
- **Gaps before "commercial-grade":** rebuy/leave UI missing (U6, busted players
  stuck); multi-winner banner hides side/split winners (U5); a few polish items
  (U2 stale raise panel, U4 lingering chips, U3 button width, D2 PWA staleness).
- **Fixed so far:** U1 (action clock) + D1 (deploy 404 hardening).
- Overall: **solid foundation, safe on money/durability; needs the rebuy flow and the
  multi-winner banner before it feels like a finished product.**

### Checkpoint A — PASSED (priority 6)
- Pre-restart (completed hand): Alice 234, Bob 6, Carol 0 (seats 1/2/3), button on Carol.
- Restarted service → all 3 tabs **auto-reconnected (no reload)** and restored exactly:
  Alice 234 / Bob 6 / Carol 0, button preserved, no active hand, lingering chips cleared.
- Dealt next hand → **gameplay continues**: heads-up Alice(233, SB/button) vs Bob(4, BB),
  **busted Carol (0) correctly excluded** and the button advanced past her seat. ✓
- Note: "ledger identical / completed hands preserved" aren't surfaced in the UI (no
  hand-history or ledger screen yet) — verified structurally via the persistence tests
  + Mini round-trip earlier; stacks restoring exactly is strong live evidence.

### Priority 4 (split pots / odd chips) — partial
- Not hit live (deck is server-random; can't force a tie via the UI). The relevant
  risk is **U5** (multi-winner banner). Engine odd-chip/split logic is covered by the
  existing `@felt/engine` unit tests (clockwise-from-button odd chip). Will flag if a
  live split occurs.

---

## Findings

### Observations (not yet bugs)
- **O1 — Returning users skip the gate + name screens.** Loading the site went
  straight to the seat picker because a prior session left the HttpOnly gate
  cookie + `felt.name` in `localStorage`. Expected, but worth noting: the "normal
  first-time flow" (password gate → name) must be tested separately by clearing
  storage. Positive: the gate cookie is **HttpOnly** (not readable from JS).

### Bugs
- _none confirmed yet_ (investigating the action-timer UX below)

### Verified correct (hand #1, heads-up Alice vs Bob)
- Blinds: Alice (button/SB) posts 1, Bob (BB) posts 2; pot 3. ✓
- Preflop action order + Call/Check/Raise buttons + amounts correct. ✓
- Board dealt K♠9♠3♠ → 8♦ → 2♣; bets cleared between streets. ✓
- Bet panel: slider + Min / ½ Pot / Pot / All-in presets + confirm. Opens correctly.
- Showdown: Alice J♣K♦ (pair of Ks) beats Bob 6♥A♥ (A-high). ✓
- Payout: "Seat 1 wins 4", Alice 98→102, Bob 98; pot math exact. ✓
- Dealer button ("D") on Alice; both hands revealed to BOTH players at showdown. ✓
- Host-only "Deal next hand" button. ✓
- **Screenshot note:** full-viewport JPEG compression makes cream cards look dark;
  always confirm card color/readability with `zoom` (cards are actually crisp).

### Verified correct (session 2 — bet sizing, priority 1)
- Raise panel presets compute correctly (Bob SB, currentBet 2, pot 3, stack 100):
  Min → "Raise to 4", ½ Pot → 4, **Pot → 5** (currentBet + pot), **All-in → 101**
  (committed 1 + stack 100). Presets only set the amount; they do NOT auto-submit.
- Confirming "Raise to 5": Bob stack 100→96 (−4), bet chip 5, **pot 3→7**, opponent
  now faces **Call 3** (5−2). Pot/stack math exact; acting player's timer resets fresh.

### Resilience sweep (session 3 — trying to break it like a real user)
- **Refresh mid-live-turn: PASS.** Reloaded the acting player's tab while she was
  facing a raise → hole cards, the exact turn (Fold/Call 2/Raise), and the timer all
  restored, and the **countdown correctly resumed at the reduced remaining (55s), not
  reset to full** (re-anchors to the server `deadlineTs`). No state lost.
- **Double-click a terminal action (Call): PASS.** One call registered (pot 6→8, flop
  dealt, actor correctly to-act again); the 2nd click hit the transitioning dock / was
  rejected server-side as stale. No double-action, no desync. (Theoretical related
  risk noted: if a network round-trip completes *between* the two clicks and the next
  street's action row renders at the same spot, a 2nd click could hit it — same class
  as B1 but timing-dependent; could NOT get it to trigger live.)
- **Two tabs, same identity: PASS.** Both `u_alice` sockets show an identical, in-sync
  view (cards, timer, actions) — behaves like multi-device, no desync or leak.

### Bugs (confirmed)
- **B2 — RESOLVED & validated live (approved). Turn timer killed by a rejected
  (stale/duplicate) action.** A double-clicked "Call" that closed a street and put
  the same player first on the next street sent a 2nd "call" that passed the toAct
  check but threw inside `applyAction` ("nothing to call") — and `Table.act` had
  already run `disarm()` before `applyAction`, so the timer was left dead and never
  re-armed. The turn then had no clock; if that player disconnected, the hand hung
  forever. Fix: `Table.act` now runs `applyAction` FIRST (an illegal action throws
  before touching the timer/state, leaving the current turn's clock untouched);
  only on success does it advance state + `arm()`. Removed the redundant early
  `disarm()` (arm() disarms internally). +1 deterministic regression in
  `timer.test.ts` (rejected action → timer still fires → auto-check → hand
  progresses). Server tests 37 pass + 1 skipped. **Live repro after fix:** heads-up,
  Alice raised, Carol double-clicked "Call" → one call registered + flop dealt, and
  Carol's flop clock **fired ~90s later, auto-checking her and passing the turn to
  Alice** (before the fix it would stick at 0 forever). Deployed server-only + restart.

- **B1 — RESOLVED & validated live (approved).** Added a ~300ms arm-delay to the
  RaisePanel confirm: `PrimaryBtn` gained a `disabled` prop (dims + blocks click), and
  RaisePanel sets `armed=false` on mount → `true` after 300ms, disabling the confirm
  until then. Live repro after fix: double-click "Raise" now **only opens the panel**
  (pot/stack unchanged), and a deliberate click after the window still raises normally.
  Client-only; web typechecks; deployed with restart. (No unit test — the web package
  has no test harness; the live double-click repro is the verification.)

- **B1 (original) — double-clicking "Raise" commits an unintended min-raise.** Reproduced live: Alice on the clock, I double-clicked the
  "Raise" button → she instantly raised to 4 (min) with no chance to pick a size.
  Stack 233→230, bet→4, pot 3→6, opponent now faces the raise.
  - Repro: on your turn, double-click (or double-tap) the "Raise"/"Bet" button.
  - Root cause: the UI is non-optimistic and the two bottom primary buttons occupy
    the SAME screen position. 1st click sets `raising=true` → renders `<RaisePanel>`;
    its confirm `PrimaryBtn` ("Raise to X", default = minRaiseTo) renders full-width
    at the same y (~bottom) where "Raise" was. The 2nd click of the double-click
    lands on that confirm button → `act({kind:'raise', to: minRaiseTo}); onClose()`.
    Classic "destructive button swaps in under the cursor."
  - Severity: MED–HIGH. Real gameplay impact (chips committed at a size the player
    didn't choose), trivially triggered by a double-tap — especially likely on
    mobile or a laggy connection where users tap twice. Chips stay conserved and
    it's a legal raise, so no crash/desync, but the player loses control of their
    bet. Exactly the messy-real-world class.
  - Smallest fix: guard the RaisePanel confirm against firing right after it mounts —
    e.g. record mount time and ignore the confirm `onClick` for ~300 ms (or disable
    the confirm button for ~300 ms after open). ~3 lines in `RaisePanel`, client-only.
    (A general `act()` debounce would NOT fix this — the two clicks are different
    actions: open-panel then confirm.)

- **U2 (LOW–MED) — raise panel re-opens pre-expanded on a later turn after a timeout.**
  - Root cause: `Dock` holds `const [raising] = useState(false)` and only resets it in
    the player's own actions — the confirm button (`act(); onClose()`) and "← back"
    (`onClose()`). It is **never reset when the turn is taken away by a server-side
    timeout auto-action.** So if a player opens the raise panel and then times out
    (auto-check/fold), `raising` stays `true`; the Dock hides the panel while it's not
    their turn (the `!legal` branch precedes the `raising` branch), but on their **next**
    turn/hand the panel renders pre-expanded instead of the Fold/Call/Raise row.
  - Severity: LOW–MED. Not a money bug, but a mis-click risk (panel where the action
    row is expected) and looks unpolished. More likely at short clocks; the 60s bump
    reduces frequency but doesn't fix it.
  - Repro: open your raise panel on your turn, do NOT confirm/back, let the action
    timer expire (auto-fold/check), then get dealt in again → panel is pre-open.
  - Smallest fix: in `Dock`, reset when it's no longer your turn —
    `useEffect(() => { if (!view.legal) setRaising(false); }, [view.legal]);`
    (or key on `view.toActSeat`/`handNo`). Client-only, ~2 lines.

### Verified correct (session 2 — multiway + side pots, priorities 2 & 3)
- 3-handed structure correct: button→Carol(3), SB→Alice(1), BB→Bob(2); button acts
  first preflop. Blinds/pot/action order all correct 3-way.
- **Side pot built + awarded correctly.** Carol all-in 40, Alice all-in 97, Bob calls 97
  (6 behind). Main 120 (all three eligible) + side 114 (Alice/Bob only). Alice made
  two pair (7s & 2s) → eligible for both → won **234** = 120+114. Chip conservation
  exact (240 before and after). All three hands revealed at the all-in showdown. ✓

### Bugs (confirmed — from code, pending live multi-winner repro for U5)
- **U5 (MED) — hand-complete banner shows only ONE winner.** `Dock` complete branch
  renders `` `Seat ${winners[0][0]+1} wins ${winners[0][1]}` `` — only `winners[0]`.
  A split pot, or a main pot to the short all-in + side pot to someone else, produces
  multiple `payouts` entries but only the first is shown; the other winner(s) are
  invisible (their stack still updates, so it's a display bug, not a money bug).
  - Smallest fix: map over all `winners` and render each (e.g. "Seat 3 wins 120 ·
    Seat 1 wins 114"), or a per-pot breakdown. Client-only.
- **U6 — RESOLVED & validated live (approved).** Added a `topUp` protocol message
  (`packages/protocol`), wired it in `ws/connection.ts` (calls the existing
  `Table.topUp`), exposed `topUp`/`leave` in `socket.ts`, and added a `SeatControls`
  row in the Dock (amount input + "Rebuy/Add" + "Leave") shown to seated players
  ONLY between hands (server rejects both mid-hand). Validated live: busted Carol
  0 → Rebuy 100 → dealt into the next hand; Bob → Leave → back to seat picker (seat
  freed). Button label adapts ("Rebuy" accent when busted, "Add" otherwise). Server
  tests 36 pass + 1 skipped; all packages typecheck. Deployed with restart.

- **U6 (original finding) — no rebuy / top-up / leave UI; a busted player is stuck.** After
  busting (stack 0), the seated player has no control to add chips or leave — the
  dock shows only the completed hand, and the next deal simply excludes them
  (`eligible()` needs stack > 0). The server supports `topUp` (added earlier) and
  `leave`, but neither is wired to the client (`socket.ts` exposes only
  sit/leave/startHand/act; there is no top-up message and no in-table leave/rebuy
  button). For a cash game, rebuy is core.
  - Smallest fix: add a "Rebuy / Add chips" control for a seated player between hands
    (wire a `topUp` protocol message + button), and/or a "Leave table" button that
    returns to the seat picker. Server-side `topUp` already exists.

### Minor UI
- **U4 (low) — bet chips + pot linger after a hand completes.** On the complete screen
  the last street's committed chips (e.g. Bob 5 / Alice 2) and the pot total stay
  displayed until the next deal, even though the pot has been awarded. A fresh joiner
  sees stale bet chips. Cosmetic; clear committed chips on hand completion.

### UX observations
- Seat picker (Luxe Felt theme): full-screen green oval, 9 seats around the rail,
  "Buy-in 100" field, "Tap an open seat to join" hint, "online" status dot. Clean.
- **U1 (CONFIRMED BUG, high UX severity) — no visible action clock; players are
  silently auto-checked/folded.** The server sets a per-turn deadline
  (`actionMs` 20s + depletable `timeBankMs` 30s) and auto-checks-if-free-else-folds
  on expiry (`table.ts` `onTimeout`), sending `deadlineTs` + `serverNow` in every
  `TableView`. **But the web client never reads them** — `grep` of `apps/web/src`
  for `deadline|serverNow|timer|countdown` returns nothing. So the acting player
  gets no countdown, no warning, and is auto-actioned mid-thought.
  - Evidence: across 2 hands, streets auto-advanced and Bob was auto-folded as
    SB while I deliberated between actions; no timer ever appeared.
  - Root cause: client-only rendering gap (data is already on the wire).
  - Smallest fix: render a countdown (ring or seconds) from `deadlineTs - serverNow`
    on the acting seat in `components.tsx`. No server change needed. Optional
    secondary: raise the default `actionMs` (20s is aggressive for a home game).
  - Severity: HIGH for "polished commercial" feel; not a correctness bug.

- **U2 (candidate, low) — raise/bet panel appears open by default on a new turn.**
  Hand #2 opened with Bob's raise panel already showing (carried over from hand
  #1's flop). Looks like the `RaisePanel` open-state isn't reset between
  turns/hands. Needs a clean repro (the auto-timer muddied it).

### Verified correct (hand #2, button rotated to Bob)
- Button + blinds rotated correctly: Bob now button/SB (posts 1), Alice BB (posts 2).
- Uncontested win: Bob (SB) auto-folded → "Seat 1 wins 3", Alice 100→103, Bob 98→97;
  folder's cards NOT revealed. Pot + payout math exact. ✓

### Fixes applied
- **U1 — RESOLVED & validated live (approved by Chris).** Added `TurnTimer`
  (countdown ring + seconds) in `components.tsx`, driven by `deadlineTs`/`serverNow`,
  anchored to the local clock so it's smooth and skew-proof; rendered on the acting
  hero pill and the acting opponent's seat pod (only when `isToAct`). Bumped the
  server default `actionMs` 20s→60s (`table.ts`). Validated: ring shows the number
  centered, counts down (observed 69→39 of a ~90s window = 60s + 30s bank), appears
  only on the player on the clock, and is visible to opponents too. Server tests
  still 34 pass + 1 skipped. Fixed a self-introduced z-index bug (seconds hidden
  behind the SVG) in the same pass.

### Reliability / deploy findings (IMPORTANT — operational)
- **D1 — RESOLVED & validated live (approved).** Added `apps/server/src/static-fallback.ts`
  (`isAssetPath`) + wired into `server.ts`'s notFoundHandler: a missing `/assets/*`
  (or any extensioned path) now returns a real **404 JSON** instead of `index.html`.
  Verified live: `/assets/fake.js` → `404 {"error":"not found","path":"/assets/fake.js"}`
  (application/json); real bundle → `200 application/javascript`; `/` and `/table`
  → `200 text/html` (SPA fallback intact). +2 unit tests (server now 36 pass + 1 skip).
  Bad deploys now fail loudly instead of poisoning caches. **Deploy note stands:**
  web asset changes still require a restart (`wildcard: false`) — fold `kickstart`
  into the deploy step.
- **Bonus validation (durability B + reconnect, live via browser):** restarting the
  service mid-hand (Alice's turn, timer at 39s) → both tabs auto-reconnected and the
  **unfinished hand was voided, stacks restored to the last completed checkpoint**
  (Alice 99 / Bob 101, total 200 — no chips created/lost), table back to "Waiting to
  start…". Reconnect-after-restart is seamless.

- **D1 (original finding) — web deploys REQUIRE a server restart, and a
  sync-without-restart bricks the app with a cached blank screen.** The server
  registers `@fastify/static` with `wildcard: false`, which enumerates one route
  per asset file **at boot**. Assets synced after boot have no route → the SPA
  notFoundHandler returns `index.html` for them → the browser executes HTML as JS →
  **blank screen**, and that 640-byte HTML response gets cached under the hashed
  asset URL (poisoned cache), so even reloads stay broken until the hash changes.
  - Root cause: `wildcard: false` + deploy step that rsyncs web without a restart.
  - Fix options (smallest first): (a) **process fix** — always `launchctl kickstart`
    after syncing web assets (make it part of the deploy script); (b) **robustness**
    — in `server.ts`, make the notFoundHandler return a real 404 (not index.html)
    for `/assets/*` so a missing bundle fails loudly instead of poisoning caches;
    (c) consider `wildcard: true` so new files serve without a restart.
  - Recovery when it happens: bump the asset hash (rebuild) + deploy **with restart**.
- **D2 (MEDIUM) — PWA service worker serves the old bundle after a deploy.** The
  workbox precache keeps serving the previous `index-*.js` until the SW updates, so
  two players can run different versions post-deploy. `vite-plugin-pwa` autoUpdate
  should reconcile on next load, but the window causes version skew. Worth a visible
  "new version — refresh" prompt, or `skipWaiting`/`clientsClaim`.

### Minor UI
- **U3 (low) — "Deal" button width inconsistent:** the first "Deal" is full-width;
  "Deal next hand" renders left-aligned/half-width. Cosmetic.

### Remaining / open
- Set up 2 independent players and play full hands.
- Test: betting, pot, payouts, button/blind rotation, side pots, split pots,
  rebuys, seat changes, reconnect, refresh, multi-tab, durability A & B.
