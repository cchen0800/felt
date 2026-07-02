#!/bin/zsh
# LaunchAgent entrypoint for Felt on the Mac Mini. Runs the Node server (which
# also serves the built PWA) on 127.0.0.1:18091; shared Caddy reverse-proxies to it.
# In-memory for now (no Postgres); ConsoleMailer logs magic links to kig.log.
export PATH="/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
# Mini has pnpm 10 (Homebrew); repo pins 9 — relax the strict version check.
export npm_config_package_manager_strict=false
cd /Users/chris/apps/kig/app || exit 1

export PORT=18091
export HOST=127.0.0.1
export NODE_ENV=production
export PUBLIC_ORIGIN="https://kig.leveragedxlabs.com"
export SERVER_ORIGIN="https://kig.leveragedxlabs.com"
# export DATABASE_URL=...       # set once Postgres + persistence are wired
# export RESEND_API_KEY=...     # set for real login emails (else links go to kig.log)

# Secrets (APP_PASSWORD, SESSION_SECRET, RESEND_API_KEY, ...) live OUTSIDE the
# repo in this Mini-only file so they're never committed or rsynced over.
[ -f /Users/chris/apps/kig/kig.env ] && source /Users/chris/apps/kig/kig.env

exec /opt/homebrew/bin/pnpm --filter @kig/server start
