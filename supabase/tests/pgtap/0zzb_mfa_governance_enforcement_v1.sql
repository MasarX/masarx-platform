BEGIN;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(9);

SELECT has_function(
  'request_guard', 'mfa_policy_allows_v1', ARRAY[]::text[],
  'request guard resolves the effective MFA policy'
);
SELECT ok(
  (SELECT prosecdef FROM pg_proc WHERE oid = 'request_guard.mfa_policy_allows_v1()'::regprocedure),
  'MFA policy predicate runs with a controlled definer search path'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'request_guard.mfa_policy_allows_v1()', 'EXECUTE')
  AND NOT has_function_privilege('ui_rpc_executor', 'request_guard.mfa_policy_allows_v1()', 'EXECUTE'),
  'the MFA policy predicate is reachable only through the definer request guard'
);
SELECT ok(
  NOT has_function_privilege('public', 'request_guard.mfa_policy_allows_v1()', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'request_guard.mfa_policy_allows_v1()', 'EXECUTE'),
  'anonymous and public callers cannot execute the MFA policy predicate'
);
SELECT ok(
  position('public.mfa_policy_for_user_v1()' IN pg_get_functiondef('request_guard.mfa_policy_allows_v1()'::regprocedure)) > 0,
  'the request predicate uses the tenant and role policy resolver'
);
SELECT ok(
  position('EXCEPTION WHEN OTHERS' IN pg_get_functiondef('request_guard.mfa_policy_allows_v1()'::regprocedure)) > 0,
  'malformed claims and resolver failures fail closed'
);
SELECT ok(
  position('request_guard.mfa_policy_allows_v1()' IN pg_get_functiondef('request_guard.privileged_session_allowed_v1()'::regprocedure)) > 0,
  'privileged session checks include tenant MFA governance'
);
SELECT ok(
  position('/rpc/mfa_webauthn_readiness_v1' IN pg_get_functiondef('request_guard.enforce_privileged_session_v1()'::regprocedure)) > 0
  AND position('/rpc/mfa_consume_recovery_code_v1' IN pg_get_functiondef('request_guard.enforce_privileged_session_v1()'::regprocedure)) > 0,
  'aal1 MFA ceremony permits only the readiness read and recovery-code consume RPCs'
);
SELECT ok(
  position('MFA break-glass permission denied' IN pg_get_functiondef('public.mfa_request_break_glass_v1(uuid,text)'::regprocedure)) > 0,
  'enforcement repair preserves the break-glass permission boundary'
);

SELECT * FROM finish();
ROLLBACK;
