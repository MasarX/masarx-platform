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

CREATE FUNCTION pg_temp.replace_in_function(p_signature TEXT, p_before TEXT, p_after TEXT)
RETURNS VOID
LANGUAGE plpgsql
AS $function$
DECLARE
  v_definition TEXT := pg_get_functiondef(p_signature::regprocedure);
BEGIN
  IF length(v_definition) - length(replace(v_definition, p_before, '')) <> length(p_before) THEN
    RAISE EXCEPTION 'Import function % changed near: %', p_signature, left(p_before, 80);
  END IF;
  EXECUTE replace(v_definition, p_before, p_after);
END;
$function$;

-- Saved mappings are tenant-wide and can name other clients, so create-only callers get none.
SELECT pg_temp.replace_in_function(signature,
  $before$PERFORM public.assert_capability_v1(v_capability, 'tenant', v_org_id);$before$,
  $after$PERFORM public.assert_capability_v1(permission.capability, permission.scope_type, permission.scope_id)
     FROM public.tabular_import_permission_v1(v_resource_key, v_capability, v_org_id) AS permission;$after$)
FROM unnest(ARRAY[
  'public.ui_tabular_import_profiles_v1(text)',
  'public.ui_tabular_import_profiles_v1(text,jsonb)',
  'public.ui_match_tabular_import_profile_v1(text,jsonb,text)',
  'public.tabular_import_prepare_base_v1(jsonb)'
]) AS signature;
SELECT pg_temp.replace_in_function(signature,
  $before$    AND mc.mapping_type = 'tabular_import'$before$,
  $after$    AND mc.mapping_type = 'tabular_import'
    AND NOT public.shipment_import_create_only_v1(v_resource_key)$after$)
FROM unnest(ARRAY[
  'public.ui_tabular_import_profiles_v1(text)',
  'public.ui_tabular_import_profiles_v1(text,jsonb)',
  'public.ui_match_tabular_import_profile_v1(text,jsonb,text)'
]) AS signature;

-- Prepare: short column list, session scope, create mode, own reference as the identity.
SELECT pg_temp.replace_in_function('public.tabular_import_prepare_base_v1(jsonb)',
  $before$  v_rows_count_from_json INT := 0;$before$,
  $after$  v_rows_count_from_json INT := 0;
  v_own_scope BOOLEAN := public.shipment_import_create_only_v1(v_resource_key);$after$);
SELECT pg_temp.replace_in_function('public.tabular_import_prepare_base_v1(jsonb)',
  $before$    v_write_mode := v_default_write_mode;
  END IF;$before$,
  $after$    v_write_mode := v_default_write_mode;
  END IF;
  IF v_own_scope THEN
    PERFORM public.assert_shipment_import_parties_active_v1(v_client_id, v_sender_id);
    v_write_mode := 'create';
    v_identity_columns := ARRAY['client_reference_number'];
  END IF;$after$);
SELECT pg_temp.replace_in_function('public.tabular_import_prepare_base_v1(jsonb)',
  $before$  v_importable_columns := COALESCE(v_importable_columns, '[]'::jsonb);$before$,
  $after$  v_importable_columns := COALESCE(v_importable_columns, '[]'::jsonb);
  IF v_own_scope THEN
    -- Everything else, including status, tracking, carrier number and record ids, is ignored.
    SELECT COALESCE(jsonb_agg(jsonb_set(entry.value, '{import,required}', 'false'::jsonb)), '[]'::jsonb)
      INTO v_importable_columns
      FROM jsonb_array_elements(v_importable_columns) AS entry
     WHERE entry.value->>'key' IN (
       'client_reference_number', 'service_type', 'box_count', 'cod_amount', 'cod_currency', 'special_instructions'
     );
  END IF;$after$);
SELECT pg_temp.replace_in_function('public.tabular_import_prepare_base_v1(jsonb)',
  $before$  ) INTO v_relation_required_targets;$before$,
  $after$  ) INTO v_relation_required_targets;
  IF v_own_scope THEN
    v_relation_required_targets := ARRAY[]::TEXT[];
  END IF;$after$);
SELECT pg_temp.replace_in_function('public.tabular_import_prepare_base_v1(jsonb)',
  $before$       AND a.organization_id = v_org_id
       FOR SHARE;$before$,
  $after$       AND a.organization_id = v_org_id
       AND (NOT v_own_scope OR a.created_by_user_id = v_user_id)
       FOR SHARE;$after$);
SELECT pg_temp.replace_in_function('public.tabular_import_prepare_base_v1(jsonb)',
  $before$    created_by,
    updated_by
  )
  VALUES ($before$,
  $after$    created_by,
    updated_by,
    own_scope_only
  )
  VALUES ($after$);
SELECT pg_temp.replace_in_function('public.tabular_import_prepare_base_v1(jsonb)',
  $before$    v_user_id,
    v_user_id
  )$before$,
  $after$    v_user_id,
    v_user_id,
    v_own_scope
  )$after$);

-- Prepare wrapper: recipient and address come from the row and are never matched to existing records.
SELECT pg_temp.replace_in_function('public.tabular_import_prepare_v1(jsonb)',
  $before$  v_node_contracts := public.tabular_import_resolve_inline_node_contracts_v1(v_resource, v_registry);$before$,
  $after$  v_node_contracts := public.tabular_import_resolve_inline_node_contracts_v1(v_resource, v_registry);
  IF public.shipment_import_create_only_v1(v_resource_key) THEN
    SELECT COALESCE(jsonb_agg(contract.value || jsonb_build_object(
             'create_mode', 'create_only', 'match_fields', '[]'::jsonb, 'required_targets', '[]'::jsonb
           )), '[]'::jsonb)
      INTO v_node_contracts
      FROM jsonb_array_elements(v_node_contracts) AS contract
     WHERE contract.value->>'node_key' IN ('recipient', 'destination_address');
  END IF;$after$);
SELECT pg_temp.replace_in_function('public.tabular_import_prepare_v1(jsonb)',
  $before$      COALESCE(v_node_rules, '[]'::jsonb)
    );$before$,
  $after$      COALESCE(v_node_rules, '[]'::jsonb)
    );
    IF public.shipment_import_create_only_v1(v_resource_key) THEN
      PERFORM public.shipment_import_check_own_rows_v1(v_run_id);
    END IF;$after$);

-- Start, read and cancel: own runs only.
SELECT pg_temp.replace_in_function('public.ui_start_tabular_import_run_v1(uuid,jsonb)',
  $before$  PERFORM public.assert_capability_v1(v_capability, 'tenant', v_run.organization_id);$before$,
  $after$  PERFORM public.assert_capability_v1(permission.capability, permission.scope_type, permission.scope_id)
     FROM public.tabular_import_permission_v1(v_run.resource_key, v_capability, v_run.organization_id) AS permission;
  PERFORM public.assert_own_shipment_import_run_v1(v_run);
  IF public.shipment_import_create_only_v1(v_run.resource_key) THEN
    PERFORM public.assert_shipment_import_parties_active_v1(v_run.client_id, v_run.sender_id);
    -- Mapping profiles are shared by the whole tenant.
    v_profile_mode := 'none';
  END IF;$after$);
SELECT pg_temp.replace_in_function('public.ui_start_tabular_import_run_v1(uuid,jsonb)',
  $before$  ELSIF COALESCE(public.user_can_write(), FALSE) IS NOT TRUE THEN$before$,
  $after$  ELSIF COALESCE(public.user_can_write(), FALSE) IS NOT TRUE
    AND NOT public.shipment_import_create_only_v1(v_run.resource_key) THEN$after$);
SELECT pg_temp.replace_in_function(signature,
  $before$  PERFORM public.assert_capability_v1(v_capability, 'tenant', v_run.organization_id);$before$,
  $after$  PERFORM public.assert_capability_v1(permission.capability, permission.scope_type, permission.scope_id)
     FROM public.tabular_import_permission_v1(v_run.resource_key, v_capability, v_run.organization_id) AS permission;
  PERFORM public.assert_own_shipment_import_run_v1(v_run);$after$)
FROM unnest(ARRAY[
  'public.ui_get_tabular_import_run_v1(uuid)',
  'public.ui_cancel_tabular_import_run_v1(uuid,text)'
]) AS signature;

-- Execution.
SELECT pg_temp.replace_in_function('public.tabular_import_execute_row_graph_v1(uuid,uuid)',
  $before$    RAISE EXCEPTION 'tabular_import_execute_row_graph_v1 row % not found', p_row_id;
  END IF;$before$,
  $after$    RAISE EXCEPTION 'tabular_import_execute_row_graph_v1 row % not found', p_row_id;
  END IF;

  IF v_run.own_scope_only THEN
    RETURN public.shipment_import_execute_own_row_v1(v_run, v_row);
  END IF;$after$);
SELECT pg_temp.replace_in_function('public.tabular_import_write_shipment_v1(jsonb)',
  $before$  v_attempt INT;
BEGIN$before$,
  $after$  v_attempt INT;
  -- Set by shipment_import_execute_own_row_v1. The workflow assigns the tracking number.
  v_create_only BOOLEAN := COALESCE(p_payload#>>'{create_rules,reject_existing}', '') = 'true';
BEGIN$after$);
SELECT pg_temp.replace_in_function('public.tabular_import_write_shipment_v1(jsonb)',
  $before$  IF v_org IS NULL OR v_client IS NULL OR v_tracking IS NULL THEN$before$,
  $after$  IF v_org IS NULL OR v_client IS NULL OR (v_tracking IS NULL AND NOT v_create_only) THEN$after$);
SELECT pg_temp.replace_in_function('public.tabular_import_write_shipment_v1(jsonb)',
  $before$      'initial_status', v_status,$before$,
  $after$      'initial_status', v_status,
      'create_rules', v_payload->'create_rules',$after$);
SELECT pg_temp.replace_in_function('public.tabular_import_write_shipment_v1(jsonb)',
  $before$  IF v_shipment_id IS NULL AND v_client IS NOT NULL THEN$before$,
  $after$  IF v_create_only THEN
    IF v_create_result->>'shipment_id' IS NULL THEN
      RAISE EXCEPTION 'shipment_create_failed';
    END IF;
    -- Workflow runs are readable across the organization, so the contact details leave the run once used.
    UPDATE public.workflow_runs SET context = context #- '{payload,resource,recipient}' WHERE id = v_run_id;
  END IF;

  IF v_shipment_id IS NULL AND v_client IS NOT NULL THEN$after$);

DROP FUNCTION pg_temp.replace_in_function(TEXT, TEXT, TEXT);

COMMIT;
