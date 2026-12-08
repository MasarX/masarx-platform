BEGIN;
SET search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(25);

CREATE FUNCTION pg_temp.act_as(p_user UUID)
RETURNS VOID LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', p_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, true);
END;
$$;

CREATE FUNCTION pg_temp.run_checks()
RETURNS SETOF TEXT LANGUAGE plpgsql AS $$
DECLARE
  org_a UUID := gen_random_uuid();
  org_b UUID := gen_random_uuid();
  driver_a UUID := gen_random_uuid();
  peer_a UUID := gen_random_uuid();
  driver_b UUID := gen_random_uuid();
  loader_a UUID := gen_random_uuid();
  branch_a UUID := gen_random_uuid();
  route_a UUID := gen_random_uuid();
  cash_photo UUID := gen_random_uuid();
  cash_key UUID := gen_random_uuid();
  cash_v2_key UUID := gen_random_uuid();
  wallet_key UUID := gen_random_uuid();
  doc_key UUID := gen_random_uuid();
  vehicle_key UUID := gen_random_uuid();
  photo_path TEXT := org_a || '/cash-drop/' || cash_photo || '.jpg';
  doc_path TEXT := org_a || '/kyc/' || doc_key || '.jpg';
  vehicle_path TEXT := org_a || '/kyc/' || vehicle_key || '.jpg';
  currency_code TEXT;
  cash_sql TEXT;
  cash_v2_sql TEXT;
  wallet_sql TEXT;
  doc_sql TEXT;
  vehicle_sql TEXT;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES
    (org_a, 'FieldOps money fixture A', 'pgt-money-' || org_a),
    (org_b, 'FieldOps money fixture B', 'pgt-money-' || org_b);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT id, org, id || '@example.test', 'FieldOps fixture user', 'driver', 'active', 'tenant'
  FROM (VALUES (driver_a, org_a), (peer_a, org_a), (loader_a, org_a), (driver_b, org_b)) actor(id, org);

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT actor.org, actor.id, grant_role.role_id
  FROM (VALUES
    (org_a, driver_a, 'driver'), (org_a, driver_a, 'fieldops_money_driver'),
    (org_a, peer_a, 'driver'), (org_a, peer_a, 'fieldops_money_driver'),
    (org_b, driver_b, 'driver'), (org_b, driver_b, 'fieldops_money_driver'),
    (org_a, loader_a, 'warehouse_operator')
  ) AS actor(org, id, template)
  CROSS JOIN LATERAL public.provision_rbac_roles_from_templates_v1(actor.org, ARRAY[actor.template], NULL) grant_role
  ON CONFLICT DO NOTHING;

  INSERT INTO public.branches (id, organization_id, code, name, timezone)
  VALUES (branch_a, org_a, 'pgt-' || left(branch_a::text, 8), 'Fixture branch', 'UTC');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, planned_start_at)
  VALUES (route_a, org_a, branch_a, driver_a, 'in_progress', CURRENT_DATE, now());

  SELECT upper(btrim(value->>'iso_code')) INTO STRICT currency_code
  FROM public.resolve_settings_row_from_policy_context_v1('tenant_currency', jsonb_build_object('organization_id', org_a))
  LIMIT 1;

  INSERT INTO public.artifacts
    (id, organization_id, storage_bucket, storage_key, created_by_user_id, source_system, metadata)
  VALUES
    (cash_photo, org_a, 'fieldops-evidence', photo_path, driver_a,
      'fieldops_mobile_v2', '{"artifact_kind":"cash_drop_envelope"}'),
    (gen_random_uuid(), org_a, 'fieldops-evidence', doc_path, driver_a,
      'fieldops_mobile_v2', '{"artifact_kind":"identity","doc_key":"idDoc"}'),
    (gen_random_uuid(), org_a, 'fieldops-evidence', vehicle_path, driver_a,
      'fieldops_mobile_v2', '{"artifact_kind":"identity","document_type":"istimara"}');
  INSERT INTO storage.objects (bucket_id, name, owner)
  SELECT 'fieldops-evidence', path, driver_a
  FROM unnest(ARRAY[photo_path, doc_path, vehicle_path]) paths(path);

  PERFORM public.record_finance_event_v1(jsonb_build_object(
    'organization_id', org_a, 'event_type', 'payout', 'direction', 'in',
    'amount', 100, 'currency', 'SAR', 'account_type', 'driver', 'account_id', driver_a,
    'subject_type', 'driver_shift', 'subject_id', route_a, 'idempotency_key', wallet_key::text
  ));

  cash_sql := format('SELECT public.sign_fieldops_cash_drop_v1(100, 80, %L, %L, %L)',
    'Fixture supervisor', cash_photo, cash_key);
  cash_v2_sql := format('SELECT public.sign_fieldops_cash_drop_v2(0, 0, %L, %L, NULL, NULL, %L)',
    currency_code, route_a, cash_v2_key);
  wallet_sql := format('SELECT public.request_fieldops_wallet_withdraw_v1(50, %L)', wallet_key);
  doc_sql := format('SELECT public.submit_fieldops_kyc_doc_v1(%L, %L, %L)', 'idDoc', doc_path, doc_key);
  vehicle_sql := format('SELECT public.submit_fieldops_kyc_vehicle_v1(%L, %L, %L, %L, %L, %L)',
    'FIXTURE-PLATE', 'FIXTURE-VIN', '2026', 'Fixture model', vehicle_path, vehicle_key);

  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(driver_a);
  RETURN NEXT is(public.sign_fieldops_cash_drop_v1(100, 80, 'Fixture supervisor', cash_photo, cash_key)->>'state',
    'variance', 'legacy cash signer accepts the owner and their evidence');
  RETURN NEXT is(public.sign_fieldops_cash_drop_v2(0, 0, currency_code, route_a, NULL, NULL, cash_v2_key)->>'state',
    'balanced', 'cash signer accepts the driver assigned to the route');
  RETURN NEXT is(public.request_fieldops_wallet_withdraw_v1(50, wallet_key)->>'state',
    'requested', 'a driver can request a withdrawal from their own wallet');
  RETURN NEXT is(public.submit_fieldops_kyc_doc_v1('idDoc', doc_path, doc_key)->>'state',
    'uploaded', 'a driver can submit their own identity evidence');
  RETURN NEXT is(public.submit_fieldops_kyc_vehicle_v1(
    'FIXTURE-PLATE', 'FIXTURE-VIN', '2026', 'Fixture model', vehicle_path, vehicle_key)->>'state',
    'submitted', 'a driver can submit their own vehicle evidence');

  PERFORM pg_temp.act_as(loader_a);
  RETURN NEXT throws_ok(cash_sql, '42501', 'sign_fieldops_cash_drop_v1 requires cash_drop.write permission',
    'warehouse role cannot submit a legacy handover');
  RETURN NEXT throws_ok(cash_v2_sql, '42501', 'sign_fieldops_cash_drop_v2 requires cash_drop.write permission',
    'warehouse role cannot submit a route handover');
  RETURN NEXT throws_ok(wallet_sql, '42501', 'request_fieldops_wallet_withdraw_v1 requires finance.withdrawal.request permission',
    'warehouse role cannot request a withdrawal');
  RETURN NEXT throws_ok(doc_sql, '42501', 'submit_fieldops_kyc_doc_v1 requires kyc.write permission',
    'warehouse role cannot submit identity evidence');
  RETURN NEXT throws_ok(vehicle_sql, '42501', 'submit_fieldops_kyc_vehicle_v1 requires kyc.write permission',
    'warehouse role cannot submit vehicle evidence');

  PERFORM pg_temp.act_as(peer_a);
  RETURN NEXT throws_ok(cash_sql, '22023', NULL, 'legacy cash signer rejects a peer driver’s photo');
  RETURN NEXT throws_ok(cash_v2_sql, '42501', NULL, 'cash signer rejects a peer driver’s route before replay');
  RETURN NEXT throws_ok(wallet_sql, '42501', NULL, 'wallet writer refuses a peer driver’s receipt');
  RETURN NEXT throws_ok(doc_sql, '42501', NULL, 'identity writer rejects a peer driver’s evidence');
  RETURN NEXT throws_ok(vehicle_sql, '42501', NULL, 'vehicle writer rejects a peer driver’s evidence');

  PERFORM pg_temp.act_as(driver_b);
  RETURN NEXT throws_ok(cash_sql, '22023', NULL, 'legacy cash signer rejects a photo in a different tenant');
  RETURN NEXT throws_ok(cash_v2_sql, '42501', NULL, 'cash signer rejects a route in a different tenant');
  RETURN NEXT throws_ok(wallet_sql, '22023', NULL, 'wallet writer uses the caller’s tenant and wallet balance');
  RETURN NEXT throws_ok(doc_sql, '42501', NULL, 'identity writer rejects evidence in a different tenant');
  RETURN NEXT throws_ok(vehicle_sql, '42501', NULL, 'vehicle writer rejects evidence in a different tenant');

  SET LOCAL ROLE anon;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'anon', true);
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  RETURN NEXT throws_ok(cash_sql, '42501', NULL, 'anon cannot submit a legacy handover');
  RETURN NEXT throws_ok(cash_v2_sql, '42501', NULL, 'anon cannot submit a route handover');
  RETURN NEXT throws_ok(wallet_sql, '42501', NULL, 'anon cannot request a withdrawal');
  RETURN NEXT throws_ok(doc_sql, '42501', NULL, 'anon cannot submit identity evidence');
  RETURN NEXT throws_ok(vehicle_sql, '42501', NULL, 'anon cannot submit vehicle evidence');
  RESET ROLE;
END;
$$;

SELECT * FROM pg_temp.run_checks();
SELECT * FROM finish();
ROLLBACK;
