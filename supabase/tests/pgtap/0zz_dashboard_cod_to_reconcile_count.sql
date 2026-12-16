BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(10);

SELECT has_function('api', 'ui_cod_to_reconcile_count_v1', ARRAY[]::text[]);
SELECT ok(NOT has_function_privilege('anon', 'api.ui_cod_to_reconcile_count_v1()', 'EXECUTE'),
  'anonymous sessions cannot execute the COD count');

-- Derive the expected actor from the applied migration record, so a re-stamped
-- file name that the registry write does not follow fails here.
SELECT is(
  (SELECT sv.system_actor FROM public.settings_versions AS sv
    WHERE sv.category = 'ui_read_registry'
      AND sv.change_reason = 'Add the COD reconciliation work filter to the existing scoped list'),
  COALESCE(
    (SELECT 'migration:' || migration.version || '_' || migration.name || '.sql'
       FROM supabase_migrations.schema_migrations AS migration
      WHERE migration.name = 'ui_cod_to_reconcile_count_v1'),
    'missing applied migration ui_cod_to_reconcile_count_v1'),
  'the COD registry version names the migration file that wrote it');

CREATE FUNCTION pg_temp.test_dashboard_cod_count()
RETURNS SETOF text
LANGUAGE plpgsql
AS $test$
DECLARE
  own_org UUID := gen_random_uuid();
  own_client UUID := gen_random_uuid();
  other_org UUID := gen_random_uuid();
  other_client UUID := gen_random_uuid();
  finance_user UUID := gen_random_uuid();
  restricted_finance_user UUID := gen_random_uuid();
  dispatcher_user UUID := gen_random_uuid();
  access_policy JSONB;
  policy_version INTEGER;
  reconcile_ids UUID[];
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES
    (own_org, 'COD Count Test Tenant', 'cod-count-' || own_org),
    (other_org, 'Other COD Count Test Tenant', 'cod-count-' || other_org);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (own_client, own_org, 'COD Count Test Client', 'cod-count-' || own_client, 'active'),
    (other_client, other_org, 'Other COD Count Test Client', 'cod-count-' || other_client, 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type) VALUES
    (finance_user, own_org, finance_user || '@example.test', 'COD Count Finance Viewer', 'finance_viewer', 'active', 'tenant'),
    (restricted_finance_user, own_org, restricted_finance_user || '@example.test', 'Restricted Finance Viewer', 'finance_viewer', 'active', 'tenant'),
    (dispatcher_user, own_org, dispatcher_user || '@example.test', 'COD Count Dispatcher', 'ops_admin', 'active', 'tenant');

  -- Model a tenant that lets one finance viewer read the shipment actions
  -- underlying the COD list. The second viewer has the default RLS visibility.
  SELECT policy INTO STRICT access_policy FROM public.resolve_access_control_policy_v1('tenant', own_org, FALSE);
  SELECT version INTO STRICT policy_version FROM public.schema_registry
    WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  access_policy := jsonb_set(access_policy, '{roles}', access_policy->'roles' ||
    '[{"key":"cod_count_test_shipment_reader","capability_keys":["shipments.read"]}]'::jsonb);
  access_policy := jsonb_set(access_policy, '{assignments}', COALESCE(access_policy->'assignments', '{}'::jsonb) ||
    jsonb_build_object('user_id', COALESCE(access_policy#>'{assignments,user_id}', '{}'::jsonb) ||
      jsonb_build_object(finance_user::text, jsonb_build_array('finance_viewer', 'cod_count_test_shipment_reader'),
        restricted_finance_user::text, jsonb_build_array('finance_viewer'),
        dispatcher_user::text, jsonb_build_array('cod_count_test_shipment_reader'))));
  PERFORM public.upsert_settings_value_v1(
    'access_control_policy', 'tenant', own_org, access_policy, policy_version, 'Rollback-only COD count fixture');

  -- Collected and shortfall rows need reconciliation; the pending row and the
  -- other tenant's collected row must stay out of the count and drilldown.
  WITH fixture (label, organization_id, client_id, cod_amount, payment) AS (
    VALUES
      ('COLLECTED', own_org, own_client, 100::numeric,
        '{"outcome":"collected","method":"cash","expected_amount":100,"collected_amount":100,"currency":"SAR"}'::jsonb),
      ('SHORTFALL', own_org, own_client, 100,
        '{"outcome":"collected","method":"cash","expected_amount":100,"collected_amount":90,"variance_amount":10,"discrepancy_kind":"shortfall","currency":"SAR"}'),
      ('PENDING', own_org, own_client, 0,
        '{"outcome":"collected","method":"cash","expected_amount":0,"collected_amount":0,"currency":"SAR"}'),
      ('OTHER', other_org, other_client, 100,
        '{"outcome":"collected","method":"cash","expected_amount":100,"collected_amount":100,"currency":"SAR"}')
  ), shipment_fixture AS (
    INSERT INTO public.shipments (organization_id, client_id, service_type, tracking_number, status, box_count, cod_amount, cod_currency)
    SELECT organization_id, client_id, 'delivery', 'COD-COUNT-' || label || '-' || organization_id, 'delivered', 1, cod_amount, 'SAR'
    FROM fixture
    RETURNING id, organization_id, client_id, tracking_number
  ), action_fixture AS (
    INSERT INTO public.shipment_actions (
      shipment_id, organization_id, client_id, action_type, action_category, canonical_status,
      action_data, timestamp, performed_by_system
    )
    SELECT shipment.id, shipment.organization_id, shipment.client_id, 'status_change', 'operational', 'delivered',
      jsonb_build_object('delivery_completion', jsonb_build_object('payment_collection', fixture.payment)),
      now(), 'pgtap.dashboard_cod_count'
    FROM shipment_fixture AS shipment
    JOIN fixture ON shipment.tracking_number = 'COD-COUNT-' || fixture.label || '-' || fixture.organization_id
    RETURNING id, shipment_id
  )
  SELECT array_agg(action.id ORDER BY action.id) INTO STRICT reconcile_ids
  FROM action_fixture AS action
  JOIN shipment_fixture AS shipment ON shipment.id = action.shipment_id
  WHERE shipment.tracking_number LIKE 'COD-COUNT-COLLECTED-%'
     OR shipment.tracking_number LIKE 'COD-COUNT-SHORTFALL-%';

  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config('request.jwt.claim.sub', finance_user::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', finance_user, 'role', 'authenticated')::text, TRUE);
  SET LOCAL ROLE authenticated;

  RETURN NEXT is(
    (SELECT array_agg(item#>>'{metadata,status}' ORDER BY item#>>'{metadata,status}')
       FROM jsonb_array_elements(api.ui_list_resource_v1('cod_entries', '{}', 10, 0)->'items') AS item
      WHERE (item->>'id')::uuid = ANY (reconcile_ids)),
    ARRAY['collected', 'shortfall'],
    'the finance viewer list shows one collected and one shortfall own-tenant row');
  RETURN NEXT is(
    (SELECT array_agg((item->>'id')::uuid ORDER BY (item->>'id')::uuid)
       FROM jsonb_array_elements(api.ui_list_resource_v1('cod_entries', '{}', 10, 0)->'items') AS item
      WHERE item#>>'{metadata,status}' IN ('collected', 'shortfall')),
    reconcile_ids,
    'the visible list rows needing reconciliation are exactly the collected and shortfall rows');
  RETURN NEXT is(api.ui_cod_to_reconcile_count_v1(), cardinality(reconcile_ids)::bigint,
    'COD count equals the visible collected and shortfall rows');
  RETURN NEXT is(
    (SELECT array_agg((item->>'id')::uuid ORDER BY (item->>'id')::uuid)
       FROM jsonb_array_elements(api.ui_list_resource_v1('cod_entries', '{"needs_reconciliation":true}', 10, 0)->'items') AS item),
    reconcile_ids,
    'the COD drilldown filter returns the same row IDs as the count');
  RETURN NEXT is((api.ui_list_resource_v1('cod_entries', '{}', 10, 0)->>'total')::bigint,
    3::bigint, 'the unfiltered list retains the pending row and excludes the other tenant');

  PERFORM set_config('request.jwt.claim.sub', restricted_finance_user::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', restricted_finance_user, 'role', 'authenticated')::text, TRUE);
  RETURN NEXT is(api.ui_cod_to_reconcile_count_v1(), 0::bigint, 'the same shipment-action RLS applies to a restricted finance viewer');

  PERFORM set_config('request.jwt.claim.sub', dispatcher_user::text, TRUE);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', dispatcher_user, 'role', 'authenticated')::text, TRUE);
  RETURN NEXT throws_ok($$SELECT api.ui_cod_to_reconcile_count_v1()$$, '42501', NULL,
    'a dispatcher without cod.read cannot count COD');
  RESET ROLE;
END;
$test$;

SELECT * FROM pg_temp.test_dashboard_cod_count();
SELECT * FROM finish();
ROLLBACK;
