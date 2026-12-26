-- Fleet staff review the papers drivers send from the app, in their own tenant only, and the driver sees the outcome.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(42);

CREATE FUNCTION pg_temp.act_as(p_user uuid, p_role text DEFAULT 'authenticated')
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', COALESCE(p_user::text, ''), true);
  PERFORM set_config('request.jwt.claim.role', p_role, true);
  PERFORM set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object('sub', p_user, 'role', p_role))::text, true);
END;
$$;

CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS other_org, gen_random_uuid() AS client,
  gen_random_uuid() AS ops, gen_random_uuid() AS driver, gen_random_uuid() AS peer, gen_random_uuid() AS outsider,
  gen_random_uuid() AS client_user, NULL::uuid AS old_id, NULL::uuid AS id_doc, NULL::uuid AS license, NULL::uuid AS vehicle, NULL::uuid AS own;
GRANT SELECT, UPDATE ON f TO authenticated;
INSERT INTO public.organizations(id, name, slug)
  SELECT org, 'KYC fixture', 'pgt-kyc-' || org FROM f UNION ALL SELECT other_org, 'Other fixture', 'pgt-kyc-' || other_org FROM f;
INSERT INTO public.clients(id, organization_id, name, slug, sla_tier, status, settings_override)
  SELECT client, org, 'Fixture client', 'pgt-kyc-' || left(client::text, 8), 'standard', 'active', '{}' FROM f;
INSERT INTO public.users(id, organization_id, access_scope_id, email, full_name, user_type, status, access_scope_type)
  SELECT u.id, u.o, u.c, u.id || '@example.test', u.name, u.kind, 'active', u.scope
  FROM f, LATERAL (VALUES (ops, org, NULL::uuid, 'ops_admin', 'tenant', 'Fixture reviewer'), (driver, org, NULL, 'driver', 'tenant', 'Fixture driver'),
    (peer, org, NULL, 'driver', 'tenant', 'Fixture peer'), (outsider, other_org, NULL, 'ops_admin', 'tenant', 'Fixture outsider'),
    (client_user, org, client, 'client_admin', 'client', 'Fixture client user')) u(id, o, c, kind, scope, name);
INSERT INTO public.rbac_user_role_assignments(organization_id, user_id, role_id)
  SELECT u.o, u.id, r.role_id FROM f, LATERAL (VALUES (ops, org, 'ops_admin'), (ops, org, 'fieldops_money_driver'), (driver, org, 'driver'),
    (driver, org, 'fieldops_money_driver'), (peer, org, 'driver'), (outsider, other_org, 'ops_admin')) u(id, o, role),
  LATERAL public.provision_rbac_roles_from_templates_v1(u.o, ARRAY[u.role], NULL) r ON CONFLICT DO NOTHING;
WITH files AS (
  SELECT f.org, x.owner, f.org || '/kyc/' || x.name || '.jpg' AS path, x.meta
  FROM f, LATERAL (VALUES (driver, 'id-old', '{"artifact_kind":"identity","doc_key":"idDoc"}'::jsonb), (driver, 'id-new', '{"artifact_kind":"identity","doc_key":"idDoc"}'),
    (driver, 'license', '{"artifact_kind":"identity","doc_key":"licenseDoc"}'), (driver, 'istimara', '{"artifact_kind":"identity","document_type":"istimara"}'),
    (ops, 'own', '{"artifact_kind":"identity","doc_key":"idDoc"}')) x(owner, name, meta)
), registered AS (
  INSERT INTO public.artifacts(organization_id, storage_bucket, storage_key, mime_type, created_by_user_id, source_system, metadata)
  SELECT org, 'fieldops-evidence', path, 'image/jpeg', owner, 'fieldops_mobile_v2', meta FROM files
)
INSERT INTO storage.objects(bucket_id, name, owner) SELECT 'fieldops-evidence', path, owner FROM files;

SELECT ok(has_function_privilege('authenticated', sig, 'EXECUTE') AND NOT has_function_privilege('anon', sig, 'EXECUTE'), sig || ' is for signed-in callers only')
FROM unnest(ARRAY['api.ui_list_driver_kyc_v1(uuid,integer)', 'api.ui_get_driver_kyc_file_v1(uuid)', 'api.review_driver_kyc_v1(uuid,text,text,date)']) sig;
SELECT ok(NOT has_function_privilege('authenticated', 'public.driver_kyc_submissions_v1(uuid)', 'EXECUTE'), 'the shared reader stays internal');

-- The driver sends papers through the app's own functions.
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(driver) FROM f;
SELECT lives_ok(format('SELECT api.submit_fieldops_kyc_doc_v1(''idDoc'', %L, gen_random_uuid())', org || '/kyc/id-old.jpg'), 'first ID sent') FROM f;
RESET ROLE;
UPDATE public.fieldops_v2_kyc_docs d SET created_at = now() - interval '1 day' FROM f WHERE d.organization_id = f.org;
UPDATE f SET old_id = (SELECT d.id FROM public.fieldops_v2_kyc_docs d WHERE d.organization_id = f.org);
SET LOCAL ROLE authenticated;
SELECT lives_ok(format('SELECT api.submit_fieldops_kyc_doc_v1(%L, %L, gen_random_uuid())', x.k, org || '/kyc/' || x.p || '.jpg'), x.p || ' sent')
FROM f, (VALUES ('idDoc', 'id-new'), ('licenseDoc', 'license')) x(k, p);
SELECT lives_ok(format('SELECT api.submit_fieldops_kyc_vehicle_v1(''FIX-1'', ''FIXTUREVIN0000001'', ''2026'', ''Fixture model'', %L, gen_random_uuid())', org || '/kyc/istimara.jpg'), 'vehicle sent') FROM f;
SELECT pg_temp.act_as(ops) FROM f;
SELECT lives_ok(format('SELECT api.submit_fieldops_kyc_doc_v1(''idDoc'', %L, gen_random_uuid())', org || '/kyc/own.jpg'), 'the reviewer also sends an ID') FROM f;
RESET ROLE;
UPDATE f SET
  id_doc = (SELECT d.id FROM public.fieldops_v2_kyc_docs d WHERE d.user_id = f.driver AND d.doc_key = 'idDoc' AND d.id <> f.old_id),
  license = (SELECT d.id FROM public.fieldops_v2_kyc_docs d WHERE d.user_id = f.driver AND d.doc_key = 'licenseDoc'),
  own = (SELECT d.id FROM public.fieldops_v2_kyc_docs d WHERE d.user_id = f.ops),
  vehicle = (SELECT v.id FROM public.fieldops_v2_vehicles v WHERE v.user_id = f.driver);
SET LOCAL ROLE authenticated;

-- Reading
SELECT is((api.ui_list_driver_kyc_v1()->>'total')::int, 5, 'every paper is listed');
SELECT is((SELECT jsonb_object_agg(i->>'id', i->>'state') FROM f, jsonb_array_elements(api.ui_list_driver_kyc_v1(f.driver)->'items') i),
  (SELECT jsonb_build_object(old_id, 'replaced', id_doc, 'pending', license, 'pending', vehicle, 'pending') FROM f), 'the older ID is replaced and the rest wait');
SELECT is((SELECT i->'vehicle'->>'plate' FROM f, jsonb_array_elements(api.ui_list_driver_kyc_v1(f.driver)->'items') i WHERE i->>'kind' = 'vehicle'), 'FIX-1', 'vehicle details come along');
SELECT ok(position('/kyc/' IN api.ui_list_driver_kyc_v1()::text) = 0, 'the list gives no file path');
SELECT is((SELECT storage_key FROM api.ui_get_driver_kyc_file_v1(f.id_doc)), f.org || '/kyc/id-new.jpg', 'a reviewer can open the file') FROM f;

-- Who is refused
SELECT pg_temp.act_as(u.id) FROM f, LATERAL (VALUES (driver)) u(id);
SELECT throws_ok('SELECT api.ui_list_driver_kyc_v1()', '42501', NULL, 'a driver cannot list papers');
SELECT throws_ok(format('SELECT * FROM api.ui_get_driver_kyc_file_v1(%L)', id_doc), '42501', NULL, 'a driver cannot use the staff file read') FROM f;
SELECT throws_ok(format('SELECT api.review_driver_kyc_v1(%L, ''approve'')', id_doc), '42501', NULL, 'a driver cannot approve') FROM f;
SELECT pg_temp.act_as(client_user) FROM f;
SELECT throws_ok('SELECT api.ui_list_driver_kyc_v1()', '42501', 'driver_kyc_forbidden', 'a client cannot list papers');
SELECT throws_ok(format('SELECT api.review_driver_kyc_v1(%L, ''approve'')', id_doc), '42501', 'driver_kyc_forbidden', 'a client cannot approve') FROM f;
SELECT pg_temp.act_as(outsider) FROM f;
SELECT is((api.ui_list_driver_kyc_v1()->>'total')::int, 0, 'another tenant sees none');
SELECT throws_ok(format('SELECT * FROM api.ui_get_driver_kyc_file_v1(%L)', id_doc), 'P0002', 'driver_kyc_file_not_found', 'nor opens a file') FROM f;
SELECT throws_ok(format('SELECT api.review_driver_kyc_v1(%L, ''approve'')', id_doc), 'P0002', 'driver_kyc_not_found', 'nor approves') FROM f;
SELECT pg_temp.act_as(NULL, 'anon');
SELECT throws_ok('SELECT api.ui_list_driver_kyc_v1()', '42501', 'driver_kyc_forbidden', 'a caller without a user is refused');

-- Reviewing
SELECT pg_temp.act_as(ops) FROM f;
SELECT throws_ok(format('SELECT api.review_driver_kyc_v1(%L, ''maybe'')', id_doc), '22023', 'driver_kyc_decision_invalid', 'an unknown answer is refused') FROM f;
SELECT throws_ok(format('SELECT api.review_driver_kyc_v1(%L, ''refuse'', '' '')', id_doc), '22023', 'driver_kyc_reason_required', 'refusing needs a reason') FROM f;
SELECT throws_ok(format('SELECT api.review_driver_kyc_v1(%L, ''approve'', NULL, CURRENT_DATE)', id_doc), '22023', 'driver_kyc_expiry_invalid', 'an expired paper cannot be approved') FROM f;
SELECT throws_ok(format('SELECT api.review_driver_kyc_v1(%L, ''approve'')', own), '42501', 'driver_kyc_own_papers', 'nobody reviews their own papers') FROM f;
SELECT throws_ok(format('SELECT api.review_driver_kyc_v1(%L, ''approve'')', old_id), '55000', 'driver_kyc_replaced', 'a replaced paper cannot be reviewed') FROM f;
SELECT is(api.review_driver_kyc_v1(id_doc, 'refuse', 'The photo is blurred')->>'state', 'rejected', 'the ID is refused') FROM f;
SELECT is(api.review_driver_kyc_v1(id_doc, 'refuse', 'The photo is blurred')->>'status', 'existing', 'a retry changes nothing') FROM f;
SELECT throws_ok(format('SELECT api.review_driver_kyc_v1(%L, ''approve'')', id_doc), '55000', 'driver_kyc_already_reviewed', 'an answer stands') FROM f;
SELECT is(api.review_driver_kyc_v1(license, 'approve', NULL, CURRENT_DATE + 90)->>'state', 'approved', 'the licence is approved') FROM f;
SELECT is(api.review_driver_kyc_v1(vehicle, 'approve')->>'state', 'approved', 'the vehicle paper is approved') FROM f;
SELECT is((SELECT jsonb_build_array(i->>'state', i->>'reason', i->>'reviewed_by_name') FROM jsonb_array_elements(api.ui_list_driver_kyc_v1(f.driver)->'items') i WHERE i->>'id' = f.id_doc::text),
  '["rejected","The photo is blurred","Fixture reviewer"]'::jsonb, 'the list shows the answer, reason and reviewer') FROM f;

-- What the driver sees
SELECT pg_temp.act_as(driver) FROM f;
SELECT is((SELECT jsonb_build_array(d->>'state', d->>'review_reason') FROM jsonb_array_elements(r->'documents') d WHERE d->>'doc_key' = 'idDoc'),
  '["rejected","The photo is blurred"]'::jsonb, 'the driver sees the refusal and why')
FROM (SELECT api.resolve_fieldops_onboarding_readback_v1('driver', '{}') AS r) x;
SELECT is((SELECT d->>'state' FROM jsonb_array_elements(r->'documents') d WHERE d->>'doc_key' = 'licenseDoc'), 'approved', 'and the approval')
FROM (SELECT api.resolve_fieldops_onboarding_readback_v1('driver', '{}') AS r) x;
SELECT is(api.resolve_fieldops_onboarding_readback_v1('driver', '{}')->'latest_vehicle'->>'state', 'approved', 'and the vehicle paper');
RESET ROLE;

-- Records
SELECT is((SELECT jsonb_agg(jsonb_build_array(d.doc_type, d.status, d.expires_at::date = CURRENT_DATE + 90, d.verified_by_user_id = f.ops, d.artifact_id IS NOT NULL))
  FROM public.driver_documents d WHERE d.user_id = f.driver), '[["driver_license","verified",true,true,true]]'::jsonb, 'only the approved licence becomes a verified document') FROM f;
SELECT is((SELECT array_agg(e.event_type ORDER BY e.event_type) FROM public.driver_compliance_events e WHERE e.user_id = f.driver AND e.actor_system = 'review_driver_kyc_v1'),
  ARRAY['document_rejected', 'document_verified', 'document_verified'], 'each answer leaves one compliance event') FROM f;
SELECT is((SELECT count(*) FROM public.decision_log l WHERE l.organization_id = f.org AND l.decision_category = 'driver_kyc_review'), 3::bigint, 'and one decision') FROM f;

-- Sending the paper again puts it back in the queue.
INSERT INTO public.fieldops_v2_kyc_docs(organization_id, user_id, doc_key, storage_path, status, decision_log_id, created_at)
  SELECT d.organization_id, d.user_id, d.doc_key, d.storage_path, 'uploaded', d.decision_log_id, now() + interval '1 minute' FROM public.fieldops_v2_kyc_docs d, f WHERE d.id = f.id_doc;
SET LOCAL ROLE authenticated;
SELECT pg_temp.act_as(ops) FROM f;
SELECT is((SELECT count(*) FROM jsonb_array_elements(api.ui_list_driver_kyc_v1(f.driver)->'items') i WHERE i->>'state' = 'pending' AND i->>'doc_key' = 'idDoc'), 1::bigint, 'a new photo waits for review') FROM f;
SELECT is((SELECT i->>'state' FROM jsonb_array_elements(api.ui_list_driver_kyc_v1(f.driver)->'items') i WHERE i->>'id' = f.id_doc::text), 'rejected', 'the old refusal stays on record') FROM f;

SELECT * FROM finish();
ROLLBACK;
