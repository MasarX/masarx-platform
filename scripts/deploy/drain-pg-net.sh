#!/usr/bin/env bash
set -euo pipefail

# The pg_net retirement migration refuses to run while the old transport still holds receipts.
# A target that skipped the cutover release writes one each minute until the cutover is applied,
# so apply everything before the retirement, let the last request land, then expire the receipts.
# The retirement also compares the webhook follow-up receipt with the executor plan, so drop the
# partitions that retention has moved away since that receipt was written.
mode=${1:-}
cli=${2:-}
output=${3:-}

refuse() {
  printf '::error::pg_net drain %s\n' "$1" >&2
  exit 1
}

case "$mode" in
  check) ;;
  drain) [[ -n "$cli" && -n "$output" ]] || refuse 'needs the CLI and the push log.' ;;
  *) refuse 'needs the check or drain mode.' ;;
esac
shopt -s nullglob
retirement=(supabase/migrations/*_retire_pg_net_extension_v1.sql)
[[ ${#retirement[@]} == 1 && -n "${SUPABASE_DB_PASSWORD:-}" ]] || refuse 'could not find its migration or target.'
version=${retirement[0]##*/}
version=${version%%_*}
pooler="$(node scripts/utils/supabase-pooler.js linked)" || refuse 'could not verify the linked target.'
ca_file=config/certs/supabase-prod-ca-2021.crt
printf '700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7  %s\n' "$ca_file" |
  sha256sum --check --status 2>/dev/null || refuse 'could not verify the database CA.'

target_psql() {
  PGHOST="$pooler" PGPORT=5432 PGDATABASE=postgres PGUSER="postgres.$SUPABASE_PROJECT_REF" \
    PGPASSWORD="$SUPABASE_DB_PASSWORD" PGSSLMODE=verify-full PGSSLROOTCERT="$ca_file" \
    PGGSSENCMODE=disable PGCONNECT_TIMEOUT=8 \
    timeout 60s psql -X -w -A -q -t -v ON_ERROR_STOP=1 -v "retirement=$version" 2>/dev/null
}

# Prints "none" when there is nothing to drain, otherwise "<clear> <counts>".
read_status() {
  target_psql <<'SQL'
BEGIN READ ONLY;
SELECT to_regclass('supabase_migrations.schema_migrations') IS NOT NULL
  AND to_regclass('net._http_response') IS NOT NULL AS legacy \gset
\if :legacy
SELECT EXISTS (SELECT FROM supabase_migrations.schema_migrations)
  AND NOT EXISTS (SELECT FROM supabase_migrations.schema_migrations WHERE version = :'retirement') AS legacy \gset
\endif
\if :legacy
\i scripts/deploy/pg-net-drain-status.sql
\echo :pg_net_drain_clear :pg_net_drain_report
\else
\echo none
\endif
COMMIT;
SQL
}

status="$(read_status)" || refuse 'could not read the target.'
printf 'pg_net_drain=%s\n' "$status"
[[ "$status" != none ]] || exit 0

if [[ "$mode" == check ]]; then
  # Unread results belong to a caller, so expiring them needs a person. Stop before the push starts.
  [[ "$status" == *'"unsettled_jobs": 0'* ]] || refuse 'found outbound jobs still waiting for a legacy result.'
  receipt="$(target_psql <<'SQL'
BEGIN READ ONLY;
\i scripts/deploy/webhook-receipt-delta.sql
COMMIT;
SQL
)" || refuse 'could not read the webhook follow-up receipt.'
  printf '%s\n' "$receipt"
  [[ "$receipt" == 'webhook_receipt ok=t '* ]] || refuse 'found a webhook follow-up receipt that partition retention does not explain.'
  exit 0
fi

export NO_COLOR=1
held="$(mktemp -d)"
restore() {
  local files=("$held"/*.sql)
  (( ${#files[@]} == 0 )) || mv "${files[@]}" supabase/migrations/
}
# The next push reads its own errors from the shared log, so hand over only this push's progress.
trap 'grep "^Applying migration " "$held/push.log" >> "$output" || true
  rm -f "$held/push.log"; restore; rmdir "$held"' EXIT
for file in supabase/migrations/*.sql; do
  prefix=${file##*/}
  [[ "${prefix%%_*}" < "$version" ]] || mv "$file" "$held/"
done
"$cli" db push --linked --yes 2>&1 | tee "$held/push.log" ||
  bash scripts/deploy/supabase-db-push.sh "$cli" "$held/push.log" "${PIPESTATUS[@]}" 2>&1 | tee -a "$held/push.log"
restore

# A request can still be in flight when its writer stops. Its timeout is 10 seconds, so require
# two clear reads that are further apart than that.
clear=0
for _ in {1..12}; do
  sleep "${PG_NET_DRAIN_INTERVAL:-15}"
  target_psql >/dev/null <<'SQL' || refuse 'could not expire the settled receipts.'
BEGIN;
SET LOCAL statement_timeout = '30s';
\i scripts/deploy/pg-net-drain-status.sql
SELECT :'pg_net_drain_report'::jsonb->>'unsettled_jobs' = '0' AS settled \gset
\if :settled
SELECT public.purge_log_retention_v1('[{"rel":"net._http_response","ts":"created","keep":"0 seconds"}]'::jsonb);
\endif
COMMIT;
SQL
  status="$(read_status)" || refuse 'could not read the target.'
  printf 'pg_net_drain=%s\n' "$status"
  if [[ "$status" == t\ * ]]; then
    clear=$((clear + 1))
    (( clear >= 2 )) || continue
    receipt="$(target_psql <<< '\i scripts/deploy/prune-webhook-receipt.sql')" ||
      refuse 'could not re-seal the webhook follow-up receipt.'
    printf '%s\n' "$receipt"
    [[ "$receipt" == 'webhook_receipt ok=t '* ]] ||
      refuse 'found a webhook follow-up receipt that partition retention does not explain.'
    exit 0
  else
    clear=0
  fi
done
refuse 'did not finish. The retirement migration was not started.'
