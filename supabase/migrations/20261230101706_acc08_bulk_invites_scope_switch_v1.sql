-- Track 6J / ACC-08, UI-05, UI-06.
-- Depends on Track 6B's hierarchy primitives from PR #3017
-- (organization_memberships, hierarchy_nodes, and is_in_scope_v1).
-- This migration is additive and keeps the existing invite lifecycle contract.
BEGIN;
SELECT pg_advisory_lock(hashtext('20261230101706_acc08_bulk_invites_scope_switch_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE FUNCTION public.organization_switch_v1(p_organization_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org public.organizations%ROWTYPE;
BEGIN
  IF auth.role() <> 'authenticated' OR v_user IS NULL OR p_organization_id IS NULL THEN
    RAISE EXCEPTION 'organization_switch:authenticated_required' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_org FROM public.organizations WHERE id = p_organization_id;
  IF v_org.id IS NULL THEN
    RAISE EXCEPTION 'organization_switch:organization_not_found' USING ERRCODE = '22023';
  END IF;
  IF NOT COALESCE(public.is_platform_user(), FALSE)
     AND NOT public.organization_membership_is_active_v1(v_user, p_organization_id) THEN
    RAISE EXCEPTION 'organization_switch:membership_required' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'organization_id', v_org.id,
    'name', v_org.name,
    'scope_key', concat(v_user::text, ':', v_org.id::text)
  );
END;
$function$;

CREATE FUNCTION public.hierarchy_scope_nodes_v1()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
BEGIN
  IF auth.role() <> 'authenticated' OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'hierarchy_scope:authenticated_required' USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE(public.is_platform_user(), FALSE)
     AND (v_org IS NULL OR NOT public.organization_membership_is_active_v1(auth.uid(), v_org)) THEN
    RAISE EXCEPTION 'hierarchy_scope:membership_required' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'nodes', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', n.id, 'organization_id', n.organization_id, 'node_type', n.node_type,
        'node_key', n.node_key, 'label_en', n.label_en, 'label_ar', n.label_ar,
        'is_active', n.is_active, 'source_table', n.source_table, 'source_id', n.source_id
      ) ORDER BY n.node_type, n.label_en)
      FROM public.hierarchy_nodes n
      WHERE n.is_active
        AND (public.is_platform_user() OR n.organization_id = v_org OR n.node_type = 'platform')
    ), '[]'::jsonb),
    'organization_id', v_org
  );
END;
$function$;

CREATE TABLE public.tenant_user_invite_batches (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id),
  actor_user_id UUID NOT NULL REFERENCES public.users(id),
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT tenant_user_invite_batches_result_object_ck CHECK (jsonb_typeof(result) = 'object')
);
ALTER TABLE public.tenant_user_invite_batches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.tenant_user_invite_batches FROM PUBLIC, anon, authenticated, service_role;
CREATE POLICY tenant_user_invite_batches_service_policy ON public.tenant_user_invite_batches
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);

CREATE FUNCTION public.tenant_user_invite_bulk_prepare_v1(p_batch_id UUID, p_rows JSONB)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_item JSONB;
  v_index INTEGER := 0;
  v_request_id UUID;
  v_result JSONB := '[]'::jsonb;
  v_prepared JSONB;
  v_existing JSONB;
  v_org UUID := public.current_user_org_id();
BEGIN
  IF auth.role() <> 'authenticated' OR auth.uid() IS NULL OR p_batch_id IS NULL
     OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) = 0
     OR jsonb_array_length(p_rows) > 500 THEN
    RAISE EXCEPTION 'tenant_user_invite_bulk:invalid_batch' USING ERRCODE = '22023';
  END IF;
  SELECT b.result INTO v_existing
    FROM public.tenant_user_invite_batches b
   WHERE b.id = p_batch_id AND b.actor_user_id = auth.uid();
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_bulk:organization_required' USING ERRCODE = '42501';
  END IF;
  IF v_existing IS NOT NULL THEN RETURN v_existing; END IF;
  IF EXISTS (SELECT 1 FROM public.tenant_user_invite_batches WHERE id = p_batch_id) THEN
    RAISE EXCEPTION 'tenant_user_invite_bulk:batch_owned_by_another_actor' USING ERRCODE = '42501';
  END IF;
  FOR v_item IN SELECT value FROM jsonb_array_elements(p_rows) LOOP
    v_index := v_index + 1;
    IF jsonb_typeof(v_item) <> 'object'
       OR NULLIF(btrim(v_item->>'email'), '') IS NULL
       OR NULLIF(btrim(v_item->>'full_name'), '') IS NULL
       OR NULLIF(btrim(v_item->>'user_type'), '') IS NULL
       OR NULLIF(btrim(v_item->>'role_id'), '') IS NULL THEN
      RAISE EXCEPTION 'tenant_user_invite_bulk:invalid_row_%', v_index USING ERRCODE = '22023';
    END IF;
    v_request_id := gen_random_uuid();
    v_prepared := public.tenant_user_invite_prepare_v1(v_request_id, jsonb_build_object(
      'action', 'invite',
      'email', lower(btrim(v_item->>'email')),
      'full_name', btrim(v_item->>'full_name'),
      'user_type', btrim(v_item->>'user_type'),
      'role_id', v_item->>'role_id',
      'access_scope_type', COALESCE(NULLIF(v_item->>'access_scope_type', ''), 'tenant'),
      'access_scope_id', NULLIF(v_item->>'access_scope_id', '')
    ));
    v_result := v_result || jsonb_build_array(jsonb_build_object(
      'index', v_index, 'request_id', v_request_id, 'email', lower(btrim(v_item->>'email')),
      'prepared', TRUE, 'receipt', v_prepared
    ));
  END LOOP;
  v_existing := jsonb_build_object('batch_id', p_batch_id, 'count', v_index, 'rows', v_result);
  INSERT INTO public.tenant_user_invite_batches (id, organization_id, actor_user_id, result)
  VALUES (p_batch_id, COALESCE(v_org, (SELECT organization_id FROM public.users WHERE id = auth.uid())), auth.uid(), v_existing);
  RETURN v_existing;
END;
$function$;

REVOKE ALL ON FUNCTION public.organization_switch_v1(UUID), public.hierarchy_scope_nodes_v1(),
  public.tenant_user_invite_bulk_prepare_v1(UUID, JSONB) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.organization_switch_v1(UUID), public.hierarchy_scope_nodes_v1(),
  public.tenant_user_invite_bulk_prepare_v1(UUID, JSONB) TO authenticated;

CREATE FUNCTION api.organization_switch_v1(p_organization_id UUID)
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, pg_temp
AS $function$ SELECT public.organization_switch_v1(p_organization_id) $function$;
CREATE FUNCTION api.hierarchy_scope_nodes_v1()
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, pg_temp
AS $function$ SELECT public.hierarchy_scope_nodes_v1() $function$;
CREATE FUNCTION api.tenant_user_invite_bulk_prepare_v1(p_batch_id UUID, p_rows JSONB)
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, pg_temp
AS $function$ SELECT public.tenant_user_invite_bulk_prepare_v1(p_batch_id, p_rows) $function$;

REVOKE ALL ON FUNCTION api.organization_switch_v1(UUID), api.hierarchy_scope_nodes_v1(),
  api.tenant_user_invite_bulk_prepare_v1(UUID, JSONB) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.organization_switch_v1(UUID), api.hierarchy_scope_nodes_v1(),
  api.tenant_user_invite_bulk_prepare_v1(UUID, JSONB) TO authenticated;

SELECT pg_advisory_unlock(hashtext('20261230101706_acc08_bulk_invites_scope_switch_v1'));
COMMIT;
