#!/usr/bin/env bash
# DEV database size report and fixture audit purge (#1534). Only .github/workflows/dev-database-size.yml runs this,
# after its DEV target, ref, environment-marker and input checks.
# Environment: MODE (size-report or purge), FULL_REPORT, APPLY (true or false), SUPABASE_PROJECT_REF,
# SUPABASE_ACCESS_TOKEN, PGPASSWORD, GITHUB_STEP_SUMMARY and RUNNER_TEMP.
# Limits and thresholds come from config/dev/database-size.json. Output is counts and sizes only.
set -euo pipefail

: "${MODE:?}" "${FULL_REPORT:?}" "${APPLY:?}" "${SUPABASE_PROJECT_REF:?}"
: "${SUPABASE_ACCESS_TOKEN:?}" "${PGPASSWORD:?}" "${GITHUB_STEP_SUMMARY:?}" "${RUNNER_TEMP:?}"
helper=scripts/deploy/dev-database-size.cjs
out="$RUNNER_TEMP/dev-database-size.jsonl"
: > "$out"

stop() {
  printf 'DEV_DATABASE_SIZE=UNREADABLE reason=%s\n' "$1" | tee -a "$GITHUB_STEP_SUMMARY"
  exit 1
}
conf() { node "$helper" config "$1"; }
emit() { printf '%s\n' "$1" >> "$out"; }
field() { jq -er "$1" <<< "$2"; }

management() {
  printf 'Authorization: Bearer %s\n' "$SUPABASE_ACCESS_TOKEN" |
    curl --fail --silent --max-time 20 --header @- "https://api.supabase.com/v1/projects/$SUPABASE_PROJECT_REF/$1"
}

pooler="$(management config/database/pooler 2>/dev/null | node scripts/utils/supabase-pooler.js primary)" || stop pooler
ca_file=config/certs/supabase-prod-ca-2021.crt
printf '700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7  %s\n' "$ca_file" |
  sha256sum --check --status 2>/dev/null || stop ca
export PGHOST="$pooler" PGPORT=5432 PGDATABASE=postgres PGUSER="postgres.$SUPABASE_PROJECT_REF" \
  PGSSLMODE=verify-full PGSSLROOTCERT="$ca_file" PGGSSENCMODE=disable PGCONNECT_TIMEOUT=8 PGAPPNAME=dev-database-size

# Each SQL file sets statement_timeout to stmt and client_connection_check_interval, so the server stops a statement
# by itself before this client limit, and cancels it within seconds if the client is killed.
sql() {
  local seconds="$1"
  shift
  timeout --kill-after=10s "$((seconds + 60))s" psql -X -w -A -q -t -v ON_ERROR_STOP=1 -v "stmt=${seconds}s" "$@" 2>/dev/null
}

# Disk usage from the provider's metrics endpoint (HTTP Basic, service_role and a secret API key).
# https://supabase.com/docs/guides/telemetry/metrics
# The key is read and masked here, outside any command substitution, so the runner sees the mask commands.
metrics_auth=unreadable
key="$(management 'api-keys?reveal=true' 2>/dev/null | jq -er '
  ([.[] | select(.type == "secret") | .api_key] + [.[] | select(.name == "service_role") | .api_key])
  | map(select(type == "string" and length > 0)) | first' 2>/dev/null)" || key=''
if [[ -n "$key" ]]; then
  printf '::add-mask::%s\n' "$key"
  metrics_auth="$(printf 'service_role:%s' "$key" | base64 -w0)"
  printf '::add-mask::%s\n' "$metrics_auth"
fi
unset key
disk() {
  local metrics="$RUNNER_TEMP/metrics.txt"
  : > "$metrics"
  if [[ "$metrics_auth" != unreadable ]]; then
    printf 'Authorization: Basic %s\n' "$metrics_auth" |
      curl --fail --silent --max-time 20 --header @- \
        "https://$SUPABASE_PROJECT_REF.supabase.co/customer/v1/privileged/metrics" > "$metrics" 2>/dev/null ||
      : > "$metrics"
  fi
  node "$helper" disk "$metrics"
}

report() {
  sql "$(conf report.statementSeconds)" -v "full=$1" -v "growth_since=$(conf growthSince)" \
    -f scripts/deploy/dev-database-size-report.sql >> "$out" || stop catalog-query
  emit "$(disk)"
  local status=0
  node "$helper" report "$out" > "$RUNNER_TEMP/size.md" || status=$?
  tee -a "$GITHUB_STEP_SUMMARY" < "$RUNNER_TEMP/size.md"
  return "$status"
}

if [[ "$MODE" == size-report ]]; then
  report "$FULL_REPORT"
  exit
fi

# Preview always uses a read-only snapshot. Apply repeats the plan under locks after admitting its disk and WAL budget.
emit "{\"section\":\"purge\",\"apply\":$APPLY}"
plan_args=(-v "row_overhead=$(conf purge.copyRowOverheadBytes)" -v "leaf_overhead=$(conf purge.copyLeafOverheadBytes)")
purge_sql=scripts/deploy/dev-database-purge-preview.sql
preview="$(sql "$(conf purge.previewStatementSeconds)" -v apply=false "${plan_args[@]}" -f "$purge_sql")" || stop preview
emit "$preview"
budgets="$(node "$helper" reserve "$preview")" || stop rewrite-reserve
reserve="$(field .reserve_bytes "$budgets")" || stop rewrite-reserve
disk_line="$(disk)"
emit "$disk_line"
status=0
headroom="$(node "$helper" headroom "$disk_line" "$reserve")" || status=$?
emit "$headroom"

if ((status != 0)); then
  free="$(jq -r '.free_bytes // empty' <<< "$headroom")"
  emit "{\"section\":\"stop\",\"reason\":\"low-disk-headroom\"${free:+,\"free_bytes\":$free}}"
elif [[ "$APPLY" == true && "$(field .matched "$preview")" != 0 ]]; then
  if result="$(sql "$(conf purge.rewriteStatementSeconds)" -v apply=true "${plan_args[@]}" \
      -v "cutoff=$(field .cutoff_epoch "$preview")" -v "copy_limit=$(field .copy_bytes "$preview")" \
      -v "wal_bytes=$(field .wal_bytes "$preview")" -v "wal_insert_bytes=$(field .wal_insert_bytes "$preview")" \
      -v "wal_limit=$(field .wal_limit "$budgets")" -v "batch_rows=$(conf purge.rewriteBatchRows)" \
      -v "batch_payload_limit=$(conf purge.rewriteBatchPayloadBytes)" -f "$purge_sql")"; then
    emit "$result"
  else
    emit '{"section":"stop","reason":"rewrite-failed"}'
  fi
fi

status=0
node "$helper" purge "$out" > "$RUNNER_TEMP/purge.md" || status=$?
tee -a "$GITHUB_STEP_SUMMARY" < "$RUNNER_TEMP/purge.md"
: > "$out"
if [[ "$APPLY" == true ]] && ((status == 0)); then
  report false
else
  report false || :
  exit "$status"
fi
