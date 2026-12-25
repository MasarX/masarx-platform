-- pgTAP: an organization account changes, reads and refers to its own organization's records only. Another
-- organization's record gets the same answer as a record that does not exist, and no error prints another
-- organization's id. Shared lookup values are changed by platform accounts only.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(143);

CREATE TEMP TABLE trw_ids (org text, key text, id uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY (org, key));
INSERT INTO trw_ids (org, key)
SELECT org, key
FROM unnest(ARRAY['a', 'b', 'none']) AS org,
     unnest(ARRAY['org', 'client', 'sender', 'address', 'ops', 'client_admin', 'member', 'platform', 'rule', 'branch',
       'zone', 'window', 'value', 'definition', 'profile', 'application', 'bank', 'line', 'invoice', 'batch', 'session', 'plugin',
       'version', 'role']) AS key;
GRANT SELECT ON trw_ids TO authenticated;

CREATE FUNCTION pg_temp.id(p_org text, p_key text) RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT id FROM trw_ids WHERE org = p_org AND key = p_key $$;

CREATE FUNCTION pg_temp.act_as(p_org text, p_key text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claim.sub', pg_temp.id(p_org, p_key)::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', pg_temp.id(p_org, p_key), 'role', 'authenticated')::text, true);
END $$;

-- What a signed-in caller sees when the statement runs with this id: 'ok', or the error with the id masked.
CREATE FUNCTION pg_temp.outcome(p_statement text, p_id uuid) RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  v_state text;
  v_message text;
BEGIN
  SET LOCAL ROLE authenticated;
  EXECUTE format(p_statement, p_id);
  RESET ROLE;
  RETURN 'ok';
EXCEPTION WHEN others THEN
  GET STACKED DIAGNOSTICS v_state = RETURNED_SQLSTATE, v_message = MESSAGE_TEXT;
  RETURN v_state || ' ' || replace(v_message, p_id::text, '<id>');
END $$;

CREATE FUNCTION pg_temp.read_as_caller(p_statement text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_result text;
BEGIN
  SET LOCAL ROLE authenticated;
  EXECUTE p_statement INTO v_result;
  RESET ROLE;
  RETURN v_result;
END $$;

-- The database role that the console's list and record reads run with.
CREATE FUNCTION pg_temp.read_as_executor(p_statement text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v_result text;
BEGIN
  SET LOCAL ROLE ui_rpc_executor;
  EXECUTE p_statement INTO v_result;
  RESET ROLE;
  RETURN v_result;
END $$;
DO $$ BEGIN EXECUTE format('GRANT ui_rpc_executor TO %I', current_user); END $$;
GRANT SELECT ON trw_ids TO ui_rpc_executor;

SET LOCAL app.organization_onboarding_source = 'provision_demo_accounts_v1';
INSERT INTO public.organizations (id, name, slug)
SELECT id, 'Write scope ' || org, 'trw-' || id FROM trw_ids WHERE key = 'org' AND org <> 'none';
SET LOCAL app.organization_onboarding_source = '';

DO $fixture$
DECLARE
  o text;
  v_severity uuid;
  v_kind record;
BEGIN
  FOREACH o IN ARRAY ARRAY['a', 'b'] LOOP
    INSERT INTO public.clients (id, organization_id, name, slug, status)
    VALUES (pg_temp.id(o, 'client'), pg_temp.id(o, 'org'), 'Client', 'trw-' || pg_temp.id(o, 'client'), 'active');
    INSERT INTO public.senders (id, client_id, name, status)
    VALUES (pg_temp.id(o, 'sender'), pg_temp.id(o, 'client'), 'Sender', 'active');
    INSERT INTO public.addresses (id, organization_id, client_id, raw_input, city, province, validation_status)
    VALUES (pg_temp.id(o, 'address'), pg_temp.id(o, 'org'), pg_temp.id(o, 'client'), 'Warehouse', 'Riyadh', 'Riyadh', 'pending');
    INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id)
    VALUES
      (pg_temp.id(o, 'ops'), pg_temp.id(o, 'org'), pg_temp.id(o, 'ops') || '@example.test', 'Ops', 'ops_admin', 'active', 'tenant', NULL),
      (pg_temp.id(o, 'member'), pg_temp.id(o, 'org'), pg_temp.id(o, 'member') || '@example.test', 'Member', 'ops_admin', 'active', 'tenant', NULL),
      (pg_temp.id(o, 'client_admin'), pg_temp.id(o, 'org'), pg_temp.id(o, 'client_admin') || '@example.test', 'Client admin', 'client_admin', 'active', 'client', pg_temp.id(o, 'client')),
      (pg_temp.id(o, 'platform'), pg_temp.id(o, 'org'), pg_temp.id(o, 'platform') || '@example.test', 'Platform', 'super_admin', 'active', 'platform', NULL);
    PERFORM public.provision_rbac_roles_from_templates_v1(pg_temp.id(o, 'org'), ARRAY['ops_admin'], pg_temp.id(o, 'ops'));
    INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id)
    SELECT r.organization_id, pg_temp.id(o, 'ops'), r.id FROM public.rbac_roles r
     WHERE r.organization_id = pg_temp.id(o, 'org') AND r.key = 'ops_admin'
    ON CONFLICT DO NOTHING;
    UPDATE trw_ids SET id = (SELECT r.id FROM public.rbac_roles r WHERE r.organization_id = pg_temp.id(o, 'org') AND r.key = 'ops_admin')
     WHERE org = o AND key = 'role';

    INSERT INTO public.alert_rules (id, organization_id, rule_name, enabled, trigger_source, trigger_conditions, alert_channels)
    VALUES (pg_temp.id(o, 'rule'), pg_temp.id(o, 'org'), 'Rule', true, 'decision_log',
      '{"var": "a", "op": "==", "value": 1}', '["email"]');
    INSERT INTO public.branches (id, organization_id, code, name)
    VALUES (pg_temp.id(o, 'branch'), pg_temp.id(o, 'org'), 'trw', 'Branch');
    INSERT INTO public.zones (id, organization_id, name, slug)
    VALUES (pg_temp.id(o, 'zone'), pg_temp.id(o, 'org'), 'Zone', 'trw');
    INSERT INTO public.branch_coverage_windows (id, branch_id, zone_id, effective_from, priority)
    VALUES (pg_temp.id(o, 'window'), pg_temp.id(o, 'branch'), pg_temp.id(o, 'zone'), now(), 1);
    INSERT INTO public.lookup_definitions (id, category, organization_id, scope_type)
    VALUES (pg_temp.id(o, 'definition'), 'trw_' || o, pg_temp.id(o, 'org'), 'tenant');
    INSERT INTO public.marketplace_participant_profiles (id, organization_id, participant_type_key, status, listing_status, compliance_state, display_name)
    SELECT pg_temp.id(o, 'profile'), pg_temp.id(o, 'org'), participant_type_supply_key, 'pending', 'private', 'pending', 'Participant'
      FROM public.marketplace_request_kinds WHERE kind_key = 'shipment_batch';
    INSERT INTO public.marketplace_reputation_snapshots (participant_profile_id, organization_id, score)
    VALUES (pg_temp.id(o, 'profile'), pg_temp.id(o, 'org'), 77);
    INSERT INTO public.marketplace_participant_requests (id, requested_organization_id, requested_participant_type_key, email, full_name, organization_name)
    VALUES (pg_temp.id(o, 'application'), pg_temp.id(o, 'org'), 'freelancer_driver', o || '@example.test', 'Applicant', 'Applicant');
    INSERT INTO public.bank_accounts (id, organization_id, key, currency) VALUES (pg_temp.id(o, 'bank'), pg_temp.id(o, 'org'), 'trw', 'sar');
    INSERT INTO public.finance_events (id, organization_id, event_type, direction, amount, currency, account_type, account_id, occurred_at)
    VALUES (pg_temp.id(o, 'line'), pg_temp.id(o, 'org'), 'bank_statement', 'in', 10, 'sar', 'bank_account', pg_temp.id(o, 'bank'), now());
    INSERT INTO public.billing_invoices (id, organization_id, client_id, status, currency, subtotal, tax_total, total, amount_paid, amount_due)
    VALUES (pg_temp.id(o, 'invoice'), pg_temp.id(o, 'org'), pg_temp.id(o, 'client'), 'issued', 'sar', 10, 0, 10, 0, 10);
    INSERT INTO public.ops_sessions (id, organization_id, session_type, status, actor_user_id)
    VALUES (pg_temp.id(o, 'session'), pg_temp.id(o, 'org'), 'driver_shift', 'open', pg_temp.id(o, 'ops'));
    INSERT INTO public.integration_plugins (id, organization_id, plugin_key, name, plugin_kind)
    VALUES (pg_temp.id(o, 'plugin'), pg_temp.id(o, 'org'), 'trw', 'Plugin', 'api');
    INSERT INTO public.integration_plugin_versions (id, plugin_id, organization_id, version_no)
    VALUES (pg_temp.id(o, 'version'), pg_temp.id(o, 'plugin'), pg_temp.id(o, 'org'), 1);
  END LOOP;

  -- A shared definition with a shared value and one private value for each organization.
  INSERT INTO public.lookup_definitions (id, category, scope_type) VALUES (pg_temp.id('none', 'definition'), 'trw_shared', 'global');
  INSERT INTO public.lookup_values (id, lookup_definition_id, organization_id, value, label, status) VALUES
    (pg_temp.id('none', 'value'), pg_temp.id('none', 'definition'), NULL, 'shared', 'Shared', 'active'),
    (pg_temp.id('a', 'value'), pg_temp.id('none', 'definition'), pg_temp.id('a', 'org'), 'only_a', 'A', 'active'),
    (pg_temp.id('b', 'value'), pg_temp.id('none', 'definition'), pg_temp.id('b', 'org'), 'only_b', 'B', 'active');

  -- B added this service level, so B's id is on the one row that both organizations use.
  INSERT INTO public.lookup_values (lookup_definition_id, organization_id, value, label, status)
  SELECT ld.id, pg_temp.id('b', 'org'), 'trw_shared_level', 'Level of b', 'active'
    FROM public.lookup_definitions ld WHERE ld.category = 'service_level';
  FOREACH o IN ARRAY ARRAY['b', 'a'] LOOP
    INSERT INTO public.service_levels (organization_id, key, name, is_active)
    VALUES (pg_temp.id(o, 'org'), 'trw_shared_level', 'Level of ' || o, true);
    PERFORM public.ensure_service_level_lookup_value_v1(sl.id) FROM public.service_levels sl
     WHERE sl.organization_id = pg_temp.id(o, 'org') AND sl.key = 'trw_shared_level';
  END LOOP;
END $fixture$;

-- One record of the caller, one of the other organization and one that does not exist, through the same call.
CREATE TEMP TABLE trw_cases (n serial, label text, statement text, key text);
INSERT INTO trw_cases (label, key, statement) VALUES
  ('pause alert rule', 'rule', $q$SELECT api.pause_alert_rule_v1(jsonb_build_object('alert_rule_id', %L))$q$),
  ('resume alert rule', 'rule', $q$SELECT api.resume_alert_rule_v1(jsonb_build_object('alert_rule_id', %L))$q$),
  ('test alert rule', 'rule', $q$SELECT api.test_alert_rule_v1(jsonb_build_object('alert_rule_id', %L))$q$),
  ('delete alert rule', 'rule', $q$SELECT api.delete_alert_rule_v1(jsonb_build_object('alert_rule_id', %L))$q$),
  ('change coverage window', 'window', $q$SELECT api.branch_coverage_window_upsert_v1(jsonb_build_object(
    'coverage_window_id', %L, 'branch_id', pg_temp.id('a', 'branch'), 'zone_id', pg_temp.id('a', 'zone'), 'priority', 9))$q$),
  ('update lookup value', 'value', $q$SELECT api.lookup_value_update_v1(jsonb_build_object('lookup_value_id', %L, 'label', 'Changed'))$q$),
  ('promote lookup value', 'value', $q$SELECT api.lookup_value_promote_v1(jsonb_build_object('lookup_value_id', %L))$q$),
  ('archive lookup value', 'value', $q$SELECT api.lookup_value_archive_v1(jsonb_build_object('lookup_value_id', %L))$q$),
  ('add value to definition', 'definition', $q$SELECT api.lookup_value_create_v1(jsonb_build_object(
    'lookup_definition_id', %L, 'value', 'added', 'label', 'Added', 'status', 'active'))$q$),
  ('evaluate access, default scope', 'member', $q$SELECT api.user_capability_eval_for_user_v1(jsonb_build_object(
    'target_user_id', %L, 'capability_key', 'alerts.write'))$q$),
  ('evaluate access, own tenant scope', 'member', $q$SELECT api.user_capability_eval_for_user_v1(jsonb_build_object(
    'target_user_id', %L, 'capability_key', 'alerts.write', 'scope_type', 'tenant', 'scope_id', pg_temp.id('a', 'org')))$q$),
  ('evaluate access, own client scope', 'member', $q$SELECT api.user_capability_eval_for_user_v1(jsonb_build_object(
    'target_user_id', %L, 'capability_key', 'alerts.write', 'scope_type', 'client', 'scope_id', pg_temp.id('a', 'client')))$q$),
  ('create client with account manager', 'member', $q$SELECT api.client_create_v1(jsonb_build_object(
    'name', 'New', 'slug', 'trw-new', 'account_manager_id', %L))$q$),
  ('set account manager', 'member', $q$SELECT api.client_update_v1(jsonb_build_object(
    'client_id', pg_temp.id('a', 'client'), 'account_manager_id', %L))$q$),
  ('set sender warehouse', 'address', $q$SELECT api.sender_update_v1(jsonb_build_object(
    'sender_id', pg_temp.id('a', 'sender'), 'warehouse_address_id', %L))$q$),
  ('match bank line to invoice', 'invoice', $q$SELECT api.bank_recon_match_v1(jsonb_build_object(
    'bank_statement_event_id', pg_temp.id('a', 'line'), 'bank_statement_occurred_at', now(), 'resource_type', 'billing_invoice',
    'resource_id', %L, 'matched_amount', 10, 'currency', 'sar'))$q$),
  ('request access for a person', 'member', $q$SELECT api.request_capability_grant_v1(jsonb_build_object(
    'capability_key', 'alerts.write', 'reason', 'test', 'target_user_id', %L))$q$),
  ('request access to an organization', 'org', $q$SELECT api.request_capability_grant_v1(jsonb_build_object(
    'capability_key', 'alerts.write', 'reason', 'test', 'scope_type', 'tenant', 'scope_id', %L))$q$),
  ('request access to a client', 'client', $q$SELECT api.request_capability_grant_v1(jsonb_build_object(
    'capability_key', 'alerts.write', 'reason', 'test', 'scope_type', 'client', 'scope_id', %L))$q$),
  ('request access to a sender', 'sender', $q$SELECT api.request_capability_grant_v1(jsonb_build_object(
    'capability_key', 'alerts.write', 'reason', 'test', 'scope_type', 'sender', 'scope_id', %L))$q$),
  ('grant role to a person', 'member', $q$SELECT api.rbac_grant_role_v1(jsonb_build_object(
    'user_id', %L, 'role_id', pg_temp.id('a', 'role')))$q$),
  ('grant a role', 'role', $q$SELECT api.rbac_grant_role_v1(jsonb_build_object(
    'user_id', pg_temp.id('a', 'member'), 'role_id', %L))$q$),
  ('revoke role, organization given', 'member', $q$SELECT api.revoke_user_role_v1(jsonb_build_object(
    'target_user_id', %L, 'role_key', 'ops_admin', 'organization_id', pg_temp.id('a', 'org')))$q$),
  ('revoke role, organization left out', 'member', $q$SELECT api.revoke_user_role_v1(jsonb_build_object(
    'target_user_id', %L, 'role_key', 'ops_admin'))$q$),
  ('invoice a client', 'client', $q$SELECT api.create_billing_invoice_v1(jsonb_build_object(
    'client_id', %L, 'currency', 'sar', 'subtotal', 1))$q$),
  ('invoice a sender', 'sender', $q$SELECT api.create_billing_invoice_v1(jsonb_build_object(
    'client_id', pg_temp.id('a', 'client'), 'sender_id', %L, 'currency', 'sar', 'subtotal', 1))$q$),
  ('open a support case for a client', 'client', $q$SELECT api.create_support_case_v1(jsonb_build_object(
    'client_id', %L, 'subject', 'Case'))$q$),
  ('open a support case for a sender', 'sender', $q$SELECT api.create_support_case_v1(jsonb_build_object(
    'client_id', pg_temp.id('a', 'client'), 'sender_id', %L, 'subject', 'Case'))$q$),
  ('close a shift', 'session', $q$SELECT * FROM api.transition_ops_session_v1(jsonb_build_object(
    'ops_session_id', %L, 'to_status', 'closed', 'idempotency_key', 'trw'))$q$),
  ('switch a plugin binding', 'version', $q$SELECT api.plugin_set_binding_v1(jsonb_build_object(
    'plugin_version_id', %L, 'enabled', false))$q$);

CREATE FUNCTION pg_temp.check_cases() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  c record;
  v_foreign text;
  v_unknown text;
BEGIN
  PERFORM pg_temp.act_as('a', 'ops');
  FOR c IN SELECT * FROM trw_cases ORDER BY n LOOP
    v_foreign := pg_temp.outcome(c.statement, pg_temp.id('b', c.key));
    v_unknown := pg_temp.outcome(c.statement, gen_random_uuid());
    RETURN NEXT isnt(v_foreign, 'ok', c.label || ': another organization''s record is refused');
    RETURN NEXT is(v_foreign, v_unknown, c.label || ': another organization''s record answers like a missing one');
    RETURN NEXT is(pg_temp.outcome(c.statement, pg_temp.id('a', c.key)), 'ok', c.label || ': the own record still works');
  END LOOP;
END $$;
SELECT * FROM pg_temp.check_cases();

-- Nothing of B changed.
SELECT ok((SELECT enabled AND deleted_at IS NULL FROM public.alert_rules WHERE id = pg_temp.id('b', 'rule')), 'the other alert rule is unchanged');
SELECT is((SELECT priority FROM public.branch_coverage_windows WHERE id = pg_temp.id('b', 'window')), 1, 'the other coverage window is unchanged');
SELECT is((SELECT priority FROM public.branch_coverage_windows WHERE id = pg_temp.id('a', 'window')), 9, 'the own coverage window is changed');
SELECT is((SELECT label || status FROM public.lookup_values WHERE id = pg_temp.id('b', 'value')), 'Bactive', 'the other lookup value is unchanged');

-- Shared lookup values.
UPDATE public.lookup_values SET status = 'active', archived_at = NULL, retired_at = NULL WHERE id = pg_temp.id('a', 'value');
SELECT pg_temp.act_as('a', 'ops');
SELECT matches(pg_temp.outcome('SELECT api.' || f || '(jsonb_build_object(''lookup_value_id'', %L, ''label'', ''Changed''))', pg_temp.id('none', 'value')),
  '^42501 .*only platform users', f || ' refuses a shared value')
FROM unnest(ARRAY['lookup_value_update_v1', 'lookup_value_promote_v1', 'lookup_value_archive_v1']) f;
SELECT matches(pg_temp.outcome('SELECT api.lookup_value_archive_v1(jsonb_build_object(''lookup_value_id'', %L))', lv.id),
  '^42501 .*only platform users', org || ' cannot archive a service level value that another organization also uses')
FROM public.lookup_values lv, LATERAL (SELECT org, pg_temp.act_as(org, 'ops') FROM unnest(ARRAY['a', 'b']) org OFFSET 0) actor
WHERE lv.value = 'trw_shared_level';
SELECT is((SELECT status FROM public.lookup_values WHERE value = 'trw_shared_level'), 'active', 'the shared service level stays active');

SELECT pg_temp.act_as('a', 'ops');
SELECT is(pg_temp.outcome($q$SELECT api.lookup_value_update_v1(jsonb_build_object('lookup_value_id', %L, 'metadata',
  jsonb_build_object('tone', 'info', 'service_levels_by_organization', jsonb_build_object(pg_temp.id('b', 'org'), '{}'::jsonb))))$q$,
  pg_temp.id('a', 'value')), 'ok', 'an organization edits the metadata of its own value');
SELECT is((SELECT metadata FROM public.lookup_values WHERE id = pg_temp.id('a', 'value')), '{"tone": "info"}'::jsonb,
  'an edit cannot place a value in another organization''s list');

SELECT pg_temp.act_as('a', 'platform');
SELECT is(pg_temp.outcome($q$SELECT api.lookup_value_update_v1(jsonb_build_object('lookup_value_id', %L, 'label', 'Renamed'))$q$,
  pg_temp.id('none', 'value')), 'ok', 'a platform account changes a shared value');
SELECT is(pg_temp.outcome($q$SELECT api.lookup_value_create_v1(jsonb_build_object('lookup_definition_id', %L, 'value', 'platform_added',
  'label', 'Platform', 'status', 'active'))$q$, pg_temp.id('none', 'definition')), 'ok', 'a platform account adds a value to a shared definition');
SELECT is(pg_temp.outcome($q$SELECT api.pause_alert_rule_v1(jsonb_build_object('alert_rule_id', %L))$q$, pg_temp.id('b', 'rule')),
  'ok', 'a platform account still acts on any organization''s alert rule');

-- The same rows in the lists and under the row policies.
CREATE FUNCTION pg_temp.check_lookup_reads() RETURNS SETOF text LANGUAGE plpgsql AS $$
DECLARE
  c record;
  v_level jsonb;
BEGIN
  FOR c IN SELECT * FROM (VALUES
    ('a', 'ops', 'platform_added,shared,only_a', 'trw_a,trw_shared'),
    ('b', 'ops', 'platform_added,shared,only_b', 'trw_b,trw_shared'),
    ('a', 'platform', 'platform_added,shared,only_a,only_b', 'trw_a,trw_b,trw_shared')) AS v(org, key, expected, definitions)
  LOOP
    PERFORM pg_temp.act_as(c.org, c.key);
    c.expected := (SELECT string_agg(x, ',' ORDER BY x) FROM unnest(string_to_array(c.expected, ',')) x);
    RETURN NEXT is(pg_temp.read_as_caller($q$SELECT string_agg(value, ',' ORDER BY value) FROM api.list_lookup_values_v1('trw_shared')$q$),
      c.expected, format('%s of %s lists shared and own values', c.key, c.org));
    RETURN NEXT is(pg_temp.read_as_caller($q$SELECT string_agg(value, ',' ORDER BY value) FROM api.list_lookup_values_catalog_v1() WHERE category = 'trw_shared'$q$),
      c.expected, format('%s of %s: same rows in the catalog', c.key, c.org));
    RETURN NEXT is(pg_temp.read_as_caller($q$SELECT string_agg(r->>'value', ',' ORDER BY r->>'value')
      FROM jsonb_array_elements(api.list_lookup_values_catalog_json_v1()->'trw_shared') r$q$),
      c.expected, format('%s of %s: same rows in the json catalog', c.key, c.org));
    RETURN NEXT is(pg_temp.read_as_executor($q$SELECT string_agg(value, ',' ORDER BY value) FROM public.lookup_values_console_v1 WHERE category = 'trw_shared'$q$),
      c.expected, format('%s of %s: same rows under the row policy', c.key, c.org));
    RETURN NEXT is(pg_temp.read_as_executor($q$SELECT string_agg(category, ',' ORDER BY category) FROM public.lookup_definitions WHERE category LIKE 'trw\_%'$q$),
      c.definitions, format('%s of %s: definitions under the row policy', c.key, c.org));
    IF c.key = 'ops' THEN
      FOREACH v_level IN ARRAY ARRAY[
        pg_temp.read_as_caller($q$SELECT metadata FROM api.list_lookup_values_v1('service_level') WHERE value = 'trw_shared_level'$q$)::jsonb,
        pg_temp.read_as_caller($q$SELECT metadata FROM api.list_lookup_values_catalog_v1() WHERE value = 'trw_shared_level'$q$)::jsonb,
        pg_temp.read_as_executor($q$SELECT metadata FROM public.lookup_values_console_v1 WHERE value = 'trw_shared_level'$q$)::jsonb]
      LOOP
        RETURN NEXT is((SELECT array_agg(k) FROM jsonb_object_keys(v_level->'service_levels_by_organization') k),
          ARRAY[pg_temp.id(c.org, 'org')::text],
          format('%s reads the service level it shares, without the other organizations behind it', c.org));
      END LOOP;
    END IF;
  END LOOP;
END $$;
SELECT * FROM pg_temp.check_lookup_reads();

-- Bank lines: an unknown line may still be on its way in, another organization's is refused, and a match recorded
-- under another organization does not count for this one.
SELECT pg_temp.act_as('a', 'ops');
CREATE TEMP TABLE trw_line AS SELECT $q$SELECT api.bank_recon_match_v1(jsonb_build_object('bank_statement_event_id', %L,
  'bank_statement_occurred_at', now(), 'resource_type', 'other', 'resource_id', gen_random_uuid(), 'matched_amount', 1, 'currency', 'sar'))$q$::text AS q;
SELECT matches(pg_temp.outcome(q, pg_temp.id('b', 'line')), '^23503 .* <id> not found', 'another organization''s bank line is refused') FROM trw_line;
SELECT is(pg_temp.outcome(q, gen_random_uuid()), 'ok', 'a bank line that is not ingested yet is accepted') FROM trw_line;
SELECT matches(pg_temp.outcome($q$SELECT api.bank_recon_match_v1(jsonb_build_object('bank_statement_event_id', pg_temp.id('a', 'line'),
  'bank_statement_occurred_at', now(), 'resource_type', 'settlement_batch', 'resource_id', %L, 'matched_amount', 1, 'currency', 'sar'))$q$,
  gen_random_uuid()), '^23503 .* <id> not found', 'a settlement batch must exist in the organization');
INSERT INTO public.bank_recon_matches (organization_id, bank_statement_event_id, bank_statement_occurred_at, resource_type, resource_id, matched_amount, currency)
VALUES (pg_temp.id('a', 'org'), pg_temp.id('b', 'line'), now(), 'other', gen_random_uuid(), 1, 'sar');
SELECT pg_temp.act_as('b', 'ops');
SELECT is(pg_temp.read_as_caller($q$SELECT r->>'open_items' || COALESCE(r->>'last_match_at', '')
  FROM api.compute_bank_account_balance_v1(jsonb_build_object('bank_account_id', pg_temp.id('b', 'bank'))) r$q$),
  '1', 'another organization''s match leaves the bank line open');

-- Marketplace.
SELECT pg_temp.act_as('a', 'ops');
SELECT is(pg_temp.read_as_caller($q$SELECT api.marketplace_reputation_snapshot_v1(pg_temp.id('b', 'profile'))->>'score'$q$), NULL,
  'reputation of another participant is not readable without an approved profile');
SELECT is(pg_temp.read_as_caller($q$SELECT api.marketplace_reputation_snapshot_v1(NULL, pg_temp.id('b', 'org'))->>'participant_profile_id'$q$), NULL,
  'another organization''s participant profile id is not returned');
SELECT is(pg_temp.read_as_caller($q$SELECT api.marketplace_reputation_snapshot_v1()->>'score'$q$), '77.00', 'the own reputation is readable');
UPDATE public.marketplace_participant_profiles SET status = 'approved', compliance_state = 'approved' WHERE id = pg_temp.id('a', 'profile');
SELECT is(pg_temp.read_as_caller($q$SELECT api.marketplace_reputation_snapshot_v1(pg_temp.id('b', 'profile'))->>'score'$q$), '77.00',
  'an approved participant reads another participant''s reputation, as in the table');

CREATE FUNCTION pg_temp.offer(p_total text, p_supplier int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  v_org uuid := md5('trw-supplier-' || p_supplier)::uuid;
  v_request uuid := gen_random_uuid();
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES (v_org, 'Supplier', 'trw-' || v_org) ON CONFLICT DO NOTHING;
  INSERT INTO public.marketplace_participant_profiles (id, organization_id, participant_type_key, status, listing_status, compliance_state, display_name)
  SELECT v_org, v_org, participant_type_supply_key, 'approved', 'private', 'approved', 'Supplier'
    FROM public.marketplace_request_kinds WHERE kind_key = 'shipment_batch' ON CONFLICT DO NOTHING;
  INSERT INTO public.marketplace_requests (id, requester_organization_id, request_kind_key, title)
  VALUES (v_request, pg_temp.id('b', 'org'), 'shipment_batch', 'Request');
  INSERT INTO public.marketplace_offers (request_id, supplier_participant_profile_id, supplier_organization_id, pricing)
  VALUES (v_request, v_org, v_org, jsonb_build_object('total_amount', p_total));
END $$;
DELETE FROM public.marketplace_offers;
CREATE TEMP TABLE trw_price AS SELECT $q$SELECT concat_ws('/', o->>'offer_count', o->>'average_total_amount')
  FROM (SELECT api.marketplace_pricing_suggestion_v1('shipment_batch')->'observations' AS o) s$q$::text AS q;
SELECT pg_temp.offer('100', 1);
SELECT is(pg_temp.read_as_caller((SELECT q FROM trw_price)), '0', 'one offer gives no price');
SELECT pg_temp.offer('100', 1), pg_temp.offer('100', 2), pg_temp.offer('100', 2), pg_temp.offer('', 3);
SELECT is(pg_temp.read_as_caller((SELECT q FROM trw_price)), '0', 'an offer without an amount does not complete the sample');
SELECT pg_temp.offer('100', 2);
SELECT is(pg_temp.read_as_caller((SELECT q FROM trw_price)), '0', 'five offers from two suppliers give no price');
SELECT pg_temp.offer('700', 3);
SELECT is(pg_temp.read_as_caller((SELECT q FROM trw_price)), '6/200.00', 'enough offers from three suppliers give the average');

SELECT is(pg_temp.read_as_caller($q$SELECT api.marketplace_application_status_v1(pg_temp.id('a', 'application'))->>'status'$q$), 'pending',
  'an organization account reads its application');
SELECT pg_temp.act_as('a', 'client_admin');
SELECT matches(pg_temp.outcome('SELECT api.marketplace_application_status_v1(%L)', pg_temp.id('a', 'application')), '^42501',
  'a client account of the organization does not read the application');
SELECT matches(pg_temp.outcome('SELECT api.marketplace_reputation_snapshot_v1(%L)', pg_temp.id('b', 'profile')), '^42501',
  'reputation needs the marketplace read capability');
SELECT matches(pg_temp.outcome('SELECT api.marketplace_pricing_suggestion_v1(%L)', gen_random_uuid()), '^42501',
  'pricing needs the marketplace read capability');
UPDATE public.marketplace_participant_requests SET requested_by_user_id = pg_temp.id('a', 'client_admin') WHERE id = pg_temp.id('a', 'application');
SELECT is(pg_temp.read_as_caller($q$SELECT api.marketplace_application_status_v1(pg_temp.id('a', 'application'))->>'status'$q$), 'pending',
  'the person who applied reads the application');

SELECT * FROM finish();
ROLLBACK;
