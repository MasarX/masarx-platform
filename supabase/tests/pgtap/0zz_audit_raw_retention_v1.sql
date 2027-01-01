BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SET LOCAL timezone TO 'UTC';
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(56);

-- A fresh range also exercises automatic row-trigger cloning. Use the
-- production partition maintenance hook for non-inherited grants and TRUNCATE.
CREATE TABLE public.audit_raw_fixture PARTITION OF public.audit_table_changes_p0
  FOR VALUES FROM ('1901-01-01') TO ('1901-02-01');
SELECT public.enforce_service_only_rls_v1('public.audit_raw_fixture');
CREATE TABLE public.audit_raw_source(id uuid) PARTITION BY HASH(id);
CREATE TABLE public.audit_raw_source_hash PARTITION OF public.audit_raw_source
  FOR VALUES WITH (MODULUS 1, REMAINDER 0) PARTITION BY RANGE(id);
CREATE TABLE public.audit_raw_source_leaf PARTITION OF public.audit_raw_source_hash
  FOR VALUES FROM (MINVALUE) TO (MAXVALUE);
SELECT public.enforce_service_only_rls_v1('public.audit_raw_source_leaf');
SELECT ok(has_table_privilege('service_role', 'public.audit_raw_source_leaf', 'DELETE'),
  'unrelated partitions keep existing grants');
SELECT ok((SELECT bool_and(has_table_privilege('service_role', relid, 'SELECT')
  AND has_table_privilege('service_role', relid, 'INSERT')
  AND NOT has_table_privilege('service_role', relid, 'DELETE, UPDATE, TRIGGER, TRUNCATE'))
  FROM pg_partition_tree('public.audit_table_changes')),
  'service can append but cannot mutate, truncate or attach triggers at any level');
SELECT ok(NOT EXISTS (
  SELECT FROM pg_proc p CROSS JOIN unnest(ARRAY['anon','authenticated','service_role']) r(name)
  WHERE p.pronamespace = 'public'::regnamespace
    AND p.proname IN ('audit_raw_held_v1', 'audit_raw_hold_guard_v1', 'audit_raw_replay_v1',
      'audit_raw_delete_paused_v1', 'audit_raw_block_truncate_v1', 'audit_raw_guard_partition_v1')
    AND has_function_privilege(r.name, p.oid, 'EXECUTE')), 'raw retention helpers are private');
SELECT throws_ok($$SELECT public.audit_raw_guard_partition_v1('public.audit_raw_source_leaf')$$,
  '22023', NULL, 'maintenance refuses a different partition tree');

CREATE TEMP TABLE fx AS SELECT gen_random_uuid() AS org, gen_random_uuid() AS other_org,
  gen_random_uuid() AS id, gen_random_uuid() AS source_id,
  '1901-01-10 00:12:34.123456Z'::timestamptz AS first_at;
INSERT INTO public.audit_table_changes(id, organization_id, schema_name, table_name, op, pk, row_old, created_at)
  SELECT id, org, 'public', 'audit_raw_source_leaf', 'DELETE', jsonb_build_object('id', source_id),
    '{"detail":"synthetic private content"}', first_at + i * interval '1 day'
  FROM fx CROSS JOIN generate_series(0, 2) i;
CREATE TEMP VIEW raw_rows AS
  SELECT a.id, a.created_at, public.audit_raw_held_v1(a, a.tableoid::regclass, clock_timestamp()) AS held
  FROM public.audit_table_changes a JOIN fx f USING (id) WHERE a.organization_id = f.org;
CREATE TEMP VIEW events AS
  SELECT e.* FROM public.retention_erasure_replay e JOIN fx f ON f.id = e.record_id;

SELECT throws_ok($$DELETE FROM public.audit_table_changes WHERE id = (SELECT id FROM fx)$$,
  '55000', 'Raw audit deletion requires active prefix enforcement', 'parent deletion pauses before sealing');
SELECT throws_ok('DELETE FROM public.audit_raw_fixture', '55000', NULL, 'direct leaf deletion pauses too');
SELECT throws_ok('TRUNCATE public.audit_table_changes', '42501', NULL, 'parent cannot be truncated');
SELECT throws_ok('TRUNCATE public.audit_raw_fixture', '42501', NULL, 'leaf cannot be truncated');
CREATE TEMP TABLE unrelated_log(ts timestamptz);
INSERT INTO unrelated_log VALUES ('1901-01-01');
SELECT is(public.purge_log_retention_v1('[
  {"rel":"public.audit_table_changes","ts":"created_at","keep":"100 years"},
  {"rel":"public.audit_raw_fixture","ts":"created_at","keep":"100 years"},
  {"rel":"pg_temp.unrelated_log","ts":"ts","keep":"100 years"}
]')->'pg_temp.unrelated_log'->>'deleted', '1', 'paused audit retention leaves other targets running');
SELECT is((SELECT count(*) FROM raw_rows), 3::bigint, 'generic worker cannot delete any raw prefix or suffix');
SELECT is((SELECT count(*) FROM events), 0::bigint, 'paused attempts create no events');

-- Model the later owner-only activation in this rolled-back fixture. Exercise
-- the permanent guards independently of both the pause and future sealing.
DROP TRIGGER audit_raw_delete_paused ON public.audit_table_changes;
SET LOCAL ROLE service_role;
SELECT throws_ok('DELETE FROM public.audit_raw_fixture', '42501', NULL, 'direct service deletion remains forbidden');
RESET ROLE;
SELECT throws_ok($$SELECT public.audit_raw_held_v1(a, 'public.audit_raw_source_leaf', now())
  FROM public.audit_table_changes a JOIN fx USING (id) LIMIT 1$$, '22023', NULL, 'foreign leaf refused');

INSERT INTO public.retention_legal_holds(relation_name, record_id, organization_id, reason, starts_at)
  SELECT 'public.audit_table_changes', id, other_org, 'raw fixture', now() - interval '1 day' FROM fx;
SELECT ok((SELECT bool_and(NOT held) FROM raw_rows), 'other organization does not hold this row');
UPDATE public.retention_legal_holds SET organization_id = NULL, released_at = now() + interval '1 day'
  WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(held) FROM raw_rows), 'global root hold survives a scheduled release');
SELECT throws_ok('DELETE FROM public.audit_raw_fixture', '55000', 'Raw audit record is held',
  'root hold stops direct leaf deletion');
UPDATE public.retention_legal_holds SET released_at = now() - interval '1 minute' WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(NOT held) FROM raw_rows), 'actual release clears the hold');
UPDATE public.retention_legal_holds SET released_at = NULL, starts_at = now() + interval '1 day'
  WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(NOT held) FROM raw_rows), 'future start is inactive');
SELECT ok((SELECT bool_and(public.audit_raw_held_v1(a, a.tableoid, now() + interval '2 days'))
  FROM public.audit_table_changes a JOIN fx USING (id)), 'selection also respects the supplied cutoff');
UPDATE public.retention_legal_holds SET starts_at = now() - interval '1 day', ends_at = now()
  WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(NOT held) FROM raw_rows), 'the end instant is exclusive');
UPDATE public.retention_legal_holds SET ends_at = NULL, relation_name = 'public.audit_raw_fixture',
  organization_id = (SELECT org FROM fx) WHERE reason = 'raw fixture';
SELECT throws_ok($$DELETE FROM public.audit_table_changes WHERE id = (SELECT id FROM fx)$$,
  '55000', 'Raw audit record is held', 'physical hold stops parent deletion');
SET LOCAL quote_all_identifiers TO on;
SELECT throws_ok($$DELETE FROM public.audit_table_changes WHERE id = (SELECT id FROM fx)$$,
  '55000', 'Raw audit record is held', 'session quoting cannot bypass a physical hold');
UPDATE public.retention_legal_holds SET relation_name = 'public.organization_lifecycle',
  record_id = (SELECT org FROM fx) WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(held) FROM raw_rows), 'organization lifecycle hold protects raw records');
UPDATE public.retention_legal_holds SET relation_name = 'public.audit_raw_source_leaf',
  record_id = (SELECT source_id FROM fx) WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(held) FROM raw_rows), 'captured source identity survives source row deletion');
SELECT throws_ok('DELETE FROM public.audit_raw_fixture', '55000', 'Raw audit record is held',
  'session quoting cannot bypass a captured source hold');
UPDATE public.retention_legal_holds SET relation_name = 'public.audit_raw_source' WHERE reason = 'raw fixture';
SELECT throws_ok('DELETE FROM public.audit_raw_fixture', '55000', 'Raw audit record is held',
  'source root hold protects an audit snapshot of a physical source');
SET LOCAL quote_all_identifiers TO off;
UPDATE public.retention_legal_holds SET organization_id = (SELECT other_org FROM fx) WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(NOT held) FROM raw_rows), 'another tenant source hold is isolated');
SELECT ok((SELECT public.audit_raw_held_v1(
  jsonb_populate_record(a, '{"organization_id":"00000000-0000-0000-0000-000000000000"}'),
  a.tableoid, now()) FROM public.audit_table_changes a JOIN fx USING (id) LIMIT 1),
  'unattributed audit snapshots honor a scoped source hold');
UPDATE public.retention_legal_holds SET organization_id = (SELECT org FROM fx) WHERE reason = 'raw fixture';
-- Both moves leave a valid but misleading root. Neither goes through the archiver.
ALTER TABLE public.audit_raw_source DETACH PARTITION public.audit_raw_source_hash;
SELECT is(pg_partition_root('public.audit_raw_source_leaf'), 'public.audit_raw_source_hash'::regclass,
  'the range leaf is still attached to the detached hash partition');
SELECT ok(NOT EXISTS (SELECT FROM public.archiving_history
  WHERE partition_name IN ('audit_raw_source_hash', 'audit_raw_source_leaf')),
  'no archive history records the detached subtree');
SELECT ok((SELECT count(*) = 3 AND bool_and(held) FROM raw_rows),
  'prefix selection sees the original root hold after subtree detachment');
SELECT throws_ok('DELETE FROM public.audit_raw_fixture', '55000', 'Raw audit record is held',
  'the original hold prevents deletion with the detached hash partition as live root');
ALTER TABLE public.audit_raw_source_hash DETACH PARTITION public.audit_raw_source_leaf;
CREATE TABLE public.audit_raw_new_root(id uuid) PARTITION BY RANGE(id);
ALTER TABLE public.audit_raw_new_root ATTACH PARTITION public.audit_raw_source_leaf
  FOR VALUES FROM (MINVALUE) TO (MAXVALUE);
SELECT is(pg_partition_root('public.audit_raw_source_leaf'), 'public.audit_raw_new_root'::regclass,
  'the original leaf is attached to a different root');
SELECT ok(NOT EXISTS (SELECT FROM public.archiving_history WHERE partition_name = 'audit_raw_source_leaf'),
  'the leaf changed roots without an archive history entry');
SELECT throws_ok($$DELETE FROM public.audit_table_changes WHERE id = (SELECT id FROM fx)$$,
  '55000', 'Raw audit record is held', 'reattachment cannot hide the original root hold');
UPDATE public.retention_legal_holds SET organization_id = (SELECT other_org FROM fx) WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(NOT held) FROM raw_rows), 'reattached sources ignore another tenant’s hold');
UPDATE public.retention_legal_holds SET organization_id = NULL, released_at = now() + interval '1 day'
  WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(held) FROM raw_rows), 'global source holds survive reattachment until release');
UPDATE public.retention_legal_holds SET released_at = now() - interval '1 minute' WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(NOT held) FROM raw_rows), 'released source holds no longer block the reattached leaf');
UPDATE public.retention_legal_holds SET released_at = NULL, organization_id = (SELECT org FROM fx),
  record_id = gen_random_uuid() WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(NOT held) FROM raw_rows), 'other source UUIDs remain unaffected after reattachment');
UPDATE public.retention_legal_holds SET record_id = (SELECT source_id FROM fx) WHERE reason = 'raw fixture';
ALTER TABLE public.audit_raw_new_root DETACH PARTITION public.audit_raw_source_leaf;
SELECT throws_ok('DELETE FROM public.audit_raw_fixture', '55000', 'Raw audit record is held',
  'bare detachment cannot lose a source root hold even without archive history');
ALTER TABLE public.audit_raw_source_leaf SET SCHEMA archive;
SELECT throws_ok('DELETE FROM public.audit_raw_fixture', '55000', 'Raw audit record is held',
  'moving a source leaf out of its captured schema cannot lose a root hold');
DROP TABLE archive.audit_raw_source_leaf;
SELECT throws_ok('DELETE FROM public.audit_raw_fixture', '55000', 'Raw audit record is held',
  'dropping a leaf before recording history cannot lose a source root hold');
UPDATE public.retention_legal_holds SET released_at = now() - interval '1 minute' WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(NOT held) FROM raw_rows), 'unresolved roots respect actual release');
UPDATE public.retention_legal_holds SET released_at = NULL, record_id = gen_random_uuid() WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(NOT held) FROM raw_rows), 'a hold on another UUID does not block an unresolved root');
UPDATE public.retention_legal_holds SET organization_id = (SELECT other_org FROM fx), record_id = (SELECT source_id FROM fx)
  WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(NOT held) FROM raw_rows), 'unresolved roots remain tenant scoped');
SELECT ok((SELECT public.audit_raw_held_v1(
  jsonb_populate_record(a, '{"organization_id":"00000000-0000-0000-0000-000000000000"}'),
  a.tableoid, now()) FROM public.audit_table_changes a JOIN fx USING (id) LIMIT 1),
  'unattributed snapshots still honor a scoped source hold after detachment');
INSERT INTO public.archiving_history(table_name, partition_name, action, outcome)
  VALUES ('audit_raw_source', 'audit_raw_source_leaf', 'delete', 'success');
CREATE TABLE public.audit_raw_replacement(id uuid) PARTITION BY HASH(id);
CREATE TABLE public.audit_raw_source_leaf PARTITION OF public.audit_raw_replacement
  FOR VALUES WITH (MODULUS 1, REMAINDER 0);
UPDATE public.retention_legal_holds SET organization_id = (SELECT org FROM fx) WHERE reason = 'raw fixture';
SELECT throws_ok('DELETE FROM public.audit_raw_fixture', '55000', 'Raw audit record is held',
  'a new tree reusing the same leaf name cannot hide a historical source root hold');
UPDATE public.retention_legal_holds SET organization_id = (SELECT other_org FROM fx) WHERE reason = 'raw fixture';
SELECT ok((SELECT bool_and(NOT held) FROM raw_rows), 'historical source holds remain tenant scoped');
SELECT is((SELECT count(*) FROM events), 0::bigint, 'blocked deletions emit nothing');

ALTER TABLE public.retention_legal_holds RENAME TO missing_raw_holds;
SELECT throws_ok('DELETE FROM public.audit_raw_fixture', '42P01', NULL, 'missing holds fail closed');
ALTER TABLE public.missing_raw_holds RENAME TO retention_legal_holds;

-- Suppression on the second event must roll the entire statement back, even
-- when the first event was already inserted.
CREATE FUNCTION pg_temp.suppress_second() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM events) THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER suppress_second BEFORE INSERT ON public.retention_erasure_replay
  FOR EACH ROW EXECUTE FUNCTION pg_temp.suppress_second();
SELECT throws_ok('DELETE FROM public.audit_raw_fixture', '55000', 'Raw audit replay event missing',
  'a suppressed replay insert aborts the whole delete');
DROP TRIGGER suppress_second ON public.retention_erasure_replay;
SELECT ok((SELECT count(*) = 3 FROM raw_rows) AND NOT EXISTS (SELECT FROM events),
  'failure rolls back deletions and prior events together');

SET LOCAL timezone TO 'Asia/Riyadh';
SET LOCAL quote_all_identifiers TO on;
DELETE FROM public.audit_table_changes WHERE id = (SELECT id FROM fx) AND created_at < (SELECT first_at + interval '2 days' FROM fx);
SET LOCAL quote_all_identifiers TO off;
SELECT ok(EXISTS (SELECT FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'relation'
  AND relation = 'public.retention_legal_holds'::regclass AND mode = 'ShareLock' AND granted),
  'the hold lock is retained until commit');
SET LOCAL timezone TO 'UTC';
SELECT ok((SELECT count(*) = 2 AND count(DISTINCT e.record_key) = 2
  AND bool_and(e.relation_name = 'public.audit_raw_fixture'
    AND e.root_relation_name = 'public.audit_table_changes' AND e.organization_id = f.org
    AND e.record_key = jsonb_build_object('id', f.id, 'organization_id', f.org,
      'created_at', f.first_at + i * interval '1 day'))
  FROM events e CROSS JOIN fx f CROSS JOIN generate_series(0,1) i
  WHERE (e.record_key->>'created_at')::timestamptz = f.first_at + i * interval '1 day'),
  'session quoting and time zone cannot change physical and root identity or payload-free UTC keys');
SELECT is((SELECT count(*) FROM raw_rows), 1::bigint, 'newer record sharing the UUID survives');
DELETE FROM public.audit_raw_fixture;
INSERT INTO public.audit_table_changes(id, organization_id, schema_name, table_name, op, pk, created_at)
  SELECT id, org, 'public', 'audit_raw_source_leaf', 'INSERT', '{"id":"non-uuid"}', first_at FROM fx;
DELETE FROM public.audit_raw_fixture;
SELECT ok((SELECT count(DISTINCT id) = 4 AND count(DISTINCT record_key) = 3 FROM events),
  'direct leaf deletes and repeated deletion of a restored key append separate events');
SELECT * FROM finish();
ROLLBACK;
