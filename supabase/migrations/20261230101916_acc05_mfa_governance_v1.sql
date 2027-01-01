-- ACC-05 MFA governance. Policy rows are tenant/role scoped. Recovery material is
-- never persisted in plaintext and every recovery lifecycle action is audited.
BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

CREATE TABLE IF NOT EXISTS public.mfa_requirement_policies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  scope_type TEXT NOT NULL DEFAULT 'tenant',
  role_id UUID REFERENCES public.rbac_roles(id) ON DELETE CASCADE,
  required_aal SMALLINT NOT NULL DEFAULT 2 CHECK (required_aal BETWEEN 1 AND 3),
  require_phishing_resistant BOOLEAN NOT NULL DEFAULT FALSE,
  recovery_codes_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  break_glass_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  webauthn_ready BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT mfa_requirement_policies_scope_ck CHECK (
    (scope_type = 'tenant' AND role_id IS NULL) OR
    (scope_type = 'role' AND role_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS mfa_requirement_policies_tenant_uq
  ON public.mfa_requirement_policies (organization_id) WHERE scope_type = 'tenant';
CREATE UNIQUE INDEX IF NOT EXISTS mfa_requirement_policies_role_uq
  ON public.mfa_requirement_policies (organization_id, role_id) WHERE scope_type = 'role';
CREATE INDEX IF NOT EXISTS mfa_requirement_policies_org_idx
  ON public.mfa_requirement_policies (organization_id, scope_type, is_active);

CREATE TABLE IF NOT EXISTS public.mfa_recovery_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  code_hash BYTEA NOT NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT mfa_recovery_codes_hash_ck CHECK (octet_length(code_hash) = 32),
  CONSTRAINT mfa_recovery_codes_lifecycle_ck CHECK (used_at IS NULL OR revoked_at IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS mfa_recovery_codes_hash_uq ON public.mfa_recovery_codes (user_id, code_hash);
CREATE INDEX IF NOT EXISTS mfa_recovery_codes_user_idx
  ON public.mfa_recovery_codes (organization_id, user_id) WHERE used_at IS NULL AND revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS public.mfa_backup_factors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  factor_id TEXT NOT NULL,
  factor_type TEXT NOT NULL CHECK (factor_type IN ('totp', 'webauthn', 'recovery')),
  friendly_name TEXT,
  enrolled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revoked_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (organization_id, user_id, factor_id)
);
CREATE INDEX IF NOT EXISTS mfa_backup_factors_user_idx
  ON public.mfa_backup_factors (organization_id, user_id, enrolled_at DESC);

CREATE TABLE IF NOT EXISTS public.mfa_break_glass_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  target_user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  requested_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 10 AND 1000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'completed', 'denied', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '15 minutes'),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mfa_break_glass_requests_org_idx
  ON public.mfa_break_glass_requests (organization_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.mfa_break_glass_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL REFERENCES public.mfa_break_glass_requests(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  approver_user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (request_id, approver_user_id)
);

CREATE OR REPLACE FUNCTION public.mfa_validate_org_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_role_org UUID; v_user_org UUID;
BEGIN
  IF TG_TABLE_NAME = 'mfa_requirement_policies' THEN
    IF NEW.role_id IS NULL THEN RETURN NEW; END IF;
    SELECT organization_id INTO v_role_org FROM public.rbac_roles WHERE id = NEW.role_id;
    IF v_role_org IS NULL OR v_role_org IS DISTINCT FROM NEW.organization_id THEN
      RAISE EXCEPTION 'MFA role policy organization mismatch' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME IN ('mfa_recovery_codes', 'mfa_backup_factors') THEN
    SELECT organization_id INTO v_user_org FROM public.users WHERE id = NEW.user_id;
    IF v_user_org IS NULL OR v_user_org IS DISTINCT FROM NEW.organization_id THEN
      RAISE EXCEPTION 'MFA record organization mismatch' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'mfa_break_glass_requests' THEN
    SELECT organization_id INTO v_user_org FROM public.users WHERE id = NEW.target_user_id;
    IF v_user_org IS NULL OR v_user_org IS DISTINCT FROM NEW.organization_id THEN
      RAISE EXCEPTION 'MFA record organization mismatch' USING ERRCODE = '23514';
    END IF;
    SELECT organization_id INTO v_user_org FROM public.users WHERE id = NEW.requested_by;
    IF v_user_org IS NULL OR v_user_org IS DISTINCT FROM NEW.organization_id THEN
      RAISE EXCEPTION 'MFA requester organization mismatch' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'mfa_break_glass_approvals' THEN
    SELECT organization_id INTO v_user_org FROM public.mfa_break_glass_requests WHERE id = NEW.request_id;
    IF v_user_org IS NULL OR v_user_org IS DISTINCT FROM NEW.organization_id THEN
      RAISE EXCEPTION 'MFA approval request organization mismatch' USING ERRCODE = '23514';
    END IF;
    SELECT organization_id INTO v_user_org FROM public.users WHERE id = NEW.approver_user_id;
    IF v_user_org IS NULL OR v_user_org IS DISTINCT FROM NEW.organization_id THEN
      RAISE EXCEPTION 'MFA approver organization mismatch' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.mfa_validate_org_v1() FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE FUNCTION public.mfa_upsert_requirement_policy_v1(
  p_scope_type TEXT, p_role_id UUID DEFAULT NULL, p_required_aal SMALLINT DEFAULT 2,
  p_require_phishing_resistant BOOLEAN DEFAULT FALSE, p_recovery_codes_enabled BOOLEAN DEFAULT TRUE,
  p_break_glass_enabled BOOLEAN DEFAULT TRUE, p_webauthn_ready BOOLEAN DEFAULT TRUE
)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_org UUID := public.current_user_org_id(); v_id UUID;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR p_scope_type NOT IN ('tenant', 'role')
     OR (p_scope_type = 'tenant' AND p_role_id IS NOT NULL)
     OR (p_scope_type = 'role' AND p_role_id IS NULL)
     OR p_required_aal NOT BETWEEN 1 AND 3 THEN
    RAISE EXCEPTION 'Invalid MFA policy' USING ERRCODE = '22023';
  END IF;
  IF p_scope_type = 'role' AND NOT EXISTS (SELECT 1 FROM public.rbac_roles WHERE id = p_role_id AND organization_id = v_org) THEN
    RAISE EXCEPTION 'Role is outside the tenant' USING ERRCODE = '42501';
  END IF;
  IF (public.user_has_permission_v1('settings.write', v_org) OR public.user_has_permission_v1('settings.approve', v_org)) IS NOT TRUE THEN
    RAISE EXCEPTION 'MFA policy permission denied' USING ERRCODE = '42501';
  END IF;
  IF p_scope_type = 'tenant' THEN
    INSERT INTO public.mfa_requirement_policies (
      organization_id, scope_type, role_id, required_aal, require_phishing_resistant,
      recovery_codes_enabled, break_glass_enabled, webauthn_ready, created_by, updated_by
    ) VALUES (
      v_org, p_scope_type, p_role_id, p_required_aal, p_require_phishing_resistant,
      p_recovery_codes_enabled, p_break_glass_enabled, p_webauthn_ready, auth.uid(), auth.uid()
    ) ON CONFLICT (organization_id) WHERE (scope_type = 'tenant') DO UPDATE SET
      required_aal = EXCLUDED.required_aal, require_phishing_resistant = EXCLUDED.require_phishing_resistant,
      recovery_codes_enabled = EXCLUDED.recovery_codes_enabled, break_glass_enabled = EXCLUDED.break_glass_enabled,
      webauthn_ready = EXCLUDED.webauthn_ready, updated_by = auth.uid(), updated_at = now()
    RETURNING id INTO v_id;
  ELSE
    INSERT INTO public.mfa_requirement_policies (
      organization_id, scope_type, role_id, required_aal, require_phishing_resistant,
      recovery_codes_enabled, break_glass_enabled, webauthn_ready, created_by, updated_by
    ) VALUES (
      v_org, p_scope_type, p_role_id, p_required_aal, p_require_phishing_resistant,
      p_recovery_codes_enabled, p_break_glass_enabled, p_webauthn_ready, auth.uid(), auth.uid()
    ) ON CONFLICT (organization_id, role_id) WHERE (scope_type = 'role') DO UPDATE SET
      required_aal = EXCLUDED.required_aal, require_phishing_resistant = EXCLUDED.require_phishing_resistant,
      recovery_codes_enabled = EXCLUDED.recovery_codes_enabled, break_glass_enabled = EXCLUDED.break_glass_enabled,
      webauthn_ready = EXCLUDED.webauthn_ready, updated_by = auth.uid(), updated_at = now()
    RETURNING id INTO v_id;
  END IF;
  PERFORM public.record_audit_event_v1('auth.mfa_policy_updated', 'mfa_requirement_policy', v_id::text, v_org,
    jsonb_build_object('scope_type', p_scope_type, 'role_id', p_role_id, 'required_aal', p_required_aal,
      'require_phishing_resistant', p_require_phishing_resistant), '{}'::jsonb, 'success', NULL, NULL);
  RETURN v_id;
END;
$function$;

DROP TRIGGER IF EXISTS mfa_requirement_policies_validate ON public.mfa_requirement_policies;
CREATE TRIGGER mfa_requirement_policies_validate BEFORE INSERT OR UPDATE ON public.mfa_requirement_policies
  FOR EACH ROW EXECUTE FUNCTION public.mfa_validate_org_v1();
DROP TRIGGER IF EXISTS mfa_recovery_codes_validate ON public.mfa_recovery_codes;
CREATE TRIGGER mfa_recovery_codes_validate BEFORE INSERT OR UPDATE ON public.mfa_recovery_codes
  FOR EACH ROW EXECUTE FUNCTION public.mfa_validate_org_v1();
DROP TRIGGER IF EXISTS mfa_backup_factors_validate ON public.mfa_backup_factors;
CREATE TRIGGER mfa_backup_factors_validate BEFORE INSERT OR UPDATE ON public.mfa_backup_factors
  FOR EACH ROW EXECUTE FUNCTION public.mfa_validate_org_v1();
DROP TRIGGER IF EXISTS mfa_break_glass_requests_validate ON public.mfa_break_glass_requests;
CREATE TRIGGER mfa_break_glass_requests_validate BEFORE INSERT OR UPDATE ON public.mfa_break_glass_requests
  FOR EACH ROW EXECUTE FUNCTION public.mfa_validate_org_v1();
DROP TRIGGER IF EXISTS mfa_break_glass_approvals_validate ON public.mfa_break_glass_approvals;
CREATE TRIGGER mfa_break_glass_approvals_validate BEFORE INSERT OR UPDATE ON public.mfa_break_glass_approvals
  FOR EACH ROW EXECUTE FUNCTION public.mfa_validate_org_v1();

-- Concurrent role assignments may tighten but cannot relax the tenant minimum.
CREATE FUNCTION public.mfa_effective_policy_v1(p_org UUID, p_user UUID, p_support_org UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql STABLE SET search_path TO pg_catalog, pg_temp AS $function$
  SELECT jsonb_build_object(
    'organization_id', p_org, 'required', coalesce(max(required_aal) >= 2 OR bool_or(require_phishing_resistant), false),
    'required_aal', coalesce(max(required_aal), 1),
    'require_phishing_resistant', coalesce(bool_or(require_phishing_resistant), false),
    'recovery_codes_enabled', coalesce(bool_and(recovery_codes_enabled), true),
    'break_glass_enabled', coalesce(bool_and(break_glass_enabled), true),
    'webauthn_ready', coalesce(bool_and(webauthn_ready), true)
  ) FROM public.mfa_requirement_policies p
  WHERE p.organization_id IN (p_org, p_support_org) AND p.is_active AND (p.scope_type = 'tenant' OR EXISTS (
    SELECT 1 FROM public.rbac_user_role_assignments a JOIN public.rbac_roles r ON r.id = a.role_id
    WHERE a.organization_id = p.organization_id AND a.user_id = p_user AND a.role_id = p.role_id
      AND a.revoked_at IS NULL AND r.is_active AND r.organization_id = p.organization_id
  ))
$function$;
REVOKE ALL ON FUNCTION public.mfa_effective_policy_v1(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;

CREATE OR REPLACE FUNCTION public.mfa_policy_for_user_v1(p_user_id UUID DEFAULT auth.uid())
RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_org UUID;
BEGIN
  SELECT organization_id INTO v_org FROM public.users WHERE id = p_user_id AND id = auth.uid();
  IF v_org IS NULL THEN RAISE EXCEPTION 'Authenticated user required' USING ERRCODE = '42501'; END IF;
  -- A support session must satisfy both the staff and the visited tenant's policy.
  RETURN public.mfa_effective_policy_v1(v_org, p_user_id, public.current_user_org_id());
END;
$function$;

CREATE OR REPLACE FUNCTION public.mfa_webauthn_readiness_v1()
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
  SELECT jsonb_build_object('ready', COALESCE((public.mfa_policy_for_user_v1()->>'webauthn_ready')::boolean, TRUE),
    'factor_type', 'webauthn', 'phishing_resistant', TRUE)
$function$;

CREATE OR REPLACE FUNCTION public.mfa_issue_recovery_codes_v1(p_user_id UUID DEFAULT auth.uid(), p_count INTEGER DEFAULT 10)
RETURNS TABLE(code TEXT) LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_org UUID; v_code TEXT; v_count INTEGER := 0;
BEGIN
  IF p_user_id IS NULL OR (p_user_id IS DISTINCT FROM auth.uid() AND auth.role() IS DISTINCT FROM 'service_role') THEN
    RAISE EXCEPTION 'Only the user or service role may issue recovery codes' USING ERRCODE = '42501';
  END IF;
  IF p_count IS NULL OR p_count < 1 OR p_count > 20 THEN RAISE EXCEPTION 'Recovery code count must be between 1 and 20' USING ERRCODE = '22023'; END IF;
  SELECT organization_id INTO v_org FROM public.users WHERE id = p_user_id FOR UPDATE;
  IF (public.mfa_effective_policy_v1(v_org, p_user_id)->>'recovery_codes_enabled')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'Recovery codes disabled' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL THEN RAISE EXCEPTION 'User not found' USING ERRCODE = '22023'; END IF;
  UPDATE public.mfa_recovery_codes SET revoked_at = now() WHERE user_id = p_user_id AND used_at IS NULL AND revoked_at IS NULL;
  WHILE v_count < p_count LOOP
    v_code := upper(encode(extensions.gen_random_bytes(8), 'hex'));
    INSERT INTO public.mfa_recovery_codes (organization_id, user_id, code_hash)
      VALUES (v_org, p_user_id, extensions.digest(v_code, 'sha256')) ON CONFLICT DO NOTHING;
    IF FOUND THEN v_count := v_count + 1; code := v_code; RETURN NEXT; END IF;
  END LOOP;
  PERFORM public.record_audit_event_v1('auth.recovery_codes_issued', 'mfa_recovery_codes', p_user_id::text, v_org,
    jsonb_build_object('count', p_count), '{}'::jsonb, 'success', 'Recovery codes issued', NULL);
END;
$function$;

CREATE OR REPLACE FUNCTION public.mfa_consume_recovery_code_v1(p_code TEXT, p_user_id UUID DEFAULT auth.uid())
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $function$
DECLARE v_row public.mfa_recovery_codes%ROWTYPE; v_org UUID;
BEGIN
  IF p_user_id IS NULL OR auth.uid() IS NULL OR p_user_id <> auth.uid() OR p_code IS NULL OR length(p_code) > 128 THEN RETURN FALSE; END IF;
  v_org := public.current_user_org_id();
  IF (public.mfa_policy_for_user_v1()->>'recovery_codes_enabled')::boolean IS NOT TRUE THEN RETURN FALSE; END IF;
  SELECT * INTO v_row FROM public.mfa_recovery_codes WHERE user_id = p_user_id AND organization_id = v_org
    AND used_at IS NULL AND revoked_at IS NULL AND code_hash = extensions.digest(upper(btrim(p_code)), 'sha256') FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN
    PERFORM public.record_audit_event_v1('auth.recovery_code_rejected', 'mfa_recovery_code', p_user_id::text, public.current_user_org_id(), NULL, '{}'::jsonb, 'denied', 'Invalid or used recovery code', NULL);
    RETURN FALSE;
  END IF;
  UPDATE public.mfa_recovery_codes SET used_at = now() WHERE id = v_row.id;
  PERFORM public.record_audit_event_v1('auth.recovery_code_consumed', 'mfa_recovery_code', v_row.id::text, v_org, NULL, '{}'::jsonb, 'success', NULL, NULL);
  RETURN TRUE;
END;
$function$;

CREATE OR REPLACE FUNCTION public.mfa_register_backup_factor_v1(p_factor_id TEXT, p_factor_type TEXT, p_friendly_name TEXT DEFAULT NULL)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_id UUID; v_org UUID := public.current_user_org_id(); v_user UUID := auth.uid();
BEGIN
  IF v_user IS NULL OR v_org IS NULL OR p_factor_id IS NULL OR p_factor_type NOT IN ('totp', 'webauthn', 'recovery') THEN RAISE EXCEPTION 'Invalid backup factor' USING ERRCODE = '22023'; END IF;
  IF p_factor_type = 'recovery' AND (public.mfa_policy_for_user_v1()->>'recovery_codes_enabled')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'Recovery codes disabled' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.mfa_backup_factors (organization_id, user_id, factor_id, factor_type, friendly_name)
    VALUES (v_org, v_user, btrim(p_factor_id), p_factor_type, NULLIF(btrim(p_friendly_name), ''))
    ON CONFLICT (organization_id, user_id, factor_id) DO UPDATE SET revoked_at = NULL, friendly_name = EXCLUDED.friendly_name
    RETURNING id INTO v_id;
  PERFORM public.record_audit_event_v1('auth.backup_factor_registered', 'mfa_backup_factor', v_id::text, v_org,
    jsonb_build_object('factor_type', p_factor_type), '{}'::jsonb, 'success', NULL, NULL);
  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.mfa_revoke_backup_factor_v1(p_factor_id TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_org UUID := public.current_user_org_id(); v_id UUID;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL THEN RAISE EXCEPTION 'Authenticated user required' USING ERRCODE = '42501'; END IF;
  UPDATE public.mfa_backup_factors SET revoked_at = now(), revoked_by = auth.uid()
    WHERE organization_id = v_org AND user_id = auth.uid() AND factor_id = btrim(p_factor_id) AND revoked_at IS NULL RETURNING id INTO v_id;
  IF v_id IS NULL THEN RETURN FALSE; END IF;
  PERFORM public.record_audit_event_v1('auth.backup_factor_revoked', 'mfa_backup_factor', v_id::text, v_org, NULL, '{}'::jsonb, 'success', NULL, NULL);
  RETURN TRUE;
END;
$function$;

CREATE OR REPLACE FUNCTION public.mfa_request_break_glass_v1(p_target_user_id UUID, p_reason TEXT)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_org UUID := public.current_user_org_id(); v_id UUID;
BEGIN
  IF auth.uid() IS NULL OR v_org IS NULL OR p_target_user_id IS NULL OR length(btrim(p_reason)) < 10 THEN RAISE EXCEPTION 'Break-glass request is invalid' USING ERRCODE = '22023'; END IF;
  IF public.user_has_permission_v1('settings.write', v_org) IS NOT TRUE THEN RAISE EXCEPTION 'MFA break-glass permission denied' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = p_target_user_id AND organization_id = v_org) THEN RAISE EXCEPTION 'Target is outside the tenant' USING ERRCODE = '42501'; END IF;
  IF (public.mfa_effective_policy_v1(v_org, p_target_user_id)->>'break_glass_enabled')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'Break-glass disabled' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.mfa_break_glass_requests (organization_id, target_user_id, requested_by, reason)
    VALUES (v_org, p_target_user_id, auth.uid(), btrim(p_reason)) RETURNING id INTO v_id;
  PERFORM public.record_audit_event_v1('auth.break_glass_requested', 'mfa_break_glass_request', v_id::text, v_org, NULL, '{}'::jsonb, 'success', 'Dual approval required', NULL);
  RETURN v_id;
END;
$function$;

CREATE OR REPLACE FUNCTION public.mfa_approve_break_glass_v1(p_request_id UUID)
RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_request public.mfa_break_glass_requests%ROWTYPE; v_count INTEGER;
BEGIN
  IF auth.uid() IS NULL OR public.user_has_permission_v1('settings.approve', public.current_user_org_id()) IS NOT TRUE THEN
    RAISE EXCEPTION 'MFA break-glass approval permission denied' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_request FROM public.mfa_break_glass_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND OR v_request.organization_id IS DISTINCT FROM public.current_user_org_id() OR v_request.status <> 'pending' OR v_request.expires_at <= now() THEN
    RAISE EXCEPTION 'Break-glass request is unavailable' USING ERRCODE = '42501';
  END IF;
  IF (public.mfa_effective_policy_v1(v_request.organization_id, v_request.target_user_id)->>'break_glass_enabled')::boolean IS NOT TRUE THEN
    RAISE EXCEPTION 'Break-glass disabled' USING ERRCODE = '42501';
  END IF;
  IF auth.uid() IN (v_request.requested_by, v_request.target_user_id) THEN
    RAISE EXCEPTION 'Independent break-glass approver required' USING ERRCODE = '42501';
  END IF;
  INSERT INTO public.mfa_break_glass_approvals (request_id, organization_id, approver_user_id)
    VALUES (p_request_id, v_request.organization_id, auth.uid()) ON CONFLICT DO NOTHING;
  SELECT count(*) INTO v_count FROM public.mfa_break_glass_approvals WHERE request_id = p_request_id;
  IF v_count >= 2 THEN UPDATE public.mfa_break_glass_requests SET status = 'approved' WHERE id = p_request_id; END IF;
  PERFORM public.record_audit_event_v1('auth.break_glass_approved', 'mfa_break_glass_request', p_request_id::text, v_request.organization_id,
    jsonb_build_object('approval_count', v_count), '{}'::jsonb, 'success', NULL, NULL);
  RETURN v_count;
END;
$function$;

CREATE OR REPLACE FUNCTION public.mfa_complete_break_glass_v1(p_request_id UUID)
RETURNS BOOLEAN LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, pg_temp AS $function$
DECLARE v_org UUID; v_count INTEGER; v_target UUID;
BEGIN
  IF auth.uid() IS NULL OR public.user_has_permission_v1('settings.approve', public.current_user_org_id()) IS NOT TRUE THEN
    RAISE EXCEPTION 'MFA break-glass completion permission denied' USING ERRCODE = '42501';
  END IF;
  SELECT organization_id, target_user_id INTO v_org, v_target FROM public.mfa_break_glass_requests WHERE id = p_request_id AND status = 'approved' AND expires_at > now() FOR UPDATE;
  IF v_org IS NULL OR v_org IS DISTINCT FROM public.current_user_org_id() THEN RETURN FALSE; END IF;
  SELECT count(*) INTO v_count FROM public.mfa_break_glass_approvals WHERE request_id = p_request_id;
  IF v_count < 2 OR (public.mfa_effective_policy_v1(v_org, v_target)->>'break_glass_enabled')::boolean IS NOT TRUE THEN RETURN FALSE; END IF;
  UPDATE public.mfa_break_glass_requests SET status = 'completed', completed_at = now() WHERE id = p_request_id;
  PERFORM public.record_audit_event_v1('auth.break_glass_completed', 'mfa_break_glass_request', p_request_id::text, v_org, NULL, '{}'::jsonb, 'success', NULL, NULL);
  RETURN TRUE;
END;
$function$;

ALTER TABLE public.mfa_requirement_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mfa_recovery_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mfa_backup_factors ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mfa_break_glass_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mfa_break_glass_approvals ENABLE ROW LEVEL SECURITY;
CREATE TRIGGER trg_mfa_requirement_policies_set_updated_at BEFORE UPDATE ON public.mfa_requirement_policies
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes) VALUES
  ('public', 'mfa_requirement_policies', TRUE, TRUE, FALSE, 'Policy changes emit scoped audit events.'),
  ('public', 'mfa_recovery_codes', FALSE, FALSE, FALSE, 'Issuance and use are audited without code hashes.'),
  ('public', 'mfa_backup_factors', FALSE, FALSE, FALSE, 'Enrollment and revocation emit scoped audit events.'),
  ('public', 'mfa_break_glass_requests', TRUE, FALSE, FALSE, 'Recovery lifecycle events omit private reasons.'),
  ('public', 'mfa_break_glass_approvals', FALSE, FALSE, FALSE, 'Each independent approval is audited.');
REVOKE ALL ON public.mfa_requirement_policies, public.mfa_recovery_codes, public.mfa_backup_factors, public.mfa_break_glass_requests, public.mfa_break_glass_approvals FROM PUBLIC, anon, authenticated, ui_rpc_executor;
GRANT SELECT ON public.mfa_requirement_policies, public.mfa_backup_factors, public.mfa_break_glass_requests, public.mfa_break_glass_approvals TO authenticated;
GRANT ALL ON public.mfa_requirement_policies, public.mfa_recovery_codes, public.mfa_backup_factors, public.mfa_break_glass_requests, public.mfa_break_glass_approvals TO service_role;
CREATE POLICY mfa_requirement_policies_tenant_read ON public.mfa_requirement_policies FOR SELECT TO authenticated, ui_rpc_executor USING (organization_id = public.current_user_org_id());
CREATE POLICY mfa_recovery_codes_service ON public.mfa_recovery_codes FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY mfa_backup_factors_self_read ON public.mfa_backup_factors FOR SELECT TO authenticated, ui_rpc_executor USING (organization_id = public.current_user_org_id() AND user_id = auth.uid());
CREATE POLICY mfa_break_glass_requests_tenant_read ON public.mfa_break_glass_requests FOR SELECT TO authenticated, ui_rpc_executor USING (organization_id = public.current_user_org_id() AND (requested_by = auth.uid() OR target_user_id = auth.uid()));
CREATE POLICY mfa_break_glass_approvals_tenant_read ON public.mfa_break_glass_approvals FOR SELECT TO authenticated, ui_rpc_executor
  USING (organization_id = public.current_user_org_id() AND (approver_user_id = auth.uid() OR EXISTS (
    SELECT 1 FROM public.mfa_break_glass_requests r WHERE r.id = request_id)));

CREATE VIEW api.mfa_requirement_policies WITH (security_invoker=true) AS SELECT * FROM public.mfa_requirement_policies;
CREATE VIEW api.mfa_backup_factors WITH (security_invoker=true) AS SELECT * FROM public.mfa_backup_factors;
CREATE VIEW api.mfa_break_glass_requests WITH (security_invoker=true) AS SELECT * FROM public.mfa_break_glass_requests;
CREATE VIEW api.mfa_break_glass_approvals WITH (security_invoker=true) AS SELECT * FROM public.mfa_break_glass_approvals;
REVOKE ALL ON api.mfa_requirement_policies, api.mfa_backup_factors, api.mfa_break_glass_requests, api.mfa_break_glass_approvals FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT SELECT ON api.mfa_requirement_policies, api.mfa_backup_factors, api.mfa_break_glass_requests, api.mfa_break_glass_approvals TO authenticated;

REVOKE ALL ON FUNCTION public.mfa_policy_for_user_v1(UUID), public.mfa_upsert_requirement_policy_v1(TEXT, UUID, SMALLINT, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN), public.mfa_webauthn_readiness_v1(), public.mfa_issue_recovery_codes_v1(UUID, INTEGER), public.mfa_consume_recovery_code_v1(TEXT, UUID), public.mfa_register_backup_factor_v1(TEXT, TEXT, TEXT), public.mfa_revoke_backup_factor_v1(TEXT), public.mfa_request_break_glass_v1(UUID, TEXT), public.mfa_approve_break_glass_v1(UUID), public.mfa_complete_break_glass_v1(UUID) FROM PUBLIC, anon, authenticated, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.mfa_policy_for_user_v1(UUID), public.mfa_upsert_requirement_policy_v1(TEXT, UUID, SMALLINT, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN), public.mfa_webauthn_readiness_v1(), public.mfa_issue_recovery_codes_v1(UUID, INTEGER), public.mfa_consume_recovery_code_v1(TEXT, UUID), public.mfa_register_backup_factor_v1(TEXT, TEXT, TEXT), public.mfa_revoke_backup_factor_v1(TEXT), public.mfa_request_break_glass_v1(UUID, TEXT), public.mfa_approve_break_glass_v1(UUID), public.mfa_complete_break_glass_v1(UUID) TO service_role;
GRANT USAGE ON SCHEMA api TO authenticated;
CREATE OR REPLACE FUNCTION api.mfa_policy_for_user_v1(p_user_id UUID DEFAULT auth.uid()) RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.mfa_policy_for_user_v1(p_user_id) $$;
CREATE OR REPLACE FUNCTION api.mfa_upsert_requirement_policy_v1(p_scope_type TEXT, p_role_id UUID DEFAULT NULL, p_required_aal SMALLINT DEFAULT 2, p_require_phishing_resistant BOOLEAN DEFAULT FALSE, p_recovery_codes_enabled BOOLEAN DEFAULT TRUE, p_break_glass_enabled BOOLEAN DEFAULT TRUE, p_webauthn_ready BOOLEAN DEFAULT TRUE) RETURNS UUID LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.mfa_upsert_requirement_policy_v1(p_scope_type, p_role_id, p_required_aal, p_require_phishing_resistant, p_recovery_codes_enabled, p_break_glass_enabled, p_webauthn_ready) $$;
CREATE OR REPLACE FUNCTION api.mfa_webauthn_readiness_v1() RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.mfa_webauthn_readiness_v1() $$;
CREATE OR REPLACE FUNCTION api.mfa_issue_recovery_codes_v1(p_user_id UUID DEFAULT auth.uid(), p_count INTEGER DEFAULT 10) RETURNS TABLE(code TEXT) LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$ SELECT * FROM public.mfa_issue_recovery_codes_v1(p_user_id, p_count) $$;
CREATE OR REPLACE FUNCTION api.mfa_consume_recovery_code_v1(p_code TEXT, p_user_id UUID DEFAULT auth.uid()) RETURNS BOOLEAN LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.mfa_consume_recovery_code_v1(p_code, p_user_id) $$;
CREATE OR REPLACE FUNCTION api.mfa_register_backup_factor_v1(p_factor_id TEXT, p_factor_type TEXT, p_friendly_name TEXT DEFAULT NULL) RETURNS UUID LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.mfa_register_backup_factor_v1(p_factor_id, p_factor_type, p_friendly_name) $$;
CREATE OR REPLACE FUNCTION api.mfa_revoke_backup_factor_v1(p_factor_id TEXT) RETURNS BOOLEAN LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.mfa_revoke_backup_factor_v1(p_factor_id) $$;
CREATE OR REPLACE FUNCTION api.mfa_request_break_glass_v1(p_target_user_id UUID, p_reason TEXT) RETURNS UUID LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.mfa_request_break_glass_v1(p_target_user_id, p_reason) $$;
CREATE OR REPLACE FUNCTION api.mfa_approve_break_glass_v1(p_request_id UUID) RETURNS INTEGER LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.mfa_approve_break_glass_v1(p_request_id) $$;
CREATE OR REPLACE FUNCTION api.mfa_complete_break_glass_v1(p_request_id UUID) RETURNS BOOLEAN LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$ SELECT public.mfa_complete_break_glass_v1(p_request_id) $$;
REVOKE ALL ON FUNCTION api.mfa_policy_for_user_v1(UUID), api.mfa_upsert_requirement_policy_v1(TEXT, UUID, SMALLINT, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN), api.mfa_webauthn_readiness_v1(), api.mfa_issue_recovery_codes_v1(UUID, INTEGER), api.mfa_consume_recovery_code_v1(TEXT, UUID), api.mfa_register_backup_factor_v1(TEXT, TEXT, TEXT), api.mfa_revoke_backup_factor_v1(TEXT), api.mfa_request_break_glass_v1(UUID, TEXT), api.mfa_approve_break_glass_v1(UUID), api.mfa_complete_break_glass_v1(UUID) FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION api.mfa_policy_for_user_v1(UUID), api.mfa_upsert_requirement_policy_v1(TEXT, UUID, SMALLINT, BOOLEAN, BOOLEAN, BOOLEAN, BOOLEAN), api.mfa_webauthn_readiness_v1(), api.mfa_issue_recovery_codes_v1(UUID, INTEGER), api.mfa_consume_recovery_code_v1(TEXT, UUID), api.mfa_register_backup_factor_v1(TEXT, TEXT, TEXT), api.mfa_revoke_backup_factor_v1(TEXT), api.mfa_request_break_glass_v1(UUID, TEXT), api.mfa_approve_break_glass_v1(UUID), api.mfa_complete_break_glass_v1(UUID) TO authenticated;

COMMIT;
