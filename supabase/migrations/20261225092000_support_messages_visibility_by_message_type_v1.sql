-- Migration: support_messages visibility by message type
-- Date: 2026-12-08
--
-- Purpose:
--   Client- and sender-scoped users read only customer-facing support messages
--   (direction inbound or outbound, on a non-internal channel) on cases they
--   own. Platform and tenant (operator) reads are unchanged, and service_role
--   keeps its own policy.
--
--   The allowlist is deny-by-default: a direction or channel value added later
--   to the support_message_direction or support_message_channel lookups stays
--   operator-only until this policy names it.
--
--   Access helpers sit in scalar subqueries so they run once per statement, as in
--   20261225025500_list_read_access_once_per_statement_v1.sql.
--
-- Compatibility:
--   ALTER POLICY changes only the USING expression; the policy name and its
--   role list (authenticated plus ui_rpc_executor from
--   20261027030000_ui_rpc_executor_role_v1.sql) stay as they are. No columns,
--   grants or functions change, so the previous release reads customer-facing
--   messages exactly as before.
--
--   v_support_message_directory and v_support_case_summary are
--   security_invoker views over support_messages, so they inherit this policy.
--
-- Grants: none changed.
-- Policy: support_messages_select ON public.support_messages, FOR SELECT, roles unchanged.

BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

ALTER POLICY support_messages_select ON public.support_messages
  USING (
    (SELECT public.is_platform_user())
    OR (
      (SELECT public.current_user_scope_type()) = 'tenant'
      AND organization_id = (SELECT public.current_user_org_id())
    )
    OR (
      direction IN ('inbound', 'outbound')
      AND channel <> 'internal'
      AND (
        (
          (SELECT public.current_user_scope_type()) = 'client'
          AND EXISTS (
            SELECT 1
            FROM public.support_cases sc
            WHERE sc.id = support_messages.support_case_id
              AND sc.client_id = (SELECT public.current_user_client_id())
          )
        )
        OR (
          (SELECT public.current_user_scope_type()) = 'sender'
          AND EXISTS (
            SELECT 1
            FROM public.support_cases sc
            WHERE sc.id = support_messages.support_case_id
              AND sc.sender_id = (SELECT public.current_user_sender_id())
          )
        )
      )
    )
  );

COMMENT ON POLICY support_messages_select ON public.support_messages IS
  'Platform and same-tenant users read all messages. Client and sender scoped users read only inbound or outbound messages on non-internal channels for cases they own.';

COMMIT;
