-- pgTAP: direct table writes stay in the caller's organization. Each refusal is paired with the same write that is allowed.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(20);

CREATE TEMP TABLE dws(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO dws(key) SELECT unnest(ARRAY['org_a', 'org_b', 'client_a', 'client_b', 'sender_a', 'sender_b', 'map_a',
  'ops_a', 'driver_a', 'admin_a', 'user_a', 'platform']);
GRANT SELECT ON dws TO authenticated;
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM dws WHERE key = $1 $$;
CREATE FUNCTION pg_temp.act(text) RETURNS void LANGUAGE sql AS $$
  SELECT set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.i($1), 'role', 'authenticated')::text, true),
         set_config('request.jwt.claim.sub', pg_temp.i($1)::text, true),
         set_config('request.jwt.claim.role', 'authenticated', true);
$$;
-- Runs one write as a signed-in user and answers with the number of rows, or the error code.
CREATE FUNCTION pg_temp.write(p_user text, p_sql text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_rows bigint; v_out text;
BEGIN
  PERFORM pg_temp.act(p_user);
  SET LOCAL ROLE authenticated;
  BEGIN
    EXECUTE p_sql;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_out := v_rows::text;
  EXCEPTION WHEN OTHERS THEN
    v_out := SQLSTATE;
  END;
  RESET ROLE;
  RETURN v_out;
END;
$$;

SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true) AS onboarding \gset
INSERT INTO organizations(id, name, slug) SELECT id, 'Write scope ' || key, 'dws-' || id FROM dws WHERE key LIKE 'org\__';
SELECT set_config('app.organization_onboarding_source', '', true) AS onboarding \gset
INSERT INTO clients(id, organization_id, name, slug, status)
SELECT pg_temp.i(k), pg_temp.i(o), k, 'dws-' || pg_temp.i(k), 'active' FROM (VALUES ('client_a', 'org_a'), ('client_b', 'org_b')) v(k, o);
INSERT INTO senders(id, client_id, name, status)
SELECT pg_temp.i(k), pg_temp.i(c), k, 'active' FROM (VALUES ('sender_a', 'client_a'), ('sender_b', 'client_b')) v(k, c);
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
SELECT pg_temp.i(k), pg_temp.i(o), pg_temp.i(k) || '@example.test', k, t, 'active', s, pg_temp.i(sid)
  FROM (VALUES
    ('ops_a', 'org_a', 'ops_admin', 'tenant', NULL),
    ('driver_a', 'org_a', 'driver', 'tenant', NULL),
    ('admin_a', 'org_a', 'client_admin', 'client', 'client_a'),
    ('user_a', 'org_a', 'sender_user', 'sender', 'sender_a'),
    ('platform', 'org_b', 'super_admin', 'platform', NULL)) v(k, o, t, s, sid);
DO $$ BEGIN
  PERFORM provision_rbac_roles_from_templates_v1(pg_temp.i('org_a'), ARRAY['ops_admin'], pg_temp.i('ops_a'));
END $$;
INSERT INTO rbac_user_role_assignments(organization_id, user_id, role_id, assigned_by_user_id)
SELECT r.organization_id, pg_temp.i('ops_a'), r.id, pg_temp.i('ops_a')
  FROM rbac_roles r WHERE r.organization_id = pg_temp.i('org_a') AND r.key = 'ops_admin'
ON CONFLICT DO NOTHING;
INSERT INTO mapping_configs(id, organization_id, mapping_type, mapping_key, mapping_config)
VALUES (pg_temp.i('map_a'), pg_temp.i('org_a'), 'webhook_inbound', 'dws-' || pg_temp.i('map_a'), '{}');

-- 1. The shared catalog of workflow handlers.
SELECT handler_key AS handler FROM operation_handlers WHERE is_active ORDER BY handler_key LIMIT 1 \gset
SELECT pg_temp.act('ops_a') AS act \gset
SELECT ok(user_has_capability_v1('operation_handlers.write'), 'an organization operator holds operation_handlers.write');
SELECT is(pg_temp.write(k, format('UPDATE api.operation_handlers SET is_active = false WHERE handler_key = %L', :'handler')), '0',
  k || ' cannot switch off a shared handler') FROM unnest(ARRAY['ops_a', 'driver_a', 'admin_a', 'user_a']) k;
SELECT is(pg_temp.write('ops_a', format('UPDATE api.operation_handlers SET config_schema_category = NULL, notes = %L WHERE handler_key = %L', 'x', :'handler')), '0',
  'an organization operator cannot change the settings of a shared handler');
SELECT ok((SELECT is_active FROM operation_handlers WHERE handler_key = :'handler'), 'the handler is still on for every organization');
SELECT is(pg_temp.write('platform', format('UPDATE api.operation_handlers SET is_active = false WHERE handler_key = %L', :'handler')), '1',
  'a platform account changes a shared handler');

-- 2. The interface event log.
SELECT is(pg_temp.write(k, format('INSERT INTO api.ui_event_log(organization_id, user_id, app, event_type) VALUES (%L, %L, %L, %L)',
  pg_temp.i('org_b'), pg_temp.i(k), 'console', 'dws')), '42501', k || ' cannot write an event for another organization')
  FROM unnest(ARRAY['ops_a', 'driver_a', 'admin_a', 'user_a']) k;
SELECT is(pg_temp.write('user_a', format('INSERT INTO api.ui_event_log(organization_id, user_id, app, event_type) VALUES (%L, %L, %L, %L)',
  pg_temp.i('org_a'), pg_temp.i('ops_a'), 'console', 'dws')), '42501', 'nobody writes an event for another person');
SELECT is(pg_temp.write('user_a', format('INSERT INTO api.ui_event_log(organization_id, user_id, app, event_type) VALUES (%L, %L, %L, %L)',
  pg_temp.i('org_a'), pg_temp.i('user_a'), 'console', 'dws')), '1', 'a person writes an event for its own organization');
SELECT is((SELECT count(*) FROM ui_event_log WHERE organization_id = pg_temp.i('org_b')), 0::bigint, 'the other organization has no foreign events');

-- 3. The sender of a webhook source.
CREATE FUNCTION pg_temp.source(p_sender uuid, p_name text) RETURNS text LANGUAGE sql AS $$
  SELECT format('INSERT INTO api.webhook_sources(organization_id, sender_id, source_identifier, name, provider_type, mapping_config_id, auth_token)
    VALUES (%L, %L, %L, %L, %L, %L, %L)', pg_temp.i('org_a'), p_sender, 'dws-' || p_name || pg_temp.i('map_a'), p_name, 'generic', pg_temp.i('map_a'), gen_random_uuid());
$$;
SELECT is(pg_temp.write('ops_a', pg_temp.source(pg_temp.i('sender_b'), 'foreign')), '42501', 'a source cannot name a sender of another organization');
SELECT is(pg_temp.write('ops_a', pg_temp.source(pg_temp.i('sender_a'), 'own')), '1', 'a source names a sender of its own organization');
SELECT is(pg_temp.write('ops_a', pg_temp.source(NULL, 'none')), '1', 'a source may have no sender');
SELECT is(pg_temp.write('ops_a', format('UPDATE api.webhook_sources SET sender_id = %L WHERE organization_id = %L', pg_temp.i('sender_b'), pg_temp.i('org_a'))),
  '42501', 'an existing source cannot move to a sender of another organization');
SELECT is(pg_temp.write('ops_a', format('UPDATE api.webhook_sources SET enabled = false WHERE organization_id = %L', pg_temp.i('org_a'))),
  '2', 'the operator still changes its own sources');

SELECT * FROM finish();
ROLLBACK;
