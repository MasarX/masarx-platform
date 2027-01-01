BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;

SELECT plan(54);
SELECT has_table('public', 'enterprise_verified_domains', 'verified domain registry exists');
SELECT has_table('public', 'enterprise_identity_connections', 'Enterprise IdP registry exists');
SELECT has_view('public', 'v_verified_domain_directory', 'verified domain redacted view exists');
SELECT has_view('public', 'v_enterprise_identity_connection_directory', 'IdP redacted view exists');
SELECT has_column('public', 'enterprise_verified_domains', 'challenge_digest', 'challenge is represented by a digest');
SELECT has_column('public', 'enterprise_verified_domains', 'evidence_digest', 'verification evidence is represented by a digest');
SELECT has_column('public', 'enterprise_identity_connections', 'secret_ref', 'IdP secret uses a Vault reference');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.enterprise_verified_domains'::regclass), 'domain registry has RLS');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.enterprise_identity_connections'::regclass), 'IdP registry has RLS');
SELECT ok(NOT EXISTS (
  SELECT 1 FROM pg_attribute a
  WHERE a.attrelid = 'public.v_enterprise_identity_connection_directory'::regclass
    AND a.attname IN ('secret_ref', 'config_metadata') AND NOT a.attisdropped
), 'IdP browser projection excludes secret material');
SELECT ok(NOT has_table_privilege('authenticated', 'public.enterprise_identity_connections', 'SELECT'), 'authenticated cannot select raw IdP rows');
SELECT ok(has_table_privilege('authenticated', 'public.v_enterprise_identity_connection_directory', 'SELECT'), 'authenticated can select redacted IdP projection');
SELECT ok(EXISTS (
  SELECT 1 FROM public.table_contracts
  WHERE table_schema = 'public' AND table_name = 'enterprise_verified_domains'
    AND created_at_required AND updated_at_required AND audit_enabled
), 'verified domain registry has the canonical audited table contract');
SELECT ok(EXISTS (
  SELECT 1 FROM public.table_contracts
  WHERE table_schema = 'public' AND table_name = 'enterprise_identity_connections'
    AND created_at_required AND updated_at_required AND audit_enabled
), 'Enterprise IdP registry has the canonical audited table contract');
SELECT ok(EXISTS (
  SELECT 1 FROM public.audit_redaction_rules
  WHERE table_schema = 'public' AND table_name = 'enterprise_verified_domains'
    AND 'challenge_digest' = ANY(columns) AND 'evidence_digest' = ANY(columns)
), 'verified domain audit payloads redact verification digests');
SELECT ok(EXISTS (
  SELECT 1 FROM public.audit_redaction_rules
  WHERE table_schema = 'public' AND table_name = 'enterprise_identity_connections'
    AND 'secret_ref' = ANY(columns)
), 'Enterprise IdP audit payloads redact Vault references');
SELECT ok(has_table_privilege('ui_rpc_executor', 'public.enterprise_verified_domains', 'SELECT'), 'executor can read the verified domain base relation');
SELECT ok(has_table_privilege('ui_rpc_executor', 'public.enterprise_identity_connections', 'SELECT'), 'executor can read the Enterprise IdP base relation');
SELECT ok(has_table_privilege('ui_rpc_executor', 'public.v_verified_domain_directory', 'SELECT'), 'executor can read the verified domain directory view');
SELECT ok(has_table_privilege('ui_rpc_executor', 'public.v_enterprise_identity_connection_directory', 'SELECT'), 'executor can read the Enterprise IdP directory view');

SELECT ok(NOT EXISTS (
  SELECT FROM unnest(ARRAY['enterprise_verified_domains', 'enterprise_identity_connections',
    'v_verified_domain_directory', 'v_enterprise_identity_connection_directory']) AS r(name)
  WHERE has_table_privilege('anon', 'public.' || r.name, 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('authenticated', 'public.' || r.name, 'INSERT,UPDATE,DELETE')
     OR has_table_privilege('ui_rpc_executor', 'public.' || r.name, 'INSERT,UPDATE,DELETE')
), 'no anonymous reads or browser/executor mutations on either registry or directory');
SELECT ok(NOT has_column_privilege('authenticated', 'public.enterprise_verified_domains', 'challenge_digest', 'SELECT')
  AND NOT has_column_privilege('authenticated', 'public.enterprise_verified_domains', 'evidence_digest', 'SELECT')
  AND NOT has_column_privilege('authenticated', 'public.enterprise_verified_domains', 'verifier_reference', 'SELECT')
  AND NOT has_column_privilege('authenticated', 'public.enterprise_identity_connections', 'secret_ref', 'SELECT'),
  'restricted columns cannot be read directly');

CREATE TEMP TABLE ids AS SELECT gen_random_uuid() org_a, gen_random_uuid() org_b,
  gen_random_uuid() admin_a, gen_random_uuid() driver_a, gen_random_uuid() dns_a,
  gen_random_uuid() http_b, gen_random_uuid() pending_a;
GRANT SELECT ON ids TO authenticated, service_role;
INSERT INTO public.organizations (id, name, slug)
SELECT org_a, 'Identity A', 'identity-a-' || left(org_a::text, 8) FROM ids
UNION ALL SELECT org_b, 'Identity B', 'identity-b-' || left(org_b::text, 8) FROM ids;
INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type)
SELECT admin_a, org_a, admin_a::text || '@example.com', 'Admin A', 'ops_admin', 'tenant' FROM ids
UNION ALL SELECT driver_a, org_a, driver_a::text || '@example.com', 'Driver A', 'driver', 'tenant' FROM ids;

SET LOCAL ROLE service_role;
INSERT INTO public.enterprise_verified_domains
  (id, organization_id, domain, verification_method, challenge_digest, status, evidence_digest,
   evidence_observed_at, verified_at, evidence_dns_name, verifier_reference)
SELECT dns_a, org_a, 'a.example', 'dns_txt', repeat('a',64), 'verified', repeat('a',64),
  now(), now(), '_verification.a.example', 'internal-check' FROM ids;
INSERT INTO public.enterprise_verified_domains
  (id, organization_id, domain, verification_method, challenge_digest, status, evidence_digest,
   evidence_observed_at, verified_at, evidence_http_url, evidence_http_status, evidence_tls_valid)
SELECT http_b, org_b, 'b.example', 'http_well_known', repeat('b',64), 'verified', repeat('b',64),
  now(), now(), 'https://b.example/.well-known/verification', 200, true FROM ids;
INSERT INTO public.enterprise_verified_domains (id, organization_id, domain, verification_method, challenge_digest)
SELECT pending_a, org_a, 'pending.example', 'dns_txt', repeat('c',64) FROM ids;
RESET ROLE;

SELECT is((SELECT count(*) FROM public.enterprise_verified_domains
  WHERE id IN (SELECT dns_a FROM ids UNION ALL SELECT http_b FROM ids) AND status='verified'),
  2::bigint, 'service records both DNS and HTTPS verification results');
SELECT throws_ok($$UPDATE public.enterprise_verified_domains SET evidence_http_status = NULL
  WHERE id = (SELECT http_b FROM ids)$$, '23514', NULL, 'missing HTTP status cannot verify ownership');
SELECT throws_ok($$UPDATE public.enterprise_verified_domains SET evidence_http_status = 302
  WHERE id = (SELECT http_b FROM ids)$$, '23514', NULL, 'a redirect is not proof of ownership');
SELECT throws_ok($$UPDATE public.enterprise_verified_domains SET evidence_tls_valid = false
  WHERE id = (SELECT http_b FROM ids)$$, '23514', NULL, 'invalid TLS cannot verify ownership');
SELECT throws_ok($$UPDATE public.enterprise_verified_domains SET evidence_http_url = 'https://b.example.other/.well-known/verification'
  WHERE id = (SELECT http_b FROM ids)$$, '23514', NULL, 'another HTTPS origin cannot verify ownership');
SELECT throws_ok($$UPDATE public.enterprise_verified_domains SET evidence_dns_name = '_verification.other.example'
  WHERE id = (SELECT dns_a FROM ids)$$, '23514', NULL, 'unrelated DNS evidence is refused');
SELECT throws_ok($$UPDATE public.enterprise_verified_domains SET evidence_digest = repeat('f',64)
  WHERE id = (SELECT dns_a FROM ids)$$, '23514', NULL, 'a different challenge token cannot verify ownership');
SELECT throws_ok($$UPDATE public.enterprise_verified_domains SET status = 'verified'
  WHERE id = (SELECT pending_a FROM ids)$$, '23514', NULL, 'no evidence means no verification');

SET LOCAL ROLE service_role;
INSERT INTO public.enterprise_identity_connections
  (organization_id, verified_domain_id, display_name, protocol, issuer_url, metadata_url, status, enabled)
SELECT org_a, dns_a, 'SAML A', 'saml_2_0', 'https://id.a.example', 'https://id.a.example/metadata', 'active', true FROM ids;
INSERT INTO public.enterprise_identity_connections
  (organization_id, verified_domain_id, display_name, protocol, issuer_url, client_id, secret_ref, status, enabled)
SELECT org_b, http_b, 'OIDC B', 'oidc', 'https://id.b.example', 'test-b', NULL, 'active', true FROM ids
UNION ALL SELECT org_a, pending_a, 'OIDC A', 'oidc', 'https://id.a.example', 'test-a',
  'vault://identity/' || org_a::text, 'draft', false FROM ids;
RESET ROLE;

SELECT throws_ok($$UPDATE public.enterprise_identity_connections SET verified_domain_id = (SELECT http_b FROM ids)
  WHERE organization_id = (SELECT org_a FROM ids) AND protocol = 'oidc'$$, '23503', NULL, 'even drafts cannot link across tenants');
SELECT throws_ok($$UPDATE public.enterprise_identity_connections SET status = 'active', enabled = true
  WHERE organization_id = (SELECT org_a FROM ids) AND protocol = 'oidc'$$, '23503', NULL, 'pending proof cannot activate a connection');
SELECT throws_ok($$UPDATE public.enterprise_identity_connections SET enabled = true
  WHERE organization_id = (SELECT org_a FROM ids) AND protocol = 'oidc'$$, '23514', NULL, 'a draft cannot bypass activation by enabling it');
SELECT throws_ok($$UPDATE public.enterprise_identity_connections SET verified_domain_id = NULL
  WHERE organization_id = (SELECT org_a FROM ids) AND protocol = 'saml_2_0'$$, '23514', NULL, 'active providers must retain a domain');
SELECT throws_ok($$UPDATE public.enterprise_identity_connections SET client_id = ' '
  WHERE organization_id = (SELECT org_a FROM ids) AND protocol = 'oidc'$$, '23514', NULL, 'OIDC needs a client identifier');
SELECT throws_ok($$UPDATE public.enterprise_identity_connections SET metadata_url = NULL, entity_id = ''
  WHERE organization_id = (SELECT org_a FROM ids) AND protocol = 'saml_2_0'$$, '23514', NULL, 'SAML needs metadata or an entity identifier');
SELECT throws_ok($$UPDATE public.enterprise_verified_domains SET status = 'revoked'
  WHERE id = (SELECT dns_a FROM ids)$$, '23503', NULL, 'a verified domain cannot be revoked under an active connection');

SELECT ok(EXISTS (SELECT FROM public.audit_table_changes
  WHERE organization_id = (SELECT org_a FROM ids) AND table_name = 'enterprise_verified_domains'
    AND row_new->>'id' = (SELECT dns_a::text FROM ids)
    AND row_new @> '{"challenge_digest":"[REDACTED]","evidence_digest":"[REDACTED]","verifier_reference":"[REDACTED]"}'),
  'domain evidence is redacted in the captured audit event');
SELECT ok(EXISTS (SELECT FROM public.audit_table_changes
  WHERE organization_id = (SELECT org_a FROM ids) AND table_name = 'enterprise_identity_connections'
    AND row_new->>'display_name' = 'OIDC A' AND row_new->>'secret_ref' = '[REDACTED]'),
  'provider Vault reference is redacted in the captured audit event');

CREATE FUNCTION pg_temp.as_user(p_user uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('role', 'authenticated', 'sub', p_user)::text, true);
END $$;
SELECT pg_temp.as_user((SELECT admin_a FROM ids));
SET LOCAL ROLE authenticated;
SELECT is((SELECT array_agg(domain ORDER BY domain) FROM public.v_verified_domain_directory),
  ARRAY['a.example','pending.example'], 'tenant admin sees only own domains');
SELECT is((SELECT array_agg(display_name ORDER BY display_name) FROM public.v_enterprise_identity_connection_directory),
  ARRAY['OIDC A','SAML A'], 'tenant admin can query the invoker view without Vault access');
SELECT ok((SELECT has_secret AND verified_domain IS NULL FROM public.v_enterprise_identity_connection_directory
  WHERE display_name = 'OIDC A'), 'pending domain is never described as verified, and secret presence is visible');
SELECT throws_ok($$SELECT secret_ref FROM public.enterprise_identity_connections$$, '42501', NULL, 'tenant admin cannot read Vault references');
SELECT throws_ok($$UPDATE public.enterprise_verified_domains SET status = 'failed'$$, '42501', NULL, 'tenant admin cannot attest ownership');
SELECT throws_ok($$DELETE FROM public.enterprise_identity_connections$$, '42501', NULL, 'tenant admin cannot change provider registrations');

WITH result AS (SELECT api.ui_list_resource_v1('verified_domains', jsonb_build_object('organization_id', org_a)) AS data FROM ids)
SELECT ok(jsonb_array_length(data->'items') = 2
    AND data->'items' @> '[{"domain":"a.example","verification_method":"dns_txt","status":"verified"}]'
    AND NOT (data->'keys' ?| ARRAY['challenge_digest','evidence_digest','verifier_reference']),
  'Console domain read returns scoped and redacted records') FROM result;
WITH result AS (SELECT api.ui_list_resource_v1('enterprise_identity_connections', jsonb_build_object('organization_id', org_a)) AS data FROM ids)
SELECT ok(jsonb_array_length(data->'items') = 2
    AND data->'items' @> '[{"display_name":"SAML A","verified_domain":"a.example","enabled":true},
      {"display_name":"OIDC A","verified_domain":null,"has_secret":true}]'
    AND NOT (data->'keys' ? 'secret_ref'),
  'Console reads both protocols through the executor without disclosing secrets') FROM result;
SELECT is(api.ui_list_resource_v1('verified_domains', jsonb_build_object('organization_id', org_b))->'items',
  '[]'::jsonb, 'a foreign organization filter cannot read domains') FROM ids;
SELECT is(api.ui_list_resource_v1('enterprise_identity_connections', jsonb_build_object('organization_id', org_b))->'items',
  '[]'::jsonb, 'a foreign organization filter cannot read providers') FROM ids;
RESET ROLE;

SELECT pg_temp.as_user((SELECT driver_a FROM ids));
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*) FROM public.v_verified_domain_directory), 0::bigint, 'no settings capability means no domain rows');
SELECT is((SELECT count(*) FROM public.v_enterprise_identity_connection_directory), 0::bigint, 'no settings capability means no provider rows');
SELECT throws_ok($$SELECT api.ui_list_resource_v1('verified_domains')$$, '42501', NULL, 'driver cannot list domains');
SELECT throws_ok($$SELECT api.ui_list_resource_v1('enterprise_identity_connections')$$, '42501', NULL, 'driver cannot list providers');
RESET ROLE;

UPDATE public.enterprise_identity_connections SET status = 'disabled', enabled = false
  WHERE verified_domain_id = (SELECT dns_a FROM ids);
UPDATE public.enterprise_verified_domains SET status = 'revoked' WHERE id = (SELECT dns_a FROM ids);
SELECT ok((SELECT verified_domain IS NULL AND NOT enabled FROM public.v_enterprise_identity_connection_directory
  WHERE verified_domain_id = (SELECT dns_a FROM ids)), 'disabling allows revocation and removes the verified label');

SELECT * FROM finish();
ROLLBACK;
