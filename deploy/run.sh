#!/bin/zsh
# LaunchAgent entrypoint for Kig on the Mac Mini. Runs the Node server (which also
# serves the built PWA) on 127.0.0.1:18091; shared Caddy reverse-proxies to it.
# Persistence is Postgres (DATABASE_URL comes from kig.env below); ConsoleMailer
# logs magic links to kig.log unless RESEND_API_KEY is set.
export PATH="/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
# Mini has pnpm 10 (Homebrew); repo pins 9 — relax the strict version check.
export npm_config_package_manager_strict=false
cd /Users/chris/apps/kig/app || exit 1

export PORT=18091
export HOST=127.0.0.1
export NODE_ENV=production
export PUBLIC_ORIGIN="https://kig.leveragedxlabs.com"
export SERVER_ORIGIN="https://kig.leveragedxlabs.com"

# Secrets + DATABASE_URL live OUTSIDE the repo in this Mini-only file so they're
# never committed or rsynced over: DATABASE_URL, APP_PASSWORD, SESSION_SECRET,
# RESEND_API_KEY, ... (a stale DATABASE_URL also sits in the app's .env — kig.env
# is the source of truth and, being exported first, wins over any dotenv load).
[ -f /Users/chris/apps/kig/kig.env ] && source /Users/chris/apps/kig/kig.env

# Apply any pending DB migrations before starting. A rsync+kickstart deploy does
# NOT run migrations on its own, so doing it here keeps a schema change from ever
# shipping ahead of its migration (which once left the server unable to load its
# tables). No-op when nothing is pending; skipped entirely without Postgres.
if [ -n "$DATABASE_URL" ]; then
  /opt/homebrew/bin/pnpm --filter @kig/server db:migrate || echo "kig: db:migrate failed — starting anyway"
fi

exec /opt/homebrew/bin/pnpm --filter @kig/server start
