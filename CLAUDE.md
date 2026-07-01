# Felt

Private, casino-grade **No-Limit Hold'em** cash game to play with friends. Chips map to real
dollars but **no money moves through the app** — it tracks who's up/down and computes an
end-of-session "who owes whom" (settle-up ledger). Installable PWA + responsive web.
Minimal, pure-black, iOS-native UI.

**Full build blueprint — the single source of truth:** [docs/PLAN.md](docs/PLAN.md)
(architecture, poker engine, ledger math, real-time protocol, security, phased roadmap).

## Stack
Monorepo (pnpm workspaces):
- `packages/protocol` — shared Zod message schemas + inferred types (`@felt/protocol`)
- `packages/engine` — the pure, deterministic NLH engine (`@felt/engine`, zero I/O)
- `apps/server` — Fastify 5 + native `ws` + Drizzle/Postgres (`@felt/server`)
- `apps/web` — Vite 6 + React 19 PWA (`@felt/web`)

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
Docker Compose on the Mac Mini → shared Caddy `:18080` → Cloudflare tunnel → `felt.leveragedxlabs.com`.
WebSockets ride the same HTTP ingress; app-level ping/pong every 15s stays under Cloudflare's
~100s idle timeout. Ship with `/ship`.

## Status
**Live on the Mini** at `felt.leveragedxlabs.com` (behind a Caddy password gate), first cut =
**Node-only / in-memory** (no Postgres yet). Full engine + table + ledger + timers + magic-link
auth are built and tested (53 tests). Run by LaunchAgent `com.chris.felt` on :18091; the server
also serves the built PWA. Redeploy: rsync `~/felt` → `mac-mini:/Users/chris/apps/felt/app/` then
`launchctl kickstart -k gui/$(id -u)/com.chris.felt` (rebuild `@felt/web` first if the web changed).

Next: Postgres persistence + boot recovery, real magic-link email (Resend key), and the reworked
responsive UI (desktop oval / mobile stacked). Phase 2: antes/straddles, run-it-twice, insurance,
rebuys, table-config screen.

## Context graph
- **Domain:** ventures / side-project · **Tier:** 2
- Up → `~/context/INDEX.md` · hosting → `~/context/stack.md`
