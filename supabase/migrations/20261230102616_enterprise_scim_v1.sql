-- ACC-06 part 2: SCIM 2.0 tenant provisioning.
-- Bearer values are never persisted. Only SHA-256 digests and a display prefix are stored.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';
SELECT pg_advisory_xact_lock(hashtext('20261230102616_enterprise_scim_v1'));

CREATE TABLE public.enterprise_scim_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  token_digest TEXT NOT NULL CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  token_prefix TEXT NOT NULL CHECK (token_prefix ~ '^scim_[A-Za-z0-9]{6,16}$'),
  label TEXT NOT NULL CHECK (btrim(label) <> '' AND length(label) <= 120),
  active BOOLEAN NOT NULL DEFAULT true,
  expires_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ,
  UNIQUE (token_digest),
  UNIQUE (organization_id, token_prefix)
);
CREATE UNIQUE INDEX IF NOT EXISTS rbac_roles_organization_id_id_key ON public.rbac_roles (organization_id, id);

CREATE UNIQUE INDEX IF NOT EXISTS users_organization_id_id_key ON public.users (organization_id, id);
CREATE TABLE public.enterprise_scim_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL,
  external_id TEXT NOT NULL CHECK (btrim(external_id) <> '' AND length(external_id) <= 255),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, external_id),
  UNIQUE (organization_id, user_id),
  FOREIGN KEY (organization_id, user_id) REFERENCES public.users (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX enterprise_scim_users_org_idx ON public.enterprise_scim_users (organization_id, updated_at DESC);

CREATE TABLE public.enterprise_scim_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL CHECK (btrim(external_id) <> '' AND length(external_id) <= 255),
  display_name TEXT NOT NULL CHECK (btrim(display_name) <> '' AND length(display_name) <= 255),
  role_id UUID NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, external_id),
  UNIQUE (organization_id, id),
  CONSTRAINT enterprise_scim_groups_role_fk FOREIGN KEY (organization_id, role_id)
    REFERENCES public.rbac_roles (organization_id, id) ON DELETE RESTRICT
);
CREATE INDEX enterprise_scim_groups_org_idx ON public.enterprise_scim_groups (organization_id, updated_at DESC);

CREATE TABLE public.enterprise_scim_group_members (
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  group_id UUID NOT NULL,
  user_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, group_id, user_id),
  CONSTRAINT enterprise_scim_group_members_group_fk FOREIGN KEY (organization_id, group_id)
    REFERENCES public.enterprise_scim_groups (organization_id, id) ON DELETE CASCADE,
  CONSTRAINT enterprise_scim_group_members_user_fk FOREIGN KEY (organization_id, user_id)
    REFERENCES public.users (organization_id, id) ON DELETE CASCADE
);

CREATE TABLE public.enterprise_scim_idempotency (
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,200}$'),
  request_digest TEXT NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
  response_status INTEGER NOT NULL CHECK (response_status BETWEEN 200 AND 599),
  response_body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, idempotency_key)
);

CREATE TABLE public.enterprise_scim_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  token_id UUID REFERENCES public.enterprise_scim_tokens(id) ON DELETE SET NULL,
  operation TEXT NOT NULL CHECK (operation IN ('user.create','user.update','user.delete','group.create','group.update','group.delete','token.rotate')),
  resource_type TEXT NOT NULL CHECK (resource_type IN ('User','Group','Token')),
  resource_id UUID,
  idempotency_key TEXT,
  request_digest TEXT CHECK (request_digest IS NULL OR request_digest ~ '^[0-9a-f]{64}$'),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX enterprise_scim_audit_org_time_idx ON public.enterprise_scim_audit (organization_id, occurred_at DESC);

ALTER TABLE public.enterprise_scim_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_scim_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_scim_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_scim_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_scim_idempotency ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_scim_audit ENABLE ROW LEVEL SECURITY;

CREATE POLICY enterprise_scim_tokens_service ON public.enterprise_scim_tokens FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY enterprise_scim_users_service ON public.enterprise_scim_users FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY enterprise_scim_groups_service ON public.enterprise_scim_groups FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY enterprise_scim_group_members_service ON public.enterprise_scim_group_members FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY enterprise_scim_idempotency_service ON public.enterprise_scim_idempotency FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY enterprise_scim_audit_service ON public.enterprise_scim_audit FOR ALL TO service_role USING (true) WITH CHECK (true);

-- Only projections are read directly. All writes (including rotation audit) use the definer RPCs.
REVOKE ALL ON TABLE public.enterprise_scim_tokens, public.enterprise_scim_users, public.enterprise_scim_groups,
  public.enterprise_scim_group_members, public.enterprise_scim_idempotency, public.enterprise_scim_audit
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.enterprise_scim_users, public.enterprise_scim_groups,
  public.enterprise_scim_group_members TO service_role;

CREATE OR REPLACE FUNCTION public.enterprise_scim_authenticate_token_v1(p_token_digest TEXT)
RETURNS TABLE (organization_id UUID, token_id UUID)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF p_token_digest IS NULL OR p_token_digest !~ '^[0-9a-f]{64}$' THEN RETURN; END IF;
  RETURN QUERY
  UPDATE public.enterprise_scim_tokens t
     SET last_used_at = now()
   WHERE t.token_digest = p_token_digest
     AND t.active
     AND (t.expires_at IS NULL OR t.expires_at > now())
  RETURNING t.organization_id, t.id;
END;
$function$;
REVOKE ALL ON FUNCTION public.enterprise_scim_authenticate_token_v1(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enterprise_scim_authenticate_token_v1(TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.enterprise_scim_create_token_v1(p_organization_id UUID, p_token_digest TEXT, p_token_prefix TEXT, p_label TEXT)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_id UUID;
BEGIN
  IF p_token_digest !~ '^[0-9a-f]{64}$' OR p_token_prefix !~ '^scim_[A-Za-z0-9]{6,16}$' OR btrim(p_label) = '' THEN
    RAISE EXCEPTION 'invalid SCIM token parameters' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.enterprise_scim_tokens (organization_id, token_digest, token_prefix, label)
  VALUES (p_organization_id, p_token_digest, p_token_prefix, left(btrim(p_label), 120)) RETURNING id INTO v_id;
  RETURN v_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.enterprise_scim_create_token_v1(UUID, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enterprise_scim_create_token_v1(UUID, TEXT, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.enterprise_scim_rotate_token_v1(p_current_digest TEXT, p_next_digest TEXT, p_next_prefix TEXT)
RETURNS TABLE (organization_id UUID, token_id UUID)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE v_org UUID; v_old UUID;
BEGIN
  IF p_current_digest !~ '^[0-9a-f]{64}$' OR p_next_digest !~ '^[0-9a-f]{64}$'
     OR p_next_prefix !~ '^scim_[A-Za-z0-9]{6,16}$' THEN RETURN; END IF;
  SELECT t.organization_id, t.id INTO v_org, v_old
    FROM public.enterprise_scim_tokens t
   WHERE t.token_digest = p_current_digest AND t.active
     AND (t.expires_at IS NULL OR t.expires_at > now()) FOR UPDATE;
  IF v_org IS NULL THEN RETURN; END IF;
  UPDATE public.enterprise_scim_tokens SET active = false, revoked_at = now() WHERE id = v_old;
  INSERT INTO public.enterprise_scim_tokens (organization_id, token_digest, token_prefix, label)
    VALUES (v_org, p_next_digest, p_next_prefix, 'Rotated SCIM token')
    RETURNING id INTO token_id;
  INSERT INTO public.enterprise_scim_audit (organization_id, token_id, operation, resource_type, resource_id, request_digest, metadata)
    VALUES (v_org, v_old, 'token.rotate', 'Token', token_id, p_next_digest, '{"source":"scim","reason":"token_rotated"}');
  organization_id := v_org;
  RETURN NEXT;
END;
$function$;
REVOKE ALL ON FUNCTION public.enterprise_scim_rotate_token_v1(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enterprise_scim_rotate_token_v1(TEXT, TEXT, TEXT) TO service_role;

COMMENT ON TABLE public.enterprise_scim_audit IS 'Append-only SCIM provisioning audit. Bearer values and request bodies are excluded.';
COMMIT;
