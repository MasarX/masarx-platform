-- BILL-02. Apply after the period-aware reader (#3012) and operation guards (#3011).
BEGIN;
SET LOCAL lock_timeout = '10s';

INSERT INTO public.saas_operation_entitlements(operation_key,entitlement_key,operation_kind)
VALUES ('users.invite','users.active','write'), ('drivers.invite','drivers.active','write');

CREATE TABLE public.tenant_user_invite_seat_reservations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  actor_user_id UUID REFERENCES public.users(id) ON DELETE SET NULL,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  email TEXT NOT NULL,
  intent JSONB NOT NULL,
  entitlement_key TEXT NOT NULL REFERENCES public.saas_entitlements(key),
  auth_user_id UUID,
  assignment_id UUID,
  applied_result JSONB,
  result JSONB,
  release_code TEXT,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (clock_timestamp() + interval '15 minutes'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, idempotency_key),
  CHECK (result IS NULL OR release_code IS NULL)
);
CREATE INDEX tenant_user_invite_seats_active_idx
  ON public.tenant_user_invite_seat_reservations (organization_id, entitlement_key, expires_at)
  WHERE result IS NULL AND release_code IS NULL;
CREATE INDEX tenant_user_invite_seats_email_idx ON public.tenant_user_invite_seat_reservations(email);
CREATE INDEX tenant_user_invite_seats_actor_idx ON public.tenant_user_invite_seat_reservations(actor_user_id);
CREATE INDEX tenant_user_invite_seats_key_idx ON public.tenant_user_invite_seat_reservations(entitlement_key);
ALTER TABLE public.tenant_user_invite_seat_reservations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_user_invite_seats_internal ON public.tenant_user_invite_seat_reservations
  AS RESTRICTIVE FOR ALL TO service_role USING (false) WITH CHECK (false);
REVOKE ALL ON TABLE public.tenant_user_invite_seat_reservations FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO public.table_contracts(table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public','tenant_user_invite_seat_reservations',true,true,true,'Service-only invite seat receipts.');
INSERT INTO public.audit_redaction_rules(table_schema,table_name,mode,columns,redaction_token)
VALUES ('public','tenant_user_invite_seat_reservations','denylist',
  ARRAY['email','intent','result','applied_result','idempotency_key','auth_user_id'], '[REDACTED]');
CREATE TRIGGER trg_tenant_user_invite_seats_set_updated_at BEFORE UPDATE ON public.tenant_user_invite_seat_reservations
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
CREATE TRIGGER audit_row_change BEFORE INSERT OR UPDATE OR DELETE ON public.tenant_user_invite_seat_reservations
  FOR EACH ROW EXECUTE FUNCTION public.audit_capture_row_change();
CREATE TRIGGER audit_truncate_change AFTER TRUNCATE ON public.tenant_user_invite_seat_reservations
  FOR EACH STATEMENT EXECUTE FUNCTION public.audit_capture_row_change();

-- Delegate every committed gauge and the exact (metric, period, UTC start) meter lookup
-- to #3012. Its two-argument wrapper and the AFTER-write quota trigger stay intact.
ALTER FUNCTION public.saas_entitlement_usage_v1(uuid,text,text,timestamptz) RENAME TO saas_committed_usage_v1;
CREATE FUNCTION public.saas_entitlement_usage_v1(p_organization_id uuid, p_key text, p_period text, p_at timestamptz)
RETURNS numeric LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $$
DECLARE
  v_used numeric := public.saas_committed_usage_v1(p_organization_id, p_key, p_period, p_at);
BEGIN
  IF p_key IN ('users.active','drivers.active') THEN
    -- A matching applied member already contributes to the committed count. Never
    -- subtract again in the trigger or bypass a suspended subscription.
    SELECT v_used + count(*) INTO v_used
    FROM public.tenant_user_invite_seat_reservations r
    JOIN public.saas_entitlements e ON e.key = r.entitlement_key
    WHERE r.organization_id = p_organization_id AND r.entitlement_key = p_key
      AND r.result IS NULL AND r.release_code IS NULL AND r.expires_at > COALESCE(p_at, now())
      AND NOT EXISTS (SELECT FROM public.users u
        WHERE u.organization_id = r.organization_id AND lower(u.email) = r.email
          AND u.status IN ('active','invited') AND u.access_scope_type = 'tenant'
          AND (NOT e.source_filter ? 'user_types' OR e.source_filter->'user_types' ? u.user_type)
          AND NOT COALESCE(e.source_filter->'exclude_user_types' ? u.user_type, false));
  END IF;
  RETURN v_used;
END $$;
REVOKE ALL ON FUNCTION public.saas_entitlement_usage_v1(uuid,text,text,timestamptz),
  public.saas_committed_usage_v1(uuid,text,text,timestamptz) FROM PUBLIC, anon, authenticated, service_role;

-- Keep the existing hourly limits and no-email rules, including for older Edge callers.
ALTER FUNCTION public.tenant_user_invite_reserve_v1(jsonb) RENAME TO tenant_user_invite_send_guard_v1;
REVOKE ALL ON FUNCTION public.tenant_user_invite_send_guard_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
CREATE FUNCTION public.tenant_user_invite_reserve_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $$
DECLARE
  v_org uuid := (p_args->>'organization_id')::uuid;
  v_actor uuid := (p_args->>'actor_user_id')::uuid;
  v_email text := lower(btrim(p_args->>'email'));
  v_key text := NULLIF(btrim(p_args->>'idempotency_key'), '');
  v_type text := lower(NULLIF(btrim(p_args->>'user_type'), ''));
  v_entitlement text;
  v_operation text;
  v_busy_org uuid;
  v_check jsonb;
  v_row public.tenant_user_invite_seat_reservations%ROWTYPE;
  v_guard jsonb;
  v_id uuid;
BEGIN
  IF NOT public.request_role_is_service_v1() THEN RAISE insufficient_privilege; END IF;
  -- Auth is shared across organizations and keys. Serialize retries with apply and rollback,
  -- including retries arriving after the seat expires but before the transaction commits.
  PERFORM pg_advisory_xact_lock(hashtextextended('tenant_user_invite_apply:' || v_email, 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('tenant_user_invite_reserve:' || v_org, 0));
  -- A worker may stop after the apply commit. Once its lease ends, recover the
  -- database receipt without sending a second invitation or blocking this address forever.
  UPDATE public.tenant_user_invite_seat_reservations
     SET result = applied_result, applied_result = NULL
   WHERE organization_id = v_org AND email = v_email AND result IS NULL AND release_code IS NULL
     AND applied_result IS NOT NULL AND expires_at <= clock_timestamp();
  SELECT * INTO v_row FROM public.tenant_user_invite_seat_reservations
    WHERE organization_id = v_org AND idempotency_key = v_key FOR UPDATE;
  IF FOUND THEN
    IF v_row.actor_user_id IS DISTINCT FROM v_actor OR v_row.intent IS DISTINCT FROM p_args
       OR NOT EXISTS (SELECT FROM public.users WHERE id = v_actor AND status = 'active'
         AND (organization_id = v_org OR access_scope_type = 'platform')) THEN
      RAISE EXCEPTION 'tenant_user_invite:request_mismatch' USING ERRCODE = '42501';
    END IF;
    IF v_row.result IS NOT NULL THEN
      RETURN jsonb_build_object('ok',true,'idempotent',true,'status','finalized','result',v_row.result);
    END IF;
    IF v_row.release_code IS NULL AND (v_row.expires_at > clock_timestamp() OR v_row.auth_user_id IS NOT NULL) THEN
      RETURN jsonb_build_object('ok',true,'idempotent',true,'status','reserved','reservation_id',v_row.id);
    END IF;
  END IF;
  v_guard := public.tenant_user_invite_send_guard_v1(p_args);
  IF v_guard->>'ok' IS DISTINCT FROM 'true' THEN RETURN v_guard; END IF;
  SELECT organization_id INTO v_busy_org FROM public.tenant_user_invite_seat_reservations
    WHERE email = v_email AND result IS NULL AND release_code IS NULL
      AND (expires_at > clock_timestamp() OR auth_user_id IS NOT NULL) LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('ok',false,'code',CASE WHEN v_busy_org = v_org THEN 'invite_in_progress' ELSE 'invite_unavailable' END);
  END IF;
  IF v_key IS NULL OR COALESCE(p_args->>'access_scope_type','tenant') <> 'tenant' OR EXISTS (
    SELECT FROM public.users WHERE organization_id = v_org AND lower(email) = v_email
  ) THEN RETURN v_guard; END IF;

  -- Resolve the same role fallback as apply. Only catalog filters select the seat bucket.
  IF v_type IS NULL THEN
    SELECT lv.value INTO v_type FROM public.lookup_values lv JOIN public.lookup_definitions d ON d.id = lv.lookup_definition_id
      WHERE d.category = 'user_type' AND lv.status = 'active'
      ORDER BY (lv.value = lower(p_args->>'role_key')) DESC, COALESCE(lv.is_default,false) DESC, lv.sort_order, lv.value LIMIT 1;
  END IF;
  SELECT e.key, o.operation_key INTO STRICT v_entitlement, v_operation
    FROM public.saas_entitlements e JOIN public.saas_operation_entitlements o ON o.entitlement_key = e.key
    WHERE o.operation_key IN ('users.invite','drivers.invite') AND e.is_active AND o.is_active
      AND (NOT source_filter ? 'user_types' OR source_filter->'user_types' ? v_type)
      AND NOT COALESCE(source_filter->'exclude_user_types' ? v_type, false);
  PERFORM pg_advisory_xact_lock(hashtextextended('saas_limit:' || v_org || ':' || v_entitlement, 0));
  v_check := public.saas_operation_entitlement_v1(v_org, v_operation, 1, 'pre_write', clock_timestamp());
  IF v_check->>'allowed' IS DISTINCT FROM 'true' THEN
    RETURN jsonb_build_object('ok',false,'code',CASE WHEN v_check->>'reason' = 'limit_reached'
      THEN 'seat_limit_reached' ELSE 'invite_unavailable' END);
  END IF;
  -- Rotate the ID on retry so a late release cannot cancel its successor.
  INSERT INTO public.tenant_user_invite_seat_reservations
    (organization_id,actor_user_id,idempotency_key,email,intent,entitlement_key)
  VALUES (v_org,v_actor,v_key,v_email,p_args,v_entitlement)
  ON CONFLICT (organization_id,idempotency_key) DO UPDATE
    SET id = EXCLUDED.id, expires_at = EXCLUDED.expires_at, entitlement_key = EXCLUDED.entitlement_key,
        auth_user_id = NULL, assignment_id = NULL, release_code = NULL
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('ok',true,'status','reserved','idempotent',false,'reservation_id',v_id);
END $$;

-- Serialize apply and compensation on the receipt. Only this transaction can record
-- ownership, and only for a new membership and assignment created together.
ALTER FUNCTION public.tenant_user_invite_apply_v1(jsonb) RENAME TO tenant_user_invite_apply_base_v1;
REVOKE ALL ON FUNCTION public.tenant_user_invite_apply_base_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
CREATE FUNCTION public.tenant_user_invite_apply_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $$
DECLARE
  r public.tenant_user_invite_seat_reservations%ROWTYPE;
  v_user uuid := NULLIF(p_args->>'auth_user_id','')::uuid;
  v_result jsonb;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tenant_user_invite_apply:' || lower(btrim(p_args->>'email')), 0));
  -- A worker can have read a login before another transaction compensated it.
  -- Revalidate the actual identity under lock, including legacy callers for a reserved address.
  IF v_user IS NOT NULL AND NOT COALESCE((p_args->>'preflight_only')::boolean,false)
     AND (p_args->>'reservation_id' IS NOT NULL OR EXISTS (SELECT FROM public.tenant_user_invite_seat_reservations
       WHERE email = lower(btrim(p_args->>'email')))) THEN
    PERFORM FROM auth.users WHERE id = v_user AND lower(email) = lower(btrim(p_args->>'email')) FOR UPDATE;
    IF NOT FOUND OR EXISTS (SELECT FROM public.tenant_user_invite_seat_reservations
        WHERE email = lower(btrim(p_args->>'email')) AND auth_user_id = v_user
          AND result IS NULL AND release_code IS NULL) THEN
      RAISE EXCEPTION 'tenant_user_invite:identity_unavailable' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF p_args->>'reservation_id' IS NULL THEN RETURN public.tenant_user_invite_apply_base_v1(p_args); END IF;
  SELECT * INTO r FROM public.tenant_user_invite_seat_reservations WHERE id = (p_args->>'reservation_id')::uuid FOR UPDATE;
  IF NOT FOUND OR NOT public.request_role_is_service_v1() OR r.result IS NOT NULL OR r.release_code IS NOT NULL
     OR r.expires_at <= clock_timestamp() OR r.auth_user_id IS NOT NULL OR v_user IS NULL
     OR r.organization_id IS DISTINCT FROM (p_args->>'organization_id')::uuid
     OR r.actor_user_id IS DISTINCT FROM (p_args->>'actor_user_id')::uuid OR r.email IS DISTINCT FROM lower(p_args->>'email')
     OR r.intent->>'role_key' IS DISTINCT FROM p_args->>'role_key' OR r.intent->>'user_type' IS DISTINCT FROM p_args->>'user_type'
     OR p_args->>'access_scope_type' IS DISTINCT FROM 'tenant'
     OR EXISTS (SELECT FROM public.users WHERE id = v_user OR lower(email) = r.email) THEN
    RAISE EXCEPTION 'tenant_user_invite:reservation_mismatch' USING ERRCODE = '42501';
  END IF;
  -- Recheck standing after Auth. The normal AFTER trigger enforces the gauge at quantity zero.
  PERFORM public.saas_require_operation_v1(public.saas_operation_entitlement_v1(r.organization_id,
    (SELECT operation_key FROM public.saas_operation_entitlements WHERE entitlement_key = r.entitlement_key
      AND operation_key IN ('users.invite','drivers.invite')), 1, 'standing', clock_timestamp()));
  v_result := public.tenant_user_invite_apply_base_v1(p_args);
  IF v_result->>'user_id' IS DISTINCT FROM v_user::text OR v_result->>'idempotent_no_op' IS DISTINCT FROM 'false'
     OR v_result->>'rbac_user_role_assignment_id' IS NULL THEN RAISE EXCEPTION 'tenant_user_invite:ownership_conflict'; END IF;
  UPDATE public.tenant_user_invite_seat_reservations SET auth_user_id = v_user,
    applied_result = jsonb_build_object('ok',true,'invite_email_sent',v_result->'invite_email_sent','result',v_result),
    assignment_id = (v_result->>'rbac_user_role_assignment_id')::uuid WHERE id = r.id;
  RETURN v_result;
END $$;

CREATE FUNCTION public.tenant_user_invite_seat_finalize_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $$
DECLARE r public.tenant_user_invite_seat_reservations%ROWTYPE;
BEGIN
  IF NOT public.request_role_is_service_v1() THEN RAISE insufficient_privilege; END IF;
  SELECT * INTO r FROM public.tenant_user_invite_seat_reservations WHERE id = (p_args->>'reservation_id')::uuid FOR UPDATE;
  IF NOT FOUND OR r.release_code IS NOT NULL OR r.auth_user_id IS NULL
     OR r.auth_user_id IS DISTINCT FROM (p_args->>'auth_user_id')::uuid THEN
    RETURN jsonb_build_object('ok',false,'code','reservation_not_active');
  END IF;
  IF r.result IS NULL THEN
    IF r.applied_result IS NULL OR p_args->'result' IS DISTINCT FROM r.applied_result
       OR NOT EXISTS (SELECT FROM public.users WHERE id = r.auth_user_id AND organization_id = r.organization_id
         AND lower(email) = r.email AND access_scope_type = 'tenant' AND status IN ('active','invited')) THEN
      RETURN jsonb_build_object('ok',false,'code','reservation_not_active');
    END IF;
    UPDATE public.tenant_user_invite_seat_reservations SET result = applied_result, applied_result = NULL WHERE id = r.id;
  END IF;
  RETURN jsonb_build_object('ok',true,'status','finalized','idempotent',r.result IS NOT NULL,'reservation_id',r.id);
END $$;

CREATE FUNCTION public.tenant_user_invite_rollback_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $$
DECLARE
  r public.tenant_user_invite_seat_reservations%ROWTYPE;
  v_user uuid := NULLIF(p_args->>'auth_user_id','')::uuid;
  v_auth record;
  v_cleanup boolean := p_args->>'created_auth_version' IS NOT NULL;
  v_code text := COALESCE(NULLIF(p_args->>'release_code',''),'invite_failed');
BEGIN
  IF NOT public.request_role_is_service_v1() THEN RAISE insufficient_privilege; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('tenant_user_invite_apply:' || lower(btrim(p_args->>'email')), 0));
  SELECT * INTO r FROM public.tenant_user_invite_seat_reservations WHERE id = (p_args->>'reservation_id')::uuid FOR UPDATE;
  IF NOT FOUND OR r.organization_id IS DISTINCT FROM (p_args->>'organization_id')::uuid
     OR r.email IS DISTINCT FROM lower(p_args->>'email') OR r.actor_user_id IS DISTINCT FROM (p_args->>'actor_user_id')::uuid
     OR (r.auth_user_id IS NOT NULL AND r.auth_user_id IS DISTINCT FROM v_user) THEN
    RETURN jsonb_build_object('ok',false,'code','rollback_ownership_conflict');
  END IF;
  IF r.result IS NOT NULL THEN RETURN jsonb_build_object('ok',false,'status','finalized'); END IF;
  IF r.release_code IS NULL THEN
    SELECT id,email,last_sign_in_at,raw_app_meta_data,updated_at,invited_at,recovery_sent_at
      INTO v_auth FROM auth.users WHERE id = v_user FOR UPDATE;
    IF (FOUND AND (lower(v_auth.email) IS DISTINCT FROM r.email OR v_auth.last_sign_in_at IS NOT NULL))
       OR (v_cleanup AND (v_auth.id IS NULL OR r.expires_at <= clock_timestamp()
         OR r.intent->'send_invite_email' IS DISTINCT FROM 'false'::jsonb
         OR (r.applied_result IS NOT NULL AND r.applied_result->'invite_email_sent' IS DISTINCT FROM 'false'::jsonb)
         OR v_auth.raw_app_meta_data->>'invite_reservation_id' IS DISTINCT FROM r.id::text
         OR v_auth.updated_at IS NULL OR v_auth.updated_at IS DISTINCT FROM NULLIF(p_args->>'created_auth_version','')::timestamptz
         OR v_auth.invited_at IS NOT NULL OR v_auth.recovery_sent_at IS NOT NULL
         OR (r.auth_user_id IS NULL AND EXISTS (SELECT FROM public.users WHERE id = v_user)))) THEN
      RETURN jsonb_build_object('ok',false,'code','rollback_ownership_conflict');
    END IF;
    IF r.auth_user_id IS NOT NULL THEN
      PERFORM FROM public.users WHERE id = v_user AND organization_id = r.organization_id AND lower(email) = r.email FOR UPDATE;
      IF NOT FOUND OR EXISTS (SELECT FROM public.rbac_user_role_assignments WHERE user_id = v_user AND id <> r.assignment_id) THEN
        RETURN jsonb_build_object('ok',false,'code','rollback_ownership_conflict');
      END IF;
      DELETE FROM public.rbac_user_role_assignments WHERE id = r.assignment_id AND user_id = v_user
        AND organization_id = r.organization_id AND assigned_by_user_id = r.actor_user_id
        AND metadata->>'source' = 'tenant_user_invite_apply_v1' AND revoked_at IS NULL;
      IF NOT FOUND THEN RAISE EXCEPTION 'tenant_user_invite:assignment_changed'; END IF;
      DELETE FROM public.users WHERE id = v_user;
      IF NOT FOUND THEN RAISE EXCEPTION 'tenant_user_invite:user_changed'; END IF;
    END IF;
    -- Only a fresh no-email creation carries the service-written marker and matching version.
    -- Any delete failure rolls back the whole transaction. Replays never authorize an external delete.
    IF v_cleanup THEN
      DELETE FROM auth.users WHERE id = v_user;
      IF NOT FOUND THEN RAISE EXCEPTION 'tenant_user_invite:identity_changed'; END IF;
    END IF;
    UPDATE public.tenant_user_invite_seat_reservations SET release_code = v_code, applied_result = NULL,
      auth_user_id = COALESCE(r.auth_user_id,v_user) WHERE id = r.id;
  END IF;
  RETURN jsonb_build_object('ok',true,'status','released','release_code',COALESCE(r.release_code,v_code),
    'idempotent',r.release_code IS NOT NULL,'cleanup_complete',true);
END $$;

CREATE FUNCTION public.tenant_user_invite_seat_release_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $$
DECLARE r public.tenant_user_invite_seat_reservations%ROWTYPE;
BEGIN
  IF NOT public.request_role_is_service_v1() THEN RAISE insufficient_privilege; END IF;
  SELECT * INTO r FROM public.tenant_user_invite_seat_reservations WHERE id = (p_args->>'reservation_id')::uuid;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'code','reservation_not_found'); END IF;
  IF r.result IS NOT NULL THEN RETURN jsonb_build_object('ok',false,'status','finalized'); END IF;
  IF r.auth_user_id IS NOT NULL THEN RETURN jsonb_build_object('ok',false,'code','rollback_required'); END IF;
  RETURN public.tenant_user_invite_rollback_v1((p_args - 'auth_user_id' - 'created_auth_version') || jsonb_build_object(
    'actor_user_id',r.actor_user_id,'organization_id',r.organization_id,'email',r.email));
END $$;

CREATE FUNCTION api.tenant_user_invite_seat_finalize_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql
  SET search_path TO public, pg_temp AS $$ SELECT public.tenant_user_invite_seat_finalize_v1(p_args) $$;
CREATE FUNCTION api.tenant_user_invite_seat_release_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql
  SET search_path TO public, pg_temp AS $$ SELECT public.tenant_user_invite_seat_release_v1(p_args) $$;
CREATE FUNCTION api.tenant_user_invite_rollback_v1(p_args jsonb) RETURNS jsonb LANGUAGE sql
  SET search_path TO public, pg_temp AS $$ SELECT public.tenant_user_invite_rollback_v1(p_args) $$;

REVOKE ALL ON FUNCTION public.tenant_user_invite_apply_v1(jsonb), public.tenant_user_invite_reserve_v1(jsonb),
  public.tenant_user_invite_seat_finalize_v1(jsonb), public.tenant_user_invite_seat_release_v1(jsonb),
  public.tenant_user_invite_rollback_v1(jsonb), api.tenant_user_invite_seat_finalize_v1(jsonb),
  api.tenant_user_invite_seat_release_v1(jsonb), api.tenant_user_invite_rollback_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.tenant_user_invite_apply_v1(jsonb), public.tenant_user_invite_reserve_v1(jsonb),
  public.tenant_user_invite_seat_finalize_v1(jsonb), public.tenant_user_invite_seat_release_v1(jsonb),
  public.tenant_user_invite_rollback_v1(jsonb), api.tenant_user_invite_seat_finalize_v1(jsonb),
  api.tenant_user_invite_seat_release_v1(jsonb), api.tenant_user_invite_rollback_v1(jsonb) TO service_role;
COMMIT;
