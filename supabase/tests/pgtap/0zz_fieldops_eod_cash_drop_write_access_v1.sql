-- pgTAP coverage for server-side write authorization on FieldOps EOD and cash-drop RPCs:
--   1) sign_fieldops_cash_drop_v2
--   2) submit_fieldops_eod_recon_v1
--   3) submit_fieldops_eod_recon_v2
-- Verifies grants, anon/unauth refusal, RBAC permissions, tenant/JWT scope,
-- route ownership, warehouse non-driver refusal, photo artifact ownership,
-- and actor/payload/cross-version idempotency binding.

BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(55);

-- ===========================================================================
-- A) Function execute privileges and anon refusal
-- ===========================================================================

SELECT ok(
  has_function_privilege('authenticated', to_regprocedure('public.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('service_role', to_regprocedure('public.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('authenticated', to_regprocedure('api.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('service_role', to_regprocedure('api.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('authenticated', to_regprocedure('public.submit_fieldops_eod_recon_v1(integer,integer,numeric,numeric,text,uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('service_role', to_regprocedure('public.submit_fieldops_eod_recon_v1(integer,integer,numeric,numeric,text,uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('authenticated', to_regprocedure('api.submit_fieldops_eod_recon_v1(integer,integer,numeric,numeric,text,uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('service_role', to_regprocedure('api.submit_fieldops_eod_recon_v1(integer,integer,numeric,numeric,text,uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('authenticated', to_regprocedure('public.submit_fieldops_eod_recon_v2(integer,integer,jsonb,text,uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('service_role', to_regprocedure('public.submit_fieldops_eod_recon_v2(integer,integer,jsonb,text,uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('authenticated', to_regprocedure('api.submit_fieldops_eod_recon_v2(integer,integer,jsonb,text,uuid,uuid)'), 'EXECUTE')
  AND has_function_privilege('service_role', to_regprocedure('api.submit_fieldops_eod_recon_v2(integer,integer,jsonb,text,uuid,uuid)'), 'EXECUTE'),
  'authenticated and service_role can execute all three FieldOps EOD/cash-drop writers and API wrappers'
);

SELECT ok(
  NOT has_function_privilege('anon', to_regprocedure('public.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'), 'EXECUTE')
  AND NOT has_function_privilege('anon', to_regprocedure('api.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'), 'EXECUTE')
  AND NOT has_function_privilege('anon', to_regprocedure('public.submit_fieldops_eod_recon_v1(integer,integer,numeric,numeric,text,uuid,uuid)'), 'EXECUTE')
  AND NOT has_function_privilege('anon', to_regprocedure('api.submit_fieldops_eod_recon_v1(integer,integer,numeric,numeric,text,uuid,uuid)'), 'EXECUTE')
  AND NOT has_function_privilege('anon', to_regprocedure('public.submit_fieldops_eod_recon_v2(integer,integer,jsonb,text,uuid,uuid)'), 'EXECUTE')
  AND NOT has_function_privilege('anon', to_regprocedure('api.submit_fieldops_eod_recon_v2(integer,integer,jsonb,text,uuid,uuid)'), 'EXECUTE'),
  'anon cannot execute any FieldOps EOD/cash-drop writer or API wrapper'
);

SELECT is(
  (SELECT count(*)
     FROM pg_proc p
    WHERE p.oid IN (
      to_regprocedure('public.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'),
      to_regprocedure('api.sign_fieldops_cash_drop_v2(integer,integer,text,uuid,text,uuid,uuid)'),
      to_regprocedure('public.submit_fieldops_eod_recon_v1(integer,integer,numeric,numeric,text,uuid,uuid)'),
      to_regprocedure('api.submit_fieldops_eod_recon_v1(integer,integer,numeric,numeric,text,uuid,uuid)'),
      to_regprocedure('public.submit_fieldops_eod_recon_v2(integer,integer,jsonb,text,uuid,uuid)'),
      to_regprocedure('api.submit_fieldops_eod_recon_v2(integer,integer,jsonb,text,uuid,uuid)')
    )
      AND p.proacl IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) acl WHERE acl.grantee = 0)),
  6::bigint,
  'all six FieldOps EOD/cash-drop functions revoke PUBLIC EXECUTE'
);

SELECT ok(
  NOT has_function_privilege('anon', to_regprocedure('public.fieldops_eod_recon_write_v1(integer,integer,numeric,numeric,text,uuid,uuid,jsonb)'), 'EXECUTE')
  AND NOT has_function_privilege('authenticated', to_regprocedure('public.fieldops_eod_recon_write_v1(integer,integer,numeric,numeric,text,uuid,uuid,jsonb)'), 'EXECUTE')
  AND NOT has_function_privilege('service_role', to_regprocedure('public.fieldops_eod_recon_write_v1(integer,integer,numeric,numeric,text,uuid,uuid,jsonb)'), 'EXECUTE')
  AND EXISTS (
    SELECT 1
      FROM pg_proc p
     WHERE p.oid = to_regprocedure('public.fieldops_eod_recon_write_v1(integer,integer,numeric,numeric,text,uuid,uuid,jsonb)')
       AND NOT p.prosecdef
       AND p.proacl IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM aclexplode(p.proacl) acl WHERE acl.grantee = 0)
  ),
  'internal helper fieldops_eod_recon_write_v1 is SECURITY INVOKER and revokes PUBLIC, anon, authenticated, and service_role'
);

SET LOCAL ROLE anon;
SELECT throws_ok(
  'SELECT api.sign_fieldops_cash_drop_v2(100, 100, ''SAR'', gen_random_uuid(), NULL, NULL, gen_random_uuid())',
  '42501', NULL, 'anon is denied execution of api.sign_fieldops_cash_drop_v2'
);
SELECT throws_ok(
  'SELECT api.submit_fieldops_eod_recon_v1(1, 0, 100, 100, ''synced'', gen_random_uuid(), gen_random_uuid())',
  '42501', NULL, 'anon is denied execution of api.submit_fieldops_eod_recon_v1'
);
SELECT throws_ok(
  'SELECT api.submit_fieldops_eod_recon_v2(1, 0, ''[]''::jsonb, ''synced'', gen_random_uuid(), gen_random_uuid())',
  '42501', NULL, 'anon is denied execution of api.submit_fieldops_eod_recon_v2'
);
RESET ROLE;

-- ===========================================================================
-- B-E) Authenticated access, scope, ownership, artifact, and replay matrix
-- ===========================================================================

CREATE FUNCTION pg_temp.run_write_access_checks()
RETURNS SETOF text
LANGUAGE plpgsql
AS $$
DECLARE
  v_org_a UUID := gen_random_uuid();
  v_org_b UUID := gen_random_uuid();
  v_client_a UUID := gen_random_uuid();
  v_client_b UUID := gen_random_uuid();
  v_sender_a UUID := gen_random_uuid();
  v_sender_b UUID := gen_random_uuid();
  v_branch_a UUID := gen_random_uuid();
  v_branch_b UUID := gen_random_uuid();

  v_money_driver_a UUID := gen_random_uuid();
  v_money_driver_a2 UUID := gen_random_uuid();
  v_plain_driver_a UUID := gen_random_uuid();
  v_loader_a UUID := gen_random_uuid();
  v_finance_a UUID := gen_random_uuid();
  v_client_user_a UUID := gen_random_uuid();
  v_money_driver_b UUID := gen_random_uuid();

  v_route_a UUID := gen_random_uuid();
  v_other_own_route_a UUID := gen_random_uuid();
  v_route_a2 UUID := gen_random_uuid();
  v_route_plain_a UUID := gen_random_uuid();
  v_route_finance_a UUID := gen_random_uuid();
  v_route_client_a UUID := gen_random_uuid();
  v_route_b UUID := gen_random_uuid();

  v_photo_own UUID := gen_random_uuid();
  v_photo_wrong_route UUID := gen_random_uuid();
  v_photo_other_driver UUID := gen_random_uuid();
  v_photo_org_b UUID := gen_random_uuid();

  v_cash_key UUID := gen_random_uuid();
  v_routeless_key UUID := gen_random_uuid();
  v_tenant_currency TEXT;
  v_eod_v1_key UUID := gen_random_uuid();
  v_eod_v2_key UUID := gen_random_uuid();

  v_resp JSONB;
  v_replay JSONB;
  v_live_cash JSONB;
  v_role_id UUID;
  v_money_assignment_id UUID;

  v_route_item RECORD;
  v_ship_id UUID;
  v_stop_id UUID;
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug)
  VALUES
    (v_org_a, 'EOD Write Access Org A', 'pgt-eod-wa-a-' || left(v_org_a::text, 8)),
    (v_org_b, 'EOD Write Access Org B', 'pgt-eod-wa-b-' || left(v_org_b::text, 8));
  PERFORM set_config('app.organization_onboarding_source', '', true);

  INSERT INTO public.clients (id, organization_id, name, slug, status)
  VALUES
    (v_client_a, v_org_a, 'Client A', 'pgt-eod-wa-ca-' || left(v_client_a::text, 8), 'active'),
    (v_client_b, v_org_b, 'Client B', 'pgt-eod-wa-cb-' || left(v_client_b::text, 8), 'active');

  INSERT INTO public.senders (id, client_id, name, brand_name, auto_provisioned, status)
  VALUES
    (v_sender_a, v_client_a, 'Sender A', 'Sender A', TRUE, 'active'),
    (v_sender_b, v_client_b, 'Sender B', 'Sender B', TRUE, 'active');

  PERFORM public.bootstrap_tenant_onboarding_v1(v_org_a, 'pgtap:eod-cash-drop-wa-a');
  PERFORM public.bootstrap_tenant_onboarding_v1(v_org_b, 'pgtap:eod-cash-drop-wa-b');

  PERFORM public.provision_rbac_roles_from_templates_v1(
    v_org_a, ARRAY['fieldops_money_driver', 'driver', 'warehouse_operator', 'finance'], NULL
  );
  PERFORM public.provision_rbac_roles_from_templates_v1(
    v_org_b, ARRAY['fieldops_money_driver', 'driver'], NULL
  );

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, access_scope_type, access_scope_id, status)
  VALUES
    (v_money_driver_a,  v_org_a, 'wa-md-a-'  || left(v_money_driver_a::text, 8)  || '@e.test', 'Money Driver A',  'fieldops_money_driver', 'tenant', NULL, 'active'),
    (v_money_driver_a2, v_org_a, 'wa-md-a2-' || left(v_money_driver_a2::text, 8) || '@e.test', 'Money Driver A2', 'fieldops_money_driver', 'tenant', NULL, 'active'),
    (v_plain_driver_a,  v_org_a, 'wa-drv-a-' || left(v_plain_driver_a::text, 8)  || '@e.test', 'Plain Driver A',  'driver',                'tenant', NULL, 'active'),
    (v_loader_a,        v_org_a, 'wa-ldr-a-' || left(v_loader_a::text, 8)        || '@e.test', 'Loader A',        'driver',                'tenant', NULL, 'active'),
    (v_finance_a,       v_org_a, 'wa-fin-a-' || left(v_finance_a::text, 8)       || '@e.test', 'Finance A',       'driver',                'tenant', NULL, 'active'),
    (v_client_user_a,   v_org_a, 'wa-cli-a-' || left(v_client_user_a::text, 8)   || '@e.test', 'Client User A',   'fieldops_money_driver', 'client', v_client_a, 'active'),
    (v_money_driver_b,  v_org_b, 'wa-md-b-'  || left(v_money_driver_b::text, 8)  || '@e.test', 'Money Driver B',  'fieldops_money_driver', 'tenant', NULL, 'active');

  SELECT id INTO STRICT v_role_id FROM public.rbac_roles WHERE organization_id = v_org_a AND key = 'fieldops_money_driver';
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES (v_org_a, v_money_driver_a, v_role_id)
  RETURNING id INTO v_money_assignment_id;
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  VALUES
    (v_org_a, v_money_driver_a2, v_role_id),
    (v_org_a, v_client_user_a, v_role_id);

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT v_org_a, u.user_id, r.id
    FROM (VALUES
      (v_plain_driver_a, 'driver'),
      (v_loader_a, 'warehouse_operator'),
      (v_finance_a, 'finance')
    ) AS u(user_id, role_key)
    JOIN public.rbac_roles r ON r.organization_id = v_org_a AND r.key = u.role_key;

  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
  SELECT v_org_b, v_money_driver_b, r.id
    FROM public.rbac_roles r
   WHERE r.organization_id = v_org_b AND r.key = 'fieldops_money_driver';

  INSERT INTO public.branches (id, organization_id, name, code, branch_type, timezone, is_active)
  VALUES
    (v_branch_a, v_org_a, 'Branch A', 'pgt-wa-a-' || left(v_branch_a::text, 8), 'warehouse', 'Asia/Riyadh', TRUE),
    (v_branch_b, v_org_b, 'Branch B', 'pgt-wa-b-' || left(v_branch_b::text, 8), 'warehouse', 'Asia/Riyadh', TRUE);

  INSERT INTO public.branch_memberships (branch_id, user_id, role_key)
  VALUES (v_branch_a, v_loader_a, 'warehouse_operator');

  -- The outbox retries the original arguments even if dispatch has since assigned a route.
  SELECT upper(btrim(policy.value->>'iso_code')) INTO STRICT v_tenant_currency
  FROM public.resolve_settings_row_from_policy_context_v1(
    'tenant_currency', jsonb_build_object('organization_id', v_org_a)
  ) AS policy;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claim.sub', v_money_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_money_driver_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  v_resp := api.sign_fieldops_cash_drop_v2(100, 100, v_tenant_currency, NULL, NULL, NULL, v_routeless_key);
  RETURN NEXT ok(
    v_resp @> jsonb_build_object('ok', true, 'state', 'balanced', 'currency', v_tenant_currency, 'variance_amount', 0)
      AND v_resp->>'decision_log_id' IS NOT NULL,
    'a driver without an assignment can sign a balanced handover in the tenant currency'
  );

  RESET ROLE;
  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, planned_start_at, started_at)
  VALUES (v_other_own_route_a, v_org_a, v_branch_a, v_money_driver_a, 'planned', CURRENT_DATE, now(), now());
  SET LOCAL ROLE authenticated;
  v_replay := api.sign_fieldops_cash_drop_v2(100, 100, v_tenant_currency, NULL, NULL, NULL, v_routeless_key);
  RETURN NEXT is(
    v_replay, v_resp || '{"state":"replayed"}'::jsonb,
    'a later planned assignment preserves the original route-less receipt on retry'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, NULL, NULL, NULL, gen_random_uuid())', v_tenant_currency),
    '22023', 'cash_drop_route_required', 'a planned assignment blocks a new route-less handover'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 99, %L, NULL, NULL, NULL, %L::uuid)', v_tenant_currency, v_routeless_key),
    '22023', 'cash_drop_idempotency_conflict', 'a route-less retry cannot change the amount'
  );
  RESET ROLE;
  RETURN NEXT is(
    (SELECT array_agg(id) FROM public.decision_log
      WHERE organization_id = v_org_a AND decision_category = 'fieldops_cash_drop'),
    ARRAY[(v_resp->>'decision_log_id')::uuid],
    'only the original handover was recorded'
  );
  PERFORM set_config('request.jwt.claim.role', '', true);
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claims', '{}', true);

  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, planned_start_at, started_at)
  VALUES
    (v_route_a,           v_org_a, v_branch_a, v_money_driver_a,  'in_progress', CURRENT_DATE, now() - interval '1 hour', now() - interval '1 hour'),
    (v_route_a2,          v_org_a, v_branch_a, v_money_driver_a2, 'in_progress', CURRENT_DATE, now() - interval '1 hour', now() - interval '1 hour'),
    (v_route_plain_a,     v_org_a, v_branch_a, v_plain_driver_a,  'in_progress', CURRENT_DATE, now() - interval '1 hour', now() - interval '1 hour'),
    (v_route_finance_a,   v_org_a, v_branch_a, v_finance_a,       'in_progress', CURRENT_DATE, now() - interval '1 hour', now() - interval '1 hour'),
    (v_route_client_a,    v_org_a, v_branch_a, v_client_user_a,   'in_progress', CURRENT_DATE, now() - interval '1 hour', now() - interval '1 hour'),
    (v_route_b,           v_org_b, v_branch_b, v_money_driver_b,  'in_progress', CURRENT_DATE, now() - interval '1 hour', now() - interval '1 hour');

  FOR v_route_item IN
    SELECT * FROM (VALUES
      (v_route_a,         v_org_a, v_client_a, v_sender_a),
      (v_route_a2,        v_org_a, v_client_a, v_sender_a),
      (v_route_plain_a,   v_org_a, v_client_a, v_sender_a),
      (v_route_finance_a, v_org_a, v_client_a, v_sender_a),
      (v_route_client_a,  v_org_a, v_client_a, v_sender_a),
      (v_route_b,         v_org_b, v_client_b, v_sender_b)
    ) AS t(route_id, org_id, client_id, sender_id)
  LOOP
    v_ship_id := gen_random_uuid();
    v_stop_id := gen_random_uuid();
    INSERT INTO public.shipments (
      id, organization_id, client_id, sender_id, service_type, tracking_number,
      box_count, priority_score, status, status_updated_at, cod_amount, cod_currency
    ) VALUES (
      v_ship_id, v_route_item.org_id, v_route_item.client_id, v_route_item.sender_id,
      'delivery', 'WA-' || left(v_ship_id::text, 8), 1, 50, 'delivered', now(), 100, 'SAR'
    );
    INSERT INTO public.route_stops (
      id, organization_id, route_run_id, client_id, shipment_id, stop_kind,
      sequence_order, planned_window_start_at, metadata
    ) VALUES (
      v_stop_id, v_route_item.org_id, v_route_item.route_id, v_route_item.client_id, v_ship_id,
      'delivery', 1, now() - interval '30 minutes', '{"status":"done"}'::jsonb
    );
    INSERT INTO public.shipment_actions (
      organization_id, client_id, shipment_id, action_type, action_category,
      canonical_status, action_data, timestamp
    ) VALUES (
      v_route_item.org_id, v_route_item.client_id, v_ship_id, 'status_change', 'operational', 'delivered',
      jsonb_build_object(
        'route_stop_id', v_stop_id,
        'delivery_completion', jsonb_build_object(
          'payment_collection', jsonb_build_object('collected_amount', 100, 'currency', 'SAR')
        )
      ),
      now()
    );
  END LOOP;

  INSERT INTO public.artifacts (
    id, organization_id, storage_bucket, storage_key, mime_type, size_bytes, created_by_user_id, source_system, metadata
  ) VALUES
    (v_photo_own, v_org_a, 'fieldops-evidence', v_org_a::text || '/cash-drop/' || v_photo_own::text || '.jpg',
     'image/jpeg', 128, v_money_driver_a, 'fieldops_mobile_v2',
     jsonb_build_object('artifact_kind', 'cash_drop_envelope', 'route_run_id', v_route_a)),
    (v_photo_wrong_route, v_org_a, 'fieldops-evidence', v_org_a::text || '/cash-drop/' || v_photo_wrong_route::text || '.jpg',
     'image/jpeg', 128, v_money_driver_a, 'fieldops_mobile_v2',
     jsonb_build_object('artifact_kind', 'cash_drop_envelope', 'route_run_id', v_other_own_route_a)),
    (v_photo_other_driver, v_org_a, 'fieldops-evidence', v_org_a::text || '/cash-drop/' || v_photo_other_driver::text || '.jpg',
     'image/jpeg', 128, v_money_driver_a2, 'fieldops_mobile_v2',
     '{"artifact_kind":"cash_drop_envelope"}'::jsonb),
    (v_photo_org_b, v_org_b, 'fieldops-evidence', v_org_b::text || '/cash-drop/' || v_photo_org_b::text || '.jpg',
     'image/jpeg', 128, v_money_driver_b, 'fieldops_mobile_v2',
     '{"artifact_kind":"cash_drop_envelope"}'::jsonb);

  -- The signer also requires the caller to own the stored file.
  INSERT INTO storage.objects (bucket_id, name, owner)
  SELECT a.storage_bucket, a.storage_key, a.created_by_user_id
  FROM public.artifacts a
  WHERE a.id IN (v_photo_own, v_photo_wrong_route, v_photo_other_driver, v_photo_org_b);

  -- =========================================================================
  -- B) Unauthenticated authenticated-role calls (no sub claim)
  -- =========================================================================
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('role', 'authenticated')::text, true);

  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, NULL, gen_random_uuid())', 'SAR', v_route_a),
    '42501', NULL, 'sign_fieldops_cash_drop_v2 denies unauthenticated caller'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v1(1, 0, 100, 100, %L, gen_random_uuid(), %L::uuid)', 'synced', v_route_plain_a),
    '42501', NULL, 'submit_fieldops_eod_recon_v1 denies unauthenticated caller'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v2(1, 0, %L::jsonb, %L, gen_random_uuid(), %L::uuid)',
           '[{"currency":"SAR","declared":100,"counted":100}]', 'synced', v_route_plain_a),
    '42501', NULL, 'submit_fieldops_eod_recon_v2 denies unauthenticated caller'
  );

  -- =========================================================================
  -- C) sign_fieldops_cash_drop_v2 matrix
  -- =========================================================================
  PERFORM set_config('request.jwt.claim.sub', v_money_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_money_driver_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);

  v_resp := api.sign_fieldops_cash_drop_v2(100, 90, 'SAR', v_route_a, 'Supervisor A', v_photo_own, v_cash_key);
  RETURN NEXT ok(
    (v_resp->>'ok')::boolean AND v_resp->>'state' = 'variance' AND v_resp->>'currency' = 'SAR',
    'sign_fieldops_cash_drop_v2 allows authorized money driver on assigned route with own photo'
  );

  v_replay := api.sign_fieldops_cash_drop_v2(100, 90, 'SAR', v_route_a, 'Supervisor A', v_photo_own, v_cash_key);
  RETURN NEXT ok(
    v_replay->>'state' = 'replayed' AND v_replay->>'decision_log_id' = v_resp->>'decision_log_id',
    'sign_fieldops_cash_drop_v2 replays identically for original actor and payload'
  );

  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 95, %L, %L::uuid, %L, %L::uuid, %L::uuid)',
           'SAR', v_route_a, 'Supervisor A', v_photo_own, v_cash_key),
    '22023', 'cash_drop_idempotency_conflict',
    'sign_fieldops_cash_drop_v2 rejects same-actor idempotency replay with altered amounts'
  );

  PERFORM set_config('request.jwt.claim.sub', v_money_driver_a2::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_money_driver_a2, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 90, %L, %L::uuid, %L, %L::uuid, %L::uuid)',
           'SAR', v_route_a2, 'Supervisor A', v_photo_other_driver, v_cash_key),
    '42501', 'cash_drop_idempotency_actor_mismatch',
    'sign_fieldops_cash_drop_v2 rejects another authorized driver reusing an idempotency key'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, NULL, NULL, NULL, %L::uuid)', v_tenant_currency, v_routeless_key),
    '42501', 'cash_drop_idempotency_actor_mismatch', 'another money driver cannot replay the route-less receipt'
  );

  PERFORM set_config('request.jwt.claim.sub', v_money_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_money_driver_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 90, %L, %L::uuid, %L, %L::uuid, gen_random_uuid())',
           'SAR', v_route_a, 'Supervisor A', v_photo_other_driver),
    '22023', NULL,
    'sign_fieldops_cash_drop_v2 rejects another driver photo artifact on variance'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, %L::uuid, gen_random_uuid())',
           'SAR', v_route_a, v_photo_other_driver),
    '22023', NULL,
    'sign_fieldops_cash_drop_v2 rejects another driver photo artifact even on balanced drop'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 90, %L, %L::uuid, %L, %L::uuid, gen_random_uuid())',
           'SAR', v_route_a, 'Supervisor A', v_photo_org_b),
    '22023', NULL,
    'sign_fieldops_cash_drop_v2 rejects cross-org photo artifact'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 90, %L, %L::uuid, %L, %L::uuid, gen_random_uuid())',
           'SAR', v_route_a, 'Supervisor A', v_photo_wrong_route),
    '22023', NULL,
    'sign_fieldops_cash_drop_v2 rejects own photo artifact bound to a different route'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, NULL, gen_random_uuid())',
           'SAR', v_route_a2),
    '42501', 'cash_drop_route_unavailable',
    'sign_fieldops_cash_drop_v2 denies another driver route in the same org'
  );

  PERFORM set_config('request.jwt.claim.sub', v_money_driver_b::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_money_driver_b, 'role', 'authenticated', 'organization_id', v_org_b)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, NULL, gen_random_uuid())',
           'SAR', v_route_a),
    '42501', 'cash_drop_route_unavailable',
    'sign_fieldops_cash_drop_v2 denies cross-org route'
  );

  PERFORM set_config('request.jwt.claim.sub', v_plain_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_plain_driver_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, NULL, gen_random_uuid())',
           'SAR', v_route_plain_a),
    '42501', 'sign_fieldops_cash_drop_v2 requires cash_drop.write permission',
    'sign_fieldops_cash_drop_v2 denies plain driver without cash_drop.write even on own route'
  );

  PERFORM set_config('request.jwt.claim.sub', v_loader_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_loader_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, NULL, gen_random_uuid())',
           'SAR', v_route_a),
    '42501', 'sign_fieldops_cash_drop_v2 requires cash_drop.write permission',
    'sign_fieldops_cash_drop_v2 denies warehouse operator at same branch without cash_drop.write'
  );

  PERFORM set_config('request.jwt.claim.sub', v_finance_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_finance_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, NULL, gen_random_uuid())',
           'SAR', v_route_finance_a),
    '42501', 'sign_fieldops_cash_drop_v2 requires cash_drop.write permission',
    'sign_fieldops_cash_drop_v2 denies finance role without cash_drop.write even on assigned route'
  );

  PERFORM set_config('request.jwt.claim.sub', v_client_user_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_client_user_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, NULL, gen_random_uuid())',
           'SAR', v_route_client_a),
    '42501', 'sign_fieldops_cash_drop_v2 requires organization context',
    'sign_fieldops_cash_drop_v2 denies client-scoped user even with cash_drop.write role'
  );

  PERFORM set_config('request.jwt.claim.sub', v_money_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_money_driver_a, 'role', 'authenticated', 'organization_id', v_org_b)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, NULL, gen_random_uuid())',
           'SAR', v_route_a),
    '42501', 'sign_fieldops_cash_drop_v2 requires organization context',
    'sign_fieldops_cash_drop_v2 denies mismatched JWT organization_id claim'
  );

  RESET ROLE;
  UPDATE public.rbac_user_role_assignments
     SET revoked_at = now()
   WHERE id = v_money_assignment_id;
  SET LOCAL ROLE authenticated;

  PERFORM set_config('request.jwt.claim.sub', v_money_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_money_driver_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, %L::uuid, NULL, NULL, gen_random_uuid())',
           'SAR', v_route_a),
    '42501', 'sign_fieldops_cash_drop_v2 requires cash_drop.write permission',
    'sign_fieldops_cash_drop_v2 denies caller after cash_drop.write role revocation'
  );
  RETURN NEXT throws_ok(
    format('SELECT api.sign_fieldops_cash_drop_v2(100, 100, %L, NULL, NULL, NULL, %L::uuid)', v_tenant_currency, v_routeless_key),
    '42501', 'sign_fieldops_cash_drop_v2 requires cash_drop.write permission',
    'revoking cash_drop.write also denies an exact route-less retry'
  );

  RESET ROLE;
  UPDATE public.rbac_user_role_assignments
     SET revoked_at = NULL
   WHERE id = v_money_assignment_id;
  SET LOCAL ROLE authenticated;

  -- =========================================================================
  -- D) submit_fieldops_eod_recon_v1 matrix
  -- =========================================================================
  PERFORM set_config('request.jwt.claim.sub', v_plain_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_plain_driver_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);

  v_resp := api.submit_fieldops_eod_recon_v1(1, 0, 100.00, 100.00, 'synced', v_eod_v1_key, v_route_plain_a);
  RETURN NEXT ok(
    (v_resp->>'ok')::boolean AND v_resp->>'state' = 'clean' AND v_resp->>'route_run_id' = v_route_plain_a::text,
    'submit_fieldops_eod_recon_v1 allows authorized driver on assigned route'
  );

  v_replay := api.submit_fieldops_eod_recon_v1(1, 0, 100.00, 100.00, 'synced', v_eod_v1_key, v_route_plain_a);
  RETURN NEXT ok(
    v_replay->>'state' = 'replayed' AND v_replay->>'decision_log_id' = v_resp->>'decision_log_id',
    'submit_fieldops_eod_recon_v1 replays identically for original actor and payload'
  );

  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v1(1, 0, 100.00, 90.00, %L, %L::uuid, %L::uuid)',
           'synced', v_eod_v1_key, v_route_plain_a),
    '22023', 'submit_fieldops_eod_recon_v1: idempotency key already used for different inputs',
    'submit_fieldops_eod_recon_v1 rejects same-actor replay with altered cash_counted'
  );

  PERFORM set_config('request.jwt.claim.sub', v_money_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_money_driver_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v1(1, 0, 100.00, 100.00, %L, %L::uuid, %L::uuid)',
           'synced', v_eod_v1_key, v_route_a),
    '42501', 'submit_fieldops_eod_recon: idempotency key belongs to another actor',
    'submit_fieldops_eod_recon_v1 rejects another driver reusing an idempotency key'
  );

  PERFORM set_config('request.jwt.claim.sub', v_plain_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_plain_driver_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  v_live_cash := api.resolve_fieldops_eor_v1('driver', jsonb_build_object('route_run_id', v_route_plain_a)) #> '{recon,cash_by_currency}';

  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v2(1, 0, %L::jsonb, %L, %L::uuid, %L::uuid)',
           v_live_cash, 'synced', v_eod_v1_key, v_route_plain_a),
    '22023', 'submit_fieldops_eod_recon_v2: idempotency key already used for different inputs',
    'submit_fieldops_eod_recon_v2 rejects reusing a key created by submit_fieldops_eod_recon_v1'
  );

  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v1(1, 0, 100.00, 100.00, %L, gen_random_uuid(), %L::uuid)',
           'synced', v_route_a),
    '42501', NULL,
    'submit_fieldops_eod_recon_v1 denies another driver route in the same org'
  );

  PERFORM set_config('request.jwt.claim.sub', v_money_driver_b::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_money_driver_b, 'role', 'authenticated', 'organization_id', v_org_b)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v1(1, 0, 100.00, 100.00, %L, gen_random_uuid(), %L::uuid)',
           'synced', v_route_plain_a),
    '42501', NULL,
    'submit_fieldops_eod_recon_v1 denies cross-org route'
  );

  PERFORM set_config('request.jwt.claim.sub', v_loader_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_loader_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v1(1, 0, 100.00, 100.00, %L, gen_random_uuid(), %L::uuid)',
           'synced', v_route_plain_a),
    '42501', NULL,
    'submit_fieldops_eod_recon_v1 denies warehouse operator at same branch who is not the assigned driver'
  );

  PERFORM set_config('request.jwt.claim.sub', v_finance_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_finance_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v1(1, 0, 100.00, 100.00, %L, gen_random_uuid(), %L::uuid)',
           'synced', v_route_finance_a),
    '42501', 'submit_fieldops_eod_recon_v1 requires tasks.complete permission',
    'submit_fieldops_eod_recon_v1 denies finance role lacking tasks.complete even on assigned route'
  );

  PERFORM set_config('request.jwt.claim.sub', v_client_user_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_client_user_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v1(1, 0, 100.00, 100.00, %L, gen_random_uuid(), %L::uuid)',
           'synced', v_route_client_a),
    '42501', 'submit_fieldops_eod_recon_v1 requires organization context',
    'submit_fieldops_eod_recon_v1 denies client-scoped user even with tasks.complete role'
  );

  PERFORM set_config('request.jwt.claim.sub', v_plain_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_plain_driver_a, 'role', 'authenticated', 'organization_id', v_org_b)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v1(1, 0, 100.00, 100.00, %L, gen_random_uuid(), %L::uuid)',
           'synced', v_route_plain_a),
    '42501', 'submit_fieldops_eod_recon_v1 requires organization context',
    'submit_fieldops_eod_recon_v1 denies mismatched JWT organization_id claim'
  );

  -- =========================================================================
  -- E) submit_fieldops_eod_recon_v2 matrix
  -- =========================================================================
  PERFORM set_config('request.jwt.claim.sub', v_plain_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_plain_driver_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);

  v_resp := api.submit_fieldops_eod_recon_v2(1, 0, v_live_cash, 'synced', v_eod_v2_key, v_route_plain_a);
  RETURN NEXT ok(
    (v_resp->>'ok')::boolean AND v_resp->>'state' = 'clean' AND v_resp->>'route_run_id' = v_route_plain_a::text,
    'submit_fieldops_eod_recon_v2 allows authorized driver on assigned route'
  );

  v_replay := api.submit_fieldops_eod_recon_v2(1, 0, v_live_cash, 'synced', v_eod_v2_key, v_route_plain_a);
  RETURN NEXT ok(
    v_replay->>'state' = 'replayed' AND v_replay->>'decision_log_id' = v_resp->>'decision_log_id',
    'submit_fieldops_eod_recon_v2 replays identically for original actor and payload'
  );

  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v2(1, 0, %L::jsonb, %L, %L::uuid, %L::uuid)',
           jsonb_set(v_live_cash, '{0,counted}', '90'), 'synced', v_eod_v2_key, v_route_plain_a),
    '22023', 'submit_fieldops_eod_recon_v2: idempotency key already used for different inputs',
    'submit_fieldops_eod_recon_v2 rejects same-actor replay with altered cash_by_currency'
  );

  PERFORM set_config('request.jwt.claim.sub', v_money_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_money_driver_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v2(1, 0, %L::jsonb, %L, %L::uuid, %L::uuid)',
           v_live_cash, 'synced', v_eod_v2_key, v_route_a),
    '42501', 'submit_fieldops_eod_recon: idempotency key belongs to another actor',
    'submit_fieldops_eod_recon_v2 rejects another driver reusing an idempotency key'
  );

  PERFORM set_config('request.jwt.claim.sub', v_plain_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_plain_driver_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v1(1, 0, 100.00, 100.00, %L, %L::uuid, %L::uuid)',
           'synced', v_eod_v2_key, v_route_plain_a),
    '22023', 'submit_fieldops_eod_recon_v1: idempotency key already used for different inputs',
    'submit_fieldops_eod_recon_v1 rejects reusing a key created by submit_fieldops_eod_recon_v2'
  );

  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v2(1, 0, %L::jsonb, %L, gen_random_uuid(), %L::uuid)',
           v_live_cash, 'synced', v_route_a),
    '42501', NULL,
    'submit_fieldops_eod_recon_v2 denies another driver route in the same org'
  );

  PERFORM set_config('request.jwt.claim.sub', v_money_driver_b::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_money_driver_b, 'role', 'authenticated', 'organization_id', v_org_b)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v2(1, 0, %L::jsonb, %L, gen_random_uuid(), %L::uuid)',
           v_live_cash, 'synced', v_route_plain_a),
    '42501', NULL,
    'submit_fieldops_eod_recon_v2 denies cross-org route'
  );

  PERFORM set_config('request.jwt.claim.sub', v_loader_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_loader_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v2(1, 0, %L::jsonb, %L, gen_random_uuid(), %L::uuid)',
           v_live_cash, 'synced', v_route_plain_a),
    '42501', NULL,
    'submit_fieldops_eod_recon_v2 denies warehouse operator at same branch who is not the assigned driver'
  );

  PERFORM set_config('request.jwt.claim.sub', v_finance_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_finance_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v2(1, 0, %L::jsonb, %L, gen_random_uuid(), %L::uuid)',
           v_live_cash, 'synced', v_route_finance_a),
    '42501', 'submit_fieldops_eod_recon_v2 requires tasks.complete permission',
    'submit_fieldops_eod_recon_v2 denies finance role lacking tasks.complete even on assigned route'
  );

  PERFORM set_config('request.jwt.claim.sub', v_client_user_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_client_user_a, 'role', 'authenticated', 'organization_id', v_org_a)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v2(1, 0, %L::jsonb, %L, gen_random_uuid(), %L::uuid)',
           v_live_cash, 'synced', v_route_client_a),
    '42501', 'submit_fieldops_eod_recon_v2 requires organization context',
    'submit_fieldops_eod_recon_v2 denies client-scoped user even with tasks.complete role'
  );

  PERFORM set_config('request.jwt.claim.sub', v_plain_driver_a::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_plain_driver_a, 'role', 'authenticated', 'organization_id', v_org_b)::text, true);
  RETURN NEXT throws_ok(
    format('SELECT api.submit_fieldops_eod_recon_v2(1, 0, %L::jsonb, %L, gen_random_uuid(), %L::uuid)',
           v_live_cash, 'synced', v_route_plain_a),
    '42501', 'submit_fieldops_eod_recon_v2 requires organization context',
    'submit_fieldops_eod_recon_v2 denies mismatched JWT organization_id claim'
  );

  RESET ROLE;
END;
$$;

SELECT * FROM pg_temp.run_write_access_checks();

SELECT * FROM finish();
ROLLBACK;
