-- FieldOps messages to dispatch, and the driver inbox.
--
-- A message opens a support case (channel in_app) with one inbound support
-- message, so dispatch works it in the Console's Support cases like any other.
-- The inbox lists the outbound messages dispatch sent on the caller's own
-- cases. support_messages is an immutable ledger, so read state has its own
-- table. Topics come from mobile_support_policy (tenant over global).
--
-- Compatibility: additive only. The previous release calls none of this, and
-- the cases it creates have no fieldops_driver source, so no inbox shows them.

BEGIN;
SET LOCAL lock_timeout = '30s';
SET LOCAL search_path TO public, extensions, pg_temp;

-------------------------------------------------------------------------------
-- Topics
-------------------------------------------------------------------------------

-- requires_global_default is FALSE because TRUE also makes the category a required
-- tenant default, which would turn every existing tenant's onboarding readiness
-- to blocked. The global row below still applies to every tenant.
INSERT INTO public.settings_category_registry (
  category, description, requires_schema, requires_global_default,
  side_effecting, safe_missing_behavior, allowed_scopes
) VALUES (
  'mobile_support_policy', 'Topics a FieldOps user can send to dispatch and the case priority of each.',
  TRUE, FALSE, FALSE, 'return_null', '["global","tenant"]'::jsonb
);

INSERT INTO public.schema_registry (category, version, schema, description, examples, is_active)
VALUES (
  'mobile_support_policy', 1,
  '{
    "$schema": "http://json-schema.org/draft-07/schema#",
    "title": "Mobile Support Policy",
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "version": {"const": 1},
      "topics": {
        "type": "array", "minItems": 1, "maxItems": 12,
        "items": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "key": {"type": "string", "pattern": "^[a-z][a-z0-9_]{0,39}$"},
            "label_en": {"type": "string", "minLength": 1, "maxLength": 60},
            "label_ar": {"type": "string", "minLength": 1, "maxLength": 60},
            "icon": {"type": "string", "minLength": 1},
            "priority": {"type": "string", "enum": ["urgent", "high", "medium", "low"]}
          },
          "required": ["key", "label_en", "label_ar", "priority"]
        }
      }
    },
    "required": ["version", "topics"]
  }'::jsonb,
  'Topics a FieldOps user can send to dispatch.',
  '[{"version":1,"topics":[{"key":"other","label_en":"Something else","label_ar":"أمر آخر","icon":"message","priority":"low"}]}]'::jsonb,
  TRUE
);

WITH inserted AS (
  INSERT INTO public.settings_versions (category, scope_type, scope_id, version, value, schema_version, created_at)
  VALUES (
    'mobile_support_policy', 'global', NULL, 1,
    '{"version":1,"topics":[
      {"key":"customer","label_en":"Customer or address","label_ar":"العميل أو العنوان","icon":"user","priority":"high"},
      {"key":"vehicle","label_en":"Vehicle problem","label_ar":"مشكلة في المركبة","icon":"truck","priority":"high"},
      {"key":"running_late","label_en":"Running late","label_ar":"التأخر عن الموعد","icon":"clock","priority":"high"},
      {"key":"cash","label_en":"Cash or wallet","label_ar":"النقد أو المحفظة","icon":"cash","priority":"medium"},
      {"key":"app","label_en":"App or scanner","label_ar":"التطبيق أو الماسح","icon":"scan","priority":"medium"},
      {"key":"other","label_en":"Something else","label_ar":"أمر آخر","icon":"message","priority":"low"}
    ]}'::jsonb,
    1, clock_timestamp()
  )
  RETURNING id, value
)
INSERT INTO public.settings (category, scope_type, scope_id, settings_version_id, cached_value, last_updated)
SELECT 'mobile_support_policy', 'global', NULL, id, value, clock_timestamp() FROM inserted;

CREATE FUNCTION api.resolve_mobile_support_policy_v1(p_context JSONB)
RETURNS TABLE (
  settings_id UUID, settings_version_id UUID, scope_type TEXT, scope_id UUID,
  value JSONB, version INTEGER, scope_path JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
BEGIN
  IF auth.uid() IS NULL OR NOT public.user_has_permission_v1('tasks.complete', public.current_user_org_id()) THEN
    RAISE EXCEPTION 'resolve_mobile_support_policy_v1 requires tasks.complete' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT * FROM public.resolve_fieldops_policy_row_v1('mobile_support_policy', p_context);
END;
$function$;

-------------------------------------------------------------------------------
-- Read state
-------------------------------------------------------------------------------

CREATE TABLE public.fieldops_inbox_reads (
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  support_message_id UUID NOT NULL REFERENCES public.support_messages(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, support_message_id)
);

COMMENT ON TABLE public.fieldops_inbox_reads IS
  'Which dispatch messages a FieldOps user has read. created_at is the first read. Reached only through the api inbox functions.';

CREATE INDEX idx_fieldops_inbox_reads__support_message_id__fk ON public.fieldops_inbox_reads (support_message_id);
CREATE INDEX idx_fieldops_inbox_reads__organization_id__fk ON public.fieldops_inbox_reads (organization_id);

ALTER TABLE public.fieldops_inbox_reads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.fieldops_inbox_reads FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.fieldops_inbox_reads TO service_role;

CREATE POLICY fieldops_inbox_reads_service_policy ON public.fieldops_inbox_reads
  FOR ALL TO service_role USING (TRUE) WITH CHECK (TRUE);

INSERT INTO public.table_contracts (table_schema, table_name, created_at_required, updated_at_required, audit_enabled, notes)
VALUES ('public', 'fieldops_inbox_reads', TRUE, FALSE, FALSE, 'FieldOps inbox read marks; one row per user and message.');

-------------------------------------------------------------------------------
-- Send a message to dispatch
-------------------------------------------------------------------------------

CREATE FUNCTION api.submit_fieldops_support_message_v1(
  p_topic TEXT,
  p_message TEXT,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
  v_name TEXT;
  v_message TEXT := NULLIF(btrim(COALESCE(p_message, '')), '');
  v_policy RECORD;
  v_topic JSONB;
  v_key TEXT;
  v_case RECORD;
  v_case_id UUID := gen_random_uuid();
  v_message_id UUID := gen_random_uuid();
  v_subject TEXT;
  v_resolution_id UUID;
  v_decision_id UUID;
BEGIN
  IF v_user IS NULL OR v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR NOT public.user_has_permission_v1('tasks.complete', v_org) THEN
    RAISE EXCEPTION 'submit_fieldops_support_message_v1 requires a tenant user with tasks.complete' USING ERRCODE = '42501';
  END IF;
  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_support_message_v1 requires idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF v_message IS NULL OR char_length(v_message) > 2000 THEN
    RAISE EXCEPTION 'submit_fieldops_support_message_v1 requires a message of 1 to 2000 characters' USING ERRCODE = '22023';
  END IF;

  -- Serialize the caller's sends so a replay cannot race its original.
  SELECT NULLIF(btrim(u.full_name), '') INTO v_name
    FROM public.users u
   WHERE u.id = v_user AND u.organization_id = v_org
     FOR UPDATE;

  v_key := 'fieldops-support:' || v_user || ':' || p_idempotency_key;
  SELECT sc.id, (
           SELECT dl.id FROM public.decision_log dl
            WHERE dl.organization_id = v_org
              AND dl.decision_category = 'support_case.create'
              AND dl.correlation_id = p_idempotency_key
              AND dl.resource_id = sc.id
            ORDER BY dl.timestamp DESC
            LIMIT 1
         ) AS decision_id
    INTO v_case
    FROM public.support_cases sc
   WHERE sc.organization_id = v_org AND sc.idempotency_key = v_key;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'ok', TRUE, 'state', 'replayed', 'decision_log_id', v_case.decision_id, 'support_case_id', v_case.id
    );
  END IF;

  SELECT * INTO v_policy
    FROM public.resolve_fieldops_policy_row_v1('mobile_support_policy', '{}'::jsonb);
  SELECT topic.value INTO v_topic
    FROM jsonb_array_elements(v_policy.value->'topics') AS topic(value)
   WHERE topic.value->>'key' = p_topic
   LIMIT 1;
  IF v_topic IS NULL THEN
    RAISE EXCEPTION 'submit_fieldops_support_message_v1: topic is not in mobile_support_policy' USING ERRCODE = '22023';
  END IF;

  v_resolution_id := public.log_settings_resolution(
    p_organization_id => v_org,
    p_category => 'mobile_support_policy',
    p_winning_scope_type => v_policy.scope_type,
    p_winning_scope_id => v_policy.scope_id,
    p_winning_settings_id => v_policy.settings_id,
    p_winning_settings_version_id => v_policy.settings_version_id,
    p_winning_version => v_policy.version,
    p_scope_path => COALESCE(v_policy.scope_path, '[]'::jsonb),
    p_inputs => jsonb_build_object('action', 'submit_fieldops_support_message', 'topic', p_topic)
  );

  v_subject := concat_ws(': ', v_name, v_topic->>'label_en');

  -- resource_type/resource_id address the case to this user; the inbox reads it back.
  INSERT INTO public.support_cases (
    id, organization_id, resource_type, resource_id, status, priority, subject, channel,
    opened_at, idempotency_key, version, metadata
  ) VALUES (
    v_case_id, v_org, 'user', v_user, 'open', v_topic->>'priority', v_subject, 'in_app',
    now(), v_key, 2,
    jsonb_build_object(
      'source', 'fieldops_driver', 'topic', p_topic,
      'topic_label_en', v_topic->>'label_en', 'topic_label_ar', v_topic->>'label_ar'
    )
  );
  INSERT INTO public.support_messages (
    id, support_case_id, organization_id, direction, channel, actor_user_id, body, metadata
  ) VALUES (
    v_message_id, v_case_id, v_org, 'inbound', 'in_app', v_user, v_message,
    jsonb_build_object('source', 'fieldops_driver')
  );
  INSERT INTO public.support_case_events (
    support_case_id, organization_id, event_type, from_status, to_status,
    actor_user_id, payload, idempotency_key, case_version, settings_resolution_id
  ) VALUES
    (v_case_id, v_org, 'support_case.created', NULL, 'open', v_user,
     jsonb_build_object('subject', v_subject, 'priority', v_topic->>'priority', 'channel', 'in_app'),
     v_key, 1, v_resolution_id),
    (v_case_id, v_org, 'support_case.message_sent', 'open', 'open', v_user,
     jsonb_build_object('support_message_id', v_message_id, 'direction', 'inbound', 'channel', 'in_app', 'has_body', TRUE),
     NULL, 2, v_resolution_id);

  PERFORM public.enqueue_domain_event(
    p_organization_id => v_org,
    p_event_type => 'support_case.created',
    p_resource_type => 'support_case',
    p_resource_id => v_case_id,
    p_payload => jsonb_build_object(
      'support_case_id', v_case_id, 'priority', v_topic->>'priority', 'channel', 'in_app', 'subject', v_subject
    ),
    p_correlation_id => p_idempotency_key
  );
  v_decision_id := public.log_decision(
    p_organization_id => v_org,
    p_decision_category => 'support_case.create',
    p_resource_type => 'support_case',
    p_resource_id => v_case_id,
    p_decision_point => 'create',
    p_decision_outcome => 'created',
    p_performed_by_system => 'fieldops_mobile_v2',
    p_correlation_id => p_idempotency_key,
    p_decision_inputs => jsonb_build_object(
      'actor_user_id', v_user, 'topic', p_topic, 'priority', v_topic->>'priority', 'channel', 'in_app'
    ),
    p_settings_resolution_id => v_resolution_id
  );

  RETURN jsonb_build_object(
    'ok', TRUE, 'state', 'sent', 'decision_log_id', v_decision_id, 'support_case_id', v_case_id
  );
END;
$function$;

COMMENT ON FUNCTION api.submit_fieldops_support_message_v1(TEXT, TEXT, UUID) IS
  'Opens a support case for dispatch from the caller, with a mobile_support_policy topic. A replayed key returns the first case.';

-------------------------------------------------------------------------------
-- Inbox
-------------------------------------------------------------------------------

-- Messages dispatch addressed to the caller. Internal notes never qualify.
CREATE FUNCTION public.fieldops_inbox_messages_v1(p_user_id UUID, p_organization_id UUID)
RETURNS TABLE (
  id UUID, body TEXT, sent_at TIMESTAMPTZ, is_read BOOLEAN,
  topic TEXT, topic_label_en TEXT, topic_label_ar TEXT
)
LANGUAGE sql
STABLE
SET search_path TO public, extensions, pg_temp
AS $function$
  SELECT sm.id, sm.body, sm.created_at, r.user_id IS NOT NULL,
         sc.metadata->>'topic', sc.metadata->>'topic_label_en', sc.metadata->>'topic_label_ar'
    FROM public.support_cases sc
    JOIN public.support_messages sm
      ON sm.support_case_id = sc.id AND sm.organization_id = sc.organization_id
    LEFT JOIN public.fieldops_inbox_reads r
      ON r.support_message_id = sm.id AND r.user_id = p_user_id
   WHERE sc.organization_id = p_organization_id
     AND sc.resource_type = 'user'
     AND sc.resource_id = p_user_id
     AND sc.metadata->>'source' = 'fieldops_driver'
     AND sm.direction = 'outbound'
     AND sm.channel <> 'internal'
     AND NULLIF(btrim(sm.body), '') IS NOT NULL;
$function$;

CREATE FUNCTION api.read_fieldops_inbox_v1()
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
BEGIN
  IF v_user IS NULL OR v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR NOT public.user_has_permission_v1('tasks.complete', v_org) THEN
    RAISE EXCEPTION 'read_fieldops_inbox_v1 requires a tenant user with tasks.complete' USING ERRCODE = '42501';
  END IF;

  RETURN jsonb_build_object(
    'unread_count', (
      SELECT count(*) FROM public.fieldops_inbox_messages_v1(v_user, v_org) m WHERE NOT m.is_read
    ),
    'items', COALESCE((
      SELECT jsonb_agg(to_jsonb(latest) ORDER BY latest.sent_at DESC, latest.id)
        FROM (
          SELECT * FROM public.fieldops_inbox_messages_v1(v_user, v_org) m
           ORDER BY m.sent_at DESC, m.id
           LIMIT 100
        ) latest
    ), '[]'::jsonb)
  );
END;
$function$;

COMMENT ON FUNCTION api.read_fieldops_inbox_v1() IS
  'The latest 100 messages dispatch sent on the caller''s own FieldOps support cases, and the unread count.';

CREATE FUNCTION api.mark_fieldops_inbox_read_v1(p_message_ids UUID[])
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO public, extensions, pg_temp
AS $function$
DECLARE
  v_user UUID := auth.uid();
  v_org UUID := public.current_user_org_id();
BEGIN
  IF v_user IS NULL OR v_org IS NULL
     OR public.current_user_scope_type() IS DISTINCT FROM 'tenant'
     OR NOT public.user_has_permission_v1('tasks.complete', v_org) THEN
    RAISE EXCEPTION 'mark_fieldops_inbox_read_v1 requires a tenant user with tasks.complete' USING ERRCODE = '42501';
  END IF;

  -- Ids that are not in the caller's inbox are ignored.
  INSERT INTO public.fieldops_inbox_reads (user_id, support_message_id, organization_id)
  SELECT v_user, m.id, v_org
    FROM public.fieldops_inbox_messages_v1(v_user, v_org) m
   WHERE m.id = ANY(p_message_ids)
  ON CONFLICT (user_id, support_message_id) DO NOTHING;

  RETURN api.read_fieldops_inbox_v1();
END;
$function$;

REVOKE ALL ON FUNCTION public.fieldops_inbox_messages_v1(UUID, UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.resolve_mobile_support_policy_v1(JSONB) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.submit_fieldops_support_message_v1(TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.read_fieldops_inbox_v1() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION api.mark_fieldops_inbox_read_v1(UUID[]) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION api.resolve_mobile_support_policy_v1(JSONB) TO authenticated;
GRANT EXECUTE ON FUNCTION api.submit_fieldops_support_message_v1(TEXT, TEXT, UUID) TO authenticated;
GRANT EXECUTE ON FUNCTION api.read_fieldops_inbox_v1() TO authenticated;
GRANT EXECUTE ON FUNCTION api.mark_fieldops_inbox_read_v1(UUID[]) TO authenticated;

COMMIT;
