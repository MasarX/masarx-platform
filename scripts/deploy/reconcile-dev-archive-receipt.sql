-- The deploy helper holds the receipt lock and has verified this exact delta.
WITH retired AS (
  SELECT to_regclass(row->>'object')::oid AS oid
  FROM jsonb_array_elements(:'executor_plan_report'::jsonb->'delta') AS delta(row)
), plans AS (
  SELECT state.key, COALESCE((
    SELECT jsonb_agg(entry ORDER BY position)
    FROM jsonb_array_elements(state.value) WITH ORDINALITY AS plan(entry, position)
    WHERE NOT EXISTS (
      SELECT 1 FROM retired
      WHERE entry->>'object_kind' = 'relation' AND (entry->>'object_id')::oid = retired.oid
        AND entry->>'privilege' = 'SELECT' AND entry->>'column_name' IS NULL
    )
  ), '[]'::jsonb) AS value
  FROM public.marketplace_review_readback_state_v1 AS state
  WHERE state.key IN ('plan_before', 'plan_after')
)
UPDATE public.marketplace_review_readback_state_v1 AS state
SET value = plans.value
FROM plans
WHERE state.key = plans.key AND state.value IS DISTINCT FROM plans.value;

SELECT format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
  'marketplace_review_readback_state_v1:sha256:' ||
    encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex'))
FROM public.marketplace_review_readback_state_v1 \gexec
