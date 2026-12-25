-- Lists slowed down for every tenant as the platform grew, and some passed the request time limit.
-- Three causes, each fixed at its source. Rows, access results and existing columns do not change.
--
--   1. Views asked who the caller is, and what they may do, again for every row. PostgreSQL now
--      answers those calls once per statement.
--   2. Row policies ran a permission check on every row of every other tenant before rejecting it.
--      The caller's own organization is now compared first, so the check runs on their rows only.
--   3. Directory views computed labels and totals for all rows before showing one page. They now
--      compute them per row, and public.ui_list_resource_v1 chooses the page before it reads them.
--
-- The route directory also gains loaded_stop_count and closed_stop_count, so the dispatch page no longer
-- has to load every stop to draw progress.
--
-- Policy changes are limited to USING. Commands, roles and WITH CHECK stay as they were.
-- New grants: EXECUTE on public.route_run_stop_totals_v1(uuid) to authenticated, service_role and
-- ui_rpc_executor. It checks route access itself.
-- Revoked: EXECUTE on public.marketplace_org_match_v1(uuid) from ui_rpc_executor, which no longer calls it.
--
-- Rollback-safe: the previous release works with either version.

BEGIN;
SET LOCAL lock_timeout = '30s';

-- Public tracking looks a shipment up by its number alone, without a client.
CREATE INDEX IF NOT EXISTS idx_shipments_tracking_upper
  ON public.shipments (tracking_upper) WHERE tracking_upper IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_shipment_reference_numbers_value_upper
  ON public.shipment_reference_numbers (reference_value_upper) WHERE reference_value_upper IS NOT NULL;

-- Stop count, cash total and progress of one route. The directory read the first two from the full
-- stop view, which resolved the payment policy of every stop to add up one number.
-- Progress is null for a finished route and for a route the caller cannot read. A closed stop follows
-- workflow_handlers.route_stop_state_readback_v1 for a route that is not finished.
CREATE OR REPLACE FUNCTION public.route_run_stop_totals_v1(p_route_run_id uuid)
RETURNS TABLE(stop_count integer, cod_total numeric, loaded_stop_count integer, closed_stop_count integer)
LANGUAGE sql
STABLE SECURITY DEFINER
ROWS 1
SET search_path TO 'public', 'extensions', 'pg_temp'
SET row_security TO 'off'
AS $function$
  WITH run AS MATERIALIZED (
    -- Check the caller once for the route, not once for every stop.
    SELECT rr.id, rr.organization_id,
      lower(COALESCE(rr.status, '')) NOT IN ('completed', 'cancelled', 'canceled', 'closed') AS is_open
    FROM public.route_runs rr
    WHERE rr.id = p_route_run_id
      AND public.route_run_actor_can_read_v1(rr.organization_id, rr.id, rr.driver_user_id)
  ), stops AS MATERIALIZED (
    SELECT rs.id, rs.organization_id, rs.client_id, rs.shipment_id, s.cod_amount, run.is_open,
      NULLIF(lower(btrim(rs.metadata->>'status')), '') AS recorded_status,
      rs.metadata #>> '{delivery_completion,completion_kind}' AS completion_kind
    FROM run
    JOIN public.route_stops rs
      ON rs.route_run_id = run.id AND rs.organization_id = run.organization_id
    LEFT JOIN public.shipments s
      ON s.id = rs.shipment_id AND s.organization_id = rs.organization_id
  ), load_scans AS MATERIALIZED (
    SELECT DISTINCT se.route_stop_id, se.shipment_id
    FROM run
    JOIN public.scan_events se
      ON se.route_run_id = run.id AND se.organization_id = run.organization_id
      AND lower(COALESCE(se.scan_type, '')) = 'load'
    WHERE run.is_open
  )
  SELECT count(st.id)::integer,
    COALESCE(sum(st.cod_amount), 0::numeric),
    CASE WHEN (SELECT is_open FROM run) THEN (count(*) FILTER (WHERE st.is_open AND (
      st.id IN (SELECT ls.route_stop_id FROM load_scans ls WHERE ls.route_stop_id IS NOT NULL)
      OR st.shipment_id IN (SELECT ls.shipment_id FROM load_scans ls
        WHERE ls.route_stop_id IS NULL AND ls.shipment_id IS NOT NULL)
    )))::integer END,
    CASE WHEN (SELECT is_open FROM run) THEN (count(*) FILTER (WHERE st.is_open AND CASE
      WHEN st.recorded_status IN ('done', 'delivered', 'failed', 'partial', 'held', 'rto', 'returned',
        'skipped', 'canceled', 'cancelled') THEN TRUE
      WHEN st.recorded_status IS NULL AND st.completion_kind IN ('full', 'partial') THEN TRUE
      WHEN EXISTS (
        SELECT 1 FROM public.tasks t
        WHERE t.resource_type = 'route_stop' AND t.resource_id = st.id
          AND t.organization_id = st.organization_id AND t.task_type_key = 'route_stop_execute'
          AND lower(btrim(t.status)) IN ('completed', 'closed', 'resolved', 'done')
      ) THEN TRUE
      WHEN st.recorded_status IS NULL THEN COALESCE((
        SELECT sa.action_data->>'outcome' IS NOT DISTINCT FROM 'failed'
          OR (sa.delivery_attempt_outcome = 'not_delivered'
            AND (sa.canonical_status = 'delivery_failed' OR sa.action_type = 'exception'))
          OR sa.delivery_attempt_outcome IS NOT DISTINCT FROM 'failed'
        FROM public.shipment_actions sa
        WHERE sa.organization_id = st.organization_id AND sa.client_id = st.client_id
          AND sa.shipment_id = st.shipment_id AND sa.action_data->>'route_stop_id' = st.id::text
          AND (sa.delivery_attempt_outcome IS NOT NULL OR sa.action_data->>'outcome' IN ('delivered', 'failed', 'partial'))
        ORDER BY sa.timestamp DESC, sa.created_at DESC, sa.id DESC
        LIMIT 1), FALSE)
      ELSE FALSE
    END))::integer END
  FROM stops st;
$function$;
REVOKE ALL ON FUNCTION public.route_run_stop_totals_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.route_run_stop_totals_v1(uuid) TO authenticated, service_role, ui_rpc_executor;

-- 1. Session checks run once per statement.
CREATE OR REPLACE VIEW api.cod_reconciliation WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    client_id,
    sender_id,
    COALESCE(NULLIF(btrim(client_reference_number), ''::text), NULLIF(btrim(tracking_number), ''::text), id::text) AS order_reference,
    tracking_number,
    cod_amount AS original_cod_amount,
    cod_currency AS original_cod_currency,
    COALESCE(jsonb_typeof(metadata -> 'delivery_completion'::text) = 'object'::text AND (metadata -> 'delivery_completion'::text) ? 'payment_collection'::text, false) AS payment_collection_present,
    metadata #> '{delivery_completion,payment_collection}'::text[] AS payment_collection,
    created_at
   FROM public.shipments s
  WHERE (cod_amount > 0::numeric OR jsonb_typeof(metadata -> 'delivery_completion'::text) = 'object'::text AND (metadata -> 'delivery_completion'::text) ? 'payment_collection'::text) AND (( SELECT public.request_role_is_service_v1()) OR ( SELECT public.user_has_resource_capability_v1('shipments'::text, 'read'::text)) AND (( SELECT public.is_platform_user()) OR ( SELECT public.current_user_scope_type()) = 'tenant'::text AND organization_id = ( SELECT public.current_user_org_id()) OR ( SELECT public.current_user_scope_type()) = 'client'::text AND client_id = ( SELECT public.current_user_client_id()) OR ( SELECT public.current_user_scope_type()) = 'sender'::text AND sender_id = ( SELECT public.current_user_sender_id())));

CREATE OR REPLACE VIEW api.service_branch_directory WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    code,
    name,
    is_active
   FROM public.branches branch
  WHERE ( SELECT public.request_role_is_service_v1()) OR ( SELECT public.is_platform_user()) OR organization_id = ( SELECT public.current_user_org_id());

CREATE OR REPLACE VIEW api.service_branch_zone_directory WITH (security_invoker = true) AS
 SELECT zone.id,
    zone.organization_id,
    zone.name,
    coverage.branch_id
   FROM public.zones zone
     CROSS JOIN LATERAL ( SELECT public.resolve_branch_id_for_zone_at(zone.id, public.workflow_now()) AS branch_id) coverage
     JOIN public.branches branch ON branch.id = coverage.branch_id AND branch.organization_id = zone.organization_id AND branch.is_active IS TRUE
  WHERE zone.is_active IS TRUE AND (( SELECT public.request_role_is_service_v1()) OR ( SELECT public.is_platform_user()) OR zone.organization_id = ( SELECT public.current_user_org_id()));

CREATE OR REPLACE VIEW api.service_level_directory WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    key,
    name,
    description,
    is_active,
    metadata,
    created_at,
    updated_at,
    offering_count,
    available_offering_count
   FROM public.service_level_directory directory
  WHERE ( SELECT public.request_role_is_service_v1()) OR ( SELECT public.is_platform_user()) OR organization_id = ( SELECT public.current_user_org_id());

CREATE OR REPLACE VIEW api.service_offering_directory WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    service_level_id,
    service_level_key,
    service_level_name,
    branch_id,
    branch_name,
    zone_id,
    zone_name,
    effective_from,
    effective_to,
    priority,
    is_active,
    metadata,
    display_name,
    is_available,
    created_at,
    updated_at
   FROM public.service_offering_directory directory
  WHERE ( SELECT public.request_role_is_service_v1()) OR ( SELECT public.is_platform_user()) OR organization_id = ( SELECT public.current_user_org_id());

CREATE OR REPLACE VIEW api.tasks_controls_v1 WITH (security_invoker = true) AS
 WITH task_projection AS (
         SELECT t.id,
            t.organization_id,
            t.client_id,
            t.sender_id,
            t.task_type_id,
            t.resource_type,
            t.resource_id,
            t.status,
            t.status_reason,
            t.priority,
            t.queue_key,
            t.assigned_to,
            t.assigned_at,
            t.sla_minutes,
            t.sla_due_at,
            t.started_at,
            t.completed_at,
            t.canceled_at,
            t.workflow_run_id,
            t.idempotency_key,
            t.version,
            t.metadata,
            t.created_at,
            t.updated_at,
            t.task_type_key,
            t.sla_breached_at,
                CASE
                    WHEN t.resource_type = 'route_stop'::text AND stop_rr.id IS NOT NULL THEN rs.planned_window_start_at
                    WHEN t.resource_type = 'route_run'::text AND direct_rr.id IS NOT NULL THEN direct_rr.planned_start_at
                    ELSE NULL::timestamp with time zone
                END AS planned_at,
            COALESCE(NULLIF(t.metadata ->> 'area'::text, ''::text), NULLIF(t.metadata #>> '{address,district}'::text[], ''::text), NULLIF(t.metadata #>> '{address,city}'::text[], ''::text), NULLIF(t.metadata ->> 'city'::text, ''::text), ''::text) AS area,
            COALESCE(NULLIF(t.metadata ->> 'reference'::text, ''::text), NULLIF(t.metadata #>> '{customer,reference}'::text[], ''::text), t.id::text) AS sort_code
           FROM public.tasks t
             LEFT JOIN public.route_stops rs ON t.resource_type = 'route_stop'::text AND t.resource_id = rs.id AND t.organization_id = rs.organization_id AND (t.client_id IS NULL OR t.client_id = rs.client_id)
             LEFT JOIN public.route_runs stop_rr ON t.resource_type = 'route_stop'::text AND stop_rr.id = rs.route_run_id AND stop_rr.organization_id = rs.organization_id AND public.route_run_actor_can_read_v1(stop_rr.organization_id, stop_rr.id, stop_rr.driver_user_id)
             LEFT JOIN public.route_runs direct_rr ON t.resource_type = 'route_run'::text AND t.resource_id = direct_rr.id AND t.organization_id = direct_rr.organization_id AND public.route_run_actor_can_read_v1(direct_rr.organization_id, direct_rr.id, direct_rr.driver_user_id)
          WHERE ( SELECT auth.role()) = 'service_role'::text OR ( SELECT public.user_has_capability_v1('tasks.read'::text, public.current_user_scope_type(), public.current_user_scope_id())) AND (( SELECT public.is_platform_user()) OR ( SELECT public.current_user_scope_type()) = 'tenant'::text AND t.organization_id = ( SELECT public.current_user_org_id()) OR ( SELECT public.current_user_scope_type()) = 'client'::text AND t.client_id = ( SELECT public.current_user_client_id()) OR ( SELECT public.current_user_scope_type()) = 'sender'::text AND t.sender_id = ( SELECT public.current_user_sender_id()))
        ), classified AS (
         SELECT task_projection.id,
            task_projection.organization_id,
            task_projection.client_id,
            task_projection.sender_id,
            task_projection.task_type_id,
            task_projection.resource_type,
            task_projection.resource_id,
            task_projection.status,
            task_projection.status_reason,
            task_projection.priority,
            task_projection.queue_key,
            task_projection.assigned_to,
            task_projection.assigned_at,
            task_projection.sla_minutes,
            task_projection.sla_due_at,
            task_projection.started_at,
            task_projection.completed_at,
            task_projection.canceled_at,
            task_projection.workflow_run_id,
            task_projection.idempotency_key,
            task_projection.version,
            task_projection.metadata,
            task_projection.created_at,
            task_projection.updated_at,
            task_projection.task_type_key,
            task_projection.sla_breached_at,
            task_projection.planned_at,
            task_projection.area,
            task_projection.sort_code,
                CASE
                    WHEN task_projection.planned_at IS NULL THEN 'later'::text
                    WHEN task_projection.planned_at <= (statement_timestamp() + '01:00:00'::interval) THEN 'now'::text
                    WHEN task_projection.planned_at::date = CURRENT_DATE THEN 'today'::text
                    ELSE 'later'::text
                END AS urgency
           FROM task_projection
        )
 SELECT classified.id,
    classified.organization_id,
    classified.client_id,
    classified.sender_id,
    classified.task_type_id,
    classified.resource_type,
    classified.resource_id,
    classified.status,
    classified.status_reason,
    classified.priority,
    classified.queue_key,
    classified.assigned_to,
    classified.assigned_at,
    classified.sla_minutes,
    classified.sla_due_at,
    classified.started_at,
    classified.completed_at,
    classified.canceled_at,
    classified.workflow_run_id,
    classified.idempotency_key,
    classified.version,
    classified.metadata,
    classified.created_at,
    classified.updated_at,
    classified.task_type_key,
    classified.sla_breached_at,
    classified.planned_at,
    classified.area,
    classified.sort_code,
    classified.urgency,
        CASE classified.urgency
            WHEN 'now'::text THEN 0
            WHEN 'today'::text THEN 1
            ELSE 2
        END AS urgency_order,
    jsonb_build_array(
        CASE classified.urgency
            WHEN 'now'::text THEN 0
            WHEN 'today'::text THEN 1
            ELSE 2
        END, - classified.priority::numeric,
        CASE
            WHEN classified.planned_at IS NULL THEN 1
            ELSE 0
        END, COALESCE(EXTRACT(epoch FROM classified.planned_at), 0::numeric), classified.sort_code, classified.id::text) AS smart_order,
    jsonb_build_array(- classified.priority::numeric, classified.sort_code, classified.id::text) AS sort_priority,
    jsonb_build_array(
        CASE
            WHEN classified.planned_at IS NULL THEN 1
            ELSE 0
        END, COALESCE(EXTRACT(epoch FROM classified.planned_at), 0::numeric), classified.sort_code, classified.id::text) AS sort_eta,
    jsonb_build_array(classified.area, classified.sort_code, classified.id::text) AS sort_area,
        CASE
            WHEN classified.urgency = 'now'::text THEN 1
            ELSE 0
        END AS urgency_now,
        CASE
            WHEN classified.urgency = 'today'::text THEN 1
            ELSE 0
        END AS urgency_today,
        CASE
            WHEN classified.urgency = 'later'::text THEN 1
            ELSE 0
        END AS urgency_later,
    NULLIF(btrim(COALESCE(classified.metadata ->> 'reference'::text, classified.metadata #>> '{customer,reference}'::text[], ''::text)), ''::text) AS reference,
        CASE
            WHEN classified.resource_type = 'route_stop'::text AND exposed_rr.id IS NOT NULL THEN exposed_rs.stop_kind
            ELSE NULL::text
        END AS stop_kind,
        CASE
            WHEN classified.task_type_key = 'dispatch_exception_review'::text THEN NULLIF(btrim(classified.metadata ->> 'subject'::text), ''::text)
            ELSE NULL::text
        END AS subject,
        CASE
            WHEN classified.task_type_key = 'dispatch_exception_review'::text THEN NULLIF(btrim(classified.metadata ->> 'dispatch_exception_reason'::text), ''::text)
            ELSE NULL::text
        END AS dispatch_exception_reason,
        CASE
            WHEN classified.task_type_key = 'dispatch_exception_review'::text AND jsonb_typeof(classified.metadata -> 'allowed_ndr_actions'::text) = 'array'::text THEN classified.metadata -> 'allowed_ndr_actions'::text
            ELSE NULL::jsonb
        END AS allowed_actions,
        CASE
            WHEN classified.task_type_key = 'dispatch_exception_review'::text AND jsonb_typeof(classified.metadata -> 'evidence_required'::text) = 'boolean'::text THEN (classified.metadata ->> 'evidence_required'::text)::boolean
            ELSE NULL::boolean
        END AS evidence_required
   FROM classified
     LEFT JOIN public.route_stops exposed_rs ON classified.resource_type = 'route_stop'::text AND classified.resource_id = exposed_rs.id AND classified.organization_id = exposed_rs.organization_id AND (classified.client_id IS NULL OR classified.client_id = exposed_rs.client_id)
     LEFT JOIN public.route_runs exposed_rr ON classified.resource_type = 'route_stop'::text AND exposed_rr.id = exposed_rs.route_run_id AND exposed_rr.organization_id = exposed_rs.organization_id AND public.route_run_actor_can_read_v1(exposed_rr.organization_id, exposed_rr.id, exposed_rr.driver_user_id);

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
     LEFT JOIN public.outbound_call_status_read_v1() oc(id, shipment_id, target_id, call_type, template_id, status, response_status_code, error_message) ON oc.id = ca.outbound_call_id
     LEFT JOIN public.shipments s ON s.id = oc.shipment_id
  WHERE ( SELECT public.is_platform_user()) OR s.id IS NOT NULL AND (( SELECT public.current_user_scope_type()) = 'tenant'::text AND s.organization_id = ( SELECT public.current_user_org_id()) OR ( SELECT public.current_user_scope_type()) = 'client'::text AND s.client_id = ( SELECT public.current_user_scope_id()) OR ( SELECT public.current_user_scope_type()) = 'sender'::text AND s.sender_id = ( SELECT public.current_user_scope_id()));

CREATE OR REPLACE VIEW public.driver_self_kyc WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    user_id,
    event_type,
    created_at,
    payload -> 'result'::text AS result,
    payload -> 'submission'::text AS submission
   FROM public.driver_compliance_events
  WHERE user_id = ( SELECT auth.uid()) AND organization_id = ( SELECT public.current_user_org_id()) AND actor_system = 'fieldops_self_kyc'::text;

CREATE OR REPLACE VIEW public.marketplace_participant_request_review_read_v1 WITH (security_invoker = true) AS
 SELECT id,
    status,
        CASE
            WHEN status = 'pending'::text AND (lower(COALESCE(decision_metadata ->> 'request_additional_docs'::text, 'false'::text)) = ANY (ARRAY['true'::text, 't'::text, '1'::text, 'yes'::text])) THEN 'request_additional_docs'::text
            ELSE review_decision
        END AS review_decision,
    requested_participant_type_key,
    email,
    full_name,
    organization_name,
    organization_slug,
    created_at,
    reviewed_at,
    reviewed_by,
    review_reason,
    invite_redirect_to,
    approved_organization_id,
    approved_participant_profile_id,
    last_error_code,
    last_error_message,
        CASE
            WHEN status = 'pending'::text AND (lower(COALESCE(decision_metadata ->> 'request_additional_docs'::text, 'false'::text)) = ANY (ARRAY['true'::text, 't'::text, '1'::text, 'yes'::text])) THEN ( SELECT COALESCE(jsonb_agg(doc.value ORDER BY doc.first_ordinal), '[]'::jsonb) AS "coalesce"
               FROM ( SELECT btrim(item.value #>> '{}'::text[]) AS value,
                        min(item.ordinality) AS first_ordinal
                       FROM jsonb_array_elements(
                            CASE
                                WHEN jsonb_typeof(r.decision_metadata -> 'requested_documents'::text) = 'array'::text THEN r.decision_metadata -> 'requested_documents'::text
                                ELSE '[]'::jsonb
                            END) WITH ORDINALITY item(value, ordinality)
                      WHERE jsonb_typeof(item.value) = 'string'::text AND length(btrim(item.value #>> '{}'::text[])) >= 1 AND length(btrim(item.value #>> '{}'::text[])) <= 100
                      GROUP BY (btrim(item.value #>> '{}'::text[]))) doc)
            ELSE '[]'::jsonb
        END AS requested_documents
   FROM public.marketplace_participant_requests r
  WHERE ( SELECT public.user_has_resource_capability_v1('marketplace_participant_requests'::text, 'read'::text)) AND (( SELECT public.is_platform_user()) OR (( SELECT public.is_platform_user()) OR requested_organization_id = ( SELECT public.current_user_org_id())) OR (( SELECT public.is_platform_user()) OR approved_organization_id = ( SELECT public.current_user_org_id())));

CREATE OR REPLACE VIEW public.operation_templates_read_v1 WITH (security_invoker = true) AS
 SELECT id,
    provider_id,
    operation_name,
    method,
    url_template,
    headers_template,
    body_template,
    request_mappings,
    mapping_config_id,
    timeout_seconds,
    idempotency_key_template,
    created_at,
    updated_at,
    handler_key,
    handler_version,
    metadata,
    call_type
   FROM public.operation_templates ot
  WHERE COALESCE(( SELECT auth.jwt()) ->> 'role'::text, ''::text) = 'service_role'::text OR COALESCE(( SELECT auth.jwt()) ->> 'role'::text, ''::text) = 'authenticated'::text AND ( SELECT public.user_has_resource_capability_v1('operation_templates'::text, 'read'::text)) AND (( SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
           FROM public.providers p
          WHERE p.id = ot.provider_id AND p.organization_id = ( SELECT public.current_user_org_id()))));

CREATE OR REPLACE VIEW public.provider_auth_configs_visible_v1 WITH (security_invoker = true, security_barrier = true) AS
 SELECT pac.id,
    pac.provider_id,
    pac.auth_type,
    pac.expires_at,
    pac.created_at,
    pac.updated_at
   FROM public.provider_auth_configs pac
     JOIN public.providers p ON p.id = pac.provider_id
  WHERE ( SELECT public.user_has_resource_capability_v1('provider_auth_configs'::text, 'read'::text)) AND (( SELECT public.is_platform_user()) OR p.organization_id = ( SELECT public.current_user_org_id()));

CREATE OR REPLACE VIEW public.service_offering_directory WITH (security_invoker = true) AS
 SELECT so.id,
    sl.organization_id,
    so.service_level_id,
    sl.key AS service_level_key,
    sl.name AS service_level_name,
    so.branch_id,
    branch.name AS branch_name,
    so.zone_id,
    zone.name AS zone_name,
    so.effective_from,
    so.effective_to,
    so.priority,
    so.is_active,
    so.metadata,
    COALESCE(NULLIF(btrim(so.metadata #>> '{display,name}'::text[]), ''::text), concat_ws(' - '::text, sl.name, branch.name, zone.name)) AS display_name,
    sl.is_active IS TRUE AND so.is_active IS TRUE AND branch.organization_id = sl.organization_id AND branch.is_active IS TRUE AND (zone.id IS NULL OR zone.organization_id = sl.organization_id) AND (zone.id IS NULL OR zone.is_active IS TRUE) AND (zone.id IS NULL OR public.resolve_branch_id_for_zone_at(zone.id, public.workflow_now()) = branch.id) AND (EXISTS ( SELECT 1
           FROM public.lookup_definitions ld
             JOIN public.lookup_values lv ON lv.lookup_definition_id = ld.id
          WHERE ld.category = 'service_level'::text AND lv.value = sl.key AND lv.status = 'active'::text AND lv.retired_at IS NULL AND (lv.effective_from IS NULL OR lv.effective_from <= public.workflow_now()) AND (lv.effective_until IS NULL OR lv.effective_until > public.workflow_now()))) AND public.workflow_now() >= so.effective_from AND (so.effective_to IS NULL OR public.workflow_now() < so.effective_to) AS is_available,
    so.created_at,
    so.updated_at
   FROM public.service_offerings so
     JOIN public.service_levels sl ON sl.id = so.service_level_id
     JOIN public.branches branch ON branch.id = so.branch_id
     LEFT JOIN public.zones zone ON zone.id = so.zone_id
  WHERE ( SELECT public.request_role_is_service_v1()) OR ( SELECT public.is_platform_user()) OR sl.organization_id = ( SELECT public.current_user_org_id());

CREATE OR REPLACE VIEW public.tracking_address_pins_v1 WITH (security_invoker = true) AS
 SELECT (id::text || ':'::text) || client_id::text AS id,
    id AS address_id,
    organization_id,
    client_id,
    ( SELECT public.current_user_sender_id()) AS scope_sender_id,
    public.st_y(coordinates::public.geometry) AS latitude,
    public.st_x(coordinates::public.geometry) AS longitude,
    concat_ws(', '::text, NULLIF(district, ''::text), NULLIF(city, ''::text)) AS label,
    'neutral'::text AS tone
   FROM public.addresses a
  WHERE ( SELECT public.user_has_resource_capability_v1('addresses'::text, 'read'::text)) AND (( SELECT public.is_platform_user()) OR ( SELECT public.current_user_scope_type()) = 'tenant'::text AND organization_id = ( SELECT public.current_user_org_id()) OR ( SELECT public.current_user_scope_type()) = 'client'::text AND client_id = ( SELECT public.current_user_client_id()) OR ( SELECT public.current_user_scope_type()) = 'sender'::text AND ( SELECT public.user_has_resource_capability_v1('shipments'::text, 'read'::text)) AND (EXISTS ( SELECT 1
           FROM public.shipments s
          WHERE s.sender_id = ( SELECT public.current_user_sender_id()) AND s.client_id = a.client_id AND s.organization_id = a.organization_id AND (s.origin_address_id = a.id OR s.destination_address_id = a.id)))) AND coordinates IS NOT NULL;

CREATE OR REPLACE VIEW public.tracking_geocode_pins_v1 WITH (security_invoker = true) AS
 SELECT (g.id::text || ':'::text) || g.address_id::text AS id,
    g.address_id,
    a.organization_id,
    a.client_id,
    ( SELECT public.current_user_sender_id()) AS scope_sender_id,
    public.st_y(g.coordinates::public.geometry) AS latitude,
    public.st_x(g.coordinates::public.geometry) AS longitude,
    NULL::text AS label,
    NULL::text AS source
   FROM public.geocodes g
     JOIN public.addresses a ON a.id = g.address_id AND a.client_id = g.client_id AND a.organization_id = g.organization_id
  WHERE g.organization_id = ( SELECT public.current_user_org_id()) AND ( SELECT public.user_has_resource_capability_v1('addresses'::text, 'read'::text)) AND (( SELECT public.is_platform_user()) OR ( SELECT public.current_user_scope_type()) = 'tenant'::text AND a.organization_id = ( SELECT public.current_user_org_id()) OR ( SELECT public.current_user_scope_type()) = 'client'::text AND a.client_id = ( SELECT public.current_user_client_id()) OR ( SELECT public.current_user_scope_type()) = 'sender'::text AND ( SELECT public.user_has_resource_capability_v1('shipments'::text, 'read'::text)) AND (EXISTS ( SELECT 1
           FROM public.shipments s
          WHERE s.sender_id = ( SELECT public.current_user_sender_id()) AND s.client_id = a.client_id AND s.organization_id = a.organization_id AND (s.origin_address_id = a.id OR s.destination_address_id = a.id)))) AND g.coordinates IS NOT NULL;

CREATE OR REPLACE VIEW public.tracking_shipments_v1 WITH (security_invoker = true) AS
 SELECT (s.id::text || ':'::text) || s.client_id::text AS id,
    s.organization_id,
    s.client_id,
    s.sender_id,
    s.tracking_number,
    s.status,
    origin.city AS origin_city,
    destination.city AS destination_city,
    s.service_type,
    s.updated_at
   FROM public.shipments s
     LEFT JOIN public.addresses origin ON origin.id = s.origin_address_id AND origin.client_id = s.client_id AND origin.organization_id = s.organization_id AND ( SELECT public.user_has_resource_capability_v1('addresses'::text, 'read'::text))
     LEFT JOIN public.addresses destination ON destination.id = s.destination_address_id AND destination.client_id = s.client_id AND destination.organization_id = s.organization_id AND ( SELECT public.user_has_resource_capability_v1('addresses'::text, 'read'::text))
  WHERE ( SELECT public.user_has_resource_capability_v1('shipments'::text, 'read'::text)) AND (( SELECT public.is_platform_user()) OR ( SELECT public.current_user_scope_type()) = 'tenant'::text AND s.organization_id = ( SELECT public.current_user_org_id()) OR ( SELECT public.current_user_scope_type()) = 'client'::text AND s.client_id = ( SELECT public.current_user_client_id()) OR ( SELECT public.current_user_scope_type()) = 'sender'::text AND s.sender_id = ( SELECT public.current_user_sender_id()));

CREATE OR REPLACE VIEW public.v_comms_attempt_directory WITH (security_invoker = true) AS
 SELECT ca.id,
    oc.shipment_id,
    oc.target_id AS provider_id,
    ca.outbound_call_id,
    ca.attempt_number,
    ca.status,
    lower(regexp_replace(COALESCE(oc.call_type, ''::text), '^comms_'::text, ''::text)) AS channel,
    oc.context ->> 'template_id'::text AS template,
    ca.provider_message_id,
    ca.error_code,
    ca.error_message,
    ca."timestamp" AS occurred_at,
    ca.created_at,
    ca.updated_at
   FROM public.comms_attempts ca
     JOIN public.outbound_calls oc ON oc.id = ca.outbound_call_id
  WHERE ( SELECT public.is_platform_user()) OR (EXISTS ( SELECT 1
           FROM public.shipments s
          WHERE s.id = oc.shipment_id AND (( SELECT public.current_user_scope_type()) = 'tenant'::text AND s.organization_id = ( SELECT public.current_user_org_id()) OR ( SELECT public.current_user_scope_type()) = 'client'::text AND s.client_id = ( SELECT public.current_user_scope_id()) OR ( SELECT public.current_user_scope_type()) = 'sender'::text AND s.sender_id = ( SELECT public.current_user_scope_id()))));

CREATE OR REPLACE VIEW public.v_operation_handler_directory WITH (security_invoker = true) AS
 SELECT public.current_user_org_id() AS organization_id,
        CASE
            WHEN ( SELECT public.current_user_scope_type()) = 'client'::text THEN ( SELECT public.current_user_scope_id())
            WHEN ( SELECT public.current_user_scope_type()) = 'sender'::text THEN ( SELECT s.client_id
               FROM public.senders s
              WHERE s.id = ( SELECT public.current_user_scope_id())
             LIMIT 1)
            ELSE NULL::uuid
        END AS client_id,
        CASE
            WHEN ( SELECT public.current_user_scope_type()) = 'sender'::text THEN ( SELECT public.current_user_scope_id())
            ELSE NULL::uuid
        END AS sender_id,
    handler_key,
    handler_schema,
    handler_name,
    handler_signature,
    handler_version,
    is_active,
    created_by,
    created_at,
    updated_at,
    notes,
    doc_url,
    ui_label,
    ui_category,
    ui_description,
    config_schema_category
   FROM public.operation_handlers oh;

CREATE OR REPLACE VIEW public.v_schema_registry_directory WITH (security_invoker = true) AS
 SELECT public.current_user_org_id() AS organization_id,
        CASE
            WHEN ( SELECT public.current_user_scope_type()) = 'client'::text THEN ( SELECT public.current_user_scope_id())
            WHEN ( SELECT public.current_user_scope_type()) = 'sender'::text THEN ( SELECT s.client_id
               FROM public.senders s
              WHERE s.id = ( SELECT public.current_user_scope_id())
             LIMIT 1)
            ELSE NULL::uuid
        END AS client_id,
        CASE
            WHEN ( SELECT public.current_user_scope_type()) = 'sender'::text THEN ( SELECT public.current_user_scope_id())
            ELSE NULL::uuid
        END AS sender_id,
    id,
    category,
    version,
    schema,
    description,
    examples,
    is_active,
    created_at,
    deprecated_at
   FROM public.schema_registry sr;

CREATE OR REPLACE VIEW public.v_usage_event_directory WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    client_id,
    sender_id,
    metric_key,
    metric_key AS kind,
    quantity,
    quantity AS qty,
    unit,
    subject_type,
    subject_id,
    actor_user_id,
    metadata,
    occurred_at,
    received_at,
    created_at
   FROM public.list_usage_events_v1(( SELECT public.current_user_org_id())) u(id, organization_id, client_id, sender_id, metric_key, quantity, unit, subject_type, subject_id, actor_user_id, metadata, occurred_at, received_at, created_at);

CREATE OR REPLACE VIEW public.workflow_template_steps_read_v1 WITH (security_invoker = true) AS
 SELECT s.id,
    s.workflow_template_id,
    s.sequence_order,
    s.operation_name,
    s.operation_settings_category,
    s.transition_condition,
    s.condition_jsonlogic,
    s.next_operation_name,
    s.next_operation_priority,
    s.next_operation_delay_seconds,
    s.manual_action_required,
    s.metadata,
    s.enabled,
    s.created_at,
    s.updated_at,
    s.handler_key,
    s.handler_version
   FROM public.workflow_template_steps s
     JOIN public.workflow_templates t ON t.id = s.workflow_template_id
  WHERE COALESCE(( SELECT auth.jwt()) ->> 'role'::text, ''::text) = 'service_role'::text OR COALESCE(( SELECT auth.jwt()) ->> 'role'::text, ''::text) = 'authenticated'::text AND public.workflow_template_scope_allowed(t.scope_type, t.scope_id);

CREATE OR REPLACE VIEW public.workflow_templates_console_v1 WITH (security_invoker = true) AS
 WITH visible_templates AS (
         SELECT wt_1.id,
            wt_1.name,
            wt_1.description,
            wt_1.version,
            wt_1.status,
            wt_1.scope_type,
            wt_1.scope_id,
            wt_1.created_by,
            wt_1.created_at,
            wt_1.published_at,
            wt_1.retired_at,
            wt_1.notes,
            wt_1.steps_checksum,
            wt_1.updated_at,
            wt_1.metadata,
            wt_1.template_key
           FROM public.workflow_templates wt_1
          WHERE ( SELECT public.request_is_service_role_v1()) OR public.workflow_template_scope_allowed(wt_1.scope_type, wt_1.scope_id)
        ), version_history AS (
         SELECT wt_inner.name,
            wt_inner.scope_type,
            wt_inner.scope_id,
            jsonb_agg(wt_inner.version::text ORDER BY wt_inner.version DESC) AS versions
           FROM visible_templates wt_inner
          GROUP BY wt_inner.name, wt_inner.scope_type, wt_inner.scope_id
        ), steps AS (
         SELECT wts.workflow_template_id,
            jsonb_agg(jsonb_build_object('id', wts.id, 'workflow_template_id', wts.workflow_template_id, 'sequence_order', wts.sequence_order, 'operation_name', wts.operation_name, 'operation_settings_category', wts.operation_settings_category, 'transition_condition', wts.transition_condition, 'condition_jsonlogic', wts.condition_jsonlogic, 'next_operation_name', wts.next_operation_name, 'next_operation_priority', wts.next_operation_priority, 'next_operation_delay_seconds', wts.next_operation_delay_seconds, 'manual_action_required', wts.manual_action_required, 'metadata', jsonb_strip_nulls(jsonb_build_object('kind', wts.metadata -> 'kind'::text, 'label', wts.metadata -> 'label'::text, 'sub', wts.metadata -> 'sub'::text, 'icon', wts.metadata -> 'icon'::text, 'branch', wts.metadata -> 'branch'::text, 'error_path', wts.metadata -> 'error_path'::text, 'manual_path', wts.metadata -> 'manual_path'::text)), 'enabled', wts.enabled, 'created_at', wts.created_at, 'updated_at', wts.updated_at, 'handler_key', wts.handler_key, 'handler_version', wts.handler_version) ORDER BY wts.sequence_order, wts.created_at, wts.id) AS steps
           FROM public.workflow_template_steps wts
             JOIN visible_templates parent ON parent.id = wts.workflow_template_id
          WHERE COALESCE(wts.enabled, true) = true
          GROUP BY wts.workflow_template_id
        )
 SELECT wt.id,
    wt.name,
    wt.description,
    wt.version,
    wt.status,
    wt.scope_type,
    wt.scope_id,
    wt.created_by,
    wt.created_at,
    wt.published_at,
    wt.retired_at,
    wt.notes,
    wt.steps_checksum,
    wt.updated_at,
    jsonb_strip_nulls(jsonb_build_object('binding_key', wt.metadata -> 'binding_key'::text, 'stage_key', wt.metadata -> 'stage_key'::text, 'source_template_id', wt.metadata -> 'source_template_id'::text, 'source_template_name', wt.metadata -> 'source_template_name'::text, 'source_version', wt.metadata -> 'source_version'::text, 'restored_from_template_id', wt.metadata -> 'restored_from_template_id'::text, 'restored_from_version', wt.metadata -> 'restored_from_version'::text, 'bootstrap_scope_type', wt.metadata -> 'bootstrap_scope_type'::text, 'bootstrap_scope_id', wt.metadata -> 'bootstrap_scope_id'::text, 'trigger_event', wt.metadata -> 'trigger_event'::text)) AS metadata,
    wt.template_key,
    COALESCE(wt.template_key, wt.name, wt.id::text) AS template_id,
    COALESCE(wt.metadata ->> 'trigger_event'::text, wt.metadata ->> 'binding_key'::text, wt.metadata ->> 'source_template_name'::text, wt.template_key, wt.name) AS trigger,
    COALESCE(vh.versions, jsonb_build_array(wt.version::text)) AS versions,
    COALESCE(s.steps, '[]'::jsonb) AS steps
   FROM visible_templates wt
     LEFT JOIN version_history vh ON vh.name = wt.name AND vh.scope_type = wt.scope_type AND NOT vh.scope_id IS DISTINCT FROM wt.scope_id
     LEFT JOIN steps s ON s.workflow_template_id = wt.id;

CREATE OR REPLACE VIEW public.workflow_templates_read_v1 WITH (security_invoker = true) AS
 SELECT id,
    name,
    description,
    version,
    status,
    scope_type,
    scope_id,
    created_by,
    created_at,
    published_at,
    retired_at,
    notes,
    steps_checksum,
    updated_at,
    metadata,
    template_key
   FROM public.workflow_templates t
  WHERE COALESCE(( SELECT auth.jwt()) ->> 'role'::text, ''::text) = 'service_role'::text OR COALESCE(( SELECT auth.jwt()) ->> 'role'::text, ''::text) = 'authenticated'::text AND public.workflow_template_scope_allowed(scope_type, scope_id);

-- 2. Own organization first.
ALTER POLICY bank_accounts_authenticated_select ON public.bank_accounts
  USING (((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('finance.read'::text, public.current_user_org_id())))));
ALTER POLICY branches_write_policy ON public.branches
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('agreements.write'::text, public.current_user_org_id()))))));
ALTER POLICY calendar_events_write_policy ON public.calendar_events
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('agreements.write'::text, public.current_user_org_id()))))));
ALTER POLICY capability_grant_requests_access_read_policy ON public.capability_grant_requests
  USING ((((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_capability_v1('access_policy.read'::text, 'tenant'::text, public.current_user_org_id()))) OR ((SELECT public.is_platform_user()) AND public.user_has_capability_v1('access_policy.read'::text, 'tenant'::text, organization_id))));
ALTER POLICY commercial_agreement_terms_select ON public.commercial_agreement_terms
  USING (((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (EXISTS (SELECT 1 FROM public.commercial_agreements a WHERE ((a.id = commercial_agreement_terms.agreement_id) AND (a.organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('agreements.read'::text, public.current_user_org_id()))))))));
ALTER POLICY commercial_agreements_select ON public.commercial_agreements
  USING (((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('agreements.read'::text, public.current_user_org_id())))));
ALTER POLICY driver_compliance_events_select_policy ON public.driver_compliance_events
  USING (((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (user_id = auth.uid())) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.read'::text, public.current_user_org_id())))));
ALTER POLICY driver_documents_select_policy ON public.driver_documents
  USING (((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (user_id = auth.uid())) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.read'::text, public.current_user_org_id())))));
ALTER POLICY driver_documents_write_policy ON public.driver_documents
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.write'::text, public.current_user_org_id()))))));
ALTER POLICY driver_hours_of_service_select_policy ON public.driver_hours_of_service
  USING (((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (EXISTS (SELECT 1 FROM public.driver_profiles dp WHERE ((dp.id = driver_hours_of_service.driver_id) AND (dp.user_id = auth.uid()))))) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.read'::text, public.current_user_org_id())))));
ALTER POLICY driver_hours_of_service_write_policy ON public.driver_hours_of_service
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.write'::text, public.current_user_org_id()))))));
ALTER POLICY driver_profiles_select_policy ON public.driver_profiles
  USING (((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (user_id = auth.uid())) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.read'::text, public.current_user_org_id())))));
ALTER POLICY driver_profiles_write_policy ON public.driver_profiles
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.write'::text, public.current_user_org_id()))))));
ALTER POLICY integration_plugin_approval_events_select ON public.integration_plugin_approval_events
  USING (((SELECT public.user_has_resource_capability_v1('integration_plugins'::text, 'read'::text)) AND (((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))) AND public.integration_plugin_user_can_access_org_v1(organization_id))));
ALTER POLICY integration_plugin_bindings_select ON public.integration_plugin_bindings
  USING (((SELECT public.user_has_resource_capability_v1('integration_plugins'::text, 'read'::text)) AND (((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))) AND public.integration_plugin_user_can_access_org_v1(organization_id))));
ALTER POLICY integration_plugin_validation_runs_select ON public.integration_plugin_validation_runs
  USING (((SELECT public.user_has_resource_capability_v1('integration_plugins'::text, 'read'::text)) AND (((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))) AND public.integration_plugin_user_can_access_org_v1(organization_id))));
ALTER POLICY integration_plugin_versions_select ON public.integration_plugin_versions
  USING (((SELECT public.user_has_resource_capability_v1('integration_plugins'::text, 'read'::text)) AND (((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))) AND public.integration_plugin_user_can_access_org_v1(organization_id))));
ALTER POLICY integration_plugins_select ON public.integration_plugins
  USING (((SELECT public.user_has_resource_capability_v1('integration_plugins'::text, 'read'::text)) AND (((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))) AND public.integration_plugin_user_can_access_org_v1(organization_id))));
ALTER POLICY logistics_migration_items_read ON public.logistics_migration_items
  USING (((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_scope_id())) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_capability_v1('imports.read'::text, 'tenant'::text, public.current_user_org_id())) AND (SELECT public.user_has_capability_v1('clients.read'::text, 'tenant'::text, public.current_user_org_id())) AND (SELECT public.user_has_capability_v1('recipients.read'::text, 'tenant'::text, public.current_user_org_id())))));
ALTER POLICY logistics_migration_profiles_read ON public.logistics_migration_profiles
  USING (((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_scope_id())) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_capability_v1('integration_plugins.read'::text, 'tenant'::text, public.current_user_org_id())))));
ALTER POLICY logistics_migration_requests_read ON public.logistics_migration_requests
  USING (((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_scope_id())) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_capability_v1('imports.read'::text, 'tenant'::text, public.current_user_org_id())) AND (SELECT public.user_has_capability_v1('clients.read'::text, 'tenant'::text, public.current_user_org_id())) AND (SELECT public.user_has_capability_v1('recipients.read'::text, 'tenant'::text, public.current_user_org_id())))));
ALTER POLICY logistics_migration_sources_read ON public.logistics_migration_sources
  USING (((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_scope_id())) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_capability_v1('integration_plugins.read'::text, 'tenant'::text, public.current_user_org_id())))));
ALTER POLICY mapping_configs_select ON public.mapping_configs
  USING (((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id IS NOT NULL) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('agreements.read'::text, public.current_user_org_id())))));
ALTER POLICY marketplace_availability_windows_read_policy ON public.marketplace_availability_windows
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_participants'::text, 'read'::text)) AND (EXISTS (SELECT 1 FROM public.marketplace_participant_profiles p WHERE ((p.id = marketplace_availability_windows.participant_profile_id) AND ((SELECT public.is_platform_user()) OR (p.organization_id = (SELECT public.current_user_org_id()))))))));
ALTER POLICY marketplace_awards_read_policy ON public.marketplace_awards
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_awards'::text, 'read'::text)) AND ((SELECT public.marketplace_can_read_contract_v1(NULL::uuid, NULL::uuid)) OR (((requester_organization_id = (SELECT public.current_user_org_id())) OR (supplier_organization_id = (SELECT public.current_user_org_id()))) AND public.marketplace_can_read_contract_v1(requester_organization_id, supplier_organization_id)))));
ALTER POLICY marketplace_contracts_read_policy ON public.marketplace_contracts
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_contracts'::text, 'read'::text)) AND ((SELECT public.marketplace_can_read_contract_v1(NULL::uuid, NULL::uuid)) OR (((requester_organization_id = (SELECT public.current_user_org_id())) OR (supplier_organization_id = (SELECT public.current_user_org_id()))) AND public.marketplace_can_read_contract_v1(requester_organization_id, supplier_organization_id)))));
ALTER POLICY marketplace_disputes_read_policy ON public.marketplace_disputes
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_disputes'::text, 'read'::text)) AND ((SELECT public.marketplace_can_read_contract_v1(NULL::uuid, NULL::uuid)) OR (((opened_by_organization_id = (SELECT public.current_user_org_id())) OR (counterparty_organization_id = (SELECT public.current_user_org_id()))) AND public.marketplace_can_read_contract_v1(opened_by_organization_id, counterparty_organization_id)))));
ALTER POLICY marketplace_events_read_policy ON public.marketplace_events
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_requests'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id())))));
ALTER POLICY marketplace_offers_read_policy ON public.marketplace_offers
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_offers'::text, 'read'::text)) AND (((SELECT public.is_platform_user()) OR (supplier_organization_id = (SELECT public.current_user_org_id()))) OR (EXISTS (SELECT 1 FROM public.marketplace_requests r WHERE ((r.id = marketplace_offers.request_id) AND ((SELECT public.is_platform_user()) OR (r.requester_organization_id = (SELECT public.current_user_org_id())))))))));
ALTER POLICY marketplace_participant_capabilities_read_policy ON public.marketplace_participant_capabilities
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_participants'::text, 'read'::text)) AND (EXISTS (SELECT 1 FROM public.marketplace_participant_profiles p WHERE ((p.id = marketplace_participant_capabilities.participant_profile_id) AND ((SELECT public.is_platform_user()) OR (p.organization_id = (SELECT public.current_user_org_id()))))))));
ALTER POLICY marketplace_participant_memberships_read_policy ON public.marketplace_participant_memberships
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_participants'::text, 'read'::text)) AND (EXISTS (SELECT 1 FROM public.marketplace_participant_profiles p WHERE ((p.id = marketplace_participant_memberships.participant_profile_id) AND ((SELECT public.is_platform_user()) OR (p.organization_id = (SELECT public.current_user_org_id()))))))));
ALTER POLICY marketplace_participant_profiles_read_policy ON public.marketplace_participant_profiles
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_participants'::text, 'read'::text)) AND (((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))) OR public.marketplace_profile_network_visible_v1(status, listing_status))));
ALTER POLICY marketplace_participant_requests_read_policy ON public.marketplace_participant_requests
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_participant_requests'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR ((SELECT public.is_platform_user()) OR (requested_organization_id = (SELECT public.current_user_org_id()))) OR ((SELECT public.is_platform_user()) OR (approved_organization_id = (SELECT public.current_user_org_id()))))));
ALTER POLICY marketplace_reputation_events_read_policy ON public.marketplace_reputation_events
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_reputation_snapshots'::text, 'read'::text)) AND ((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id())))));
ALTER POLICY marketplace_reputation_snapshots_read_policy ON public.marketplace_reputation_snapshots
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_reputation_snapshots'::text, 'read'::text)) AND (((SELECT public.is_platform_user()) OR (organization_id = (SELECT public.current_user_org_id()))) OR public.marketplace_current_org_has_approved_participant_v1())));
ALTER POLICY marketplace_request_items_read_policy ON public.marketplace_request_items
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_requests'::text, 'read'::text)) AND (EXISTS (SELECT 1 FROM public.marketplace_requests r WHERE ((r.id = marketplace_request_items.request_id) AND ((SELECT public.marketplace_can_read_request_v1(NULL::uuid, NULL::text)) OR (((r.requester_organization_id = (SELECT public.current_user_org_id())) OR (SELECT public.marketplace_current_org_has_approved_participant_v1())) AND public.marketplace_can_read_request_v1(r.requester_organization_id, r.status))))))));
ALTER POLICY marketplace_requests_read_policy ON public.marketplace_requests
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_requests'::text, 'read'::text)) AND ((SELECT public.marketplace_can_read_request_v1(NULL::uuid, NULL::text)) OR (((requester_organization_id = (SELECT public.current_user_org_id())) OR (SELECT public.marketplace_current_org_has_approved_participant_v1())) AND public.marketplace_can_read_request_v1(requester_organization_id, status))) AND ((COALESCE(release_state, 'private_pool'::text) <> 'private_pool'::text) OR ((SELECT public.is_platform_user()) OR (requester_organization_id = (SELECT public.current_user_org_id()))) OR (EXISTS (SELECT 1 FROM jsonb_array_elements_text( CASE WHEN (jsonb_typeof(marketplace_requests.private_pool) = 'array'::text) THEN marketplace_requests.private_pool ELSE '[]'::jsonb END) pool(value) WHERE (lower(btrim(pool.value)) = ((SELECT public.current_user_org_id()))::text))))));
ALTER POLICY marketplace_verification_records_read_policy ON public.marketplace_verification_records
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_verification_records'::text, 'read'::text)) AND (EXISTS (SELECT 1 FROM public.marketplace_participant_profiles p WHERE ((p.id = marketplace_verification_records.participant_profile_id) AND ((SELECT public.is_platform_user()) OR (p.organization_id = (SELECT public.current_user_org_id()))))))));
ALTER POLICY marketplace_work_packages_read_policy ON public.marketplace_work_packages
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_work_packages'::text, 'read'::text)) AND ((SELECT public.marketplace_can_read_contract_v1(NULL::uuid, NULL::uuid)) OR (((requester_organization_id = (SELECT public.current_user_org_id())) OR (supplier_organization_id = (SELECT public.current_user_org_id()))) AND public.marketplace_can_read_contract_v1(requester_organization_id, supplier_organization_id)))));
ALTER POLICY providers_select ON public.providers
  USING (((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('agreements.read'::text, public.current_user_org_id())))));
ALTER POLICY route_run_assignment_events_select_policy ON public.route_run_assignment_events
  USING (((SELECT public.route_run_actor_can_read_v1(NULL::uuid, NULL::uuid, NULL::uuid)) OR ((organization_id = (SELECT public.current_user_org_id())) AND ((SELECT public.route_run_actor_can_read_v1(public.current_user_org_id(), NULL::uuid, NULL::uuid)) OR public.route_run_actor_can_read_v1(organization_id, route_run_id, driver_user_id)))));
ALTER POLICY route_run_assignments_select_policy ON public.route_run_assignments
  USING (((SELECT public.route_run_actor_can_read_v1(NULL::uuid, NULL::uuid, NULL::uuid)) OR ((organization_id = (SELECT public.current_user_org_id())) AND ((SELECT public.route_run_actor_can_read_v1(public.current_user_org_id(), NULL::uuid, NULL::uuid)) OR public.route_run_actor_can_read_v1(organization_id, route_run_id, driver_user_id)))));
ALTER POLICY route_runs_select_policy ON public.route_runs
  USING (((SELECT public.route_run_actor_can_read_v1(NULL::uuid, NULL::uuid, NULL::uuid)) OR ((organization_id = (SELECT public.current_user_org_id())) AND ((SELECT public.route_run_actor_can_read_v1(public.current_user_org_id(), NULL::uuid, NULL::uuid)) OR public.route_run_actor_can_read_v1(organization_id, id, driver_user_id)))));
ALTER POLICY route_stop_reassignment_events_select_policy ON public.route_stop_reassignment_events
  USING (((SELECT public.route_run_actor_can_read_v1(NULL::uuid, NULL::uuid, NULL::uuid)) OR ((organization_id = (SELECT public.current_user_org_id())) AND ((SELECT public.route_run_actor_can_read_v1(public.current_user_org_id(), NULL::uuid, NULL::uuid)) OR public.route_run_actor_can_read_v1(organization_id, source_route_run_id, NULL::uuid) OR public.route_run_actor_can_read_v1(organization_id, target_route_run_id, NULL::uuid)))));
ALTER POLICY route_stops_select_policy ON public.route_stops
  USING (((SELECT public.route_run_actor_can_read_v1(NULL::uuid, NULL::uuid, NULL::uuid)) OR ((organization_id = (SELECT public.current_user_org_id())) AND ((SELECT public.route_run_actor_can_read_v1(public.current_user_org_id(), NULL::uuid, NULL::uuid)) OR public.route_run_actor_can_read_v1(organization_id, route_run_id, NULL::uuid)))));
ALTER POLICY scan_events_warehouse_checkpoint_select ON public.scan_events
  USING (((scan_type = ANY (ARRAY['warehouse_checkpoint'::text, 'correction'::text])) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_capability_v1('warehouse.read'::text, 'tenant'::text, public.current_user_org_id()))))));
ALTER POLICY service_levels_write_policy ON public.service_levels
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('agreements.write'::text, public.current_user_org_id()))))));
ALTER POLICY subscription_events_select ON public.subscription_events
  USING (((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('agreements.read'::text, public.current_user_org_id())) AND (EXISTS (SELECT 1 FROM public.subscriptions s WHERE ((s.id = subscription_events.subscription_id) AND (s.organization_id = subscription_events.organization_id)))))));
ALTER POLICY subscriptions_select ON public.subscriptions
  USING (((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('agreements.read'::text, public.current_user_org_id())))));
ALTER POLICY tasks_select ON public.tasks
  USING (((SELECT public.is_platform_user()) OR ((EXISTS (SELECT 1 FROM public.task_types tt WHERE ((tt.id = tasks.task_type_id) AND (tt.key = 'wallet_withdrawal_request'::text)))) AND (organization_id = (SELECT public.current_user_org_id())) AND (((resource_type = 'user'::text) AND (resource_id = auth.uid())) OR (SELECT public.user_has_permission_v1('finance.read'::text, public.current_user_org_id())))) OR ((NOT (EXISTS (SELECT 1 FROM public.task_types tt WHERE ((tt.id = tasks.task_type_id) AND (tt.key = 'wallet_withdrawal_request'::text))))) AND ((((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id()))) OR (((SELECT public.current_user_scope_type()) = 'client'::text) AND (client_id = (SELECT public.current_user_client_id()))) OR (((SELECT public.current_user_scope_type()) = 'sender'::text) AND (sender_id = (SELECT public.current_user_sender_id())))))));
ALTER POLICY usage_events_select ON public.usage_events
  USING (((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('usage.read'::text, public.current_user_org_id())))));
ALTER POLICY vehicle_assignments_write_policy ON public.vehicle_assignments
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.write'::text, public.current_user_org_id()))))));
ALTER POLICY vehicle_documents_select_policy ON public.vehicle_documents
  USING (((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.read'::text, public.current_user_org_id())))));
ALTER POLICY vehicle_documents_write_policy ON public.vehicle_documents
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.write'::text, public.current_user_org_id()))))));
ALTER POLICY vehicle_events_write_policy ON public.vehicle_events
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.write'::text, public.current_user_org_id()))))));
ALTER POLICY vehicle_maintenance_windows_write_policy ON public.vehicle_maintenance_windows
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.write'::text, public.current_user_org_id()))))));
ALTER POLICY vehicle_types_write_policy ON public.vehicle_types
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.write'::text, public.current_user_org_id()))))));
ALTER POLICY vehicles_write_policy ON public.vehicles
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('fleet.write'::text, public.current_user_org_id()))))));
ALTER POLICY warehouse_locations_write_policy ON public.warehouse_locations
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('agreements.write'::text, public.current_user_org_id()))))));
ALTER POLICY webhook_sources_select ON public.webhook_sources
  USING (((SELECT public.is_platform_user()) OR (((SELECT public.current_user_scope_type()) = 'tenant'::text) AND (organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('agreements.read'::text, public.current_user_org_id())))));
ALTER POLICY zones_write_policy ON public.zones
  USING (((SELECT public.user_can_write()) AND ((SELECT public.is_platform_user()) OR ((organization_id = (SELECT public.current_user_org_id())) AND (SELECT public.user_has_permission_v1('agreements.write'::text, public.current_user_org_id()))))));

-- 3. Labels and totals for the rows shown.
CREATE OR REPLACE VIEW public.v_recipient_directory WITH (security_invoker = true) AS
SELECT r.id AS recipient_id, r.id, r.organization_id, r.client_id, r.external_id, r.name, r.phone_number,
  r.phone_validation_status, r.email, r.preferred_language, r.preferred_comm_channel, r.quiet_hours_start,
  r.quiet_hours_end, r.communication_preferences, r.updated_at,
  c.name AS client_label, c.slug AS client_slug,
  COALESCE(ship_total.total_shipments, 0) AS total_shipments,
  ship_total.last_shipment_at,
  ship_total.last_shipment_status,
  r.phone_validation_status = 'valid'::text AS phone_validated,
  r.quiet_hours_start IS NOT NULL AND r.quiet_hours_end IS NOT NULL AS has_quiet_hours
FROM public.recipients r
LEFT JOIN public.clients c ON c.id = r.client_id
LEFT JOIN LATERAL (
  SELECT count(*)::integer AS total_shipments, max(sh.created_at) AS last_shipment_at,
    (array_agg(sh.status ORDER BY sh.created_at DESC))[1] AS last_shipment_status
  FROM public.shipments sh
  WHERE sh.recipient_id = r.id
) ship_total ON true;

CREATE OR REPLACE VIEW public.v_shipment_directory WITH (security_invoker = true) AS
WITH comms_counts AS (
  SELECT oc.shipment_id, count(*)::integer AS comms_attempt_count
  FROM public.comms_attempts ca
  JOIN public.outbound_call_status_read_v1() oc ON oc.id = ca.outbound_call_id
  WHERE oc.shipment_id IS NOT NULL
  GROUP BY oc.shipment_id
)
SELECT s.id, s.client_id, s.organization_id, s.sender_id, s.recipient_id, s.tracking_number,
  s.client_reference_number, s.carrier_reference_number, s.service_type, s.service_level, s.status,
  s.status_updated_at, s.cod_amount, s.cod_currency, s.declared_value, s.box_count, s.promised_delivery_date,
  s.priority_score, s.origin_address_id, s.destination_address_id, s.metadata, s.created_at, s.updated_at,
  da.city AS destination_city, da.district AS destination_district,
  oa.city AS origin_city, oa.district AS origin_district,
  c.name AS client_label, sn.name AS sender_label, rc.name AS recipient_label,
  COALESCE(bc.box_actual_count, 0) AS box_actual_count,
  COALESCE(lc.label_count, 0) AS label_count,
  COALESCE(sr.scan_event_count, 0) AS scan_event_count,
  sr.last_scan_at,
  COALESCE(cc.comms_attempt_count, 0) AS comms_attempt_count,
  COALESCE(at.active_task_count, 0) AS active_task_count,
  s.status = 'delivery_failed'::text OR s.status = 'out_for_delivery'::text
    AND s.promised_delivery_date IS NOT NULL AND s.promised_delivery_date < CURRENT_DATE AS is_at_risk
FROM public.shipments s
LEFT JOIN public.addresses da ON da.id = s.destination_address_id AND da.client_id = s.client_id
LEFT JOIN public.addresses oa ON oa.id = s.origin_address_id AND oa.client_id = s.client_id
LEFT JOIN public.clients c ON c.id = s.client_id
LEFT JOIN public.senders sn ON sn.id = s.sender_id
LEFT JOIN public.recipients rc ON rc.id = s.recipient_id
LEFT JOIN LATERAL (
  SELECT count(*)::integer AS box_actual_count FROM public.shipment_boxes b WHERE b.shipment_id = s.id
) bc ON true
LEFT JOIN LATERAL (
  SELECT count(*)::integer AS label_count FROM public.labels l WHERE l.shipment_id = s.id
) lc ON true
LEFT JOIN LATERAL (
  SELECT count(*)::integer AS scan_event_count, max(e.captured_at) AS last_scan_at
  FROM public.scan_events e WHERE e.shipment_id = s.id
) sr ON true
LEFT JOIN comms_counts cc ON cc.shipment_id = s.id
LEFT JOIN LATERAL (
  SELECT count(*)::integer AS active_task_count
  FROM public.tasks t
  WHERE t.resource_type = 'shipment'::text AND t.resource_id = s.id
    AND t.status <> ALL (ARRAY['completed'::text, 'cancelled'::text, 'rejected'::text, 'expired'::text])
) at ON true;

CREATE OR REPLACE VIEW public.route_runs_visible_v1 WITH (security_invoker = true) AS
SELECT id, organization_id, branch_id, driver_user_id, vehicle_id, status, planned_date, planned_start_at,
  planned_end_at, started_at, ended_at, metadata, created_at, updated_at, idempotency_key, idempotency_hash,
  route_plan_id, COALESCE(metadata -> 'route_assignment'::text, '{}'::jsonb) AS route_assignment
FROM public.route_runs rr
WHERE (SELECT public.route_run_actor_can_read_v1(NULL, NULL, NULL))
  OR (organization_id = (SELECT public.current_user_org_id())
    AND ((SELECT public.route_run_actor_can_read_v1(public.current_user_org_id(), NULL, NULL))
      OR public.route_run_actor_can_read_v1(organization_id, id, driver_user_id)));

CREATE OR REPLACE VIEW public.v_route_run_directory WITH (security_invoker = true) AS
SELECT rr.id, rr.organization_id, rr.branch_id, rr.driver_user_id, rr.vehicle_id, rr.status, rr.planned_date,
  rr.planned_start_at, rr.planned_end_at, rr.started_at, rr.ended_at, rr.metadata, rr.created_at, rr.updated_at,
  'RUN-'::text || upper(substr(replace(rr.id::text, '-'::text, ''::text), 1, 6)) AS run_display_id,
  CASE
    WHEN b.id IS NULL THEN NULL::text
    WHEN NULLIF(b.code, ''::text) IS NOT NULL AND NULLIF(b.name, ''::text) IS NOT NULL THEN (b.code || ' · '::text) || b.name
    ELSE COALESCE(NULLIF(b.name, ''::text), NULLIF(b.code, ''::text))
  END AS branch_label,
  b.code AS branch_code,
  b.branch_type,
  COALESCE(NULLIF(u.full_name, ''::text), u.email, rr.driver_user_id::text) AS driver_label,
  COALESCE(NULLIF(v.plate_number, ''::text), v.vin, rr.vehicle_id::text) AS vehicle_label,
  COALESCE(stop_counts.stop_count, 0) AS stop_count,
  COALESCE(stop_counts.cod_total, 0::numeric) AS cod_total,
  NULLIF(active_assignment.value ->> 'route_run_assignment_id'::text, ''::text)::uuid AS assignment_id,
  NULLIF(active_assignment.value ->> 'assignment_status'::text, ''::text) AS assignment_status,
  NULLIF(active_assignment.value ->> 'assignment_mode'::text, ''::text) AS assignment_mode,
  NULLIF(active_assignment.value ->> 'assignment_version'::text, ''::text)::integer AS assignment_version,
  NULLIF(active_assignment.value ->> 'assigned_at'::text, ''::text)::timestamp with time zone AS assignment_assigned_at,
  NULLIF(active_assignment.value ->> 'driver_user_id'::text, ''::text)::uuid AS assignment_driver_user_id,
  NULLIF(active_assignment.value ->> 'vehicle_id'::text, ''::text)::uuid AS assignment_vehicle_id,
  NULLIF(COALESCE(active_assignment.value -> 'partner'::text, '{}'::jsonb), '{}'::jsonb) AS partner_payload,
  COALESCE(NULLIF(active_assignment.value #>> '{partner,partner_name}'::text[], ''::text),
    NULLIF(active_assignment.value #>> '{partner,partner_id}'::text[], ''::text)) AS partner_name,
  NULLIF(active_assignment.value ->> 'assignment_mode'::text, ''::text) = ANY (ARRAY['partner_fleet'::text, 'alternate_capacity_pool'::text]) AS is_partner_run,
  stop_counts.loaded_stop_count,
  stop_counts.closed_stop_count
FROM api.route_runs rr
-- One-row subqueries: PostgreSQL drops them when a query, such as a count, does not read them.
LEFT JOIN LATERAL (
  SELECT (array_agg(current_assignment.value))[1] AS value
  FROM (SELECT rr.route_assignment AS value OFFSET 0) current_assignment
  WHERE (current_assignment.value ->> 'assignment_status'::text) = ANY (ARRAY['assigned'::text, 'acknowledged'::text, 'accepted'::text])
) active_assignment ON true
LEFT JOIN public.branches b ON b.id = rr.branch_id
LEFT JOIN LATERAL (
  SELECT max(label.full_name) AS full_name, max(label.email) AS email
  FROM public.scoped_user_label_v1(rr.organization_id, rr.driver_user_id) label
) u ON true
LEFT JOIN public.vehicles v ON v.id = rr.vehicle_id
LEFT JOIN LATERAL (
  SELECT max(totals.stop_count) AS stop_count, max(totals.cod_total) AS cod_total,
    max(totals.loaded_stop_count) AS loaded_stop_count, max(totals.closed_stop_count) AS closed_stop_count
  FROM public.route_run_stop_totals_v1(rr.id) totals
) stop_counts ON true;

-- The Console reads the directory through this view and its registry entry.
CREATE OR REPLACE VIEW public.console_route_run_directory_read_v1 WITH (security_invoker = true) AS
SELECT id,
    organization_id,
    branch_id,
    driver_user_id,
    vehicle_id,
    status,
    planned_date,
    planned_start_at,
    planned_end_at,
    started_at,
    ended_at,
    public.console_v2_project_json_v1(metadata, '{"plan_id": true, "organization_id": true, "route_departure": {"confirmed_at": true}, "alternate_capacity": {"demand_class": true, "marketplace_request_id": true}}'::jsonb) AS metadata,
    created_at,
    updated_at,
    run_display_id,
    branch_label,
    branch_code,
    branch_type,
    driver_label,
    vehicle_label,
    stop_count,
    cod_total,
    assignment_id,
    assignment_status,
    assignment_mode,
    assignment_version,
    assignment_assigned_at,
    assignment_driver_user_id,
    assignment_vehicle_id,
    public.console_v2_project_json_v1(partner_payload, '{"partner_id": true, "partner_name": true}'::jsonb) AS partner_payload,
    partner_name,
    is_partner_run,
    loaded_stop_count,
    closed_stop_count
   FROM public.v_route_run_directory;

-- The stop list left out the load scan columns its view already has, so the dispatch page showed every
-- stop as not scanned.
DO $registry$
DECLARE
  v_setting record;
  v_added constant jsonb := '{
    "route_run_directory": ["loaded_stop_count", "closed_stop_count"],
    "route_stops": ["load_scan_count", "load_scan_status", "last_load_scanned_at"]}';
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
      AND sv.category = s.category AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_read_registry'
      AND ((s.scope_type = public.get_root_scope_type_key_v1() AND s.scope_id IS NULL) OR s.scope_type = 'tenant')
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(sv.value->'resources') r
        WHERE v_added ? (r->>'key') AND jsonb_typeof(r->'select') = 'array'
          AND NOT r->'select' @> (v_added->(r->>'key')))
    ORDER BY s.scope_id NULLS FIRST
    FOR UPDATE OF s, sv
  LOOP
    PERFORM public.upsert_settings_value_v1('ui_read_registry', v_setting.scope_type, v_setting.scope_id,
      jsonb_set(v_setting.value, '{resources}', (
        SELECT jsonb_agg(CASE WHEN v_added ? (r->>'key') AND jsonb_typeof(r->'select') = 'array'
          THEN jsonb_set(r, '{select}', ((r->'select')
              - ARRAY(SELECT jsonb_array_elements_text(v_added->(r->>'key')))) || (v_added->(r->>'key')))
          ELSE r END ORDER BY position)
        FROM jsonb_array_elements(v_setting.value->'resources') WITH ORDINALITY AS entries(r, position))),
      'migration:20261225161000_list_reads_own_tenant_first_v1.sql', v_setting.schema_version,
      'Show loaded and closed stop counts in the route directory, and load scans in the stop list');
  END LOOP;
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$registry$;

CREATE OR REPLACE VIEW public.route_stops_visible_v1 WITH (security_invoker = true) AS
 SELECT rs.id,
    rs.organization_id,
    rs.route_run_id,
    rs.client_id,
    rs.shipment_id,
    rs.stop_kind,
    rs.sequence_order,
    rs.planned_window_start_at,
    rs.planned_window_end_at,
    COALESCE(( SELECT rs.metadata || jsonb_build_object('closeout', s.value - 'parcels'::text, 'parcel_states', s.value -> 'parcels'::text)
           FROM workflow_handlers.route_stop_state_readback_v1(rs.id, true) s(value)
          WHERE s.value IS NOT NULL), rs.metadata) AS metadata,
    rs.created_at,
    rs.updated_at,
    rr.status AS route_run_status,
    rr.driver_user_id,
    rr.vehicle_id,
    rr.branch_id,
    rr.route_plan_id,
    rr.planned_date,
    rr.planned_start_at AS route_planned_start_at,
    rr.planned_end_at AS route_planned_end_at,
    COALESCE(public.route_run_assignment_projection_v1(rr.id), COALESCE(rr.metadata -> 'route_assignment'::text, '{}'::jsonb)) AS route_assignment,
    shipment_snapshot.cod_amount,
    shipment_snapshot.cod_currency,
    shipment_snapshot.payment,
        CASE
            WHEN COALESCE(shipment_snapshot.payment ->> 'expected_amount'::text, ''::text) ~ '^-?[0-9]+(\.[0-9]+)?$'::text THEN (shipment_snapshot.payment ->> 'expected_amount'::text)::numeric
            ELSE NULL::numeric
        END AS expected_amount,
        CASE lower(COALESCE(shipment_snapshot.payment ->> 'collection_required'::text, ''::text))
            WHEN 'true'::text THEN true
            WHEN 'false'::text THEN false
            ELSE NULL::boolean
        END AS collection_required,
    COALESCE(shipment_snapshot.payment -> 'allowed_methods'::text, '[]'::jsonb) AS allowed_methods,
    NULLIF(btrim(COALESCE(shipment_snapshot.payment ->> 'payment_mode_label'::text, ''::text)), ''::text) AS payment_mode_label,
    latest_action.id AS shipment_action_id,
    COALESCE(NULLIF(btrim(COALESCE(rs.metadata #>> ARRAY['execution'::text, 'outcome'::text], ''::text)), ''::text), latest_action.route_stop_outcome,
        CASE
            WHEN latest_action.id IS NOT NULL AND latest_action.delivery_attempt_outcome = 'delivered'::text THEN 'completed'::text
            WHEN latest_action.id IS NOT NULL THEN 'attempted'::text
            WHEN (EXISTS ( SELECT 1
               FROM jsonb_array_elements_text(
                    CASE
                        WHEN jsonb_typeof(rr.metadata #> '{route_closeout,remaining_stop_ids}'::text[]) = 'array'::text THEN rr.metadata #> '{route_closeout,remaining_stop_ids}'::text[]
                        ELSE '[]'::jsonb
                    END) remaining(value)
              WHERE remaining.value = rs.id::text)) THEN 'skipped'::text
            ELSE 'untouched'::text
        END) AS route_stop_outcome,
    latest_action.delivery_attempt_outcome,
    latest_action.delivery_attempt_reason,
    latest_action.dispatch_exception_reason,
    latest_action.delivery_attempt_ndr_action,
    latest_action.delivery_attempt_count,
    latest_action.delivery_attempt_eligible,
    latest_action.delivery_attempted_at,
    COALESCE(load_scan.load_scan_count, 0) AS load_scan_count,
    load_scan.last_load_scanned_at,
        CASE
            WHEN rs.shipment_id IS NULL THEN NULL::text
            WHEN COALESCE(load_scan.load_scan_count, 0) > 0 THEN 'scanned'::text
            ELSE 'missing'::text
        END AS load_scan_status,
    public.route_stop_task_contact_metadata_v1(rs.id) -> 'address'::text AS destination_address
   FROM public.route_stops rs
     JOIN public.route_runs rr ON rr.id = rs.route_run_id
     LEFT JOIN LATERAL ( SELECT max(snapshot.cod_amount) AS cod_amount,
            max(snapshot.cod_currency) AS cod_currency,
            (array_agg(snapshot.payment))[1] AS payment
           FROM public.route_stop_shipment_payment_snapshot_v1(rs.id) snapshot) shipment_snapshot ON true
     LEFT JOIN LATERAL ( SELECT max(summary.load_scan_count) AS load_scan_count,
            max(summary.last_load_scanned_at) AS last_load_scanned_at
           FROM public.route_stop_load_scan_summary_v1(rs.id) summary) load_scan ON true
     LEFT JOIN LATERAL ( SELECT (array_agg(latest.id))[1] AS id,
            (array_agg(latest.route_stop_outcome))[1] AS route_stop_outcome,
            (array_agg(latest.delivery_attempt_outcome))[1] AS delivery_attempt_outcome,
            (array_agg(latest.delivery_attempt_reason))[1] AS delivery_attempt_reason,
            (array_agg(latest.dispatch_exception_reason))[1] AS dispatch_exception_reason,
            (array_agg(latest.delivery_attempt_ndr_action))[1] AS delivery_attempt_ndr_action,
            (array_agg(latest.delivery_attempt_count))[1] AS delivery_attempt_count,
            (array_agg(latest.delivery_attempt_eligible))[1] AS delivery_attempt_eligible,
            (array_agg(latest.delivery_attempted_at))[1] AS delivery_attempted_at
           FROM ( SELECT sa.id,
            sa.route_stop_outcome,
            sa.delivery_attempt_outcome,
            sa.delivery_attempt_reason,
            sa.dispatch_exception_reason,
            sa.delivery_attempt_ndr_action,
            sa.delivery_attempt_count,
            sa.delivery_attempt_eligible,
            sa.delivery_attempted_at,
            sa.canonical_status
           FROM public.shipment_actions sa
          WHERE sa.organization_id = rs.organization_id AND sa.client_id = rs.client_id AND sa.shipment_id = rs.shipment_id AND (sa.action_data ->> 'route_stop_id'::text) = rs.id::text
          ORDER BY sa."timestamp" DESC, sa.created_at DESC, sa.id DESC
         LIMIT 1) latest) latest_action ON true
  WHERE ( SELECT public.route_run_actor_can_read_v1(NULL::uuid, NULL::uuid, NULL::uuid)) OR rs.organization_id = ( SELECT public.current_user_org_id()) AND (( SELECT public.route_run_actor_can_read_v1(public.current_user_org_id(), NULL::uuid, NULL::uuid)) OR public.route_run_actor_can_read_v1(rs.organization_id, rs.route_run_id, rr.driver_user_id));

CREATE OR REPLACE VIEW public.v_dispute_directory WITH (security_invoker = true) AS
 SELECT d.id AS dispute_id,
    d.id,
    d.created_at,
    d.updated_at,
    d.request_id,
    d.contract_id,
    d.work_package_id,
    d.opened_by_organization_id,
    d.counterparty_organization_id,
    d.opened_by_user_id,
    d.resolved_by_user_id,
    d.status,
    d.category,
    d.title,
    d.description,
    d.resolution,
    d.resolved_at,
    d.metadata,
    o_open.name AS opened_by_label,
    o_cpty.name AS counterparty_label,
    u_open.full_name AS opened_by_user_label,
    u_resv.full_name AS resolved_by_user_label,
    mc.status AS contract_status,
    mwp.status AS work_package_status,
    mr.title AS request_label,
    NULLIF(d.metadata ->> 'shipment_ref'::text, ''::text) AS shipment_ref,
    COALESCE(NULLIF(d.metadata ->> 'amount_sar'::text, ''::text), '0'::text)::numeric AS amount_sar,
    COALESCE(NULLIF(d.metadata ->> 'escalation_count'::text, ''::text), '0'::text)::integer AS escalation_count,
    NULLIF(d.metadata ->> 'escalation_at'::text, ''::text)::timestamp with time zone AS escalation_at,
    COALESCE(NULLIF(d.metadata ->> 'escalation_count'::text, ''::text), '0'::text)::integer > 0 AS is_escalated,
    d.status = ANY (ARRAY['resolved'::text, 'rejected'::text]) AS is_terminal,
    GREATEST(0::numeric, EXTRACT(epoch FROM now() - d.created_at))::bigint AS age_seconds,
    GREATEST(0::numeric, floor(EXTRACT(epoch FROM now() - d.created_at) / 3600::numeric))::integer AS age_hours,
    sh.client_id,
    sh.client_id AS shipment_client_id,
    mc.supplier_participant_profile_id::text AS partner_id,
    mc.supplier_participant_profile_id::text AS participant_id,
    mc.supplier_participant_profile_id::text AS supplier_participant_profile_id
   FROM public.marketplace_disputes d
     LEFT JOIN public.organizations o_open ON o_open.id = d.opened_by_organization_id
     LEFT JOIN public.organizations o_cpty ON o_cpty.id = d.counterparty_organization_id
     LEFT JOIN public.users u_open ON u_open.id = d.opened_by_user_id
     LEFT JOIN public.users u_resv ON u_resv.id = d.resolved_by_user_id
     LEFT JOIN public.marketplace_contracts mc ON mc.id = d.contract_id
     LEFT JOIN public.marketplace_work_packages mwp ON mwp.id = d.work_package_id
     LEFT JOIN public.marketplace_requests mr ON mr.id = d.request_id
     LEFT JOIN LATERAL ( SELECT by_tracking.id, by_tracking.client_id
           FROM public.shipments by_tracking
          WHERE by_tracking.tracking_number = NULLIF(d.metadata ->> 'shipment_ref'::text, ''::text) AND by_tracking.organization_id = COALESCE(mc.requester_organization_id, mwp.requester_organization_id, mr.requester_organization_id, d.counterparty_organization_id)
        UNION
         SELECT by_reference.id, by_reference.client_id
           FROM public.shipments by_reference
          WHERE by_reference.client_reference_number = NULLIF(d.metadata ->> 'shipment_ref'::text, ''::text) AND by_reference.organization_id = COALESCE(mc.requester_organization_id, mwp.requester_organization_id, mr.requester_organization_id, d.counterparty_organization_id)
        UNION
         SELECT by_id.id, by_id.client_id
           FROM public.shipments by_id
          WHERE by_id.id = CASE WHEN NULLIF(d.metadata ->> 'shipment_ref'::text, ''::text) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text THEN NULLIF(d.metadata ->> 'shipment_ref'::text, ''::text)::uuid ELSE NULL::uuid END AND by_id.organization_id = COALESCE(mc.requester_organization_id, mwp.requester_organization_id, mr.requester_organization_id, d.counterparty_organization_id)) sh ON true;

-- ui_rpc_executor owns this function. Replacing it needs that role's rights for one statement.
DO $grant$
BEGIN
  EXECUTE format('GRANT ui_rpc_executor TO %I WITH INHERIT TRUE, SET FALSE', current_user);
END;
$grant$;

CREATE OR REPLACE FUNCTION public.ui_list_resource_v1(p_resource text, p_filters jsonb DEFAULT '{}'::jsonb, p_limit integer DEFAULT 50, p_offset integer DEFAULT 0, p_sort jsonb DEFAULT NULL::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
 SET row_security TO 'on'
AS $function$
DECLARE
  v_scope_type TEXT := public.current_user_scope_type();
  v_scope_id UUID := public.current_user_scope_id();
  v_registry JSONB := public.ui_rpc_registry_v1(v_scope_type, v_scope_id);
  v_pagination JSONB := public.resolve_settings_merged('ui_pagination', v_scope_type, v_scope_id);
  v_max_page_size INT := 200;
  v_resource JSONB;
  v_relation TEXT;
  v_schema TEXT;
  v_table TEXT;
  v_id_column TEXT;
  v_capability TEXT;
  v_select_cols TEXT;
  v_projection_keys TEXT[];
  v_sort_col TEXT;
  v_sort_dir TEXT;
  v_sort_key TEXT;
  v_sort_dir_input TEXT;
  v_group_key TEXT;
  v_group_sort TEXT;
  v_order_sql TEXT;
  v_where TEXT := 'TRUE';
  v_scope_where TEXT;
  v_filter_sql TEXT;
  v_base_filter_sql TEXT;
  v_relkind CHAR;
  v_rls_enabled BOOLEAN;
  v_reloptions TEXT[];
  v_view_security_invoker BOOLEAN := FALSE;
  v_sql TEXT;
  v_items JSONB := '[]'::jsonb;
  v_total BIGINT := 0;
  v_total_strategy TEXT := 'exact';
  v_total_is_estimate BOOLEAN := FALSE;
  v_estimate_filtered_totals BOOLEAN := TRUE;
  v_has_caller_filters BOOLEAN := FALSE;
  v_explain JSONB;
  v_limit INT;
  v_page_rows BIGINT;
BEGIN
  IF v_pagination IS NOT NULL THEN
    v_max_page_size := COALESCE((v_pagination->>'max_page_size')::int, v_max_page_size);
  END IF;
  v_max_page_size := LEAST(GREATEST(v_max_page_size, 1), 1000);

  IF p_resource IS NULL OR btrim(p_resource) = '' THEN
    RAISE EXCEPTION 'ui_list_resource_v1 requires resource key';
  END IF;

  SELECT value
    INTO v_resource
    FROM jsonb_array_elements(v_registry->'resources') AS value
   WHERE value->>'key' = p_resource
   LIMIT 1;

  IF v_resource IS NULL THEN
    RAISE EXCEPTION 'ui_list_resource_v1 unknown resource %', p_resource;
  END IF;

  PERFORM public.ui_assert_resource_read_scope_v1(v_resource, v_scope_type, v_scope_id);
  v_relation := COALESCE(NULLIF(btrim(v_resource->>'read_relation'), ''), v_resource->>'relation');
  v_id_column := COALESCE(v_resource->>'id_column', 'id');
  v_capability := v_resource->>'capability_read';
  v_total_strategy := lower(COALESCE(NULLIF(v_resource->>'total_strategy', ''), v_total_strategy));
  IF v_total_strategy NOT IN ('exact', 'estimate', 'capped') THEN
    v_total_strategy := 'exact';
  END IF;
  v_estimate_filtered_totals := CASE lower(COALESCE(v_resource->>'estimate_filtered_totals', 'true'))
    WHEN 'false' THEN FALSE
    WHEN '0' THEN FALSE
    WHEN 'no' THEN FALSE
    WHEN 'off' THEN FALSE
    ELSE TRUE
  END;
  v_has_caller_filters := COALESCE(jsonb_typeof(p_filters) = 'object' AND p_filters <> '{}'::jsonb, FALSE);

  IF v_relation IS NULL OR btrim(v_relation) = '' THEN
    RAISE EXCEPTION 'ui_get_resource_v1 resource missing relation';
  END IF;
  v_sort_col := COALESCE(v_resource#>>ARRAY['default_sort', 'column'], v_id_column);
  v_sort_dir := COALESCE(NULLIF(lower(v_resource#>>ARRAY['default_sort', 'direction']), ''), 'desc');

  IF v_capability IS NOT NULL THEN
    PERFORM public.assert_capability_v1(v_capability, v_scope_type, v_scope_id);
  END IF;

  v_schema := split_part(v_relation, '.', 1);
  v_table := split_part(v_relation, '.', 2);
  IF v_table IS NULL OR v_table = '' THEN
    v_schema := 'public';
    v_table := v_relation;
  END IF;

  IF to_regclass(format('%I.%I', v_schema, v_table)) IS NULL THEN
    RAISE EXCEPTION 'ui_list_resource_v1 relation not found: %', v_relation;
  END IF;

  SELECT c.relkind, c.relrowsecurity, c.reloptions
    INTO v_relkind, v_rls_enabled, v_reloptions
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = v_schema
     AND c.relname = v_table;

  IF v_relkind IN ('r', 'p') THEN
    IF v_rls_enabled IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'ui_list_resource_v1 relation missing RLS: %', v_relation;
    END IF;
  ELSIF v_relkind = 'v' THEN
    v_view_security_invoker := EXISTS(SELECT 1 FROM pg_options_to_table(v_reloptions) opt
      WHERE lower(opt.option_name)='security_invoker' AND opt.option_value::boolean);
    IF v_view_security_invoker IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'ui_list_resource_v1 view missing security_invoker: %', v_relation;
    END IF;
  ELSE
    RAISE EXCEPTION 'ui_list_resource_v1 relation not allowed: %', v_relation;
  END IF;

  v_scope_where := public.ui_resource_scope_predicate_v1(
    v_resource, to_regclass(format('%I.%I', v_schema, v_table)), v_scope_type, v_scope_id, NULL
  );
  v_where := v_where || ' AND (' || v_scope_where || ')';

  v_projection_keys := public.ui_read_projection_columns_v1(
    v_resource, to_regclass(format('%I.%I', v_schema, v_table))
  );
  SELECT string_agg(format('%I', column_name), ', ' ORDER BY ordinal)
    INTO v_select_cols
    FROM unnest(v_projection_keys) WITH ORDINALITY AS columns(column_name, ordinal);

  IF jsonb_typeof(v_resource->'base_filter') = 'object' THEN
    v_base_filter_sql := public.ui_filter_tree_sql_v1(
      v_resource->'base_filter',
      COALESCE(v_resource->'filters', '[]'::jsonb)
    );
    IF v_base_filter_sql IS NOT NULL AND btrim(v_base_filter_sql) <> '' THEN
      v_where := v_where || ' AND ' || v_base_filter_sql;
    END IF;
  END IF;

  IF jsonb_typeof(p_sort) = 'object' THEN
    v_sort_key := NULLIF(p_sort->>'key', '');
    v_sort_dir_input := lower(NULLIF(p_sort->>'direction', ''));
    IF v_sort_key IS NOT NULL AND v_sort_key = ANY(v_projection_keys) THEN
      v_sort_col := v_sort_key;
      IF v_sort_dir_input IN ('asc', 'desc') THEN
        v_sort_dir := v_sort_dir_input;
      END IF;
    END IF;
  END IF;

  v_order_sql := format('%I %s', v_sort_col, CASE WHEN v_sort_dir = 'asc' THEN 'ASC' ELSE 'DESC' END);
  v_group_key := NULLIF(p_sort->>'group_key', '');
  IF v_group_key IS NOT NULL THEN
    IF NOT COALESCE(v_group_key = ANY(v_projection_keys), FALSE)
       OR NOT COALESCE((v_resource#>'{task_controls,group_columns}') ? v_group_key, FALSE) THEN
      RAISE EXCEPTION 'ui_list_resource_v1 unconfigured group column %', v_group_key;
    END IF;
    v_group_sort := COALESCE(NULLIF(v_resource#>>ARRAY['task_controls','group_sort_columns',v_group_key], ''), v_group_key);
    IF NOT COALESCE(v_group_sort = ANY(v_projection_keys), FALSE) THEN
      RAISE EXCEPTION 'ui_list_resource_v1 invalid configured group sort column %', v_group_sort;
    END IF;
    v_order_sql := format('%I ASC, ', v_group_sort) || v_order_sql;
  END IF;

  v_filter_sql := public.ui_read_caller_filter_sql_v1(
    p_filters,
    COALESCE(v_resource->'filters', '[]'::jsonb),
    v_projection_keys
  );
  IF v_filter_sql IS NOT NULL AND btrim(v_filter_sql) <> '' THEN
    v_where := v_where || ' AND ' || v_filter_sql;
  END IF;

  IF v_total_strategy = 'estimate'
     AND v_has_caller_filters
     AND v_estimate_filtered_totals IS DISTINCT FROM TRUE THEN
    v_total_strategy := 'exact';
  END IF;

  v_limit := LEAST(GREATEST(p_limit, 1), v_max_page_size);
  IF v_relkind = 'v' THEN
    -- Directory views compute labels and totals for each row. Choose the page by id first, so only
    -- its rows are computed. Both steps apply the view, its row policies and the same conditions.
    EXECUTE format(
      'WITH page AS MATERIALIZED (SELECT %1$I AS page_id FROM %2$I.%3$I WHERE %4$s ORDER BY %5$s LIMIT %6$s OFFSET %7$s)
       SELECT (SELECT count(*) FROM page), (SELECT COALESCE(jsonb_agg(row_to_json(t)), ''[]''::jsonb) FROM (
         SELECT %8$s FROM %2$I.%3$I WHERE %4$s AND %1$I = ANY (ARRAY(SELECT page_id FROM page)) ORDER BY %5$s
       ) t)',
      v_id_column, v_schema, v_table, v_where, v_order_sql, v_limit, GREATEST(p_offset, 0), v_select_cols
    ) INTO v_page_rows, v_items;
  END IF;
  -- Tables take this path, and so does a view that repeats or omits an id.
  IF v_page_rows IS DISTINCT FROM jsonb_array_length(v_items) THEN
    v_sql := format(
      'SELECT COALESCE(jsonb_agg(row_to_json(t)), ''[]''::jsonb) FROM (SELECT %s FROM %I.%I WHERE %s ORDER BY %s LIMIT %s OFFSET %s) t',
      v_select_cols,
      v_schema,
      v_table,
      v_where,
      v_order_sql,
      v_limit,
      GREATEST(p_offset, 0)
    );
    EXECUTE v_sql INTO v_items;
  END IF;

  IF v_total_strategy <> 'estimate' AND GREATEST(p_offset, 0) = 0 AND jsonb_array_length(v_items) < v_limit THEN
    -- A first page that is not full holds every visible row, so its length is the exact total.
    v_total := jsonb_array_length(v_items);
    v_total_strategy := 'exact';
  ELSIF v_total_strategy = 'capped' THEN
    EXECUTE format(
      'SELECT COUNT(*) FROM (SELECT 1 FROM %I.%I WHERE %s LIMIT $1) visible_rows',
      v_schema, v_table, v_where
    ) INTO v_total USING v_max_page_size + 1;
    v_total_is_estimate := v_total > v_max_page_size;
    v_total_strategy := CASE WHEN v_total_is_estimate THEN 'estimate' ELSE 'exact' END;
  ELSIF v_total_strategy = 'estimate' THEN
    v_sql := format(
      'EXPLAIN (FORMAT JSON) SELECT 1 FROM %I.%I WHERE %s',
      v_schema,
      v_table,
      v_where
    );
    EXECUTE v_sql INTO v_explain;
    v_total := COALESCE(NULLIF((v_explain->0->'Plan'->>'Plan Rows'), '')::bigint, 0);
    v_total_is_estimate := TRUE;
  ELSE
    v_sql := format(
      'SELECT COUNT(*) FROM %I.%I WHERE %s',
      v_schema,
      v_table,
      v_where
    );
    EXECUTE v_sql INTO v_total;
  END IF;

  RETURN jsonb_build_object(
    'resource', p_resource,
    'keys', to_jsonb(v_projection_keys),
    'items', COALESCE(v_items, '[]'::jsonb),
    'limit', v_limit,
    'offset', GREATEST(p_offset, 0),
    'total', COALESCE(v_total, 0),
    'total_strategy', v_total_strategy,
    'total_is_estimate', v_total_is_estimate
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_list_resource_v1(text, jsonb, integer, integer, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ui_list_resource_v1(text, jsonb, integer, integer, jsonb) TO authenticated, service_role;

DO $revoke$
BEGIN
  EXECUTE format('REVOKE ui_rpc_executor FROM %I', current_user);
END;
$revoke$;

-- The executor runs one new function and no longer needs another. Record both in the sealed privilege plan.
REVOKE EXECUTE ON FUNCTION public.marketplace_org_match_v1(uuid) FROM ui_rpc_executor;
DO $receipt$
DECLARE
  prior_seal text;
  prior_before jsonb;
  prior_after jsonb;
  allowed_dependency jsonb := jsonb_build_array(jsonb_build_object(
    'object_kind', 'function', 'object_id', 'public.route_run_stop_totals_v1(uuid)'::regprocedure::oid,
    'privilege', 'EXECUTE', 'column_name', NULL));
  -- Policies now compare the organization themselves, so the executor no longer calls this helper.
  retired_dependency jsonb := jsonb_build_array(jsonb_build_object(
    'object_kind', 'function', 'object_id', 'public.marketplace_org_match_v1(uuid)'::regprocedure::oid,
    'privilege', 'EXECUTE', 'column_name', NULL));
  current_plan jsonb;
  expected_after jsonb;
  digest text;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Route stop totals receipt extension requires the existing receipt owner' USING ERRCODE = '42501';
  END IF;
  prior_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  IF prior_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || digest THEN
    RAISE EXCEPTION 'Marketplace predecessor receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT prior_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT prior_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
    INTO current_plan FROM public.ui_rpc_executor_privilege_plan_v1() AS p;
  SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
    entry->>'privilege', entry->>'column_name') INTO expected_after
  FROM jsonb_array_elements(prior_after || allowed_dependency) AS plan(entry)
  WHERE NOT retired_dependency @> jsonb_build_array(entry);
  IF current_plan IS DISTINCT FROM expected_after THEN
    RAISE EXCEPTION 'Unexpected executor plan after the route stop totals change';
  END IF;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value) VALUES (
    'route_run_stop_totals_extension_v1',
    jsonb_build_object('predecessor_seal', prior_seal, 'plan_before', prior_before,
      'plan_after', prior_after, 'added', allowed_dependency, 'removed', retired_dependency)
  );
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || allowed_dependency) AS plan(entry)
    WHERE NOT retired_dependency @> jsonb_build_array(entry)
  ) WHERE key IN ('plan_before', 'plan_after');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || digest);
END;
$receipt$;

COMMIT;
