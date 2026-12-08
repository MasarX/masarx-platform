BEGIN;
SET LOCAL lock_timeout = '30s';

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, sort_order, is_default, status)
SELECT ld.id, 'fieldops_hub_pickup_code_reissue', 'FieldOps hub pickup code reissue',
  'Manual pickup code issuance, replacement and recovery decisions.', 9310, FALSE, 'active'
FROM public.lookup_definitions ld
WHERE ld.category = 'decision_category'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

-- Callers hold the shipment lock before recording intake or replacing a challenge.
-- The shared JSON renderer resolves its recursive calls and path helper in public.
CREATE OR REPLACE FUNCTION public.fieldops_hub_pickup_enqueue_v2(
  p_shipment public.shipments, p_branch uuid, p_scan uuid, p_issue_allowed boolean, p_replace boolean
)
RETURNS boolean LANGUAGE plpgsql SET search_path TO pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_previous public.fieldops_hub_pickups%ROWTYPE;
  v_policy jsonb;
  v_settings_version_id uuid;
  v_pickup_sends bigint;
  v_actor_sends bigint;
  v_actor uuid := auth.uid();
  v_operation public.operation_templates%ROWTYPE;
  v_recipient public.recipients%ROWTYPE;
  v_key bytea;
  v_phone text;
  v_phone_binding bytea;
  v_template_context jsonb;
  v_body jsonb;
  v_job uuid;
  v_challenge_id uuid;
  v_verifier bytea;
  v_code text;
  v_reason text;
  v_now timestamptz := clock_timestamp();
  v_marker constant text := '__FIELDOPS_HUB_PICKUP_CODE__';
BEGIN
  SELECT * INTO v_previous FROM public.fieldops_hub_pickups h
  WHERE (h.shipment_id, h.client_id) = (p_shipment.id, p_shipment.client_id) FOR UPDATE;
  IF v_previous.released_at IS NOT NULL THEN RETURN false; END IF;

  SELECT r.* INTO v_recipient FROM public.recipients r
  WHERE (r.organization_id, r.client_id, r.id) =
    (p_shipment.organization_id, p_shipment.client_id, p_shipment.recipient_id);
  IF NOT p_issue_allowed THEN
    IF v_previous.branch_id = p_branch AND v_previous.recipient_id IS NOT DISTINCT FROM v_recipient.id THEN
      RETURN false;
    END IF;
    v_reason := 'intake_actor_not_authorized';
  ELSE
    v_phone := public.normalize_phone_number(v_recipient.phone_number);
    SELECT decode(decrypted_secret, 'hex') INTO STRICT v_key
    FROM vault.decrypted_secrets WHERE name = 'fieldops_hub_pickup_v1';
    v_phone_binding := extensions.hmac(convert_to(v_phone, 'UTF8'), v_key, 'sha256');

    IF v_phone IS NULL THEN v_reason := 'recipient_phone_invalid'; END IF;
    -- A new intake after issuance uses the same bounded desk action as any other replacement.
    IF NOT p_replace AND v_previous.challenge_id IS NOT NULL THEN
      IF v_previous.branch_id = p_branch AND v_previous.recipient_id = v_recipient.id
        AND v_previous.phone_binding = v_phone_binding THEN
        RETURN v_previous.outbound_call_id IS NOT NULL;
      END IF;
      v_reason := COALESCE(v_reason, 'code_reissue_required');
    END IF;

    SELECT policy.value, policy.settings_version_id INTO v_policy, v_settings_version_id
    FROM public.resolve_settings_row_from_context('hub_pickup_verification_policy',
      jsonb_build_object('organization_id', p_shipment.organization_id)) policy;
    IF v_reason IS NULL AND (v_settings_version_id IS NULL OR (p_replace AND NOT
      (v_policy ?& ARRAY['manual_send_window_seconds', 'manual_sends_per_pickup', 'manual_sends_per_actor']))) THEN
      v_reason := 'policy_unavailable';
    END IF;

    IF p_replace AND v_reason IS NULL THEN
      -- The pickup lock protects this row; the actor lock serializes sends across pickups.
      PERFORM pg_advisory_xact_lock(hashtextextended('hub_pickup_manual_send:' || p_shipment.organization_id || ':' || v_actor, 0));
      SELECT count(*) FILTER (WHERE d.resource_id = v_previous.id),
        count(*) FILTER (WHERE d.decision_inputs->>'actor_user_id' = v_actor::text)
      INTO v_pickup_sends, v_actor_sends
      FROM public.decision_log d
      WHERE d.organization_id = p_shipment.organization_id AND d.decision_category = 'fieldops_hub_pickup_code_reissue'
        AND d.decision_outcome = 'queued'
        AND d.timestamp > statement_timestamp() - make_interval(secs => (v_policy->>'manual_send_window_seconds')::int);

      IF v_pickup_sends >= (v_policy->>'manual_sends_per_pickup')::int THEN
        RAISE EXCEPTION 'hub_pickup_send_limit_per_pickup' USING ERRCODE = 'PT429';
      END IF;
      IF v_actor_sends >= (v_policy->>'manual_sends_per_actor')::int THEN
        RAISE EXCEPTION 'hub_pickup_send_limit_per_actor' USING ERRCODE = 'PT429';
      END IF;
    END IF;

    IF v_reason IS NULL THEN
      SELECT ot.* INTO v_operation FROM public.operation_templates ot
      JOIN public.providers p ON p.id = ot.provider_id
      WHERE p.organization_id = p_shipment.organization_id AND p.provider_type = 'comms' AND p.enabled
        AND ot.call_type = 'comms_sms' AND ot.method = 'POST' AND ot.url_template LIKE 'https://%'
        AND public.outbound_url_allowed_v1(ot.url_template, NULL)
      ORDER BY p.priority_rank DESC NULLS LAST, ot.updated_at DESC, ot.id
      LIMIT 1;
      IF NOT FOUND THEN v_reason := 'provider_unavailable'; END IF;
    END IF;

    IF v_reason IS NULL THEN
      v_template_context := jsonb_build_object('recipient_phone', v_recipient.phone_number,
        'tracking_number', p_shipment.tracking_number, 'shipment_id', p_shipment.id, 'message_text',
        replace(v_policy->>('message_' || v_recipient.preferred_language), '{{code}}', v_marker));
      v_body := public.render_template(v_operation.body_template, v_template_context);
      IF jsonb_typeof(v_body) IS DISTINCT FROM 'object' OR strpos(v_body::text, v_marker) = 0
        OR strpos(v_body::text, v_recipient.phone_number) = 0 THEN
        v_reason := 'message_unavailable';
      END IF;
    END IF;

    IF v_reason IS NULL THEN
      -- A replacement must reject the previous code even if generation collides.
      LOOP
        v_challenge_id := gen_random_uuid();
        v_code := public.fieldops_hub_pickup_code_v1(v_key, p_shipment.organization_id, v_challenge_id);
        EXIT WHEN v_previous.verifier IS NULL OR v_previous.verifier IS DISTINCT FROM public.fieldops_hub_pickup_verifier_v1(
          v_key, p_shipment.organization_id, v_previous.challenge_id, v_code);
      END LOOP;
      v_verifier := public.fieldops_hub_pickup_verifier_v1(v_key, p_shipment.organization_id, v_challenge_id, v_code);
      INSERT INTO public.outbound_calls (call_type, target_type, target_id, method, url, headers, body, status,
        correlation_id, shipment_id, context)
      VALUES ('comms_sms', 'provider', v_operation.provider_id, 'POST', v_operation.url_template,
        COALESCE(public.render_template(v_operation.headers_template, v_template_context - 'message_text'), '{}'::jsonb),
        v_body, 'pending_edge', v_challenge_id, p_shipment.id, jsonb_build_object('source', 'fieldops_hub_pickup',
          'organization_id', p_shipment.organization_id, 'client_id', p_shipment.client_id, 'recipient_id', v_recipient.id,
          'operation_template_id', v_operation.id, 'settings_version_id', v_settings_version_id))
      RETURNING id INTO v_job;
    END IF;
  END IF;

  INSERT INTO public.fieldops_hub_pickups (organization_id, client_id, shipment_id, recipient_id, branch_id,
    intake_scan_id, outbound_call_id, issue_reason, challenge_id, verifier, phone_binding,
    settings_version_id, expires_at, attempt_limit)
  VALUES (p_shipment.organization_id, p_shipment.client_id, p_shipment.id, v_recipient.id, p_branch,
    p_scan, v_job, v_reason, v_challenge_id, v_verifier, v_phone_binding, v_settings_version_id,
    v_now + make_interval(secs => (v_policy->>'ttl_seconds')::int), (v_policy->>'attempt_limit')::smallint)
  ON CONFLICT (shipment_id, client_id) DO UPDATE
  SET recipient_id = EXCLUDED.recipient_id, branch_id = EXCLUDED.branch_id, intake_scan_id = EXCLUDED.intake_scan_id,
      outbound_call_id = EXCLUDED.outbound_call_id, issue_reason = EXCLUDED.issue_reason,
      challenge_id = COALESCE(EXCLUDED.challenge_id, v_previous.challenge_id),
      verifier = COALESCE(EXCLUDED.verifier, v_previous.verifier), phone_binding = EXCLUDED.phone_binding,
      settings_version_id = EXCLUDED.settings_version_id, expires_at = EXCLUDED.expires_at,
      attempt_limit = COALESCE(v_previous.attempt_limit, EXCLUDED.attempt_limit);

  IF v_job IS NOT NULL THEN PERFORM public.try_post_inline_outbound_wake_v1(); END IF;
  RETURN v_job IS NOT NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_enqueue_v2(public.shipments, uuid, uuid, boolean, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_enqueue_v2(public.shipments, uuid, uuid, boolean, boolean) TO postgres;

CREATE OR REPLACE FUNCTION public.fieldops_hub_pickup_enqueue_v1(p_shipment public.shipments, p_branch uuid, p_scan uuid)
RETURNS boolean LANGUAGE sql SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT public.fieldops_hub_pickup_enqueue_v2(p_shipment, p_branch, p_scan, true, false);
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_enqueue_v1(public.shipments, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_enqueue_v1(public.shipments, uuid, uuid) TO postgres;

CREATE OR REPLACE FUNCTION public.fieldops_hub_pickup_issue_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_shipment public.shipments%ROWTYPE;
BEGIN
  SELECT s.* INTO v_shipment FROM public.shipments s
   WHERE (s.organization_id, s.client_id, s.id) = (NEW.organization_id, NEW.client_id, NEW.shipment_id)
     AND s.metadata #>> '{return_to_branch,scan_event_id}' = NEW.id::text
   FOR UPDATE;
  IF FOUND AND public.fieldops_hub_pickup_ready_v1(v_shipment, NEW.branch_id) THEN
    IF NEW.actor_user_id IS NOT DISTINCT FROM auth.uid() AND EXISTS (
      SELECT 1 FROM public.fieldops_hub_pickup_branches_v1(NEW.organization_id, 'hub_pickup.release', auth.uid()) AS branch(id)
      WHERE branch.id = NEW.branch_id
    ) THEN
      PERFORM public.fieldops_hub_pickup_enqueue_v1(v_shipment, NEW.branch_id, NEW.id);
    ELSE
      PERFORM public.fieldops_hub_pickup_enqueue_v2(v_shipment, NEW.branch_id, NEW.id,
        p_issue_allowed := false, p_replace := false);
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_issue_v1() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_issue_v1() TO postgres;

CREATE FUNCTION public.fieldops_hub_pickup_intake_issue_v1(p_shipment uuid, p_client uuid, p_branch uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT h.issue_reason
  FROM public.fieldops_hub_pickups h
  JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) = (h.shipment_id, h.client_id, h.organization_id)
  WHERE (h.shipment_id, h.client_id, h.branch_id) = (p_shipment, p_client, p_branch)
    AND h.organization_id = public.current_user_org_id()
    AND public.current_user_scope_type() = 'tenant'
    AND public.user_has_resource_capability_v1('shipments', 'read')
    AND h.released_at IS NULL AND public.fieldops_hub_pickup_ready_v1(s, h.branch_id);
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_intake_issue_v1(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_intake_issue_v1(uuid, uuid, uuid)
  TO authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE VIEW api.return_to_branch_shipments_v1
WITH (security_invoker = true) AS
SELECT q.*, public.fieldops_hub_pickup_intake_issue_v1(q.shipment_id, q.client_id, q.branch_id) AS hub_pickup_intake_issue
FROM public.return_to_branch_shipments_v1 q;

REVOKE ALL ON api.return_to_branch_shipments_v1 FROM PUBLIC, anon, authenticated;
GRANT SELECT ON api.return_to_branch_shipments_v1 TO authenticated, service_role;

WITH patched AS (
  SELECT s.scope_type, s.scope_id, sv.schema_version, sv.value,
    jsonb_set(sv.value, '{resources}', COALESCE((
      SELECT jsonb_agg(
        CASE WHEN resource->>'relation' = 'api.return_to_branch_shipments_v1'
          AND jsonb_typeof(resource->'select') = 'array'
          AND NOT (resource->'select' ? 'hub_pickup_intake_issue')
          THEN jsonb_set(resource, '{select}', resource->'select' || '["hub_pickup_intake_issue"]'::jsonb)
          ELSE resource END
        ORDER BY ordinal
      )
      FROM jsonb_array_elements(sv.value->'resources') WITH ORDINALITY AS r(resource, ordinal)
    ), '[]'::jsonb)) AS next_value
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  WHERE s.category = 'ui_read_registry' AND jsonb_typeof(sv.value->'resources') = 'array'
)
SELECT public.upsert_settings_value_v1('ui_read_registry', scope_type, scope_id, next_value,
  'migration:20261208140105_fieldops_hub_pickup_code_reissue_v1.sql', schema_version,
  'Expose the hub pickup intake outcome in the branch queue')
FROM patched WHERE next_value IS DISTINCT FROM value;

CREATE OR REPLACE FUNCTION public.fieldops_hub_pickup_code_issue_v1(
  p_item public.fieldops_hub_pickups, p_status text, p_now timestamptz
)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT CASE
    WHEN (p_item).attempts >= (p_item).attempt_limit THEN 'code_locked'
    WHEN (p_item).issue_reason IS NOT NULL THEN (p_item).issue_reason
    WHEN p_status IS NULL OR p_status = 'permanently_failed' THEN 'dispatch_failed'
    WHEN (p_item).expires_at <= p_now THEN 'code_expired'
  END;
$function$;

CREATE OR REPLACE FUNCTION public.fieldops_hub_pickup_can_reissue_v1(p_issue text, p_status text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT COALESCE(p_issue = 'code_expired' OR (p_issue IS NULL AND p_status = 'completed'), false);
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_code_issue_v1(public.fieldops_hub_pickups, text, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_code_issue_v1(public.fieldops_hub_pickups, text, timestamptz) TO postgres;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_can_reissue_v1(text, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_can_reissue_v1(text, text) TO postgres;

CREATE OR REPLACE FUNCTION public.resolve_fieldops_hub_pickup_v1(
  p_active_role text DEFAULT 'supervisor', p_context jsonb DEFAULT '{}'::jsonb
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_org uuid := public.current_user_org_id();
  v_result jsonb;
  v_offset integer := CASE WHEN p_context->>'offset' ~ '^[0-9]{1,7}$' THEN (p_context->>'offset')::integer ELSE 0 END;
  v_limit integer := CASE WHEN p_context->>'limit' ~ '^[1-9][0-9]{0,2}$'
    THEN LEAST((p_context->>'limit')::integer, 100) ELSE 100 END;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'resolve_fieldops_hub_pickup_v1 requires authenticated user' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(jsonb_agg(items.item ORDER BY items.created_at, items.id), '[]'::jsonb) INTO v_result
  FROM (
    SELECT h.id, h.created_at,
      jsonb_build_object('id', h.id, 'customer', COALESCE(r.name, s.tracking_number),
        'phone', public.public_tracking_mask_phone_v1(r.phone_number, 4), 'parcels', s.box_count,
        'codSar', COALESCE(s.cod_amount, 0), 'codCurrency', s.cod_currency,
        'canRelease', COALESCE(release_branch.id IS NOT NULL AND code.issue IS NULL AND oc.status = 'completed'
          AND h.recipient_id = r.id, false),
        'codeIssue', code.issue,
        'canRetryCode', release_branch.id IS NOT NULL AND code.issue IS DISTINCT FROM 'code_locked'
          AND (oc.id IS NULL OR oc.status = 'permanently_failed'),
        'codeReissueDispatchId', CASE WHEN release_branch.id IS NOT NULL AND
          public.fieldops_hub_pickup_can_reissue_v1(code.issue, oc.status) THEN oc.id END,
        'codePending', COALESCE(code.issue IS NULL AND oc.status <> 'completed', false),
        'heldDays', GREATEST(0, EXTRACT(day FROM statement_timestamp() - h.created_at)::integer),
        'priority', 'normal') AS item
    FROM public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.read', auth.uid()) AS branch(id)
    JOIN public.fieldops_hub_pickups h ON h.organization_id = v_org AND h.branch_id = branch.id
    JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) = (h.shipment_id, h.client_id, h.organization_id)
    LEFT JOIN public.recipients r ON (r.id, r.organization_id, r.client_id) = (s.recipient_id, s.organization_id, s.client_id)
    LEFT JOIN public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.release', auth.uid()) AS release_branch(id)
      ON release_branch.id = h.branch_id
    LEFT JOIN public.outbound_calls oc ON oc.id = h.outbound_call_id
    CROSS JOIN LATERAL (
      SELECT public.fieldops_hub_pickup_code_issue_v1(h, oc.status, statement_timestamp()) AS issue
    ) code
    WHERE h.released_at IS NULL AND public.fieldops_hub_pickup_ready_v1(s, h.branch_id)
    ORDER BY h.created_at, h.id LIMIT v_limit OFFSET v_offset
  ) items;
  RETURN v_result;
END;
$function$;
REVOKE ALL ON FUNCTION public.resolve_fieldops_hub_pickup_v1(text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_fieldops_hub_pickup_v1(text, jsonb) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fieldops_hub_pickup_retry_v1(p_queue_id uuid, p_dispatch_id uuid, p_reissue boolean)
RETURNS boolean LANGUAGE plpgsql SET search_path TO pg_catalog, pg_temp
AS $function$
DECLARE
  v_org uuid := public.current_user_org_id();
  v_shipment public.shipments%ROWTYPE;
  v_item public.fieldops_hub_pickups%ROWTYPE;
  v_status text;
  v_reason text;
  v_queued boolean;
  v_new_dispatch_id uuid;
  v_settings_version_id uuid;
BEGIN
  SELECT s.* INTO v_shipment FROM public.fieldops_hub_pickups h
  JOIN public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.release', auth.uid()) AS branch(id) ON branch.id = h.branch_id
  JOIN public.shipments s ON (s.id, s.client_id, s.organization_id) = (h.shipment_id, h.client_id, h.organization_id)
  WHERE h.id = p_queue_id AND h.organization_id = v_org FOR UPDATE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'hub_pickup_retry_denied' USING ERRCODE = '42501';
  END IF;

  SELECT h.* INTO v_item FROM public.fieldops_hub_pickups h
  JOIN public.fieldops_hub_pickup_branches_v1(v_org, 'hub_pickup.release', auth.uid()) AS branch(id) ON branch.id = h.branch_id
  WHERE h.id = p_queue_id AND h.organization_id = v_org FOR UPDATE OF h;
  IF NOT FOUND OR v_item.released_at IS NOT NULL OR NOT public.fieldops_hub_pickup_ready_v1(v_shipment, v_item.branch_id) THEN
    RETURN false;
  END IF;

  SELECT status INTO v_status FROM public.outbound_calls WHERE id = v_item.outbound_call_id;
  v_reason := public.fieldops_hub_pickup_code_issue_v1(v_item, v_status, clock_timestamp());
  IF v_reason = 'code_locked' THEN
    RAISE EXCEPTION 'hub_pickup_code_locked' USING ERRCODE = 'PT409';
  END IF;
  IF p_reissue THEN
    IF p_dispatch_id IS NULL OR p_dispatch_id IS DISTINCT FROM v_item.outbound_call_id
      OR NOT public.fieldops_hub_pickup_can_reissue_v1(v_reason, v_status) THEN
      RETURN false;
    END IF;
  ELSIF v_status IS NOT NULL AND v_status <> 'permanently_failed' THEN
    RETURN false;
  END IF;

  v_queued := public.fieldops_hub_pickup_enqueue_v2(v_shipment, v_item.branch_id, v_item.intake_scan_id,
    p_issue_allowed := true, p_replace := true);
  SELECT outbound_call_id, settings_version_id INTO v_new_dispatch_id, v_settings_version_id
  FROM public.fieldops_hub_pickups WHERE id = p_queue_id;
  PERFORM public.log_decision(p_organization_id := v_org,
    p_decision_category := 'fieldops_hub_pickup_code_reissue', p_resource_type := 'hub_pickup',
    p_resource_id := p_queue_id, p_decision_point := 'reissue_code',
    p_decision_outcome := CASE WHEN v_queued THEN 'queued' ELSE 'not_queued' END,
    p_performed_by_system := 'fieldops_mobile_v2', p_correlation_id := v_new_dispatch_id,
    p_decision_inputs := jsonb_build_object('actor_user_id', auth.uid(), 'branch_id', v_item.branch_id,
      'shipment_id', v_item.shipment_id, 'intake_scan_id', v_item.intake_scan_id,
      'previous_dispatch_id', v_item.outbound_call_id, 'dispatch_id', v_new_dispatch_id,
      'settings_version_id', v_settings_version_id),
    p_decision_reason := COALESCE(v_reason, 'recipient_did_not_receive_code'));
  RETURN v_queued;
END;
$function$;
REVOKE ALL ON FUNCTION public.fieldops_hub_pickup_retry_v1(uuid, uuid, boolean) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fieldops_hub_pickup_retry_v1(uuid, uuid, boolean) TO postgres;

CREATE OR REPLACE FUNCTION api.retry_fieldops_hub_pickup_code_v1(p_queue_id uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT public.fieldops_hub_pickup_retry_v1(p_queue_id, NULL, false);
$function$;
REVOKE ALL ON FUNCTION api.retry_fieldops_hub_pickup_code_v1(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.retry_fieldops_hub_pickup_code_v1(uuid) TO authenticated;

CREATE OR REPLACE FUNCTION api.reissue_fieldops_hub_pickup_code_v1(p_queue_id uuid, p_dispatch_id uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path TO pg_catalog, pg_temp
AS $function$
  SELECT public.fieldops_hub_pickup_retry_v1(p_queue_id, p_dispatch_id, true);
$function$;
REVOKE ALL ON FUNCTION api.reissue_fieldops_hub_pickup_code_v1(uuid, uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.reissue_fieldops_hub_pickup_code_v1(uuid, uuid) TO authenticated;

-- The branch queue view now calls the intake outcome function, so the UI executor plan gains one
-- EXECUTE dependency. Extend the sealed executor receipt by exactly that entry.
DO $receipt$
DECLARE
  prior_seal text;
  prior_before jsonb;
  prior_after jsonb;
  allowed_dependency jsonb := jsonb_build_array(jsonb_build_object(
    'object_kind', 'function', 'object_id', 'public.fieldops_hub_pickup_intake_issue_v1(uuid,uuid,uuid)'::regprocedure::oid,
    'privilege', 'EXECUTE', 'column_name', NULL));
  current_plan jsonb;
  expected_after jsonb;
  digest text;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  IF (SELECT relowner FROM pg_class WHERE oid = 'public.marketplace_review_readback_state_v1'::regclass)
      IS DISTINCT FROM current_user::regrole::oid THEN
    RAISE EXCEPTION 'Hub pickup intake receipt extension requires the existing receipt owner' USING ERRCODE = '42501';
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
  FROM jsonb_array_elements(prior_after || allowed_dependency) AS plan(entry);
  IF current_plan IS DISTINCT FROM expected_after THEN
    RAISE EXCEPTION 'Unexpected executor plan after adding the hub pickup intake outcome';
  END IF;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value) VALUES (
    'fieldops_hub_pickup_intake_issue_extension_v1',
    jsonb_build_object('predecessor_seal', prior_seal, 'plan_before', prior_before,
      'plan_after', prior_after, 'added', allowed_dependency)
  );
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || allowed_dependency) AS plan(entry)
  ) WHERE key IN ('plan_before', 'plan_after');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || digest);
END;
$receipt$;

COMMIT;
