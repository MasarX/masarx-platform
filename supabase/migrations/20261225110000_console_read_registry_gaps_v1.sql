-- Give Console V2 read access to nine lists its screens already ask for.
--
-- Feature flags, Marketplace request details and the settings resolution counters are missing from
-- ui_read_registry, so ui_list_resource_v1 answers "unknown resource". This adds them as read-only
-- resources to the global registry and to the copy each tenant received at onboarding, because a
-- tenant only sees resources its own copy lists. No role gains a capability and no business row changes.
--
-- Who can read what (default roles):
--   feature_flag_summary                       feature_flags.read     super_admin, ops_admin
--   settings_resolution_directory              observability.read and settings.read: super_admin, ops_admin
--   marketplace_request_items, _request_kinds, _events
--                                              marketplace_requests.read
--   marketplace_participant_profiles, _memberships, _capabilities
--                                              marketplace_participants.read
--   marketplace_reputation_events              marketplace_reputation_snapshots.read
--                                              each: super_admin, ops_admin, account_manager, driver
-- Outside the platform, a flag is visible only to the tenant it belongs to; global flags stay platform only.
-- The marketplace tables keep the row rules authenticated users already have on them.
--
-- Effective grants: SELECT to ui_rpc_executor on the nine relations below (marketplace_participant_profiles
-- already has it). Nothing for PUBLIC or anon, and nothing new for authenticated. settings_versions stays
-- closed: it holds raw values.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO public, extensions, pg_temp;

GRANT SELECT ON TABLE public.feature_flags TO ui_rpc_executor;
GRANT SELECT ON TABLE public.v_feature_flag_summary TO ui_rpc_executor;
GRANT SELECT ON TABLE public.v_settings_resolution_directory TO ui_rpc_executor;
GRANT SELECT ON TABLE public.marketplace_request_items TO ui_rpc_executor;
GRANT SELECT ON TABLE public.marketplace_request_kinds TO ui_rpc_executor;
GRANT SELECT ON TABLE public.marketplace_events TO ui_rpc_executor;
GRANT SELECT ON TABLE public.marketplace_reputation_events TO ui_rpc_executor;
GRANT SELECT ON TABLE public.marketplace_participant_memberships TO ui_rpc_executor;
GRANT SELECT ON TABLE public.marketplace_participant_capabilities TO ui_rpc_executor;

CREATE POLICY feature_flags_console_read ON public.feature_flags
  FOR SELECT TO ui_rpc_executor
  USING (
    (SELECT public.user_has_capability_v1('feature_flags.read'))
    AND scope_type = 'tenant'
    AND scope_id = (SELECT public.current_user_org_id())
  );

-- The rule every table behind the shared read function carries: platform staff and the service see all rows.
CREATE POLICY ui_rpc_executor_trusted ON public.feature_flags FOR ALL TO ui_rpc_executor
  USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()))
  WITH CHECK ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
CREATE POLICY ui_rpc_executor_trusted ON public.marketplace_request_items FOR ALL TO ui_rpc_executor
  USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()))
  WITH CHECK ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
CREATE POLICY ui_rpc_executor_trusted ON public.marketplace_request_kinds FOR ALL TO ui_rpc_executor
  USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()))
  WITH CHECK ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
CREATE POLICY ui_rpc_executor_trusted ON public.marketplace_events FOR ALL TO ui_rpc_executor
  USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()))
  WITH CHECK ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
CREATE POLICY ui_rpc_executor_trusted ON public.marketplace_reputation_events FOR ALL TO ui_rpc_executor
  USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()))
  WITH CHECK ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
CREATE POLICY ui_rpc_executor_trusted ON public.marketplace_participant_memberships FOR ALL TO ui_rpc_executor
  USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()))
  WITH CHECK ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));
CREATE POLICY ui_rpc_executor_trusted ON public.marketplace_participant_capabilities FOR ALL TO ui_rpc_executor
  USING ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()))
  WITH CHECK ((SELECT public.is_platform_user()) OR (SELECT public.ui_rpc_request_is_service_v1()));

-- Same row rules, now also applied when the shared read function asks on the user's behalf.
ALTER POLICY marketplace_request_items_read_policy ON public.marketplace_request_items
  TO authenticated, ui_rpc_executor;
ALTER POLICY marketplace_request_kinds_read_policy ON public.marketplace_request_kinds
  TO authenticated, ui_rpc_executor;
ALTER POLICY marketplace_events_read_policy ON public.marketplace_events
  TO authenticated, ui_rpc_executor;
ALTER POLICY marketplace_reputation_events_read_policy ON public.marketplace_reputation_events
  TO authenticated, ui_rpc_executor;
ALTER POLICY marketplace_participant_memberships_read_policy ON public.marketplace_participant_memberships
  TO authenticated, ui_rpc_executor;
ALTER POLICY marketplace_participant_capabilities_read_policy ON public.marketplace_participant_capabilities
  TO authenticated, ui_rpc_executor;

DO $registry$
DECLARE
  v_setting record;
  v_new constant jsonb := $json$[
    {"key":"feature_flag_summary","label":"Feature flags","relation":"public.v_feature_flag_summary",
     "id_column":"id","capability_read":"feature_flags.read",
     "read_scope_types":["tenant","platform","global"],"scope_columns":{"tenant":"scope_id"},
     "default_sort":{"column":"key","direction":"asc"},
     "select":["id","key","label","description","status","rollout_percentage","targeting","scope_type",
       "scope_id","kill_switch","owners","last_updated_at","last_updated_by_user_id","created_at","updated_at"]},
    {"key":"settings_resolution_directory","label":"Settings resolution counters",
     "relation":"public.v_settings_resolution_directory","id_column":"id","capability_read":"observability.read",
     "read_scope_types":["tenant","platform","global"],"scope_columns":{"tenant":"organization_id"},
     "default_sort":{"column":"resolved_at","direction":"desc"},"total_strategy":"capped",
     "select":["id","organization_id","resolved_at","category","winning_scope_type","winning_scope_id",
       "winning_version","ladder_levels_visited","override_count","age_seconds","is_global_winner",
       "is_tenant_winner","is_client_winner","is_sender_winner"]},
    {"key":"marketplace_request_items","label":"Marketplace request items",
     "relation":"public.marketplace_request_items","id_column":"id","capability_read":"marketplace_requests.read",
     "default_sort":{"column":"sort_order","direction":"asc"},
     "select":["id","request_id","item_key","sort_order","status","payload","created_at","updated_at"]},
    {"key":"marketplace_request_kinds","label":"Marketplace request kinds",
     "relation":"public.marketplace_request_kinds","id_column":"id","capability_read":"marketplace_requests.read",
     "default_sort":{"column":"label","direction":"asc"},
     "select":["id","kind_key","label","description","participant_type_supply_key","is_active","is_public"]},
    {"key":"marketplace_events","label":"Marketplace events","relation":"public.marketplace_events",
     "id_column":"id","capability_read":"marketplace_requests.read",
     "default_sort":{"column":"created_at","direction":"desc"},
     "select":["id","created_at","organization_id","actor_user_id","resource_type","resource_id","event_type",
       "correlation_id","payload"]},
    {"key":"marketplace_reputation_events","label":"Marketplace reputation events",
     "relation":"public.marketplace_reputation_events","id_column":"id",
     "capability_read":"marketplace_reputation_snapshots.read",
     "default_sort":{"column":"occurred_at","direction":"desc"},
     "select":["id","participant_profile_id","organization_id","event_type","metric_key","weight","score_delta",
       "subject_resource_type","subject_resource_id","occurred_at","payload"]},
    {"key":"marketplace_participant_profiles","label":"Marketplace participant profiles",
     "relation":"public.marketplace_participant_profiles","id_column":"id",
     "capability_read":"marketplace_participants.read","default_sort":{"column":"updated_at","direction":"desc"},
     "select":["id","organization_id","participant_type_key","status","listing_status","compliance_state",
       "display_name","legal_name","contact_email","rating_overall","rating_count","last_verified_at",
       "suspended_at","created_at","updated_at"]},
    {"key":"marketplace_participant_memberships","label":"Marketplace participant memberships",
     "relation":"public.marketplace_participant_memberships","id_column":"id",
     "capability_read":"marketplace_participants.read","default_sort":{"column":"updated_at","direction":"desc"},
     "select":["id","participant_profile_id","user_id","membership_role","status","is_primary","created_at",
       "updated_at"]},
    {"key":"marketplace_participant_capabilities","label":"Marketplace participant capabilities",
     "relation":"public.marketplace_participant_capabilities","id_column":"id",
     "capability_read":"marketplace_participants.read","default_sort":{"column":"updated_at","direction":"desc"},
     "select":["id","participant_profile_id","capability_key","status","created_at","updated_at"]}
  ]$json$::jsonb;
BEGIN
  FOR v_setting IN
    SELECT s.scope_type, s.scope_id, sv.value, sv.schema_version
    FROM public.settings s
    JOIN public.settings_versions sv ON sv.id = s.settings_version_id
      AND sv.category = s.category AND sv.scope_hash = s.scope_hash
    WHERE s.category = 'ui_read_registry'
      AND ((s.scope_type = public.get_root_scope_type_key_v1() AND s.scope_id IS NULL) OR s.scope_type = 'tenant')
    ORDER BY s.scope_id NULLS FIRST
    FOR UPDATE OF s, sv
  LOOP
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_setting.value->'resources') r
      JOIN jsonb_array_elements(v_new) n ON n->>'key' = r->>'key'
    ) THEN
      RAISE EXCEPTION 'ui_read_registry already has one of the console read resources';
    END IF;

    PERFORM public.upsert_settings_value_v1('ui_read_registry', v_setting.scope_type, v_setting.scope_id,
      jsonb_set(v_setting.value, '{resources}', (v_setting.value->'resources') || v_new),
      'migration:20261225110000_console_read_registry_gaps_v1.sql', v_setting.schema_version,
      'Add the feature flag, marketplace detail and settings resolution reads Console V2 uses');
  END LOOP;
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'ui_read_registry:%';
END;
$registry$;

-- Record the nine new SELECT grants in the sealed privilege receipt, and stop on any other change.
DO $receipt$
DECLARE
  v_seal text;
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_added jsonb;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  v_seal := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';

  SELECT jsonb_agg(jsonb_build_object('object_kind', 'relation', 'object_id', relation::regclass::oid,
      'privilege', 'SELECT', 'column_name', NULL) ORDER BY relation::regclass::oid)
    INTO v_added
  FROM unnest(ARRAY['public.feature_flags', 'public.v_feature_flag_summary',
    'public.v_settings_resolution_directory', 'public.marketplace_request_items',
    'public.marketplace_request_kinds', 'public.marketplace_events', 'public.marketplace_reputation_events',
    'public.marketplace_participant_memberships', 'public.marketplace_participant_capabilities']) relation;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('console_read_registry_gaps_v1', jsonb_build_object('predecessor_seal', v_seal,
    'plan_before', v_before, 'plan_after', v_after, 'added', v_added));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for the console reads';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
