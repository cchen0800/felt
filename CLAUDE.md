# Kig

Private, casino-grade **No-Limit Hold'em** cash game to play with friends. Chips map to real
dollars but **no money moves through the app** — it tracks who's up/down and computes an
end-of-session "who owes whom" (settle-up ledger). Installable PWA + responsive web.
Minimal, pure-black, iOS-native UI.

**Full build blueprint — the single source of truth:** [docs/PLAN.md](docs/PLAN.md)
(architecture, poker engine, ledger math, real-time protocol, security, phased roadmap).

## Frontend principle — UX is the top priority
When designing or changing ANYTHING on the front end, user experience comes first — above code
tidiness, above architectural purity. Think like the player holding the phone:
- **Instant feedback.** A tap must produce a visible response *now*, never after a network
  round-trip. Reflect the user's own action optimistically on the client (see `apps/web/src/socket.ts`
  `act()`), then let the authoritative server view confirm it. Nothing should sit frozen while we wait.
- **Paced, not fast.** Animations should read as deliberate and smooth — a recurring failure mode here
  is making motion *too fast/jarring*. Fix lag by removing dead time *before* an animation starts
  (optimism, no leading beat on your own move), not by shortening the animation itself. Keep the
  choreography beats (`apps/web/src/choreograph.ts` `BEAT`) watchable.
- **Judge it by feel.** Before shipping a UI change, walk the actual interaction: click → what does the
  user see, and when? If there's a gap between the click and the response, that's the bug.

## Stack
Monorepo (pnpm workspaces):
- `packages/protocol` — shared Zod message schemas + inferred types (`@kig/protocol`)
- `packages/engine` — the pure, deterministic NLH engine (`@kig/engine`, zero I/O)
- `apps/server` — Fastify 5 + native `ws` + Drizzle/Postgres (`@kig/server`)
- `apps/web` — Vite 6 + React 19 PWA (`@kig/web`)

Backend: Node 22 · TypeScript · Fastify 5 · `@fastify/websocket` · Drizzle ORM · Postgres 16 · Zod · Pino.
Frontend: React 19 · Vite 6 · Zustand · Framer Motion · Tailwind v4 · vite-plugin-pwa.
Auth: email magic-link via **Resend** → opaque Postgres sessions. Money is `bigint` chips (never floats).

## Run locally
```bash
pnpm install
cp .env.example .env
pnpm dev        # API + WebSocket on :3000  (echo + /healthz work without Postgres)
pnpm dev:web    # web on http://localhost:5173 (proxies /ws + /healthz to :3000)
```
For DB work: `docker compose up -d postgres` then `pnpm db:migrate`.

## Deploy
Docker Compose on the Mac Mini → shared Caddy `:18080` → Cloudflare tunnel → `kig.leveragedxlabs.com`.
WebSockets ride the same HTTP ingress; app-level ping/pong every 15s stays under Cloudflare's
~100s idle timeout. Ship with `/ship`.

## Status
**Live on the Mini** at `kig.leveragedxlabs.com` (Google-OAuth gated), on **Postgres**
persistence (DATABASE_URL in the Mini-only `kig.env`, NOT the repo `.env` which is stale). Full
engine + table + ledger + timers + Google-OAuth auth + boot recovery are built and tested. Run by
LaunchAgent `com.chris.kig` on :18091; the server also serves the built PWA.

**Redeploy:** rebuild `@kig/web` first if the web changed, then rsync `~/felt` →
`mac-mini:/Users/chris/apps/kig/app/` (excluding `.env`/`node_modules`/`.git`) then
`launchctl kickstart -k gui/$(id -u)/com.chris.kig`. ⚠ **Schema changes:** rsync+kickstart does NOT
run migrations by itself — `deploy/run.sh` now runs `pnpm db:migrate` on startup (using `kig.env`'s
DATABASE_URL), so a kickstart applies pending migrations before booting. Generate migrations with
`pnpm db:generate` and commit the `apps/server/drizzle/` files.
⚠ **New native deps** (`sharp`, `google-auth-library`, `@fastify/{helmet,multipart,rate-limit}`):
rsync excludes `node_modules`, so run `pnpm install` on the Mini after deploying dep changes (sharp
pulls a darwin-arm64 binary).

**Auth = Google OAuth** (`GET /auth/google/start` → PKCE code flow → opaque Postgres session in the
`felt_session` cookie). `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`/`SESSION_SECRET`/`PUBLIC_ORIGIN` live
in `kig.env`; the client id/secret are **shared with the oauth2-proxy gate** (same Google Web client,
project "Endorsed CRM", secret sourced from `/Users/chris/hosting/oauth2-proxy/oauth2-proxy.cfg`).
The live host is **`kig.leveragedxlabs.com`** (cut over from the interim `felt.` hostname), so
`PUBLIC_ORIGIN=https://kig.leveragedxlabs.com` (in `kig.env`) and the OAuth **redirect URI is
`https://kig.leveragedxlabs.com/auth/google/callback`** (registered on the Google client).
`PUBLIC_ORIGIN` is also the sole allowed WebSocket Origin.
Identity is server-authoritative: the client sends no `userId`; `conn.userId` is bound from the
session at connect, the `/ws` upgrade enforces an exact `Origin` match, and host-only actions are now
spoof-proof. Users pick a **unique username** and set a **profile picture** (defaults to their Google
photo; custom uploads are re-encoded via `sharp`, stored in the `avatars` table, served id-free at
`/avatars/<avatar_key>`). The old shared password gate is removed.
⚠ **One-time cutover for the auth switch:** legacy tables hold client-asserted `u_xxxx` seat/host ids
that will never match a real user uuid → after deploying, run `TRUNCATE game_tables CASCADE;` once
(close open tables first; the seat/host/ledger columns stay `text` because bots still use `bot_*` ids).

Next (Phase 2): antes/straddles, run-it-twice, insurance, rebuys, table-config screen. Optional
follow-ups: account deletion, host audit log, per-user rate-limit aggregation.

## Context graph
- **Domain:** ventures / side-project · **Tier:** 2
- Up → `~/context/INDEX.md` · hosting → `~/context/stack.md`
