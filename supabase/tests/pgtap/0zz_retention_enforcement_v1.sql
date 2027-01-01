BEGIN;
SET LOCAL timezone TO 'UTC';
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(59);

SELECT has_table('public', 'retention_policy_rules', 'retention policy catalog exists');
SELECT has_table('public', 'retention_legal_holds', 'legal holds table exists');
SELECT has_function('public', 'run_retention_enforcement_v1', ARRAY['integer','timestamp with time zone'], 'retention worker exists');
SELECT has_function('public', 'retention_delete_batch_v1', ARRAY['text','integer','timestamp with time zone'], 'screened retention delete helper exists');

SELECT has_table('public', 'retention_erasure_replay', 'erasure events exist');
SELECT is((SELECT array_agg(rule_key ORDER BY rule_key) FROM public.retention_policy_rules WHERE enabled),
  ARRAY['address_code_registry'], 'only pre-existing cache expiry is active');
SELECT ok(NOT EXISTS (SELECT FROM cron.job WHERE command ILIKE '%run_retention_enforcement_v1%'),
  'no new destructive worker is scheduled');
SELECT ok((SELECT count(*) = 3 AND bool_and(c.relrowsecurity AND
  NOT has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AND
  NOT has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE'))
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
    AND c.relname IN ('retention_policy_rules','retention_legal_holds','retention_erasure_replay')),
  'all retention tables are private with RLS');
SELECT ok(NOT has_table_privilege('service_role', 'public.retention_policy_rules', 'INSERT,UPDATE,DELETE,TRUNCATE')
  AND NOT has_table_privilege('service_role', 'public.retention_erasure_replay', 'INSERT,UPDATE,DELETE,TRUNCATE')
  AND has_table_privilege('service_role', 'public.retention_legal_holds', 'INSERT')
  AND has_table_privilege('service_role', 'public.retention_legal_holds', 'UPDATE'),
  'service can manage holds without repointing deletion or changing the ledger');
SELECT ok((SELECT count(*) = 3 AND bool_and(p.prosecdef
  AND has_function_privilege('service_role', p.oid, 'EXECUTE')
  AND NOT has_function_privilege('anon', p.oid, 'EXECUTE')
  AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN ('run_retention_enforcement_v1','retention_delete_batch_v1','cleanup_expired_address_code_registry_v1')),
  'all three definers are service-only');
SELECT ok((SELECT count(*) = 6 AND bool_and(
  NOT has_function_privilege('anon', p.oid, 'EXECUTE')
  AND NOT has_function_privilege('authenticated', p.oid, 'EXECUTE'))
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN ('retention_is_shared_v1','retention_is_held_v1','retention_record_key_v1',
                      'validate_retention_policy_rule_v1','guard_retention_closure_v1','assert_retention_batch_target_v1')),
  'client roles cannot execute helper or trigger functions');
SELECT ok(
  (SELECT count(*) FROM public.retention_policy_rules WHERE rule_key IN (
    'demo_requests','bank_accounts','marketplace_disputes','message_templates',
    'audit_metadata','settings_metadata','communications','driver_applicants'
  )) = 8,
  'named retention categories are catalogued'
);
SELECT ok(
  (SELECT schema #>> '{properties,retention_days,maximum}' FROM public.schema_registry
   WHERE category = 'retention_policy' AND is_active) = '2190',
  'retention policy schema carries the bounded maximum'
);
SELECT throws_ok(
  $$SELECT public.run_retention_enforcement_v1(0, now())$$,
  '22023', 'Retention enforcement batch must be between 1 and 50000',
  'retention worker rejects an empty batch'
);
SELECT throws_ok(
  $$INSERT INTO public.retention_policy_rules(rule_key, category, relation_name, timestamp_column, retention_days)
    VALUES ('synthetic_bad_target', 'synthetic', 'public.good;drop', 'created_at', 30)$$,
  '22023', 'retention rule identifiers are invalid',
  'retention policy rejects an unsafe dynamic relation target'
);

SELECT throws_ok(
  $$UPDATE public.retention_policy_rules SET enabled = TRUE, timestamp_column = 'company' WHERE rule_key = 'demo_requests'$$,
  '22023', 'Invalid retention table, UUID id, timestamp or state column: demo_requests',
  'an existing non-timestamp column cannot drive deletion'
);

SELECT throws_ok(
  $$UPDATE public.retention_policy_rules SET enabled = TRUE WHERE rule_key = 'shipment_records'$$,
  '22023', 'Catalog-only rule lacks an erasure contract: shipment_records', 'a toggle cannot enable unowned erasure');

SELECT ok((SELECT NOT enabled AND config @> '{"catalog_only":true}' FROM public.retention_policy_rules
  WHERE rule_key = 'audit_metadata' AND relation_name = 'public.audit_table_changes'),
  'audit retention is catalog-only');
SELECT is(public.retention_delete_batch_v1('audit_metadata', 10, now()), 0,
  'the generic worker skips the catalogued audit policy');
SELECT throws_ok(
  $$UPDATE public.retention_policy_rules SET enabled = TRUE WHERE rule_key = 'audit_metadata'$$,
  '22023', 'Audit retention requires prefix-only purge', 'the audit policy cannot be enabled');
SELECT throws_ok(
  $$UPDATE public.retention_policy_rules SET enabled = TRUE, config = '{}',
    relation_name = 'public.marketing_demo_requests' WHERE rule_key = 'audit_metadata'$$,
  '22023', 'Audit retention requires prefix-only purge', 'the audit rule key cannot be repurposed');
SELECT throws_ok(
  $$INSERT INTO public.retention_policy_rules(rule_key, category, relation_name, timestamp_column, retention_days, enabled)
    VALUES ('alias_rule', 'synthetic', 'public.audit_table_changes', 'created_at', 90, TRUE)$$,
  '22023', 'Audit retention requires prefix-only purge', 'a different rule and category cannot target the audit table');
SELECT throws_ok(
  $$UPDATE public.retention_policy_rules SET enabled = TRUE, relation_name = 'public.audit_table_changes_p0',
    timestamp_column = 'created_at' WHERE rule_key = 'demo_requests'$$,
  '22023', 'Audit retention requires prefix-only purge', 'a policy cannot target an audit partition');

-- Simulate a stale policy restored without write-time validation. The worker
-- checks the resolved table even if the stored name uses quoted identifiers.
ALTER TABLE public.retention_policy_rules DISABLE TRIGGER retention_policy_rules_validate;
INSERT INTO public.retention_policy_rules(rule_key, category, relation_name, timestamp_column, retention_days, enabled)
  VALUES ('stale_alias', 'synthetic', 'public."audit_table_changes"', 'created_at', 90, TRUE);
ALTER TABLE public.retention_policy_rules ENABLE TRIGGER retention_policy_rules_validate;
SELECT throws_ok($$SELECT public.retention_delete_batch_v1('stale_alias', 10, '-infinity')$$,
  '22023', 'Audit retention requires prefix-only purge', 'execution independently rejects a restored audit alias');
DELETE FROM public.retention_policy_rules WHERE rule_key = 'stale_alias';

CREATE TEMP TABLE retention_shared_parent (id UUID PRIMARY KEY);
CREATE TEMP TABLE retention_shared_child (id UUID PRIMARY KEY, parent_id UUID REFERENCES retention_shared_parent(id));
INSERT INTO retention_shared_parent VALUES (gen_random_uuid());
INSERT INTO retention_shared_child VALUES (gen_random_uuid(), (SELECT id FROM retention_shared_parent));
SELECT ok(public.retention_is_shared_v1('pg_temp.retention_shared_parent'::regclass, (SELECT id FROM retention_shared_parent)),
  'shared-record guard preserves a referenced row');
DELETE FROM retention_shared_child;
SELECT ok(NOT public.retention_is_shared_v1('pg_temp.retention_shared_parent'::regclass, (SELECT id FROM retention_shared_parent)),
  'shared-record guard releases an unreferenced row');

INSERT INTO public.address_code_registry(country_code,code_type,code_value,coordinates,resolved_at,expires_at)
  VALUES ('ZZ','retention','HELD',ST_SetSRID(ST_MakePoint(46.7,24.7),4326)::geography,'1999-01-01Z','1999-01-02Z');
INSERT INTO public.retention_legal_holds(relation_name, record_id, reason, starts_at)
  SELECT 'public.address_code_registry', id, 'cache hold', '2000-01-01Z'
  FROM public.address_code_registry WHERE country_code = 'ZZ' AND code_type = 'retention' AND code_value = 'HELD';
SELECT is(public.cleanup_expired_address_code_registry_v1(10, '1999-12-01Z'), 0,
  'a backdated cutoff cannot bypass a currently active hold');
UPDATE public.retention_legal_holds SET released_at = '2000-01-02Z' WHERE relation_name = 'public.address_code_registry';
SELECT is(public.cleanup_expired_address_code_registry_v1(10, '2000-01-03Z'), 1,
  'the existing cache path expires a released row');
SELECT ok(EXISTS (SELECT FROM public.retention_erasure_replay e JOIN public.retention_legal_holds h
  ON e.record_id = h.record_id AND e.relation_name = h.relation_name WHERE e.record_key = jsonb_build_object('id', h.record_id)
    AND e.relation_name = 'public.address_code_registry' AND e.organization_id IS NULL),
  'a cache event contains only the stable UUID key');

CREATE TEMP TABLE retention_demo_ids(kind TEXT PRIMARY KEY, id UUID NOT NULL);
INSERT INTO public.marketing_demo_requests(id, created_at, email, company, notes)
VALUES
  (gen_random_uuid(), '2000-11-16T12:00:00Z', 'due@example.test', 'Synthetic', 'due'),
  (gen_random_uuid(), '2000-11-17T12:00:00Z', 'boundary@example.test', 'Synthetic', 'boundary'),
  (gen_random_uuid(), '2000-11-18T12:00:00Z', 'fresh@example.test', 'Synthetic', 'fresh')
RETURNING id;
UPDATE public.marketing_demo_requests SET retention_closed_at = created_at
WHERE email IN ('due@example.test', 'fresh@example.test', 'boundary@example.test');
INSERT INTO public.marketing_demo_requests(created_at, email, company) VALUES ('1999-01-01Z', 'open@example.test', 'Synthetic');
INSERT INTO retention_demo_ids(kind, id)
SELECT CASE notes WHEN 'due' THEN 'due' WHEN 'boundary' THEN 'boundary' ELSE 'fresh' END, id
FROM public.marketing_demo_requests WHERE email LIKE '%@example.test' AND notes IN ('due','boundary','fresh');
INSERT INTO public.retention_legal_holds(relation_name, record_id, reason, starts_at)
SELECT 'public.marketing_demo_requests', id, 'synthetic dispute hold', '2000-12-01Z'
FROM retention_demo_ids WHERE kind = 'boundary';

UPDATE public.retention_policy_rules SET enabled = FALSE WHERE rule_key = 'demo_requests';
SELECT is(public.retention_delete_batch_v1('demo_requests', 5, '2000-12-17T12:00:00Z'), 0, 'disabled rule cannot delete');
UPDATE public.retention_policy_rules SET enabled = TRUE WHERE rule_key = 'demo_requests';
SET LOCAL ROLE service_role;
SELECT lives_ok($$SELECT public.run_retention_enforcement_v1(50000, '2000-12-17T12:00:00Z'::timestamptz)$$,
  'retention worker processes fixed-clock synthetic intake rows');
RESET ROLE;
SELECT ok(EXISTS (SELECT 1 FROM public.marketing_demo_requests WHERE email = 'open@example.test'),
  'an old open request is still needed');
SELECT is((SELECT count(*) FROM public.marketing_demo_requests r JOIN retention_demo_ids i ON i.id = r.id WHERE i.kind = 'due'), 0::bigint,
  'due demo request is erased');
SELECT is((SELECT count(*) FROM public.marketing_demo_requests r JOIN retention_demo_ids i ON i.id = r.id WHERE i.kind = 'boundary'), 1::bigint,
  'held boundary demo request is retained');
SELECT is((SELECT count(*) FROM public.marketing_demo_requests r JOIN retention_demo_ids i ON i.id = r.id WHERE i.kind = 'fresh'), 1::bigint,
  'fresh demo request is retained');
UPDATE public.retention_legal_holds SET released_at = '2000-12-17T12:01:00Z' WHERE relation_name = 'public.marketing_demo_requests';
SELECT is((SELECT count(*) FROM public.retention_erasure_replay e JOIN retention_demo_ids i ON i.id = e.record_id WHERE i.kind = 'due'), 1::bigint,
  'erasure replay ledger records the erased tenant row');
SELECT is(public.retention_delete_batch_v1('demo_requests', 5, '2000-12-17T12:01:00Z'), 1,
  'boundary request expires on release');
SELECT is(public.retention_delete_batch_v1('demo_requests', 5, '2000-12-17T12:01:00Z'), 0,
  'no new events on an empty retry');

-- Mirror the audit key and partition layout with synthetic rows. Recreate an erased row
-- and erase it again alongside a second due timestamp in the same batch.
CREATE TABLE public.retention_fixture (
  id UUID, organization_id UUID, created_at TIMESTAMPTZ,
  PRIMARY KEY (id, organization_id, created_at)
) PARTITION BY HASH (organization_id);
CREATE TABLE public.retention_fixture_p0 PARTITION OF public.retention_fixture
  FOR VALUES WITH (MODULUS 1, REMAINDER 0) PARTITION BY RANGE (created_at);
CREATE TABLE public.retention_fixture_jan PARTITION OF public.retention_fixture_p0
  FOR VALUES FROM ('2001-01-01') TO ('2001-02-01');
CREATE TABLE public.settings_resolution_log_retention_jan PARTITION OF public.settings_resolution_log_p0
  FOR VALUES FROM ('2001-01-01') TO ('2001-02-01');
CREATE TABLE public.finance_events_retention_jan PARTITION OF public.finance_events_p0
  FOR VALUES FROM ('2001-01-01') TO ('2001-02-01');

CREATE TEMP TABLE tenant_pair AS SELECT gen_random_uuid() AS id, gen_random_uuid() AS held,
  gen_random_uuid() AS due, gen_random_uuid() AS reporter, gen_random_uuid() AS incident;
GRANT SELECT ON tenant_pair TO authenticated;
INSERT INTO public.organizations(id, name, slug)
  SELECT held, 'Hold fixture', 'hold-' || held FROM tenant_pair
  UNION ALL SELECT due, 'Due fixture', 'due-' || due FROM tenant_pair;
INSERT INTO public.retention_fixture(id, organization_id, created_at)
  SELECT p.id, p.due, d.at_time
  FROM tenant_pair p CROSS JOIN (VALUES ('2001-01-01Z'::timestamptz), ('2001-01-31Z'::timestamptz)) d(at_time)
  UNION ALL SELECT id, held, '2001-01-01Z' FROM tenant_pair;
INSERT INTO public.retention_legal_holds(relation_name, record_id, organization_id, reason, starts_at)
  SELECT 'public.retention_fixture', id, held, 'tenant root hold', '2001-02-01Z' FROM tenant_pair
  UNION ALL SELECT 'public.retention_fixture_jan', id, due, 'leaf hold', '2001-02-01Z' FROM tenant_pair;
INSERT INTO public.retention_policy_rules(rule_key, category, relation_name, timestamp_column, retention_days, enabled)
  VALUES ('fixture_rows', 'synthetic', 'public.retention_fixture', 'created_at', 90, TRUE);
UPDATE public.retention_policy_rules SET enabled = TRUE WHERE rule_key = 'settings_metadata';
SELECT is(public.retention_delete_batch_v1('fixture_rows', 10, '2001-04-15Z'), 0,
  'both root and physical partition holds protect the matching tenant');
UPDATE public.retention_legal_holds SET released_at = '2001-04-14Z' WHERE relation_name = 'public.retention_fixture_jan';
SET LOCAL timezone TO 'Asia/Riyadh';
SELECT is(public.retention_delete_batch_v1('fixture_rows', 10, '2001-04-15Z'), 1,
  'only one timestamp in the released tenant is due');
SET LOCAL timezone TO 'UTC';
SELECT ok(EXISTS (SELECT FROM public.retention_erasure_replay e JOIN tenant_pair p ON p.id = e.record_id
  WHERE e.organization_id = p.due AND e.relation_name = 'public.retention_fixture_jan'
    AND e.root_relation_name = 'public.retention_fixture' AND e.record_key =
      jsonb_build_object('id', p.id, 'organization_id', p.due, 'created_at', '2001-01-01Z'::timestamptz)),
  'erasure event stores the exact UTC key, tenant and physical partition');
SELECT is((SELECT count(*) FROM public.retention_fixture_jan t
  JOIN public.retention_erasure_replay e ON e.record_key = public.retention_record_key_v1('public.retention_fixture', to_jsonb(t))),
  0::bigint, 'no erased key matches the fresh timestamp or held tenant');
INSERT INTO public.retention_fixture(id, organization_id, created_at)
  SELECT id, due, '2001-01-01Z' FROM tenant_pair;
SELECT is(public.retention_delete_batch_v1('fixture_rows', 10, '2001-05-15Z'), 2,
  'two due timestamps in one leaf do not conflict');
SELECT ok((SELECT count(DISTINCT e.id) = 3 AND count(DISTINCT e.record_key) = 2
  FROM public.retention_erasure_replay e JOIN tenant_pair p ON p.id = e.record_id AND p.due = e.organization_id),
  'a later erasure of the identical key gets a new event ID');
SELECT is((SELECT organization_id FROM public.retention_fixture_jan), (SELECT held FROM tenant_pair),
  'the other organization remains held');

INSERT INTO public.settings_resolution_log(id, organization_id, category, winning_scope_type, resolved_at)
  SELECT p.id, p.due, 'test', 'tenant', d.at_time FROM tenant_pair p
  CROSS JOIN (VALUES ('2001-01-01Z'::timestamptz), ('2001-01-31Z'::timestamptz)) d(at_time);
SELECT is(public.retention_delete_batch_v1('settings_metadata', 10, '2001-04-15Z'), 1,
  'only the older settings resolution is due');
SELECT is((SELECT record_key FROM public.retention_erasure_replay WHERE relation_name = 'public.settings_resolution_log_retention_jan'),
  (SELECT jsonb_build_object('id', id, 'organization_id', due, 'resolved_at', '2001-01-01Z'::timestamptz) FROM tenant_pair),
  'settings ledger includes the distinct resolved_at primary key column');
SELECT is((SELECT resolved_at FROM public.settings_resolution_log_retention_jan), '2001-01-31Z'::timestamptz,
  'fresh resolution survives');
SELECT throws_ok($$SELECT public.retention_record_key_v1('public.settings_resolution_log', jsonb_build_object('id', gen_random_uuid()))$$,
  '22023', NULL, 'partial primary keys are rejected');

-- The normal same-tenant writer can submit incidents, even with arbitrary metadata.
INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
  SELECT reporter, due, reporter || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant' FROM tenant_pair;
SELECT set_config('request.jwt.claims', jsonb_build_object('sub', reporter, 'role', 'authenticated')::text, true),
       set_config('request.jwt.claim.sub', reporter::text, true), set_config('request.jwt.claim.role', 'authenticated', true)
  FROM tenant_pair;
SET LOCAL ROLE authenticated;
SELECT ok(public.user_can_write(), 'the incident reporter has write access');
SELECT throws_ok($$INSERT INTO public.fieldops_v2_incidents
  (organization_id,reported_by_user_id,type_id,severity,metadata,retention_closed_at)
  SELECT due, reporter, 'breakdown','low','{"retention_state":"closed"}','1998-01-01Z' FROM tenant_pair$$,
  '42501', 'Retention closure cannot be supplied on intake', 'an authorized reporter cannot backdate closure');
SELECT lives_ok($$INSERT INTO public.fieldops_v2_incidents
  (id,organization_id,reported_by_user_id,type_id,severity,metadata,created_at)
  SELECT incident, due, reporter, 'breakdown','low','{"retention_state":"closed"}','1999-01-01Z' FROM tenant_pair$$,
  'ordinary intake succeeds');
RESET ROLE;
UPDATE public.retention_policy_rules SET enabled = TRUE WHERE rule_key = 'field_incidents';
SELECT is(public.retention_delete_batch_v1('field_incidents', 10, '2001-04-15Z'), 0,
  'caller metadata and age alone cannot close an investigation');
SET LOCAL ROLE service_role;
SELECT throws_ok($$UPDATE public.fieldops_v2_incidents SET retention_closed_at = '1998-01-01Z'
  WHERE created_at = '1999-01-01Z'$$, '22023', 'Retention closure outside record lifetime', 'closure must follow intake');
UPDATE public.fieldops_v2_incidents SET retention_closed_at = '2000-01-01Z' WHERE created_at = '1999-01-01Z';
SELECT is(public.retention_delete_batch_v1('field_incidents', 10, '2001-04-15Z'), 1,
  'a trusted closure can qualify after the retention period');
RESET ROLE;

-- Real polymorphic bank references, including the historical balance alias.
SELECT throws_ok($$UPDATE public.retention_policy_rules SET config = '{"preserve_reconciled":false}'
  WHERE rule_key = 'bank_accounts'$$, '22023', 'Bank retention must preserve reconciliation records',
  'a policy cannot turn off finance protection');
UPDATE public.retention_policy_rules SET enabled = TRUE WHERE rule_key = 'bank_accounts';
INSERT INTO public.bank_accounts(organization_id, key, currency, is_active, created_at, updated_at)
  SELECT due, key, 'sar', key = 'active', '2000-01-01Z', '2000-02-01Z' FROM tenant_pair
  CROSS JOIN unnest(ARRAY['account','subject','legacy','reconciled','active','unused','closed']) key;
INSERT INTO public.organization_lifecycle(organization_id,status,changed_at)
  SELECT due,'closed','2000-02-01Z' FROM tenant_pair
  ON CONFLICT (organization_id) DO UPDATE SET status = EXCLUDED.status, changed_at = EXCLUDED.changed_at;
UPDATE public.bank_accounts SET retention_closed_at = '2000-02-01Z'
WHERE organization_id = (SELECT due FROM tenant_pair) AND NOT is_active AND key <> 'unused';
INSERT INTO public.finance_events(organization_id,event_type,direction,amount,currency,
  account_type,account_id,subject_type,subject_id,occurred_at)
  SELECT b.organization_id, 'bank_statement', 'in', 1, 'sar',
    CASE b.key WHEN 'legacy' THEN 'bank' ELSE 'bank_account' END,
    CASE WHEN b.key <> 'subject' THEN b.id END,
    'bank_account', CASE WHEN b.key = 'subject' THEN b.id END, '2001-01-01Z'
  FROM public.bank_accounts b JOIN tenant_pair p ON p.due = b.organization_id
  WHERE b.key IN ('account','subject','legacy');
INSERT INTO public.bank_recon_matches(organization_id,bank_statement_event_id,bank_statement_occurred_at,
  resource_type,resource_id,matched_amount,currency)
  SELECT b.organization_id, f.id, f.occurred_at, 'bank_account', b.id, 1, 'sar'
  FROM public.bank_accounts b JOIN public.finance_events_retention_jan f ON f.organization_id = b.organization_id
  WHERE b.key = 'reconciled' AND f.account_type = 'bank';
SELECT is(public.retention_delete_batch_v1('bank_accounts', 10, '2001-04-15Z'), 1,
  'only the unreferenced account with confirmed closure is eligible');
SELECT is((SELECT b.key FROM public.bank_accounts b JOIN tenant_pair p ON b.organization_id = p.due
  WHERE NOT b.is_active AND b.retention_closed_at IS NULL), 'unused',
  'a disabled-only account survives even after tenant closure');
SELECT is((SELECT array_agg(b.key ORDER BY b.key) FROM public.bank_accounts b JOIN tenant_pair p ON b.organization_id = p.due),
  ARRAY['account','active','legacy','reconciled','subject','unused'], 'account, subject, reconciliation and active records survive');

SELECT * FROM finish();
ROLLBACK;
