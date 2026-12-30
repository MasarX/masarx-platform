-- ACC-03 part 1: effective settings precedence, lineage, lock and tenant boundary.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(19);

SELECT ok(to_regclass('public.effective_settings_versions') IS NOT NULL, 'effective settings versions table exists');
SELECT ok(to_regclass('public.effective_settings') IS NOT NULL, 'effective settings projection exists');
SELECT ok(to_regprocedure('public.resolve_effective_settings_v1(text,uuid)') IS NOT NULL, 'effective settings resolver exists');
SELECT ok(to_regprocedure('public.resolve_effective_settings_lineage_v1(uuid)') IS NOT NULL, 'lineage resolver exists');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.effective_settings'::regclass), 'effective settings RLS is enabled');
SELECT ok(NOT has_table_privilege('anon', 'public.effective_settings', 'SELECT'), 'anonymous users cannot read effective settings');
SELECT has_column('public', 'effective_settings', 'created_at', 'effective settings has canonical created_at');
SELECT has_column('public', 'effective_settings', 'updated_at', 'effective settings has canonical updated_at');
SELECT ok(NOT EXISTS (
  SELECT 1 FROM information_schema.columns
   WHERE table_schema = 'public' AND table_name = 'effective_settings' AND column_name = 'last_updated'
), 'effective settings does not retain the non-canonical last_updated column');

DO $fixture$
DECLARE
  org_id UUID := '8a7b1c0d-4111-4111-8111-111111111111';
  user_id UUID := '8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa';
  system_id UUID := '8a7b1c0d-4000-4000-8000-000000000000';
  org_node UUID := '8a7b1c0d-4001-4001-8001-000000000001';
  region_id UUID := '8a7b1c0d-4002-4002-8002-000000000002';
  branch_id UUID := '8a7b1c0d-4003-4003-8003-000000000003';
  site_id UUID := '8a7b1c0d-4004-4004-8004-000000000004';
  client_id UUID := '8a7b1c0d-4005-4005-8005-000000000005';
  team_id UUID := '8a7b1c0d-4006-4006-8006-000000000006';
  user_node UUID := '8a7b1c0d-4007-4007-8007-000000000007';
  other_org_id UUID := '8a7b1c0d-4222-4222-8222-222222222222';
  other_user_id UUID := '8a7b1c0d-4bbb-4bbb-8bbb-bbbbbbbbbbbb';
  other_org_node UUID := '8a7b1c0d-4222-4222-8222-000000000001';
  other_user_node UUID := '8a7b1c0d-4222-4222-8222-000000000007';
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES (org_id, 'ACC03 Org', 'acc03-org') ON CONFLICT DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status)
    VALUES (user_id, org_id, 'acc03@example.test', 'ACC03 User', 'ops_admin', 'active') ON CONFLICT DO NOTHING;
  INSERT INTO public.organization_memberships (organization_id, user_id, role_key)
    VALUES (org_id, user_id, 'owner') ON CONFLICT DO NOTHING;
  INSERT INTO public.organizations (id, name, slug) VALUES (other_org_id, 'ACC03 Other Org', 'acc03-other-org') ON CONFLICT DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status)
    VALUES (other_user_id, other_org_id, 'acc03-other@example.test', 'ACC03 Other User', 'ops_admin', 'active') ON CONFLICT DO NOTHING;
  INSERT INTO public.organization_memberships (organization_id, user_id, role_key)
    VALUES (other_org_id, other_user_id, 'owner') ON CONFLICT DO NOTHING;
  SELECT id INTO system_id FROM public.hierarchy_nodes WHERE node_type = 'platform' LIMIT 1;
  IF system_id IS NULL THEN
    INSERT INTO public.hierarchy_nodes (id, node_type, node_key, label_en, label_ar)
      VALUES (system_id, 'platform', 'acc03-platform', 'System', 'النظام');
  END IF;
  INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar, source_table, source_id)
    VALUES
      (org_node, org_id, 'org', 'acc03-org', 'Org', 'المنظمة', 'organizations', org_id),
      (region_id, org_id, 'region', 'acc03-region', 'Region', 'المنطقة', NULL, NULL),
      (branch_id, org_id, 'branch', 'acc03-branch', 'Branch', 'الفرع', NULL, NULL),
      (site_id, org_id, 'site', 'acc03-site', 'Site', 'الموقع', NULL, NULL),
      (client_id, org_id, 'client', 'Client', 'العميل', NULL, NULL),
      (team_id, org_id, 'team', 'Team', 'الفريق', NULL, NULL),
      (user_node, org_id, 'user', user_id::text, 'User', 'المستخدم', 'users', user_id)
    ON CONFLICT DO NOTHING;
  SELECT id INTO org_node FROM public.hierarchy_nodes
   WHERE source_table = 'organizations' AND source_id = org_id LIMIT 1;
  SELECT id INTO user_node FROM public.hierarchy_nodes
   WHERE source_table = 'users' AND source_id = user_id LIMIT 1;
  INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar, source_table, source_id)
    VALUES
      (other_org_node, other_org_id, 'org', 'acc03-other-org', 'Other Org', 'منظمة أخرى', 'organizations', other_org_id),
      (other_user_node, other_org_id, 'user', other_user_id::text, 'Other User', 'مستخدم آخر', 'users', other_user_id)
    ON CONFLICT DO NOTHING;
  INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id) VALUES
    (system_id, org_node), (org_node, region_id), (region_id, branch_id),
    (branch_id, site_id), (site_id, client_id), (client_id, team_id), (team_id, user_node),
    (system_id, other_org_node), (other_org_node, other_user_node)
    ON CONFLICT DO NOTHING;
  PERFORM public.hierarchy_rebuild_closure_v1();
  INSERT INTO public.effective_settings_versions (category, hierarchy_node_id, version, value, schema_version, is_locked)
    VALUES ('acc03_policy', system_id, 1, '{"source":"system"}', 1, FALSE),
           ('acc03_policy', org_node, 1, '{"source":"org"}', 1, FALSE),
           ('acc03_policy', branch_id, 1, '{"source":"branch"}', 1, FALSE),
           ('acc03_policy', client_id, 1, '{"source":"client"}', 1, FALSE),
           ('acc03_policy', team_id, 1, '{"source":"team"}', 1, FALSE),
           ('acc03_policy', user_node, 1, '{"source":"user"}', 1, FALSE)
    ON CONFLICT DO NOTHING;
  INSERT INTO public.effective_settings (category, hierarchy_node_id, settings_version_id, cached_value, version, schema_version, is_locked)
    SELECT v.category, v.hierarchy_node_id, v.id, v.value, v.version, v.schema_version, v.is_locked
      FROM public.effective_settings_versions v
     WHERE v.category = 'acc03_policy' AND v.hierarchy_node_id IN (system_id, org_node, branch_id, client_id, team_id, user_node)
    ON CONFLICT (category, hierarchy_node_id) DO NOTHING;
  INSERT INTO public.effective_settings_versions (category, hierarchy_node_id, version, value, schema_version, is_locked)
    VALUES ('acc03_policy', other_org_node, 1, '{"source":"other-org"}', 1, FALSE)
    ON CONFLICT DO NOTHING;
  INSERT INTO public.effective_settings (category, hierarchy_node_id, settings_version_id, cached_value, version, schema_version, is_locked)
    SELECT v.category, v.hierarchy_node_id, v.id, v.value, v.version, v.schema_version, v.is_locked
      FROM public.effective_settings_versions v
     WHERE v.category = 'acc03_policy' AND v.hierarchy_node_id = other_org_node
    ON CONFLICT (category, hierarchy_node_id) DO NOTHING;
END;
$fixture$;

SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
SELECT set_config('request.jwt.claim.role', 'service_role', true);

SELECT is((SELECT winning_layer FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), 'user', 'most-specific user setting wins');
SELECT is((SELECT inherited FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), FALSE, 'own setting is not inherited');
SELECT is((SELECT version FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), 1, 'winning version is returned');
SELECT ok(jsonb_path_exists((SELECT lineage FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), '$[*] ? (@.layer == "system")'), 'lineage includes the system layer');
SELECT ok(jsonb_path_exists((SELECT lineage FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), '$[*] ? (@.layer == "region")'), 'lineage includes the region layer');
SELECT ok(jsonb_path_exists((SELECT lineage FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), '$[*] ? (@.layer == "site")'), 'lineage includes the site layer');

UPDATE public.effective_settings_versions
   SET is_locked = TRUE
 WHERE category = 'acc03_policy' AND hierarchy_node_id = '8a7b1c0d-4005-4005-8005-000000000005';
UPDATE public.effective_settings
   SET is_locked = TRUE
 WHERE category = 'acc03_policy' AND hierarchy_node_id = '8a7b1c0d-4005-4005-8005-000000000005';
SELECT is((SELECT winning_layer FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), 'client', 'locked client value wins over team and user');
SELECT is((SELECT locked FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), TRUE, 'lock state is returned');
SELECT is((SELECT lock_layer FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), 'client', 'lock lineage is returned');

SELECT set_config('request.jwt.claims', jsonb_build_object('sub', '8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa', 'role', 'authenticated')::text, true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT throws_ok(
  $$SELECT * FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4222-4222-8222-000000000001')$$,
  '42501', 'effective settings target is outside the caller scope',
  'authenticated callers cannot resolve another tenant settings');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
