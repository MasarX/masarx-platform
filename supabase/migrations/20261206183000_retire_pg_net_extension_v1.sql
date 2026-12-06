BEGIN;

SET LOCAL lock_timeout = '10s';

-- The ingress scheduler and SQL dispatch cutovers must be in service before retirement.
-- Hold the queue and responses across the check and DROP, including while a sender commits.
DO $drain$
BEGIN
  IF EXISTS (
    SELECT FROM pg_trigger WHERE tgfoid = to_regprocedure('supabase_functions.http_request()')
  ) OR EXISTS (
    SELECT FROM cron.job WHERE command ~* '\m"?net"?\s*\.'
  ) THEN
    RAISE EXCEPTION 'pg_net retirement requires legacy database webhooks and cron commands to be removed';
  END IF;

  IF EXISTS (SELECT FROM pg_extension WHERE extname = 'pg_net') THEN
    LOCK TABLE net.http_request_queue, net._http_response IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT FROM net.http_request_queue) OR EXISTS (SELECT FROM net._http_response) THEN
      RAISE EXCEPTION 'pg_net retirement requires an empty request queue and response table';
    END IF;
  END IF;

  IF EXISTS (
    SELECT FROM public.outbound_calls
    WHERE status NOT IN ('completed', 'permanently_failed', 'skipped', 'cancelled')
      AND CASE WHEN pg_input_is_valid(context->>'async_request_id', 'bigint')
               THEN (context->>'async_request_id')::bigint > 0 ELSE false END
  ) THEN
    RAISE EXCEPTION 'pg_net retirement requires all legacy outbound receipts to settle';
  END IF;
END;
$drain$;

CREATE OR REPLACE FUNCTION public.check_async_response(p_request_id BIGINT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $$
DECLARE
    v_job RECORD;
BEGIN
    SELECT status, response_status_code, response_headers, response_body, error_message
      INTO v_job
      FROM public.outbound_calls
     WHERE sql_request_id = p_request_id OR renderer_request_id = p_request_id;
    IF FOUND THEN
        IF v_job.status IN ('completed', 'permanently_failed', 'skipped', 'cancelled') THEN
            RETURN jsonb_build_object(
                'completed', TRUE,
                'status', COALESCE(v_job.response_status_code, 0),
                'headers', COALESCE(v_job.response_headers, '{}'::jsonb),
                'body', COALESCE(v_job.response_body, jsonb_build_object('error', v_job.error_message))
            );
        END IF;
        RETURN jsonb_build_object('completed', FALSE, 'status', NULL, 'headers', '{}'::jsonb, 'body', '{}'::jsonb);
    END IF;

    RETURN jsonb_build_object('completed', FALSE, 'status', NULL, 'headers', '{}'::jsonb, 'body', '{}'::jsonb);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.check_async_response(bigint) FROM PUBLIC, anon, authenticated, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.check_async_response(bigint) TO service_role;

COMMENT ON FUNCTION public.check_async_response(bigint) IS
  'Read a leased worker result by compatibility receipt. Unknown receipts remain pending.';

CREATE OR REPLACE FUNCTION public.purge_log_retention_v1(
  p_targets jsonb DEFAULT '[
    {"rel":"public.audit_table_changes","ts":"created_at","keep":"30 days"},
    {"rel":"cron.job_run_details","ts":"start_time","keep":"7 days"},
    {"rel":"public.request_contexts","ts":"started_at","keep":"7 days"}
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

REVOKE ALL ON FUNCTION public.purge_log_retention_v1(jsonb, integer) FROM PUBLIC, anon, authenticated, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.purge_log_retention_v1(jsonb, integer) TO service_role;

COMMENT ON FUNCTION public.purge_log_retention_v1(jsonb, integer) IS
  'Returns one object per target with deleted and skipped_fk counts plus an errors array of sqlstate/message objects; target failures do not abort other targets.';

-- Give the Console's invoker views only the worker status fields they use.
CREATE FUNCTION public.outbound_call_status_read_v1()
RETURNS TABLE (
  id uuid, shipment_id uuid, target_id uuid, call_type text, template_id text,
  status text, response_status_code integer, error_message text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO pg_catalog, pg_temp
AS $status$
  SELECT oc.id, oc.shipment_id, oc.target_id, oc.call_type, oc.context->>'template_id',
    oc.status, oc.response_status_code, oc.error_message
  FROM public.outbound_calls oc
  -- In a definer function current_user is the owner. Read the session role and the request scope.
  WHERE COALESCE(NULLIF(current_setting('role', true), 'none'), session_user::text) IN ('postgres', 'service_role')
     OR public.is_platform_user() OR public.ui_rpc_request_is_service_v1();
$status$;

ALTER FUNCTION public.outbound_call_status_read_v1() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.outbound_call_status_read_v1() FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.outbound_call_status_read_v1() TO ui_rpc_executor, service_role;

CREATE OR REPLACE VIEW public.v_shipment_directory WITH (security_invoker = true) AS
 WITH box_counts AS (
         SELECT shipment_boxes.shipment_id,
            count(*)::integer AS box_actual_count
           FROM public.shipment_boxes
          GROUP BY shipment_boxes.shipment_id
        ), label_counts AS (
         SELECT labels.shipment_id,
            count(*)::integer AS label_count
           FROM public.labels
          GROUP BY labels.shipment_id
        ), scan_rollup AS (
         SELECT scan_events.shipment_id,
            count(*)::integer AS scan_event_count,
            max(scan_events.captured_at) AS last_scan_at
           FROM public.scan_events
          WHERE scan_events.shipment_id IS NOT NULL
          GROUP BY scan_events.shipment_id
        ), comms_counts AS (
         SELECT oc.shipment_id,
            count(*)::integer AS comms_attempt_count
           FROM public.comms_attempts ca
             JOIN public.outbound_call_status_read_v1() oc ON oc.id = ca.outbound_call_id
          WHERE oc.shipment_id IS NOT NULL
          GROUP BY oc.shipment_id
        ), active_tasks AS (
         SELECT tasks.resource_id AS shipment_id,
            count(*)::integer AS active_task_count
           FROM public.tasks
          WHERE tasks.resource_type = 'shipment'::text AND tasks.resource_id IS NOT NULL AND (tasks.status <> ALL (ARRAY['completed'::text, 'cancelled'::text, 'rejected'::text, 'expired'::text]))
          GROUP BY tasks.resource_id
        )
 SELECT s.id,
    s.client_id,
    s.organization_id,
    s.sender_id,
    s.recipient_id,
    s.tracking_number,
    s.client_reference_number,
    s.carrier_reference_number,
    s.service_type,
    s.service_level,
    s.status,
    s.status_updated_at,
    s.cod_amount,
    s.cod_currency,
    s.declared_value,
    s.box_count,
    s.promised_delivery_date,
    s.priority_score,
    s.origin_address_id,
    s.destination_address_id,
    s.metadata,
    s.created_at,
    s.updated_at,
    da.city AS destination_city,
    da.district AS destination_district,
    oa.city AS origin_city,
    oa.district AS origin_district,
    c.name AS client_label,
    sn.name AS sender_label,
    rc.name AS recipient_label,
    COALESCE(bc.box_actual_count, 0) AS box_actual_count,
    COALESCE(lc.label_count, 0) AS label_count,
    COALESCE(sr.scan_event_count, 0) AS scan_event_count,
    sr.last_scan_at,
    COALESCE(cc.comms_attempt_count, 0) AS comms_attempt_count,
    COALESCE(at.active_task_count, 0) AS active_task_count,
    s.status = 'delivery_failed'::text OR s.status = 'out_for_delivery'::text AND s.promised_delivery_date IS NOT NULL AND s.promised_delivery_date < CURRENT_DATE AS is_at_risk
   FROM public.shipments s
     LEFT JOIN public.addresses da ON da.id = s.destination_address_id AND da.client_id = s.client_id
     LEFT JOIN public.addresses oa ON oa.id = s.origin_address_id AND oa.client_id = s.client_id
     LEFT JOIN public.clients c ON c.id = s.client_id
     LEFT JOIN public.senders sn ON sn.id = s.sender_id
     LEFT JOIN public.recipients rc ON rc.id = s.recipient_id
     LEFT JOIN box_counts bc ON bc.shipment_id = s.id
     LEFT JOIN label_counts lc ON lc.shipment_id = s.id
     LEFT JOIN scan_rollup sr ON sr.shipment_id = s.id
     LEFT JOIN comms_counts cc ON cc.shipment_id = s.id
     LEFT JOIN active_tasks at ON at.shipment_id = s.id;

CREATE OR REPLACE VIEW public.v_api_gateway_request_directory WITH (security_invoker = true) AS
 SELECT agr.id,
    agr.id AS request_id,
    agr.organization_id,
    agr.client_id,
    c.name AS client_label,
    agr.sender_id,
    snd.name AS sender_label,
    agr.source_id,
    ws.name AS source_label,
    ws.organization_id AS source_org_id,
    agr.correlation_id,
    agr.route_id,
    ar.route_name,
    ar.pack_id AS route_pack_id,
    arp.name AS route_pack_name,
    upper(agr.method) AS method,
    agr.path,
    agr.query_string,
    agr.request_headers,
    agr.request_body,
    agr.outbound_call_id,
    oc.status AS outbound_status,
    COALESCE(oc.response_status_code,
        CASE
            WHEN rej.id IS NOT NULL THEN 400
            ELSE NULL::integer
        END) AS status_code,
        CASE
            WHEN shp.shipment_id IS NOT NULL AND NOT (COALESCE(oc.status = ANY (ARRAY['failed'::text, 'permanently_failed'::text]), false) OR COALESCE(oc.response_status_code >= 400, false)) THEN NULL::text
            WHEN rej.id IS NOT NULL THEN 'api_gateway_source_missing_sender_client'::text
            WHEN oc.response_status_code = 401 THEN 'unauthorized'::text
            WHEN oc.response_status_code = 403 THEN 'forbidden'::text
            WHEN oc.response_status_code = 404 THEN 'not_found'::text
            WHEN oc.response_status_code = 422 THEN 'validation_failed'::text
            WHEN oc.response_status_code = 429 THEN 'rate_limited'::text
            WHEN oc.response_status_code >= 500 AND oc.response_status_code < 504 THEN 'upstream_error'::text
            WHEN oc.response_status_code = 504 THEN 'upstream_timeout'::text
            WHEN oc.response_status_code >= 400 THEN COALESCE(NULLIF(oc.error_message, ''::text), 'error'::text)
            WHEN oc.status = ANY (ARRAY['failed'::text, 'permanently_failed'::text]) THEN COALESCE(NULLIF(oc.error_message, ''::text), oc.status)
            WHEN agr.outbound_call_id IS NULL AND agr.workflow_run_id IS NULL THEN 'not_dispatched'::text
            ELSE NULL::text
        END AS error_code,
        CASE
            WHEN shp.shipment_id IS NOT NULL THEN 'shipment_materialized'::text
            WHEN rej.id IS NOT NULL THEN 'source_binding_rejected'::text
            WHEN (oc.status = ANY (ARRAY['failed'::text, 'permanently_failed'::text])) OR COALESCE(oc.response_status_code, 0) >= 400 THEN 'provider_failed'::text
            WHEN agr.workflow_run_id IS NOT NULL THEN 'workflow_queued'::text
            WHEN agr.outbound_call_id IS NOT NULL THEN COALESCE(oc.status, 'outbound_created'::text)
            ELSE 'not_dispatched'::text
        END AS intake_state,
    agr.workflow_run_id,
    agr.settings_resolution_id,
    shp.shipment_id,
    shp.tracking_number,
    shp.shipment_status,
    agr.received_at,
    agr.received_at AS occurred_at,
    agr.created_at,
    agr.updated_at,
    COALESCE(NULLIF(oc.error_message, ''::text), rej.decision_reason) AS outbound_error_message,
    COALESCE(NULLIF(agr.request_headers ->> 'idempotency-key'::text, ''::text), NULLIF(agr.request_headers ->> 'x-idempotency-key'::text, ''::text)) AS idempotency_key,
    NULLIF(agr.request_headers ->> 'x-masarx-replay-of'::text, ''::text) AS replay_of_request_id,
    public.api_gateway_route_canonical_intent_v1(COALESCE(ar.policy, '{}'::jsonb)) AS mutation_intent,
    COALESCE(NULLIF(req_map.policy ->> 'mapping_config_id'::text, ''::text), NULLIF(map_decision.decision_inputs #>> '{mapping,mapping_config_id}'::text[], ''::text)) AS request_mapping_config_id,
    COALESCE(NULLIF(req_map.policy ->> 'mapping_key'::text, ''::text), NULLIF(map_decision.decision_inputs #>> '{mapping,mapping_key}'::text[], ''::text)) AS request_mapping_key,
    COALESCE(NULLIF(req_map.policy ->> 'mapping_type'::text, ''::text), NULLIF(map_decision.decision_inputs #>> '{mapping,mapping_type}'::text[], ''::text)) AS request_mapping_type,
    COALESCE(NULLIF(req_map.policy ->> 'target'::text, ''::text), NULLIF(map_decision.decision_inputs #>> '{mapping,target}'::text[], ''::text)) AS request_mapping_target,
    map_decision.id IS NOT NULL AS request_mapping_applied,
    mat.action_id AS materialization_action_id,
    mat.operation AS materialization_operation,
    rcp.id AS recipient_id,
    rcp.name AS recipient_label,
    rcp.external_id AS recipient_external_id,
    dest.id AS destination_address_id,
    dest.city AS destination_city,
    dest.validation_status AS destination_validation_status
   FROM public.api_gateway_requests agr
     LEFT JOIN public.api_routes ar ON ar.id = agr.route_id
     LEFT JOIN public.api_route_packs arp ON arp.id = ar.pack_id
     LEFT JOIN public.webhook_sources ws ON ws.id = agr.source_id
     LEFT JOIN public.clients c ON c.id = agr.client_id
     LEFT JOIN public.senders snd ON snd.id = agr.sender_id
     LEFT JOIN public.outbound_call_status_read_v1() oc ON oc.id = agr.outbound_call_id
     LEFT JOIN LATERAL ( SELECT COALESCE(ar.policy -> 'request_mapping'::text, ar.policy #> '{mapping_studio,request_mapping}'::text[], ar.policy #> '{mapping_studio,request_config,request_mapping}'::text[], '{}'::jsonb) AS policy) req_map ON true
     LEFT JOIN LATERAL ( SELECT dl.id,
            dl.decision_inputs
           FROM public.decision_log dl
          WHERE dl.resource_type = 'api_gateway_request'::text AND dl.resource_id = agr.id AND dl.decision_point = 'api_gateway_request_mapping'::text AND dl.decision_outcome = 'applied'::text
          ORDER BY dl."timestamp" DESC
         LIMIT 1) map_decision ON true
     LEFT JOIN LATERAL ( SELECT dl.id,
            dl.decision_reason
           FROM public.decision_log dl
          WHERE dl.resource_type = 'api_gateway_request'::text AND dl.resource_id = agr.id AND dl.decision_point = 'api_gateway_source_sender_client_checked'::text AND dl.decision_outcome = 'rejected'::text
          ORDER BY dl."timestamp" DESC
         LIMIT 1) rej ON true
     LEFT JOIN LATERAL ( SELECT s.id AS shipment_id,
            s.client_id,
            s.tracking_number,
            s.status AS shipment_status,
            s.recipient_id,
            s.destination_address_id
           FROM public.shipments s
          WHERE s.organization_id = agr.organization_id AND ((s.metadata #>> '{source,api_gateway_request_id}'::text[]) = agr.id::text OR (EXISTS ( SELECT 1
                   FROM public.shipment_actions sa
                  WHERE sa.shipment_id = s.id AND sa.organization_id = agr.organization_id AND (sa.action_data ->> 'api_gateway_request_id'::text) = agr.id::text AND (sa.action_type = 'api_gateway_materialized'::text OR (sa.action_type = ANY (ARRAY['address_update'::text, 'status_change'::text])) AND (sa.performed_by_system = ANY (ARRAY['workflow_handlers.process_api_gateway_shipment_update_v1'::text, 'workflow_handlers.process_api_gateway_outbound_response_v1'::text]))))))
          ORDER BY (
                CASE
                    WHEN (s.metadata #>> '{source,api_gateway_request_id}'::text[]) = agr.id::text THEN 0
                    ELSE 1
                END), s.created_at DESC
         LIMIT 1) shp ON true
     LEFT JOIN LATERAL ( SELECT sa.id AS action_id,
            COALESCE(NULLIF(sa.action_data ->> 'operation'::text, ''::text),
                CASE
                    WHEN sa.action_type = 'address_update'::text THEN 'updated'::text
                    WHEN sa.action_type = 'status_change'::text AND (lower(COALESCE(sa.canonical_status, ''::text)) = ANY (ARRAY['cancelled'::text, 'canceled'::text])) THEN 'cancelled'::text
                    WHEN sa.action_type = 'status_change'::text THEN 'status_changed'::text
                    ELSE NULLIF(sa.action_type, ''::text)
                END) AS operation
           FROM public.shipment_actions sa
          WHERE sa.organization_id = agr.organization_id AND (sa.action_data ->> 'api_gateway_request_id'::text) = agr.id::text AND (sa.action_type = 'api_gateway_materialized'::text OR (sa.action_type = ANY (ARRAY['address_update'::text, 'status_change'::text])) AND (sa.performed_by_system = ANY (ARRAY['workflow_handlers.process_api_gateway_shipment_update_v1'::text, 'workflow_handlers.process_api_gateway_outbound_response_v1'::text])))
          ORDER BY (
                CASE
                    WHEN sa.action_type = ANY (ARRAY['address_update'::text, 'status_change'::text]) THEN 0
                    WHEN sa.action_type = 'api_gateway_materialized'::text THEN 1
                    ELSE 2
                END), sa."timestamp" DESC, sa.created_at DESC
         LIMIT 1) mat ON true
     LEFT JOIN public.recipients rcp ON rcp.id = shp.recipient_id AND rcp.client_id = shp.client_id
     LEFT JOIN public.addresses dest ON dest.id = shp.destination_address_id AND dest.client_id = shp.client_id;

CREATE OR REPLACE VIEW public.command_comms_attempt_directory_v1 WITH (security_invoker = true) AS
 SELECT ca.id,
    s.organization_id,
    oc.shipment_id,
    COALESCE(ca.provider_id, oc.target_id) AS provider_id,
    ca.outbound_call_id,
    ca.attempt_number,
    ca.status,
    lower(regexp_replace(COALESCE(oc.call_type, ''::text), '^comms_'::text, ''::text)) AS channel,
    oc.template_id AS template,
    ca.provider_message_id,
    ca.error_code,
    ca.error_message,
    ca."timestamp" AS occurred_at,
    ca.created_at,
    ca.updated_at
   FROM public.comms_attempts ca
     LEFT JOIN public.outbound_call_status_read_v1() oc ON oc.id = ca.outbound_call_id
     LEFT JOIN public.shipments s ON s.id = oc.shipment_id
  WHERE public.is_platform_user() OR s.id IS NOT NULL AND (public.current_user_scope_type() = 'tenant'::text AND s.organization_id = public.current_user_org_id() OR public.current_user_scope_type() = 'client'::text AND s.client_id = public.current_user_scope_id() OR public.current_user_scope_type() = 'sender'::text AND s.sender_id = public.current_user_scope_id());

REVOKE ALL ON public.outbound_calls FROM ui_rpc_executor;

-- Carry the exact dependency replacement into both snapshots of each sealed executor receipt.
DO $receipt$
DECLARE
  v_seal text;
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_current jsonb;
  v_wf_seal text;
  v_wf_before jsonb;
  v_wf_after jsonb;
  v_wf_expected jsonb;
  v_old jsonb := jsonb_build_object('object_kind','relation','object_id','public.outbound_calls'::regclass::oid,
    'privilege','SELECT','column_name',NULL);
  v_new jsonb := jsonb_build_object('object_kind','function','object_id','public.outbound_call_status_read_v1()'::regprocedure::oid,
    'privilege','EXECUTE','column_name',NULL);
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid='public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Outbound readback receipt extension requires the existing receipt owner';
  END IF;

  v_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key,value ORDER BY key)::text,'UTF8')),'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Marketplace predecessor receipt integrity mismatch';
  END IF;

  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key='plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key='plan_after';
  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind,object_id,privilege,column_name)
    INTO v_current FROM public.ui_rpc_executor_privilege_plan_v1() p;
  IF NOT (v_before @> jsonb_build_array(v_old) AND v_after @> jsonb_build_array(v_old)
    AND NOT v_current @> jsonb_build_array(v_old) AND v_current @> jsonb_build_array(v_new)
    AND (v_after || jsonb_build_array(v_new)) @> v_current
    AND (v_current || jsonb_build_array(v_old)) @> v_after) THEN
    RAISE EXCEPTION 'Unexpected executor privilege plan delta for outbound readback';
  END IF;

  INSERT INTO public.marketplace_review_readback_state_v1(key,value)
  VALUES ('outbound_status_readback_v1', jsonb_build_object(
    'predecessor_seal',v_seal,'plan_before',v_before,'plan_after',v_after,'removed',v_old,'added',v_new));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind',(entry->>'object_id')::oid,
      entry->>'privilege',entry->>'column_name')
    FROM jsonb_array_elements(value || jsonb_build_array(v_new)) entry WHERE entry <> v_old
  ) WHERE key IN ('plan_before','plan_after');
  IF (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key='plan_after')
    IS DISTINCT FROM v_current THEN
    RAISE EXCEPTION 'Outbound readback executor receipt mismatch';
  END IF;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key,value ORDER BY key)::text,'UTF8')),'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);

  LOCK TABLE public.webhook_followup_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid='public.webhook_followup_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Outbound readback receipt extension requires the existing webhook receipt owner';
  END IF;

  v_wf_seal := obj_description('public.webhook_followup_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key,value ORDER BY key)::text,'UTF8')),'hex')
    INTO v_digest FROM public.webhook_followup_readback_state_v1;
  IF v_digest IS NULL OR v_wf_seal IS DISTINCT FROM 'webhook_followup_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Webhook follow-up predecessor receipt integrity mismatch';
  END IF;

  SELECT value INTO STRICT v_wf_before FROM public.webhook_followup_readback_state_v1 WHERE key='plan_before';
  SELECT value INTO STRICT v_wf_after FROM public.webhook_followup_readback_state_v1 WHERE key='plan_after';
  IF (v_wf_before @> jsonb_build_array(v_old) AND v_wf_after @> jsonb_build_array(v_old)
    AND NOT v_wf_before @> jsonb_build_array(v_new) AND NOT v_wf_after @> jsonb_build_array(v_new)
    AND NOT v_current @> jsonb_build_array(v_old) AND v_current @> jsonb_build_array(v_new)) IS NOT TRUE THEN
    RAISE EXCEPTION 'Unexpected webhook follow-up privilege plan delta for outbound readback';
  END IF;

  INSERT INTO public.webhook_followup_readback_state_v1(key,value)
  VALUES ('outbound_status_readback_v1', jsonb_build_object(
    'predecessor_seal',v_wf_seal,'plan_before',v_wf_before,'plan_after',v_wf_after,'removed',v_old,'added',v_new));

  SELECT jsonb_object_agg(prior.key, replacement.value)
    INTO v_wf_expected
  FROM (VALUES ('plan_before',v_wf_before),('plan_after',v_wf_after)) prior(key,value)
  CROSS JOIN LATERAL (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind',(entry->>'object_id')::oid,
      entry->>'privilege',entry->>'column_name') AS value
    FROM jsonb_array_elements(prior.value || jsonb_build_array(v_new)) entry WHERE entry <> v_old
  ) replacement;
  UPDATE public.webhook_followup_readback_state_v1
  SET value = v_wf_expected->key WHERE key IN ('plan_before','plan_after');

  IF (SELECT jsonb_object_agg(key,value) FROM public.webhook_followup_readback_state_v1
      WHERE key IN ('plan_before','plan_after')) IS DISTINCT FROM v_wf_expected
    OR (v_current @> (SELECT value FROM public.webhook_followup_readback_state_v1
      WHERE key='plan_after')) IS NOT TRUE THEN
    RAISE EXCEPTION 'Outbound readback webhook follow-up receipt mismatch';
  END IF;
  SELECT encode(pg_catalog.sha256(convert_to(jsonb_object_agg(key,value ORDER BY key)::text,'UTF8')),'hex')
    INTO v_digest FROM public.webhook_followup_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.webhook_followup_readback_state_v1 IS %L',
    'webhook_followup_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

-- RESTRICT is intentional. A dependency outside the extension must be resolved before removal.
DROP EXTENSION IF EXISTS pg_net;
DROP SCHEMA IF EXISTS net;

COMMIT;
