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

# Run "$@", killing its whole process group if it runs longer than N seconds.
# macOS has no `timeout`, and a LaunchAgent has no job control, so we use perl:
# the child starts its own process group (setpgrp) and the alarm handler signals
# the group so all descendants (pnpm → drizzle-kit → node) die. Returns the
# command's exit code, or 124 on timeout.
run_with_timeout() {
  local secs=$1; shift
  perl -e '
    my $t = shift @ARGV;
    my $pid = fork();
    die "fork failed" unless defined $pid;
    if ($pid == 0) { setpgrp(0,0); exec @ARGV or exit 127; }
    $SIG{ALRM} = sub { kill("TERM", -$pid); sleep 2; kill("KILL", -$pid); exit 124; };
    alarm $t;
    waitpid($pid, 0);
    exit($? >> 8);
  ' "$secs" "$@"
}

# Apply any pending DB migrations before starting. A rsync+kickstart deploy does
# NOT run migrations on its own, so doing it here keeps a schema change from ever
# shipping ahead of its migration (which once left the server unable to load its
# tables). No-op when nothing is pending; skipped entirely without Postgres.
#
# Bounded to 45s: if the DB is unreachable/wedged (e.g. Docker Desktop hung),
# drizzle-kit would otherwise hang FOREVER and the server would never boot. On a
# timeout/failure we log and start anyway — /healthz and the app shell don't need
# the DB, so the service degrades instead of vanishing (a no-schema-change deploy
# is unaffected; a genuinely pending migration just retries on the next boot).
if [ -n "$DATABASE_URL" ]; then
  run_with_timeout 45 /opt/homebrew/bin/pnpm --filter @kig/server db:migrate \
    || echo "kig: db:migrate failed or timed out — starting anyway"
fi

exec /opt/homebrew/bin/pnpm --filter @kig/server start
