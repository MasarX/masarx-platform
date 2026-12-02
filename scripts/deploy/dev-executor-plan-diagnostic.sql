SET LOCAL statement_timeout = '8s';
SET LOCAL search_path = pg_catalog;

WITH receipt AS (
  SELECT jsonb_object_agg(key, value ORDER BY key) AS contents
  FROM public.marketplace_review_readback_state_v1
), seal AS (
  SELECT COALESCE(c.relowner = current_user::regrole::oid
    AND jsonb_typeof(receipt.contents->'plan_before') = 'array'
    AND jsonb_typeof(receipt.contents->'plan_after') = 'array'
    AND d.description = 'marketplace_review_readback_state_v1:sha256:' ||
      encode(sha256(convert_to(receipt.contents::text, 'UTF8')), 'hex'), false) AS valid,
    receipt.contents->'plan_after' AS plan_after,
    d.xmin AS seal_xid,
    CASE WHEN current_setting('track_commit_timestamp') = 'on' AND d.xmin::text::bigint > 2
      THEN pg_xact_commit_timestamp(d.xmin) END AS sealed_at
  FROM receipt
  JOIN pg_class c ON c.oid = 'public.marketplace_review_readback_state_v1'::regclass
  LEFT JOIN pg_description d ON d.classoid = 'pg_class'::regclass AND d.objoid = c.oid AND d.objsubid = 0
), expected AS (
  SELECT p.*
  FROM seal
  CROSS JOIN LATERAL jsonb_to_recordset(CASE WHEN seal.valid THEN seal.plan_after ELSE '[]'::jsonb END)
    AS p(object_kind text, object_id oid, privilege text, column_name text)
), actual AS (
  SELECT * FROM public.ui_rpc_executor_privilege_plan_v1()
  WHERE (SELECT valid FROM seal)
), missing AS (
  SELECT * FROM expected EXCEPT ALL SELECT * FROM actual
), extra AS (
  SELECT * FROM actual EXCEPT ALL SELECT * FROM expected
), delta AS (
  SELECT 'missing' AS direction, missing.* FROM missing
  UNION ALL
  SELECT 'extra', extra.* FROM extra
), labels AS (
  SELECT delta.*,
    CASE
      WHEN r.oid IS NOT NULL THEN format('%I.%I', n.nspname, r.relname)
      WHEN f.oid IS NOT NULL THEN format('%I.%I(%s)', n.nspname, f.proname, pg_get_function_identity_arguments(f.oid))
      WHEN n.oid IS NOT NULL THEN quote_ident(n.nspname)
    END AS object_label
  FROM delta
  LEFT JOIN pg_class r ON delta.object_kind = 'relation' AND r.oid = delta.object_id
  LEFT JOIN pg_proc f ON delta.object_kind = 'function' AND f.oid = delta.object_id
  LEFT JOIN pg_namespace n ON n.oid = COALESCE(r.relnamespace, f.pronamespace,
    CASE WHEN delta.object_kind = 'schema' THEN delta.object_id END)
), archive_events AS (
  SELECT DISTINCT h.partition_name
  FROM seal
  JOIN public.archiving_history h ON seal.valid AND h.outcome = 'success' AND h.action IN ('archive', 'delete')
  WHERE h.partition_name ~ '^[a-zA-Z_][a-zA-Z_0-9]{0,62}$'
    AND CASE WHEN seal.sealed_at IS NOT NULL THEN h.executed_at > seal.sealed_at
      -- Transaction IDs order writes. Overlapping transactions can commit in a different order.
      WHEN seal.seal_xid::text::bigint > 2 AND h.xmin::text::bigint > 2
        THEN age(h.xmin) < age(seal.seal_xid)
      ELSE false END
)
SELECT seal.valid AND NOT EXISTS (SELECT 1 FROM delta) AS executor_plan_ok,
  jsonb_pretty(jsonb_build_object(
    'seal_valid', seal.valid,
    'delta', COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'direction', direction, 'object_kind', object_kind, 'object', object_label,
      'privilege', privilege, 'column', column_name, 'exists', object_label IS NOT NULL
    ) ORDER BY direction, object_kind, object_label, privilege, column_name, object_id) FROM labels), '[]'::jsonb),
    'archive_status', CASE
      WHEN NOT seal.valid OR seal.sealed_at IS NULL THEN 'unverified'
      WHEN EXISTS (SELECT 1 FROM archive_events) THEN 'found'
      ELSE 'none'
    END,
    'archive_basis', CASE
      WHEN seal.valid AND seal.sealed_at IS NOT NULL THEN 'seal_commit_time'
      WHEN seal.valid AND seal.seal_xid::text::bigint > 2 THEN 'transaction_order_candidates'
      ELSE 'unavailable'
    END,
    'archive_partitions', COALESCE((SELECT jsonb_agg(partition_name ORDER BY partition_name) FROM archive_events), '[]'::jsonb)
  )) AS executor_plan_report
FROM seal \gset
