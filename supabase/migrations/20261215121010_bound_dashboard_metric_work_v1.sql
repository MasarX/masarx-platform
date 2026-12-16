-- Each dashboard count resolves this registry. Expand each resource array once per call.
BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE OR REPLACE FUNCTION public.ui_rpc_registry_v1(p_scope_type text, p_scope_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_global JSONB := public.resolve_settings_merged('ui_read_registry', public.get_root_scope_type_key_v1(), NULL);
  v_merged JSONB := public.resolve_settings_merged('ui_read_registry', p_scope_type, p_scope_id);
  v_resources JSONB;
BEGIN
  -- When the scoped resources are already canonical, reuse the array as-is.
  -- Missing or duplicate keys still need the ordered first-match join below.
  IF (v_merged->'resources') = (v_global->'resources') AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_global->'resources') AS entry
     GROUP BY entry->>'key'
    HAVING entry->>'key' IS NULL OR count(*) > 1
  ) THEN
    RETURN v_merged;
  END IF;

  -- Keep the first global match per key, even if the global registry has duplicates.
  WITH global_resources AS MATERIALIZED (
    SELECT DISTINCT ON (entry->>'key') entry->>'key' AS resource_key, entry AS canonical
      FROM jsonb_array_elements(COALESCE(v_global->'resources', '[]'::jsonb))
           WITH ORDINALITY AS source(entry, position)
     ORDER BY entry->>'key', position
  )
  -- Scoped presentation may narrow a resource, but cannot select a new security boundary.
  SELECT COALESCE(jsonb_agg(
    canonical || (resource - ARRAY['key','relation','read_relation','read_scope_types','id_column','scope_columns','scope','columns',
      'capability_read','capability_write','select','filters','base_filter','allow_delete'])
    ORDER BY ordinal), '[]'::jsonb)
    INTO v_resources
    FROM jsonb_array_elements(COALESCE(v_merged->'resources', '[]'::jsonb)) WITH ORDINALITY AS merged(resource, ordinal)
    JOIN global_resources ON resource_key = resource->>'key';
  RETURN jsonb_set(COALESCE(v_merged, '{}'::jsonb), '{resources}', v_resources);
END;
$function$;

REVOKE ALL ON FUNCTION public.ui_rpc_registry_v1(text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_rpc_registry_v1(text, uuid) TO ui_rpc_executor;

CREATE OR REPLACE FUNCTION public.workflow_template_scope_allowed(p_scope_type text, p_scope_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_org UUID := public.current_user_org_id();
  v_scope_type TEXT;
BEGIN
  IF NOT public.workflow_template_scope_contract_valid_v1(p_scope_type, p_scope_id) THEN
    RETURN FALSE;
  END IF;

  IF public.is_platform_user() THEN
    RETURN TRUE;
  END IF;

  IF v_org IS NULL THEN
    RETURN FALSE;
  END IF;

  IF p_scope_type = public.get_root_scope_type_key_v1() THEN
    RETURN TRUE;
  END IF;

  -- Resolve narrower scopes only on the paths that use them. RLS checks each template row.
  v_scope_type := public.current_user_scope_type();
  IF p_scope_type = 'tenant' THEN
    RETURN v_scope_type = 'tenant' AND p_scope_id = v_org;
  END IF;

  IF p_scope_type = 'client' THEN
    IF v_scope_type = 'tenant' THEN
      RETURN EXISTS (
        SELECT 1
        FROM public.clients c
        WHERE c.id = p_scope_id
          AND c.organization_id = v_org
      );
    END IF;

    IF v_scope_type = 'client' THEN
      RETURN p_scope_id = public.current_user_scope_id();
    END IF;

    RETURN FALSE;
  END IF;

  IF v_scope_type = 'tenant' THEN
    RETURN EXISTS (
      SELECT 1
      FROM public.senders s
      JOIN public.clients c ON c.id = s.client_id
      WHERE s.id = p_scope_id
        AND c.organization_id = v_org
    );
  END IF;

  IF v_scope_type = 'client' THEN
    RETURN EXISTS (
      SELECT 1
      FROM public.senders s
      WHERE s.id = p_scope_id
        AND s.client_id = public.current_user_client_id()
    );
  END IF;

  IF v_scope_type = 'sender' THEN
    RETURN p_scope_id = public.current_user_scope_id();
  END IF;

  RETURN FALSE;
END;
$function$;

REVOKE ALL ON FUNCTION public.workflow_template_scope_allowed(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workflow_template_scope_allowed(text, uuid)
  TO anon, authenticated, service_role, ui_rpc_executor;
COMMIT;
