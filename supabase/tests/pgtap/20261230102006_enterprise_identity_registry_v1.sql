BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;

SELECT plan(20);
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

SELECT * FROM finish();
ROLLBACK;
