-- A manager in both organizations can move a detached, source-free node.
-- Settings history must stay with its original tenant even after a reset.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
SELECT plan(9);

INSERT INTO public.organizations (id, name, slug, timezone) VALUES
  ('8a7b1c0d-4111-4111-8111-111111111111', 'Settings A', 'acc03-owner-a', 'UTC'),
  ('8a7b1c0d-4222-4222-8222-222222222222', 'Settings B', 'acc03-owner-b', 'UTC');
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES ('8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa', '8a7b1c0d-4111-4111-8111-111111111111',
        'acc03-owner@example.test', 'Settings Owner', 'ops_admin', 'active', 'tenant');
INSERT INTO public.organization_memberships (organization_id, user_id, role_key) VALUES
  ('8a7b1c0d-4111-4111-8111-111111111111', '8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa', 'owner'),
  ('8a7b1c0d-4222-4222-8222-222222222222', '8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa', 'owner');
INSERT INTO public.hierarchy_nodes (id, organization_id, node_type, node_key, label_en, label_ar) VALUES
  ('8a7b1c0d-4111-4111-8111-000000000001', '8a7b1c0d-4111-4111-8111-111111111111',
   'team', 'acc03-configured', 'Configured', 'مضبوط'),
  ('8a7b1c0d-4111-4111-8111-000000000002', '8a7b1c0d-4111-4111-8111-111111111111',
   'team', 'acc03-empty', 'Empty', 'فارغ');

SET LOCAL ROLE service_role;
SELECT set_config('request.jwt.claim.role', 'service_role', true);
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT is((SELECT version FROM public.upsert_effective_setting_v1(
  'acc03_owner', '8a7b1c0d-4111-4111-8111-000000000001', '{"tenant":"A"}')),
  1, 'a detached node can acquire settings');
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SELECT set_config('request.jwt.claim.sub', '8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa', true);
SELECT set_config('request.jwt.claims', '{"sub":"8a7b1c0d-4aaa-4aaa-8aaa-aaaaaaaaaaaa","role":"authenticated"}', true);
UPDATE public.hierarchy_nodes SET organization_id = '8a7b1c0d-4222-4222-8222-222222222222'
 WHERE node_key = 'acc03-empty';
SELECT is((SELECT organization_id FROM public.hierarchy_nodes WHERE node_key = 'acc03-empty'),
  '8a7b1c0d-4222-4222-8222-222222222222'::uuid,
  'the same manager can transfer an otherwise identical empty node');
UPDATE public.hierarchy_nodes SET organization_id = organization_id, label_en = 'Renamed'
 WHERE node_key = 'acc03-configured';
SELECT is((SELECT label_en FROM public.hierarchy_nodes WHERE node_key = 'acc03-configured'),
  'Renamed', 'a same-tenant edit still succeeds');
SELECT throws_ok(
  $$UPDATE public.hierarchy_nodes SET organization_id = '8a7b1c0d-4222-4222-8222-222222222222'
      WHERE node_key = 'acc03-configured'$$,
  '23503', NULL, 'a manager of both tenants cannot transfer a node with current settings');
UPDATE public.hierarchy_nodes SET node_type = 'site' WHERE node_key = 'acc03-configured';
SELECT is((SELECT node_type FROM public.hierarchy_nodes WHERE node_key = 'acc03-configured'),
  'site', 'a detached node can change type while keeping its settings in the same tenant');
RESET ROLE;

SELECT is((SELECT s.cached_value FROM public.effective_settings s
  JOIN public.hierarchy_nodes n ON n.id = s.hierarchy_node_id
  WHERE n.node_key = 'acc03-configured' AND n.organization_id = '8a7b1c0d-4111-4111-8111-111111111111'),
  '{"tenant":"A"}'::jsonb, 'the original tenant retains its projection');

-- Reproduce the storage state left by the governance reset without requiring that migration.
DELETE FROM public.effective_settings WHERE category = 'acc03_owner';
UPDATE public.effective_settings_versions SET effective_until = effective_from + interval '1 second'
 WHERE category = 'acc03_owner';
SELECT ok(NOT EXISTS (SELECT FROM public.effective_settings WHERE category = 'acc03_owner')
          AND EXISTS (SELECT FROM public.effective_settings_versions
                       WHERE category = 'acc03_owner' AND effective_until IS NOT NULL),
          'only closed history remains');
SET LOCAL ROLE authenticated;
SELECT throws_ok(
  $$UPDATE public.hierarchy_nodes SET organization_id = '8a7b1c0d-4222-4222-8222-222222222222'
      WHERE node_key = 'acc03-configured'$$,
  '23503', NULL, 'closed history alone still prevents tenant reassignment');
RESET ROLE;
SELECT throws_ok(
  $$UPDATE public.effective_settings_versions SET hierarchy_node_id = '8a7b1c0d-4111-4111-8111-000000000002'
      WHERE category = 'acc03_owner'$$,
  '23514', 'effective settings version cannot change hierarchy node',
  'direct updates cannot reparent the closed version to the other tenant');

SELECT * FROM finish();
ROLLBACK;
