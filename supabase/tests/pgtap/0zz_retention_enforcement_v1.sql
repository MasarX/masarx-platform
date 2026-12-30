BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(37);

SELECT has_table('public', 'retention_policy_rules', 'retention policy catalog exists');
SELECT has_table('public', 'retention_legal_holds', 'legal holds table exists');
SELECT has_table('public', 'retention_backup_expiry', 'backup expiry metadata exists');
SELECT has_table('public', 'retention_backup_inventory', 'backup inventory exists');
SELECT has_table('public', 'retention_restore_replays', 'durable restore replay metadata exists');
SELECT has_function('public', 'run_retention_enforcement_v1', ARRAY['integer','timestamp with time zone'], 'retention worker exists');
SELECT has_function('public', 'retention_delete_batch_v1', ARRAY['text','text','text','text','text','text[]','text','timestamp with time zone','integer','integer'], 'screened retention delete helper exists');
SELECT has_function('public', 'expire_backup_metadata_v1', ARRAY['integer','timestamp with time zone'], 'backup expiry worker exists');
SELECT has_function('public', 'expire_archive_partitions_v1', ARRAY['timestamp with time zone'], 'archive expiry worker exists');
SELECT has_function('public', 'replay_erasure_after_restore_v1', ARRAY['uuid','timestamp with time zone'], 'restore replay exists');

SELECT ok(
  has_function_privilege('service_role', 'public.run_retention_enforcement_v1(integer,timestamptz)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.run_retention_enforcement_v1(integer,timestamptz)', 'EXECUTE')
  AND NOT has_function_privilege('authenticated', 'public.run_retention_enforcement_v1(integer,timestamptz)', 'EXECUTE'),
  'retention worker is service-only'
);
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

CREATE TEMP TABLE retention_shared_parent (id UUID PRIMARY KEY);
CREATE TEMP TABLE retention_shared_child (id UUID PRIMARY KEY, parent_id UUID REFERENCES retention_shared_parent(id));
INSERT INTO retention_shared_parent VALUES (gen_random_uuid());
INSERT INTO retention_shared_child VALUES (gen_random_uuid(), (SELECT id FROM retention_shared_parent));
SELECT ok(public.retention_is_shared_v1('pg_temp.retention_shared_parent'::regclass, (SELECT id FROM retention_shared_parent)),
  'shared-record guard preserves a referenced row');
DELETE FROM retention_shared_child;
SELECT ok(NOT public.retention_is_shared_v1('pg_temp.retention_shared_parent'::regclass, (SELECT id FROM retention_shared_parent)),
  'shared-record guard releases an unreferenced row');

CREATE TEMP TABLE retention_demo_ids(kind TEXT PRIMARY KEY, id UUID NOT NULL);
INSERT INTO public.marketing_demo_requests(id, created_at, email, company, notes)
VALUES
  (gen_random_uuid(), '2026-11-16T12:00:00Z', 'due@example.test', 'Synthetic', 'due'),
  (gen_random_uuid(), '2026-11-17T12:00:00Z', 'boundary@example.test', 'Synthetic', 'boundary'),
  (gen_random_uuid(), '2026-11-18T12:00:00Z', 'fresh@example.test', 'Synthetic', 'fresh')
RETURNING id;
INSERT INTO retention_demo_ids(kind, id)
SELECT CASE notes WHEN 'due' THEN 'due' WHEN 'boundary' THEN 'boundary' ELSE 'fresh' END, id
FROM public.marketing_demo_requests WHERE email LIKE '%@example.test' AND notes IN ('due','boundary','fresh');
INSERT INTO public.retention_legal_holds(relation_name, record_id, reason)
SELECT 'public.marketing_demo_requests', id, 'synthetic dispute hold'
FROM retention_demo_ids WHERE kind = 'boundary';

SELECT lives_ok($$SELECT public.run_retention_enforcement_v1(50000, '2026-12-17T12:00:00Z'::timestamptz)$$,
  'retention worker processes fixed-clock synthetic intake rows');
SELECT is((SELECT count(*) FROM public.marketing_demo_requests r JOIN retention_demo_ids i ON i.id = r.id WHERE i.kind = 'due'), 0::bigint,
  'due demo request is erased');
SELECT is((SELECT count(*) FROM public.marketing_demo_requests r JOIN retention_demo_ids i ON i.id = r.id WHERE i.kind = 'boundary'), 1::bigint,
  'held boundary demo request is retained');
SELECT is((SELECT count(*) FROM public.marketing_demo_requests r JOIN retention_demo_ids i ON i.id = r.id WHERE i.kind = 'fresh'), 1::bigint,
  'fresh demo request is retained');
UPDATE public.retention_legal_holds SET released_at = '2026-12-17T12:01:00Z' WHERE relation_name = 'public.marketing_demo_requests';
SELECT is((SELECT count(*) FROM public.retention_erasure_replay e JOIN retention_demo_ids i ON i.id = e.record_id WHERE i.kind = 'due'), 1::bigint,
  'erasure replay ledger records the erased tenant row');
SELECT ok(
  (SELECT position('replayed_at IS NULL' IN pg_get_functiondef('public.replay_erasure_after_restore_v1(uuid,timestamptz)'::regprocedure)) = 0),
  'restore replay remains repeatable for every isolated restore');

SELECT throws_ok(
  $$SELECT public.register_backup_expiry_v1('synthetic','database_snapshot','too-long','2026-12-01T00:00:00Z','2026-12-31T00:00:01Z')$$,
  '22023', 'Backup expiry must be no later than 30 days after creation',
  'backup metadata rejects expiry beyond the approved window'
);
SELECT lives_ok(
  $$SELECT public.register_backup_expiry_v1('synthetic','database_snapshot','due','2026-11-01T00:00:00Z','2026-11-20T00:00:00Z')$$,
  'backup metadata accepts a bounded expiry'
);
SELECT is((SELECT count(*) FROM public.retention_backup_inventory WHERE provider = 'synthetic' AND source_id = 'due'), 1::bigint,
  'backup registration creates a current-copy inventory row');
SELECT is(public.expire_backup_metadata_v1(50000, '2026-12-01T00:00:00Z'::timestamptz), 1,
  'expired backup inventory is destroyed');
SELECT is((SELECT count(*) FROM public.retention_backup_inventory WHERE provider = 'synthetic' AND source_id = 'due'), 0::bigint,
  'expired backup is removed from the current-copy inventory');
SELECT ok((SELECT destroyed_at IS NOT NULL FROM public.retention_backup_expiry WHERE provider = 'synthetic' AND source_id = 'due'),
  'expired backup keeps an auditable destruction timestamp');
SELECT lives_ok(
  $$SELECT public.register_backup_expiry_v1('synthetic','database_snapshot','missing-inventory','2026-11-01T00:00:00Z','2026-11-20T00:00:00Z')$$,
  'backup inventory failure fixture is registered'
);
DELETE FROM public.retention_backup_inventory WHERE provider = 'synthetic' AND source_id = 'missing-inventory';
SELECT throws_ok(
  $$SELECT public.expire_backup_metadata_v1(50000, '2026-12-01T00:00:00Z'::timestamptz)$$,
  'XX001', 'Backup inventory is missing for an expired copy',
  'backup expiry fails closed when its current-copy inventory is incomplete'
);

CREATE TABLE archive.retention_expiry_fixture (id UUID PRIMARY KEY);
INSERT INTO public.archiving_history(table_name, partition_name, action, retention_months, policy, partition_end, outcome)
VALUES ('synthetic_retention', 'retention_expiry_fixture', 'archive', 1, 'archive', '2020-01-01T00:00:00Z', 'success');
SELECT is((SELECT count(*) FROM public.expire_archive_partitions_v1('2026-12-17T12:00:00Z') WHERE dropped), 1::bigint,
  'expired archive-schema partition is dropped');
SELECT is(to_regclass('archive.retention_expiry_fixture')::text, NULL::text,
  'expired archive partition is absent after expiry');

CREATE TABLE archive.retention_hold_fixture (id UUID PRIMARY KEY);
INSERT INTO public.archiving_history(table_name, partition_name, action, retention_months, policy, partition_end, outcome)
VALUES ('synthetic_retention', 'retention_hold_fixture', 'archive', 1, 'archive', '2020-01-01T00:00:00Z', 'success');
INSERT INTO public.retention_legal_holds(relation_name, record_id, reason)
VALUES ('archive.retention_hold_fixture', gen_random_uuid(), 'synthetic archive hold');
SELECT is((SELECT reason FROM public.expire_archive_partitions_v1('2026-12-17T12:00:00Z') WHERE partition_name = 'retention_hold_fixture'), 'legal_hold',
  'archive expiry honors a scoped legal hold');
UPDATE public.retention_legal_holds SET released_at = now() WHERE relation_name = 'archive.retention_hold_fixture';
SELECT is((SELECT count(*) FROM public.expire_archive_partitions_v1('2026-12-17T12:00:00Z') WHERE partition_name = 'retention_hold_fixture' AND dropped), 1::bigint,
  'archive partition expires after its hold is released');

SELECT ok(
  (SELECT proof->>'proof' = 'synthetic_restore_erasure_replay'
      AND proof->>'durable_replay_metadata' = 'true'
   FROM (SELECT public.prove_retention_restore_replay_v1() AS proof) synthetic),
  'synthetic restore replay proves erased tenant rows cannot resurrect');
SELECT ok((SELECT count(*) = 0 FROM public.retention_legal_holds WHERE released_at IS NULL AND relation_name = 'public.marketing_demo_requests'),
  'released legal hold is no longer active');
SELECT * FROM finish();
ROLLBACK;
