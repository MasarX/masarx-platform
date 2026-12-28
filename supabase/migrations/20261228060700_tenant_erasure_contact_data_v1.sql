-- Erasing an organization also reaches the contact data that it left behind until now:
--
--   * run_alert_dispatch_worker names the organization of the alert in the call that it queues. A call that names none gets
--     a workflow run without an organization, and tenant_erase_batch_v1 finds such older runs through their alert or shipment.
--     Each alert also gets a run of its own. Until now, all calls of one pass joined the run of the first one;
--   * tenant_erase_batch_v1 has steps for confirmed phone numbers and codes, saved views, vehicles and compliance notes of
--     drivers, route plans, import and test results, contact settings, provider credentials and marketplace evidence, and
--     for the audit rows of sessions, call attempts and settings;
--   * each step changes only rows of the organization, also where two organizations have a row with the same id;
--   * a connection of a disabled provider no longer stops the erasure;
--   * reasons and notes that staff typed get a neutral mark. Status, times and actor ids stay;
--   * jsonb_without_samples_v1 takes the pasted samples out of plugin versions and mappings. Their configuration stays;
--   * triggers and steps of its own workflow templates lose the fixed values that they pass on;
--   * jsonb_without_personal_data_v1, which only the erasure uses, also drops recipients, contacts, message texts, reasons,
--     titles and network addresses.
--
-- Refused requests to the webhook and gateway intake are kept for 90 days, as the retention schedule says for logs. The table
-- stays append-only: a row cannot change, and only a row older than that can be deleted.
--
-- Function bodies start from the live definitions. No signature, owner or grant changes, so the prior release keeps working.
-- An erasure that is not finished starts its steps again, because their numbers change. A repeated step finds nothing to do.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.run_alert_dispatch_worker()
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_throttle RECORD;
  v_context UUID;
  v_items_processed INT := 0;
  v_error_occurred BOOLEAN := FALSE;

  v_trigger RECORD;
  v_rule RECORD;

  v_policy JSONB;
  v_enabled BOOLEAN := FALSE;
  v_min_severity TEXT;
  v_min_rank INT := 0;
  v_alert_rank INT := 0;

  v_channels JSONB;
  v_channel TEXT;
  v_channel_cfg JSONB;

  v_to_raw TEXT;
  v_to_normalization TEXT;
  v_to TEXT;
  v_message_prefix TEXT;
  v_message TEXT;

  v_provider_id UUID;
  v_provider_name TEXT;
  v_operation_name TEXT;
  v_operation_template_id UUID;
  v_priority INT;
  v_max_retries INT;

  v_corr UUID;
  v_outbound_id UUID;
  v_dispatch_decision_id UUID;

  v_enqueued JSONB := '{}'::jsonb;
  v_skipped JSONB := '{}'::jsonb;
BEGIN
  SELECT * INTO v_throttle FROM public.check_throttle('alert_dispatch_worker');
  IF NOT v_throttle.should_run THEN
    RETURN json_build_object('status', 'throttled', 'reason', v_throttle.reason);
  END IF;

  v_context := public.create_request_context('alert_dispatch_worker');

  FOR v_trigger IN
    SELECT *
    FROM public.alert_triggers
    WHERE notified_at IS NULL
    ORDER BY "timestamp" ASC
    LIMIT v_throttle.batch_size
    FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      SELECT *
      INTO v_rule
      FROM public.alert_rules
      WHERE id = v_trigger.alert_rule_id
      LIMIT 1;

      v_channels := COALESCE(v_rule.alert_channels, v_trigger.context->'alert_channels', '[]'::jsonb);
      IF jsonb_typeof(v_channels) <> 'array' THEN
        v_channels := '[]'::jsonb;
      END IF;

      -- Correlation from trigger context (preferred) otherwise NULL.
      v_corr := NULL;
      IF v_trigger.context ? 'correlation_id'
        AND (v_trigger.context->>'correlation_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN
        v_corr := (v_trigger.context->>'correlation_id')::uuid;
      END IF;

      -- Resolve tenant/global on-call policy for this organization.
      v_policy := public.resolve_settings('ops_oncall_alerting', 'tenant', v_trigger.organization_id);
      v_enabled := FALSE;
      BEGIN
        v_enabled := COALESCE((v_policy->>'enabled')::BOOLEAN, FALSE);
      EXCEPTION WHEN OTHERS THEN
        v_enabled := FALSE;
      END;

      IF NOT v_enabled THEN
        v_skipped := v_skipped || jsonb_build_object('policy', jsonb_build_object('reason', 'disabled'));
        UPDATE public.alert_triggers
        SET
          notified_at = now(),
          context = jsonb_strip_nulls(COALESCE(context, '{}'::jsonb) || jsonb_build_object(
            'dispatch', jsonb_build_object(
              'status', 'suppressed',
              'reason', 'policy_disabled',
              'worker_correlation_id', v_context,
              'processed_at', now()
            )
          ))
        WHERE id = v_trigger.id;
        v_items_processed := v_items_processed + 1;
        CONTINUE;
      END IF;

      v_min_severity := LOWER(COALESCE(NULLIF(v_policy->>'min_severity', ''), 'warning'));
      v_min_rank := CASE v_min_severity
        WHEN 'info' THEN 10
        WHEN 'warning' THEN 20
        WHEN 'error' THEN 30
        WHEN 'critical' THEN 40
        ELSE 20
      END;
      v_alert_rank := CASE LOWER(COALESCE(v_trigger.severity, ''))
        WHEN 'info' THEN 10
        WHEN 'warning' THEN 20
        WHEN 'error' THEN 30
        WHEN 'critical' THEN 40
        ELSE 0
      END;

      IF v_alert_rank < v_min_rank THEN
        UPDATE public.alert_triggers
        SET
          notified_at = now(),
          context = jsonb_strip_nulls(COALESCE(context, '{}'::jsonb) || jsonb_build_object(
            'dispatch', jsonb_build_object(
              'status', 'suppressed',
              'reason', 'below_min_severity',
              'min_severity', v_min_severity,
              'worker_correlation_id', v_context,
              'processed_at', now()
            )
          ))
        WHERE id = v_trigger.id;
        v_items_processed := v_items_processed + 1;
        CONTINUE;
      END IF;

      v_enqueued := '{}'::jsonb;
      v_skipped := '{}'::jsonb;

      FOR v_channel IN
        SELECT LOWER(value)
        FROM jsonb_array_elements_text(v_channels) a(value)
      LOOP
        v_channel_cfg := COALESCE(v_policy->'channels'->v_channel, v_policy->v_channel, '{}'::jsonb);
        IF jsonb_typeof(v_channel_cfg) <> 'object' THEN
          v_channel_cfg := '{}'::jsonb;
        END IF;

        -- If no config exists for this channel, record skip (no delivery path).
        IF v_channel_cfg = '{}'::jsonb THEN
          v_skipped := v_skipped || jsonb_build_object(v_channel, jsonb_build_object('reason', 'missing_channel_config'));
          CONTINUE;
        END IF;

        BEGIN
          IF COALESCE((v_channel_cfg->>'enabled')::BOOLEAN, TRUE) = FALSE THEN
            v_skipped := v_skipped || jsonb_build_object(v_channel, jsonb_build_object('reason', 'channel_disabled'));
            CONTINUE;
          END IF;
        EXCEPTION WHEN OTHERS THEN
          -- Treat invalid enabled flag as enabled.
        END;

        v_to_raw := COALESCE(NULLIF(v_channel_cfg->>'to', ''), NULLIF(v_channel_cfg->>'to_phone', ''));
        v_to_normalization := COALESCE(NULLIF(v_channel_cfg->>'to_normalization', ''), 'none');
        v_to := public.normalize_delivery_destination(v_to_raw, v_to_normalization);
        IF v_to IS NULL THEN
          v_skipped := v_skipped || jsonb_build_object(v_channel, jsonb_build_object('reason', 'missing_destination'));
          CONTINUE;
        END IF;

        v_provider_id := NULL;
        IF v_channel_cfg ? 'provider_id'
          AND (v_channel_cfg->>'provider_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN
          v_provider_id := (v_channel_cfg->>'provider_id')::uuid;
        ELSE
          v_provider_name := NULLIF(v_channel_cfg->>'provider_name', '');
          IF v_provider_name IS NOT NULL THEN
            SELECT id
            INTO v_provider_id
            FROM public.providers
            WHERE organization_id = v_trigger.organization_id
              AND name = v_provider_name
            ORDER BY created_at DESC
            LIMIT 1;
          END IF;
        END IF;

        IF v_provider_id IS NULL THEN
          v_skipped := v_skipped || jsonb_build_object(v_channel, jsonb_build_object('reason', 'provider_not_resolved'));
          CONTINUE;
        END IF;

        IF NOT EXISTS (
          SELECT 1
          FROM public.providers p
          WHERE p.id = v_provider_id
            AND p.organization_id = v_trigger.organization_id
        ) THEN
          v_skipped := v_skipped || jsonb_build_object(v_channel, jsonb_build_object('reason', 'provider_not_in_org'));
          CONTINUE;
        END IF;

        v_operation_name := NULLIF(v_channel_cfg->>'operation_name', '');
        IF v_operation_name IS NULL THEN
          v_skipped := v_skipped || jsonb_build_object(v_channel, jsonb_build_object('reason', 'missing_operation_name'));
          CONTINUE;
        END IF;

        SELECT id
        INTO v_operation_template_id
        FROM public.operation_templates
        WHERE provider_id = v_provider_id
          AND operation_name = v_operation_name
        ORDER BY updated_at DESC
        LIMIT 1;

        IF v_operation_template_id IS NULL THEN
          v_skipped := v_skipped || jsonb_build_object(v_channel, jsonb_build_object('reason', 'operation_template_not_found', 'operation_name', v_operation_name));
          CONTINUE;
        END IF;

        BEGIN
          v_priority := COALESCE(NULLIF(v_channel_cfg->>'priority', '')::INT, 90);
        EXCEPTION WHEN OTHERS THEN
          v_priority := 90;
        END;
        BEGIN
          v_max_retries := COALESCE(NULLIF(v_channel_cfg->>'max_retries', '')::INT, 3);
        EXCEPTION WHEN OTHERS THEN
          v_max_retries := 3;
        END;

        v_message_prefix := COALESCE(NULLIF(v_channel_cfg->>'message_prefix', ''), '[ALERT]');
        v_message := format(
          '%s %s: %s (trigger=%s corr=%s)',
          v_message_prefix,
          COALESCE(NULLIF(v_rule.rule_name, ''), COALESCE(v_trigger.alert_rule_id::text, 'alert')),
          COALESCE(v_trigger.message, ''),
          v_trigger.id::text,
          COALESCE(v_corr::text, v_context::text)
        );

        -- Each call gets a run of its own. Without this it would join the run of the alert before it, of any organization.
        PERFORM set_config('app.workflow_run_id', '', TRUE), set_config('app.workflow_run_step_id', '', TRUE);
        v_outbound_id := public.enqueue_outbound_call_from_operation_template_v1(
          p_operation_template_id := v_operation_template_id,
          p_payload := jsonb_build_object('to', v_to, 'message', v_message),
          p_job_context := jsonb_strip_nulls(jsonb_build_object(
            'source', 'alert_dispatch_worker',
            'organization_id', v_trigger.organization_id,
            'channel', v_channel,
            'to', v_to,
            'alert_trigger_id', v_trigger.id,
            'alert_rule_id', v_trigger.alert_rule_id,
            'severity', v_trigger.severity
          )),
          p_correlation_id := v_corr,
          p_priority := v_priority,
          p_max_retries := v_max_retries,
          p_override_url := NULL
        );

        v_dispatch_decision_id := public.log_decision(
          p_organization_id := v_trigger.organization_id,
          p_decision_category := 'alert_dispatch',
          p_resource_type := 'alert_trigger',
          p_resource_id := v_trigger.id,
          p_decision_point := 'enqueue_channel',
          p_decision_outcome := 'enqueued',
          p_performed_by_system := 'alert_dispatch_worker',
          p_correlation_id := COALESCE(v_corr, v_context),
          p_decision_inputs := jsonb_build_object(
            'channel', v_channel,
            'to', v_to,
            'outbound_call_id', v_outbound_id,
            'operation_template_id', v_operation_template_id
          ),
          p_decision_reason := 'Enqueued on-call alert delivery'
        );

        v_enqueued := v_enqueued || jsonb_build_object(v_channel, jsonb_build_object(
          'outbound_call_id', v_outbound_id,
          'decision_log_id', v_dispatch_decision_id
        ));
      END LOOP;

      UPDATE public.alert_triggers
      SET
        notified_at = now(),
        context = jsonb_strip_nulls(COALESCE(context, '{}'::jsonb) || jsonb_build_object(
          'dispatch', jsonb_build_object(
            'status', CASE WHEN v_enqueued = '{}'::jsonb THEN 'skipped' ELSE 'enqueued' END,
            'processed_at', now(),
            'worker_correlation_id', v_context,
            'channels', v_enqueued,
            'skipped', v_skipped
          )
        ))
      WHERE id = v_trigger.id;

      v_items_processed := v_items_processed + 1;
    EXCEPTION WHEN OTHERS THEN
      v_error_occurred := TRUE;
      PERFORM public.log_decision(
        p_organization_id := v_trigger.organization_id,
        p_decision_category := 'alert_dispatch',
        p_resource_type := 'alert_trigger',
        p_resource_id := v_trigger.id,
        p_decision_point := 'dispatch_trigger',
        p_decision_outcome := 'error',
        p_performed_by_system := 'alert_dispatch_worker',
        p_correlation_id := COALESCE(v_corr, v_context),
        p_decision_inputs := jsonb_build_object('error', SQLERRM),
        p_decision_reason := SQLERRM
      );

      UPDATE public.alert_triggers
      SET
        notified_at = now(),
        context = jsonb_strip_nulls(COALESCE(context, '{}'::jsonb) || jsonb_build_object(
          'dispatch', jsonb_build_object(
            'status', 'error',
            'processed_at', now(),
            'worker_correlation_id', v_context,
            'error', SQLERRM
          )
        ))
      WHERE id = v_trigger.id;
    END;
  END LOOP;

  PERFORM public.complete_request_context(v_context, v_error_occurred, v_items_processed);
  PERFORM public.update_cron_config('alert_dispatch_worker');

  RETURN json_build_object(
    'status', 'completed',
    'items_processed', v_items_processed,
    'error_occurred', v_error_occurred
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.jsonb_without_personal_data_v1(p_value jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
BEGIN
  RETURN CASE jsonb_typeof(p_value)
    WHEN 'object' THEN (
      SELECT COALESCE(jsonb_object_agg(e.key, public.jsonb_without_personal_data_v1(e.value)), '{}'::jsonb)
      FROM jsonb_each(p_value) e
      WHERE lower(e.key) !~ '(name|phone|mobile|email|address|district|line1|line2|raw_input|building|short_code|postal|direction|note|comment|summary|message|instruction|identity|national|signature|geostamp|coordinate|latitude|longitude|^lat$|^lng$|^lon$|location|contacts|^contact$|(^|_)recipients?$|^to$|^cc$|^body$|^text$|^subject$|^ip$|user_agent|reason|title|description)')
    WHEN 'array' THEN (
      SELECT COALESCE(jsonb_agg(public.jsonb_without_personal_data_v1(e.value) ORDER BY e.position), '[]'::jsonb)
      FROM jsonb_array_elements(p_value) WITH ORDINALITY e(value, position))
    ELSE p_value END;
END;
$function$;

CREATE FUNCTION public.jsonb_without_samples_v1(p_value jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
BEGIN
  RETURN CASE jsonb_typeof(p_value)
    WHEN 'object' THEN (
      SELECT COALESCE(jsonb_object_agg(e.key, public.jsonb_without_samples_v1(e.value)), '{}'::jsonb)
      FROM jsonb_each(p_value) e
      WHERE e.key NOT IN ('sample', 'samples', 'sample_payload', 'sample_value', 'sample_rows', 'body_sample', 'example', 'examples',
        'coerced_preview', 'original_value', 'converted_value', 'query_string'))
    WHEN 'array' THEN (
      SELECT COALESCE(jsonb_agg(public.jsonb_without_samples_v1(e.value) ORDER BY e.position), '[]'::jsonb)
      FROM jsonb_array_elements(p_value) WITH ORDINALITY e(value, position))
    ELSE p_value END;
END;
$function$;
REVOKE ALL ON FUNCTION public.jsonb_without_samples_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
COMMENT ON FUNCTION public.jsonb_without_samples_v1(jsonb) IS
  'A plugin or mapping configuration without the sample values that it was made from. Only the erasure of an organization uses it.';

CREATE OR REPLACE FUNCTION public.tenant_erase_batch_v1(p_organization_id uuid, p_batch integer DEFAULT 500)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_started timestamptz := clock_timestamp();
  v_state public.organization_lifecycle;
  v_step text[];
  v_count integer;
  v_last uuid;
  -- Table, the rows of organization $1, and the new values, or DELETE. ALL in front does every
  -- row at once, for tables without a uuid id.
  v_steps constant text[][] := ARRAY[
    -- Sign-in accounts first, so no one can sign in while the rest runs.
    ['auth.users', 't.id IN (SELECT u.id FROM public.users u WHERE u.organization_id = $1)', 'DELETE'],
    ['public.users', 't.organization_id = $1',
      $$email = 'erased-' || t.id || '@erased.invalid', full_name = 'Erased user', status = 'suspended'$$],
    -- +999 is not assigned to any country. The digits keep the numbers different within a client.
    ['public.recipients', 't.organization_id = $1',
      $$name = 'Erased', email = NULL, external_id = NULL, phone_validation_message = NULL, communication_preferences = NULL,
        phone_number = '+999' || lpad((('x' || substr(md5(t.id::text), 1, 10))::bit(40)::bigint % 100000000000)::text, 11, '0')$$],
    ['public.user_account_preferences', 't.user_id IN (SELECT u.id FROM public.users u WHERE u.organization_id = $1)', 'ALL DELETE'],
    ['public.user_phone_codes', 't.organization_id = $1', 'DELETE'],
    ['public.ui_saved_views', 't.organization_id = $1', 'DELETE'],
    ['public.recipient_channel_sessions', 't.recipient_id IN (SELECT r.id FROM public.recipients r WHERE r.organization_id = $1)', 'ALL DELETE'],
    ['public.address_versions', 't.organization_id = $1', 'DELETE'],
    ['public.addresses', 't.organization_id = $1',
      $$raw_input = 'Erased', normalized_line1 = NULL, normalized_line2 = NULL, line1 = NULL, line2 = NULL, district = NULL,
        postal_code = NULL, building_number = NULL, additional_directions = NULL, sa_short_code = NULL, coordinates = NULL$$],
    ['public.geocodes', 't.organization_id = $1', 'DELETE'],
    ['public.shipments', 't.organization_id = $1',
      'special_instructions = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.shipment_boxes', 't.organization_id = $1', 'contents_description = NULL'],
    ['public.shipment_reference_numbers', 't.organization_id = $1', 'metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.shipment_actions', 't.organization_id = $1',
      $$notes = NULL, coordinates = NULL, action_data = public.jsonb_without_personal_data_v1(t.action_data),
        root_cause = CASE WHEN t.root_cause IS NOT NULL THEN 'Erased' END,
        resolution = CASE WHEN t.resolution IS NOT NULL THEN 'Erased' END$$],
    ['public.scan_events', 't.organization_id = $1',
      $$device_id = NULL, coordinates = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata),
        correction_reason = CASE WHEN t.correction_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.location_pings', 't.organization_id = $1', 'DELETE'],
    ['public.mobile_attestation_events', 't.organization_id = $1', 'DELETE'],
    ['public.mobile_attestation_challenges', 't.organization_id = $1', 'DELETE'],
    ['public.user_devices', 't.organization_id = $1', 'DELETE'],
    -- Proof of delivery, tracking links and labels. Their files are already gone.
    ['public.contactless_pod_submissions', 't.organization_id = $1', 'DELETE'],
    ['public.public_tracking_access_events', 't.organization_id = $1', 'DELETE'],
    ['public.public_tracking_live_cells', 't.client_id IN (SELECT c.id FROM public.clients c WHERE c.organization_id = $1)', 'ALL DELETE'],
    ['public.tracking_sessions', 't.organization_id = $1', 'DELETE'],
    ['public.labels', 't.organization_id = $1',
      'metadata = public.jsonb_without_personal_data_v1(t.metadata), renderer_metadata = public.jsonb_without_personal_data_v1(t.renderer_metadata)'],
    -- Labels of branches and locations, in label_artifacts, hold no personal data and cannot change.
    ['public.label_versions', 't.organization_id = $1 AND t.label_artifact_id IS NULL',
      $$metadata = public.jsonb_without_personal_data_v1(t.metadata), renderer_metadata = public.jsonb_without_personal_data_v1(t.renderer_metadata),
        reprint_reason = CASE WHEN t.reprint_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.label_jobs', 't.organization_id = $1',
      $$target_metadata = public.jsonb_without_personal_data_v1(t.target_metadata), renderer_metadata = public.jsonb_without_personal_data_v1(t.renderer_metadata),
        reprint_reason = CASE WHEN t.reprint_reason IS NOT NULL THEN 'Erased' END,
        error_reason = CASE WHEN t.error_reason IS NOT NULL THEN 'Erased' END,
        retry_state = public.jsonb_without_personal_data_v1(t.retry_state)$$],
    ['public.label_design_drafts', 't.organization_id = $1',
      $$archive_reason = CASE WHEN t.archive_reason IS NOT NULL THEN 'Erased' END$$],
    -- Drivers: documents, health declarations and field reports.
    ['public.driver_documents', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_kyc_docs', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_vehicles', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_vehicle_photos', 't.organization_id = $1', 'DELETE'],
    ['public.vehicle_documents', 't.organization_id = $1', 'metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.driver_compliance_events', 't.organization_id = $1', 'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.driver_application_document_attempts', $$t.request_id IN (SELECT q.id FROM public.marketplace_participant_requests q
      WHERE COALESCE(q.approved_organization_id, q.requested_organization_id) = $1)$$, 'DELETE'],
    ['public.fieldops_v2_pre_shift_passes', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_cleaning_checks', 't.organization_id = $1', 'DELETE'],
    ['public.fieldops_v2_incidents', 't.organization_id = $1',
      'statement = NULL, photo_storage_path = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.driver_profiles', 't.organization_id = $1', 'metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.driver_hours_of_service', 't.organization_id = $1', 'notes = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.vehicle_events', 't.organization_id = $1', 'notes = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    -- Accepted evidence of a cash handover is a finance record that cannot change.
    ['public.task_events', $$t.organization_id = $1 AND NOT t.payload ? 'cash_handover_evidence_version'$$,
      'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.route_run_assignments', 't.organization_id = $1',
      $$notes = NULL, refusal_reason = CASE WHEN t.refusal_reason IS NOT NULL THEN 'Erased' END, response_notes = NULL,
        partner = CASE WHEN t.partner IS NOT NULL THEN jsonb_build_object('erased', TRUE) END,
        response_metadata = public.jsonb_without_personal_data_v1(t.response_metadata),
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    -- The step above makes the table keep its old notes in here.
    ['public.route_run_assignments', 't.organization_id = $1', $$metadata = t.metadata - 'previous_assignment'$$],
    ['public.route_run_assignment_events', 't.organization_id = $1',
      'notes = NULL, partner = NULL, payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.route_stop_reassignment_events', 't.organization_id = $1',
      'notes = NULL, payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.route_plans', 't.organization_id = $1',
      $$inputs = public.jsonb_without_personal_data_v1(t.inputs), constraints = public.jsonb_without_personal_data_v1(t.constraints),
        solution = public.jsonb_without_personal_data_v1(t.solution), metadata = public.jsonb_without_personal_data_v1(t.metadata),
        status_reason = CASE WHEN t.status_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.route_plan_events', 't.organization_id = $1', 'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.route_runs', 't.organization_id = $1', 'metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.route_stops', 't.organization_id = $1', 'metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.route_load_manifest_actions', 't.organization_id = $1', $$ALL note = CASE WHEN t.note IS NOT NULL THEN 'Erased' END$$],
    ['public.shipment_holds', 't.organization_id = $1',
      'note = NULL, photo_storage_path = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.returns', 't.organization_id = $1', 'status_reason = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.return_events', 't.organization_id = $1', 'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.zone_override_requests', 't.organization_id = $1',
      $$request_reason = 'Erased', resolution_notes = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.ops_session_events', 't.organization_id = $1', 'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.alert_triggers', 't.organization_id = $1',
      $$message = 'Erased', resolution_notes = NULL, context = public.jsonb_without_personal_data_v1(t.context)$$],
    ['public.ops_alerts', 't.organization_id = $1',
      'message = NULL, resolution_notes = NULL, details = public.jsonb_without_personal_data_v1(t.details)'],
    ['public.ops_alert_events', 't.organization_id = $1', 'notes = NULL, payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.ops_quarantine', 't.organization_id = $1',
      'reason = NULL, resolution_notes = NULL, details = public.jsonb_without_personal_data_v1(t.details)'],
    ['public.provider_health_logs', $$t.organization_id = $1
        OR (t.organization_id IS NULL AND t.provider_id IN (SELECT v.id FROM public.providers v WHERE v.organization_id = $1))$$,
      'error_message = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    -- A pickup without an issue must have a phone binding, so it gets an empty one.
    ['public.fieldops_hub_pickups', 't.organization_id = $1',
      $$phone_binding = CASE WHEN t.phone_binding IS NOT NULL THEN ''::bytea END,
        issue_reason = CASE WHEN t.issue_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.fieldops_v2_inductions', 't.organization_id = $1',
      $$closed_reason = CASE WHEN t.closed_reason IS NOT NULL THEN 'Erased' END,
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.fieldops_outbox_rejections', 't.organization_id = $1',
      $$failure_reason = 'Erased'$$],
    -- Reasons and notes that people typed. The mark says that there was one.
    ['public.tasks', 't.organization_id = $1', $$metadata = public.jsonb_without_personal_data_v1(t.metadata),
        status_reason = CASE WHEN t.status_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.manual_review_tasks', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END, resolution_notes = NULL,
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.task_bulk_transition_runs', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        failures = public.jsonb_without_personal_data_v1(t.failures)$$],
    ['public.basket_transitions', 't.basket_id IN (SELECT b.id FROM public.baskets b WHERE b.organization_id = $1)',
      $$notes = CASE WHEN t.notes IS NOT NULL THEN 'Erased' END$$],
    ['public.capability_grant_requests', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        decision_notes = CASE WHEN t.decision_notes IS NOT NULL THEN 'Erased' END,
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.tenant_support_sessions', 't.organization_id = $1',
      $$reason = 'Erased'$$],
    ['public.token_rotation_requests', 't.organization_id = $1',
      $$reason = 'Erased',
        review_note = CASE WHEN t.review_note IS NOT NULL THEN 'Erased' END$$],
    ['public.fieldops_reassignment_requests', 't.organization_id = $1',
      $$reason = 'Erased'$$],
    ['public.mid_route_stop_injections', 't.route_id IN (SELECT r.id FROM public.route_runs r WHERE r.organization_id = $1)',
      $$position = NULL,
        reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END$$],
    ['public.vehicle_maintenance_windows', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        notes = NULL,
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.calendar_events', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.branch_coverage_windows', 't.branch_id IN (SELECT b.id FROM public.branches b WHERE b.organization_id = $1)',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.revocation_audit', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END$$],
    ['public.webhook_inbox_replays', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END$$],
    ['public.feature_flag_kill_events', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        payload = public.jsonb_without_personal_data_v1(t.payload)$$],
    ['public.workflow_template_status_changes', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END$$],
    ['public.senders', 't.client_id IN (SELECT c.id FROM public.clients c WHERE c.organization_id = $1)',
      $$suspension_reason = CASE WHEN t.suspension_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.automation_asset_reviews', 't.organization_id = $1',
      $$submission_notes = CASE WHEN t.submission_notes IS NOT NULL THEN 'Erased' END,
        decision_notes = CASE WHEN t.decision_notes IS NOT NULL THEN 'Erased' END,
        evidence = public.jsonb_without_personal_data_v1(t.evidence)$$],
    ['public.support_cases', 't.organization_id = $1',
      $$subject = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata),
        status_reason = CASE WHEN t.status_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.support_messages', 't.organization_id = $1',
      'body = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.support_case_events', 't.organization_id = $1', 'payload = public.jsonb_without_personal_data_v1(t.payload)'],
    ['public.feedback_events', 't.organization_id = $1', 'comment = NULL, metadata = public.jsonb_without_personal_data_v1(t.metadata)'],
    ['public.comms_reply_sessions', 't.organization_id = $1', 'DELETE'],
    ['public.comms_reply_rate_limits', 't.organization_id = $1', 'ALL DELETE'],
    ['public.tabular_import_run_rows', 't.organization_id = $1', 'DELETE'],
    ['public.tabular_import_runs', 't.organization_id = $1', 'source_file_name = NULL'],
    ['public.import_jobs', 't.organization_id = $1', $$error_summary = '{}'::jsonb, cancelled_reason = CASE WHEN t.cancelled_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.logistics_migration_items', 't.organization_id = $1',
      $$external_id = NULL, validation_errors = '[]'::jsonb, result_summary = '{}'::jsonb$$],
    ['public.integration_plugin_validation_runs', 't.organization_id = $1',
      $$request_payload = '{}'::jsonb, result_payload = '{}'::jsonb, error_message = NULL$$],
    -- What someone pasted to make a plugin or a mapping, and the copies of it in the configuration.
    ['public.integration_plugin_versions', 't.organization_id = $1',
      $$source_payload = '{}'::jsonb,
        approval_reason = CASE WHEN t.approval_reason IS NOT NULL THEN 'Erased' END,
        normalized_contract = public.jsonb_without_samples_v1(t.normalized_contract),
        inbound_config = public.jsonb_without_samples_v1(t.inbound_config),
        mapping_config = public.jsonb_without_samples_v1(t.mapping_config),
        outbound_operations = public.jsonb_without_samples_v1(t.outbound_operations),
        validation_summary = public.jsonb_without_samples_v1(t.validation_summary),
        metadata = public.jsonb_without_samples_v1(t.metadata)$$],
    ['public.integration_plugin_approval_events', 't.organization_id = $1',
      $$reason = CASE WHEN t.reason IS NOT NULL THEN 'Erased' END,
        payload = public.jsonb_without_samples_v1(t.payload)$$],
    ['public.mapping_config_revisions', 't.mapping_config_id IN (SELECT m.id FROM public.mapping_configs m WHERE m.organization_id = $1)',
      $$before_value = public.jsonb_without_samples_v1(t.before_value),
        after_value = public.jsonb_without_samples_v1(t.after_value)$$],
    ['public.mapping_configs', 't.organization_id = $1',
      $$notes = NULL,
        mapping_config = public.jsonb_without_samples_v1(t.mapping_config),
        managed_metadata = public.jsonb_without_samples_v1(t.managed_metadata)$$],
    ['public.mapping_operation_reports', 't.organization_id = $1', 'DELETE'],
    ['public.geocoding_alias_audit', 't.organization_id = $1', 'DELETE'],
    ['public.ui_event_log', 't.organization_id = $1', 'DELETE'],
    ['public.artifacts', 't.organization_id = $1', 'DELETE'],
    ['public.api_gateway_requests', 't.organization_id = $1', 'DELETE'],
    ['public.webhook_inbox', 't.organization_id = $1', 'DELETE'],
    ['public.webhook_log', 't.organization_id = $1', 'DELETE'],
    ['public.api_call_log', 't.organization_id = $1', 'DELETE'],
    ['public.geocoding_attempts', 't.organization_id = $1', 'DELETE'],
    -- A call that names no organization gets a run without one. Such a run belongs to the organization of the alert or of the
    -- shipment of the call that started it. It is marked first, so that the steps below find it, its steps and their audit rows.
    ['public.workflow_runs', $$t.entry_point = 'legacy_bridge' AND public.workflow_run_organization_v1(t.context, t.workflow_template_id) IS NULL
      AND (t.context #>> '{job_context,alert_trigger_id}' IN (SELECT a.id::text FROM public.alert_triggers a WHERE a.organization_id = $1)
        OR t.context ->> 'outbound_call_id' IN (SELECT o.id::text FROM public.outbound_calls o WHERE NULLIF(o.context ->> 'organization_id', '') IS NULL
          AND o.context ->> 'alert_trigger_id' IS NULL AND o.shipment_id IN (
            SELECT s.id FROM public.shipments s WHERE s.organization_id = $1
        AND NOT EXISTS (SELECT 1 FROM public.shipments x WHERE x.id = s.id AND x.organization_id <> $1))))$$,
      $$context = jsonb_build_object('payload', jsonb_build_object('organization_id', $1))$$],
    -- A run from before runs had an organization can name only a client. It is marked with the organization of that client.
    ['public.workflow_runs', $$t.context ->> 'client_id' IN (SELECT c.id::text FROM public.clients c WHERE c.organization_id = $1)
      AND public.workflow_run_organization_v1(t.context, t.workflow_template_id) IS NULL$$,
      $$context = jsonb_build_object('organization_id', $1)$$],
    -- An outbound call names its organization, or else its alert, its shipment or its run does. A run comes last, because calls
    -- of one worker pass could share the run of the first one. An id that shipments of two organizations have proves nothing.
    ['public.comms_attempts', $$t.outbound_call_id IN (SELECT o.id FROM public.outbound_calls o
      WHERE CASE
        WHEN COALESCE(NULLIF(o.context ->> 'organization_id', ''), NULLIF(o.context #>> '{payload,organization_id}', '')) IS NOT NULL THEN COALESCE(NULLIF(o.context ->> 'organization_id', ''), NULLIF(o.context #>> '{payload,organization_id}', '')) = $1::text
        WHEN o.context ->> 'alert_trigger_id' IS NOT NULL THEN o.context ->> 'alert_trigger_id' IN (
          SELECT a.id::text FROM public.alert_triggers a WHERE a.organization_id = $1)
        WHEN o.shipment_id IN (
          SELECT s.id FROM public.shipments s WHERE s.organization_id = $1
            AND NOT EXISTS (SELECT 1 FROM public.shipments x WHERE x.id = s.id AND x.organization_id <> $1)) THEN TRUE
        ELSE (o.shipment_id IS NULL OR o.shipment_id IN (SELECT s.id FROM public.shipments s WHERE s.organization_id = $1))
          AND o.workflow_run_step_id IN (SELECT p.id FROM public.workflow_run_steps p JOIN public.workflow_runs r ON r.id = p.workflow_run_id
            WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text) END)$$, 'DELETE'],
    ['public.outbound_calls', $$t.id IN (SELECT o.id FROM public.outbound_calls o
      WHERE CASE
        WHEN COALESCE(NULLIF(o.context ->> 'organization_id', ''), NULLIF(o.context #>> '{payload,organization_id}', '')) IS NOT NULL THEN COALESCE(NULLIF(o.context ->> 'organization_id', ''), NULLIF(o.context #>> '{payload,organization_id}', '')) = $1::text
        WHEN o.context ->> 'alert_trigger_id' IS NOT NULL THEN o.context ->> 'alert_trigger_id' IN (
          SELECT a.id::text FROM public.alert_triggers a WHERE a.organization_id = $1)
        WHEN o.shipment_id IN (
          SELECT s.id FROM public.shipments s WHERE s.organization_id = $1
            AND NOT EXISTS (SELECT 1 FROM public.shipments x WHERE x.id = s.id AND x.organization_id <> $1)) THEN TRUE
        ELSE (o.shipment_id IS NULL OR o.shipment_id IN (SELECT s.id FROM public.shipments s WHERE s.organization_id = $1))
          AND o.workflow_run_step_id IN (SELECT p.id FROM public.workflow_run_steps p JOIN public.workflow_runs r ON r.id = p.workflow_run_id
            WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text) END)$$, 'DELETE'],
    ['public.domain_events', 't.organization_id = $1', 'DELETE'],
    -- Runs keep their outcome but no input or output, and open ones never continue.
    ['public.workflow_binding_dispatches', 't.organization_id = $1',
      $$context = '{}'::jsonb, inline_progress_result = NULL, step_operation_result = NULL$$],
    ['public.workflow_binding_simulations', 't.organization_id = $1', 'DELETE'],
    ['public.workflow_run_steps', 't.workflow_run_id IN (SELECT r.id FROM public.workflow_runs r
        WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text)',
      $$operation_result = NULL, last_error = NULL, notes = NULL, metadata = NULL, runtime_state = '{}'::jsonb,
        step_status = CASE WHEN t.step_status IN ('pending', 'in_progress') THEN 'skipped' ELSE t.step_status END$$],
    ['public.workflow_runs', 'public.workflow_run_organization_v1(t.context, t.workflow_template_id) = $1::text',
      -- An old run can name the tenant only in its payload. It keeps it there, because a run never gets another organization.
      $$context = CASE WHEN public.resolve_workflow_context_org_id(t.context, t.workflow_template_id) = $1
          THEN jsonb_build_object('organization_id', $1) ELSE jsonb_build_object('payload', jsonb_build_object('organization_id', $1)) END, failure_reason = NULL, last_error = NULL, metadata = NULL,
        workflow_status = CASE WHEN t.workflow_status IN ('pending', 'in_progress', 'waiting', 'continue') THEN 'cancelled'
          ELSE t.workflow_status END$$],
    -- Fixed values that triggers and steps pass on can name a recipient. Revisions cannot change, and only hold older copies.
    ['public.workflow_schedule_triggers', 't.organization_id = $1',
      $$context_patch = '{}'::jsonb,
        notes = NULL,
        last_error = NULL$$],
    ['public.workflow_run_triggers', 't.organization_id = $1',
      $$context_patch = '{}'::jsonb,
        notes = NULL,
        delete_reason = CASE WHEN t.delete_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.workflow_template_revisions', $$t.organization_id = $1 AND t.scope_type <> 'global'$$, 'DELETE'],
    ['public.workflow_template_steps', $$t.workflow_template_id IN (SELECT w.id FROM public.workflow_templates w WHERE (w.scope_id = $1 OR w.scope_id IN (SELECT c.id FROM public.clients c WHERE c.organization_id = $1)
        OR w.scope_id IN (SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1)))$$,
      $$metadata = t.metadata - 'payload' - 'defaults' - 'context_patch' - 'task_metadata' - 'route_run_metadata' - 'metadata' - 'recipient_id'
        - 'reason' - 'status_reason' - 'resolution_notes'$$],
    ['public.workflow_templates', $$(t.scope_id = $1 OR t.scope_id IN (SELECT c.id FROM public.clients c WHERE c.organization_id = $1)
        OR t.scope_id IN (SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1))$$, 'notes = NULL'],
    -- Without its provider, because a connection to a disabled one cannot change.
    ['public.integration_connections', 't.organization_id = $1',
      $$provider_id = NULL, runtime_auth_config_id = NULL, oauth_metadata = '{}'::jsonb, secret_hint = NULL,
        config = public.jsonb_without_personal_data_v1(t.config), metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.provider_auth_configs', $$t.owner_organization_id = $1
        OR t.owner_organization_id IS NULL AND t.provider_id IN (SELECT v.id FROM public.providers v WHERE v.organization_id = $1)$$, $$credentials = '{}'::jsonb$$],
    -- Settings that name people to contact, and the contact of the organization itself. A setting can belong to the organization or
    -- to one of its clients, senders, webhook sources or providers. The cache holds copies.
    ['public.settings_cache', $$t.settings_scope_id IN (SELECT $1 UNION ALL SELECT c.id FROM public.clients c WHERE c.organization_id = $1
        UNION ALL SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1
        UNION ALL SELECT w.id FROM public.webhook_sources w WHERE w.organization_id = $1
        UNION ALL SELECT v.id FROM public.providers v WHERE v.organization_id = $1)$$, 'DELETE'],
    ['public.settings', $$t.scope_id IN (SELECT $1 UNION ALL SELECT c.id FROM public.clients c WHERE c.organization_id = $1
        UNION ALL SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1
        UNION ALL SELECT w.id FROM public.webhook_sources w WHERE w.organization_id = $1
        UNION ALL SELECT v.id FROM public.providers v WHERE v.organization_id = $1) AND t.category
        IN ('ops_oncall_alerting', 'alert_dispatch_policy', 'communication_policy', 'support_policy', 'organization_business_profile', 'provider_defaults')$$,
      $$cached_value = CASE t.category WHEN 'organization_business_profile' THEN t.cached_value - 'contact_email' - 'contact_phone'
        WHEN 'provider_defaults' THEN public.jsonb_without_personal_data_v1(t.cached_value) ELSE '{}'::jsonb END$$],
    ['public.settings_versions', $$t.scope_id IN (SELECT $1 UNION ALL SELECT c.id FROM public.clients c WHERE c.organization_id = $1
        UNION ALL SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1
        UNION ALL SELECT w.id FROM public.webhook_sources w WHERE w.organization_id = $1
        UNION ALL SELECT v.id FROM public.providers v WHERE v.organization_id = $1) AND t.category
        IN ('ops_oncall_alerting', 'alert_dispatch_policy', 'communication_policy', 'support_policy', 'organization_business_profile', 'provider_defaults')$$,
      $$value = CASE t.category WHEN 'organization_business_profile' THEN t.value - 'contact_email' - 'contact_phone'
        WHEN 'provider_defaults' THEN public.jsonb_without_personal_data_v1(t.value) ELSE '{}'::jsonb END$$],
    ['public.settings_versions', $$t.scope_id IN (SELECT $1 UNION ALL SELECT c.id FROM public.clients c WHERE c.organization_id = $1
        UNION ALL SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1
        UNION ALL SELECT w.id FROM public.webhook_sources w WHERE w.organization_id = $1
        UNION ALL SELECT v.id FROM public.providers v WHERE v.organization_id = $1)$$,
      $$change_reason = CASE WHEN t.change_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.clients', 't.organization_id = $1', $$billing_settings = public.jsonb_without_personal_data_v1(t.billing_settings),
        suspension_reason = CASE WHEN t.suspension_reason IS NOT NULL THEN 'Erased' END$$],
    ['public.tenant_user_invite_requests', 't.organization_id = $1', 'DELETE'],
    ['public.password_reset_intents', 't.organization_id = $1', 'DELETE'],
    ['public.marketplace_participant_profiles', 't.organization_id = $1', $$contact_email = NULL, contact_phone = NULL, legal_name = NULL, display_name = 'Erased',
      profile = '{}'::jsonb, network_metadata = '{}'::jsonb$$],
    ['public.marketplace_verification_records', $$t.participant_profile_id IN (
      SELECT m.id FROM public.marketplace_participant_profiles m WHERE m.organization_id = $1)$$, 'DELETE'],
    ['public.marketplace_participant_capabilities', $$t.participant_profile_id IN (
      SELECT m.id FROM public.marketplace_participant_profiles m WHERE m.organization_id = $1)$$,
      $$evidence = '{}'::jsonb, metadata = public.jsonb_without_personal_data_v1(t.metadata)$$],
    ['public.tenant_signup_requests', 't.approved_organization_id = $1',
      $$email = 'erased-' || t.id || '@erased.invalid', full_name = 'Erased', phone = NULL, notes = NULL,
        marketing = '{}'::jsonb, metadata = '{}'::jsonb, ip_hash = NULL, page_url = NULL, referrer = NULL,
        invite_redirect_to = NULL, last_error_message = NULL,
        review_reason = CASE WHEN t.review_reason IS NOT NULL THEN 'Erased' END,
        decision_metadata = public.jsonb_without_personal_data_v1(t.decision_metadata)$$],
    ['public.marketplace_participant_requests', 'COALESCE(t.approved_organization_id, t.requested_organization_id) = $1',
      $$email = 'erased-' || t.id || '@erased.invalid', full_name = 'Erased', phone = NULL, experience_summary = NULL,
        verification_documents = '{}'::jsonb, marketing = '{}'::jsonb, metadata = '{}'::jsonb, ip_hash = NULL,
        page_url = NULL, referrer = NULL, invite_redirect_to = NULL, last_error_message = NULL,
        review_reason = CASE WHEN t.review_reason IS NOT NULL THEN 'Erased' END,
        decision_metadata = public.jsonb_without_personal_data_v1(t.decision_metadata)$$],
    ['public.webhook_sources', 't.organization_id = $1', 'enabled = FALSE, auth_token = NULL'],
    ['public.decision_log', 't.organization_id = $1',
      $$geocoding_match = NULL, decision_inputs = public.jsonb_without_personal_data_v1(t.decision_inputs),
        decision_reason = CASE WHEN t.decision_reason IS NOT NULL THEN 'Erased' END$$],
    -- Last, because the steps above record old values here. Tables without an organization column are
    -- recorded under the zero organization.
    ['public.audit_table_changes', 't.organization_id = $1', 'row_old = NULL, row_new = NULL'],
    -- The attempts of a call first, while the audit rows of the call still say whose it was.
    ['public.audit_table_changes', $$t.organization_id = '00000000-0000-0000-0000-000000000000' AND t.table_name = 'comms_attempts'
        AND COALESCE(t.row_new, t.row_old) ->> 'outbound_call_id' IN (SELECT COALESCE(b.row_new, b.row_old) ->> 'id' FROM public.audit_table_changes b
          WHERE b.organization_id = '00000000-0000-0000-0000-000000000000' AND b.table_name = 'outbound_calls'
          AND CASE
        WHEN COALESCE(NULLIF(COALESCE(b.row_new, b.row_old) #>> '{context,organization_id}', ''), NULLIF(COALESCE(b.row_new, b.row_old) #>> '{context,payload,organization_id}', '')) IS NOT NULL THEN COALESCE(NULLIF(COALESCE(b.row_new, b.row_old) #>> '{context,organization_id}', ''), NULLIF(COALESCE(b.row_new, b.row_old) #>> '{context,payload,organization_id}', '')) = $1::text
        WHEN COALESCE(b.row_new, b.row_old) #>> '{context,alert_trigger_id}' IS NOT NULL THEN COALESCE(b.row_new, b.row_old) #>> '{context,alert_trigger_id}' IN (
          SELECT a.id::text FROM public.alert_triggers a WHERE a.organization_id = $1)
        WHEN COALESCE(b.row_new, b.row_old) ->> 'shipment_id' IN (
          SELECT s.id::text FROM public.shipments s WHERE s.organization_id = $1
            AND NOT EXISTS (SELECT 1 FROM public.shipments x WHERE x.id = s.id AND x.organization_id <> $1)) THEN TRUE
        ELSE (COALESCE(b.row_new, b.row_old) ->> 'shipment_id' IS NULL OR COALESCE(b.row_new, b.row_old) ->> 'shipment_id' IN (SELECT s.id::text FROM public.shipments s WHERE s.organization_id = $1))
          AND COALESCE(b.row_new, b.row_old) ->> 'workflow_run_step_id' IN (SELECT p.id::text FROM public.workflow_run_steps p JOIN public.workflow_runs r ON r.id = p.workflow_run_id
            WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text) END)$$,
      'row_old = NULL, row_new = NULL'],
    ['public.audit_table_changes', $$t.organization_id = '00000000-0000-0000-0000-000000000000' AND CASE
        WHEN t.table_name = 'outbound_calls' THEN CASE
        WHEN COALESCE(NULLIF(COALESCE(t.row_new, t.row_old) #>> '{context,organization_id}', ''), NULLIF(COALESCE(t.row_new, t.row_old) #>> '{context,payload,organization_id}', '')) IS NOT NULL THEN COALESCE(NULLIF(COALESCE(t.row_new, t.row_old) #>> '{context,organization_id}', ''), NULLIF(COALESCE(t.row_new, t.row_old) #>> '{context,payload,organization_id}', '')) = $1::text
        WHEN COALESCE(t.row_new, t.row_old) #>> '{context,alert_trigger_id}' IS NOT NULL THEN COALESCE(t.row_new, t.row_old) #>> '{context,alert_trigger_id}' IN (
          SELECT a.id::text FROM public.alert_triggers a WHERE a.organization_id = $1)
        WHEN COALESCE(t.row_new, t.row_old) ->> 'shipment_id' IN (
          SELECT s.id::text FROM public.shipments s WHERE s.organization_id = $1
            AND NOT EXISTS (SELECT 1 FROM public.shipments x WHERE x.id = s.id AND x.organization_id <> $1)) THEN TRUE
        ELSE (COALESCE(t.row_new, t.row_old) ->> 'shipment_id' IS NULL OR COALESCE(t.row_new, t.row_old) ->> 'shipment_id' IN (SELECT s.id::text FROM public.shipments s WHERE s.organization_id = $1))
          AND COALESCE(t.row_new, t.row_old) ->> 'workflow_run_step_id' IN (SELECT p.id::text FROM public.workflow_run_steps p JOIN public.workflow_runs r ON r.id = p.workflow_run_id
            WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text) END
        WHEN t.table_name = 'workflow_runs' THEN COALESCE(t.row_new, t.row_old) #>> '{context,organization_id}' = $1::text
          OR COALESCE(t.row_new, t.row_old) #>> '{context,payload,organization_id}' = $1::text
          OR COALESCE(t.row_new, t.row_old) ->> 'id' IN (
            SELECT r.id::text FROM public.workflow_runs r WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text)
        WHEN t.table_name = 'workflow_run_steps' THEN COALESCE(t.row_new, t.row_old) ->> 'workflow_run_id' IN (
          SELECT r.id::text FROM public.workflow_runs r WHERE public.workflow_run_organization_v1(r.context, r.workflow_template_id) = $1::text)
        WHEN t.table_name IN ('tenant_signup_requests', 'marketplace_participant_requests') THEN $1::text IN (
          COALESCE(t.row_new, t.row_old) ->> 'approved_organization_id', COALESCE(t.row_new, t.row_old) ->> 'requested_organization_id')
        WHEN t.table_name = 'driver_application_document_attempts' THEN COALESCE(t.row_new, t.row_old) ->> 'request_id' IN (
          SELECT q.id::text FROM public.marketplace_participant_requests q WHERE COALESCE(q.approved_organization_id, q.requested_organization_id) = $1)
        WHEN t.table_name = 'recipient_channel_sessions' THEN COALESCE(t.row_new, t.row_old) ->> 'recipient_id' IN (
          SELECT r.id::text FROM public.recipients r WHERE r.organization_id = $1)
        WHEN t.table_name IN ('marketplace_verification_records', 'marketplace_participant_capabilities') THEN COALESCE(t.row_new, t.row_old) ->> 'participant_profile_id' IN (
          SELECT m.id::text FROM public.marketplace_participant_profiles m WHERE m.organization_id = $1)
        WHEN t.table_name = 'basket_transitions' THEN COALESCE(t.row_new, t.row_old) ->> 'basket_id' IN (SELECT b.id::text FROM public.baskets b WHERE b.organization_id = $1)
        WHEN t.table_name = 'branch_coverage_windows' THEN COALESCE(t.row_new, t.row_old) ->> 'branch_id' IN (SELECT b.id::text FROM public.branches b WHERE b.organization_id = $1)
        WHEN t.table_name = 'senders' THEN COALESCE(t.row_new, t.row_old) ->> 'client_id' IN (SELECT c.id::text FROM public.clients c WHERE c.organization_id = $1)
        WHEN t.table_name IN ('workflow_templates', 'workflow_template_steps') THEN COALESCE(COALESCE(t.row_new, t.row_old) ->> 'workflow_template_id', COALESCE(t.row_new, t.row_old) ->> 'id') IN (
          SELECT w.id::text FROM public.workflow_templates w WHERE (w.scope_id = $1 OR w.scope_id IN (SELECT c.id FROM public.clients c WHERE c.organization_id = $1)
        OR w.scope_id IN (SELECT s.id FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1)))
        -- A row of a partitioned table is recorded under the name of the partition.
        WHEN t.table_name LIKE 'settings%' THEN
          COALESCE(COALESCE(t.row_new, t.row_old) ->> 'scope_id', COALESCE(t.row_new, t.row_old) ->> 'settings_scope_id') IN (
            SELECT $1::text UNION ALL SELECT c.id::text FROM public.clients c WHERE c.organization_id = $1
            UNION ALL SELECT s.id::text FROM public.senders s JOIN public.clients c ON c.id = s.client_id WHERE c.organization_id = $1
            UNION ALL SELECT w.id::text FROM public.webhook_sources w WHERE w.organization_id = $1
            UNION ALL SELECT v.id::text FROM public.providers v WHERE v.organization_id = $1)
        ELSE FALSE END$$, 'row_old = NULL, row_new = NULL']
  ];
BEGIN
  SELECT * INTO v_state FROM public.organization_lifecycle WHERE organization_id = p_organization_id FOR UPDATE;
  IF v_state.status IS DISTINCT FROM 'closed' THEN
    RAISE EXCEPTION 'tenant_not_closed' USING ERRCODE = '22023';
  END IF;
  IF v_state.erase_step = 0 THEN
    v_state.erase_files := public.tenant_stored_files_v1(p_organization_id, 100);
    UPDATE public.organization_lifecycle
    SET erase_files = v_state.erase_files, erase_step = CASE WHEN v_state.erase_files IS NULL THEN 1 ELSE 0 END
    WHERE organization_id = p_organization_id;
    IF v_state.erase_files IS NOT NULL THEN
      RETURN FALSE;
    END IF;
    v_state.erase_step := 1;
    -- Its connections keep their row, so the stored credentials are overwritten instead of deleted.
    PERFORM vault.update_secret(c.credentials_vault_id, 'erased') FROM public.integration_connections c
    WHERE c.organization_id = p_organization_id AND c.credentials_vault_id IS NOT NULL;
    PERFORM vault.update_secret(a.credentials_vault_id, 'erased') FROM public.provider_auth_configs a
    WHERE a.credentials_vault_id IS NOT NULL AND (a.owner_organization_id = p_organization_id
      OR a.owner_organization_id IS NULL AND a.provider_id IN (SELECT v.id FROM public.providers v WHERE v.organization_id = p_organization_id));
  END IF;
  -- Erasing an address must not write a new version of it.
  PERFORM set_config('app.address_versioning_skip', '1', TRUE);
  -- Archived webhook sources lose their token too.
  PERFORM set_config('app.webhook_source_archive_bypass', 'on', TRUE);

  WHILE v_state.erase_step <= array_length(v_steps, 1) AND clock_timestamp() - v_started < interval '3 seconds' LOOP
    v_step := ARRAY[v_steps[v_state.erase_step][1], v_steps[v_state.erase_step][2], v_steps[v_state.erase_step][3]];
    IF v_step[3] LIKE 'ALL %' THEN
      EXECUTE format(CASE v_step[3] WHEN 'ALL DELETE' THEN 'DELETE FROM %1$s t WHERE %2$s' ELSE 'UPDATE %1$s t SET %3$s WHERE %2$s' END,
        v_step[1], v_step[2], substr(v_step[3], 5)) USING p_organization_id;
      v_state.erase_step := v_state.erase_step + 1;
      CONTINUE;
    END IF;
    EXECUTE format(
      'WITH page AS MATERIALIZED (SELECT t.id FROM %1$s t WHERE (%2$s) AND t.id > $3 ORDER BY t.id LIMIT $2), changed AS ('
        || CASE v_step[3] WHEN 'DELETE' THEN 'DELETE FROM %1$s t' ELSE 'UPDATE %1$s t SET %3$s' END
        -- In a partitioned table two organizations can have a row with the same id.
        || ' WHERE t.id IN (SELECT id FROM page) AND (%2$s)) SELECT count(*), (array_agg(id ORDER BY id DESC))[1] FROM page',
      v_step[1], v_step[2], v_step[3])
    INTO v_count, v_last USING p_organization_id, p_batch, v_state.erase_after;
    IF v_count < p_batch THEN
      v_state.erase_step := v_state.erase_step + 1;
      v_state.erase_after := '00000000-0000-0000-0000-000000000000';
    ELSE
      v_state.erase_after := v_last;
    END IF;
  END LOOP;

  PERFORM set_config('app.address_versioning_skip', '0', TRUE);
  PERFORM set_config('app.webhook_source_archive_bypass', 'off', TRUE);
  UPDATE public.organization_lifecycle SET erase_step = v_state.erase_step, erase_after = v_state.erase_after
  WHERE organization_id = p_organization_id;
  RETURN v_state.erase_step > array_length(v_steps, 1);
END;
$function$;

CREATE OR REPLACE FUNCTION public.intake_auth_append_only_immutable_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  -- purge_log_retention_v1 deletes refused requests after 90 days. Nothing else about them can change.
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME = 'intake_auth_rejections' THEN
    IF OLD.occurred_at < now() - interval '90 days' THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION '% is append-only and immutable', TG_TABLE_NAME
    USING ERRCODE = '2F003';
END;
$function$;

CREATE OR REPLACE FUNCTION public.purge_log_retention_v1(
  p_targets jsonb DEFAULT '[
    {"rel":"public.audit_table_changes","ts":"created_at","keep":"30 days"},
    {"rel":"cron.job_run_details","ts":"start_time","keep":"7 days"},
    {"rel":"public.request_contexts","ts":"started_at","keep":"7 days"},
    {"rel":"public.outbound_calls","ts":"completed_at","keep":"90 days"}, {"rel":"public.intake_auth_rejections","ts":"occurred_at","keep":"90 days"}
  ]'::jsonb,
  p_batch integer DEFAULT 50000
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path TO pg_catalog, pg_temp
SET lock_timeout TO '5s'
AS $$
DECLARE
  t jsonb;
  row_tableoid oid;
  row_ctid tid;
  deleted_count bigint;
  row_deleted bigint;
  skipped_fk_count bigint;
  target_errors jsonb;
  out jsonb := '{}'::jsonb;
BEGIN
  IF p_batch IS NULL OR p_batch < 1 THEN
    RAISE EXCEPTION 'p_batch must be >= 1';
  END IF;
  FOR t IN SELECT * FROM jsonb_array_elements(p_targets) LOOP
    deleted_count := 0;
    skipped_fk_count := 0;
    target_errors := '[]'::jsonb;
    BEGIN
      EXECUTE format(
        'DELETE FROM %1$s WHERE (tableoid, ctid) IN (SELECT tableoid, ctid FROM %1$s WHERE %2$I < now() - $1::interval LIMIT $2)',
        (t->>'rel')::regclass, t->>'ts')
      USING t->>'keep', p_batch;
      GET DIAGNOSTICS deleted_count = ROW_COUNT;
    EXCEPTION
      WHEN foreign_key_violation THEN
        BEGIN
          FOR row_tableoid, row_ctid IN EXECUTE format(
            'SELECT tableoid, ctid FROM %1$s WHERE %2$I < now() - $1::interval LIMIT $2',
            (t->>'rel')::regclass, t->>'ts')
          USING t->>'keep', p_batch LOOP
            BEGIN
              EXECUTE format('DELETE FROM %1$s WHERE tableoid = $1 AND ctid = $2', (t->>'rel')::regclass)
              USING row_tableoid, row_ctid;
              GET DIAGNOSTICS row_deleted = ROW_COUNT;
              deleted_count := deleted_count + row_deleted;
            EXCEPTION
              WHEN foreign_key_violation THEN
                skipped_fk_count := skipped_fk_count + 1;
              WHEN OTHERS THEN
                target_errors := target_errors || jsonb_build_array(jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
                EXIT;
            END;
          END LOOP;
        EXCEPTION
          WHEN OTHERS THEN
            target_errors := target_errors || jsonb_build_array(jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
        END;
      WHEN OTHERS THEN
        target_errors := target_errors || jsonb_build_array(jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
    END;
    out := out || jsonb_build_object(
      t->>'rel',
      jsonb_build_object('deleted', deleted_count, 'skipped_fk', skipped_fk_count, 'errors', target_errors));
  END LOOP;
  RETURN out;
END;
$$;

UPDATE public.organization_lifecycle SET erase_step = 0, erase_after = '00000000-0000-0000-0000-000000000000'
WHERE status = 'closed' AND erase_step > 0;

COMMIT;
