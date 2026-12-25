-- Migration 202605212155 gives the finance viewer settlements.read so that it can read settlements.
-- The lists allowed it, but the row policies asked only for the older finance.read role permission,
-- so every list was empty. Client and sender users are not included.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER POLICY settlement_batches_select ON public.settlement_batches USING (
  public.can_read_settlement_batch_v1(organization_id, id, subject_type, subject_id)
  OR (
    (SELECT public.current_user_scope_type() = 'tenant' AND public.user_has_resource_capability_v1('settlements', 'read'))
    AND organization_id = (SELECT public.current_user_org_id())
  )
);
ALTER POLICY settlement_batch_finance_events_select ON public.settlement_batch_finance_events USING (
  public.can_read_settlement_batch_v1(organization_id, settlement_batch_id)
  OR (
    (SELECT public.current_user_scope_type() = 'tenant' AND public.user_has_resource_capability_v1('settlements', 'read'))
    AND organization_id = (SELECT public.current_user_org_id())
  )
);
ALTER POLICY settlement_events_select ON public.settlement_events USING (
  public.can_read_settlement_batch_v1(organization_id, settlement_batch_id)
  OR (
    (SELECT public.current_user_scope_type() = 'tenant' AND public.user_has_resource_capability_v1('settlements', 'read'))
    AND organization_id = (SELECT public.current_user_org_id())
  )
);

COMMIT;
