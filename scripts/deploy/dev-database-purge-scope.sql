-- Only old audit history of deploy fixture tenants that are absent from organizations can be removed.
-- Bound each intermediate before deduplication. Keep payloads out of the scope sets.
-- audit_capture_row_change substitutes this value when no organization was recorded.
-- Never let that partition key stand for a fixture or one of its scoped entities.
\set unowned '00000000-0000-0000-0000-000000000000'
WITH identity_types(scope_type, kind) AS (
  -- An alias can name an existing canonical type. A different canonical type
  -- cannot inherit its ancestry just by pointing to the same table.
  VALUES ('tenant', 'organizations'), ('client', 'clients'), ('sender', 'senders'),
    ('source', 'webhook_sources'), ('resource', 'providers')
), required_edges(child, link, parent) AS (
  VALUES ('client', 'organization_id', 'tenant'), ('sender', 'client_id', 'client'),
    ('source', 'sender_id', 'sender'), ('source', 'organization_id', 'tenant'),
    ('resource', 'organization_id', 'tenant')
), identity_kinds AS (
  SELECT kind FROM identity_types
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
), history(relname, required) AS (
  -- Capture records a physical name, not a schema version. Require the links
  -- from the audited contracts even after a column rename or name reuse.
  -- Only established organization-only subjects can omit secondary evidence.
  VALUES
    ('branches', '{id,organization_id}'::text[]),
    ('rbac_roles', '{id,organization_id}'),
    ('rbac_role_permissions', '{id,organization_id,role_id}'),
    ('rbac_user_role_assignments', '{id,organization_id,role_id,user_id}'),
    ('canonical_cities', '{id,organization_id}'),
    ('canonical_districts', '{id,organization_id,city_id}'),
    ('mapping_configs', '{id,organization_id}'),
    ('users', '{access_scope_type,access_scope_id}'),
    ('tenant_user_invite_requests', '{id,access_scope_type,access_scope_id,role_id}'),
    ('label_design_drafts', '{scope_type,scope_id}'),
    ('label_design_drafts_p0', '{scope_type,scope_id}'),
    ('workflow_schedule_triggers', '{scope_type,scope_id}'),
    ('ui_event_log', '{scope_type,scope_id}'),
    ('capability_grant_requests', '{scope_type,scope_id}'),
    ('automation_asset_listings', '{owner_scope_type,owner_scope_id}'),
    ('automation_asset_installs', '{target_scope_type,target_scope_id}'),
    ('integration_connections', '{owner_scope_type,owner_scope_id,provider_id}'),
    ('integration_connection_oauth_attempts', '{owner_scope_type,owner_scope_id}'),
    ('provider_usage_tracking', '{provider_id,client_id,sender_id}'),
    ('api_gateway_rate_limits', '{id,source_id}'),
    ('api_gateway_requests', '{source_id,client_id,sender_id}'),
    ('webhook_source_token_history', '{source_id,client_id,sender_id}'),
    ('intake_auth_rejections', '{source_id,client_id,sender_id}'),
    ('shipments', '{client_id,sender_id}'),
    ('shipments_p0', '{client_id,sender_id}'),
    ('shipment_boxes', '{shipment_id,client_id}'),
    ('mis_sort_exceptions', '{shipment_id,shipment_client_id}'),
    ('zone_override_requests', '{shipment_id,shipment_client_id}'),
    ('settings', '{id,scope_type,scope_id,scope_hash,settings_version_id}'),
    ('settings_versions_p0', '{id,scope_type,scope_id,scope_hash}'),
    ('settings_cache', '{id,settings_scope_id,settings_scope_hash,settings_version_id}'),
    ('api_route_packs', '{scope_type,scope_id}')
), subject_links(child, field, parent) AS (
  -- Unlike registry identities, these parents are ordinary audited rows.
  -- Use the same links for reverse discovery, proof and retention.
  VALUES ('canonical_districts', 'city_id', 'canonical_cities'),
    ('tenant_user_invite_requests', 'role_id', 'rbac_roles'),
    ('rbac_role_permissions', 'role_id', 'rbac_roles'),
    ('rbac_user_role_assignments', 'role_id', 'rbac_roles'),
    ('rbac_user_role_assignments', 'user_id', 'users'),
    ('settings', 'settings_version_id', 'settings_versions_p0'),
    ('settings_cache', 'settings_version_id', 'settings_versions_p0'),
    -- Discover reverse edges even for children outside the eligible contracts.
    ('calendar_events', 'city_id', 'canonical_cities'),
    ('zone_districts', 'canonical_district_id', 'canonical_districts'),
    ('commercial_agreement_terms', 'settings_version_id', 'settings_versions_p0'),
    ('workflow_binding_dispatches', 'settings_version_id', 'settings_versions_p0')
), scope_relations AS MATERIALIZED (
  SELECT c.relname::text, c.oid, c.relname LIKE 'settings%' OR c.relname = 'api_route_packs' AS is_settings,
    c.relkind, c.relispartition,
    CASE WHEN c.relname IN ('settings', 'settings_cache', 'settings_versions_p0') THEN
      (SELECT i.indisvalid AND pg_get_indexdef(i.indexrelid, 1, true) = 'id'
        AND CASE WHEN c.relname = 'settings_versions_p0'
          THEN i.indnkeyatts = 2 AND pg_get_indexdef(i.indexrelid, 2, true) = 'scope_hash'
          ELSE i.indnkeyatts = 1 END
       FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary)
    ELSE true END AS key_valid,
    (SELECT p.relname FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhparent
      WHERE i.inhrelid = c.oid AND c.relispartition AND p.relnamespace = c.relnamespace) AS parent,
    ARRAY(SELECT attname::text FROM pg_attribute WHERE attrelid = c.oid AND NOT attisdropped
      AND (c.relname NOT IN ('settings', 'settings_cache', 'settings_versions_p0')
        OR atttypid = CASE WHEN attname = 'scope_type' THEN 'text'::regtype ELSE 'uuid'::regtype END)
      AND attname IN ('id', 'organization_id', 'client_id', 'sender_id', 'provider_id', 'webhook_source_id',
        'source_id', 'shipment_client_id', 'shipment_id', 'scope_hash', 'settings_scope_hash',
        'city_id', 'role_id', 'user_id', 'settings_version_id',
        'scope_type', 'scope_id', 'settings_scope_id', 'access_scope_type', 'access_scope_id',
        'owner_scope_type', 'owner_scope_id', 'target_scope_type', 'target_scope_id') ORDER BY attname) AS keys
  FROM pg_class c
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
  LIMIT :scope_rows + 1
), scoped_tables AS MATERIALIZED (
  SELECT relname FROM scope_relations WHERE is_settings
), contracts AS MATERIALIZED (
  SELECT jsonb_object_agg(relname, keys) FILTER (WHERE key_valid AND CASE
    WHEN relname IN ('settings_versions_p0', 'label_design_drafts_p0', 'shipments_p0')
      THEN relkind = 'r' AND relispartition AND parent = left(relname, -3)
    WHEN relname IN ('settings', 'settings_cache') THEN relkind = 'r' AND NOT relispartition
    ELSE true END) AS columns_by_table,
    (SELECT jsonb_object_agg(relname, required) FROM history) AS required_by_table
  FROM scope_relations
), owners AS MATERIALIZED (
  -- Index the bounded candidates once. The settings ledger can be much larger and
  -- the planner deliberately disables joins that could spill its payloads.
  SELECT jsonb_object_agg(id, jsonb_build_object('kind', kind, 'org', org, 'parent', parent,
    'sender', binding.sender_id)) AS by_id
  FROM fixture_scopes LEFT JOIN (
    -- The identity checks below require this value to be stable across all images.
    SELECT id, min(sender_id) AS sender_id FROM identity_history WHERE kind = 'webhook_sources' GROUP BY id
  ) AS binding USING (id) WHERE id IS NOT NULL
), registered AS MATERIALIZED (
  -- normalize_scope_type_v1 considers every enabled canonical name first.
  -- Keep unsupported entries (including the root) so aliases cannot hide them.
  SELECT r.scope_type, r.entity_table, r.ladder_rank, t.kind
  FROM public.scope_type_registry r LEFT JOIN pg_class c ON c.oid = r.entity_table
    AND r.id_column = 'id' AND c.relnamespace = 'public'::regnamespace
  LEFT JOIN identity_types t ON t.scope_type = r.scope_type AND t.kind = c.relname
  WHERE r.is_enabled
), scope_types AS MATERIALIZED (
  SELECT jsonb_object_agg(name, kind) AS by_type,
    count(*) = count(DISTINCT name) AND bool_and(name = lower(btrim(name)) AND name <> '') AS unambiguous
  FROM (
    SELECT scope_type AS name, kind FROM registered
    UNION ALL SELECT a.alias, r.kind FROM public.scope_type_aliases a JOIN registered r USING (scope_type)
  ) AS names
), registered_edges AS (
  SELECT c.scope_type AS child, e.child_parent_column AS link, p.scope_type AS parent
  FROM public.scope_ladder_edges e
  LEFT JOIN registered c ON c.scope_type = e.child_scope_type AND c.entity_table = e.child_table
    AND e.child_id_column = 'id' AND c.kind IS NOT NULL
  LEFT JOIN registered p ON p.scope_type = e.parent_scope_type AND p.kind IS NOT NULL
  WHERE e.is_enabled
), dependencies AS NOT MATERIALIZED (
  -- The ledger takes its organization from the new image first. Look for
  -- fixture evidence on either side and in the pre-redaction primary key.
  -- The same evidence nominates events for validation and protects young chains.
  -- The captured PK normally belongs to NEW. Never let it hide OLD.id.
  SELECT a.*, ARRAY(SELECT a.table_name || '/' || (image ->> 'id')
      FROM (VALUES (a.pk), (a.row_old), (a.row_new)) AS images(image)
      WHERE image ->> 'id' IS NOT NULL) AS subject_keys,
    ARRAY(SELECT l.parent || '/' || (image ->> l.field)
      FROM (VALUES (a.pk), (a.row_old), (a.row_new)) AS images(image)
      JOIN subject_links l ON l.child = a.table_name AND image ->> l.field IS NOT NULL) AS parents,
    ARRAY[a.organization_id::text] || ARRAY(
      SELECT ref FROM (VALUES (a.row_old), (a.row_new), (a.pk)) AS images(image)
      CROSS JOIN LATERAL unnest(ARRAY[
        CASE WHEN a.table_name IN (SELECT kind FROM identity_kinds) THEN image ->> 'id' END,
        image ->> 'organization_id', image ->> 'client_id', image ->> 'sender_id',
        image ->> 'webhook_source_id', image ->> 'provider_id', image ->> 'shipment_client_id',
        CASE WHEN required_by_table -> a.table_name ? 'source_id' THEN image ->> 'source_id' END,
        image ->> 'scope_id', image ->> 'settings_scope_id', image ->> 'scope_hash', image ->> 'settings_scope_hash',
        image ->> 'access_scope_id', image ->> 'owner_scope_id', image ->> 'target_scope_id'
      ]) AS refs(ref)
      WHERE a.schema_name = 'public' AND ref IS NOT NULL
  ) AS refs
  FROM public.audit_table_changes a CROSS JOIN contracts
), subject_events AS MATERIALIZED (
  -- Index each nominated event once. Its keys must agree before admission.
  -- Probe this index with every key of every event, even on other leaves.
  SELECT a.table_name, a.subject_keys[1] AS subject_key, a.parents, a.created_at >= to_timestamp(:cutoff) AS young,
    a.row_old IS NULL AS inserted, a.row_new IS NULL AS removed,
    CASE WHEN a.table_name IN (SELECT relname FROM scoped_tables)
      THEN coalesce(a.row_new ->> 'scope_id', a.row_old ->> 'scope_id',
        a.row_new ->> 'settings_scope_id', a.row_old ->> 'settings_scope_id')
      ELSE a.organization_id::text END AS owner_key
  FROM dependencies a CROSS JOIN owners
  WHERE a.schema_name = 'public' AND a.subject_keys[1] IS NOT NULL
    AND a.table_name IN (SELECT relname FROM history) AND by_id ?| a.refs
  LIMIT :scope_rows + 1
), subjects AS MATERIALIZED (
  SELECT jsonb_object_agg(subject_key, owner_key) AS by_subject FROM subject_events
), retained_parents AS (
  SELECT DISTINCT key FROM subject_events CROSS JOIN LATERAL unnest(parents) AS links(key) WHERE young
), young_scopes AS MATERIALIZED (
  SELECT candidate.id
  FROM dependencies AS a CROSS JOIN owners
  CROSS JOIN LATERAL (SELECT DISTINCT id FROM unnest(a.refs) ids(id) WHERE by_id ? id) AS candidate
  WHERE a.created_at >= to_timestamp(:cutoff)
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
  AND (SELECT count(*) FROM subject_events) <= :scope_rows
  AND (SELECT count(*) FROM young_scopes) <= :scope_rows AS scope_complete,
  -- Name the same seven sets for the refusal, never their rows. Each set stops at
  -- one row past the limit, so a larger size only shows that the limit was reached.
  jsonb_build_object('section', 'stop', 'reason', 'fixture-scope-limit', 'scope_rows', :scope_rows,
    'inputs', jsonb_build_object(
      'fixture_events', (SELECT count(*) FROM fixture_events),
      'tenant_children', (SELECT count(*) FROM tenant_children),
      'fixture_senders', (SELECT count(*) FROM fixture_senders),
      'identity_history', (SELECT count(*) FROM identity_history),
      'scope_relations', (SELECT count(*) FROM scope_relations),
      'subject_events', (SELECT count(*) FROM subject_events),
      'young_scopes', (SELECT count(*) FROM young_scopes))) AS scope_limit_stop,
  NOT EXISTS (SELECT 1 FROM fixture_events WHERE id IS NULL OR id = :'unowned'::uuid)
  AND NOT EXISTS (SELECT 1 FROM tenant_children WHERE id IS NULL OR id::uuid = :'unowned'::uuid)
  AND NOT EXISTS (SELECT 1 FROM fixture_senders WHERE id IS NULL OR id::uuid = :'unowned'::uuid)
  AND (SELECT unambiguous FROM scope_types)
  -- Match get_root_scope_type_key_v1 and resolve_organization_id_for_scope_v1.
  AND (SELECT scope_type FROM registered WHERE entity_table IS NULL
       ORDER BY coalesce(ladder_rank, 0), scope_type LIMIT 1) IS NOT NULL
  AND (SELECT scope_type FROM registered WHERE entity_table = 'public.organizations'::regclass
       ORDER BY coalesce(ladder_rank, 0), scope_type LIMIT 1) IS NOT DISTINCT FROM 'tenant'
  AND NOT EXISTS (TABLE required_edges EXCEPT ALL TABLE registered_edges)
  AND NOT EXISTS (TABLE registered_edges EXCEPT ALL TABLE required_edges)
  AND NOT EXISTS (SELECT 1 FROM fixture_scopes GROUP BY id HAVING count(*) > 1)
  AND NOT EXISTS (SELECT 1 FROM subject_events GROUP BY subject_key
    HAVING count(DISTINCT owner_key) > 1 OR count(*) FILTER (WHERE inserted) > 1
      OR count(*) FILTER (WHERE removed) > 1)
  AND NOT EXISTS (
    SELECT 1 FROM subjects CROSS JOIN (
      SELECT 'canonical_cities/' || id::text AS key FROM public.canonical_cities
      UNION ALL SELECT 'rbac_roles/' || id::text FROM public.rbac_roles
      UNION ALL SELECT 'users/' || id::text FROM public.users
    ) current_parents WHERE by_subject ? key
  )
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
  -- Inspect every candidate event before the age test. Opposite images and
  -- unowned ledger keys must not hide an incomplete or transferred subject.
  AND NOT EXISTS (
    SELECT 1 FROM dependencies a
    CROSS JOIN owners CROSS JOIN contracts CROSS JOIN scope_types CROSS JOIN subjects
    CROSS JOIN LATERAL (SELECT columns_by_table -> a.table_name AS declared,
      required_by_table -> a.table_name AS required,
      a.table_name IN (SELECT relname FROM scoped_tables) AS setting,
      a.table_name IN (SELECT kind FROM identity_kinds) AS identity_row) AS contract
    CROSS JOIN LATERAL (VALUES (a.row_old), (a.row_new)) AS images(image)
    CROSS JOIN LATERAL (SELECT CASE
      WHEN a.table_name = 'api_gateway_rate_limits' THEN by_id -> (image ->> 'source_id')
      WHEN setting THEN by_id -> coalesce(image ->> 'scope_id', image ->> 'settings_scope_id')
      WHEN identity_row THEN by_id -> (image ->> 'id')
      ELSE by_id -> a.organization_id::text
    END AS owner) AS subject
    CROSS JOIN LATERAL (SELECT a.row_old IS NOT NULL
      AND a.table_name IN (SELECT table_name FROM subject_events)
      AND (coalesce(a.pk ->> 'id', '') = ''
        OR jsonb_typeof(a.pk -> 'id') NOT IN ('string', 'number')
        OR a.row_old -> 'id' IS DISTINCT FROM a.pk -> 'id'
        OR (a.row_new IS NOT NULL AND a.row_new -> 'id' IS DISTINCT FROM a.pk -> 'id'))
      AS unproven_subject_key) AS proof
    WHERE a.schema_name = 'public' AND (by_id ?| a.refs
        OR by_subject ?| a.subject_keys OR by_subject ?| a.parents
        -- Capture takes the key before redaction and prefers NEW. A missing
        -- or substituted image ID can hide a transfer on this relation.
        OR proof.unproven_subject_key
        -- Unowned counters have no alternate route back to the source.
        OR (a.table_name = 'api_gateway_rate_limits' AND image IS NOT NULL
          AND image ->> 'source_id' IS NULL AND EXISTS (SELECT 1 FROM fixture_scopes WHERE kind = 'webhook_sources')))
      AND (proof.unproven_subject_key OR declared IS NULL OR (NOT identity_row AND required IS NULL)
        OR NOT CASE a.op
          WHEN 'INSERT' THEN a.row_old IS NULL AND a.row_new IS NOT NULL
          WHEN 'DELETE' THEN a.row_old IS NOT NULL AND a.row_new IS NULL
          WHEN 'UPDATE' THEN a.row_old IS NOT NULL AND a.row_new IS NOT NULL
          ELSE false END
        OR (image IS NOT NULL AND (
          jsonb_typeof(image) <> 'object' OR owner IS NULL
          OR a.organization_id NOT IN ((owner ->> 'org')::uuid, :'unowned'::uuid)
          OR (image ->> 'organization_id') <> (owner ->> 'org')
          OR (a.pk ? 'organization_id' AND (a.pk ->> 'organization_id') IS DISTINCT FROM (owner ->> 'org'))
          OR (a.pk ? 'id' AND (a.pk ->> 'id') IS DISTINCT FROM (image ->> 'id'))
          OR (a.row_old IS NOT NULL AND a.row_new IS NOT NULL
            AND a.row_old -> 'id' IS DISTINCT FROM a.row_new -> 'id')
          OR (NOT identity_row AND NOT (image ?& ARRAY(SELECT jsonb_array_elements_text(required))))
          OR (NOT identity_row AND NOT (declared @> required))
          OR (a.table_name = 'api_gateway_rate_limits' AND (image ->> 'id' IS NULL OR a.organization_id <> :'unowned'::uuid
            OR declared ? 'organization_id' OR owner ->> 'kind' <> 'webhook_sources'))
          OR (NOT setting AND NOT identity_row AND a.table_name <> 'api_gateway_rate_limits'
            AND (NOT (declared ? 'organization_id') OR owner ->> 'kind' <> 'organizations'))
          OR (a.subject_keys[1] IS NOT NULL AND by_subject ? a.subject_keys[1]
            AND (by_subject ->> a.subject_keys[1]) IS DISTINCT FROM
              CASE WHEN setting THEN coalesce(image ->> 'scope_id', image ->> 'settings_scope_id')
                ELSE a.organization_id::text END)
          OR EXISTS (
            SELECT 1 FROM subject_links l
            WHERE l.child = a.table_name AND (
              image ->> l.field IS NULL OR image ->> 'id' IS NULL
              OR (a.pk ? l.field AND a.pk -> l.field IS DISTINCT FROM image -> l.field)
              OR (by_subject ->> (l.parent || '/' || (image ->> l.field))) IS DISTINCT FROM
                CASE WHEN setting THEN coalesce(image ->> 'scope_id', image ->> 'settings_scope_id')
                  ELSE owner ->> 'org' END
              OR (NOT setting AND a.row_old IS NOT NULL AND a.row_new IS NOT NULL
                AND a.row_old -> l.field IS DISTINCT FROM a.row_new -> l.field)))
          OR (a.table_name IN ('shipments', 'shipments_p0', 'shipment_boxes') AND image ->> 'client_id' IS NULL)
          OR (a.table_name = 'provider_usage_tracking' AND image ->> 'provider_id' IS NULL)
          OR (a.table_name IN ('api_gateway_requests', 'webhook_source_token_history') AND image ->> 'source_id' IS NULL)
          OR (required ? 'shipment_id' AND (
            image ->> 'shipment_id' IS NULL
            OR (required ? 'shipment_client_id' AND image ->> 'shipment_client_id' IS NULL)
            OR (a.row_old IS NOT NULL AND a.row_new IS NOT NULL
              AND a.row_old -> 'shipment_id' IS DISTINCT FROM a.row_new -> 'shipment_id')
            OR EXISTS (SELECT 1 FROM public.shipments s WHERE s.id = (image ->> 'shipment_id')::uuid
              AND (s.organization_id::text IS DISTINCT FROM (owner ->> 'org')
                OR s.client_id::text IS DISTINCT FROM coalesce(image ->> 'shipment_client_id', image ->> 'client_id')))))
          OR (declared ? 'organization_id' AND (image ->> 'organization_id') IS DISTINCT FROM (owner ->> 'org'))
          OR (identity_row AND (owner ->> 'kind') IS DISTINCT FROM a.table_name)
          OR (setting AND (
            (declared ? 'scope_id' AND image ->> 'scope_id' IS NULL)
            OR (declared ? 'settings_scope_id' AND image ->> 'settings_scope_id' IS NULL)
            OR image ->> 'id' IS NULL
            OR (a.table_name = 'settings_versions_p0' AND (a.pk ->> 'scope_hash' IS NULL OR a.pk ->> 'id' IS NULL))
            OR EXISTS (
              SELECT 1 FROM (VALUES ('scope_id'), ('settings_scope_id'), ('scope_hash'), ('settings_scope_hash')) keys(key)
              CROSS JOIN LATERAL (SELECT coalesce(image ->> 'scope_id', image ->> 'settings_scope_id') AS id) evidence
              WHERE ((declared ? key OR image ? key) AND (image ->> key) IS DISTINCT FROM evidence.id)
                OR (a.pk ? key AND (a.pk ->> key) IS DISTINCT FROM evidence.id)
            )
            OR (a.pk ? 'scope_type' AND a.pk -> 'scope_type' IS DISTINCT FROM image -> 'scope_type')
            -- Cache has no scope_type. Its version above proves the exact
            -- composite (version, hash), including the version's typed scope.
            OR ((a.table_name <> 'settings_cache' OR image ? 'scope_type' OR a.pk ? 'scope_type')
              AND (by_type ->> lower(btrim(image ->> 'scope_type'))) IS DISTINCT FROM (owner ->> 'kind'))
            OR (a.row_old IS NOT NULL AND a.row_new IS NOT NULL AND
              ROW(a.row_old ->> 'scope_id', a.row_old ->> 'settings_scope_id', a.row_old ->> 'scope_type')
              IS DISTINCT FROM ROW(a.row_new ->> 'scope_id', a.row_new ->> 'settings_scope_id', a.row_new ->> 'scope_type'))))
          OR EXISTS (
            SELECT 1 FROM (VALUES ('client_id', 'clients'), ('sender_id', 'senders'),
              ('webhook_source_id', 'webhook_sources'), ('provider_id', 'providers'),
              ('source_id', 'webhook_sources'), ('shipment_client_id', 'clients')) AS links(key, kind)
            CROSS JOIN LATERAL (SELECT by_id -> (image ->> key) AS linked) AS target
            WHERE (key <> 'source_id' OR required ? key)
              AND ((declared ? key AND NOT (image ? key))
              OR (a.pk ? key AND a.pk -> key IS DISTINCT FROM image -> key)
              OR (a.row_old IS NOT NULL AND a.row_new IS NOT NULL
                AND a.row_old -> key IS DISTINCT FROM a.row_new -> key)
              OR (image ->> key IS NOT NULL AND (
                (linked ->> 'kind') IS DISTINCT FROM kind
                OR (linked ->> 'org') IS DISTINCT FROM (owner ->> 'org')
                OR (kind = 'senders' AND image ->> 'client_id' <> linked ->> 'parent')
                OR (kind = 'webhook_sources' AND (
                  (image ->> 'sender_id' IS NOT NULL AND image ->> 'sender_id' IS DISTINCT FROM linked ->> 'sender')
                  OR (image ->> 'client_id' IS NOT NULL AND linked ->> 'sender' IS NOT NULL
                    AND image ->> 'client_id' IS DISTINCT FROM by_id -> (linked ->> 'sender') ->> 'parent')))
                OR (key = 'shipment_client_id' AND image ->> 'client_id' <> image ->> key)
                OR (setting AND owner ->> 'kind' = kind AND image ->> key <>
                  coalesce(image ->> 'scope_id', image ->> 'settings_scope_id')))))
          )
          -- Only ownership pairs participate. Policy and template provenance
          -- describe how a value was chosen, not who owns the audited row.
          OR EXISTS (
            SELECT 1 FROM (VALUES ('scope_type', 'scope_id'), ('access_scope_type', 'access_scope_id'),
              ('owner_scope_type', 'owner_scope_id'), ('target_scope_type', 'target_scope_id')) AS pairs(t, k)
            CROSS JOIN LATERAL (SELECT by_type ->> lower(btrim(image ->> t)) AS kind,
              by_id -> (image ->> k) AS linked) AS target
            WHERE NOT (setting AND k = 'scope_id')
              AND (declared ?| ARRAY[t,k] OR a.row_old ?| ARRAY[t,k] OR a.row_new ?| ARRAY[t,k])
              AND (NOT (image ?& ARRAY[t,k])
                OR (a.pk ? t AND a.pk -> t IS DISTINCT FROM image -> t)
                OR (a.pk ? k AND a.pk -> k IS DISTINCT FROM image -> k)
                OR (a.row_old IS NOT NULL AND a.row_new IS NOT NULL AND
                  ROW(a.row_old -> t, a.row_old -> k) IS DISTINCT FROM ROW(a.row_new -> t, a.row_new -> k))
                OR NOT CASE
                  WHEN k = 'access_scope_id' AND a.table_name IN ('users', 'tenant_user_invite_requests')
                    AND kind = 'organizations' THEN image -> k = 'null'::jsonb
                  WHEN k = 'scope_id' AND a.table_name = 'capability_grant_requests'
                    AND kind = 'organizations' AND image -> k = 'null'::jsonb THEN true
                  WHEN k = 'scope_id' AND a.table_name = 'ui_event_log'
                    AND image -> t = 'null'::jsonb AND image -> k = 'null'::jsonb THEN true
                  ELSE kind IS NOT NULL AND kind IS NOT DISTINCT FROM (linked ->> 'kind')
                    AND (linked ->> 'org') IS NOT DISTINCT FROM (owner ->> 'org')
                    AND (k <> 'access_scope_id' OR kind IN ('clients', 'senders'))
                  END
                OR (kind = 'webhook_sources' AND image ->> 'webhook_source_id' <> image ->> k)
                OR (kind = 'providers' AND image ->> 'provider_id' <> image ->> k)
                OR (kind = 'clients' AND image ->> 'client_id' <> image ->> k)
                OR (kind = 'senders' AND (image ->> 'sender_id' <> image ->> k
                  OR image ->> 'client_id' <> linked ->> 'parent')))
          )
        )))
  ) AS ownership_clear,
  -- Bind the preview to the full registry and physical contracts, even when
  -- a configuration change would leave the same number of rows eligible.
  encode(sha256(convert_to(ROW(
    (SELECT jsonb_agg(r ORDER BY r.scope_type) FROM public.scope_type_registry r),
    (SELECT jsonb_agg(a ORDER BY a.alias) FROM public.scope_type_aliases a),
    (SELECT jsonb_agg(e ORDER BY e.child_scope_type, e.parent_scope_type) FROM public.scope_ladder_edges e),
    (SELECT jsonb_agg(c ORDER BY c.oid) FROM scope_relations c)
  )::text, 'UTF8')), 'hex') AS ownership_digest,
  (SELECT count(*) FROM removed_orgs) AS removed_fixture_tenants,
  format($predicate$
    a.created_at < to_timestamp(%1$L)
    AND NOT (ARRAY[a.table_name || '/' || (a.pk ->> 'id'), a.table_name || '/' || (a.row_old ->> 'id'),
      a.table_name || '/' || (a.row_new ->> 'id')] && %9$L::text[]) AND (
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
    ARRAY(SELECT kind FROM identity_kinds), ARRAY(SELECT id FROM fixture_scopes),
    ARRAY(SELECT key FROM retained_parents)) AS fixture_match
\gset
\if :scope_complete
\else
\echo :scope_limit_stop
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif
\if :ownership_clear
\else
\echo '{"section":"stop","reason":"fixture-ownership-ambiguous"}'
ROLLBACK;
DO $$ BEGIN RAISE EXCEPTION 'DEV purge refused'; END $$;
\endif
