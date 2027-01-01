-- pgTAP: after an organization is erased, no text or JSON column of the database holds its contact data any more.
-- Three organizations get the same records. The marker of the erased one must be gone. Those of the other two, one of them suspended, must
-- stay as they were.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(47);

CREATE TEMP TABLE tec(key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO tec(key) SELECT k || '_' || o FROM unnest(ARRAY['org', 'user', 'client', 'shipment', 'recipient', 'provider', 'template', 'rule', 'trigger',
  'old_trigger', 'old_call', 'shipment_call', 'shared_call', 'connection', 'mapping', 'profile', 'application', 'import', 'plan', 'plugin', 'version',
  'task', 'grant', 'basket', 'visit', 'decision', 'workflow', 'step', 'schedule', 'type', 'source', 'sender', 'client_run', 'pickup', 'signup', 'branch']) k, unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO tec(key) VALUES ('shared_shipment');
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM tec WHERE key = $1 $$;
-- Contact data of an organization: a word that nothing else contains, and a phone number that belongs to no country.
CREATE FUNCTION pg_temp.word(o text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT 'zztec' || o || 'person' $$;
CREATE FUNCTION pg_temp.phone(o text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT CASE o WHEN 'a' THEN '+99977100001' WHEN 'b' THEN '+99977200002' ELSE '+99977300003' END $$;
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
INSERT INTO organizations(id, name, slug) SELECT pg_temp.i('org_' || o), 'Erasure ' || o, 'tec-' || pg_temp.i('org_' || o) FROM unnest(ARRAY['a', 'b', 'c']) o;
SELECT set_config('app.organization_onboarding_source', '', true);
INSERT INTO auth.users(id, email) SELECT pg_temp.i('user_' || o), pg_temp.word(o) || '@example.test' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
SELECT pg_temp.i('user_' || o), pg_temp.i('org_' || o), pg_temp.word(o) || '@example.test', pg_temp.word(o), 'ops_admin', 'active', 'tenant' FROM unnest(ARRAY['a', 'b', 'c']) o
ON CONFLICT (id) DO UPDATE SET organization_id = EXCLUDED.organization_id, full_name = EXCLUDED.full_name, user_type = EXCLUDED.user_type,
  status = EXCLUDED.status, access_scope_type = EXCLUDED.access_scope_type;
INSERT INTO clients(id, organization_id, name, slug, status, billing_settings)
SELECT pg_temp.i('client_' || o), pg_temp.i('org_' || o), 'Client', 'tec-' || pg_temp.i('client_' || o), 'active', jsonb_build_object('contact_email', pg_temp.word(o), 'days', 30)
  FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO recipients(id, organization_id, client_id, name, phone_number)
SELECT pg_temp.i('recipient_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.word(o), pg_temp.phone(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
-- One shipment of its own, and one whose id all three organizations use (from before the rule that a shipment id belongs to one organization).
ALTER TABLE public.shipments DISABLE TRIGGER trg_zz_shipments_keep_id_unique;
INSERT INTO shipments(id, organization_id, client_id, service_type, tracking_number, status, special_instructions)
SELECT pg_temp.i(k), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'delivery', 'TEC-' || o || '-' || left(k, 9) || pg_temp.i('org_' || o), 'delivered', pg_temp.word(o)
  FROM unnest(ARRAY['a', 'b', 'c']) o CROSS JOIN LATERAL unnest(ARRAY['shipment_' || o, 'shared_shipment']) k;
ALTER TABLE public.shipments ENABLE TRIGGER trg_zz_shipments_keep_id_unique;

-- The provider, the on-call setting with its two versions, and an alert that the worker sends.
INSERT INTO providers(id, organization_id, name, provider_type, enabled, metadata)
SELECT pg_temp.i('provider_' || o), pg_temp.i('org_' || o), 'Erasure provider', 'comms', TRUE, '{"base_url":"https://example.test"}' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO mapping_configs(id, organization_id, mapping_type, mapping_key, mapping_config)
SELECT pg_temp.i('mapping_' || o), pg_temp.i('org_' || o), 'webhook_inbound', 'tec-' || pg_temp.i('org_' || o), '{}' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO webhook_sources(id, organization_id, source_identifier, name, provider_type, auth_token, mapping_config_id, rate_limit_per_hour, enabled)
SELECT pg_temp.i('source_' || o), pg_temp.i('org_' || o), 'tec-' || pg_temp.i('source_' || o), 'Erasure source', 'logestechs_3pl', encode(gen_random_bytes(16), 'hex'), pg_temp.i('mapping_' || o), 1000, true FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO operation_templates(id, provider_id, mapping_config_id, operation_name, handler_key, handler_version, call_type, method, url_template, body_template)
SELECT pg_temp.i('template_' || o), pg_temp.i('provider_' || o), pg_temp.i('mapping_' || o), 'alert', 'outbound_http', 'v1', 'comms_whatsapp', 'POST', 'https://example.test/alert', '{"to":"{{to}}","text":"{{message}}"}'
  FROM unnest(ARRAY['a', 'b', 'c']) o;
SELECT count(v.*) FROM unnest(ARRAY['a', 'b', 'c']) o CROSS JOIN unnest(ARRAY[80, 90]) p CROSS JOIN LATERAL upsert_settings_value_v1('ops_oncall_alerting', 'tenant', pg_temp.i('org_' || o),
  jsonb_build_object('enabled', TRUE, 'min_severity', 'info', 'whatsapp', jsonb_build_object('enabled', TRUE, 'to_phone', pg_temp.phone(o),
    'provider_id', pg_temp.i('provider_' || o), 'operation_name', 'alert', 'priority', p)),
  (SELECT max(version) FROM schema_registry WHERE category = 'ops_oncall_alerting' AND is_active), 'Synthetic on-call contact') v;
-- The reason of a change names nobody here, because the audit trail copies it and cannot change. It has its own limit of 90 days.
INSERT INTO senders(id, client_id, name, status) SELECT pg_temp.i('sender_' || o), pg_temp.i('client_' || o), 'Sender', 'active' FROM unnest(ARRAY['a', 'b', 'c']) o;
SELECT count(v.*) FROM unnest(ARRAY['a', 'b', 'c']) o CROSS JOIN unnest(ARRAY['sender', 'source']) l CROSS JOIN unnest(ARRAY[80, 90]) p CROSS JOIN LATERAL upsert_settings_value_v1('ops_oncall_alerting', l, pg_temp.i(l || '_' || o),
  jsonb_build_object('enabled', TRUE, 'min_severity', 'info', 'whatsapp', jsonb_build_object('enabled', TRUE, 'to_phone', pg_temp.phone(o), 'priority', p)),
  (SELECT max(version) FROM schema_registry WHERE category = 'ops_oncall_alerting' AND is_active), 'Synthetic contact below the organization') v;
SELECT count(v.*) FROM unnest(ARRAY['a', 'b', 'c']) o CROSS JOIN LATERAL upsert_settings_value_v1('provider_defaults', 'tenant', pg_temp.i('org_' || o), jsonb_build_object('default_recipient', pg_temp.phone(o), 'messaging_product', 'whatsapp'),
  (SELECT max(version) FROM schema_registry WHERE category = 'provider_defaults' AND is_active), 'Synthetic default') v;
INSERT INTO settings_cache(cache_key, resolved_value, settings_scope_id, settings_scope_hash)
SELECT 'tec:' || l || ':' || pg_temp.i(l || '_' || o), jsonb_build_object('to_phone', pg_temp.phone(o)), pg_temp.i(l || '_' || o), gen_random_uuid() FROM unnest(ARRAY['a', 'b', 'c']) o CROSS JOIN unnest(ARRAY['sender', 'source']) l;
INSERT INTO alert_rules(id, organization_id, rule_name, enabled, trigger_source, trigger_conditions, alert_channels)
SELECT pg_temp.i('rule_' || o), pg_temp.i('org_' || o), 'Erasure rule', TRUE, 'synthetic', '{}', '["whatsapp"]' FROM unnest(ARRAY['a', 'b', 'c']) o;
UPDATE alert_triggers SET notified_at = now() WHERE notified_at IS NULL;
INSERT INTO alert_triggers(id, organization_id, alert_rule_id, resource_type, resource_id, severity, message, context, notified_at)
SELECT pg_temp.i(k || o), pg_temp.i('org_' || o), pg_temp.i('rule_' || o), 'shipment', pg_temp.i('shipment_' || o), 'critical', pg_temp.word(o), '{}', CASE k WHEN 'old_trigger_' THEN now() END
  FROM unnest(ARRAY['a', 'b', 'c']) o, unnest(ARRAY['trigger_', 'old_trigger_']) k;
UPDATE cron_config SET enabled = TRUE, last_run_at = NULL WHERE worker_name = 'alert_dispatch_worker';
SELECT is(run_alert_dispatch_worker() ->> 'items_processed', '3', 'the worker sends the three alerts');
SELECT is((SELECT context ->> 'organization_id' FROM outbound_calls WHERE context ->> 'alert_trigger_id' = pg_temp.i('trigger_a')::text),
  pg_temp.i('org_a')::text, 'the call of an alert names its organization');
SELECT is((SELECT r.context ->> 'organization_id' FROM outbound_calls o JOIN workflow_run_steps s ON s.id = o.workflow_run_step_id JOIN workflow_runs r ON r.id = s.workflow_run_id
    WHERE o.context ->> 'alert_trigger_id' = pg_temp.i('trigger_a')::text), pg_temp.i('org_a')::text, 'and so does its run');

SELECT is((SELECT r.context ->> 'organization_id' FROM outbound_calls o JOIN workflow_run_steps s ON s.id = o.workflow_run_step_id JOIN workflow_runs r ON r.id = s.workflow_run_id
    WHERE o.context ->> 'alert_trigger_id' = pg_temp.i('trigger_b')::text), pg_temp.i('org_b')::text, 'the next alert of the same pass gets its own run');

-- Calls from before that rule, as the worker queued them: they name no organization, only the alert or the shipment. The
-- alert calls share the run of the first one.
CREATE FUNCTION pg_temp.new_run() RETURNS text LANGUAGE sql VOLATILE AS $$ SELECT set_config('app.workflow_run_id', '', true) || set_config('app.workflow_run_step_id', '', true) $$;
SELECT pg_temp.new_run();
INSERT INTO outbound_calls(id, call_type, target_type, target_id, method, url, body, context)
SELECT pg_temp.i('old_call_' || o), 'comms_whatsapp', 'provider', pg_temp.i('provider_' || o), 'POST', 'https://example.test/alert', pg_temp.contact(o),
    pg_temp.contact(o) || jsonb_build_object('source', 'alert_dispatch_worker', 'alert_trigger_id', pg_temp.i('old_trigger_' || o)) FROM unnest(ARRAY['a', 'b', 'c']) o ORDER BY o;
CREATE FUNCTION pg_temp.shipment_call(p_call text, p_shipment text, o text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_temp.new_run();
  INSERT INTO public.outbound_calls(id, call_type, target_type, target_id, method, url, body, context, shipment_id)
  VALUES (pg_temp.i(p_call), 'comms_whatsapp', 'provider', pg_temp.i('provider_' || o), 'POST', 'https://example.test/alert', pg_temp.contact(o), pg_temp.contact(o), pg_temp.i(p_shipment));
END $$;
SELECT pg_temp.shipment_call('shipment_call_a', 'shipment_a', 'a'), pg_temp.shipment_call('shipment_call_b', 'shipment_b', 'b'), pg_temp.shipment_call('shared_call_b', 'shared_shipment', 'b'),
  pg_temp.shipment_call('shipment_call_c', 'shipment_c', 'c');
SELECT is((SELECT count(DISTINCT r.id)::int FROM outbound_calls o JOIN workflow_run_steps s ON s.id = o.workflow_run_step_id JOIN workflow_runs r ON r.id = s.workflow_run_id
    WHERE o.id IN (pg_temp.i('old_call_a'), pg_temp.i('old_call_b'), pg_temp.i('shipment_call_a'), pg_temp.i('shipment_call_b'), pg_temp.i('shared_call_b'))
      AND workflow_run_organization_v1(r.context, r.workflow_template_id) IS NULL), 4, 'the four runs of the five older calls name no organization');
INSERT INTO comms_attempts(outbound_call_id, provider_id, attempt_number, status, error_message)
SELECT pg_temp.i(k || o), pg_temp.i('provider_' || o), 1, 'failed', 'No route to ' || pg_temp.phone(o) FROM unnest(ARRAY['a', 'b', 'c']) o, unnest(ARRAY['old_call_', 'shipment_call_']) k;

-- A connection whose provider was switched off later, and the credentials of the provider.
INSERT INTO integration_connections(id, organization_id, owner_scope_type, owner_scope_id, provider_id, provider_key, name, auth_type, status, secret_storage_mode, verifier_secret_hash, config)
SELECT pg_temp.i('connection_' || o), pg_temp.i('org_' || o), 'tenant', pg_temp.i('org_' || o), pg_temp.i('provider_' || o), 'generic', 'Erasure connection', 'api_key', 'ready', 'hash_only', 'synthetic',
  jsonb_build_object('contact_email', pg_temp.word(o)) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO provider_auth_configs(provider_id, auth_type, credentials, credentials_vault_id)
SELECT pg_temp.i('provider_' || o), 'api_key', jsonb_build_object('user', pg_temp.word(o)), vault.create_secret(pg_temp.word(o), 'test/tec/' || o || pg_temp.i('provider_' || o), 'Rollback-only fixture', NULL)
  FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO provider_health_logs(organization_id, provider_id, status, error_message, metadata)
SELECT CASE k WHEN 1 THEN pg_temp.i('org_' || o) END, pg_temp.i('provider_' || o), 'unhealthy', pg_temp.word(o), jsonb_build_object('phone', pg_temp.phone(o), 'http_status', 503)
  FROM unnest(ARRAY['a', 'b', 'c']) o, generate_series(1, 2) k;
UPDATE providers SET enabled = FALSE WHERE id IN (pg_temp.i('provider_a'), pg_temp.i('provider_b'));

-- People: their confirmed number, a code sent to it, and the filters they saved.
INSERT INTO user_account_preferences(user_id, phone_number) SELECT pg_temp.i('user_' || o), pg_temp.phone(o) FROM unnest(ARRAY['a', 'b', 'c']) o
ON CONFLICT (user_id) DO UPDATE SET phone_number = EXCLUDED.phone_number;
INSERT INTO user_phone_codes(id, organization_id, user_id, phone_number) SELECT gen_random_uuid(), pg_temp.i('org_' || o), pg_temp.i('user_' || o), pg_temp.phone(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO ui_saved_views(organization_id, user_id, scope_type, scope_id, list_key, name, config)
SELECT pg_temp.i('org_' || o), pg_temp.i('user_' || o), 'tenant', pg_temp.i('org_' || o), 'shipments', pg_temp.word(o), jsonb_build_object('search', pg_temp.phone(o)) FROM unnest(ARRAY['a', 'b', 'c']) o;
-- The audit row of a run that is no longer stored.
INSERT INTO audit_table_changes(organization_id, schema_name, table_name, op, pk, row_old)
SELECT '00000000-0000-0000-0000-000000000000', 'public', 'workflow_runs', 'DELETE', '{}', jsonb_build_object('id', gen_random_uuid(), 'context', pg_temp.contact(o) || jsonb_build_object('organization_id', pg_temp.i('org_' || o)))
  FROM unnest(ARRAY['a', 'b', 'c']) o;
SELECT touch_recipient_channel_session(pg_temp.i('recipient_' || o), 'whatsapp', now()) FROM unnest(ARRAY['a', 'b', 'c']) o;

-- Records that other flows write. Only their erasure is under test here.
SET LOCAL session_replication_role = replica;
INSERT INTO route_plans(id, organization_id, status, inputs, constraints, solution, metadata)
SELECT pg_temp.i('plan_' || o), pg_temp.i('org_' || o), 'draft', pg_temp.contact(o), pg_temp.contact(o), pg_temp.contact(o), pg_temp.contact(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO route_plan_events(route_plan_id, organization_id, event_type, payload, plan_version)
SELECT pg_temp.i('plan_' || o), pg_temp.i('org_' || o), 'created', pg_temp.contact(o), 1 FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO route_runs(organization_id, status, metadata) SELECT pg_temp.i('org_' || o), 'planned', pg_temp.contact(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO driver_compliance_events(organization_id, user_id, event_type, payload)
SELECT pg_temp.i('org_' || o), pg_temp.i('user_' || o), 'suspended', pg_temp.contact(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO fieldops_v2_vehicles(organization_id, user_id, plate, vin, year, model, istimara_storage_path, status)
SELECT pg_temp.i('org_' || o), pg_temp.i('user_' || o), pg_temp.word(o), pg_temp.word(o), '2020', 'Van', 'synthetic', 'active' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO shipment_boxes(shipment_id, organization_id, client_id, box_number, barcode, contents_description)
SELECT pg_temp.i('shipment_' || o), pg_temp.i('org_' || o), pg_temp.i('client_' || o), 1, 'TEC-' || pg_temp.i('shipment_' || o) || ':1', 'Gift for ' || pg_temp.word(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO marketplace_participant_requests(id, requested_participant_type_key, approved_organization_id, email, full_name, organization_name)
SELECT pg_temp.i('application_' || o), 'driver', pg_temp.i('org_' || o), pg_temp.word(o) || '@example.test', pg_temp.word(o), 'Erasure' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO driver_application_document_attempts(id, request_id, retry_key, reviewed_at, review_revision, requested_types, manifest, manifest_hash, note, state, cleanup_state)
SELECT gen_random_uuid(), pg_temp.i('application_' || o), gen_random_uuid(), now(), 1, '[]', jsonb_build_array(pg_temp.contact(o)), 'synthetic', pg_temp.word(o), 'settled', 'done' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO marketplace_participant_profiles(id, organization_id, participant_type_key, status, listing_status, compliance_state, display_name, profile, network_metadata)
SELECT pg_temp.i('profile_' || o), pg_temp.i('org_' || o), 'driver', 'active', 'listed', 'approved', pg_temp.word(o), pg_temp.contact(o), pg_temp.contact(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
SET LOCAL session_replication_role = origin;
INSERT INTO marketplace_verification_records(participant_profile_id, document_type_key, status, document_ref, evidence)
SELECT pg_temp.i('profile_' || o), 'licence', 'approved', pg_temp.word(o), pg_temp.contact(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
SET LOCAL session_replication_role = replica;
INSERT INTO import_jobs(id, organization_id, kind, source, status, submitted_at, error_summary)
SELECT pg_temp.i('import_' || o), pg_temp.i('org_' || o), 'recipients', 'manual', 'completed', now(), pg_temp.contact(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO logistics_migration_requests(import_job_id, organization_id, source_id, profile_id, external_batch_id, plugin_id, plugin_version_id, plugin_binding_id, profile_config_sha256, payload_sha256)
SELECT pg_temp.i('import_' || o), pg_temp.i('org_' || o), gen_random_uuid(), gen_random_uuid(), 'batch', pg_temp.i('plugin_' || o), pg_temp.i('version_' || o), gen_random_uuid(), repeat('0', 64), repeat('0', 64) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO integration_plugins(id, organization_id, plugin_key, name) SELECT pg_temp.i('plugin_' || o), pg_temp.i('org_' || o), 'tec', 'Erasure plugin' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO integration_plugin_versions(id, plugin_id, organization_id, version_no, source_type) SELECT pg_temp.i('version_' || o), pg_temp.i('plugin_' || o), pg_temp.i('org_' || o), 1, 'manual' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO logistics_migration_items(import_job_id, organization_id, item_key, target_type, external_id, status, validation_errors, result_summary)
SELECT pg_temp.i('import_' || o), pg_temp.i('org_' || o), 'row-1', 'recipient', pg_temp.phone(o), 'failed', jsonb_build_array(pg_temp.word(o)), pg_temp.contact(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO integration_plugin_validation_runs(plugin_version_id, organization_id, run_type, status, request_payload, result_payload, error_message)
SELECT pg_temp.i('version_' || o), pg_temp.i('org_' || o), 'sandbox', 'failed', pg_temp.contact(o), pg_temp.contact(o), pg_temp.word(o) FROM unnest(ARRAY['a', 'b', 'c']) o;

-- Reasons and notes that people typed, in the tables where staff can type one.
INSERT INTO task_types(id, organization_id, key, name) SELECT pg_temp.i('type_' || o), pg_temp.i('org_' || o), 'tec_review', 'Erasure' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO tasks(id, organization_id, task_type_id, task_type_key, status, status_reason, assigned_to, canceled_at, priority, version, metadata)
SELECT pg_temp.i('task_' || o), pg_temp.i('org_' || o), pg_temp.i('type_' || o), 'tec_review', 'canceled', pg_temp.word(o), pg_temp.i('user_' || o), '2026-12-01', 1, 1, jsonb_build_object('dispatch_exception_reason', pg_temp.word(o), 'stop', 1) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO manual_review_tasks(organization_id, task_type, status, reason, resolution_notes) SELECT pg_temp.i('org_' || o), 'synthetic', 'pending', pg_temp.word(o), pg_temp.word(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO capability_grant_requests(id, organization_id, capability_key, scope_type, status, reason, decided_by, decided_at, decision_notes)
SELECT pg_temp.i('grant_' || o), pg_temp.i('org_' || o), 'tasks.write', 'tenant', 'approved', pg_temp.word(o), pg_temp.i('user_' || o), '2026-12-01', pg_temp.word(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO baskets(id, organization_id, state) SELECT pg_temp.i('basket_' || o), pg_temp.i('org_' || o), 'open' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO basket_transitions(basket_id, new_state, changed_at, notes) SELECT pg_temp.i('basket_' || o), 'closed', now(), pg_temp.word(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO task_bulk_transition_runs(organization_id, to_status, reason, failures) SELECT pg_temp.i('org_' || o), 'canceled', pg_temp.word(o), jsonb_build_array(jsonb_build_object('sqlstate', 'P0001', 'message', pg_temp.word(o))) FROM unnest(ARRAY['a', 'b', 'c']) o;
SET LOCAL session_replication_role = origin;
INSERT INTO tenant_support_access_requests
  (organization_id, requested_by, approved_by, approved_at, status, reason, ticket_reference, requested_resource_scopes, minutes)
SELECT pg_temp.i('org_' || o), pg_temp.i('user_' || o), pg_temp.i(CASE o WHEN 'a' THEN 'user_b' ELSE 'user_a' END),
  statement_timestamp(), 'approved', pg_temp.word(o), pg_temp.phone(o), '["support.read"]', 15 FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO tenant_support_sessions(id, organization_id, staff_user_id, reason, expires_at)
SELECT pg_temp.i('visit_' || o), pg_temp.i('org_' || o), pg_temp.i('user_' || o), pg_temp.word(o), statement_timestamp() + interval '15 minutes'
FROM unnest(ARRAY['a', 'b', 'c']) o;
UPDATE tenant_support_sessions SET expires_at = '2026-12-01' WHERE id IN (SELECT id FROM tec WHERE key LIKE 'visit_%');
INSERT INTO tenant_support_access_requests (organization_id, requested_by, reason, ticket_reference, requested_resource_scopes, minutes)
SELECT pg_temp.i('org_' || o), pg_temp.i('user_' || o), pg_temp.word(o), pg_temp.phone(o), '["support.read"]', 15
FROM unnest(ARRAY['a', 'b', 'c']) o;
SET LOCAL session_replication_role = replica;
INSERT INTO token_rotation_requests(organization_id, webhook_source_id, status, reason, requested_by, review_note) SELECT pg_temp.i('org_' || o), pg_temp.i('source_' || o), 'completed', pg_temp.word(o), pg_temp.i('user_' || o), pg_temp.word(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO decision_log(id, organization_id, decision_category, resource_type, resource_id, decision_point, decision_outcome, decision_reason, decision_inputs)
SELECT pg_temp.i('decision_' || o), pg_temp.i('org_' || o), 'manual_review', 'task', pg_temp.i('task_' || o), 'synthetic', 'approved', pg_temp.word(o),
  jsonb_build_object('ticket_reference', pg_temp.phone(o), 'entries', jsonb_build_array(jsonb_build_object('ticket_reference', pg_temp.word(o)))) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO tenant_signup_requests(id, email, full_name, organization_name, status, approved_organization_id, review_reason, decision_metadata)
SELECT pg_temp.i('signup_' || o), pg_temp.word(o) || '@example.test', pg_temp.word(o), 'Erasure', 'approved', pg_temp.i('org_' || o), pg_temp.word(o), jsonb_build_object('note', pg_temp.word(o), 'step', 1) FROM unnest(ARRAY['a', 'b', 'c']) o;
UPDATE marketplace_participant_requests q SET review_reason = pg_temp.word(o) FROM unnest(ARRAY['a', 'b', 'c']) o WHERE q.id = pg_temp.i('application_' || o);
INSERT INTO label_jobs(organization_id, client_id, label_type, template_id, template_version, template_snapshot, status, job_purpose, idempotency_key, error_reason, retry_state, target_metadata)
SELECT pg_temp.i('org_' || o), pg_temp.i('client_' || o), 'shipping', gen_random_uuid(), 1, '{}', 'failed', 'primary', 'tec-' || pg_temp.i('org_' || o), pg_temp.word(o), jsonb_build_array(jsonb_build_object('attempt', 1, 'message', pg_temp.word(o))), '{}' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO label_design_drafts(organization_id, scope_type, scope_id, label_type, draft_value, status, archived_at, archive_reason)
SELECT pg_temp.i('org_' || o), 'tenant', pg_temp.i('org_' || o), 'shipping', '{}', 'archived', now(), pg_temp.word(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO fieldops_v2_inductions(organization_id, client_id, shipment_id, bay, tracking_number, metadata, closed_at, closed_reason)
SELECT pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.i('shipment_' || o), 'B1', 'TEC', '{}', now(), pg_temp.word(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO fieldops_outbox_rejections(organization_id, actor_id, device_id, session_id, entry_hash, action_kind, failure_reason, error_code, route_run_id, queued_at, failed_at, expires_at)
SELECT pg_temp.i('org_' || o), pg_temp.i('user_' || o), gen_random_uuid(), gen_random_uuid(), '\x01', 'scan', pg_temp.word(o), 'synthetic', gen_random_uuid(), now(), now(), now() + interval '1 day' FROM unnest(ARRAY['a', 'b', 'c']) o;
-- A pickup that waits for its code, and one with an issue.
INSERT INTO branches(id, organization_id, code, name) SELECT pg_temp.i('branch_' || o), pg_temp.i('org_' || o), 'tec', 'Erasure branch' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO fieldops_hub_pickups(id, organization_id, client_id, shipment_id, branch_id, intake_scan_id, challenge_id, verifier, phone_binding, settings_version_id, expires_at, attempt_limit, attempts, issue_reason)
SELECT CASE k WHEN 1 THEN pg_temp.i('pickup_' || o) ELSE gen_random_uuid() END, pg_temp.i('org_' || o), pg_temp.i('client_' || o), pg_temp.i(CASE k WHEN 1 THEN 'shipment_' || o ELSE 'shared_shipment' END), pg_temp.i('branch_' || o), gen_random_uuid(), gen_random_uuid(), '\x01', '\x02', gen_random_uuid(), now(), 3, 0, CASE k WHEN 2 THEN pg_temp.word(o) END
  FROM unnest(ARRAY['a', 'b', 'c']) o, generate_series(1, 2) k;
-- An old run on a shared template that names only a client.
INSERT INTO workflow_runs(id, workflow_template_id, workflow_template_version, entry_point, workflow_status, context, metadata)
SELECT pg_temp.i('client_run_' || o), (SELECT w.id FROM workflow_templates w WHERE w.scope_type = 'global' ORDER BY w.id LIMIT 1), 1, 'test', 'completed', pg_temp.contact(o) || jsonb_build_object('client_id', pg_temp.i('client_' || o)), '{}' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO decision_log(organization_id, decision_category, resource_type, resource_id, decision_point, decision_outcome, decision_inputs)
SELECT pg_temp.i('org_' || o), 'address_resolution', 'address', gen_random_uuid(), 'synthetic', 'resolved', jsonb_build_object('effective', jsonb_build_object('district', pg_temp.word(o), 'city', 'Riyadh')) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO senders(client_id, name, status, suspension_reason) SELECT pg_temp.i('client_' || o), 'Sender', 'suspended', pg_temp.word(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO audit_table_changes(organization_id, schema_name, table_name, op, pk, row_old)
SELECT '00000000-0000-0000-0000-000000000000', 'public', x.tab, 'UPDATE', '{}', x.val || jsonb_build_object('note', pg_temp.word(o)) FROM unnest(ARRAY['a', 'b', 'c']) o CROSS JOIN LATERAL (VALUES
  ('basket_transitions', jsonb_build_object('basket_id', pg_temp.i('basket_' || o))), ('senders', jsonb_build_object('client_id', pg_temp.i('client_' || o))),
  ('workflow_templates', jsonb_build_object('id', pg_temp.i('workflow_' || o))), ('workflow_template_steps', jsonb_build_object('id', gen_random_uuid(), 'workflow_template_id', pg_temp.i('workflow_' || o)))) x(tab, val);

-- The sample behind a plugin and a mapping, with its copies, and fixed values in a workflow.
UPDATE integration_plugin_versions v SET approval_reason = pg_temp.word(o), source_payload = jsonb_build_object('sample', pg_temp.contact(o)),
    normalized_contract = jsonb_build_object('route', jsonb_build_object('method', 'POST', 'body_sample', pg_temp.contact(o)), 'webhook', jsonb_build_object('name', 'orders', 'sample_payload', pg_temp.contact(o))),
    inbound_config = jsonb_build_object('webhook', jsonb_build_object('name', 'orders', 'sample_payload', pg_temp.contact(o))),
    mapping_config = jsonb_build_object('fields', jsonb_build_array(jsonb_build_object('target_field', 'customer_phone', 'source_path', 'customer.phone', 'sample_value', pg_temp.phone(o))))
  FROM unnest(ARRAY['a', 'b', 'c']) o WHERE v.id = pg_temp.i('version_' || o);
UPDATE mapping_configs m SET notes = pg_temp.word(o), mapping_config = jsonb_build_object('fields', jsonb_build_array(jsonb_build_object('target_field', 'name', 'sample_value', pg_temp.word(o)))) FROM unnest(ARRAY['a', 'b', 'c']) o WHERE m.id = pg_temp.i('mapping_' || o);
INSERT INTO mapping_config_revisions(mapping_config_id, revision, promoted_to_version, after_value) SELECT pg_temp.i('mapping_' || o), 1, 1, jsonb_build_object('sample_value', pg_temp.word(o)) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO workflow_templates(id, name, version, status, scope_type, scope_id, notes) SELECT pg_temp.i('workflow_' || o), 'Erasure ' || pg_temp.i('workflow_' || o), 1, 'draft', 'tenant', pg_temp.i('org_' || o), pg_temp.word(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO workflow_template_steps(id, workflow_template_id, sequence_order, operation_name, transition_condition, handler_key, metadata)
SELECT pg_temp.i('step_' || o), pg_temp.i('workflow_' || o), 1, 'notify', 'always', 'context_set_defaults', jsonb_build_object('mode', 'overwrite', 'defaults', pg_temp.contact(o), 'payload', pg_temp.contact(o)) FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO workflow_template_revisions(workflow_template_id, organization_id, scope_type, scope_id, revision_no, snapshot, artifact_hash)
SELECT pg_temp.i('workflow_' || o), pg_temp.i('org_' || o), 'tenant', pg_temp.i('org_' || o), 1, pg_temp.contact(o), 'synthetic' FROM unnest(ARRAY['a', 'b', 'c']) o;
INSERT INTO workflow_schedule_triggers(id, organization_id, scope_type, scope_id, workflow_template_id, schedule, next_run_at, context_patch, notes)
SELECT pg_temp.i('schedule_' || o), pg_temp.i('org_' || o), 'tenant', pg_temp.i('org_' || o), pg_temp.i('workflow_' || o), '{"type":"daily"}', now(), pg_temp.contact(o), pg_temp.word(o) FROM unnest(ARRAY['a', 'b', 'c']) o;
SET LOCAL session_replication_role = origin;

CREATE TEMP TABLE before_a AS SELECT * FROM pg_temp.found('a');
CREATE TEMP TABLE before_b AS SELECT * FROM pg_temp.found('b');
CREATE TEMP TABLE before_c AS SELECT * FROM pg_temp.found('c');
SELECT cmp_ok((SELECT count(*)::int FROM before_a), '>', 40, 'before the erasure its contact data is in many places');
SELECT is((SELECT count(*)::int FROM unnest(ARRAY['outbound_calls.context', 'workflow_runs.context', 'audit_table_changes.row_new', 'comms_attempts.error_message', 'decision_log.decision_inputs',
    'settings.cached_value', 'settings_versions.value', 'user_account_preferences.phone_number', 'route_plans.solution', 'tasks.status_reason', 'manual_review_tasks.reason',
    'basket_transitions.notes', 'task_bulk_transition_runs.failures', 'token_rotation_requests.review_note', 'senders.suspension_reason', 'mapping_config_revisions.after_value',
    'integration_plugin_versions.normalized_contract', 'workflow_template_revisions.snapshot', 'workflow_schedule_triggers.context_patch']) p WHERE p NOT IN (SELECT place FROM before_a)), 0, 'also in the places that this test is about');

SELECT throws_ok(format('SELECT tenant_erase_batch_v1(%L)', pg_temp.i('org_a')), '22023', 'tenant_not_closed', 'an open organization is not erased');
INSERT INTO organization_lifecycle(organization_id, status) VALUES (pg_temp.i('org_c'), 'suspended') ON CONFLICT (organization_id) DO UPDATE SET status = 'suspended';
INSERT INTO organization_lifecycle(organization_id, status) SELECT pg_temp.i('org_' || o), 'closed' FROM unnest(ARRAY['a']) o
ON CONFLICT (organization_id) DO UPDATE SET status = 'closed';
CREATE FUNCTION pg_temp.erase(o text, p_batch int) RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  FOR n IN 1..40 LOOP IF tenant_erase_batch_v1(pg_temp.i('org_' || o), p_batch) THEN RETURN TRUE; END IF; END LOOP;
  RETURN FALSE;
END $$;
SELECT ok(pg_temp.erase('a', 20), 'the erasure finishes, also with a connection to a disabled provider and twenty rows at a time');

SELECT is((SELECT string_agg(place || ' (' || rows || ')', ', ' ORDER BY place) FROM pg_temp.found('a')), NULL, 'no text or JSON column of any table holds its contact data');
SELECT is((SELECT string_agg(COALESCE(b.place, f.place) || ' ' || COALESCE(b.rows, 0) || '->' || COALESCE(f.rows, 0), ', ')
    FROM before_b b FULL JOIN pg_temp.found('b') f ON f.place = b.place WHERE b.rows IS DISTINCT FROM f.rows), NULL, 'every place of the other organization is as before');
SELECT is((SELECT string_agg(COALESCE(b.place, f.place) || ' ' || COALESCE(b.rows, 0) || '->' || COALESCE(f.rows, 0), ', ')
    FROM before_c b FULL JOIN pg_temp.found('c') f ON f.place = b.place WHERE b.rows IS DISTINCT FROM f.rows), NULL, 'and every place of the suspended one');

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

SELECT is((SELECT jsonb_build_object('status', status, 'reason', status_reason, 'actor', assigned_to = pg_temp.i('user_a'), 'time', canceled_at = '2026-12-01', 'metadata', metadata) FROM tasks WHERE id = pg_temp.i('task_a')),
  '{"status":"canceled","reason":"Erased","actor":true,"time":true,"metadata":{"stop":1}}'::jsonb, 'a task keeps its status, time and actor, and a mark for its reason');
SELECT is((SELECT jsonb_build_object('status', status, 'reason', reason, 'notes', decision_notes, 'actor', decided_by = pg_temp.i('user_a'), 'time', decided_at = '2026-12-01') FROM capability_grant_requests WHERE id = pg_temp.i('grant_a')),
  '{"status":"approved","reason":"Erased","notes":"Erased","actor":true,"time":true}'::jsonb, 'so does a request for a capability');
SELECT is((SELECT jsonb_build_object('reason', reason, 'actor', staff_user_id = pg_temp.i('user_a'), 'time', expires_at = '2026-12-01') FROM tenant_support_sessions WHERE id = pg_temp.i('visit_a')),
  '{"reason":"Erased","actor":true,"time":true}'::jsonb, 'and a support visit');
SELECT is((SELECT ARRAY[r.reason, r.ticket_reference, r.status] FROM tenant_support_sessions s
  JOIN tenant_support_access_requests r ON r.id = s.support_access_request_id WHERE s.id = pg_temp.i('visit_a')),
  ARRAY['Erased', 'Erased', 'started'], 'the linked approval keeps its status without free text');
SELECT is((SELECT array_agg(ARRAY[r.reason, r.ticket_reference] ORDER BY o) FROM unnest(ARRAY['a', 'b', 'c']) o
  JOIN tenant_support_access_requests r ON r.organization_id = pg_temp.i('org_' || o) AND r.status = 'pending'),
  ARRAY[['Erased', 'Erased'], [pg_temp.word('b'), pg_temp.phone('b')], [pg_temp.word('c'), pg_temp.phone('c')]],
  'only the erased tenant loses free text on requests without sessions');
SELECT is((SELECT decision_inputs FROM decision_log WHERE id = pg_temp.i('decision_a')), '{"entries":[{}]}'::jsonb, 'ticket references disappear at every depth');
SELECT is((SELECT decision_outcome || ' ' || decision_reason FROM decision_log WHERE id = pg_temp.i('decision_a')), 'approved Erased', 'and a decision');
SELECT is((SELECT jsonb_build_array(source_payload, normalized_contract, inbound_config, mapping_config) FROM integration_plugin_versions WHERE id = pg_temp.i('version_a')),
  '[{}, {"route":{"method":"POST"},"webhook":{"name":"orders"}}, {"webhook":{"name":"orders"}}, {"fields":[{"target_field":"customer_phone","source_path":"customer.phone"}]}]'::jsonb,
  'a plugin version keeps its configuration, without the sample and its copies');
SELECT is((SELECT mapping_config FROM mapping_configs WHERE id = pg_temp.i('mapping_a')), '{"fields":[{"target_field":"name"}]}'::jsonb, 'and so does a mapping');
SELECT is((SELECT metadata FROM workflow_template_steps WHERE id = pg_temp.i('step_a')), '{"mode":"overwrite"}'::jsonb, 'a workflow step keeps its settings, without fixed values');
SELECT is((SELECT jsonb_build_array(schedule, context_patch) FROM workflow_schedule_triggers WHERE id = pg_temp.i('schedule_a')), '[{"type":"daily"}, {}]'::jsonb, 'and so does a schedule');

SELECT is((SELECT count(*)::int FROM settings_versions v WHERE v.category = 'ops_oncall_alerting' AND v.scope_id IN (pg_temp.i('sender_a'), pg_temp.i('source_a')) AND v.value = '{}' AND v.change_reason = 'Erased'), 4,
  'both versions of the setting of a sender and of a webhook source are empty');
SELECT is((SELECT count(*)::int FROM settings_cache WHERE settings_scope_id IN (pg_temp.i('sender_a'), pg_temp.i('source_a'))) || ' ' || (SELECT count(*)::int FROM settings_cache WHERE settings_scope_id IN (pg_temp.i('sender_b'), pg_temp.i('source_b'))),
  '0 2', 'their cached copies are gone, those of the other organization are not');
SELECT is((SELECT cached_value FROM settings WHERE category = 'provider_defaults' AND scope_id = pg_temp.i('org_a')), '{"messaging_product":"whatsapp"}'::jsonb, 'the provider defaults keep everything but the recipient');
SELECT is((SELECT array_agg(encode(phone_binding, 'hex') ORDER BY id = pg_temp.i('pickup_a')) FROM fieldops_hub_pickups WHERE organization_id = pg_temp.i('org_a')), ARRAY['', ''], 'a pickup keeps no phone binding, with or without an issue');
SELECT is((SELECT count(*)::int FROM provider_health_logs WHERE provider_id = pg_temp.i('provider_a') AND error_message IS NULL AND metadata = '{"http_status":503}'::jsonb), 2,
  'provider health logs keep their status and code without the error message or phone');
SELECT is((SELECT context FROM workflow_runs WHERE id = pg_temp.i('client_run_a')), jsonb_build_object('organization_id', pg_temp.i('org_a')), 'an old run that names only a client keeps only its organization');
SELECT is((SELECT count(*)::int FROM workflow_runs WHERE id IN (pg_temp.i('client_run_b'), pg_temp.i('client_run_c')) AND context ? 'client_id' AND NOT context ? 'organization_id'), 2, 'those of the other organizations stay as they are');

SELECT is(jsonb_without_personal_data_v1('{"to":"x","recipients":["x"],"default_recipient":"x","district":"x","support_contacts":{},"text":"x","total":2,"token_count":3,"context":"kept","body_type":"van"}'),
  '{"total":2,"token_count":3,"context":"kept","body_type":"van"}'::jsonb, 'the filter drops recipients, contacts and texts, not other keys');
SELECT ok(tenant_erase_batch_v1(pg_temp.i('org_a')), 'a repeated call has nothing left to do');

SELECT * FROM finish();
ROLLBACK;
