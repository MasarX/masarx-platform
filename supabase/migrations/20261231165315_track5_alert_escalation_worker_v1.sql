-- OBS-06. Schedule the policy in force when the alert fires. A job owns
-- one enqueue only; the outbound worker owns all subsequent delivery attempts.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE TABLE public.alert_escalation_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  alert_trigger_id uuid NOT NULL REFERENCES public.alert_triggers(id) ON DELETE CASCADE,
  policy_id uuid NOT NULL,
  step_id uuid NOT NULL REFERENCES public.alert_escalation_steps(id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, policy_id)
    REFERENCES public.alert_escalation_policies(organization_id, id) ON DELETE CASCADE,
  UNIQUE (alert_trigger_id, step_id),
  due_at timestamptz NOT NULL,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  outbound_call_id uuid,
  enqueued_at timestamptz,
  cancelled_at timestamptz,
  exhausted_at timestamptz,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(enqueued_at, cancelled_at, exhausted_at) <= 1),
  CHECK ((enqueued_at IS NULL) = (outbound_call_id IS NULL))
);
CREATE INDEX alert_escalation_jobs_due_idx ON public.alert_escalation_jobs (due_at, id)
  WHERE enqueued_at IS NULL AND cancelled_at IS NULL AND exhausted_at IS NULL;
CREATE INDEX alert_escalation_jobs_step_idx ON public.alert_escalation_jobs (step_id);
CREATE INDEX alert_escalation_jobs_policy_idx ON public.alert_escalation_jobs (organization_id, policy_id);
CREATE INDEX alert_escalation_policies_match_idx ON public.alert_escalation_policies (organization_id, severity)
  WHERE enabled;

CREATE TRIGGER trg_alert_escalation_jobs_set_updated_at BEFORE UPDATE ON public.alert_escalation_jobs
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public','alert_escalation_jobs',true,true,false,'Worker-owned enqueue state. Delivery history lives in alert_delivery_events.');
ALTER TABLE public.alert_escalation_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.alert_escalation_jobs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.alert_escalation_jobs TO service_role;
CREATE POLICY service_read ON public.alert_escalation_jobs FOR SELECT TO service_role USING (true);

-- One set-based join for both migration catch-up and new batches. Browser
-- roles cannot inject queue entries or invoke the worker with a supplied ID.
CREATE FUNCTION public.schedule_alert_escalations_v1(p_trigger_ids uuid[]) RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path = public, pg_temp AS $$
  INSERT INTO public.alert_escalation_jobs (organization_id, alert_trigger_id, policy_id, step_id, due_at)
  SELECT a.organization_id, a.id, p.id, s.id, a.fired_at + make_interval(secs => s.after_seconds)
  FROM public.v_alert_trigger_summary a
  JOIN public.alert_rules r ON r.id = a.rule_id AND r.organization_id = a.organization_id AND r.enabled
  JOIN public.alert_escalation_policies p ON p.organization_id = a.organization_id AND p.enabled AND p.severity = a.severity
  JOIN public.alert_escalation_steps s ON s.organization_id = p.organization_id AND s.policy_id = p.id
  WHERE a.status = 'fired' AND (p_trigger_ids IS NULL OR a.id = ANY(p_trigger_ids))
    AND jsonb_typeof(r.alert_channels) = 'array' AND r.alert_channels @> jsonb_build_array(s.channel)
  ON CONFLICT (alert_trigger_id, step_id) DO NOTHING;
$$;
REVOKE ALL ON FUNCTION public.schedule_alert_escalations_v1(uuid[]) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.sync_alert_escalations_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM public.schedule_alert_escalations_v1(ARRAY(SELECT id FROM new_alerts));
  ELSE
    UPDATE public.alert_escalation_jobs j SET cancelled_at = now()
    FROM new_alerts n JOIN public.v_alert_trigger_summary a ON a.id = n.id
    WHERE j.alert_trigger_id = a.id AND (a.status <> 'fired' OR a.organization_id <> j.organization_id)
      AND j.enqueued_at IS NULL AND j.cancelled_at IS NULL AND j.exhausted_at IS NULL;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.sync_alert_escalations_v1() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER schedule_alert_escalations AFTER INSERT ON public.alert_triggers
  REFERENCING NEW TABLE AS new_alerts FOR EACH STATEMENT EXECUTE FUNCTION public.sync_alert_escalations_v1();
CREATE TRIGGER cancel_alert_escalations AFTER UPDATE ON public.alert_triggers
  REFERENCING NEW TABLE AS new_alerts FOR EACH STATEMENT EXECUTE FUNCTION public.sync_alert_escalations_v1();
SELECT public.schedule_alert_escalations_v1(NULL);

-- The tenant's on-call settings own every destination and provider. A step
-- can select a named recipient within that channel, never supply routing data.
CREATE FUNCTION public.enqueue_alert_escalation_v1(
  p_alert public.v_alert_trigger_summary, p_step public.alert_escalation_steps, p_retry_cap integer
) RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, extensions, pg_temp
-- Scope the auto-created run to just this call. Restore the caller's workflow
-- on exit even when this worker was invoked inline.
SET app.workflow_run_id = '' SET app.workflow_run_step_id = '' AS $$
DECLARE
  v_settings record;
  v_channel jsonb;
  v_destination jsonb;
  v_to text;
  v_template uuid;
  v_levels constant text[] := ARRAY['info','warning','error','critical'];
  v_retries integer;
BEGIN
  SELECT * INTO STRICT v_settings FROM public.resolve_settings_row('ops_oncall_alerting','tenant',p_alert.organization_id);
  IF v_settings.scope_type IS DISTINCT FROM 'tenant' OR v_settings.scope_id IS DISTINCT FROM p_alert.organization_id
    OR v_settings.value->'enabled' IS DISTINCT FROM 'true'::jsonb
    OR (array_position(v_levels, lower(p_alert.severity)) >=
        array_position(v_levels, lower(coalesce(v_settings.value->>'min_severity','warning')))) IS NOT TRUE THEN
    RAISE EXCEPTION 'On-call policy unavailable' USING ERRCODE = '42501';
  END IF;

  v_channel := coalesce(v_settings.value->'channels'->p_step.channel, v_settings.value->p_step.channel);
  IF p_step.channel !~ '^[a-z][a-z0-9_.-]{0,63}$' OR jsonb_typeof(v_channel) IS DISTINCT FROM 'object'
    OR coalesce(v_channel->'enabled','true'::jsonb) <> 'true'::jsonb THEN
    RAISE EXCEPTION 'On-call channel unavailable' USING ERRCODE = '42501';
  END IF;
  IF p_step.recipient_config = '{}'::jsonb THEN
    v_destination := coalesce(v_channel->'to',v_channel->'to_phone');
  ELSIF p_step.recipient_config - 'recipient_key' = '{}'::jsonb
    AND jsonb_typeof(p_step.recipient_config->'recipient_key') = 'string'
    AND nullif(btrim(p_step.recipient_config->>'recipient_key'),'') IS NOT NULL THEN
    v_destination := v_channel->'recipients'->(p_step.recipient_config->>'recipient_key');
  END IF;
  IF jsonb_typeof(v_destination) IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'Invalid on-call recipient' USING ERRCODE = '22023';
  END IF;
  v_to := public.normalize_delivery_destination(v_destination #>> '{}', v_channel->>'to_normalization');
  IF v_to IS NULL THEN
    RAISE EXCEPTION 'Missing on-call destination' USING ERRCODE = '22023';
  END IF;

  SELECT t.id INTO STRICT v_template
    FROM public.providers p JOIN public.operation_templates t ON t.provider_id = p.id
    WHERE p.organization_id = p_alert.organization_id AND p.enabled AND p.provider_type = 'comms'
      AND CASE WHEN v_channel ? 'provider_id' THEN p.id = (v_channel->>'provider_id')::uuid
               ELSE p.name = v_channel->>'provider_name' END
      AND t.operation_name = v_channel->>'operation_name'
      AND t.call_type = 'comms_' || regexp_replace(p_step.channel, '^comms_', '')
    FOR SHARE OF p, t;
  v_retries := coalesce((v_channel->>'max_retries')::integer, p_retry_cap);
  IF v_retries < 1 OR v_retries > p_retry_cap THEN
    RAISE EXCEPTION 'Invalid channel retry limit' USING ERRCODE = '22023';
  END IF;

  RETURN public.enqueue_outbound_call_from_operation_template_v1(
    p_operation_template_id := v_template,
    p_payload := jsonb_build_object('to',v_to,'message',p_alert.message),
    p_job_context := jsonb_build_object(
      'source','alert_escalation_worker','organization_id',p_alert.organization_id,
      'channel',p_step.channel,'alert_trigger_id',p_alert.id,'alert_rule_id',p_alert.rule_id,
      'severity',p_alert.severity,'escalation_policy_id',p_step.policy_id,'escalation_step_id',p_step.id,
      'settings_version_id',v_settings.settings_version_id),
    p_correlation_id := p_alert.id,
    p_priority := coalesce((v_channel->>'priority')::integer,90),
    p_max_retries := v_retries
  );
END;
$$;
REVOKE ALL ON FUNCTION public.enqueue_alert_escalation_v1(public.v_alert_trigger_summary,public.alert_escalation_steps,integer)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.run_alert_escalation_worker() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions, pg_temp AS $$
DECLARE
  v_worker constant text := 'alert_escalation_worker';
  v_throttle record;
  v_config jsonb;
  v_context uuid;
  v_job record;
  v_step public.alert_escalation_steps%ROWTYPE;
  v_retry_delay integer;
  v_max_attempts integer;
  v_retry_cap integer;
  v_labels jsonb;
  v_call uuid;
  v_processed integer := 0;
  v_enqueued integer := 0;
  v_failed integer := 0;
BEGIN
  -- Serialize the throttle decision as well as individual claims. A second
  -- tick must not consume an extra batch before last_run_at is advanced.
  SELECT w.config INTO v_config FROM public.worker_registry w
    JOIN public.cron_config c USING (worker_name)
    WHERE w.worker_name = v_worker AND w.is_active FOR UPDATE OF c SKIP LOCKED;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','inactive_or_busy'); END IF;
  SELECT * INTO STRICT v_throttle FROM public.check_throttle(v_worker);
  IF v_throttle.should_run IS NOT TRUE THEN
    RETURN jsonb_build_object('status','throttled','reason',v_throttle.reason);
  END IF;
  v_max_attempts := (v_config->>'max_enqueue_attempts')::integer;
  v_retry_cap := (v_config->>'max_delivery_retries')::integer;
  IF coalesce(v_max_attempts,0) <= 0 OR coalesce(v_retry_cap,0) <= 0 THEN
    RAISE EXCEPTION 'Invalid escalation retry configuration' USING ERRCODE = '22023';
  END IF;
  v_context := public.create_request_context(v_worker);
  FOR v_job IN
    SELECT j.*, a AS alert
    FROM public.alert_escalation_jobs j JOIN public.v_alert_trigger_summary a ON a.id = j.alert_trigger_id
    JOIN public.alert_escalation_steps ordering ON ordering.id = j.step_id
    WHERE j.due_at <= now() AND j.enqueued_at IS NULL AND j.cancelled_at IS NULL AND j.exhausted_at IS NULL
    ORDER BY j.due_at, j.alert_trigger_id, ordering.step_order, j.id LIMIT v_throttle.batch_size
    FOR UPDATE OF a, j SKIP LOCKED
  LOOP
    v_processed := v_processed + 1;
    SELECT s.* INTO v_step
    FROM public.alert_escalation_steps s
    JOIN public.alert_escalation_policies p ON p.id = s.policy_id AND p.organization_id = s.organization_id
    JOIN public.alert_rules r ON r.organization_id = p.organization_id AND r.id = (v_job.alert).rule_id
    WHERE s.id = v_job.step_id AND s.policy_id = v_job.policy_id AND s.organization_id = v_job.organization_id
      AND p.enabled AND p.severity = (v_job.alert).severity AND r.enabled
      AND (v_job.alert).organization_id = v_job.organization_id AND (v_job.alert).status = 'fired'
      AND jsonb_typeof(r.alert_channels) = 'array' AND r.alert_channels @> jsonb_build_array(s.channel)
    FOR SHARE OF s, p, r;
    IF NOT FOUND THEN
      UPDATE public.alert_escalation_jobs SET cancelled_at = now() WHERE id = v_job.id;
      CONTINUE;
    END IF;
    -- Never send early if an operator lengthened the delay after scheduling.
    IF (v_job.alert).fired_at + make_interval(secs => v_step.after_seconds) > now() THEN
      UPDATE public.alert_escalation_jobs SET due_at = (v_job.alert).fired_at + make_interval(secs => v_step.after_seconds)
        WHERE id = v_job.id;
      CONTINUE;
    END IF;
    IF v_job.attempt_count >= v_max_attempts THEN
      UPDATE public.alert_escalation_jobs SET exhausted_at = now() WHERE id = v_job.id;
      CONTINUE;
    END IF;

    -- Use the dispatcher's label contract when the delivery migration is
    -- installed. During a staggered upgrade the lifecycle schema stands alone.
    IF to_regprocedure('public.alert_dispatch_labels_v1(public.alert_triggers)') IS NOT NULL THEN
      SELECT public.alert_dispatch_labels_v1(a) INTO STRICT v_labels
        FROM public.alert_triggers a WHERE a.id = v_job.alert_trigger_id;
    ELSE
      v_labels := CASE WHEN jsonb_typeof((v_job.alert).payload) = 'object' THEN (v_job.alert).payload ELSE '{}'::jsonb END;
      v_labels := v_labels || CASE WHEN jsonb_typeof(v_labels->'labels') = 'object' THEN v_labels->'labels' ELSE '{}'::jsonb END
        || jsonb_build_object('organization_id',v_job.organization_id,'alert_trigger_id',v_job.alert_trigger_id,
          'severity',(v_job.alert).severity,'alert_rule_id',(v_job.alert).rule_id,
          'resource_type',(v_job.alert).resource_type,'resource_id',(v_job.alert).resource_id);
    END IF;
    v_labels := v_labels || jsonb_build_object('channel',v_step.channel);
    IF (SELECT suppressed FROM public.alert_is_suppressed_v1(v_job.organization_id,v_labels,now())) IS NOT FALSE THEN
      -- Yield the head of the queue without spending an attempt. Recheck
      -- every eligible tick so early revocation and overlapping windows work.
      UPDATE public.alert_escalation_jobs SET due_at = now() + make_interval(secs => v_throttle.interval_seconds_config)
        WHERE id = v_job.id;
      CONTINUE;
    END IF;
    BEGIN
      v_call := public.enqueue_alert_escalation_v1(v_job.alert,v_step,v_retry_cap);
      IF v_call IS NULL THEN RAISE EXCEPTION 'Missing outbound receipt'; END IF;
      IF to_regprocedure('public.register_alert_delivery_v1(uuid,uuid,text,uuid)') IS NOT NULL THEN
        PERFORM public.register_alert_delivery_v1(v_job.organization_id,v_job.alert_trigger_id,v_step.channel,v_call);
      END IF;
      UPDATE public.alert_escalation_jobs SET attempt_count = attempt_count + 1,
        enqueued_at = now(), outbound_call_id = v_call, last_error_code = NULL WHERE id = v_job.id;
      v_enqueued := v_enqueued + 1;
    EXCEPTION WHEN OTHERS THEN
      -- Roll back any partial enqueue. Persist only the SQLSTATE, never a
      -- provider error body, destination or alert message.
      SELECT repeat_after_seconds INTO STRICT v_retry_delay FROM public.alert_escalation_policies
        WHERE id = v_job.policy_id AND organization_id = v_job.organization_id;
      UPDATE public.alert_escalation_jobs SET attempt_count = attempt_count + 1, last_error_code = SQLSTATE,
        exhausted_at = CASE WHEN attempt_count + 1 >= v_max_attempts THEN now() END,
        due_at = now() + make_interval(secs => v_retry_delay)
        WHERE id = v_job.id;
      v_failed := v_failed + 1;
    END;
  END LOOP;
  PERFORM public.complete_request_context(v_context, v_failed > 0, v_processed);
  PERFORM public.update_cron_config(v_worker);
  RETURN jsonb_build_object('status','completed','items_processed',v_processed,'enqueued',v_enqueued,'failed',v_failed);
END;
$$;
REVOKE ALL ON FUNCTION public.run_alert_escalation_worker() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.run_alert_escalation_worker() TO service_role;

INSERT INTO public.worker_registry (worker_name, worker_type, description, schedule, config, is_active)
VALUES ('alert_escalation_worker','monitoring','Enqueue due, unsuppressed tenant alert steps.',
  '* * * * *','{"max_enqueue_attempts":3,"max_delivery_retries":3}',true);
INSERT INTO public.cron_config (worker_name, interval_seconds, batch_size, enabled, notes)
VALUES ('alert_escalation_worker',60,100,true,'Escalation step claims per tick');
SELECT cron.schedule('alert_escalation_tick',schedule,'SELECT public.run_alert_escalation_worker();')
  FROM public.worker_registry WHERE worker_name = 'alert_escalation_worker';
COMMIT;
