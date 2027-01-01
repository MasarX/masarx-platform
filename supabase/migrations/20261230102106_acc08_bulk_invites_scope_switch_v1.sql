-- Track 6J / ACC-08, UI-05, UI-06.
-- Depends on Track 6B's hierarchy primitives from PR #3017
-- (organization_memberships, hierarchy_nodes, and is_in_scope_v1).
-- This migration is additive and keeps the existing invite lifecycle contract.
BEGIN;
SELECT pg_advisory_lock(hashtext('20261230102106_acc08_bulk_invites_scope_switch_v1'));
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

CREATE FUNCTION public.organization_switch_v1(p_organization_id UUID, p_node_id UUID DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_node public.hierarchy_nodes%ROWTYPE;
BEGIN
  IF auth.role() IS DISTINCT FROM 'authenticated' OR v_user IS NULL OR p_organization_id IS NULL THEN
    RAISE EXCEPTION 'organization_switch:authenticated_required' USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE(public.is_platform_user(), FALSE)
     AND NOT public.organization_membership_is_active_v1(v_user, p_organization_id) THEN
    RAISE EXCEPTION 'organization_switch:membership_required' USING ERRCODE = '42501';
  END IF;
  SELECT n.* INTO v_node FROM public.hierarchy_nodes n
   WHERE n.organization_id = p_organization_id AND n.is_active
     AND (n.id = p_node_id OR (p_node_id IS NULL AND n.source_table = 'organizations' AND n.source_id = p_organization_id))
     AND public.organization_access_open_v1(n.organization_id)
     AND public.is_in_scope_v1(n.id, v_user);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'organization_switch:node_denied' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object(
    'organization_id', v_node.organization_id, 'node_id', v_node.id,
    'label_en', v_node.label_en, 'label_ar', v_node.label_ar,
    'scope_key', CASE WHEN v_node.node_type = 'org' THEN 'organization:' || v_node.organization_id
                      ELSE 'hierarchy:' || v_node.id END
  );
END;
$function$;

CREATE FUNCTION public.hierarchy_scope_rows_v1()
RETURNS TABLE (id UUID, organization_id UUID, node_type TEXT, node_key TEXT, label_en TEXT,
               label_ar TEXT, is_active BOOLEAN, source_table TEXT, source_id UUID)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
BEGIN
  IF auth.role() IS DISTINCT FROM 'authenticated' OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'hierarchy_scope:authenticated_required' USING ERRCODE = '42501';
  END IF;
  IF NOT COALESCE(public.is_platform_user(), FALSE)
     AND (v_org IS NULL OR NOT public.organization_membership_is_active_v1(auth.uid(), v_org)) THEN
    RAISE EXCEPTION 'hierarchy_scope:membership_required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT n.id, n.organization_id, n.node_type, n.node_key, n.label_en, n.label_ar,
           n.is_active, n.source_table, n.source_id
      FROM public.hierarchy_nodes n
     WHERE n.is_active
       AND (public.is_platform_user() OR n.organization_id = v_org OR n.node_type = 'platform')
       AND public.is_in_scope_v1(n.id, auth.uid());
END;
$function$;
REVOKE ALL ON FUNCTION public.hierarchy_scope_rows_v1() FROM PUBLIC, anon, authenticated, service_role, ui_rpc_executor;

CREATE FUNCTION public.hierarchy_scope_nodes_v1()
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO public, pg_temp
AS $function$
  SELECT jsonb_build_object(
    'nodes', COALESCE(jsonb_agg(to_jsonb(n) ORDER BY n.node_type, n.label_en, n.id), '[]'::jsonb),
    'organization_id', public.current_user_org_id()
  ) FROM public.hierarchy_scope_rows_v1() n;
$function$;

CREATE TABLE public.tenant_user_invite_batches (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES public.organizations(id),
  actor_user_id UUID NOT NULL REFERENCES public.users(id),
  input_digest BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX tenant_user_invite_batches_org_idx ON public.tenant_user_invite_batches (organization_id);
CREATE INDEX tenant_user_invite_batches_actor_idx ON public.tenant_user_invite_batches (actor_user_id);
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'tenant_user_invite_batches', TRUE, FALSE, FALSE, 'Actor-scoped replay checks for invite validation. No recipient rows.');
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
  v_org UUID := public.current_user_org_id();
  v_count INT := CASE WHEN jsonb_typeof(p_rows) = 'array' THEN jsonb_array_length(p_rows) ELSE 0 END;
  v_invalid BIGINT;
  v_digest BYTEA;
  v_grant RECORD;
BEGIN
  IF auth.role() IS DISTINCT FROM 'authenticated' OR auth.uid() IS NULL OR v_org IS NULL THEN
    RAISE EXCEPTION 'tenant_user_invite_bulk:organization_required' USING ERRCODE = '42501';
  END IF;
  PERFORM public.assert_capability_v1('users.manage', 'tenant', v_org);
  IF p_batch_id IS NULL OR v_count NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'tenant_user_invite_bulk:invalid_batch' USING ERRCODE = '22023';
  END IF;
  SELECT ord INTO v_invalid FROM jsonb_array_elements(p_rows) WITH ORDINALITY AS r(item, ord)
   WHERE jsonb_typeof(item->'email') IS DISTINCT FROM 'string' OR length(btrim(item->>'email')) > 320
      OR lower(btrim(item->>'email')) !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
      OR jsonb_typeof(item->'full_name') IS DISTINCT FROM 'string' OR length(btrim(item->>'full_name')) NOT BETWEEN 1 AND 200
      OR jsonb_typeof(item->'user_type') IS DISTINCT FROM 'string' OR NULLIF(btrim(item->>'user_type'), '') IS NULL
      OR jsonb_typeof(item->'role_id') IS DISTINCT FROM 'string' OR NULLIF(btrim(item->>'role_id'), '') IS NULL
   ORDER BY ord LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'tenant_user_invite_bulk:invalid_row_%', v_invalid USING ERRCODE = '22023';
  END IF;
  -- Recheck each distinct grant even on replay. Validation never starts a provider operation.
  FOR v_grant IN SELECT DISTINCT btrim(item->>'user_type') AS kind, (item->>'role_id')::uuid AS role_id,
      COALESCE(NULLIF(item->>'access_scope_type', ''), 'tenant') AS scope_type,
      NULLIF(item->>'access_scope_id', '')::uuid AS scope_id FROM jsonb_array_elements(p_rows) AS r(item)
  LOOP
    IF public.tenant_user_invite_assert_v1(v_grant.kind, v_grant.role_id, v_grant.scope_type, v_grant.scope_id, NULL)
       IS DISTINCT FROM v_org THEN
      RAISE EXCEPTION 'tenant_user_invite_bulk:organization_required' USING ERRCODE = '42501';
    END IF;
  END LOOP;
  v_digest := sha256(convert_to(p_rows::text, 'UTF8'));
  INSERT INTO public.tenant_user_invite_batches (id, organization_id, actor_user_id, input_digest)
  VALUES (p_batch_id, v_org, auth.uid(), v_digest) ON CONFLICT (id) DO NOTHING;
  IF NOT FOUND AND NOT EXISTS (SELECT 1 FROM public.tenant_user_invite_batches b WHERE b.id = p_batch_id
      AND b.organization_id = v_org AND b.actor_user_id = auth.uid() AND b.input_digest = v_digest) THEN
    RAISE EXCEPTION 'tenant_user_invite_bulk:batch_conflict' USING ERRCODE = '42501';
  END IF;
  RETURN jsonb_build_object('batch_id', p_batch_id, 'count', v_count);
EXCEPTION WHEN invalid_text_representation THEN
  RAISE EXCEPTION 'tenant_user_invite_bulk:invalid_identifier' USING ERRCODE = '22023';
END;
$function$;

REVOKE ALL ON FUNCTION public.organization_switch_v1(UUID, UUID), public.hierarchy_scope_nodes_v1(),
  public.tenant_user_invite_bulk_prepare_v1(UUID, JSONB) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.organization_switch_v1(UUID, UUID), public.hierarchy_scope_nodes_v1(),
  public.tenant_user_invite_bulk_prepare_v1(UUID, JSONB) TO authenticated;

CREATE FUNCTION api.organization_switch_v1(p_organization_id UUID, p_node_id UUID DEFAULT NULL)
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, pg_temp
AS $function$ SELECT public.organization_switch_v1(p_organization_id, p_node_id) $function$;
CREATE FUNCTION api.hierarchy_scope_nodes_v1()
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, pg_temp
AS $function$ SELECT public.hierarchy_scope_nodes_v1() $function$;
CREATE FUNCTION api.tenant_user_invite_bulk_prepare_v1(p_batch_id UUID, p_rows JSONB)
RETURNS JSONB LANGUAGE sql SECURITY INVOKER SET search_path TO public, pg_temp
AS $function$ SELECT public.tenant_user_invite_bulk_prepare_v1(p_batch_id, p_rows) $function$;

REVOKE ALL ON FUNCTION api.organization_switch_v1(UUID, UUID), api.hierarchy_scope_nodes_v1(),
  api.tenant_user_invite_bulk_prepare_v1(UUID, JSONB) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION api.organization_switch_v1(UUID, UUID), api.hierarchy_scope_nodes_v1(),
  api.tenant_user_invite_bulk_prepare_v1(UUID, JSONB) TO authenticated;

SELECT pg_advisory_unlock(hashtext('20261230102106_acc08_bulk_invites_scope_switch_v1'));
COMMIT;
