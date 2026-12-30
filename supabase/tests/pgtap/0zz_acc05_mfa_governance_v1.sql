BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(35);

SELECT has_table('public', 'mfa_requirement_policies', 'tenant and role MFA policy rows exist');
SELECT has_table('public', 'mfa_recovery_codes', 'recovery code inventory exists');
SELECT has_table('public', 'mfa_backup_factors', 'backup factor inventory exists');
SELECT has_table('public', 'mfa_break_glass_requests', 'break-glass requests exist');
SELECT has_table('public', 'mfa_break_glass_approvals', 'break-glass approvals exist');
SELECT has_column('public', 'mfa_requirement_policies', 'scope_type', 'policy scope is explicit');
SELECT has_column('public', 'mfa_requirement_policies', 'role_id', 'role policy can target an RBAC role');
SELECT has_column('public', 'mfa_requirement_policies', 'require_phishing_resistant', 'policy supports passkeys');
SELECT has_column('public', 'mfa_recovery_codes', 'code_hash', 'recovery codes store a hash');
SELECT has_column('public', 'mfa_recovery_codes', 'used_at', 'recovery codes are single-use');
SELECT has_column('public', 'mfa_backup_factors', 'revoked_at', 'backup factors support revocation');
SELECT has_column('public', 'mfa_break_glass_approvals', 'approver_user_id', 'approvals identify approvers');

SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.mfa_requirement_policies'::regclass), 'MFA policies use RLS');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.mfa_recovery_codes'::regclass), 'recovery codes use RLS');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.mfa_backup_factors'::regclass), 'backup factors use RLS');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.mfa_break_glass_requests'::regclass), 'break-glass requests use RLS');
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = 'public.mfa_break_glass_approvals'::regclass), 'break-glass approvals use RLS');

SELECT has_function('public', 'mfa_policy_for_user_v1', ARRAY['uuid'], 'MFA policy resolver exists');
SELECT has_function('public', 'mfa_issue_recovery_codes_v1', ARRAY['uuid', 'integer'], 'recovery code issuer exists');
SELECT has_function('public', 'mfa_consume_recovery_code_v1', ARRAY['text', 'uuid'], 'recovery code consumer exists');
SELECT has_function('public', 'mfa_register_backup_factor_v1', ARRAY['text', 'text', 'text'], 'backup factor registration exists');
SELECT has_function('public', 'mfa_revoke_backup_factor_v1', ARRAY['text'], 'backup factor revocation exists');
SELECT has_function('public', 'mfa_request_break_glass_v1', ARRAY['uuid', 'text'], 'break-glass request RPC exists');
SELECT has_function('public', 'mfa_approve_break_glass_v1', ARRAY['uuid'], 'break-glass approval RPC exists');
SELECT has_function('public', 'mfa_complete_break_glass_v1', ARRAY['uuid'], 'break-glass completion RPC exists');
SELECT has_function('public', 'mfa_webauthn_readiness_v1', ARRAY[]::text[], 'WebAuthn readiness RPC exists');
SELECT has_function('api', 'mfa_request_break_glass_v1', ARRAY['uuid', 'text'], 'API break-glass request wrapper exists');
SELECT has_function('api', 'mfa_approve_break_glass_v1', ARRAY['uuid'], 'API break-glass approval wrapper exists');
SELECT has_function('api', 'mfa_complete_break_glass_v1', ARRAY['uuid'], 'API break-glass completion wrapper exists');
SELECT ok((SELECT count(*) = 10 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'api' AND p.proname LIKE 'mfa_%' AND p.prosecdef), 'all MFA API wrappers are SECURITY DEFINER');
SELECT ok(NOT has_function_privilege('authenticated', 'public.mfa_consume_recovery_code_v1(text,uuid)'::regprocedure, 'EXECUTE'), 'authenticated cannot execute the underlying MFA definer');

SELECT ok((SELECT prosecdef FROM pg_proc WHERE oid = 'public.mfa_consume_recovery_code_v1(text,uuid)'::regprocedure), 'recovery consumer is a definer RPC');
SELECT ok(NOT has_table_privilege('authenticated', 'public.mfa_recovery_codes', 'SELECT'), 'authenticated cannot read recovery hashes');
SELECT ok(NOT has_table_privilege('anon', 'public.mfa_backup_factors', 'SELECT'), 'anonymous cannot read factor inventory');
SELECT ok(EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'mfa_recovery_codes_hash_uq'), 'recovery hashes have a uniqueness guard');
SELECT ok((SELECT bool_and(has_table_privilege('ui_rpc_executor', relation_name, 'SELECT'))
  FROM (VALUES
    ('public.mfa_requirement_policies'::text),
    ('public.mfa_backup_factors'::text),
    ('public.mfa_break_glass_requests'::text),
    ('public.mfa_break_glass_approvals'::text)
  ) AS relations(relation_name)), 'ui RPC executor has SELECT grants for every MFA read policy');
SELECT is((SELECT count(*) FROM pg_policy
  WHERE polrelid IN (
    'public.mfa_requirement_policies'::regclass,
    'public.mfa_backup_factors'::regclass,
    'public.mfa_break_glass_requests'::regclass,
    'public.mfa_break_glass_approvals'::regclass
  ) AND polcmd = 'r' AND 'ui_rpc_executor'::regrole::oid = ANY(polroles)),
  4::bigint, 'every MFA SELECT policy includes ui_rpc_executor');

SELECT * FROM finish();
ROLLBACK;
