BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;

SELECT plan(12);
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

SELECT * FROM finish();
ROLLBACK;
