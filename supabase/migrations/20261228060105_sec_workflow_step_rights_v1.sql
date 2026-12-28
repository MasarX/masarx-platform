-- A workflow does not do what the person who starts it may not do directly.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- The signed-in person. Edge Functions and workers sign in with a name instead of a user id; they are no person.
CREATE FUNCTION public.signed_in_person_v1()
RETURNS UUID LANGUAGE sql STABLE SET search_path TO 'public', 'pg_temp' AS $$
  SELECT public.mapping_studio_try_uuid_v1(COALESCE(NULLIF(current_setting('request.jwt.claim.sub', TRUE), ''), NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb->>'sub'));
$$;

-- What each kind of step needs. A new handler needs a line here; without one it needs system.write.
-- permission: what a person of the organization needs to start it. NULL: the step reads and writes no record.
-- own_level: a workflow of one client or sender may use it.
-- shared_only: there only as part of an unchanged platform workflow, started by a binding or, with own_permission, by a
-- person or schedule of that client or sender.
CREATE FUNCTION public.workflow_step_rights_v1()
RETURNS TABLE (handler_key TEXT, permission TEXT, own_level BOOLEAN, shared_only BOOLEAN, own_permission TEXT)
LANGUAGE sql IMMUTABLE SET search_path TO 'pg_catalog', 'pg_temp' AS $$
  VALUES
    ('context_require', NULL::text, TRUE, FALSE, NULL::text),
    ('context_set_defaults', NULL, TRUE, FALSE, NULL),
    ('workflow_control', NULL, TRUE, FALSE, NULL),
    ('workflow_binding_noop', NULL, TRUE, FALSE, NULL),
    ('compute_webhook_ack', NULL, TRUE, FALSE, NULL),
    ('barcode_generate', NULL, TRUE, FALSE, NULL),
    ('context_extract_from_mapping', 'mappings.read', FALSE, FALSE, NULL),
    ('render_http_response', 'mappings.read', FALSE, FALSE, NULL),
    ('variance_gate', 'settlements.write', FALSE, FALSE, NULL),
    ('task_wait', 'tasks.read', FALSE, FALSE, NULL),
    ('manual_review_wait', 'manual_review.read', FALSE, FALSE, NULL),
    ('wait_workflow', 'workflow_runs.read', FALSE, FALSE, NULL),
    ('wait_for_shipment', 'shipments.read', FALSE, FALSE, NULL),
    ('geocode_cache', 'addresses.write', FALSE, FALSE, NULL),
    ('geo_normalize', 'addresses.read', FALSE, FALSE, NULL),
    ('geo_decision', 'addresses.write', FALSE, FALSE, NULL),
    ('geo_local_lookup', 'addresses.write', FALSE, FALSE, NULL),
    ('geo_coordinate', 'addresses.write', FALSE, FALSE, NULL),
    ('geo_ai_extract', 'addresses.write', FALSE, FALSE, NULL),
    ('geo_short_code_registry', 'addresses.write', FALSE, FALSE, NULL),
    ('address_intake', 'addresses.write', FALSE, FALSE, NULL),
    ('geocode_manual_review_enqueue', 'addresses.write', FALSE, FALSE, NULL),
    ('settlement_batch', 'settlements.write', FALSE, FALSE, NULL),
    ('finance_transfer', 'finance.write', FALSE, FALSE, NULL),
    ('bank_statement_match', 'finance.write', FALSE, FALSE, NULL),
    ('settings_apply', 'settings.approve', FALSE, FALSE, NULL),
    ('warehouse_transfer', 'warehouse_transfers.write', FALSE, FALSE, NULL),
    ('basket_assign', 'baskets.write', FALSE, FALSE, NULL),
    ('shipment_create', 'shipments.write', FALSE, TRUE, 'shipments.create'),
    ('shipment_delete', 'shipments.write', FALSE, FALSE, NULL),
    ('shipment_modify', 'shipments.write', FALSE, FALSE, NULL),
    ('shipment_reschedule', 'shipments.write', FALSE, FALSE, NULL),
    ('shipment_resort', 'shipments.write', FALSE, FALSE, NULL),
    ('shipment_status_update', 'shipments.write', FALSE, FALSE, NULL),
    ('shipment_update_action', 'shipments.write', FALSE, FALSE, NULL),
    ('shipment_update_address', 'shipments.write', FALSE, FALSE, NULL),
    ('shipment_update_attachment', 'shipments.write', FALSE, FALSE, NULL),
    ('shipment_update_driver', 'shipments.write', FALSE, FALSE, NULL),
    ('shipment_update_geocode', 'shipments.write', FALSE, FALSE, NULL),
    ('reserve_identifiers', 'shipments.write', FALSE, FALSE, NULL),
    ('reserve_shipment_identifiers', 'shipments.write', FALSE, TRUE, 'shipments.create'),
    ('zone_assign', 'shipments.write', FALSE, FALSE, NULL),
    ('promise_assign', 'shipments.write', FALSE, FALSE, NULL),
    ('task_completion_effects', 'shipments.write', FALSE, FALSE, NULL),
    ('label_job', 'shipments.write', FALSE, FALSE, NULL),
    ('label_bundle', 'shipments.write', FALSE, FALSE, NULL),
    ('label_render', 'shipments.write', FALSE, FALSE, NULL),
    ('label_print_prepare', 'labels.download', FALSE, FALSE, NULL),
    ('label_print_execute', 'labels.download', FALSE, FALSE, NULL),
    ('label_print_finalize', 'labels.download', FALSE, FALSE, NULL),
    ('zone_override_apply', 'zones.write', FALSE, FALSE, NULL),
    ('route_plan_apply', 'route_plans.write', FALSE, FALSE, NULL),
    ('route_run_create', 'routes.write', FALSE, FALSE, NULL),
    ('route_stop_finalize', 'routes.write', FALSE, FALSE, NULL),
    ('dispatch_exception_resolution_apply', 'tasks.write', FALSE, FALSE, NULL),
    ('task_enqueue', 'tasks.write', FALSE, FALSE, NULL),
    ('task_enqueue_dynamic', 'tasks.write', FALSE, TRUE, NULL),
    ('task_enqueue_many', 'tasks.write', FALSE, FALSE, NULL),
    ('manual_review', 'manual_review.resolve', FALSE, FALSE, NULL),
    ('manual_review_assign', 'manual_review.resolve', FALSE, FALSE, NULL),
    ('manual_review_resolve', 'manual_review.resolve', FALSE, FALSE, NULL),
    ('comms_reply', 'comms.write', FALSE, FALSE, NULL),
    ('recipient_notification_dynamic', 'comms.write', FALSE, TRUE, NULL),
    ('shipment_created_notification', 'comms.write', FALSE, FALSE, NULL),
    ('outbound_http', 'webhooks.write', FALSE, FALSE, NULL),
    ('persist_http_response', 'webhooks.write', FALSE, FALSE, NULL),
    ('provider_dispatch', 'webhooks.write', FALSE, FALSE, NULL),
    ('api_gateway_dispatch_outbound', 'api_gateway.write', FALSE, FALSE, NULL),
    ('api_gateway_materialize_addresses', 'api_gateway.write', FALSE, FALSE, NULL),
    ('start_workflow', 'system.write', FALSE, FALSE, NULL),
    ('dispatch_followup_workflow', 'system.write', FALSE, FALSE, NULL),
    ('logistics_customer_migration', 'system.write', FALSE, FALSE, NULL),
    ('ops_maintenance_quarantine_label_jobs', 'system.write', FALSE, FALSE, NULL),
    ('ops_maintenance_quarantine_outbound_calls', 'system.write', FALSE, FALSE, NULL),
    ('ops_maintenance_quarantine_stale_workflow_runs', 'system.write', FALSE, FALSE, NULL),
    ('ops_maintenance_retry_domain_events', 'system.write', FALSE, FALSE, NULL),
    ('ops_maintenance_retry_webhook_inbox', 'system.write', FALSE, FALSE, NULL),
    ('ops_sweeper_dispatch_exception_review_sla_breaches', 'system.write', FALSE, FALSE, NULL),
    ('ops_sweeper_ensure_cron_jobs', 'system.write', FALSE, FALSE, NULL),
    ('ops_sweeper_label_renderer_cron_guard', 'system.write', FALSE, FALSE, NULL);
$$;

-- Everything that decides what the steps of a workflow do, in their order.
CREATE FUNCTION public.workflow_steps_content_v1(p_workflow_template_id UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
  SELECT jsonb_agg(to_jsonb(s) - ARRAY['id', 'workflow_template_id', 'sequence_order', 'created_at', 'updated_at'] ORDER BY s.sequence_order, s.id)
    FROM public.workflow_template_steps s WHERE s.workflow_template_id = p_workflow_template_id;
$$;

-- Whether a workflow is an active platform workflow, or has exactly the steps of one.
CREATE FUNCTION public.workflow_unchanged_v1(p_workflow_template_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.workflow_templates g
     WHERE g.scope_type = public.get_root_scope_type_key_v1() AND g.status = 'active'
       AND (g.id = p_workflow_template_id OR public.workflow_steps_content_v1(g.id) = public.workflow_steps_content_v1(p_workflow_template_id))
  );
$$;

-- The client or sender for which a run works, or no row. That is the level of the workflow, of the schedule or trigger that
-- started it, or of the client or sender account that started a shared workflow by hand.
CREATE FUNCTION public.workflow_run_own_level_v1(p_workflow_run_id UUID)
RETURNS TABLE (level TEXT, client_id UUID, sender_id UUID, input JSONB)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
  SELECT l.level, CASE l.level WHEN 'client' THEN l.level_id ELSE (SELECT s.client_id FROM public.senders s WHERE s.id = l.level_id) END,
         CASE l.level WHEN 'sender' THEN l.level_id END, l.input
    FROM public.workflow_runs r JOIN public.workflow_templates t ON t.id = r.workflow_template_id
   CROSS JOIN LATERAL (
     SELECT x.scope_type AS level, x.scope_id AS level_id, x.context_patch AS input, 1 AS place FROM public.workflow_schedule_triggers x WHERE x.id = public.mapping_studio_try_uuid_v1(r.context->>'workflow_schedule_trigger_id')
     UNION ALL SELECT x.scope_type, x.scope_id, x.context_patch, 2 FROM public.workflow_run_triggers x WHERE x.id = public.mapping_studio_try_uuid_v1(r.context->>'workflow_run_trigger_id')
     UNION ALL SELECT r.context#>>'{started_for,scope_type}', public.mapping_studio_try_uuid_v1(r.context#>>'{started_for,scope_id}'), r.context->'payload', 3
     UNION ALL SELECT t.scope_type, t.scope_id, NULL, 4
   ) l
   WHERE r.id = p_workflow_run_id AND l.level IN ('client', 'sender')
   ORDER BY l.place LIMIT 1;
$$;

-- What a client or sender may not set for a run, at any depth. Creating a shipment directly refuses the same.
CREATE FUNCTION public.workflow_own_input_refusal_v1(p_input JSONB, p_client_id UUID, p_sender_id UUID)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM jsonb_path_query(COALESCE(p_input, '{}'), '$.**') o, jsonb_object_keys(CASE WHEN jsonb_typeof(o) = 'object' THEN o ELSE '{}' END) k
                  WHERE k IN ('id', 'workflow', 'binding', 'ui', 'started_for', 'requested_by', 'webhook_id', 'initial_status', 'create_rules', 'shipment_id', 'recipient_id', 'reserve_identifiers', 'reserve_new_tracking', 'workflow_schedule_trigger_id', 'workflow_run_trigger_id',
                              'tracking_number', 'carrier_reference_number', 'carrier_reference', 'references', 'logistics_reference_number', 'logistics_reference_numbers')
                     OR k LIKE 'planned\_%' OR k LIKE 'tracking\_scope\_%' OR (k = 'external_id' AND p_sender_id IS NOT NULL))
      THEN 'workflow_input_not_allowed: a workflow of a client or sender cannot set this field'
    WHEN COALESCE(NULLIF(p_input->>'client_id', ''), p_client_id::text) IS DISTINCT FROM p_client_id::text
      OR NULLIF(p_input->>'sender_id', '') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.senders s WHERE s.id::text = p_input->>'sender_id' AND s.client_id = p_client_id AND (p_sender_id IS NULL OR s.id = p_sender_id))
      THEN 'workflow_input_not_allowed: a workflow of a client or sender works only for that client or sender'
  END;
$$;

-- Asks before a person starts a workflow by hand, or lets a schedule, another workflow or a binding start it.
CREATE FUNCTION public.assert_workflow_start_right_v1(p_workflow_template_id UUID, p_caller TEXT)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public', 'extensions', 'pg_temp' AS $$
DECLARE
  v_template public.workflow_templates%ROWTYPE;
  v_whole_organization BOOLEAN := COALESCE(public.current_user_scope_type() = 'tenant', FALSE);
  v_step RECORD;
  v_unchanged BOOLEAN;
BEGIN
  IF public.request_role_is_service_v1() OR public.is_platform_user() THEN
    RETURN;
  END IF;

  SELECT * INTO v_template FROM public.workflow_templates WHERE id = p_workflow_template_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_template.status IS DISTINCT FROM 'active' AND NOT (v_whole_organization AND public.user_has_capability_v1('system.write')) THEN
    RAISE EXCEPTION '% Capability denied: system.write to start a workflow that is not active', p_caller USING ERRCODE = '42501';
  END IF;

  FOR v_step IN
    SELECT DISTINCT s.handler_key, CASE WHEN r.handler_key IS NULL THEN 'system.write' ELSE r.permission END AS permission, COALESCE(r.own_level, FALSE) AS own_level, r.own_permission
      FROM public.workflow_template_steps s LEFT JOIN public.workflow_step_rights_v1() r ON r.handler_key = s.handler_key
     WHERE s.workflow_template_id = p_workflow_template_id AND s.enabled IS NOT FALSE
     ORDER BY 1
  LOOP
    IF v_step.own_level THEN
      CONTINUE;
    END IF;
    IF NOT v_whole_organization OR v_template.scope_type IN ('client', 'sender') THEN
      v_unchanged := COALESCE(v_unchanged, public.workflow_unchanged_v1(p_workflow_template_id));
      IF v_unchanged AND v_step.own_permission IS NOT NULL AND public.user_has_capability_v1(v_step.own_permission) THEN
        CONTINUE;
      END IF;
      RAISE EXCEPTION '% workflow_step_not_allowed: a client or sender cannot use the step %', p_caller, COALESCE(v_step.handler_key, 'without a handler') USING ERRCODE = '42501';
    END IF;
    IF v_step.permission IS NOT NULL AND NOT public.user_has_capability_v1(v_step.permission) THEN
      RAISE EXCEPTION '% Capability denied: % for the step %', p_caller, v_step.permission, COALESCE(v_step.handler_key, 'without a handler') USING ERRCODE = '42501';
    END IF;
  END LOOP;
END;
$$;

-- Why a run may not do its next step, or NULL.
CREATE FUNCTION public.workflow_step_refusal_v1(p_workflow_run_id UUID, p_handler_key TEXT)
RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO 'public', 'extensions', 'pg_temp' AS $$
DECLARE
  v_own RECORD;
  v_run public.workflow_runs%ROWTYPE;
  v_right RECORD;
  v_refusal TEXT;
BEGIN
  SELECT * INTO v_own FROM public.workflow_run_own_level_v1(p_workflow_run_id);
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_run FROM public.workflow_runs r WHERE r.id = p_workflow_run_id;
  v_refusal := COALESCE(public.workflow_own_input_refusal_v1(v_own.input, v_own.client_id, v_own.sender_id),
    public.workflow_own_input_refusal_v1(jsonb_build_object('client_id', v_run.context->'client_id', 'sender_id', v_run.context->'sender_id'), v_own.client_id, v_own.sender_id));
  IF v_refusal IS NOT NULL THEN
    RETURN v_refusal;
  END IF;

  SELECT * INTO v_right FROM public.workflow_step_rights_v1() r WHERE r.handler_key = p_handler_key;
  IF v_right.own_level OR (v_right.shared_only AND (v_right.own_permission IS NOT NULL OR v_run.context ? 'binding')
    AND public.workflow_unchanged_v1(v_run.workflow_template_id)
    -- The run has the steps that its workflow has now.
    AND (SELECT jsonb_agg(jsonb_build_array(o.handler_key, COALESCE(o.metadata, '{}')) ORDER BY o.sequence_order) FROM public.workflow_run_steps o WHERE o.workflow_run_id = p_workflow_run_id)
      = (SELECT jsonb_agg(jsonb_build_array(t.handler_key, COALESCE(t.metadata, '{}')) ORDER BY t.sequence_order) FROM public.workflow_template_steps t WHERE t.workflow_template_id = v_run.workflow_template_id AND t.enabled IS NOT FALSE)) THEN
    RETURN NULL;
  END IF;
  RETURN format('workflow_step_not_allowed: a workflow of a %s cannot use the step %s', v_own.level, p_handler_key);
END;
$$;

-- A shipment that a run creates for a client or sender follows the rules of creating it directly: a new one, never a change
-- of an existing one, and for a sender with its own recipient.
CREATE FUNCTION public.workflow_step_context_v1(p_workflow_run_id UUID, p_handler_key TEXT, p_context JSONB)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'pg_temp' AS $$
  SELECT COALESCE((SELECT p_context || jsonb_build_object('create_rules', jsonb_strip_nulls(jsonb_build_object('reject_existing', TRUE, 'recipient_owner', CASE WHEN o.sender_id IS NOT NULL THEN 'sender' END)))
                     FROM public.workflow_run_own_level_v1(p_workflow_run_id) o WHERE p_handler_key = 'shipment_create'), p_context);
$$;

CREATE OR REPLACE FUNCTION public.ui_start_workflow_run_v1(p_workflow_template_id uuid, p_payload jsonb DEFAULT '{}'::jsonb, p_require_active boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_is_service BOOLEAN := public.request_role_is_service_v1();
  v_require_active BOOLEAN := COALESCE(p_require_active, TRUE);
  v_context JSONB;
  v_run_id UUID;
  v_policy RECORD;
  v_refusal TEXT;
BEGIN
  PERFORM public.assert_capability_v1('workflow_runs.write', v_scope_type, v_scope_id);

  IF NOT v_is_service AND NOT EXISTS (
    SELECT 1
    FROM public.workflow_templates wt
    WHERE wt.id = p_workflow_template_id
      AND public.workflow_template_scope_allowed(wt.scope_type, wt.scope_id)
  ) THEN
    RAISE EXCEPTION 'workflow template access denied' USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_workflow_start_right_v1(p_workflow_template_id, 'ui_start_workflow_run_v1');

  FOR v_policy IN
    SELECT required_capability, scope_type
    FROM public.workflow_template_start_policy
    WHERE workflow_template_id = p_workflow_template_id AND is_active IS TRUE
    ORDER BY required_capability
  LOOP
    PERFORM public.assert_capability_v1(
      v_policy.required_capability,
      COALESCE(NULLIF(v_policy.scope_type, ''), v_scope_type),
      CASE
        WHEN COALESCE(NULLIF(v_policy.scope_type, ''), v_scope_type) = v_scope_type THEN v_scope_id
        WHEN v_policy.scope_type = 'tenant' THEN public.current_user_org_id()
        ELSE v_scope_id
      END
    );
  END LOOP;

  PERFORM public.assert_workflow_start_payload_policy_v1(
    p_workflow_template_id, COALESCE(p_payload, '{}'::jsonb)
  );

  v_context := jsonb_build_object(
    'trigger_source', 'manual',
    'organization_id', public.current_user_org_id(),
    'requested_by', auth.uid(),
    'payload', COALESCE(p_payload, '{}'::jsonb),
    'ui', jsonb_build_object(
      'allow_inactive', (NOT v_require_active),
      'workflow_template_id', p_workflow_template_id
    )
  ) || jsonb_strip_nulls(jsonb_build_object(
    'client_id', public.current_user_client_id(),
    'sender_id', public.current_user_sender_id()
  ));

  -- A shared workflow that a client or sender starts works for that client or sender only. The engine reads this.
  IF NOT v_is_service AND v_scope_type IN ('client', 'sender') THEN
    v_refusal := public.workflow_own_input_refusal_v1(p_payload, public.current_user_client_id(), public.current_user_sender_id());
    IF v_refusal IS NOT NULL THEN
      RAISE EXCEPTION 'ui_start_workflow_run_v1 %', v_refusal USING ERRCODE = '42501';
    END IF;
    v_context := v_context || jsonb_build_object('started_for', jsonb_build_object('scope_type', v_scope_type, 'scope_id', v_scope_id));
  END IF;

  v_run_id := start_workflow_run(p_workflow_template_id, v_context);

  RETURN jsonb_build_object(
    'status', 'workflow_started',
    'workflow_template_id', p_workflow_template_id,
    'workflow_run_id', v_run_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_run_workflow_schedule_trigger_v1(p_workflow_schedule_trigger_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_row public.workflow_schedule_triggers%ROWTYPE;
  v_context JSONB;
  v_preflight JSONB;
  v_preflight_reason TEXT;
  v_run_id UUID;
  v_now TIMESTAMPTZ := public.workflow_now();
BEGIN
  IF p_workflow_schedule_trigger_id IS NULL THEN
    RAISE EXCEPTION 'ui_run_workflow_schedule_trigger_v1 requires workflow_schedule_trigger_id';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write', v_scope_type, v_scope_id);

  SELECT *
  INTO v_row
  FROM public.workflow_schedule_triggers
  WHERE id = p_workflow_schedule_trigger_id
  FOR UPDATE;

  IF v_row.id IS NULL THEN
    RAISE EXCEPTION 'ui_run_workflow_schedule_trigger_v1 schedule trigger not found';
  END IF;
  IF NOT public.request_role_is_service_v1() AND NOT public.is_platform_user()
     AND NOT public.workflow_template_scope_allowed(v_row.scope_type, v_row.scope_id) THEN
    RAISE EXCEPTION 'ui_run_workflow_schedule_trigger_v1 schedule trigger outside caller scope'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_workflow_start_right_v1(v_row.workflow_template_id, 'ui_run_workflow_schedule_trigger_v1');

  v_context := public.build_workflow_schedule_trigger_context_v1(
    v_row,
    'manual',
    NULL,
    NULL,
    auth.uid()
  );

  v_preflight := public.workflow_schedule_trigger_preflight_v1(v_row, v_context);
  IF COALESCE((v_preflight->>'ok')::BOOLEAN, FALSE) IS NOT TRUE THEN
    v_preflight_reason := COALESCE(v_preflight->>'reason', 'workflow schedule preflight failed');

    UPDATE public.workflow_schedule_triggers
    SET
      last_error = v_preflight_reason,
      last_error_at = v_now,
      updated_at = now()
    WHERE id = v_row.id;

    RETURN jsonb_build_object(
      'status', 'preflight_failed',
      'workflow_schedule_trigger_id', v_row.id,
      'workflow_template_id', v_row.workflow_template_id,
      'workflow_run_id', NULL,
      'last_error', v_preflight_reason,
      'last_error_at', v_now,
      'preflight', v_preflight
    );
  END IF;

  v_run_id := public.start_workflow_run(v_row.workflow_template_id, v_context);

  UPDATE public.workflow_schedule_triggers
  SET
    last_run_at = v_now,
    last_run_id = v_run_id,
    last_error = NULL,
    last_error_at = NULL,
    updated_at = now()
  WHERE id = v_row.id;

  RETURN jsonb_build_object(
    'status', 'workflow_started',
    'workflow_schedule_trigger_id', v_row.id,
    'workflow_template_id', v_row.workflow_template_id,
    'workflow_run_id', v_run_id,
    'last_run_at', v_now
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.register_workflow_binding_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_resource_id UUID;
  v_binding_key TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'binding_key', '')), ''));
  v_stage_key TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'stage_key', '')), ''));
  v_workflow_template_id UUID := NULLIF(p_args->>'workflow_template_id', '')::uuid;
  v_scope_type TEXT := lower(COALESCE(NULLIF(btrim(p_args->>'scope_type'), ''), 'tenant'));
  v_scope_id UUID := NULLIF(p_args->>'scope_id', '')::uuid;
  v_enabled BOOLEAN := COALESCE((p_args->>'enabled')::boolean, TRUE);
  v_inline_steps INTEGER := NULLIF(p_args->>'inline_progress_steps', '')::int;
  v_sequence_order INTEGER := NULLIF(p_args->>'priority', '')::int;
  v_notes TEXT := NULLIF(btrim(COALESCE(p_args->>'notes', '')), '');
  v_current JSONB;
  v_existing_stage JSONB;
  v_condition JSONB;
  v_next JSONB;
  v_next_version INT;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write');

  IF v_binding_key IS NULL OR v_stage_key IS NULL THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 requires binding_key and stage_key'
      USING ERRCODE = '23502';
  END IF;
  IF v_scope_type NOT IN ('global', 'tenant', 'client', 'sender') THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 invalid scope_type %', v_scope_type
      USING ERRCODE = '22023';
  END IF;
  IF v_scope_type = 'global' AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 scope=global requires platform user'
      USING ERRCODE = '42501';
  END IF;
  IF v_scope_type = 'tenant' AND v_scope_id IS NULL THEN
    v_scope_id := v_org_id;
  END IF;
  IF v_scope_type = 'tenant'
     AND v_org_id IS NOT NULL
     AND v_scope_id <> v_org_id
     AND NOT public.is_platform_user() THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 scope_id outside tenant scope'
      USING ERRCODE = '42501';
  END IF;

  IF v_scope_type <> 'global'
     AND (
       NOT public.access_policy_scope_is_visible_to_current_user_v1(v_scope_type, v_scope_id)
       OR (v_scope_type = 'tenant' AND public.current_user_scope_type() NOT IN ('tenant', 'platform'))
     ) THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 scope_id outside caller scope'
      USING ERRCODE = '42501';
  END IF;
  IF v_workflow_template_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
         FROM public.workflow_templates wt
        WHERE wt.id = v_workflow_template_id
          AND public.workflow_template_scope_allowed(wt.scope_type, wt.scope_id)
     ) THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 workflow template is outside caller scope'
      USING ERRCODE = '42501';
  END IF;
  IF v_workflow_template_id IS NOT NULL THEN
    PERFORM public.assert_workflow_start_right_v1(v_workflow_template_id, 'register_workflow_binding_v1');
  END IF;

  SELECT value INTO v_current
    FROM public.settings_versions
   WHERE category = 'workflow_binding_policy'
     AND scope_type = v_scope_type
     AND scope_id IS NOT DISTINCT FROM v_scope_id
   ORDER BY version DESC
   LIMIT 1;

  v_current := COALESCE(v_current, jsonb_build_object('version', 1, 'bindings', '{}'::jsonb));
  IF jsonb_typeof(v_current->'bindings') IS DISTINCT FROM 'object' THEN
    v_current := jsonb_set(v_current, ARRAY['bindings'], '{}'::jsonb, TRUE);
  END IF;

  v_existing_stage := COALESCE(v_current #> ARRAY['bindings', v_binding_key, 'stages', v_stage_key], '{}'::jsonb);
  v_condition :=
    CASE
      WHEN p_args ? 'condition' THEN COALESCE(NULLIF(p_args->'condition', 'null'::jsonb), '{}'::jsonb)
      ELSE COALESCE(v_existing_stage->'condition', '{}'::jsonb)
    END;

  IF jsonb_typeof(v_condition) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'register_workflow_binding_v1 condition must be a JSON object'
      USING ERRCODE = '22023';
  END IF;

  v_next := jsonb_set(
    v_current,
    ARRAY['bindings', v_binding_key],
    jsonb_set(
      jsonb_set(
        COALESCE(v_current #> ARRAY['bindings', v_binding_key], '{}'::jsonb),
        ARRAY['stages'],
        COALESCE(v_current #> ARRAY['bindings', v_binding_key, 'stages'], '{}'::jsonb),
        TRUE
      ),
      ARRAY['stages', v_stage_key],
      jsonb_strip_nulls(jsonb_build_object(
        'enabled', v_enabled,
        'workflow_template_id', COALESCE(v_workflow_template_id::text, NULL),
        'condition', v_condition,
        'inline_progress_steps', v_inline_steps,
        'priority', v_sequence_order,
        'notes', v_notes
      )),
      TRUE
    ),
    TRUE
  );

  SELECT COALESCE(MAX(version), 0) + 1
    INTO v_next_version
    FROM public.settings_versions
   WHERE category = 'workflow_binding_policy'
     AND scope_type = v_scope_type
     AND scope_id IS NOT DISTINCT FROM v_scope_id;

  UPDATE public.settings_versions
     SET effective_until = GREATEST(now(), effective_from + interval '1 millisecond')
   WHERE category = 'workflow_binding_policy'
     AND scope_type = v_scope_type
     AND scope_id IS NOT DISTINCT FROM v_scope_id
     AND approved_at IS NOT NULL
     AND effective_until IS NULL;

  INSERT INTO public.settings_versions (
    category, scope_type, scope_id, version, value, schema_version,
    change_reason, approved_at, effective_from
  ) VALUES (
    'workflow_binding_policy', v_scope_type, v_scope_id, v_next_version, v_next, 1,
    COALESCE('register_workflow_binding_v1: ' || v_binding_key || '/' || v_stage_key, 'register_workflow_binding_v1'),
    now(), now()
  );

  INSERT INTO public.settings (category, scope_type, scope_id, settings_version_id, cached_value, last_updated)
  SELECT sv.category, sv.scope_type, sv.scope_id, sv.id, sv.value, now()
    FROM public.settings_versions sv
   WHERE sv.category = 'workflow_binding_policy'
     AND sv.scope_type = v_scope_type
     AND sv.scope_id IS NOT DISTINCT FROM v_scope_id
     AND sv.version = v_next_version
  ON CONFLICT (category, scope_type, scope_hash)
  DO UPDATE SET
    settings_version_id = EXCLUDED.settings_version_id,
    cached_value = EXCLUDED.cached_value,
    last_updated = EXCLUDED.last_updated;

  IF v_scope_type = 'global' THEN
    INSERT INTO public.workflow_binding_registry (
      binding_key,
      label,
      description,
      resource_type,
      actor_surface,
      entrypoint_type,
      current_execution_kind,
      configurability_status,
      owner,
      migration_phase,
      is_business_affecting
    ) VALUES (
      v_binding_key,
      COALESCE(NULLIF(p_args->>'label', ''), replace(v_binding_key, '.', ' ')),
      COALESCE(v_notes, 'Console-registered workflow binding'),
      NULLIF(p_args->>'resource_type', ''),
      'console',
      'rpc',
      'workflow_native',
      'workflow_configurable',
      COALESCE(NULLIF(p_args->>'owner', ''), 'ops'),
      'console_registered',
      COALESCE((p_args->>'is_business_affecting')::boolean, TRUE)
    )
    ON CONFLICT (binding_key) DO UPDATE
    SET
      label = EXCLUDED.label,
      description = EXCLUDED.description,
      resource_type = COALESCE(EXCLUDED.resource_type, public.workflow_binding_registry.resource_type),
      actor_surface = EXCLUDED.actor_surface,
      entrypoint_type = EXCLUDED.entrypoint_type,
      current_execution_kind = EXCLUDED.current_execution_kind,
      configurability_status = EXCLUDED.configurability_status,
      owner = EXCLUDED.owner,
      migration_phase = EXCLUDED.migration_phase,
      is_business_affecting = EXCLUDED.is_business_affecting,
      updated_at = now();

    INSERT INTO public.workflow_binding_stage_registry (
      binding_key,
      stage_key,
      label,
      description,
      sequence_order,
      is_enabled,
      workflow_template_id,
      condition
    ) VALUES (
      v_binding_key,
      v_stage_key,
      COALESCE(NULLIF(p_args->>'stage_label', ''), v_stage_key),
      COALESCE(v_notes, 'Console-registered workflow binding stage'),
      COALESCE(v_sequence_order, 10),
      v_enabled,
      v_workflow_template_id,
      v_condition
    )
    ON CONFLICT (binding_key, stage_key) DO UPDATE
    SET
      label = EXCLUDED.label,
      description = EXCLUDED.description,
      sequence_order = EXCLUDED.sequence_order,
      is_enabled = EXCLUDED.is_enabled,
      workflow_template_id = EXCLUDED.workflow_template_id,
      condition = EXCLUDED.condition,
      updated_at = now();
  ELSE
    -- The registry is shared by every tenant: a scoped registration adds a missing key and nothing of its own values.
    INSERT INTO public.workflow_binding_registry (
      binding_key, label, description, resource_type, actor_surface, entrypoint_type,
      current_execution_kind, configurability_status, owner, migration_phase, is_business_affecting
    ) VALUES (
      v_binding_key, replace(v_binding_key, '.', ' '), 'Console-registered workflow binding',
      NULLIF(p_args->>'resource_type', ''), 'console', 'rpc',
      'workflow_native', 'workflow_configurable', 'ops', 'console_registered',
      COALESCE((p_args->>'is_business_affecting')::boolean, TRUE)
    )
    ON CONFLICT (binding_key) DO NOTHING;

    INSERT INTO public.workflow_binding_stage_registry (binding_key, stage_key, label, description, sequence_order)
    SELECT v_binding_key, v_stage_key, v_stage_key, 'Console-registered workflow binding stage',
           -- A stage added to a known key goes last, so it does not become the first stage other tenants see.
           COALESCE(MAX(s.sequence_order) + 10, v_sequence_order, 10)
      FROM public.workflow_binding_stage_registry s
     WHERE s.binding_key = v_binding_key
    ON CONFLICT (binding_key, stage_key) DO NOTHING;
  END IF;

  INSERT INTO public.workflow_binding_registrations (
    organization_id, binding_key, stage_key, workflow_template_id,
    scope_type, scope_id, binding_payload, changed_by,
    correlation_id, decision_log_id
  ) VALUES (
    v_org_id, v_binding_key, v_stage_key, v_workflow_template_id,
    v_scope_type, v_scope_id, p_args, v_user_id,
    v_correlation_id, v_decision_id
  )
  RETURNING id INTO v_resource_id;

  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, COALESCE(v_org_id, '00000000-0000-0000-0000-000000000000'::uuid),
    'workflows.binding_register', 'workflow_binding', v_resource_id,
    'register_workflow_binding_v1', 'registered',
    jsonb_strip_nulls(jsonb_build_object(
      'binding_key', v_binding_key,
      'stage_key', v_stage_key,
      'scope_type', v_scope_type,
      'scope_id', v_scope_id,
      'condition', v_condition
    )),
    'register_workflow_binding_v1', v_correlation_id::uuid
  );

  IF v_org_id IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      v_org_id, 'workflow_binding.registered', 'workflow_binding', v_resource_id,
      jsonb_build_object(
        'binding_key', v_binding_key,
        'stage_key', v_stage_key,
        'scope_type', v_scope_type,
        'condition', v_condition
      ),
      v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'workflow_binding_registration_id', v_resource_id,
    'binding_key', v_binding_key,
    'stage_key', v_stage_key,
    'workflow_template_id', v_workflow_template_id,
    'condition', v_condition,
    'settings_version', v_next_version,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.progress_workflow_run_base(p_workflow_run_id uuid, p_operation_result jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
    v_run workflow_runs%ROWTYPE;
    v_step workflow_run_steps%ROWTYPE;
    v_template_step workflow_template_steps%ROWTYPE;
    v_handler operation_handlers%ROWTYPE;
    v_handler_key TEXT;
    v_response_json JSONB;
    v_step_status TEXT;
    v_now TIMESTAMPTZ := clock_timestamp();
    v_error TEXT;
    v_context JSONB;
    v_duration_ms INT;
    v_next_run_at TIMESTAMPTZ;
    v_retry_attempt INT;
    v_operation_result JSONB;
    v_proc REGPROCEDURE;
    v_decision_payload JSONB;
    v_decision_id UUID;
    v_context_patch JSONB;
    v_skip_handler_key TEXT;
    v_skip_handler_version TEXT;
    v_policy_ctx JSONB;
    v_defaults JSONB;
    v_inline_dispatch BOOLEAN := FALSE;
    v_inline_error TEXT := NULL;
    v_refusal TEXT;
    v_has_explicit_input BOOLEAN := COALESCE(p_operation_result, '{}'::jsonb) <> '{}'::jsonb;
BEGIN
    SELECT *
    INTO v_run
    FROM workflow_runs
    WHERE id = p_workflow_run_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'progress_workflow_run: workflow % not found', p_workflow_run_id;
    END IF;
    PERFORM set_config('app.workflow_run_id', p_workflow_run_id::text, true);
    PERFORM set_config('app.workflow_run_step_id', '', true);

    IF v_run.workflow_status IN ('completed', 'failed', 'cancelled') THEN
        RETURN jsonb_build_object(
            'workflow_run_id', p_workflow_run_id,
            'status', v_run.workflow_status
        );
    END IF;

    -- Sequence gate: only the earliest pending step is eligible to execute.
    SELECT *
    INTO v_step
    FROM workflow_run_steps
    WHERE workflow_run_id = p_workflow_run_id
      AND step_status = 'pending'
    ORDER BY sequence_order
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        UPDATE workflow_runs
        SET workflow_status = 'completed',
            current_step_id = NULL,
            completed_at = COALESCE(completed_at, v_now),
            updated_at = v_now
        WHERE id = p_workflow_run_id;

        RETURN jsonb_build_object(
            'workflow_run_id', p_workflow_run_id,
            'status', 'completed'
        );
    END IF;

    -- Scheduling gate applies only to passive polling. Explicit input is treated as
    -- an interactive wake-up for the first pending step and can bypass run_at.
    IF COALESCE(v_step.run_at, v_now) > v_now AND NOT v_has_explicit_input THEN
        RETURN jsonb_build_object(
            'workflow_run_id', p_workflow_run_id,
            'status', 'waiting',
            'next_run_at', v_step.run_at
        );
    END IF;

    PERFORM set_config('app.workflow_run_step_id', v_step.id::text, true);

    SELECT *
    INTO v_template_step
    FROM workflow_template_steps
    WHERE id = v_step.workflow_template_step_id;

    -- Skip disabled template steps (row-driven control).
    IF COALESCE(v_template_step.enabled, TRUE) IS FALSE THEN
        UPDATE workflow_runs
        SET workflow_status = 'in_progress',
            current_step_id = v_step.workflow_template_step_id,
            started_at = COALESCE(started_at, v_now),
            updated_at = v_now
        WHERE id = p_workflow_run_id;

        v_skip_handler_key := COALESCE(NULLIF(v_step.handler_key, ''), NULLIF(v_template_step.handler_key, ''), 'disabled_step');
        v_skip_handler_version := COALESCE(NULLIF(v_step.handler_version, ''), NULLIF(v_template_step.handler_version, ''), NULL);

        v_operation_result := public.jsonb_deep_merge(
          COALESCE(v_step.operation_result, '{}'::jsonb),
          jsonb_strip_nulls(jsonb_build_object(
            'status', 'skipped',
            'reason', 'template_step_disabled',
            'workflow_template_step_id', v_step.workflow_template_step_id,
            'operation_name', v_template_step.operation_name
          ))
        );

        UPDATE workflow_run_steps
        SET step_status = 'completed',
            operation_started_at = COALESCE(operation_started_at, v_now),
            operation_completed_at = v_now,
            duration_ms = COALESCE(duration_ms, 0),
            operation_result = v_operation_result,
            last_error = NULL,
            updated_at = v_now
        WHERE id = v_step.id;

        v_decision_payload := jsonb_build_object(
            'status', 'completed',
            'handler_key', v_skip_handler_key,
            'handler_version', v_skip_handler_version,
            'operation_result', v_operation_result,
            'response', jsonb_build_object('status', 'completed', 'skipped', TRUE, 'reason', 'template_step_disabled'),
            'workflow_run_step_id', v_step.id
        );
        v_decision_id := record_workflow_decision(p_workflow_run_id, v_step.id, v_decision_payload);
        UPDATE workflow_run_steps
        SET decision_log_id = v_decision_id,
            updated_at = v_now
        WHERE id = v_step.id;

        IF NOT EXISTS (
          SELECT 1
          FROM workflow_run_steps
          WHERE workflow_run_id = p_workflow_run_id
            AND step_status = 'pending'
        ) THEN
          UPDATE workflow_runs
          SET workflow_status = 'completed',
              current_step_id = NULL,
              completed_at = COALESCE(completed_at, v_now),
              updated_at = v_now
          WHERE id = p_workflow_run_id;
        END IF;

        RETURN jsonb_build_object(
          'workflow_run_id', p_workflow_run_id,
          'step_id', v_step.id,
          'status', 'completed',
          'skipped', TRUE
        );
    END IF;

    v_handler_key := COALESCE(
        NULLIF(v_step.handler_key, ''),
        NULLIF(v_template_step.handler_key, ''),
        CASE
            WHEN v_template_step.operation_settings_category = 'operation_template' THEN 'outbound_http'
            ELSE NULL
        END
    );

    IF v_handler_key IS NULL THEN
        RAISE EXCEPTION 'progress_workflow_run: handler_key unresolved for step %', v_step.id;
    END IF;

    SELECT *
    INTO v_handler
    FROM operation_handlers
    WHERE handler_key = v_handler_key
      AND is_active = TRUE
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'progress_workflow_run: handler % not registered or inactive', v_handler_key;
    END IF;

    v_proc := to_regprocedure(format('%I.%I%s', v_handler.handler_schema, v_handler.handler_name, v_handler.handler_signature));
    IF v_proc IS NULL THEN
        RAISE EXCEPTION 'progress_workflow_run: handler function %I.%I%s missing',
            v_handler.handler_schema,
            v_handler.handler_name,
            v_handler.handler_signature;
    END IF;

    UPDATE workflow_runs
    SET workflow_status = 'in_progress',
        current_step_id = v_step.workflow_template_step_id,
        started_at = COALESCE(started_at, v_now),
        updated_at = v_now
    WHERE id = p_workflow_run_id;

    UPDATE workflow_run_steps
    SET step_status = 'in_progress',
        operation_started_at = v_now,
        handler_key = v_handler_key,
        handler_version = v_handler.handler_version,
        updated_at = v_now
    WHERE id = v_step.id;

    v_step.step_status := 'in_progress';
    v_step.handler_key := v_handler_key;
    v_step.handler_version := v_handler.handler_version;
    v_step.operation_started_at := v_now;

    PERFORM set_config('masarx.workflow_engine', '1', true);
    PERFORM set_config('masarx.workflow_run_step_id', v_step.id::text, true);

    BEGIN
        -- A step that this workflow may not use ends the run with a reason instead of running.
        v_refusal := public.workflow_step_refusal_v1(v_run.id, v_handler_key);
        IF v_refusal IS NOT NULL THEN
            v_response_json := jsonb_build_object('status', 'failed', 'last_error', v_refusal);
        ELSE
            v_run.context := public.workflow_step_context_v1(v_run.id, v_handler_key, v_run.context);
            EXECUTE format(
                'SELECT to_jsonb(%I.%I($1,$2,$3))',
                v_handler.handler_schema,
                v_handler.handler_name
            )
            INTO v_response_json
            USING v_step, v_run, p_operation_result;
        END IF;
    EXCEPTION
        WHEN OTHERS THEN
            PERFORM set_config('masarx.workflow_run_step_id', '', true);
            PERFORM set_config('masarx.workflow_engine', '', true);
            RAISE;
    END;

    PERFORM set_config('masarx.workflow_run_step_id', '', true);
    PERFORM set_config('masarx.workflow_engine', '', true);

    v_context_patch := (v_response_json->'context_patch')::jsonb;

    IF v_response_json->>'status' IS NULL OR btrim(v_response_json->>'status') = '' THEN
        RAISE EXCEPTION 'progress_workflow_run: handler % returned NULL status', v_handler_key;
    END IF;

    v_step_status := lower(btrim(v_response_json->>'status'));
    v_step_status := translate(v_step_status, E'"()', '');
    IF v_step_status = '' THEN
        RAISE EXCEPTION 'progress_workflow_run: handler % returned NULL status', v_handler_key;
    END IF;
    IF v_step_status LIKE 'pending%' THEN
        v_step_status := 'pending';
    ELSIF v_step_status LIKE 'in_progress%' THEN
        v_step_status := 'in_progress';
    ELSIF v_step_status LIKE 'completed%' THEN
        v_step_status := 'completed';
    ELSIF v_step_status LIKE 'failed%' THEN
        v_step_status := 'failed';
    ELSE
        RAISE EXCEPTION 'progress_workflow_run: handler % returned invalid status %', v_handler_key, v_response_json->>'status';
    END IF;

    v_operation_result := COALESCE((v_response_json->'operation_result')::jsonb, p_operation_result);
    v_retry_attempt := COALESCE(
        (v_response_json->>'retry_attempt')::INT,
        LEAST(v_step.retry_attempt + 1, v_step.max_retries)
    );
    v_next_run_at := (v_response_json->>'next_run_at')::TIMESTAMPTZ;

    IF v_context_patch IS NOT NULL
       AND jsonb_typeof(v_context_patch) = 'object' THEN

        v_context := public.jsonb_deep_merge(COALESCE(v_run.context, '{}'::jsonb), v_context_patch);
        v_context := jsonb_set(
            v_context,
            '{workflow,context_patch}',
            jsonb_strip_nulls(
                public.jsonb_deep_merge(
                    COALESCE(COALESCE(v_run.context, '{}'::jsonb)->'workflow'->'context_patch', '{}'::jsonb),
                    v_context_patch
                )
            ),
            TRUE
        );
    ELSE
        v_context := COALESCE(v_run.context, '{}'::jsonb);
    END IF;

    IF v_step_status = 'completed' THEN
        v_duration_ms := GREATEST(0, (extract(epoch FROM now() - COALESCE(v_step.operation_started_at, v_now)) * 1000)::INT);
        UPDATE workflow_run_steps
        SET step_status = 'completed',
            operation_completed_at = now(),
            duration_ms = COALESCE(duration_ms, v_duration_ms),
            operation_result = v_operation_result,
            last_error = NULL,
            updated_at = now()
        WHERE id = v_step.id;
    ELSIF v_step_status = 'pending' THEN
        UPDATE workflow_run_steps
        SET step_status = 'pending',
            operation_started_at = NULL,
            operation_completed_at = NULL,
            run_at = COALESCE(v_next_run_at, now()),
            retry_attempt = v_retry_attempt,
            max_retries = COALESCE((v_response_json->>'max_retries')::INT, max_retries),
            last_error = NULL,
            operation_result = v_operation_result,
            updated_at = now()
        WHERE id = v_step.id;
    ELSIF v_step_status = 'in_progress' THEN
        UPDATE workflow_run_steps
        SET operation_result = COALESCE(v_operation_result, workflow_run_steps.operation_result),
            last_error = NULL,
            updated_at = now()
        WHERE id = v_step.id;

        IF v_handler_key = 'outbound_http' THEN
            UPDATE workflow_run_steps wrs
            SET operation_result = sub.payload
            FROM (
                SELECT jsonb_build_object(
                           'outbound_call_id', oc.id,
                           'headers', oc.headers,
                           'body', oc.body
                       ) AS payload
                FROM outbound_calls oc
                WHERE oc.workflow_run_step_id = v_step.id
                ORDER BY oc.created_at DESC
                LIMIT 1
            ) sub
            WHERE wrs.id = v_step.id;
        END IF;
    ELSE
        UPDATE workflow_run_steps
        SET step_status = 'failed',
            operation_completed_at = now(),
            last_error = COALESCE(v_response_json->>'last_error', 'handler_failure'),
            operation_result = v_operation_result,
            updated_at = now()
        WHERE id = v_step.id;
    END IF;

    IF v_step_status = 'in_progress' AND v_handler_key = 'outbound_http' THEN
        v_policy_ctx := COALESCE(v_run.context, '{}'::jsonb);
        SELECT value
          INTO v_defaults
          FROM public.resolve_settings_row_from_context('workflow_defaults', v_policy_ctx)
         LIMIT 1;
        IF v_defaults IS NULL THEN
            v_defaults := public.resolve_settings('workflow_defaults', 'global', NULL);
        END IF;
        BEGIN
            v_inline_dispatch := NULLIF(v_defaults->>'inline_outbound_dispatch', '')::BOOLEAN;
        EXCEPTION
            WHEN others THEN
                v_inline_dispatch := NULL;
        END;
        IF v_inline_dispatch IS NULL THEN
            v_inline_dispatch := FALSE;
        END IF;

        IF v_inline_dispatch THEN
            PERFORM set_config('app.force_worker', 'outbound_worker', true);
            BEGIN
                PERFORM public.run_outbound_worker();
            EXCEPTION
                WHEN OTHERS THEN
                    v_inline_error := SQLERRM;
            END;
            PERFORM set_config('app.force_worker', '', true);

            IF v_inline_error IS NOT NULL THEN
                v_decision_payload := jsonb_build_object(
                    'status', 'inline_dispatch_failed',
                    'decision_point', 'workflow_inline_dispatch',
                    'decision_reason', v_inline_error,
                    'handler_key', v_handler_key,
                    'workflow_run_step_id', v_step.id
                );
                BEGIN
                    PERFORM record_workflow_decision(p_workflow_run_id, v_step.id, v_decision_payload);
                EXCEPTION
                    WHEN OTHERS THEN
                        NULL;
                END;
            END IF;
        END IF;
    END IF;

    IF v_step_status = 'failed' THEN
        UPDATE workflow_runs
        SET workflow_status = 'failed',
            failure_reason = COALESCE(v_response_json->>'last_error', 'handler_failure'),
            last_error = jsonb_build_object('error', COALESCE(v_response_json->>'last_error', 'handler_failure')),
            context = v_context,
            updated_at = now()
        WHERE id = p_workflow_run_id;

        v_decision_payload := jsonb_build_object(
            'status', v_step_status,
            'handler_key', v_handler_key,
            'handler_version', v_handler.handler_version,
            'operation_result', v_operation_result,
            'response', v_response_json,
            'workflow_run_step_id', v_step.id
        );
        v_decision_id := record_workflow_decision(p_workflow_run_id, v_step.id, v_decision_payload);
        UPDATE workflow_run_steps
        SET decision_log_id = v_decision_id,
            updated_at = now()
        WHERE id = v_step.id;

        RETURN jsonb_build_object(
            'workflow_run_id', p_workflow_run_id,
            'status', 'failed',
            'handler_key', v_handler_key,
            'error', COALESCE(v_response_json->>'last_error', 'handler_failure')
        );
    END IF;

    IF v_response_json->>'workflow_status' IS NOT NULL THEN
        IF v_response_json->>'workflow_status' = 'completed' THEN
            UPDATE workflow_runs
            SET workflow_status = 'completed',
                current_step_id = NULL,
                completed_at = COALESCE(completed_at, now()),
                context = v_context,
                updated_at = now()
            WHERE id = p_workflow_run_id;
        ELSE
            UPDATE workflow_runs
            SET workflow_status = v_response_json->>'workflow_status',
                context = v_context,
                updated_at = now()
            WHERE id = p_workflow_run_id;
        END IF;
    ELSE
        UPDATE workflow_runs
        SET context = v_context,
            updated_at = now()
        WHERE id = p_workflow_run_id;
    END IF;

    v_decision_payload := jsonb_build_object(
        'status', v_step_status,
        'handler_key', v_handler_key,
        'handler_version', v_handler.handler_version,
        'operation_result', v_operation_result,
        'response', v_response_json,
        'workflow_run_step_id', v_step.id
    );
    v_decision_id := record_workflow_decision(p_workflow_run_id, v_step.id, v_decision_payload);

    UPDATE workflow_run_steps
    SET decision_log_id = v_decision_id,
        updated_at = now()
    WHERE id = v_step.id;

    RETURN jsonb_build_object(
        'workflow_run_id', p_workflow_run_id,
        'step_id', v_step.id,
        'status', v_step_status,
        'handler_key', v_handler_key,
        'next_run_at', v_next_run_at
    );
EXCEPTION
    WHEN OTHERS THEN
        v_error := SQLERRM;

        IF v_step.id IS NOT NULL THEN
            UPDATE workflow_run_steps
            SET step_status = 'failed',
                last_error = v_error,
                updated_at = now()
            WHERE id = v_step.id;
        END IF;

        UPDATE workflow_runs
        SET workflow_status = 'failed',
            failure_reason = v_error,
            last_error = jsonb_build_object('error', v_error),
            updated_at = now()
        WHERE id = p_workflow_run_id;

        RETURN jsonb_build_object(
            'workflow_run_id', p_workflow_run_id,
            'status', 'failed',
            'error', v_error
        );

END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_set_workflow_template_status_v1(p_args jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_user_id UUID := auth.uid();
  v_org_id UUID := public.current_user_org_id();
  v_correlation_id TEXT := gen_random_uuid()::text;
  v_decision_id UUID := gen_random_uuid();
  v_template_id UUID := NULLIF(p_args->>'template_id', '')::uuid;
  v_target_status TEXT := lower(NULLIF(btrim(COALESCE(p_args->>'status', '')), ''));
  v_reason TEXT := NULLIF(btrim(COALESCE(p_args->>'reason', '')), '');
  v_before public.workflow_templates%ROWTYPE;
  v_template_org UUID;
BEGIN
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 requires authenticated user'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('workflows.write');

  IF v_template_id IS NULL THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 requires template_id'
      USING ERRCODE = '23502';
  END IF;
  IF v_target_status IS NULL OR v_target_status NOT IN ('draft', 'active', 'inactive', 'retired') THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 invalid status %', v_target_status
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_before
    FROM public.workflow_templates
   WHERE id = v_template_id
   FOR UPDATE;
  IF v_before.id IS NULL THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 workflow_template % not found', v_template_id
      USING ERRCODE = '23503';
  END IF;

  -- A shared template needs a platform user. Any other one needs a caller whose own scope contains it.
  v_template_org := CASE WHEN v_before.scope_type = 'tenant' THEN v_before.scope_id ELSE NULL END;
  IF NOT public.workflow_template_write_allowed_v1(v_before.scope_type, v_before.scope_id) THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 workflow_template % outside caller scope', v_template_id
      USING ERRCODE = '42501';
  END IF;

  IF 'active' IN (v_before.status, v_target_status) AND NOT public.active_workflow_change_allowed_v1(v_template_id) THEN
    RAISE EXCEPTION 'ui_set_workflow_template_status_v1 Capability denied: system.write to switch a workflow on or off'
      USING ERRCODE = '42501';
  END IF;

  -- Apply the status transition. published_at / retired_at are tracked on
  -- the canonical workflow_templates table (see 202510110005_communications.sql).
  UPDATE public.workflow_templates
     SET status = v_target_status,
         published_at = CASE
           WHEN v_target_status = 'active' AND published_at IS NULL THEN now()
           ELSE published_at
         END,
         retired_at = CASE
           WHEN v_target_status = 'retired' THEN now()
           ELSE retired_at
         END
   WHERE id = v_template_id;

  -- Audit ledger row.
  INSERT INTO public.workflow_template_status_changes (
    organization_id, workflow_template_id, prior_status, next_status,
    reason, changed_by, correlation_id, decision_log_id
  ) VALUES (
    COALESCE(v_template_org, v_org_id), v_template_id, v_before.status, v_target_status,
    v_reason, v_user_id, v_correlation_id, v_decision_id
  );

  -- Decision-log entry for the lifecycle transition.
  INSERT INTO public.decision_log (
    id, organization_id, decision_category, resource_type, resource_id,
    decision_point, decision_outcome, decision_inputs, performed_by_system, correlation_id
  ) VALUES (
    v_decision_id, COALESCE(v_template_org, v_org_id, '00000000-0000-0000-0000-000000000000'::uuid),
    'workflows.template_status', 'workflow_template', v_template_id,
    'ui_set_workflow_template_status_v1', v_target_status,
    jsonb_strip_nulls(jsonb_build_object(
      'prior_status', v_before.status,
      'next_status', v_target_status,
      'reason', v_reason
    )),
    'ui_set_workflow_template_status_v1', v_correlation_id::uuid
  );

  -- Surface the change to downstream observers via domain_events (when the
  -- template carries an org scope so the event is tenant-attributable).
  IF COALESCE(v_template_org, v_org_id) IS NOT NULL THEN
    INSERT INTO public.domain_events (
      organization_id, event_type, resource_type, resource_id, payload, correlation_id, status
    ) VALUES (
      COALESCE(v_template_org, v_org_id),
      'workflow_template.status_changed', 'workflow_template', v_template_id,
      jsonb_build_object(
        'prior_status', v_before.status,
        'next_status', v_target_status
      ),
      v_correlation_id::uuid, 'pending'
    );
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'workflow_template_id', v_template_id,
    'prior_status', v_before.status,
    'next_status', v_target_status,
    'correlation_id', v_correlation_id,
    'settings_resolution_id', v_decision_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.clone_workflow_template_service_v1(p_source_template_id uuid, p_target_scope_type text, p_target_scope_id uuid, p_name text DEFAULT NULL::text, p_metadata jsonb DEFAULT '{}'::jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope_type TEXT := public.normalize_scope_type_v1(p_target_scope_type, FALSE);
  v_source public.workflow_templates%ROWTYPE;
  v_target_id UUID := NULL;
  v_name TEXT;
  v_existing_steps INT := 0;
BEGIN
  IF p_source_template_id IS NULL THEN
    RAISE EXCEPTION 'clone_workflow_template_service_v1 requires source template id';
  END IF;

  SELECT *
    INTO v_source
    FROM public.workflow_templates wt
   WHERE wt.id = p_source_template_id
   LIMIT 1;

  IF v_source.id IS NULL THEN
    RAISE EXCEPTION 'clone_workflow_template_service_v1 source template not found: %', p_source_template_id;
  END IF;

  v_name := NULLIF(btrim(COALESCE(p_name, '')), '');
  IF v_name IS NULL THEN
    v_name := format(
      '%s__%s__%s',
      v_source.name,
      v_scope_type,
      COALESCE(replace(p_target_scope_id::text, '-', ''), 'global')
    );
  END IF;

  -- The copy is active from the start when its source is. The guards on both tables let this one workflow through.
  v_target_id := gen_random_uuid();
  PERFORM set_config('app.workflow_copy', COALESCE((SELECT t.id FROM public.workflow_templates t WHERE t.name = v_name), v_target_id)::text, TRUE);

  INSERT INTO public.workflow_templates (
    id,
    name,
    description,
    version,
    status,
    scope_type,
    scope_id,
    created_by,
    published_at,
    retired_at,
    notes,
    metadata
  )
  VALUES (
    v_target_id,
    v_name,
    v_source.description,
    v_source.version,
    v_source.status,
    v_scope_type,
    p_target_scope_id,
    NULL,
    v_source.published_at,
    NULL,
    COALESCE(v_source.notes, 'Cloned by workflow binding bootstrap'),
    public.jsonb_deep_merge(
      COALESCE(v_source.metadata, '{}'::jsonb),
      jsonb_strip_nulls(
        jsonb_build_object(
          'source_template_id', v_source.id,
          'source_template_name', v_source.name,
          'source_scope_type', v_source.scope_type,
          'source_scope_id', v_source.scope_id,
          'source_version', v_source.version
        )
      ) || COALESCE(p_metadata, '{}'::jsonb)
    )
  )
  ON CONFLICT (name) DO UPDATE
  SET
    description = EXCLUDED.description,
    status = EXCLUDED.status,
    scope_type = EXCLUDED.scope_type,
    scope_id = EXCLUDED.scope_id,
    notes = EXCLUDED.notes,
    metadata = EXCLUDED.metadata
  -- The name is predictable and unique across tenants. Never take over a template that another scope named first.
  WHERE workflow_templates.scope_type = EXCLUDED.scope_type
    AND workflow_templates.scope_id IS NOT DISTINCT FROM EXCLUDED.scope_id
  RETURNING id INTO v_target_id;

  IF v_target_id IS NULL THEN
    RAISE EXCEPTION 'clone_workflow_template_service_v1 template name % belongs to another scope', v_name
      USING ERRCODE = '42501';
  END IF;

  SELECT COUNT(*)
    INTO v_existing_steps
    FROM public.workflow_template_steps step
   WHERE step.workflow_template_id = v_target_id;

  IF v_existing_steps = 0 THEN
    INSERT INTO public.workflow_template_steps (
      workflow_template_id,
      sequence_order,
      operation_name,
      operation_settings_category,
      transition_condition,
      condition_jsonlogic,
      next_operation_name,
      next_operation_priority,
      next_operation_delay_seconds,
      manual_action_required,
      metadata,
      enabled,
      handler_key,
      handler_version
    )
    SELECT
      v_target_id,
      step.sequence_order,
      step.operation_name,
      step.operation_settings_category,
      step.transition_condition,
      step.condition_jsonlogic,
      step.next_operation_name,
      step.next_operation_priority,
      step.next_operation_delay_seconds,
      step.manual_action_required,
      step.metadata,
      step.enabled,
      step.handler_key,
      step.handler_version
    FROM public.workflow_template_steps step
    WHERE step.workflow_template_id = v_source.id
    ORDER BY step.sequence_order ASC;
  END IF;
  PERFORM set_config('app.workflow_copy', '', TRUE);

  RETURN v_target_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.ui_workflow_binding_clone_override_v1(p_binding_key text, p_stage_key text, p_scope_type text DEFAULT NULL::text, p_scope_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope RECORD;
  v_effective RECORD;
  v_policy JSONB;
  v_stage JSONB;
  v_target_template_id UUID := NULL;
  v_row RECORD;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'ui_workflow_binding_clone_override_v1 requires authenticated user';
  END IF;

  SELECT *
    INTO v_scope
    FROM public.resolve_settings_scope_context_v1(p_scope_type, p_scope_id)
   LIMIT 1;

  IF v_scope.scope_type = 'tenant'
     AND public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     AND public.is_platform_user() IS NOT TRUE THEN
    RAISE EXCEPTION 'ui_workflow_binding_clone_override_v1 scope_id outside caller scope'
      USING ERRCODE = '42501';
  END IF;

  PERFORM public.assert_capability_v1('workflow_runs.write', v_scope.scope_type, v_scope.scope_id);

  SELECT *
    INTO v_effective
    FROM public.resolve_workflow_binding_v1(p_binding_key, p_stage_key, jsonb_strip_nulls(
      jsonb_build_object(
        'organization_id', v_scope.organization_id,
        'client_id', v_scope.client_id,
        'sender_id', v_scope.sender_id
      )
    ))
   LIMIT 1;

  IF v_effective.binding_key IS NULL OR v_effective.workflow_template_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'binding_not_found'));
  END IF;

  -- For the whole organization the person needs what starting the workflow needs. An unchanged copy for one client or sender
  -- keeps working for that client or sender only.
  IF v_scope.scope_type NOT IN ('client', 'sender') THEN
    PERFORM public.assert_workflow_start_right_v1(v_effective.workflow_template_id, 'ui_workflow_binding_clone_override_v1');
  END IF;

  v_target_template_id := public.clone_workflow_template_service_v1(
    v_effective.workflow_template_id,
    v_scope.scope_type,
    v_scope.scope_id,
    NULL,
    jsonb_build_object(
      'binding_key', lower(btrim(p_binding_key)),
      'stage_key', lower(btrim(p_stage_key)),
      'cloned_for_scope_type', v_scope.scope_type,
      'cloned_for_scope_id', v_scope.scope_id
    )
  );

  v_policy := COALESCE(
    public.resolve_settings('workflow_binding_policy', v_scope.scope_type, v_scope.scope_id),
    public.workflow_binding_policy_default_v1()
  );
  v_stage := COALESCE(v_effective.stage_value, '{}'::jsonb);
  v_stage := public.jsonb_deep_merge(
    COALESCE(v_stage, '{}'::jsonb),
    jsonb_build_object(
      'enabled', TRUE,
      'workflow_template_id', v_target_template_id
    )
  );
  v_policy := public.workflow_binding_stage_set_v1(v_policy, p_binding_key, p_stage_key, v_stage);

  SELECT *
    INTO v_row
    FROM public.upsert_settings_value_v1(
      'workflow_binding_policy',
      v_scope.scope_type,
      v_scope.scope_id,
      v_policy,
      1,
      format('Workflow binding override clone for %s/%s', lower(btrim(p_binding_key)), lower(btrim(p_stage_key)))
    )
   LIMIT 1;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'scope_type', v_scope.scope_type,
    'scope_id', v_scope.scope_id,
    'workflow_template_id', v_target_template_id,
    'settings_id', v_row.settings_id,
    'settings_version_id', v_row.settings_version_id
  );
END;
$function$;

CREATE OR REPLACE FUNCTION api.progress_workflow_run_until_wait_v1(p_workflow_run_id uuid, p_operation_result jsonb DEFAULT '{}'::jsonb, p_budget_ms integer DEFAULT NULL::integer, p_max_steps integer DEFAULT NULL::integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_is_service BOOLEAN := public.request_role_is_service_v1();
  v_is_platform BOOLEAN := public.is_platform_user();
  v_context JSONB;
  v_template_scope_type TEXT;
  v_template_scope_id UUID;
  v_org_id UUID;
  v_client_id UUID;
  v_sender_id UUID;
  v_lineage_org_id UUID;
  v_lineage_client_id UUID;
  v_target_type TEXT;
  v_target_id UUID;
BEGIN
  SELECT wr.context, wt.scope_type, wt.scope_id
    INTO v_context, v_template_scope_type, v_template_scope_id
    FROM public.workflow_runs wr
    JOIN public.workflow_templates wt ON wt.id = wr.workflow_template_id
   WHERE wr.id = p_workflow_run_id
   FOR UPDATE OF wr;

  IF NOT FOUND AND NOT v_is_service THEN
    RAISE EXCEPTION 'workflow progress access denied' USING ERRCODE = '42501';
  END IF;

  IF NOT v_is_service THEN
    IF NOT public.workflow_template_scope_allowed(v_template_scope_type, v_template_scope_id) THEN
      RAISE EXCEPTION 'workflow progress access denied' USING ERRCODE = '42501';
    END IF;

    IF v_is_platform THEN
      IF COALESCE(p_operation_result, '{}'::JSONB) = '{}'::JSONB THEN
        PERFORM public.assert_capability_v1(
          'workflow_runs.read',
          public.get_root_scope_type_key_v1(),
          NULL
        );
      ELSE
        PERFORM public.assert_capability_v1(
          'workflow_runs.write',
          public.get_root_scope_type_key_v1(),
          NULL
        );
      END IF;
    ELSE
      IF v_context IS NULL OR jsonb_typeof(v_context) <> 'object' THEN
        RAISE EXCEPTION 'workflow progress access denied' USING ERRCODE = '42501';
      END IF;

      BEGIN
      v_org_id := NULLIF(v_context->>'organization_id', '')::UUID;
      v_client_id := NULLIF(v_context->>'client_id', '')::UUID;
      v_sender_id := NULLIF(v_context->>'sender_id', '')::UUID;
    EXCEPTION
      WHEN invalid_text_representation THEN
        RAISE EXCEPTION 'workflow progress access denied' USING ERRCODE = '42501';
    END;

    IF v_sender_id IS NOT NULL THEN
      SELECT s.client_id, c.organization_id
        INTO v_lineage_client_id, v_lineage_org_id
        FROM public.senders s
        JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = v_sender_id;

      IF NOT FOUND
         OR (v_client_id IS NOT NULL AND v_client_id IS DISTINCT FROM v_lineage_client_id)
         OR (v_org_id IS NOT NULL AND v_org_id IS DISTINCT FROM v_lineage_org_id) THEN
        RAISE EXCEPTION 'workflow progress access denied' USING ERRCODE = '42501';
      END IF;

      v_client_id := v_lineage_client_id;
      v_org_id := v_lineage_org_id;
    ELSIF v_client_id IS NOT NULL THEN
      SELECT c.organization_id
        INTO v_lineage_org_id
        FROM public.clients c
       WHERE c.id = v_client_id;

      IF NOT FOUND
         OR (v_org_id IS NOT NULL AND v_org_id IS DISTINCT FROM v_lineage_org_id) THEN
        RAISE EXCEPTION 'workflow progress access denied' USING ERRCODE = '42501';
      END IF;

      v_org_id := v_lineage_org_id;
    ELSIF v_org_id IS NOT NULL THEN
      PERFORM 1
        FROM public.organizations o
       WHERE o.id = v_org_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'workflow progress access denied' USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'workflow progress access denied' USING ERRCODE = '42501';
    END IF;

    IF v_sender_id IS NOT NULL THEN
      v_target_type := 'sender';
      v_target_id := v_sender_id;
    ELSIF v_client_id IS NOT NULL THEN
      v_target_type := 'client';
      v_target_id := v_client_id;
    ELSE
      v_target_type := 'tenant';
      v_target_id := v_org_id;
    END IF;

    IF NOT public.workflow_template_scope_allowed(v_target_type, v_target_id) THEN
      RAISE EXCEPTION 'workflow progress access denied' USING ERRCODE = '42501';
    END IF;

      IF COALESCE(p_operation_result, '{}'::JSONB) = '{}'::JSONB THEN
        PERFORM public.assert_capability_v1('workflow_runs.read', v_target_type, v_target_id);
      ELSE
        PERFORM public.assert_capability_v1('workflow_runs.write', v_target_type, v_target_id);
      END IF;
    END IF;
  END IF;

  -- A result moves the run on in place of its step, so whoever gives one needs what starting the workflow needs.
  IF NOT v_is_service AND NOT v_is_platform AND COALESCE(p_operation_result, '{}'::jsonb) <> '{}'::jsonb THEN
    PERFORM public.assert_workflow_start_right_v1((SELECT wr.workflow_template_id FROM public.workflow_runs wr WHERE wr.id = p_workflow_run_id), 'progress_workflow_run_until_wait_v1');
  END IF;

  RETURN public.progress_workflow_run_until_wait_v1(
    p_workflow_run_id,
    p_operation_result,
    p_budget_ms,
    p_max_steps
  );
END;
$function$;

-- Whether the signed-in person may activate a workflow and change an active one. A copy that the internal copy function makes
-- is active from the start; whoever calls that function has asked for the permission.
CREATE FUNCTION public.active_workflow_change_allowed_v1(p_workflow_template_id UUID)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'extensions', 'pg_temp' AS $$
  SELECT public.request_role_is_service_v1() OR public.is_platform_user()
      OR (COALESCE(public.current_user_scope_type() = 'tenant', FALSE) AND public.user_has_capability_v1('system.write'))
      OR current_setting('app.workflow_copy', TRUE) = p_workflow_template_id::text;
$$;

-- Why the signed-in person may not have this step in a workflow, or NULL. It needs the direct permission; a client or sender
-- has only the steps that touch no record.
CREATE FUNCTION public.workflow_step_edit_refusal_v1(p_handler_key TEXT)
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO 'public', 'extensions', 'pg_temp' AS $$
  SELECT CASE
    WHEN COALESCE(r.own_level, FALSE) OR public.is_platform_user() THEN NULL
    WHEN COALESCE(public.current_user_scope_type() = 'tenant', FALSE) IS NOT TRUE THEN format('workflow_step_not_allowed: a client or sender cannot use the step %s', p_handler_key)
    WHEN NOT public.user_has_capability_v1(COALESCE(r.permission, 'system.write')) THEN format('Capability denied: %s for the step %s', COALESCE(r.permission, 'system.write'), p_handler_key)
  END
  FROM (SELECT 1) one LEFT JOIN public.workflow_step_rights_v1() r ON r.handler_key = p_handler_key;
$$;

-- The guard on the steps, on every way into the table. The steps of an active workflow change what it does at once, so
-- changing them needs the permission to activate it. Adding, changing or moving a step needs the permission of the step.
-- Switching one off or removing it needs none. The internal copy function is let through; its caller has asked.
CREATE FUNCTION public.guard_active_workflow_steps_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'extensions', 'pg_temp' AS $$
DECLARE
  v_refusal TEXT;
BEGIN
  IF public.signed_in_person_v1() IS NULL OR public.request_role_is_service_v1() THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF EXISTS (SELECT 1 FROM public.workflow_templates t
              WHERE t.id IN (CASE WHEN TG_OP <> 'INSERT' THEN OLD.workflow_template_id END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.workflow_template_id END)
                AND t.status = 'active' AND NOT public.active_workflow_change_allowed_v1(t.id)) THEN
    RAISE EXCEPTION 'Capability denied: system.write to change the steps of an active workflow' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF NEW.enabled IS NOT FALSE AND current_setting('app.workflow_copy', TRUE) IS DISTINCT FROM NEW.workflow_template_id::text THEN
    v_refusal := public.workflow_step_edit_refusal_v1(NEW.handler_key);
    IF v_refusal IS NOT NULL THEN
      RAISE EXCEPTION '%', v_refusal USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_guard_active_workflow_steps_v1 BEFORE INSERT OR UPDATE OR DELETE ON public.workflow_template_steps
  FOR EACH ROW EXECUTE FUNCTION public.guard_active_workflow_steps_v1();

-- Switching a workflow on or off needs the same, on every way into the table. Switching it on answers for all its steps.
CREATE FUNCTION public.guard_workflow_activation_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'extensions', 'pg_temp' AS $$
DECLARE
  v_refusal TEXT;
BEGIN
  IF public.signed_in_person_v1() IS NULL OR public.request_role_is_service_v1() THEN
    RETURN NEW;
  END IF;
  IF NOT public.active_workflow_change_allowed_v1(NEW.id) THEN
    RAISE EXCEPTION 'Capability denied: system.write to switch a workflow on or off' USING ERRCODE = '42501';
  END IF;
  IF NEW.status = 'active' THEN
    SELECT public.workflow_step_edit_refusal_v1(s.handler_key) INTO v_refusal FROM public.workflow_template_steps s
     WHERE s.workflow_template_id = NEW.id AND s.enabled IS NOT FALSE AND public.workflow_step_edit_refusal_v1(s.handler_key) IS NOT NULL ORDER BY s.sequence_order LIMIT 1;
    IF v_refusal IS NOT NULL THEN
      RAISE EXCEPTION '%', v_refusal USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_guard_workflow_activation_v1 BEFORE UPDATE OF status ON public.workflow_templates
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status AND (NEW.status = 'active' OR OLD.status = 'active')) EXECUTE FUNCTION public.guard_workflow_activation_v1();
CREATE TRIGGER trg_guard_new_active_workflow_v1 BEFORE INSERT ON public.workflow_templates
  FOR EACH ROW WHEN (NEW.status = 'active') EXECUTE FUNCTION public.guard_workflow_activation_v1();

-- A schedule or a follow-up starts a workflow later without the person, so the person is asked when setting it up.
CREATE FUNCTION public.guard_workflow_start_rule_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public', 'extensions', 'pg_temp' AS $$
DECLARE
  v_column TEXT := TG_ARGV[0];
  v_refusal TEXT;
BEGIN
  IF public.request_role_is_service_v1() OR public.signed_in_person_v1() IS NULL OR NEW.enabled IS FALSE THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.enabled IS NOT FALSE AND to_jsonb(OLD)->>v_column IS NOT DISTINCT FROM to_jsonb(NEW)->>v_column
       AND (OLD.context_patch, OLD.scope_type, OLD.scope_id) IS NOT DISTINCT FROM (NEW.context_patch, NEW.scope_type, NEW.scope_id) THEN
      RETURN NEW;
    END IF;
  END IF;
  PERFORM public.assert_workflow_start_right_v1((to_jsonb(NEW)->>v_column)::uuid, TG_TABLE_NAME);
  IF NEW.scope_type IN ('client', 'sender') THEN
    v_refusal := public.workflow_own_input_refusal_v1(NEW.context_patch,
      CASE NEW.scope_type WHEN 'client' THEN NEW.scope_id ELSE (SELECT s.client_id FROM public.senders s WHERE s.id = NEW.scope_id) END,
      CASE NEW.scope_type WHEN 'sender' THEN NEW.scope_id END);
    IF v_refusal IS NOT NULL THEN
      RAISE EXCEPTION '%', v_refusal USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_guard_workflow_start_rule_v1 BEFORE INSERT OR UPDATE ON public.workflow_schedule_triggers
  FOR EACH ROW EXECUTE FUNCTION public.guard_workflow_start_rule_v1('workflow_template_id');
CREATE TRIGGER trg_guard_workflow_start_rule_v1 BEFORE INSERT OR UPDATE ON public.workflow_run_triggers
  FOR EACH ROW EXECUTE FUNCTION public.guard_workflow_start_rule_v1('target_workflow_template_id');

REVOKE ALL ON FUNCTION public.workflow_step_rights_v1(), public.assert_workflow_start_right_v1(UUID, TEXT), public.workflow_step_refusal_v1(UUID, TEXT), public.signed_in_person_v1(), public.workflow_steps_content_v1(UUID), public.workflow_unchanged_v1(UUID), public.workflow_step_edit_refusal_v1(TEXT), public.workflow_own_input_refusal_v1(JSONB, UUID, UUID),
  public.workflow_run_own_level_v1(UUID), public.workflow_step_context_v1(UUID, TEXT, JSONB), public.active_workflow_change_allowed_v1(UUID),
  public.guard_active_workflow_steps_v1(), public.guard_workflow_activation_v1(), public.guard_workflow_start_rule_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.workflow_step_rights_v1(), public.assert_workflow_start_right_v1(UUID, TEXT), public.workflow_step_refusal_v1(UUID, TEXT), public.signed_in_person_v1(), public.workflow_steps_content_v1(UUID), public.workflow_unchanged_v1(UUID), public.workflow_step_edit_refusal_v1(TEXT), public.workflow_own_input_refusal_v1(JSONB, UUID, UUID), public.workflow_run_own_level_v1(UUID),
  public.workflow_step_context_v1(UUID, TEXT, JSONB), public.active_workflow_change_allowed_v1(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.guard_active_workflow_steps_v1(), public.guard_workflow_activation_v1(), public.guard_workflow_start_rule_v1() TO ui_rpc_executor;

-- The sealed list of what ui_rpc_executor may do names the trigger functions granted above.
DO $receipt$
DECLARE
  v_seal text := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_added jsonb;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(jsonb_build_object('object_kind', 'function', 'object_id', signature::regprocedure::oid,
      'privilege', 'EXECUTE', 'column_name', NULL) ORDER BY signature::regprocedure::oid)
    INTO v_added
    FROM unnest(ARRAY['public.guard_active_workflow_steps_v1()', 'public.guard_workflow_activation_v1()', 'public.guard_workflow_start_rule_v1()']) signature;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('workflow_step_rights_v1', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for the workflow step rights';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
