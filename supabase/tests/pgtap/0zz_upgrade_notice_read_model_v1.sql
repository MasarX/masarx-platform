BEGIN;
SELECT plan(8);

SELECT has_table('public', 'upgrade_notice_remediations', 'upgrade remediation state is append-only business data');
SELECT has_function('public', 'read_upgrade_notice_dashboard_v1', ARRAY['integer'], 'shared upgrade notice read model exists');
SELECT has_function('public', 'acknowledge_upgrade_notice_v1', ARRAY['jsonb'], 'acknowledgement RPC exists');
SELECT has_function('api', 'read_upgrade_notice_dashboard_v1', ARRAY['jsonb'], 'Console API read wrapper exists');
SELECT has_function('api', 'acknowledge_upgrade_notice_v1', ARRAY['jsonb'], 'Console API write wrapper exists');
SELECT ok(
  has_table_privilege('anon', 'public.upgrade_notice_remediations', 'SELECT') = false,
  'anonymous callers cannot read remediation state'
);
SELECT ok(
  has_function_privilege('anon', 'public.acknowledge_upgrade_notice_v1(jsonb)', 'EXECUTE') = false
    AND has_function_privilege('authenticated', 'public.acknowledge_upgrade_notice_v1(jsonb)', 'EXECUTE'),
  'acknowledgement is authenticated-only'
);
SELECT ok(
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.upgrade_notice_remediations'::regclass),
  'remediation state has RLS enabled'
);
SELECT * FROM finish();
ROLLBACK;
