-- Restore the marketplace membership read rule of 20261226161000_list_reads_own_tenant_first_v1.sql.
--
-- 20261227180000 rewrote the rule from an older text that calls public.marketplace_org_match_v1. The shared
-- read function's role, ui_rpc_executor, lost EXECUTE on that helper in 20261226161000, when the policies began
-- to compare the organization themselves. Reading memberships through public.ui_list_resource_v1 then failed for
-- every caller, and the rule needed a privilege the sealed executor plan does not list.
--
-- Who sees a row is unchanged for direct reads: platform staff, or callers of the organization that owns the
-- profile, and only with marketplace_participants.read. The capability is still checked once per statement.
-- No grant, role list, command or sealed plan changes.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER POLICY marketplace_participant_memberships_read_policy ON public.marketplace_participant_memberships
  USING (((SELECT public.user_has_resource_capability_v1('marketplace_participants'::text, 'read'::text)) AND (EXISTS (SELECT 1 FROM public.marketplace_participant_profiles p WHERE ((p.id = marketplace_participant_memberships.participant_profile_id) AND ((SELECT public.is_platform_user()) OR (p.organization_id = (SELECT public.current_user_org_id()))))))));

COMMENT ON POLICY marketplace_participant_memberships_read_policy ON public.marketplace_participant_memberships IS
  'Platform staff, or the organization that owns the profile, with marketplace_participants.read. Call only functions ui_rpc_executor may execute: the shared read function evaluates this rule as that role.';

COMMIT;
