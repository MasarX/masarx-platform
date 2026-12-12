-- Only old audit history of deploy fixture tenants that are absent from organizations can be removed.
-- Bound each intermediate before deduplication. Keep payloads out of the scope sets.
-- audit_capture_row_change substitutes this value when no organization was recorded.
-- Never let that partition key stand for a fixture or one of its scoped entities.
\set unowned '00000000-0000-0000-0000-000000000000'
WITH required_edges(child, link, parent) AS (
  -- These are the relationships the historical classifier can prove. Refuse registry
  -- drift rather than interpreting a new parent column as an unbound source.
  VALUES ('clients', 'organization_id', 'organizations'), ('senders', 'client_id', 'clients'),
    ('webhook_sources', 'sender_id', 'senders'), ('webhook_sources', 'organization_id', 'organizations'),
    ('providers', 'organization_id', 'organizations')
), identity_kinds AS (
  -- Resolve and retain the same set of identities. Settings have a narrower allowlist.
  SELECT child AS kind FROM required_edges UNION SELECT parent FROM required_edges
), organization_events AS NOT MATERIALIZED (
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
  WHERE f.id <> :'unowned'::uuid AND NOT EXISTS (SELECT 1 FROM public.organizations AS o WHERE o.id = f.id)
), tenant_children AS MATERIALIZED (
  SELECT a.table_name, row_data ->> 'id' AS id, o.id AS org
  FROM public.audit_table_changes AS a
  CROSS JOIN LATERAL (VALUES (a.row_old), (a.row_new)) AS row_value(row_data)
  JOIN removed_orgs AS o ON o.id::text = row_data ->> 'organization_id'
  WHERE a.schema_name = 'public' AND a.table_name IN ('clients', 'webhook_sources', 'providers')
  LIMIT :scope_rows + 1
), fixture_senders AS MATERIALIZED (
  SELECT row_data ->> 'id' AS id, c.org, c.id AS parent
  FROM public.audit_table_changes AS a
  CROSS JOIN LATERAL (VALUES (a.row_old), (a.row_new)) AS row_value(row_data)
  JOIN (SELECT DISTINCT id, org FROM tenant_children WHERE table_name = 'clients' AND id::uuid <> :'unowned'::uuid) AS c
    ON c.id = row_data ->> 'client_id'
  WHERE a.schema_name = 'public' AND a.table_name = 'senders'
  LIMIT :scope_rows + 1
), fixture_scopes AS MATERIALIZED (
  SELECT id::text, id AS org, 'organizations' AS kind, NULL::text AS parent FROM removed_orgs
  UNION SELECT id, org, table_name, org::text FROM tenant_children WHERE id::uuid <> :'unowned'::uuid
  UNION SELECT id, org, 'senders', parent FROM fixture_senders WHERE id::uuid <> :'unowned'::uuid
), identity_history AS MATERIALIZED (
  -- A link to a removed parent only nominates a candidate. Inspect every version of that
  -- identifier, even if a later owner is absent too or the transfer predates the cutoff.
  SELECT f.id, f.kind, f.org, f.parent, a.table_name, a.organization_id,
    a.row_old IS NULL AS inserted, a.row_new IS NULL AS removed,
    (a.row_old IS NOT NULL AND a.row_new IS NOT NULL AND
      (a.row_old ->> 'id') IS DISTINCT FROM (a.row_new ->> 'id')) AS changed_id,
    image ->> 'organization_id' AS owner_id,
    image ->> 'client_id' AS client_id, image ->> 'sender_id' AS sender_id,
    image ? 'sender_id' AS sender_recorded
  FROM public.audit_table_changes a
  CROSS JOIN LATERAL (VALUES (a.row_old), (a.row_new)) AS images(image)
  JOIN fixture_scopes f ON f.id = image ->> 'id'
  WHERE a.schema_name = 'public' AND a.table_name IN (SELECT kind FROM identity_kinds)
  LIMIT :scope_rows + 1
), live_ids AS NOT MATERIALIZED (
  SELECT id FROM public.organizations
  UNION ALL SELECT id FROM public.clients
  UNION ALL SELECT id FROM public.webhook_sources
  UNION ALL SELECT id FROM public.senders
  UNION ALL SELECT id FROM public.providers
  UNION ALL SELECT organization_id FROM public.clients
  UNION ALL SELECT organization_id FROM public.providers
  UNION ALL SELECT organization_id FROM public.webhook_sources
  UNION ALL SELECT sender_id FROM public.webhook_sources
  UNION ALL SELECT client_id FROM public.senders
  UNION ALL SELECT scope_id FROM public.feature_flags
  UNION ALL SELECT scope_id FROM public.settings
  UNION ALL SELECT scope_id FROM public.settings_versions
  UNION ALL SELECT settings_scope_id FROM public.settings_cache
  UNION ALL SELECT scope_id FROM public.api_route_packs
), scope_relations AS MATERIALIZED (
  -- Capture names the physical partition. Require a complete pair even if both
  -- fields were redacted. Only the original settings list grants eligibility.
  SELECT c.relname::text, category.is_settings
  FROM pg_class c
  CROSS JOIN LATERAL (SELECT c.relname LIKE 'settings%' OR c.relname = 'api_route_packs' AS is_settings) category
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
    AND (category.is_settings OR (SELECT count(*) FROM pg_attribute col WHERE col.attrelid = c.oid
      AND NOT col.attisdropped AND col.attname IN ('organization_id', 'scope_type', 'scope_id')) = 3)
  LIMIT :scope_rows + 1
), scoped_tables AS MATERIALIZED (
  SELECT relname FROM scope_relations WHERE is_settings
), owners AS MATERIALIZED (
  -- Index the bounded candidates once. The settings ledger can be much larger and
  -- the planner deliberately disables joins that could spill its payloads.
  SELECT jsonb_object_agg(id, jsonb_build_object('kind', kind, 'org', org, 'parent', parent)) AS by_id
  FROM fixture_scopes WHERE id IS NOT NULL
), registered AS MATERIALIZED (
  SELECT r.scope_type, r.entity_table, c.relname::text AS kind
  FROM public.scope_type_registry r JOIN pg_class c ON c.oid = r.entity_table
  WHERE r.is_enabled AND r.id_column = 'id' AND c.relnamespace = 'public'::regnamespace
), scope_types AS MATERIALIZED (
  SELECT jsonb_object_agg(scope_type, kind) AS by_type, count(*) = count(DISTINCT scope_type) AS unambiguous
  FROM (
    SELECT scope_type, kind FROM registered
    UNION ALL SELECT a.alias, r.kind FROM public.scope_type_aliases a JOIN registered r USING (scope_type)
  ) AS names
), registered_edges AS (
  SELECT c.kind AS child, e.child_parent_column AS link, p.kind AS parent
  FROM public.scope_ladder_edges e
  LEFT JOIN registered c ON c.scope_type = e.child_scope_type AND c.entity_table = e.child_table
    AND e.child_id_column = 'id'
  LEFT JOIN registered p ON p.scope_type = e.parent_scope_type
  WHERE e.is_enabled
), young_scopes AS MATERIALIZED (
  -- Any matching row at or beyond the cutoff can need the full organization-to-child chain later.
  SELECT candidate.id
  FROM public.audit_table_changes AS a
  CROSS JOIN LATERAL unnest(CASE
    WHEN a.schema_name = 'public' AND a.table_name IN (SELECT relname FROM scoped_tables)
      THEN ARRAY[COALESCE(a.row_new, a.row_old) ->> 'scope_id', COALESCE(a.row_new, a.row_old) ->> 'settings_scope_id',
                 a.organization_id::text]
    WHEN a.schema_name = 'public' AND a.table_name IN (SELECT kind FROM identity_kinds)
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
  AND (SELECT count(*) FROM scope_relations) <= :scope_rows
  AND (SELECT count(*) FROM young_scopes) <= :scope_rows AS scope_complete,
  NOT EXISTS (SELECT 1 FROM fixture_events WHERE id IS NULL OR id = :'unowned'::uuid)
  AND NOT EXISTS (SELECT 1 FROM tenant_children WHERE id IS NULL OR id::uuid = :'unowned'::uuid)
  AND NOT EXISTS (SELECT 1 FROM fixture_senders WHERE id IS NULL OR id::uuid = :'unowned'::uuid)
  AND (SELECT unambiguous FROM scope_types)
  AND NOT EXISTS (TABLE required_edges EXCEPT ALL TABLE registered_edges)
  AND NOT EXISTS (TABLE registered_edges EXCEPT ALL TABLE required_edges)
  AND NOT EXISTS (SELECT 1 FROM fixture_scopes GROUP BY id HAVING count(*) > 1)
  AND NOT EXISTS (SELECT 1 FROM live_ids WHERE id IN (SELECT id::uuid FROM fixture_scopes))
  AND NOT EXISTS (
    SELECT 1 FROM organization_events e JOIN removed_orgs o ON e.id = o.id::text
    WHERE e.marked IS NOT TRUE
  )
  AND NOT EXISTS (SELECT 1 FROM fixture_events GROUP BY id HAVING count(DISTINCT slug) > 1)
  AND NOT EXISTS (
    SELECT 1 FROM identity_history
    WHERE changed_id OR kind <> table_name OR organization_id NOT IN (org, :'unowned'::uuid)
      OR (kind IN ('clients', 'webhook_sources', 'providers') AND organization_id <> org)
      OR (owner_id IS NOT NULL AND owner_id <> org::text)
      OR (kind IN ('clients', 'webhook_sources', 'providers') AND owner_id IS DISTINCT FROM parent)
      OR (kind = 'senders' AND client_id IS DISTINCT FROM parent)
      OR (kind = 'webhook_sources' AND (NOT sender_recorded OR (sender_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM fixture_scopes s JOIN fixture_scopes c ON c.id = s.parent AND c.kind = 'clients'
        WHERE s.kind = 'senders' AND s.id = identity_history.sender_id
          AND s.org = identity_history.org AND c.org = identity_history.org
      ))))
  )
  AND NOT EXISTS (
    SELECT 1 FROM identity_history GROUP BY id
    HAVING count(*) FILTER (WHERE inserted) > 1 OR count(*) FILTER (WHERE removed) > 1
      OR count(DISTINCT coalesce(sender_id, :'unowned')) FILTER (WHERE kind = 'webhook_sources') > 1
  )
  -- Reverse edges matter too: an unrelated source may point at a removed sender.
  AND NOT EXISTS (
    SELECT 1 FROM public.audit_table_changes a
    CROSS JOIN LATERAL (VALUES (a.row_old), (a.row_new)) AS images(image)
    CROSS JOIN owners
    WHERE a.schema_name = 'public' AND a.table_name = 'webhook_sources'
      AND by_id ? (image ->> 'sender_id')
      AND (by_id -> (image ->> 'id') ->> 'kind') IS DISTINCT FROM 'webhook_sources'
  )
  -- Secondary links in a tenant row or a settings image cannot override its primary
  -- owner. Resolve each populated reference against the validated history.
  AND NOT EXISTS (
    SELECT 1 FROM public.audit_table_changes a
    CROSS JOIN LATERAL (VALUES (a.row_old), (a.row_new)) AS images(image)
    CROSS JOIN owners
    CROSS JOIN LATERAL (SELECT CASE
      WHEN a.table_name IN (SELECT relname FROM scoped_tables)
        THEN by_id -> coalesce(image ->> 'scope_id', image ->> 'settings_scope_id')
      WHEN a.organization_id <> :'unowned'::uuid THEN by_id -> a.organization_id::text
    END AS owner) AS subject
    WHERE a.schema_name = 'public' AND owner IS NOT NULL
      AND (image ?| ARRAY['client_id', 'sender_id', 'webhook_source_id', 'provider_id'])
      AND EXISTS (
        SELECT 1 FROM (VALUES ('client_id', 'clients'), ('sender_id', 'senders'),
          ('webhook_source_id', 'webhook_sources'), ('provider_id', 'providers')) AS links(key, kind)
        CROSS JOIN LATERAL (SELECT by_id -> (image ->> key) AS linked) AS target
        WHERE image ->> key IS NOT NULL
          AND ((linked ->> 'kind') IS DISTINCT FROM kind
            OR (linked ->> 'org') IS DISTINCT FROM (owner ->> 'org')
            OR (kind = 'senders' AND image ->> 'client_id' <> linked ->> 'parent'))
      )
  )
  -- Tenant rows may also name a typed owner. Validate every image at every age,
  -- including history of renamed or retired tables, without granting settings eligibility.
  AND NOT EXISTS (
    SELECT 1 FROM public.audit_table_changes a
    CROSS JOIN LATERAL (VALUES (a.row_old), (a.row_new)) AS images(image)
    CROSS JOIN owners CROSS JOIN scope_types
    CROSS JOIN LATERAL (SELECT by_id -> (image ->> 'scope_id') AS linked) AS target
    WHERE a.schema_name = 'public' AND a.organization_id IN (SELECT id FROM removed_orgs)
      AND a.table_name NOT IN (SELECT relname FROM scoped_tables) AND image IS NOT NULL
      AND (a.table_name IN (SELECT relname FROM scope_relations WHERE NOT is_settings)
        OR a.row_old ?| ARRAY['scope_type', 'scope_id'] OR a.row_new ?| ARRAY['scope_type', 'scope_id'])
      AND ((image ->> 'organization_id') IS DISTINCT FROM a.organization_id::text
        OR (linked ->> 'org') IS DISTINCT FROM a.organization_id::text
        OR (by_type ->> (image ->> 'scope_type')) IS DISTINCT FROM (linked ->> 'kind')
        OR (a.row_old IS NOT NULL AND a.row_new IS NOT NULL AND
          ROW(a.row_old ->> 'scope_type', a.row_old ->> 'scope_id')
          IS DISTINCT FROM ROW(a.row_new ->> 'scope_type', a.row_new ->> 'scope_id'))
        OR (linked ->> 'kind' = 'clients' AND image ->> 'client_id' <> image ->> 'scope_id')
        OR (linked ->> 'kind' = 'senders' AND (image ->> 'sender_id' <> image ->> 'scope_id'
          OR image ->> 'client_id' <> linked ->> 'parent')))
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
      AND (a.organization_id NOT IN ((owner ->> 'org')::uuid, :'unowned'::uuid)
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
      (a.schema_name = 'public' AND a.organization_id <> %6$L::uuid AND a.organization_id = ANY (%2$L::uuid[])
        AND a.table_name <> ALL (%3$L::text[])
        AND (a.row_old IS NOT NULL OR a.row_new IS NOT NULL)
        AND (a.row_old IS NULL OR a.row_old ->> 'organization_id' = a.organization_id::text)
        AND (a.row_new IS NULL OR a.row_new ->> 'organization_id' = a.organization_id::text)
        AND a.table_name <> ALL (%7$L::text[]))
      OR (a.schema_name = 'public' AND a.table_name = ANY (%3$L::text[])
        AND (COALESCE(a.row_new, a.row_old) ->> 'scope_id' = ANY (%4$L::text[])
          OR COALESCE(a.row_new, a.row_old) ->> 'settings_scope_id' = ANY (%4$L::text[])))
      OR (a.schema_name = 'public' AND a.table_name = ANY (%7$L::text[])
        AND COALESCE(a.row_new, a.row_old) ->> 'id' = ANY (%8$L::text[])
        AND COALESCE(a.row_new, a.row_old) ->> 'id' <> ALL (%5$L::text[]))
    )
  $predicate$, :'cutoff', ARRAY(SELECT id FROM removed_orgs), ARRAY(SELECT relname FROM scoped_tables),
    ARRAY(SELECT id FROM fixture_scopes WHERE kind IN ('organizations', 'clients', 'senders', 'webhook_sources')),
    ARRAY(SELECT id FROM fixture_scopes WHERE id IS NOT NULL AND org IN (SELECT org FROM protected_orgs)), :'unowned',
    ARRAY(SELECT kind FROM identity_kinds), ARRAY(SELECT id FROM fixture_scopes)) AS fixture_match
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
