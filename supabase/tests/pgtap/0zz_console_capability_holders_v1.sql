-- Who holds the capabilities granted by 20261225190000_console_capability_holders_v1.sql, and what stays closed.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE TEMP TABLE role_capabilities AS
SELECT s.scope_type, s.scope_id, role->>'key' AS role_key, capability
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
 CROSS JOIN LATERAL jsonb_array_elements(sv.value->'roles') role
 CROSS JOIN LATERAL jsonb_array_elements_text(role->'capability_keys') capability
 WHERE s.category = 'access_control_policy';

SELECT is((SELECT array_agg(role_key ORDER BY role_key) FROM role_capabilities WHERE scope_id IS NULL AND capability = 'comms.write'),
  ARRAY['ops_admin'], 'only ops_admin may queue messages to recipients');
SELECT is((SELECT array_agg(role_key ORDER BY role_key) FROM role_capabilities WHERE scope_id IS NULL AND capability = 'marketplace.read'),
  ARRAY['account_manager', 'ops_admin'], 'the marketplace pages open for the two staff roles that already read its lists');
SELECT is((SELECT array_agg(role_key ORDER BY role_key) FROM role_capabilities WHERE scope_id IS NULL AND capability = 'automation_marketplace.review'),
  ARRAY['automation_marketplace_reviewer'], 'deciding a public listing stays out of ops_admin');
SELECT is((SELECT count(*) FROM role_capabilities WHERE capability IN ('marketplace.write', 'settings.write')), 0::bigint,
  'no role was given a capability that no function checks');
SELECT is_empty($$SELECT role_key, capability FROM role_capabilities GROUP BY scope_type, scope_id, role_key, capability HAVING count(*) > 1$$,
  'no role lists a capability twice');
SELECT is_empty($$
  SELECT DISTINCT held.capability FROM role_capabilities held
   WHERE held.scope_id IS NULL AND held.capability <> '*' AND NOT EXISTS (
     SELECT 1 FROM jsonb_array_elements(public.resolve_settings_merged('access_control_policy', 'global', NULL)->'capabilities') known
      WHERE known->>'key' = held.capability)$$, 'every capability a role holds is on the list of known capabilities');
SELECT is_empty($$
  SELECT command->>'key', command->>'capability'
    FROM jsonb_array_elements(public.resolve_settings_merged('ui_command_registry', 'global', NULL)->'commands') command
   WHERE COALESCE(command->>'capability', '') <> ''
     AND command->>'capability' NOT IN (SELECT capability FROM role_capabilities WHERE scope_id IS NULL)$$,
  'every command names a capability some role holds');

CREATE FUNCTION pg_temp.test_holders() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_other_client uuid := gen_random_uuid();
  v_user uuid := gen_random_uuid();
  v_recipient uuid := gen_random_uuid();
  v_other_recipient uuid := gen_random_uuid();
  v_mine uuid := gen_random_uuid();
  v_foreign uuid := gen_random_uuid();
  v_listing uuid := gen_random_uuid();
  v_own_listing uuid := gen_random_uuid();
  v_version uuid := gen_random_uuid();
  v_own_version uuid := gen_random_uuid();
  v_review uuid := gen_random_uuid();
  v_key text;
  v_role text;
  v_tenant_keys constant text[] := ARRAY['automation_marketplace.read', 'automation_marketplace.publish',
    'automation_marketplace.install', 'automation_marketplace.upgrade', 'automation_marketplace.manage_connections'];
BEGIN
  INSERT INTO public.organizations(id, name, slug)
    VALUES (v_org, 'Holders', 'holders-' || v_org), (v_other, 'Holders other', 'holders-' || v_other);
  INSERT INTO public.clients(id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Holders', 'holders-' || v_client, 'active'),
    (v_other_client, v_other, 'Holders other', 'holders-' || v_other_client, 'active');
  INSERT INTO public.recipients(id, organization_id, client_id, name, phone_number) VALUES
    (v_recipient, v_org, v_client, 'Recipient', '+966500000001'),
    (v_other_recipient, v_other, v_other_client, 'Recipient', '+966500000002');
  INSERT INTO public.shipments(id, organization_id, client_id, recipient_id, tracking_number, status, service_type) VALUES
    (v_mine, v_org, v_client, v_recipient, 'HOLDERS-MINE', 'created', 'delivery'),
    (v_foreign, v_other, v_other_client, v_other_recipient, 'HOLDERS-FOREIGN', 'created', 'delivery');
  INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
    VALUES (v_user, v_org, v_user || '@example.test', 'Holders', 'ops_admin', 'active', 'tenant');
  INSERT INTO public.workflow_templates(id, name, scope_type, scope_id) VALUES
    (v_listing, 'Foreign', 'tenant', v_other), (v_own_listing, 'Own', 'tenant', v_org);
  INSERT INTO public.workflow_template_revisions(id, workflow_template_id, organization_id, scope_type, scope_id, revision_no, snapshot, artifact_hash) VALUES
    (v_version, v_listing, v_other, 'tenant', v_other, 1, '{}', 'a'), (v_own_version, v_own_listing, v_org, 'tenant', v_org, 1, '{}', 'b');
  INSERT INTO public.automation_asset_listings(id, organization_id, owner_scope_type, owner_scope_id, asset_kind, title,
      visibility, publication_status) VALUES
    (v_listing, v_other, 'tenant', v_other, 'workflow_template', 'Foreign', 'private', 'submitted'),
    (v_own_listing, v_org, 'tenant', v_org, 'workflow_template', 'Own', 'private', 'submitted');
  INSERT INTO public.automation_asset_listing_versions(id, listing_id, organization_id, asset_kind, listing_version_no,
      visibility, publication_status, source_snapshot_type, source_snapshot_id, artifact_hash) VALUES
    (v_version, v_listing, v_other, 'workflow_template', 1, 'marketplace_public', 'draft', 'workflow_template_revision', v_version, 'a'),
    (v_own_version, v_own_listing, v_org, 'workflow_template', 1, 'marketplace_public', 'submitted', 'workflow_template_revision', v_own_version, 'b');
  INSERT INTO public.automation_asset_reviews(id, listing_version_id, review_status) VALUES (v_review, v_own_version, 'pending');

  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user, 'role', 'authenticated')::text, true);

  SET LOCAL ROLE authenticated;
  FOREACH v_key IN ARRAY v_tenant_keys LOOP
    RETURN NEXT ok(public.user_has_capability_v1(v_key), 'ops_admin holds ' || v_key || ' in the own organization');
  END LOOP;
  RETURN NEXT ok(NOT public.user_has_capability_v1('automation_marketplace.review'), 'ops_admin cannot review listings');
  RETURN NEXT is((SELECT jsonb_agg(item->>'title') FROM jsonb_array_elements(
      public.ui_list_resource_v1('automation_asset_listings')->'items') item
      WHERE item->>'id' IN (v_listing::text, v_own_listing::text)), '["Own"]'::jsonb,
    'ops_admin sees the own private listing and not the one of another organization');
  RETURN NEXT throws_ok(format('SELECT public.automation_asset_submit_review_v1(%L)', v_version), '42501', NULL::text,
    'ops_admin cannot publish for another organization');
  RETURN NEXT throws_ok(format('SELECT public.automation_asset_review_decide_v1(%L, %L)', v_review, 'approved'), '42501', NULL::text,
    'ops_admin cannot decide a review, not even of the own listing');
  RETURN NEXT is(public.enqueue_comms_attempt_v1(jsonb_build_object('shipment_id', v_mine))#>>'{error,code}',
    'comms_operator_initiated_disabled', 'the organization still has to allow messages sent by staff');
  RETURN NEXT throws_ok(format('SELECT public.enqueue_comms_attempt_v1(jsonb_build_object(%L, %L::text))', 'shipment_id', v_foreign),
    '42501', NULL::text, 'ops_admin cannot message about another organization''s shipment');

  FOREACH v_role IN ARRAY ARRAY['account_manager', 'fleet_manager', 'finance_viewer', 'driver', 'client_admin'] LOOP
    SET LOCAL ROLE postgres;
    UPDATE public.users SET user_type = v_role,
      access_scope_type = CASE WHEN v_role = 'client_admin' THEN 'client' ELSE 'tenant' END,
      access_scope_id = CASE WHEN v_role = 'client_admin' THEN v_client END
     WHERE id = v_user;
    SET LOCAL ROLE authenticated;
    FOREACH v_key IN ARRAY v_tenant_keys || 'comms.write'::text LOOP
      RETURN NEXT ok(NOT public.user_has_capability_v1(v_key), v_role || ' does not hold ' || v_key);
    END LOOP;
    RETURN NEXT is(public.user_has_capability_v1('marketplace.read'), v_role = 'account_manager',
      v_role || CASE WHEN v_role = 'account_manager' THEN ' opens' ELSE ' does not open' END || ' the marketplace pages');
    RETURN NEXT throws_ok(format('SELECT public.enqueue_comms_attempt_v1(jsonb_build_object(%L, %L::text))', 'shipment_id', v_mine),
      '42501', NULL::text, v_role || ' cannot queue a message');
  END LOOP;

  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'anon', true);
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  SET LOCAL ROLE anon;
  RETURN NEXT throws_ok(format('SELECT api.enqueue_comms_attempt_v1(jsonb_build_object(%L, %L::text))', 'shipment_id', v_mine),
    '42501', NULL::text, 'anon cannot queue a message');
  SET LOCAL ROLE postgres;
END;
$test$;

SELECT * FROM pg_temp.test_holders();
SELECT * FROM finish();
ROLLBACK;
