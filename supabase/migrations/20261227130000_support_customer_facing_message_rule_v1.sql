-- Migration: single source for customer-facing support message visibility
--
-- The direction and channel lookups own the customer-facing classification.
-- New lookup values remain operator-only until their metadata explicitly marks
-- them as customer-facing. Both support message RLS policies use the helper
-- below so their visibility contract cannot drift independently.

BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- Preserve the visibility contract for the existing customer-facing values.
UPDATE public.lookup_values lv
SET metadata = COALESCE(lv.metadata, '{}'::jsonb) || jsonb_build_object('customer_facing', true),
    updated_at = now()
FROM public.lookup_definitions ld
WHERE ld.id = lv.lookup_definition_id
  AND ld.category = 'support_message_direction'
  AND lv.value IN ('inbound', 'outbound');

UPDATE public.lookup_values lv
SET metadata = COALESCE(lv.metadata, '{}'::jsonb) || jsonb_build_object('customer_facing', false),
    updated_at = now()
FROM public.lookup_definitions ld
WHERE ld.id = lv.lookup_definition_id
  AND ld.category = 'support_message_direction'
  AND lv.value = 'internal';

UPDATE public.lookup_values lv
SET metadata = COALESCE(lv.metadata, '{}'::jsonb) || jsonb_build_object('customer_facing', true),
    updated_at = now()
FROM public.lookup_definitions ld
WHERE ld.id = lv.lookup_definition_id
  AND ld.category = 'support_message_channel'
  AND lv.value IN ('in_app', 'whatsapp', 'sms', 'email', 'phone', 'api');

UPDATE public.lookup_values lv
SET metadata = COALESCE(lv.metadata, '{}'::jsonb) || jsonb_build_object('customer_facing', false),
    updated_at = now()
FROM public.lookup_definitions ld
WHERE ld.id = lv.lookup_definition_id
  AND ld.category = 'support_message_channel'
  AND lv.value = 'internal';

CREATE OR REPLACE FUNCTION public.support_message_is_customer_facing_v1(
  p_direction TEXT,
  p_channel TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.lookup_definitions direction_definition
    JOIN public.lookup_values direction_value
      ON direction_value.lookup_definition_id = direction_definition.id
    JOIN public.lookup_definitions channel_definition
      ON channel_definition.category = 'support_message_channel'
    JOIN public.lookup_values channel_value
      ON channel_value.lookup_definition_id = channel_definition.id
    WHERE direction_definition.category = 'support_message_direction'
      AND direction_value.value = p_direction
      AND direction_value.status = 'active'
      AND direction_value.retired_at IS NULL
      AND direction_value.metadata->>'customer_facing' = 'true'
      AND channel_value.value = p_channel
      AND channel_value.status = 'active'
      AND channel_value.retired_at IS NULL
      AND channel_value.metadata->>'customer_facing' = 'true'
  );
$$;

REVOKE ALL ON FUNCTION public.support_message_is_customer_facing_v1(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.support_message_is_customer_facing_v1(TEXT, TEXT)
  TO authenticated, service_role, ui_rpc_executor;

ALTER POLICY support_messages_select ON public.support_messages
  USING (
    (SELECT public.is_platform_user())
    OR (
      (SELECT public.current_user_scope_type()) = 'tenant'
      AND organization_id = (SELECT public.current_user_org_id())
    )
    OR (
      public.support_message_is_customer_facing_v1(direction, channel)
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
  'Platform and same-tenant users read all messages. Client and sender scoped users read only messages whose direction and channel lookup values are marked customer-facing for cases they own.';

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
        OR public.support_message_is_customer_facing_v1(payload->>'direction', payload->>'channel')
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
  'Platform and same-tenant users read all events. Client and sender scoped users read events for cases they own, except events that record a support message whose direction or channel is not marked customer-facing.';

COMMIT;
