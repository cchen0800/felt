# Felt 🃏

Private, casino-grade No-Limit Hold'em for a home game. Chips map to real dollars, but **no money
moves through the app** — Felt tracks who's up/down and settles "who owes whom" at the end
(pay off-app via Venmo/cash). Installable PWA, minimal black UI, self-hosted.

See **[docs/PLAN.md](docs/PLAN.md)** for the full build blueprint.

## Quick start
```bash
pnpm install
cp .env.example .env
pnpm dev        # server (API + WebSocket) on :3000
pnpm dev:web    # web on :5173
```
Open http://localhost:5173 and hit **Send ping** — a green dot + `pong` proves the realtime
pipe end-to-end.

## Layout
```
packages/protocol   shared Zod message schemas + types
packages/engine     pure NLH poker engine (zero I/O) — built test-first
apps/server         Fastify 5 + native ws + Drizzle/Postgres
apps/web            Vite 6 + React 19 PWA
```
