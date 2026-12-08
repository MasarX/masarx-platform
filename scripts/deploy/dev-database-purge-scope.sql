-- Fixture scope of the DEV purge (#1534), shared by the read-only plan and rewrite through the psql variable scope.
-- Deploy probe tenants are organizations whose slug and name are the fixture tag: dev-label-probe-<uuid4>, or the
-- retired dev-console-v2-probe-<uuid4> (scripts/deploy/dev-synthetic-fixture.cjs). Only tenants already removed from
-- public.organizations qualify, so live tenants, the persistent probe tenant, the sweep tenant and its accounts and
-- shipments keep their history. The scope holds those tenants, their clients, senders and webhook sources, and the
-- settings tables and partitions whose audit rows are keyed by scope_id or settings_scope_id.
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
)
SELECT jsonb_build_object(
  'orgs', COALESCE((SELECT jsonb_agg(id ORDER BY id) FROM removed_orgs), '[]'::jsonb),
  'scopes', COALESCE((SELECT jsonb_agg(id ORDER BY id) FROM fixture_scopes WHERE id IS NOT NULL), '[]'::jsonb),
  'tables', COALESCE((SELECT jsonb_agg(c.relname::text ORDER BY c.relname)
    FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      AND (c.relname LIKE 'settings%' OR c.relname = 'api_route_packs')), '[]'::jsonb)
)::text AS scope
\gset

-- Match only old audit history with a proven fixture scope. UNKNOWN preserves the row.
SELECT format($predicate$
  a.created_at < to_timestamp(%1$L) AND (
    (a.organization_id = ANY (ARRAY(SELECT jsonb_array_elements_text(%2$L::jsonb -> 'orgs'))::uuid[])
      AND a.table_name <> ALL (ARRAY['organizations', 'clients', 'senders', 'webhook_sources']))
    OR (a.schema_name = 'public' AND a.table_name = ANY (ARRAY(SELECT jsonb_array_elements_text(%2$L::jsonb -> 'tables')))
      AND (COALESCE(a.row_new, a.row_old) ->> 'scope_id' = ANY (ARRAY(SELECT jsonb_array_elements_text(%2$L::jsonb -> 'scopes')))
        OR COALESCE(a.row_new, a.row_old) ->> 'settings_scope_id' = ANY (ARRAY(SELECT jsonb_array_elements_text(%2$L::jsonb -> 'scopes')))))
    OR (a.schema_name = 'public' AND a.table_name = ANY (ARRAY['organizations', 'clients', 'senders', 'webhook_sources'])
      AND COALESCE(a.row_new, a.row_old) ->> 'id' = ANY (ARRAY(SELECT jsonb_array_elements_text(%2$L::jsonb -> 'scopes'))))
  )
$predicate$, :'cutoff', :'scope') AS fixture_match
\gset
