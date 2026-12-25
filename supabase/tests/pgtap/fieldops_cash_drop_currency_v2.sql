-- A handover is recorded and read in its own currency.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(37);

SELECT ok(
  has_function_privilege('authenticated', to_regprocedure('public.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('authenticated', to_regprocedure('api.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'), 'EXECUTE'),
  'authenticated can execute both v2 signer functions'
);
SELECT ok(
  has_function_privilege('service_role', to_regprocedure('public.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('service_role', to_regprocedure('api.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'), 'EXECUTE'),
  'service_role can execute both v2 signer functions'
);
SELECT ok(
  NOT has_function_privilege('anon', to_regprocedure('public.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'), 'EXECUTE')
  AND NOT has_function_privilege('anon', to_regprocedure('api.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'), 'EXECUTE'),
  'anon cannot execute either v2 signer function'
);
SELECT is(
  (SELECT count(*) FROM pg_proc p
   WHERE p.oid IN (
     to_regprocedure('public.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'),
     to_regprocedure('api.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)')
   )
   AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) acl WHERE acl.grantee = 0)),
  2::bigint, 'both v2 signer functions revoke PUBLIC access'
);
SELECT ok(
  NOT has_function_privilege('anon', to_regprocedure('public.fieldops_cash_drop_route_totals_v1(uuid,uuid)'), 'EXECUTE')
  AND NOT has_function_privilege('authenticated', to_regprocedure('public.fieldops_cash_drop_route_totals_v1(uuid,uuid)'), 'EXECUTE')
  AND NOT has_function_privilege('service_role', to_regprocedure('public.fieldops_cash_drop_route_totals_v1(uuid,uuid)'), 'EXECUTE'),
  'anon, authenticated and service_role cannot execute fieldops_cash_drop_route_totals_v1'
);
SELECT is(
  (SELECT count(*) FROM pg_proc p
   WHERE p.oid = to_regprocedure('public.fieldops_cash_drop_route_totals_v1(uuid,uuid)')
     AND p.proacl IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) acl WHERE acl.grantee = 0)),
  1::bigint, 'fieldops_cash_drop_route_totals_v1 revokes PUBLIC EXECUTE'
);

CREATE FUNCTION pg_temp.run_checks()
RETURNS SETOF text
LANGUAGE plpgsql
AS $$
DECLARE
  v_org UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid();
  v_legacy_driver UUID := gen_random_uuid();
  v_client UUID := gen_random_uuid();
  v_sender UUID := gen_random_uuid();
  v_branch UUID := gen_random_uuid();
  v_route UUID := gen_random_uuid();
  v_empty_route UUID := gen_random_uuid();
  v_artifact UUID := gen_random_uuid();
  v_aed_shipment UUID := gen_random_uuid();
  v_sar_shipment UUID := gen_random_uuid();
  v_aed_stop UUID := gen_random_uuid();
  v_sar_stop UUID := gen_random_uuid();
  v_unrecorded_shipment UUID := gen_random_uuid();
  v_unrecorded_stop UUID := gen_random_uuid();
  v_key UUID := gen_random_uuid();
  v_write JSONB;
  v_sar_write JSONB;
  v_stored JSONB;
  v_context JSONB := jsonb_build_object('route_run_id', v_route);
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org, 'Cash drop fixture', 'pgt-cash-currency-' || left(v_org::text, 8));
  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status)
  SELECT driver, v_org, driver::text || '@e.test', 'Fixture driver', 'fieldops_money_driver', 'active'
  FROM unnest(ARRAY[v_driver, v_legacy_driver]) AS drivers(driver);
  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES (v_client, v_org, 'Fixture client', 'pgt-cash-client-' || left(v_client::text, 8), 'active');
  INSERT INTO public.senders (id, client_id, name, brand_name, auto_provisioned, status)
  VALUES (v_sender, v_client, 'Fixture sender', 'Fixture sender', TRUE, 'active');
  PERFORM public.bootstrap_tenant_onboarding_v1(v_org, 'pgtap:cash-drop-currency');
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['fieldops_money_driver'], NULL);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT v_org, drivers.driver, r.id
    FROM unnest(ARRAY[v_driver, v_legacy_driver]) AS drivers(driver)
    JOIN public.rbac_roles r
      ON r.organization_id = v_org AND r.key = 'fieldops_money_driver'
  ON CONFLICT DO NOTHING;

  INSERT INTO storage.objects (bucket_id, name, owner)
  VALUES ('fieldops-evidence', v_org || '/cash-drop/' || v_artifact || '.jpg', v_driver);
  PERFORM public.upsert_settings_value_v1(
    'tenant_currency', 'global', NULL, '{"iso_code":"AED"}'::jsonb, 1, 'pgTAP cash-drop fallback'
  );
  INSERT INTO public.artifacts (
    id, organization_id, storage_bucket, storage_key, mime_type, size_bytes, created_by_user_id, source_system, metadata
  ) VALUES (
    v_artifact, v_org, 'fieldops-evidence', v_org::text || '/cash-drop/' || v_artifact::text || '.jpg',
    'image/jpeg', 128, v_driver, 'fieldops_mobile_v2', jsonb_build_object('artifact_kind', 'cash_drop_envelope', 'route_run_id', v_route)
  );

  INSERT INTO public.branches (id, organization_id, name, code, branch_type, timezone, is_active)
  VALUES (v_branch, v_org, 'Fixture branch', 'pgt-cash-' || left(v_branch::text, 8), 'primary', 'Asia/Riyadh', TRUE);
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, planned_start_at)
  VALUES
    (v_route, v_org, v_branch, v_driver, 'in_progress', CURRENT_DATE, now()),
    (v_empty_route, v_org, v_branch, v_driver, 'planned', CURRENT_DATE, now());
  INSERT INTO public.shipments (
    id, organization_id, client_id, sender_id, service_type, tracking_number,
    box_count, priority_score, status, status_updated_at, cod_amount, cod_currency
  ) VALUES
    (v_aed_shipment, v_org, v_client, v_sender, 'delivery', 'WB' || left(v_aed_shipment::text, 8),
      1, 50, 'pending', now(), 100, 'AED'),
    (v_sar_shipment, v_org, v_client, v_sender, 'delivery', 'WB' || left(v_sar_shipment::text, 8),
      1, 50, 'pending', now(), 50, 'SAR');
  INSERT INTO public.route_stops (
    id, organization_id, route_run_id, client_id, shipment_id, stop_kind,
    sequence_order, planned_window_start_at, metadata
  ) VALUES (v_aed_stop, v_org, v_route, v_client, v_aed_shipment, 'delivery', 1, now(), '{}'::jsonb);
  INSERT INTO public.shipment_actions (
    organization_id, client_id, shipment_id, action_type, action_category,
    canonical_status, action_data, timestamp
  ) VALUES (
    v_org, v_client, v_aed_shipment, 'status_change', 'operational', 'delivered',
    jsonb_build_object('route_stop_id', v_aed_stop, 'delivery_completion',
      jsonb_build_object('payment_collection', jsonb_build_object('collected_amount', 100, 'currency', 'AED'))),
    now()
  );

  PERFORM set_config('request.jwt.claim.sub', v_driver::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_driver, 'role', 'authenticated')::text, true);

  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, NULL, gen_random_uuid())', 'SAR', v_route),
    '22023', 'cash_drop_currency_mismatch', 'v2 refuses the wrong currency for an AED route'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, NULL, gen_random_uuid())', 'ZZZ', v_route),
    '22023', 'cash_drop_currency_invalid', 'v2 rejects a currency absent from the existing policy'
  );

  v_write := api.sign_fieldops_cash_drop_v2(100, 80, 'AED', v_route, 'Fixture supervisor', v_artifact, v_key);
  RETURN NEXT is(v_write->>'currency', 'AED', 'v2 signer returns AED');
  SELECT decision_inputs INTO v_stored
  FROM public.decision_log WHERE organization_id = v_org AND id = (v_write->>'decision_log_id')::uuid;
  RETURN NEXT ok(v_stored @> '{"expected_sar":100,"actual_sar":80,"variance_sar":-20,"currency":"AED"}'
    AND NOT (v_stored ?| ARRAY['expected_amount', 'actual_amount', 'variance_amount']),
    'v2 stores AED amounts under the existing decision keys');
  RETURN NEXT ok(api.resolve_fieldops_cash_drop_v1('driver', v_context)->'latest_drop' @>
    jsonb_build_object('decision_log_id', v_write->>'decision_log_id', 'actual_sar', 80, 'currency', 'AED'),
    'the existing resolver returns the stored currency and legacy amount fields');
  RETURN NEXT ok(api.resolve_fieldops_eor_v1('driver', v_context)->'recon' @>
    '{"cash_declared":100,"cash_counted":80,"wallet_status":"stale"}'::jsonb,
    'end-of-route reconciliation sees an AED shortfall');
  RETURN NEXT is(
    api.sign_fieldops_cash_drop_v2(100, 80, 'AED', v_route, 'Fixture supervisor', v_artifact, v_key)->>'decision_log_id',
    v_write->>'decision_log_id', 'replay returns the original currency-bound decision'
  );

  INSERT INTO public.route_stops (
    id, organization_id, route_run_id, client_id, shipment_id, stop_kind,
    sequence_order, planned_window_start_at, metadata
  ) VALUES (v_sar_stop, v_org, v_route, v_client, v_sar_shipment, 'delivery', 2, now(), '{}'::jsonb);
  INSERT INTO public.shipment_actions (
    organization_id, client_id, shipment_id, action_type, action_category,
    canonical_status, action_data, timestamp
  ) VALUES (
    v_org, v_client, v_sar_shipment, 'status_change', 'operational', 'delivered',
    jsonb_build_object('route_stop_id', v_sar_stop, 'delivery_completion',
      jsonb_build_object('payment_collection', jsonb_build_object('collected_amount', 50, 'currency', 'SAR'))),
    now()
  );
  RETURN NEXT isnt(api.resolve_fieldops_cash_drop_v1('driver', v_context)->>'expected_sar', '150',
    'the resolver never combines AED and SAR into its legacy total');
  RETURN NEXT results_eq(
    format('SELECT * FROM public.fieldops_cash_drop_route_totals_v1(%L::uuid, %L::uuid) ORDER BY currency', v_org, v_route),
    $expected$VALUES ('AED'::text, 100::numeric), ('SAR'::text, 50::numeric)$expected$,
    'mixed-route collections are totalled in separate currency buckets'
  );

  v_sar_write := api.sign_fieldops_cash_drop_v2(50, 50, 'SAR', v_route, NULL, NULL, gen_random_uuid());
  RETURN NEXT is(
    (SELECT jsonb_object_agg(decision_inputs->>'currency', decision_inputs->'route_run_id')
       FROM public.decision_log
      WHERE organization_id = v_org
        AND id IN ((v_write->>'decision_log_id')::uuid, (v_sar_write->>'decision_log_id')::uuid)),
    jsonb_build_object('AED', v_route, 'SAR', v_route),
    'both signed handovers store their currency and route run'
  );
  RETURN NEXT is(
    api.resolve_fieldops_eor_v1('driver', v_context) #> '{recon,cash_by_currency}',
    '[{"currency":"AED","declared":100,"counted":80},{"currency":"SAR","declared":50,"counted":50}]'::jsonb,
    'end-of-route reconciliation reads each signed amount in its own currency'
  );

  RETURN NEXT is(
    api.sign_fieldops_cash_drop_v2(100, 100, 'AED', v_route, NULL, NULL, gen_random_uuid())->>'currency',
    'AED', 'v2 accepts AED for a mixed route'
  );
  RETURN NEXT is(
    api.sign_fieldops_cash_drop_v2(50, 50, 'SAR', v_route, NULL, NULL, gen_random_uuid())->>'currency',
    'SAR', 'v2 accepts SAR for the same mixed route'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(50, 50, %L, %L::uuid, NULL, NULL, gen_random_uuid())', 'KWD', v_route),
    '22023', 'cash_drop_currency_mismatch', 'v2 refuses a supported currency absent from the mixed route'
  );
  RETURN NEXT is(
    api.sign_fieldops_cash_drop_v2(0, 0, 'AED', v_empty_route, NULL, NULL, gen_random_uuid())->>'currency',
    'AED', 'the signer uses the configured default on a route without COD'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(0, 0, %L, %L::uuid, NULL, NULL, gen_random_uuid())', 'SAR', v_empty_route),
    '22023', 'cash_drop_currency_mismatch', 'a route without COD refuses a currency other than the configured default'
  );

  PERFORM set_config('pgtap.cash_drop_empty',
    api.resolve_fieldops_cash_drop_v1('driver', jsonb_build_object('route_run_id', v_empty_route))::text, true);
  PERFORM set_config('pgtap.eor_cash_empty',
    api.resolve_fieldops_eor_v1('driver', jsonb_build_object('route_run_id', v_empty_route))::text, true);

  INSERT INTO public.shipments (
    id, organization_id, client_id, sender_id, service_type, tracking_number,
    box_count, priority_score, status, status_updated_at, cod_amount, cod_currency
  ) VALUES (
    v_unrecorded_shipment, v_org, v_client, v_sender, 'delivery',
    'WB' || left(v_unrecorded_shipment::text, 8), 1, 50, 'pending', now(), 17.375, NULL
  );
  INSERT INTO public.route_stops (
    id, organization_id, route_run_id, client_id, shipment_id, stop_kind,
    sequence_order, planned_window_start_at, metadata
  ) VALUES (v_unrecorded_stop, v_org, v_route, v_client, v_unrecorded_shipment, 'delivery', 3, now(), '{}'::jsonb);
  INSERT INTO public.shipment_actions (
    organization_id, client_id, shipment_id, action_type, action_category,
    canonical_status, action_data, timestamp
  ) VALUES (
    v_org, v_client, v_unrecorded_shipment, 'status_change', 'operational', 'delivered',
    jsonb_build_object('route_stop_id', v_unrecorded_stop, 'delivery_completion',
      jsonb_build_object('payment_collection', jsonb_build_object('collected_amount', 17.375))),
    now()
  );

  PERFORM set_config('pgtap.cash_drop_mixed', api.resolve_fieldops_cash_drop_v1('driver', v_context)::text, true);
  PERFORM set_config('pgtap.eor_cash_mixed', (api.resolve_fieldops_eor_v1('driver', v_context)->'recon')::text, true);
  BEGIN
    PERFORM api.sign_fieldops_cash_drop_v2(67, 67, 'SAR', v_route, NULL, NULL, gen_random_uuid());
    PERFORM set_config('pgtap.cash_drop_unrecorded_signer', 'accepted', true);
  EXCEPTION WHEN SQLSTATE '22023' THEN
    PERFORM set_config('pgtap.cash_drop_unrecorded_signer', SQLERRM, true);
  END;

  UPDATE public.shipment_actions
     SET action_data = action_data || '{"task_event_payload":{"payment_collection":{"currency":"KWD"}}}'::jsonb
   WHERE organization_id = v_org AND shipment_id = v_unrecorded_shipment;
  RETURN NEXT is(api.resolve_fieldops_cash_drop_v1('driver', v_context)->'route_cash_totals',
    current_setting('pgtap.cash_drop_mixed')::jsonb->'route_cash_totals',
    'a task-event currency without an amount cannot label a different collection');

  UPDATE public.shipment_actions
     SET action_data = (action_data - 'delivery_completion') ||
       '{"task_event_payload":{"payment_collection":{"collected_amount":17.375,"currency":"KWD"}}}'::jsonb
   WHERE organization_id = v_org AND shipment_id = v_unrecorded_shipment;
  RETURN NEXT results_eq(
    format('SELECT * FROM public.fieldops_cash_drop_route_totals_v1(%L::uuid, %L::uuid) ORDER BY currency', v_org, v_route),
    $expected$VALUES ('AED'::text, 100::numeric), ('KWD'::text, 17.375::numeric), ('SAR'::text, 50::numeric)$expected$,
    'a task-event collection with its own amount and currency counts once'
  );

  UPDATE public.shipment_actions
     SET action_data = (action_data - 'task_event_payload') ||
       '{"delivery_completion":{"payment_collection":{"collected_amount":17.375}}}'::jsonb
   WHERE organization_id = v_org AND shipment_id = v_unrecorded_shipment;

  UPDATE public.shipment_actions
     SET action_data = jsonb_set(action_data, '{delivery_completion,payment_collection,collected_amount}', '0')
   WHERE organization_id = v_org AND shipment_id = v_unrecorded_shipment;
  PERFORM set_config('pgtap.cash_drop_zero',
    api.resolve_fieldops_cash_drop_v1('driver', v_context)::text, true);
  PERFORM set_config('pgtap.cash_drop_zero_signer',
    api.sign_fieldops_cash_drop_v2(50, 50, 'SAR', v_route, NULL, NULL, gen_random_uuid())->>'currency', true);

  PERFORM set_config('request.jwt.claim.sub', v_legacy_driver::text, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', v_legacy_driver, 'role', 'authenticated')::text, true);
  v_write := api.sign_fieldops_cash_drop_v1(25, 25, NULL, NULL, gen_random_uuid());
  SELECT decision_inputs INTO v_stored
  FROM public.decision_log WHERE organization_id = v_org AND id = (v_write->>'decision_log_id')::uuid;
  RETURN NEXT ok(v_write->>'state' = 'balanced' AND v_stored @> '{"expected_sar":25,"actual_sar":25}'
    AND NOT v_stored ? 'currency', 'the v1 signer still writes its legacy shape');
  RETURN NEXT is(api.resolve_fieldops_cash_drop_v1()->'latest_drop'->>'currency', 'SAR',
    'old rows without a currency read back as SAR');
END;
$$;

SELECT * FROM pg_temp.run_checks();

SELECT is(current_setting('pgtap.cash_drop_empty')::jsonb->'route_cash_totals',
  '[]'::jsonb, 'an empty route has no cash-drop collection buckets');
SELECT is(current_setting('pgtap.cash_drop_empty')::jsonb->>'expected_currency',
  'AED', 'the cash-drop readback uses the configured handover currency when the route has no COD');
SELECT is(current_setting('pgtap.eor_cash_empty')::jsonb #> '{recon,route_cash_totals}',
  '[]'::jsonb, 'end-of-route totals exclude collections from a different route');
SELECT is(current_setting('pgtap.cash_drop_mixed')::jsonb->'route_cash_totals',
  '[{"currency":"AED","collected_amount":100},{"currency":"SAR","collected_amount":50},
    {"currency":null,"collected_amount":17.375}]'::jsonb,
  'cash drop separates unrecorded currency and preserves collection precision');
SELECT is(current_setting('pgtap.eor_cash_mixed')::jsonb->'route_cash_totals',
  current_setting('pgtap.cash_drop_mixed')::jsonb->'route_cash_totals',
  'end-of-route and cash drop expose identical collection buckets');
SELECT is(current_setting('pgtap.eor_cash_mixed')::jsonb->'cash_by_currency',
  'null'::jsonb, 'end-of-route still signals that reconciliation cannot attribute all collections');
SELECT is((current_setting('pgtap.eor_cash_mixed')::jsonb->>'cash_declared')::numeric,
  167.375::numeric, 'the legacy end-of-route scalar still includes the unrecorded amount');
SELECT is(current_setting('pgtap.cash_drop_mixed')::jsonb->>'expected_sar',
  '0', 'the legacy cash-drop field does not attribute unrecorded cash');
SELECT is(current_setting('pgtap.cash_drop_unrecorded_signer'),
  'cash_drop_currency_not_recorded', 'the v2 signer refuses a route with unattributed cash');
SELECT is(current_setting('pgtap.cash_drop_zero')::jsonb->'route_cash_totals',
  '[{"currency":"AED","collected_amount":100},{"currency":"SAR","collected_amount":50}]'::jsonb,
  'a zero-amount action does not add an unrecorded collection');
SELECT is(current_setting('pgtap.cash_drop_zero_signer'),
  'SAR', 'a zero-amount action does not prevent a recorded-currency handover');

SELECT * FROM finish();
ROLLBACK;
