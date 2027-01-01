BEGIN;
SELECT plan(19);

SELECT has_table('public', 'upgrade_notice_remediations', 'per-operator upgrade remediation state exists');
SELECT has_function('public', 'read_upgrade_notice_dashboard_v1', ARRAY['integer'], 'shared upgrade notice read model exists');
SELECT has_function('public', 'acknowledge_upgrade_notice_v1', ARRAY['jsonb'], 'acknowledgement RPC exists');
SELECT has_function('api', 'read_upgrade_notice_dashboard_v1', ARRAY['jsonb'], 'Console API read wrapper exists');
SELECT has_function('api', 'acknowledge_upgrade_notice_v1', ARRAY['jsonb'], 'Console API write wrapper exists');

SELECT ok(
  NOT has_table_privilege(role_name, 'public.upgrade_notice_remediations',
    'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
  AND NOT has_any_column_privilege(role_name, 'public.upgrade_notice_remediations',
    'SELECT, INSERT, UPDATE, REFERENCES'),
  role_name || ' has no direct table or column access to remediation state'
)
FROM (VALUES ('anon'), ('authenticated'), ('service_role'), ('ui_rpc_executor')) AS callers(role_name);

SELECT ok(
  NOT has_function_privilege('anon', signature, 'EXECUTE')
  AND has_function_privilege('authenticated', signature, 'EXECUTE')
  AND has_function_privilege('service_role', signature, 'EXECUTE')
  AND (SELECT prosecdef FROM pg_proc WHERE oid = signature::regprocedure),
  signature || ' retains definer execution for authorized callers and excludes anon'
)
FROM (VALUES
  ('public.read_upgrade_notice_dashboard_v1(integer)'),
  ('public.acknowledge_upgrade_notice_v1(jsonb)'),
  ('api.read_upgrade_notice_dashboard_v1(jsonb)'),
  ('api.acknowledge_upgrade_notice_v1(jsonb)')
) AS rpcs(signature);

SELECT ok(
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.upgrade_notice_remediations'::regclass),
  'remediation state has RLS enabled'
);
SELECT ok(
  NOT EXISTS (
    SELECT 1 FROM pg_policy
    WHERE polrelid = 'public.upgrade_notice_remediations'::regclass AND polpermissive
  ),
  'no permissive row policy allows direct access if grants change'
);

SELECT ok(
  EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
    WHERE i.indrelid = 'public.upgrade_notice_remediations'::regclass
      AND a.attname = fk_column AND i.indpred IS NULL AND i.indisvalid AND i.indisready
  ),
  fk_column || ' leads a full index for user deletion'
)
FROM (VALUES ('user_id'), ('acknowledged_by')) AS fks(fk_column);

SELECT ok(
  EXISTS (
    SELECT 1 FROM public.table_contracts
    WHERE table_schema = 'public' AND table_name = 'upgrade_notice_remediations'
      AND created_at_required AND updated_at_required AND audit_enabled
  ),
  'remediation state requires canonical timestamps and auditing'
);
SELECT is(
  (SELECT count(*) FROM pg_trigger
   WHERE tgrelid = 'public.upgrade_notice_remediations'::regclass AND tgenabled IN ('O', 'A')
     AND (tgname, tgfoid) IN (
       ('trg_upgrade_notice_remediations_set_updated_at', 'public.set_updated_at()'::regprocedure),
       ('audit_row_change', 'public.audit_capture_row_change()'::regprocedure),
       ('audit_truncate_change', 'public.audit_capture_row_change()'::regprocedure)
     )),
  3::bigint,
  'timestamp, row audit and truncate audit triggers are active'
);
SELECT * FROM finish();
ROLLBACK;
