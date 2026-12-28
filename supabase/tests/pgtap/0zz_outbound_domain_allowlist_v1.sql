-- pgTAP: a plugin request stays inside both domain allowlists, also when the lists share no domain or are not valid.
SET search_path TO public, pgtap, extensions, pg_temp;

BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(56);

SELECT is(public.outbound_domain_allowlist_v1(base, plugin), expected, label)
  FROM (VALUES
    ('[]'::jsonb, '[]'::jsonb, '[]'::jsonb, 'two empty lists do not restrict'),
    (NULL, NULL, '[]', 'two missing lists do not restrict'),
    ('null', 'null', '[]', 'two null lists do not restrict'),
    ('["api.one.test"]', '[]', '["api.one.test"]', 'an empty plugin list keeps the outbound list'),
    ('[]', '["api.one.test"]', '["api.one.test"]', 'an empty outbound list keeps the plugin list'),
    ('["API.one.test.", "api.two.test"]', '["api.one.test"]', '["api.one.test"]', 'only the shared domain stays'),
    ('["*.one.test"]', '["api.one.test", "one.test", "badone.test"]', '["api.one.test"]', 'a wildcard keeps the hosts it covers'),
    ('["api.one.test"]', '["*.one.test"]', '["api.one.test"]', 'the narrower entry stays whichever side it is on'),
    ('["*.one.test"]', '["*.eu.one.test"]', '["*.eu.one.test"]', 'the narrower wildcard stays'),
    ('["*"]', '["api.one.test"]', '["api.one.test"]', 'a full wildcard adds no restriction'),
    ('["*"]', '[]', '["*"]', 'a full wildcard stays when it is the only entry'),
    ('["*.one.test"]', '[".one.test"]', '["no domain is in both allowlists"]', 'a wildcard does not keep an entry with a leading dot'),
    ('["api.one.test"]', '["api.two.test"]', '["no domain is in both allowlists"]', 'lists without a shared domain allow no host')
  ) AS t(base, plugin, expected, label);

-- An invalid list allows no host, whichever side it is on and whatever the other list holds.
SELECT is(public.outbound_domain_allowlist_v1(bad, other) || public.outbound_domain_allowlist_v1(other, bad),
  '["no domain is in both allowlists", "no domain is in both allowlists"]'::jsonb,
  format('invalid list %s with %s allows no host', bad, other))
  FROM unnest(ARRAY['"api.one.test"', '{}', '7', 'true', '[""]', '["   "]', '["\t"]', '["\u00a0"]', '[null]', '[7]', '["."]', '[".."]',
    '["*."]', '["*.."]', '["*. ."]', '["[*]"]', '["api.one.test", "*."]', '["api.one.test", null]']::jsonb[]) AS bad,
       (VALUES ('[]'::jsonb), ('["api.one.test"]'::jsonb)) AS o(other);

SELECT ok(NOT has_function_privilege(role_name, 'public.outbound_domain_allowlist_v1(jsonb,jsonb)', 'EXECUTE'),
  role_name || ' cannot call the helper')
  FROM unnest(ARRAY['anon', 'authenticated']) AS role_name;

INSERT INTO public.organizations (id, name, slug)
VALUES ('d1640000-0000-4000-8000-000000000001', 'Allowlist Org', 'allowlist-org-d164');
INSERT INTO public.providers (id, organization_id, name, provider_type, enabled, priority_rank, health_status, metadata)
VALUES
  ('d1640000-0000-4000-8000-000000000002', 'd1640000-0000-4000-8000-000000000001', 'Plugin provider', 'http', true, 1, 'healthy',
    '{"managed_by":"integration_plugin","base_url":"https://api.two.test"}'),
  ('d1640000-0000-4000-8000-000000000003', 'd1640000-0000-4000-8000-000000000001', 'Platform provider', 'http', true, 2, 'healthy',
    '{"base_url":"https://api.one.test"}');
INSERT INTO public.outbound_calls (id, call_type, target_type, target_id, url, method, headers, body, status, context)
SELECT id::uuid, 'provider_api', 'provider', provider::uuid, url, 'POST', '{}', '{}', 'pending',
       '{"organization_id":"d1640000-0000-4000-8000-000000000001"}'
  FROM (VALUES
    ('d1640000-0000-4000-8000-000000000004', 'd1640000-0000-4000-8000-000000000002', 'https://api.two.test/orders'),
    ('d1640000-0000-4000-8000-000000000005', 'd1640000-0000-4000-8000-000000000003', 'https://api.one.test/orders')
  ) AS t(id, provider, url);

CREATE FUNCTION pg_temp.set_allowlists(p_base jsonb, p_plugin jsonb) RETURNS void LANGUAGE sql AS $$
  SELECT public.upsert_settings_value_v1('outbound_egress_policy', 'tenant', 'd1640000-0000-4000-8000-000000000001',
    jsonb_set(public.resolve_settings('outbound_egress_policy', 'global', NULL), '{policy,domain_allowlist}', p_base), 1, 'pgTAP');
  SELECT public.upsert_settings_value_v1('integration_plugin_egress_policy', 'tenant', 'd1640000-0000-4000-8000-000000000001',
    jsonb_set(public.resolve_settings('integration_plugin_egress_policy', 'global', NULL), '{domain_allowlist}', p_plugin), 1, 'pgTAP');
$$;
CREATE FUNCTION pg_temp.allowlist(p_job uuid) RETURNS jsonb LANGUAGE sql AS $$
  SELECT public.resolve_effective_outbound_egress_policy_v1(p_job) #> '{policy,domain_allowlist}'
$$;

SELECT pg_temp.set_allowlists('["api.one.test"]', '["api.two.test"]');
SELECT is(pg_temp.allowlist('d1640000-0000-4000-8000-000000000004'), '["no domain is in both allowlists"]'::jsonb,
  'a plugin list outside the outbound list does not lift the restriction');
SELECT is(pg_temp.allowlist('d1640000-0000-4000-8000-000000000005'), '["api.one.test"]'::jsonb,
  'a request that no plugin manages keeps the outbound list');

-- The outbound policy schema does not check the list, so the resolver must.
UPDATE public.settings SET cached_value = jsonb_set(cached_value, '{policy,domain_allowlist}', '"api.one.test"')
 WHERE category = 'outbound_egress_policy' AND scope_id = 'd1640000-0000-4000-8000-000000000001';
SELECT is(pg_temp.allowlist('d1640000-0000-4000-8000-000000000005'), '["no domain is in both allowlists"]'::jsonb,
  'an outbound list that is not a list allows no host for a request that no plugin manages');

SELECT pg_temp.set_allowlists('["*.two.test"]', '["api.two.test"]');
SELECT is(pg_temp.allowlist('d1640000-0000-4000-8000-000000000004'), '["api.two.test"]'::jsonb,
  'a plugin host covered by an outbound wildcard is allowed');
SELECT is(public.resolve_effective_outbound_egress_policy_v1('d1640000-0000-4000-8000-000000000004') #>> '{policy,transport_mode}',
  'guarded_proxy', 'the rest of the policy is unchanged');

SELECT * FROM finish();
ROLLBACK;
