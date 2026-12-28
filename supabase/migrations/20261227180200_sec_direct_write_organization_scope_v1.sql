-- Direct table writes follow the rules of the functions the apps use.
--   1. operation_handlers is one shared catalog for all organizations. Only platform accounts change it, as
--      ui_update_resource_v1 already requires. operation_handlers.write stays necessary.
--   2. A ui_event_log row belongs to the organization of the person who writes it, as in ui_log_event_v1.
--   3. A webhook source names only a sender of its own organization, as in ui_upsert_webhook_source_v1.
--
-- Effective access: roles, commands and grants of the four policies stay. Reads do not change.
-- The prior release keeps working: its apps write these tables only through the functions named above.
BEGIN;
SET LOCAL lock_timeout = '10s';

ALTER POLICY operation_handlers_authenticated_update ON public.operation_handlers
  USING ((SELECT public.is_platform_user()) AND (SELECT public.user_has_capability_v1('operation_handlers.write')))
  WITH CHECK ((SELECT public.is_platform_user()) AND (SELECT public.user_has_capability_v1('operation_handlers.write')));

ALTER POLICY ui_event_log_insert ON public.ui_event_log
  WITH CHECK (user_id = (SELECT auth.uid()) AND organization_id = (SELECT public.current_user_org_id()));

ALTER POLICY webhook_sources_insert ON public.webhook_sources
  WITH CHECK (
    public.user_can_write()
    AND public.user_has_permission_v1('agreements.write', organization_id)
    AND (public.is_platform_user() OR organization_id = public.current_user_org_id())
    AND (sender_id IS NULL OR EXISTS (
      SELECT 1 FROM public.senders s JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = webhook_sources.sender_id AND c.organization_id = webhook_sources.organization_id))
  );

ALTER POLICY webhook_sources_update ON public.webhook_sources
  WITH CHECK (
    public.user_can_write()
    AND public.user_has_permission_v1('agreements.write', organization_id)
    AND (public.is_platform_user() OR organization_id = public.current_user_org_id())
    AND (sender_id IS NULL OR EXISTS (
      SELECT 1 FROM public.senders s JOIN public.clients c ON c.id = s.client_id
       WHERE s.id = webhook_sources.sender_id AND c.organization_id = webhook_sources.organization_id))
  );

COMMIT;
