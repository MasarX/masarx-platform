-- People save their own views of a list (filters, columns, sort, row height) and may share one.
--
-- Until now a named view lived in one browser, and only an administrator could publish views, through the
-- ui_table_views setting. A saved view belongs to one person. A shared one is also shown to people of the same
-- organization who have the same reach: a view shared by an organization account is not shown to client or sender
-- accounts, and a client's view stays with that client.
--
-- Sharing changes what other people see, so it needs settings.request, the capability that ui_table_views already
-- asks for. No role gains a capability. Views from ui_table_views are returned beside the saved ones to callers with
-- settings.read, which ui_table_views_v1 also requires.
--
-- Limits: 16 kB a view, 80 characters a name, 30 views a person in one list and 300 in all.
--
-- Effective grants: both tables are closed to PUBLIC, anon and authenticated. EXECUTE on the four api functions and
-- their public bodies goes to authenticated and service_role. A service caller has no user and is refused.
BEGIN;
SET LOCAL lock_timeout = '10s';

INSERT INTO public.lookup_values (lookup_definition_id, value, label, description, status)
SELECT ld.id, 'ui_saved_view', 'Saved list view', 'A list view was shared or stopped being shared.', 'active'
FROM public.lookup_definitions ld
WHERE ld.category = 'decision_category'
ON CONFLICT (lookup_definition_id, value) DO NOTHING;

CREATE TABLE public.ui_saved_views (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  -- Who may see it once shared: the reach its owner had when it was last saved.
  scope_type text NOT NULL,
  scope_id uuid,
  list_key text NOT NULL CHECK (list_key ~ '^[a-z0-9][a-z0-9_.:-]{0,119}$'),
  name text NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 80),
  config jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object' AND octet_length(config::text) <= 16384),
  is_shared boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ui_saved_views_owner_name_idx
  ON public.ui_saved_views (user_id, organization_id, list_key, lower(name));
CREATE INDEX ui_saved_views_shared_idx
  ON public.ui_saved_views (organization_id, list_key) WHERE is_shared;
CREATE INDEX idx_ui_saved_views__organization_id__fk ON public.ui_saved_views (organization_id);
CREATE TRIGGER trg_ui_saved_views_set_updated_at BEFORE UPDATE ON public.ui_saved_views
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- The view a person's list opens with. It may be a view somebody else shared.
CREATE TABLE public.ui_saved_view_defaults (
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  list_key text NOT NULL,
  view_id uuid NOT NULL REFERENCES public.ui_saved_views(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, list_key)
);
CREATE INDEX idx_ui_saved_view_defaults__view_id__fk ON public.ui_saved_view_defaults (view_id);

ALTER TABLE public.ui_saved_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ui_saved_view_defaults ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ui_saved_views, public.ui_saved_view_defaults
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ui_saved_views TO postgres;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ui_saved_view_defaults TO postgres;

-- The browser has no grant on the tables. These rows state the same rule as the functions below, so a later grant
-- cannot open another person's view.
CREATE POLICY ui_saved_views_own ON public.ui_saved_views FOR ALL TO authenticated, ui_rpc_executor
  USING (user_id = (SELECT auth.uid()) AND organization_id = (SELECT public.current_user_org_id()))
  WITH CHECK (user_id = (SELECT auth.uid()) AND organization_id = (SELECT public.current_user_org_id())
    AND NOT is_shared);
CREATE POLICY ui_saved_views_shared ON public.ui_saved_views FOR SELECT TO authenticated, ui_rpc_executor
  USING (is_shared
    AND organization_id = (SELECT public.current_user_org_id())
    AND scope_type = (SELECT public.current_user_scope_type())
    AND scope_id IS NOT DISTINCT FROM (SELECT public.current_user_scope_id()));
CREATE POLICY ui_saved_view_defaults_own ON public.ui_saved_view_defaults FOR ALL TO authenticated, ui_rpc_executor
  USING (user_id = (SELECT auth.uid())) WITH CHECK (user_id = (SELECT auth.uid()));
-- Server jobs keep the usual row access. They have no grant on the tables either.
CREATE POLICY ui_saved_views_service ON public.ui_saved_views FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY ui_saved_view_defaults_service ON public.ui_saved_view_defaults FOR ALL TO service_role
  USING (true) WITH CHECK (true);

INSERT INTO public.table_contracts (
  table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes
) VALUES
  ('public', 'ui_saved_views', TRUE, TRUE, FALSE,
   'Personal list views, reached only through the api functions. Sharing is recorded in decision_log.'),
  ('public', 'ui_saved_view_defaults', TRUE, FALSE, FALSE,
   'The list view each person starts with, reached only through the api functions.');

CREATE FUNCTION public.ui_saved_view_json_v1(p_view public.ui_saved_views)
RETURNS jsonb LANGUAGE sql STABLE SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT jsonb_build_object(
    'id', p_view.id,
    'name', p_view.name,
    'config', p_view.config,
    'is_shared', p_view.is_shared,
    'is_own', p_view.user_id = auth.uid(),
    'owner_name', CASE WHEN p_view.user_id = auth.uid() THEN NULL
      ELSE (SELECT u.full_name FROM public.users u WHERE u.id = p_view.user_id) END,
    'updated_at', p_view.updated_at
  );
$function$;
REVOKE ALL ON FUNCTION public.ui_saved_view_json_v1(public.ui_saved_views)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_saved_view_json_v1(public.ui_saved_views) TO postgres;

CREATE FUNCTION public.ui_saved_views_v1(p_list_key text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_org uuid := public.current_user_org_id();
  v_scope_type text := public.current_user_scope_type();
  v_scope_id uuid := public.current_user_scope_id();
  v_views jsonb;
  v_settings jsonb := '{}'::jsonb;
BEGIN
  IF v_user IS NULL OR v_org IS NULL OR v_scope_type IS NULL THEN
    RAISE EXCEPTION 'saved_view_sign_in_required' USING ERRCODE = '42501';
  END IF;
  IF p_list_key IS NULL OR p_list_key !~ '^[a-z0-9][a-z0-9_.:-]{0,119}$' THEN
    RAISE EXCEPTION 'saved_view_list_invalid' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(jsonb_agg(public.ui_saved_view_json_v1(v) ORDER BY v.user_id <> v_user, v.created_at, v.id), '[]')
    INTO v_views
    FROM public.ui_saved_views v
   WHERE v.organization_id = v_org
     AND v.list_key = p_list_key
     AND (v.user_id = v_user
       OR (v.is_shared AND v.scope_type = v_scope_type AND v.scope_id IS NOT DISTINCT FROM v_scope_id));

  IF public.user_has_capability_v1('settings.read') THEN
    -- The list key names the app first, such as console:shipments. The setting is kept by resource.
    v_settings := COALESCE(public.resolve_settings_merged(
      'ui_table_views',
      CASE WHEN v_scope_type = 'platform' THEN public.get_root_scope_type_key_v1() ELSE v_scope_type END,
      CASE WHEN v_scope_type = 'platform' THEN NULL ELSE v_scope_id END
    ) #> ARRAY['resources', regexp_replace(p_list_key, '^[^:]*:', '')], '{}'::jsonb);
  END IF;

  RETURN jsonb_build_object(
    'list_key', p_list_key,
    'views', v_views,
    'default_view_id', (
      SELECT d.view_id FROM public.ui_saved_view_defaults d
       WHERE d.user_id = v_user AND d.list_key = p_list_key
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(v_views) e WHERE e->>'id' = d.view_id::text)
    ),
    'can_share', public.user_has_capability_v1('settings.request'),
    'settings_views', CASE WHEN jsonb_typeof(v_settings->'views') = 'object' THEN v_settings->'views' ELSE '{}' END,
    'settings_default_view_id', v_settings->>'default_view_id'
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_saved_views_v1(text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_saved_views_v1(text) TO authenticated, service_role;

-- p_args: list_key, view_id (leave out to create), name, config, shared. A field left out stays as it is.
CREATE FUNCTION public.ui_save_view_v1(p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_org uuid := public.current_user_org_id();
  v_scope_type text := public.current_user_scope_type();
  v_scope_id uuid := public.current_user_scope_id();
  v_args jsonb := COALESCE(p_args, '{}'::jsonb);
  v_list text := v_args->>'list_key';
  v_name text := NULLIF(btrim(v_args->>'name'), '');
  v_config jsonb := v_args->'config';
  v_shared boolean;
  v_id uuid;
  v_before public.ui_saved_views%ROWTYPE;
  v_after public.ui_saved_views%ROWTYPE;
BEGIN
  IF v_user IS NULL OR v_org IS NULL OR v_scope_type IS NULL THEN
    RAISE EXCEPTION 'saved_view_sign_in_required' USING ERRCODE = '42501';
  END IF;
  IF v_list IS NULL OR v_list !~ '^[a-z0-9][a-z0-9_.:-]{0,119}$' THEN
    RAISE EXCEPTION 'saved_view_list_invalid' USING ERRCODE = '22023';
  END IF;
  IF (v_args ? 'name' AND (v_name IS NULL OR char_length(v_name) > 80)) THEN
    RAISE EXCEPTION 'saved_view_name_invalid' USING ERRCODE = '22023';
  END IF;
  IF v_args ? 'config' AND jsonb_typeof(v_config) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'saved_view_config_invalid' USING ERRCODE = '22023';
  END IF;
  IF octet_length(v_config::text) > 16384 THEN
    RAISE EXCEPTION 'saved_view_too_large' USING ERRCODE = '54000';
  END IF;
  BEGIN
    v_shared := (v_args->>'shared')::boolean;
    v_id := NULLIF(v_args->>'view_id', '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'saved_view_config_invalid' USING ERRCODE = '22023';
  END;

  -- One writer a person, so two tabs cannot pass the limits together.
  PERFORM pg_advisory_xact_lock(hashtextextended('ui_saved_views:' || v_user::text, 0));

  IF v_id IS NOT NULL THEN
    SELECT * INTO v_before FROM public.ui_saved_views v
     WHERE v.id = v_id AND v.organization_id = v_org AND v.list_key = v_list
       AND (v.user_id = v_user
         OR (v.is_shared AND v.scope_type = v_scope_type AND v.scope_id IS NOT DISTINCT FROM v_scope_id))
       FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'saved_view_not_found' USING ERRCODE = 'P0002';
    END IF;
  ELSIF v_name IS NULL OR v_config IS NULL THEN
    RAISE EXCEPTION 'saved_view_name_invalid' USING ERRCODE = '22023';
  END IF;

  -- What other people see changes only with the sharing capability. The owner may always stop sharing.
  IF (COALESCE(v_shared, v_before.is_shared, FALSE) OR v_before.user_id <> v_user)
     AND NOT public.user_has_capability_v1('settings.request') THEN
    RAISE EXCEPTION 'saved_view_share_denied' USING ERRCODE = '42501';
  END IF;
  -- Somebody else's shared view can only be taken back to its owner.
  IF v_before.user_id <> v_user
     AND (v_args ? 'name' OR v_args ? 'config' OR v_shared IS DISTINCT FROM FALSE) THEN
    RAISE EXCEPTION 'saved_view_not_owner' USING ERRCODE = '42501';
  END IF;

  IF v_id IS NULL THEN
    -- A repeated request whose answer was lost finds the view it already made.
    SELECT * INTO v_after FROM public.ui_saved_views v
     WHERE v.user_id = v_user AND v.organization_id = v_org AND v.list_key = v_list
       AND lower(v.name) = lower(v_name) AND v.config = v_config AND v.is_shared = COALESCE(v_shared, FALSE);
    IF FOUND THEN
      RETURN public.ui_saved_view_json_v1(v_after);
    END IF;
    IF (SELECT count(*) >= 300 OR count(*) FILTER (WHERE v.list_key = v_list AND v.organization_id = v_org) >= 30
          FROM public.ui_saved_views v WHERE v.user_id = v_user) THEN
      RAISE EXCEPTION 'saved_view_limit' USING ERRCODE = '54000';
    END IF;
  END IF;

  BEGIN
    IF v_id IS NULL THEN
      INSERT INTO public.ui_saved_views (organization_id, user_id, scope_type, scope_id, list_key, name, config, is_shared)
      VALUES (v_org, v_user, v_scope_type, v_scope_id, v_list, v_name, v_config, COALESCE(v_shared, FALSE))
      RETURNING * INTO v_after;
    ELSE
      UPDATE public.ui_saved_views v
         SET name = COALESCE(v_name, v.name),
             config = COALESCE(v_config, v.config),
             is_shared = COALESCE(v_shared, v.is_shared),
             scope_type = CASE WHEN v.user_id = v_user THEN v_scope_type ELSE v.scope_type END,
             scope_id = CASE WHEN v.user_id = v_user THEN v_scope_id ELSE v.scope_id END
       WHERE v.id = v_id
       RETURNING * INTO v_after;
    END IF;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'saved_view_name_taken' USING ERRCODE = '23505';
  END;

  IF v_after.is_shared OR COALESCE(v_before.is_shared, FALSE) THEN
    PERFORM public.log_decision(
      p_organization_id := v_org,
      p_decision_category := 'ui_saved_view',
      p_resource_type := 'ui_saved_view',
      p_resource_id := v_after.id,
      p_decision_point := 'share',
      p_decision_outcome := CASE WHEN v_after.is_shared THEN 'shared' ELSE 'unshared' END,
      p_performed_by_system := 'ui_save_view_v1',
      p_decision_inputs := jsonb_build_object('list_key', v_list, 'name', v_after.name, 'actor_user_id', v_user)
    );
  END IF;
  RETURN public.ui_saved_view_json_v1(v_after);
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_save_view_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_save_view_v1(jsonb) TO authenticated, service_role;

CREATE FUNCTION public.ui_delete_view_v1(p_view_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_org uuid := public.current_user_org_id();
  v_view public.ui_saved_views%ROWTYPE;
BEGIN
  IF v_user IS NULL OR v_org IS NULL THEN
    RAISE EXCEPTION 'saved_view_sign_in_required' USING ERRCODE = '42501';
  END IF;
  DELETE FROM public.ui_saved_views v
   WHERE v.id = p_view_id AND v.user_id = v_user AND v.organization_id = v_org
   RETURNING * INTO v_view;
  IF v_view.is_shared THEN
    PERFORM public.log_decision(
      p_organization_id := v_org,
      p_decision_category := 'ui_saved_view',
      p_resource_type := 'ui_saved_view',
      p_resource_id := v_view.id,
      p_decision_point := 'share',
      p_decision_outcome := 'deleted',
      p_performed_by_system := 'ui_delete_view_v1',
      p_decision_inputs := jsonb_build_object('list_key', v_view.list_key, 'name', v_view.name, 'actor_user_id', v_user)
    );
  END IF;
  -- Deleting a view that is gone, or was never this person's, changes nothing and says so.
  RETURN jsonb_build_object('ok', TRUE, 'deleted', v_view.id IS NOT NULL);
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_delete_view_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_delete_view_v1(uuid) TO authenticated, service_role;

CREATE FUNCTION public.ui_set_default_view_v1(p_list_key text, p_view_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user uuid := auth.uid();
  v_org uuid := public.current_user_org_id();
BEGIN
  IF v_user IS NULL OR v_org IS NULL THEN
    RAISE EXCEPTION 'saved_view_sign_in_required' USING ERRCODE = '42501';
  END IF;
  IF p_view_id IS NULL THEN
    DELETE FROM public.ui_saved_view_defaults d WHERE d.user_id = v_user AND d.list_key = p_list_key;
    RETURN jsonb_build_object('ok', TRUE, 'list_key', p_list_key, 'default_view_id', NULL);
  END IF;
  INSERT INTO public.ui_saved_view_defaults (user_id, list_key, view_id)
  SELECT v_user, v.list_key, v.id FROM public.ui_saved_views v
   WHERE v.id = p_view_id AND v.list_key = p_list_key AND v.organization_id = v_org
     AND (v.user_id = v_user
       OR (v.is_shared AND v.scope_type = public.current_user_scope_type()
         AND v.scope_id IS NOT DISTINCT FROM public.current_user_scope_id()))
  ON CONFLICT (user_id, list_key) DO UPDATE SET view_id = EXCLUDED.view_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'saved_view_not_found' USING ERRCODE = 'P0002';
  END IF;
  RETURN jsonb_build_object('ok', TRUE, 'list_key', p_list_key, 'default_view_id', p_view_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.ui_set_default_view_v1(text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.ui_set_default_view_v1(text, uuid) TO authenticated, service_role;

CREATE FUNCTION api.ui_saved_views_v1(p_list_key text)
RETURNS jsonb LANGUAGE sql STABLE SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_saved_views_v1($1); $function$;
CREATE FUNCTION api.ui_save_view_v1(p_args jsonb)
RETURNS jsonb LANGUAGE sql SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_save_view_v1($1); $function$;
CREATE FUNCTION api.ui_delete_view_v1(p_view_id uuid)
RETURNS jsonb LANGUAGE sql SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_delete_view_v1($1); $function$;
CREATE FUNCTION api.ui_set_default_view_v1(p_list_key text, p_view_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SET search_path TO public, extensions, pg_temp
AS $function$ SELECT public.ui_set_default_view_v1($1, $2); $function$;
REVOKE ALL ON FUNCTION api.ui_saved_views_v1(text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_save_view_v1(jsonb) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_delete_view_v1(uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.ui_set_default_view_v1(text, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_saved_views_v1(text) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_save_view_v1(jsonb) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_delete_view_v1(uuid) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.ui_set_default_view_v1(text, uuid) TO authenticated, service_role;

COMMIT;
