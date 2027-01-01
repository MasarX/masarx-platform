-- OBS-06. The dispatchers own the binding. A caller-provided context alone cannot create delivery evidence.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER TABLE public.alert_delivery_events
  ADD COLUMN outbound_call_id uuid UNIQUE REFERENCES public.outbound_calls(id) ON DELETE SET NULL;

CREATE FUNCTION public.alert_dispatch_labels_v1(p_trigger public.alert_triggers)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN jsonb_typeof(p_trigger.context) = 'object' THEN p_trigger.context ELSE '{}'::jsonb END
    || CASE WHEN jsonb_typeof(p_trigger.context->'labels') = 'object' THEN p_trigger.context->'labels' ELSE '{}'::jsonb END
    || jsonb_build_object('organization_id', p_trigger.organization_id, 'alert_trigger_id', p_trigger.id,
         'alert_rule_id', p_trigger.alert_rule_id, 'severity', p_trigger.severity,
         'resource_type', p_trigger.resource_type, 'resource_id', p_trigger.resource_id);
$$;
REVOKE ALL ON FUNCTION public.alert_dispatch_labels_v1(public.alert_triggers) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.alert_dispatch_labels_v1(public.alert_triggers) TO service_role;

-- Both callers hold the trigger lock. Consume a suppressed notification once, recording only the winning row.
CREATE FUNCTION public.suppress_alert_dispatch_v1(p_trigger public.alert_triggers, p_channel text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_match record;
  v_dispatch jsonb;
BEGIN
  SELECT * INTO STRICT v_match FROM public.alert_is_suppressed_v1(
    p_trigger.organization_id, (public.alert_dispatch_labels_v1(p_trigger) - 'channel')
      || jsonb_strip_nulls(jsonb_build_object('channel', p_channel)), now());
  IF NOT v_match.suppressed THEN RETURN NULL; END IF;

  v_dispatch := jsonb_build_object('status', 'suppressed', 'reason', v_match.source,
    'record_id', v_match.record_id, 'processed_at', now());
  UPDATE public.alert_triggers
     SET notified_at = now(), context = coalesce(context, '{}') || jsonb_build_object('dispatch', v_dispatch)
   WHERE id = p_trigger.id AND organization_id = p_trigger.organization_id;
  RETURN v_dispatch;
END $$;
REVOKE ALL ON FUNCTION public.suppress_alert_dispatch_v1(public.alert_triggers, text) FROM PUBLIC, anon, authenticated, service_role;

-- Validate the workflow owner independently of the job context. Do this at enqueue time because
-- retained delivery records can outlive the source trigger or call.
CREATE FUNCTION public.validate_alert_delivery_call_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.outbound_call_id IS NOT NULL THEN
    SELECT c.created_at INTO NEW.queued_at FROM public.outbound_calls c
     WHERE c.id = NEW.outbound_call_id AND c.target_type = 'provider'
       AND public.outbound_provider_in_organization_v1(c.target_id, NEW.organization_id)
       AND public.outbound_call_organization_v1(c.workflow_run_step_id, c.shipment_id) = NEW.organization_id::text
       AND c.context->>'organization_id' = NEW.organization_id::text
       AND c.context->>'alert_trigger_id' = NEW.alert_trigger_id::text
       AND c.context->>'channel' = NEW.channel
       AND NEW.channel ~ '^[a-z][a-z0-9_.-]{0,63}$'
       AND (NOT starts_with(c.call_type, 'comms_') OR c.call_type = 'comms_' || regexp_replace(NEW.channel, '^comms_', ''));
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid alert outbound call' USING ERRCODE = '23503';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.validate_alert_delivery_call_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER validate_alert_delivery_call
  BEFORE INSERT OR UPDATE OF outbound_call_id, organization_id, alert_trigger_id, channel
  ON public.alert_delivery_events FOR EACH ROW EXECUTE FUNCTION public.validate_alert_delivery_call_v1();

CREATE FUNCTION public.register_alert_delivery_v1(p_organization_id uuid, p_trigger_id uuid, p_channel text, p_call_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_call_id IS NULL THEN RAISE EXCEPTION 'Missing alert outbound call' USING ERRCODE = '23502'; END IF;
  INSERT INTO public.alert_delivery_events(organization_id, alert_trigger_id, channel, outbound_call_id, status)
  VALUES (p_organization_id, p_trigger_id, p_channel, p_call_id, 'queued')
  ON CONFLICT (outbound_call_id) DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION public.register_alert_delivery_v1(uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Retryable "failed" calls are still queued. retry_count already includes a failed attempt,
-- but the successful attempt does not increment it. Never copy provider text or request data.
CREATE FUNCTION public.sync_alert_delivery_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_status text := CASE
    WHEN NEW.status = 'completed' THEN 'delivered'
    WHEN NEW.status = 'permanently_failed' OR (NEW.status = 'failed' AND NEW.retry_count >= NEW.max_retries)
      THEN 'dead_letter'
    WHEN NEW.status = 'skipped' THEN 'failed'
    ELSE 'queued' END;
BEGIN
  UPDATE public.alert_delivery_events e
     SET status = v_status,
         attempt_count = CASE WHEN v_status = 'delivered' THEN NEW.retry_count + 1 ELSE NEW.retry_count END,
         delivered_at = CASE WHEN v_status = 'delivered' THEN greatest(e.queued_at, coalesce(NEW.completed_at, now())) END,
         error_code = CASE
           WHEN v_status = 'delivered' THEN NULL
           WHEN v_status = 'failed' THEN 'skipped'
           WHEN v_status = 'queued' AND NEW.retry_count = 0 THEN NULL
           WHEN NEW.response_status_code BETWEEN 400 AND 599 THEN 'http_' || NEW.response_status_code
           WHEN v_status = 'dead_letter' THEN 'permanently_failed'
           ELSE 'retry_scheduled' END
   WHERE e.outbound_call_id = NEW.id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.sync_alert_delivery_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER sync_alert_delivery
  AFTER UPDATE OF status, retry_count, max_retries ON public.outbound_calls FOR EACH ROW
  WHEN ((OLD.context ? 'alert_trigger_id' OR NEW.context ? 'alert_trigger_id')
    AND (OLD.status, OLD.retry_count, OLD.max_retries) IS DISTINCT FROM (NEW.status, NEW.retry_count, NEW.max_retries))
  EXECUTE FUNCTION public.sync_alert_delivery_v1();

-- A backlog must not dilute the failure rate. Latency includes time in the queue and all retries.
CREATE OR REPLACE VIEW public.v_alert_delivery_slo WITH (security_invoker = true) AS
SELECT organization_id, channel, count(*)::integer AS delivery_count,
  count(*) FILTER (WHERE status = 'delivered')::integer AS delivered_count,
  count(*) FILTER (WHERE status IN ('failed','dead_letter'))::integer AS failed_count,
  count(*) FILTER (WHERE status = 'dead_letter')::integer AS dead_letter_count,
  round(100.0 * count(*) FILTER (WHERE status IN ('failed','dead_letter'))
    / nullif(count(*) FILTER (WHERE status <> 'queued'), 0), 2) AS failure_rate_pct,
  round(percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM (delivered_at - queued_at)) * 1000)
    FILTER (WHERE status = 'delivered')::numeric, 2) AS p95_latency_ms
FROM public.alert_delivery_events WHERE queued_at BETWEEN now() - interval '24 hours' AND now()
GROUP BY organization_id, channel;

-- Keep the settings ladder, severity gates and provider resolution of the scheduled worker.
CREATE OR REPLACE FUNCTION public.run_alert_dispatch_worker()
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
 SET app.workflow_run_id TO ''
 SET app.workflow_run_step_id TO ''
AS $function$
DECLARE
  v_throttle RECORD;
  v_context UUID;
  v_items_processed INT := 0;
  v_error_occurred BOOLEAN := FALSE;

  v_trigger public.alert_triggers%ROWTYPE;
  v_rule RECORD;

  v_policy JSONB;
  v_enabled BOOLEAN := FALSE;
  v_min_severity TEXT;
  v_min_rank INT := 0;
  v_alert_rank INT := 0;

  v_channels JSONB;
  v_channel TEXT;
  v_channel_cfg JSONB;
  v_match record;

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
      v_corr := NULL;
      IF public.suppress_alert_dispatch_v1(v_trigger) IS NOT NULL THEN
        v_items_processed := v_items_processed + 1;
        CONTINUE;
      END IF;

      SELECT * INTO STRICT v_rule FROM public.alert_rules
       WHERE id = v_trigger.alert_rule_id AND organization_id = v_trigger.organization_id;

      v_channels := COALESCE(v_rule.alert_channels, v_trigger.context->'alert_channels', '[]'::jsonb);
      IF jsonb_typeof(v_channels) <> 'array' THEN
        v_channels := '[]'::jsonb;
      END IF;

      -- Correlation from trigger context (preferred) otherwise NULL.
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
        SELECT DISTINCT LOWER(value)
        FROM jsonb_array_elements_text(v_channels) a(value)
      LOOP
        IF v_channel IS NULL OR v_channel !~ '^[a-z][a-z0-9_.-]{0,63}$' THEN
          RAISE EXCEPTION 'Invalid alert channel' USING ERRCODE = '22023';
        END IF;
        SELECT * INTO STRICT v_match FROM public.alert_is_suppressed_v1(v_trigger.organization_id,
          public.alert_dispatch_labels_v1(v_trigger) || jsonb_build_object('channel', v_channel), now());
        IF v_match.suppressed THEN
          v_skipped := v_skipped || jsonb_build_object(v_channel, jsonb_build_object(
            'reason', v_match.source, 'record_id', v_match.record_id));
          CONTINUE;
        END IF;
        v_channel_cfg := COALESCE(v_policy->'channels'->v_channel, v_policy->v_channel, '{}'::jsonb);
        IF jsonb_typeof(v_channel_cfg) <> 'object' THEN
          v_channel_cfg := '{}'::jsonb;
        END IF;

        -- If no config exists for this channel, record skip (no delivery path).
        IF v_channel_cfg = '{}'::jsonb THEN
          v_skipped := v_skipped || jsonb_build_object(v_channel, jsonb_build_object('reason', 'missing_channel_config'));
          CONTINUE;
        END IF;

        IF COALESCE(v_channel_cfg->'enabled', 'true'::jsonb) <> 'true'::jsonb THEN
          v_skipped := v_skipped || jsonb_build_object(v_channel, jsonb_build_object('reason', 'channel_disabled'));
          CONTINUE;
        END IF;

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
            AND p.organization_id = v_trigger.organization_id AND p.enabled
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
            'alert_trigger_id', v_trigger.id,
            'alert_rule_id', v_trigger.alert_rule_id,
            'severity', v_trigger.severity
          )),
          p_correlation_id := v_corr,
          p_priority := v_priority,
          p_max_retries := v_max_retries,
          p_override_url := NULL
        );

        PERFORM public.register_alert_delivery_v1(v_trigger.organization_id, v_trigger.id, v_channel, v_outbound_id);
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
        p_decision_inputs := jsonb_build_object('error', SQLSTATE),
        p_decision_reason := 'Alert dispatch failed'
      );

      UPDATE public.alert_triggers
      SET
        notified_at = now(),
        context = jsonb_strip_nulls(COALESCE(context, '{}'::jsonb) || jsonb_build_object(
          'dispatch', jsonb_build_object(
            'status', 'error',
            'processed_at', now(),
            'worker_correlation_id', v_context,
            'error', SQLSTATE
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

-- Direct WhatsApp dispatch shares the same claim, suppression and delivery semantics.
CREATE OR REPLACE FUNCTION public.dispatch_alert_trigger(p_trigger_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
SET app.workflow_run_id TO ''
SET app.workflow_run_step_id TO ''
AS $$
DECLARE
  v_trigger public.alert_triggers%ROWTYPE;
  v_outbound_id uuid;
  v_errors integer := 0;
  v_rule RECORD;
  v_channel TEXT;

  -- Per-rule overrides (highest precedence)
  v_dispatch_auth UUID;
  v_recipients JSONB;

  -- Policy-driven defaults (ladder)
  v_policy_ctx JSONB;
  v_policy_row RECORD;
  v_policy JSONB := '{}'::jsonb;
  v_channel_cfg JSONB := '{}'::jsonb;
  v_settings_resolution_id UUID := NULL;

  v_inherit_auth BOOLEAN := FALSE;
  v_use_provider_default BOOLEAN := FALSE;
  v_provider_id UUID := NULL;
  v_default_recipient TEXT := NULL;

  v_recipient TEXT;
  v_enqueued INT := 0;
  v_result JSONB;
BEGIN
  SELECT * INTO v_trigger FROM public.alert_triggers WHERE id = p_trigger_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'missing', 'reason', 'trigger_not_found');
  END IF;

  IF v_trigger.notified_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'skipped', 'reason', 'already_notified');
  END IF;

  v_result := public.suppress_alert_dispatch_v1(v_trigger, 'comms_whatsapp');
  IF v_result IS NOT NULL THEN RETURN v_result; END IF;

  SELECT * INTO v_rule FROM public.alert_rules
   WHERE id = v_trigger.alert_rule_id AND organization_id = v_trigger.organization_id;
  IF NOT FOUND THEN
    UPDATE public.alert_triggers
       SET notified_at = now(),
           resolution_notes = COALESCE(resolution_notes, 'dispatch_skipped_missing_rule')
     WHERE id = v_trigger.id;
    RETURN jsonb_build_object('status', 'skipped', 'reason', 'rule_not_found');
  END IF;

  v_dispatch_auth := NULLIF(v_rule.message_variables #>> '{dispatch,auth_config_id}', '')::UUID;
  v_recipients := v_rule.message_variables #> '{dispatch,recipients}';

  -- Resolve alert_dispatch_policy via ladder using org context.
  v_policy_ctx := jsonb_strip_nulls(jsonb_build_object('organization_id', v_trigger.organization_id));
  SELECT *
    INTO v_policy_row
    FROM public.resolve_settings_row_from_context('alert_dispatch_policy', v_policy_ctx)
    LIMIT 1;

  IF FOUND AND v_policy_row.value IS NOT NULL THEN
    v_policy := v_policy_row.value;
    v_channel_cfg := COALESCE(v_policy->'channels'->'comms_whatsapp', '{}'::jsonb);

    -- Provenance (log once per dispatch attempt).
    v_settings_resolution_id := public.log_settings_resolution(
      p_organization_id := v_trigger.organization_id,
      p_category := 'alert_dispatch_policy',
      p_winning_scope_type := v_policy_row.scope_type,
      p_winning_scope_id := v_policy_row.scope_id,
      p_winning_settings_id := v_policy_row.settings_id,
      p_winning_settings_version_id := v_policy_row.settings_version_id,
      p_winning_version := v_policy_row.version,
      p_scope_path := v_policy_row.scope_path,
      p_inputs := jsonb_strip_nulls(jsonb_build_object(
        'alert_trigger_id', v_trigger.id,
        'alert_rule_id', v_rule.id,
        'channels', v_rule.alert_channels
      )),
      p_merge_notes := NULL
    );
  END IF;

  -- Policy defaults: auth + recipients (applied only when rule overrides are absent).
  v_inherit_auth := COALESCE(NULLIF(v_channel_cfg->>'inherit_auth_config_from_comms_reply_policy', '')::BOOLEAN, FALSE);
  v_use_provider_default := COALESCE(NULLIF(v_channel_cfg->>'use_provider_default_recipient_when_missing', '')::BOOLEAN, FALSE);

  IF v_dispatch_auth IS NULL THEN
    BEGIN
      v_dispatch_auth := NULLIF(v_channel_cfg->>'auth_config_id', '')::UUID;
    EXCEPTION
      WHEN others THEN
        v_dispatch_auth := NULL;
    END;
  END IF;

  IF v_dispatch_auth IS NULL AND v_inherit_auth THEN
    DECLARE
      v_reply_row RECORD;
    BEGIN
      SELECT *
        INTO v_reply_row
        FROM public.resolve_settings_row('comms_reply_policy', 'tenant', v_trigger.organization_id)
        LIMIT 1;
      IF FOUND AND v_reply_row.value IS NOT NULL THEN
        v_dispatch_auth := NULLIF(v_reply_row.value->>'auth_config_id', '')::UUID;
      END IF;
    END;
  END IF;

  IF v_dispatch_auth IS NOT NULL AND v_rule.alert_channels ? 'comms_whatsapp' THEN
    SELECT provider_id INTO v_provider_id FROM public.provider_auth_configs
     WHERE id = v_dispatch_auth
       AND (owner_organization_id IS NULL OR owner_organization_id = v_trigger.organization_id)
       AND public.outbound_provider_in_organization_v1(provider_id, v_trigger.organization_id);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Invalid alert provider' USING ERRCODE = '23503';
    END IF;
  END IF;

  IF v_recipients IS NULL OR jsonb_typeof(v_recipients) <> 'array' OR jsonb_array_length(v_recipients) = 0 THEN
    v_recipients := v_channel_cfg->'recipients';
  END IF;

  IF (v_recipients IS NULL OR jsonb_typeof(v_recipients) <> 'array' OR jsonb_array_length(v_recipients) = 0)
     AND v_use_provider_default
     AND v_dispatch_auth IS NOT NULL THEN
    IF v_provider_id IS NOT NULL THEN
      SELECT NULLIF(cached_value->>'default_recipient', '')
        INTO v_default_recipient
        FROM public.settings
       WHERE category = 'provider_defaults'
         AND scope_type = 'resource'
         AND scope_id = v_provider_id
       ORDER BY last_updated DESC NULLS LAST
       LIMIT 1;
    END IF;
    IF v_default_recipient IS NOT NULL THEN
      v_recipients := jsonb_build_array(v_default_recipient);
    END IF;
  END IF;

  -- Dispatch: WhatsApp (enqueue-only; no direct network calls).
  FOR v_channel IN
    SELECT DISTINCT jsonb_array_elements_text(COALESCE(v_rule.alert_channels, '[]'::jsonb))
  LOOP
    IF v_channel <> 'comms_whatsapp' THEN
      CONTINUE;
    END IF;

    IF v_dispatch_auth IS NULL THEN
      CONTINUE;
    END IF;

    IF v_recipients IS NULL OR jsonb_typeof(v_recipients) <> 'array' OR jsonb_array_length(v_recipients) = 0 THEN
      CONTINUE;
    END IF;

    FOR v_recipient IN
      SELECT DISTINCT jsonb_array_elements_text(v_recipients)
    LOOP
      BEGIN
        PERFORM set_config('app.workflow_run_id', '', TRUE), set_config('app.workflow_run_step_id', '', TRUE);
        v_outbound_id := public.enqueue_comms_whatsapp(
          v_dispatch_auth,
          v_recipient,
          v_trigger.message,
          v_trigger.id,
          NULL,
          jsonb_strip_nulls(jsonb_build_object(
            'source', 'dispatch_alert_trigger',
            'channel', v_channel,
            'organization_id', v_trigger.organization_id,
            'alert_trigger_id', v_trigger.id,
            'alert_rule_id', v_rule.id,
            'severity', v_trigger.severity
          ))
        );
        PERFORM public.register_alert_delivery_v1(v_trigger.organization_id, v_trigger.id, v_channel, v_outbound_id);
        v_enqueued := v_enqueued + 1;
      EXCEPTION
        WHEN others THEN
          v_errors := v_errors + 1;
      END;
    END LOOP;
  END LOOP;

  IF v_errors > 0 THEN
    v_result := jsonb_build_object('status', CASE WHEN v_enqueued > 0 THEN 'partial' ELSE 'error' END,
      'reason', 'enqueue_failed', 'enqueued', v_enqueued, 'failed', v_errors);
    UPDATE public.alert_triggers SET notified_at = now(),
      context = coalesce(context, '{}') || jsonb_build_object('dispatch', v_result) WHERE id = v_trigger.id;
  ELSIF v_enqueued > 0 THEN
    UPDATE public.alert_triggers
       SET notified_at = now()
     WHERE id = v_trigger.id;
    v_result := jsonb_build_object('status', 'dispatched', 'enqueued', v_enqueued);
  ELSE
    UPDATE public.alert_triggers
       SET notified_at = now(),
           resolution_notes = COALESCE(resolution_notes, 'dispatch_skipped_missing_config')
     WHERE id = v_trigger.id;
    v_result := jsonb_build_object('status', 'skipped', 'reason', 'no_dispatch_targets');
  END IF;

  PERFORM public.log_decision(
    p_organization_id := v_trigger.organization_id,
    p_decision_category := 'alert_dispatch',
    p_resource_type := 'alert_trigger',
    p_resource_id := v_trigger.id,
    p_decision_point := 'dispatch',
    p_decision_outcome := v_result->>'status',
    p_performed_by_system := 'alert_dispatch_worker',
    p_correlation_id := v_trigger.id,
    p_decision_inputs := jsonb_build_object('enqueued', v_enqueued, 'failed', v_errors),
    p_decision_reason := COALESCE(v_result->>'reason', NULL),
    p_settings_resolution_id := v_settings_resolution_id
  );

  RETURN v_result;
END;
$$;

COMMIT;
