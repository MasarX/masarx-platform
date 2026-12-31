BEGIN;
SET LOCAL search_path TO public, extensions, pgtap, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(51);

SELECT has_table('public', 'retention_policy_rules', 'retention policy catalog exists');
SELECT has_table('public', 'retention_legal_holds', 'legal holds table exists');
SELECT has_table('public', 'retention_backup_expiry', 'backup expiry metadata exists');
SELECT has_table('public', 'retention_backup_inventory', 'backup inventory exists');
SELECT has_table('public', 'retention_restore_replays', 'durable restore replay metadata exists');
SELECT has_function('public', 'run_retention_enforcement_v1', ARRAY['integer','timestamp with time zone'], 'retention worker exists');
SELECT has_function('public', 'retention_delete_batch_v1', ARRAY['text','integer','timestamp with time zone'], 'screened retention delete helper exists');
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

SELECT throws_ok(
  $$UPDATE public.retention_policy_rules SET timestamp_column = 'company' WHERE rule_key = 'demo_requests'$$,
  '22023', 'Invalid retention table, UUID id, timestamp or state column: demo_requests',
  'an existing non-timestamp column cannot drive deletion'
);

SELECT throws_ok(
  $$UPDATE public.retention_policy_rules SET enabled = TRUE WHERE rule_key = 'shipment_records'$$,
  '22023', 'Catalog-only rule lacks an erasure contract: shipment_records', 'a toggle cannot enable unowned erasure');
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
UPDATE public.marketing_demo_requests SET retention_closed_at = created_at
WHERE email IN ('due@example.test', 'fresh@example.test', 'boundary@example.test');
INSERT INTO public.marketing_demo_requests(created_at, email, company) VALUES ('2020-01-01Z', 'open@example.test', 'Synthetic');
INSERT INTO retention_demo_ids(kind, id)
SELECT CASE notes WHEN 'due' THEN 'due' WHEN 'boundary' THEN 'boundary' ELSE 'fresh' END, id
FROM public.marketing_demo_requests WHERE email LIKE '%@example.test' AND notes IN ('due','boundary','fresh');
INSERT INTO public.retention_legal_holds(relation_name, record_id, reason, starts_at)
SELECT 'public.marketing_demo_requests', id, 'synthetic dispute hold', '2026-12-01Z'
FROM retention_demo_ids WHERE kind = 'boundary';

UPDATE public.retention_policy_rules SET enabled = FALSE WHERE rule_key = 'demo_requests';
SELECT is(public.retention_delete_batch_v1('demo_requests', 5, '2026-12-17T12:00:00Z'), 0, 'disabled rule cannot delete');
UPDATE public.retention_policy_rules SET enabled = TRUE WHERE rule_key = 'demo_requests';
SELECT lives_ok($$SELECT public.run_retention_enforcement_v1(50000, '2026-12-17T12:00:00Z'::timestamptz)$$,
  'retention worker processes fixed-clock synthetic intake rows');
SELECT ok(EXISTS (SELECT 1 FROM public.marketing_demo_requests WHERE email = 'open@example.test'),
  'an old open request is still needed');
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
SELECT is((SELECT count(*) FROM public.retention_backup_inventory i JOIN public.retention_backup_expiry b ON i.backup_id = b.id WHERE provider = 'synthetic' AND source_id = 'due'), 1::bigint,
  'backup registration creates a current-copy inventory row');
SELECT throws_ok(
  $$SELECT public.expire_backup_metadata_v1(1, '2026-12-01Z')$$,
  'XX001', 'Backup inventory is missing or removal is unverified', 'elapsed time alone cannot confirm destruction');
UPDATE public.retention_backup_inventory SET verified_absent_at = '2026-11-25Z'
WHERE backup_id = (SELECT id FROM public.retention_backup_expiry WHERE provider = 'synthetic' AND source_id = 'due');
INSERT INTO public.retention_legal_holds(relation_name, record_id, reason, starts_at)
SELECT 'public.retention_backup_expiry', id, 'synthetic backup hold', '2026-11-15Z'
FROM public.retention_backup_expiry WHERE provider = 'synthetic' AND source_id = 'due';
SELECT is(public.expire_backup_metadata_v1(1, '2026-12-01Z'), 0, 'a held copy stays in inventory');
UPDATE public.retention_legal_holds SET released_at = now() WHERE relation_name = 'public.retention_backup_expiry';
SELECT is(public.expire_backup_metadata_v1(50000, '2026-12-01T00:00:00Z'::timestamptz), 1,
  'expired backup inventory is destroyed');
SELECT is((SELECT count(*) FROM public.retention_backup_inventory i JOIN public.retention_backup_expiry b ON i.backup_id = b.id WHERE provider = 'synthetic' AND source_id = 'due'), 0::bigint,
  'expired backup is removed from the current-copy inventory');
SELECT ok((SELECT destroyed_at IS NOT NULL FROM public.retention_backup_expiry WHERE provider = 'synthetic' AND source_id = 'due'),
  'expired backup keeps an auditable destruction timestamp');
SELECT lives_ok(
  $$SELECT public.register_backup_expiry_v1('synthetic','database_snapshot','missing-inventory','2026-11-01T00:00:00Z','2026-11-20T00:00:00Z')$$,
  'backup inventory failure fixture is registered'
);
DELETE FROM public.retention_backup_inventory WHERE backup_id = (
  SELECT id FROM public.retention_backup_expiry WHERE provider = 'synthetic' AND source_id = 'missing-inventory'
);
SELECT throws_ok(
  $$SELECT public.expire_backup_metadata_v1(50000, '2026-12-01T00:00:00Z'::timestamptz)$$,
  'XX001', 'Backup inventory is missing or removal is unverified',
  'backup expiry fails closed when its current-copy inventory is incomplete'
);

INSERT INTO public.partitioning_config(table_name, partition_strategy, partition_key, config)
VALUES ('synthetic_retention', 'RANGE', 'created_at', '{"archive_retention_days":30}');
CREATE TABLE archive.retention_expiry_fixture (id UUID PRIMARY KEY);
INSERT INTO public.archiving_history(table_name, partition_name, action, retention_months, policy, partition_end, outcome, executed_at)
VALUES ('synthetic_retention', 'retention_expiry_fixture', 'archive', 1, 'archive', '2020-01-01T00:00:00Z', 'success', '2026-11-01Z');
SELECT is((SELECT count(*) FROM public.expire_archive_partitions_v1('2026-12-17T12:00:00Z') WHERE dropped), 1::bigint,
  'expired archive-schema partition is dropped');
SELECT is(to_regclass('archive.retention_expiry_fixture')::text, NULL::text,
  'expired archive partition is absent after expiry');

CREATE TABLE archive.retention_hold_fixture (id UUID PRIMARY KEY);
INSERT INTO public.archiving_history(table_name, partition_name, action, retention_months, policy, partition_end, outcome, executed_at)
VALUES ('synthetic_retention', 'retention_hold_fixture', 'archive', 1, 'archive', '2020-01-01T00:00:00Z', 'success', '2026-11-01Z');
INSERT INTO public.retention_legal_holds(relation_name, record_id, reason, starts_at)
VALUES ('archive.retention_hold_fixture', gen_random_uuid(), 'synthetic archive hold', '2026-12-01Z');
SELECT is((SELECT reason FROM public.expire_archive_partitions_v1('2026-12-17T12:00:00Z') WHERE partition_name = 'retention_hold_fixture'), 'legal_hold',
  'archive expiry honors a scoped legal hold');
UPDATE public.retention_legal_holds SET released_at = now() WHERE relation_name = 'archive.retention_hold_fixture';
SELECT is((SELECT count(*) FROM public.expire_archive_partitions_v1('2026-12-17T12:00:00Z') WHERE partition_name = 'retention_hold_fixture' AND dropped), 1::bigint,
  'archive partition expires after its hold is released');

INSERT INTO public.archiving_history(table_name, partition_name, action, outcome, executed_at)
VALUES ('synthetic_retention', 'retention_missing', 'archive', 'success', '2026-11-01Z');
SELECT throws_ok(
  $$SELECT public.expire_archive_partitions_v1('2026-12-17Z')$$,
  '22023', 'Archive partition drop target failed catalog screening: retention_missing',
  'missing archive copy without a deletion receipt fails loudly');

INSERT INTO public.marketing_demo_requests(id, created_at, email, company)
SELECT id, '2026-11-16Z', 'restored@example.test', 'Synthetic' FROM retention_demo_ids WHERE kind = 'due';
CREATE TEMP TABLE restore_test AS SELECT public.start_retention_restore_v1('2026-12-16Z') AS id;
SELECT ok(
  (SELECT proof->>'proof' = 'synthetic_restore_erasure_replay'
      AND proof->>'durable_replay_metadata' = 'true' AND proof->>'rows_deleted' = '2'
      AND proof->>'post_snapshot_event_replayed' = 'true'
   FROM (SELECT public.prove_retention_restore_replay_v1() AS proof) synthetic),
  'synthetic restore replay proves erased tenant rows cannot resurrect');
SELECT ok((SELECT count(*) = 0 FROM public.retention_legal_holds WHERE released_at IS NULL AND relation_name = 'public.marketing_demo_requests'),
  'released legal hold is no longer active');
SELECT ok(EXISTS (SELECT 1 FROM public.marketing_demo_requests WHERE email = 'restored@example.test'),
  'synthetic proof leaves other pending erasures untouched');
SELECT is(public.replay_erasure_after_restore_v1((SELECT id FROM restore_test))->>'rows_deleted', '1',
  'replay erases the restored record');
SELECT is(public.replay_erasure_after_restore_v1((SELECT id FROM restore_test))->>'rows_deleted', '1',
  'idempotent replay reports the durable count');
-- The same record ID may exist under different organizations on a partition.
CREATE TABLE public.retention_scoped (id UUID, organization_id UUID, closed_at TIMESTAMPTZ)
  PARTITION BY HASH (organization_id);
CREATE TABLE public.retention_scoped_leaf PARTITION OF public.retention_scoped FOR VALUES WITH (modulus 1, remainder 0);
INSERT INTO public.retention_policy_rules(rule_key, category, relation_name, timestamp_column, retention_days)
VALUES ('synthetic_scoped', 'synthetic', 'public.retention_scoped', 'closed_at', 30);
CREATE TEMP TABLE tenant_pair AS SELECT gen_random_uuid() AS id, gen_random_uuid() AS held, gen_random_uuid() AS due;
INSERT INTO public.retention_scoped SELECT id, held, '2026-10-01Z' FROM tenant_pair;
INSERT INTO public.retention_scoped SELECT id, due, '2026-10-01Z' FROM tenant_pair;
INSERT INTO public.retention_legal_holds(relation_name, record_id, organization_id, reason, starts_at)
SELECT 'public.retention_scoped', id, held, 'scoped test', '2026-11-01Z' FROM tenant_pair;
SELECT is(public.retention_delete_batch_v1('synthetic_scoped', 10, '2026-12-17Z'), 1,
  'only the unheld organization is eligible');
SELECT ok(EXISTS (SELECT 1 FROM public.retention_erasure_replay e JOIN tenant_pair p
  ON e.record_id = p.id AND e.organization_id = p.due WHERE e.relation_name = 'public.retention_scoped_leaf'),
  'erasure identifies both the physical partition and organization');
INSERT INTO public.retention_scoped SELECT id, due, '2026-10-01Z' FROM tenant_pair;
UPDATE public.retention_legal_holds SET released_at = now() WHERE relation_name = 'public.retention_scoped';
SELECT is(public.replay_erasure_after_restore_v1((SELECT id FROM restore_test))->>'rows_deleted', '2',
  'a later erasure is added to the durable count');
SELECT is((SELECT organization_id FROM public.retention_scoped), (SELECT held FROM tenant_pair),
  'replay preserves the other organization even after hold release');
SELECT * FROM finish();
ROLLBACK;
