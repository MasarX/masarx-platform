#!/usr/bin/env bash
# Sourced by smoke-migrate.sh only. Keep the stopped source pair private and read-only.
# PG17 generates the Vault key in postgresql-custom, outside PGDATA. Let Docker
# populate the image defaults once, then keep this run's configuration immutable.
start_rehearsal_database() {
  local config_mount="type=volume,source=$db_config,target=/etc/postgresql-custom"
  owns_volume "$db_config"
  if [[ "$1" != initialize ]]; then config_mount+=,volume-nocopy,readonly; fi
  start_database --mount "type=volume,source=$data,target=/var/lib/postgresql/data,volume-nocopy" \
    --mount "$config_mount"
}

replay_preflight() {
  node - "$db" "${psql_args[@]}" <<'JS'
const { execFileSync } = require('node:child_process');
const { checkedReplayData } = require('./scripts/ci-hosted/database-replay.cjs');
const { failureClass } = require('./scripts/ci-hosted/diagnostics.cjs');
let stage;
const admin = sql => {
  stage = sql === 'SHOW data_directory' ? 'directory' : 'inventory';
  return execFileSync('docker', ['exec', ...process.argv.slice(2), sql],
    { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
};
checkedReplayData(admin).then(relative => process.stdout.write(relative)).catch(error => {
  const state = /^(?:ERROR|FATAL|PANIC):[ \t]+([A-Z0-9]{5})$/m.exec(error.stderr)?.[1];
  const reason = state ? 'SQLSTATE ' + state : failureClass(error);
  console.error(`Replay preflight refused at ${stage} (${reason})`);
  process.exitCode = 1;
});
JS
}

restore_pair() {
  local volume restored_directory
  new_volume data
  new_volume bundles
  for volume in "$source_data" "$source_bundles" "$data" "$bundles"; do owns_volume "$volume"; done
  docker run --rm --network none --pull never --user 0 --entrypoint /bin/sh \
    --mount "type=volume,src=$source_data,dst=/database,volume-nocopy,readonly" \
    --mount "type=volume,src=$source_bundles,dst=/bundle,volume-nocopy,readonly" \
    --mount "type=volume,src=$data,dst=/restore,volume-nocopy" \
    --mount "type=volume,src=$bundles,dst=/releases,volume-nocopy" \
    "$database_image" -ec "$cluster_check"'
      test -z "$(ls -A /restore)"
      test -z "$(ls -A /releases)"
      cp -a /database/. /restore/
      cp -a /bundle/. /releases/
    ' recovery "$relative_data"
  start_rehearsal_database restore
  [[ "$identifier" == "$MASARX_PG_SYSTEM_IDENTIFIER" ]]
  restored_directory="$(replay_preflight)"
  [[ "$restored_directory" == "$relative_data" ]]
}

# Compare every row, including ordinal, digest, receipt and cron definitions. Keep rows off stdout.
sealed_state() {
  db_query "SELECT row_to_json(l) FROM masarx_dev_slot.migration_ledger l ORDER BY ordinal;
    SELECT row_to_json(r) FROM masarx_dev_slot.releases r ORDER BY commit_sha;
    SELECT row_to_json(j) FROM cron.job j ORDER BY jobid;" | sha256sum
}

cron_file_state() {
  db_query "SELECT coalesce((SELECT setting FROM pg_file_settings WHERE name = 'cron.launch_active_jobs'
    AND sourcefile LIKE '%/postgresql.auto.conf' ORDER BY seqno DESC LIMIT 1), 'unset')"
}

verify_pair() {
  local proof current
  current="$(sealed_state)"
  [[ "$current" == "$seal" ]]
  [[ "$(cron_file_state)" == "$prior_cron" ]]
  [[ "$(db_query "SELECT i.slot_id = '$MASARX_SLOT_ID' AND i.system_identifier = '$MASARX_PG_SYSTEM_IDENTIFIER'
    AND s.current_commit = '$sha' AND s.in_progress IS NULL
    AND (SELECT token FROM masarx_dev_slot.recovery_sentinel) = '$sentinel'
    AND to_regnamespace('recovery_rehearsal') IS NULL
    AND NOT EXISTS (SELECT FROM masarx_dev_slot.cron_pause)
    AND current_setting('cron.launch_active_jobs') = 'on'
    AND (SELECT array_agg(version ORDER BY ordinal) FROM masarx_dev_slot.migration_ledger)
      = (SELECT array_agg(version::text ORDER BY version COLLATE \"C\") FROM supabase_migrations.schema_migrations)
    FROM masarx_dev_slot.identity i CROSS JOIN masarx_dev_slot.state s")" == t ]]
  proof="$(PGPASSWORD="$proof_password" docker run --rm --network "$network" -e PGPASSWORD "$image" \
    psql -XAtqw -v ON_ERROR_STOP=1 -h db -U masarx_dev_proof -d postgres -c \
    "SELECT slot_id FROM masarx_dev_slot.identity WHERE current_user = 'masarx_dev_proof'
     AND has_function_privilege('masarx_dev_slot.start_workflow_run(uuid,jsonb)', 'EXECUTE')
     AND NOT has_table_privilege('masarx_dev_slot.state', 'UPDATE')")"
  [[ "$proof" == "$MASARX_SLOT_ID" ]]
  # Check before any normal replay can provision missing files.
  docker run --rm --network none --mount "type=volume,src=$bundles,dst=/releases,readonly" \
    "$image" diff -qr /app/edge-bundle "/releases/$sha" >/dev/null
}

require_partial() {
  local current
  current="$(sealed_state)"
  [[ "$current" == "$seal" ]]
  [[ "$(db_query "SELECT current_commit = '$sha' AND in_progress = '$sha'
    AND (SELECT launch_setting FROM recovery_rehearsal.partial_apply) = 'off'
    AND (SELECT array_agg(version::text ORDER BY version COLLATE \"C\") FROM supabase_migrations.schema_migrations)
      = (SELECT array_append(array_agg(version ORDER BY ordinal), '99991231000000') FROM masarx_dev_slot.migration_ledger)
    FROM masarx_dev_slot.state")" == t ]]
}

interrupt_apply() {
  local created fixture retry status sessions drained
  local mounts=()
  for fixture in tests/fixtures/migration-recovery/*.sql; do
    [[ -f "$fixture" && ! -L "$fixture" && ! -e "supabase/migrations/${fixture##*/}" ]]
    mounts+=(--mount "type=bind,src=$PWD/$fixture,dst=/app/supabase/migrations/${fixture##*/},readonly")
  done
  created="$(docker create "${migration_args[@]}" --mount "type=volume,src=$bundles,dst=/app/edge-releases" \
    "${mounts[@]}" "$image")"
  interrupted="$created"
  docker start "$interrupted" >/dev/null
  for _ in {1..120}; do
    sessions="$(db_query "SELECT w.pid || ',' || r.pid FROM pg_locks w JOIN pg_stat_activity r
      ON r.pid = ANY(pg_blocking_pids(w.pid)) JOIN pg_stat_activity cli ON cli.pid = w.pid
      WHERE w.locktype = 'advisory' AND NOT w.granted AND r.application_name = 'masarx-migrate'
      AND cli.query LIKE '%pg_advisory_xact_lock(runner_key)%'")"
    if [[ -n "$sessions" ]]; then break; fi
    [[ "$(docker inspect --format '{{.State.Running}}' "$interrupted")" == true ]]
    # observable-polling -- Wait only for the SQL barrier held by the migration runner.
    sleep 1
  done
  [[ "$sessions" =~ ^[0-9]+,[0-9]+$ ]]
  require_partial
  recovery_stage='interrupt and drain'
  docker kill --signal KILL "$interrupted" >/dev/null
  [[ "$(docker wait "$interrupted")" == 137 ]]
  for _ in {1..30}; do
    drained="$(db_query "SELECT NOT EXISTS (SELECT FROM pg_stat_activity WHERE pid IN ($sessions))")"
    if [[ "$drained" == t ]]; then break; fi
    # observable-polling -- Both the runner and the CLI backend must have disconnected.
    sleep 1
  done
  [[ "$drained" == t ]]
  require_partial
  [[ "$(db_query "SELECT current_setting('cron.launch_active_jobs') = 'off' AND NOT restoring
    AND paused_by = '$sha' AND slot_id = '$MASARX_SLOT_ID' FROM masarx_dev_slot.cron_pause")" == t ]]
  printf '%s\n' 'Interrupted pending SQL after a committed change. Apply and cron markers persisted.'
  recovery_stage='retry refusal and cron restoration'
  status=0
  retry="$(docker run "${common[@]}" "$image" 2>&1)" || status=$?
  [[ "$status" == 1 && "$retry" == *'DEV migration refused: Partial or uninitialized migration state refused'* ]]
  require_partial
  [[ "$(db_query 'SHOW cron.launch_active_jobs')" == on ]]
  [[ "$(cron_file_state)" == "$prior_cron" ]]
  [[ "$(db_query 'SELECT count(*) FROM masarx_dev_slot.cron_pause')" == 0 ]]
  printf '%s\n' 'The unmodified runner restored cron and refused the partial database.'
}

rehearse_recovery() {
  local source_data="$data" source_bundles="$bundles" sentinel seal relative_data cluster_check
  recovery_stage='verify and preserve clean candidate'
  sentinel="$(node -p 'crypto.randomUUID()')"
  db_query "CREATE TABLE masarx_dev_slot.recovery_sentinel (token uuid PRIMARY KEY);
    INSERT INTO masarx_dev_slot.recovery_sentinel VALUES ('$sentinel')"
  local prior_cron
  prior_cron="$(cron_file_state)"
  [[ "$prior_cron" == unset || "$prior_cron" == on ]]
  seal="$(sealed_state)"
  verify_pair
  [[ "$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Type}}:{{.Name}}{{end}}{{end}}' "$db")" == "volume:$data" ]]
  relative_data="$(replay_preflight)"
  cluster_check="$(node -p 'require("./scripts/ci-hosted/database-replay.cjs").stoppedClusterCheck')"
  docker stop --signal SIGINT --timeout 60 "$db" >/dev/null
  docker rm -v "$db" >/dev/null
  db=
  printf '%s\n' 'Preserved a clean synthetic database and matching Edge release.'
  recovery_stage='clone clean pair'
  restore_pair
  verify_pair
  recovery_stage='pending SQL barrier'
  interrupt_apply
  docker rm -f -v "$db" >/dev/null
  db=
  recovery_stage='restore clean pair and verify replay'
  restore_pair
  verify_pair
  docker run "${common[@]}" "$image"
  verify_pair
}
