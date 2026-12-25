-- The webhook follow-up receipt is a snapshot of the executor's read plan. Partition retention and the
-- partition planner fix re-seal only the marketplace receipt, so on a database that has lived through
-- them this snapshot can still name partitions that left the plan. Anything else needs a person.
WITH current_plan AS (
  SELECT to_jsonb(p) AS entry FROM public.ui_rpc_executor_privilege_plan_v1() p
), stale AS (
  SELECT DISTINCT entry FROM public.webhook_followup_readback_state_v1 state
  CROSS JOIN LATERAL jsonb_array_elements(state.value) entry
  WHERE state.key = 'plan_after' AND NOT EXISTS (SELECT FROM current_plan WHERE current_plan.entry = entry.value)
), described AS (
  SELECT stale.entry, c.oid IS NOT NULL AS present, c.oid::regclass::text AS relation,
    stale.entry->>'object_kind' = 'relation' AND (c.oid IS NULL OR c.relispartition
      OR c.relnamespace = to_regnamespace('archive')) IS TRUE AS partition
  FROM stale LEFT JOIN pg_class c ON stale.entry->>'object_kind' = 'relation' AND c.oid = (stale.entry->>'object_id')::oid
)
SELECT NOT EXISTS (SELECT FROM described WHERE NOT partition)
    AND obj_description('public.webhook_followup_readback_state_v1'::regclass, 'pg_class') IS NOT DISTINCT FROM
      (SELECT 'webhook_followup_readback_state_v1:sha256:' || encode(sha256(convert_to(
        jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex') FROM public.webhook_followup_readback_state_v1)
    AS webhook_receipt_ok,
  (SELECT count(*) FROM described) AS webhook_receipt_stale,
  COALESCE((SELECT jsonb_agg(entry) FROM described), '[]') AS webhook_receipt_entries,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('kind', entry->>'object_kind', 'privilege', entry->>'privilege',
    'present', present, 'relation', relation, 'partition', partition) ORDER BY relation) FROM described), '[]') AS webhook_receipt_report \gset
\echo webhook_receipt ok=:webhook_receipt_ok stale=:webhook_receipt_stale :webhook_receipt_report
