BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(25);

SELECT is(ARRAY(
    SELECT a.attname::text FROM pg_attribute a
    WHERE a.attrelid='public.feedback_events'::regclass AND a.attnum>0 AND NOT a.attisdropped
      AND has_column_privilege('ui_rpc_executor',a.attrelid,a.attnum,'SELECT')
    ORDER BY 1
  ), ARRAY['client_id','organization_id','rating','sender_id','shipment_id','submitted_at'],
  'executor reads only the six feedback columns, excluding comment, metadata and identities');
SELECT ok(NOT has_table_privilege('ui_rpc_executor','public.feedback_events',
    'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
  AND NOT has_any_column_privilege('ui_rpc_executor','public.feedback_events',
    'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION'),
  'executor cannot read the whole feedback ledger, write, or delegate access');
SELECT is(ARRAY(
    SELECT entry->>'column_name' FROM jsonb_array_elements((
      SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key='plan_after')) entry
    WHERE entry->>'object_kind'='relation' AND (entry->>'object_id')::oid='public.feedback_events'::regclass
      AND entry->>'privilege'='SELECT' ORDER BY 1
  ), ARRAY['client_id','organization_id','rating','sender_id','shipment_id','submitted_at'],
  'the sealed executor plan records the six column reads without a table read');
SELECT ok((SELECT p.polcmd='r' AND p.polwithcheck IS NULL AND cardinality(p.polroles)=2
    AND p.polroles @> ARRAY['authenticated'::regrole::oid,'ui_rpc_executor'::regrole::oid]
    FROM pg_policy p WHERE p.polrelid='public.feedback_events'::regclass AND p.polname='feedback_events_select'),
  'only authenticated and the executor share the original SELECT policy');

SELECT ok(to_regclass('public.feedback_shipment_attribution_v1') IS NULL
  AND (SELECT count(*)=3 AND bool_and(COALESCE(c.reloptions @> ARRAY['security_invoker=true'],false))
       FROM pg_class c WHERE c.relkind='v' AND c.oid IN ('public.v_driver_directory'::regclass,
         'public.driver_profile_summary_v1'::regclass,'public.shipment_feedback_read_v1'::regclass)),
  'Fleet and shipment reads use invoker views without a public attribution relation');
SELECT is(ARRAY(
  SELECT DISTINCT a.attname::text FROM pg_rewrite w
  JOIN pg_depend d ON d.classid='pg_rewrite'::regclass AND d.objid=w.oid
    AND d.refclassid='pg_class'::regclass AND d.refobjid='public.feedback_events'::regclass
  JOIN pg_attribute a ON a.attrelid=d.refobjid AND a.attnum=d.refobjsubid
  WHERE w.ev_class='public.v_driver_directory'::regclass ORDER BY 1
), ARRAY['organization_id','rating','shipment_id'],
  'the directory reads ratings under RLS without referencing stored driver identities or comments');
SELECT ok(NOT EXISTS (
  SELECT FROM unnest(ARRAY['anon','authenticated','service_role','ui_rpc_executor']) r(role_name)
  WHERE has_schema_privilege(r.role_name,'feedback_private','USAGE,CREATE')
), 'no request role can resolve or replace the private helpers by name');
SELECT ok((SELECT count(*)=2 AND bool_and(p.prosecdef AND p.pronargs=0
    AND p.proconfig @> ARRAY['search_path=pg_catalog, pg_temp']
    AND NOT has_function_privilege('anon',p.oid,'EXECUTE')
    AND has_function_privilege('ui_rpc_executor',p.oid,'EXECUTE')
    AND has_function_privilege('authenticated',p.oid,'EXECUTE')=(p.proname='rated_shipment_drivers_v1')
    AND has_function_privilege('service_role',p.oid,'EXECUTE')=(p.proname='rated_shipment_drivers_v1'))
  FROM pg_proc p WHERE p.oid IN ('feedback_private.rated_shipment_drivers_v1()'::regprocedure,
    'feedback_private.shipment_feedback_rows_v1()'::regprocedure)),
  'only directory readers need attribution and only the executor needs shipment keys');
SELECT ok((SELECT bool_and(value @> jsonb_build_array(
    jsonb_build_object('object_kind','function','object_id','feedback_private.rated_shipment_drivers_v1()'::regprocedure::oid,
      'privilege','EXECUTE','column_name',NULL),
    jsonb_build_object('object_kind','function','object_id','feedback_private.shipment_feedback_rows_v1()'::regprocedure::oid,
      'privilege','EXECUTE','column_name',NULL))
    AND NOT value @> jsonb_build_array(jsonb_build_object('object_kind','schema',
      'object_id','feedback_private'::regnamespace::oid))) AND count(*)=2
  FROM public.marketplace_review_readback_state_v1 WHERE key IN ('plan_before','plan_after')),
  'both sealed plans bind the helper functions without schema access');

CREATE FUNCTION pg_temp.check_fleet_read_projection() RETURNS SETOF TEXT
LANGUAGE plpgsql AS $fixture$
DECLARE
  v_org UUID := gen_random_uuid();
  v_actor UUID := gen_random_uuid();
  v_driver UUID := gen_random_uuid();
  v_application UUID := gen_random_uuid();
  v_driver_row JSONB;
  v_application_row JSONB;
  v_document JSONB := '{"type":"license","ref":"synthetic-document","issued_at":"2026-01-01","expires_at":"2027-01-01","status":"submitted"}';
BEGIN
  INSERT INTO public.organizations (id, name, slug, billing_status)
  VALUES (v_org, 'Fleet projection fixture', 'fleet-projection-' || v_org, 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status)
  VALUES (v_actor, v_org, 'driver-' || v_actor || '@example.test', 'Synthetic driver', 'driver', 'active');
  INSERT INTO public.driver_profiles (id, organization_id, user_id, driver_code, status, metadata)
  VALUES (v_driver, v_org, v_actor, 'DRIVER-PROJECTION', 'active',
    jsonb_build_object('emergency_contact_name', 'Projection fixture contact', 'undisplayed', TRUE));
  INSERT INTO public.marketplace_participant_requests (
    id, status, requested_participant_type_key, requested_organization_id, email, full_name,
    organization_name, verification_documents, marketing, metadata, decision_metadata
  ) VALUES (
    v_application, 'pending', 'freelancer_driver', v_org, 'applicant-' || v_application || '@example.test',
    'Synthetic applicant', 'Fleet projection fixture', jsonb_build_array(v_document || '{"private_marker":"doc-private"}'),
    '{"utm_source":"synthetic-source","utm_campaign":"synthetic-campaign","private_marker":"marketing-private"}',
    '{"source":"synthetic-intake","private_marker":"application-private"}',
    '{"request_additional_docs":true,"requested_documents":["license",{"private_marker":"decision-private"}],"private_marker":"decision-private"}'
  );

  PERFORM set_config('request.jwt.claims', '{"role":"service_role"}', TRUE);
  PERFORM set_config('request.jwt.claim.role', 'service_role', TRUE);
  v_driver_row := public.ui_get_resource_v1('driver_directory', v_driver);
  v_application_row := public.ui_get_resource_v1('driver_application_directory', v_application);
  RETURN NEXT ok(v_driver_row IS NOT NULL AND NOT (v_driver_row ? 'metadata'),
    'driver directory read excludes raw profile metadata');
  RETURN NEXT is(v_driver_row->>'emergency_contact_name', 'Projection fixture contact',
    'driver directory retains the displayed emergency contact');
  RETURN NEXT ok(v_application_row IS NOT NULL AND NOT (v_application_row ?| ARRAY['metadata','marketing']),
    'driver application read excludes raw metadata and marketing');
  RETURN NEXT is(v_application_row->'verification_documents', jsonb_build_array(v_document),
    'driver application documents contain only the five displayed keys');
  RETURN NEXT is(v_application_row->>'utm_source', 'synthetic-source',
    'driver application retains the displayed UTM source');
  RETURN NEXT is(v_application_row->'decision_metadata',
    '{"request_additional_docs":true,"requested_documents":["license"]}'::jsonb,
    'driver application decision history excludes undisplayed fields and document objects');
END;
$fixture$;

SELECT * FROM pg_temp.check_fleet_read_projection();

-- This membership is local to the rollback fixture. First prove the role
-- switch works so a denied SET ROLE cannot masquerade as a denied query.
GRANT ui_rpc_executor TO postgres WITH INHERIT FALSE, SET TRUE;
SELECT lives_ok($sql$SET LOCAL ROLE ui_rpc_executor;
  SELECT organization_id,client_id,sender_id,shipment_id,rating,submitted_at
  FROM public.feedback_events LIMIT 0;
  RESET ROLE$sql$, 'the executor can select the complete approved projection');
SELECT throws_ok('SET LOCAL ROLE ui_rpc_executor; ' || statement, '42501', NULL,
  'the executor cannot ' || action)
FROM (VALUES
  ('read comments', 'SELECT comment FROM public.feedback_events LIMIT 0'),
  ('read a whole row', 'SELECT * FROM public.feedback_events LIMIT 0'),
  ('read stored driver identities directly', 'SELECT driver_user_id FROM public.feedback_events LIMIT 0'),
  ('list recorded driver mappings directly', 'SELECT * FROM feedback_private.rated_shipment_drivers_v1() LIMIT 0'),
  ('list shipment keys directly', 'SELECT * FROM feedback_private.shipment_feedback_rows_v1() LIMIT 0'),
  ('insert ratings', 'INSERT INTO public.feedback_events (rating) SELECT 4 WHERE FALSE'),
  ('update ratings', 'UPDATE public.feedback_events SET rating=5 WHERE FALSE'),
  ('delete events', 'DELETE FROM public.feedback_events WHERE FALSE'),
  ('invoke the caller-only shipment API', $$SELECT api.ui_list_resource_v1('feedback_events')$$)
) AS probes(action,statement);
SELECT * FROM finish();
ROLLBACK;
