# Kig

Private, casino-grade **No-Limit Hold'em** cash game to play with friends. Chips map to real
dollars but **no money moves through the app** — it tracks who's up/down and computes an
end-of-session "who owes whom" (settle-up ledger). Installable PWA + responsive web.
Minimal, pure-black, iOS-native UI.

**Full build blueprint — the single source of truth:** [docs/PLAN.md](docs/PLAN.md)
(architecture, poker engine, ledger math, real-time protocol, security, phased roadmap).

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
**Live on the Mini** at `felt.leveragedxlabs.com` (behind a Caddy password gate), on **Postgres**
persistence (DATABASE_URL in the Mini-only `kig.env`, NOT the repo `.env` which is stale). Full
engine + table + ledger + timers + magic-link auth + boot recovery are built and tested. Run by
LaunchAgent `com.chris.kig` on :18091; the server also serves the built PWA.

**Redeploy:** rebuild `@kig/web` first if the web changed, then rsync `~/felt` →
`mac-mini:/Users/chris/apps/kig/app/` (excluding `.env`/`node_modules`/`.git`) then
`launchctl kickstart -k gui/$(id -u)/com.chris.kig`. ⚠ **Schema changes:** rsync+kickstart does NOT
run migrations by itself — `deploy/run.sh` now runs `pnpm db:migrate` on startup (using `kig.env`'s
DATABASE_URL), so a kickstart applies pending migrations before booting. Generate migrations with
`pnpm db:generate` and commit the `apps/server/drizzle/` files.

Next: **per-user auth (SECURITY)** — identity is currently client-asserted (the client's
`userId`); the shared Caddy password gates entry but doesn't verify *who* you are, so host-only
actions (delete/close table, deal, add/remove bots, last-hand) trust a spoofable id. Wire the
magic-link session (Resend key → opaque Postgres sessions) so `auth.userForSession` returns a real
identity and `conn.userId` is bound to it — that closes the host-action impersonation gap. (Mitigated
for now: no raw `userId` is sent over the wire, so a victim's id can't be read off the network.)
Phase 2: antes/straddles, run-it-twice, insurance, rebuys, table-config screen.

## Context graph
- **Domain:** ventures / side-project · **Tier:** 2
- Up → `~/context/INDEX.md` · hosting → `~/context/stack.md`
