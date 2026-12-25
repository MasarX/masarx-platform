BEGIN;
SET search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(74);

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
  money_a UUID := gen_random_uuid();
  wallet_reader_a UUID := gen_random_uuid();
  ops_a UUID := gen_random_uuid();
  loader_a UUID := gen_random_uuid();
  branch_a UUID := gen_random_uuid();
  route_a UUID := gen_random_uuid();
  route_peer UUID := gen_random_uuid();
  route_other UUID := gen_random_uuid();
  money_route UUID := gen_random_uuid();
  cash_photo UUID := gen_random_uuid();
  peer_photo UUID := gen_random_uuid();
  mismatched_photo UUID := gen_random_uuid();
  old_photo UUID := gen_random_uuid();
  wrong_kind_photo UUID := gen_random_uuid();
  cash_key UUID := gen_random_uuid();
  cash_v2_key UUID := gen_random_uuid();
  balanced_photo_key UUID := gen_random_uuid();
  routed_balanced_photo_key UUID := gen_random_uuid();
  wallet_key UUID := gen_random_uuid();
  doc_key UUID := gen_random_uuid();
  vehicle_key UUID := gen_random_uuid();
  old_doc_key UUID := gen_random_uuid();
  old_vehicle_key UUID := gen_random_uuid();
  old_cash_key UUID := gen_random_uuid();
  wrong_kind_cash_key UUID := gen_random_uuid();
  money_wallet_key UUID := gen_random_uuid();
  reader_wallet_funding_key UUID := gen_random_uuid();
  money_doc_key UUID := gen_random_uuid();
  money_vehicle_key UUID := gen_random_uuid();
  old_doc_id UUID := gen_random_uuid();
  old_vehicle_id UUID := gen_random_uuid();
  old_doc_receipt UUID;
  old_vehicle_receipt UUID;
  old_cash_receipt UUID;
  wrong_kind_cash_receipt UUID;
  readback JSONB;
  policy JSONB;
  policy_scoped RECORD;
  money_evidence RECORD;
  routine REGPROCEDURE;
  denied_key UUID := gen_random_uuid();
  photo_path TEXT := org_a || '/cash-drop/' || cash_photo || '.jpg';
  doc_path TEXT := org_a || '/kyc/' || doc_key || '.jpg';
  vehicle_path TEXT := org_a || '/kyc/' || vehicle_key || '.jpg';
  old_photo_path TEXT := org_a || '/cash-drop/' || old_photo || '.jpg';
  old_doc_path TEXT := org_a || '/kyc/expired-id.jpg';
  old_vehicle_path TEXT := org_a || '/kyc/expired-istimara.jpg';
  money_doc_path TEXT := org_a || '/kyc/' || money_doc_key || '.jpg';
  money_vehicle_path TEXT := org_a || '/kyc/' || money_vehicle_key || '.jpg';
  ops_doc_path TEXT := org_a || '/kyc/admin-id.jpg';
  ops_vehicle_path TEXT := org_a || '/kyc/admin-istimara.jpg';
  peer_doc_path TEXT := org_a || '/kyc/peer-' || doc_key || '.jpg';
  peer_vehicle_path TEXT := org_a || '/kyc/peer-' || vehicle_key || '.jpg';
  mismatched_doc_path TEXT := org_a || '/kyc/mismatch-' || doc_key || '.jpg';
  mismatched_vehicle_path TEXT := org_a || '/kyc/mismatch-' || vehicle_key || '.jpg';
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
  SELECT id, org, id || '@example.test', 'FieldOps fixture user', user_type, 'active', 'tenant'
  FROM (VALUES
    (driver_a, org_a, 'driver'), (peer_a, org_a, 'driver'), (driver_b, org_b, 'driver'),
    (money_a, org_a, 'fieldops_money_driver'), (ops_a, org_a, 'ops_admin'),
    (loader_a, org_a, 'driver'), (wallet_reader_a, org_a, 'driver')
  ) actor(id, org, user_type);

  -- Custom policy assignments may combine capabilities independently of RBAC.
  FOR policy_scoped IN
    SELECT org_a AS org, jsonb_build_object(
      driver_a::text, '["driver", "fieldops_money_driver"]'::jsonb,
      peer_a::text, '["driver", "fieldops_money_driver"]'::jsonb,
      loader_a::text, '[]'::jsonb,
      wallet_reader_a::text, '["wallet_reader"]'::jsonb
    ) AS assignments
    UNION ALL
    SELECT org_b, jsonb_build_object(driver_b::text, '["driver", "fieldops_money_driver"]'::jsonb)
  LOOP
    SELECT resolved.policy INTO STRICT policy
    FROM public.resolve_access_control_policy_v1('tenant', policy_scoped.org) resolved;
    policy := policy || jsonb_build_object('assignments',
      COALESCE(policy->'assignments', '{}'::jsonb) || jsonb_build_object('user_id', policy_scoped.assignments));
    IF policy_scoped.org = org_a THEN
      policy := jsonb_set(policy, '{roles}', (policy->'roles') || jsonb_build_array(jsonb_build_object(
        'key', 'wallet_reader', 'capability_keys', jsonb_build_array('wallet.read')
      )));
    END IF;
    PERFORM public.upsert_settings_value_v1(
      'access_control_policy', 'tenant', policy_scoped.org, policy, 1, 'FieldOps policy fixture'
    );
  END LOOP;

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT org_a, actor.id, granted.role_id
  FROM (VALUES (loader_a, 'warehouse_operator'), (money_a, 'fieldops_money_driver'),
    (driver_a, 'fieldops_money_driver'), (peer_a, 'fieldops_money_driver')) actor(id, role_key)
  CROSS JOIN LATERAL public.provision_rbac_roles_from_templates_v1(org_a, ARRAY[actor.role_key], NULL) granted
  ON CONFLICT DO NOTHING;

  -- The routed signer also requires the RBAC grant.
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT org_b, driver_b, granted.role_id
  FROM public.provision_rbac_roles_from_templates_v1(org_b, ARRAY['fieldops_money_driver'], NULL) granted
  ON CONFLICT DO NOTHING;

  INSERT INTO public.branches (id, organization_id, code, name, timezone)
  VALUES (branch_a, org_a, 'pgt-' || left(branch_a::text, 8), 'Fixture branch', 'UTC');
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, planned_start_at)
  VALUES
    (route_a, org_a, branch_a, driver_a, 'in_progress', CURRENT_DATE, now()),
    (route_peer, org_a, branch_a, peer_a, 'in_progress', CURRENT_DATE, now()),
    (route_other, org_a, branch_a, driver_a, 'planned', CURRENT_DATE, now()),
    (money_route, org_a, branch_a, money_a, 'completed', CURRENT_DATE, now());

  SELECT upper(btrim(value->>'iso_code')) INTO STRICT currency_code
  FROM public.resolve_settings_row_from_policy_context_v1('tenant_currency', jsonb_build_object('organization_id', org_a))
  LIMIT 1;

  WITH evidence(id, path, registered_owner, object_owner, metadata) AS (
    VALUES
      (cash_photo, photo_path, driver_a, driver_a,
        jsonb_build_object('artifact_kind', 'cash_drop_envelope', 'route_run_id', route_a)),
      (peer_photo, org_a || '/cash-drop/' || peer_photo || '.jpg', peer_a, peer_a,
        jsonb_build_object('artifact_kind', 'cash_drop_envelope', 'route_run_id', route_peer)),
      (mismatched_photo, org_a || '/cash-drop/' || mismatched_photo || '.jpg', driver_a, peer_a,
        jsonb_build_object('artifact_kind', 'cash_drop_envelope', 'route_run_id', route_a)),
      (old_photo, old_photo_path, money_a, money_a, '{"artifact_kind":"cash_drop_envelope"}'::jsonb),
      (wrong_kind_photo, org_a || '/cash-drop/' || wrong_kind_photo || '.jpg', ops_a, ops_a,
        '{"artifact_kind":"identity"}'::jsonb),
      (gen_random_uuid(), doc_path, driver_a, driver_a, '{"artifact_kind":"identity","doc_key":"idDoc"}'::jsonb),
      (gen_random_uuid(), vehicle_path, driver_a, driver_a, '{"artifact_kind":"identity","document_type":"istimara"}'::jsonb),
      (gen_random_uuid(), ops_doc_path, ops_a, ops_a, '{"artifact_kind":"identity","doc_key":"idDoc"}'::jsonb),
      (gen_random_uuid(), ops_vehicle_path, ops_a, ops_a, '{"artifact_kind":"identity","document_type":"istimara"}'::jsonb),
      (gen_random_uuid(), peer_doc_path, peer_a, peer_a, '{"artifact_kind":"identity","doc_key":"idDoc"}'::jsonb),
      (gen_random_uuid(), peer_vehicle_path, peer_a, peer_a, '{"artifact_kind":"identity","document_type":"istimara"}'::jsonb),
      (gen_random_uuid(), mismatched_doc_path, driver_a, peer_a, '{"artifact_kind":"identity","doc_key":"idDoc"}'::jsonb),
      (gen_random_uuid(), mismatched_vehicle_path, driver_a, peer_a, '{"artifact_kind":"identity","document_type":"istimara"}'::jsonb)
  ), registrations AS (
    INSERT INTO public.artifacts (id, organization_id, storage_bucket, storage_key, created_by_user_id, source_system, metadata)
    SELECT id, org_a, 'fieldops-evidence', path, registered_owner, 'fieldops_mobile_v2', metadata FROM evidence
  )
  INSERT INTO storage.objects (bucket_id, name, owner)
  SELECT 'fieldops-evidence', path, object_owner FROM evidence;

  INSERT INTO storage.objects (bucket_id, name, owner) VALUES
    ('fieldops-evidence', money_doc_path, money_a),
    ('fieldops-evidence', money_vehicle_path, money_a);

  PERFORM public.record_finance_event_v1(jsonb_build_object(
    'organization_id', org_a, 'event_type', 'payout', 'direction', 'in',
    'amount', 100, 'currency', 'SAR', 'account_type', 'driver_wallet', 'account_id', driver_a,
    'subject_type', 'driver_shift', 'subject_id', route_a, 'idempotency_key', wallet_key::text
  ));
  PERFORM public.record_finance_event_v1(jsonb_build_object(
    'organization_id', org_a, 'event_type', 'payout', 'direction', 'in',
    'amount', 100, 'currency', 'SAR', 'account_type', 'driver_wallet', 'account_id', money_a,
    'subject_type', 'driver_shift', 'subject_id', money_route, 'idempotency_key', money_wallet_key::text
  ));

  PERFORM public.record_finance_event_v1(jsonb_build_object(
    'organization_id', org_a, 'event_type', 'payout', 'direction', 'in',
    'amount', 100, 'currency', 'SAR', 'account_type', 'driver_wallet', 'account_id', wallet_reader_a,
    'subject_type', 'driver_shift', 'subject_id', money_route, 'idempotency_key', reader_wallet_funding_key::text
  ));

  -- Existing receipts have the original inputs even if photo route metadata
  -- was absent or the identity evidence has since expired.
  old_cash_receipt := public.log_decision(org_a, 'fieldops_cash_drop', 'cash_drop', old_cash_key,
    'sign_cash_drop', 'variance', 'fieldops_mobile_v2', old_cash_key, jsonb_build_object(
      'actor_user_id', money_a, 'expected_sar', 100, 'actual_sar', 80, 'variance_sar', -20,
      'currency', currency_code, 'route_run_id', money_route, 'photo_id', old_photo, 'supervisor_name', 'Fixture supervisor'
    ));
  wrong_kind_cash_receipt := public.log_decision(org_a, 'fieldops_cash_drop', 'cash_drop', wrong_kind_cash_key,
    'sign_cash_drop', 'balanced', 'fieldops_mobile_v2', wrong_kind_cash_key, jsonb_build_object(
      'actor_user_id', ops_a, 'expected_sar', 10, 'actual_sar', 10, 'variance_sar', 0,
      'photo_id', wrong_kind_photo
    ));
  old_doc_receipt := public.log_decision(org_a, 'fieldops_kyc_doc', 'fieldops_v2_kyc_doc', old_doc_id,
    'submit_kyc_doc', 'uploaded', 'fieldops_mobile_v2', old_doc_key,
    jsonb_build_object('actor_user_id', ops_a, 'doc_key', 'idDoc', 'storage_path', old_doc_path));
  old_vehicle_receipt := public.log_decision(org_a, 'fieldops_kyc_vehicle', 'fieldops_v2_vehicle', old_vehicle_id,
    'submit_kyc_vehicle', 'submitted', 'fieldops_mobile_v2', old_vehicle_key, jsonb_build_object(
      'actor_user_id', ops_a, 'plate', 'OLD-PLATE', 'vin', 'OLD-FIXTURE-VIN', 'year', '2022',
      'model', 'Fixture model', 'istimara_path', old_vehicle_path
    ));

  INSERT INTO public.fieldops_v2_kyc_docs
    (id, organization_id, user_id, doc_key, storage_path, status, decision_log_id)
  VALUES (old_doc_id, org_a, ops_a, 'idDoc', old_doc_path, 'uploaded', old_doc_receipt);
  INSERT INTO public.fieldops_v2_vehicles
    (id, organization_id, user_id, plate, vin, year, model, istimara_storage_path, status, decision_log_id)
  VALUES (old_vehicle_id, org_a, ops_a, 'OLD-PLATE', 'OLD-FIXTURE-VIN', '2022', 'Fixture model',
    old_vehicle_path, 'submitted', old_vehicle_receipt);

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

  RETURN NEXT is(api.sign_fieldops_cash_drop_v1(100, 100, NULL, cash_photo, balanced_photo_key)->>'state',
    'balanced', 'balanced legacy drops may retain verified evidence');
  RETURN NEXT is(api.sign_fieldops_cash_drop_v2(100, 100, currency_code, route_a, NULL, cash_photo, routed_balanced_photo_key)->>'state',
    'balanced', 'balanced routed drops may retain verified evidence on the assigned route');
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v1(100, 100, NULL, %L, %L)', peer_photo, denied_key),
    '22023', NULL, 'balanced legacy drop rejects evidence registered to a peer');
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v1(100, 80, %L, %L, %L)', 'Fixture supervisor', mismatched_photo, denied_key),
    '22023', NULL, 'legacy drop checks Storage ownership for caller-registered variance evidence');
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L, NULL, %L, %L)',
      currency_code, route_a, mismatched_photo, denied_key),
    '22023', NULL, 'balanced routed drop checks Storage ownership even for caller-registered photos');
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 80, %L, %L, %L, %L, %L)',
      currency_code, route_a, 'Fixture supervisor', peer_photo, denied_key),
    '22023', NULL, 'caller-owned route rejects a photo owned by a peer');
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 80, %L, %L, %L, %L, %L)',
      currency_code, route_other, 'Fixture supervisor', cash_photo, denied_key),
    '22023', NULL, 'caller-owned route rejects owned evidence captured for another route');
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_kyc_doc_v1(%L, %L, %L)', 'idDoc', mismatched_doc_path, denied_key),
    '42501', 'self_kyc_evidence_forbidden', 'document writer requires ownership of the registered Storage object');
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_kyc_vehicle_v1(%L, %L, %L, %L, %L, %L)',
      'FIXTURE-PLATE', 'FIXTURE-VIN', '2026', 'Fixture model', mismatched_vehicle_path, denied_key),
    '42501', 'self_kyc_evidence_forbidden', 'vehicle writer requires ownership of the registered Storage object');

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
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v1(100, 80, %L, %L, %L)', 'Fixture supervisor', cash_photo, denied_key),
    '22023', NULL, 'legacy cash signer rejects a peer driver’s photo');
  RETURN NEXT throws_ok(cash_v2_sql, '42501', NULL, 'cash signer rejects a peer driver’s route before replay');
  RETURN NEXT throws_ok(wallet_sql, '42501', NULL, 'wallet writer refuses a peer driver’s receipt');
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_kyc_doc_v1(%L, %L, %L)', 'idDoc', doc_path, denied_key),
    '42501', 'submit_fieldops_kyc_doc_v1 evidence unavailable', 'identity writer rejects a peer driver’s evidence');
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_kyc_vehicle_v1(%L, %L, %L, %L, %L, %L)',
      'FIXTURE-PLATE', 'FIXTURE-VIN', '2026', 'Fixture model', vehicle_path, denied_key),
    '42501', 'submit_fieldops_kyc_vehicle_v1 evidence unavailable', 'vehicle writer rejects a peer driver’s evidence');

  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v1(100, 80, %L, %L, %L)', 'Fixture supervisor', peer_photo, cash_key),
    '42501', 'sign_fieldops_cash_drop_v1 receipt unavailable',
    'legacy receipt stays bound to the original actor with otherwise valid cash evidence');
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(0, 0, %L, %L, NULL, NULL, %L)', currency_code, route_peer, cash_v2_key),
    '42501', 'cash_drop_idempotency_actor_mismatch',
    'routed receipt stays bound to the original actor with an otherwise valid route');
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_kyc_doc_v1(%L, %L, %L)', 'idDoc', peer_doc_path, doc_key),
    '42501', 'submit_fieldops_kyc_doc_v1 receipt unavailable',
    'document receipt stays bound to the original actor with otherwise valid identity evidence');
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_kyc_vehicle_v1(%L, %L, %L, %L, %L, %L)',
      'FIXTURE-PLATE', 'FIXTURE-VIN', '2026', 'Fixture model', peer_vehicle_path, vehicle_key),
    '42501', 'submit_fieldops_kyc_vehicle_v1 receipt unavailable',
    'vehicle receipt stays bound to the original actor with otherwise valid identity evidence');
  RETURN NEXT ok(
    NOT EXISTS (SELECT FROM public.fieldops_v2_kyc_docs WHERE user_id = driver_a)
    AND NOT EXISTS (SELECT FROM public.fieldops_v2_vehicles WHERE user_id = driver_a),
    'KYC RLS keeps another driver’s rows out of the caller’s read scope');

  PERFORM pg_temp.act_as(driver_b);
  RETURN NEXT throws_ok(cash_sql, '22023', NULL, 'legacy cash signer rejects a photo in a different tenant');
  RETURN NEXT throws_ok(cash_v2_sql, '42501', NULL, 'cash signer rejects a route in a different tenant');
  RETURN NEXT throws_ok(wallet_sql, '22023', NULL, 'wallet writer uses the caller’s tenant and wallet balance');
  RETURN NEXT throws_ok(doc_sql, '42501', NULL, 'identity writer rejects evidence in a different tenant');
  RETURN NEXT throws_ok(vehicle_sql, '42501', NULL, 'vehicle writer rejects evidence in a different tenant');

  PERFORM pg_temp.act_as(money_a);
  readback := api.resolve_fieldops_cash_drop_v1('driver', '{}'::jsonb)->'latest_drop';
  RETURN NEXT is(readback->>'photo_storage_key', old_photo_path,
    'historical owned routed photo remains visible without legacy route metadata');
  RETURN NEXT is(
    api.sign_fieldops_cash_drop_v2(100, 80, currency_code, money_route, 'Fixture supervisor', old_photo, old_cash_key)
       ->>'decision_log_id', old_cash_receipt::text,
    'existing cash receipt can be retried with its original evidence');
  RESET ROLE;
  UPDATE storage.objects SET owner = peer_a
   WHERE bucket_id = 'fieldops-evidence' AND name = old_photo_path;
  SET LOCAL ROLE authenticated;
  readback := api.resolve_fieldops_cash_drop_v1('driver', '{}'::jsonb)->'latest_drop';
  RETURN NEXT ok((readback->>'photo_artifact_registered')::BOOLEAN IS FALSE
    AND readback->>'photo_id' IS NULL AND readback->>'photo_storage_key' IS NULL
    AND readback->>'decision_log_id' = old_cash_receipt::text,
    'historical receipt remains readable with its photo fields hidden when Storage ownership no longer matches');
  RETURN NEXT is(api.sign_fieldops_cash_drop_v1(20, 20, NULL, NULL, gen_random_uuid())->>'state',
    'balanced', 'user-type money driver can still use the prior release cash RPC');
  RETURN NEXT ok(public.user_has_capability_v1('finance.withdrawal.request'),
    'the default money-driver role explicitly grants withdrawal requests');
  RETURN NEXT is(api.request_fieldops_wallet_withdraw_v1(25, money_wallet_key)->>'state',
    'requested', 'user-type money driver can still request withdrawal');

  RETURN NEXT ok(public.user_has_capability_v1('kyc.write'),
    'the default money-driver role explicitly grants self KYC');
  FOR money_evidence IN
    SELECT * FROM (VALUES
      (money_doc_path, '{"artifact_kind":"identity","doc_key":"idDoc"}'::jsonb, 'document'),
      (money_vehicle_path, '{"artifact_kind":"identity","document_type":"istimara"}'::jsonb, 'vehicle')
    ) AS evidence(path, metadata, kind)
  LOOP
    RETURN NEXT ok(
      (SELECT artifact_id IS NOT NULL FROM api.register_mobile_artifact_v1(jsonb_build_object(
        'organization_id', org_a, 'storage_bucket', 'fieldops-evidence', 'storage_key', money_evidence.path,
        'mime_type', 'image/jpeg', 'size_bytes', 128, 'source_system', 'fieldops_mobile_v2',
        'metadata', money_evidence.metadata
      ))),
      format('prior client can register the money driver’s %s evidence', money_evidence.kind));
  END LOOP;
  RETURN NEXT lives_ok(
    format('SELECT api.submit_fieldops_kyc_doc_v1(%L, %L, %L)', 'idDoc', money_doc_path, money_doc_key),
    'prior client can submit the money driver’s required document');
  RETURN NEXT lives_ok(
    format('SELECT api.submit_fieldops_kyc_vehicle_v1(%L, %L, %L, %L, %L, %L)',
      'MONEY-PLATE', 'MONEY-FIXTURE-VIN', '2026', 'Fixture model', money_vehicle_path, money_vehicle_key),
    'prior client can submit the money driver’s vehicle registration');

  PERFORM pg_temp.act_as(wallet_reader_a);
  RETURN NEXT ok(public.user_has_capability_v1('wallet.read')
    AND NOT public.user_has_capability_v1('finance.withdrawal.request'),
    'the custom wallet reader has only the read capability');
  RETURN NEXT throws_ok(format('SELECT api.request_fieldops_wallet_withdraw_v1(25, %L)', denied_key),
    '42501', 'request_fieldops_wallet_withdraw_v1 requires finance.withdrawal.request permission',
    'a funded wallet with read access alone cannot request a withdrawal');

  PERFORM pg_temp.act_as(ops_a);
  readback := api.resolve_fieldops_cash_drop_v1('driver', '{}'::jsonb)->'latest_drop';
  RETURN NEXT ok((readback->>'photo_artifact_registered')::BOOLEAN IS FALSE
    AND readback->>'photo_id' IS NULL AND readback->>'photo_storage_key' IS NULL
    AND readback->>'decision_log_id' = wrong_kind_cash_receipt::text,
    'historical receipt remains readable with unrelated evidence fields hidden');
  RETURN NEXT is(api.submit_fieldops_kyc_doc_v1('idDoc', old_doc_path, old_doc_key)->>'decision_log_id',
    old_doc_receipt::text, 'prior policy grants let ops admin recover their existing document receipt');
  RETURN NEXT is(api.submit_fieldops_kyc_vehicle_v1(
    'OLD-PLATE', 'OLD-FIXTURE-VIN', '2022', 'Fixture model', old_vehicle_path, old_vehicle_key
    )->>'decision_log_id', old_vehicle_receipt::text,
    'prior policy grants let ops admin recover their existing vehicle receipt');
  RETURN NEXT is(api.submit_fieldops_kyc_doc_v1('idDoc', ops_doc_path, gen_random_uuid())->>'state',
    'uploaded', 'prior policy grants let ops admin submit their own new document');
  RETURN NEXT is(api.submit_fieldops_kyc_vehicle_v1(
    'NEW-PLATE', 'NEW-FIXTURE-VIN', '2026', 'Fixture model', ops_vehicle_path, gen_random_uuid()
    )->>'state', 'submitted', 'prior policy grants let ops admin submit their own new vehicle evidence');

  RESET ROLE;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claims', '{}', true);
  SELECT resolved.policy INTO STRICT policy
  FROM public.resolve_access_control_policy_v1('tenant', org_a) resolved;
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'tenant', org_a,
    policy || jsonb_build_object('denies', jsonb_build_array(
      jsonb_build_object('capability_key', 'finance.withdrawal.request', 'scope_type', 'tenant', 'scope_id', org_a),
      jsonb_build_object('capability_key', 'kyc.write', 'scope_type', 'tenant', 'scope_id', org_a)
    )), 1, 'FieldOps explicit denial fixture');
  SET LOCAL ROLE authenticated;
  PERFORM pg_temp.act_as(money_a);
  RETURN NEXT throws_ok(format('SELECT api.request_fieldops_wallet_withdraw_v1(25, %L)', denied_key),
    '42501', 'request_fieldops_wallet_withdraw_v1 requires finance.withdrawal.request permission',
    'explicit withdrawal denial wins over the default money-driver grant');
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_kyc_doc_v1(%L, %L, %L)', 'idDoc', money_doc_path, denied_key),
    '42501', 'submit_fieldops_kyc_doc_v1 requires kyc.write permission',
    'explicit KYC denial wins over the default money-driver grant');

  SET LOCAL ROLE anon;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'anon', true);
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  RETURN NEXT throws_ok(cash_sql, '42501', NULL, 'anon cannot submit a legacy handover');
  RETURN NEXT throws_ok(cash_v2_sql, '42501', NULL, 'anon cannot submit a route handover');
  RETURN NEXT throws_ok(wallet_sql, '42501', NULL, 'anon cannot request a withdrawal');
  RETURN NEXT throws_ok(doc_sql, '42501', NULL, 'anon cannot submit identity evidence');
  RETURN NEXT throws_ok(vehicle_sql, '42501', NULL, 'anon cannot submit vehicle evidence');
  SET LOCAL ROLE service_role;
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', true);
  RETURN NEXT throws_ok(cash_sql, '42501', NULL, 'service cash call still requires a caller');
  RETURN NEXT throws_ok(cash_v2_sql, '42501', NULL, 'service route cash call still requires a caller');
  RETURN NEXT throws_ok(wallet_sql, '42501', NULL, 'service wallet call still requires a caller');
  RETURN NEXT throws_ok(doc_sql, '42501', NULL, 'service document call still requires a caller');
  RETURN NEXT throws_ok(vehicle_sql, '42501', NULL, 'service vehicle call still requires a caller');
  RESET ROLE;

  FOREACH routine IN ARRAY ARRAY[
    'public.sign_fieldops_cash_drop_v1(int,int,text,uuid,uuid)'::regprocedure,
    'public.sign_fieldops_cash_drop_v2(int,int,text,uuid,text,uuid,uuid)'::regprocedure,
    'public.request_fieldops_wallet_withdraw_v1(int,uuid)'::regprocedure,
    'public.submit_fieldops_kyc_doc_v1(text,text,uuid)'::regprocedure,
    'public.submit_fieldops_kyc_vehicle_v1(text,text,text,text,text,uuid)'::regprocedure
  ] LOOP
    RETURN NEXT ok(NOT has_function_privilege('anon', routine, 'EXECUTE')
      AND has_function_privilege('authenticated', routine, 'EXECUTE')
      AND has_function_privilege('service_role', routine, 'EXECUTE'),
      format('%s requires an authenticated or service database role', routine));
  END LOOP;

  RETURN NEXT ok(NOT EXISTS (SELECT FROM public.decision_log WHERE correlation_id = denied_key),
    'denied evidence and wallet requests leave no decisions');
  RETURN NEXT is(
    (SELECT count(*) FROM public.decision_log WHERE organization_id IN (org_a, org_b)
      AND performed_by_system = 'fieldops_mobile_v2'
      AND decision_category IN ('fieldops_cash_drop', 'fieldops_wallet_withdraw', 'fieldops_kyc_doc', 'fieldops_kyc_vehicle')),
    17::BIGINT, 'receipt retries and denials add no decisions');
  RETURN NEXT is(
    (SELECT count(*) FROM public.decision_log
      WHERE organization_id = org_a AND decision_inputs->>'actor_user_id' = driver_a::text
        AND correlation_id IN (cash_key, cash_v2_key, wallet_key, doc_key, vehicle_key)),
    5::BIGINT, 'each accepted decision records its tenant and caller');
  RETURN NEXT is(
    (SELECT count(*) FROM public.decision_log
      WHERE organization_id = org_a AND decision_inputs->>'actor_user_id' = driver_a::text
        AND decision_inputs->>'photo_id' = cash_photo::text AND decision_inputs->>'photo_storage_key' = photo_path
        AND correlation_id IN (balanced_photo_key, routed_balanced_photo_key)),
    2::BIGINT, 'balanced drops persist the verified photo in the caller’s scope');
  RETURN NEXT ok(
    (SELECT count(*) = 4 AND bool_and(
       (user_id = driver_a AND storage_path = doc_path)
       OR (user_id = ops_a AND storage_path IN (old_doc_path, ops_doc_path))
       OR (user_id = money_a AND storage_path = money_doc_path))
     FROM public.fieldops_v2_kyc_docs WHERE organization_id IN (org_a, org_b))
    AND (SELECT count(*) = 4 AND bool_and(
          (user_id = driver_a AND istimara_storage_path = vehicle_path)
          OR (user_id = ops_a AND istimara_storage_path IN (old_vehicle_path, ops_vehicle_path))
          OR (user_id = money_a AND istimara_storage_path = money_vehicle_path))
         FROM public.fieldops_v2_vehicles WHERE organization_id IN (org_a, org_b)),
    'only accepted self submissions persist document and vehicle rows');
END;
$$;

SELECT * FROM pg_temp.run_checks();
SELECT * FROM finish();
ROLLBACK;
