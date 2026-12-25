#!/usr/bin/env bash
set -euo pipefail

# One migration alters the policies of dated partitions by name. Retention moves old partitions away,
# and partitions that the weekly job adds never had the policy, so on a database that has lived
# through either the migration stops. Apply everything before it, add empty stand-ins for what is
# missing, apply that one migration, then remove the stand-ins again.
cli=$1
output=$2

refuse() {
  printf '::error::partition policy step %s\n' "$1" >&2
  exit 1
}
shopt -s nullglob
matches=(supabase/migrations/*_list_read_access_once_per_statement_v1.sql)
[[ ${#matches[@]} == 1 && -n "${SUPABASE_DB_PASSWORD:-}" ]] || refuse 'could not find its migration or target.'
migration=${matches[0]}
version=${migration##*/}
version=${version%%_*}
names="$(sed -nE 's/^ALTER POLICY ui_rpc_executor_trusted ON public\.([a-z_]+_20[0-9]{2}_[a-z0-9_]+) USING$/\1/p' "$migration" |
  sort -u | paste -sd ' ')"
[[ -n "$names" ]] || refuse 'found no partitions in its migration.'
. scripts/deploy/linked-target.sh

stand_ins() {
  target_psql -v "names=$names" -v "remove=$1" -f scripts/deploy/partition-policy-stand-ins.sql ||
    refuse 'could not change its stand-ins.'
}

applied="$(target_psql -v "version=$version" <<'SQL'
SELECT EXISTS (SELECT FROM supabase_migrations.schema_migrations WHERE version = :'version');
SQL
)" || refuse 'could not read the target.'
if [[ "$applied" != t ]]; then
  bash scripts/deploy/push-migrations-before.sh "$version" "$cli" "$output"
  trap 'stand_ins on' EXIT
  stand_ins off
  bash scripts/deploy/push-migrations-before.sh "$version~" "$cli" "$output"
  trap - EXIT
fi
# Also clears what an interrupted earlier run left behind.
stand_ins on
