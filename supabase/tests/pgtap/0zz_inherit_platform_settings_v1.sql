-- pgTAP: new organizations, clients and senders inherit settings instead of copying them.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(14);

CREATE TEMP TABLE scope_ids AS
SELECT gen_random_uuid() AS org, gen_random_uuid() AS client, gen_random_uuid() AS sender;

INSERT INTO public.organizations (id, name, slug)
SELECT org, 'Inherit settings org', 'inherit-' || org FROM scope_ids;
INSERT INTO public.clients (id, organization_id, name, slug, status)
SELECT client, org, 'Inherit settings client', 'inherit-' || client, 'active' FROM scope_ids;
INSERT INTO public.senders (id, client_id, name, brand_name, status)
SELECT sender, client, 'Inherit settings sender', 'Inherit settings sender', 'active' FROM scope_ids;

SELECT bag_eq(
  $$ SELECT s.category FROM public.settings s, scope_ids i WHERE s.scope_type = 'tenant' AND s.scope_id = i.org $$,
  $$ VALUES ('access_control_policy'), ('mobile_shell_policy'), ('workflow_binding_policy') $$,
  'a new organization stores only the settings that are its own from the start'
);
SELECT bag_eq(
  $$ SELECT s.scope_type, s.category FROM public.settings s, scope_ids i WHERE s.scope_id IN (i.client, i.sender) $$,
  $$ VALUES ('client', 'access_control_policy'), ('sender', 'access_control_policy') $$,
  'a new client and a new sender store only their access policy'
);

SELECT is(r.value #>> '{settings_defaults,status}', 'healthy', r.scope || ' has every required setting in force')
  FROM scope_ids i
  CROSS JOIN LATERAL (VALUES
    ('tenant', public.onboarding_readiness_snapshot_v1('tenant', i.org)),
    ('client', public.onboarding_readiness_snapshot_v1('client', i.client)),
    ('sender', public.onboarding_readiness_snapshot_v1('sender', i.sender))) AS r(scope, value);
SELECT cmp_ok(
  (public.onboarding_readiness_snapshot_v1('sender', sender) #>> '{settings_defaults,required_count}')::int, '>', 100,
  'readiness still counts every required setting'
) FROM scope_ids;

SELECT public.upsert_settings_value_v1('scan_policy', 'global', NULL,
  s.cached_value || '{"inherit_check":"platform"}', sv.schema_version, 'pgTAP platform change')
  FROM public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id
 WHERE s.category = 'scan_policy' AND s.scope_type = 'global';
SELECT is(public.resolve_settings('scan_policy', 'tenant', org) ->> 'inherit_check', 'platform',
  'a later platform change reaches the organization') FROM scope_ids;
SELECT is(public.resolve_settings('scan_policy', 'sender', sender) ->> 'inherit_check', 'platform',
  'a later platform change reaches the sender') FROM scope_ids;

SELECT public.upsert_settings_value_v1('scan_policy', 'tenant', i.org,
  s.cached_value || '{"inherit_check":"organization"}', sv.schema_version, 'pgTAP organization change')
  FROM scope_ids i, public.settings s JOIN public.settings_versions sv ON sv.id = s.settings_version_id
 WHERE s.category = 'scan_policy' AND s.scope_type = 'global';
SELECT is(public.resolve_settings('scan_policy', 'sender', sender) ->> 'inherit_check', 'organization',
  'an organization change reaches its senders') FROM scope_ids;

SELECT is(
  public.bootstrap_scope_settings_defaults_v1('client', client,
    '{"materialize_defaults":{"client":{"include_categories":["scan_policy"]}}}', 'pgtap') -> 'seeded_categories',
  '["scan_policy"]'::jsonb,
  'the onboarding policy can still name a setting to store'
) FROM scope_ids;
SELECT is(
  public.bootstrap_scope_settings_defaults_v1('tenant', org, public.resolve_saas_onboarding_policy_v1(), 'pgtap')
    -> 'seeded_categories', '[]'::jsonb, 'running onboarding again adds nothing'
) FROM scope_ids;
SELECT is(public.resolve_settings('scan_policy', 'tenant', org) ->> 'inherit_check', 'organization',
  'running onboarding again keeps the organization value') FROM scope_ids;

DELETE FROM public.settings WHERE category = 'pod_policy';
SELECT ok(
  public.onboarding_readiness_snapshot_v1('client', client) #> '{settings_defaults,missing_categories}' ? 'pod_policy',
  'readiness reports a setting without any value in force'
) FROM scope_ids;
SELECT throws_like(
  format('SELECT public.bootstrap_scope_settings_defaults_v1(%L, %L, public.resolve_saas_onboarding_policy_v1(), %L)',
    'client', client, 'pgtap'),
  '%missing required defaults%pod_policy%',
  'onboarding stops when a required setting has no value in force'
) FROM scope_ids;

SELECT * FROM finish();
ROLLBACK;
