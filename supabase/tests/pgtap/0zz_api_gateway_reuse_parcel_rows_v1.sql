BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(13);
SELECT public.create_next_partitions();

CREATE TEMP TABLE reuse_fixture AS
SELECT gen_random_uuid() AS organization_id,
       gen_random_uuid() AS client_id,
       gen_random_uuid() AS provider_id,
       gen_random_uuid() AS mapping_id,
       gen_random_uuid() AS source_id,
       gen_random_uuid() AS pack_id,
       gen_random_uuid() AS route_id;

INSERT INTO public.organizations (id, name, slug, timezone, locale, billing_status)
SELECT organization_id, 'Parcel Reuse Test Organization', 'pgtap-parcel-reuse-org', 'UTC', 'en-US', 'active'
FROM reuse_fixture;

INSERT INTO public.clients (id, organization_id, name, slug, sla_tier, status)
SELECT client_id, organization_id, 'Parcel Reuse Test Client', 'pgtap-parcel-reuse-client', 'standard', 'active'
FROM reuse_fixture;

INSERT INTO public.providers (id, organization_id, name, provider_type, metadata)
SELECT provider_id, organization_id, 'pgtap_parcel_reuse_provider', '3pl', jsonb_build_object('base_url', 'https://example.test')
FROM reuse_fixture;

INSERT INTO public.mapping_configs (id, mapping_type, mapping_key, mapping_config, mapping_version)
SELECT mapping_id, 'webhook_inbound', 'pgtap-parcel-reuse::default', '{}'::jsonb, 1
FROM reuse_fixture;

INSERT INTO public.webhook_sources (
  id, organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id
)
SELECT source_id, organization_id, 'pgtap-parcel-reuse-source', 'Parcel Reuse Test Source',
       'api_gateway', gen_random_uuid()::text, mapping_id
FROM reuse_fixture;

INSERT INTO public.api_route_packs (id, name)
SELECT pack_id, 'pgtap-parcel-reuse' FROM reuse_fixture;

INSERT INTO public.api_routes (id, pack_id, route_name, method, path_template, scope_type, scope_id, provider_id, policy)
SELECT route_id, pack_id, 'pgtap-parcel-reuse-create', 'POST', '/test/parcel-reuse', 'client', client_id, provider_id,
       '{
         "postprocess": {
           "enabled": true,
           "mode": "shipment_create_v1",
           "label": { "enabled": false },
           "extract": {
             "box_count_path": "boxes",
             "recipient_phone_path": "phone",
             "provider_tracking_number_path": "tracking"
           }
         }
       }'::jsonb
FROM reuse_fixture;

CREATE FUNCTION pg_temp.submit_parcel_reuse(p_tracking text, p_boxes integer)
RETURNS jsonb
LANGUAGE plpgsql
AS $function$
DECLARE
  fixture reuse_fixture%ROWTYPE;
  request_id uuid;
  correlation_id uuid := gen_random_uuid();
  job public.outbound_calls%ROWTYPE;
  request_body jsonb := jsonb_strip_nulls(jsonb_build_object('phone', '+12025550123', 'boxes', p_boxes));
  response_body jsonb := jsonb_build_object('tracking', p_tracking);
BEGIN
  SELECT * INTO STRICT fixture FROM reuse_fixture;

  INSERT INTO public.api_gateway_requests (
    organization_id, client_id, source_id, route_id, method, path, request_body, correlation_id
  )
  VALUES (
    fixture.organization_id, fixture.client_id, fixture.source_id, fixture.route_id,
    'POST', '/test/parcel-reuse', request_body, correlation_id
  )
  RETURNING id INTO request_id;

  INSERT INTO public.outbound_calls (
    call_type, target_type, target_id, method, url, body, status, response_status_code, response_body, correlation_id, context
  )
  VALUES (
    'provider_api', 'provider', fixture.provider_id, 'POST', 'https://example.test/test/parcel-reuse',
    request_body, 'completed', 200, response_body, correlation_id,
    jsonb_build_object('organization_id', fixture.organization_id, 'api_gateway_request_id', request_id)
  )
  RETURNING * INTO job;

  UPDATE public.api_gateway_requests
  SET outbound_call_id = job.id
  WHERE id = request_id;

  RETURN workflow_handlers.process_api_gateway_outbound_response_v1(job, response_body);
END;
$function$;

CREATE TEMP TABLE reuse_shipments AS
SELECT gen_random_uuid() AS id, tracking, box_count
FROM (VALUES ('PGTAP-REUSE-GROW', 1), ('PGTAP-REUSE-SHRINK', 2), ('PGTAP-REUSE-UNPRINTED', 1))
  AS cases(tracking, box_count);

INSERT INTO public.shipments (id, organization_id, client_id, service_type, tracking_number, status, box_count)
SELECT s.id, f.organization_id, f.client_id, 'delivery', s.tracking, 'pending', s.box_count
FROM reuse_shipments s CROSS JOIN reuse_fixture f;

SELECT public.resolve_label_print_targets_v1(
  (SELECT organization_id FROM reuse_fixture),
  (SELECT jsonb_agg(jsonb_build_object('shipment_id', id))
   FROM reuse_shipments WHERE tracking <> 'PGTAP-REUSE-UNPRINTED')
);

CREATE TEMP VIEW reuse_box_state AS
SELECT s.tracking_number AS tracking,
       s.box_count,
       count(b.id)::integer AS row_count,
       array_agg(b.barcode ORDER BY b.box_number) FILTER (WHERE b.id IS NOT NULL) AS barcodes,
       jsonb_agg(to_jsonb(b) ORDER BY b.box_number) FILTER (WHERE b.id IS NOT NULL) AS box_rows
FROM public.shipments s
JOIN reuse_shipments fixture ON fixture.id = s.id
LEFT JOIN public.shipment_boxes b ON b.shipment_id = s.id
GROUP BY s.tracking_number, s.box_count;

SELECT is((SELECT row_count FROM reuse_box_state WHERE tracking = 'PGTAP-REUSE-GROW'), 1,
  'label preparation materializes one parcel for the growth case');
SELECT is((SELECT row_count FROM reuse_box_state WHERE tracking = 'PGTAP-REUSE-SHRINK'), 2,
  'label preparation materializes two parcels for the decrease case');

CREATE TEMP TABLE grow_result AS
SELECT pg_temp.submit_parcel_reuse('PGTAP-REUSE-GROW', 2) AS result;

SELECT is((SELECT result #>> '{postprocess,operation}' FROM grow_result), 'reused',
  'API Gateway reports tracking-number reuse');
SELECT is((SELECT result #>> '{postprocess,shipment_id}' FROM grow_result),
  (SELECT id::text FROM reuse_shipments WHERE tracking = 'PGTAP-REUSE-GROW'),
  'API Gateway reuses the original shipment');
SELECT is((SELECT box_count FROM reuse_box_state WHERE tracking = 'PGTAP-REUSE-GROW'),
  (SELECT row_count FROM reuse_box_state WHERE tracking = 'PGTAP-REUSE-GROW'),
  'reuse keeps the stored count equal to the materialized parcel count');
SELECT is((SELECT barcodes FROM reuse_box_state WHERE tracking = 'PGTAP-REUSE-GROW'),
  ARRAY['PGTAP-REUSE-GROW:1', 'PGTAP-REUSE-GROW:2'],
  'reuse adds the new parcel with canonical numbering');

SELECT pg_temp.submit_parcel_reuse('PGTAP-REUSE-GROW', 3);
SELECT is((SELECT barcodes FROM reuse_box_state WHERE tracking = 'PGTAP-REUSE-GROW'),
  ARRAY['PGTAP-REUSE-GROW:1', 'PGTAP-REUSE-GROW:2', 'PGTAP-REUSE-GROW:3'],
  'a second increase adds another numbered parcel');

SELECT lives_ok(
  $$SELECT pg_temp.submit_parcel_reuse('PGTAP-REUSE-SHRINK', NULL)$$,
  'reuse without a requested count accepts the existing materialized count'
);

CREATE TEMP TABLE before_decrease AS
SELECT box_rows FROM reuse_box_state WHERE tracking = 'PGTAP-REUSE-SHRINK';

SELECT throws_ok(
  $$SELECT pg_temp.submit_parcel_reuse('PGTAP-REUSE-SHRINK', 1)$$,
  'P0001',
  (SELECT format('shipment_box_count_below_materialized_boxes: shipment %s', id)
   FROM reuse_shipments WHERE tracking = 'PGTAP-REUSE-SHRINK'),
  'reuse refuses to reduce the count below materialized parcels and identifies the shipment'
);
SELECT is((SELECT box_count FROM reuse_box_state WHERE tracking = 'PGTAP-REUSE-SHRINK'), 2,
  'the refused decrease preserves the stored count');
SELECT is((SELECT box_rows FROM reuse_box_state WHERE tracking = 'PGTAP-REUSE-SHRINK'),
  (SELECT box_rows FROM before_decrease), 'the refused decrease preserves each parcel row');

SELECT pg_temp.submit_parcel_reuse('PGTAP-REUSE-UNPRINTED', 2);
SELECT is((SELECT box_count FROM reuse_box_state WHERE tracking = 'PGTAP-REUSE-UNPRINTED'), 2,
  'reuse before labels updates the stored count');
SELECT is((SELECT row_count FROM reuse_box_state WHERE tracking = 'PGTAP-REUSE-UNPRINTED'), 0,
  'reuse before labels does not materialize parcels');

SELECT * FROM finish();

ROLLBACK;
