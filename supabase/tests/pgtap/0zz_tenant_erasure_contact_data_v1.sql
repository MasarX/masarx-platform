-- pgTAP: after an organization is erased, no text or JSON column of the database holds its contact data any more.
-- Two organizations get the same records. The marker of the erased one must be gone, that of the other one must stay as it was.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(28);

CREATE TEMP TABLE tec(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO tec(key) SELECT k || '_' || o FROM unnest(ARRAY['org', 'user', 'client', 'shipment', 'recipient', 'provider', 'template', 'rule', 'trigger',
  'old_trigger', 'old_call', 'shipment_call', 'shared_call', 'connection', 'mapping', 'profile', 'application', 'import', 'plan', 'plugin', 'version']) k, unnest(ARRAY['a', 'b']) o;
INSERT INTO tec(key) VALUES ('shared_shipment');
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM tec WHERE key = $1 $$;
-- Contact data of an organization: a word that nothing else contains, and a phone number that belongs to no country.
CREATE FUNCTION pg_temp.word(o text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'zztec' || o || 'person' $$;
CREATE FUNCTION pg_temp.phone(o text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT CASE o WHEN 'a' THEN '+99977100001' ELSE '+99977200002' END $$;
CREATE FUNCTION pg_temp.contact(o text) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object('to', pg_temp.phone(o), 'recipient', pg_temp.word(o), 'contact', pg_temp.phone(o), 'full_name', pg_temp.word(o),
    'stops', jsonb_build_array(jsonb_build_object('address', pg_temp.word(o), 'body', pg_temp.word(o), 'sequence', 1))) $$;
-- Every text, JSON and text array column of every table that holds the contact data of an organization, with its row count.
CREATE FUNCTION pg_temp.found(o text) RETURNS TABLE(place text, rows bigint) LANGUAGE plpgsql AS $$
DECLARE c record;
BEGIN
  FOR c IN SELECT a.attrelid::regclass AS tab, string_agg(format('CASE WHEN %1$I::text LIKE ANY ($1) THEN %1$L END', a.attname), ', ') AS cols
      FROM pg_attribute a JOIN pg_class k ON k.oid = a.attrelid JOIN pg_namespace n ON n.oid = k.relnamespace JOIN pg_type y ON y.oid = a.atttypid
     WHERE k.relkind IN ('r', 'p') AND NOT k.relispartition AND a.attnum > 0 AND NOT a.attisdropped
       AND n.nspname !~ '^(pg_|information_schema$)' AND (y.typcategory = 'S' OR y.typname IN ('json', 'jsonb', '_text', '_varchar', '_jsonb'))
     GROUP BY 1 LOOP
    RETURN QUERY EXECUTE format('SELECT %L || ''.'' || p, count(*) FROM (SELECT unnest(ARRAY[%s]) AS p FROM %s) x WHERE p IS NOT NULL GROUP BY p', c.tab, c.cols, c.tab)
      USING ARRAY['%' || pg_temp.word(o) || '%', '%' || pg_temp.phone(o) || '%'];
  END LOOP;
END $$;

SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true), set_config('request.jwt.claim.role', 'service_role', true),
  set_config('request.jwt.claim.sub', '', true);
SELECT set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug) SELECT pg_temp.i('org_' || o), 'Erasure ' || o, 'tec-' || pg_temp.i('org_' || o) FROM unnest(ARRAY['a', 'b']) o;
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO auth.users(id, email) SELECT pg_temp.i('user_' || o), pg_temp.word(o) || '@example.test' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT pg_temp.i('user_' || o), pg_temp.i('org_' || o), pg_temp.word(o) || '@example.test', pg_temp.word(o), 'ops_admin', 'active', 'tenant' FROM unnest(ARRAY['a', 'b']) o
ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, full_name = EXCLUDED.full_name, user_type = EXCLUDED.user_type,
  status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;
INSERT INTO clients(id, organization_id, name, slug, status, billing_settings)
SELECT pg_temp.i('client_' || o), pg_temp.i('org_' || o), 'Client', 'tec-' || pg_temp.i('client_' || o), 'active', jsonb_build_object('contact_email', pg_temp.word(o), 'days', 30)
  FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO recipients(id, organization_id, client_id, name, phone_number)
SELECT pg_temp.i('recipient_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.word(o), pg_temp.phone(o) FROM unnest(ARRAY['a', 'b']) o;
-- One shipment of its own, and one whose id both organizations use: the key of a shipment is its id and its client.
INSERT INTO shipments(id, organization_id, client_id, service_type, tracking_number, status, special_instructions)
SELECT pg_temp.i(k), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'delivery', 'TEC-' || o || '-' || left(k, 9) || pg_temp.i('org_' || o), 'delivered', pg_temp.word(o)
  FROM unnest(ARRAY['a', 'b']) o CROSS JOIN LATERAL unnest(ARRAY['shipment_' || o, 'shared_shipment']) k;

-- The provider, the on-call setting with its two versions, and an alert that the worker sends.
INSERT INTO providers(id, organization_id, name, provider_type, enabled, metadata)
SELECT pg_temp.i('provider_' || o), pg_temp.i('org_' || o), 'Erasure provider', 'comms', TRUE, '{"base_url":"https://example.test"}' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO mapping_configs(id, organization_id, mapping_type, mapping_key, mapping_config)
SELECT pg_temp.i('mapping_' || o), pg_temp.i('org_' || o), 'webhook_inbound', 'tec-' || pg_temp.i('org_' || o), '{}' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO operation_templates(id, provider_id, mapping_config_id, operation_name, handler_key, handler_version, call_type, method, url_template, body_template)
SELECT pg_temp.i('template_' || o), pg_temp.i('provider_' || o), pg_temp.i('mapping_' || o), 'alert', 'outbound_http', 'v1', 'comms_whatsapp', 'POST', 'https://example.test/alert', '{"to":"{{to}}","text":"{{message}}"}'
  FROM unnest(ARRAY['a', 'b']) o;
SELECT count(v.*) FROM unnest(ARRAY['a', 'b']) o CROSS JOIN unnest(ARRAY[80, 90]) p CROSS JOIN LATERAL upsert_settings_value_v1('ops_oncall_alerting', 'tenant', pg_temp.i('org_' || o),
  jsonb_build_object('enabled', TRUE, 'min_severity', 'info', 'whatsapp', jsonb_build_object('enabled', TRUE, 'to_phone', pg_temp.phone(o),
    'provider_id', pg_temp.i('provider_' || o), 'operation_name', 'alert', 'priority', p)),
  (SELECT max(version) FROM schema_registry WHERE category = 'ops_oncall_alerting' AND is_active), 'Synthetic on-call contact') v;
INSERT INTO alert_rules(id, organization_id, rule_name, enabled, trigger_source, trigger_conditions, alert_channels)
SELECT pg_temp.i('rule_' || o), pg_temp.i('org_' || o), 'Erasure rule', TRUE, 'synthetic', '{}', '["whatsapp"]' FROM unnest(ARRAY['a', 'b']) o;
UPDATE alert_triggers SET notified_at = now() WHERE notified_at IS NULL;
INSERT INTO alert_triggers(id, organization_id, alert_rule_id, resource_type, resource_id, severity, message, context, notified_at)
SELECT pg_temp.i(k || o), pg_temp.i('org_' || o), pg_temp.i('rule_' || o), 'shipment', pg_temp.i('shipment_' || o), 'critical', pg_temp.word(o), '{}', CASE k WHEN 'old_trigger_' THEN now() END
  FROM unnest(ARRAY['a', 'b']) o, unnest(ARRAY['trigger_', 'old_trigger_']) k;
UPDATE cron_config SET enabled = TRUE, last_run_at = NULL WHERE worker_name = 'alert_dispatch_worker';
SELECT is(run_alert_dispatch_worker() ->> 'items_processed', '2', 'the worker sends the two alerts');
SELECT is((SELECT context ->> 'organization_id' FROM outbound_calls WHERE context ->> 'alert_trigger_id' = pg_temp.i('trigger_a')::text),
  pg_temp.i('org_a')::text, 'the call of an alert names its organization');
SELECT is((SELECT r.context ->> 'organization_id' FROM outbound_calls o JOIN workflow_run_steps s ON s.id = o.workflow_run_step_id JOIN workflow_runs r ON r.id = s.workflow_run_id
    WHERE o.context ->> 'alert_trigger_id' = pg_temp.i('trigger_a')::text), pg_temp.i('org_a')::text, 'and so does its run');

SELECT is((SELECT r.context ->> 'organization_id' FROM outbound_calls o JOIN workflow_run_steps s ON s.id = o.workflow_run_step_id JOIN workflow_runs r ON r.id = s.workflow_run_id
    WHERE o.context ->> 'alert_trigger_id' = pg_temp.i('trigger_b')::text), pg_temp.i('org_b')::text, 'the next alert of the same pass gets its own run');

-- Calls from before that rule, as the worker queued them: they name no organization, only the alert or the shipment. The two
-- alert calls share the run of the first one.
CREATE FUNCTION pg_temp.new_run() RETURNS text LANGUAGE sql VOLATILE AS $$ SELECT set_config('app.workflow_run_id', '', true) || set_config('app.workflow_run_step_id', '', true) $$;
SELECT pg_temp.new_run();
INSERT INTO outbound_calls(id, call_type, target_type, target_id, method, url, body, context)
SELECT pg_temp.i('old_call_' || o), 'comms_whatsapp', 'provider', pg_temp.i('provider_' || o), 'POST', 'https://example.test/alert', pg_temp.contact(o),
    pg_temp.contact(o) || jsonb_build_object('source', 'alert_dispatch_worker', 'alert_trigger_id', pg_temp.i('old_trigger_' || o)) FROM unnest(ARRAY['a', 'b']) o ORDER BY o;
CREATE FUNCTION pg_temp.shipment_call(p_call text, p_shipment text, o text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.new_run();
  INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url, body, context, shipment_id)
  VALUES (pg_temp.i(p_call), 'comms_whatsapp', 'provider', pg_temp.i('provider_' || o), 'POST', 'https://example.test/alert', pg_temp.contact(o), pg_temp.contact(o), pg_temp.i(p_shipment));
END $$;
SELECT pg_temp.shipment_call('shipment_call_a', 'shipment_a', 'a'), pg_temp.shipment_call('shipment_call_b', 'shipment_b', 'b'), pg_temp.shipment_call('shared_call_b', 'shared_shipment', 'b');
SELECT is((SELECT count(DISTINCT r.id)::int FROM outbound_calls o JOIN workflow_run_steps s ON s.id = o.workflow_run_step_id JOIN workflow_runs r ON r.id = s.workflow_run_id
    WHERE o.id IN (pg_temp.i('old_call_a'), pg_temp.i('old_call_b'), pg_temp.i('shipment_call_a'), pg_temp.i('shipment_call_b'), pg_temp.i('shared_call_b'))
      AND workflow_run_organization_v1(r.context, r.workflow_template_id) IS NULL), 4, 'the four runs of the five older calls name no organization');
INSERT INTO comms_attempts(outbound_call_id, provider_id, attempt_number, status, error_message)
SELECT pg_temp.i(k || o), pg_temp.i('provider_' || o), 1, 'failed', 'No route to ' || pg_temp.phone(o) FROM unnest(ARRAY['a', 'b']) o, unnest(ARRAY['old_call_', 'shipment_call_']) k;

-- A connection whose provider was switched off later, and the credentials of the provider.
INSERT INTO integration_connections(id, organization_id, owner_scope_type, owner_scope_id, provider_id, provider_key, name, auth_type, status, secret_storage_mode, verifier_secret_hash, config)
SELECT pg_temp.i('connection_' || o), pg_temp.i('org_' || o), 'tenant', pg_temp.i('org_' || o), pg_temp.i('provider_' || o), 'generic', 'Erasure connection', 'api_key', 'ready', 'hash_only', 'synthetic',
  jsonb_build_object('contact_email', pg_temp.word(o)) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO provider_auth_configs(provider_id, auth_type, credentials, credentials_vault_id)
SELECT pg_temp.i('provider_' || o), 'api_key', jsonb_build_object('user', pg_temp.word(o)), vault.create_secret(pg_temp.word(o), 'test/tec/' || o || pg_temp.i('provider_' || o), 'Rollback-only fixture', NULL)
  FROM unnest(ARRAY['a', 'b']) o;
UPDATE providers SET enabled = FALSE WHERE id IN (pg_temp.i('provider_a'), pg_temp.i('provider_b'));

-- People: their confirmed number, a code sent to it, and the filters they saved.
INSERT INTO user_account_preferences(user_id, phone_number) SELECT pg_temp.i('user_' || o), pg_temp.phone(o) FROM unnest(ARRAY['a', 'b']) o
ON CONFLICT (user_id) DO UPDATE SET phone_number = EXCLUDED.phone_number;
INSERT INTO user_phone_codes(id, organization_id, user_id, phone_number) SELECT gen_random_uuid(), pg_temp.i('org_' || o), pg_temp.i('user_' || o), pg_temp.phone(o) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO ui_saved_views(organization_id, user_id, scope_type, scope_id, list_key, name, config)
SELECT pg_temp.i('org_' || o), pg_temp.i('user_' || o), 'tenant', pg_temp.i('org_' || o), 'shipments', pg_temp.word(o), jsonb_build_object('search', pg_temp.phone(o)) FROM unnest(ARRAY['a', 'b']) o;
-- The audit row of a run that is no longer stored.
INSERT INTO audit_table_changes(organization_id, schema_name, table_name, op, pk, row_old)
SELECT '00000000-0000-0000-0000-000000000000', 'public', 'workflow_runs', 'DELETE', '{}', jsonb_build_object('id', gen_random_uuid(), 'context', pg_temp.contact(o) || jsonb_build_object('organization_id', pg_temp.i('org_' || o)))
  FROM unnest(ARRAY['a', 'b']) o;
SELECT touch_recipient_channel_session(pg_temp.i('recipient_' || o), 'whatsapp', now()) FROM unnest(ARRAY['a', 'b']) o;

-- Records that other flows write. Only their erasure is under test here.
SET LOCAL session_replication_role = replica;
INSERT INTO route_plans(id, organization_id, status, inputs, constraints, solution, metadata)
SELECT pg_temp.i('plan_' || o), pg_temp.i('org_' || o), 'draft', pg_temp.contact(o), pg_temp.contact(o), pg_temp.contact(o), pg_temp.contact(o) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO route_plan_events(route_plan_id, organization_id, event_type, payload, plan_version)
SELECT pg_temp.i('plan_' || o), pg_temp.i('org_' || o), 'created', pg_temp.contact(o), 1 FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO route_runs(organization_id, status, metadata) SELECT pg_temp.i('org_' || o), 'planned', pg_temp.contact(o) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO driver_compliance_events(organization_id, user_id, event_type, payload)
SELECT pg_temp.i('org_' || o), pg_temp.i('user_' || o), 'suspended', pg_temp.contact(o) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO fieldops_v2_vehicles(organization_id, user_id, plate, vin, year, model, istimara_storage_path, status)
SELECT pg_temp.i('org_' || o), pg_temp.i('user_' || o), pg_temp.word(o), pg_temp.word(o), '2020', 'Van', 'synthetic', 'active' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO shipment_boxes(shipment_id, organization_id, client_id, box_number, barcode, contents_description)
SELECT pg_temp.i('shipment_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 1, 'TEC-' || pg_temp.i('shipment_' || o) || ':1', 'Gift for ' || pg_temp.word(o) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO marketplace_participant_requests(id, requested_participant_type_key, approved_organization_id, email, full_name, organization_name)
SELECT pg_temp.i('application_' || o), 'driver', pg_temp.i('org_' || o), pg_temp.word(o) || '@example.test', pg_temp.word(o), 'Erasure' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO driver_application_document_attempts(id, request_id, retry_key, reviewed_at, review_revision, requested_types, manifest, manifest_hash, note, state, cleanup_state)
SELECT gen_random_uuid(), pg_temp.i('application_' || o), gen_random_uuid(), now(), 1, '[]', jsonb_build_array(pg_temp.contact(o)), 'synthetic', pg_temp.word(o), 'settled', 'done' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO marketplace_participant_profiles(id, organization_id, participant_type_key, status, listing_status, compliance_state, display_name, profile, network_metadata)
SELECT pg_temp.i('profile_' || o), pg_temp.i('org_' || o), 'driver', 'active', 'listed', 'approved', pg_temp.word(o), pg_temp.contact(o), pg_temp.contact(o) FROM unnest(ARRAY['a', 'b']) o;
SET LOCAL session_replication_role = origin;
INSERT INTO marketplace_verification_records(participant_profile_id, document_type_key, status, document_ref, evidence)
SELECT pg_temp.i('profile_' || o), 'licence', 'approved', pg_temp.word(o), pg_temp.contact(o) FROM unnest(ARRAY['a', 'b']) o;
SET LOCAL session_replication_role = replica;
INSERT INTO import_jobs(id, organization_id, kind, source, status, submitted_at, error_summary)
SELECT pg_temp.i('import_' || o), pg_temp.i('org_' || o), 'recipients', 'manual', 'completed', now(), pg_temp.contact(o) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO logistics_migration_requests(import_job_id, organization_id, source_id, profile_id, external_batch_id, plugin_id, plugin_version_id, plugin_binding_id, profile_config_sha256, payload_sha256)
SELECT pg_temp.i('import_' || o), pg_temp.i('org_' || o), gen_random_uuid(), gen_random_uuid(), 'batch', pg_temp.i('plugin_' || o), pg_temp.i('version_' || o), gen_random_uuid(), repeat('0', 64), repeat('0', 64) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO integration_plugins(id, organization_id, plugin_key, name) SELECT pg_temp.i('plugin_' || o), pg_temp.i('org_' || o), 'tec', 'Erasure plugin' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO integration_plugin_versions(id, plugin_id, organization_id, version_no, source_type) SELECT pg_temp.i('version_' || o), pg_temp.i('plugin_' || o), pg_temp.i('org_' || o), 1, 'manual' FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO logistics_migration_items(import_job_id, organization_id, item_key, target_type, external_id, status, validation_errors, result_summary)
SELECT pg_temp.i('import_' || o), pg_temp.i('org_' || o), 'row-1', 'recipient', pg_temp.phone(o), 'failed', jsonb_build_array(pg_temp.word(o)), pg_temp.contact(o) FROM unnest(ARRAY['a', 'b']) o;
INSERT INTO integration_plugin_validation_runs(plugin_version_id, organization_id, run_type, status, request_payload, result_payload, error_message)
SELECT pg_temp.i('version_' || o), pg_temp.i('org_' || o), 'sandbox', 'failed', pg_temp.contact(o), pg_temp.contact(o), pg_temp.word(o) FROM unnest(ARRAY['a', 'b']) o;
SET LOCAL session_replication_role = origin;

CREATE TEMP TABLE before_a AS SELECT * FROM pg_temp.found('a');
CREATE TEMP TABLE before_b AS SELECT * FROM pg_temp.found('b');
SELECT cmp_ok((SELECT count(*)::int FROM before_a), '>', 40, 'before the erasure its contact data is in many places');
SELECT is((SELECT count(*)::int FROM unnest(ARRAY['outbound_calls.context', 'workflow_runs.context', 'audit_table_changes.row_new', 'comms_attempts.error_message', 'decision_log.decision_inputs',
    'settings.cached_value', 'settings_versions.value', 'user_account_preferences.phone_number', 'route_plans.solution']) p WHERE p NOT IN (SELECT place FROM before_a)), 0, 'also in the places that this test is about');

SELECT throws_ok(format('SELECT tenant_erase_batch_v1(%L)', pg_temp.i('org_a')), '22023', 'tenant_not_closed', 'an open organization is not erased');
INSERT INTO organization_lifecycle(organization_id, status) SELECT pg_temp.i('org_' || o), 'closed' FROM unnest(ARRAY['a']) o
ON CONFLICT (organization_id) DO UPDATE SET status = 'closed';
CREATE FUNCTION pg_temp.erase(o text, p_batch int) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  FOR n IN 1..40 LOOP IF tenant_erase_batch_v1(pg_temp.i('org_' || o), p_batch) THEN RETURN TRUE; END IF; END LOOP;
  RETURN FALSE;
END $$;
SELECT ok(pg_temp.erase('a', 2), 'the erasure finishes, also with a connection to a disabled provider and two rows at a time');

SELECT is((SELECT string_agg(place || ' (' || rows || ')', ', ' ORDER BY place) FROM pg_temp.found('a')), NULL, 'no text or JSON column of any table holds its contact data');
SELECT is((SELECT string_agg(COALESCE(b.place, f.place) || ' ' || COALESCE(b.rows, 0) || '->' || COALESCE(f.rows, 0), ', ')
    FROM before_b b FULL JOIN pg_temp.found('b') f ON f.place = b.place WHERE b.rows IS DISTINCT FROM f.rows), NULL, 'every place of the other organization is as before');

SELECT is((SELECT count(*)::int FROM outbound_calls WHERE id IN (pg_temp.i('old_call_a'), pg_temp.i('shipment_call_a')) OR context ->> 'alert_trigger_id' = pg_temp.i('trigger_a')::text), 0,
  'its calls are gone, whether they name the organization, the alert or the shipment');
SELECT is((SELECT count(*)::int FROM outbound_calls WHERE id IN (pg_temp.i('old_call_b'), pg_temp.i('shipment_call_b'), pg_temp.i('shared_call_b'))), 3, 'the calls of the other one stay, also for a shipment id that both use');
SELECT is((SELECT count(*)::int FROM workflow_runs WHERE entry_point = 'legacy_bridge' AND context = jsonb_build_object('payload', jsonb_build_object('organization_id', pg_temp.i('org_a')))), 2,
  'the runs of the older calls keep only the organization');
SELECT is((SELECT count(*)::int FROM audit_table_changes WHERE table_name IN ('outbound_calls', 'comms_attempts') AND op = 'DELETE' AND row_old IS NULL AND created_at = now()), 5,
  'their audit rows show the change without its values');
SELECT is((SELECT special_instructions FROM shipments WHERE id = pg_temp.i('shared_shipment') AND organization_id = pg_temp.i('org_a')), NULL, 'a shipment with a shared id is erased in its organization');
SELECT is((SELECT special_instructions FROM shipments WHERE id = pg_temp.i('shared_shipment') AND organization_id = pg_temp.i('org_b')), pg_temp.word('b'), 'and keeps its text in the other one');
SELECT is((SELECT count(*)::int FROM user_account_preferences WHERE user_id = pg_temp.i('user_a')) + (SELECT count(*)::int FROM user_phone_codes WHERE organization_id = pg_temp.i('org_a'))
  + (SELECT count(*)::int FROM ui_saved_views WHERE organization_id = pg_temp.i('org_a')), 0, 'confirmed numbers, codes and saved views are gone');
SELECT is((SELECT solution FROM route_plans WHERE id = pg_temp.i('plan_a')), '{"stops": [{"sequence": 1}]}'::jsonb, 'a route plan keeps its order, without the people');
SELECT is((SELECT billing_settings FROM clients WHERE id = pg_temp.i('client_a')), '{"days": 30}'::jsonb, 'a client keeps its terms, without the contact');
SELECT is((SELECT count(*)::int FROM settings_versions WHERE scope_id = pg_temp.i('org_a') AND category = 'ops_oncall_alerting' AND value = '{}'), 2, 'every version of the on-call setting is empty');
SELECT is((SELECT count(*)::int FROM settings WHERE scope_id = pg_temp.i('org_a') AND category = 'ops_oncall_alerting' AND cached_value = '{}'), 1, 'and so is its current value');
SELECT is((SELECT provider_id::text || config::text FROM integration_connections WHERE id = pg_temp.i('connection_a')), NULL, 'its connection has no provider');
SELECT is((SELECT provider_id FROM integration_connections WHERE id = pg_temp.i('connection_b')), pg_temp.i('provider_b'), 'the other one keeps its own');
SELECT is((SELECT array_agg(v.decrypted_secret ORDER BY p.key) FROM tec p JOIN provider_auth_configs c ON c.provider_id = p.id JOIN vault.decrypted_secrets v ON v.id = c.credentials_vault_id
    WHERE p.key IN ('provider_a', 'provider_b')), ARRAY['erased', pg_temp.word('b')], 'the stored credential of a provider is overwritten, that of the other organization is not');
SELECT is((SELECT credentials FROM provider_auth_configs WHERE provider_id = pg_temp.i('provider_a')), '{}'::jsonb, 'and its readable part is empty');

SELECT is(jsonb_without_personal_data_v1('{"to":"x","recipients":["x"],"support_contacts":{},"text":"x","total":2,"token_count":3,"context":"kept","body_type":"van"}'),
  '{"total":2,"token_count":3,"context":"kept","body_type":"van"}'::jsonb, 'the filter drops recipients, contacts and texts, not other keys');
SELECT ok(tenant_erase_batch_v1(pg_temp.i('org_a')), 'a repeated call has nothing left to do');

SELECT * FROM finish();
ROLLBACK;
