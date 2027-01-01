BEGIN;
SELECT plan(21);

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

-- now() is transaction-stable. Give the first acknowledgement an older timestamp
-- so a snapshot taken before set_updated_at cannot match the final update.
ALTER TABLE public.upgrade_notice_remediations
  ALTER COLUMN updated_at SET DEFAULT (now() - interval '1 second');

CREATE FUNCTION pg_temp.test_upgrade_notice_audit()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_user uuid := gen_random_uuid();
  v_template uuid := gen_random_uuid();
  v_notice jsonb := jsonb_build_object('notice_type', 'label_templates', 'record_id', v_template);
  v_pk jsonb := v_notice || jsonb_build_object('organization_id', v_org, 'user_id', v_user);
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Upgrade audit', 'upgrade-audit-' || v_org);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (v_user, v_org, v_user || '@example.test', 'Upgrade operator', 'ops_admin', 'active', 'tenant');
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['ops_admin'], v_user);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT v_org, v_user, id, v_user FROM public.rbac_roles WHERE organization_id = v_org AND key = 'ops_admin'
  ON CONFLICT DO NOTHING;

  -- The out-of-bounds barcode produces an active notice via normal label validation.
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, template_scope_type, template_scope_id, renderer_config
  ) VALUES (
    v_template, v_org, 'upgrade_audit', 'tenant', v_org,
    '{"page":{"width_inch":4,"height_inch":6},"blocks":[{"type":"barcode","x":500,"y":500,"width":20,"height":20}]}'
  );

  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  PERFORM api.acknowledge_upgrade_notice_v1(v_notice);
  PERFORM api.acknowledge_upgrade_notice_v1(v_notice || '{"remediation_status":"resolved"}'::jsonb);
  RESET ROLE;

  RETURN NEXT is(
    (SELECT array_agg(op ORDER BY op) FROM public.audit_table_changes
     WHERE organization_id = v_org AND schema_name = 'public'
       AND table_name = 'upgrade_notice_remediations' AND pk = v_pk),
    ARRAY['INSERT', 'UPDATE'],
    'repeated acknowledgement audits exactly one insert and one update'
  );
  RETURN NEXT ok(
    EXISTS (
      SELECT 1 FROM public.audit_table_changes a
      JOIN public.upgrade_notice_remediations r ON r.organization_id = a.organization_id
      WHERE a.organization_id = v_org AND a.schema_name = 'public'
        AND a.table_name = 'upgrade_notice_remediations' AND a.pk = v_pk AND a.op = 'UPDATE'
        AND r.user_id = v_user AND r.notice_type = 'label_templates' AND r.record_id = v_template
        AND a.row_old->>'remediation_status' = 'in_progress' AND r.remediation_status = 'resolved'
        AND a.row_new->>'remediation_status' = r.remediation_status
        AND (a.row_old->>'updated_at')::timestamptz < r.updated_at
        AND (a.row_new->>'updated_at')::timestamptz = r.updated_at
    ),
    'the audit update captures the final remediation status and stored updated_at'
  );
END;
$test$;

SELECT * FROM pg_temp.test_upgrade_notice_audit();
SELECT * FROM finish();
ROLLBACK;
