BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(55);

CREATE TEMP TABLE ids (key text PRIMARY KEY, id uuid DEFAULT gen_random_uuid());
INSERT INTO ids(key) SELECT unnest(ARRAY['a','b','ac','bc','log','demo','unowned','other','template','rule','held']);
CREATE FUNCTION pg_temp.i(text) RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM ids WHERE key = $1 $$;
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true),
       set_config('request.jwt.claim.role', 'service_role', true),
       set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
INSERT INTO organizations(id, name, slug)
SELECT id, 'Synthetic ' || key, 'erasure-' || id FROM ids WHERE key IN ('a','b');
SELECT set_config('app.organization_onboarding_source', '', true);
UPDATE ids SET id = '00000000-0000-0000-0000-000000000000' WHERE key IN ('held','template');
INSERT INTO clients(id, organization_id, name, slug, status)
SELECT pg_temp.i(key || 'c'), id, 'Synthetic', 'client-' || id, 'active' FROM ids WHERE key IN ('a','b');

CREATE TEMP TABLE intake AS SELECT k, (marketing_lead_request_create_v1(k || '@example.test',
  'Company ' || k, p_notes => k, p_turnstile_verified => true)->>'id')::uuid AS id
FROM unnest(ARRAY['linked-proof','pending-proof']) k;
DELETE FROM tasks USING intake WHERE tasks.resource_id = intake.id AND k = 'linked-proof';
SELECT is((marketing_lead_request_create_v1(k || '@example.test', 'Company ' || k, p_notes => k,
  p_turnstile_verified => true)->>'id')::uuid, id, 'repair dispatch reuses the lead') FROM intake WHERE k = 'linked-proof';
UPDATE marketing_demo_requests SET organization_id = pg_temp.i('a') WHERE id = (SELECT id FROM intake WHERE k = 'linked-proof');
SELECT is((SELECT count(*)::int FROM tasks JOIN intake ON resource_id = intake.id
  WHERE metadata->>'notes' = k AND organization_id <> pg_temp.i('a')), 2, 'intake created both leads in a separate queue');
INSERT INTO tasks(organization_id, task_type_id, resource_type, resource_id, idempotency_key, status, priority, metadata)
SELECT pg_temp.i('b'), task_type_id, resource_type, resource_id, idempotency_key, status, priority, '{"notes":"foreign"}'
FROM tasks JOIN intake ON resource_id = intake.id WHERE k = 'linked-proof';
UPDATE settings_resolution_log l SET inputs = jsonb_build_object('context',d.context)
FROM workflow_binding_dispatches d JOIN intake i ON i.id = d.resource_id
WHERE (l.organization_id,l.id) = (d.organization_id,d.settings_resolution_id);
SELECT is((SELECT count(*)::int FROM settings_resolution_log WHERE inputs::text LIKE '%linked-proof%'), 2, 'original and replacement queue inputs');
INSERT INTO marketing_demo_requests(id, email, company, notes, ip_hash, marketing)
SELECT id, 'same@example.test', 'Synthetic', 'private', 'synthetic',
       jsonb_build_object('organization_id', pg_temp.i('a'))
FROM ids WHERE key IN ('demo','unowned','other');
UPDATE marketing_demo_requests SET organization_id = pg_temp.i('a') WHERE id = pg_temp.i('demo');
UPDATE marketing_demo_requests SET organization_id = pg_temp.i('b') WHERE id = pg_temp.i('other');
SELECT throws_ok(format('UPDATE marketing_demo_requests SET organization_id = %L WHERE id = %L',
  pg_temp.i('a'), pg_temp.i('other')), '23514', 'demo_conversion_already_linked',
  'a verified link cannot be reassigned to a different tenant');
INSERT INTO bank_accounts(id, organization_id, key, currency, name, bank_name, iban_last4, iban_sha256,
                          account_last4, account_sha256, metadata)
SELECT CASE key WHEN 'a' THEN pg_temp.i('held') ELSE gen_random_uuid() END,
       id, 'primary', 'SAR', 'Synthetic', 'Bank', '1234', '\x01', '5678', '\x02', '{"owner":"private"}'
FROM ids WHERE key IN ('a','b');
INSERT INTO marketplace_disputes(opened_by_organization_id, counterparty_organization_id, status,
                                 title, category, description, resolution, metadata)
SELECT pg_temp.i(x), pg_temp.i(y), s, 'Synthetic', 'private', 'private', 'private', '{"custom":"private"}'
FROM (VALUES ('a','a','resolved'), ('a','a','open'), ('a','b','resolved'),
             ('b','a','rejected'), ('b','b','resolved')) f(x,y,s);
INSERT INTO message_templates(id, organization_id, template_name, event_type, channel, language,
                              subject, body_template, urgency_level)
SELECT CASE key WHEN 'a' THEN pg_temp.i('template') ELSE gen_random_uuid() END,
       id, 'template-' || id, 'shipment_created', 'sms', 'en', 'private', 'private', 'medium'
FROM ids WHERE key IN ('a','b');
INSERT INTO message_templates(organization_id, template_name, event_type, channel, language, body_template, urgency_level)
VALUES (pg_temp.i('a'), 'erased-' || pg_temp.i('template'), 'shipment_created', 'sms', 'en', 'private', 'medium');
INSERT INTO alert_rules(id, organization_id, rule_name, enabled, trigger_source, trigger_conditions, alert_channels, message_template_id)
VALUES (pg_temp.i('rule'), pg_temp.i('a'), 'Synthetic', false, 'synthetic', '{}', '[]', pg_temp.i('template'));
INSERT INTO settings_resolution_log(id, organization_id, category, winning_scope_type, inputs, resolved_at)
SELECT pg_temp.i('log'), id, 'communication_policy', 'tenant', '{"custom":"private"}',
       date_trunc('month', now()) + n * interval '1 second'
FROM ids CROSS JOIN generate_series(1, 3) n WHERE key IN ('a','b');
INSERT INTO addresses(organization_id, client_id, raw_input, city, province, country, sa_short_code, validation_status)
SELECT pg_temp.i(o), pg_temp.i(o || 'c'), 'Synthetic', 'Riyadh', 'Riyadh', 'SA', code, 'pending'
FROM (VALUES ('a','ZYXQ1031'), ('a','ZYXQ1032'), ('b','ZYXQ1032'), ('b','ZYXQ1033'), ('a','ZYXQ1034'), ('a','ZYXQ1036')) x(o,code);
-- Sparse historical patches have no country and differ from today's projection.
INSERT INTO address_versions(organization_id, client_id, address_id, source_type, payload, created_at)
SELECT organization_id, client_id, id, 'legacy', jsonb_build_object('sa_short_code', code), clock_timestamp()
FROM addresses JOIN (VALUES ('ZYXQ1031','ZYXQ1035'), ('ZYXQ1033','ZYXQ1036')) v(current_code,code)
  ON current_code = sa_short_code WHERE organization_id IN (pg_temp.i('a'),pg_temp.i('b'));
SET LOCAL app.address_versioning_skip = '1';
UPDATE addresses SET country = 'AE', sa_short_code = NULL WHERE organization_id = pg_temp.i('a') AND sa_short_code = 'ZYXQ1031';
SET LOCAL app.address_versioning_skip = '0';
INSERT INTO address_code_registry(country_code, code_type, code_value, coordinates, provider_name, formatted_address)
SELECT country, kind, code, 'POINT(44 25)'::geography, provider, 'private'
FROM (VALUES ('SA','sa_short_code','ZYXQ1031','manual'), ('SA','sa_short_code','ZYXQ1032','manual'),
             ('SA','sa_short_code','ZYXQ1033','manual'), ('SA','sa_short_code','ZYXQ1034','here_reference'),
             ('SA','sa_short_code','ZYXQ1035','manual'), ('SA','sa_short_code','ZYXQ1036','manual'),
             ('SA','other','ZYXQ1031','manual'), ('AE','sa_short_code','ZYXQ1031','manual')) x(country,kind,code,provider);
SET CONSTRAINTS ALL IMMEDIATE;

SELECT ok(NOT has_column_privilege('authenticated','public.marketing_demo_requests','organization_id','UPDATE')
  AND NOT has_column_privilege('anon','public.marketing_demo_requests','organization_id','INSERT'),
  'public callers cannot claim a conversion');
SELECT ok(NOT has_function_privilege('service_role','public.tenant_erase_batch_v1(uuid,integer)','EXECUTE')
  AND NOT has_function_privilege('authenticated','public.tenant_exclusive_address_codes_v1(uuid)','EXECUTE'),
  'erasure and cross-tenant code inference remain private');
SELECT throws_ok(format('SELECT tenant_erase_batch_v1(%L)', pg_temp.i('a')), '22023', 'tenant_not_closed', 'open tenant rejected');
INSERT INTO organization_lifecycle(organization_id, status) VALUES (pg_temp.i('a'), 'closed')
ON CONFLICT (organization_id) DO UPDATE SET status = 'closed';
SELECT throws_ok(format('UPDATE marketing_demo_requests SET organization_id = %L WHERE id = %L',
  pg_temp.i('a'), pg_temp.i('unowned')), '23514', 'demo_conversion_tenant_unavailable',
  'a closed tenant cannot receive new conversion links behind the cursor');
SELECT throws_ok(format('SELECT tenant_erase_batch_v1(%L, %L)', pg_temp.i('a'), n),
  '22023', 'invalid_erasure_batch', 'reject invalid batch ' || coalesce(n::text,'null'))
FROM unnest(ARRAY[NULL, 0, -1, 5001]) n;

ALTER TABLE retention_legal_holds RENAME TO absent_holds;
SELECT throws_ok(format('SELECT tenant_erase_batch_v1(%L)', pg_temp.i('a')), '55000','tenant_erasure_preflight_unavailable','missing store');
SELECT throws_ok(format('SELECT tenant_erase_logs_v1(%L)', pg_temp.i('a')), '55000','tenant_erasure_preflight_unavailable','logs without store');
ALTER TABLE absent_holds RENAME TO retention_legal_holds;
ALTER FUNCTION retention_is_held_v1(text,uuid,uuid,timestamptz) RENAME TO absent_helper;
SELECT throws_ok(format('SELECT tenant_erase_logs_v1(%L)', pg_temp.i('a')), '55000','tenant_erasure_preflight_unavailable','missing helper');
SELECT throws_ok(format('SELECT tenant_erase_batch_v1(%L)', pg_temp.i('a')), '55000','tenant_erasure_preflight_unavailable','batch without helper');
ALTER FUNCTION absent_helper(text,uuid,uuid,timestamptz) RENAME TO retention_is_held_v1;
SELECT ok(pg_get_functiondef('public.tenant_erase_batch_v1(uuid,integer)'::regprocedure) !~* 'app[.]audit_raw_operation',
  'tenant erasure does not use a session setting to authorize audit maintenance');
SELECT ok((SELECT erase_step = 0 AND erase_after = '00000000-0000-0000-0000-000000000000' AND erase_files IS NULL FROM organization_lifecycle WHERE organization_id = pg_temp.i('a'))
  AND (SELECT is_active FROM bank_accounts WHERE id = pg_temp.i('held'))
  AND (SELECT count(*) = 3 FROM settings_resolution_log WHERE organization_id = pg_temp.i('a') AND id = pg_temp.i('log')),
  'missing dependencies preserve data and cursor');
CREATE TABLE IF NOT EXISTS public.tenant_support_access_requests(id uuid, organization_id uuid, requested_by uuid,
  reason text, ticket_reference text, requested_resource_scopes jsonb, minutes int);
INSERT INTO users(id, organization_id, email, full_name, user_type, status, access_scope_type)
VALUES (pg_temp.i('rule'), '00000000-0000-0000-0000-000000000000', 'reviewer@example.test', 'Synthetic', 'super_admin', 'active', 'platform');
INSERT INTO tenant_support_access_requests(id, organization_id, requested_by, reason, ticket_reference, requested_resource_scopes, minutes)
VALUES (pg_temp.i('rule'), pg_temp.i('a'), pg_temp.i('rule'), 'Synthetic', 'ticket', '[]', 10);
INSERT INTO retention_legal_holds(relation_name, record_id, reason)
VALUES ('public.tenant_support_access_requests', pg_temp.i('rule'), 'Request hold');
SELECT throws_ok(format('SELECT tenant_erase_batch_v1(%L)', pg_temp.i('a')),
  '55000', 'tenant_erasure_legal_hold', 'step zero protects the ticket before the lifecycle trigger fires');
UPDATE retention_legal_holds SET released_at = now() WHERE reason = 'Request hold';
INSERT INTO retention_legal_holds(relation_name, record_id, reason, starts_at, released_at)
VALUES ('public.bank_accounts', pg_temp.i('held'), 'Synthetic hold', clock_timestamp(), now() + interval '1 day');
SELECT throws_ok(format('SELECT tenant_erase_batch_v1(%L, 1)', pg_temp.i('a')),
  '55000', 'tenant_erasure_legal_hold', 'a held record blocks completion');
SELECT is((SELECT erase_step FROM organization_lifecycle WHERE organization_id = pg_temp.i('a')), 0,
  'a hold leaves the cursor untouched');
UPDATE retention_legal_holds SET released_at = NULL WHERE reason = 'Synthetic hold';
SELECT throws_ok(format('SELECT tenant_erase_batch_v1(%L)', pg_temp.i('a')), '55000', 'tenant_erasure_legal_hold',
  'a hold beginning after transaction start blocks the next statement');
UPDATE retention_legal_holds SET released_at = now() WHERE reason = 'Synthetic hold';
INSERT INTO retention_legal_holds(relation_name, record_id, reason)
SELECT 'public.' || c.relname, l.id, 'Leaf hold' FROM settings_resolution_log l JOIN pg_class c ON c.oid = l.tableoid
WHERE l.organization_id = pg_temp.i('a') AND l.id = pg_temp.i('log') LIMIT 1;
SELECT throws_ok(format('SELECT tenant_erase_logs_v1(%L)', pg_temp.i('a')), '55000', 'tenant_erasure_legal_hold', 'physical log hold');
UPDATE retention_legal_holds SET relation_name = 'public.settings_resolution_log' WHERE reason = 'Leaf hold';
SELECT throws_ok(format('SELECT tenant_erase_batch_v1(%L)', pg_temp.i('a')), '55000', 'tenant_erasure_legal_hold', 'root log hold');
UPDATE retention_legal_holds SET released_at = now() WHERE reason = 'Leaf hold';
CREATE TABLE archive.decision_log_hold_test(id uuid, organization_id uuid);
INSERT INTO archive.decision_log_hold_test VALUES (pg_temp.i('demo'),pg_temp.i('a')), (pg_temp.i('other'),pg_temp.i('b'));
INSERT INTO archiving_history(table_name,partition_name,action,outcome) VALUES ('decision_log','decision_log_hold_test','archive','success');
INSERT INTO retention_legal_holds(relation_name, record_id, reason) VALUES ('public.decision_log_hold_test',pg_temp.i('demo'),'Archived');
SELECT throws_ok(format('SELECT tenant_erase_logs_v1(%L)', pg_temp.i('a')), '55000','tenant_erasure_legal_hold','pre-archive name');
UPDATE retention_legal_holds SET record_id = pg_temp.i('other') WHERE reason = 'Archived';
INSERT INTO retention_legal_holds(relation_name, record_id, reason)
SELECT 'public.settings_resolution_log', id, 'Queue' FROM settings_resolution_log WHERE inputs::text LIKE '%linked-proof%';
SELECT throws_ok(format('SELECT tenant_erase_batch_v1(%L)', pg_temp.i('a')), '55000','tenant_erasure_legal_hold','queue hold');
UPDATE retention_legal_holds SET released_at = now() WHERE reason = 'Queue';
INSERT INTO retention_legal_holds(relation_name, record_id, organization_id, reason)
VALUES ('public.settings_resolution_log', pg_temp.i('log'), pg_temp.i('b'), 'Other tenant');
INSERT INTO retention_legal_holds(relation_name, record_id, reason)
SELECT 'public.address_code_registry', id, 'Synthetic cache hold' FROM address_code_registry
WHERE (country_code,code_type,code_value) = ('SA','sa_short_code','ZYXQ1031');
SELECT throws_ok(format('SELECT tenant_erase_batch_v1(%L, 1)', pg_temp.i('a')),
  '55000', 'tenant_erasure_legal_hold', 'a cache hold blocks erasure before address evidence is lost');
-- Simulate a committed deletion followed by a hold before the audit step.
SAVEPOINT before_delete;
DELETE FROM address_code_registry WHERE (country_code,code_type,code_value) = ('SA','sa_short_code','ZYXQ1031');
UPDATE organization_lifecycle SET erase_step = 18 WHERE organization_id = pg_temp.i('a');
SELECT throws_ok(format('SELECT tenant_erase_batch_v1(%L, 1)', pg_temp.i('a')),
  '55000', 'tenant_erasure_legal_hold', 'the original ID protects its deletion snapshot on resume');
ROLLBACK TO before_delete;
UPDATE retention_legal_holds SET released_at = now() WHERE reason = 'Synthetic cache hold';
CREATE FUNCTION pg_temp.drain() RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
  FOR n IN 1..40 LOOP IF tenant_erase_batch_v1(pg_temp.i('a'), 1) THEN RETURN TRUE; END IF; END LOOP;
  RETURN FALSE;
END $$;
SELECT ok(pg_temp.drain(), 'one-row pages reach completion');
SELECT ok(tenant_erase_logs_v1(pg_temp.i('a')), 'unrelated archive hold allows cleanup');
SELECT is((SELECT array_agg(id) FROM archive.decision_log_hold_test), ARRAY[pg_temp.i('other')], 'other archived row stays held');
SELECT is((SELECT metadata->>'notes' FROM tasks JOIN intake ON resource_id = intake.id WHERE organization_id = pg_temp.i('b')), 'foreign', 'foreign task');
SELECT is((SELECT count(*)::int FROM settings_resolution_log WHERE inputs::text LIKE '%pending-proof%'), 1, 'unrelated queue log');
SELECT is((SELECT count(*)::int FROM tasks JOIN intake ON resource_id = intake.id WHERE metadata->>'notes' = k
  AND k = 'pending-proof'), 1, 'unrelated lead in the same queue survives');
SELECT ok(NOT EXISTS (
  SELECT FROM (SELECT metadata FROM tasks UNION ALL SELECT inputs FROM settings_resolution_log UNION ALL SELECT context FROM workflow_binding_dispatches
    UNION ALL SELECT context FROM workflow_runs UNION ALL SELECT metadata FROM workflow_run_steps
    UNION ALL SELECT jsonb_build_array(row_new,row_old) FROM audit_table_changes) copies
  WHERE metadata::text LIKE '%linked-proof%'),
  'lead copies and raw audit history are cleared');
SELECT is((SELECT jsonb_build_array(email, company, notes, ip_hash, marketing) FROM marketing_demo_requests
  WHERE id = pg_temp.i('demo')), jsonb_build_array('erased-' || pg_temp.i('demo') || '@erased.invalid',
  'Erased', NULL, NULL, '{}'::jsonb), 'only the verified public lead loses contact and marketing content');
SELECT is((SELECT count(*)::int FROM marketing_demo_requests WHERE id IN (pg_temp.i('other'),pg_temp.i('unowned'))
  AND email = 'same@example.test' AND notes = 'private'), 2, 'matching contacts and claimed tenant IDs do not establish ownership');
SELECT is((SELECT jsonb_build_array(key, currency, is_active, name, bank_name, iban_last4, iban_sha256,
  account_last4, account_sha256, metadata) FROM bank_accounts WHERE id = pg_temp.i('held')),
  '["primary","SAR",false,null,null,null,null,null,null,{}]'::jsonb, 'preserve bank references without account derivatives');
SELECT is((SELECT account_last4 FROM bank_accounts WHERE organization_id = pg_temp.i('b') AND key = 'primary'),
  '5678', 'another account with the same key is unchanged');
SELECT is((SELECT count(*)::int FROM marketplace_disputes WHERE opened_by_organization_id = pg_temp.i('a')
  AND counterparty_organization_id = pg_temp.i('a') AND status = 'resolved' AND title = 'Erased'
  AND category = 'general' AND description IS NULL AND resolution IS NULL AND metadata = '{}'), 1,
  'closed single-tenant dispute loses free text');
SELECT is((SELECT count(*)::int FROM marketplace_disputes WHERE opened_by_organization_id IN (pg_temp.i('a'),pg_temp.i('b'))
  AND description = 'private' AND resolution = 'private'), 4, 'both orientations of shared cases, open and unrelated cases stay intact');
SELECT is((SELECT count(*)::int FROM message_templates WHERE organization_id = pg_temp.i('a') AND archived
  AND body_template = 'Erased'), 2, 'both templates survive a conflicting replacement name');
SELECT is((SELECT body_template FROM message_templates m JOIN alert_rules r
  ON (r.message_template_id,r.organization_id) = (m.id,m.organization_id)
  WHERE r.id = pg_temp.i('rule') AND m.archived AND m.subject IS NULL), 'Erased', 'referenced template is archived in place');
SELECT is((SELECT body_template FROM message_templates WHERE organization_id = pg_temp.i('b')
  AND template_name = 'template-' || pg_temp.i('b')), 'private', 'other template is unchanged');
SELECT is((SELECT array_agg(organization_id) FROM settings_resolution_log WHERE id = pg_temp.i('log')),
  array_fill(pg_temp.i('b'), ARRAY[3]), 'repeated log UUIDs at every timestamp survive only for the other tenant');
SELECT is((SELECT count(*)::int FROM address_code_registry WHERE country_code = 'SA' AND code_type = 'sa_short_code'
  AND code_value = 'ZYXQ1031'), 0, 'remove an exclusive cached code before clearing the address');
SELECT is((SELECT count(*)::int FROM address_code_registry WHERE code_value IN ('ZYXQ1031','ZYXQ1032','ZYXQ1033','ZYXQ1034')
  AND formatted_address = 'private'), 5, 'keep foreign, shared, reference, other-country and other-kind entries');
SELECT is((SELECT count(*)::int FROM address_code_registry WHERE code_value = 'ZYXQ1035'),
  0, 'an exclusive historical address code is erased');
SELECT is((SELECT formatted_address FROM address_code_registry WHERE code_value = 'ZYXQ1036'),
  'private', 'a historical reference from another tenant protects a shared code');
SELECT is((SELECT count(*)::int FROM addresses WHERE organization_id = pg_temp.i('a') AND sa_short_code IS NOT NULL),
  0, 'normal address erasure still runs');
SELECT is((SELECT count(*)::int FROM audit_table_changes WHERE table_name = 'marketing_demo_requests'
  AND pk ->> 'id' = pg_temp.i('demo')::text AND (row_new IS NOT NULL OR row_old IS NOT NULL)), 0,
  'snapshots before and after a verified conversion are cleared');
SELECT is((SELECT count(*)::int FROM audit_table_changes WHERE table_name = 'address_code_registry'
  AND coalesce(row_old,row_new) ->> 'code_value' = 'ZYXQ1031'
  AND coalesce(row_old,row_new) ->> 'country_code' = 'SA'
  AND coalesce(row_old,row_new) ->> 'code_type' = 'sa_short_code'), 0, 'no cached address left in deletion snapshots');
SELECT is((SELECT count(*)::int FROM audit_table_changes WHERE table_name = 'marketing_demo_requests'
  AND pk ->> 'id' = pg_temp.i('unowned')::text AND row_new ->> 'notes' = 'private'), 1,
  'unverified public lead audit history is untouched');
SELECT is((SELECT count(*)::int FROM audit_table_changes WHERE table_name = 'marketplace_disputes'
  AND row_new ->> 'opened_by_organization_id' = pg_temp.i('a')::text
  AND row_new ->> 'counterparty_organization_id' = pg_temp.i('b')::text
  AND row_new ->> 'description' = 'private'), 1, 'shared dispute evidence is preserved');
SELECT ok(tenant_erase_batch_v1(pg_temp.i('a'), 1), 'completed erasure is idempotent');
SELECT * FROM finish();
ROLLBACK;
