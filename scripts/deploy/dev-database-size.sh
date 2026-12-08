#!/usr/bin/env bash
# DEV database size report and fixture audit purge (#1534). Only .github/workflows/dev-database-size.yml runs this,
# after its DEV target, ref, environment-marker and input checks.
# Environment: MODE (size-report or purge), FULL_REPORT, APPLY, VACUUM_FULL (true or false), SUPABASE_PROJECT_REF,
# SUPABASE_ACCESS_TOKEN, PGPASSWORD, GITHUB_STEP_SUMMARY and RUNNER_TEMP.
# Limits and thresholds come from config/dev/database-size.json. Output is counts and sizes only.
set -euo pipefail

: "${MODE:?}" "${FULL_REPORT:?}" "${APPLY:?}" "${VACUUM_FULL:?}" "${SUPABASE_PROJECT_REF:?}"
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

# Records the disk figure and headroom below the provider's read-only mark. Returns 0 only with enough headroom.
check_headroom() {
  local line result status=0
  line="$(disk)"
  emit "$line"
  result="$(node "$helper" headroom "$line" "$1")" || status=$?
  emit "$result"
  last_headroom="$result"
  return "$status"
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

# Purge. The preview is read-only; deletion and VACUUM need apply=true.
emit "{\"section\":\"purge\",\"apply\":$APPLY}"
preview="$(sql "$(conf purge.previewStatementSeconds)" -f scripts/deploy/dev-database-purge-preview.sql)" || stop preview
emit "$preview"
cutoff="$(field .cutoff_epoch "$preview")" || stop preview
reserve="$(node "$helper" reserve "$preview")" || stop preview
batch="$(conf purge.batchRows)"
max_batches="$(conf purge.maxBatches)"
window="$(($(conf purge.windowHours) * 3600))"
batch_seconds="$(conf purge.batchStatementSeconds)"
batches=0
halted=''

halt() {
  local free
  free="$(jq -r '.free_bytes // empty' <<< "${last_headroom:-null}" 2>/dev/null)" || free=''
  emit "{\"section\":\"stop\",\"reason\":\"$1\"${free:+,\"free_bytes\":$free}}"
  halted=1
}

# Summarizes the purge, then reads the size back. Only a stop fails the run here; the daily check owns the thresholds.
summary() {
  local status=0
  node "$helper" purge "$out" > "$RUNNER_TEMP/purge.md" || status=$?
  tee -a "$GITHUB_STEP_SUMMARY" < "$RUNNER_TEMP/purge.md"
  : > "$out"
  report false || :
  exit "$status"
}

# Deleting writes WAL, so every batch needs room below the mark for the WAL still allowed before a checkpoint
# (max_wal_size less the WAL on disk) plus the configured reserve. At or near the mark this always stops.
if ! check_headroom "$reserve"; then
  halt low-disk-headroom
fi
[[ "$APPLY" == true && -z "$halted" ]] || summary

run_batch() {
  local line
  ((batches < max_batches)) || { halt max-batches; return 1; }
  line="$(sql "$batch_seconds" -v "cutoff=$cutoff" -v "batch=$batch" "$@" \
    -f scripts/deploy/dev-database-purge-batch.sql)" || { halt batch-failed; return 1; }
  emit "$line"
  batches=$((batches + 1))
  check_headroom "$reserve" || { halt low-disk-headroom; return 1; }
  [[ "$(field .full "$line")" == true ]]
}

oldest="$(jq -r '.oldest_epoch // empty' <<< "$preview")"
if [[ -n "$oldest" ]]; then
  for ((start = oldest - oldest % 86400; start < cutoff; start += window)); do
    [[ -z "$halted" ]] || break
    while [[ -z "$halted" ]] && run_batch -v identity=false -v "window_start=$start" -v "window_end=$((start + window))"; do :; done
  done
fi
# The identity rows define the scope, so they go last: senders and webhook sources, then clients, then tenants.
for table in senders webhook_sources clients organizations; do
  while [[ -z "$halted" ]] && run_batch -v identity=true -v "identity_table=$table"; do :; done
done
[[ -z "$halted" ]] || summary

target="$(conf targetBytes)"
vacuum() {
  local relation="$1" full="$2" seconds="$3" line
  [[ "$relation" =~ ^public\.audit_table_changes_[a-z0-9_]+$ ]] || { halt invalid-relation; return 1; }
  line="$(sql "$seconds" -v "relation=$relation" -v "full=$full" -f scripts/deploy/dev-database-purge-vacuum.sql)" || {
    emit "{\"section\":\"note\",\"reason\":\"vacuum-failed full=$full\",\"relation\":\"$relation\"}"
    return 1
  }
  while IFS= read -r part; do [[ -n "$part" ]] && emit "$part"; done <<< "$line"
  database_bytes="$(jq -sr 'map(select(.phase == "after")) | last | .database_bytes' <<< "$line")"
  relation_bytes="$(jq -sr 'map(select(.phase == "after")) | last | .bytes' <<< "$line")"
}

# Plain VACUUM first on every leaf. It does not block writes and marks the deleted space reusable.
mapfile -t leaves < <(jq -r '.leaves[]?.relation' <<< "$preview")
declare -A leaf_bytes=()
database_bytes="$(field .database_bytes "$preview")"
for leaf in "${leaves[@]}"; do
  if vacuum "$leaf" false "$(conf purge.vacuumStatementSeconds)"; then leaf_bytes[$leaf]="$relation_bytes"; fi
done

# VACUUM FULL returns the space to the disk, one leaf at a time with the current month's leaf last, and only while
# the measured size is still above the target and the leaf's copy plus the WAL reserve fits below the read-only mark.
# The rewrite is WAL-logged and the old files are released only at commit, so it needs both.
if ((database_bytes <= target)); then
  emit '{"section":"note","reason":"vacuum-full-not-needed"}'
elif [[ "$VACUUM_FULL" != true ]]; then
  emit '{"section":"note","reason":"vacuum-full-not-requested"}'
else
  for leaf in "${leaves[@]}"; do
    ((database_bytes > target)) || break
    bytes="${leaf_bytes[$leaf]:-}"
    [[ -n "$bytes" ]] || continue
    if ! check_headroom "$((bytes + reserve))"; then
      emit "{\"section\":\"note\",\"reason\":\"vacuum-full-skipped-low-disk\",\"relation\":\"$leaf\"}"
      continue
    fi
    seconds=$(((bytes + $(conf purge.vacuumFullBytesPerSecond) - 1) / $(conf purge.vacuumFullBytesPerSecond)))
    ((seconds >= $(conf purge.vacuumFullMinSeconds))) || seconds="$(conf purge.vacuumFullMinSeconds)"
    ((seconds <= $(conf purge.vacuumFullMaxSeconds))) || seconds="$(conf purge.vacuumFullMaxSeconds)"
    vacuum "$leaf" true "$seconds" || break
  done
fi
summary
