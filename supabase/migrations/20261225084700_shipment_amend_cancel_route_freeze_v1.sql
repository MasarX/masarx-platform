-- Freeze precedes route_runs and route_stops. Use the same selected stops as
-- freeze/apply, including a solver's replacement of the input stop list.
BEGIN;
SET LOCAL lock_timeout = '30s';

UPDATE public.schema_registry
   SET schema = jsonb_set(schema, '{properties,amend_lock_after}',
                         '{"type":"string","enum":["route_freeze"]}'::jsonb)
 WHERE category = 'shipment_operation_policy' AND is_active;

DO $policy$
DECLARE
  v_root RECORD;
BEGIN
  SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version INTO STRICT v_root
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
      AND sv.scope_hash = s.scope_hash AND sv.category = s.category
   WHERE s.category = 'shipment_operation_policy'
     AND s.scope_type = public.get_root_scope_type_key_v1() AND s.scope_id IS NULL
   FOR UPDATE OF s, sv;

  IF NOT (v_root.value ? 'amend_lock_after') THEN
    PERFORM public.upsert_settings_value_v1(
      'shipment_operation_policy', v_root.scope_type, v_root.scope_id,
      v_root.value || '{"amend_lock_after":"route_freeze"}'::jsonb,
      'migration:20261225084700_shipment_amend_cancel_route_freeze_v1.sql', v_root.schema_version,
      'Lock shipment changes and cancellation at route freeze'
    );
    DELETE FROM public.settings_cache WHERE starts_with(cache_key, 'shipment_operation_policy:');
  END IF;
END;
$policy$;

CREATE OR REPLACE FUNCTION public.route_plan_selected_stops_v1(p_inputs JSONB, p_solution JSONB)
RETURNS JSONB
LANGUAGE sql IMMUTABLE
SET search_path TO pg_catalog
AS $function$
  SELECT CASE
    WHEN jsonb_typeof(p_solution->'stops') = 'array' THEN p_solution->'stops'
    WHEN jsonb_typeof(p_inputs->'stops') = 'array' THEN p_inputs->'stops'
    ELSE '[]'::jsonb
  END;
$function$;

REVOKE ALL ON FUNCTION public.route_plan_selected_stops_v1(JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.route_plan_selected_stops_v1(JSONB, JSONB) TO service_role;

CREATE OR REPLACE FUNCTION public.route_plan_resolve_stops_v1(p_route_plan_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_stops JSONB;
BEGIN
  IF p_route_plan_id IS NULL THEN
    RAISE EXCEPTION 'route_plan_resolve_stops_v1 missing route_plan_id' USING ERRCODE = '23514';
  END IF;

  SELECT public.route_plan_selected_stops_v1(rp.inputs, rp.solution)
    INTO v_stops
    FROM public.route_plans rp
   WHERE rp.id = p_route_plan_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'route_plan_resolve_stops_v1 route_plan % not found', p_route_plan_id USING ERRCODE = '23503';
  END IF;

  RETURN v_stops;
END;
$function$;

REVOKE ALL ON FUNCTION public.route_plan_resolve_stops_v1(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.route_plan_resolve_stops_v1(UUID) TO service_role;

-- Keep membership indexable without looking up each plan by id or materializing
-- a second shipment assignment. Normalize UUIDs as the run writer does.
CREATE OR REPLACE FUNCTION public.route_plan_frozen_shipment_ids_v1(
  p_status TEXT, p_inputs JSONB, p_solution JSONB
)
RETURNS UUID[]
LANGUAGE sql IMMUTABLE
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT CASE WHEN p_status IN ('frozen', 'published', 'applied', 'executing') THEN ARRAY(
    SELECT DISTINCT public.mapping_studio_try_uuid_v1(stop->>'shipment_id') AS shipment_id
      FROM jsonb_array_elements(public.route_plan_selected_stops_v1(p_inputs, p_solution)) AS stop
     ORDER BY shipment_id
  ) ELSE ARRAY[]::UUID[] END;
$function$;

REVOKE ALL ON FUNCTION public.route_plan_frozen_shipment_ids_v1(TEXT, JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.route_plan_frozen_shipment_ids_v1(TEXT, JSONB, JSONB) TO service_role;

CREATE INDEX route_plans_frozen_shipments_idx ON public.route_plans
  USING gin (public.route_plan_frozen_shipment_ids_v1(status, inputs, solution));

-- A plan may be inserted or have its stops replaced while an RPC is in flight.
-- Lock by tenant and shipment, even when no plan was visible at the first read.
CREATE OR REPLACE FUNCTION public.shipment_route_lock_key_v1(p_org UUID, p_shipment UUID)
RETURNS BIGINT
LANGUAGE sql IMMUTABLE STRICT
SET search_path TO pg_catalog
AS $function$
  SELECT hashtextextended('shipment_route:' || p_org::text || ':' || p_shipment::text, 0);
$function$;

REVOKE ALL ON FUNCTION public.shipment_route_lock_key_v1(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shipment_route_lock_key_v1(UUID, UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.lock_route_plan_shipments_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_shipment UUID;
BEGIN
  -- Sorted, distinct membership gives overlapping plans the same lock order.
  FOREACH v_shipment IN ARRAY public.route_plan_frozen_shipment_ids_v1(NEW.status, NEW.inputs, NEW.solution)
  LOOP
    IF v_shipment IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(public.shipment_route_lock_key_v1(NEW.organization_id, v_shipment));
    END IF;
  END LOOP;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.lock_route_plan_shipments_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lock_route_plan_shipments_v1() TO service_role;

CREATE TRIGGER route_plans_lock_shipments
  BEFORE INSERT OR UPDATE OF organization_id, status, inputs, solution ON public.route_plans
  FOR EACH ROW EXECUTE FUNCTION public.lock_route_plan_shipments_v1();

COMMENT ON FUNCTION public.shipment_operation_guard_state_v1(JSONB, TEXT, TEXT, TIMESTAMPTZ)
  IS 'Evaluate the status and cancellation window for one operation. Shipment RPCs use the shipment-aware overload.';

-- A plan keeps its applied status after its run ends. Hold the shipment while its
-- plan awaits a run or its stop is still open on a run, not after the attempt
-- closes: a failed delivery must remain reschedulable.
CREATE OR REPLACE FUNCTION public.shipment_route_is_frozen_v1(p_org UUID, p_shipment UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE
SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.route_plans rp
     WHERE rp.organization_id = p_org
       AND public.route_plan_frozen_shipment_ids_v1(rp.status, rp.inputs, rp.solution) @> ARRAY[p_shipment]
       AND (
         NOT EXISTS (SELECT 1 FROM public.route_runs rr WHERE rr.route_plan_id = rp.id)
         -- A stop can move to another run, so do not require the plan's own run.
         OR EXISTS (
           SELECT 1 FROM public.route_stops rs
             JOIN public.route_runs rr ON rr.id = rs.route_run_id AND rr.organization_id = rs.organization_id
            WHERE rs.organization_id = p_org AND rs.shipment_id = p_shipment
              AND rr.status NOT IN ('completed', 'canceled')
              AND COALESCE(NULLIF(lower(btrim(rs.metadata->>'status')), ''), 'pending')
                  IN ('open', 'pending', 'assigned', 'in_progress')
              AND rs.metadata#>>'{delivery_completion,completion_kind}' IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM public.shipment_actions sa
                 WHERE sa.organization_id = rs.organization_id AND sa.client_id = rs.client_id
                   AND sa.shipment_id = rs.shipment_id AND sa.action_data->>'route_stop_id' = rs.id::text
                   AND sa.delivery_attempt_outcome IS NOT NULL
              )
         )
       )
  );
$function$;

REVOKE ALL ON FUNCTION public.shipment_route_is_frozen_v1(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shipment_route_is_frozen_v1(UUID, UUID) TO service_role;

CREATE OR REPLACE FUNCTION public.shipment_operation_guard_state_v1(
  p_policy JSONB, p_organization_id UUID, p_shipment_id UUID, p_status TEXT, p_created_at TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql VOLATILE
SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_block_reason TEXT;
  v_operation TEXT;
  v_state JSONB;
  v_operations JSONB := '{}'::jsonb;
BEGIN
  IF p_policy->>'amend_lock_after' IS DISTINCT FROM 'route_freeze' THEN
    RAISE EXCEPTION 'Unsupported shipment_operation_policy.amend_lock_after' USING ERRCODE = '23514';
  END IF;

  -- Read in a separate statement after any concurrent freeze commits. An
  -- executor calling options retains this shared lock through workflow start.
  PERFORM pg_advisory_xact_lock_shared(public.shipment_route_lock_key_v1(p_organization_id, p_shipment_id));
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    -- A transaction-wide snapshot can predate a freeze that just released the
    -- lock. Deny new changes while still allowing previously recorded replays.
    v_block_reason := 'shipment_route_snapshot_unavailable';
  ELSIF public.shipment_route_is_frozen_v1(p_organization_id, p_shipment_id) THEN
    v_block_reason := 'shipment_route_frozen';
  END IF;

  FOREACH v_operation IN ARRAY ARRAY['modify', 'reschedule', 'address', 'cancel', 'return']
  LOOP
    v_state := public.shipment_operation_guard_state_v1(p_policy, v_operation, p_status, p_created_at);
    -- Accepting the driver's own reschedule proposal goes through this rule while
    -- the stop is open, so an open proposal releases reschedule only.
    IF v_block_reason IS NOT NULL AND v_operation <> 'return' AND (v_state->>'allowed')::BOOLEAN
       AND NOT (v_block_reason = 'shipment_route_frozen' AND v_operation = 'reschedule' AND EXISTS (
         SELECT 1 FROM public.tasks t
          WHERE t.organization_id = p_organization_id AND t.resource_type = 'shipment'
            AND t.resource_id = p_shipment_id
            AND t.metadata->>'proposal_kind' = 'route_stop_reschedule_v1'
            AND lower(t.status) IN ('open', 'pending', 'assigned', 'in_progress')
            AND t.completed_at IS NULL AND t.canceled_at IS NULL
       )) THEN
      v_state := v_state || jsonb_build_object('allowed', FALSE, 'reason', v_block_reason);
    END IF;
    v_operations := v_operations || jsonb_build_object(v_operation, v_state);
  END LOOP;
  RETURN v_operations;
END;
$function$;

REVOKE ALL ON FUNCTION public.shipment_operation_guard_state_v1(JSONB, UUID, UUID, TEXT, TIMESTAMPTZ)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.shipment_operation_guard_state_v1(JSONB, UUID, UUID, TEXT, TIMESTAMPTZ)
  TO service_role;

CREATE OR REPLACE FUNCTION public.shipment_amend_cancel_options_v1(
  p_shipment_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, workflow_handlers, extensions, pg_temp
AS $function$
DECLARE
  v_target RECORD;
  v_policy JSONB;
  v_global_policy JSONB;
BEGIN
  SELECT *
    INTO v_target
    FROM public.ui_shipment_mutation_access_v1(p_shipment_id)
   LIMIT 1;

  v_policy := public.resolve_shipment_operation_policy_v1(
    jsonb_build_object(
      'organization_id',
      v_target.organization_id,
      'client_id',
      v_target.client_id,
      'sender_id',
      v_target.sender_id,
      'shipment_id',
      v_target.shipment_id
    )
  );
  v_global_policy := public.resolve_shipment_operation_policy_v1('{}'::jsonb);

  RETURN jsonb_build_object(
    'shipment_id',
    v_target.shipment_id,
    'tracking_number',
    v_target.tracking_number,
    'status',
    v_target.status,
    'created_at',
    v_target.created_at,
    'lock_source',
    'shipment_operation_policy',
    'policy',
    jsonb_build_object(
      'delete_window_hours',
      NULLIF(v_policy#>>'{delete,window_hours}', '')::INT,
      'modify_allowed_fields',
      COALESCE(v_policy#>'{modify,allowed_fields}', '[]'::jsonb),
      'address_default_country_code',
      COALESCE(
        NULLIF(v_policy#>>'{address,default_country_code}', ''),
        NULLIF(v_global_policy#>>'{address,default_country_code}', '')
      )
    ),
    'current_values',
    jsonb_strip_nulls(
      jsonb_build_object(
        'tracking_number',
        v_target.tracking_number,
        'status',
        v_target.status,
        'promised_delivery_date',
        v_target.promised_delivery_date,
        'service_type',
        v_target.service_type,
        'service_level',
        v_target.service_level,
        'special_instructions',
        v_target.special_instructions,
        'client_reference_number',
        v_target.client_reference_number,
        'carrier_reference_number',
        v_target.carrier_reference_number,
        'cod_amount',
        v_target.cod_amount,
        'address_line1',
        v_target.address_line1,
        'address_line2',
        v_target.address_line2,
        'address_city',
        v_target.address_city,
        'address_province',
        v_target.address_province,
        'address_country',
        v_target.address_country,
        'address_postal_code',
        v_target.address_postal_code,
        'address_district',
        v_target.address_district,
        'address_building_number',
        v_target.address_building_number,
        'address_additional_directions',
        v_target.address_additional_directions
      )
    ),
    'operations',
    public.shipment_operation_guard_state_v1(
      jsonb_build_object('amend_lock_after', v_global_policy->'amend_lock_after') || v_policy,
      v_target.organization_id, v_target.shipment_id, v_target.status, v_target.created_at
    )
  );
END;
$function$;

COMMENT ON FUNCTION public.shipment_amend_cancel_options_v1(UUID)
  IS 'Return authorized shipment values and operation availability including route freeze.';
REVOKE ALL ON FUNCTION public.shipment_amend_cancel_options_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.shipment_amend_cancel_options_v1(UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.shipment_amend_cancel_v1(
  p_input JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, workflow_handlers, extensions, pg_temp
AS $function$
DECLARE
  v_input JSONB := COALESCE(p_input, '{}'::jsonb);
  v_dry_run BOOLEAN := lower(COALESCE(v_input->>'dry_run', 'false')) IN ('true', 't', '1', 'yes', 'on');
  v_shipment_id UUID := NULL;
  v_operation TEXT := lower(NULLIF(btrim(COALESCE(v_input->>'operation', '')), ''));
  v_surface TEXT := lower(NULLIF(btrim(COALESCE(v_input->>'surface', '')), ''));
  v_user_id UUID := auth.uid();
  v_scope_type TEXT := COALESCE(public.current_user_scope_type(), 'global');
  v_scope_id UUID := public.current_user_scope_id();
  v_actor_system TEXT := CASE
    WHEN v_surface IN ('console', 'portal') THEN format('%s.shipment_amend_cancel', v_surface)
    ELSE 'ui.shipment_amend_cancel'
  END;
  v_target RECORD;
  v_policy JSONB := '{}'::jsonb;
  v_options JSONB;
  v_guard JSONB;
  v_idempotency_key TEXT := NULL;
  v_audit_actor JSONB;
  v_action_types TEXT[] := ARRAY[]::TEXT[];
  v_existing_action RECORD;
  v_replay_workflow_status TEXT;
  v_template_name TEXT := NULL;
  v_template_id UUID := NULL;
  v_context JSONB := '{}'::jsonb;
  v_run_id UUID := NULL;
  v_progress JSONB := '{}'::jsonb;
  v_workflow_status TEXT := NULL;
  v_template_readback JSONB;
  v_step_status TEXT := NULL;
  v_step_error TEXT := NULL;
  v_result JSONB := '{}'::jsonb;
  v_action_id UUID := NULL;
  v_changes JSONB := COALESCE(v_input->'changes', '{}'::jsonb);
  v_address JSONB := COALESCE(v_input->'address', v_input->'destination_address', '{}'::jsonb);
  v_slot_date DATE := NULL;
  v_reason TEXT := NULLIF(btrim(COALESCE(v_input->>'reason', '')), '');
  v_inline_kick_max_attempts INT := 3;
  v_inline_kick_budget_ms INT := 500;
  v_inline_attempts INT := 0;
  v_inline_elapsed_ms INT := 0;
  v_inline_error TEXT := NULL;
  v_inline_next_run_at TIMESTAMPTZ := NULL;
  v_inline_explicit_input JSONB := jsonb_build_object(
    'ui_explicit_wake',
    TRUE,
    'source',
    'shipment_amend_cancel_v1'
  );
BEGIN
  BEGIN
    v_shipment_id := NULLIF(v_input->>'shipment_id', '')::UUID;
  EXCEPTION
    WHEN others THEN
      v_shipment_id := NULL;
  END;

  BEGIN
    v_slot_date := NULLIF(v_input->>'slot_date', '')::DATE;
  EXCEPTION
    WHEN others THEN
      v_slot_date := NULL;
  END;

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'shipment amend/cancel requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  IF v_shipment_id IS NULL OR v_operation NOT IN ('modify', 'reschedule', 'address', 'cancel') THEN
    RETURN jsonb_build_object(
      'ok',
      FALSE,
      'error',
      jsonb_build_object('code', 'invalid_request')
    );
  END IF;

  SELECT *
    INTO v_target
    FROM public.ui_shipment_mutation_access_v1(v_shipment_id)
   LIMIT 1;

  -- Serialize submissions before looking for a previous action. The options
  -- read below rechecks access and route membership under the freeze lock.
  IF NOT v_dry_run THEN
    PERFORM 1 FROM public.shipments s
     WHERE s.id = v_target.shipment_id AND s.client_id = v_target.client_id
       AND s.organization_id = v_target.organization_id
     FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Shipment changed scope during submission' USING ERRCODE = '42501';
    END IF;
  END IF;

  v_policy := public.resolve_shipment_operation_policy_v1(
    jsonb_build_object(
      'organization_id',
      v_target.organization_id,
      'client_id',
      v_target.client_id,
      'sender_id',
      v_target.sender_id,
      'shipment_id',
      v_target.shipment_id
    )
  );

    v_idempotency_key := NULLIF(btrim(COALESCE(v_input->>'idempotency_key', '')), '');
    IF v_idempotency_key IS NULL THEN
      v_idempotency_key := encode(
        digest(
        format(
          '%s|%s|%s|%s|%s',
          v_operation,
          v_shipment_id,
          v_user_id,
          COALESCE(v_surface, 'ui'),
          COALESCE(
            CASE
              WHEN v_operation = 'modify' THEN v_changes::TEXT
              WHEN v_operation = 'address' THEN v_address::TEXT
              WHEN v_operation = 'reschedule' THEN COALESCE(v_slot_date::TEXT, '')
              WHEN v_operation = 'cancel' THEN COALESCE(v_reason, '')
              ELSE ''
            END,
            ''
          )
        ),
        'sha256'
      ),
      'hex'
    );
  END IF;

  v_audit_actor := jsonb_strip_nulls(
    jsonb_build_object(
      'user_id',
      v_user_id,
      'scope_type',
      v_scope_type,
      'scope_id',
      v_scope_id,
      'surface',
      COALESCE(v_surface, 'ui'),
      'source',
      v_actor_system
    )
  );

    v_action_types := CASE v_operation
      WHEN 'modify' THEN ARRAY['modify']
      WHEN 'reschedule' THEN ARRAY['delivery_slot_reserved']
      WHEN 'address' THEN ARRAY['address_update']
      WHEN 'cancel' THEN ARRAY['delete']
      ELSE ARRAY[]::TEXT[]
    END;

    SELECT
      sa.id,
      sa.action_type,
      sa.action_data,
      sa.canonical_status
    INTO v_existing_action
    FROM public.shipment_actions sa
    WHERE sa.shipment_id = v_shipment_id
      AND sa.action_type = ANY(v_action_types)
      AND sa.action_data->>'idempotency_key' = v_idempotency_key
    ORDER BY sa.created_at DESC
    LIMIT 1;

    v_options := public.shipment_amend_cancel_options_v1(v_shipment_id);
    v_guard := COALESCE(v_options#>ARRAY['operations', v_operation], '{}'::jsonb);

  IF v_existing_action.id IS NOT NULL AND NOT v_dry_run THEN
    IF v_operation = 'address' THEN
      SELECT wr.workflow_status INTO v_replay_workflow_status
        FROM public.workflow_runs wr
       WHERE wr.id::TEXT = v_existing_action.action_data->>'workflow_run_id';
    END IF;
    RETURN jsonb_strip_nulls(
      jsonb_build_object(
        'ok',
        CASE WHEN v_operation = 'address' THEN COALESCE(v_replay_workflow_status NOT IN ('failed', 'blocked', 'cancelled'), TRUE) ELSE TRUE END,
        'workflow_status', CASE WHEN v_operation = 'address' THEN v_replay_workflow_status END,
        'workflow_run_id', CASE WHEN v_operation = 'address' THEN v_existing_action.action_data->>'workflow_run_id' END,
        'already_processed',
        TRUE,
        'destination_address_capture', CASE WHEN v_operation = 'address'
          THEN CASE WHEN v_replay_workflow_status IN ('failed', 'blocked', 'cancelled') THEN NULL
            ELSE public.shipment_destination_capture_result_v1(v_shipment_id, v_address, v_replay_workflow_status = 'completed') END END,
        'shipment_id',
        v_shipment_id,
        'operation',
        v_operation,
        'shipment_action_id',
        v_existing_action.id,
        'lock_state',
        v_guard,
        'canonical_status',
        v_existing_action.canonical_status
        )
      );
    END IF;

    IF COALESCE((v_guard->>'allowed')::BOOLEAN, FALSE) IS DISTINCT FROM TRUE THEN
      RETURN jsonb_strip_nulls(
        jsonb_build_object(
          'ok',
          FALSE,
          'error',
          jsonb_build_object(
            'code',
            COALESCE(v_guard->>'reason', 'shipment_mutation_blocked')
          ),
          'lock_state',
          v_guard
        )
      );
    END IF;

    IF v_operation = 'modify' AND jsonb_typeof(v_changes) <> 'object' THEN
      RETURN jsonb_build_object(
        'ok',
      FALSE,
      'error',
      jsonb_build_object('code', 'modify_patch_invalid'),
      'lock_state',
      v_guard
    );
  END IF;

  IF v_operation = 'modify' AND v_changes = '{}'::jsonb THEN
    RETURN jsonb_build_object(
      'ok',
      FALSE,
      'error',
      jsonb_build_object('code', 'modify_patch_empty'),
      'lock_state',
      v_guard
    );
  END IF;

  IF v_operation = 'address' AND jsonb_typeof(v_address) <> 'object' THEN
    RETURN jsonb_build_object(
      'ok',
      FALSE,
      'error',
      jsonb_build_object('code', 'address_payload_invalid'),
      'lock_state',
      v_guard
    );
  END IF;

  IF v_operation = 'address' AND v_address = '{}'::jsonb THEN
    RETURN jsonb_build_object(
      'ok',
      FALSE,
      'error',
      jsonb_build_object('code', 'address_payload_empty'),
      'lock_state',
      v_guard
    );
  END IF;

  IF v_operation = 'reschedule' AND v_slot_date IS NULL THEN
    RETURN jsonb_build_object(
      'ok',
      FALSE,
      'error',
      jsonb_build_object('code', 'slot_date_required'),
      'lock_state',
      v_guard
    );
  END IF;

  IF v_operation = 'address' THEN
    PERFORM public.address_coordinates_from_payload_v1(v_address);
    PERFORM public.address_sa_short_code_from_payload_v1(v_address);
  END IF;

  v_template_name := public.resolve_shipment_operation_template_name_v1(v_policy, v_operation);

  SELECT id
    INTO v_template_id
    FROM public.workflow_templates
   WHERE name = v_template_name
     AND status = 'active'
   ORDER BY version DESC, updated_at DESC NULLS LAST
   LIMIT 1;

  IF v_template_id IS NULL THEN
    RETURN jsonb_build_object(
      'ok',
      FALSE,
      'error',
      jsonb_build_object('code', 'workflow_template_missing', 'template_name', v_template_name),
      'lock_state',
      v_guard
    );
  END IF;

  IF v_dry_run THEN
    RETURN jsonb_strip_nulls(jsonb_build_object(
      'ok', TRUE,
      'dry_run', TRUE,
      'shipment_id', v_shipment_id,
      'operation', v_operation,
      'workflow_template_id', v_template_id,
      'workflow_template_name', v_template_name,
      'workflow_status', 'preview',
      'workflow_step_status', 'not_started',
      'lock_state', v_guard,
      'current_values', v_options->'current_values',
      'policy_source', 'shipment_operation_policy',
      'operation_result', jsonb_build_object(
        'dry_run', TRUE,
        'would_start_workflow', TRUE,
        'would_mutate', FALSE,
        'mutation_suppressed', TRUE,
        'workflow_template_id', v_template_id,
        'workflow_template_name', v_template_name,
        'idempotency_key', v_idempotency_key,
        'audit_actor', v_audit_actor,
        'policy_source', 'shipment_operation_policy'
      )
    ));
  END IF;

  v_context := jsonb_strip_nulls(
    jsonb_build_object(
      'trigger_source',
      'manual',
      'requested_by',
      v_user_id,
      'organization_id',
      v_target.organization_id,
      'client_id',
      v_target.client_id,
      'sender_id',
      v_target.sender_id,
      'shipment_id',
      v_target.shipment_id,
      'tracking_number',
      v_target.tracking_number,
      'performed_by_system',
      v_actor_system,
      'surface',
      COALESCE(v_surface, 'ui'),
      'idempotency_key',
      v_idempotency_key,
      'event_id',
      v_idempotency_key,
      'event',
      jsonb_build_object('id', v_idempotency_key),
      'audit_actor',
      v_audit_actor,
      'shipment',
      jsonb_strip_nulls(
        jsonb_build_object(
          'id',
          v_target.shipment_id,
          'organization_id',
          v_target.organization_id,
          'client_id',
          v_target.client_id,
          'sender_id',
          v_target.sender_id,
          'tracking_number',
          v_target.tracking_number
        )
      ),
      'changes',
      CASE WHEN v_operation = 'modify' THEN v_changes ELSE NULL END,
      'modify',
      CASE WHEN v_operation = 'modify' THEN v_changes ELSE NULL END,
      'address',
      CASE WHEN v_operation = 'address' THEN v_address ELSE NULL END,
      'slot_date',
      CASE WHEN v_operation = 'reschedule' THEN v_slot_date ELSE NULL END,
      'reason',
      CASE WHEN v_operation = 'cancel' THEN v_reason ELSE NULL END,
      'payload',
      jsonb_strip_nulls(
        jsonb_build_object(
          'shipment_id',
          v_target.shipment_id,
          'operation',
          v_operation,
          'changes',
          CASE WHEN v_operation = 'modify' THEN v_changes ELSE NULL END,
          'address',
          CASE WHEN v_operation = 'address' THEN v_address ELSE NULL END,
          'slot_date',
          CASE WHEN v_operation = 'reschedule' THEN v_slot_date ELSE NULL END,
          'reason',
          CASE WHEN v_operation = 'cancel' THEN v_reason ELSE NULL END
        )
      ),
      'ui_mutation',
      jsonb_build_object(
        'operation',
        v_operation,
        'lock_source',
        'shipment_operation_policy'
      )
    )
  );

  v_run_id := public.start_workflow_run(v_template_id, v_context);
  BEGIN
    v_progress := public.progress_workflow_run_until_wait_v1(
      v_run_id,
      v_inline_explicit_input,
      v_inline_kick_budget_ms,
      v_inline_kick_max_attempts
    );
    v_inline_attempts := COALESCE(NULLIF(v_progress->>'attempts', '')::INT, 0);
    v_inline_elapsed_ms := COALESCE(NULLIF(v_progress->>'elapsed_ms', '')::INT, 0);
    v_step_status := lower(NULLIF(v_progress->>'status', ''));
    v_inline_error := NULLIF(v_progress->>'error', '');

    BEGIN
      v_inline_next_run_at := NULLIF(v_progress->>'next_run_at', '')::TIMESTAMPTZ;
    EXCEPTION
      WHEN others THEN
        v_inline_next_run_at := NULL;
    END;
  EXCEPTION
    WHEN SQLSTATE '42501' THEN
      RAISE;
    WHEN others THEN
      v_inline_error := SQLERRM;
  END;

  SELECT wr.workflow_status, wr.workflow_template_id, wt.name
    INTO v_workflow_status, v_template_id, v_template_name
    FROM public.workflow_runs wr
    LEFT JOIN public.workflow_templates wt ON wt.id = wr.workflow_template_id
   WHERE wr.id = v_run_id;

  v_template_readback := jsonb_build_object(
    'workflow_template', COALESCE(v_template_name, v_template_id::TEXT),
    'workflow_template_id', v_template_id,
    'workflow_template_name', v_template_name
  );

  SELECT
    wrs.step_status,
    wrs.operation_result,
    wrs.last_error
  INTO
    v_step_status,
    v_result,
    v_step_error
  FROM public.workflow_run_steps wrs
  WHERE wrs.workflow_run_id = v_run_id
  ORDER BY wrs.sequence_order DESC, wrs.updated_at DESC
  LIMIT 1;

  IF v_result IS NULL THEN
    v_result := '{}'::jsonb;
  END IF;

  BEGIN
    v_action_id := COALESCE(
      NULLIF(v_result->>'shipment_action_id', '')::UUID,
      NULLIF(v_result#>>'{reserve_result,action_id}', '')::UUID
    );
  EXCEPTION
    WHEN others THEN
      v_action_id := NULL;
  END;

    IF v_action_id IS NOT NULL THEN
      UPDATE public.shipment_actions sa
         SET performed_by_system = v_actor_system,
             notes = CASE
               WHEN v_operation = 'cancel' AND v_reason IS NOT NULL THEN v_reason
               ELSE sa.notes
             END,
           action_data = public.deep_merge_jsonb(
             COALESCE(sa.action_data, '{}'::jsonb),
             jsonb_strip_nulls(
               jsonb_build_object(
                 'idempotency_key',
                 v_idempotency_key,
                 'audit_actor',
                 v_audit_actor,
                 'ui_operation',
                 v_operation,
                 'surface',
                 COALESCE(v_surface, 'ui'),
                 'workflow_run_id',
                 v_run_id
               )
             )
           )
     WHERE sa.id = v_action_id;
  END IF;

  IF v_workflow_status IN ('failed', 'blocked', 'cancelled') THEN
    RETURN jsonb_strip_nulls(
      jsonb_build_object(
        'ok',
        FALSE,
        'shipment_id',
        v_shipment_id,
        'operation',
        v_operation,
        'workflow_run_id',
        v_run_id,
        'workflow_status',
        v_workflow_status,
        'workflow_inline_kick',
        jsonb_strip_nulls(
          jsonb_build_object(
            'attempts',
            v_inline_attempts,
            'elapsed_ms',
            v_inline_elapsed_ms,
            'next_run_at',
            v_inline_next_run_at,
            'error',
            v_inline_error
          )
        ),
        'error',
        jsonb_build_object(
          'code',
          COALESCE(v_step_error, v_result->>'error', 'shipment_mutation_failed')
        ),
        'lock_state',
        v_guard,
        'operation_result',
        v_result
      ) || v_template_readback
    );
  END IF;

  RETURN jsonb_strip_nulls(
    jsonb_build_object(
      'ok',
      TRUE,
      'destination_address_capture', CASE WHEN v_operation = 'address'
        THEN public.shipment_destination_capture_result_v1(v_shipment_id, v_address, v_workflow_status = 'completed') END,
      'shipment_id',
      v_shipment_id,
      'operation',
      v_operation,
      'shipment_action_id',
      v_action_id,
      'workflow_run_id',
      v_run_id,
      'workflow_status',
      v_workflow_status,
      'workflow_step_status',
      v_step_status,
      'workflow_inline_kick',
      jsonb_strip_nulls(
        jsonb_build_object(
          'attempts',
          v_inline_attempts,
          'elapsed_ms',
          v_inline_elapsed_ms,
          'next_run_at',
          v_inline_next_run_at,
          'error',
          v_inline_error
        )
      ),
      'lock_state',
      v_guard,
      'operation_result',
      v_result
    ) || v_template_readback
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.shipment_amend_cancel_v1(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.shipment_amend_cancel_v1(JSONB) TO authenticated, service_role;

COMMENT ON FUNCTION public.shipment_amend_cancel_v1(JSONB)
  IS 'Replay prior shipment actions or recheck policy and route freeze before starting an amend or cancel workflow.';

COMMIT;
