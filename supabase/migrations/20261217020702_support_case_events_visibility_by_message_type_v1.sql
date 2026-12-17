-- Migration: support_case_events visibility by message type
-- Date: 2026-12-08
--
-- Purpose:
--   Support case events that record a support message carry the message's
--   direction and channel in their payload (send_support_message_v1 writes
--   support_message_id, direction and channel). Client- and sender-scoped
--   users read such an event only when it records a customer-facing message:
--   direction inbound or outbound, on a non-internal channel. This matches
--   the read rule for support_messages itself. Events that do not record a
--   message (case created, status changes, tags, assignment) keep their
--   current visibility. Platform and tenant (operator) reads are unchanged,
--   and service_role keeps its own policy.
--
--   The allowlist is deny-by-default: a message event with a missing
--   direction, or with a direction value added later to the
--   support_message_direction lookup, stays operator-only until this policy
--   names it.
--
-- Compatibility:
--   ALTER POLICY changes only the USING expression; the policy name and its
--   role list stay as they are. No columns, grants or functions change, so
--   the previous release reads customer-facing events exactly as before.
--
-- Grants: none changed.
-- Policy: support_case_events_select ON public.support_case_events, FOR SELECT, roles unchanged.

BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

ALTER POLICY support_case_events_select ON public.support_case_events
  USING (
    public.is_platform_user()
    OR (
      public.current_user_scope_type() = 'tenant'
      AND organization_id = public.current_user_org_id()
    )
    OR (
      (
        NOT (payload ? 'direction' OR payload ? 'support_message_id')
        OR (
          payload->>'direction' IN ('inbound', 'outbound')
          AND COALESCE(payload->>'channel', '') <> 'internal'
        )
      )
      AND (
        (
          public.current_user_scope_type() = 'client'
          AND EXISTS (
            SELECT 1
            FROM public.support_cases sc
            WHERE sc.id = support_case_events.support_case_id
              AND sc.client_id = public.current_user_client_id()
          )
        )
        OR (
          public.current_user_scope_type() = 'sender'
          AND EXISTS (
            SELECT 1
            FROM public.support_cases sc
            WHERE sc.id = support_case_events.support_case_id
              AND sc.sender_id = public.current_user_sender_id()
          )
        )
      )
    )
  );

COMMENT ON POLICY support_case_events_select ON public.support_case_events IS
  'Platform and same-tenant users read all events. Client and sender scoped users read events for cases they own, except events that record an operator-only (internal) support message.';

COMMIT;
