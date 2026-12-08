-- Only old audit history of deploy fixture tenants that are absent from organizations can be removed.
-- Bound each intermediate before deduplication or materialization. Keep scalar IDs in the CTEs
-- so scope planning cannot spill audit payloads to disk.
WITH fixture_events AS MATERIALIZED (
  SELECT (COALESCE(a.row_new, a.row_old) ->> 'id')::uuid AS id
  FROM public.audit_table_changes AS a
  WHERE a.schema_name = 'public' AND a.table_name = 'organizations'
    AND COALESCE(a.row_new, a.row_old) ->> 'slug'
      ~ '^(dev-label-probe|dev-console-v2-probe)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    AND COALESCE(a.row_new, a.row_old) ->> 'name' = COALESCE(a.row_new, a.row_old) ->> 'slug'
  LIMIT :scope_rows + 1
), removed_orgs AS (
  SELECT DISTINCT f.id FROM fixture_events AS f
  WHERE f.id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.organizations AS o WHERE o.id = f.id)
), tenant_children AS MATERIALIZED (
  SELECT a.table_name, (COALESCE(a.row_new, a.row_old) ->> 'id')::uuid AS id
  FROM public.audit_table_changes AS a
  WHERE a.schema_name = 'public' AND a.table_name IN ('clients', 'webhook_sources')
    AND COALESCE(a.row_new, a.row_old) ->> 'organization_id' IN (SELECT id::text FROM removed_orgs)
  LIMIT :scope_rows + 1
), fixture_senders AS MATERIALIZED (
  SELECT (COALESCE(a.row_new, a.row_old) ->> 'id')::uuid AS id
  FROM public.audit_table_changes AS a
  WHERE a.schema_name = 'public' AND a.table_name = 'senders'
    AND COALESCE(a.row_new, a.row_old) ->> 'client_id' IN (SELECT id::text FROM tenant_children WHERE table_name = 'clients')
  LIMIT :scope_rows + 1
), fixture_scopes AS (
  SELECT id FROM removed_orgs UNION SELECT id FROM tenant_children UNION SELECT id FROM fixture_senders
), scoped_tables AS MATERIALIZED (
  SELECT c.relname::text FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    AND (c.relname LIKE 'settings%' OR c.relname = 'api_route_packs')
  LIMIT :scope_rows + 1
)
SELECT (SELECT count(*) FROM fixture_events) <= :scope_rows
  AND (SELECT count(*) FROM tenant_children) <= :scope_rows
  AND (SELECT count(*) FROM fixture_senders) <= :scope_rows
  AND (SELECT count(*) FROM scoped_tables) <= :scope_rows AS scope_complete,
  (SELECT count(*) FROM removed_orgs) AS removed_fixture_tenants,
  format($predicate$
    a.created_at < to_timestamp(%1$L) AND (
      (a.organization_id = ANY (%2$L::uuid[])
        AND a.table_name <> ALL (ARRAY['organizations', 'clients', 'senders', 'webhook_sources']))
      OR (a.schema_name = 'public' AND a.table_name = ANY (%3$L::text[])
        AND (COALESCE(a.row_new, a.row_old) ->> 'scope_id' = ANY (%4$L::text[])
          OR COALESCE(a.row_new, a.row_old) ->> 'settings_scope_id' = ANY (%4$L::text[])))
      OR (a.schema_name = 'public' AND a.table_name = ANY (ARRAY['organizations', 'clients', 'senders', 'webhook_sources'])
        AND COALESCE(a.row_new, a.row_old) ->> 'id' = ANY (%4$L::text[]))
    )
  $predicate$, :'cutoff', ARRAY(SELECT id FROM removed_orgs), ARRAY(SELECT relname FROM scoped_tables),
    ARRAY(SELECT id::text FROM fixture_scopes WHERE id IS NOT NULL)) AS fixture_match
\gset
\if :scope_complete
\else
\echo '{"section":"stop","reason":"fixture-scope-limit"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif
