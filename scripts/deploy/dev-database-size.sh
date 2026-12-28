#!/usr/bin/env bash
# DEV database size report and fixture audit purge (#1534). Only .github/workflows/scheduled-security-health.yml runs this,
# after its DEV target, ref, environment-marker and input checks.
# Environment: MODE (size-report or purge), FULL_REPORT, APPLY (true or false), SUPABASE_PROJECT_REF,
# SUPABASE_ACCESS_TOKEN, PGPASSWORD, GITHUB_STEP_SUMMARY and RUNNER_TEMP.
# Apply also needs PREVIEW_TOKEN and GITHUB_RUN_ID.
# Limits and thresholds come from config/dev/database-size.json. Output is counts and sizes only.
set -euo pipefail

: "${MODE:?}" "${FULL_REPORT:?}" "${APPLY:?}" "${SUPABASE_PROJECT_REF:?}"
: "${SUPABASE_ACCESS_TOKEN:?}" "${PGPASSWORD:?}" "${GITHUB_STEP_SUMMARY:?}" "${RUNNER_TEMP:?}"
helper=scripts/deploy/dev-database-size.cjs
disk() {
  local metrics="$RUNNER_TEMP/metrics.txt"
  : > "$metrics"
  if [[ "${DEV_PURGE_METRICS_AUTH:-unreadable}" != unreadable ]]; then
    printf 'Authorization: Basic %s\n' "${DEV_PURGE_METRICS_AUTH:-unreadable}" |
      curl --fail --silent --max-time 20 --header @- \
        "https://$SUPABASE_PROJECT_REF.supabase.co/customer/v1/privileged/metrics" > "$metrics" 2>/dev/null ||
      : > "$metrics"
  fi
  node "$helper" disk "$metrics" "$MODE"
}

# psql calls this read-only entry point from inside the guarded transaction. It reuses the
# already masked credential and returns just one number, never a DSN, token or row value.
if [[ "${1:-}" == disk-headroom ]]; then
  snapshot="$(node "$helper" headroom "$(disk)" 0)" || :
  jq -er '.free_bytes // -1' <<< "$snapshot"
  exit
fi

out="$RUNNER_TEMP/dev-database-size.jsonl"
: > "$out"
stop() {
  printf 'DEV_DATABASE_SIZE=UNREADABLE reason=%s\n' "$1" | tee -a "$GITHUB_STEP_SUMMARY"
  exit 1
}
conf() { node "$helper" config "$1"; }
emit() { printf '%s\n' "$1" >> "$out"; }
field() { jq -er "$1" <<< "$2"; }

if [[ "$APPLY" == true ]]; then
  [[ "${GITHUB_RUN_ID:-}" =~ ^[1-9][0-9]{0,17}$ && "${PREVIEW_TOKEN:-}" =~ ^[0-9]{1,12}\.[a-f0-9]{64}$ ]] ||
    stop purge-run-or-preview-token
fi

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
DEV_PURGE_METRICS_AUTH=unreadable
key="$(management 'api-keys?reveal=true' 2>/dev/null | jq -er '
  ([.[] | select(.type == "secret") | .api_key] + [.[] | select(.name == "service_role") | .api_key])
  | map(select(type == "string" and length > 0)) | first' 2>/dev/null)" || key=''
if [[ -n "$key" ]]; then
  printf '::add-mask::%s\n' "$key"
  DEV_PURGE_METRICS_AUTH="$(printf 'service_role:%s' "$key" | base64 -w0)"
  printf '::add-mask::%s\n' "$DEV_PURGE_METRICS_AUTH"
fi
unset key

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

read_receipt() {
  sql "$(conf report.statementSeconds)" -v "run_id=$GITHUB_RUN_ID" -f scripts/deploy/dev-database-purge-receipt.sql
}
if [[ "$APPLY" == true ]]; then
  receipt="$(read_receipt)" || stop purge-receipt-query
  if [[ -n "$receipt" ]]; then
    emit "$receipt"
    node "$helper" receipt "$out" | tee -a "$GITHUB_STEP_SUMMARY"
    : > "$out"
    report false
    exit
  fi
fi

# Before the read-only plan, leave room for its bounded executor spill.
emit "{\"section\":\"purge\",\"apply\":$APPLY}"
spill_bytes="$(conf purge.spillBytes)"
cushion_bytes="$(conf purge.reserveBytes)"
if ! planning_headroom="$(node "$helper" headroom "$(disk)" "$((spill_bytes + cushion_bytes))")"; then
  emit "$planning_headroom"
  emit '{"section":"stop","reason":"low-disk-headroom-before-preview"}'
  node "$helper" purge "$out" | tee -a "$GITHUB_STEP_SUMMARY"
  exit 1
fi
plan_args=(-v "row_overhead=$(conf purge.copyRowOverheadBytes)" -v "leaf_overhead=$(conf purge.copyLeafOverheadBytes)"
  -v "phase_limit=$(conf purge.maxPhaseReadings)"
  -v "scope_rows=$(conf purge.scopeRows)" -v "max_leaves=$(conf purge.maxLeaves)"
  -v "work_mem=$(conf purge.workMemKiB)kB" -v "maintenance_work_mem=$(conf purge.maintenanceWorkMemKiB)kB"
  -v "spill_limit=$((spill_bytes / 1024))kB" -v "batch_rows=$(conf purge.rewriteBatchRows)"
  -v "batch_payload_limit=$(conf purge.rewriteBatchPayloadBytes)")
if [[ "$APPLY" == true ]]; then
  plan_args+=(-v "cutoff=${PREVIEW_TOKEN%%.*}")
fi
purge_sql=scripts/deploy/dev-database-purge-preview.sql
if ! preview="$(sql "$(conf purge.previewStatementSeconds)" -v apply=false "${plan_args[@]}" -f "$purge_sql")"; then
  [[ -z "$preview" ]] || emit "$preview"
  emit '{"section":"stop","reason":"preview-failed"}'
  node "$helper" purge "$out" | tee -a "$GITHUB_STEP_SUMMARY"
  exit 1
fi
emit "$preview"
budgets="$(node "$helper" reserve "$preview")" || stop rewrite-reserve
reserve="$(field .reserve_bytes "$budgets")" || stop rewrite-reserve
disk_line="$(disk)"
emit "$disk_line"
status=0
headroom="$(node "$helper" headroom "$disk_line" "$reserve")" || status=$?
emit "$headroom"

if [[ "$APPLY" == true && "$PREVIEW_TOKEN" != "$(field .cutoff_epoch "$preview").$(field .plan_id "$preview")" ]]; then
  emit '{"section":"stop","reason":"rewrite-plan-changed"}'
elif ((status != 0)); then
  free="$(jq -r '.free_bytes // empty' <<< "$headroom")"
  emit "{\"section\":\"stop\",\"reason\":\"low-disk-headroom\"${free:+,\"free_bytes\":$free}}"
elif [[ "$APPLY" == true && "$(field .matched "$preview")" != 0 ]]; then
  leaf_script="$(mktemp "$RUNNER_TEMP/purge-leaves.XXXXXX")"
  batch_script="$(mktemp "$RUNNER_TEMP/purge-batches.XXXXXX")"
  trap 'rm -f -- "$leaf_script" "$batch_script"' EXIT
  export DEV_PURGE_METRICS_AUTH
  failed=false
  if ! result="$(sql "$(conf purge.rewriteStatementSeconds)" -v apply=true "${plan_args[@]}" \
      -v "expected_plan=$(field .plan_id "$preview")" -v "run_id=$GITHUB_RUN_ID" \
      -v "copy_limit=$(field .copy_limit "$budgets")" \
      -v "wal_bytes=$(field .wal_bytes "$preview")" -v "wal_insert_bytes=$(field .wal_insert_bytes "$preview")" \
      -v "wal_limit=$(field .wal_limit "$budgets")" -v "spill_bytes=$spill_bytes" \
      -v "cushion_bytes=$cushion_bytes" -v "leaf_script=$leaf_script" -v "batch_script=$batch_script" -f "$purge_sql")"; then
    failed=true
  fi
  [[ -z "$result" ]] || emit "$result"
  if receipt="$(read_receipt)" && [[ -n "$receipt" ]]; then
    emit "$receipt"
  elif [[ "$failed" == true ]]; then
    emit '{"section":"stop","reason":"rewrite-failed"}'
  else
    emit "{\"section\":\"stop\",\"reason\":\"rewrite-receipt-unconfirmed\",\"run_id\":$GITHUB_RUN_ID}"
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
