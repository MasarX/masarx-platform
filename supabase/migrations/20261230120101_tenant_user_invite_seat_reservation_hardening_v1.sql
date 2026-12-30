-- BILL-02 follow-up: reserve before the external Auth/apply boundary and keep
-- reservation terminal states truthful across retries and rollback.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- Reassert the internal helper ACL after replacing its SECURITY DEFINER body.
REVOKE ALL ON FUNCTION public.saas_entitlement_usage_v1(UUID, TEXT) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.saas_entitlement_usage_v1(UUID, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_reserve_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  c_actor_hourly_limit CONSTANT INTEGER := 30;
  c_organization_hourly_limit CONSTANT INTEGER := 100;
  v_actor public.users%ROWTYPE;
  v_org_id UUID := NULLIF(p_args->>'organization_id', '')::uuid;
  v_actor_id UUID := NULLIF(p_args->>'actor_user_id', '')::uuid;
  v_email TEXT := lower(btrim(COALESCE(p_args->>'email', '')));
  v_send BOOLEAN := COALESCE((p_args->>'send_invite_email')::boolean, TRUE);
  v_access_scope_type TEXT := lower(COALESCE(NULLIF(btrim(p_args->>'access_scope_type'), ''), 'tenant'));
  v_requires_seat BOOLEAN := COALESCE((p_args->>'requires_seat')::boolean, FALSE);
  v_key TEXT := NULLIF(btrim(p_args->>'idempotency_key'), '');
  v_entitlement_key TEXT := NULLIF(btrim(p_args->>'entitlement_key'), '');
  v_actor_count INTEGER;
  v_org_count INTEGER;
  v_check JSONB;
  v_existing public.tenant_user_invite_seat_reservations%ROWTYPE;
  v_id UUID;
BEGIN
  IF NOT public.request_role_is_service_v1() THEN
    RAISE EXCEPTION 'tenant_user_invite:service_required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_actor FROM public.users WHERE id = v_actor_id;
  IF v_actor.id IS NULL OR v_actor.status IS DISTINCT FROM 'active' OR v_org_id IS NULL OR v_email = ''
     OR (v_actor.access_scope_type IS DISTINCT FROM 'platform' AND v_actor.organization_id IS DISTINCT FROM v_org_id) THEN
    RAISE EXCEPTION 'tenant_user_invite:inviter_not_authorized' USING ERRCODE = '42501';
  END IF;
  IF v_key IS NULL THEN v_key := gen_random_uuid()::text; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('tenant_user_invite_reserve:' || v_org_id::text, 0));
  SELECT * INTO v_existing FROM public.tenant_user_invite_seat_reservations
   WHERE organization_id = v_org_id AND idempotency_key = v_key FOR UPDATE;
  IF FOUND AND v_existing.status = 'finalized' THEN
    RETURN jsonb_build_object('ok', TRUE, 'status', 'finalized', 'idempotent', TRUE,
      'reservation_id', v_existing.id, 'invite_email_sent', COALESCE((v_existing.result->>'invite_email_sent')::boolean, FALSE),
      'result', v_existing.result);
  END IF;
  IF FOUND AND v_existing.status = 'reserved' AND v_existing.expires_at > now() THEN
    RETURN jsonb_build_object('ok', TRUE, 'status', 'reserved', 'idempotent', TRUE, 'reservation_id', v_existing.id);
  END IF;

  SELECT count(*) FILTER (WHERE decision_inputs->>'actor_user_id' = v_actor.id::text), count(*)
    INTO v_actor_count, v_org_count FROM public.decision_log
   WHERE organization_id = v_org_id AND "timestamp" > clock_timestamp() - interval '1 hour'
     AND decision_category = 'users.invite' AND decision_point = 'tenant_user_invite_reserve_v1';
  IF v_actor_count >= c_actor_hourly_limit OR v_org_count >= c_organization_hourly_limit THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'rate_limited');
  END IF;
  IF NOT v_send AND NOT (v_actor.access_scope_type = 'platform' OR EXISTS (
    SELECT 1 FROM public.users WHERE lower(email) = v_email AND organization_id = v_org_id)) THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'invite_email_required');
  END IF;

  -- Existing tenant members and non-tenant scopes do not consume a new seat.
  IF v_access_scope_type <> 'tenant' OR EXISTS (
    SELECT 1 FROM public.users
     WHERE organization_id = v_org_id AND lower(email) = v_email
  ) THEN
    v_requires_seat := FALSE;
  END IF;

  IF v_requires_seat THEN
    IF v_entitlement_key NOT IN ('users.active', 'drivers.active') THEN
      RAISE EXCEPTION 'tenant_user_invite:seat_configuration_invalid' USING ERRCODE = '22023';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('saas_limit:' || v_org_id || ':' || v_entitlement_key, 0));
    v_check := public.check_plan_entitlement_v1(v_org_id, v_entitlement_key, 0);
    IF NOT COALESCE((v_check->>'allowed')::boolean, FALSE) THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'seat_limit_reached');
    END IF;
    -- saas_entitlement_usage_v1 already includes active reservations. Add only
    -- the candidate invite, never the reservation count a second time.
    IF v_check->>'limit' IS NOT NULL AND
       COALESCE((v_check->>'used')::numeric, 0) + 1 > (v_check->>'limit')::numeric THEN
      RETURN jsonb_build_object('ok', FALSE, 'code', 'seat_limit_reached');
    END IF;
    IF v_existing.id IS NOT NULL THEN
      UPDATE public.tenant_user_invite_seat_reservations SET status = 'reserved', entitlement_key = v_entitlement_key,
        email = v_email, actor_user_id = v_actor.id, result = NULL, auth_user_id = NULL, release_code = NULL,
        expires_at = clock_timestamp() + interval '15 minutes', updated_at = clock_timestamp()
       WHERE id = v_existing.id RETURNING id INTO v_id;
    ELSE
      INSERT INTO public.tenant_user_invite_seat_reservations (organization_id, actor_user_id, idempotency_key, email, entitlement_key)
      VALUES (v_org_id, v_actor.id, v_key, v_email, v_entitlement_key) RETURNING id INTO v_id;
    END IF;
  END IF;
  INSERT INTO public.decision_log(organization_id, decision_category, resource_type, resource_id, decision_point,
    decision_outcome, decision_inputs, performed_by_system, correlation_id)
  VALUES (v_org_id, 'users.invite', 'organization', v_org_id, 'tenant_user_invite_reserve_v1', 'reserved',
    jsonb_build_object('actor_user_id', v_actor.id, 'idempotency_key', v_key, 'requires_seat', v_requires_seat),
    'tenant_user_invite_reserve_v1', gen_random_uuid());
  RETURN jsonb_build_object('ok', TRUE, 'status', 'reserved', 'idempotent', FALSE, 'reservation_id', v_id,
    'idempotency_key', v_key, 'seat_reserved', v_requires_seat);
END;
$function$;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_seat_finalize_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_id UUID := NULLIF(p_args->>'reservation_id', '')::uuid;
  v_auth_user_id UUID := NULLIF(p_args->>'auth_user_id', '')::uuid;
  v_row public.tenant_user_invite_seat_reservations%ROWTYPE;
BEGIN
  IF NOT public.request_role_is_service_v1() THEN
    RAISE EXCEPTION 'tenant_user_invite:service_required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM public.tenant_user_invite_seat_reservations WHERE id = v_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'reservation_not_found', 'status', 'not_found');
  END IF;
  IF v_row.status = 'finalized' THEN
    RETURN jsonb_build_object('ok', TRUE, 'idempotent', TRUE, 'status', 'finalized', 'reservation_id', v_id);
  END IF;
  IF v_row.status <> 'reserved' OR v_auth_user_id IS NULL THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'reservation_not_active', 'status', v_row.status, 'reservation_id', v_id);
  END IF;
  IF v_row.expires_at <= clock_timestamp() THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'reservation_expired', 'status', v_row.status, 'reservation_id', v_id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.users u
     WHERE u.id = v_auth_user_id
       AND u.organization_id = v_row.organization_id
       AND lower(u.email) = lower(v_row.email)
  ) THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'auth_user_not_applied', 'status', v_row.status, 'reservation_id', v_id);
  END IF;
  UPDATE public.tenant_user_invite_seat_reservations
     SET status = 'finalized', auth_user_id = v_auth_user_id,
         result = COALESCE(p_args->'result', '{}'::jsonb), expires_at = clock_timestamp(), updated_at = clock_timestamp()
   WHERE id = v_id AND status = 'reserved' AND expires_at > clock_timestamp();
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'reservation_not_active', 'status', 'unknown', 'reservation_id', v_id);
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'idempotent', FALSE, 'status', 'finalized', 'reservation_id', v_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.tenant_user_invite_seat_release_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE
  v_id UUID := NULLIF(p_args->>'reservation_id', '')::uuid;
  v_row public.tenant_user_invite_seat_reservations%ROWTYPE;
BEGIN
  IF NOT public.request_role_is_service_v1() THEN
    RAISE EXCEPTION 'tenant_user_invite:service_required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_row FROM public.tenant_user_invite_seat_reservations WHERE id = v_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'reservation_not_found', 'status', 'not_found');
  END IF;
  IF v_row.status = 'released' THEN
    RETURN jsonb_build_object('ok', TRUE, 'idempotent', TRUE, 'status', 'released',
      'release_code', v_row.release_code, 'reservation_id', v_id);
  END IF;
  IF v_row.status = 'finalized' THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'reservation_finalized', 'status', 'finalized', 'reservation_id', v_id);
  END IF;
  UPDATE public.tenant_user_invite_seat_reservations
     SET status = 'released', release_code = COALESCE(NULLIF(p_args->>'release_code', ''), 'invite_failed'),
         expires_at = clock_timestamp(), updated_at = clock_timestamp()
   WHERE id = v_id AND status = 'reserved';
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'code', 'reservation_not_active', 'status', v_row.status, 'reservation_id', v_id);
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'idempotent', FALSE, 'status', 'released',
    'release_code', COALESCE(NULLIF(p_args->>'release_code', ''), 'invite_failed'), 'reservation_id', v_id);
END;
$function$;

REVOKE ALL ON FUNCTION public.tenant_user_invite_reserve_v1(jsonb), public.tenant_user_invite_seat_finalize_v1(jsonb), public.tenant_user_invite_seat_release_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_reserve_v1(jsonb), public.tenant_user_invite_seat_finalize_v1(jsonb), public.tenant_user_invite_seat_release_v1(jsonb) TO service_role;
CREATE OR REPLACE FUNCTION api.tenant_user_invite_reserve_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql SET search_path TO public, pg_temp AS $$ SELECT public.tenant_user_invite_reserve_v1(p_args) $$;
CREATE OR REPLACE FUNCTION api.tenant_user_invite_seat_finalize_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql SET search_path TO public, pg_temp AS $$ SELECT public.tenant_user_invite_seat_finalize_v1(p_args) $$;
CREATE OR REPLACE FUNCTION api.tenant_user_invite_seat_release_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql SET search_path TO public, pg_temp AS $$ SELECT public.tenant_user_invite_seat_release_v1(p_args) $$;
REVOKE ALL ON FUNCTION api.tenant_user_invite_reserve_v1(jsonb), api.tenant_user_invite_seat_finalize_v1(jsonb), api.tenant_user_invite_seat_release_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.tenant_user_invite_reserve_v1(jsonb), api.tenant_user_invite_seat_finalize_v1(jsonb), api.tenant_user_invite_seat_release_v1(jsonb) TO service_role;
COMMIT;
