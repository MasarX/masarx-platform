-- Portal senders and client admins upload a file of shipments with shipments.create.
-- Runs started this way are bound to the caller's own scope: every row takes client and sender from the
-- session, uses a short list of columns, and can only add shipments. Other callers and resources are unchanged.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

ALTER TABLE public.tabular_import_runs
  ADD COLUMN own_scope_only BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN public.tabular_import_runs.own_scope_only
  IS 'Prepared by a caller holding shipments.create without shipments.write. Rows are created in the run''s client and sender only and never match or change existing records.';

-------------------------------------------------------------------------------
-- 1) Access helpers.
-------------------------------------------------------------------------------

CREATE FUNCTION public.shipment_import_create_only_v1(p_resource_key TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT COALESCE(p_resource_key = 'shipments'
    AND NOT public.request_role_is_service_v1()
    AND public.current_user_scope_type() IN ('client', 'sender')
    AND public.current_user_scope_id() IS NOT NULL
    AND NOT public.user_has_capability_v1('shipments.write', public.current_user_scope_type(), public.current_user_scope_id())
    AND public.user_has_capability_v1('shipments.create', public.current_user_scope_type(), public.current_user_scope_id()), FALSE);
$function$;

CREATE FUNCTION public.assert_shipment_import_parties_active_v1(p_client_id UUID, p_sender_id UUID)
RETURNS VOID
LANGUAGE plpgsql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.clients c WHERE c.id = p_client_id AND c.status = 'active') THEN
    RAISE EXCEPTION 'shipment import client is inactive' USING ERRCODE = '42501';
  END IF;
  IF p_sender_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.senders s WHERE s.id = p_sender_id AND s.client_id = p_client_id AND s.status = 'active'
  ) THEN
    RAISE EXCEPTION 'shipment import sender is inactive' USING ERRCODE = '42501';
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.assert_shipment_import_create_permission_v1(p_resource_key TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  -- Use the same actor-scope capabilities as ui_create_shipment_v1.
  IF p_resource_key = 'shipments' AND NOT public.shipment_import_create_only_v1(p_resource_key) THEN
    PERFORM public.assert_capability_v1(
      'shipments.write', public.current_user_scope_type(), public.current_user_scope_id()
    );
  END IF;
END;
$function$;

-- The permission an import step asserts. shipments.create stands in for shipments.write only;
-- a scope configured with a different import permission still requires it.
CREATE FUNCTION public.tabular_import_permission_v1(p_resource_key TEXT, p_capability TEXT, p_organization_id UUID)
RETURNS TABLE (capability TEXT, scope_type TEXT, scope_id UUID)
LANGUAGE sql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT CASE WHEN own.create_only AND p_capability = 'shipments.write' THEN 'shipments.create' ELSE p_capability END,
         CASE WHEN own.create_only THEN public.current_user_scope_type() ELSE 'tenant' END,
         CASE WHEN own.create_only THEN public.current_user_scope_id() ELSE p_organization_id END
    FROM (SELECT public.shipment_import_create_only_v1(p_resource_key) AS create_only) AS own;
$function$;

-- A create-only caller reaches the runs it prepared in its current scope. Anything else looks missing.
CREATE FUNCTION public.assert_own_shipment_import_run_v1(p_run public.tabular_import_runs)
RETURNS VOID
LANGUAGE plpgsql
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF public.shipment_import_create_only_v1(p_run.resource_key) AND NOT COALESCE(
    p_run.own_scope_only
    AND p_run.created_by = auth.uid()
    AND CASE public.current_user_scope_type()
      WHEN 'sender' THEN p_run.sender_id = public.current_user_sender_id()
      ELSE p_run.client_id = public.current_user_client_id()
    END, FALSE) THEN
    RAISE EXCEPTION 'tabular import run not found' USING ERRCODE = 'P0002';
  END IF;
END;
$function$;

-------------------------------------------------------------------------------
-- 2) Row contract for own-scope runs.
-------------------------------------------------------------------------------

-- Validated create input from one staged row. Raises the same codes as ui_create_shipment_v1.
CREATE FUNCTION public.shipment_import_own_row_input_v1(p_mapped_row JSONB, p_metadata JSONB, p_organization_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_recipient JSONB;
  v_address JSONB;
  v_cod JSONB;
BEGIN
  SELECT node.value->'payload' INTO v_recipient
    FROM jsonb_array_elements(COALESCE(p_metadata->'related_nodes', '[]'::jsonb)) AS node
   WHERE node.value->>'node_key' = 'recipient' LIMIT 1;
  SELECT node.value->'payload' INTO v_address
    FROM jsonb_array_elements(COALESCE(p_metadata->'related_nodes', '[]'::jsonb)) AS node
   WHERE node.value->>'node_key' = 'destination_address' LIMIT 1;

  v_recipient := public.shipment_create_recipient_v1(jsonb_build_object(
    'name', v_recipient->'name', 'phone', v_recipient->'phone_number', 'email', v_recipient->'email'
  ), p_organization_id);

  v_address := jsonb_strip_nulls(jsonb_build_object(
    'line1', COALESCE(NULLIF(btrim(v_address->>'normalized_line1'), ''), NULLIF(btrim(v_address->>'raw_input'), '')),
    'line2', NULLIF(btrim(v_address->>'normalized_line2'), ''),
    'building_number', NULLIF(btrim(v_address->>'building_number'), ''),
    'district', NULLIF(btrim(v_address->>'district'), ''),
    'city', NULLIF(btrim(v_address->>'city'), ''),
    'province', NULLIF(btrim(v_address->>'province'), ''),
    'postal_code', NULLIF(btrim(v_address->>'postal_code'), ''),
    'country', NULLIF(btrim(v_address->>'country'), ''),
    'additional_directions', NULLIF(btrim(v_address->>'additional_directions'), '')
  ));
  IF NOT v_address ?& ARRAY['line1', 'city'] THEN
    RAISE EXCEPTION 'destination_address_required' USING ERRCODE = '22023';
  END IF;

  -- A blank or zero amount in a file means the shipment is prepaid.
  IF COALESCE(NULLIF(btrim(p_mapped_row->>'cod_amount'), ''), '0') !~ '^0+(\.0+)?$' THEN
    v_cod := public.shipment_create_cod_v1(jsonb_build_object(
      'amount', p_mapped_row->'cod_amount', 'currency', p_mapped_row->'cod_currency'
    ), p_organization_id);
  END IF;
  IF length(p_mapped_row->>'client_reference_number') > 120 THEN
    RAISE EXCEPTION 'shipment_create_input_too_long' USING ERRCODE = '22023';
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object(
    'recipient', v_recipient,
    'destination_address', v_address,
    'cod_amount', v_cod->'amount',
    'cod_currency', v_cod->'currency',
    'client_reference_number', NULLIF(btrim(p_mapped_row->>'client_reference_number'), ''),
    'service_type', NULLIF(btrim(p_mapped_row->>'service_type'), ''),
    'box_count', p_mapped_row->'box_count',
    'special_instructions', p_mapped_row->'special_instructions'
  ));
END;
$function$;

-- Blocks staged rows that would fail, so the file can be fixed before anything is created.
CREATE FUNCTION public.shipment_import_check_own_rows_v1(p_run_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_run public.tabular_import_runs;
  v_row RECORD;
  v_code TEXT;
BEGIN
  SELECT * INTO STRICT v_run FROM public.tabular_import_runs WHERE id = p_run_id;
  FOR v_row IN
    SELECT id, row_number, mapped_row, metadata FROM public.tabular_import_run_rows
     WHERE run_id = p_run_id AND action = 'create' AND execution_status = 'queued'
     ORDER BY row_number
  LOOP
    v_code := NULL;
    BEGIN
      PERFORM public.shipment_import_own_row_input_v1(v_row.mapped_row, v_row.metadata, v_run.organization_id);
      IF EXISTS (
        SELECT 1 FROM public.find_shipment_by_client_reference_v1(v_run.client_id, v_row.mapped_row->>'client_reference_number')
      ) THEN
        v_code := 'client_reference_in_use';
      END IF;
    EXCEPTION
      WHEN invalid_parameter_value THEN
        v_code := SQLERRM;
    END;
    IF v_code IS NOT NULL THEN
      UPDATE public.tabular_import_run_rows
         SET action = 'block',
             execution_status = 'blocked',
             diagnostics = diagnostics || jsonb_build_array(jsonb_build_object(
               'level', 'error', 'blocking', TRUE, 'code', v_code,
               'message', format('Row %s cannot be created: %s.', v_row.row_number, replace(v_code, '_', ' ')),
               'why', 'The row does not meet the shipment create rules.',
               'recommended_fix', 'Correct the row in the file and upload it again.'
             )),
             reason_codes = reason_codes || to_jsonb(v_code),
             reason_messages = reason_messages || to_jsonb(replace(v_code, '_', ' ')),
             updated_at = now()
       WHERE id = v_row.id;
    END IF;
  END LOOP;
  PERFORM public.tabular_import_refresh_run_rollups_v1(p_run_id);
END;
$function$;

CREATE FUNCTION public.shipment_import_execute_own_row_v1(
  p_run public.tabular_import_runs,
  p_row public.tabular_import_run_rows
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_input JSONB;
  v_result JSONB;
BEGIN
  IF p_run.resource_key <> 'shipments' OR p_run.client_id IS NULL OR p_run.sender_id IS NULL OR p_row.action <> 'create' THEN
    RAISE EXCEPTION 'shipment import row is outside its run scope' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_shipment_import_parties_active_v1(p_run.client_id, p_run.sender_id);
  v_input := public.shipment_import_own_row_input_v1(p_row.mapped_row, p_row.metadata, p_run.organization_id);

  IF v_input ? 'client_reference_number' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'shipment_create_reference:' || p_run.client_id::TEXT || ':' || upper(v_input->>'client_reference_number'), 0));
    IF EXISTS (
      SELECT 1 FROM public.find_shipment_by_client_reference_v1(p_run.client_id, v_input->>'client_reference_number')
    ) THEN
      RAISE EXCEPTION 'client_reference_in_use' USING ERRCODE = '23505';
    END IF;
  END IF;

  -- Scope comes from the run, never from the row.
  v_result := public.tabular_import_write_shipment_v1(v_input || jsonb_build_object(
    'organization_id', p_run.organization_id,
    'client_id', p_run.client_id,
    'sender_id', p_run.sender_id,
    'create_rules', '{"reject_existing":true,"recipient_owner":"sender"}'::jsonb
  ));

  RETURN jsonb_build_object(
    'mapped_row', p_row.mapped_row || jsonb_build_object('tracking_number', v_result->'tracking_number'),
    'target_record_id', v_result->'id',
    'primary_result', v_result,
    'related_nodes', COALESCE((
      SELECT jsonb_agg(node.value || jsonb_build_object('execution_status', 'succeeded', 'target_record_id',
               CASE node.value->>'node_key' WHEN 'recipient' THEN v_result->'recipient_id' ELSE v_result->'destination_address_id' END)
             ORDER BY node.ordinality)
        FROM jsonb_array_elements(p_row.metadata->'related_nodes') WITH ORDINALITY AS node
    ), '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.shipment_import_create_only_v1(TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.assert_shipment_import_parties_active_v1(UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.tabular_import_permission_v1(TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.assert_own_shipment_import_run_v1(public.tabular_import_runs) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.shipment_import_own_row_input_v1(JSONB, JSONB, UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.shipment_import_check_own_rows_v1(UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.shipment_import_execute_own_row_v1(public.tabular_import_runs, public.tabular_import_run_rows)
  FROM PUBLIC, anon, authenticated, service_role;

-------------------------------------------------------------------------------
-- 3) Wire the helpers into the current importer functions.
-------------------------------------------------------------------------------

-- Full current definitions, so the deploy screen can read them.

-- Saved mappings are tenant-wide and can name other clients, so create-only callers get none.
CREATE OR REPLACE FUNCTION public.ui_tabular_import_profiles_v1(p_resource text)
 RETURNS TABLE(id uuid, profile_name text, profile_slug text, header_fingerprint text, sheet_hint text, write_mode text, mapping_key text, mapping_config jsonb, created_at timestamp with time zone, updated_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_resource_key TEXT := NULLIF(btrim(COALESCE(p_resource, '')), '');
  v_org_id UUID := public.current_user_org_id();
  v_resource JSONB;
  v_capability TEXT;
BEGIN
  IF v_resource_key IS NULL THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 requires resource key';
  END IF;

  v_resource := public.tabular_import_resolve_resource_v1(v_resource_key);
  IF v_resource IS NULL THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 unknown resource %', v_resource_key;
  END IF;

  IF COALESCE((v_resource#>>ARRAY['import','enabled'])::boolean, FALSE) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 import disabled for resource %', v_resource_key;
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

  RETURN QUERY
  SELECT
    mc.id,
    NULLIF(btrim(COALESCE(mc.mapping_config->>'profile_name', '')), '') AS profile_name,
    public.tabular_import_slug_v1(
      COALESCE(
        NULLIF(btrim(COALESCE(mc.mapping_config->>'profile_name', '')), ''),
        split_part(mc.mapping_key, '::', 3)
      )
    ) AS profile_slug,
    NULLIF(btrim(COALESCE(mc.mapping_config->>'header_fingerprint', '')), '') AS header_fingerprint,
    NULLIF(btrim(COALESCE(mc.mapping_config->>'sheet_hint', '')), '') AS sheet_hint,
    COALESCE(NULLIF(btrim(COALESCE(mc.mapping_config->>'write_mode', '')), ''), 'create') AS write_mode,
    mc.mapping_key,
    mc.mapping_config,
    mc.created_at,
    mc.updated_at
  FROM public.mapping_configs mc
  WHERE mc.organization_id = v_org_id
    AND mc.mapping_type = 'tabular_import'
    AND NOT public.shipment_import_create_only_v1(v_resource_key)
    AND COALESCE(mc.mapping_config->>'resource_key', '') = v_resource_key
  ORDER BY mc.updated_at DESC, mc.created_at DESC;
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_tabular_import_profiles_v1(p_resource text, p_scope_context jsonb)
 RETURNS TABLE(id uuid, profile_name text, profile_slug text, header_fingerprint text, sheet_hint text, write_mode text, mapping_key text, mapping_config jsonb, created_at timestamp with time zone, updated_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_resource_key TEXT := NULLIF(btrim(COALESCE(p_resource, '')), '');
  v_scope_resolution JSONB := public.ui_resolve_import_scope_context_v1(
    jsonb_build_object('scope_context', COALESCE(p_scope_context, '{}'::jsonb))
  );
  v_org_id UUID := public.mapping_studio_try_uuid_v1(v_scope_resolution->>'organization_id');
  v_resource JSONB;
  v_capability TEXT;
BEGIN
  IF v_resource_key IS NULL THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 requires resource key';
  END IF;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 requires organization scope';
  END IF;

  v_resource := public.tabular_import_resolve_resource_v1(v_resource_key);
  IF v_resource IS NULL THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 unknown resource %', v_resource_key;
  END IF;

  IF COALESCE((v_resource#>>ARRAY['import','enabled'])::boolean, FALSE) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'ui_tabular_import_profiles_v1 import disabled for resource %', v_resource_key;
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

  RETURN QUERY
  SELECT
    mc.id,
    NULLIF(btrim(COALESCE(mc.mapping_config->>'profile_name', '')), '') AS profile_name,
    public.tabular_import_slug_v1(
      COALESCE(
        NULLIF(btrim(COALESCE(mc.mapping_config->>'profile_name', '')), ''),
        split_part(mc.mapping_key, '::', 3)
      )
    ) AS profile_slug,
    NULLIF(btrim(COALESCE(mc.mapping_config->>'header_fingerprint', '')), '') AS header_fingerprint,
    NULLIF(btrim(COALESCE(mc.mapping_config->>'sheet_hint', '')), '') AS sheet_hint,
    COALESCE(NULLIF(btrim(COALESCE(mc.mapping_config->>'write_mode', '')), ''), 'create') AS write_mode,
    mc.mapping_key,
    mc.mapping_config,
    mc.created_at,
    mc.updated_at
  FROM public.mapping_configs mc
  WHERE mc.organization_id = v_org_id
    AND mc.mapping_type = 'tabular_import'
    AND NOT public.shipment_import_create_only_v1(v_resource_key)
    AND COALESCE(mc.mapping_config->>'resource_key', '') = v_resource_key
  ORDER BY mc.updated_at DESC, mc.created_at DESC;
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_match_tabular_import_profile_v1(p_resource text, p_scope_context jsonb, p_header_fingerprint text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
 SET statement_timeout TO '30s'
AS $function$
DECLARE
  v_resource_key TEXT := NULLIF(btrim(COALESCE(p_resource, '')), '');
  v_header_fingerprint TEXT := NULLIF(btrim(COALESCE(p_header_fingerprint, '')), '');
  v_scope_resolution JSONB := public.ui_resolve_import_scope_context_v1(
    jsonb_build_object(
      'resource_key', NULLIF(btrim(COALESCE(p_resource, '')), ''),
      'scope_context', COALESCE(p_scope_context, '{}'::jsonb)
    )
  );
  v_org_id UUID := public.mapping_studio_try_uuid_v1(v_scope_resolution->>'organization_id');
  v_resource JSONB;
  v_capability TEXT;
  v_profile JSONB;
BEGIN
  IF v_resource_key IS NULL THEN
    RAISE EXCEPTION 'ui_match_tabular_import_profile_v1 requires resource key';
  END IF;
  IF v_header_fingerprint IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_org_id IS NULL THEN
    RAISE EXCEPTION 'ui_match_tabular_import_profile_v1 requires organization scope';
  END IF;

  v_resource := public.tabular_import_resolve_resource_v1(v_resource_key);
  IF v_resource IS NULL THEN
    RAISE EXCEPTION 'ui_match_tabular_import_profile_v1 unknown resource %', v_resource_key;
  END IF;
  IF COALESCE((v_resource#>>ARRAY['import','enabled'])::boolean, FALSE) IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'ui_match_tabular_import_profile_v1 import disabled for resource %', v_resource_key;
  END IF;

  v_capability := COALESCE(
    NULLIF(btrim(COALESCE(v_resource#>>ARRAY['import','capability'], '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_write', '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_read', '')), '')
  );
  IF v_capability IS NOT NULL THEN
    PERFORM public.assert_capability_v1(permission.capability, permission.scope_type, permission.scope_id)
     FROM public.tabular_import_permission_v1(v_resource_key, v_capability, v_org_id) AS permission;
  END IF;

  SELECT jsonb_build_object(
    'id', mc.id,
    'profile_name', NULLIF(btrim(COALESCE(mc.mapping_config->>'profile_name', '')), ''),
    'profile_slug', public.tabular_import_slug_v1(
      COALESCE(
        NULLIF(btrim(COALESCE(mc.mapping_config->>'profile_name', '')), ''),
        split_part(mc.mapping_key, '::', 3)
      )
    ),
    'header_fingerprint', NULLIF(btrim(COALESCE(mc.mapping_config->>'header_fingerprint', '')), ''),
    'sheet_hint', NULLIF(btrim(COALESCE(mc.mapping_config->>'sheet_hint', '')), ''),
    'write_mode', COALESCE(NULLIF(btrim(COALESCE(mc.mapping_config->>'write_mode', '')), ''), 'create'),
    'mapping_key', mc.mapping_key,
    'mapping_config', mc.mapping_config,
    'created_at', mc.created_at,
    'updated_at', mc.updated_at
  )
    INTO v_profile
    FROM public.mapping_configs mc
   WHERE mc.organization_id = v_org_id
     AND mc.mapping_type = 'tabular_import'
    AND NOT public.shipment_import_create_only_v1(v_resource_key)
     AND COALESCE(mc.mapping_config->>'resource_key', '') = v_resource_key
     AND COALESCE(mc.mapping_config->>'header_fingerprint', '') = v_header_fingerprint
     AND jsonb_typeof(mc.mapping_config->'field_rules') = 'array'
     AND jsonb_array_length(mc.mapping_config->'field_rules') > 0
   ORDER BY mc.updated_at DESC, mc.created_at DESC
   LIMIT 1;

  RETURN v_profile;
END;
$function$;

-- Prepare: short column list, session scope, create mode, own reference as the identity.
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
       AND (NOT v_own_scope OR a.created_by_user_id = v_user_id)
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
    own_scope_only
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
    v_own_scope
  )
  RETURNING id INTO v_run_id;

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
      IF v_target_field IS NOT NULL AND NOT (v_mapped_row ? v_target_field) THEN
        v_mapped_row := jsonb_set(v_mapped_row, ARRAY[v_target_field], to_jsonb(v_org_id), TRUE);
      END IF;
    END IF;
    IF v_scope_columns ? 'client' AND v_client_id IS NOT NULL THEN
      v_target_field := NULLIF(btrim(COALESCE(v_scope_columns->>'client', '')), '');
      IF v_target_field IS NOT NULL AND NOT (v_mapped_row ? v_target_field) THEN
        v_mapped_row := jsonb_set(v_mapped_row, ARRAY[v_target_field], to_jsonb(v_client_id), TRUE);
      END IF;
    END IF;
    IF v_scope_columns ? 'sender' AND v_sender_id IS NOT NULL THEN
      v_target_field := NULLIF(btrim(COALESCE(v_scope_columns->>'sender', '')), '');
      IF v_target_field IS NOT NULL AND NOT (v_mapped_row ? v_target_field) THEN
        v_mapped_row := jsonb_set(v_mapped_row, ARRAY[v_target_field], to_jsonb(v_sender_id), TRUE);
      END IF;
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
        v_match := public.tabular_import_match_target_v1(v_relation, v_id_column, v_mapped_row, v_identity_columns);
        BEGIN
          v_match_count := COALESCE(NULLIF(v_match->>'match_count', '')::int, 0);
        EXCEPTION
          WHEN OTHERS THEN
            v_match_count := 0;
        END;
        v_target_record_id := NULLIF(btrim(COALESCE(v_match->>'target_record_id', '')), '');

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

-- Prepare wrapper: recipient and address come from the row and are never matched to existing records.
CREATE OR REPLACE FUNCTION public.tabular_import_prepare_v1(p_payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
 SET statement_timeout TO '30s'
AS $function$
DECLARE
  v_payload JSONB := COALESCE(p_payload, '{}'::jsonb);
  v_original_headers JSONB := COALESCE(v_payload->'headers', '[]'::jsonb);
  v_candidate_rules JSONB := COALESCE(v_payload->'rules', '[]'::jsonb);
  v_selected_rules JSONB := '[]'::jsonb;
  v_profile_match JSONB := NULL;
  v_rule_source TEXT := lower(COALESCE(NULLIF(btrim(COALESCE(v_payload->>'rule_source', '')), ''), 'auto'));
  v_effective_rule_source TEXT := CASE WHEN v_rule_source = 'manual' THEN 'manual' ELSE 'auto' END;
  v_resource_key TEXT := NULLIF(btrim(COALESCE(v_payload->>'resource_key', '')), '');
  v_header_fingerprint TEXT := NULLIF(btrim(COALESCE(v_payload->>'header_fingerprint', '')), '');
  v_scope_resolution JSONB := public.ui_resolve_import_scope_context_v1(v_payload);
  v_row_override_count INT := 0;
  v_registry JSONB;
  v_resource JSONB;
  v_node_contracts JSONB := '[]'::jsonb;
  v_materialized_payload JSONB;
  v_primary_rules JSONB := '[]'::jsonb;
  v_node_rules JSONB := '[]'::jsonb;
  v_rule JSONB;
  v_parse JSONB;
  v_base_result JSONB;
  v_run_id UUID;
  v_run_summary JSONB := '{}'::jsonb;
  v_run_preview JSONB := '{}'::jsonb;
BEGIN
  -- tabular_import_prepare_v1.timeout_window_v1: keep browser-backed import preparation bounded but above the shared edge timeout.
  PERFORM set_config('statement_timeout', '30000', true);

  IF jsonb_typeof(v_candidate_rules) = 'array' AND jsonb_array_length(v_candidate_rules) > 0 THEN
    v_selected_rules := v_candidate_rules;
  END IF;

  IF v_rule_source <> 'manual' AND v_resource_key IS NOT NULL THEN
    IF v_header_fingerprint IS NULL THEN
      SELECT string_agg(normalized_header, '|' ORDER BY normalized_header)
        INTO v_header_fingerprint
        FROM (
          SELECT regexp_replace(lower(btrim(value)), '[^a-z0-9]+', '_', 'g') AS normalized_header
          FROM jsonb_array_elements_text(COALESCE(v_original_headers, '[]'::jsonb)) AS value
          WHERE NULLIF(btrim(value), '') IS NOT NULL
        ) normalized;
    END IF;

    -- tabular_import_prepare_v1.profile_match_fast_path_v1: avoid listing every profile before the run row exists.
    SELECT public.ui_match_tabular_import_profile_v1(
      v_resource_key,
      COALESCE(v_scope_resolution->'scope_context', '{}'::jsonb),
      v_header_fingerprint
    )
      INTO v_profile_match;

    IF v_profile_match IS NOT NULL
       AND jsonb_typeof(v_profile_match#>'{mapping_config,field_rules}') = 'array'
       AND jsonb_array_length(v_profile_match#>'{mapping_config,field_rules}') > 0 THEN
      v_selected_rules := COALESCE(v_profile_match#>'{mapping_config,field_rules}', '[]'::jsonb);
      v_effective_rule_source := 'profile';
    END IF;
  END IF;

  IF jsonb_typeof(v_selected_rules) IS DISTINCT FROM 'array' THEN
    v_selected_rules := '[]'::jsonb;
  END IF;

  IF jsonb_typeof(v_payload->'row_overrides') = 'object' THEN
    SELECT count(*)
      INTO v_row_override_count
      FROM jsonb_each(v_payload->'row_overrides') AS row_entry(row_key, row_value)
      CROSS JOIN LATERAL jsonb_each(
        CASE
          WHEN jsonb_typeof(row_entry.row_value) = 'object' THEN row_entry.row_value
          ELSE '{}'::jsonb
        END
      ) AS field_entry(key, value);
  END IF;

  v_payload := jsonb_set(v_payload, '{rules}', v_selected_rules, TRUE);
  v_payload := jsonb_set(
    v_payload,
    '{scope_context}',
    COALESCE(v_scope_resolution->'scope_context', '{}'::jsonb),
    TRUE
  );
  IF v_header_fingerprint IS NOT NULL THEN
    v_payload := jsonb_set(v_payload, '{header_fingerprint}', to_jsonb(v_header_fingerprint), TRUE);
  END IF;

  v_registry := public.ui_read_registry_v1();
  -- tabular_import_prepare_v1.reuse_registry_v1: avoid a second full registry enrichment during prepare.
  SELECT value
    INTO v_resource
    FROM jsonb_array_elements(COALESCE(v_registry->'resources', '[]'::jsonb)) AS value
   WHERE value->>'key' = COALESCE(v_resource_key, '')
   LIMIT 1;
  v_node_contracts := public.tabular_import_resolve_inline_node_contracts_v1(v_resource, v_registry);
  IF public.shipment_import_create_only_v1(v_resource_key) THEN
    SELECT COALESCE(jsonb_agg(contract.value || jsonb_build_object(
             'create_mode', 'create_only', 'match_fields', '[]'::jsonb, 'required_targets', '[]'::jsonb
           )), '[]'::jsonb)
      INTO v_node_contracts
      FROM jsonb_array_elements(v_node_contracts) AS contract
     WHERE contract.value->>'node_key' IN ('recipient', 'destination_address');
  END IF;

  v_materialized_payload := public.tabular_import_materialize_row_overrides_v1(
    public.tabular_import_materialize_fixed_rules_v1(v_payload)
  );

  IF jsonb_typeof(v_materialized_payload->'rules') = 'array' THEN
    FOR v_rule IN
      SELECT value
      FROM jsonb_array_elements(v_materialized_payload->'rules') AS value
    LOOP
      v_parse := public.tabular_import_parse_target_field_v1(v_rule->>'target_field');
      IF COALESCE((v_parse->>'is_related')::boolean, FALSE) IS TRUE THEN
        v_node_rules := v_node_rules || jsonb_build_array(v_rule);
      ELSE
        v_primary_rules := v_primary_rules || jsonb_build_array(v_rule);
      END IF;
    END LOOP;
  END IF;

  v_materialized_payload := jsonb_set(v_materialized_payload, '{rules}', COALESCE(v_primary_rules, '[]'::jsonb), TRUE);
  v_base_result := public.tabular_import_prepare_base_v1(v_materialized_payload);
  v_run_id := public.mapping_studio_try_uuid_v1(v_base_result->>'run_id');

  IF v_run_id IS NOT NULL THEN
    UPDATE public.tabular_import_runs
       SET summary = jsonb_strip_nulls(
             COALESCE(summary, '{}'::jsonb) || jsonb_build_object(
               'headers', COALESCE(v_original_headers, '[]'::jsonb),
               'resolved_rules', COALESCE(v_selected_rules, '[]'::jsonb),
               'rule_source', v_effective_rule_source,
               'row_override_count', v_row_override_count,
               'scope_context', COALESCE(v_scope_resolution->'scope_context', '{}'::jsonb),
               'available_related_nodes', COALESCE(v_node_contracts, '[]'::jsonb),
               'related_node_rules', COALESCE(v_node_rules, '[]'::jsonb),
               'profile_match', v_profile_match
             )
           ),
           updated_at = now()
     WHERE id = v_run_id;

    PERFORM public.tabular_import_stage_related_nodes_v1(
      v_run_id,
      COALESCE(v_node_contracts, '[]'::jsonb),
      COALESCE(v_node_rules, '[]'::jsonb)
    );
    IF public.shipment_import_create_only_v1(v_resource_key) THEN
      PERFORM public.shipment_import_check_own_rows_v1(v_run_id);
    END IF;

    -- tabular_import_prepare_v1.fast_prepare_readback_v1: keep prepare bounded by returning the run row summary here.
    -- Console performs the canonical backend readback immediately after prepare, so the heavier drawer projection does not belong in this RPC.
    SELECT jsonb_build_object(
      'id', r.id,
      'resource_key', r.resource_key,
      'write_mode', r.write_mode,
      'source_format', r.source_format,
      'source_file_name', r.source_file_name,
      'header_fingerprint', r.header_fingerprint,
      'sheet_name', r.sheet_name,
      'status', r.status,
      'total_rows', r.total_rows,
      'will_create', r.will_create,
      'will_update', r.will_update,
      'will_skip', r.will_skip,
      'blocked_count', r.blocked_count,
      'warning_count', r.warning_count,
      'summary', COALESCE(r.summary, '{}'::jsonb),
      'rows', COALESCE(r.summary->'rows_preview', '[]'::jsonb)
    )
      INTO v_run_preview
      FROM public.tabular_import_runs r
     WHERE r.id = v_run_id;

    v_run_summary := COALESCE(v_run_preview->'summary', '{}'::jsonb);

    RETURN COALESCE(v_base_result, '{}'::jsonb) || jsonb_strip_nulls(
      jsonb_build_object(
        'run_id', v_run_preview->>'id',
        'id', v_run_preview->>'id',
        'resource', v_run_preview->>'resource_key',
        'resource_key', v_run_preview->>'resource_key',
        'write_mode', v_run_preview->>'write_mode',
        'source_format', v_run_preview->>'source_format',
        'source_file_name', v_run_preview->>'source_file_name',
        'header_fingerprint', v_run_preview->>'header_fingerprint',
        'sheet_name', v_run_preview->>'sheet_name',
        'unmatched_headers', COALESCE(v_run_summary->'unmatched_headers', '[]'::jsonb),
        'unresolved_targets', COALESCE(v_run_summary->'unresolved_targets', '[]'::jsonb),
        'total_rows', COALESCE((v_run_preview->>'total_rows')::int, 0),
        'will_create', COALESCE((v_run_preview->>'will_create')::int, 0),
        'will_update', COALESCE((v_run_preview->>'will_update')::int, 0),
        'will_skip', COALESCE((v_run_preview->>'will_skip')::int, 0),
        'blocked_count', COALESCE((v_run_preview->>'blocked_count')::int, 0),
        'warning_count', COALESCE((v_run_preview->>'warning_count')::int, 0),
        'automatic_corrections', COALESCE(v_run_summary->'automatic_corrections', '[]'::jsonb),
        'blocking_diagnostics', COALESCE(v_run_summary->'blocking_diagnostics', '[]'::jsonb),
        'warning_diagnostics', COALESCE(v_run_summary->'warning_diagnostics', '[]'::jsonb),
        'rows', COALESCE(v_run_preview->'rows', '[]'::jsonb),
        'profile', COALESCE(v_run_summary->'profile_match', v_base_result->'profile'),
        'available_profiles', COALESCE(v_run_summary->'available_profiles', v_base_result->'available_profiles', '[]'::jsonb),
        'resolved_rules', COALESCE(v_selected_rules, '[]'::jsonb),
        'related_nodes', COALESCE(v_run_summary->'related_node_summary', '[]'::jsonb),
        'available_related_nodes', COALESCE(v_node_contracts, '[]'::jsonb)
      )
    );
  END IF;

  RETURN v_base_result;
END;
$function$;

-- Start, read and cancel: own runs only.
CREATE OR REPLACE FUNCTION public.ui_start_tabular_import_run_v1(p_run_id uuid, p_save_profile jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_run public.tabular_import_runs%ROWTYPE;
  v_resource JSONB;
  v_capability TEXT;
  v_save_profile JSONB := COALESCE(p_save_profile, '{}'::jsonb);
  v_profile_mode TEXT := lower(COALESCE(NULLIF(btrim(COALESCE(v_save_profile->>'mode', '')), ''), 'none'));
  v_profile_name TEXT := NULLIF(btrim(COALESCE(v_save_profile->>'profile_name', '')), '');
  v_profile_id UUID := public.mapping_studio_try_uuid_v1(v_save_profile->>'profile_id');
  v_profile_slug TEXT;
  v_mapping_key TEXT;
  v_mapping_result JSONB;
  v_summary JSONB := '{}'::jsonb;
  v_resolved_rules JSONB := '[]'::jsonb;
  v_unresolved_targets JSONB := '[]'::jsonb;
  v_task RECORD;
  v_task_context JSONB := '{}'::jsonb;
BEGIN
  IF p_run_id IS NULL THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 requires run id';
  END IF;

  SELECT *
    INTO v_run
    FROM public.tabular_import_runs
   WHERE id = p_run_id
   FOR UPDATE;

  IF v_run.id IS NULL THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 run % not found', p_run_id;
  END IF;

  IF NOT public.is_platform_user()
     AND v_run.organization_id IS DISTINCT FROM public.current_user_org_id() THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 cannot start another organization';
  END IF;

  v_resource := public.tabular_import_resolve_resource_v1(v_run.resource_key);
  PERFORM public.assert_shipment_import_create_permission_v1(v_run.resource_key);

  v_capability := COALESCE(
    NULLIF(btrim(COALESCE(v_resource#>>ARRAY['import','capability'], '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_write', '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_read', '')), ''),
    'system.write'
  );
  PERFORM public.assert_capability_v1(permission.capability, permission.scope_type, permission.scope_id)
     FROM public.tabular_import_permission_v1(v_run.resource_key, v_capability, v_run.organization_id) AS permission;
  PERFORM public.assert_own_shipment_import_run_v1(v_run);
  IF public.shipment_import_create_only_v1(v_run.resource_key) THEN
    PERFORM public.assert_shipment_import_parties_active_v1(v_run.client_id, v_run.sender_id);
    -- Mapping profiles are shared by the whole tenant.
    v_profile_mode := 'none';
  END IF;

  IF v_run.status IN ('queued', 'processing') THEN
    RETURN public.ui_get_tabular_import_run_v1(v_run.id);
  END IF;
  IF v_run.status IN ('completed', 'completed_with_errors', 'failed', 'canceled') THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 run % is already terminal (%).', v_run.id, v_run.status;
  END IF;
  IF v_run.total_rows <= 0 THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 run % has no staged rows', v_run.id;
  END IF;
  IF v_run.blocked_count > 0 THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 run % still has blocked rows', v_run.id;
  END IF;

  v_summary := COALESCE(v_run.summary, '{}'::jsonb);
  v_resolved_rules := COALESCE(v_summary->'resolved_rules', '[]'::jsonb);
  v_unresolved_targets := COALESCE(v_summary->'unresolved_targets', '[]'::jsonb);

  IF jsonb_typeof(v_unresolved_targets) = 'array' AND jsonb_array_length(v_unresolved_targets) > 0 THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 run % still has unresolved targets', v_run.id;
  END IF;

  IF v_profile_mode IN ('new', 'update') THEN
    v_profile_name := COALESCE(v_profile_name, v_run.profile_name, format('%s import', v_run.resource_key));
    v_profile_slug := public.tabular_import_slug_v1(v_profile_name);
    v_mapping_key := format(
      'tabular_import::%s::%s::%s',
      public.mapping_studio_normalize_key_v1(v_run.resource_key),
      v_profile_slug,
      v_run.organization_id
    );

    v_mapping_result := public.ui_upsert_mapping_artifact_v1(
      jsonb_strip_nulls(
        jsonb_build_object(
          'artifact', 'tabular_import',
          'organization_id', v_run.organization_id,
          'mapping_config_id', CASE WHEN v_profile_mode = 'update' THEN v_profile_id ELSE NULL END,
          'mapping_key', v_mapping_key,
          'target_resource_key', v_run.resource_key,
          'notes', format('Tabular import profile saved from run %s', v_run.id),
          'mapping_config', jsonb_build_object(
            'resource_key', v_run.resource_key,
            'profile_name', v_profile_name,
            'profile_slug', v_profile_slug,
            'header_fingerprint', v_run.header_fingerprint,
            'sheet_hint', v_run.sheet_name,
            'write_mode', v_run.write_mode,
            'field_rules', COALESCE(v_resolved_rules, '[]'::jsonb)
          )
        )
      )
    );

    UPDATE public.tabular_import_runs
       SET profile_name = v_profile_name,
           updated_at = now()
     WHERE id = v_run.id;
  END IF;

  v_task_context := jsonb_build_object(
    'organization_id', v_run.organization_id,
    'client_id', v_run.client_id,
    'sender_id', v_run.sender_id,
    'resource_key', v_run.resource_key,
    'run_id', v_run.id
  );

  IF auth.uid() IS NULL THEN
    IF NULLIF(btrim(NULLIF(current_setting('request.jwt.claims', true), '')::jsonb->>'role'), '') IS DISTINCT FROM 'service_role' THEN
      RAISE EXCEPTION 'create_task_v1 requires an authenticated user or service_role context';
    END IF;
  ELSIF COALESCE(public.user_can_write(), FALSE) IS NOT TRUE
    AND NOT public.shipment_import_create_only_v1(v_run.resource_key) THEN
    RAISE EXCEPTION 'ui_start_tabular_import_run_v1 requires tenant/platform write scope'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO STRICT v_task
  FROM workflow_handlers.enqueue_system_task_v1(jsonb_build_object(
    'task_type_key', 'tabular_import.process',
    'context', v_task_context,
    'resource_type', 'tabular_import_run',
    'resource_id', v_run.id,
    'queue_key', 'imports',
    'priority', 60,
    'idempotency_key', format('tabular_import_process:%s', v_run.id),
    'actor_system', 'resource_import_studio',
    'metadata', jsonb_build_object(
      'operation_kind', 'tabular_import_execution',
      'profile_name', COALESCE(v_profile_name, v_run.profile_name),
      'resource_key', v_run.resource_key
    )
  ));

  UPDATE public.tabular_import_runs
     SET status = 'queued',
         task_id = v_task.task_id,
         updated_at = now(),
         updated_by = COALESCE(auth.uid(), updated_by)
   WHERE id = v_run.id;

  RETURN public.ui_get_tabular_import_run_v1(v_run.id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_get_tabular_import_run_v1(p_run_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_run public.tabular_import_runs%ROWTYPE;
  v_resource JSONB;
  v_capability TEXT;
  v_artifacts JSONB := '[]'::jsonb;
  v_rows JSONB := '[]'::jsonb;
  v_report JSONB := NULL;
BEGIN
  IF p_run_id IS NULL THEN
    RAISE EXCEPTION 'ui_get_tabular_import_run_v1 requires run id';
  END IF;

  SELECT *
    INTO v_run
    FROM public.tabular_import_runs
   WHERE id = p_run_id;

  IF v_run.id IS NULL THEN
    RAISE EXCEPTION 'ui_get_tabular_import_run_v1 run % not found', p_run_id;
  END IF;

  IF NOT public.is_platform_user()
     AND v_run.organization_id IS DISTINCT FROM public.current_user_org_id() THEN
    RAISE EXCEPTION 'ui_get_tabular_import_run_v1 cannot read another organization';
  END IF;

  v_resource := public.tabular_import_resolve_resource_v1(v_run.resource_key);
  v_capability := COALESCE(
    NULLIF(btrim(COALESCE(v_resource#>>ARRAY['import','capability'], '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_write', '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_read', '')), ''),
    'system.write'
  );
  PERFORM public.assert_capability_v1(permission.capability, permission.scope_type, permission.scope_id)
     FROM public.tabular_import_permission_v1(v_run.resource_key, v_capability, v_run.organization_id) AS permission;
  PERFORM public.assert_own_shipment_import_run_v1(v_run);

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(
        jsonb_build_object(
          'artifact_id', a.id,
          'relation_type', link.relation_type,
          'storage_bucket', a.storage_bucket,
          'storage_key', a.storage_key,
          'mime_type', a.mime_type,
          'file_name', COALESCE(NULLIF(btrim(COALESCE(a.metadata->>'file_name', '')), ''), split_part(a.storage_key, '/', array_length(string_to_array(a.storage_key, '/'), 1))),
          'metadata', a.metadata
        )
      )
      ORDER BY link.created_at ASC
    ),
    '[]'::jsonb
  )
    INTO v_artifacts
    FROM public.artifact_links link
    JOIN public.artifacts a ON a.id = link.artifact_id
   WHERE link.organization_id = v_run.organization_id
     AND link.resource_type = 'tabular_import_runs'
     AND link.resource_id = v_run.id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_strip_nulls(
        jsonb_build_object(
          'row_number', row_number,
          'execution_status', execution_status,
          'action', action,
          'diagnostics', diagnostics,
          'coercions', coercions,
          'original_row', original_row,
          'mapped_row', mapped_row,
          'target_record_id', target_record_id,
          'workflow_run_id', COALESCE(metadata#>>'{primary_result,workflow_run_id}', metadata->>'workflow_run_id'),
          'workflow_status', metadata#>>'{primary_result,workflow_status}',
          'primary_result', metadata->'primary_result',
          'reason_codes', reason_codes,
          'reason_messages', reason_messages,
          'related_nodes', COALESCE(metadata->'related_nodes', '[]'::jsonb)
        )
      )
      ORDER BY row_number ASC
    ),
    '[]'::jsonb
  )
    INTO v_rows
    FROM (
      SELECT *
      FROM public.tabular_import_run_rows
      WHERE run_id = v_run.id
      ORDER BY row_number ASC
      LIMIT 25
    ) sample_rows;

  IF v_run.report_id IS NOT NULL THEN
    SELECT to_jsonb(r.*)
      INTO v_report
      FROM public.mapping_operation_reports r
     WHERE r.id = v_run.report_id;
  END IF;

  RETURN jsonb_strip_nulls(
    to_jsonb(v_run) || jsonb_build_object(
      'artifacts', COALESCE(v_artifacts, '[]'::jsonb),
      'rows', COALESCE(v_rows, '[]'::jsonb),
      'report', v_report
    )
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_cancel_tabular_import_run_v1(p_run_id uuid, p_cancel_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_run public.tabular_import_runs%ROWTYPE;
  v_resource JSONB;
  v_capability TEXT;
  v_reason TEXT := NULLIF(btrim(COALESCE(p_cancel_reason, '')), '');
  v_now TIMESTAMPTZ := now();
  v_actor_user_id UUID := auth.uid();
  v_correlation_id UUID;
  v_audit JSONB;
BEGIN
  IF p_run_id IS NULL THEN
    RAISE EXCEPTION 'ui_cancel_tabular_import_run_v1 requires run id'
      USING ERRCODE = '22023';
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'ui_cancel_tabular_import_run_v1 requires non-empty cancel reason'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_run
    FROM public.tabular_import_runs
   WHERE id = p_run_id
   FOR UPDATE;

  IF v_run.id IS NULL THEN
    RAISE EXCEPTION 'ui_cancel_tabular_import_run_v1 run % not found', p_run_id
      USING ERRCODE = 'P0002';
  END IF;
  IF NOT public.is_platform_user()
     AND v_run.organization_id IS DISTINCT FROM public.current_user_org_id() THEN
    RAISE EXCEPTION 'ui_cancel_tabular_import_run_v1 cannot cancel another organization'
      USING ERRCODE = '42501';
  END IF;

  v_resource := public.tabular_import_resolve_resource_v1(v_run.resource_key);
  v_capability := COALESCE(
    NULLIF(btrim(COALESCE(v_resource#>>ARRAY['import','capability'], '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_write', '')), ''),
    NULLIF(btrim(COALESCE(v_resource->>'capability_read', '')), ''),
    'system.write'
  );
  PERFORM public.assert_capability_v1(permission.capability, permission.scope_type, permission.scope_id)
     FROM public.tabular_import_permission_v1(v_run.resource_key, v_capability, v_run.organization_id) AS permission;
  PERFORM public.assert_own_shipment_import_run_v1(v_run);

  -- Preserve canonical terminal readback; a late cancel must not rewrite execution history.
  IF v_run.status IN ('completed', 'completed_with_errors', 'failed', 'canceled') THEN
    RETURN public.ui_get_tabular_import_run_v1(v_run.id);
  END IF;

  v_correlation_id := COALESCE(public.current_correlation_id(), gen_random_uuid());
  PERFORM set_config('request.correlation_id', v_correlation_id::text, TRUE);
  v_audit := jsonb_strip_nulls(jsonb_build_object(
    'run_id', v_run.id,
    'previous_status', v_run.status,
    'reason', v_reason,
    'resource_key', v_run.resource_key,
    'actor_user_id', v_actor_user_id,
    'canceled_at', v_now,
    'correlation_id', v_correlation_id
  ));

  UPDATE public.tabular_import_runs
     SET status = 'canceled',
         canceled_at = v_now,
         completed_at = COALESCE(completed_at, v_now),
         summary = COALESCE(summary, '{}'::jsonb) || jsonb_build_object(
           'cancel_reason', v_reason,
           'cancellation', COALESCE(summary->'cancellation', '{}'::jsonb) || v_audit
         ),
         updated_by = COALESCE(v_actor_user_id, updated_by),
         updated_at = v_now
   WHERE id = v_run.id;

  UPDATE public.tabular_import_run_rows
     SET execution_status = 'canceled',
         processed_at = v_now,
         updated_at = v_now
   WHERE run_id = v_run.id
     AND execution_status = 'queued';

  IF v_run.task_id IS NOT NULL THEN
    PERFORM public.tabular_import_transition_task_system_v1(
      v_run.task_id,
      'canceled',
      'tabular_import_canceled',
      v_audit,
      'resource_import_studio'
    );
  END IF;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, decision_reason,
    performed_by_system, correlation_id
  ) VALUES (
    gen_random_uuid(), v_run.organization_id, 'imports.cancel', 'tabular_import_run', v_run.id,
    'ui_cancel_tabular_import_run_v1', 'cancelled', v_audit, v_reason,
    'resource_import_studio', v_correlation_id
  );

  INSERT INTO public.domain_events (
    organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
  ) VALUES (
    v_run.organization_id, 'tabular_import_run.canceled', 'tabular_import_run', v_run.id,
    v_audit, v_correlation_id, 'pending'
  );

  RETURN public.ui_get_tabular_import_run_v1(v_run.id);
END;
$function$;

-- Execution.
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

CREATE OR REPLACE FUNCTION public.tabular_import_write_shipment_v1(p_payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_payload JSONB := COALESCE(p_payload, '{}'::jsonb);
  v_org UUID;
  v_client UUID;
  v_sender UUID;
  v_tracking TEXT;
  v_client_reference TEXT;
  v_carrier_reference TEXT;
  v_service_type TEXT;
  v_status TEXT;
  v_recipient_id UUID;
  v_destination_address_id UUID;
  v_origin_address_id UUID;
  v_cod_amount NUMERIC;
  v_cod_amount_text TEXT;
  v_cod_currency TEXT;
  v_box_count INT;
  v_box_count_text TEXT;
  v_promised_delivery_date DATE;
  v_promised_delivery_date_text TEXT;
  v_special_instructions TEXT;
  v_shipment_payload JSONB;
  v_template_id UUID;
  v_correlation_id UUID := gen_random_uuid();
  v_run_id UUID;
  v_run_context JSONB := '{}'::jsonb;
  v_progress JSONB;
  v_create_result JSONB := '{}'::jsonb;
  v_shipment_id UUID;
  v_result JSONB;
  v_workflow_status TEXT;
  v_operation TEXT;
  v_is_duplicate_reuse BOOLEAN := FALSE;
  v_attempt INT;
  -- Set by shipment_import_execute_own_row_v1. The workflow assigns the tracking number.
  v_create_only BOOLEAN := COALESCE(p_payload#>>'{create_rules,reject_existing}', '') = 'true';
BEGIN
  IF jsonb_typeof(v_payload) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'tabular_import_write_shipment_v1 requires payload object';
  END IF;

  v_org := NULLIF(btrim(COALESCE(v_payload->>'organization_id', '')), '')::UUID;
  v_client := NULLIF(btrim(COALESCE(v_payload->>'client_id', '')), '')::UUID;
  v_sender := NULLIF(btrim(COALESCE(v_payload->>'sender_id', '')), '')::UUID;
  v_tracking := NULLIF(btrim(COALESCE(v_payload->>'tracking_number', '')), '');
  v_client_reference := NULLIF(btrim(COALESCE(v_payload->>'client_reference_number', '')), '');
  v_carrier_reference := NULLIF(btrim(COALESCE(v_payload->>'carrier_reference_number', '')), '');
  v_service_type := COALESCE(NULLIF(btrim(COALESCE(v_payload->>'service_type', '')), ''), 'delivery');
  v_status := COALESCE(NULLIF(btrim(COALESCE(v_payload->>'status', '')), ''), 'pending');
  v_recipient_id := public.mapping_studio_try_uuid_v1(v_payload->>'recipient_id');
  v_destination_address_id := public.mapping_studio_try_uuid_v1(v_payload->>'destination_address_id');
  v_origin_address_id := public.mapping_studio_try_uuid_v1(v_payload->>'origin_address_id');
  v_cod_amount_text := NULLIF(btrim(COALESCE(v_payload->>'cod_amount', '')), '');
  v_cod_currency := NULLIF(btrim(COALESCE(v_payload->>'cod_currency', '')), '');
  v_box_count_text := NULLIF(btrim(COALESCE(v_payload->>'box_count', '')), '');
  v_promised_delivery_date_text := NULLIF(btrim(COALESCE(v_payload->>'promised_delivery_date', '')), '');
  v_special_instructions := NULLIF(btrim(COALESCE(v_payload->>'special_instructions', '')), '');

  IF v_org IS NULL OR v_client IS NULL OR (v_tracking IS NULL AND NOT v_create_only) THEN
    RAISE EXCEPTION 'tabular_import_write_shipment_v1 requires organization_id, client_id, and tracking_number';
  END IF;

  IF v_cod_amount_text IS NOT NULL THEN
    IF v_cod_amount_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
      v_cod_amount := v_cod_amount_text::NUMERIC;
    ELSE
      RAISE EXCEPTION 'tabular_import_write_shipment_v1 cod_amount must be numeric';
    END IF;
  END IF;

  IF v_box_count_text IS NOT NULL THEN
    IF v_box_count_text ~ '^[0-9]+$' THEN
      v_box_count := v_box_count_text::INT;
    ELSE
      RAISE EXCEPTION 'tabular_import_write_shipment_v1 box_count must be an integer';
    END IF;
    IF v_box_count < 1 THEN
      RAISE EXCEPTION 'tabular_import_write_shipment_v1 box_count must be at least 1';
    END IF;
  END IF;

  IF v_promised_delivery_date_text IS NOT NULL THEN
    BEGIN
      v_promised_delivery_date := v_promised_delivery_date_text::DATE;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'tabular_import_write_shipment_v1 promised_delivery_date must be a date';
    END;
  END IF;

  SELECT id
    INTO v_template_id
    FROM public.workflow_templates
   WHERE name = 'shipment_manual_create_v1'
     AND status = 'active'
   LIMIT 1;

  IF v_template_id IS NULL THEN
    RAISE EXCEPTION 'tabular_import_write_shipment_v1 workflow template shipment_manual_create_v1 not found';
  END IF;

  v_shipment_payload := jsonb_strip_nulls(jsonb_build_object(
    'tracking_number', v_tracking,
    'client_reference_number', v_client_reference,
    'carrier_reference_number', v_carrier_reference,
    'service_type', v_service_type,
    'status', v_status,
    'recipient_id', v_recipient_id,
    'destination_address_id', v_destination_address_id,
    'origin_address_id', v_origin_address_id,
    'cod_amount', v_cod_amount,
    'cod_currency', v_cod_currency,
    'box_count', v_box_count,
    'promised_delivery_date', v_promised_delivery_date,
    'special_instructions', v_special_instructions
  ));

  v_run_id := public.start_workflow_run(
    v_template_id,
    jsonb_strip_nulls(jsonb_build_object(
      'trigger_source', 'import',
      'correlation_id', v_correlation_id,
      'organization_id', v_org,
      'client_id', v_client,
      'sender_id', v_sender,
      'recipient_id', v_recipient_id,
      'destination_address_id', v_destination_address_id,
      'origin_address_id', v_origin_address_id,
      'planned_tracking_number', v_tracking,
      'client_reference_number', v_client_reference,
      'carrier_reference_number', v_carrier_reference,
      'service_type', v_service_type,
      'initial_status', v_status,
      'create_rules', v_payload->'create_rules',
      'shipment', v_shipment_payload,
      'metadata', jsonb_strip_nulls(jsonb_build_object(
        'source', 'tabular_import',
        'correlation_id', v_correlation_id
      )),
      'payload', jsonb_build_object(
        'resource', jsonb_strip_nulls(
          v_payload || jsonb_build_object(
            'shipment', v_shipment_payload,
            'tracking_number', v_tracking,
            'client_reference_number', v_client_reference,
            'carrier_reference_number', v_carrier_reference,
            'recipient_id', v_recipient_id,
            'destination_address_id', v_destination_address_id,
            'origin_address_id', v_origin_address_id,
            'metadata', jsonb_strip_nulls(
              COALESCE(
                CASE
                  WHEN jsonb_typeof(v_payload->'metadata') = 'object' THEN v_payload->'metadata'
                  ELSE '{}'::jsonb
                END,
                '{}'::jsonb
              ) || jsonb_build_object(
                'source', 'tabular_import',
                'correlation_id', v_correlation_id
              )
            ),
            'references', jsonb_strip_nulls(jsonb_build_object(
              'client_reference_number', v_client_reference,
              'carrier_reference_number', v_carrier_reference
            ))
          )
        )
      )
    ))
  );

  UPDATE public.workflow_runs
     SET triggered_by_request_id = COALESCE(triggered_by_request_id, v_correlation_id),
         updated_at = now()
   WHERE id = v_run_id;

  FOR v_attempt IN 1..6 LOOP
    SELECT public.progress_workflow_run(v_run_id) INTO v_progress;

    SELECT workflow_status, context
      INTO v_workflow_status, v_run_context
      FROM public.workflow_runs
     WHERE id = v_run_id;

    EXIT WHEN v_workflow_status IN ('completed', 'failed', 'waiting', 'blocked');
  END LOOP;

  SELECT step.operation_result
    INTO v_create_result
    FROM public.workflow_run_steps step
   WHERE step.workflow_run_id = v_run_id
     AND step.handler_key = 'shipment_create'
   ORDER BY step.sequence_order
   LIMIT 1;

  BEGIN
    v_shipment_id := COALESCE(
      NULLIF(v_run_context#>>'{shipment,id}', '')::UUID,
      NULLIF(v_run_context#>>'{workflow,context_patch,shipment,id}', '')::UUID,
      NULLIF(v_create_result->>'shipment_id', '')::UUID,
      NULLIF(v_run_context->>'planned_shipment_id', '')::UUID
    );
  EXCEPTION
    WHEN OTHERS THEN
      v_shipment_id := NULL;
  END;

  IF v_create_only THEN
    IF v_create_result->>'shipment_id' IS NULL THEN
      RAISE EXCEPTION 'shipment_create_failed';
    END IF;
    -- Workflow runs are readable across the organization, so the contact details leave the run once used.
    UPDATE public.workflow_runs SET context = context #- '{payload,resource,recipient}' WHERE id = v_run_id;
  END IF;

  IF v_shipment_id IS NULL AND v_client IS NOT NULL THEN
    SELECT resolved.shipment_id, resolved.operation
      INTO v_shipment_id, v_operation
      FROM public.resolve_shipment_create_duplicate_v1(
        v_client,
        COALESCE(NULLIF(v_run_context#>>'{shipment,tracking_number}', ''), v_tracking),
        v_client_reference
      ) AS resolved
     LIMIT 1;
  END IF;

  v_operation := COALESCE(v_create_result->>'operation', v_operation);
  v_is_duplicate_reuse :=
    COALESCE(v_operation, '') IN ('reused', 'reused_client_reference')
    OR COALESCE(NULLIF(v_create_result->>'duplicate_reused', '')::BOOLEAN, FALSE);

  IF v_shipment_id IS NULL THEN
    RAISE EXCEPTION 'tabular_import_write_shipment_v1 failed to resolve shipment id from workflow run % status %',
      v_run_id,
      COALESCE(v_workflow_status, 'unknown');
  END IF;

  UPDATE public.shipments
     SET recipient_id = CASE WHEN v_is_duplicate_reuse THEN recipient_id ELSE COALESCE(recipient_id, v_recipient_id) END,
         destination_address_id = CASE WHEN v_is_duplicate_reuse THEN destination_address_id ELSE COALESCE(destination_address_id, v_destination_address_id) END,
         origin_address_id = CASE WHEN v_is_duplicate_reuse THEN origin_address_id ELSE COALESCE(origin_address_id, v_origin_address_id) END,
         cod_amount = CASE WHEN v_is_duplicate_reuse THEN cod_amount ELSE COALESCE(v_cod_amount, cod_amount) END,
         cod_currency = CASE WHEN v_is_duplicate_reuse THEN cod_currency ELSE COALESCE(v_cod_currency, cod_currency) END,
         box_count = CASE WHEN v_is_duplicate_reuse THEN box_count ELSE COALESCE(v_box_count, box_count) END,
         promised_delivery_date = CASE WHEN v_is_duplicate_reuse THEN promised_delivery_date ELSE COALESCE(v_promised_delivery_date, promised_delivery_date) END,
         special_instructions = CASE WHEN v_is_duplicate_reuse THEN special_instructions ELSE COALESCE(v_special_instructions, special_instructions) END,
         metadata = jsonb_strip_nulls(
           (
             CASE
               WHEN v_is_duplicate_reuse THEN COALESCE(metadata, '{}'::jsonb)
               ELSE COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
                 'source', 'tabular_import',
                 'workflow_run_id', v_run_id,
                 'workflow_template_id', v_template_id,
                 'correlation_id', v_correlation_id
               )
             END
           ) || jsonb_build_object(
             'import_workflow_runs',
             COALESCE(
               CASE
                 WHEN jsonb_typeof(metadata->'import_workflow_runs') = 'array' THEN metadata->'import_workflow_runs'
                 ELSE '[]'::jsonb
               END,
               '[]'::jsonb
             ) || jsonb_build_array(
               jsonb_strip_nulls(
                 jsonb_build_object(
                   'workflow_run_id', v_run_id,
                   'workflow_template_id', v_template_id,
                   'workflow_status', v_workflow_status,
                   'correlation_id', v_correlation_id,
                   'operation', v_operation,
                   'source', 'tabular_import'
                 )
               )
             )
           )
         ),
         updated_at = now()
   WHERE id = v_shipment_id;

  SELECT to_jsonb(s.*)
    INTO v_result
    FROM public.shipments s
   WHERE s.id = v_shipment_id;

  IF v_result IS NULL THEN
    RAISE EXCEPTION 'tabular_import_write_shipment_v1 failed to load shipment %', v_shipment_id;
  END IF;

  RETURN jsonb_strip_nulls(
    v_result || jsonb_build_object(
      'workflow_run_id', v_run_id,
      'workflow_template_id', v_template_id,
      'workflow_status', v_workflow_status,
      'correlation_id', v_correlation_id,
      'operation', v_operation
    )
  );
END;
$function$;

COMMIT;
