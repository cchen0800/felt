# Felt — Casino-Grade Private No-Limit Hold'em (Build Blueprint / PRD)

*A private, MGM-quality NLH cash-game web app for a home game. Money is tracked, never moved — a settle-up ledger produces an end-of-session "who owes whom." Self-hosted on one Mac Mini.*

**Status:** Design/PRD stage — not yet built. This document is the single authoritative build blueprint, reconciling all subsystem designs against two adversarial audits (poker-correctness and security/real-time). Where sources conflicted, the resolution is called out inline and consolidated in **§11**.

---

## 1. Executive Summary

Felt is an installable PWA + responsive web app (one codebase) for a private No-Limit Hold'em cash game among a handful of invited friends. It feels casino-grade — chip/card animations, sounds, a felt table that works one-thumb on a phone and cinematically on a laptop — but it deliberately **moves no money**. Chips map to real dollars; the app only tracks who is up or down and, at session end, computes a minimized "who owes whom" settlement that players pay off-app via Venmo/cash. This "settle-up ledger" model is the core legal-safety decision: no deposits, no withdrawals, no payment processor, no gambling-license exposure.

The system is a **single authoritative Node/TypeScript server** on one Mac Mini. Clients are dumb renderers that submit *intents* ("raise to 40"); the server owns all game state, the deck, the clock, and the money. The heart is a **pure, deterministic, event-sourced poker engine** (`@poker/engine`): a reducer `reduce(state, event) -> {state, effects}` with zero I/O, exhaustively unit-testable, that makes hand history, replay, and crash recovery fall out for free. Around it sits an impure orchestrator owning sockets, timers, RNG, and persistence.

Three invariants define correctness and are enforced at runtime: (1) **chips are integers, never floats**; (2) **every hand nets to zero** (`Σ stack deltas + rake(0) == 0`); (3) **hole cards leave the server only to their owner**, through exactly one recipient-aware redaction gate on the broadcast primitive. The ledger is append-only and immutable; a background watchdog asserts two money invariants after every hand and every ledger event and **halts the table** on any violation.

Both audits surfaced real, ship-blocking issues — short-all-in re-open arithmetic, button-relative odd-chip distribution, uncalled-bet-return ordering, the insurance-vs-zero-sum conflict, the double-submit/timeout race, and card leakage through delta/muck events. Every one is resolved and mapped to a mitigation in **§11**, and each becomes a named test. Two cross-cutting mechanisms make the races tractable: a **single serialized command queue per table** and a **per-turn optimistic-concurrency action token**.

Delivery is phased so **correctness lands before flash**: pipes + auth + deploy (Phase 0), one provably-correct playable table with ledger (Phase 1), pro features (Phase 2), history/social/polish (Phase 3), hardening (Phase 4). Core build ≈ **48–64 solo dev-days**.

---

## 2. Product Scope & Feature List (v1)

### In scope (v1)

**Format & money**
- NLH **cash games only** (no tournaments).
- **Settle-up ledger** money model: chips ↔ dollars mapping, no money moves through the app, end-of-session minimized settlement, pay off-app (Venmo deep-link / cash "mark paid").
- **Host-approved** buy-ins, top-ups, and cash-outs with a running per-player balance and an immutable audit trail.

**Table configuration (pre-game screen, host)**
- Stakes: small/big blind, optional ante, optional straddle (UTG straddle only in v1).
- Buy-in: min/max, rebuy/top-up allowed + max top-up.
- Seats: 2–9. Chip↔dollar mapping (`cents_per_chip`).
- Timers: per-action seconds + time-bank size; auto-fold/auto-check on timeout.
- Feature toggles: run-it-twice, all-in insurance (off by default, experimental), straddles, antes, chat/emotes/reactions, provable-fairness shuffle.

**Gameplay**
- Full NLH engine: blinds/antes/straddles, betting rounds, min-raise/all-in, correct **side pots**, showdown, odd-chip distribution.
- **Run-it-twice** (2 runs in v1; architecture allows N).
- **All-in insurance** (experimental, off by default; ledger-only, never touches pot).
- Per-action **countdown timer + time bank** with auto-fold/auto-check.
- **Sit-out / reconnect** handling; disconnect protection.

**Realtime & UX**
- Installable **PWA** + fully responsive web (phone 9-max → laptop).
- Fast mobile betting: bet slider + quick-bet buttons (min · ½-pot · pot · all-in) + tap-to-confirm; pre-actions.
- Chip/card animations, sound effects, haptics (where supported).
- **Hand history + replay** (reconstructed from the event log).
- **Table chat + emotes/reactions** (per-table, rate-limited).

**Identity & trust**
- Per-user accounts, **invite-only** (closed registration), **email magic-link** auth + optional passkey.
- Roles: app admin / table host / player.
- Optional **provable-fairness** shuffle (commit–reveal), host-enableable.
- Advisory collusion flags (same-IP/device, win/loss pairing) as post-session reports.

### Out of scope (v1, explicit)

- Tournaments/SNGs; any real money movement or payment processor.
- Native iOS/Android apps.
- Mississippi/button straddles; multiway all-in insurance; RIT + insurance combined (disabled).
- Horizontal scale / multi-process (single authoritative process is the target).
- Rake (assumed **zero**; modeled in schema but asserted `=== 0` at the engine boundary).
- Dead-button casino nuance beyond the pinned home-game blind rule (**§6.4**).

---

## 3. High-Level Architecture

The server is the single source of truth. Clients render redacted state and submit intents. The engine is pure; everything impure (sockets, clock, RNG, DB) lives outside it, and the dependency arrows point **inward** toward the engine.

```
                         ┌──────────────────────── Mac Mini (Docker) ────────────────────────┐
                         │                                                                    │
  Phone / Laptop         │   Caddy :18080 ──► app :127.0.0.1:18091 (Node 22 / TS, one proc)   │
  ┌───────────┐  wss://  │   (shared proxy)        │                                          │
  │  PWA (Vite│◄────────►│                          ▼                                         │
  │ React 19) │   Cloud- │            ┌───────────────────────────────┐                       │
  └───────────┘   flare  │            │        net/  (I/O edge)        │                       │
        ▲        Tunnel   │           │  wsServer · protocol(Zod) ·    │                       │
        │                │            │  connection(auth) · BROADCAST  │  ◄── the ONE redact   │
        │   intents      │            │  (redactFor(seat, frame))      │      gate (per seat)  │
        │   (JSON)       │            └───────────────┬───────────────┘                        │
        │                │                            │ enqueue                                │
        │  redacted      │            ┌───────────────▼───────────────┐                        │
        │  frames        │            │   table/  (authoritative)      │                        │
        └────────────────┼───────────│  TableRegistry · Table ·       │                        │
                         │            │  SERIALIZED COMMAND QUEUE ·    │                        │
                         │            │  timers(clock+time-bank) ·     │                        │
                         │            │  ledger(approvals, settle-up)  │                        │
                         │            └───────┬───────────────┬────────┘                        │
                         │                    │ reduce()      │ persist                         │
                         │        ┌───────────▼──────┐   ┌────▼─────────────────┐               │
                         │        │  engine/ (PURE)  │   │  persistence/        │               │
                         │        │  handEngine ·    │   │  db(Postgres pool) · │               │
                         │        │  betting · deck ·│   │  repositories ·      │               │
                         │        │  showdown ·      │   │  rehydrate-on-boot   │               │
                         │        │  redact          │   └────┬─────────────────┘               │
                         │        └──────────────────┘        │                                 │
                         │                                ┌────▼─────┐   ┌─────────┐             │
                         │                                │ Postgres │   │  Redis  │ (optional,  │
                         │                                │ 16 (SoT) │   │  v1: no)│  designed-  │
                         │                                └──────────┘   └─────────┘  for only)  │
                         └────────────────────────────────────────────────────────────────────┘
```

**Key structural rules (audit-driven):**
- **One serialized command queue per table.** All mutations (inbound actions, timeout firings, host approvals) are FIFO-applied one at a time; no interleaved `await` mid-reduce. This is the backbone that makes every race deterministic (§7, §11).
- **One redaction gate on the broadcast primitive** — not on the state projection. *Every* outbound frame (state, delta, handResult, hand-anchored chat) passes through `redactFor(recipientSeat, frame)`. No `ws.send` bypasses it (CI-enforced grep).
- **Engine imports nothing from `net/` or `persistence/`.** Timers, RNG, and clock are injected as data, so the engine is deterministic and replayable.

**In-memory (hot):** live hand state, deck, timers, per-seat sockets. **Durable (Postgres):** users, table config, completed hands (event log + result), all ledger transactions, chat. Persist at **hand boundaries and every ledger/host action** — never mid-street secret state.

---

## 4. Tech Stack (final picks + rationale)

| Layer | Pick | Why (1 line) |
|---|---|---|
| Runtime | **Node 22 LTS** + **TypeScript 5.6** (strict) | Long support; strict TS catches protocol/shape bugs before runtime. |
| HTTP server | **Fastify 4** | Fast, first-class TS, clean plugin model for auth + the WS upgrade on one port. |
| WebSocket | **native `ws` 8** via **`@fastify/websocket`** | Full byte-level control for per-seat redaction; trivially proxied; reconnect/rooms are ours to own. |
| Wire validation | **Zod** (`.strict()`) | Every inbound frame parsed at the edge; untrusted input never reaches the engine untyped. |
| Poker engine | **`@poker/engine`** (own package, pure reducer) | Zero I/O, deterministic, exhaustively unit/property testable; replay + recovery for free. |
| Hand evaluation | **`pokersolver` 2.x** behind `evaluate7(cards)` | Battle-tested 5–7 card evaluator; wrapped so a 2+2 lookup can swap in later with no engine change. |
| DB | **Postgres 16** | Durable source of truth for money + hands; partial unique indexes push races into DB constraints. |
| DB access | **Drizzle ORM** (0.3x) + **drizzle-kit** migrations; raw `pg` for money txns | SQL-first, auditable, no engine binary; drop to raw `BEGIN…COMMIT` + `SELECT…FOR UPDATE` for the ledger. |
| IDs | **`uuid` v7** (time-sortable) | Sortable ids for event log + hand-history ordering. |
| Money type | JS **`bigint`** end-to-end (branded `Chips`) | Eliminates float and 2^53 rounding risk in the ledger. |
| Frontend | **Vite 6 + React 19 + TS** (SPA, TanStack Router v1) | One WS-driven stateful screen behind auth — SSR/SEO/RSC are dead weight here. |
| Client game state | **Zustand** (+ `immer`, `subscribeWithSelector`) | Selector subscriptions stop a 9-seat table re-rendering wholesale on every chip tick. |
| Client server-data | **TanStack Query v5** | Lobby/history/profile over normal HTTP, cached — keeps REST out of the WS store. |
| Animation / gesture | **Framer Motion 11** + **`@use-gesture/react`** | GPU-friendly shared-element chip travel; one-thumb bet slider physics. |
| Sound | **Howler.js** | Preloaded sprite, per-category volume, unlocked on first gesture (mobile autoplay). |
| Styling / tokens | **Tailwind CSS v4** (`@theme`) + CSS custom props | Tokens are the single source of truth; retheme (felt color) = token swap. |
| PWA | **`vite-plugin-pwa`** (Workbox) | Precache app-shell/assets; **never cache live game state**. |
| Auth | **email magic-link** (custom ~150-line session layer) + optional **passkey** (`@simplewebauthn/server` v10+) | Possession-of-invited-email is the home-game trust model; no password liabilities. **Lucia is deprecated — not used.** |
| Sessions | **Opaque server-side tokens in Postgres** (SHA-256 at rest) | Instant revocation (kick a cheater) — JWTs can't be revoked; a Postgres lookup is free at this scale. |
| Logging | **`pino`** → stdout (Docker json-file, rotated) | Structured logs, no ELK for a home game. |
| Deploy | **Docker Compose** on Mac Mini → shared **Caddy :18080** → **Cloudflare Tunnel** → `poker.leveragedxlabs.com` | Matches the existing self-host stack; WS works end-to-end; git push-to-deploy. |
| Redis | **Not in v1** (designed-for only) | Single authoritative process owns all tables in memory; add only if a 2nd process is ever needed. |

> **Reconciled conflict — transport & deploy:** the real-time and engine sections specify **native `ws`** (fine-grained per-seat redaction, custom reducer/replay); the infra draft mentioned Socket.IO. **Final decision: native `ws`.** The Caddy/Cloudflare guidance is retained but the Socket.IO-specific heartbeat numbers are replaced by our own app-level `ping/pong` (see §7, §10).

---

## 5. Data Model & Ledger

### 5.1 Design principles

1. **Chips are integers** in the smallest chip unit (`BIGINT`, carried as JS `bigint`). Dollar mapping (`cents_per_chip`) is applied only at settle-up display time.
2. **The ledger is the source of truth for money; the engine is the source of truth for chips-in-play.** They meet at exactly two points — buy-in (ledger→stack) and cash-out (stack→ledger). Between them, hands conserve chips (zero-sum), so engine drift can never silently corrupt the ledger.
3. **Balances are never stored as a source-of-truth column** — they are the sum of immutable events.

### 5.2 Core DDL (sketch)

`gen_random_uuid()` (pgcrypto) PKs; `timestamptz`; chip columns `BIGINT NOT NULL`.

```sql
-- ============ IDENTITY ============
CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email CITEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  avatar_url TEXT,
  venmo_handle TEXT,                              -- shown on settle-up
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Server-side opaque sessions (NOT JWT) + magic-link/invite tokens (hashed).
CREATE TABLE sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash BYTEA NOT NULL,                       -- sha256(256-bit random)
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE auth_tokens (                         -- magic_link | invite
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  email CITEXT,                                    -- for invite-before-user
  token_hash BYTEA NOT NULL,
  purpose TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============ TABLE / CONFIG ============
CREATE TABLE tables (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  host_user_id UUID NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'lobby',            -- lobby|running|paused|closed
  small_blind BIGINT NOT NULL,
  big_blind BIGINT NOT NULL,
  ante BIGINT NOT NULL DEFAULT 0,
  straddle_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  min_buyin BIGINT NOT NULL,
  max_buyin BIGINT NOT NULL,
  max_seats SMALLINT NOT NULL CHECK (max_seats BETWEEN 2 AND 9),
  cents_per_chip INTEGER NOT NULL DEFAULT 100,     -- 100 => 1 chip = $1
  config JSONB NOT NULL DEFAULT '{}',              -- {actionSeconds,timeBankSeconds,runItTwice,insurance,rebuysAllowed,provableFair,...}
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at TIMESTAMPTZ,
  CHECK (max_buyin >= min_buyin AND big_blind >= small_blind)
);

-- A session = one continuous run of a table (open -> settle-up). Ledgers scope here.
CREATE TABLE table_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  table_id UUID NOT NULL REFERENCES tables(id),
  status TEXT NOT NULL DEFAULT 'open',             -- open|settling|settled
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX one_live_session_per_table
  ON table_sessions (table_id) WHERE status IN ('open','settling');

CREATE TABLE seats (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES table_sessions(id),
  user_id UUID NOT NULL REFERENCES users(id),
  seat_no SMALLINT NOT NULL,                        -- 0..max_seats-1
  stack BIGINT NOT NULL DEFAULT 0 CHECK (stack >= 0),
  state TEXT NOT NULL DEFAULT 'active',             -- active|sitting_out|left
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  left_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX one_occupant_per_seat
  ON seats (session_id, seat_no) WHERE state <> 'left';
```

The two **partial unique indexes** push "one live session per table" and "one active occupant per seat" into Postgres constraints instead of app logic — a whole class of race (double-seating, two open sessions) becomes a DB error.

### 5.3 Hand & event tables (append-only — the replay/audit spine)

```sql
CREATE TABLE hands (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES table_sessions(id),
  hand_no INTEGER NOT NULL,
  button_seat SMALLINT NOT NULL,
  board TEXT,                                       -- 'Ah Kd 7c 2s Ts'
  rng_commit BYTEA NOT NULL,                        -- SHA-256(serverSeed) commit
  rng_seed BYTEA,                                   -- revealed at HAND_ENDED
  status TEXT NOT NULL DEFAULT 'started',           -- started|ended|voided
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at TIMESTAMPTZ,
  UNIQUE (session_id, hand_no)
);

-- THE source of truth: full-info event log. hole cards stored here, redacted on broadcast.
CREATE TABLE hand_events (
  id BIGSERIAL PRIMARY KEY,
  hand_id UUID NOT NULL REFERENCES hands(id),
  seq INTEGER NOT NULL,
  ts TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_seat SMALLINT,
  type TEXT NOT NULL,                               -- HAND_STARTED, HOLE_DEALT, ACTION, STREET_DEALT, ...
  payload JSONB NOT NULL,                           -- engine-produced only, never client-supplied
  UNIQUE (hand_id, seq)
);

-- Net result per seat per hand — the reconciliation checkpoint.
CREATE TABLE hand_results (
  hand_id UUID NOT NULL REFERENCES hands(id),
  seat_no SMALLINT NOT NULL,
  contributed BIGINT NOT NULL,
  won BIGINT NOT NULL,
  rake BIGINT NOT NULL DEFAULT 0,                   -- asserted 0 at engine boundary in v1
  net BIGINT NOT NULL,                              -- won - contributed - rake
  PRIMARY KEY (hand_id, seat_no)
);
```

**Zero-sum invariant, enforced per hand:** for every `hand_id`, `SUM(net) + SUM(rake) = 0`, checked in the same transaction that closes the hand. A miscomputed side pot won't commit. This check is computed **on pot chips only** and **explicitly excludes insurance** (see §5.6 and §11-G2).

### 5.4 The ledger (immutable; balances are views)

```sql
CREATE TABLE ledger_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES table_sessions(id),
  user_id UUID NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,                               -- buyin|topup|cashout
  amount BIGINT NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL DEFAULT 'pending',           -- pending|approved|denied|cancelled
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  decided_by UUID REFERENCES users(id),
  note TEXT
);

CREATE TABLE ledger_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES table_sessions(id),
  user_id UUID NOT NULL REFERENCES users(id),
  request_id UUID REFERENCES ledger_requests(id),
  entry_type TEXT NOT NULL,                         -- buyin|topup|cashout|adjustment
  chips BIGINT NOT NULL,                            -- +add / -remove
  approved_by UUID NOT NULL REFERENCES users(id),
  note TEXT,                                        -- mandatory for 'adjustment'
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX one_entry_per_request
  ON ledger_entries (request_id) WHERE request_id IS NOT NULL;   -- blocks double-approve
CREATE INDEX ON ledger_entries (session_id, user_id);

-- Insurance is a SEPARATE stream (never in the pot zero-sum). Nets to zero session-level.
CREATE TABLE insurance_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES table_sessions(id),
  hand_id UUID NOT NULL REFERENCES hands(id),
  user_id UUID NOT NULL REFERENCES users(id),       -- insured player or the 'bank'
  chips BIGINT NOT NULL,                            -- +payout / -premium
  role TEXT NOT NULL,                               -- insured | bank
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```

```sql
CREATE VIEW player_position AS
SELECT le.session_id, le.user_id,
  SUM(CASE WHEN le.entry_type IN ('buyin','topup') THEN le.chips ELSE 0 END) AS bought_in,
  SUM(CASE WHEN le.entry_type = 'cashout' THEN -le.chips ELSE 0 END)        AS cashed_out
FROM ledger_entries le GROUP BY le.session_id, le.user_id;
```

Net P&L = `cashed_out + current_stack_if_seated − bought_in`. At settle-up everyone is cashed out, so it collapses to `cashed_out − bought_in`.

### 5.5 Buy-in / cash-out consistency (the critical seam)

Both are a **single `SERIALIZABLE` Postgres transaction with `SELECT … FOR UPDATE` on the seat row**, so ledger + stack can't half-apply and can't interleave with a hand close:

- **Approve buy-in/top-up:** flip request `pending→approved` (`WHERE status='pending'` compare-and-set); insert `ledger_entries(+chips)`; `UPDATE seats SET stack = stack + chips`. Roll back on any failure.
- **Approve cash-out:** legal **only between hands** (DB guard: session has no `hands.status='started'`). Insert `ledger_entries(-chips)`; `UPDATE seats SET stack = stack - chips` (CHECK ≥ 0); mark approved. Cashing out the whole stack sets seat `state='left'`.

**Global identity (always holds):** `Σ(seats.stack in play) = Σ(buyin+topup chips) − Σ(cashout chips)`. A **watchdog** asserts this after every hand and every ledger event and **halts the table** on mismatch (mathematically impossible ⇒ a mismatch is a bug you want to know about instantly).

### 5.6 Chat, settlement tables

```sql
CREATE TABLE chat_messages (
  id BIGSERIAL PRIMARY KEY,
  session_id UUID NOT NULL REFERENCES table_sessions(id),
  user_id UUID REFERENCES users(id),               -- NULL => system
  kind TEXT NOT NULL DEFAULT 'chat',               -- chat|emote|reaction|system
  body TEXT,                                        -- rendered as TEXT, never innerHTML
  hand_id UUID REFERENCES hands(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ON chat_messages (session_id, created_at);

CREATE TABLE settlements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL UNIQUE REFERENCES table_sessions(id),
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  total_pot BIGINT NOT NULL,
  is_balanced BOOLEAN NOT NULL
);
CREATE TABLE settlement_transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  settlement_id UUID NOT NULL REFERENCES settlements(id) ON DELETE CASCADE,
  from_user_id UUID NOT NULL REFERENCES users(id),
  to_user_id UUID NOT NULL REFERENCES users(id),
  cents BIGINT NOT NULL CHECK (cents > 0),
  paid_at TIMESTAMPTZ,                              -- only mutable fields
  paid_marked_by UUID REFERENCES users(id)
);
```

### 5.7 Settle-up algorithm (minimized "who owes whom")

At session end, everyone is force-cashed-out, collapsing each player to a signed `net_i = cashed_out_i − bought_in_i` (chips → × `cents_per_chip` for dollars).

1. **Prove zero.** By the global identity, `Σ net_i = 0` by construction. If not *exactly* zero, **do not** produce a settlement — halt and show the host the reconciliation diff. (Never silently round.)
2. **Split** into creditors (`net>0`) and debtors (`net<0`); sums are equal by step 1.
3. **Greedy min-cash-flow:** repeatedly match the largest debtor against the largest creditor, settle `min(|d|,c)`, push residuals back onto the heap.

```ts
// cents; net[userId] (creditors +, debtors −), zero-sum
function settleUp(net: Record<string, number>): Transfer[] {
  const creditors = maxHeap();          // [id, amt>0]
  const debtors   = maxHeap();          // [id, |amt|], amt<0
  for (const [id, v] of Object.entries(net)) {
    if (v > 0) creditors.push([id, v]);
    else if (v < 0) debtors.push([id, -v]);
  }
  const transfers: Transfer[] = [];
  while (creditors.size && debtors.size) {
    const [cid, c] = creditors.pop();
    const [did, d] = debtors.pop();
    const x = Math.min(c, d);
    transfers.push({ from: did, to: cid, cents: x });
    if (c - x > 0) creditors.push([cid, c - x]);
    if (d - x > 0) debtors.push([did, d - x]);
  }
  return transfers;                     // ≤ n−1 transfers
}
```

Produces **≤ n−1 transfers** — the practical minimum people care about (nobody wants six Venmos). True minimum-cardinality is NP-hard/subset-sum; greedy is the industry standard and optimal-or-near for ≤9 players. Persisted immutably; players tap "mark paid" (Venmo deep-link) as they settle off-app.

### 5.8 Integrity / audit / dispute trail

- **Append-only money history.** `ledger_entries`, `hand_events`, `settlement_transfers` are never `UPDATE`d/`DELETE`d; corrections are new `entry_type='adjustment'` rows (host-attributed, mandatory `note`, counted in the watchdog). **Revoke `UPDATE`/`DELETE` at the DB-role level** for the app user — immutability is structural, not conventional.
- **Every host decision attributed** (`decided_by`, `approved_by`, `paid_marked_by`) — the dispute trail.
- **Two invariants, checked after every hand/ledger event, halt the table on violation:** per-hand `SUM(net)+SUM(rake)=0` (pot only, insurance excluded); session-global stack identity.
- **Provable shuffle** commit stored in `hands.rng_commit`; seed revealed in `rng_seed` at hand end.
- **Full replay** from `hands` + ordered `hand_events`.

---

## 6. Poker Engine Design

### 6.1 Two-part split

- **`HandEngine` (pure)** — `reduce(state, event) -> {state, effects}`. No sockets, DB, clock, or RNG inside; the shuffled deck and any randomness are passed **in as data**. Exhaustively unit/property testable; replays any historical hand deterministically. Zero runtime deps except the evaluator wrapper.
- **`TableOrchestrator` (impure)** — owns the socket room, the wall clock (timers/time-bank), the RNG/shuffle, the event-log persistence, and the ledger hooks. Validates that an inbound intent is legal *for the current actor*, hands it to the reducer, persists emitted events, broadcasts redacted state — all through the **serialized command queue** (§7).

State is a discriminated union on `phase`; illegal transitions throw. Zod validates all inbound intents at the boundary.

### 6.2 Hand lifecycle state machine

```
IDLE ─(enoughPlayers)→ SETUP → POST_BLINDS → DEAL_HOLE → PREFLOP
PREFLOP → (betting) → FLOP  (burn+3) → (betting) → TURN (burn+1)
     → (betting) → RIVER (burn+1) → (betting) → SHOWDOWN → PAYOUT → CLEANUP → IDLE
short-circuits:
  all-but-one folded            → AWARD_UNCONTESTED (no showdown, cards never revealed)
  all remaining all-in          → RUNOUT (deal remaining streets, no betting) → SHOWDOWN
```

**Betting round ends** when either (a) all non-folded, non-all-in players have matched `currentBet` *and* action has returned to the aggressor (or the BB/last-straddler option), or (b) ≤1 player can voluntarily act. When further betting is impossible but ≥2 are live → jump to `RUNOUT`; **never emit a `yourTurn` when no voluntary action is possible** (audit I4).

`HandState` carries: `handId`, `buttonSeat`, `deck`, `board[]`, `pots[]`, per-seat `{holeCards, stack, committedThisRound, committedTotal, status∈live/folded/allin/sittingout}`, `toActSeat`, `currentBet`, `minRaiseSize` (size of last full raise), `lastAggressorSeat`, `lastFullRaiseSeat`, `actionReopenLevelBySeat` (per-seat, see 6.3), and `actionClosesAtSeat`.

### 6.3 Betting-round logic + the short-all-in re-open (audit-critical, §11-C)

Legal actions are computed **server-side per actor** and sent so the UI only offers valid buttons:
- **Check** iff `currentBet == committedThisRound`.
- **Call** = `min(currentBet − committedThisRound, stack)` (all-in if it empties the stack).
- **Bet/Raise:** min opening bet = one big blind; **min legal raise-to = `currentBet + minRaiseSize`**; max = stack.
- **Fold** always legal facing a bet.

**Min-raise + short-all-in (the single most common engine bug — pinned arithmetic):**
- `minRaiseSize` starts each street at the BB (or the largest blind/straddle in effect preflop). A full raise updates `minRaiseSize` to that raise's increment.
- A **short all-in** (more than a call, less than a full raise) **increases `currentBet`** but does **not** update `minRaiseSize` and does **not** reopen betting for players already acted. Those players may only call/fold.
- **Re-open tracking is PER-SEAT, not a global boolean.** A seat may act again iff the current bet exceeds what it last faced **and** the raise that created it was a *full* raise. Store `actionReopenLevelBySeat`.
- **Exact arithmetic (the test that must pass):** BB 20 → A raises to 60 (increment 40) → B shoves 85 (only +25, short). A may call 25 more or fold, **cannot re-raise**. A fresh player C making a full raise must go to **≥ 85 + 40 = 125** — min-raise-to is computed off `currentBet` (85), not off the last full level (60). If C full-raises, action **reopens for A** (A can now re-raise); B (all-in) cannot.

### 6.4 Blinds / button / heads-up (§11-D, §11-E)

- **Moving button, blinds always posted by the next live seats clockwise; the button advances one seat each hand.** **Pinned home-game rule for leave-mid-orbit:** to prevent double-charging or free-riding a blind, a seat that would owe a blind it *already paid last hand* has that blind moved past it (dead-button-style skip); the leave/join sequences in the checklist (§11-D4/D5) are named tests. New players **post to enter immediately by default** (host-toggleable to "wait for BB"): the posted amount equals the BB and is **live, treated exactly as the BB seat for that hand**, collected **before** hole cards are dealt. (We deliberately do **not** implement the casino dead-SB nuance.)
- **Heads-up (`seatsInHand===2`) — inverted, special-cased:** button posts **SB and acts first preflop**; the other posts **BB and acts first every postflop street**; BB option honored (action doesn't end on the SB's call). **Straddle is disabled heads-up** (no UTG). The **3-handed→heads-up transition hand** switches models on *that* hand, not the next — a named test.

### 6.5 Straddle / ante ordering (§11-D1/D2)

`POST_BLINDS` order: **antes (all live) → SB → BB → UTG straddle**. A UTG straddle sets `currentBet` **and** `minRaiseSize` to the straddle amount (so min re-raise = **2× straddle**), moves preflop first-to-act to left of the straddler, and gives the **last straddler the option** (like the BB). If the straddler folds preflop, the option is simply gone. Only UTG straddle in v1.

### 6.6 Side pots + uncalled-bet return (correct ordering — §11-A)

Pots are **recomputed from `committedTotal`** at each all-in and at street end, never mutated incrementally. **Ordering is mandatory:** (1) cap each contribution to the second-highest contribution; (2) **return the uncalled excess to the over-bettor** (never enters any pot); (3) **then** layer side pots.

Layering keys off **every distinct contribution level including folded partial contributions** (a folded player's chips are main-pot chips, never orphaned, but they're in no eligible set). Each layer records its **eligible set** (non-folded contributors at ≥ that level).

**Odd-chip rule (corrected):** leftover chips go to the **first eligible tied winner clockwise from the button** for **that pot layer**, walked button-relative (not lowest seat index), skipping non-winners — applied per layer independently, deterministically. On a 9-max with button on seat 6, "first left of button" is seat 7.

### 6.7 Showdown & evaluation

`evaluate7(cards) -> {rankValue, category, tiebreakers}` wraps **pokersolver** (swappable to a 2+2 lookup). Per pot layer: evaluate best 5-of-7 for each eligible player, take max `rankValue`, split exact ties, apply odd-chip rule. The engine compares tiebreaker vectors only — it never re-implements hand ranking. **"Playing the board" and one-card-plays** chop correctly (named tests). Reveal/muck is presentation; the engine computes winners and records who was *required* to show (last aggressor + anyone claiming a pot); everyone else's cards are stripped for all recipients (§11-P0-1). Fold-to-win runs no evaluation and reveals nothing.

### 6.8 Run-it-twice (§11-F)

Offered only when **all-in with action closed and ≥1 board card to come** and **every** contesting player opted in (host toggle + per-player). If any opts out **or is disconnected at offer time → single run** (never RIT on behalf of an absent player). Mechanics:
- Freeze pots. For `runs=2`: deal remaining streets twice from the **same remaining stub reset between runs** (documented casino rule — the same card can appear in different runs). Each run competes for `pot/N`; **non-divisible split → extra chip(s) to the earlier run**.
- **All side-pot layers share the same N boards**; each layer is adjudicated on each board. Within-run ties use the button odd-chip rule. Every run's cards logged as distinct `RUN_BOARD` events for replay.
- **Chip conservation is a hard property test:** sum of all runs × all layers + redistributed odd chips == frozen pot, exactly, including non-divisible pots with ≥3 layers.
- **Boundaries:** river all-in → RIT impossible (offer must not appear); turn all-in → river runs twice (1 card/run).

### 6.9 All-in insurance (experimental, off by default — §11-G)

Narrow, **isolated from pot math**, ledger-only:
- Compute the leader's equity by **exact enumeration** of remaining run-outs (trivial at these counts). Priced off **equity, not current hand rank** (a made hand can be the equity underdog vs. a big draw).
- **v1 scope guards:** offered only to the single current equity leader (**multiway insurance disabled**); **insurance + RIT disabled on the same all-in** (competing variance tools); premium is committed **before** the run-out and **non-refundable** even on a win.
- Settles as **`insurance_entries`** (insured ↔ bank), a **separate stream that nets to zero session-level** and is **explicitly excluded from the per-hand pot zero-sum check**. This resolves the documented conflict between the insurance design and the zero-sum watchdog (§11-G2).

### 6.10 RNG / shuffle integrity (§11-P1-4)

- **CSPRNG Fisher–Yates:** Node `crypto.randomInt` (rejection-sampled, unbiased) over the 52-card array. **Never** `Math.random`, never `sort(() => rand)`. Deck generated in the orchestrator, passed into the pure engine as data (tests inject fixed decks). Burns are real and logged.
- **Optional provable fairness (commit–reveal), off by default:** at `HAND_STARTED` generate `serverSeed`, publish `commit = SHA-256(serverSeed)` and log it **before any card is dealt**; shuffle via `HMAC-SHA256(serverSeed, handId‖clientSeeds)` as the PRNG stream. Client seeds collected before commit with a deadline (missing → default; HMAC means no single client controls output). Reveal `serverSeed` at `HAND_ENDED`; any client recomputes and verifies card-for-card.

### 6.11 Event model (append-only, source of truth)

`{handId, seq, ts, actorSeat?, type, payload}`, `(handId, seq)` unique, JSONB payload, engine-produced only. `HandState` is a fold over events; replay re-runs the reducer in `seq` order (exactly what the replayer UI consumes). Types include `HAND_STARTED` (button, stakes, seed commit), `ANTE_POSTED`, `BLIND_POSTED`, `STRADDLE_POSTED`, `HOLE_DEALT` (**redacted on broadcast**), `ACTION` (fold/check/call/bet/raise + amount + `auto:true` flag on timeout), `STREET_DEALT`, `ALLIN`, `RUNOUT_STARTED`, `RUN_BOARD`, `POTS_RECOMPUTED`, `SHOWDOWN_RESULT`, `INSURANCE_TAKEN`, `PAYOUT`, `SEED_REVEALED`, `HAND_ENDED`, `HAND_VOIDED`.

### 6.12 Engine correctness harness

`fast-check` property tests for the invariants that must hold every hand (chip conservation; pots+side-pots == total contributed; no negative stacks; exactly one legal action set per turn). Golden hand-evaluator vectors vs. a known-good 7-card evaluator. Fixture replays of notorious multi-way all-in / odd-chip / split scenarios. Event-sourced determinism (same log + seed ⇒ identical result). **Engine built and proven headless before any UI is wired.**

---

## 7. Real-time Protocol

### 7.1 Authoritative model + the serialized command queue

Clients send **intents**, never state. Each table is an in-memory state machine driven by the event log. **All mutations for a table — inbound actions, timeout firings, host approvals — are pushed onto one serialized FIFO command queue and applied one at a time.** Each command runs to completion (no interleaved `await` mid-reduce) before the next. This single serialization point is what makes the double-submit/timeout race deterministic (§11-P0-2).

### 7.2 Messages (tagged-union JSON, Zod `.strict()` validated)

**Client → Server (intents; always scoped to the socket's authenticated seat — payload identity is ignored):**
```jsonc
{ "t":"action","tableId":"...","handId":"...","actionToken":"h:seq:seat:nonce",
  "action":{ "kind":"raise","amount":40 } }        // fold|check|call|bet|raise|allin
{ "t":"sitDown","tableId":"...","seat":3,"buyIn":200 }   // host must approve
{ "t":"sitOut","tableId":"..." }
{ "t":"chat","tableId":"...","text":"nh" }               // ≤N chars, rate-limited
{ "t":"emote","tableId":"...","emote":"fist" }
{ "t":"hostAction","tableId":"...","op":"approveBuyIn","requestId":"...","amount":200 }
{ "t":"resume","tableId":"..." }                         // READ-ONLY resync, never replays intents
{ "t":"insurance","handId":"...","take":true }
```

**Server → Client (per-seat view — never global state):**
```jsonc
{ "t":"state","tableId":"...","view":{ /* redacted TableView for THIS seat */ } }
{ "t":"delta","tableId":"...","events":[ /* redacted animatable events */ ] }
{ "t":"yourTurn","handId":"...","actionToken":"...","legal":["fold","call","raise"],
  "callAmount":20,"minRaise":40,"maxRaise":200,"deadlineTs":1719800000000,"serverNow":... }
{ "t":"handResult","handId":"...","board":[...],"shownHands":{...},"payouts":{...} }
{ "t":"ledger","tableId":"...","balances":{...} }
{ "t":"error","code":"ILLEGAL_ACTION","msg":"..." }
```

### 7.3 Per-seat private state (the card-secrecy boundary — §11-P0-1)

Enforced structurally, not by discipline: there is **exactly one** engine→socket code path, and it **requires a recipient seat argument**. `redactFor(recipientSeat, frame)` wraps the **broadcast primitive** (not the state projection), is **type-aware**, and strips other seats' cards from **every** frame type — `state`, `delta` (incl. `HOLE_DEALT`, `RUN_BOARD`), `handResult`, hand-anchored chat. It keys off the recipient's **current relationship to the hand** (owner / folded / spectator / just-reconnected), recomputed at send time, never cached. Mucked/losing hands not *required* to show are stripped for everyone. Insurance/RIT prompts are sent with **identical envelope shape/timing** to all contesting seats so message presence can't encode hand strength. A CI test greps for any `ws.send` not routed through the redactor; a unit test deep-scans every event type for foreign card values.

### 7.4 Action timer & time bank (server-authoritative — §11-H)

The clock lives on the server; the client renders a countdown toward a server-provided `deadlineTs` (with `serverNow` for one-time offset correction — never trust local time). On action, `deadlineTs = now + actionSeconds*1000`, one `setTimeout`, broadcast to all. On expiry the server taps the player's **time bank**, decrementing by **time actually used**, not the whole grant; when exhausted it auto-resolves: **check if legal (`currentBet==committedThisRound`, including the BB-option case → auto-check, not fold), else fold**. Auto-actions emit a normal `ACTION` event flagged `auto:true` (clean replay, unaffected zero-sum). A ~1s server-side grace absorbs tunnel latency. **The timeout is just another queued command carrying the current `actionToken`;** if the player's real action was dequeued first it already rotated the token, so the timeout no-ops (deterministic single winner).

### 7.5 Reconnection / resume / sit-out (§11-P1-1)

- **Socket ≠ seat.** A seat is owned by `userId`, not a TCP connection; a dropped socket does not vacate the seat or fold immediately.
- **`resume` is read-only** — it triggers a full redacted snapshot + current `yourTurn`/`deadlineTs`, and **never replays client intents**. Inbound intents are idempotency-checked; a replayed action is dropped.
- **Disconnect protection:** the action timer + time bank keep running; auto check/fold fires on expiry. A disconnected all-in player is still tabled/evaluated/shown at showdown. Reconnect mid-bank resumes with the reduced bank.
- **Seat supersede:** a new socket supersedes the old **only for the same authenticated `user_id`**, and notifies the user (a hijack is at least visible).
- **No client-triggered hand void exists** — a client disconnect never voids a hand; only a *server* crash does (§7.6). This kills "rage-quit to dodge a loss."
- Heartbeat **app-level `ping/pong` every 15s** detects half-open sockets through the tunnel; a missed pong triggers the disconnect path, not a seat vacate.

### 7.6 Room lifecycle, persistence boundary, crash recovery (§11-P2-2)

Each `Table` (config, seats, ledger, active `HandEngine`, its command queue, its socket group) is registered in an in-memory `TableRegistry`. Room isolation is by construction — a socket is subscribed to exactly one table's broadcast set; cross-table intents are rejected (verify the socket occupies a seat at the payload's `tableId`).

**Persistence boundary:** persist at **hand start** (commit + config), **hand end** (full event log + result), and **every ledger/host action** — never mid-street secret state. Every ledger event commits to Postgres **synchronously at the approval instant, write-ahead** (persist first, then reflect in memory).

**On boot:** load ledger → derive stacks → verify both invariants → **then** mark tables joinable (never accept actions before invariants pass). Any hand `status='started'` without `ended` is **voided and refunded to the last hand-boundary stacks** in a single **idempotent** transaction (re-runs cleanly if the crash recurs mid-recovery), recording a `HAND_VOIDED` audit event. Mid-hand secret state (the deck) is deliberately never persisted, so a hand is voided, not reconstructed. A table that fails the invariant on boot is **halted for host review**, not resumed corrupt.

---

## 8. Auth & Security Model

**Principle:** the server is the sole source of truth; the client is a dumb terminal that only sees what it's entitled to.

### 8.1 Authentication
- **Email magic-link (passwordless)** — possession of the invited email *is* the identity proof and doubles as the invite. No password storage/reset/stuffing liabilities for a ~dozen-user trusted group.
- **Optional passkey** (`@simplewebauthn/server` v10+) registered after first login for one-tap re-login; magic-link stays the recovery path. **Lucia is deprecated — not adopted;** a small custom session layer (~150 LOC) is the default.
- **Sessions: opaque server-side tokens in Postgres**, 256-bit random, **SHA-256 hashed at rest**, 30-day sliding. Chosen over JWT for **instant revocation** (kick a cheater). Cookie: `HttpOnly; Secure; SameSite=Lax; Path=/`. Per-session **CSRF token** for state-changing HTTP routes.

### 8.2 Roles & permissions
| Role | Powers |
|---|---|
| **App admin** | create/disable users, global ban, rotate secrets, see audit log. |
| **Table host** (per-table grant) | approve/deny buy-ins & cash-outs, set config, kick/mute, pause, force-stand a disconnected player, end session & settle-up. |
| **Player** | in-hand actions, chat/emote, request buy-in/top-up/cash-out, sit-out. |

**Host cannot see hole cards or influence the deck** — a hard invariant; host powers are ledger/room only. Every host action is authz-checked server-side against `table_id` and written to the append-only audit stream. Host can delegate a co-host; a table auto-promotes the longest-seated player if the host disconnects past a timeout.

### 8.3 Invite-only gating
Closed registration — accounts are created only by (1) admin allowlisting an email or (2) a host inviting an email (pending user). Invite tokens: single-use, 72h TTL, 256-bit, hashed. Unknown emails at the magic-link endpoint get a generic "check your email" but **no email is sent** (no enumeration). The optional shared Google SSO gate may front the subdomain as defense-in-depth, but the app's own auth stays authoritative.

### 8.4 WebSocket auth & rate limiting (§11-P2-1)
- **WS ticket + Origin check are PRIMARY auth, not belt-and-suspenders.** A short-lived (30s), single-use, signed ticket bound to `user_id`+`table_id` (minted by an authenticated HTTP call, stored hashed with a consumed flag — rejected on reuse even inside 30s) is passed in the first WS message. **Validate the `Origin` header against `PUBLIC_ORIGIN`** on upgrade to close cross-site WebSocket hijacking. Cookie-alone is insufficient behind Cloudflare.
- **Connection binding:** socket bound to `(user_id, table_id, seat)`; one active socket per user per table; supersede requires same `user_id`.
- **Layered rate limits:** per-socket token bucket (20 msg/s burst, 5/s sustained; chat 3/2s), per-`user_id` aggregate, per-IP connection cap at Caddy, global new-connection/new-session rate. A **5s handshake deadline** reaps pre-auth sockets; connected-but-not-seated sockets get an idle/loiter timeout.

### 8.5 Anti-cheat (server-authoritative — §11-P1-2)
- **Hole cards never leave the server except to their owner** (the §7.3 gate). Any client message asserting cards is dropped by schema (no such field exists).
- **Action validation:** processed only if it's this seat's turn, the `actionToken` is current, and the action is legal; duplicates/stale/out-of-turn are rejected idempotently. Pre-actions are stored intents applied by the server when the turn arrives, never trusted live.
- **Illegal sizing** is rejected (not silently coerced) — `amount ≤ stack`, `≥ minRaise` or fold — to surface hostile clients.
- **Cross-table intents** rejected (socket must occupy a seat at the payload `tableId`).
- **Money integrity:** clients send *intents* (`buyIn:200`), never balances; stacks are engine/ledger-owned; one `SERIALIZABLE` tx per completed hand.

### 8.6 Ledger-tampering & host-approval abuse (§11-P1-3)
- Every host decision attributed in an append-only, `UPDATE`/`DELETE`-revoked audit stream; buy-in/cash-out surfaced to **all** players in-session (transparency is the control for a friends game).
- Cash-out restricted to between-hands via a DB guard inside the serializable tx.
- **Double-approval blocked** by `WHERE status='pending'` compare-and-set + `UNIQUE(request_id)` on `ledger_entries`.
- **`adjustment` entries** require host attribution + mandatory `note`, are surfaced prominently, and are counted in the watchdog.
- **`settlement_transfers` mark-paid** authz: only payer, payee, or host may mark a given transfer, logged.

### 8.7 Collusion — honest boundary
Ship cheap, high-signal **advisory post-session reports**: same-IP/same-device seating, win/loss pairing, chip-dumping patterns, impossibly synchronized actions — labeled advisory, host acts. No software stops two friends sharing cards on a phone call; the **invite-only trust graph** is the real mitigation, stated plainly in-app.

### 8.8 Secrets on the Mac Mini
No secrets in the image or git. `.env`/Docker secrets live outside the repo (`chmod 600`, deploy-user owned), injected at runtime; only `.env.example` is tracked. Secrets: Postgres password, session/HMAC signing key (WS tickets + CSRF), email-provider API key, provable-fairness seed. Generate with `openssl rand -hex 32`. Postgres bound to the Docker network/loopback only; the Cloudflare Tunnel means **no inbound port is open on the Mini**. Encrypted nightly `pg_dump` (the ledger is the precious state), mirrored into Syncthing.

---

## 9. Frontend / UX & PWA

**Framework:** Vite 6 + React 19 + TS SPA; TanStack Router (`/` lobby, `/table/:id`, `/table/:id/config`, `/session/:id/settle`, `/auth`). Shared `@poker/protocol` workspace package (Zod + inferred types) makes every WS message end-to-end typed. React 19's `useOptimistic`/`useTransition` power optimistic bets; the compiler removes most memo hand-tuning on a tree that re-renders every tick.

**State (three separated layers):** Zustand (`immer`, `subscribeWithSelector`) holds the **redacted projection** of table state hydrated from the WS stream; TanStack Query handles non-realtime HTTP (lobby, history, profile); a thin **reconnecting WebSocket wrapper** (~80 LOC: exponential backoff, heartbeat, `lastSeq` resync — server replays missed events or sends a snapshot; out-of-order/duplicate frames dropped). **Optimistic actions** apply locally via `useOptimistic` tagged with a client `actionId`; the server's authoritative echo confirms/rolls back.

**Responsive table (the hard part):** an elliptical felt with the **hero pinned bottom-center**, opponents clockwise. Absolute seats from a `seatPos(index, seatCount, viewport)` function — one geometry, re-parameterized per orientation (not a hardcoded breakpoint, so a phone in landscape gets the landscape felt).
- **Portrait (phone stress case):** tall vertical ellipse; hero cards + betting dock own the reachable bottom third; board/pot in the upper-center; opponents wrap the long sides; folded seats dim to 40%.
- **Landscape/laptop:** wide TV-poker ellipse; board/pot dead-center; richer seat pods + a side rail for chat + hand log.
- **Seat pod:** avatar with a conic-gradient timer ring, dealer button + SB/BB pucks, name, stack (chips + $ on wide screens), last-action pill, an animated bet-chip stack; winner gets a gold glow.
- Pure CSS (container queries, `dvh`, `env(safe-area-inset-*)`, `clamp()`); cards/chips are CSS/SVG sprites (razor-sharp, themeable).

**Fast mobile betting (the money feature):** a bottom betting dock in the thumb zone, present only on the hero's turn (slides up, haptic + sound):
- Primary row (~56px): **Fold / Check-or-Call (shows amount) / Bet-or-Raise**.
- Quick-bet pills: **Min · ½ Pot · Pot · All-In** (+ host-configurable 2/3 or 3BB), each showing the resulting amount.
- **Bet slider** snapping to chip denominations, +/- nudge, one-thumb drag.
- **Tap-to-confirm** (second tap on "Raise $X" commits); host-toggle **slide-to-confirm for all-ins**. Pre-actions (Check/Fold, Call-Any) while it's not your turn. `@use-gesture/react` + Framer Motion; layout mirrors for left-handed.

**Animation / sound / haptics:** Framer Motion 11 (`layoutId` shared-element chip travel; `transform`/`opacity` only for 60fps on mid phones), keyed off `subscribeWithSelector` so animations react to authoritative state. `prefers-reduced-motion` + an in-app "reduce animations" toggle collapse travel to instant. Howler.js sprite (deal/check/chips/call/raise/fold/win/timer/turn-alert), master mute, unlocked on first gesture, turn-alert only for the hero. `navigator.vibrate` where supported; iOS falls back to a scale-pulse.

**Table-config screen:** stepped/sectioned React Hook Form + Zod (shared schema with the server) — stakes, buy-in, seats (with a live felt preview), timers, feature toggles (each with a one-line "what this does"), session name + invite link/QR, a live summary card ("$1/$2 · 9-max · $100–$300 · RIT on"). Config is immutable mid-hand; changes queue for the next hand and are announced in-table.

**Lobby:** "Your Tables" (rejoinable, live seat counts + your stack, deep-link back to the seat, up/down badge), "Join" (code/QR/link), Create Table, and a History tab → settle-up + hand history. Presence is live over the same WS lobby channel.

**Ledger & settle-up (trust-critical, clarity over flash):** host view shows per-player running balance, a pending buy-in/cash-out approval queue, and the immutable audit trail; players see their own line. Settle-up shows the minimized transfer set as plain directives ("Chris pays Dave $40") with copy-amount and a prefilled `venmo://` deep-link (web fallback), cash as a "mark settled" checkbox, and an exportable image + CSV. **"No money moves in-app"** stated explicitly.

**PWA:** `vite-plugin-pwa` (Workbox) precaches app-shell + static assets/sprites/sounds; **game state is never cached** (always live from the WS). Manifest `display: standalone`, portrait-primary, dark theme, maskable icons, name "Felt". Custom `beforeinstallprompt` surfaced in the lobby + an iOS "Add to Home Screen" hint. Offline/socket-down shows a non-blocking "Reconnecting…" banner over the last (dimmed) state — never a stale table presented as live.

**Reconnect UX (first-class):** "Reconnecting…" pill, controls disabled, felt dimmed; on resume the store reconciles via `lastSeq` and flips to a brief "Back" flash; if the hero missed their turn, a toast explains what happened (auto-folded/checked, bank consumed). Never silently rejoins into a bet the user didn't make.

**Accessibility:** dark-luxe palette at WCAG **AA**; state never by color alone (labeled pills/shapes); targets ≥44px; `prefers-reduced-motion`; real labeled `<button>`s; an `aria-live="assertive"` region announces events ("Your turn — $4 to call," "You win $80"); full keyboard map (**F** fold, **C** check/call, **R** raise → slider arrows + Enter); `rem`/`clamp()` respects OS text scaling.

**Design tokens — "Dark Luxe Casino":** primitives → semantic CSS custom props mirrored to `tokens.ts`, consumed via Tailwind v4 `@theme`. Luxe green felt (`--felt-900…700`), gold accent (`--gold-400/300`) for pots/winner/dealer, near-black chrome, warm card face; `--positive`/`--negative` for up/down money; suit colors (4-color deck option). Display face Playfair Display for brand/pot amounts, Inter `tabular-nums` for stacks/timers (no jitter). Motion tokens (`--dur-deal 320ms`, `--dur-pot 500ms`, `--ease-emphatic`). Retheme (felt color: green/burgundy/midnight) = token swap, host-selectable.

---

## 10. Deployment on the Mac Mini

Single authoritative Node process, fronted by shared **Caddy :18080** → **Cloudflare Tunnel** → `poker.leveragedxlabs.com`. Deliberately single-box: no orchestrator, no replicas, no bus. **Redis is omitted in v1** (single process owns all tables in memory); Postgres is the durable record.

### 10.1 docker-compose (app + postgres; redis only if ever multi-process)

```yaml
# ~/apps/poker/docker-compose.yml
name: poker
services:
  app:
    build: { context: ., dockerfile: Dockerfile }
    image: poker-app:latest
    restart: unless-stopped
    env_file: [.env]
    ports: ["127.0.0.1:18091:3000"]        # loopback only; Caddy proxies here
    depends_on:
      postgres: { condition: service_healthy }
    healthcheck:
      test: ["CMD","node","-e","fetch('http://localhost:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 15s
      timeout: 3s
      retries: 3
      start_period: 20s
    logging: { driver: json-file, options: { max-size: "10m", max-file: "5" } }

  postgres:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: poker
      POSTGRES_DB: poker
      POSTGRES_PASSWORD_FILE: /run/secrets/pg_password
    secrets: [pg_password]
    volumes:
      - pgdata:/var/lib/postgresql/data
      - ./backups:/backups
    healthcheck:
      test: ["CMD-SHELL","pg_isready -U poker -d poker"]
      interval: 10s
      timeout: 3s
      retries: 5
    logging: { driver: json-file, options: { max-size: "10m", max-file: "3" } }

volumes: { pgdata: {} }
secrets:
  pg_password: { file: ./secrets/pg_password.txt }
```

`restart: unless-stopped` so a deliberate `stop` stays stopped across a reboot. Node/Postgres pinned so a rebuild never jumps majors.

### 10.2 Dockerfile (multi-stage, non-root)

```dockerfile
FROM node:22-bookworm-slim AS base
WORKDIR /app
ENV NODE_ENV=production
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci
FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build && npm prune --omit=dev
FROM base AS run
ENV PORT=3000
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
EXPOSE 3000
CMD ["node","dist/server.js"]
```

### 10.3 Caddy + Cloudflare WebSocket (the one thing that must work end-to-end)

Add to the **shared** Caddyfile (validate before `caddy reload` — never restart shared Caddy for one app):

```caddyfile
poker.leveragedxlabs.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:18091 {
        # keep long-lived WS alive; poker sessions run for hours
        transport http {
            read_timeout  0
            write_timeout 0
        }
        header_up X-Forwarded-Proto {scheme}
        header_up X-Real-IP {remote_host}
    }
}
```

Caddy v2 **auto-detects** the `Upgrade: websocket` handshake and proxies it — no hand-written upgrade headers. **Cloudflare gotchas that actually bite:** enable **Network → WebSockets** (account toggle; off = silent upgrade failures); the tunnel `ingress` for this hostname points at Caddy's `http://localhost:18080` (WS rides the same HTTP ingress); Cloudflare's **~100s idle timeout kills quiet sockets** — our **app-level `ping/pong` every 15s** keeps the connection under it (do **not** rely on Caddy timeouts alone). No Socket.IO — our native-`ws` heartbeat is the keep-alive.

### 10.4 Env, backups, health, deploy

- **Env/secrets:** `.env` (non-secret) + `./secrets/*` (Docker secrets, git-ignored); `.env.example` tracked. App composes `DATABASE_URL` from the mounted `pg_password` at boot; plaintext never lands in compose or a committed env.
- **Backups:** nightly `pg_dump -Fc` to bind-mounted `./backups`, 14-day prune, plus a **pre-deploy dump** (reversible migrations); mirror `backups/` into Syncthing (off-box copy on the MacBook); test a restore once.
- **Health/restart/logs:** `GET /healthz` checks event-loop liveness + `SELECT 1`; `restart: unless-stopped` recovers crashes and survives reboot; `pino` JSON to stdout, rotated. A tiny Uptime-Kuma/Healthchecks.io ping on `/healthz` alerts your phone if a table drops mid-session — the one alert that matters.
- **Push-to-deploy:** bare repo + `post-receive` hook — checkout, **pre-deploy backup**, `docker compose build app`, **`db:migrate` before the swap**, `docker compose up -d app` (Postgres untouched; ~1–2s app restart is the whole downtime), `docker image prune -f`. Roll back = checkout previous SHA + re-push (schema-compatible migrations; the pre-deploy dump covers the rest).
- **Footprint:** app ~80–120 MB, Postgres ~30–50 MB; well under ~200 MB total, negligible CPU. 2 tables × 9 seats ≈ 18 sockets. The constraint is uptime + clean reconnects, not horsepower.

---

## 11. Correctness & Security Requirements (audit items → mitigations)

Every audit "must-handle" item maps to a design mechanism and a named test. Poker items are lettered per the poker audit; security items per the security audit.

### 11.1 Poker correctness (each = a named unit/property test with a fixed deck)

| # | Audit item | Mitigation in design |
|---|---|---|
| A1/A2 | Odd chip to first **eligible** winner **clockwise from button**, per layer | §6.6 walks button-relative, skipping non-winners, per pot layer; test asserts button-relative order (button seat 6 ⇒ seat 7), not lowest `seat_no`. |
| A3 | Folded partial contributions layer into the main pot | §6.6 layering keys off **every distinct contribution level incl. folded partials**; folded chips in the pot, never in an eligible set. |
| A4/A5 | Uncalled bet returned **before** pot construction | §6.6 mandatory order: cap → return excess → then layer. Tests both "everyone folds to a raise" and "shove over a shorter stack" (excess returned even though shover wins). |
| B1 | Winners differ between main and side pot | §6.7 per-layer independent evaluation; test short-stack wins main w/ flush while two deep chop the side w/ straights. |
| B2/B3 | Kickers, "playing the board", one-card-plays | `evaluate7` tiebreaker vectors are the sole authority; named chop tests incl. board-plays-for-all and one-card-plays. |
| C1/C2/C3 | Short all-in doesn't reopen; per-seat reopen; exact min-raise arithmetic | §6.3: per-seat `actionReopenLevelBySeat`; min-raise-to computed off `currentBet`; pinned test (20→60→85 short→C to ≥125 reopens A, B all-in can't). |
| C4/D1/D2 | Straddle sets effective BB; min re-raise = 2× straddle; option to last straddler | §6.5; test min-raise = 2× straddle and option moves/lost-if-folds. |
| D3/D4/D5 | Missed-blind entry rule; moving button no double-charge/free-ride | §6.4 pinned home rule (post live BB-equivalent, collected before deal; skip a blind already paid last hand); named leave/join-mid-orbit tests. |
| E1–E4 | Heads-up inversion, HU straddle disabled, 3→2 transition hand | §6.4 special-cases `seatsInHand===2`; tests posting + action inversion, BB option, straddle guard, the exact transition hand. |
| F1/F2/F4 | RIT: shared N boards across all layers; pot/N with extra-chip-to-earlier-run; per-run button odd-chip; conservation | §6.8 + property test (non-divisible pot, ≥3 layers, exact conservation). |
| F3/F5 | RIT only ≥1 card to come; opt-out/disconnect → single run | §6.8; tests river-all-in (no offer), turn-all-in (river twice), disconnect-at-offer → single run. |
| G1 | Insurance priced off **enumerated equity**, not hand rank; multiway disabled | §6.9; test made-set vs. favored combo-draw prices off equity; multiway guard. |
| G2 | **Insurance vs. zero-sum conflict resolved** | §5.3/§5.6: per-hand zero-sum is **pot chips only, insurance excluded**; insurance is a separate `insurance_entries` stream netting zero session-level. Test: insured hand passes pot zero-sum; insurance nets separately. |
| G3 | Insurance + RIT disabled together; premium non-refundable on a win | §6.9 v1 guards; tests both. |
| H1/H2 | Auto-check when free (BB option) else fold; emitted as flagged `ACTION` | §7.4; test BB-with-option timeout → auto-**check**; event `auto:true`. |
| H3/H4 | Time bank decremented by time used; reconnect mid-bank resumes reduced | §7.4/§7.5; tests partial-bank decrement and mid-bank reconnect. |
| H5 | Stale in-flight action after auto-fold rejected | §7.4 timeout is a queued command carrying the current `actionToken`; first-dequeued wins, the loser no-ops. |
| H6 | Disconnected all-in player still tabled/evaluated/shown | §6.7/§7.5; test disconnect-all-in reaches showdown and is shown. |
| I1 | Rake **forced 0** at engine boundary | §5.3 assert `rake===0`; a config bug can't skim chips. |
| I2 | Zero-sum after uncalled-return + all side pots + odd chips | §6.12 property test combining odd-chip + uncalled + 3-way all-in; exact conservation. |
| I3 | Insufficient-to-post blind → all-in for less, correct side pot | §6.4/§6.6; tests short SB and short BB and SB-completes-vs-short-BB. |
| I4 | Everyone all-in preflop → no `yourTurn`, straight to RUNOUT/RIT | §6.2 guard; test no `yourTurn` emitted when no voluntary action exists. |

### 11.2 Security / real-time

| # | Audit item | Mitigation in design |
|---|---|---|
| P0-1 | Card leak via delta/muck/insurance-timing/reconnect | §7.3: one recipient-aware redaction gate on the **broadcast primitive**, type-aware over every frame; mucked/non-required hands stripped; insurance/RIT prompts padded to identical envelope/timing; snapshot uses current relationship; CI grep + deep-scan test. |
| P0-2 | Double-submit / action-vs-timeout race | §7.1 **single serialized command queue per table** + §7.4 per-turn **`actionToken`** consumed on first valid action; timeout is a queued command carrying the token; `clearTimeout` inside the same critical section; idempotency on `(handId,seq)`. |
| P1-1 | Resume/ticket replay, seat takeover, void-gaming | §7.5: `resume` read-only; single-use hashed WS ticket bound to user+table; supersede same-`user_id` + notify; **no client-triggered void** (only server crash, §7.6). |
| P1-2 | Forged/out-of-turn actions, schema fuzzing, cross-table | §8.5: identity from socket not payload; turn+token+legality checks; Zod `.strict()`; reject (not coerce) illegal sizing; cross-table intents rejected. |
| P1-3 | Ledger tampering, host self-dealing, double-approval, adjustment abuse | §8.6/§5.5: attributed append-only audit (UPDATE/DELETE revoked); transparency to all players; `WHERE status='pending'` CAS + `UNIQUE(request_id)`; `adjustment` needs note + trips watchdog; SERIALIZABLE + row locks; violations **halt the table**. |
| P1-4 | Provable-fairness / RNG pitfalls | §6.10: commit `SHA-256(serverSeed)` published before any deal, revealed at end; HMAC construction; rejection-sampled Fisher–Yates; real logged burns; client seeds pre-commit with deadline. |
| P2-1 | WS auth & rate-limit gaps (CSWSH) | §8.4: WS ticket + **Origin check are primary**; layered per-socket/user/IP limits; 5s handshake deadline; loiter timeout; chat rendered as **text, never `innerHTML`**. |
| P2-2 | Crash mid-hand state loss | §7.6: write-ahead ledger persistence; boot order load→derive→verify→joinable; atomic idempotent void-and-refund with `HAND_VOIDED`; halt-on-invariant-fail; chat loss acceptable, ledger/hand-boundary not. |

### 11.3 The two design-level conflicts (resolved before coding)
1. **Insurance vs. zero-sum watchdog** — resolved: the per-hand `SUM(net)=0` check is computed on **pot chips only, excluding insurance**; insurance is a **separate session-level ledger stream** (`insurance_entries`) that nets to zero between insured and bank (§5.3, §5.6, §6.9, §11-G2).
2. **Moving button vs. blind fairness on leave/join** — resolved: **moving button** with the pinned rule that a seat is never double-charged or free-ridden a blind (skip a blind already paid last hand), plus named leave/join-mid-orbit tests and clear config-screen copy (§6.4, §11-D4).

---

## 12. Phased Roadmap with effort estimates

Estimates in **solo dev-days for an experienced full-stack TS dev using AI heavily** (build + self-test, not calendar). Core (Phases 0–4) ≈ **48–64 dev-days** (~10–13 focused weeks). Each phase ends **deployed and demonstrably working on the Mini** (WS through Caddy + Cloudflare verified end-to-end — the riskiest infra question answered on day one).

**Phase 0 — Skeleton, Auth, Deploy (4–6 days).** pnpm monorepo (`server` Fastify, `web` Vite PWA, `shared`/`@poker/protocol`). Postgres schema v1 (users, sessions) + Drizzle migrations. **Magic-link** auth → opaque session cookie. Native `ws` through Caddy + Cloudflare with an echo channel proving bidirectional realtime. CI + git push-to-deploy; Dockerfile; `/healthz`; installable PWA shell. *Risks: WS surviving both proxies; magic-link deliverability — both cheap to de-risk now, catastrophic late.*

**Phase 1 — One playable cash table, end-to-end (14–18 days) ← the core.** Authoritative pure engine (deck/CSPRNG shuffle, blinds/betting/min-raise/all-in/**side pots**, evaluation, showdown, odd-chip) built **headless and property-tested first**; the serialized command queue + `actionToken`; the one redaction gate; table state machine + room isolation; config screen; seat/host-approved buy-in + running balance + audit; action timer + time bank (auto check/fold); responsive 9-max UI + fast mobile betting; session-end settle-up; sit-out/reconnect. *Risk: **engine correctness — the single riskiest piece** (see §6.12); timer/turn races; settle-up rounding.*

**Phase 2 — Pro table features (8–11 days).** Rebuy/top-up (host-approved, ledger-aware); straddles + antes (posting order + reopening); **run-it-twice**; **all-in insurance** (ledger-only, guarded per §6.9); side-pot interactions re-verified. *Risk: RIT + insurance are the nastiest edge-case generators; insurance pricing needs the agreed equity formula.*

**Phase 3 — History, social, polish (9–12 days).** Hand history + replay (from the Phase-1 event log); table chat + emotes/reactions (isolated, rate-limited, rendered as text); chip/card animations (60fps mid-phone, reduced-motion); sound effects + mute. *Risk: animation perf; replay fidelity depends entirely on a complete Phase-1 event log — design it right in Phase 1.*

**Phase 4 — Hardening & launch (7–9 days).** Reconnect/disconnect + host-drop + server-restart-mid-hand (void-and-refund from event log) stress; ledger reconciliation guarantees (two watchdog invariants, tamper-evident trail); soak-test 2 concurrent tables; security pass (authz on every WS message, layered rate limits, Origin/ticket, no client trust); backups + one-command restore; observability; PWA offline/reconnect polish. *Risk: a chip-conservation/side-pot bug surfacing only under concurrency — traces back to the engine, reinforcing Phase-1 rigor.*

---

## 13. Risks & Open Questions

**Top risks**
1. **Poker-engine correctness** — a subtle side-pot/short-all-in bug silently corrupts real-dollar balances (the trust-killer). Mitigated by golden vectors, `fast-check` property tests, fixture replays, event-sourced determinism, and engine-before-UI (§6.12).
2. **WS through Caddy + Cloudflare** (idle timeout, upgrade survival) — de-risked on day one in Phase 0 with app-level heartbeat.
3. **Card-secrecy regressions** — mitigated by the single broadcast-level redaction gate + CI grep + deep-scan test (§7.3).
4. **Race conditions** (double-submit, timeout, approval) — mitigated by the serialized command queue + `actionToken` + SERIALIZABLE ledger txns (§7.1, §11-P0-2, §11-P1-3).

**Open questions (decide before the relevant phase)**
1. **Insurance pricing formula** — true odds vs. a house margin? (Before Phase 2.)
2. **Run-it-twice scope** — heads-up only or multiway; fixed 2 runs or configurable N? (v1 assumes 2, any all-in group; confirm.)
3. **Magic-link email provider** — self-hosted SMTP on the Mini vs. Resend/Postmark (deliverability risk in Phase 0).
4. **Rake** — confirmed **zero** for v1 (asserted at the engine boundary; changing it later touches ledger + settle-up).
5. **Disconnect default action** — auto-check-when-free else fold (current design) vs. always-fold? (Affects Phase 1 timer logic.)
6. **Session boundaries** — settle-up strictly per-session, or a table carrying a balance across nights? (Changes ledger scoping.)
7. **Chip↔dollar mapping** — fixed at table creation; can the host edit min/max buy-in mid-session?
8. **Provable-fairness** — do friends want server-seed/client-seed verification, or is trust-the-host fine for v1? (Off by default; host-enableable.)
9. **Co-host / host auto-promotion policy** — timeout before the longest-seated player is promoted when the host drops.
```