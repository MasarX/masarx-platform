BEGIN;
SELECT plan(35);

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
  AND NOT has_function_privilege('ui_rpc_executor', signature, 'EXECUTE')
  AND has_function_privilege('authenticated', signature, 'EXECUTE')
  AND has_function_privilege('service_role', signature, 'EXECUTE')
  AND (SELECT prosecdef = expected_definer FROM pg_proc WHERE oid = signature::regprocedure),
  signature || ' enforces the expected security mode and caller grants'
)
FROM (VALUES
  ('public.read_upgrade_notice_dashboard_v1(integer)', true),
  ('public.acknowledge_upgrade_notice_v1(jsonb)', true),
  ('api.read_upgrade_notice_dashboard_v1(jsonb)', false),
  ('api.acknowledge_upgrade_notice_v1(jsonb)', false)
) AS rpcs(signature, expected_definer);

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

CREATE FUNCTION pg_temp.act_as(p_user uuid) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true),
         set_config('request.jwt.claim.role', CASE WHEN p_user IS NULL THEN '' ELSE 'authenticated' END, true),
         set_config('request.jwt.claims', CASE WHEN p_user IS NULL THEN '{}'
           ELSE jsonb_build_object('sub', p_user, 'role', 'authenticated')::text END, true);
$$;

CREATE FUNCTION pg_temp.test_upgrade_notices()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_user uuid := gen_random_uuid();
  v_peer uuid := gen_random_uuid();
  v_driver uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_admin uuid := gen_random_uuid();
  v_workflow uuid := gen_random_uuid();
  v_run uuid := gen_random_uuid();
  v_template uuid := gen_random_uuid();
  v_notice jsonb := jsonb_build_object('notice_type', 'label_templates', 'record_id', v_template);
  v_pk jsonb := v_notice || jsonb_build_object('organization_id', v_org, 'user_id', v_user);
  v_dashboard jsonb;
  v_initial jsonb;
  v_denial text;
  v_bad record;
  v_error text;
BEGIN
  PERFORM pg_temp.act_as(NULL);
  SET LOCAL ROLE authenticated;
  v_dashboard := api.read_upgrade_notice_dashboard_v1();
  RESET ROLE;
  RETURN NEXT is(v_dashboard, '{"total":0,"records":[]}'::jsonb, 'no operator identity returns an empty dashboard');

  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Upgrade audit', 'upgrade-audit-' || v_org);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Upgrade client', 'upgrade-' || v_client, 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
  VALUES (v_user, v_org, v_user || '@example.test', 'Upgrade operator', 'ops_admin', 'active', 'tenant', NULL),
         (v_peer, v_org, v_peer || '@example.test', 'Other operator', 'ops_admin', 'active', 'tenant', NULL),
         (v_driver, v_org, v_driver || '@example.test', 'Driver', 'driver', 'active', 'tenant', NULL),
         (v_admin, v_org, v_admin || '@example.test', 'Client admin', 'client_admin', 'active', 'client', v_client);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['ops_admin'], v_user);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT v_org, actor, r.id, v_user FROM public.rbac_roles r
  CROSS JOIN unnest(ARRAY[v_user, v_peer]) AS actors(actor)
  WHERE r.organization_id = v_org AND r.key = 'ops_admin'
  ON CONFLICT DO NOTHING;

  INSERT INTO public.workflow_templates (id, name, version, status, scope_type)
  VALUES (v_workflow, 'upgrade-' || v_workflow, 1, 'active', 'global');
  PERFORM set_config('app.workflow_run_id', v_run::text, true);
  INSERT INTO public.workflow_runs (id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context)
  VALUES (v_run, v_workflow, 1, 'manual', 'in_progress',
          jsonb_build_object('organization_id', v_org, 'trigger_source', 'manual'));
  PERFORM pg_temp.act_as(v_user);
  SET LOCAL ROLE authenticated;
  v_dashboard := api.read_upgrade_notice_dashboard_v1();
  RESET ROLE;
  RETURN NEXT is(v_dashboard, '{"total":0,"records":[]}'::jsonb, 'a healthy workflow produces an empty dashboard');

  PERFORM pg_temp.act_as(NULL);
  UPDATE public.workflow_templates SET version = version + 1 WHERE id = v_workflow;
  -- The out-of-bounds barcode produces an active notice via normal label validation.
  INSERT INTO public.label_template_specs (
    id, organization_id, template_key, template_scope_type, template_scope_id, renderer_config
  ) VALUES (
    v_template, v_org, 'upgrade_audit', 'tenant', v_org,
    '{"page":{"width_inch":4,"height_inch":6},"blocks":[{"type":"barcode","x":500,"y":500,"width":20,"height":20}]}'
  );

  PERFORM pg_temp.act_as(v_user);
  SET LOCAL ROLE authenticated;
  v_initial := api.read_upgrade_notice_dashboard_v1();
  PERFORM api.acknowledge_upgrade_notice_v1(v_notice);
  PERFORM api.acknowledge_upgrade_notice_v1(v_notice || '{"remediation_status":"resolved"}'::jsonb);
  v_dashboard := api.read_upgrade_notice_dashboard_v1();
  RESET ROLE;

  RETURN NEXT is(v_initial, jsonb_build_object('total', 2, 'records', jsonb_build_array(
    jsonb_build_object('notice_type', 'workflow_runs', 'record_id', v_run, 'reason', 'workflow_template_changed',
      'affected_record', jsonb_build_object('id', v_run, 'template_id', v_workflow, 'reason', 'workflow_template_changed'),
      'remediation_status', 'open', 'acknowledged', false, 'acknowledged_at', NULL),
    v_notice || jsonb_build_object('reason', 'label_template_validation_required',
      'affected_record', jsonb_build_object('id', v_template, 'reason', 'label_template_validation_required'),
      'remediation_status', 'open', 'acknowledged', false, 'acknowledged_at', NULL)
  )), 'workflow and label records retain source order, details and open defaults');
  RETURN NEXT is(v_dashboard, jsonb_set(v_initial, '{records,1}', (v_initial #> '{records,1}') ||
    jsonb_build_object('remediation_status', 'resolved', 'acknowledged', true, 'acknowledged_at', now())),
    'the operator sees remediation only on the acknowledged label');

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

  PERFORM pg_temp.act_as(v_peer);
  SET LOCAL ROLE authenticated;
  v_dashboard := api.read_upgrade_notice_dashboard_v1();
  RESET ROLE;
  RETURN NEXT is(v_dashboard, v_initial, 'a second operator sees the same notices without private remediation state');

  PERFORM pg_temp.act_as(v_admin);
  SET LOCAL ROLE authenticated;
  v_dashboard := api.read_upgrade_notice_dashboard_v1();
  RESET ROLE;
  RETURN NEXT is(v_dashboard, jsonb_build_object('total', 1, 'records', jsonb_build_array(v_initial #> '{records,1}')),
    'a client sees the inherited tenant label but no tenant-only workflow or operator acknowledgement');

  PERFORM pg_temp.act_as(v_driver);
  SET LOCAL ROLE authenticated;
  v_dashboard := api.read_upgrade_notice_dashboard_v1();
  BEGIN
    PERFORM api.acknowledge_upgrade_notice_v1(v_notice);
  EXCEPTION WHEN raise_exception THEN
    v_denial := SQLERRM;
  END;
  RESET ROLE;
  RETURN NEXT is(v_dashboard, '{"total":0,"records":[]}'::jsonb, 'a driver without either read capability sees no notices');
  RETURN NEXT is(v_denial, 'upgrade notice read capability required', 'the same driver cannot acknowledge a notice');

  -- Exercise the storage boundary directly after both lookup catalogs grow.
  PERFORM pg_temp.act_as(NULL);
  INSERT INTO public.lookup_values (lookup_definition_id, value, label, status)
  SELECT id, 'extra', 'Extra', 'active' FROM public.lookup_definitions
  WHERE category IN ('upgrade_notice_type', 'upgrade_notice_remediation_status');
  RETURN NEXT is((
    SELECT count(*) FROM public.lookup_values v
    JOIN public.lookup_definitions d ON d.id = v.lookup_definition_id
    WHERE d.category IN ('upgrade_notice_type', 'upgrade_notice_remediation_status')
      AND v.value = 'extra' AND v.status = 'active' AND v.retired_at IS NULL
  ), 2::bigint, 'both catalogs contain an additional active value');

  INSERT INTO public.upgrade_notice_remediations (organization_id, user_id, notice_type, record_id)
  VALUES (v_org, v_user, 'workflow_runs', v_run);
  RETURN NEXT is((
    SELECT remediation_status FROM public.upgrade_notice_remediations
    WHERE organization_id = v_org AND user_id = v_user AND notice_type = 'workflow_runs' AND record_id = v_run
  ), 'open', 'workflow remediation accepts the open default');

  FOR v_bad IN
    SELECT * FROM (VALUES
      ('notice_type', 'upgrade_notice_type', 'extra', 'open'),
      ('remediation_status', 'upgrade_notice_remediation_status', 'workflow_runs', 'extra')
    ) AS bad(col, category, notice_type, remediation_status)
  LOOP
    v_error := format('Invalid lookup value for public.upgrade_notice_remediations.%s: "extra" is not an allowed value for category "%s"',
                      v_bad.col, v_bad.category);
    RETURN NEXT throws_ok(format($q$
      INSERT INTO public.upgrade_notice_remediations (organization_id, user_id, notice_type, record_id, remediation_status)
      VALUES (%L, %L, %L, %L, %L)
    $q$, v_org, v_peer, v_bad.notice_type, v_run, v_bad.remediation_status),
      '23514', v_error, 'insert rejects the additional ' || v_bad.col);
    RETURN NEXT throws_ok(format($q$
      UPDATE public.upgrade_notice_remediations SET %I = 'extra'
      WHERE organization_id = %L AND user_id = %L AND notice_type = 'workflow_runs' AND record_id = %L
    $q$, v_bad.col, v_org, v_user, v_run),
      '23514', v_error, 'update rejects the additional ' || v_bad.col);
  END LOOP;
END;
$test$;

SELECT * FROM pg_temp.test_upgrade_notices();
SELECT * FROM finish();
ROLLBACK;
