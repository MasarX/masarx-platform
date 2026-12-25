-- pgTAP: a reversed finance event is taken off the staff cash-on-delivery views, and nothing counts twice.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT no_plan();

CREATE TEMP TABLE ids (name text PRIMARY KEY, id uuid NOT NULL DEFAULT gen_random_uuid());
INSERT INTO ids (name) SELECT unnest(ARRAY['org', 'client', 'branch', 'driver', 'ops', 'client_user', 'shipment', 'route', 'stop', 'action']);
CREATE FUNCTION pg_temp.id(p_name text) RETURNS uuid LANGUAGE sql STABLE AS $id$ SELECT id FROM pg_temp.ids WHERE name = p_name $id$;
GRANT SELECT ON ids TO PUBLIC;
INSERT INTO public.organizations (id, name, slug) VALUES (pg_temp.id('org'), 'Reversal tenant', 'rev-' || pg_temp.id('org'));
INSERT INTO public.branches (id, organization_id, code, name) VALUES (pg_temp.id('branch'), pg_temp.id('org'), 'rev', 'Reversal branch');
INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES (pg_temp.id('client'), pg_temp.id('org'), 'Reversal client', 'rev-' || pg_temp.id('client'), 'active');
INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
  (pg_temp.id('ops'), pg_temp.id('org'), pg_temp.id('ops') || '@example.test', 'ops', 'ops_admin', 'active', 'tenant', NULL),
  (pg_temp.id('driver'), pg_temp.id('org'), pg_temp.id('driver') || '@example.test', 'driver', 'driver', 'active', 'tenant', NULL),
  (pg_temp.id('client_user'), pg_temp.id('org'), pg_temp.id('client_user') || '@example.test', 'client', 'client_admin', 'active', 'client', pg_temp.id('client'));
INSERT INTO public.shipments (id, organization_id, client_id, service_type, tracking_number, status, cod_amount, cod_currency, branch_id, driver_user_id)
VALUES (pg_temp.id('shipment'), pg_temp.id('org'), pg_temp.id('client'), 'delivery', 'REVCOD', 'delivered', 100, 'SAR', pg_temp.id('branch'), pg_temp.id('driver'));
INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date)
VALUES (pg_temp.id('route'), pg_temp.id('org'), pg_temp.id('branch'), pg_temp.id('driver'), 'completed', current_date);
INSERT INTO public.route_stops (id, organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order)
VALUES (pg_temp.id('stop'), pg_temp.id('org'), pg_temp.id('route'), pg_temp.id('client'), pg_temp.id('shipment'), 'delivery', 1);
INSERT INTO public.shipment_actions (id, organization_id, client_id, shipment_id, action_type, action_category, action_data, "timestamp", performed_by_user_id)
VALUES (pg_temp.id('action'), pg_temp.id('org'), pg_temp.id('client'), pg_temp.id('shipment'), 'delivery_complete', 'operational',
  jsonb_build_object('route_stop_id', pg_temp.id('stop'), 'delivery_completion', jsonb_build_object('route_stop_id', pg_temp.id('stop'),
    'payment_collection', '{"expected_amount":100,"collected_amount":90,"variance_amount":-10,"currency":"SAR","outcome":"collected"}'::jsonb)), now(), pg_temp.id('driver'));

CREATE FUNCTION pg_temp.act(p_name text) RETURNS void LANGUAGE sql AS $act$
  SELECT set_config('request.jwt.claim.sub', pg_temp.id(p_name)::text, true), set_config('request.jwt.claim.role', 'authenticated', true),
         set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.id(p_name), 'role', 'authenticated')::text, true) $act$;
-- Collected, remitted and difference in the list; collected, remitted and variance in the settlement summary.
CREATE FUNCTION pg_temp.amounts() RETURNS jsonb LANGUAGE sql AS $f$
  SELECT jsonb_build_array(e.metadata->'collected', e.metadata->'remitted', e.metadata->'discrepancy', s->'collected_amount', s->'remitted_amount', s->'variance_amount')
    FROM public.cod_entries e, public.compute_cod_payment_collection_summary_v1(pg_temp.id('org'), pg_temp.id('branch')) s WHERE e.id = pg_temp.id('action') $f$;
CREATE FUNCTION pg_temp.reverse(p_type text) RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE v_id uuid;
BEGIN
  SELECT id INTO STRICT v_id FROM public.finance_events WHERE organization_id = pg_temp.id('org') AND event_type = p_type
     AND NOT metadata ? 'reverses_finance_event_id' AND COALESCE(metadata->>'side', 'to') = 'to';
  RETURN public.ui_reverse_finance_event_v1(jsonb_build_object('finance_event_id', v_id, 'reason', 'Recorded by mistake'));
END $f$;

SELECT pg_temp.act('ops');
SELECT is(pg_temp.amounts(), '[90, 0, -10, 90, 0, -10]'::jsonb, 'the collection as the driver recorded it');
SELECT is(public.ui_adjust_cod_collection_v1(jsonb_build_object('cod_entry_id', pg_temp.id('action'), 'adjustment_amount', 5, 'reason', 'Counted again'))->>'ok', 'true', 'staff correct it');
SELECT is(pg_temp.amounts(), '[95, 0, -5, 95, 0, -5]'::jsonb, 'the correction counts once');
SELECT is(pg_temp.reverse('adjustment')->>'ok', 'true', 'the correction is reversed');
SELECT is(pg_temp.amounts(), '[90, 0, -10, 90, 0, -10]'::jsonb, 'a reversed correction is gone, not doubled');
SELECT is(public.ui_record_cod_remittance_v1(jsonb_build_object('cod_entry_id', pg_temp.id('action'), 'amount', 90, 'reason', 'Handed over'))->>'ok', 'true', 'the driver hands the cash over');
SELECT is(pg_temp.amounts(), '[90, 90, -10, 90, 90, -10]'::jsonb, 'the handover counts once');
SELECT is(pg_temp.reverse('cod_handover')->>'ok', 'true', 'the handover is reversed');
SELECT is(pg_temp.amounts(), '[90, 0, -10, 90, 0, -10]'::jsonb, 'a reversed handover is taken off');
SELECT is(pg_temp.reverse('cod_collected')->>'ok', 'true', 'the collection is reversed');
SELECT is(pg_temp.amounts(), '[0, 0, -100, 0, 0, -100]'::jsonb, 'a reversed collection is taken off');

SELECT pg_temp.act('client_user');
SELECT is((SELECT jsonb_build_array(i->'collected', i->'difference', i->'state') FROM jsonb_array_elements(api.client_cash_list_v1()->'items') i),
  '[0, -100, "difference"]'::jsonb, 'the client sees the same collected amount as staff');
SELECT ok(NOT has_table_privilege('anon', 'public.cod_entries', 'SELECT'), 'anon cannot read the staff view');
SELECT ok(NOT has_function_privilege('anon', 'public.compute_cod_payment_collection_summary_v1(uuid,uuid,text,uuid,timestamptz,timestamptz)', 'EXECUTE'), 'nor run the summary');
SELECT * FROM finish();
ROLLBACK;
