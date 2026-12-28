-- A service that signs in with a name instead of a user id can write every record, and the audit names it.
BEGIN;
SET LOCAL lock_timeout = '10s';

-- The name of a signed-in service, or NULL for a person and for a sign-in without a name. The database role of the service
-- says which one it is; a service with the general role has only its name.
CREATE FUNCTION public.signed_in_service_v1()
RETURNS TEXT LANGUAGE sql STABLE SET search_path TO 'public', 'pg_temp' AS $$
  SELECT CASE WHEN public.signed_in_person_v1() IS NULL AND c.name IS NOT NULL AND c.role IS DISTINCT FROM 'authenticated' AND c.role IS DISTINCT FROM 'anon'
              THEN CASE WHEN c.role LIKE 'edge\_%' THEN c.role ELSE left(c.name, 60) END END
    FROM (SELECT COALESCE(NULLIF(current_setting('request.jwt.claim.sub', TRUE), ''), j.claims->>'sub') AS name, COALESCE(NULLIF(current_setting('request.jwt.claim.role', TRUE), ''), j.claims->>'role') AS role
            FROM (SELECT NULLIF(current_setting('request.jwt.claims', TRUE), '')::jsonb AS claims) j) c;
$$;

CREATE OR REPLACE FUNCTION public.audit_append_v1(p_organization_id uuid, p_action text, p_outcome text, p_resource_type text, p_resource_id text, p_resource_label text, p_changes jsonb, p_metadata jsonb, p_reason text, p_service_actor uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_id UUID;
  v_user UUID := public.signed_in_person_v1();
  v_service TEXT := CASE WHEN v_user IS NULL THEN public.signed_in_service_v1() END;
  v_actor_type TEXT;
  v_app TEXT;
BEGIN
  IF v_user IS NULL AND (v_service IS NOT NULL OR public.request_role_is_service_v1()) THEN
    v_user := p_service_actor;
    v_actor_type := 'service';
  END IF;
  IF v_user IS NOT NULL THEN
    SELECT CASE WHEN u.access_scope_type = 'platform' THEN 'platform' ELSE 'user' END
      INTO v_actor_type FROM public.users u WHERE u.id = v_user;
    v_actor_type := COALESCE(v_actor_type, 'user');
  END IF;

  -- The app names itself in this header, so it is a hint and not proof.
  BEGIN
    v_app := lower(left(NULLIF(btrim(current_setting('request.headers', true)::jsonb->>'x-client-info'), ''), 60));
  EXCEPTION WHEN invalid_text_representation THEN
    v_app := NULL;
  END;

  INSERT INTO public.audit_events (organization_id, category, action, outcome, actor_type, actor_user_id, source_app,
    resource_type, resource_id, resource_label, reason, changes, metadata, correlation_id)
  VALUES (COALESCE(p_organization_id, '00000000-0000-0000-0000-000000000000'), split_part(p_action, '.', 1), p_action,
    p_outcome, COALESCE(v_actor_type, 'system'), v_user, v_app, p_resource_type, p_resource_id,
    left(p_resource_label, 200), left(p_reason, 1000), public.audit_scrub_v1(p_changes),
    COALESCE(public.audit_scrub_v1(p_metadata), '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object('service', v_service)), public.current_correlation_id())
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.signed_in_service_v1() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.signed_in_service_v1() TO service_role;

COMMIT;
