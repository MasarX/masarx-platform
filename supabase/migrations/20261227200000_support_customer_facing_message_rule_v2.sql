-- Migration: single-source customer-facing support message visibility
--
-- Direction and channel lookup metadata own customer-facing classification.
-- Global values apply to every organization. Tenant-scoped values only apply to
-- their own organization and take precedence over a global value of the same
-- identifier. Unmarked values remain operator-only.

BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- Preserve the existing customer-facing contract on the global seed rows. Do
-- not rewrite tenant-owned lookup rows when this migration is replayed.
UPDATE public.lookup_values lv
SET metadata = COALESCE(lv.metadata, '{}'::jsonb) || jsonb_build_object('customer_facing', true),
    updated_at = now()
FROM public.lookup_definitions ld
WHERE ld.id = lv.lookup_definition_id
  AND ld.category = 'support_message_direction'
  AND ld.scope_type = 'global'
  AND ld.organization_id IS NULL
  AND lv.organization_id IS NULL
  AND lv.value IN ('inbound', 'outbound');

UPDATE public.lookup_values lv
SET metadata = COALESCE(lv.metadata, '{}'::jsonb) || jsonb_build_object('customer_facing', false),
    updated_at = now()
FROM public.lookup_definitions ld
WHERE ld.id = lv.lookup_definition_id
  AND ld.category = 'support_message_direction'
  AND ld.scope_type = 'global'
  AND ld.organization_id IS NULL
  AND lv.organization_id IS NULL
  AND lv.value = 'internal';

UPDATE public.lookup_values lv
SET metadata = COALESCE(lv.metadata, '{}'::jsonb) || jsonb_build_object('customer_facing', true),
    updated_at = now()
FROM public.lookup_definitions ld
WHERE ld.id = lv.lookup_definition_id
  AND ld.category = 'support_message_channel'
  AND ld.scope_type = 'global'
  AND ld.organization_id IS NULL
  AND lv.organization_id IS NULL
  AND lv.value IN ('in_app', 'whatsapp', 'sms', 'email', 'phone', 'api');

UPDATE public.lookup_values lv
SET metadata = COALESCE(lv.metadata, '{}'::jsonb) || jsonb_build_object('customer_facing', false),
    updated_at = now()
FROM public.lookup_definitions ld
WHERE ld.id = lv.lookup_definition_id
  AND ld.category = 'support_message_channel'
  AND ld.scope_type = 'global'
  AND ld.organization_id IS NULL
  AND lv.organization_id IS NULL
  AND lv.value = 'internal';

CREATE OR REPLACE FUNCTION public.support_message_is_customer_facing_v1(
  p_organization_id UUID,
  p_direction TEXT,
  p_channel TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  WITH direction_candidates AS (
    SELECT
      (direction_value.metadata->>'customer_facing') = 'true' AS customer_facing,
      CASE
        WHEN direction_definition.scope_type = 'tenant' THEN 2
        WHEN direction_value.organization_id IS NOT NULL THEN 1
        ELSE 0
      END AS precedence
    FROM public.lookup_definitions direction_definition
    JOIN public.lookup_values direction_value
      ON direction_value.lookup_definition_id = direction_definition.id
    WHERE direction_definition.category = 'support_message_direction'
      AND direction_value.value = p_direction
      AND direction_value.status = 'active'
      AND direction_value.retired_at IS NULL
      AND direction_value.archived_at IS NULL
      AND (direction_value.effective_from IS NULL OR direction_value.effective_from <= now())
      AND (direction_value.effective_until IS NULL OR direction_value.effective_until > now())
      AND (
        (
          p_organization_id IS NULL
          AND direction_definition.scope_type = 'global'
          AND direction_definition.organization_id IS NULL
          AND direction_value.organization_id IS NULL
        )
        OR (
          p_organization_id IS NOT NULL
          AND (
            (
              direction_definition.scope_type = 'global'
              AND direction_definition.organization_id IS NULL
              AND (direction_value.organization_id IS NULL OR direction_value.organization_id = p_organization_id)
            )
            OR (
              direction_definition.scope_type = 'tenant'
              AND direction_definition.organization_id = p_organization_id
              AND direction_value.organization_id = p_organization_id
            )
          )
        )
      )
  ),
  channel_candidates AS (
    SELECT
      (channel_value.metadata->>'customer_facing') = 'true' AS customer_facing,
      CASE
        WHEN channel_definition.scope_type = 'tenant' THEN 2
        WHEN channel_value.organization_id IS NOT NULL THEN 1
        ELSE 0
      END AS precedence
    FROM public.lookup_definitions channel_definition
    JOIN public.lookup_values channel_value
      ON channel_value.lookup_definition_id = channel_definition.id
    WHERE channel_definition.category = 'support_message_channel'
      AND channel_value.value = p_channel
      AND channel_value.status = 'active'
      AND channel_value.retired_at IS NULL
      AND channel_value.archived_at IS NULL
      AND (channel_value.effective_from IS NULL OR channel_value.effective_from <= now())
      AND (channel_value.effective_until IS NULL OR channel_value.effective_until > now())
      AND (
        (
          p_organization_id IS NULL
          AND channel_definition.scope_type = 'global'
          AND channel_definition.organization_id IS NULL
          AND channel_value.organization_id IS NULL
        )
        OR (
          p_organization_id IS NOT NULL
          AND (
            (
              channel_definition.scope_type = 'global'
              AND channel_definition.organization_id IS NULL
              AND (channel_value.organization_id IS NULL OR channel_value.organization_id = p_organization_id)
            )
            OR (
              channel_definition.scope_type = 'tenant'
              AND channel_definition.organization_id = p_organization_id
              AND channel_value.organization_id = p_organization_id
            )
          )
        )
      )
  )
  SELECT COALESCE(
    (SELECT customer_facing FROM direction_candidates ORDER BY precedence DESC LIMIT 1),
    FALSE
  )
  AND COALESCE(
    (SELECT customer_facing FROM channel_candidates ORDER BY precedence DESC LIMIT 1),
    FALSE
  );
$$;

-- Keep the original two-argument contract for direct callers and existing
-- tests. Policies pass the message organization through the scoped overload.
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
  SELECT public.support_message_is_customer_facing_v1(NULL::UUID, p_direction, p_channel);
$$;

REVOKE ALL ON FUNCTION public.support_message_is_customer_facing_v1(UUID, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.support_message_is_customer_facing_v1(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.support_message_is_customer_facing_v1(UUID, TEXT, TEXT)
  TO authenticated, service_role, ui_rpc_executor;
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
      public.support_message_is_customer_facing_v1(organization_id, direction, channel)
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
        OR public.support_message_is_customer_facing_v1(
          organization_id,
          payload->>'direction',
          payload->>'channel'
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
  'Platform and same-tenant users read all events. Client and sender scoped users read events for cases they own, except events that record a support message whose direction or channel is not marked customer-facing.';

COMMIT;
