#!/usr/bin/env bash
set -euo pipefail

refuse() {
  echo '::error::Database pre-apply could not verify the linked target or prepare the pending migration.' >&2
  if [[ ${screen_pending:-false} == true ]]; then
    printf '\nDatabase apply held: could not verify the linked target, screen the pending revisions or run pre-apply.\n' >> "$GITHUB_STEP_SUMMARY"
  fi
  exit 1
}

# Resolve the migration by suffix so a rename-only re-stamp needs no script change.
shopt -s nullglob
planner_fix=(supabase/migrations/*_executor_partition_write_plan_v1.sql)
mode="${1:-executor}"
case "$mode:${DEPLOY_ENV:-}" in
  screen:dev|executor:dev|renderer:dev|renderer:stg) screen_pending=true ;;
  renderer:prod) screen_pending=false ;;
  *) refuse ;;
esac
[[ ${#planner_fix[@]} == 1 && -n "${SUPABASE_DB_PASSWORD:-}" ]] || refuse
managed_schemas=''
if [[ $screen_pending == true ]]; then
  psql_version="$(LC_ALL=C psql --version 2>/dev/null)" || psql_version=''
  if ! [[ $psql_version =~ ^psql\ \(PostgreSQL\)\ ([1-9][0-9]*)\. ]] || (( BASH_REMATCH[1] < 16 )); then
    echo '::error::The pending migration screen requires a PostgreSQL psql client version 16 or later.' >&2
    refuse
  fi
  managed_schemas="$(node -p "require('./config/ci/supabase-managed-grants.json').managed_schemas.join(',')")" || refuse
fi

# Reuse the pinned CLI's session-pooler link without passing connection secrets in argv.
pooler="$(node scripts/utils/supabase-pooler.js linked)" || refuse

ca_file=config/certs/supabase-prod-ca-2021.crt
printf '700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7  %s\n' "$ca_file" |
  sha256sum --check --status 2>/dev/null || refuse

state="$(
  PGHOST="$pooler" PGPORT=5432 PGDATABASE=postgres PGUSER="postgres.$SUPABASE_PROJECT_REF" \
    PGPASSWORD="$SUPABASE_DB_PASSWORD" PGSSLMODE=verify-full PGSSLROOTCERT="$ca_file" \
    PGGSSENCMODE=disable PGCONNECT_TIMEOUT=8 PGOPTIONS='-c search_path=pg_catalog -c statement_timeout=15000' \
    timeout 30s psql -X -w -A -q -t -v ON_ERROR_STOP=1 -v "planner_fix=${planner_fix[0]}" \
      -v "renderer_only=$([[ $mode == renderer ]] && echo true || echo false)" \
      -v "screen_only=$([[ $mode == screen ]] && echo true || echo false)" \
      -v "screen_pending=$screen_pending" -v "managed_schemas=$managed_schemas" 2>/dev/null <<'SQL'
SELECT to_regclass('supabase_migrations.schema_migrations') IS NOT NULL AS has_history,
       to_regclass('public.outbound_calls') IS NOT NULL AS has_outbound \gset
\if :has_history
SELECT max(version) IS NULL AS fresh,
       max(version) AS applied_revision,
       count(*) FILTER (WHERE version = '20261126163709') = 1 AS closure_applied,
       COALESCE(max(version) = '20261124213942', false) AS at_predecessor,
       count(*) FILTER (WHERE version = '20261124213942') = 1 AS renderer_gate_applied,
       COALESCE(max(version) < '20261123047400', false) AND NOT EXISTS (
         SELECT 1 FROM pg_attribute
          WHERE attrelid = to_regclass('public.outbound_calls')
            AND attname = 'renderer_request_id' AND NOT attisdropped
       ) AS before_renderer_cutover
FROM supabase_migrations.schema_migrations \gset
\else
\set fresh true
\endif
\if :screen_pending
-- Screen before the planner correction or renderer hold can write to the database.
\if :fresh
-- An absent or empty history only permits bootstrap on an empty application schema.
-- This is the exact PostgreSQL 17 baseline emitted by the managed initializer, including MAINTAIN.
WITH expected_default_acl_grants (owner_name, objtype, grantee_name, privilege_type) AS (
  SELECT owners.owner_name, privileges.objtype, grantees.grantee_name, privileges.privilege_type
  FROM (VALUES ('postgres'), ('supabase_admin')) AS owners(owner_name)
  CROSS JOIN (VALUES ('postgres'), ('anon'), ('authenticated'), ('service_role')) AS grantees(grantee_name)
  CROSS JOIN (VALUES
    ('r', 'DELETE'), ('r', 'INSERT'), ('r', 'MAINTAIN'), ('r', 'REFERENCES'), ('r', 'SELECT'),
    ('r', 'TRIGGER'), ('r', 'TRUNCATE'), ('r', 'UPDATE'),
    ('S', 'SELECT'), ('S', 'UPDATE'), ('S', 'USAGE'),
    ('f', 'EXECUTE')
  ) AS privileges(objtype, privilege_type)
), managed_default_acls AS (
  SELECT d.oid
  FROM pg_default_acl AS d
  JOIN pg_namespace AS n ON n.oid = d.defaclnamespace
  JOIN pg_roles AS owner_role ON owner_role.oid = d.defaclrole
  WHERE n.nspname = 'public'
    AND d.defaclobjtype IN ('r', 'S', 'f')
    AND owner_role.rolname IN ('postgres', 'supabase_admin')
    AND ARRAY(
      SELECT format('%s:%s:%s:%s', grantor.rolname, grantee.rolname,
        acl.privilege_type, acl.is_grantable)
      FROM aclexplode(COALESCE(d.defaclacl, '{}'::aclitem[])) AS acl
      LEFT JOIN pg_roles AS grantor ON grantor.oid = acl.grantor
      LEFT JOIN pg_roles AS grantee ON grantee.oid = acl.grantee
      ORDER BY 1
    ) = ARRAY(
      SELECT format('%s:%s:%s:f', e.owner_name, e.grantee_name, e.privilege_type)
      FROM expected_default_acl_grants AS e
      WHERE e.owner_name = owner_role.rolname
        AND e.objtype = d.defaclobjtype
      ORDER BY 1
    )
)
SELECT NOT EXISTS (
         SELECT 1 FROM pg_namespace
          WHERE nspname NOT LIKE 'pg\_%'
            AND nspname NOT IN ('information_schema', 'public', 'supabase_migrations')
            AND nspname <> ALL (string_to_array(:'managed_schemas', ','))
       ) AND NOT EXISTS (
         SELECT 1 FROM pg_depend
          WHERE refclassid = 'pg_namespace'::regclass
            AND refobjid = to_regnamespace('public')
            AND NOT (
              classid = 'pg_default_acl'::regclass
              AND deptype = 'a'
              AND EXISTS (SELECT 1 FROM managed_default_acls WHERE oid = pg_depend.objid)
            )
       ) AND (
         SELECT count(*)
         FROM pg_default_acl
         WHERE defaclnamespace = to_regnamespace('public')
       ) = 6 AND (
         SELECT count(*)
         FROM managed_default_acls
       ) = 6 AND (
         SELECT count(*)
         FROM pg_depend
         WHERE refclassid = 'pg_namespace'::regclass
           AND refobjid = to_regnamespace('public')
       ) = 6 AS empty_target \gset
\if :empty_target
\else
\echo missing_history_on_existing_schema
\quit
\endif
\else
\setenv APPLIED_MIGRATION_REVISION :applied_revision
\set screen_result `node scripts/deploy/check-pending-migrations.cjs`
SELECT :'screen_result' IN ('passed', 'receipt_guarded') AS screen_passed \gset
\if :screen_passed
\else
\echo pending_migrations_held
\quit
\endif
\if :screen_only
-- The first receipt is created by 20261114121000. Earlier targets have no sealed predecessor to compare.
SELECT :'screen_result' = 'receipt_guarded' AND :'applied_revision' >= '20261114121000'
  AS receipt_preflight_required \gset
\if :receipt_preflight_required
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
\i scripts/deploy/dev-executor-plan-diagnostic.sql
ROLLBACK;
\echo :executor_plan_report
\if :executor_plan_ok
\else
\echo executor_plan_held
\quit
\endif
\endif
\endif
\endif
\! printf 'attempted=true\n' >> "$GITHUB_OUTPUT"
\if :SHELL_ERROR
\echo attempt_unrecorded
\quit
\endif
\endif
\if :screen_only
\echo screened
\elif :fresh
\if :renderer_only
SELECT CASE WHEN :'has_outbound'::boolean THEN 'renderer_history_unprotected' ELSE 'renderer_fresh' END;
\else
\echo fresh
\endif
\elif :renderer_only
\if :renderer_gate_applied
\echo renderer_gate_applied
\elif :before_renderer_cutover
BEGIN;
SET LOCAL lock_timeout = '10s';
\i scripts/deploy/hold-renderer-upgrade-jobs.sql
COMMIT;
\echo renderer_jobs_held
\else
-- A stopped apply can safely continue only if the durable hold is still installed.
SELECT EXISTS (
  SELECT 1 FROM pg_trigger
   WHERE tgrelid = 'public.outbound_calls'::regclass
     AND tgfoid = to_regprocedure('public.hold_renderer_upgrade_job_v1()')
     AND tgname = 'hold_renderer_upgrade_job_v1' AND tgtype = 7 AND tgenabled IN ('O', 'A')
) AS renderer_hold_active \gset
\if :renderer_hold_active
\echo renderer_jobs_held
\else
\echo renderer_history_unprotected
\endif
\endif
\elif :closure_applied
\echo closure_applied
\elif :at_predecessor
\i :planner_fix
\echo ready
\else
\echo unexpected_history
\endif
SQL
)" || refuse

# The read-only diagnostic emits catalog evidence before the final pre-apply state.
if [[ "$mode" == screen && "$state" == *$'\n'* ]]; then
  report="${state%$'\n'*}"
  state="${state##*$'\n'}"
  [[ "$state" == screened || "$state" == executor_plan_held ]] || refuse
  printf '%s\n' "$report" | tee -a "$GITHUB_STEP_SUMMARY"
fi

case "$state" in
  executor_plan_held)
    echo '::error::DEV executor receipt preflight failed (#1351). See the seal status and missing or extra plan rows in the summary.' >&2
    exit 1 ;;
  screened) printf 'pending_migration_screen=passed\n' ;;
  fresh|closure_applied|ready) printf 'executor_plan_preapply=%s\n' "$state" ;;
  renderer_fresh) printf 'renderer_upgrade_preapply=fresh\n' ;;
  renderer_gate_applied|renderer_jobs_held) printf 'renderer_upgrade_preapply=%s\n' "$state" ;;
  renderer_history_unprotected)
    echo '::error::The leased renderer migration started without the upgrade hold. Review the existing renderer receipts before resuming.' >&2
    exit 1 ;;
  pending_migrations_held)
    echo '::error::Database apply held by the pending migration screen. See the run summary.' >&2
    exit 1 ;;
  missing_history_on_existing_schema)
    printf '\nDatabase apply held: the linked target has a schema but no applied migration revision.\n' >> "$GITHUB_STEP_SUMMARY"
    echo '::error::Database apply held: the linked target has a schema but no applied migration revision.' >&2
    exit 1 ;;
  *) refuse ;;
esac
