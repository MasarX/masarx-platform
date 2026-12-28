-- An imported row writes only records of the organization its import belongs to.
--
-- Nothing is importable by default. For everyone except platform staff, an import may write only a table that
-- tabular_import_ownership_v1() lists, and every record it writes, changes or links to has to lead to the organization
-- of the import by the path that list names; to its client and sender too when the import names them. A table, a link or
-- an unlinked id that has no rule is refused. Adding an importable table means adding its rule there.
--
-- The list holds what the import screens let an organization or client complete today: their own clients, senders,
-- recipients, addresses, shipments and support cases, the boxes, numbers and transfer lines of shipments, and labels. Other tables
-- have no importable field, or belong to the platform: accounts, organizations, workflows, API routes, shared lookups,
-- logs and queues.
--
-- The check runs before a row is matched, so the answer is the same for a record that does not exist, and again before
-- it is written, on the record as it will be. An empty organization, client or sender cell takes the value of the
-- import, like a column that is absent.
--
-- An import for one sender finds only recipients of that sender and those its client shares. It may link to and add
-- shared recipients, as creating a shipment does, but not change them.
--
-- Platform access needs two things: the prepare step noted it in prepared_by_platform, which browser accounts cannot
-- write, and the creator still is active platform staff outside a support session. A run without a creator has none.
-- A run that platform staff prepared before this migration keeps working for the listed tables and is prepared again
-- for the others.
--
-- Grants: the new functions run for service_role and postgres only. The replaced functions keep their signatures and
-- grants, so the prior release keeps working.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.tabular_import_runs ADD COLUMN prepared_by_platform BOOLEAN NOT NULL DEFAULT FALSE;
COMMENT ON COLUMN public.tabular_import_runs.prepared_by_platform IS
  'Set by the prepare step when platform staff outside a support session prepared the run.';

CREATE FUNCTION public.tabular_import_ownership_v1()
RETURNS TABLE(
  relation TEXT, owner_field TEXT, owner_relation TEXT, client_field TEXT, sender_field TEXT, sender_shared BOOLEAN,
  writes INTEGER, links INTEGER
)
LANGUAGE sql
IMMUTABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
-- owner_field: the field that names the organization, or the parent record in owner_relation that leads to it.
-- client_field, sender_field: the fields that name them, where the table has them. Otherwise the parents decide.
-- sender_shared: an empty sender means that the whole client shares the record.
-- writes, links: the narrowest import that may write the table or link to it: 1 organization, 2 client, 3 sender. 0 is none.
  VALUES
    ('public.clients',                    'organization_id', NULL, 'id', NULL, FALSE, 2, 3),
    ('public.recipients',                 'organization_id', NULL, 'client_id', 'owner_sender_id', TRUE, 3, 3),
    ('public.addresses',                  'organization_id', NULL, 'client_id', NULL, FALSE, 3, 3),
    ('public.shipments',                  'organization_id', NULL, 'client_id', 'sender_id', FALSE, 3, 3),
    ('public.shipment_boxes',             'shipment_id', 'public.shipments', 'client_id', NULL, FALSE, 3, 0),
    ('public.shipment_reference_numbers', 'shipment_id', 'public.shipments', 'client_id', NULL, FALSE, 3, 0),
    ('public.warehouse_transfer_items',   'transfer_id', 'public.warehouse_transfers', 'client_id', NULL, FALSE, 2, 0),
    ('public.support_cases',              'organization_id', NULL, 'client_id', 'sender_id', FALSE, 3, 0),
    ('public.label_design_tokens',        'template_id', 'public.label_template_specs', NULL, NULL, FALSE, 3, 0),
    ('public.label_sections',             'template_id', 'public.label_template_specs', NULL, NULL, FALSE, 3, 0),
    -- The screens read senders through this view. A file can be checked against it; the writer takes tables only.
    ('public.v_sender_summary',           'client_id', 'public.clients', 'client_id', 'id', FALSE, 3, 0),
    -- Only linked to
    ('public.senders',                    'client_id', 'public.clients', 'client_id', 'id', FALSE, 0, 3),
    ('public.warehouse_transfers',        'organization_id', NULL, NULL, NULL, FALSE, 0, 2),
    ('public.label_template_specs',       'organization_id', NULL, NULL, NULL, FALSE, 0, 3),
    ('public.users',                      'organization_id', NULL, NULL, NULL, FALSE, 0, 3)
$function$;

CREATE FUNCTION public.tabular_import_by_platform_v1(p_run public.tabular_import_runs)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT COALESCE(p_run.prepared_by_platform, FALSE) AND EXISTS (
    SELECT 1 FROM public.users u
     WHERE u.id = p_run.created_by AND u.access_scope_type = 'platform' AND u.status = 'active'
       AND (public.support_session_for_user_v1(u.id)).id IS NULL
  );
$function$;

CREATE FUNCTION public.tabular_import_record_outside_v1(
  p_run public.tabular_import_runs,
  p_relation REGCLASS,
  p_record JSONB,
  p_platform BOOLEAN,
  p_use TEXT,
  p_table JSONB DEFAULT NULL
)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
-- Returns the first field that puts a complete record outside the run, or NULL when the record is inside. p_use says what
-- the import does with it: create, update or link.
DECLARE
  v_rule RECORD;
  v_id UUID;
  v_client_id UUID;
  v_scope_type TEXT;
  v_parent JSONB;
BEGIN
  IF p_table IS NULL THEN
    SELECT * INTO v_rule FROM public.tabular_import_ownership_v1() o WHERE o.relation::regclass = p_relation;
  ELSE
    SELECT * INTO v_rule FROM jsonb_to_record(NULLIF(p_table->'rule', 'null'::jsonb)) AS o(
      relation TEXT, owner_field TEXT, owner_relation TEXT, client_field TEXT, sender_field TEXT, sender_shared BOOLEAN, writes INTEGER, links INTEGER
    );
  END IF;
  IF p_platform THEN
    -- Platform staff also reach tables without a rule. A record there may belong to nobody; the owners it does name have
    -- to match the run.
    IF v_rule.relation IS NULL THEN
      SELECT NULL::text AS relation, CASE WHEN p_record->>'organization_id' IS NOT NULL THEN 'organization_id' END AS owner_field, NULL::text AS owner_relation,
             CASE WHEN p_record->>'client_id' IS NOT NULL THEN 'client_id' END AS client_field,
             CASE WHEN p_record->>'sender_id' IS NOT NULL THEN 'sender_id' END AS sender_field, FALSE AS sender_shared, 0 AS writes, 0 AS links
        INTO v_rule;
    END IF;
  ELSIF v_rule.relation IS NULL
     OR (CASE p_use WHEN 'link' THEN v_rule.links ELSE v_rule.writes END)
        < (CASE WHEN p_run.sender_id IS NOT NULL THEN 3 WHEN p_run.client_id IS NOT NULL THEN 2 ELSE 1 END) THEN
    RETURN 'resource';
  END IF;

  IF v_rule.owner_relation IS NULL AND v_rule.owner_field IS NOT NULL
     AND public.mapping_studio_try_uuid_v1(p_record->>v_rule.owner_field) IS DISTINCT FROM p_run.organization_id THEN
    RETURN v_rule.owner_field;
  END IF;

  IF v_rule.relation IS NOT NULL AND p_record ? 'organization_id'
     AND public.mapping_studio_try_uuid_v1(p_record->>'organization_id') IS DISTINCT FROM p_run.organization_id THEN
    RETURN 'organization_id';
  END IF;

  IF v_rule.client_field IS NOT NULL THEN
    v_id := public.mapping_studio_try_uuid_v1(p_record->>v_rule.client_field);
    IF p_run.client_id IS NOT NULL AND v_id IS DISTINCT FROM p_run.client_id THEN
      RETURN v_rule.client_field;
    ELSIF p_record->>v_rule.client_field IS NOT NULL AND v_rule.client_field <> 'id' AND NOT EXISTS (
      SELECT 1 FROM public.clients c WHERE c.id = v_id AND c.organization_id = p_run.organization_id
    ) THEN
      RETURN v_rule.client_field;
    END IF;
  END IF;

  -- An import for one sender may use and add a record that its whole client shares, but not change one.
  IF v_rule.sender_field IS NOT NULL AND NOT (v_rule.sender_shared AND p_use <> 'update' AND p_record->>v_rule.sender_field IS NULL) THEN
    v_id := public.mapping_studio_try_uuid_v1(p_record->>v_rule.sender_field);
    IF p_run.sender_id IS NOT NULL AND v_id IS DISTINCT FROM p_run.sender_id THEN
      RETURN v_rule.sender_field;
    ELSIF p_record->>v_rule.sender_field IS NOT NULL AND v_rule.sender_field <> 'id' AND NOT EXISTS (
      SELECT 1 FROM public.senders s JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = v_id AND c.organization_id = p_run.organization_id AND (p_run.client_id IS NULL OR c.id = p_run.client_id)
    ) THEN
      RETURN v_rule.sender_field;
    END IF;
  END IF;

  -- An account or a label template can belong to one client or sender. An import for a client uses only those of that
  -- client, and the accounts of the organization itself.
  IF p_run.client_id IS NOT NULL AND p_relation IN ('public.users'::regclass, 'public.label_template_specs'::regclass) THEN
    v_scope_type := COALESCE(p_record->>'access_scope_type', p_record->>'template_scope_type');
    v_id := public.mapping_studio_try_uuid_v1(COALESCE(p_record->>'access_scope_id', p_record->>'template_scope_id'));
    v_client_id := CASE v_scope_type WHEN 'client' THEN v_id WHEN 'sender' THEN (SELECT s.client_id FROM public.senders s WHERE s.id = v_id) END;
    IF NOT (p_relation = 'public.users'::regclass AND v_scope_type = 'tenant') AND (
      v_client_id IS DISTINCT FROM p_run.client_id OR (p_run.sender_id IS NOT NULL AND (v_scope_type <> 'sender' OR v_id <> p_run.sender_id))
    ) THEN
      RETURN 'scope_type';
    END IF;
  END IF;

  IF v_rule.owner_relation IS NOT NULL THEN
    EXECUTE format('SELECT to_jsonb(p) FROM %s p WHERE p.id = $1 LIMIT 1', v_rule.owner_relation::regclass)
      INTO v_parent USING public.mapping_studio_try_uuid_v1(p_record->>v_rule.owner_field);
    IF v_parent IS NULL
       OR public.tabular_import_record_outside_v1(p_run, v_rule.owner_relation::regclass, v_parent, p_platform, 'link') IS NOT NULL THEN
      RETURN v_rule.owner_field;
    END IF;
  END IF;

  RETURN NULL;
END;
$function$;

CREATE FUNCTION public.tabular_import_table_v1(p_relation REGCLASS)
RETURNS JSONB
LANGUAGE sql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
-- What the check needs to know about a table. An import asks once and uses the answer for every row. "rule": its ownership
-- rule. "columns": an empty record. "links": its links apart from the organization, client and sender; "matches" finds the parent of the record in $1. A field that holds an id without a link has no parent. "owned": the
-- parent can name an organization.
  SELECT jsonb_build_object(
    'rule', (SELECT to_jsonb(o) FROM public.tabular_import_ownership_v1() o WHERE o.relation::regclass = p_relation),
    'columns', (SELECT jsonb_object_agg(a.attname, NULL::text) FROM pg_attribute a WHERE a.attrelid = p_relation AND a.attnum > 0 AND NOT a.attisdropped),
    'links', COALESCE(jsonb_agg(to_jsonb(l)), '[]'::jsonb)
  ) FROM (
    SELECT k.confrelid::regclass::text AS parent,
           min(child.attname::text) FILTER (WHERE NOT own.scope) AS field,
           string_agg(format(CASE WHEN own.scope THEN '($1->>%2$L IS NULL OR p.%1$I = ($1->>%2$L)::%3$s)' ELSE 'p.%1$I = ($1->>%2$L)::%3$s' END,
             parent.attname, child.attname, format_type(parent.atttypid, parent.atttypmod)), ' AND ') AS matches,
           array_agg(child.attname::text) FILTER (WHERE NOT own.scope) AS fields,
           EXISTS (SELECT 1 FROM public.tabular_import_ownership_v1() o WHERE o.relation::regclass = k.confrelid::regclass) OR EXISTS (
             SELECT 1 FROM pg_attribute a WHERE a.attrelid = k.confrelid AND a.attname = 'organization_id' AND NOT a.attisdropped
           ) AS owned
      FROM pg_constraint k
     CROSS JOIN LATERAL unnest(k.conkey, k.confkey) AS pair(child_no, parent_no)
      JOIN pg_attribute child ON child.attrelid = k.conrelid AND child.attnum = pair.child_no
      JOIN pg_attribute parent ON parent.attrelid = k.confrelid AND parent.attnum = pair.parent_no
     CROSS JOIN LATERAL (
       SELECT child.attname IN ('id', 'organization_id', 'client_id', 'shipment_client_id', 'sender_id', 'owner_sender_id') AS scope
     ) own
     WHERE k.conrelid = p_relation AND k.contype = 'f' AND k.conparentid = 0
     GROUP BY k.oid, k.confrelid
    HAVING bool_or(NOT own.scope)
    UNION ALL
    SELECT NULL, a.attname::text, NULL, ARRAY[a.attname::text], FALSE
      FROM pg_attribute a
     WHERE a.attrelid = p_relation AND a.attnum > 0 AND NOT a.attisdropped AND a.atttypid IN ('uuid'::regtype, 'uuid[]'::regtype)
       AND a.attname NOT IN ('id', 'organization_id', 'client_id', 'shipment_client_id', 'sender_id', 'owner_sender_id')
       AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = p_relation AND k.contype = 'f' AND a.attnum = ANY (k.conkey))
  ) l;
$function$;

CREATE FUNCTION public.tabular_import_row_outside_v1(
  p_run public.tabular_import_runs,
  p_relation TEXT,
  p_row JSONB,
  p_id_column TEXT,
  p_target_record_id TEXT,
  p_platform BOOLEAN DEFAULT NULL,
  p_table JSONB DEFAULT NULL
)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
-- Returns the first field that points outside the run, or NULL when the row may be written. "resource": the run may not
-- write this table at all. p_platform and p_table spare a file with many rows from asking again for each row.
DECLARE
  v_relation REGCLASS := to_regclass(CASE WHEN p_relation LIKE '%.%' THEN p_relation ELSE 'public.' || p_relation END);
  v_row JSONB := COALESCE(p_row, '{}'::jsonb);
  v_id_column TEXT := COALESCE(NULLIF(btrim(COALESCE(p_id_column, '')), ''), 'id');
  v_platform BOOLEAN := COALESCE(p_platform, public.tabular_import_by_platform_v1(p_run));
  v_table JSONB := COALESCE(p_table, public.tabular_import_table_v1(v_relation));
  v_use TEXT := CASE WHEN NULLIF(btrim(COALESCE(p_target_record_id, '')), '') IS NULL THEN 'create' ELSE 'update' END;
  v_id_type TEXT;
  v_record JSONB;
  v_outside TEXT;
  v_link RECORD;
  v_parent JSONB;
BEGIN
  IF v_relation IS NULL THEN
    RETURN 'resource';
  END IF;

  IF v_use = 'update' THEN
    SELECT format_type(a.atttypid, a.atttypmod) INTO v_id_type FROM pg_attribute a
     WHERE a.attrelid = v_relation AND a.attname = v_id_column AND a.attnum > 0 AND NOT a.attisdropped;
    IF v_id_type IS NULL THEN
      RETURN v_id_column;
    END IF;
    BEGIN
      EXECUTE format('SELECT to_jsonb(t) FROM %s t WHERE t.%I = $1::%s', v_relation, v_id_column, v_id_type) INTO v_record USING p_target_record_id;
    EXCEPTION
      WHEN data_exception THEN
        v_record := NULL;
    END;
    v_outside := CASE WHEN v_record IS NULL THEN v_id_column
      ELSE public.tabular_import_record_outside_v1(p_run, v_relation, v_record, v_platform, v_use, v_table) END;
    IF v_outside IS NOT NULL THEN
      RETURN CASE v_outside WHEN 'resource' THEN v_outside ELSE v_id_column END;
    END IF;
  ELSE
    -- A new record starts empty, so a missing owner counts as missing.
    v_record := v_table->'columns';
  END IF;

  -- The writer never sets the id, so the row cannot claim one.
  v_record := v_record || (v_row - v_id_column);
  v_outside := public.tabular_import_record_outside_v1(p_run, v_relation, v_record, v_platform, v_use, v_table);
  IF v_outside IS NOT NULL THEN
    RETURN v_outside;
  END IF;

  FOR v_link IN
    SELECT l.* FROM jsonb_to_recordset(v_table->'links')
      AS l(parent TEXT, field TEXT, matches TEXT, fields TEXT[], owned BOOLEAN)
     WHERE EXISTS (SELECT 1 FROM unnest(l.fields) f WHERE v_row ? f AND f <> v_id_column)
       AND NOT EXISTS (SELECT 1 FROM unnest(l.fields) f WHERE v_record->>f IS NULL)
  LOOP
    IF v_platform AND NOT v_link.owned THEN
      CONTINUE;
    ELSIF v_link.parent IS NULL THEN
      RETURN v_link.field;
    END IF;
    BEGIN
      EXECUTE format('SELECT to_jsonb(p) FROM %s p WHERE %s LIMIT 1', v_link.parent, v_link.matches) INTO v_parent USING v_record;
    EXCEPTION
      WHEN data_exception THEN
        v_parent := NULL;
    END;
    IF v_parent IS NULL OR public.tabular_import_record_outside_v1(p_run, v_link.parent::regclass, v_parent, v_platform, 'link') IS NOT NULL THEN
      RETURN v_link.field;
    END IF;
  END LOOP;

  RETURN NULL;
END;
$function$;

CREATE FUNCTION public.tabular_import_match_in_run_v1(
  p_run public.tabular_import_runs,
  p_relation TEXT,
  p_id_column TEXT,
  p_row JSONB,
  p_identity_columns TEXT[]
)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
-- Finds the existing record of a row among those the run may use. The general match compares the organization, client and
-- sender of the row. Where a sender can own a record that its client otherwise shares, an import for one sender sees the
-- records of that sender and the shared ones, never those of another sender.
DECLARE
  v_relation REGCLASS := to_regclass(CASE WHEN p_relation LIKE '%.%' THEN p_relation ELSE 'public.' || p_relation END);
  v_sender_field TEXT;
  v_count INTEGER;
  v_id TEXT;
BEGIN
  IF p_run.sender_id IS NOT NULL THEN
    SELECT o.sender_field INTO v_sender_field FROM public.tabular_import_ownership_v1() o WHERE o.sender_shared AND o.relation::regclass = v_relation;
  END IF;
  IF v_sender_field IS NULL THEN
    RETURN public.tabular_import_match_target_v1(p_relation, p_id_column, p_row, p_identity_columns);
  END IF;
  IF COALESCE(cardinality(p_identity_columns), 0) = 0 OR EXISTS (SELECT 1 FROM unnest(p_identity_columns) c WHERE p_row->>c IS NULL) THEN
    RETURN jsonb_build_object('match_count', 0, 'target_record_id', NULL);
  END IF;
  EXECUTE format(
    'SELECT count(*)::int, min(m.id) FROM (SELECT t.%1$I::text AS id FROM %2$s t, jsonb_populate_record(NULL::%2$s, $1) r
      WHERE t.organization_id = $2 AND t.client_id = $3 AND (t.%3$I IS NULL OR t.%3$I = $4) AND %4$s LIMIT 2) m',
    COALESCE(NULLIF(btrim(p_id_column), ''), 'id'), v_relation, v_sender_field,
    (SELECT string_agg(format('t.%1$I = r.%1$I', c), ' AND ') FROM unnest(p_identity_columns) c)
  ) INTO v_count, v_id USING p_row, p_run.organization_id, p_run.client_id, p_run.sender_id;
  RETURN jsonb_build_object('match_count', v_count, 'target_record_id', v_id);
END;
$function$;

CREATE FUNCTION public.tabular_import_row_outside_diagnostic_v1(p_field TEXT, p_row_number INTEGER)
RETURNS JSONB
LANGUAGE sql
IMMUTABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT jsonb_build_array(jsonb_build_object(
    'level', 'error',
    'blocking', TRUE,
    'code', 'record_outside_organization',
    'fieldPath', p_field,
    'message', format('Row %s uses a value for %s that is not available in this organization.', p_row_number, p_field),
    'why', 'An import can only use and change records of its own organization, client and sender.',
    'recommended_fix', 'Use a record of this organization, or remove the column from the mapping.'
  ));
$function$;

REVOKE ALL ON FUNCTION public.tabular_import_ownership_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tabular_import_ownership_v1() TO service_role;
REVOKE ALL ON FUNCTION public.tabular_import_by_platform_v1(public.tabular_import_runs) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tabular_import_by_platform_v1(public.tabular_import_runs) TO service_role;
REVOKE ALL ON FUNCTION public.tabular_import_record_outside_v1(public.tabular_import_runs, REGCLASS, JSONB, BOOLEAN, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tabular_import_record_outside_v1(public.tabular_import_runs, REGCLASS, JSONB, BOOLEAN, TEXT, JSONB) TO service_role;
REVOKE ALL ON FUNCTION public.tabular_import_table_v1(REGCLASS) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tabular_import_table_v1(REGCLASS) TO service_role;
REVOKE ALL ON FUNCTION public.tabular_import_row_outside_v1(public.tabular_import_runs, TEXT, JSONB, TEXT, TEXT, BOOLEAN, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tabular_import_row_outside_v1(public.tabular_import_runs, TEXT, JSONB, TEXT, TEXT, BOOLEAN, JSONB) TO service_role;
REVOKE ALL ON FUNCTION public.tabular_import_match_in_run_v1(public.tabular_import_runs, TEXT, TEXT, JSONB, TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tabular_import_match_in_run_v1(public.tabular_import_runs, TEXT, TEXT, JSONB, TEXT[]) TO service_role;
REVOKE ALL ON FUNCTION public.tabular_import_row_outside_diagnostic_v1(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tabular_import_row_outside_diagnostic_v1(TEXT, INTEGER) TO service_role;

CREATE OR REPLACE FUNCTION public.tabular_import_prepare_base_v1(p_payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_payload JSONB := COALESCE(p_payload, '{}'::jsonb);
  v_user_id UUID := auth.uid();
  v_scope_resolution JSONB := public.ui_resolve_import_scope_context_v1(v_payload);
  v_org_id UUID := public.mapping_studio_try_uuid_v1(v_scope_resolution->>'organization_id');
  v_client_id UUID := public.mapping_studio_try_uuid_v1(v_scope_resolution->>'client_id');
  v_sender_id UUID := public.mapping_studio_try_uuid_v1(v_scope_resolution->>'sender_id');
  v_resource_key TEXT := NULLIF(btrim(COALESCE(v_payload->>'resource_key', '')), '');
  v_write_mode TEXT := lower(COALESCE(NULLIF(btrim(COALESCE(v_payload->>'write_mode', '')), ''), 'create'));
  v_rule_source TEXT := lower(COALESCE(NULLIF(btrim(COALESCE(v_payload->>'rule_source', '')), ''), 'auto'));
  v_source_format TEXT := lower(COALESCE(NULLIF(btrim(COALESCE(v_payload->>'source_format', '')), ''), 'csv'));
  v_source_file_name TEXT := NULLIF(btrim(COALESCE(v_payload->>'source_file_name', '')), '');
  v_source_artifact_id UUID := public.mapping_studio_try_uuid_v1(v_payload->>'source_artifact_id');
  v_sheet_name TEXT := NULLIF(btrim(COALESCE(v_payload->>'sheet_name', '')), '');
  v_header_fingerprint TEXT := NULLIF(btrim(COALESCE(v_payload->>'header_fingerprint', '')), '');
  v_headers JSONB := COALESCE(v_payload->'headers', '[]'::jsonb);
  v_rows JSONB := COALESCE(v_payload->'rows', '[]'::jsonb);
  v_rules_payload JSONB := COALESCE(v_payload->'rules', '[]'::jsonb);
  v_resource JSONB;
  v_relation TEXT;
  v_relation_schema TEXT := 'public';
  v_relation_table TEXT := NULL;
  v_id_column TEXT;
  v_scope_columns JSONB := '{}'::jsonb;
  v_capability TEXT;
  v_allow_upsert BOOLEAN := FALSE;
  v_default_write_mode TEXT := 'create';
  v_identity_columns TEXT[] := ARRAY[]::TEXT[];
  v_resource_formats TEXT[] := ARRAY[]::TEXT[];
  v_importable_columns JSONB := '[]'::jsonb;
  v_required_targets TEXT[] := ARRAY[]::TEXT[];
  v_relation_required_targets TEXT[] := ARRAY[]::TEXT[];
  v_policy_row RECORD;
  v_policy JSONB := '{}'::jsonb;
  v_policy_formats TEXT[] := ARRAY['csv','xls','xlsx'];
  v_policy_max_rows INT := 5000;
  v_global_blocking JSONB := '[]'::jsonb;
  v_available_profiles JSONB := '[]'::jsonb;
  v_profile_match JSONB := NULL;
  v_profile_rules JSONB := '[]'::jsonb;
  v_candidate_rules JSONB := '[]'::jsonb;
  v_effective_rules JSONB := '[]'::jsonb;
  v_effective_target_keys TEXT[] := ARRAY[]::TEXT[];
  v_effective_source_headers TEXT[] := ARRAY[]::TEXT[];
  v_unmatched_headers TEXT[] := ARRAY[]::TEXT[];
  v_unresolved_targets TEXT[] := ARRAY[]::TEXT[];
  v_run_id UUID;
  v_row_item JSONB;
  v_rule JSONB;
  v_column JSONB;
  v_source_column TEXT;
  v_target_field TEXT;
  v_index INT := 0;
  v_total_rows INT := 0;
  v_will_create INT := 0;
  v_will_update INT := 0;
  v_will_skip INT := 0;
  v_blocked_count INT := 0;
  v_warning_count INT := 0;
  v_rows_preview JSONB := '[]'::jsonb;
  v_automatic_corrections JSONB := '[]'::jsonb;
  v_blocking_diagnostics JSONB := '[]'::jsonb;
  v_warning_diagnostics JSONB := '[]'::jsonb;
  v_mapped_row JSONB;
  v_diagnostics JSONB;
  v_coercions JSONB;
  v_action TEXT;
  v_execution_status TEXT;
  v_reason_codes JSONB;
  v_reason_messages JSONB;
  v_value_result JSONB;
  v_match JSONB;
  v_match_count INT;
  v_target_record_id TEXT;
  v_required_target TEXT;
  v_row_required_targets TEXT[] := ARRAY[]::TEXT[];
  v_identity_signature TEXT;
  v_seen_identity_signatures TEXT[] := ARRAY[]::TEXT[];
  v_rows_count_from_json INT := 0;
  v_own_scope BOOLEAN := public.shipment_import_create_only_v1(v_resource_key);
  v_run public.tabular_import_runs%ROWTYPE;
  v_outside_field TEXT;
  v_platform BOOLEAN;
  v_table JSONB := '{}'::jsonb;
BEGIN
  IF jsonb_typeof(v_payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 requires payload object';
  END IF;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 requires organization context';
  END IF;
  IF v_resource_key IS NULL THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 requires resource_key';
  END IF;
  IF jsonb_typeof(v_headers) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 requires headers array';
  END IF;
  IF jsonb_typeof(v_rows) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 requires rows array';
  END IF;
  IF jsonb_typeof(v_rules_payload) IS DISTINCT FROM 'array' THEN
    v_rules_payload := '[]'::jsonb;
  END IF;

  v_resource := public.tabular_import_resolve_resource_v1(v_resource_key);
  IF v_resource IS NULL THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 unknown resource %', v_resource_key;
  END IF;

  IF COALESCE((v_resource#>>ARRAY['import','enabled'])::boolean, FALSE) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 import disabled for resource %', v_resource_key;
  END IF;

  PERFORM public.assert_shipment_import_create_permission_v1(v_resource_key);

  v_capability := COALESCE(
    NULLIF(btrim(COALESCE(v_resource#>>ARRAY['import','capability'], '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_write', '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_read', '')), '')
  );
  IF v_capability IS NOT NULL THEN
    PERFORM public.assert_capability_v1(permission.capability, permission.scope_type, permission.scope_id)
     FROM public.tabular_import_permission_v1(v_resource_key, v_capability, v_org_id) AS permission;
  END IF;

  v_relation := NULLIF(btrim(COALESCE(v_resource->>'relation', '')), '');
  v_relation_schema := split_part(COALESCE(v_relation, ''), '.', 1);
  v_relation_table := split_part(COALESCE(v_relation, ''), '.', 2);
  IF NULLIF(btrim(COALESCE(v_relation_table, '')), '') IS NULL THEN
    v_relation_table := v_relation_schema;
    v_relation_schema := 'public';
  END IF;
  v_id_column := COALESCE(NULLIF(btrim(COALESCE(v_resource->>'id_column', '')), ''), 'id');
  v_scope_columns := COALESCE(v_resource->'scope_columns', '{}'::jsonb);
  v_default_write_mode := lower(COALESCE(NULLIF(btrim(COALESCE(v_resource#>>ARRAY['import','default_write_mode'], '')), ''), 'create'));
  BEGIN
    v_allow_upsert := COALESCE(NULLIF(v_resource#>>ARRAY['import','allow_upsert'], '')::boolean, FALSE);
  EXCEPTION
    WHEN OTHERS THEN
      v_allow_upsert := FALSE;
  END;

  IF v_relation IS NULL THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 resource % missing relation', v_resource_key;
  END IF;

  SELECT ARRAY(
    SELECT value
    FROM jsonb_array_elements_text(COALESCE(v_resource#>'{import,identity_columns}', '[]'::jsonb)) AS value
    WHERE NULLIF(btrim(value), '') IS NOT NULL
  ) INTO v_identity_columns;

  SELECT ARRAY(
    SELECT lower(value)
    FROM jsonb_array_elements_text(COALESCE(v_resource#>'{import,accepted_formats}', '[]'::jsonb)) AS value
    WHERE NULLIF(btrim(value), '') IS NOT NULL
  ) INTO v_resource_formats;

  IF v_write_mode NOT IN ('create', 'upsert') THEN
    v_write_mode := v_default_write_mode;
  END IF;
  IF v_own_scope THEN
    PERFORM public.assert_shipment_import_parties_active_v1(v_client_id, v_sender_id);
    v_write_mode := 'create';
    v_identity_columns := ARRAY['client_reference_number'];
  END IF;
  IF v_write_mode = 'upsert' AND (NOT v_allow_upsert OR array_length(v_identity_columns, 1) IS NULL) THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 upsert not allowed for resource %', v_resource_key;
  END IF;

  SELECT jsonb_agg(column_entry.value)
    INTO v_importable_columns
    FROM jsonb_array_elements(COALESCE(v_resource->'columns', '[]'::jsonb)) AS column_entry(value)
   WHERE NULLIF(btrim(COALESCE(column_entry.value->>'key', '')), '') IS NOT NULL
     AND COALESCE(
       NULLIF(column_entry.value#>>ARRAY['import','enabled'], '')::boolean,
       CASE
         WHEN lower(COALESCE(column_entry.value->>'edit_mode', '')) IN ('none', 'read') THEN FALSE
         ELSE TRUE
       END
     ) IS TRUE;

  v_importable_columns := COALESCE(v_importable_columns, '[]'::jsonb);
  IF v_own_scope THEN
    -- Everything else, including status, tracking, carrier number and record ids, is ignored.
    SELECT COALESCE(jsonb_agg(jsonb_set(entry.value, '{import,required}', 'false'::jsonb)), '[]'::jsonb)
      INTO v_importable_columns
      FROM jsonb_array_elements(v_importable_columns) AS entry
     WHERE entry.value->>'key' IN (
       'client_reference_number', 'service_type', 'box_count', 'cod_amount', 'cod_currency', 'special_instructions'
     );
  END IF;

  SELECT ARRAY(
    SELECT value->>'key'
    FROM jsonb_array_elements(v_importable_columns) AS value
    WHERE COALESCE(NULLIF(value#>>ARRAY['import','required'], '')::boolean, FALSE) IS TRUE
      AND NULLIF(btrim(COALESCE(value->>'key', '')), '') IS NOT NULL
  ) INTO v_required_targets;

  SELECT ARRAY(
    SELECT required_key
    FROM (
      SELECT DISTINCT NULLIF(btrim(COALESCE(value->>'key', '')), '') AS required_key
      FROM jsonb_array_elements(v_importable_columns) AS value
      JOIN pg_namespace n
        ON n.nspname = v_relation_schema
      JOIN pg_class c
        ON c.relnamespace = n.oid
       AND c.relname = v_relation_table
      JOIN pg_attribute a
        ON a.attrelid = c.oid
       AND a.attname = value->>'key'
       AND a.attnum > 0
       AND a.attisdropped = FALSE
      LEFT JOIN pg_attrdef ad
        ON ad.adrelid = a.attrelid
       AND ad.adnum = a.attnum
      WHERE NULLIF(btrim(COALESCE(value->>'key', '')), '') IS NOT NULL
        AND a.attnotnull IS TRUE
        AND COALESCE(a.attidentity, '') = ''
        AND COALESCE(a.attgenerated, '') = ''
        AND ad.adbin IS NULL
        AND value->>'key' <> v_id_column
        AND NOT (
          (v_scope_columns ? 'tenant' AND v_scope_columns->>'tenant' = value->>'key' AND v_org_id IS NOT NULL)
          OR (v_scope_columns ? 'client' AND v_scope_columns->>'client' = value->>'key' AND v_client_id IS NOT NULL)
          OR (v_scope_columns ? 'sender' AND v_scope_columns->>'sender' = value->>'key' AND v_sender_id IS NOT NULL)
        )
    ) AS required_columns
    WHERE required_key IS NOT NULL
    ORDER BY required_key
  ) INTO v_relation_required_targets;
  IF v_own_scope THEN
    v_relation_required_targets := ARRAY[]::TEXT[];
  END IF;

  -- A read scope can use the row's own ID, which the import writer leaves to the database.
  FOR v_target_field IN
    SELECT NULLIF(btrim(v_scope_columns->>scopes.scope_key), '')
    FROM (VALUES (1, 'client', v_client_id), (2, 'sender', v_sender_id))
      AS scopes(ordinal, scope_key, scope_id)
    WHERE scopes.scope_id IS NULL
    ORDER BY scopes.ordinal
  LOOP
    IF v_target_field <> v_id_column AND NOT (v_target_field = ANY(v_required_targets)) THEN
      v_required_targets := array_append(v_required_targets, v_target_field);
    END IF;
  END LOOP;

  SELECT *
    INTO v_policy_row
    FROM public.resolve_tabular_import_policy_v1(
      jsonb_strip_nulls(
        jsonb_build_object(
          'organization_id', v_org_id,
          'client_id', v_client_id,
          'sender_id', v_sender_id,
          'resource_key', v_resource_key
        )
      )
    )
   LIMIT 1;

  v_policy := COALESCE(v_policy_row.value, '{}'::jsonb);
  SELECT ARRAY(
    SELECT lower(value)
    FROM jsonb_array_elements_text(COALESCE(v_policy->'accepted_formats', '[]'::jsonb)) AS value
    WHERE NULLIF(btrim(value), '') IS NOT NULL
  ) INTO v_policy_formats;

  BEGIN
    v_policy_max_rows := COALESCE(NULLIF(v_policy->>'max_rows', '')::int, v_policy_max_rows);
  EXCEPTION
    WHEN OTHERS THEN
      v_policy_max_rows := 5000;
  END;

  IF v_source_format IS NULL OR v_source_format NOT IN ('csv', 'xls', 'xlsx') THEN
    v_global_blocking := v_global_blocking || jsonb_build_array(
      jsonb_build_object(
        'level', 'error',
        'blocking', TRUE,
        'code', 'source_format_invalid',
        'message', 'Unsupported import format.',
        'why', 'The uploaded file format is not supported by the tabular import runtime.',
        'recommended_fix', 'Upload a CSV, XLS, or XLSX file.'
      )
    );
  ELSIF NOT (v_source_format = ANY(v_policy_formats)) OR NOT (v_source_format = ANY(v_resource_formats)) THEN
    v_global_blocking := v_global_blocking || jsonb_build_array(
      jsonb_build_object(
        'level', 'error',
        'blocking', TRUE,
        'code', 'source_format_not_allowed',
        'message', 'This resource does not allow the uploaded file format.',
        'why', 'The import policy or resource contract rejected the selected source format.',
        'recommended_fix', 'Use one of the allowed formats for this resource.'
      )
    );
  END IF;

  SELECT count(*) INTO v_rows_count_from_json FROM jsonb_array_elements(v_rows);

  IF v_rows_count_from_json = 0 THEN
    v_global_blocking := v_global_blocking || jsonb_build_array(
      jsonb_build_object(
        'level', 'error',
        'blocking', TRUE,
        'code', 'rows_missing',
        'message', 'No rows were detected in the uploaded file.',
        'why', 'The source workbook did not produce any importable rows.',
        'recommended_fix', 'Upload a file with headers and at least one data row.'
      )
    );
  ELSIF v_rows_count_from_json > v_policy_max_rows THEN
    v_global_blocking := v_global_blocking || jsonb_build_array(
      jsonb_build_object(
        'level', 'error',
        'blocking', TRUE,
        'code', 'rows_limit_exceeded',
        'message', format('This import contains %s rows which exceeds the configured limit.', v_rows_count_from_json),
        'why', 'The resolved tabular import policy limits the maximum rows per import.',
        'recommended_fix', format('Reduce the file to %s rows or fewer, or update the tabular import policy.', v_policy_max_rows)
      )
    );
  END IF;

  IF v_header_fingerprint IS NULL THEN
    SELECT string_agg(normalized_header, '|' ORDER BY normalized_header)
      INTO v_header_fingerprint
      FROM (
        SELECT regexp_replace(lower(btrim(value)), '[^a-z0-9]+', '_', 'g') AS normalized_header
        FROM jsonb_array_elements_text(v_headers) AS value
        WHERE NULLIF(btrim(value), '') IS NOT NULL
      ) normalized;
  END IF;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', profile.id,
        'profile_name', profile.profile_name,
        'profile_slug', profile.profile_slug,
        'header_fingerprint', profile.header_fingerprint,
        'sheet_hint', profile.sheet_hint,
        'write_mode', profile.write_mode,
        'mapping_key', profile.mapping_key,
        'mapping_config', profile.mapping_config,
        'created_at', profile.created_at,
        'updated_at', profile.updated_at
      )
      ORDER BY profile.updated_at DESC, profile.created_at DESC
    ),
    '[]'::jsonb
  )
    INTO v_available_profiles
    FROM public.ui_tabular_import_profiles_v1(v_resource_key, COALESCE(v_payload->'scope_context', '{}'::jsonb)) profile;

  SELECT value
    INTO v_profile_match
    FROM jsonb_array_elements(v_available_profiles) AS value
   WHERE COALESCE(value->>'header_fingerprint', '') = COALESCE(v_header_fingerprint, '')
   ORDER BY COALESCE(value->>'updated_at', value->>'created_at', '') DESC
   LIMIT 1;

  IF v_profile_match IS NOT NULL AND jsonb_typeof(v_profile_match#>'{mapping_config,field_rules}') = 'array' THEN
    v_profile_rules := COALESCE(v_profile_match#>'{mapping_config,field_rules}', '[]'::jsonb);
  END IF;

  v_candidate_rules := COALESCE(v_rules_payload, '[]'::jsonb);
  IF jsonb_typeof(v_candidate_rules) IS DISTINCT FROM 'array' THEN
    v_candidate_rules := '[]'::jsonb;
  END IF;

  IF v_rule_source <> 'manual'
     AND jsonb_typeof(v_profile_rules) = 'array'
     AND jsonb_array_length(v_profile_rules) > 0 THEN
    v_effective_rules := v_profile_rules;
    v_rule_source := 'profile';
  ELSIF jsonb_array_length(v_candidate_rules) > 0 THEN
    v_effective_rules := v_candidate_rules;
    v_rule_source := CASE WHEN v_rule_source = 'manual' THEN 'manual' ELSE 'auto' END;
  ELSE
    v_effective_rules := '[]'::jsonb;
    v_rule_source := 'auto';
  END IF;

  IF jsonb_typeof(v_effective_rules) IS DISTINCT FROM 'array' THEN
    v_effective_rules := '[]'::jsonb;
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT NULLIF(btrim(COALESCE(value->>'target_field', '')), '')
    FROM jsonb_array_elements(v_effective_rules) AS value
    WHERE COALESCE(value->>'enabled', 'true') <> 'false'
      AND NULLIF(btrim(COALESCE(value->>'target_field', '')), '') IS NOT NULL
  ) INTO v_effective_target_keys;

  SELECT ARRAY(
    SELECT DISTINCT NULLIF(btrim(COALESCE(value->>'source_column', '')), '')
    FROM jsonb_array_elements(v_effective_rules) AS value
    WHERE COALESCE(value->>'enabled', 'true') <> 'false'
      AND NULLIF(btrim(COALESCE(value->>'source_column', '')), '') IS NOT NULL
  ) INTO v_effective_source_headers;

  SELECT ARRAY(
    SELECT header_value
    FROM jsonb_array_elements_text(v_headers) AS header_value
    WHERE NOT (header_value = ANY(COALESCE(v_effective_source_headers, ARRAY[]::TEXT[])))
  ) INTO v_unmatched_headers;

  SELECT ARRAY(
    SELECT target_key
    FROM unnest(COALESCE(v_required_targets, ARRAY[]::TEXT[])) AS target_key
    WHERE NOT (target_key = ANY(COALESCE(v_effective_target_keys, ARRAY[]::TEXT[])))
      AND NOT (
        (v_scope_columns ? 'tenant' AND v_scope_columns->>'tenant' = target_key AND v_org_id IS NOT NULL)
        OR (v_scope_columns ? 'client' AND v_scope_columns->>'client' = target_key AND v_client_id IS NOT NULL)
        OR (v_scope_columns ? 'sender' AND v_scope_columns->>'sender' = target_key AND v_sender_id IS NOT NULL)
      )
  ) INTO v_unresolved_targets;

  IF array_length(v_unresolved_targets, 1) IS NOT NULL THEN
    v_global_blocking := v_global_blocking || (
      SELECT COALESCE(jsonb_agg(
        jsonb_build_object(
          'level', 'error',
          'blocking', TRUE,
          'code', 'target_unresolved',
          'fieldPath', target_key,
          'message', format('Required target %s is not mapped.', target_key),
          'why', 'The dry-run could not find a source value for a required target field.',
          'recommended_fix', 'Map a source column to this field or provide the missing scope context before approval.'
        )
      ), '[]'::jsonb)
      FROM unnest(v_unresolved_targets) AS target_key
    );
  END IF;

  IF v_source_artifact_id IS NOT NULL THEN
    PERFORM 1
      FROM public.artifacts a
     WHERE a.id = v_source_artifact_id
       AND a.organization_id = v_org_id
       AND a.storage_bucket = 'tabular-imports'
       AND a.source_system IN ('resource-import-studio', 'resource_import_route')
       AND (a.created_by_user_id = v_user_id OR public.request_role_is_service_v1())
       FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'tabular_import_prepare_v1 source artifact is unavailable for this organization'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  INSERT INTO public.tabular_import_runs (
    organization_id,
    client_id,
    sender_id,
    resource_key,
    relation_name,
    write_mode,
    status,
    profile_name,
    header_fingerprint,
    sheet_name,
    source_format,
    source_file_name,
    source_artifact_id,
    summary,
    created_by,
    updated_by,
    own_scope_only,
    prepared_by_platform
  )
  VALUES (
    v_org_id,
    v_client_id,
    v_sender_id,
    v_resource_key,
    v_relation,
    v_write_mode,
    'prepared',
    NULLIF(btrim(COALESCE(v_profile_match->>'profile_name', '')), ''),
    v_header_fingerprint,
    v_sheet_name,
    v_source_format,
    v_source_file_name,
    v_source_artifact_id,
    jsonb_strip_nulls(jsonb_build_object('rule_source', v_rule_source, 'headers', v_headers)),
    v_user_id,
    v_user_id,
    v_own_scope,
    public.is_platform_user()
  )
  RETURNING * INTO v_run;
  v_run_id := v_run.id;
  v_platform := public.tabular_import_by_platform_v1(v_run);
  v_table := public.tabular_import_table_v1(to_regclass(v_relation));
  IF public.tabular_import_row_outside_v1(v_run, v_relation, '{}'::jsonb, NULL, NULL, v_platform, v_table) = 'resource' THEN
    RAISE EXCEPTION 'tabular_import_prepare_v1 % cannot be imported here: %', v_resource_key, CASE
      WHEN EXISTS (SELECT 1 FROM public.tabular_import_ownership_v1() o WHERE o.writes > 0 AND o.relation::regclass = to_regclass(v_relation))
        THEN 'it belongs to the whole organization' ELSE 'only platform staff can import it' END
      USING ERRCODE = '42501';
  END IF;

  IF v_source_artifact_id IS NOT NULL THEN
    INSERT INTO public.artifact_links (
      organization_id,
      artifact_id,
      resource_type,
      resource_id,
      relation_type,
      metadata
    )
    VALUES (
      v_org_id,
      v_source_artifact_id,
      'tabular_import_runs',
      v_run_id,
      'source',
      jsonb_build_object('file_name', v_source_file_name, 'sheet_name', v_sheet_name)
    )
    ON CONFLICT (organization_id, artifact_id, resource_type, resource_id, relation_type) DO NOTHING;
  END IF;

  FOR v_row_item IN
    SELECT value
    FROM jsonb_array_elements(v_rows) AS value
  LOOP
    v_index := v_index + 1;
    IF jsonb_typeof(v_row_item) IS DISTINCT FROM 'object' THEN
      CONTINUE;
    END IF;

    v_total_rows := v_total_rows + 1;
    v_mapped_row := '{}'::jsonb;
    v_diagnostics := COALESCE(v_global_blocking, '[]'::jsonb);
    v_coercions := '[]'::jsonb;

    FOR v_rule IN
      SELECT value
      FROM jsonb_array_elements(v_effective_rules) AS value
    LOOP
      v_source_column := v_rule->>'source_column';
      v_target_field := v_rule->>'target_field';
      v_column := public.tabular_import_resolve_column_v1(v_importable_columns, v_target_field);
      IF v_column IS NULL THEN
        CONTINUE;
      END IF;

      v_value_result := public.tabular_import_coerce_value_v1(v_row_item -> v_source_column, v_column, v_source_column);
      IF v_value_result ? 'diagnostics' THEN
        v_diagnostics := v_diagnostics || COALESCE(v_value_result->'diagnostics', '[]'::jsonb);
      END IF;
      IF v_value_result ? 'coercion' THEN
        v_coercions := v_coercions || jsonb_build_array(v_value_result->'coercion');
      END IF;
      IF v_value_result ? 'value' THEN
        v_mapped_row := jsonb_set(v_mapped_row, ARRAY[v_target_field], COALESCE(v_value_result->'value', 'null'::jsonb), TRUE);
      END IF;
    END LOOP;

    IF v_scope_columns ? 'tenant' AND v_org_id IS NOT NULL THEN
      v_target_field := NULLIF(btrim(COALESCE(v_scope_columns->>'tenant', '')), '');
      IF v_target_field IS NOT NULL AND v_mapped_row->>v_target_field IS NULL THEN
        v_mapped_row := jsonb_set(v_mapped_row, ARRAY[v_target_field], to_jsonb(v_org_id), TRUE);
      END IF;
    END IF;
    IF v_scope_columns ? 'client' AND v_client_id IS NOT NULL THEN
      v_target_field := NULLIF(btrim(COALESCE(v_scope_columns->>'client', '')), '');
      IF v_target_field IS NOT NULL AND v_mapped_row->>v_target_field IS NULL THEN
        v_mapped_row := jsonb_set(v_mapped_row, ARRAY[v_target_field], to_jsonb(v_client_id), TRUE);
      END IF;
    END IF;
    IF v_scope_columns ? 'sender' AND v_sender_id IS NOT NULL THEN
      v_target_field := NULLIF(btrim(COALESCE(v_scope_columns->>'sender', '')), '');
      IF v_target_field IS NOT NULL AND v_mapped_row->>v_target_field IS NULL THEN
        v_mapped_row := jsonb_set(v_mapped_row, ARRAY[v_target_field], to_jsonb(v_sender_id), TRUE);
      END IF;
    END IF;

    -- Checked before the row is matched, so a row of another organization is never looked up.
    v_outside_field := public.tabular_import_row_outside_v1(v_run, v_relation, v_mapped_row, NULL, NULL, v_platform, v_table);
    IF v_outside_field IS NOT NULL THEN
      v_diagnostics := v_diagnostics || public.tabular_import_row_outside_diagnostic_v1(v_outside_field, v_index);
    END IF;

    v_target_record_id := NULL;
    v_match_count := 0;
    IF array_length(v_identity_columns, 1) IS NOT NULL THEN
      v_identity_signature := NULL;
      IF NOT EXISTS (
        SELECT 1
        FROM unnest(v_identity_columns) AS identity_key
        WHERE NOT (v_mapped_row ? identity_key)
           OR v_mapped_row->identity_key IS NULL
           OR v_mapped_row->identity_key = 'null'::jsonb
      ) THEN
        SELECT string_agg(COALESCE(v_mapped_row->>identity_key, ''), '||' ORDER BY identity_key)
          INTO v_identity_signature
          FROM unnest(v_identity_columns) AS identity_key;
      END IF;

      IF v_identity_signature IS NOT NULL THEN
        IF v_identity_signature = ANY(v_seen_identity_signatures) THEN
          v_diagnostics := v_diagnostics || jsonb_build_array(
            jsonb_build_object(
              'level', 'error',
              'blocking', TRUE,
              'code', 'duplicate_identity_in_file',
              'message', format('Row %s duplicates an earlier identity in the same file.', v_index),
              'why', 'The import file contains multiple rows with the same configured identity columns.',
              'recommended_fix', 'Remove the duplicate row or consolidate the source data before import.'
            )
          );
        ELSE
          v_seen_identity_signatures := array_append(v_seen_identity_signatures, v_identity_signature);
        END IF;
      END IF;

      IF v_diagnostics = '[]'::jsonb OR NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(v_diagnostics) AS diag
        WHERE COALESCE((diag->>'blocking')::boolean, FALSE) IS TRUE
      ) THEN
        v_match := public.tabular_import_match_in_run_v1(v_run, v_relation, v_id_column, v_mapped_row, v_identity_columns);
        BEGIN
          v_match_count := COALESCE(NULLIF(v_match->>'match_count', '')::int, 0);
        EXCEPTION
          WHEN OTHERS THEN
            v_match_count := 0;
        END;
        v_target_record_id := NULLIF(btrim(COALESCE(v_match->>'target_record_id', '')), '');

        IF v_write_mode = 'upsert' AND v_match_count = 1 THEN
          v_outside_field := public.tabular_import_row_outside_v1(v_run, v_relation, '{}'::jsonb, v_id_column, v_target_record_id, v_platform, v_table);
          IF v_outside_field IS NOT NULL THEN
            v_target_record_id := NULL;
            v_diagnostics := v_diagnostics || public.tabular_import_row_outside_diagnostic_v1(v_outside_field, v_index);
          END IF;
        END IF;

        IF v_write_mode = 'upsert' THEN
          IF v_match_count > 1 THEN
            v_diagnostics := v_diagnostics || jsonb_build_array(
              jsonb_build_object(
                'level', 'error',
                'blocking', TRUE,
                'code', 'identity_match_ambiguous',
                'message', format('Row %s matched more than one existing record.', v_index),
                'why', 'Configured upsert identity columns resolved to multiple target rows.',
                'recommended_fix', 'Tighten the identity columns or clean the target data before import.'
              )
            );
          END IF;
        ELSIF v_write_mode = 'create' AND v_match_count > 0 THEN
          v_diagnostics := v_diagnostics || jsonb_build_array(
            jsonb_build_object(
              'level', 'warning',
              'blocking', FALSE,
              'code', 'existing_identity_conflict',
              'message', format('Row %s matches an existing record and will be skipped in create mode.', v_index),
              'why', 'Create mode does not overwrite or update rows that already exist.',
              'recommended_fix', 'Switch to upsert for this resource or remove existing duplicates before import.'
            )
          );
        END IF;
      END IF;
    END IF;

    v_row_required_targets := COALESCE(v_required_targets, ARRAY[]::TEXT[]);
    IF v_match_count = 0 THEN
      SELECT ARRAY(
        SELECT target_key
        FROM (
          SELECT DISTINCT NULLIF(btrim(COALESCE(target_key, '')), '') AS target_key
          FROM unnest(COALESCE(v_row_required_targets, ARRAY[]::TEXT[]) || COALESCE(v_relation_required_targets, ARRAY[]::TEXT[])) AS target_key
        ) AS required_targets
        WHERE target_key IS NOT NULL
        ORDER BY target_key
      ) INTO v_row_required_targets;
    END IF;

    FOREACH v_required_target IN ARRAY COALESCE(v_row_required_targets, ARRAY[]::TEXT[])
    LOOP
      IF NOT (v_mapped_row ? v_required_target)
         OR v_mapped_row->v_required_target IS NULL
         OR v_mapped_row->v_required_target = 'null'::jsonb
         OR (jsonb_typeof(v_mapped_row->v_required_target) = 'string' AND NULLIF(btrim(v_mapped_row->>v_required_target), '') IS NULL) THEN
        v_diagnostics := v_diagnostics || jsonb_build_array(
          jsonb_build_object(
            'level', 'error',
            'blocking', TRUE,
            'code', 'required_field_missing',
            'fieldPath', v_required_target,
            'message', format('Required field %s is missing on row %s.', v_required_target, v_index),
            'why', 'The mapped row does not contain a value for a required target column.',
            'recommended_fix', 'Provide a source value for this field or fix the mapping before approval.'
          )
        );
      END IF;
    END LOOP;

    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements(v_diagnostics) AS diag
      WHERE COALESCE((diag->>'blocking')::boolean, FALSE) IS TRUE
    ) THEN
      v_action := 'block';
      v_execution_status := 'blocked';
      v_blocked_count := v_blocked_count + 1;
    ELSIF v_write_mode = 'create' AND v_match_count > 0 THEN
      v_action := 'skip';
      v_execution_status := 'skipped';
      v_will_skip := v_will_skip + 1;
    ELSIF v_write_mode = 'upsert' AND v_match_count = 1 THEN
      v_action := 'update';
      v_execution_status := 'queued';
      v_will_update := v_will_update + 1;
    ELSE
      v_action := 'create';
      v_execution_status := 'queued';
      v_will_create := v_will_create + 1;
    END IF;

    SELECT COALESCE(jsonb_agg(diag->>'code'), '[]'::jsonb),
           COALESCE(jsonb_agg(diag->>'message'), '[]'::jsonb)
      INTO v_reason_codes, v_reason_messages
      FROM jsonb_array_elements(v_diagnostics) AS diag;

    INSERT INTO public.tabular_import_run_rows (
      run_id,
      organization_id,
      row_number,
      action,
      execution_status,
      original_row,
      mapped_row,
      diagnostics,
      coercions,
      target_record_id,
      reason_codes,
      reason_messages,
      metadata
    )
    VALUES (
      v_run_id,
      v_org_id,
      v_index,
      v_action,
      v_execution_status,
      v_row_item,
      v_mapped_row,
      v_diagnostics,
      v_coercions,
      v_target_record_id,
      COALESCE(v_reason_codes, '[]'::jsonb),
      COALESCE(v_reason_messages, '[]'::jsonb),
      jsonb_build_object('match_count', v_match_count)
    );

    IF v_index <= 25 THEN
      v_rows_preview := v_rows_preview || jsonb_build_array(
        jsonb_build_object(
          'row_number', v_index,
          'execution_status', v_execution_status,
          'action', v_action,
          'diagnostics', v_diagnostics,
          'coercions', v_coercions,
          'mapped_row', v_mapped_row,
          'target_record_id', v_target_record_id,
          'reason_codes', COALESCE(v_reason_codes, '[]'::jsonb),
          'reason_messages', COALESCE(v_reason_messages, '[]'::jsonb)
        )
      );
    END IF;

    IF jsonb_array_length(v_coercions) > 0 THEN
      v_automatic_corrections := v_automatic_corrections || v_coercions;
    END IF;

    IF jsonb_array_length(v_diagnostics) > 0 THEN
      v_warning_count := v_warning_count + COALESCE((
        SELECT count(*)
        FROM jsonb_array_elements(v_diagnostics) AS diag
        WHERE lower(COALESCE(diag->>'level', '')) = 'warning'
      ), 0);
      v_blocking_diagnostics := v_blocking_diagnostics || COALESCE((
        SELECT jsonb_agg(diag)
        FROM jsonb_array_elements(v_diagnostics) AS diag
        WHERE COALESCE((diag->>'blocking')::boolean, FALSE) IS TRUE
      ), '[]'::jsonb);
      v_warning_diagnostics := v_warning_diagnostics || COALESCE((
        SELECT jsonb_agg(diag)
        FROM jsonb_array_elements(v_diagnostics) AS diag
        WHERE lower(COALESCE(diag->>'level', '')) = 'warning'
      ), '[]'::jsonb);
    END IF;
  END LOOP;

  UPDATE public.tabular_import_runs
     SET total_rows = v_total_rows,
         will_create = v_will_create,
         will_update = v_will_update,
         will_skip = v_will_skip,
         blocked_count = v_blocked_count,
         warning_count = v_warning_count,
         summary = jsonb_strip_nulls(
           COALESCE(summary, '{}'::jsonb) || jsonb_build_object(
             'headers', v_headers,
             'resolved_rules', v_effective_rules,
             'profile_match', v_profile_match,
             'available_profiles', v_available_profiles,
             'unmatched_headers', to_jsonb(COALESCE(v_unmatched_headers, ARRAY[]::TEXT[])),
             'unresolved_targets', to_jsonb(COALESCE(v_unresolved_targets, ARRAY[]::TEXT[])),
             'write_mode', v_write_mode,
             'sheet_name', v_sheet_name,
             'source_file_name', v_source_file_name,
             'source_format', v_source_format
           )
         ),
         updated_at = now(),
         updated_by = v_user_id
   WHERE id = v_run_id;

  RETURN jsonb_build_object(
    'run_id', v_run_id,
    'resource', v_resource_key,
    'write_mode', v_write_mode,
    'source_format', v_source_format,
    'source_file_name', v_source_file_name,
    'header_fingerprint', v_header_fingerprint,
    'sheet_name', v_sheet_name,
    'unmatched_headers', to_jsonb(COALESCE(v_unmatched_headers, ARRAY[]::TEXT[])),
    'unresolved_targets', to_jsonb(COALESCE(v_unresolved_targets, ARRAY[]::TEXT[])),
    'total_rows', v_total_rows,
    'will_create', v_will_create,
    'will_update', v_will_update,
    'will_skip', v_will_skip,
    'blocked_count', v_blocked_count,
    'warning_count', v_warning_count,
    'automatic_corrections', COALESCE(v_automatic_corrections, '[]'::jsonb),
    'blocking_diagnostics', COALESCE(v_blocking_diagnostics, '[]'::jsonb),
    'warning_diagnostics', COALESCE(v_warning_diagnostics, '[]'::jsonb),
    'rows', COALESCE(v_rows_preview, '[]'::jsonb),
    'profile', v_profile_match,
    'available_profiles', COALESCE(v_available_profiles, '[]'::jsonb),
    'resolved_rules', COALESCE(v_effective_rules, '[]'::jsonb)
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.tabular_import_stage_related_nodes_v1(p_run_id uuid, p_node_contracts jsonb, p_node_rules jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_run public.tabular_import_runs%ROWTYPE;
  v_row public.tabular_import_run_rows%ROWTYPE;
  v_node_contracts JSONB := COALESCE(p_node_contracts, '[]'::jsonb);
  v_node_rules JSONB := COALESCE(p_node_rules, '[]'::jsonb);
  v_node_contract JSONB;
  v_node_rule JSONB;
  v_parse JSONB;
  v_node_key TEXT;
  v_column_key TEXT;
  v_reference_field TEXT;
  v_node_payload JSONB;
  v_node_diagnostics JSONB;
  v_node_coercions JSONB;
  v_node_columns JSONB;
  v_node_column JSONB;
  v_raw_value JSONB;
  v_value_result JSONB;
  v_match_fields TEXT[] := ARRAY[]::TEXT[];
  v_match_result JSONB;
  v_match_count INT := 0;
  v_node_target_id TEXT;
  v_node_action TEXT;
  v_node_execution_status TEXT;
  v_related_nodes JSONB;
  v_row_diagnostics JSONB;
  v_row_coercions JSONB;
  v_reason_codes JSONB;
  v_reason_messages JSONB;
  v_has_rules BOOLEAN;
  v_has_payload BOOLEAN;
  v_primary_action TEXT;
  v_primary_status TEXT;
  v_existing_reference TEXT;
  v_outside_field TEXT;
  v_platform BOOLEAN;
  v_tables JSONB := '{}'::jsonb;
BEGIN
  IF p_run_id IS NULL THEN
    RAISE EXCEPTION 'tabular_import_stage_related_nodes_v1 requires run id';
  END IF;

  SELECT *
    INTO v_run
    FROM public.tabular_import_runs
   WHERE id = p_run_id;

  IF v_run.id IS NULL THEN
    RAISE EXCEPTION 'tabular_import_stage_related_nodes_v1 run % not found', p_run_id;
  END IF;
  v_platform := public.tabular_import_by_platform_v1(v_run);

  IF jsonb_typeof(v_node_contracts) IS DISTINCT FROM 'array' THEN
    v_node_contracts := '[]'::jsonb;
  END IF;
  IF jsonb_typeof(v_node_rules) IS DISTINCT FROM 'array' THEN
    v_node_rules := '[]'::jsonb;
  END IF;

  FOR v_row IN
    SELECT *
    FROM public.tabular_import_run_rows
    WHERE run_id = p_run_id
    ORDER BY row_number ASC
    FOR UPDATE
  LOOP
    v_related_nodes := '[]'::jsonb;
    v_row_diagnostics := COALESCE(v_row.diagnostics, '[]'::jsonb);
    v_row_coercions := COALESCE(v_row.coercions, '[]'::jsonb);
    v_primary_action := COALESCE(v_row.action, 'create');
    v_primary_status := COALESCE(v_row.execution_status, 'queued');

    FOR v_node_contract IN
      SELECT value
      FROM jsonb_array_elements(v_node_contracts) AS value
    LOOP
      v_node_key := NULLIF(btrim(COALESCE(v_node_contract->>'node_key', '')), '');
      v_reference_field := NULLIF(btrim(COALESCE(v_node_contract->>'reference_field', '')), '');
      IF v_node_key IS NULL OR v_reference_field IS NULL THEN
        CONTINUE;
      END IF;

      v_node_payload := '{}'::jsonb;
      v_node_diagnostics := '[]'::jsonb;
      v_node_coercions := '[]'::jsonb;
      v_node_columns := COALESCE(v_node_contract->'columns', '[]'::jsonb);
      v_has_rules := FALSE;

      FOR v_node_rule IN
        SELECT value
        FROM jsonb_array_elements(v_node_rules) AS value
      LOOP
        v_parse := public.tabular_import_parse_target_field_v1(v_node_rule->>'target_field');
        IF COALESCE(v_parse->>'node_key', '') <> v_node_key THEN
          CONTINUE;
        END IF;

        v_has_rules := TRUE;
        v_column_key := NULLIF(btrim(COALESCE(v_parse->>'column_key', '')), '');
        IF v_column_key IS NULL THEN
          CONTINUE;
        END IF;

        v_node_column := public.tabular_import_resolve_column_v1(v_node_columns, v_column_key);
        IF v_node_column IS NULL THEN
          v_node_diagnostics := v_node_diagnostics || jsonb_build_array(
            jsonb_build_object(
              'level', 'error',
              'blocking', TRUE,
              'code', 'related_target_unknown',
              'fieldPath', format('%s.%s', v_node_key, v_column_key),
              'message', format('Related target %s.%s is not importable.', v_node_key, v_column_key),
              'why', 'The selected related-node field is not enabled by the target resource import contract.',
              'recommended_fix', 'Choose one of the import-enabled fields for this related node.'
            )
          );
          CONTINUE;
        END IF;

        v_raw_value := COALESCE(
          v_row.original_row -> NULLIF(btrim(COALESCE(v_node_rule->>'source_column', '')), ''),
          'null'::jsonb
        );
        v_value_result := public.tabular_import_coerce_value_v1(
          v_raw_value,
          v_node_column,
          NULLIF(btrim(COALESCE(v_node_rule->>'source_column', '')), '')
        );
        IF v_value_result ? 'diagnostics' THEN
          v_node_diagnostics := v_node_diagnostics || COALESCE(v_value_result->'diagnostics', '[]'::jsonb);
        END IF;
        IF v_value_result ? 'coercion' THEN
          v_node_coercions := v_node_coercions || jsonb_build_array(v_value_result->'coercion');
        END IF;
        IF v_value_result ? 'value' THEN
          v_node_payload := jsonb_set(
            v_node_payload,
            ARRAY[v_column_key],
            COALESCE(v_value_result->'value', 'null'::jsonb),
            TRUE
          );
        END IF;
      END LOOP;

      IF NOT v_has_rules THEN
        CONTINUE;
      END IF;

      v_node_payload := public.tabular_import_apply_inherited_scope_defaults_v1(
        v_node_payload,
        COALESCE(v_node_contract->'scope_columns', '{}'::jsonb),
        COALESCE(v_row.mapped_row, '{}'::jsonb),
        v_run.organization_id,
        v_run.client_id,
        v_run.sender_id
      );

      SELECT EXISTS (
        SELECT 1
        FROM jsonb_each(v_node_payload)
        WHERE value IS NOT NULL
          AND value <> 'null'::jsonb
          AND (jsonb_typeof(value) <> 'string' OR NULLIF(btrim(value#>>'{}'), '') IS NOT NULL)
      )
        INTO v_has_payload;

      IF v_has_payload THEN
        FOR v_column_key IN
          SELECT value
          FROM jsonb_array_elements_text(COALESCE(v_node_contract->'required_targets', '[]'::jsonb)) AS value
        LOOP
          IF NOT (v_node_payload ? v_column_key)
             OR v_node_payload->v_column_key IS NULL
             OR v_node_payload->v_column_key = 'null'::jsonb
             OR (
               jsonb_typeof(v_node_payload->v_column_key) = 'string'
               AND NULLIF(btrim(v_node_payload->>v_column_key), '') IS NULL
             ) THEN
            v_node_diagnostics := v_node_diagnostics || jsonb_build_array(
              jsonb_build_object(
                'level', 'error',
                'blocking', TRUE,
                'code', 'related_required_field_missing',
                'fieldPath', format('%s.%s', v_node_key, v_column_key),
                'message', format('Required related field %s.%s is missing on row %s.', v_node_key, v_column_key, v_row.row_number),
                'why', 'The staged related record does not contain a value for one of its required target columns.',
                'recommended_fix', 'Map or override this related-node field before approval.'
              )
            );
          END IF;
        END LOOP;
      END IF;

      IF v_has_payload THEN
        IF NOT v_tables ? (v_node_contract->>'relation') THEN
          v_tables := v_tables || jsonb_build_object(v_node_contract->>'relation', public.tabular_import_table_v1(to_regclass(v_node_contract->>'relation')));
        END IF;
        v_outside_field := public.tabular_import_row_outside_v1(
          v_run, v_node_contract->>'relation', v_node_payload, NULL, NULL, v_platform, v_tables->(v_node_contract->>'relation')
        );
        IF v_outside_field IS NOT NULL THEN
          v_node_diagnostics := v_node_diagnostics || public.tabular_import_row_outside_diagnostic_v1(
            format('%s.%s', v_node_key, v_outside_field), v_row.row_number
          );
        END IF;
      END IF;

      v_existing_reference := NULLIF(btrim(COALESCE(v_row.mapped_row->>v_reference_field, '')), '');
      IF v_existing_reference IS NOT NULL AND v_has_payload THEN
        v_node_diagnostics := v_node_diagnostics || jsonb_build_array(
          jsonb_build_object(
            'level', 'error',
            'blocking', TRUE,
            'code', 'related_reference_conflict',
            'fieldPath', v_reference_field,
            'message', format('Row %s maps both %s and related-node fields for %s.', v_row.row_number, v_reference_field, v_node_key),
            'why', 'The importer cannot decide whether to link the existing reference id or create/match a related node from the worksheet data.',
            'recommended_fix', 'Either keep the direct reference id mapping or use only the related-node fields for this relationship.'
          )
        );
      END IF;

      v_node_action := 'skip';
      v_node_execution_status := CASE
        WHEN v_primary_action = 'block' OR v_primary_status = 'blocked' THEN 'blocked'
        WHEN v_primary_action = 'skip' OR v_primary_status = 'skipped' THEN 'skipped'
        ELSE 'queued'
      END;
      v_node_target_id := NULL;
      v_match_count := 0;

      IF v_existing_reference IS NOT NULL AND NOT v_has_payload THEN
        v_node_action := 'link';
        v_node_target_id := v_existing_reference;
      ELSIF v_has_payload THEN
        SELECT ARRAY(
          SELECT value
          FROM jsonb_array_elements_text(COALESCE(v_node_contract->'match_fields', '[]'::jsonb)) AS value
          WHERE NULLIF(btrim(value), '') IS NOT NULL
        )
          INTO v_match_fields;

        IF v_primary_action IN ('create', 'update')
           AND v_primary_status = 'queued'
           AND NOT EXISTS (
             SELECT 1
             FROM jsonb_array_elements(v_node_diagnostics) AS diag
             WHERE COALESCE((diag->>'blocking')::boolean, FALSE) IS TRUE
           ) THEN
          IF array_length(v_match_fields, 1) IS NOT NULL
             AND COALESCE(NULLIF(v_node_contract->>'create_mode', ''), 'match_or_create') <> 'create_only' THEN
            v_match_result := public.tabular_import_match_in_run_v1(
              v_run,
              COALESCE(v_node_contract->>'relation', ''),
              COALESCE(v_node_contract->>'id_column', 'id'),
              v_node_payload,
              v_match_fields
            );
            BEGIN
              v_match_count := COALESCE(NULLIF(v_match_result->>'match_count', '')::int, 0);
            EXCEPTION
              WHEN OTHERS THEN
                v_match_count := 0;
            END;
            v_node_target_id := NULLIF(btrim(COALESCE(v_match_result->>'target_record_id', '')), '');
          END IF;

          IF v_match_count > 1 THEN
            v_node_action := 'block';
            v_node_execution_status := 'blocked';
            v_node_diagnostics := v_node_diagnostics || jsonb_build_array(
              jsonb_build_object(
                'level', 'error',
                'blocking', TRUE,
                'code', 'related_identity_match_ambiguous',
                'fieldPath', v_reference_field,
                'message', format('Row %s matched multiple %s records.', v_row.row_number, COALESCE(v_node_contract->>'target_label', v_node_key)),
                'why', 'Configured related-node match fields resolved to more than one existing target row.',
                'recommended_fix', 'Provide a more specific identifier or fix the target data before approval.'
              )
            );
          ELSIF v_match_count = 1 AND v_node_target_id IS NOT NULL THEN
            v_node_action := 'link';
          ELSIF COALESCE(NULLIF(v_node_contract->>'create_mode', ''), 'match_or_create') = 'link_only' THEN
            v_node_action := 'block';
            v_node_execution_status := 'blocked';
            v_node_diagnostics := v_node_diagnostics || jsonb_build_array(
              jsonb_build_object(
                'level', 'error',
                'blocking', TRUE,
                'code', 'related_match_missing',
                'fieldPath', v_reference_field,
                'message', format('Row %s could not match an existing %s record.', v_row.row_number, COALESCE(v_node_contract->>'target_label', v_node_key)),
                'why', 'This related node is configured to link existing records only, but no target record matched the provided data.',
                'recommended_fix', 'Choose an existing related record or widen the match fields/configuration.'
              )
            );
          ELSE
            v_node_action := 'create';
          END IF;
        ELSE
          v_node_action := CASE
            WHEN v_primary_action = 'block' OR v_primary_status = 'blocked' THEN 'block'
            WHEN v_primary_action = 'skip' OR v_primary_status = 'skipped' THEN 'skip'
            ELSE 'skip'
          END;
        END IF;
      END IF;

      IF EXISTS (
        SELECT 1
        FROM jsonb_array_elements(v_node_diagnostics) AS diag
        WHERE COALESCE((diag->>'blocking')::boolean, FALSE) IS TRUE
      ) THEN
        IF v_primary_action IN ('create', 'update') THEN
          v_primary_action := 'block';
          v_primary_status := 'blocked';
        END IF;
        IF v_node_execution_status = 'queued' THEN
          v_node_execution_status := 'blocked';
        END IF;
      END IF;

      v_related_nodes := v_related_nodes || jsonb_build_array(
        jsonb_strip_nulls(
          jsonb_build_object(
            'node_key', v_node_key,
            'node_label', COALESCE(v_node_contract->>'node_label', v_node_key),
            'reference_field', v_reference_field,
            'target_resource', v_node_contract->>'target_resource',
            'target_label', v_node_contract->>'target_label',
            'relation', v_node_contract->>'relation',
            'id_column', v_node_contract->>'id_column',
            'create_mode', v_node_contract->>'create_mode',
            'match_fields', COALESCE(v_node_contract->'match_fields', '[]'::jsonb),
            'payload', v_node_payload,
            'action', v_node_action,
            'execution_status', v_node_execution_status,
            'match_count', v_match_count,
            'target_record_id', v_node_target_id,
            'diagnostics', COALESCE(v_node_diagnostics, '[]'::jsonb),
            'coercions', COALESCE(v_node_coercions, '[]'::jsonb)
          )
        )
      );

      v_row_diagnostics := v_row_diagnostics || COALESCE(v_node_diagnostics, '[]'::jsonb);
      v_row_coercions := v_row_coercions || COALESCE(v_node_coercions, '[]'::jsonb);
    END LOOP;

    SELECT COALESCE(jsonb_agg(diag->>'code'), '[]'::jsonb),
           COALESCE(jsonb_agg(diag->>'message'), '[]'::jsonb)
      INTO v_reason_codes, v_reason_messages
      FROM jsonb_array_elements(COALESCE(v_row_diagnostics, '[]'::jsonb)) AS diag;

    UPDATE public.tabular_import_run_rows
       SET action = v_primary_action,
           execution_status = v_primary_status,
           diagnostics = COALESCE(v_row_diagnostics, '[]'::jsonb),
           coercions = COALESCE(v_row_coercions, '[]'::jsonb),
           reason_codes = COALESCE(v_reason_codes, '[]'::jsonb),
           reason_messages = COALESCE(v_reason_messages, '[]'::jsonb),
           metadata = jsonb_strip_nulls(
             COALESCE(v_row.metadata, '{}'::jsonb) || jsonb_build_object(
               'related_nodes', COALESCE(v_related_nodes, '[]'::jsonb)
             )
           ),
           updated_at = now()
     WHERE id = v_row.id;
  END LOOP;

  RETURN public.tabular_import_refresh_run_rollups_v1(p_run_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.tabular_import_execute_row_graph_v1(p_run_id uuid, p_row_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_run public.tabular_import_runs%ROWTYPE;
  v_row public.tabular_import_run_rows%ROWTYPE;
  v_resource JSONB;
  v_relation TEXT;
  v_id_column TEXT;
  v_primary_payload JSONB;
  v_related_nodes JSONB := '[]'::jsonb;
  v_node JSONB;
  v_node_action TEXT;
  v_node_status TEXT;
  v_reference_field TEXT;
  v_node_target_id TEXT;
  v_node_result JSONB;
  v_primary_result JSONB;
  v_primary_target_id TEXT;
BEGIN
  IF p_run_id IS NULL OR p_row_id IS NULL THEN
    RAISE EXCEPTION 'tabular_import_execute_row_graph_v1 requires run id and row id';
  END IF;

  SELECT *
    INTO v_run
    FROM public.tabular_import_runs
   WHERE id = p_run_id;

  IF v_run.id IS NULL THEN
    RAISE EXCEPTION 'tabular_import_execute_row_graph_v1 run % not found', p_run_id;
  END IF;

  SELECT *
    INTO v_row
    FROM public.tabular_import_run_rows
   WHERE id = p_row_id
     AND run_id = p_run_id;

  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'tabular_import_execute_row_graph_v1 row % not found', p_row_id;
  END IF;

  IF v_run.own_scope_only THEN
    RETURN public.shipment_import_execute_own_row_v1(v_run, v_row);
  END IF;

  v_resource := public.tabular_import_resolve_resource_v1(v_run.resource_key);
  v_relation := COALESCE(NULLIF(btrim(COALESCE(v_resource->>'relation', '')), ''), v_run.relation_name);
  v_id_column := COALESCE(NULLIF(btrim(COALESCE(v_resource->>'id_column', '')), ''), 'id');
  v_primary_payload := COALESCE(v_row.mapped_row, '{}'::jsonb);

  FOR v_node IN
    SELECT value
    FROM jsonb_array_elements(COALESCE(v_row.metadata->'related_nodes', '[]'::jsonb)) AS value
  LOOP
    v_node_action := COALESCE(NULLIF(btrim(COALESCE(v_node->>'action', '')), ''), 'skip');
    v_node_status := COALESCE(NULLIF(btrim(COALESCE(v_node->>'execution_status', '')), ''), 'skipped');
    v_reference_field := NULLIF(btrim(COALESCE(v_node->>'reference_field', '')), '');

    IF v_node_status NOT IN ('queued', 'processing') OR v_node_action NOT IN ('create', 'link') THEN
      v_related_nodes := v_related_nodes || jsonb_build_array(v_node);
      CONTINUE;
    END IF;

    IF v_reference_field IS NULL THEN
      RAISE EXCEPTION 'related node missing reference_field on row %', v_row.row_number;
    END IF;

    IF v_node_action = 'link' THEN
      v_node_target_id := NULLIF(btrim(COALESCE(v_node->>'target_record_id', '')), '');
      IF v_node_target_id IS NULL THEN
        RAISE EXCEPTION 'related node % missing target_record_id on row %', COALESCE(v_node->>'node_key', '?'), v_row.row_number;
      END IF;
      v_node_result := jsonb_build_object('id', v_node_target_id, 'mode', 'linked');
    ELSE
      IF public.tabular_import_row_outside_v1(v_run, v_node->>'relation', COALESCE(v_node->'payload', '{}'::jsonb), NULL, NULL) IS NOT NULL THEN
        RAISE EXCEPTION 'related node % on row % is outside the organization of this import', COALESCE(v_node->>'node_key', '?'), v_row.row_number
          USING ERRCODE = '42501';
      END IF;

      v_node_result := public.tabular_import_write_row_v1(
        COALESCE(v_node->>'relation', ''),
        COALESCE(NULLIF(btrim(COALESCE(v_node->>'id_column', '')), ''), 'id'),
        COALESCE(v_node->'payload', '{}'::jsonb),
        NULL
      );
      v_node_target_id := COALESCE(
        NULLIF(btrim(COALESCE(v_node_result->>COALESCE(NULLIF(btrim(COALESCE(v_node->>'id_column', '')), ''), 'id'), '')), ''),
        NULLIF(btrim(COALESCE(v_node_result->>'id', '')), '')
      );
      IF v_node_target_id IS NULL THEN
        RAISE EXCEPTION 'related node % did not return target id on row %', COALESCE(v_node->>'node_key', '?'), v_row.row_number;
      END IF;
    END IF;

    IF v_primary_payload ? v_reference_field
       AND NULLIF(btrim(COALESCE(v_primary_payload->>v_reference_field, '')), '') IS NOT NULL
       AND NULLIF(btrim(COALESCE(v_primary_payload->>v_reference_field, '')), '') IS DISTINCT FROM v_node_target_id THEN
      RAISE EXCEPTION 'related node % resolved % but primary payload already contains conflicting %',
        COALESCE(v_node->>'node_key', '?'),
        v_node_target_id,
        v_primary_payload->>v_reference_field;
    END IF;

    v_primary_payload := jsonb_set(v_primary_payload, ARRAY[v_reference_field], to_jsonb(v_node_target_id), TRUE);
    v_related_nodes := v_related_nodes || jsonb_build_array(
      jsonb_strip_nulls(
        v_node ||
        jsonb_build_object(
          'execution_status', 'succeeded',
          'target_record_id', v_node_target_id,
          'processed_at', to_jsonb(now()),
          'result', v_node_result
        )
      )
    );
  END LOOP;

  IF public.tabular_import_row_outside_v1(
    v_run, v_relation, v_primary_payload, v_id_column, CASE WHEN v_row.action = 'update' THEN v_row.target_record_id END
  ) IS NOT NULL THEN
    RAISE EXCEPTION 'row % is outside the organization of this import', v_row.row_number USING ERRCODE = '42501';
  END IF;

  v_primary_result := public.tabular_import_write_row_v1(
    v_relation,
    v_id_column,
    v_primary_payload,
    CASE WHEN v_row.action = 'update' THEN v_row.target_record_id ELSE NULL END
  );
  v_primary_target_id := COALESCE(
    NULLIF(btrim(COALESCE(v_primary_result->>v_id_column, '')), ''),
    NULLIF(btrim(COALESCE(v_row.target_record_id, '')), '')
  );

  RETURN jsonb_build_object(
    'mapped_row', v_primary_payload,
    'target_record_id', v_primary_target_id,
    'primary_result', v_primary_result,
    'related_nodes', COALESCE(v_related_nodes, '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.tabular_import_prepare_base_v1(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tabular_import_prepare_base_v1(JSONB) TO service_role;
REVOKE ALL ON FUNCTION public.tabular_import_stage_related_nodes_v1(UUID, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tabular_import_stage_related_nodes_v1(UUID, JSONB, JSONB) TO service_role;
REVOKE ALL ON FUNCTION public.tabular_import_execute_row_graph_v1(UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tabular_import_execute_row_graph_v1(UUID, UUID) TO service_role;

COMMIT;
