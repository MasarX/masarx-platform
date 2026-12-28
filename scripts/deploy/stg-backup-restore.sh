#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() {
  printf 'Staging backup rehearsal failed: %s\n' "$1" | tee -a "$GITHUB_STEP_SUMMARY" >&2
  exit 1
}

main_train=false
if [[ ${GITHUB_REF:-} == refs/heads/main && ${GITHUB_EVENT_NAME:-} =~ ^(push|workflow_dispatch)$ ]]; then
  main_train=true
fi
[[ ( ${GITHUB_REF:-} == refs/tags/v*-rc.* || $main_train == true ) && ${DEPLOY_TARGET_ENV:-} == stg &&
   ${SUPABASE_PROJECT_REF:-} =~ ^[a-z]{20}$ &&
   ${EXPECTED_SHA:-} =~ ^[a-fA-F0-9]{40}$ &&
   -n ${STG_BACKUP_DB_PASSWORD:-} && ${STG_BACKUP_PASSPHRASE:-} =~ ^[a-fA-F0-9]{64}$ ]] || fail configuration
[[ "$EXPECTED_SHA" == "${GITHUB_SHA:-}" ]] || fail 'commit does not match github.sha'
printf '%s' "${STG_BACKUP_POOLER_HOST:-}" | node scripts/utils/supabase-pooler.js host >/dev/null || fail configuration

archive="$RUNNER_TEMP/stg-backup.tar.gpg"
scratch=$(mktemp -d "$RUNNER_TEMP/stg-rehearsal.XXXXXXXX")
container=''
passed=false
cleanup() {
  if [[ -n $container ]]; then docker rm -fv "$container" >/dev/null 2>&1 || true; fi
  rm -rf -- "$scratch"
  if [[ $passed != true ]]; then rm -f -- "$archive"; fi
}
trap cleanup EXIT

client=$(jq -er '.psql_client_image' config/ci/cloud-pool-db-local.json)
server=$(jq -er '.[] | select(.role == "database") | "public.ecr.aws/\(.image)@\(.digest)"' config/ci/hosted-supabase-images.json)
ca_file=config/certs/supabase-prod-ca-2021.crt
printf '700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7  %s\n' "$ca_file" |
  sha256sum --check --status || fail 'database trust root'

source_db() {
  local transaction_mode="$1"
  shift
  PGPASSWORD="$STG_BACKUP_DB_PASSWORD" docker run --rm -i \
    --mount "type=bind,src=$PWD/$ca_file,dst=/supabase-ca.crt,readonly" \
    --env PGPASSWORD --env "PGHOST=$STG_BACKUP_POOLER_HOST" --env PGPORT=5432 \
    --env "PGUSER=postgres.$SUPABASE_PROJECT_REF" --env PGDATABASE=postgres \
    --env PGSSLMODE=verify-full --env PGSSLROOTCERT=/supabase-ca.crt --env PGGSSENCMODE=disable \
    --env PGCONNECT_TIMEOUT=8 --env "PGOPTIONS=-c default_transaction_read_only=$transaction_mode" \
    "$client" "$@"
}

source_db off psql -Xwq -v ON_ERROR_STOP=1 <<'SQL' >/dev/null 2>&1 || fail 'synthetic fixture provisioning'
BEGIN;
CREATE TABLE qa.staging_restore_probe (id integer PRIMARY KEY, payload text NOT NULL);
REVOKE ALL ON qa.staging_restore_probe FROM PUBLIC, anon, authenticated, service_role;
ALTER TABLE qa.staging_restore_probe ENABLE ROW LEVEL SECURITY;
INSERT INTO qa.staging_restore_probe VALUES (1, 'restore-alpha'), (2, 'restore-beta');
COMMIT;
SQL

# Two rows say little about the rest, so the restored migration history and table protection must match the source too.
# Partitions are left out: scheduled jobs may add one between the dump and this query.
inventory_sql="
  SELECT 'migrations', count(*), md5(string_agg(version, ',' ORDER BY version COLLATE \"C\"))
    FROM supabase_migrations.schema_migrations
  UNION ALL
  SELECT 'tables', count(*), md5(string_agg(entry, ',' ORDER BY entry COLLATE \"C\"))
    FROM (SELECT format('%s.%s:%s:%s:%s', n.nspname, c.relname, c.relrowsecurity, c.relforcerowsecurity,
        (SELECT count(*) FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid)) AS entry
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('public', 'qa') AND c.relkind IN ('r', 'p') AND NOT c.relispartition) protected"

source_db on pg_dump --no-password --format=custom --no-unlogged-table-data --lock-wait-timeout=10s \
  > "$scratch/staging.dump" 2>/dev/null || fail 'logical dump'
[[ -s $scratch/staging.dump ]] || fail 'empty logical dump'
source_db on psql -XwAtq -v ON_ERROR_STOP=1 -c \
  "SELECT format('CREATE ROLE %I NOLOGIN;', rolname) FROM pg_catalog.pg_roles
   WHERE rolname <> 'postgres' AND rolname !~ '^pg_' ORDER BY rolname" \
  > "$scratch/roles.sql" 2>/dev/null || fail 'database role inventory'

source_db on psql -XwAtq -v ON_ERROR_STOP=1 -c "$inventory_sql" \
  > "$scratch/source.inventory" 2>/dev/null || fail 'source inventory'
[[ $(grep -Ec '^(migrations|tables)\|[1-9][0-9]*\|[a-f0-9]{32}$' "$scratch/source.inventory") -eq 2 ]] || fail 'source inventory'

gpg_command=(gpg --batch --yes --pinentry-mode loopback --no-symkey-cache --passphrase-fd 3)
tar -C "$scratch" -cf - staging.dump roles.sql |
  "${gpg_command[@]}" --symmetric --cipher-algo AES256 --compress-algo none --output "$archive" \
    3<<< "$STG_BACKUP_PASSPHRASE" 2>/dev/null || fail 'backup encryption'
rm -f -- "$scratch/staging.dump" "$scratch/roles.sql"
"${gpg_command[@]}" --decrypt "$archive" 3<<< "$STG_BACKUP_PASSPHRASE" 2>/dev/null |
  tar -C "$scratch" -xf - staging.dump roles.sql 2>/dev/null || fail 'backup decryption'

# The archive determines whether the isolated server needs the historical HTTP extension.
docker run --rm -i --network none "$client" pg_restore --list \
  < "$scratch/staging.dump" > "$scratch/restore.list" 2>/dev/null || fail 'restore inventory'
preload=pg_cron,pg_stat_statements
if awk '/ EXTENSION - pg_net[[:blank:]]*$/ { found=1 } END { exit !found }' "$scratch/restore.list"; then
  preload+=,pg_net
fi

# The restore server listens only on a Unix socket and cannot reach the network.
container=$(docker run --detach --network none --user postgres --entrypoint /bin/bash "$server" -ec '
  export PATH=/usr/lib/postgresql/17/bin:$PATH
  initdb --pgdata=/tmp/rehearsal --auth-local=trust --auth-host=reject >/dev/null
  exec postgres -D /tmp/rehearsal -h "" -k /tmp -c "shared_preload_libraries=$1" \
    -c cron.launch_active_jobs=off
' bash "$preload" 2>/dev/null) || fail 'isolated database startup'
timeout 60s docker exec "$container" bash -ec '
  until pg_isready -q -h /tmp -U postgres -d postgres; do sleep 1; done
' >/dev/null 2>&1 || fail 'isolated database readiness'

restore_db() {
  docker exec -i "$container" "$@" --host=/tmp --username=postgres --dbname=postgres --no-password
}

restore_db psql -Xq -v ON_ERROR_STOP=1 < "$scratch/roles.sql" >/dev/null 2>&1 || fail 'role setup'
restore_db pg_restore --single-transaction --exit-on-error --no-owner --no-privileges --no-tablespaces \
  < "$scratch/staging.dump" >/dev/null 2>&1 || fail 'database restore'
restore_db psql -Xq -v ON_ERROR_STOP=1 -c \
  'COPY (SELECT id, payload FROM qa.staging_restore_probe ORDER BY id) TO STDOUT' \
  > "$scratch/probe.tsv" 2>/dev/null || fail 'restored fixture query'

expected=$(printf '1\trestore-alpha\n2\trestore-beta\n' | sha256sum | cut -d ' ' -f 1)
actual=$(sha256sum < "$scratch/probe.tsv" | cut -d ' ' -f 1)
rows=$(wc -l < "$scratch/probe.tsv")
[[ $rows -eq 2 && $actual == "$expected" ]] || fail 'restored fixture count or checksum'
restore_db psql -XAtq -v ON_ERROR_STOP=1 -c "$inventory_sql" \
  > "$scratch/restored.inventory" 2>/dev/null || fail 'restored inventory'
cmp -s "$scratch/source.inventory" "$scratch/restored.inventory" || fail 'restored migration history or table protection'
migrations=$(awk -F '|' '$1 == "migrations" { print $2 }' "$scratch/restored.inventory")
tables=$(awk -F '|' '$1 == "tables" { print $2 }' "$scratch/restored.inventory")
checksum=$(sha256sum < "$archive" | cut -d ' ' -f 1)
{
  printf '### Staging restore proof\n\n'
  printf -- '- Source commit `%s`, run attempt `%s`\n' "$GITHUB_SHA" "$GITHUB_RUN_ATTEMPT"
  printf -- '- Synthetic row count `%s`, expected `2`\n' "$rows"
  printf -- '- Synthetic expected SHA-256 `%s`, restored `%s`\n' "$expected" "$actual"
  printf -- '- Restored migration history `%s` and table protection `%s` match the source\n' "$migrations" "$tables"
  printf -- '- Encrypted archive SHA-256 `%s`\n' "$checksum"
} >> "$GITHUB_STEP_SUMMARY"
passed=true
