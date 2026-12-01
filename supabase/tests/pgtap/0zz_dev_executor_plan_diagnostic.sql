BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(4);

CREATE TEMP TABLE diagnostic_partition_parent (id integer) PARTITION BY RANGE (id);
CREATE TEMP TABLE diagnostic_detached_partition PARTITION OF diagnostic_partition_parent FOR VALUES FROM (0) TO (10);
CREATE TEMP TABLE diagnostic_dropped_partition PARTITION OF diagnostic_partition_parent FOR VALUES FROM (10) TO (20);

-- Seal two partition privileges in the predecessor and omit a live row to test both directions.
WITH live AS (
  SELECT to_jsonb(p) AS entry, row_number() OVER (ORDER BY object_kind, object_id, privilege, column_name) AS position
  FROM public.ui_rpc_executor_privilege_plan_v1() p
), expected AS (
  SELECT entry FROM live WHERE position > 1
  UNION ALL
  SELECT jsonb_build_object('object_kind', 'relation', 'object_id', object_id, 'privilege', 'SELECT', 'column_name', NULL)
  FROM unnest(ARRAY['diagnostic_detached_partition'::regclass::oid, 'diagnostic_dropped_partition'::regclass::oid]) AS p(object_id)
)
UPDATE public.marketplace_review_readback_state_v1
SET value = (SELECT jsonb_agg(entry) FROM expected) WHERE key = 'plan_after';
SELECT format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
  'marketplace_review_readback_state_v1:sha256:' ||
    encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex'))
FROM public.marketplace_review_readback_state_v1 \gexec

ALTER TABLE diagnostic_partition_parent DETACH PARTITION diagnostic_detached_partition;
DROP TABLE diagnostic_dropped_partition;

\ir ../../../scripts/deploy/dev-executor-plan-diagnostic.sql
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT ok(NOT :'executor_plan_ok'::boolean AND (:'executor_plan_report'::jsonb->>'seal_valid')::boolean,
  'a valid receipt with predecessor plan drift holds the preflight');
SELECT ok(EXISTS (
  SELECT FROM jsonb_array_elements(:'executor_plan_report'::jsonb->'delta') AS rows(row)
  WHERE row = jsonb_build_object('direction', 'missing', 'object_kind', 'relation',
    'object', format('%I.diagnostic_detached_partition', (SELECT nspname FROM pg_namespace WHERE oid = pg_my_temp_schema())),
    'privilege', 'SELECT', 'column', NULL, 'exists', true)
), 'a detached partition retains its qualified label');
SELECT ok(:'executor_plan_report'::jsonb->'delta' @> '[{"direction":"missing","object_kind":"relation",
  "object":null,"privilege":"SELECT","column":null,"exists":false}]', 'a dropped partition is missing without leaking its OID');
SELECT is((SELECT count(*) FROM jsonb_array_elements(:'executor_plan_report'::jsonb->'delta') AS rows(row)
  WHERE row->>'direction' = 'extra'), 1::bigint, 'the preflight also reports the live-only privilege');
SELECT * FROM finish();
ROLLBACK;
