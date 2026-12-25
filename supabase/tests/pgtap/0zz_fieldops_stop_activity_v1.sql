-- Stop activity a driver can read: named events with a key and an exact time, no
-- internal decisions, and unchanged access.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgtap;

SELECT plan(7);

DO $$
DECLARE
  v_org_id uuid := '3c73d2d0-1225-4000-8000-000000000001';
  v_user_id uuid := '3c73d2d0-1225-4000-8000-000000000002';
  v_client_id uuid := '3c73d2d0-1225-4000-8000-000000000003';
  v_branch_id uuid := '3c73d2d0-1225-4000-8000-000000000004';
  v_address_id uuid := '3c73d2d0-1225-4000-8000-000000000005';
  v_recipient_id uuid := '3c73d2d0-1225-4000-8000-000000000006';
  v_ship_with_phone uuid := '3c73d2d0-1225-4000-8000-000000000007';
  v_ship_without_phone uuid := '3c73d2d0-1225-4000-8000-000000000008';
  v_ship_with_metadata_phone uuid := '3c73d2d0-1225-4000-8000-00000000000c';
  v_run_id uuid := '3c73d2d0-1225-4000-8000-000000000009';
  v_stop_with_phone uuid := '3c73d2d0-1225-4000-8000-00000000000a';
  v_stop_without_phone uuid := '3c73d2d0-1225-4000-8000-00000000000b';
  v_stop_with_metadata_phone uuid := '3c73d2d0-1225-4000-8000-00000000000d';
BEGIN
  INSERT INTO public.organizations (id, name, slug)
  VALUES (v_org_id, 'Mobile V2 Stop Activity pgTAP', 'mobile-v2-stop-activity-pgtap')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status)
  VALUES (v_user_id, v_org_id, 'mobile-v2-stop-activity-pgtap@example.test', 'Mobile V2 Contact Driver', 'driver', 'active')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.clients (id, organization_id, name, slug)
  VALUES (v_client_id, v_org_id, 'Mobile V2 Stop Activity Client', 'mobile-v2-stop-activity-client')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.branches (id, organization_id, name, code, branch_type, timezone, is_active)
  VALUES (v_branch_id, v_org_id, 'Mobile V2 Stop Activity Branch', 'mobile-v2-stop-activity', 'primary', 'Asia/Riyadh', TRUE)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.addresses (
    id, organization_id, client_id, raw_input, normalized_line1, city, province, country, validation_status
  )
  VALUES (
    v_address_id, v_org_id, v_client_id, 'TEST0000 Olaya Riyadh', 'TEST0000 Olaya Riyadh', 'Riyadh', 'Riyadh', 'SA', 'valid'
  )
  ON CONFLICT DO NOTHING;

  INSERT INTO public.recipients (id, organization_id, client_id, name, phone_number, preferred_language)
  VALUES (v_recipient_id, v_org_id, v_client_id, 'Contact Readback Recipient', '+966550000012', 'ar')
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.shipments (
    id, organization_id, client_id, service_type, tracking_number, box_count,
    priority_score, status, status_updated_at, recipient_id, destination_address_id, service_level,
    metadata
  )
  VALUES
    (v_ship_with_phone, v_org_id, v_client_id, 'delivery', 'MVT-ACTIVITY-PHONE', 1, 90, 'pending', now(), v_recipient_id, v_address_id, 'standard', '{}'::jsonb),
    (v_ship_without_phone, v_org_id, v_client_id, 'delivery', 'MVT-ACTIVITY-NONE', 1, 90, 'pending', now(), NULL, v_address_id, 'standard', '{}'::jsonb),
    (v_ship_with_metadata_phone, v_org_id, v_client_id, 'delivery', 'MVT-ACTIVITY-META', 1, 90, 'pending', now(), NULL, v_address_id, 'standard', jsonb_build_object('customer_phone', '+966555551234'))
  ON CONFLICT DO NOTHING;

  INSERT INTO public.route_runs (id, organization_id, branch_id, driver_user_id, status, planned_date, planned_start_at)
  VALUES (v_run_id, v_org_id, v_branch_id, v_user_id, 'in_progress', CURRENT_DATE, now())
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.route_stops (
    id, organization_id, route_run_id, client_id, shipment_id, stop_kind, sequence_order, planned_window_start_at
  )
  VALUES
    (v_stop_with_phone, v_org_id, v_run_id, v_client_id, v_ship_with_phone, 'delivery', 1, now()),
    (v_stop_without_phone, v_org_id, v_run_id, v_client_id, v_ship_without_phone, 'delivery', 2, now()),
    (v_stop_with_metadata_phone, v_org_id, v_run_id, v_client_id, v_ship_with_metadata_phone, 'delivery', 3, now())
  ON CONFLICT (id) DO NOTHING;

  PERFORM set_config('request.jwt.claim.sub', v_user_id::text, TRUE);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', TRUE);
  PERFORM set_config(
    'request.jwt.claims',
    jsonb_build_object('role', 'authenticated', 'sub', v_user_id::text, 'organization_id', v_org_id::text)::text,
    TRUE
  );
END $$;

INSERT INTO public.organizations (id, name, slug)
VALUES ('3c73d2d0-1225-4000-8000-0000000000f1', 'Mobile V2 Stop Activity Other pgTAP', 'mobile-v2-stop-activity-other')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.decision_log (
  organization_id, decision_category, resource_type, resource_id, decision_point, decision_outcome, decision_reason, timestamp
)
VALUES
  ('3c73d2d0-1225-4000-8000-000000000001', 'fieldops_proof', 'route_stop', '3c73d2d0-1225-4000-8000-00000000000a', 'submit_proof', 'failed', 'recipient_unavailable', now() - interval '3 hours'),
  ('3c73d2d0-1225-4000-8000-000000000001', 'fieldops_proof', 'route_stop', '3c73d2d0-1225-4000-8000-00000000000a', 'reschedule_stop', 'rescheduled', NULL, now() - interval '2 hours'),
  ('3c73d2d0-1225-4000-8000-000000000001', 'comms_scheduling', 'shipment', '3c73d2d0-1225-4000-8000-000000000007', 'pgtap_internal_step', 'enqueued', NULL, now() - interval '1 hour'),
  ('3c73d2d0-1225-4000-8000-0000000000f1', 'fieldops_proof', 'route_stop', '3c73d2d0-1225-4000-8000-00000000000a', 'submit_proof', 'delivered', NULL, now() - interval '1 hour');

-- Each stop read used to add a row here, which pushed the real events out of the last 12.
INSERT INTO public.decision_log (
  organization_id, decision_category, resource_type, resource_id, decision_point, decision_outcome, timestamp
)
SELECT '3c73d2d0-1225-4000-8000-000000000001', 'fieldops_proof', 'route_stop', '3c73d2d0-1225-4000-8000-00000000000a', 'resolve_stop_detail', 'resolved', now() - make_interval(mins => step)
FROM generate_series(1, 15) AS step;

CREATE TEMP TABLE pgtap_stop_activity ON COMMIT DROP AS
SELECT public.resolve_fieldops_stop_detail_v1('3c73d2d0-1225-4000-8000-00000000000a'::uuid, 'driver', '{}'::jsonb)->'timeline' AS timeline;

SELECT is(
  (SELECT string_agg((item->>'key') || ':' || (item->>'outcome'), ',' ORDER BY ord)
   FROM pgtap_stop_activity, jsonb_array_elements(timeline) WITH ORDINALITY AS rows(item, ord)),
  'submit_proof:failed,reschedule_stop:rescheduled',
  'the activity keeps the driver events in time order and leaves out internal decisions, reads and other organizations'
);
SELECT is((SELECT timeline#>>'{0,tone}' FROM pgtap_stop_activity), 'danger', 'a failed delivery keeps the danger tone');
SELECT is((SELECT timeline#>>'{0,label}' FROM pgtap_stop_activity), 'recipient_unavailable', 'the label the prior release reads is kept');
SELECT ok((SELECT (timeline#>>'{0,time}') ~ '^[0-9]{2}:[0-9]{2}$' FROM pgtap_stop_activity), 'the clock text the prior release reads is kept');
SELECT ok(
  (SELECT (timeline#>>'{0,at}')::timestamptz = now() - interval '3 hours' FROM pgtap_stop_activity),
  'the exact time is returned for the display time zone'
);
SELECT is(
  api.resolve_fieldops_stop_detail_v1('3c73d2d0-1225-4000-8000-00000000000a'::uuid, 'driver', '{}'::jsonb)->'timeline',
  (SELECT timeline FROM pgtap_stop_activity),
  'the api function returns the same activity'
);
SELECT ok(
  NOT has_function_privilege('authenticated', 'public.resolve_fieldops_stop_detail_contact_base_v1(uuid,text,jsonb)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.resolve_fieldops_stop_detail_contact_base_v1(uuid,text,jsonb)', 'EXECUTE'),
  'the inner resolver stays closed to app roles'
);

SELECT * FROM finish();

ROLLBACK;
