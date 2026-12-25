-- Five writes that let a person put stopped background work back in line from Console V2.
--
--   ui_send_message_again_v1     comms.write      a new message for one that failed, through enqueue_comms_attempt_v1,
--                                                 so consent, channel and communication policy decide again
--   ui_retry_webhook_delivery_v1 webhooks.write   one more try of a failed event to a client, on the same call
--   ui_cancel_request_v1         requests.write   a waiting request ends as skipped
--   ui_retry_request_v1          requests.write   a failed request waits for the worker again
--   ui_requeue_label_job_v1      labels.reprint   a failed or stopped label job waits for the renderer again
--
-- Each takes organization, client and sender from the signed-in user, locks its row, allows three tries by hand, and
-- records who did it in decision_log. Asking twice changes nothing the second time. A row of someone else gives the
-- same answer as one that does not exist. Sign-in, access and settings requests cannot be cancelled here: each has its
-- own decision, and dropping the event would leave that decision open.
--
-- Provider calls are left out: repeating one can book a delivery twice.
--
-- Effective grants: EXECUTE to authenticated on the five functions and their api wrappers. Nothing for PUBLIC or anon.
-- No role gains a capability.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE FUNCTION public.ui_send_message_again_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_id uuid := NULLIF(p_args->>'message_id', '')::uuid;
  v_scope text := public.current_user_scope_type();
  v_scope_id uuid := public.current_user_scope_id();
  v_call public.outbound_calls%ROWTYPE;
  v_owner public.outbound_call_owner_v1%ROWTYPE;
  v_last text;
  v_template text;
  v_text text;
  v_count integer;
  v_next uuid;
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_has_capability_v1('comms.write') THEN
    RAISE EXCEPTION 'Capability denied: comms.write' USING ERRCODE = '42501';
  END IF;

  SELECT oc.* INTO v_call FROM public.outbound_calls oc
  WHERE oc.id = v_id AND oc.call_type IN ('comms_sms', 'comms_whatsapp', 'comms_email', 'comms_voice')
  FOR UPDATE;
  SELECT * INTO v_owner FROM public.outbound_call_owner_v1 WHERE id = v_call.id;
  IF v_owner.organization_id IS NULL OR NOT COALESCE(public.is_platform_user() OR (
       v_owner.organization_id = public.current_user_org_id() AND CASE v_scope
         WHEN 'tenant' THEN true
         WHEN 'client' THEN v_owner.shipment_id IS NOT NULL AND v_owner.client_id = v_scope_id
         WHEN 'sender' THEN v_owner.sender_id = v_scope_id
         ELSE false END), false) THEN
    RAISE EXCEPTION 'Message not found' USING ERRCODE = '42501';
  END IF;
  IF v_call.shipment_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'message_has_no_shipment'));
  END IF;

  SELECT oc.id INTO v_next FROM public.outbound_calls oc
  WHERE oc.shipment_id = v_call.shipment_id AND oc.context->>'resend_of' = v_call.id::text LIMIT 1;
  IF v_next IS NOT NULL THEN
    RETURN jsonb_build_object('ok', true, 'status', 'already_sent_again', 'message_id', v_next);
  END IF;

  SELECT ca.status INTO v_last FROM public.comms_attempts ca
  WHERE ca.outbound_call_id = v_call.id ORDER BY ca.attempt_number DESC LIMIT 1;
  IF NOT (v_call.status = 'permanently_failed'
    OR (v_call.status = 'failed' AND v_call.retry_count >= v_call.max_retries)
    OR (v_call.status = 'completed' AND COALESCE(v_last IN ('failed', 'bounce'), false))) THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'message_not_failed'));
  END IF;

  v_count := COALESCE((v_call.context->>'resend_count')::integer, 0) + 1;
  IF v_count > 3 THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'retry_limit_reached'));
  END IF;

  -- The same template with today's details, or the same text when no template was used.
  v_template := NULLIF(v_call.context->>'template_id', '');
  v_text := CASE WHEN v_template IS NULL THEN COALESCE(v_call.body->>'message_text', v_call.body->>'message') END;
  IF v_template IS NULL AND NULLIF(btrim(v_text), '') IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'message_cannot_be_repeated'));
  END IF;

  v_result := public.enqueue_comms_attempt_v1(jsonb_strip_nulls(jsonb_build_object(
    'shipment_id', v_call.shipment_id, 'template_id', v_template, 'message_text', v_text,
    'channel', CASE WHEN v_call.call_type = 'comms_voice' THEN COALESCE(NULLIF(v_call.context->>'channel', ''), 'call')
      ELSE substr(v_call.call_type, 7) END)));
  IF (v_result->>'ok')::boolean IS NOT TRUE THEN
    RETURN v_result;
  END IF;

  v_next := (v_result->>'outbound_call_id')::uuid;
  UPDATE public.outbound_calls
  SET context = context || jsonb_build_object('resend_of', v_call.id, 'resend_count', v_count)
  WHERE id = v_next;

  PERFORM public.log_decision(v_owner.organization_id, 'outbound_call', 'outbound_call', v_call.id,
    'ui_send_message_again_v1', 'sent_again', 'ui_send_message_again_v1', v_call.correlation_id,
    jsonb_build_object('actor_user_id', auth.uid(), 'new_outbound_call_id', v_next, 'try', v_count),
    'A person sent a failed message again.');
  RETURN jsonb_build_object('ok', true, 'status', 'queued', 'message_id', v_next, 'channel', v_result->>'channel');
END;
$function$;

CREATE FUNCTION public.ui_retry_webhook_delivery_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_id uuid := NULLIF(p_args->>'delivery_id', '')::uuid;
  v_scope text := public.current_user_scope_type();
  v_call public.outbound_calls%ROWTYPE;
  v_owner public.outbound_call_owner_v1%ROWTYPE;
  v_count integer;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_has_capability_v1('webhooks.write') THEN
    RAISE EXCEPTION 'Capability denied: webhooks.write' USING ERRCODE = '42501';
  END IF;

  SELECT oc.* INTO v_call FROM public.outbound_calls oc
  WHERE oc.id = v_id AND oc.call_type = 'client_webhook' FOR UPDATE;
  SELECT * INTO v_owner FROM public.outbound_call_owner_v1 WHERE id = v_call.id;
  IF v_owner.organization_id IS NULL OR NOT COALESCE(public.is_platform_user() OR (
       v_owner.organization_id = public.current_user_org_id()
       AND (v_scope = 'tenant' OR (v_scope = 'client' AND v_owner.client_id = public.current_user_scope_id()))
     ), false) THEN
    RAISE EXCEPTION 'Delivery not found' USING ERRCODE = '42501';
  END IF;

  v_count := COALESCE((v_call.context->>'manual_retry_count')::integer, 0);
  IF v_count > 0 AND v_call.status IN ('pending', 'pending_edge', 'in_progress', 'in_progress_edge') THEN
    RETURN jsonb_build_object('ok', true, 'status', 'already_waiting', 'delivery_id', v_id);
  END IF;
  IF NOT (v_call.status = 'permanently_failed'
     OR (v_call.status = 'failed' AND v_call.retry_count >= v_call.max_retries)) THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'delivery_not_failed'));
  END IF;
  IF v_count >= 3 THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'retry_limit_reached'));
  END IF;
  -- The address of a finished call can be erased. Without it there is nowhere to send the event.
  IF v_call.execution_url_vault_id IS NULL AND v_call.url ~* 'redacted' THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'delivery_details_erased'));
  END IF;

  UPDATE public.outbound_calls
  SET status = 'pending', scheduled_at = now(), lease_expires_at = NULL, edge_lease_token = NULL,
      completed_at = NULL, error_message = NULL, response_status_code = NULL,
      max_retries = GREATEST(max_retries, retry_count + 1),
      context = (COALESCE(context, '{}'::jsonb) - 'edge_dispatch' - 'async_request_id')
        || jsonb_build_object('manual_retry_count', v_count + 1)
  WHERE id = v_id;
  UPDATE public.ops_quarantine SET status = 'replayed', resolved_at = now(), resolved_by = auth.uid()
  WHERE resource_type = 'outbound_call' AND resource_id = v_id AND status = 'open';

  PERFORM public.log_decision(v_owner.organization_id, 'outbound_call', 'outbound_call', v_id,
    'ui_retry_webhook_delivery_v1', 'retry_requested', 'ui_retry_webhook_delivery_v1', v_call.correlation_id,
    jsonb_build_object('actor_user_id', auth.uid(), 'prior_status', v_call.status, 'try', v_count + 1),
    'A person asked for one more try of a failed event.');
  RETURN jsonb_build_object('ok', true, 'status', 'waiting', 'delivery_id', v_id);
END;
$function$;

-- Locks the request when it is the caller's. Only organization and platform accounts change requests.
CREATE FUNCTION public.ui_lock_request_v1(p_request_id uuid)
RETURNS public.domain_events
LANGUAGE plpgsql
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_event public.domain_events%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_has_capability_v1('requests.write') THEN
    RAISE EXCEPTION 'Capability denied: requests.write' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_event FROM public.domain_events WHERE id = p_request_id FOR UPDATE;
  IF v_event.id IS NULL OR NOT COALESCE(public.is_platform_user() OR (
       public.current_user_scope_type() = 'tenant' AND v_event.organization_id = public.current_user_org_id()
     ), false) THEN
    RAISE EXCEPTION 'Request not found' USING ERRCODE = '42501';
  END IF;
  RETURN v_event;
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_lock_request_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.ui_cancel_request_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_event public.domain_events%ROWTYPE;
  v_reason text := left(NULLIF(btrim(p_args->>'reason'), ''), 500);
BEGIN
  v_event := public.ui_lock_request_v1(NULLIF(p_args->>'request_id', '')::uuid);
  IF v_event.status = 'skipped' AND v_event.error_reason = 'cancelled_by_person' THEN
    RETURN jsonb_build_object('ok', true, 'status', 'already_cancelled', 'request_id', v_event.id);
  END IF;
  IF v_event.event_type ~ '^(settings_change|capability_grant|user_role|users?[._]|role[._]|session)' THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'request_decided_elsewhere'));
  END IF;
  IF v_event.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'request_not_waiting'));
  END IF;

  UPDATE public.domain_events
  SET status = 'skipped', error_reason = 'cancelled_by_person', processed_at = now()
  WHERE id = v_event.id;
  PERFORM public.log_decision(v_event.organization_id, 'domain_event', 'domain_event', v_event.id,
    'ui_cancel_request_v1', 'cancelled', 'ui_cancel_request_v1', v_event.correlation_id,
    jsonb_strip_nulls(jsonb_build_object('actor_user_id', auth.uid(), 'event_type', v_event.event_type)), v_reason);
  RETURN jsonb_build_object('ok', true, 'status', 'cancelled', 'request_id', v_event.id);
END;
$function$;

CREATE FUNCTION public.ui_retry_request_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_event public.domain_events%ROWTYPE;
  v_tries integer;
BEGIN
  v_event := public.ui_lock_request_v1(NULLIF(p_args->>'request_id', '')::uuid);
  SELECT count(*) INTO v_tries FROM public.decision_log
  WHERE resource_type = 'domain_event' AND resource_id = v_event.id AND decision_point = 'ui_retry_request_v1';
  IF v_tries > 0 AND v_event.status IN ('pending', 'processing') THEN
    RETURN jsonb_build_object('ok', true, 'status', 'already_waiting', 'request_id', v_event.id);
  END IF;
  IF v_event.status <> 'failed' THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'request_not_failed'));
  END IF;
  IF v_tries >= 3 THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'retry_limit_reached'));
  END IF;

  -- The automatic retry count stays as it is, so a request that fails again is set aside again.
  UPDATE public.domain_events SET status = 'pending', error_reason = NULL, processed_at = NULL WHERE id = v_event.id;
  UPDATE public.ops_quarantine SET status = 'replayed', resolved_at = now(), resolved_by = auth.uid()
  WHERE resource_type = 'domain_event' AND resource_id = v_event.id AND status = 'open';
  PERFORM public.log_decision(v_event.organization_id, 'domain_event', 'domain_event', v_event.id,
    'ui_retry_request_v1', 'retry_requested', 'ui_retry_request_v1', v_event.correlation_id,
    jsonb_strip_nulls(jsonb_build_object('actor_user_id', auth.uid(), 'event_type', v_event.event_type,
      'prior_workflow_run_id', v_event.workflow_run_id, 'try', v_tries + 1)),
    'A person asked for one more try of a failed request.');
  RETURN jsonb_build_object('ok', true, 'status', 'waiting', 'request_id', v_event.id);
END;
$function$;

CREATE FUNCTION public.ui_requeue_label_job_v1(p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_id uuid := NULLIF(p_args->>'label_job_id', '')::uuid;
  v_scope text := public.current_user_scope_type();
  v_scope_id uuid := public.current_user_scope_id();
  v_job public.label_jobs%ROWTYPE;
  v_tries integer;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_has_capability_v1('labels.reprint') THEN
    RAISE EXCEPTION 'Capability denied: labels.reprint' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_job FROM public.label_jobs WHERE id = v_id FOR UPDATE;
  IF v_job.id IS NULL OR NOT COALESCE(public.is_platform_user() OR (
       v_job.organization_id = public.current_user_org_id() AND CASE v_scope
         WHEN 'tenant' THEN true
         WHEN 'client' THEN v_job.client_id = v_scope_id
         WHEN 'sender' THEN EXISTS (
           SELECT 1 FROM public.shipments s WHERE s.id = v_job.shipment_id AND s.sender_id = v_scope_id)
         ELSE false END), false) THEN
    RAISE EXCEPTION 'Label job not found' USING ERRCODE = '42501';
  END IF;

  v_tries := jsonb_array_length(jsonb_path_query_array(
    COALESCE(v_job.retry_state, '[]'::jsonb), '$[*] ? (@.kind == "manual_retry")'));
  IF v_job.status = 'pending' AND v_job.attempts < v_job.max_attempts THEN
    RETURN jsonb_build_object('ok', true, 'status', 'already_waiting', 'label_job_id', v_id);
  END IF;
  -- The same ten minutes the automatic recovery waits after a lease ends.
  IF v_job.status = 'succeeded'
     OR (v_job.status = 'in_progress' AND COALESCE(v_job.lease_expires_at >= now() - interval '10 minutes', true)) THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'label_not_stopped'));
  END IF;
  IF v_tries >= 3 THEN
    RETURN jsonb_build_object('ok', false, 'error', jsonb_build_object('code', 'retry_limit_reached'));
  END IF;

  UPDATE public.label_jobs
  SET status = 'pending', scheduled_at = now(), lease_expires_at = NULL, completed_at = NULL, error_reason = NULL,
      max_attempts = GREATEST(max_attempts, attempts + 1),
      retry_state = COALESCE(retry_state, '[]'::jsonb) || jsonb_build_array(jsonb_build_object(
        'kind', 'manual_retry', 'at', now(), 'by', auth.uid(), 'prior_status', v_job.status))
  WHERE id = v_id AND organization_id = v_job.organization_id;
  UPDATE public.ops_quarantine SET status = 'replayed', resolved_at = now(), resolved_by = auth.uid()
  WHERE resource_type = 'label_job' AND resource_id = v_id AND status = 'open';

  PERFORM public.log_decision(v_job.organization_id, 'label_job', 'label_job', v_id,
    'ui_requeue_label_job_v1', 'retry_requested', 'ui_requeue_label_job_v1', NULL,
    jsonb_build_object('actor_user_id', auth.uid(), 'prior_status', v_job.status, 'attempts', v_job.attempts,
      'try', v_tries + 1),
    'A person asked for one more try of a stopped label.');
  RETURN jsonb_build_object('ok', true, 'status', 'waiting', 'label_job_id', v_id);
END;
$function$;

CREATE FUNCTION api.ui_send_message_again_v1(p_args jsonb) RETURNS jsonb
LANGUAGE sql SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT public.ui_send_message_again_v1(p_args); $function$;
CREATE FUNCTION api.ui_retry_webhook_delivery_v1(p_args jsonb) RETURNS jsonb
LANGUAGE sql SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT public.ui_retry_webhook_delivery_v1(p_args); $function$;
CREATE FUNCTION api.ui_cancel_request_v1(p_args jsonb) RETURNS jsonb
LANGUAGE sql SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT public.ui_cancel_request_v1(p_args); $function$;
CREATE FUNCTION api.ui_retry_request_v1(p_args jsonb) RETURNS jsonb
LANGUAGE sql SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT public.ui_retry_request_v1(p_args); $function$;
CREATE FUNCTION api.ui_requeue_label_job_v1(p_args jsonb) RETURNS jsonb
LANGUAGE sql SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT public.ui_requeue_label_job_v1(p_args); $function$;

REVOKE ALL ON FUNCTION public.ui_send_message_again_v1(jsonb), api.ui_send_message_again_v1(jsonb),
  public.ui_retry_webhook_delivery_v1(jsonb), api.ui_retry_webhook_delivery_v1(jsonb),
  public.ui_cancel_request_v1(jsonb), api.ui_cancel_request_v1(jsonb),
  public.ui_retry_request_v1(jsonb), api.ui_retry_request_v1(jsonb),
  public.ui_requeue_label_job_v1(jsonb), api.ui_requeue_label_job_v1(jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_send_message_again_v1(jsonb), api.ui_send_message_again_v1(jsonb),
  public.ui_retry_webhook_delivery_v1(jsonb), api.ui_retry_webhook_delivery_v1(jsonb),
  public.ui_cancel_request_v1(jsonb), api.ui_cancel_request_v1(jsonb),
  public.ui_retry_request_v1(jsonb), api.ui_retry_request_v1(jsonb),
  public.ui_requeue_label_job_v1(jsonb), api.ui_requeue_label_job_v1(jsonb) TO authenticated;

COMMIT;
