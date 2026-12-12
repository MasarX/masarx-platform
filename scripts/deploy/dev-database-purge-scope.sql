-- Only old audit history of deploy fixture tenants that are absent from organizations can be removed.
-- Bound each intermediate before deduplication. Keep payloads out of the scope sets.
WITH organization_events AS NOT MATERIALIZED (
  SELECT image ->> 'id' AS id, image ->> 'slug' AS slug,
    (image ->> 'name' = image ->> 'slug' AND image ->> 'slug'
      ~ '^(dev-label-probe|dev-console-v2-probe)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') AS marked
  FROM public.audit_table_changes AS a
  CROSS JOIN LATERAL (VALUES (a.row_old), (a.row_new)) AS images(image)
  WHERE a.schema_name = 'public' AND a.table_name = 'organizations' AND image IS NOT NULL
), fixture_events AS MATERIALIZED (
  SELECT id::uuid AS id, slug FROM organization_events WHERE marked
  LIMIT :scope_rows + 1
), removed_orgs AS MATERIALIZED (
  SELECT DISTINCT f.id FROM fixture_events AS f
  WHERE f.id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.organizations AS o WHERE o.id = f.id)
), tenant_children AS MATERIALIZED (
  SELECT a.table_name, row_data ->> 'id' AS id, o.id AS org
  FROM public.audit_table_changes AS a
  CROSS JOIN LATERAL (VALUES (a.row_old), (a.row_new)) AS row_value(row_data)
  JOIN removed_orgs AS o ON o.id::text = row_data ->> 'organization_id'
  WHERE a.schema_name = 'public' AND a.table_name IN ('clients', 'webhook_sources')
  LIMIT :scope_rows + 1
), fixture_senders AS MATERIALIZED (
  SELECT row_data ->> 'id' AS id, c.org, c.id AS parent
  FROM public.audit_table_changes AS a
  CROSS JOIN LATERAL (VALUES (a.row_old), (a.row_new)) AS row_value(row_data)
  JOIN (SELECT DISTINCT id, org FROM tenant_children WHERE table_name = 'clients') AS c
    ON c.id = row_data ->> 'client_id'
  WHERE a.schema_name = 'public' AND a.table_name = 'senders'
  LIMIT :scope_rows + 1
), fixture_scopes AS MATERIALIZED (
  SELECT id::text, id AS org, 'organizations' AS kind, NULL::text AS parent FROM removed_orgs
  UNION SELECT id, org, table_name, org::text FROM tenant_children
  UNION SELECT id, org, 'senders', parent FROM fixture_senders
), identity_history AS MATERIALIZED (
  -- A link to a removed parent only nominates a candidate. Inspect every version of that
  -- identifier, even if a later owner is absent too or the transfer predates the cutoff.
  SELECT f.id, f.kind, f.org, f.parent, a.table_name, a.organization_id,
    a.row_old IS NULL AS inserted, a.row_new IS NULL AS removed,
    (a.row_old IS NOT NULL AND a.row_new IS NOT NULL AND
      (a.row_old ->> 'id') IS DISTINCT FROM (a.row_new ->> 'id')) AS changed_id,
    image ->> 'organization_id' AS owner_id,
    image ->> 'client_id' AS client_id
  FROM public.audit_table_changes a
  CROSS JOIN LATERAL (VALUES (a.row_old), (a.row_new)) AS images(image)
  JOIN fixture_scopes f ON f.id = image ->> 'id'
  WHERE a.schema_name = 'public' AND a.table_name IN ('organizations', 'clients', 'webhook_sources', 'senders')
  LIMIT :scope_rows + 1
), live_ids AS NOT MATERIALIZED (
  SELECT id FROM public.organizations
  UNION ALL SELECT id FROM public.clients
  UNION ALL SELECT id FROM public.webhook_sources
  UNION ALL SELECT id FROM public.senders
  UNION ALL SELECT scope_id FROM public.settings
  UNION ALL SELECT scope_id FROM public.settings_versions
  UNION ALL SELECT settings_scope_id FROM public.settings_cache
  UNION ALL SELECT scope_id FROM public.api_route_packs
), scoped_tables AS MATERIALIZED (
  SELECT c.relname::text FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    AND (c.relname LIKE 'settings%' OR c.relname = 'api_route_packs')
  LIMIT :scope_rows + 1
), owners AS MATERIALIZED (
  -- Index the bounded candidates once. The settings ledger can be much larger and
  -- the planner deliberately disables joins that could spill its payloads.
  SELECT jsonb_object_agg(id, jsonb_build_object('kind', kind, 'org', org)) AS by_id
  FROM fixture_scopes WHERE id IS NOT NULL
), scope_types AS MATERIALIZED (
  SELECT jsonb_object_agg(r.scope_type, c.relname::text) AS by_type
  FROM public.scope_type_registry r JOIN pg_class c ON c.oid = r.entity_table
  WHERE r.is_enabled AND r.id_column = 'id' AND c.relnamespace = 'public'::regnamespace
), young_scopes AS MATERIALIZED (
  -- Any matching row at or beyond the cutoff can need the full organization-to-child chain later.
  SELECT candidate.id
  FROM public.audit_table_changes AS a
  CROSS JOIN LATERAL unnest(CASE
    WHEN a.schema_name = 'public' AND a.table_name IN (SELECT relname FROM scoped_tables)
      THEN ARRAY[COALESCE(a.row_new, a.row_old) ->> 'scope_id', COALESCE(a.row_new, a.row_old) ->> 'settings_scope_id',
                 a.organization_id::text]
    WHEN a.schema_name = 'public' AND a.table_name IN ('organizations', 'clients', 'senders', 'webhook_sources')
      THEN ARRAY[COALESCE(a.row_new, a.row_old) ->> 'id']
    ELSE ARRAY[a.organization_id::text]
  END) AS candidate(id)
  WHERE a.created_at >= to_timestamp(:cutoff) AND candidate.id IN (SELECT id FROM fixture_scopes)
  LIMIT :scope_rows + 1
), protected_orgs AS (
  SELECT DISTINCT f.org FROM fixture_scopes AS f
  WHERE f.id IN (SELECT id FROM young_scopes)
)
SELECT (SELECT count(*) FROM fixture_events) <= :scope_rows
  AND (SELECT count(*) FROM tenant_children) <= :scope_rows
  AND (SELECT count(*) FROM fixture_senders) <= :scope_rows
  AND (SELECT count(*) FROM identity_history) <= :scope_rows
  AND (SELECT count(*) FROM scoped_tables) <= :scope_rows
  AND (SELECT count(*) FROM young_scopes) <= :scope_rows AS scope_complete,
  NOT EXISTS (SELECT 1 FROM fixture_scopes GROUP BY id HAVING id IS NULL OR count(*) > 1)
  AND NOT EXISTS (SELECT 1 FROM live_ids WHERE id IN (SELECT id::uuid FROM fixture_scopes))
  AND NOT EXISTS (
    SELECT 1 FROM organization_events e JOIN removed_orgs o ON e.id = o.id::text
    WHERE e.marked IS NOT TRUE
  )
  AND NOT EXISTS (SELECT 1 FROM fixture_events GROUP BY id HAVING count(DISTINCT slug) > 1)
  AND NOT EXISTS (
    SELECT 1 FROM identity_history
    WHERE changed_id OR kind <> table_name OR organization_id NOT IN (org, '00000000-0000-0000-0000-000000000000')
      OR (owner_id IS NOT NULL AND owner_id <> org::text)
      OR (kind IN ('clients', 'webhook_sources') AND owner_id IS DISTINCT FROM parent)
      OR (kind = 'senders' AND client_id IS DISTINCT FROM parent)
  )
  AND NOT EXISTS (
    SELECT 1 FROM identity_history GROUP BY id
    HAVING count(*) FILTER (WHERE inserted) > 1 OR count(*) FILTER (WHERE removed) > 1
  )
  -- Check both images of settings, including the owner on the ledger itself. A scope
  -- identifier alone cannot distinguish clients from other registered entity types.
  AND NOT EXISTS (
    SELECT 1 FROM public.audit_table_changes a
    CROSS JOIN LATERAL (VALUES (a.row_old), (a.row_new)) AS images(image)
    CROSS JOIN LATERAL (VALUES (image ->> 'scope_id'), (image ->> 'settings_scope_id')) AS keys(scope_id)
    CROSS JOIN owners CROSS JOIN scope_types
    CROSS JOIN LATERAL (SELECT by_id -> keys.scope_id AS owner) AS scope
    WHERE a.schema_name = 'public' AND a.table_name IN (SELECT relname FROM scoped_tables)
      AND owner IS NOT NULL
      AND (a.organization_id NOT IN ((owner ->> 'org')::uuid, '00000000-0000-0000-0000-000000000000')
        OR (image ->> 'organization_id') <> (owner ->> 'org')
        OR (image ->> 'scope_id') <> (image ->> 'settings_scope_id')
        OR (a.row_old IS NOT NULL AND a.row_new IS NOT NULL AND
          ROW(a.row_old ->> 'scope_id', a.row_old ->> 'settings_scope_id', a.row_old ->> 'scope_type')
          IS DISTINCT FROM ROW(a.row_new ->> 'scope_id', a.row_new ->> 'settings_scope_id', a.row_new ->> 'scope_type'))
        OR (by_type ->> (image ->> 'scope_type')) IS DISTINCT FROM (owner ->> 'kind'))
  ) AS ownership_clear,
  (SELECT count(*) FROM removed_orgs) AS removed_fixture_tenants,
  format($predicate$
    a.created_at < to_timestamp(%1$L) AND (
      (a.organization_id = ANY (%2$L::uuid[])
        AND a.table_name <> ALL (%3$L::text[])
        AND (a.row_old ->> 'organization_id' IS NULL OR a.row_old ->> 'organization_id' = a.organization_id::text)
        AND (a.row_new ->> 'organization_id' IS NULL OR a.row_new ->> 'organization_id' = a.organization_id::text)
        AND a.table_name <> ALL (ARRAY['organizations', 'clients', 'senders', 'webhook_sources']))
      OR (a.schema_name = 'public' AND a.table_name = ANY (%3$L::text[])
        AND (COALESCE(a.row_new, a.row_old) ->> 'scope_id' = ANY (%4$L::text[])
          OR COALESCE(a.row_new, a.row_old) ->> 'settings_scope_id' = ANY (%4$L::text[])))
      OR (a.schema_name = 'public' AND a.table_name = ANY (ARRAY['organizations', 'clients', 'senders', 'webhook_sources'])
        AND COALESCE(a.row_new, a.row_old) ->> 'id' = ANY (%4$L::text[])
        AND COALESCE(a.row_new, a.row_old) ->> 'id' <> ALL (%5$L::text[]))
    )
  $predicate$, :'cutoff', ARRAY(SELECT id FROM removed_orgs), ARRAY(SELECT relname FROM scoped_tables),
    ARRAY(SELECT id FROM fixture_scopes WHERE id IS NOT NULL),
    ARRAY(SELECT id FROM fixture_scopes WHERE id IS NOT NULL AND org IN (SELECT org FROM protected_orgs))) AS fixture_match
\gset
\if :scope_complete
\else
\echo '{"section":"stop","reason":"fixture-scope-limit"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif
\if :ownership_clear
\else
\echo '{"section":"stop","reason":"fixture-ownership-ambiguous"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif
