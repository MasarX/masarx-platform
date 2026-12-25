-- Five reads that let a tenant see its own background work in Console V2, and one of them the platform team too.
--
--   ui_list_messages_v1            shipments.read      messages to recipients: channel, template, masked contact, outcome
--   ui_list_webhook_deliveries_v1  webhooks.read       events received from sources, and events sent to clients
--   ui_list_stopped_labels_v1      labels.read         label jobs that failed or stopped part way
--   ui_list_driver_app_refusals_v1 routes.write        driver app actions the server refused (drivers hold routes.read)
--   ui_background_work_v1          observability.read  queue counts; the platform team also gets the scheduled jobs
--
-- The tables behind them stay closed: outbound_calls and comms_attempts hold message texts, contacts and credentials,
-- so no policy or table grant is added. Each function takes the caller's organization, client and sender from the
-- signed-in user. A message, event or label returns no text, address or error text, except the label error that the
-- label_jobs list already shows. Lists hold the newest 1,000 rows. Messages and events cover the last 30 days;
-- the messages of one shipment go back to its first.
--
-- Effective grants: EXECUTE to authenticated on the five functions and their api wrappers. The owner
-- view and the reason, repeat and delivery functions stay with the database owner. Nothing for PUBLIC or anon.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE INDEX IF NOT EXISTS outbound_calls_type_created_idx ON public.outbound_calls (call_type, created_at DESC);
CREATE INDEX IF NOT EXISTS outbound_calls_unfinished_idx ON public.outbound_calls (created_at DESC)
  WHERE status <> 'completed';
CREATE INDEX IF NOT EXISTS webhook_inbox_source_created_idx ON public.webhook_inbox (webhook_source_id, created_at DESC);
CREATE INDEX IF NOT EXISTS fieldops_outbox_rejections_org_failed_idx
  ON public.fieldops_outbox_rejections (organization_id, failed_at DESC);
CREATE INDEX IF NOT EXISTS outbound_calls_retry_of_idx ON public.outbound_calls ((context->>'retry_of'))
  WHERE context ? 'retry_of';

-- Whose outbound call it is. The table has no organization column: the owner is the shipment's organization, else the
-- one of the provider, recipient or client the call goes to. A call that names two organizations belongs to nobody.
CREATE VIEW public.outbound_call_owner_v1 WITH (security_invoker = true) AS
SELECT oc.id,
  CASE WHEN s.organization_id IS NOT NULL AND t.organization_id IS NOT NULL AND s.organization_id <> t.organization_id
    THEN NULL ELSE COALESCE(s.organization_id, t.organization_id) END AS organization_id,
  COALESCE(s.client_id, t.client_id) AS client_id,
  s.sender_id,
  t.target_name,
  s.id AS shipment_id,
  s.tracking_number,
  s.recipient_id
FROM public.outbound_calls oc
LEFT JOIN public.shipments s ON s.id = oc.shipment_id
LEFT JOIN public.providers p ON oc.target_type = 'provider' AND p.id = oc.target_id
LEFT JOIN public.recipients r ON oc.target_type = 'recipient' AND r.id = oc.target_id
LEFT JOIN public.clients c ON oc.target_type = 'client' AND c.id = oc.target_id
CROSS JOIN LATERAL (SELECT
  COALESCE(p.organization_id, r.organization_id, c.organization_id,
    CASE WHEN oc.target_type = 'organization' THEN oc.target_id END) AS organization_id,
  COALESCE(r.client_id, c.id) AS client_id,
  COALESCE(c.name, p.name) AS target_name) t;
REVOKE ALL ON public.outbound_call_owner_v1 FROM PUBLIC, anon, authenticated, service_role;

-- Whether a message can be sent again from what is stored. The pickup code of a hub is filled in only when the message
-- leaves, for one call, so its stored text holds a marker. The same goes for any other __MARKER__ in the text.
CREATE FUNCTION public.outbound_message_repeatable_v1(p_context jsonb, p_body jsonb)
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT COALESCE(p_context->>'source', '') <> 'fieldops_hub_pickup'
    AND COALESCE(p_body::text, '') !~ '__[A-Z][A-Z0-9_]*__'
    AND (NULLIF(p_context->>'template_id', '') IS NOT NULL
      OR NULLIF(btrim(COALESCE(p_body->>'message_text', p_body->>'message')), '') IS NOT NULL);
$function$;
REVOKE ALL ON FUNCTION public.outbound_message_repeatable_v1(jsonb, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- The deliveries of one event: the first call and every new call made for it (context.retry_of).
CREATE FUNCTION public.outbound_call_deliveries_v1(p_call_id uuid)
RETURNS SETOF uuid
LANGUAGE sql STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  WITH RECURSIVE earlier AS (
    SELECT oc.id, oc.context->>'retry_of' AS retry_of FROM public.outbound_calls oc WHERE oc.id = p_call_id
    UNION
    SELECT oc.id, oc.context->>'retry_of' FROM earlier e JOIN public.outbound_calls oc
      ON oc.id = CASE WHEN e.retry_of ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN e.retry_of::uuid END
  ), deliveries AS (
    SELECT e.id FROM earlier e
    UNION
    SELECT oc.id FROM deliveries d JOIN public.outbound_calls oc
      ON oc.context ? 'retry_of' AND oc.context->>'retry_of' = d.id::text
  )
  SELECT d.id FROM deliveries d;
$function$;
REVOKE ALL ON FUNCTION public.outbound_call_deliveries_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- True when another delivery of the same event arrived or is still on its way.
CREATE FUNCTION public.outbound_call_delivered_elsewhere_v1(p_call_id uuid)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path TO 'public', 'pg_temp'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM public.outbound_call_deliveries_v1(p_call_id) d(id) JOIN public.outbound_calls oc ON oc.id = d.id
    WHERE oc.id <> p_call_id AND oc.status NOT IN ('permanently_failed', 'skipped')
      AND NOT (oc.status = 'failed' AND oc.retry_count >= oc.max_retries));
$function$;
REVOKE ALL ON FUNCTION public.outbound_call_delivered_elsewhere_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;

-- Why a call failed, as a fixed word the screen translates. The raw text can hold addresses and provider details.
CREATE FUNCTION public.outbound_failure_reason_v1(p_status_code integer, p_error text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO 'pg_catalog', 'pg_temp'
AS $function$
  SELECT CASE
    WHEN p_error = 'recipient_opted_out' THEN 'opted_out'
    WHEN p_status_code IN (401, 403) THEN 'access'
    WHEN p_status_code IN (404, 410) THEN 'address_not_found'
    WHEN p_status_code = 429 THEN 'busy'
    WHEN p_status_code IN (408, 504) OR p_error ~* 'time(d )?-?out' THEN 'no_answer'
    WHEN p_status_code >= 500 THEN 'receiver_error'
    WHEN p_status_code >= 400 THEN 'rejected'
    WHEN p_error ~* '(url_invalid|template|credential|policy_missing|not configured)' THEN 'setup'
    WHEN COALESCE(p_status_code, 0) = 0 THEN 'no_answer'
    ELSE 'not_delivered'
  END;
$function$;
REVOKE ALL ON FUNCTION public.outbound_failure_reason_v1(integer, text) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.ui_list_messages_v1(p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_platform boolean := COALESCE(public.is_platform_user(), false);
  v_org uuid := public.current_user_org_id();
  v_scope text := public.current_user_scope_type();
  v_scope_id uuid := public.current_user_scope_id();
  v_failed boolean := COALESCE(p_args->>'view', 'all') = 'failed';
  v_shipment uuid := NULLIF(p_args->>'shipment_id', '')::uuid;
  v_limit integer := COALESCE((p_args->>'limit')::integer, 100);
  v_offset integer := COALESCE((p_args->>'offset')::integer, 0);
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR NOT public.user_has_capability_v1('shipments.read') THEN
    RAISE EXCEPTION 'Capability denied: shipments.read' USING ERRCODE = '42501';
  END IF;
  IF v_limit NOT BETWEEN 1 AND 100 OR v_offset NOT BETWEEN 0 AND 1000 THEN
    RAISE EXCEPTION 'ui_list_messages_v1 page is out of range' USING ERRCODE = '22023';
  END IF;

  WITH found AS MATERIALIZED (
    SELECT oc.id, oc.created_at, o.organization_id, o.shipment_id, o.tracking_number, o.recipient_id
    FROM public.outbound_calls oc
    JOIN public.outbound_call_owner_v1 o ON o.id = oc.id
    WHERE oc.call_type IN ('comms_sms', 'comms_whatsapp', 'comms_email', 'comms_voice')
      AND (v_shipment IS NOT NULL OR oc.created_at >= now() - interval '30 days')
      AND (v_shipment IS NULL OR oc.shipment_id = v_shipment)
      AND (v_platform OR (o.organization_id = v_org AND CASE v_scope
        WHEN 'tenant' THEN true
        WHEN 'client' THEN o.shipment_id IS NOT NULL AND o.client_id = v_scope_id
        WHEN 'sender' THEN o.sender_id = v_scope_id
        ELSE false END))
      AND (NOT v_failed OR oc.status = 'permanently_failed'
        OR (oc.status = 'failed' AND oc.retry_count >= oc.max_retries)
        OR (oc.status = 'completed' AND (
          SELECT ca.status IN ('failed', 'bounce') FROM public.comms_attempts ca
          WHERE ca.outbound_call_id = oc.id ORDER BY ca.attempt_number DESC LIMIT 1)))
    ORDER BY oc.created_at DESC, oc.id
    LIMIT 1000
  ), page AS (
    SELECT * FROM found ORDER BY created_at DESC, id LIMIT v_limit OFFSET v_offset
  ), shown AS (
    SELECT page.*, substr(oc.call_type, 7) AS channel, oc.retry_count, oc.completed_at,
      oc.response_status_code, oc.error_message, oc.call_type,
      COALESCE(mt.template_name, CASE WHEN mt.id IS NULL THEN oc.body->>'stage' END) AS template,
      COALESCE((oc.context->>'resend_count')::integer, 0) AS resend_count,
      public.outbound_message_repeatable_v1(oc.context, oc.body) AS repeatable,
      COALESCE(CASE WHEN oc.call_type = 'comms_email' THEN oc.body #>> '{recipient,email}'
        ELSE oc.body #>> '{recipient,phone_number}' END,
        CASE WHEN oc.call_type = 'comms_email' THEN rc.email ELSE rc.phone_number END) AS contact,
      last_try.status AS last_status, last_try.error_message AS last_error,
      CASE
        WHEN oc.status = 'skipped' THEN 'skipped'
        WHEN oc.status = 'permanently_failed'
          OR (oc.status = 'failed' AND oc.retry_count >= oc.max_retries) THEN 'failed'
        WHEN oc.status = 'failed' THEN 'retrying'
        WHEN oc.status = 'completed' THEN COALESCE(last_try.status, 'sent')
        ELSE 'queued'
      END AS state
    FROM page
    JOIN public.outbound_calls oc ON oc.id = page.id
    LEFT JOIN public.message_templates mt ON mt.id::text = oc.context->>'template_id'
      AND mt.organization_id = page.organization_id
    LEFT JOIN public.recipients rc ON rc.organization_id = page.organization_id
      AND rc.id = CASE WHEN oc.target_type = 'recipient' THEN oc.target_id ELSE page.recipient_id END
    LEFT JOIN LATERAL (
      SELECT ca.status, ca.error_message FROM public.comms_attempts ca
      WHERE ca.outbound_call_id = oc.id ORDER BY ca.attempt_number DESC LIMIT 1
    ) last_try ON true
  )
  SELECT jsonb_build_object('total', (SELECT count(*) FROM found), 'limit', v_limit, 'offset', v_offset,
    'rows', COALESCE(jsonb_agg(jsonb_build_object(
      'id', id,
      'organization_name', CASE WHEN v_platform THEN (
        SELECT org.name FROM public.organizations org WHERE org.id = organization_id) END,
      'channel', channel,
      'template', template,
      'recipient', CASE WHEN channel = 'email' THEN public.public_tracking_mask_email_v1(contact)
        ELSE public.public_tracking_mask_phone_v1(contact) END,
      'shipment_id', shipment_id,
      'tracking_number', tracking_number,
      'status', state,
      'reason_code', CASE
        WHEN state IN ('failed', 'retrying', 'skipped')
          THEN public.outbound_failure_reason_v1(response_status_code, COALESCE(error_message, last_error))
        WHEN state = 'bounce' THEN 'not_delivered' END,
      'attempts', retry_count,
      'created_at', created_at,
      'finished_at', completed_at,
      'sent_again', again.found,
      'can_send_again', state IN ('failed', 'bounce') AND shipment_id IS NOT NULL AND repeatable
        AND resend_count < 3 AND NOT again.found
    ) ORDER BY created_at DESC, id), '[]'::jsonb))
    INTO v_result
  FROM shown
  CROSS JOIN LATERAL (SELECT EXISTS (
    SELECT 1 FROM public.outbound_calls next_call
    WHERE next_call.shipment_id = shown.shipment_id AND next_call.context->>'resend_of' = shown.id::text
  ) AS found) again;
  RETURN v_result;
END;
$function$;

CREATE FUNCTION public.ui_list_webhook_deliveries_v1(p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_platform boolean := COALESCE(public.is_platform_user(), false);
  v_org uuid := public.current_user_org_id();
  v_scope text := public.current_user_scope_type();
  v_scope_id uuid := public.current_user_scope_id();
  v_direction text := COALESCE(p_args->>'direction', 'received');
  v_failed boolean := COALESCE(p_args->>'view', 'all') = 'failed';
  v_limit integer := COALESCE((p_args->>'limit')::integer, 100);
  v_offset integer := COALESCE((p_args->>'offset')::integer, 0);
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR NOT public.user_has_capability_v1('webhooks.read') THEN
    RAISE EXCEPTION 'Capability denied: webhooks.read' USING ERRCODE = '42501';
  END IF;
  IF v_direction NOT IN ('received', 'sent') OR v_limit NOT BETWEEN 1 AND 100 OR v_offset NOT BETWEEN 0 AND 1000 THEN
    RAISE EXCEPTION 'ui_list_webhook_deliveries_v1 request is out of range' USING ERRCODE = '22023';
  END IF;

  IF v_direction = 'received' THEN
    -- The newest rows of each source first, so one busy source never makes the read scan the whole inbox.
    WITH found AS MATERIALIZED (
      SELECT recent.*, ws.name, ws.organization_id AS owner_id
      FROM public.webhook_sources ws
      CROSS JOIN LATERAL (
        SELECT wi.id, wi.event_type, wi.processing_status, wi.ack_status_code, wi.ack_sent_at, wi.retry_count,
          wi.created_at, wi.processed_at
        FROM public.webhook_inbox wi
        WHERE wi.webhook_source_id = ws.id AND wi.created_at >= now() - interval '30 days'
          AND (NOT v_failed OR wi.processing_status IN ('failed', 'dead_letter'))
        ORDER BY wi.created_at DESC LIMIT 1000
      ) recent
      WHERE v_platform OR (ws.organization_id = v_org AND CASE v_scope
        WHEN 'tenant' THEN true
        WHEN 'client' THEN EXISTS (
          SELECT 1 FROM public.senders s WHERE s.id = ws.sender_id AND s.client_id = v_scope_id)
        WHEN 'sender' THEN ws.sender_id = v_scope_id
        ELSE false END)
      ORDER BY recent.created_at DESC, recent.id
      LIMIT 1000
    ), page AS (
      SELECT * FROM found ORDER BY created_at DESC, id LIMIT v_limit OFFSET v_offset
    )
    SELECT jsonb_build_object('total', (SELECT count(*) FROM found), 'limit', v_limit, 'offset', v_offset,
      'rows', COALESCE(jsonb_agg(jsonb_build_object(
        'id', id, 'direction', 'received', 'name', name, 'event_type', event_type,
        'organization_name', CASE WHEN v_platform THEN (
          SELECT org.name FROM public.organizations org WHERE org.id = owner_id) END,
        'status', CASE
          WHEN processing_status IN ('failed', 'dead_letter') THEN 'failed'
          WHEN processing_status IN ('succeeded', 'processed') THEN 'done'
          WHEN processing_status = 'skipped' THEN 'skipped'
          ELSE 'waiting' END,
        'response_code', ack_status_code, 'responded_at', ack_sent_at, 'attempts', retry_count,
        'created_at', created_at, 'finished_at', processed_at, 'can_retry', false
      ) ORDER BY created_at DESC, id), '[]'::jsonb))
      INTO v_result FROM page;
    RETURN v_result;
  END IF;

  WITH found AS MATERIALIZED (
    SELECT oc.id, oc.created_at, oc.status, oc.retry_count, oc.max_retries, oc.response_status_code, oc.latency_ms,
      oc.error_message, oc.completed_at, oc.url, oc.execution_url_vault_id,
      COALESCE((oc.context->>'manual_retry_count')::integer, 0) AS manual_retries,
      oc.context->>'canonical_status' AS shipment_status,
      o.organization_id AS owner_id, o.shipment_id, o.tracking_number,
      COALESCE((SELECT c.name FROM public.clients c WHERE c.id = o.client_id), o.target_name) AS name
    FROM public.outbound_calls oc
    JOIN public.outbound_call_owner_v1 o ON o.id = oc.id
    WHERE oc.call_type = 'client_webhook' AND oc.created_at >= now() - interval '30 days'
      AND (NOT v_failed OR oc.status = 'permanently_failed'
        OR (oc.status = 'failed' AND oc.retry_count >= oc.max_retries))
      AND (v_platform OR (o.organization_id = v_org AND CASE v_scope
        WHEN 'tenant' THEN true
        WHEN 'client' THEN o.client_id = v_scope_id
        WHEN 'sender' THEN o.sender_id = v_scope_id
        ELSE false END))
    ORDER BY oc.created_at DESC, oc.id
    LIMIT 1000
  ), page AS (
    SELECT found.*, CASE
      WHEN status = 'permanently_failed' OR (status = 'failed' AND retry_count >= max_retries) THEN 'failed'
      WHEN status = 'failed' THEN 'retrying'
      WHEN status = 'completed' THEN 'done'
      WHEN status = 'skipped' THEN 'skipped'
      ELSE 'waiting' END AS state
    FROM found ORDER BY created_at DESC, id LIMIT v_limit OFFSET v_offset
  )
  SELECT jsonb_build_object('total', (SELECT count(*) FROM found), 'limit', v_limit, 'offset', v_offset,
    'rows', COALESCE(jsonb_agg(jsonb_build_object(
      'id', id, 'direction', 'sent', 'name', name, 'shipment_status', shipment_status,
      'organization_name', CASE WHEN v_platform THEN (
        SELECT org.name FROM public.organizations org WHERE org.id = owner_id) END,
      'shipment_id', shipment_id, 'tracking_number', tracking_number,
      'status', state,
      'reason_code', CASE WHEN state IN ('failed', 'retrying')
        THEN public.outbound_failure_reason_v1(response_status_code, error_message) END,
      'response_code', NULLIF(response_status_code, 0), 'latency_ms', latency_ms, 'attempts', retry_count,
      'created_at', created_at, 'finished_at', completed_at,
      'can_retry', state = 'failed' AND manual_retries < 3
        AND (execution_url_vault_id IS NOT NULL OR url !~* 'redacted')
        AND NOT public.outbound_call_delivered_elsewhere_v1(id)
    ) ORDER BY created_at DESC, id), '[]'::jsonb))
    INTO v_result FROM page;
  RETURN v_result;
END;
$function$;

CREATE FUNCTION public.ui_list_stopped_labels_v1(p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_platform boolean := COALESCE(public.is_platform_user(), false);
  v_org uuid := public.current_user_org_id();
  v_scope text := public.current_user_scope_type();
  v_scope_id uuid := public.current_user_scope_id();
  v_limit integer := COALESCE((p_args->>'limit')::integer, 100);
  v_offset integer := COALESCE((p_args->>'offset')::integer, 0);
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR NOT public.user_has_capability_v1('labels.read') THEN
    RAISE EXCEPTION 'Capability denied: labels.read' USING ERRCODE = '42501';
  END IF;
  IF v_limit NOT BETWEEN 1 AND 100 OR v_offset NOT BETWEEN 0 AND 1000 THEN
    RAISE EXCEPTION 'ui_list_stopped_labels_v1 page is out of range' USING ERRCODE = '22023';
  END IF;

  WITH found AS MATERIALIZED (
    SELECT lj.id, lj.organization_id, lj.label_type, lj.status, lj.attempts, lj.max_attempts, lj.error_reason,
      lj.updated_at, lj.created_at, lj.retry_state, s.id AS shipment_id, s.tracking_number
    FROM public.label_jobs lj
    LEFT JOIN public.shipments s ON s.id = lj.shipment_id AND s.client_id = lj.client_id
    WHERE (lj.status = 'failed'
        OR (lj.status = 'in_progress' AND lj.lease_expires_at < now() - interval '10 minutes')
        OR (lj.status = 'pending' AND lj.attempts >= lj.max_attempts))
      AND (v_platform OR (lj.organization_id = v_org AND CASE v_scope
        WHEN 'tenant' THEN true
        WHEN 'client' THEN lj.client_id = v_scope_id
        WHEN 'sender' THEN s.sender_id = v_scope_id
        ELSE false END))
    ORDER BY lj.updated_at DESC, lj.id
    LIMIT 1000
  ), page AS (
    SELECT * FROM found ORDER BY updated_at DESC, id LIMIT v_limit OFFSET v_offset
  )
  SELECT jsonb_build_object('total', (SELECT count(*) FROM found), 'limit', v_limit, 'offset', v_offset,
    'rows', COALESCE(jsonb_agg(jsonb_build_object(
      'id', id, 'label_type', label_type, 'shipment_id', shipment_id, 'tracking_number', tracking_number,
      'organization_name', CASE WHEN v_platform THEN (
        SELECT org.name FROM public.organizations org WHERE org.id = organization_id) END,
      'status', CASE WHEN status = 'failed' THEN 'failed' ELSE 'stopped' END,
      'attempts', attempts, 'error_reason', error_reason, 'created_at', created_at, 'updated_at', updated_at,
      'can_retry', jsonb_array_length(jsonb_path_query_array(
        COALESCE(retry_state, '[]'::jsonb), '$[*] ? (@.kind == "manual_retry")')) < 3
    ) ORDER BY updated_at DESC, id), '[]'::jsonb))
    INTO v_result FROM page;
  RETURN v_result;
END;
$function$;

CREATE FUNCTION public.ui_list_driver_app_refusals_v1(p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_platform boolean := COALESCE(public.is_platform_user(), false);
  v_org uuid := public.current_user_org_id();
  v_limit integer := COALESCE((p_args->>'limit')::integer, 100);
  v_offset integer := COALESCE((p_args->>'offset')::integer, 0);
  v_result jsonb;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR NOT public.user_has_capability_v1('routes.write')
     OR NOT (v_platform OR COALESCE(public.current_user_scope_type() = 'tenant', false)) THEN
    RAISE EXCEPTION 'Capability denied: routes.write' USING ERRCODE = '42501';
  END IF;
  IF v_limit NOT BETWEEN 1 AND 100 OR v_offset NOT BETWEEN 0 AND 1000 THEN
    RAISE EXCEPTION 'ui_list_driver_app_refusals_v1 page is out of range' USING ERRCODE = '22023';
  END IF;

  WITH found AS MATERIALIZED (
    SELECT * FROM public.fieldops_outbox_rejections fr
    WHERE (v_platform OR fr.organization_id = v_org) AND fr.expires_at > now()
    ORDER BY fr.failed_at DESC, fr.id
    LIMIT 1000
  ), page AS (
    SELECT * FROM found ORDER BY failed_at DESC, id LIMIT v_limit OFFSET v_offset
  )
  SELECT jsonb_build_object('total', (SELECT count(*) FROM found), 'limit', v_limit, 'offset', v_offset,
    'rows', COALESCE(jsonb_agg(jsonb_build_object(
      'id', page.id, 'driver_id', page.actor_id, 'driver_name', u.full_name,
      'organization_name', CASE WHEN v_platform THEN (
        SELECT org.name FROM public.organizations org WHERE org.id = page.organization_id) END,
      'action_kind', page.action_kind, 'reason_code', page.failure_reason,
      'route_run_id', page.route_run_id, 'shipment_id', page.shipment_id, 'tracking_number', s.tracking_number,
      'queued_at', page.queued_at, 'failed_at', page.failed_at,
      'driver_informed', page.discard_accepted_at IS NOT NULL
    ) ORDER BY page.failed_at DESC, page.id), '[]'::jsonb))
    INTO v_result
  FROM page
  LEFT JOIN public.users u ON u.id = page.actor_id AND u.organization_id = page.organization_id
  LEFT JOIN public.shipments s ON s.id = page.shipment_id AND s.organization_id = page.organization_id;
  RETURN v_result;
END;
$function$;

-- Counts stop at 1,000. Failed work covers the last 30 days. Work the maintenance worker gave up on is set aside.
CREATE FUNCTION public.ui_background_work_v1()
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_platform boolean := COALESCE(public.is_platform_user(), false);
  v_org uuid := CASE WHEN COALESCE(public.is_platform_user(), false) THEN NULL ELSE public.current_user_org_id() END;
  v_since timestamptz := now() - interval '30 days';
  v_queues jsonb;
  v_jobs jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_has_capability_v1('observability.read')
     OR NOT (v_platform OR COALESCE(v_org IS NOT NULL AND public.current_user_scope_type() = 'tenant', false)) THEN
    RAISE EXCEPTION 'Capability denied: observability.read' USING ERRCODE = '42501';
  END IF;

  WITH counts AS (
    SELECT 'requests' AS key, 'domain_event' AS set_aside_type, w.waiting, w.oldest, f.failed
    FROM (SELECT count(*) AS waiting, min(created_at) AS oldest FROM (
            SELECT created_at FROM public.domain_events
            WHERE status = 'pending' AND (v_platform OR organization_id = v_org)
            ORDER BY created_at LIMIT 1000) q) w,
         (SELECT count(*) AS failed FROM (
            SELECT 1 FROM public.domain_events
            WHERE status = 'failed' AND created_at >= v_since AND (v_platform OR organization_id = v_org) LIMIT 1000) q) f
    UNION ALL
    SELECT 'events_received', 'webhook_inbox', w.waiting, w.oldest, f.failed
    FROM (SELECT count(*) AS waiting, min(created_at) AS oldest FROM (
            SELECT wi.created_at FROM public.webhook_inbox wi JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
            WHERE wi.processing_status = 'pending' AND (v_platform OR ws.organization_id = v_org)
            ORDER BY wi.created_at LIMIT 1000) q) w,
         (SELECT count(*) AS failed FROM (
            SELECT 1 FROM public.webhook_inbox wi JOIN public.webhook_sources ws ON ws.id = wi.webhook_source_id
            WHERE wi.processing_status IN ('failed', 'dead_letter') AND wi.created_at >= v_since
              AND (v_platform OR ws.organization_id = v_org) LIMIT 1000) q) f
    UNION ALL
    SELECT 'messages_and_calls', 'outbound_call', w.waiting, w.oldest, f.failed
    FROM (SELECT count(*) AS waiting, min(created_at) AS oldest FROM (
            SELECT oc.created_at FROM public.outbound_calls oc
            WHERE oc.status <> 'completed' AND oc.status NOT IN ('skipped', 'permanently_failed')
              AND NOT (oc.status = 'failed' AND oc.retry_count >= oc.max_retries) AND oc.created_at >= v_since
              AND (v_platform OR EXISTS (
                SELECT 1 FROM public.outbound_call_owner_v1 o WHERE o.id = oc.id AND o.organization_id = v_org))
            ORDER BY oc.created_at LIMIT 1000) q) w,
         (SELECT count(*) AS failed FROM (
            SELECT 1 FROM public.outbound_calls oc
            WHERE oc.status <> 'completed' AND (oc.status = 'permanently_failed'
                OR (oc.status = 'failed' AND oc.retry_count >= oc.max_retries)) AND oc.created_at >= v_since
              AND (v_platform OR EXISTS (
                SELECT 1 FROM public.outbound_call_owner_v1 o WHERE o.id = oc.id AND o.organization_id = v_org))
            LIMIT 1000) q) f
    UNION ALL
    SELECT 'labels', 'label_job', w.waiting, w.oldest, f.failed
    FROM (SELECT count(*) AS waiting, min(created_at) AS oldest FROM (
            SELECT created_at FROM public.label_jobs
            WHERE status = 'pending' AND (v_platform OR organization_id = v_org)
            ORDER BY scheduled_at LIMIT 1000) q) w,
         (SELECT count(*) AS failed FROM (
            SELECT 1 FROM public.label_jobs
            WHERE status = 'failed' AND created_at >= v_since AND (v_platform OR organization_id = v_org) LIMIT 1000) q) f
    UNION ALL
    SELECT 'linked_runs', NULL, w.waiting, w.oldest, f.failed
    FROM (SELECT count(*) AS waiting, min(created_at) AS oldest FROM (
            SELECT created_at FROM public.workflow_trigger_fires
            WHERE fire_status IN ('pending', 'claimed') AND (v_platform OR organization_id = v_org)
            ORDER BY created_at LIMIT 1000) q) w,
         (SELECT count(*) AS failed FROM (
            SELECT 1 FROM public.workflow_trigger_fires
            WHERE fire_status = 'error' AND created_at >= v_since AND (v_platform OR organization_id = v_org) LIMIT 1000) q) f
  )
  SELECT jsonb_agg(jsonb_build_object('key', key, 'waiting', waiting, 'oldest_waiting_at', oldest, 'failed', failed,
      'set_aside', (SELECT count(*) FROM (
        SELECT 1 FROM public.ops_quarantine oq
        WHERE oq.resource_type = counts.set_aside_type AND oq.status = 'open'
          AND (v_platform OR oq.organization_id = v_org) LIMIT 1000) q)))
    INTO v_queues FROM counts;

  IF v_platform THEN
    -- The run history has no index on its job, so only the newest runs are read. A job that last ran before them
    -- shows the time its worker recorded, or no time at all.
    WITH runs AS (
      SELECT DISTINCT ON (d.jobid) d.jobid, d.status, d.start_time, d.end_time
      FROM (SELECT * FROM cron.job_run_details ORDER BY runid DESC LIMIT 2000) d
      ORDER BY d.jobid, d.runid DESC
    ), workers AS (
      SELECT wr.worker_name, wr.is_active AND COALESCE(cc.enabled, true) AS enabled, cc.interval_seconds, cc.last_run_at,
        wr.schedule
      FROM public.worker_registry wr LEFT JOIN public.cron_config cc ON cc.worker_name = wr.worker_name
    ), jobs AS (
      SELECT COALESCE(w.worker_name, j.jobname) AS name, COALESCE(j.schedule, w.schedule) AS schedule,
        COALESCE(w.enabled, true) AND COALESCE(j.active, true) AS enabled, w.interval_seconds,
        GREATEST(w.last_run_at, r.start_time) AS last_run_at, r.status AS last_status,
        round(extract(epoch FROM r.end_time - r.start_time) * 1000)::integer AS last_duration_ms
      FROM cron.job j
      FULL JOIN workers w ON regexp_replace(j.jobname, '(_worker)?(_tick)?$', '') = regexp_replace(w.worker_name, '_worker$', '')
      LEFT JOIN runs r ON r.jobid = j.jobid
    )
    SELECT jsonb_agg(jsonb_build_object('id', name, 'schedule', schedule, 'interval_seconds', interval_seconds,
        'last_run_at', last_run_at, 'last_duration_ms', last_duration_ms, 'status', CASE
          WHEN NOT enabled THEN 'off'
          WHEN last_status = 'failed' THEN 'failed'
          WHEN last_run_at < now() - make_interval(secs => GREATEST(interval_seconds * 3, 600)) THEN 'late'
          WHEN last_run_at IS NULL THEN 'unknown'
          ELSE 'ok' END) ORDER BY name)
      INTO v_jobs FROM jobs;
  END IF;

  RETURN jsonb_build_object('scope', CASE WHEN v_platform THEN 'platform' ELSE 'organization' END,
    'checked_at', now(), 'queues', v_queues, 'jobs', v_jobs);
END;
$function$;

CREATE FUNCTION api.ui_list_messages_v1(p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT public.ui_list_messages_v1(p_args); $function$;
CREATE FUNCTION api.ui_list_webhook_deliveries_v1(p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT public.ui_list_webhook_deliveries_v1(p_args); $function$;
CREATE FUNCTION api.ui_list_stopped_labels_v1(p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT public.ui_list_stopped_labels_v1(p_args); $function$;
CREATE FUNCTION api.ui_list_driver_app_refusals_v1(p_args jsonb DEFAULT '{}'::jsonb) RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT public.ui_list_driver_app_refusals_v1(p_args); $function$;
CREATE FUNCTION api.ui_background_work_v1() RETURNS jsonb
LANGUAGE sql STABLE SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT public.ui_background_work_v1(); $function$;

REVOKE ALL ON FUNCTION public.ui_list_messages_v1(jsonb), api.ui_list_messages_v1(jsonb),
  public.ui_list_webhook_deliveries_v1(jsonb), api.ui_list_webhook_deliveries_v1(jsonb),
  public.ui_list_stopped_labels_v1(jsonb), api.ui_list_stopped_labels_v1(jsonb),
  public.ui_list_driver_app_refusals_v1(jsonb), api.ui_list_driver_app_refusals_v1(jsonb),
  public.ui_background_work_v1(), api.ui_background_work_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_list_messages_v1(jsonb), api.ui_list_messages_v1(jsonb),
  public.ui_list_webhook_deliveries_v1(jsonb), api.ui_list_webhook_deliveries_v1(jsonb),
  public.ui_list_stopped_labels_v1(jsonb), api.ui_list_stopped_labels_v1(jsonb),
  public.ui_list_driver_app_refusals_v1(jsonb), api.ui_list_driver_app_refusals_v1(jsonb),
  public.ui_background_work_v1(), api.ui_background_work_v1() TO authenticated;

COMMIT;
