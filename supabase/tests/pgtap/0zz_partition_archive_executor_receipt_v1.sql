BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
SELECT plan(9);

SET LOCAL ROLE authenticated;
SELECT throws_ok(
  'SELECT * FROM public.archive_old_partitions()',
  '42501', 'Partition archive requires the existing receipt owner', 'a receipt non-owner cannot archive partitions'
);
RESET ROLE;

CREATE TEMP TABLE expected_archive_receipt AS
SELECT key, value FROM public.marketplace_review_readback_state_v1;

-- An old leaf on a routed write path reproduces the historical executor SELECT row.
CREATE TABLE public.api_call_log_receipt_fixture PARTITION OF public.api_call_log_p0
  FOR VALUES FROM ('1900-01-01 00:00:00+00') TO ('1900-01-08 00:00:00+00');
GRANT SELECT ON public.api_call_log_receipt_fixture TO ui_rpc_executor;
UPDATE public.partitioning_config
SET retention_months = CASE WHEN table_name = 'api_call_log' THEN 1200 END;
UPDATE public.partitioning_config
SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{retention_policy}', '"archive"')
WHERE table_name = 'api_call_log';

WITH added AS (
  SELECT to_jsonb(p) AS entry
  FROM public.ui_rpc_executor_privilege_plan_v1() AS p
  WHERE p.object_kind = 'relation' AND p.object_id = 'public.api_call_log_receipt_fixture'::regclass::oid
    AND p.privilege = 'SELECT' AND p.column_name IS NULL
)
UPDATE public.marketplace_review_readback_state_v1 AS state
SET value = (
  SELECT jsonb_agg(e ORDER BY e->>'object_kind', (e->>'object_id')::oid, e->>'privilege', e->>'column_name')
  FROM jsonb_array_elements(state.value || jsonb_build_array(added.entry)) AS plan(e)
)
FROM added
WHERE state.key IN ('plan_before', 'plan_after');

SELECT ok(
  (SELECT value @> jsonb_build_array(jsonb_build_object(
    'object_kind', 'relation', 'object_id', 'public.api_call_log_receipt_fixture'::regclass::oid,
    'privilege', 'SELECT', 'column_name', NULL))
  FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after'),
  'the predecessor receipt contains a live executor SELECT for the fixture leaf'
);
SELECT throws_ok(
  'SELECT * FROM public.archive_old_partitions()',
  'P0001', 'Marketplace predecessor receipt integrity mismatch', 'an invalid seal stops the archive'
);
SELECT ok(EXISTS (
  SELECT 1 FROM pg_inherits
  WHERE inhrelid = to_regclass('public.api_call_log_receipt_fixture')
    AND inhparent = 'public.api_call_log_p0'::regclass
), 'the leaf stays attached on an invalid seal');

SELECT format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
  'marketplace_review_readback_state_v1:sha256:' ||
    encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex'))
FROM public.marketplace_review_readback_state_v1 \gexec

SELECT results_eq(
  $$SELECT partition_name, detached, archived_to FROM public.archive_old_partitions()$$,
  $$VALUES ('api_call_log_receipt_fixture'::text, true, 'archive.api_call_log_receipt_fixture'::text)$$,
  'retention archives exactly the expired fixture leaf'
);

SELECT is(
  (SELECT jsonb_object_agg(key, value ORDER BY key) FROM public.marketplace_review_readback_state_v1),
  (SELECT jsonb_object_agg(key, value ORDER BY key) FROM expected_archive_receipt),
  'archiving removes only the fixture SELECT from both sealed snapshots'
);
SELECT is(
  (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
    FROM public.ui_rpc_executor_privilege_plan_v1() AS p),
  (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after'),
  'the ordered live executor plan matches the sealed successor exactly'
);
SELECT is(
  obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class'),
  (SELECT 'marketplace_review_readback_state_v1:sha256:' ||
      encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    FROM public.marketplace_review_readback_state_v1),
  'the receipt is sealed again after the archive'
);

-- Recreate the stale snapshot for the deploy SQL on the disposable database.
UPDATE public.marketplace_review_readback_state_v1
SET value = value || jsonb_build_array(jsonb_build_object(
  'object_kind', 'relation', 'object_id', 'archive.api_call_log_receipt_fixture'::regclass::oid,
  'privilege', 'SELECT', 'column_name', NULL))
WHERE key IN ('plan_before', 'plan_after');
SELECT '{"delta":[{"object":"archive.api_call_log_receipt_fixture"}]}' AS executor_plan_report \gset
\ir ../../../scripts/deploy/reconcile-dev-archive-receipt.sql
SELECT is(
  (SELECT jsonb_object_agg(key, value ORDER BY key) FROM public.marketplace_review_readback_state_v1),
  (SELECT jsonb_object_agg(key, value ORDER BY key) FROM expected_archive_receipt),
  'the deploy reconciliation SQL restores the prior snapshots for the selected relation'
);

SELECT * FROM finish();
ROLLBACK;
