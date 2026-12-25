-- A client or sender asks for a pickup and changes its time, for its own shipments only.
-- pickups.request replaces shipments.write here. The staff functions keep doing the write and their own checks;
-- these entry points decide who, for which client and sender, and what the pickup policy allows.
-- The prior release keeps working: new functions, and one new section in the pickup policy.
BEGIN;
SET LOCAL search_path TO public, workflow_handlers, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- 1) Policy: portal.request_enabled, reschedule_enabled, min_notice_minutes, max_days_ahead, max_window_minutes.
CREATE OR REPLACE FUNCTION public.pickup_policy_default_v1()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
BEGIN
  RETURN jsonb_build_object(
    'version', 1,
    'request', jsonb_build_object(
      'shipment_status', 'pickup_requested',
      'validation_status', 'pending',
      'default_box_count', 1,
      'tracking_prefix', 'PU',
      'require_window', TRUE
    ),
    'wave', jsonb_build_object(
      'allowed_shipment_statuses', jsonb_build_array('pickup_requested', 'pickup_failed'),
      'shipment_status', 'pickup_scheduled',
      'route_run_status', 'planned',
      'inline_budget_ms', 1500,
      'inline_max_steps', 8
    ),
    'assignment', jsonb_build_object(
      'require_driver_or_partner', TRUE,
      'allow_partner_assignment', TRUE,
      'enforce_capacity', FALSE,
      'default_capacity_boxes', 100
    ),
    'failure', jsonb_build_object(
      'reschedule_reasons', jsonb_build_array(
        'no_answer',
        'phone_unreachable',
        'business_closed',
        'sender_unavailable',
        'pickup_not_ready'
      ),
      'escalation_reasons', jsonb_build_array(
        'address_not_found',
        'address_incorrect',
        'payment_issue',
        'package_damaged',
        'package_lost',
        'customer_refused',
        'access_restricted',
        'quantity_mismatch',
        'other'
      ),
      'followup', jsonb_build_object(
        'reschedule_task_type_key', 'dispatch_reschedule_pickup',
        'escalation_task_type_key', 'dispatch_pickup_escalation_review'
      )
    ),
    'portal', jsonb_build_object(
      'request_enabled', TRUE,
      'reschedule_enabled', TRUE,
      'min_notice_minutes', 60,
      'max_days_ahead', 30,
      'max_window_minutes', 1440
    )
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.pickup_policy_default_v1() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pickup_policy_default_v1() TO authenticated, service_role;

DO $policy$
DECLARE
  v_row RECORD;
BEGIN
  FOR v_row IN
    SELECT s.scope_type, s.scope_id, sv.value, COALESCE(sv.schema_version, 1) AS schema_version
      FROM public.settings s
      JOIN public.settings_versions sv ON sv.id = s.settings_version_id
     WHERE s.category = 'pickup_policy'
       AND jsonb_typeof(sv.value) = 'object'
       AND NOT (sv.value ? 'portal')
     ORDER BY s.scope_type, s.scope_id
  LOOP
    PERFORM public.upsert_settings_value_v1(
      'pickup_policy', v_row.scope_type, v_row.scope_id,
      v_row.value || jsonb_build_object('portal', public.pickup_policy_default_v1()->'portal'),
      'migration:20261225190330_portal_pickup_requests_v1.sql',
      v_row.schema_version,
      'Let clients and senders ask for a pickup and change its time'
    );
  END LOOP;
END;
$policy$;

-- 2) Caller scope: the client or the sender of the session.
CREATE OR REPLACE FUNCTION public.portal_pickup_scope_v1(
  OUT organization_id uuid,
  OUT client_id uuid,
  OUT sender_id uuid,
  OUT is_active boolean
)
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_scope TEXT := public.current_user_scope_type();
BEGIN
  organization_id := public.current_user_org_id();
  IF auth.uid() IS NULL OR organization_id IS NULL THEN
    RAISE EXCEPTION 'portal_pickup: authentication_required' USING ERRCODE = '42501';
  END IF;
  IF v_scope = 'client' THEN
    SELECT c.id, c.status = 'active' INTO client_id, is_active
      FROM public.clients c
     WHERE c.id = public.current_user_client_id() AND c.organization_id = public.current_user_org_id();
  ELSIF v_scope = 'sender' THEN
    SELECT s.client_id, s.id, c.status = 'active' AND s.status = 'active' INTO client_id, sender_id, is_active
      FROM public.senders s
      JOIN public.clients c ON c.id = s.client_id
     WHERE s.id = public.current_user_sender_id() AND c.organization_id = public.current_user_org_id();
  END IF;
  IF client_id IS NULL THEN
    RAISE EXCEPTION 'portal_pickup: client_scope_required' USING ERRCODE = '42501';
  END IF;
  IF NOT public.user_has_resource_capability_v1('pickups', 'request') THEN
    RAISE EXCEPTION 'portal_pickup: capability_denied' USING ERRCODE = '42501';
  END IF;
END;
$function$;
REVOKE ALL ON FUNCTION public.portal_pickup_scope_v1() FROM PUBLIC, anon, authenticated, service_role;

-- 3) The portal section that applies. Onboarding copies this policy into client and sender rows, so the
-- tenant's own row is read as well and the stricter value wins.
CREATE OR REPLACE FUNCTION public.portal_pickup_policy_v1(p_organization_id uuid, p_client_id uuid, p_sender_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT jsonb_build_object(
           'request_enabled', bool_and(public.public_tracking_bool_v1(policy.value, ARRAY['portal','request_enabled'], TRUE)),
           'reschedule_enabled', bool_and(public.public_tracking_bool_v1(policy.value, ARRAY['portal','reschedule_enabled'], TRUE)),
           'min_notice_minutes', max(public.public_tracking_int_v1(policy.value, ARRAY['portal','min_notice_minutes'], 60, 0, 43200)),
           'max_days_ahead', min(public.public_tracking_int_v1(policy.value, ARRAY['portal','max_days_ahead'], 30, 1, 365)),
           'max_window_minutes', min(public.public_tracking_int_v1(policy.value, ARRAY['portal','max_window_minutes'], 1440, 15, 10080)),
           'settings_version_ids', jsonb_agg(DISTINCT policy.settings_version_id) FILTER (WHERE policy.settings_version_id IS NOT NULL)
         )
    FROM (VALUES
      (jsonb_build_object('organization_id', p_organization_id)),
      (jsonb_strip_nulls(jsonb_build_object('organization_id', p_organization_id, 'client_id', p_client_id, 'sender_id', p_sender_id)))
    ) AS context(value)
   CROSS JOIN LATERAL public.resolve_pickup_policy(context.value) AS policy;
$function$;
REVOKE ALL ON FUNCTION public.portal_pickup_policy_v1(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

-- The policy answer for one time window: NULL when it is allowed.
CREATE OR REPLACE FUNCTION public.portal_pickup_window_refusal_v1(p_policy jsonb, p_start timestamptz, p_end timestamptz)
 RETURNS text
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
  SELECT CASE
    WHEN p_start IS NULL OR p_end IS NULL OR NOT isfinite(p_start) OR NOT isfinite(p_end) THEN 'window_required'
    WHEN p_end <= p_start THEN 'window_end_before_start'
    WHEN p_start < workflow_now() THEN 'window_in_past'
    WHEN p_start < workflow_now() + make_interval(mins => (p_policy->>'min_notice_minutes')::int)
      THEN 'notice_too_short'
    WHEN p_end > workflow_now() + make_interval(days => (p_policy->>'max_days_ahead')::int)
      THEN 'too_far_ahead'
    WHEN p_end - p_start > make_interval(mins => (p_policy->>'max_window_minutes')::int)
      THEN 'window_too_long'
  END;
$function$;
REVOKE ALL ON FUNCTION public.portal_pickup_window_refusal_v1(jsonb, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- 4) Ask for a pickup.
CREATE OR REPLACE FUNCTION public.portal_pickup_request_v1(p_input jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input JSONB := CASE WHEN jsonb_typeof(p_input) = 'object' THEN p_input ELSE '{}'::jsonb END;
  v_user_id UUID := auth.uid();
  v_scope RECORD;
  v_sender_id UUID;
  v_key TEXT;
  v_policy JSONB;
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_boxes INT;
  v_reference TEXT;
  v_address JSONB;
  v_request_hash TEXT;
  v_refusal TEXT;
  v_claims TEXT;
  v_claim_role TEXT;
  v_result JSONB;
  v_shipment RECORD;
BEGIN
  SELECT * INTO v_scope FROM public.portal_pickup_scope_v1();

  BEGIN
    v_sender_id := NULLIF(v_input->>'sender_id', '')::uuid;
    v_start := NULLIF(v_input->>'window_start_at', '')::timestamptz;
    v_end := NULLIF(v_input->>'window_end_at', '')::timestamptz;
    v_boxes := COALESCE(NULLIF(v_input->>'box_count', '')::int, 1);
  EXCEPTION WHEN data_exception THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END;
  v_key := NULLIF(btrim(COALESCE(v_input->>'idempotency_key', '')), '');
  v_reference := left(NULLIF(btrim(COALESCE(v_input->>'client_reference_number', '')), ''), 120);

  -- A sender asks for itself. A client may name one of its own senders.
  IF v_scope.sender_id IS NOT NULL THEN
    IF v_sender_id IS DISTINCT FROM v_scope.sender_id AND v_sender_id IS NOT NULL THEN
      RAISE EXCEPTION 'portal_pickup: sender_denied' USING ERRCODE = '42501';
    END IF;
    v_sender_id := v_scope.sender_id;
  ELSIF v_sender_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.senders s WHERE s.id = v_sender_id AND s.client_id = v_scope.client_id
  ) THEN
    RAISE EXCEPTION 'portal_pickup: sender_denied' USING ERRCODE = '42501';
  END IF;

  -- The same rule as a shipment import: a suspended client or sender creates no new work.
  IF v_scope.is_active IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'account_inactive'));
  ELSIF v_sender_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.senders s WHERE s.id = v_sender_id AND s.client_id = v_scope.client_id AND s.status = 'active'
  ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'sender_inactive'));
  END IF;

  IF v_key IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'idempotency_key_required'));
  ELSIF v_boxes NOT BETWEEN 1 AND 10000 THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'box_count_invalid'));
  END IF;

  SELECT COALESCE(jsonb_object_agg(entry.key, left(btrim(entry.value), 500)), '{}'::jsonb)
    INTO v_address
    FROM jsonb_each_text(CASE WHEN jsonb_typeof(v_input->'origin_address') = 'object' THEN v_input->'origin_address' ELSE '{}'::jsonb END) entry
   WHERE entry.key IN ('line1', 'line2', 'building_number', 'district', 'city', 'province', 'postal_code', 'country', 'additional_directions')
     AND btrim(COALESCE(entry.value, '')) <> '';
  IF NOT (v_address ? 'line1' AND v_address ? 'city') THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'address_required'));
  END IF;
  v_address := v_address || jsonb_build_object('raw_input', concat_ws(', ',
    v_address->>'line1', v_address->>'line2', v_address->>'district', v_address->>'city'));

  -- One key belongs to one client or sender, so the same key from somebody else is a new request.
  v_key := 'portal-pickup:' || encode(digest(
    v_scope.client_id::text || ':' || COALESCE(v_scope.sender_id::text, 'client') || ':' || v_key, 'sha256'), 'hex');
  v_request_hash := encode(digest(jsonb_build_array(
    v_sender_id, extract(epoch FROM v_start), extract(epoch FROM v_end), v_boxes, v_reference, v_address
  )::text, 'sha256'), 'hex');
  PERFORM pg_advisory_xact_lock(hashtextextended(v_key, 0));
  SELECT s.id, s.tracking_number, s.status, s.metadata #>> '{pickup_request,request_hash}' AS request_hash INTO v_shipment
    FROM public.shipments s
   WHERE s.organization_id = v_scope.organization_id
     AND s.client_id = v_scope.client_id
     AND s.service_type = 'pickup'
     AND s.metadata #>> '{pickup_request,idempotency_key}' = v_key
   LIMIT 1;
  IF v_shipment.id IS NOT NULL AND v_shipment.request_hash IS DISTINCT FROM v_request_hash THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'idempotency_key_conflict'));
  ELSIF v_shipment.id IS NOT NULL THEN
    RETURN jsonb_build_object('ok', TRUE, 'created', FALSE, 'already_processed', TRUE,
      'shipment_id', v_shipment.id, 'tracking_number', v_shipment.tracking_number, 'status', v_shipment.status);
  END IF;

  v_policy := public.portal_pickup_policy_v1(v_scope.organization_id, v_scope.client_id, v_sender_id);
  IF (v_policy->>'request_enabled')::boolean IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'pickup_request_disabled'));
  END IF;
  v_refusal := public.portal_pickup_window_refusal_v1(v_policy, v_start, v_end);
  IF v_refusal IS NOT NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', v_refusal));
  END IF;

  -- The staff function accepts tenant callers or the service role. Everything it receives was checked or
  -- resolved above, and it runs as the service with this user as the subject. The claims are restored after it.
  v_claims := current_setting('request.jwt.claims', TRUE);
  v_claim_role := current_setting('request.jwt.claim.role', TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user_id, 'role', 'service_role')::text, TRUE);
  PERFORM set_config('request.jwt.claim.role', 'service_role', TRUE);
  v_result := public.create_pickup_request_v1(jsonb_strip_nulls(jsonb_build_object(
    'organization_id', v_scope.organization_id,
    'client_id', v_scope.client_id,
    'sender_id', v_sender_id,
    'requested_window_start_at', v_start,
    'requested_window_end_at', v_end,
    'box_count', v_boxes,
    'client_reference_number', v_reference,
    'origin_address', v_address,
    'idempotency_key', v_key,
    'metadata', jsonb_build_object('source', 'portal', 'pickup_request', jsonb_build_object('request_hash', v_request_hash))
  )));
  PERFORM set_config('request.jwt.claims', COALESCE(v_claims, ''), TRUE);
  PERFORM set_config('request.jwt.claim.role', COALESCE(v_claim_role, ''), TRUE);

  -- The replay of this request was answered above, so an existing shipment is somebody's other one.
  IF COALESCE((v_result->>'created')::boolean, FALSE) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'reference_in_use'));
  END IF;

  PERFORM public.log_decision(
    p_organization_id := v_scope.organization_id,
    p_decision_category := 'dispatch',
    p_resource_type := 'shipment',
    p_resource_id := (v_result->>'shipment_id')::uuid,
    p_decision_point := 'portal_pickup_request_v1',
    p_decision_outcome := 'created',
    p_performed_by_system := 'public.portal_pickup_request_v1',
    p_decision_inputs := jsonb_strip_nulls(jsonb_build_object(
      'actor_user_id', v_user_id,
      'client_id', v_scope.client_id,
      'sender_id', v_sender_id,
      'settings_version_ids', v_policy->'settings_version_ids',
      'window_start_at', v_start,
      'window_end_at', v_end,
      'box_count', v_boxes
    ))
  );

  RETURN jsonb_build_object('ok', TRUE, 'created', TRUE, 'already_processed', FALSE,
    'shipment_id', v_result->'shipment_id', 'tracking_number', v_result->'tracking_number',
    'status', (SELECT s.status FROM public.shipments s WHERE s.id = (v_result->>'shipment_id')::uuid));
END;
$function$;

-- 5) Change the time of a pickup that is still open.
CREATE OR REPLACE FUNCTION public.portal_pickup_reschedule_v1(p_input jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'workflow_handlers', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_input JSONB := CASE WHEN jsonb_typeof(p_input) = 'object' THEN p_input ELSE '{}'::jsonb END;
  v_user_id UUID := auth.uid();
  v_scope RECORD;
  v_id UUID;
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_reason TEXT := left(NULLIF(btrim(COALESCE(v_input->>'reason', '')), ''), 500);
  v_key TEXT := NULLIF(btrim(COALESCE(v_input->>'idempotency_key', '')), '');
  v_shipment RECORD;
  v_policy JSONB;
  v_refusal TEXT;
  v_claims TEXT;
  v_claim_role TEXT;
  v_result JSONB;
BEGIN
  SELECT * INTO v_scope FROM public.portal_pickup_scope_v1();
  IF v_scope.is_active IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'account_inactive'));
  END IF;

  BEGIN
    v_id := NULLIF(v_input->>'pickup_request_id', '')::uuid;
    v_start := NULLIF(v_input->>'window_start_at', '')::timestamptz;
    v_end := NULLIF(v_input->>'window_end_at', '')::timestamptz;
  EXCEPTION WHEN data_exception THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'invalid_request'));
  END;
  SELECT s.id, s.sender_id INTO v_shipment
    FROM public.shipments s
   WHERE s.id = v_id
     AND s.organization_id = v_scope.organization_id
     AND s.client_id = v_scope.client_id
     AND (v_scope.sender_id IS NULL OR s.sender_id = v_scope.sender_id)
     AND s.service_type = 'pickup';
  -- Missing, not a pickup, and someone else's give the same answer.
  IF v_shipment.id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'pickup_request_not_found'));
  ELSIF v_reason IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'reason_required'));
  ELSIF v_key IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'idempotency_key_required'));
  END IF;
  v_key := 'portal:' || v_key;

  -- A repeat of a saved change is answered by the staff function, even when the policy has moved on.
  IF NOT EXISTS (
    SELECT 1 FROM public.shipment_actions sa
     WHERE sa.shipment_id = v_shipment.id AND sa.client_id = v_scope.client_id
       AND sa.action_type = 'pickup_reschedule' AND sa.action_data->>'idempotency_key' = v_key
  ) THEN
    v_policy := public.portal_pickup_policy_v1(v_scope.organization_id, v_scope.client_id, v_shipment.sender_id);
    IF (v_policy->>'reschedule_enabled')::boolean IS NOT TRUE THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', 'pickup_reschedule_disabled'));
    END IF;
    v_refusal := public.portal_pickup_window_refusal_v1(v_policy, v_start, v_end);
    IF v_refusal IS NOT NULL THEN
      RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', v_refusal));
    END IF;
  END IF;

  -- As above: the staff function runs as the service for a pickup already checked, with this user as the subject.
  v_claims := current_setting('request.jwt.claims', TRUE);
  v_claim_role := current_setting('request.jwt.claim.role', TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user_id, 'role', 'service_role')::text, TRUE);
  PERFORM set_config('request.jwt.claim.role', 'service_role', TRUE);
  v_result := public.pickup_request_reschedule_v1(jsonb_build_object(
    'pickup_request_id', v_shipment.id,
    'window_start_at', v_start,
    'window_end_at', v_end,
    'reason', v_reason,
    'idempotency_key', v_key
  ));
  PERFORM set_config('request.jwt.claims', COALESCE(v_claims, ''), TRUE);
  PERFORM set_config('request.jwt.claim.role', COALESCE(v_claim_role, ''), TRUE);

  -- Wave and route details are the operator's, so only the reason code and the pickup's own values go back.
  IF v_result->'ok' IS DISTINCT FROM 'true'::jsonb THEN
    RETURN jsonb_build_object('ok', FALSE, 'error', jsonb_build_object('code', COALESCE(v_result #>> '{error,code}', 'reschedule_failed')));
  END IF;
  RETURN jsonb_build_object(
    'ok', TRUE,
    'already_processed', v_result->'already_processed',
    'changed', v_result->'changed',
    'pickup_request_id', v_result->'pickup_request_id',
    'tracking_number', v_result->'tracking_number',
    'status', v_result->'status',
    'window_start_at', v_result->'window_start_at',
    'window_end_at', v_result->'window_end_at'
  );
END;
$function$;

-- 6) Browser entry points.
CREATE OR REPLACE FUNCTION api.portal_pickup_request_v1(p_input jsonb)
 RETURNS jsonb LANGUAGE sql SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.portal_pickup_request_v1(p_input); $function$;
CREATE OR REPLACE FUNCTION api.portal_pickup_reschedule_v1(p_input jsonb)
 RETURNS jsonb LANGUAGE sql SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$ SELECT public.portal_pickup_reschedule_v1(p_input); $function$;
REVOKE ALL ON FUNCTION public.portal_pickup_request_v1(jsonb), api.portal_pickup_request_v1(jsonb),
  public.portal_pickup_reschedule_v1(jsonb), api.portal_pickup_reschedule_v1(jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.portal_pickup_request_v1(jsonb), api.portal_pickup_request_v1(jsonb),
  public.portal_pickup_reschedule_v1(jsonb), api.portal_pickup_reschedule_v1(jsonb)
  TO authenticated;

COMMIT;
