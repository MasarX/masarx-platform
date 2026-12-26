#!/usr/bin/env bash
set -euo pipefail

# A migration that changes many tables deadlocks with DEV's scheduled jobs, which read the same
# tables in another order. Pause the jobs while the migrations apply, then resume exactly those.
# The pause and a resume job commit together, so a lost runner cannot leave the jobs paused.
mode=${1:-}

refuse() {
  printf '::error::DEV scheduled jobs %s\n' "$1" >&2
  exit 1
}

[[ "$mode" == pause || "$mode" == resume ]] || refuse 'need the pause or resume mode.'
[[ "${DEPLOY_ENV:-}" == dev && -n "${SUPABASE_DB_PASSWORD:-}" ]] || refuse 'could not find their target.'
pooler="$(node scripts/utils/supabase-pooler.js linked)" || refuse 'could not verify the linked target.'
ca_file=config/certs/supabase-prod-ca-2021.crt
printf '700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7  %s\n' "$ca_file" |
  sha256sum --check --status 2>/dev/null || refuse 'could not verify the database CA.'

# Logs only where the SQL failed and its error code, never the server's message or the host.
target_psql() {
  PGHOST="$pooler" PGPORT=5432 PGDATABASE=postgres PGUSER="postgres.$SUPABASE_PROJECT_REF" \
    PGPASSWORD="$SUPABASE_DB_PASSWORD" PGSSLMODE=verify-full PGSSLROOTCERT="$ca_file" \
    PGGSSENCMODE=disable PGCONNECT_TIMEOUT=8 \
    timeout 120s psql -X -w -A -q -t -v ON_ERROR_STOP=1 -v VERBOSITY=sqlstate -f "$1" \
    2> >(grep -oE '[a-z-]+\.sql:[0-9]+: ERROR:  [0-9A-Z]{5}$' >&2)
}

if [[ "$mode" == resume ]]; then
  left="$(target_psql scripts/deploy/resume-cron-jobs.sql)" && [[ "$left" == 0 ]] ||
    refuse 'could not be resumed. The dev_apply_resume job retries each minute after its deadline.'
  echo 'DEV scheduled jobs resumed.'
  exit 0
fi

paused="$(target_psql scripts/deploy/pause-cron-jobs.sql)" && [[ "$paused" =~ ^[0-9]+$ ]] || {
  bash "$0" resume || true
  refuse 'could not be paused, or one kept running for a minute. No migration was started.'
}
echo "DEV scheduled jobs paused: $paused."
