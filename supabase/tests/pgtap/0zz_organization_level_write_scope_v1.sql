-- pgTAP: a client or sender account changes nothing at the level of its organization, whatever role it was given. Every
-- refusal is paired with the same call by an account of the organization, or at the account's own level.
BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE TEMP TABLE f AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS client, gen_random_uuid() AS sibling, gen_random_uuid() AS sender, gen_random_uuid() AS plugin,
  gen_random_uuid() AS version, gen_random_uuid() AS ops, gen_random_uuid() AS staff, gen_random_uuid() AS client_user, gen_random_uuid() AS sender_user,
  gen_random_uuid() AS rbac_role;
GRANT SELECT ON f TO authenticated;
INSERT INTO organizations (id, name, slug) SELECT org, 'Level test', 'level-' || org FROM f;
INSERT INTO clients (id, organization_id, name, slug, status) SELECT c, org, 'Client', 'level-' || c, 'active' FROM f, unnest(ARRAY[client, sibling]) c;
INSERT INTO senders (id, client_id, name, brand_name, status) SELECT sender, client, 'Sender', 'Sender', 'active' FROM f;
INSERT INTO users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT u.id, org, u.id || '@example.invalid', u.type, u.type, 'active', u.level, u.level_id FROM f, LATERAL (VALUES
  (ops, 'ops_admin', 'tenant', NULL::uuid), (staff, 'super_admin', 'platform', NULL), (client_user, 'client_admin', 'client', client), (sender_user, 'sender_user', 'sender', sender)) AS u(id, type, level, level_id);
INSERT INTO rbac_roles (id, organization_id, key, name) SELECT rbac_role, org, 'level-test', 'Level test' FROM f;
INSERT INTO rbac_role_permissions (organization_id, role_id, permission_id)
SELECT f.org, f.rbac_role, lv.id
  FROM f
  JOIN lookup_values lv ON lv.value = 'agreements.write'
  JOIN lookup_definitions ld ON ld.id = lv.lookup_definition_id AND ld.category = 'rbac_permission';
INSERT INTO rbac_user_role_assignments (organization_id, user_id, role_id)
SELECT org, client_user, rbac_role FROM f;
INSERT INTO integration_plugins (id, organization_id, plugin_key, name) SELECT plugin, org, 'level-' || plugin, 'Plugin' FROM f;
INSERT INTO integration_plugin_versions (id, organization_id, plugin_id, version_no) SELECT version, org, plugin, 1 FROM f;

-- The organization gives both accounts the operator role.
SELECT ok(settings_id IS NOT NULL, 'an access rule of the organization gives a client and a sender account the operator role')
  FROM f, upsert_settings_value_v1('access_control_policy', 'tenant', org, jsonb_build_object('assignments', jsonb_build_object('user_id',
    jsonb_build_object(client_user, jsonb_build_array('ops_admin'), sender_user, jsonb_build_array('ops_admin')))), 1, 'Level test');
CREATE TEMP TABLE policy AS SELECT cached_value AS address_policy, (SELECT cached_value FROM settings WHERE category = 'label_design' AND scope_type = 'global') AS label_design
  FROM settings WHERE category = 'address_policy' AND scope_type = 'global';
GRANT SELECT ON policy TO authenticated;
SELECT ok(settings_id IS NOT NULL, 'the organization has a setting of its own') FROM f, policy, upsert_settings_value_v1('address_policy', 'tenant', org, address_policy, 1, 'Level test');

CREATE FUNCTION pg_temp.act(p_user UUID) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claim.sub', p_user::text, TRUE), set_config('request.jwt.claim.role', 'authenticated', TRUE),
         set_config('request.jwt.claims', jsonb_build_object('sub', p_user, 'role', 'authenticated')::text, TRUE);
$$;
CREATE FUNCTION pg_temp.apply(p_level TEXT, p_id UUID) RETURNS TEXT LANGUAGE sql AS $$
  SELECT api.ui_apply_settings_value_v1('address_policy', p_level, p_id, address_policy, 'Level test')->>'ok' FROM policy;
$$;
CREATE FUNCTION pg_temp.ask(p_level TEXT, p_id UUID) RETURNS TEXT LANGUAGE sql AS $$
  SELECT (r.settings_version_id IS NOT NULL)::text FROM policy, api.request_settings_change_v1('label_design', p_level, p_id, label_design, 'Level test') r;
$$;
CREATE FUNCTION pg_temp.ask_binding(p_level TEXT, p_id UUID) RETURNS TEXT LANGUAGE sql AS $$
  SELECT (r.settings_version_id IS NOT NULL)::text FROM api.request_settings_change_v1('workflow_binding_policy', p_level, p_id, '{"version": 1, "bindings": {}}', 'Level test') r;
$$;
CREATE FUNCTION pg_temp.remove(p_level TEXT, p_id UUID) RETURNS TEXT LANGUAGE sql AS $$
  SELECT api.remove_settings_override_v1(jsonb_build_object('category', 'address_policy', 'scope_type', p_level, 'scope_id', p_id, 'reason', 'Level test'))->>'ok';
$$;
CREATE FUNCTION pg_temp.bootstrap(p_level TEXT, p_id UUID) RETURNS TEXT LANGUAGE sql AS $$
  SELECT api.ui_execute_onboarding_bootstrap_v1(p_level, p_id)->>'ok';
$$;
-- Every settings version of the organization itself, so a change is seen even when a call reports an error late.
CREATE FUNCTION pg_temp.versions() RETURNS INTEGER LANGUAGE sql AS $$ SELECT count(*)::int FROM settings_versions, f WHERE scope_id = org $$;
CREATE FUNCTION pg_temp.granted_caps(p_keys TEXT[], p_level TEXT, p_id UUID) RETURNS TEXT[]
LANGUAGE sql SECURITY DEFINER SET search_path TO public, extensions, pg_temp AS $$
  SELECT public.user_granted_capabilities_v1(p_keys, p_level, p_id);
$$;
CREATE TEMP TABLE before AS SELECT pg_temp.versions() AS n;

CREATE FUNCTION pg_temp.limited(p_who TEXT, p_user UUID, p_level TEXT, p_id UUID) RETURNS SETOF TEXT LANGUAGE plpgsql AS $$
DECLARE v_org UUID; v_call TEXT; v_key TEXT; v_plugin_version UUID;
BEGIN
  SELECT org, version INTO v_org, v_plugin_version FROM f;
  PERFORM pg_temp.act(p_user);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(user_can_write(), FALSE, p_who || ' user_can_write is false at organization level');
  FOREACH v_call IN ARRAY ARRAY['apply', 'ask', 'ask_binding', 'remove', 'bootstrap'] LOOP
    RETURN NEXT throws_ok(format('SELECT pg_temp.%I(''tenant'', %L)', v_call, v_org), '42501', NULL, format('%s cannot %s at the level of the organization', p_who, v_call));
    RETURN NEXT throws_ok(format('SELECT pg_temp.%I(''organization'', %L)', v_call, v_org), '42501', NULL, format('%s: nor under its other name (%s)', p_who, v_call));
  END LOOP;
  RETURN NEXT throws_ok(format('SELECT api.integration_plugin_activate_v1(%L, ''tenant'', %L)', v_plugin_version, v_org), '42501', NULL, p_who || ' cannot switch on a plugin of the organization');
  RETURN NEXT throws_ok(format('SELECT api.plugin_set_binding_v1(%L)', jsonb_build_object('plugin_version_id', v_plugin_version, 'enabled', TRUE, 'scope_type', 'tenant', 'scope_id', v_org)),
    '42501', NULL, p_who || ' cannot change the binding of one');
  RETURN NEXT throws_ok(format($q$INSERT INTO public.integration_plugins (organization_id, plugin_key, name)
    VALUES (%L, %L, 'blocked')$q$, v_org, 'blocked-' || p_who), '42501',
    NULL, p_who || ' cannot insert an organization plugin directly');
  RETURN NEXT throws_ok(format($q$INSERT INTO public.integration_plugin_bindings
    (organization_id, plugin_version_id, binding_type, scope_type, scope_id, enabled)
    VALUES (%L, %L, 'operation_template', 'tenant', %L, TRUE)$q$, v_org, v_plugin_version, v_org), '42501',
    NULL, p_who || ' cannot insert an organization plugin binding directly');
  RETURN NEXT throws_ok(format($q$INSERT INTO public.zones (organization_id, name, slug)
    VALUES (%L, %L, %L)$q$, v_org, 'Blocked ' || p_who, 'blocked-' || replace(p_who, ' ', '-')), '42501',
    NULL, p_who || ' cannot insert an organization zone directly');
  RETURN NEXT throws_ok($q$SELECT api.zone_create_v1('{"name": "Level test", "slug": "level-test"}')$q$, '42501', NULL, p_who || ' cannot add a zone');
  FOREACH v_key IN ARRAY ARRAY['settings.write', 'settings.request', 'system.write', 'integration_plugins.activate', 'zones.write'] LOOP
    RETURN NEXT is(user_has_capability_v1(v_key, 'tenant', v_org), FALSE, format('%s does not have %s there', p_who, v_key));
    RETURN NEXT is((user_capability_eval_v1(v_key, 'tenant', v_org)->>'allowed')::boolean, FALSE, format('%s: the detailed answer for %s agrees', p_who, v_key));
  END LOOP;
  RETURN NEXT is((user_capability_eval_for_user_v1(p_user, 'zones.write', 'tenant', v_org)->>'allowed')::boolean, FALSE,
    p_who || ': target-user evaluation applies the organization level rule');
  RETURN NEXT is(ARRAY(SELECT unnest(pg_temp.granted_caps(ARRAY['settings.write', 'settings.read', 'zones.write'], 'tenant', v_org)) ORDER BY 1),
    ARRAY['settings.read']::text[], p_who || ': granted-capabilities listing excludes organization writes');
  RETURN NEXT is(user_has_permission_v1('agreements.write', v_org), FALSE,
    p_who || ': RBAC organization writes stay out of reach');
  RETURN NEXT is(user_has_resource_capability_v1('zones', 'write', 'tenant', v_org), FALSE, p_who || ': the answer for row rules agrees');
  RETURN NEXT ok(user_has_capability_v1('settings.read', 'tenant', v_org) AND user_has_resource_capability_v1('zones', 'read', 'tenant', v_org),
    p_who || ' still reads what the organization decided');
  RETURN NEXT ok(user_has_capability_v1('system.write', p_level, p_id) AND user_has_capability_v1('settings.request', p_level, p_id), p_who || ' keeps the role at its own level');
  FOREACH v_call IN ARRAY ARRAY['apply', 'ask', 'remove'] LOOP
    RETURN NEXT is(pg_temp.own_call(v_call, p_level, p_id), 'true', format('%s can %s at its own level', p_who, v_call));
  END LOOP;
  RESET ROLE;
END;
$$;
CREATE FUNCTION pg_temp.own_call(p_call TEXT, p_level TEXT, p_id UUID) RETURNS TEXT LANGUAGE plpgsql AS $$
DECLARE v_result TEXT;
BEGIN
  EXECUTE format('SELECT pg_temp.%I(%L, %L)', p_call, p_level, p_id) INTO v_result;
  RETURN v_result;
END;
$$;
SELECT pg_temp.limited('a client account', client_user, 'client', client) FROM f;
SELECT pg_temp.limited('a sender account', sender_user, 'sender', sender) FROM f;
SELECT is(pg_temp.versions(), n, 'no setting of the organization changed') FROM before;

-- One level up is not only the organization.
SELECT pg_temp.act(sender_user) FROM f;
SET LOCAL ROLE authenticated;
SELECT throws_ok(format('SELECT pg_temp.apply(''client'', %L)', client), '42501', NULL, 'a sender account cannot change a setting of its client') FROM f;
SELECT pg_temp.act(client_user) FROM f;
SELECT throws_ok(format('SELECT pg_temp.apply(''client'', %L)', sibling), '42501', NULL, 'a client account cannot change a setting of another client') FROM f;
SELECT is(pg_temp.apply('sender', sender), 'true', 'but it can change one of its own sender') FROM f;
RESET ROLE;

CREATE FUNCTION pg_temp.label_reprint_checks() RETURNS SETOF TEXT LANGUAGE plpgsql AS $$
DECLARE
  v_org UUID;
  v_client UUID;
  v_sibling UUID;
  v_sender UUID;
  v_client_user UUID;
  v_sender_user UUID;
  v_address UUID := gen_random_uuid();
  v_template UUID := gen_random_uuid();
  v_client_shipment UUID := gen_random_uuid();
  v_sender_shipment UUID := gen_random_uuid();
  v_sibling_shipment UUID := gen_random_uuid();
  v_client_box UUID := gen_random_uuid();
  v_sender_box UUID := gen_random_uuid();
  v_sibling_box UUID := gen_random_uuid();
  v_client_label UUID := gen_random_uuid();
  v_sender_label UUID := gen_random_uuid();
  v_sibling_label UUID := gen_random_uuid();
  v_client_artifact UUID := gen_random_uuid();
  v_artifact_source_job UUID := gen_random_uuid();
  v_job UUID;
BEGIN
  SELECT org, client, sibling, sender, client_user, sender_user
    INTO v_org, v_client, v_sibling, v_sender, v_client_user, v_sender_user FROM f;
  INSERT INTO addresses (id, organization_id, client_id, raw_input, city, province, country, validation_status)
  VALUES (v_address, v_org, v_client, 'Level label address', 'Riyadh', 'Riyadh', 'SA', 'pending');
  INSERT INTO label_template_specs (
    id, organization_id, template_key, version, template_scope_type, template_scope_id, renderer_config, asset_refs
  ) VALUES (
    v_template, v_org, 'level-label-template', 1, 'client', v_client,
    jsonb_build_object('page', jsonb_build_object('width_inch', 4, 'height_inch', 6, 'dpi', 203)), '[]'::jsonb
  );
  INSERT INTO shipments (
    id, organization_id, client_id, sender_id, service_type, tracking_number, box_count,
    origin_address_id, destination_address_id, status
  ) VALUES
    (v_client_shipment, v_org, v_client, NULL, 'delivery', 'LV' || upper(substring(v_client_shipment::text, 1, 8)), 1, v_address, v_address, 'pending'),
    (v_sender_shipment, v_org, v_client, v_sender, 'delivery', 'LV' || upper(substring(v_sender_shipment::text, 1, 8)), 1, v_address, v_address, 'pending'),
    (v_sibling_shipment, v_org, v_sibling, NULL, 'delivery', 'LV' || upper(substring(v_sibling_shipment::text, 1, 8)), 1, v_address, v_address, 'pending');
  INSERT INTO shipment_boxes (id, shipment_id, organization_id, client_id, box_number, barcode, created_at) VALUES
    (v_client_box, v_client_shipment, v_org, v_client, 1, 'LV' || upper(substring(v_client_shipment::text, 1, 8)) || ':1', now()),
    (v_sender_box, v_sender_shipment, v_org, v_client, 1, 'LV' || upper(substring(v_sender_shipment::text, 1, 8)) || ':1', now()),
    (v_sibling_box, v_sibling_shipment, v_org, v_sibling, 1, 'LV' || upper(substring(v_sibling_shipment::text, 1, 8)) || ':1', now());
  INSERT INTO labels (
    id, shipment_id, organization_id, client_id, label_type, barcode, barcode_format,
    layout_template_id, file_url, file_size_bytes, generated_at, metadata, renderer_metadata
  ) VALUES
    (v_client_label, v_client_shipment, v_org, v_client, 'shipping', 'LV' || upper(substring(v_client_shipment::text, 1, 8)) || ':1', 'CODE128',
      v_template, v_org || '/labels/level-client.pdf', 100, now(), jsonb_build_object('template', jsonb_build_object(
        'template_id', v_template, 'template_version', 1, 'label_config', jsonb_build_object('max_attempts', 3, 'retry_backoff_seconds', '[]'::jsonb))), '{}'::jsonb),
    (v_sender_label, v_sender_shipment, v_org, v_client, 'shipping', 'LV' || upper(substring(v_sender_shipment::text, 1, 8)) || ':1', 'CODE128',
      v_template, v_org || '/labels/level-sender.pdf', 100, now(), jsonb_build_object('template', jsonb_build_object(
        'template_id', v_template, 'template_version', 1, 'label_config', jsonb_build_object('max_attempts', 3, 'retry_backoff_seconds', '[]'::jsonb))), '{}'::jsonb),
    (v_sibling_label, v_sibling_shipment, v_org, v_sibling, 'shipping', 'LV' || upper(substring(v_sibling_shipment::text, 1, 8)) || ':1', 'CODE128',
      v_template, v_org || '/labels/level-sibling.pdf', 100, now(), jsonb_build_object('template', jsonb_build_object(
        'template_id', v_template, 'template_version', 1, 'label_config', jsonb_build_object('max_attempts', 3, 'retry_backoff_seconds', '[]'::jsonb))), '{}'::jsonb);

  PERFORM pg_temp.act(v_client_user);
  SET LOCAL ROLE authenticated;
  SELECT public.request_label_reprint(v_client_label, 'client own label', NULL, 'pgtap') INTO v_job;
  RETURN NEXT ok(v_job IS NOT NULL, 'a client with labels.reprint can reprint its own shipment label');
  RETURN NEXT throws_ok(
    format('SELECT public.request_label_reprint(%L, ''sibling label'', NULL, ''pgtap'')', v_sibling_label),
    '42501', NULL, 'a client cannot reprint a sibling client label'
  );
  RESET ROLE;
  INSERT INTO label_jobs (
    id, organization_id, client_id, target_type, target_id, target_box_id, label_type, template_id,
    template_version, template_snapshot, status, attempts, max_attempts, scheduled_at, job_purpose,
    idempotency_key, requested_source, retry_state
  ) VALUES (
    v_artifact_source_job, v_org, v_client, 'shipment', v_client_shipment, v_client_box, 'shipping', v_template,
    1, jsonb_build_object('template_id', v_template, 'template_version', 1), 'succeeded', 1, 3, now(),
    'primary', 'level-artifact-source-' || v_artifact_source_job, 'pgtap', '[]'::jsonb
  );
  INSERT INTO label_artifacts (
    id, organization_id, client_id, target_type, target_id, target_box_id, label_type, barcode, barcode_format,
    layout_template_id, file_url, file_size_bytes, source_label_job_id, metadata, renderer_metadata
  ) VALUES (
    v_client_artifact, v_org, v_client, 'shipment', v_client_shipment, v_client_box, 'shipping',
    'LV' || upper(substring(v_client_shipment::text, 1, 8)) || ':1', 'CODE128', v_template,
    v_org || '/labels/level-client-artifact.pdf', 100, v_artifact_source_job, '{}'::jsonb, '{}'::jsonb
  );
  PERFORM pg_temp.act(v_client_user);
  SET LOCAL ROLE authenticated;
  SELECT public.request_label_reprint(v_client_artifact, 'client own artifact', NULL, 'pgtap') INTO v_job;
  RETURN NEXT ok(v_job IS NOT NULL, 'a client with labels.reprint can reprint its own label artifact');
  RESET ROLE;

  PERFORM pg_temp.act(v_sender_user);
  SET LOCAL ROLE authenticated;
  SELECT public.request_label_reprint(v_sender_label, 'sender own label', NULL, 'pgtap') INTO v_job;
  RETURN NEXT ok(v_job IS NOT NULL, 'a sender with labels.reprint can reprint its own shipment label');
  RESET ROLE;
END;
$$;
SELECT * FROM pg_temp.label_reprint_checks();

-- Accounts of the organization and platform staff.
SELECT pg_temp.act(ops) FROM f;
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.own_call(c, 'tenant', org), 'true', 'an operator can still ' || c) FROM f, unnest(ARRAY['apply', 'ask', 'ask_binding', 'remove', 'bootstrap']) c;
SELECT is(pg_temp.apply('client', client), 'true', 'also for a client') FROM f;
SELECT ok(user_has_capability_v1('zones.write', 'tenant', org) AND user_has_capability_v1('integration_plugins.activate', 'tenant', org)
  AND user_has_resource_capability_v1('zones', 'write', 'tenant', org), 'an operator keeps every permission') FROM f;
SELECT lives_ok($$SELECT api.zone_create_v1('{"name": "Level test", "slug": "level-test"}')$$, 'an operator can still add a zone');
RESET ROLE;
SELECT pg_temp.act(staff) FROM f;
SET LOCAL ROLE authenticated;
SELECT is(pg_temp.apply('tenant', org), 'true', 'platform staff can still change a setting of an organization') FROM f;
SELECT is(user_can_write(), TRUE, 'platform staff user_can_write uses global scope') FROM f;
RESET ROLE;
-- Jobs have no user.
SELECT set_config('request.jwt.claims', '', TRUE), set_config('request.jwt.claim.sub', '', TRUE), set_config('request.jwt.claim.role', '', TRUE);
SELECT ok(settings_id IS NOT NULL, 'and so can a job without a user') FROM f, policy, upsert_settings_value_v1('address_policy', 'tenant', org, address_policy, 1, 'Level test');
SELECT is(user_can_write(), FALSE, 'user_can_write is false when auth.uid is null');

-- An account without a level, here one that is no longer active, holds nothing anywhere.
UPDATE users SET status = 'suspended' FROM f WHERE users.id = f.client_user;
SELECT pg_temp.act(client_user) FROM f;
SELECT is(user_has_capability_v1(k, l, CASE l WHEN 'tenant' THEN org ELSE client END), FALSE, 'an account without a level has no ' || k || ' at level ' || l) FROM f, unnest(ARRAY['settings.write', 'settings.read']) k, unnest(ARRAY['tenant', 'client']) l;

-- Every permission name is either a read or counts as a change.
SELECT is_empty($$SELECT DISTINCT c FROM settings s, jsonb_array_elements(s.cached_value->'roles') r, jsonb_array_elements_text(r->'capability_keys') c
  WHERE s.category = 'access_control_policy' AND c ~ '\.(view|list|search|export|preview|print)$'$$, 'no shipped permission reads under another name than .read or .download');
SELECT ok(NOT has_function_privilege(r, fn, 'EXECUTE'), format('%s cannot call %s', r, fn))
  FROM unnest(ARRAY['anon', 'authenticated']) r, unnest(ARRAY['public.capability_level_in_reach_v1(text, text)', 'public.assert_settings_level_v1(text, text, uuid)']) fn;

SELECT * FROM finish();
ROLLBACK;
