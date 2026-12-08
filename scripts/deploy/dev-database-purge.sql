-- DEV-only purge of audit rows left by deleted synthetic deploy fixtures (#1534), then VACUUM.
-- psql variables: apply and vacuum_full, each the literal true or false. With apply=false every DELETE is
-- planned with a false condition and the transaction rolls back, so the run only previews counts.
-- Each output line is one JSON object. It prints counts and sizes only, never row values.
--
-- Scope, keyed by the fixture marker and never by age alone:
--   * Deploy probe tenants are organizations whose slug and name are the fixture tag
--     (dev-label-probe-<uuid4> or the retired dev-console-v2-probe-<uuid4>, see scripts/deploy/dev-synthetic-fixture.cjs).
--   * Only tenants already removed from public.organizations qualify, so live tenants, the sweep tenant,
--     its accounts and shipments keep their history. Rows newer than one hour are left for a running probe.
--   * Their audit rows are the ones whose organization is the fixture tenant, the tenant, client, sender and
--     webhook source rows themselves, and settings rows scoped to them.
-- Live fixture tenants are counted, not deleted: the probe removes stale ones on startup.
\set ON_ERROR_STOP 1
-- One scan of the audit ledger on a small instance can take minutes.
SET statement_timeout = '900s';
SET lock_timeout = '5s';
SET search_path = pg_catalog;
SET TIME ZONE 'UTC';

SELECT jsonb_build_object('section', 'size', 'phase', 'before', 'apply', :apply,
  'database_bytes', pg_database_size(current_database()))::text;

BEGIN;

SELECT jsonb_build_object('section', 'fixture_leftovers', 'live_fixture_tenants', count(*))::text
FROM public.organizations
WHERE slug ~ '^(dev-label-probe|dev-console-v2-probe)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';

WITH fixture_orgs AS (
  SELECT DISTINCT COALESCE(a.row_new, a.row_old) ->> 'id' AS id
  FROM public.audit_table_changes AS a
  WHERE a.schema_name = 'public' AND a.table_name = 'organizations'
    AND COALESCE(a.row_new, a.row_old) ->> 'slug'
      ~ '^(dev-label-probe|dev-console-v2-probe)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND COALESCE(a.row_new, a.row_old) ->> 'name' = COALESCE(a.row_new, a.row_old) ->> 'slug'
), removed_orgs AS (
  SELECT f.id FROM fixture_orgs AS f
  WHERE NOT EXISTS (SELECT 1 FROM public.organizations AS o WHERE o.id::text = f.id)
), tenant_children AS (
  SELECT a.table_name, COALESCE(a.row_new, a.row_old) AS row_value
  FROM public.audit_table_changes AS a
  WHERE a.schema_name = 'public' AND a.table_name IN ('clients', 'senders', 'webhook_sources')
), fixture_clients AS (
  SELECT c.row_value ->> 'id' AS id FROM tenant_children AS c
  WHERE c.table_name = 'clients' AND c.row_value ->> 'organization_id' IN (SELECT id FROM removed_orgs)
), fixture_scopes AS (
  SELECT id FROM removed_orgs
  UNION SELECT id FROM fixture_clients
  UNION SELECT c.row_value ->> 'id' FROM tenant_children AS c
    WHERE c.table_name = 'senders' AND c.row_value ->> 'client_id' IN (SELECT id FROM fixture_clients)
  UNION SELECT c.row_value ->> 'id' FROM tenant_children AS c
    WHERE c.table_name = 'webhook_sources' AND c.row_value ->> 'organization_id' IN (SELECT id FROM removed_orgs)
), target AS (
  SELECT a.tableoid, a.ctid
  FROM public.audit_table_changes AS a
  WHERE a.created_at < now() - interval '1 hour'
    AND (
      a.organization_id::text IN (SELECT id FROM removed_orgs)
      OR (a.schema_name = 'public' AND a.table_name IN ('organizations', 'clients', 'senders', 'webhook_sources')
        AND COALESCE(a.row_new, a.row_old) ->> 'id' IN (SELECT id FROM fixture_scopes))
      OR (a.schema_name = 'public' AND (a.table_name LIKE 'settings%' OR a.table_name = 'api_route_packs')
        AND (COALESCE(a.row_new, a.row_old) ->> 'scope_id' IN (SELECT id FROM fixture_scopes)
          OR COALESCE(a.row_new, a.row_old) ->> 'settings_scope_id' IN (SELECT id FROM fixture_scopes)))
    )
), deleted AS (
  DELETE FROM public.audit_table_changes AS a
  WHERE :apply AND (a.tableoid, a.ctid) IN (SELECT tableoid, ctid FROM target)
  RETURNING 1
)
SELECT jsonb_build_object('section', 'purge', 'target', 'audit_rows_of_removed_fixture_tenants',
  'removed_fixture_tenants', (SELECT count(*) FROM removed_orgs),
  'matched', (SELECT count(*) FROM target),
  'deleted', (SELECT count(*) FROM deleted))::text;

\if :apply
COMMIT;
-- VACUUM marks the space reusable. VACUUM FULL rewrites each audit partition under a brief exclusive lock,
-- which pauses audited writes; lock_timeout bounds the wait for it and statement_timeout its duration.
SELECT format('VACUUM (%sANALYZE) %s', CASE WHEN :vacuum_full THEN 'FULL, ' ELSE '' END, t.relid::regclass)
FROM pg_partition_tree('public.audit_table_changes'::regclass) AS t
WHERE t.isleaf
ORDER BY t.relid::regclass::text
\gexec
\else
ROLLBACK;
\endif

SELECT jsonb_build_object('section', 'size', 'phase', 'after', 'apply', :apply,
  'database_bytes', pg_database_size(current_database()))::text;
