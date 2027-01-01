BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(29);

SELECT has_table('public', t::name, t || ' exists')
FROM unnest(ARRAY['mfa_requirement_policies', 'mfa_backup_factors', 'mfa_break_glass_requests', 'mfa_break_glass_approvals']) t;
SELECT ok((SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass), t || ' uses RLS')
FROM unnest(ARRAY['mfa_requirement_policies', 'mfa_backup_factors', 'mfa_break_glass_requests', 'mfa_break_glass_approvals']) t;
SELECT has_column('public', 'mfa_requirement_policies', 'scope_type', 'policy scope is explicit');
SELECT has_column('public', 'mfa_requirement_policies', 'role_id', 'role policy can target an RBAC role');
SELECT has_column('public', 'mfa_requirement_policies', 'require_phishing_resistant', 'policy supports passkeys');
SELECT has_column('public', 'mfa_backup_factors', 'revoked_at', 'backup factors support revocation');
SELECT has_column('public', 'mfa_break_glass_approvals', 'approver_user_id', 'approvals identify approvers');

SELECT has_function('public', 'mfa_policy_for_user_v1', ARRAY['uuid'], 'MFA policy resolver exists');
SELECT has_function('public', 'mfa_register_backup_factor_v1', ARRAY['text', 'text', 'text'], 'backup factor registration exists');
SELECT has_function('public', 'mfa_revoke_backup_factor_v1', ARRAY['text'], 'backup factor revocation exists');
SELECT has_function('public', 'mfa_request_break_glass_v1', ARRAY['uuid', 'text'], 'break-glass request RPC exists');
SELECT has_function('public', 'mfa_approve_break_glass_v1', ARRAY['uuid'], 'break-glass approval RPC exists');
SELECT has_function('public', 'mfa_complete_break_glass_v1', ARRAY['uuid'], 'break-glass completion RPC exists');
SELECT has_function('public', 'mfa_webauthn_readiness_v1', ARRAY[]::text[], 'WebAuthn readiness RPC exists');
SELECT has_function('api', 'mfa_request_break_glass_v1', ARRAY['uuid', 'text'], 'API break-glass request wrapper exists');
SELECT has_function('api', 'mfa_approve_break_glass_v1', ARRAY['uuid'], 'API break-glass approval wrapper exists');
SELECT has_function('api', 'mfa_complete_break_glass_v1', ARRAY['uuid'], 'API break-glass completion wrapper exists');
SELECT ok((SELECT count(*) = 8 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'api' AND p.proname LIKE 'mfa_%' AND p.prosecdef), 'all MFA API wrappers are SECURITY DEFINER');

SELECT ok(NOT has_table_privilege('anon', 'public.mfa_backup_factors', 'SELECT'), 'anonymous cannot read factor inventory');

SELECT hasnt_table('public', 'mfa_recovery_codes', 'Auth owns recovery codes');
SELECT hasnt_function('api', 'mfa_issue_recovery_codes_v1', 'no parallel SQL issuer');
SELECT hasnt_function('api', 'mfa_consume_recovery_code_v1', 'no boolean recovery shortcut');
SELECT ok(NOT has_function_privilege('authenticated', 'public.mfa_policy_for_user_v1(uuid)', 'EXECUTE'),
  'authenticated cannot execute the underlying MFA definer');
SELECT * FROM finish();
ROLLBACK;
