-- Drop the partitions that left the executor plan from the webhook follow-up receipt and re-seal it.
-- Only the snapshot changes. No privilege is granted or revoked.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = pg_catalog;
-- Partition retention takes the marketplace receipt first. Take both so it cannot run in between.
LOCK TABLE public.marketplace_review_readback_state_v1, public.webhook_followup_readback_state_v1 IN EXCLUSIVE MODE;
\ir webhook-receipt-delta.sql
\if :webhook_receipt_ok
UPDATE public.webhook_followup_readback_state_v1 state
SET value = (
  SELECT COALESCE(jsonb_agg(entry ORDER BY position), '[]'::jsonb)
  FROM jsonb_array_elements(state.value) WITH ORDINALITY plan(entry, position)
  WHERE NOT EXISTS (
    SELECT FROM jsonb_array_elements(:'webhook_receipt_entries'::jsonb) stale(gone) WHERE stale.gone = plan.entry)
)
WHERE key IN ('plan_before', 'plan_after') AND :webhook_receipt_stale > 0;
SELECT format('COMMENT ON TABLE public.webhook_followup_readback_state_v1 IS %L',
  'webhook_followup_readback_state_v1:sha256:' || encode(sha256(convert_to(
    jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex'))
FROM public.webhook_followup_readback_state_v1 \gexec
COMMIT;
\else
ROLLBACK;
\echo webhook_receipt_held
\endif
