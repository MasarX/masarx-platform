-- Migration: single-source customer-facing support message visibility
--
-- Direction and channel lookup metadata own customer-facing classification.
-- Global values apply to every organization. Tenant-scoped values only apply to
-- their own organization and take precedence over a global value of the same
-- identifier. Unmarked values remain operator-only.

BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SET LOCAL lock_timeout = '30s';

-- Tenant-specific customer-facing classifications live in a separate
-- override catalog so the historical lookup definition/value uniqueness
-- contracts and their ON CONFLICT callers remain valid.
CREATE TABLE IF NOT EXISTS public.lookup_value_overrides (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  lookup_definition_id UUID NOT NULL REFERENCES public.lookup_definitions(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  value TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'active',
  effective_from TIMESTAMPTZ,
  effective_until TIMESTAMPTZ,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT lookup_value_overrides_unique UNIQUE (lookup_definition_id, organization_id, value)
);
CREATE INDEX IF NOT EXISTS idx_lookup_value_overrides_lookup_org
  ON public.lookup_value_overrides (lookup_definition_id, organization_id, value)
  WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_lookup_value_overrides__organization_id__fk
  ON public.lookup_value_overrides (organization_id);
CREATE TRIGGER trg_lookup_value_overrides_set_updated_at
  BEFORE UPDATE ON public.lookup_value_overrides
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'lookup_value_overrides', TRUE, TRUE, FALSE,
  'Tenant-scoped customer-facing support lookup metadata; changes are controlled by the owning configuration workflow.')
ON CONFLICT (table_schema, table_name) DO NOTHING;
ALTER TABLE public.lookup_value_overrides ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.lookup_value_overrides FROM PUBLIC, anon, authenticated;
CREATE POLICY lookup_value_overrides_service_policy ON public.lookup_value_overrides
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);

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
  p_direction TEXT,
  p_channel TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
  WITH caller AS (
    SELECT public.current_user_org_id() AS organization_id
  ),
  direction_candidates AS (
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
    CROSS JOIN caller
    WHERE direction_definition.category = 'support_message_direction'
      AND direction_value.value = p_direction
      AND direction_value.status = 'active'
      AND direction_value.retired_at IS NULL
      AND direction_value.archived_at IS NULL
      AND (direction_value.effective_from IS NULL OR direction_value.effective_from <= now())
      AND (direction_value.effective_until IS NULL OR direction_value.effective_until > now())
      AND (
        (
          caller.organization_id IS NULL
          AND direction_definition.scope_type = 'global'
          AND direction_definition.organization_id IS NULL
          AND direction_value.organization_id IS NULL
        )
        OR (
          caller.organization_id IS NOT NULL
          AND (
            (
              direction_definition.scope_type = 'global'
              AND direction_definition.organization_id IS NULL
              AND (direction_value.organization_id IS NULL OR direction_value.organization_id = caller.organization_id)
            )
            OR (
              direction_definition.scope_type = 'tenant'
              AND direction_definition.organization_id = caller.organization_id
              AND direction_value.organization_id = caller.organization_id
            )
          )
        )
      )
    UNION ALL
    SELECT
      (override.metadata->>'customer_facing') = 'true' AS customer_facing,
      2 AS precedence
    FROM public.lookup_definitions direction_definition
    JOIN public.lookup_value_overrides override
      ON override.lookup_definition_id = direction_definition.id
    CROSS JOIN caller
    WHERE caller.organization_id IS NOT NULL
      AND direction_definition.category = 'support_message_direction'
      AND override.organization_id = caller.organization_id
      AND override.value = p_direction
      AND override.status = 'active'
      AND override.archived_at IS NULL
      AND (override.effective_from IS NULL OR override.effective_from <= now())
      AND (override.effective_until IS NULL OR override.effective_until > now())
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
    CROSS JOIN caller
    WHERE channel_definition.category = 'support_message_channel'
      AND channel_value.value = p_channel
      AND channel_value.status = 'active'
      AND channel_value.retired_at IS NULL
      AND channel_value.archived_at IS NULL
      AND (channel_value.effective_from IS NULL OR channel_value.effective_from <= now())
      AND (channel_value.effective_until IS NULL OR channel_value.effective_until > now())
      AND (
        (
          caller.organization_id IS NULL
          AND channel_definition.scope_type = 'global'
          AND channel_definition.organization_id IS NULL
          AND channel_value.organization_id IS NULL
        )
        OR (
          caller.organization_id IS NOT NULL
          AND (
            (
              channel_definition.scope_type = 'global'
              AND channel_definition.organization_id IS NULL
              AND (channel_value.organization_id IS NULL OR channel_value.organization_id = caller.organization_id)
            )
            OR (
              channel_definition.scope_type = 'tenant'
              AND channel_definition.organization_id = caller.organization_id
              AND channel_value.organization_id = caller.organization_id
            )
          )
        )
      )
    UNION ALL
    SELECT
      (override.metadata->>'customer_facing') = 'true' AS customer_facing,
      2 AS precedence
    FROM public.lookup_definitions channel_definition
    JOIN public.lookup_value_overrides override
      ON override.lookup_definition_id = channel_definition.id
    CROSS JOIN caller
    WHERE caller.organization_id IS NOT NULL
      AND channel_definition.category = 'support_message_channel'
      AND override.organization_id = caller.organization_id
      AND override.value = p_channel
      AND override.status = 'active'
      AND override.archived_at IS NULL
      AND (override.effective_from IS NULL OR override.effective_from <= now())
      AND (override.effective_until IS NULL OR override.effective_until > now())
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

REVOKE ALL ON FUNCTION public.support_message_is_customer_facing_v1(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.support_message_is_customer_facing_v1(TEXT, TEXT)
  TO authenticated, service_role, ui_rpc_executor;
GRANT EXECUTE ON FUNCTION public.guard_workflow_run_step_freshness_v1()
  TO ui_rpc_executor;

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
        OR public.support_message_is_customer_facing_v1(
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

-- 20261228100000 added the workflow-run freshness trigger after the previous executor
-- receipt epoch. Seal that one pre-existing dependency explicitly before this
-- migration records its own support-visibility helper.
DO $resolver_receipt$
DECLARE
  v_seal text := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_live jsonb;
  v_added jsonb;
  v_removed jsonb;
  v_freshness_guard jsonb := jsonb_build_object(
    'object_kind', 'function',
    'object_id', 'public.guard_workflow_run_step_freshness_v1()'::regprocedure::oid,
    'privilege', 'EXECUTE',
    'column_name', NULL
  );
  v_helper jsonb := jsonb_build_object(
    'object_kind', 'function',
    'object_id', 'public.support_message_is_customer_facing_v1(text,text)'::regprocedure::oid,
    'privilege', 'EXECUTE',
    'column_name', NULL
  );
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  IF EXISTS (SELECT 1 FROM public.marketplace_review_readback_state_v1 WHERE key = 'upgrade_hygiene_fail_closed_v1') THEN
    RAISE EXCEPTION 'Duplicate upgrade-hygiene executor receipt';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name), '[]'::jsonb)
    INTO v_live FROM public.ui_rpc_executor_privilege_plan_v1() p;
  SELECT COALESCE(jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name'), '[]'::jsonb)
    INTO v_added FROM jsonb_array_elements(v_live) entry
   WHERE NOT v_after @> jsonb_build_array(entry);
  SELECT COALESCE(jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name'), '[]'::jsonb)
    INTO v_removed FROM jsonb_array_elements(v_after) entry
   WHERE NOT v_live @> jsonb_build_array(entry);
  IF v_removed <> '[]'::jsonb OR jsonb_array_length(v_added) IS DISTINCT FROM 2
     OR NOT v_added @> jsonb_build_array(v_freshness_guard)
     OR NOT v_added @> jsonb_build_array(v_helper) THEN
    RAISE EXCEPTION 'Unexpected upgrade-hygiene privilege-plan delta: added %, removed %', v_added, v_removed;
  END IF;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('upgrade_hygiene_fail_closed_v1', jsonb_build_object(
    'predecessor_seal', v_seal,
    'plan_before', v_before,
    'plan_after', v_after,
    'added', jsonb_build_array(v_freshness_guard)
  ));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || jsonb_build_array(v_freshness_guard)) entry
  ) WHERE key IN ('plan_before', 'plan_after');
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$resolver_receipt$;

-- The shared read policies now depend on this SECURITY DEFINER helper. Seal the
-- resulting ui_rpc_executor EXECUTE grant in the repository receipt before the
-- migration commits.
DO $receipt$
DECLARE
  v_seal text := obj_description('public.marketplace_review_readback_state_v1'::regclass, 'pg_class');
  v_digest text;
  v_before jsonb;
  v_after jsonb;
  v_live jsonb;
  v_added jsonb;
  v_removed jsonb;
BEGIN
  LOCK TABLE public.marketplace_review_readback_state_v1 IN EXCLUSIVE MODE;
  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  IF v_digest IS NULL OR v_seal IS DISTINCT FROM 'marketplace_review_readback_state_v1:sha256:' || v_digest THEN
    RAISE EXCEPTION 'Privilege receipt integrity mismatch';
  END IF;
  SELECT value INTO STRICT v_before FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_before';
  SELECT value INTO STRICT v_after FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after';
  SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name), '[]'::jsonb)
    INTO v_live FROM public.ui_rpc_executor_privilege_plan_v1() p;
  SELECT COALESCE(jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name'), '[]'::jsonb)
    INTO v_added
    FROM jsonb_array_elements(v_live) entry
   WHERE NOT v_after @> jsonb_build_array(entry);
  SELECT COALESCE(jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name'), '[]'::jsonb)
    INTO v_removed
    FROM jsonb_array_elements(v_after) entry
   WHERE NOT v_live @> jsonb_build_array(entry);
  IF v_added IS DISTINCT FROM jsonb_build_array(jsonb_build_object(
    'object_kind', 'function',
    'object_id', 'public.support_message_is_customer_facing_v1(text,text)'::regprocedure::oid,
    'privilege', 'EXECUTE',
    'column_name', NULL
  )) OR v_removed <> '[]'::jsonb THEN
    RAISE EXCEPTION 'Unexpected privilege-plan delta for support customer-facing visibility: added %, removed %', v_added, v_removed;
  END IF;

  INSERT INTO public.marketplace_review_readback_state_v1(key, value)
  VALUES ('support_customer_facing_message_rule_v2', jsonb_build_object(
    'predecessor_seal', v_seal,
    'plan_before', v_before,
    'plan_after', v_after,
    'added', v_added
  ));
  UPDATE public.marketplace_review_readback_state_v1 SET value = (
    SELECT jsonb_agg(entry ORDER BY entry->>'object_kind', (entry->>'object_id')::oid,
      entry->>'privilege', entry->>'column_name')
    FROM jsonb_array_elements(value || v_added) entry
  ) WHERE key IN ('plan_before', 'plan_after');

  IF (SELECT jsonb_agg(to_jsonb(p) ORDER BY object_kind, object_id, privilege, column_name)
        FROM public.ui_rpc_executor_privilege_plan_v1() p)
     IS DISTINCT FROM (SELECT value FROM public.marketplace_review_readback_state_v1 WHERE key = 'plan_after') THEN
    RAISE EXCEPTION 'Unexpected privilege change for support customer-facing visibility';
  END IF;

  SELECT encode(sha256(convert_to(jsonb_object_agg(key, value ORDER BY key)::text, 'UTF8')), 'hex')
    INTO v_digest FROM public.marketplace_review_readback_state_v1;
  EXECUTE format('COMMENT ON TABLE public.marketplace_review_readback_state_v1 IS %L',
    'marketplace_review_readback_state_v1:sha256:' || v_digest);
END;
$receipt$;

COMMIT;
