-- ACC-03 part 1: effective settings precedence, lineage, lock and tenant boundary.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT plan(66);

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

SELECT ok(NOT has_table_privilege('ui_rpc_executor', 'public.effective_settings', 'SELECT')
          AND NOT has_table_privilege('ui_rpc_executor', 'public.effective_settings_versions', 'SELECT')
          AND NOT has_function_privilege('ui_rpc_executor', 'public.effective_settings_can_read_v1(uuid)', 'EXECUTE')
          AND NOT has_function_privilege('ui_rpc_executor', 'public.resolve_effective_settings_v1(text,uuid)', 'EXECUTE'),
          'unregistered settings resources and helpers give the executor no access');
SELECT ok(NOT has_function_privilege('authenticated', 'public.resolve_effective_settings_lineage_v1(uuid)', 'EXECUTE')
          AND NOT has_function_privilege('authenticated', 'public.upsert_effective_setting_v1(text,uuid,jsonb,integer,boolean,text)', 'EXECUTE')
          AND NOT has_function_privilege('anon', 'public.resolve_effective_settings_v1(text,uuid)', 'EXECUTE'),
          'callers cannot bypass the resolver through raw lineage or service writes');

CREATE FUNCTION pg_temp.currency_version(target uuid) RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT settings_version_id FROM public.resolve_effective_settings_v1('tenant_currency', target)
$$;

DO $fixture$
DECLARE
  org_id UUID := '8a7b1c0d-4111-4111-8111-111111111111';
  user_id UUID := '8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa';
  system_id UUID;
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
  INSERT INTO public.organizations (id, name, slug, timezone) VALUES
    (org_id, 'ACC03 Org', 'acc03-org', 'UTC'),
    (other_org_id, 'ACC03 Other Org', 'acc03-other-org', 'UTC');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (user_id, org_id, 'acc03@example.test', 'ACC03 User', 'ops_admin', 'active', 'tenant'),
    (other_user_id, other_org_id, 'acc03-other@example.test', 'ACC03 Other User', 'ops_admin', 'active', 'tenant');
  INSERT INTO public.organization_memberships (organization_id, user_id, role_key) VALUES
    (org_id, user_id, 'owner'), (other_org_id, other_user_id, 'owner');
  SELECT id INTO STRICT system_id FROM public.hierarchy_nodes WHERE node_type = 'platform' AND is_active;
  INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar, source_table, source_id)
    VALUES
      (org_node, org_id, 'org', 'acc03-org', 'Org', 'المنظمة', 'organizations', org_id),
      (region_id, org_id, 'region', 'acc03-region', 'Region', 'المنطقة', NULL, NULL),
      (branch_id, org_id, 'branch', 'acc03-branch', 'Branch', 'الفرع', NULL, NULL),
      (site_id, org_id, 'site', 'acc03-site', 'Site', 'الموقع', NULL, NULL),
      (client_id, org_id, 'client', 'acc03-client', 'Client', 'العميل', NULL, NULL),
      (team_id, org_id, 'team', 'acc03-team', 'Team', 'الفريق', NULL, NULL),
      (user_node, org_id, 'user', user_id::text, 'User', 'المستخدم', 'users', user_id),
      (other_org_node, other_org_id, 'org', 'acc03-other-org', 'Other Org', 'منظمة أخرى', 'organizations', other_org_id),
      (other_user_node, other_org_id, 'user', other_user_id::text, 'Other User', 'مستخدم آخر', 'users', other_user_id);
  INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id) VALUES
    (system_id, org_node), (org_node, region_id), (region_id, branch_id),
    (branch_id, site_id), (site_id, client_id), (client_id, team_id), (team_id, user_node),
    (system_id, other_org_node), (other_org_node, other_user_node);
  INSERT INTO public.effective_settings_versions (category, hierarchy_node_id, version, value, schema_version, is_locked)
    VALUES ('acc03_policy', system_id, 1, '{"source":"system"}', 1, FALSE),
           ('acc03_policy', org_node, 1, '{"source":"org"}', 1, FALSE),
           ('acc03_policy', branch_id, 1, '{"source":"branch"}', 1, FALSE),
           ('acc03_policy', client_id, 1, '{"source":"client"}', 1, FALSE),
           ('acc03_policy', team_id, 1, '{"source":"team"}', 1, FALSE),
           ('acc03_policy', user_node, 1, '{"source":"user"}', 1, FALSE),
           ('acc03_policy', other_org_node, 1, '{"source":"other-org"}', 1, FALSE);
  INSERT INTO public.effective_settings (category, hierarchy_node_id, settings_version_id, cached_value, version, schema_version, is_locked)
    SELECT v.category, v.hierarchy_node_id, v.id, v.value, v.version, v.schema_version, v.is_locked
      FROM public.effective_settings_versions v
     WHERE v.category = 'acc03_policy'
       AND v.hierarchy_node_id IN (system_id, org_node, branch_id, client_id, team_id, user_node, other_org_node);
END;
$fixture$;

SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
SELECT set_config('request.jwt.claim.role', 'service_role', true);

SELECT is((SELECT value->>'source' FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4222-4222-8222-000000000001')),
          'other-org', 'the other tenant fixture is readable by a service without an actor');
SELECT is((SELECT winning_layer FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), 'user', 'most-specific user setting wins');
SELECT is((SELECT inherited FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), FALSE, 'own setting is not inherited');
SELECT is((SELECT version FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), 1, 'winning version is returned');
SELECT ok(jsonb_path_exists((SELECT lineage FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), '$[*] ? (@.layer == "system")'), 'lineage includes the system layer');
SELECT ok(jsonb_path_exists((SELECT lineage FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), '$[*] ? (@.layer == "region")'), 'lineage includes the region layer');
SELECT ok(jsonb_path_exists((SELECT lineage FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), '$[*] ? (@.layer == "site")'), 'lineage includes the site layer');

SELECT is((SELECT version FROM public.upsert_effective_setting_v1(
  'acc03_policy', '8a7b1c0d-4005-4005-8005-000000000005', '{"source":"client"}', 1, TRUE)),
  2, 'a service write appends the locked client version');
SELECT is((SELECT winning_layer FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), 'client', 'locked client value wins over team and user');
SELECT is((SELECT locked FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), TRUE, 'lock state is returned');
SELECT is((SELECT lock_layer FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')), 'client', 'lock lineage is returned');

SELECT set_config('request.jwt.claim.sub', '8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa', true);
SELECT set_config('request.jwt.claims', '{"sub":"8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa","role":"service_role"}', true);
SELECT is((SELECT version FROM public.upsert_effective_setting_v1(
  'acc03_policy', '8a7b1c0d-4005-4005-8005-000000000005', '{"source":"updated"}', 1, TRUE)),
  3, 'a service acting for the tenant owner appends the next version');
SELECT is((SELECT count(*) FROM public.effective_settings_versions prev
  JOIN public.effective_settings_versions next_version
    ON next_version.hierarchy_node_id = prev.hierarchy_node_id AND next_version.category = prev.category
   AND next_version.version = prev.version + 1 AND next_version.effective_from = prev.effective_until
  WHERE prev.category = 'acc03_policy' AND prev.hierarchy_node_id = '8a7b1c0d-4005-4005-8005-000000000005'),
  2::bigint, 'consecutive writes share exact time boundaries without overlapping');
SELECT set_config('request.jwt.claims', '{"sub":"8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated"}', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SELECT throws_ok(
  $$SELECT * FROM public.upsert_effective_setting_v1('acc03_policy', '8a7b1c0d-4005-4005-8005-000000000005', '{}')$$,
  '42501', 'effective settings writes require service role', 'the definer owner does not supply a service claim');
RESET ROLE;
SET LOCAL ROLE authenticated;
SELECT results_eq(
  $$SELECT value, version, winning_node_id, lock_node_id, inherited,
           jsonb_path_query_array(lineage, '$[*].layer')
      FROM public.resolve_effective_setting_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')$$,
  $$VALUES ('{"source":"updated"}'::jsonb, 3, '8a7b1c0d-4005-4005-8005-000000000005'::uuid,
            '8a7b1c0d-4005-4005-8005-000000000005'::uuid, TRUE,
            '["user","team","client","site","branch","region","org","system"]'::jsonb)$$,
  'an authenticated reader gets the locked version and the ordered lineage of their own target');
SELECT is((SELECT count(*) FROM api.effective_settings_versions
            WHERE category = 'acc03_policy' AND hierarchy_node_id = '8a7b1c0d-4005-4005-8005-000000000005'
              AND version = 3 AND effective_until IS NULL AND created_by_user_id = auth.uid()),
          1::bigint, 'the API shows the current version with its actor');
SELECT throws_ok(
  $$SELECT * FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4222-4222-8222-000000000001')$$,
  '42501', 'effective settings target is outside the caller scope',
  'authenticated callers cannot resolve another tenant settings');
RESET ROLE;

-- A second administrative membership makes both canonical hierarchy checks
-- succeed. It must not change the active tenant of a settings request.
INSERT INTO public.organization_memberships (organization_id, user_id, role_key)
VALUES ('8a7b1c0d-4222-4222-8222-222222222222', '8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa', 'owner');
INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar, source_table, source_id)
VALUES ('8a7b1c0d-4222-4222-8222-000000000008', '8a7b1c0d-4222-4222-8222-222222222222',
        'user', 'acc03-secondary', 'Secondary', 'ثانوي', 'users', '8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa');
INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id)
VALUES ('8a7b1c0d-4222-4222-8222-000000000001', '8a7b1c0d-4222-4222-8222-000000000008');
SET LOCAL ROLE authenticated;
SELECT ok(public.is_in_scope_v1('8a7b1c0d-4222-4222-8222-000000000001')
          AND public.organization_membership_can_manage_v1('8a7b1c0d-4222-4222-8222-222222222222'),
          'the other tenant is in the hierarchy scope and manageable');
SELECT throws_ok(
  $$SELECT * FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4222-4222-8222-000000000001')$$,
  '42501', 'effective settings target is outside the caller scope', 'membership does not switch the active tenant');
SELECT is((SELECT count(*) FROM api.effective_settings
            WHERE category = 'acc03_policy' AND hierarchy_node_id = '8a7b1c0d-4222-4222-8222-000000000001'),
          0::bigint, 'the other projection is hidden by RLS');
SELECT is((SELECT count(*) FROM public.effective_settings_versions
            WHERE category = 'acc03_policy' AND hierarchy_node_id = '8a7b1c0d-4222-4222-8222-000000000001'),
          0::bigint, 'the other version history is hidden by RLS');
SELECT throws_ok(
  $$SELECT * FROM api.effective_setting_override_v1('tenant_currency', '8a7b1c0d-4222-4222-8222-000000000001', '{"iso_code":"AED"}')$$,
  '42501', 'effective settings change denied', 'a second owner membership cannot override outside the active tenant');
SELECT throws_ok(
  $$SELECT api.effective_setting_reset_v1('tenant_currency', '8a7b1c0d-4222-4222-8222-000000000001')$$,
  '42501', 'effective settings change denied', 'a second membership cannot reset the other organization');
SELECT throws_ok(
  $$SELECT * FROM api.effective_setting_governance_v1('tenant_currency', '8a7b1c0d-4222-4222-8222-000000000001', true, true)$$,
  '42501', 'effective settings change denied', 'a second membership cannot govern the other organization');
SELECT throws_ok(
  $$SELECT * FROM api.effective_setting_override_v1('shipment_created_notification_policy', '8a7b1c0d-4001-4001-8001-000000000001', '{}')$$,
  '42501', 'organization_setting:approval_required', 'an owner cannot bypass approval through a hierarchy override');
SELECT throws_ok(
  $$SELECT api.effective_setting_reset_v1('shipment_created_notification_policy', '8a7b1c0d-4001-4001-8001-000000000001')$$,
  '42501', 'organization_setting:approval_required', 'reset checks approval before inspecting an override');

SELECT is((SELECT version FROM api.effective_setting_override_v1(
  'tenant_currency', '8a7b1c0d-4001-4001-8001-000000000001', '{"iso_code":"AED"}')),
  1, 'an owner can override a direct-change category in their active organization');
SELECT throws_ok(
  $$SELECT * FROM api.effective_setting_override_v1('tenant_currency', '8a7b1c0d-4001-4001-8001-000000000001',
    '{"iso_code":"ZZZ"}', 1, NULL, pg_temp.currency_version('8a7b1c0d-4001-4001-8001-000000000001'))$$,
  '22023', 'organization_setting:unknown_currency', 'the hierarchy enforces the currency policy');
SELECT results_eq(
  $$SELECT version, value, effective_until IS NULL FROM public.effective_settings_versions
    WHERE category = 'tenant_currency' AND hierarchy_node_id = '8a7b1c0d-4001-4001-8001-000000000001'$$,
  $$VALUES (1, '{"iso_code":"AED"}'::jsonb, true)$$, 'invalid input leaves the original history open and unchanged');
SELECT throws_ok(
  $$SELECT * FROM api.effective_setting_governance_v1('tenant_currency', '8a7b1c0d-4001-4001-8001-000000000001', true, false,
    NULL, gen_random_uuid())$$, '40001', 'organization_setting:version_changed', 'a stale card cannot lock a replacement value');
SELECT is((SELECT version FROM api.effective_setting_override_v1(
  'tenant_currency', '8a7b1c0d-4005-4005-8005-000000000005', '{"iso_code":"SAR"}',
  p_expected_version_id => pg_temp.currency_version('8a7b1c0d-4005-4005-8005-000000000005'))),
  1, 'an in-scope descendant may initially override');
SELECT is((SELECT version FROM api.effective_setting_governance_v1(
  'tenant_currency', '8a7b1c0d-4005-4005-8005-000000000005', true, false,
  p_expected_version_id => pg_temp.currency_version('8a7b1c0d-4005-4005-8005-000000000005'))),
  2, 'an in-scope descendant can lock its own value');
SELECT is((SELECT version FROM api.effective_setting_governance_v1(
  'tenant_currency', '8a7b1c0d-4001-4001-8001-000000000001', false, true, 'pin test',
  p_expected_version_id => pg_temp.currency_version('8a7b1c0d-4001-4001-8001-000000000001'))),
  2, 'a pin appends a version without setting the lock flag');
SELECT results_eq(
  $$SELECT value, winning_layer, inherited, locked, lock_layer FROM public.resolve_effective_settings_v1(
    'tenant_currency', '8a7b1c0d-4007-4007-8007-000000000007')$$,
  $$VALUES ('{"iso_code":"AED"}'::jsonb, 'org'::text, true, true, 'org'::text)$$,
  'the pinned ancestor wins over the existing child lock');
RESET ROLE;
INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id) VALUES ('8a7b1c0d-4001-4001-8001-000000000001', '8a7b1c0d-4007-4007-8007-000000000007');
SET LOCAL ROLE authenticated;
SELECT is((SELECT winning_layer FROM public.resolve_effective_settings_v1('tenant_currency', '8a7b1c0d-4007-4007-8007-000000000007')),
  'org', 'an org shortcut cannot promote a more distant client lock over its ancestor');
RESET ROLE;
INSERT INTO public.hierarchy_edges (parent_node_id, child_node_id) VALUES ('8a7b1c0d-4005-4005-8005-000000000005', '8a7b1c0d-4007-4007-8007-000000000007');
SET LOCAL ROLE authenticated;
SELECT is((SELECT winning_layer FROM public.resolve_effective_settings_v1('tenant_currency', '8a7b1c0d-4007-4007-8007-000000000007')),
  'org', 'an ancestor still wins when both governed nodes are one hop away');
RESET ROLE;
DELETE FROM public.hierarchy_edges WHERE child_node_id = '8a7b1c0d-4007-4007-8007-000000000007'
  AND parent_node_id IN ('8a7b1c0d-4001-4001-8001-000000000001', '8a7b1c0d-4005-4005-8005-000000000005');
SET LOCAL ROLE authenticated;
SELECT results_eq(
  $$SELECT value, value_redacted, settings_version_id = pg_temp.currency_version('8a7b1c0d-4001-4001-8001-000000000001'),
           pinned, pin_layer, can_govern, can_override, can_reset, lineage->0->>'label_ar'
    FROM api.organization_settings_hierarchy_read_v1(ARRAY['tenant_currency'])$$,
  $$VALUES ('{"iso_code":"AED"}'::jsonb, false, true, true, 'org'::text, true, false, false, 'المنظمة'::text)$$,
  'the owner can remove a local pin and sees the Arabic lineage');
SELECT throws_ok(
  $$SELECT * FROM api.effective_setting_override_v1('tenant_currency', '8a7b1c0d-4007-4007-8007-000000000007', '{}')$$,
  '42501', 'effective settings parent is locked or pinned', 'a protected ancestor blocks overrides');
SELECT throws_ok(
  $$SELECT * FROM api.effective_setting_governance_v1('tenant_currency', '8a7b1c0d-4005-4005-8005-000000000005', false, false)$$,
  '42501', 'effective settings parent is locked or pinned', 'a descendant cannot govern around a pin');
SELECT throws_ok(
  $$SELECT api.effective_setting_reset_v1('tenant_currency', '8a7b1c0d-4001-4001-8001-000000000001')$$,
  '42501', 'effective settings parent is locked or pinned', 'a reset cannot clear a pin');
SELECT is((SELECT version FROM api.effective_setting_governance_v1(
  'tenant_currency', '8a7b1c0d-4001-4001-8001-000000000001', false, false,
  p_expected_version_id => pg_temp.currency_version('8a7b1c0d-4001-4001-8001-000000000001'))),
  3, 'the owner can remove the pin');
SELECT is(api.effective_setting_reset_v1('tenant_currency', '8a7b1c0d-4001-4001-8001-000000000001',
  NULL, pg_temp.currency_version('8a7b1c0d-4001-4001-8001-000000000001'))->>'outcome',
          'removed', 'reset returns the target to inheritance');
SELECT ok((SELECT settings_version_id IS NULL AND value IS NULL AND NOT can_govern
  FROM api.organization_settings_hierarchy_read_v1(ARRAY['tenant_currency'])), 'reset clears the effective card version');
SELECT is((SELECT count(*) FROM public.effective_settings_versions
   WHERE category = 'tenant_currency' AND hierarchy_node_id = '8a7b1c0d-4001-4001-8001-000000000001'
     AND effective_until IS NOT NULL AND created_by_user_id = auth.uid()), 3::bigint,
   'reset closes history without losing versions or actor identity');
RESET ROLE;
SELECT is((SELECT count(*) FROM public.audit_events
   WHERE action = 'settings.governance_changed' AND reason = 'pin test'
     AND actor_user_id = '8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa'
     AND organization_id = '8a7b1c0d-4111-4111-8111-111111111111'), 1::bigint,
   'the governance audit keeps the reason, actor and organization');
SET LOCAL ROLE authenticated;
SELECT is((SELECT version FROM api.effective_setting_governance_v1(
  'tenant_currency', '8a7b1c0d-4005-4005-8005-000000000005', false, true,
  p_expected_version_id => pg_temp.currency_version('8a7b1c0d-4005-4005-8005-000000000005'))),
  3, 'a child may govern again after its parent returns to inheritance');
SELECT set_config('request.jwt.claim.role', 'anon', true);
SELECT set_config('request.jwt.claims', '{"sub":"8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa","role":"anon"}', true);
SELECT throws_ok(
  $$SELECT * FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')$$,
  '42501', 'effective settings target is outside the caller scope', 'a subject alone cannot supply the caller role');
SELECT throws_ok(
  $$SELECT api.effective_setting_reset_v1('tenant_currency', '8a7b1c0d-4001-4001-8001-000000000001')$$,
  '42501', 'effective settings change denied', 'membership alone does not authorize an anonymous claim');
RESET ROLE;

UPDATE public.hierarchy_nodes SET is_active = FALSE WHERE id = '8a7b1c0d-4006-4006-8006-000000000006';
SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claim.role', 'service_role', true);
SELECT set_config('request.jwt.claims', '{"sub":"8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa","role":"service_role"}', true);
SELECT is((SELECT version FROM public.upsert_effective_setting_v1(
  'tenant_currency', '8a7b1c0d-4005-4005-8005-000000000005', '{"iso_code":"AED"}')),
  4, 'the original service writer can replace a pinned version for its own actor');
SELECT is((SELECT is_pinned FROM public.effective_settings WHERE category = 'tenant_currency'
  AND hierarchy_node_id = '8a7b1c0d-4005-4005-8005-000000000005'), false,
  'a service replacement projects the new version pin instead of retaining a stale pin');
SELECT throws_ok(
  $$SELECT * FROM public.upsert_effective_setting_v1('acc03_policy', '8a7b1c0d-4222-4222-8222-000000000001', '{}')$$,
  '42501', 'effective settings write is outside the caller organization', 'a service cannot write outside its actor tenant');
SELECT throws_ok(
  $$SELECT * FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4222-4222-8222-000000000001')$$,
  '42501', 'effective settings target is outside the caller scope', 'a service cannot resolve outside its actor tenant');
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
SELECT throws_ok(
  $$SELECT * FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4006-4006-8006-000000000006')$$,
  '22023', 'effective settings target node 8a7b1c0d-4006-4006-8006-000000000006 was not found',
  'even a service cannot resolve an inactive target');
SELECT throws_ok(
  $$SELECT * FROM public.upsert_effective_setting_v1('acc03_policy', '8a7b1c0d-4006-4006-8006-000000000006', '{}')$$,
  '23514', 'effective settings require an active hierarchy node 8a7b1c0d-4006-4006-8006-000000000006',
  'even a service cannot write an inactive target');
SELECT is((SELECT lineage FROM public.resolve_effective_settings_v1('acc03_policy', '8a7b1c0d-4007-4007-8007-000000000007')),
          jsonb_build_array(jsonb_build_object('node_id', '8a7b1c0d-4007-4007-8007-000000000007',
                                               'node_type', 'user', 'layer', 'user', 'depth', 0)),
          'the walk stops at an inactive ancestor and cannot inherit its parent lock');
RESET ROLE;

SELECT * FROM finish();
ROLLBACK;
