BEGIN;

-- Both read contracts and the catalog guard must exist before replacing either RPC.
DO $$
BEGIN
  IF to_regprocedure('public.ui_system_work_v1(jsonb)') IS NULL
     OR to_regprocedure('public.ui_get_client_delivery_detail_v1(jsonb)') IS NULL
     OR to_regprocedure('public.webhook_retry_block_v1(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Webhook retry hints require System Work, the delivery inspector and catalog delivery';
  END IF;
END;
$$;

-- Only project the outcome for a row already scoped by its reader. The writer
-- still locks the delivery family and rechecks the current policy on every retry.
CREATE FUNCTION public.webhook_retry_hint_v1(p_call public.outbound_calls, p_org uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path TO pg_catalog, pg_temp AS $function$
DECLARE
  v_block text;
  v_policy jsonb;
BEGIN
  IF public.user_has_capability_v1('webhooks.write') IS NOT TRUE THEN
    v_block := 'webhook_write_required';
  ELSIF p_call.target_type = 'client' AND NOT EXISTS (
    SELECT FROM public.outbound_call_owner_v1 o
    WHERE o.id = p_call.id AND o.organization_id = p_org AND o.client_id = p_call.target_id
  ) THEN
    v_block := 'delivery_unavailable';
  ELSIF (p_call.status = 'permanently_failed'
      OR (p_call.status = 'failed' AND p_call.retry_count >= p_call.max_retries)) IS NOT TRUE THEN
    v_block := 'delivery_not_failed';
  ELSIF COALESCE(p_call.context->>'manual_retry_count', '0') NOT IN ('0','1','2') THEN
    v_block := 'retry_limit_reached';
  ELSIF p_call.execution_url_vault_id IS NULL AND p_call.url ~* 'redacted' THEN
    v_block := 'delivery_details_erased';
  ELSIF public.outbound_call_delivered_elsewhere_v1(p_call.id) THEN
    v_block := 'delivery_sent_again';
  ELSIF p_call.context ? 'webhook_destination_id' OR p_call.context->>'source' = 'webhook_catalog' THEN
    v_block := public.webhook_retry_block_v1(p_call.id);
  ELSIF p_call.target_type = 'client' AND NULLIF(p_call.context->>'operation_template_id', '') IS NULL THEN
    v_policy := public.client_update_current_policy_v1(p_call, p_org);
    IF v_policy IS NULL THEN
      v_block := 'client_updates_off';
    ELSIF public.outbound_url_allowed_v1(v_policy->>'url',
        CASE WHEN v_policy->>'url' ~* '^http://' THEN public.outbound_job_http_allowed_hosts_v1(p_call.id) END) IS NOT TRUE THEN
      v_block := 'client_address_invalid';
    ELSIF p_call.context->>'source' IS DISTINCT FROM 'client_updates'
       AND p_call.context->'shipment_fields' IS DISTINCT FROM 'true'::jsonb
       AND (v_policy#>>'{payload,mode}' = 'shipment_fields'
         OR p_call.execution_url_vault_id IS NOT NULL OR p_call.url IS DISTINCT FROM v_policy->>'url')
       AND (public.client_updates_payload_v1(p_call.target_id, p_call.shipment_id,
              p_call.context->>'canonical_status', NULL, p_call.created_at) IS NULL
         OR public.is_active_lookup_value_v1('shipment_status', p_call.context->>'canonical_status', TRUE) IS NOT TRUE) THEN
      v_block := 'delivery_details_erased';
    END IF;
  END IF;
  RETURN jsonb_build_object('can_retry', v_block IS NULL, 'retry_block_reason', v_block);
END;
$function$;
REVOKE ALL ON FUNCTION public.webhook_retry_hint_v1(public.outbound_calls, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.ui_system_work_v1(p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_platform BOOLEAN := COALESCE(public.is_platform_user(), false);
  v_org UUID := public.current_user_org_id();
  v_queue TEXT := NULLIF(btrim(p_args->>'queue_key'), '');
  v_status TEXT := NULLIF(btrim(p_args->>'status'), '');
  v_result JSONB;
  v_jobs JSONB;
BEGIN
  IF auth.uid() IS NULL OR public.user_has_capability_v1('observability.read') IS NOT TRUE
     OR NOT (v_platform OR (v_org IS NOT NULL AND public.current_user_scope_type() IS NOT DISTINCT FROM 'tenant')) THEN
    RAISE EXCEPTION 'Capability denied: observability.read' USING ERRCODE = '42501';
  END IF;
  IF v_status IS NOT NULL AND v_status NOT IN ('queued','running','failed','dlq','cancelled','quarantined') THEN
    RAISE EXCEPTION 'Invalid system work status' USING ERRCODE = '22023';
  END IF;

  IF v_platform THEN
    v_org := NULLIF(btrim(p_args->>'organization_id'), '')::uuid;
    v_jobs := public.ui_background_work_v1()->'jobs';
  ELSIF NULLIF(btrim(p_args->>'organization_id'), '') IS NOT NULL THEN
    RAISE EXCEPTION 'Only platform operators may filter organizations' USING ERRCODE = '42501';
  END IF;

  WITH visible AS MATERIALIZED (
    SELECT q.id, q.organization_id, q.queue_key, q.worker_name, q.status, q.reason_code,
      q.attempts, q.created_at, q.updated_at, q.source_kind, q.source_id
    FROM public.system_work_live_queue_v1(v_org) q
    WHERE (v_org IS NULL OR q.organization_id = v_org)
      AND (v_queue IS NULL OR q.queue_key = v_queue)
      AND (v_status IS NULL OR q.status = v_status)
  ), recent AS (
    SELECT * FROM visible WHERE status IN ('dlq','quarantined','failed')
      OR (v_status = 'queued' AND source_kind = 'domain_event')
    ORDER BY created_at DESC, id DESC LIMIT 1000
  ), dlq AS (
    -- Only the bounded page needs a retry hint. The write RPC rechecks policy under lock.
    SELECT jsonb_agg(jsonb_build_object('id', r.id, 'queue_key', r.queue_key, 'worker_name', r.worker_name,
      'status', r.status, 'attempts', r.attempts, 'reason_code', r.reason_code,
      'created_at', r.created_at, 'updated_at', r.updated_at, 'source_kind', r.source_kind, 'source_id', r.source_id,
      'organization_id', CASE WHEN v_platform THEN r.organization_id END)
      || CASE
        WHEN r.source_kind = 'outbound_call' AND (SELECT public.user_has_capability_v1('system.write')) IS NOT TRUE THEN
          CASE WHEN c.call_type = 'client_webhook' THEN '{"can_retry":false,"retry_block_reason":"system_write_required"}'::jsonb
            ELSE '{"can_retry":false}'::jsonb END
        -- The System Work writer rejects conflicting open bindings before dispatch.
        -- Probe the unique open resource key only for authorized rows on this page.
        WHEN c.call_type = 'client_webhook' AND (SELECT public.user_has_capability_v1('webhooks.write'))
          AND EXISTS (SELECT FROM public.ops_quarantine q
            WHERE q.resource_type = r.source_kind AND q.resource_id = r.source_id
              AND q.status = 'open' AND q.organization_id <> r.organization_id) THEN
          '{"can_retry":false,"retry_block_reason":"delivery_unavailable"}'::jsonb
        WHEN c.call_type = 'client_webhook' THEN public.webhook_retry_hint_v1(c, r.organization_id)
        WHEN c.call_type IN ('comms_sms','comms_whatsapp','comms_email','comms_voice') THEN jsonb_build_object('can_retry',
          (SELECT public.user_has_capability_v1('comms.write')) AND c.shipment_id IS NOT NULL
          AND public.outbound_message_repeatable_v1(c.context, c.body) AND COALESCE(c.context->>'resend_count', '0') IN ('0','1','2'))
        WHEN r.source_kind = 'outbound_call' THEN '{"can_retry":false}'::jsonb
        ELSE '{"can_retry":null}'::jsonb END
      ORDER BY r.created_at DESC, r.id DESC) AS rows
    FROM recent r LEFT JOIN public.outbound_calls c ON r.source_kind = 'outbound_call' AND c.id = r.source_id
  ), queue_counts AS (
    SELECT queue_key,
      count(*) FILTER (WHERE status IN ('queued','running')) AS waiting,
      min(created_at) FILTER (WHERE status IN ('queued','running')) AS oldest_waiting_at,
      count(*) FILTER (WHERE status = 'failed') AS failed,
      count(*) FILTER (WHERE status IN ('dlq','quarantined')) AS set_aside
    FROM visible GROUP BY queue_key
  ), queues AS (
    SELECT jsonb_agg(jsonb_build_object('key', queue_key, 'waiting', waiting,
      'oldest_waiting_at', oldest_waiting_at, 'failed', failed, 'set_aside', set_aside)
      ORDER BY queue_key) AS rows FROM queue_counts
  ), workers AS (
    SELECT jsonb_agg(jsonb_build_object('worker_name', worker_name, 'paused', paused,
      'changed_at', changed_at) ORDER BY worker_name) AS rows
    FROM public.system_work_worker_state JOIN public.worker_registry USING (worker_name)
      JOIN public.cron_config USING (worker_name) WHERE v_platform
  ), policies AS (
    SELECT jsonb_agg(jsonb_build_object('scope_type', scope_type, 'scope_id',
      CASE WHEN v_platform THEN scope_id END, 'queue_key', queue_key,
      'max_inflight', max_inflight, 'max_per_minute', max_per_minute, 'enabled', enabled)
      ORDER BY scope_type, queue_key) AS rows
    FROM public.system_work_noisy_neighbor_policy
    WHERE scope_type = 'system' OR v_org IS NULL OR scope_id = v_org
  )
  SELECT jsonb_build_object('scope', CASE WHEN v_platform THEN 'platform' ELSE 'organization' END,
    'checked_at', now(), 'queues', COALESCE((SELECT rows FROM queues), '[]'::jsonb),
    'jobs', v_jobs,
    'dlq', COALESCE((SELECT rows FROM dlq), '[]'::jsonb),
    'workers', COALESCE((SELECT rows FROM workers), '[]'::jsonb),
    'policies', COALESCE((SELECT rows FROM policies), '[]'::jsonb)) INTO v_result;
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_system_work_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_system_work_v1(jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.ui_get_client_delivery_detail_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp' AS $function$
DECLARE
  v_id uuid := NULLIF(p_args->>'delivery_id','')::uuid;
  v_direction text := lower(COALESCE(NULLIF(p_args->>'direction',''), 'outbound'));
  v_org uuid := public.current_user_org_id();
  v_scope text := public.current_user_scope_type();
  v_scope_id uuid := public.current_user_scope_id();
  v_platform boolean := COALESCE(public.is_platform_user(), false);
  v_row jsonb;
BEGIN
  IF auth.uid() IS NULL OR public.user_has_capability_v1('webhooks.read') IS NOT TRUE THEN
    RAISE EXCEPTION 'Capability denied: webhooks.read' USING ERRCODE = '42501';
  END IF;
  IF v_id IS NULL OR v_direction NOT IN ('inbound','outbound') THEN
    RAISE EXCEPTION 'delivery_id and direction are required' USING ERRCODE = '22023';
  END IF;
  SELECT to_jsonb(d) || CASE WHEN d.direction = 'outbound'
    THEN public.webhook_retry_hint_v1(c, d.organization_id) ELSE '{}'::jsonb END
    INTO v_row FROM public.v_client_delivery_detail_v1 d
    LEFT JOIN public.outbound_calls c ON d.direction = 'outbound' AND c.id = d.delivery_id
   WHERE d.delivery_id = v_id AND d.direction = v_direction
     AND (v_platform OR (d.organization_id = v_org AND (v_scope = 'tenant' OR (v_scope = 'client' AND d.client_id = v_scope_id))));
  IF v_row IS NULL THEN RAISE EXCEPTION 'Delivery not found' USING ERRCODE = 'P0002'; END IF;
  RETURN jsonb_build_object('ok', true, 'delivery', v_row);
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_get_client_delivery_detail_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_get_client_delivery_detail_v1(jsonb) TO authenticated, service_role;

COMMIT;
