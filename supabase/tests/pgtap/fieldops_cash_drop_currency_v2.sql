-- A handover is recorded and read in its own currency.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(29);

-- Compare the four replayed bodies to the public source at the report's base.
SELECT is(
  encode(sha256(convert_to(split_part(pg_get_functiondef(signature::regprocedure), '$function$', 2), 'UTF8')), 'hex'),
  expected_sha256, format('base 3b37fd1366ccf6b52b6e938e0fefd1c22526cd8f catalog body matches %s', signature)
)
FROM (VALUES
  ('public.fieldops_cash_drop_route_totals_v1(uuid,uuid)', 'e90e59b43c2b43c47353716f2d99879146086bd6b5239cb3b369d952db399fe6'),
  ('public.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)', '3333fa897be08c3a89445c3a74faf238560b716e614c2579f9beef4944eeb33f'),
  ('public.resolve_fieldops_cash_drop_v1(text,jsonb)', 'c7a1afe3af97c312688a43bae9b629a32bc3282f461cacf826c9eebc7eed1717'),
  ('public.resolve_fieldops_eor_v1(text,jsonb)', 'c00ee4dab27e5d6839b4d8ded268b92204222446c4df71ce0f5b84e234cd5c5b')
) AS expected(signature, expected_sha256);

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

DO $$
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
  PERFORM public.upsert_settings_value_v1(
    'tenant_currency', 'global', NULL, '{"iso_code":"AED"}'::jsonb, 1, 'pgTAP cash-drop fallback'
  );
  INSERT INTO public.artifacts (
    id, organization_id, storage_bucket, storage_key, mime_type, size_bytes, created_by_user_id, source_system, metadata
  ) VALUES (
    v_artifact, v_org, 'fieldops-evidence', v_org::text || '/cash-drop/' || v_artifact::text || '.jpg',
    'image/jpeg', 128, v_driver, 'fieldops_mobile_v2', '{"artifact_kind":"cash_drop_envelope"}'::jsonb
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

  PERFORM throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, NULL, gen_random_uuid())', 'SAR', v_route),
    '22023', 'cash_drop_currency_mismatch', 'v2 refuses the wrong currency for an AED route'
  );
  PERFORM throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, NULL, gen_random_uuid())', 'ZZZ', v_route),
    '22023', 'cash_drop_currency_invalid', 'v2 rejects a currency absent from the existing policy'
  );

  v_write := api.sign_fieldops_cash_drop_v2(100, 80, 'AED', v_route, 'Fixture supervisor', v_artifact, v_key);
  PERFORM is(v_write->>'currency', 'AED', 'v2 signer returns AED');
  SELECT decision_inputs INTO v_stored
  FROM public.decision_log WHERE organization_id = v_org AND id = (v_write->>'decision_log_id')::uuid;
  PERFORM ok(v_stored @> '{"expected_sar":100,"actual_sar":80,"variance_sar":-20,"currency":"AED"}'
    AND NOT (v_stored ?| ARRAY['expected_amount', 'actual_amount', 'variance_amount']),
    'v2 stores AED amounts under the existing decision keys');
  PERFORM ok(api.resolve_fieldops_cash_drop_v1('driver', v_context)->'latest_drop' @>
    jsonb_build_object('decision_log_id', v_write->>'decision_log_id', 'actual_sar', 80, 'currency', 'AED'),
    'the existing resolver returns the stored currency and legacy amount fields');
  PERFORM ok(api.resolve_fieldops_eor_v1('driver', v_context)->'recon' @>
    '{"cash_declared":100,"cash_counted":80,"wallet_status":"stale"}'::jsonb,
    'end-of-route reconciliation sees an AED shortfall');
  PERFORM is(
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
  PERFORM isnt(api.resolve_fieldops_cash_drop_v1('driver', v_context)->>'expected_sar', '150',
    'the resolver never combines AED and SAR into its legacy total');
  PERFORM results_eq(
    format('SELECT * FROM public.fieldops_cash_drop_route_totals_v1(%L::uuid, %L::uuid) ORDER BY currency', v_org, v_route),
    $expected$VALUES ('AED'::text, 100::numeric), ('SAR'::text, 50::numeric)$expected$,
    'mixed-route collections are totalled in separate currency buckets'
  );

  v_sar_write := api.sign_fieldops_cash_drop_v2(50, 50, 'SAR', v_route, NULL, NULL, gen_random_uuid());
  PERFORM is(
    (SELECT jsonb_object_agg(decision_inputs->>'currency', decision_inputs->'route_run_id')
       FROM public.decision_log
      WHERE organization_id = v_org
        AND id IN ((v_write->>'decision_log_id')::uuid, (v_sar_write->>'decision_log_id')::uuid)),
    jsonb_build_object('AED', v_route, 'SAR', v_route),
    'both signed handovers store their currency and route run'
  );
  PERFORM is(
    api.resolve_fieldops_eor_v1('driver', v_context) #> '{recon,cash_by_currency}',
    '[{"currency":"AED","declared":100,"counted":80},{"currency":"SAR","declared":50,"counted":50}]'::jsonb,
    'end-of-route reconciliation reads each signed amount in its own currency'
  );

  PERFORM is(
    api.sign_fieldops_cash_drop_v2(100, 100, 'AED', v_route, NULL, NULL, gen_random_uuid())->>'currency',
    'AED', 'v2 accepts AED for a mixed route'
  );
  PERFORM is(
    api.sign_fieldops_cash_drop_v2(50, 50, 'SAR', v_route, NULL, NULL, gen_random_uuid())->>'currency',
    'SAR', 'v2 accepts SAR for the same mixed route'
  );
  PERFORM throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(50, 50, %L, %L::uuid, NULL, NULL, gen_random_uuid())', 'KWD', v_route),
    '22023', 'cash_drop_currency_mismatch', 'v2 refuses a supported currency absent from the mixed route'
  );
  PERFORM is(
    api.sign_fieldops_cash_drop_v2(0, 0, 'AED', v_empty_route, NULL, NULL, gen_random_uuid())->>'currency',
    'AED', 'the signer uses the configured default on a route without COD'
  );
  PERFORM throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(0, 0, %L, %L::uuid, NULL, NULL, gen_random_uuid())', 'SAR', v_empty_route),
    '22023', 'cash_drop_currency_mismatch', 'a route without COD refuses a currency other than the configured default'
  );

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

  PERFORM results_eq(
    format('SELECT * FROM public.fieldops_cash_drop_route_totals_v1(%L::uuid, %L::uuid) ORDER BY currency', v_org, v_route),
    $expected$VALUES ('AED'::text, 100::numeric), ('SAR'::text, 67.375::numeric)$expected$,
    'the baseline cash-drop helper attributes the unrecorded amount to SAR'
  );
  PERFORM is(api.resolve_fieldops_eor_v1('driver', v_context) #> '{recon,cash_by_currency}', 'null'::jsonb,
    'the baseline end-of-route resolver suppresses the currency breakdown');
  PERFORM throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(67, 67, %L, %L::uuid, NULL, NULL, gen_random_uuid())', 'SAR', v_route),
    '22023', 'cash_drop_currency_not_recorded', 'v2 refuses to sign cash while a route collection has no currency'
  );

  PERFORM set_config('request.jwt.claim.sub', v_legacy_driver::text, true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', v_legacy_driver, 'role', 'authenticated')::text, true);
  v_write := api.sign_fieldops_cash_drop_v1(25, 25, NULL, NULL, gen_random_uuid());
  SELECT decision_inputs INTO v_stored
  FROM public.decision_log WHERE organization_id = v_org AND id = (v_write->>'decision_log_id')::uuid;
  PERFORM ok(v_write->>'state' = 'balanced' AND v_stored @> '{"expected_sar":25,"actual_sar":25}'
    AND NOT v_stored ? 'currency', 'the v1 signer still writes its legacy shape');
  PERFORM is(api.resolve_fieldops_cash_drop_v1()->'latest_drop'->>'currency', 'SAR',
    'old rows without a currency read back as SAR');
END;
$$;

SELECT * FROM finish();
ROLLBACK;
