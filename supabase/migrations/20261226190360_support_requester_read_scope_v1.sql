-- What a client or sender may read of its support cases and shipment change requests.
-- Before: the row policies let a sender open its client's own request, with the client's private reason, and gave
-- clients and senders every column: staff user ids, internal reasons, tags, workflow metadata and event payloads.
-- After: a sender no longer gets rows its client opened from the Portal (their messages and events follow, because
-- those policies read this table), and for clients and senders the read views leave the staff columns empty.
-- Staff, platform and service callers read exactly what they read before.
-- The prior release keeps working: view columns, order and types are unchanged, and the Portal screens it ships
-- read only fields that stay.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- 1) Rows. Same policy, and a sender does not see what its client asked for itself.
ALTER POLICY support_cases_select ON public.support_cases
  USING (
    (SELECT public.is_platform_user())
    OR ((SELECT public.current_user_scope_type()) = 'tenant'
        AND organization_id = (SELECT public.current_user_org_id()))
    OR ((SELECT public.current_user_scope_type()) = 'client'
        AND client_id IS NOT NULL
        AND client_id = (SELECT public.current_user_client_id()))
    OR ((SELECT public.current_user_scope_type()) = 'sender'
        AND sender_id IS NOT NULL
        AND sender_id = (SELECT public.current_user_sender_id())
        AND requester_channel IS DISTINCT FROM 'portal_client')
  );

-- Tags are the operator's own labels.
ALTER POLICY support_case_tags_select ON public.support_case_tags
  USING (
    (SELECT public.is_platform_user())
    OR ((SELECT public.current_user_scope_type()) = 'tenant'
        AND organization_id = (SELECT public.current_user_org_id()))
  );

-- 2) Columns.
CREATE OR REPLACE FUNCTION public.support_reader_is_requester_v1()
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT COALESCE(public.current_user_scope_type() IN ('client', 'sender') AND NOT public.is_platform_user(), FALSE);
$function$;
REVOKE ALL ON FUNCTION public.support_reader_is_requester_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.support_reader_is_requester_v1() TO authenticated, service_role, ui_rpc_executor;

-- The request itself: what was asked, on which shipment, and the outcome. The words written with it, and the reason
-- of a rejection, are only for the client and sender when one of them asked; never those of the recipient.
CREATE OR REPLACE FUNCTION public.support_case_requester_metadata_v1(p_metadata jsonb, p_requester_channel text)
 RETURNS jsonb
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT jsonb_strip_nulls(jsonb_build_object(
           'tracking_number', p_metadata->'tracking_number',
           'client_reference_number', p_metadata->'client_reference_number',
           'request_type', p_metadata->'request_type',
           'request_outcome', p_metadata->'request_outcome',
           'change_summary', p_metadata->'change_summary',
           'changed_fields', p_metadata->'changed_fields',
           'before_snapshot', p_metadata->'before_snapshot',
           'requested_snapshot', CASE
             WHEN own.asked OR jsonb_typeof(p_metadata->'requested_snapshot') IS DISTINCT FROM 'object' THEN p_metadata->'requested_snapshot'
             ELSE (p_metadata->'requested_snapshot') - 'notes' END,
           'current_snapshot', p_metadata->'current_snapshot',
           'notes', CASE WHEN own.asked THEN p_metadata->'notes' END,
           'review_reason', CASE WHEN own.asked AND p_metadata->>'request_outcome' = 'rejected' THEN p_metadata->'review_reason' END
         ))
    FROM (SELECT COALESCE(p_requester_channel IN ('portal_client', 'portal_sender'), FALSE) AS asked) own;
$function$;
REVOKE ALL ON FUNCTION public.support_case_requester_metadata_v1(jsonb, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.support_case_requester_metadata_v1(jsonb, text) TO authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE VIEW public.support_cases_read_v1 WITH (security_invoker = true) AS
SELECT t.id,
       t.organization_id,
       t.client_id,
       t.sender_id,
       t.resource_type,
       t.resource_id,
       t.status,
       CASE WHEN viewer.is_requester AND t.status_reason NOT IN ('applied', 'rejected', 'apply_failed_pending_review') THEN NULL ELSE t.status_reason END AS status_reason,
       t.priority,
       CASE WHEN viewer.is_requester THEN NULL ELSE t.assigned_to END AS assigned_to,
       CASE WHEN viewer.is_requester THEN NULL ELSE t.assigned_at END AS assigned_at,
       t.sla_minutes,
       t.sla_due_at,
       t.opened_at,
       t.resolved_at,
       t.closed_at,
       CASE WHEN viewer.is_requester THEN NULL ELSE t.idempotency_key END AS idempotency_key,
       t.version,
       CASE WHEN viewer.is_requester THEN public.support_case_requester_metadata_v1(t.metadata, t.requester_channel) ELSE t.metadata END AS metadata,
       t.created_at,
       t.updated_at,
       t.request_source,
       t.request_type_key,
       t.request_outcome,
       t.requester_channel,
       t.tracking_number,
       t.shipment_status_snapshot,
       t.change_summary,
       t.changed_fields,
       t.subject,
       t.channel,
       CASE WHEN viewer.is_requester THEN ARRAY[]::text[] ELSE t.tags END AS tags
  FROM public.support_cases t
 CROSS JOIN (SELECT public.support_reader_is_requester_v1() AS is_requester OFFSET 0) viewer;
REVOKE ALL ON public.support_cases_read_v1 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.support_cases_read_v1 TO authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE VIEW public.support_messages_read_v1 WITH (security_invoker = true) AS
SELECT t.id,
       t.support_case_id,
       t.organization_id,
       t.direction,
       t.channel,
       CASE WHEN viewer.is_requester AND t.actor_user_id IS DISTINCT FROM (SELECT auth.uid()) THEN NULL ELSE t.actor_user_id END AS actor_user_id,
       CASE WHEN viewer.is_requester THEN NULL ELSE t.actor_system END AS actor_system,
       t.body,
       t.artifact_id,
       CASE WHEN viewer.is_requester THEN '{}'::jsonb ELSE t.metadata END AS metadata,
       t.created_at
  FROM public.support_messages t
 CROSS JOIN (SELECT public.support_reader_is_requester_v1() AS is_requester OFFSET 0) viewer;
REVOKE ALL ON public.support_messages_read_v1 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.support_messages_read_v1 TO authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE VIEW public.support_case_events_read_v1 WITH (security_invoker = true) AS
SELECT t.id,
       t.support_case_id,
       t.organization_id,
       t.event_type,
       t.from_status,
       t.to_status,
       CASE WHEN viewer.is_requester AND t.actor_user_id IS DISTINCT FROM (SELECT auth.uid()) THEN NULL ELSE t.actor_user_id END AS actor_user_id,
       CASE WHEN viewer.is_requester THEN NULL ELSE t.actor_system END AS actor_system,
       CASE WHEN viewer.is_requester THEN '{}'::jsonb ELSE t.payload END AS payload,
       CASE WHEN viewer.is_requester THEN NULL ELSE t.idempotency_key END AS idempotency_key,
       t.case_version,
       CASE WHEN viewer.is_requester THEN NULL ELSE t.decision_log_id END AS decision_log_id,
       CASE WHEN viewer.is_requester THEN NULL ELSE t.settings_resolution_id END AS settings_resolution_id,
       t.created_at
  FROM public.support_case_events t
 CROSS JOIN (SELECT public.support_reader_is_requester_v1() AS is_requester OFFSET 0) viewer;
REVOKE ALL ON public.support_case_events_read_v1 FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.support_case_events_read_v1 TO authenticated, service_role, ui_rpc_executor;

-- 3) Every existing way in reads the views above.
CREATE OR REPLACE VIEW api.support_cases WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    client_id,
    sender_id,
    resource_type,
    resource_id,
    status,
    status_reason,
    priority,
    assigned_to,
    assigned_at,
    sla_minutes,
    sla_due_at,
    opened_at,
    resolved_at,
    closed_at,
    idempotency_key,
    version,
    metadata,
    created_at,
    updated_at,
    request_source,
    request_type_key,
    request_outcome,
    requester_channel,
    tracking_number,
    shipment_status_snapshot,
    change_summary,
    changed_fields,
    subject,
    channel,
    tags
   FROM public.support_cases_read_v1;

CREATE OR REPLACE VIEW api.support_messages WITH (security_invoker = true) AS
 SELECT id,
    support_case_id,
    organization_id,
    direction,
    channel,
    actor_user_id,
    actor_system,
    body,
    artifact_id,
    metadata,
    created_at
   FROM public.support_messages_read_v1;

CREATE OR REPLACE VIEW api.support_case_events WITH (security_invoker = true) AS
 SELECT id,
    support_case_id,
    organization_id,
    event_type,
    from_status,
    to_status,
    actor_user_id,
    actor_system,
    payload,
    idempotency_key,
    case_version,
    decision_log_id,
    settings_resolution_id,
    created_at
   FROM public.support_case_events_read_v1;

CREATE OR REPLACE VIEW public.console_support_cases_read_v1 WITH (security_invoker = true) AS
 SELECT id,
    organization_id,
    client_id,
    sender_id,
    resource_type,
    resource_id,
    status,
    status_reason,
    priority,
    assigned_to,
    assigned_at,
    sla_minutes,
    sla_due_at,
    opened_at,
    resolved_at,
    closed_at,
    idempotency_key,
    version,
    console_v2_project_json_v1(metadata, '{"review_task": {"task_id": true}, "change_summary": true, "changed_fields": "displayed", "request_source": true, "before_snapshot": "displayed", "request_outcome": true, "tracking_number": true, "current_snapshot": "displayed", "request_type_key": true, "requester_channel": true, "requested_snapshot": "displayed", "shipment_status_snapshot": "displayed"}'::jsonb) AS metadata,
    created_at,
    updated_at,
    request_source,
    request_type_key,
    request_outcome,
    requester_channel,
    tracking_number,
    shipment_status_snapshot,
    change_summary,
    changed_fields,
    subject,
    channel,
    tags
   FROM public.support_cases_read_v1;

CREATE OR REPLACE VIEW public.v_support_case_directory WITH (security_invoker = true) AS
 SELECT sc.id,
    sc.organization_id,
    sc.client_id,
    sc.sender_id,
    sc.resource_type,
    sc.resource_id,
        CASE
            WHEN sc.resource_type = 'recipient'::text THEN sc.resource_id
            ELSE NULL::uuid
        END AS recipient_id,
        CASE
            WHEN sc.resource_type = 'shipment'::text THEN sc.resource_id
            ELSE NULL::uuid
        END AS related_shipment_id,
    sc.status,
    sc.status_reason,
    sc.priority,
    sc.subject,
    sc.channel,
    sc.tags,
    sc.assigned_to,
    sc.assigned_at,
    sc.sla_minutes,
    sc.sla_due_at,
    sc.opened_at,
    sc.resolved_at,
    sc.closed_at,
    sc.idempotency_key,
    sc.version,
    sc.metadata,
    sc.created_at,
    sc.updated_at,
    c.name AS client_label,
    c.slug AS client_slug,
    s.name AS sender_label,
    s.brand_name AS sender_brand_label,
        CASE
            WHEN sc.resource_type = 'recipient'::text THEN r.name
            ELSE NULL::text
        END AS recipient_label,
        CASE
            WHEN sc.resource_type = 'recipient'::text THEN r.phone_number
            ELSE NULL::text
        END AS recipient_phone,
        CASE
            WHEN sc.resource_type = 'shipment'::text THEN sh.tracking_number
            ELSE NULL::text
        END AS shipment_tracking_number,
    u.full_name AS assignee_label,
    vss.last_message_at,
    vss.message_count,
    vss.sla_breached,
    GREATEST(0::numeric, EXTRACT(epoch FROM now() - COALESCE(sc.opened_at, sc.created_at)))::bigint AS age_seconds,
    GREATEST(0::numeric, floor(EXTRACT(epoch FROM now() - COALESCE(sc.opened_at, sc.created_at)) / 3600.0))::bigint AS age_hours,
    sc.status = ANY (ARRAY['open'::text, 'in_progress'::text]) AS is_open,
    sc.status = ANY (ARRAY['resolved'::text, 'closed'::text, 'canceled'::text]) AS is_terminal,
        CASE
            WHEN (sc.status = ANY (ARRAY['resolved'::text, 'closed'::text, 'canceled'::text])) AND sc.status_reason IS NOT NULL AND btrim(sc.status_reason) <> ''::text THEN sc.status_reason
            WHEN sc.status = ANY (ARRAY['resolved'::text, 'closed'::text, 'canceled'::text]) THEN sc.status
            ELSE NULL::text
        END AS resolution_label
   FROM public.support_cases_read_v1 sc
     LEFT JOIN v_support_case_summary vss ON vss.id = sc.id
     LEFT JOIN clients c ON c.id = sc.client_id
     LEFT JOIN senders s ON s.id = sc.sender_id
     LEFT JOIN users u ON u.id = sc.assigned_to
     LEFT JOIN recipients r ON r.id = sc.resource_id AND sc.resource_type = 'recipient'::text
     LEFT JOIN shipments sh ON sh.id = sc.resource_id AND sc.resource_type = 'shipment'::text;

CREATE OR REPLACE VIEW public.v_support_message_directory WITH (security_invoker = true) AS
 SELECT sm.id,
    sm.support_case_id,
    sm.organization_id,
    sm.direction,
    sm.channel,
    sm.actor_user_id,
    sm.actor_system,
    sm.body,
    sm.artifact_id,
    sm.metadata,
    sm.created_at,
    sm.created_at AS sent_at,
    sm.actor_user_id AS author_user_id,
        CASE
            WHEN sm.direction = 'outbound'::text AND sm.actor_user_id IS NOT NULL THEN 'operator'::text
            WHEN sm.direction = 'inbound'::text THEN 'customer'::text
            WHEN sm.direction = 'internal'::text THEN 'system'::text
            WHEN sm.actor_user_id IS NULL AND sm.actor_system IS NOT NULL THEN 'system'::text
            ELSE 'system'::text
        END AS author_role,
    COALESCE(u.full_name, sm.actor_system, 'system'::text) AS author_label,
    sm.artifact_id IS NOT NULL AS has_artifact
   FROM public.support_messages_read_v1 sm
     LEFT JOIN users u ON u.id = sm.actor_user_id;

-- 4) The shared list reader uses them for change requests and case events too.
DO $registry$
DECLARE
  v_row RECORD;
  v_next jsonb;
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.value, COALESCE(sv.schema_version, 1) AS schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE s.category = 'ui_read_registry'
       AND jsonb_typeof(sv.value->'resources') = 'array'
     ORDER BY s.scope_type, s.scope_id
  LOOP
    SELECT jsonb_agg(CASE
             WHEN item->>'key' = 'customer_shipment_changes' AND item->>'relation' = 'public.support_cases'
               THEN item || '{"read_relation":"public.support_cases_read_v1"}'::jsonb
             WHEN item->>'key' = 'support_case_events' AND item->>'relation' = 'public.support_case_events'
               THEN item || '{"read_relation":"public.support_case_events_read_v1"}'::jsonb
             ELSE item END ORDER BY ordinal)
      INTO v_next
      FROM jsonb_array_elements(v_row.value->'resources') WITH ORDINALITY AS entry(item, ordinal);
    IF v_next IS DISTINCT FROM v_row.value->'resources' THEN
      PERFORM public.upsert_settings_value_v1(
        'ui_read_registry', v_row.scope_type, v_row.scope_id, jsonb_set(v_row.value, '{resources}', v_next),
        'migration:20261226190360_support_requester_read_scope_v1.sql', v_row.schema_version,
        'Read change requests and case events through the views that hide staff details from clients and senders'
      );
    END IF;
  END LOOP;
END;
$registry$;

DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';

-- 5) Record what the shared reader gained in the sealed privilege receipt, and stop on any other change.
DO $receipt$
DECLARE
  v_seal text;
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_added jsonb;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  v_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';

  SELECT jsonb_agg(jsonb_build_object('object_kind', kind, 'object_id', id, 'privilege', privilege, 'column_name', NULL)) INTO v_added
    FROM (
      SELECT 'function' AS kind, signature::regprocedure::oid AS id, 'EXECUTE' AS privilege
        FROM unnest(ARRAY['public.support_reader_is_requester_v1()', 'public.support_case_requester_metadata_v1(jsonb,text)']) signature
      UNION ALL
      SELECT 'relation', name::regclass::oid, 'SELECT'
        FROM unnest(ARRAY['public.support_cases_read_v1', 'public.support_messages_read_v1', 'public.support_case_events_read_v1']) name
    ) added;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('support_requester_read_scope_v1', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for the support reads';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
