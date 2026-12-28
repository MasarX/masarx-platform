-- pgTAP: support message visibility has one lookup-backed rule for both RLS policies.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(27);

SELECT has_function(
  'public',
  'support_message_is_customer_facing_v1',
  ARRAY['text', 'text'],
  'two-argument customer-facing support message helper remains available'
);
SELECT ok(
  to_regprocedure('public.support_message_is_customer_facing_v1(uuid,text,text)') IS NULL,
  'the helper has no caller-controlled organization UUID overload'
);
SELECT ok(
  has_function_privilege('authenticated', 'public.support_message_is_customer_facing_v1(text,text)', 'EXECUTE')
  AND has_function_privilege('ui_rpc_executor', 'public.support_message_is_customer_facing_v1(text,text)', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.support_message_is_customer_facing_v1(text,text)', 'EXECUTE'),
  'only signed-in RLS callers and the UI executor can execute the helper'
);

SELECT is(
  public.support_message_is_customer_facing_v1('inbound', 'in_app'),
  TRUE,
  'the canonical inbound in-app message is customer-facing'
);
SELECT is(
  public.support_message_is_customer_facing_v1('outbound', 'api'),
  TRUE,
  'the canonical outbound API message is customer-facing'
);
SELECT is(
  public.support_message_is_customer_facing_v1('internal', 'internal'),
  FALSE,
  'the internal direction and channel are operator-only'
);
SELECT is(
  public.support_message_is_customer_facing_v1('pgtap_new_direction', 'in_app'),
  FALSE,
  'an unlisted direction is operator-only by default'
);
SELECT is(
  public.support_message_is_customer_facing_v1('inbound', 'pgtap_new_channel'),
  FALSE,
  'an unlisted channel is operator-only by default'
);
SELECT is(
  public.support_message_is_customer_facing_v1('inbound', 'in_app'),
  TRUE,
  'global customer-facing values remain available through the two-argument helper'
);

DO $$
DECLARE
  v_org uuid := '00000000-0000-0000-0000-00000000f281';
  v_other_org uuid := '00000000-0000-0000-0000-00000000f282';
  v_user uuid := '00000000-0000-0000-0000-00000000f283';
  v_direction_id uuid;
  v_channel_id uuid;
BEGIN
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Support helper tenant', 'support-helper-' || v_org),
    (v_other_org, 'Support helper other tenant', 'support-helper-' || v_other_org)
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    ('00000000-0000-0000-0000-00000000f290', v_org, 'Support helper client', 'support-helper-client', 'active'),
    ('00000000-0000-0000-0000-00000000f291', v_other_org, 'Support helper other client', 'support-helper-other-client', 'active')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.senders (id, client_id, name, status) VALUES
    ('00000000-0000-0000-0000-00000000f292', '00000000-0000-0000-0000-00000000f290', 'Support helper sender', 'active'),
    ('00000000-0000-0000-0000-00000000f293', '00000000-0000-0000-0000-00000000f291', 'Support helper other sender', 'active')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (v_user, v_org, v_user || '@example.test', 'Support helper client', 'client_admin', 'active', 'client', '00000000-0000-0000-0000-00000000f290'),
    ('00000000-0000-0000-0000-00000000f287', v_org, 'support-helper-sender@example.test', 'Support helper sender', 'sender_user', 'active', 'sender', '00000000-0000-0000-0000-00000000f292'),
    ('00000000-0000-0000-0000-00000000f288', v_org, 'support-helper-operator@example.test', 'Support helper operator', 'ops_admin', 'active', 'tenant', NULL),
    ('00000000-0000-0000-0000-00000000f289', v_other_org, 'support-helper-other@example.test', 'Support helper other client', 'client_admin', 'active', 'client', '00000000-0000-0000-0000-00000000f291')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.support_cases (id, organization_id, client_id, sender_id, status, priority) VALUES
    ('00000000-0000-0000-0000-00000000f294', v_org, '00000000-0000-0000-0000-00000000f290', '00000000-0000-0000-0000-00000000f292', 'open', 'medium')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.support_messages (id, support_case_id, organization_id, direction, channel, actor_user_id, body) VALUES
    ('00000000-0000-0000-0000-00000000f285', '00000000-0000-0000-0000-00000000f294', v_org, 'inbound', 'in_app', v_user, 'support-helper-visible-message')
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.support_case_events (id, support_case_id, organization_id, event_type, actor_user_id, payload, case_version) VALUES
    ('00000000-0000-0000-0000-00000000f286', '00000000-0000-0000-0000-00000000f294', v_org, 'support_case.message_sent', v_user, jsonb_build_object('direction', 'inbound', 'channel', 'in_app'), 1)
  ON CONFLICT (id) DO NOTHING;
  SELECT id INTO v_direction_id
    FROM public.lookup_definitions
   WHERE category = 'support_message_direction'
     AND scope_type = 'global'
     AND organization_id IS NULL
   LIMIT 1;
  SELECT id INTO v_channel_id
    FROM public.lookup_definitions
   WHERE category = 'support_message_channel'
     AND scope_type = 'global'
     AND organization_id IS NULL
   LIMIT 1;
  INSERT INTO public.lookup_value_overrides (lookup_definition_id, organization_id, value, metadata) VALUES
    (v_direction_id, v_org, 'inbound', '{"customer_facing": false}'::jsonb),
    (v_channel_id, v_org, 'in_app', '{"customer_facing": false}'::jsonb),
    (v_direction_id, v_other_org, 'inbound', '{"customer_facing": false}'::jsonb),
    (v_direction_id, v_other_org, 'pgtap_foreign_only_direction', '{"customer_facing": true}'::jsonb)
  ON CONFLICT (lookup_definition_id, organization_id, value) DO UPDATE
    SET metadata = EXCLUDED.metadata, status = 'active', archived_at = NULL, updated_at = now();
END $$;

SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000f283', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f283","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
SELECT is(
  public.support_message_is_customer_facing_v1('pgtap_foreign_only_direction', 'in_app'),
  FALSE,
  'a caller cannot use the helper to observe another tenant''s lookup metadata'
);
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000f283', true);
SELECT is(
  public.support_message_is_customer_facing_v1('inbound', 'in_app'),
  FALSE,
  'a tenant-scoped direction overrides the global customer-facing value'
);
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000f289', true);
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f289","role":"authenticated"}', true);
SELECT is(
  public.support_message_is_customer_facing_v1('inbound', 'in_app'),
  FALSE,
  'the tenant override is isolated to each organization'
);
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', true);
SELECT set_config('request.jwt.claim.role', 'anon', true);
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;
SELECT throws_ok(
  'SELECT public.support_message_is_customer_facing_v1(''inbound'', ''in_app'')',
  '42501', NULL,
  'anonymous direct RPC calls are denied'
);
RESET ROLE;

SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000f283', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f283","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*) FROM public.support_messages WHERE id = '00000000-0000-0000-0000-00000000f285'), 0::bigint,
  'tenant direction and channel overrides hide support messages from the client role');
SELECT is((SELECT count(*) FROM public.support_case_events WHERE id = '00000000-0000-0000-0000-00000000f286'), 0::bigint,
  'tenant direction and channel overrides hide support events from the client role');
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000f287', true);
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f287","role":"authenticated"}', true);
SELECT is((SELECT count(*) FROM public.support_messages WHERE id = '00000000-0000-0000-0000-00000000f285'), 0::bigint,
  'tenant direction and channel overrides hide support messages from the sender role');
SELECT is((SELECT count(*) FROM public.support_case_events WHERE id = '00000000-0000-0000-0000-00000000f286'), 0::bigint,
  'tenant direction and channel overrides hide support events from the sender role');
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000f288', true);
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f288","role":"authenticated"}', true);
SELECT is((SELECT count(*) FROM public.support_messages WHERE id = '00000000-0000-0000-0000-00000000f285'), 1::bigint,
  'tenant operator still reads the overridden support message');
SELECT is((SELECT count(*) FROM public.support_case_events WHERE id = '00000000-0000-0000-0000-00000000f286'), 1::bigint,
  'tenant operator still reads the overridden support event');
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000f289', true);
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f289","role":"authenticated"}', true);
SELECT is((SELECT count(*) FROM public.support_messages WHERE id = '00000000-0000-0000-0000-00000000f285'), 0::bigint,
  'a client from another tenant cannot read the support message');
RESET ROLE;

UPDATE public.lookup_value_overrides
   SET metadata = '{"customer_facing": true}'::jsonb, updated_at = now()
 WHERE organization_id = '00000000-0000-0000-0000-00000000f281';
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000f283', true);
SELECT set_config('request.jwt.claims', '{"sub":"00000000-0000-0000-0000-00000000f283","role":"authenticated"}', true);
SET LOCAL ROLE authenticated;
SELECT is((SELECT count(*) FROM public.support_messages WHERE id = '00000000-0000-0000-0000-00000000f285'), 1::bigint,
  'client reads support messages after tenant metadata marks both values customer-facing');
SELECT is((SELECT count(*) FROM public.support_case_events WHERE id = '00000000-0000-0000-0000-00000000f286'), 1::bigint,
  'client reads support events after tenant metadata marks both values customer-facing');
RESET ROLE;
SELECT ok(
  (SELECT count(*) = 2
   FROM pg_policy
   WHERE polname IN ('support_messages_select', 'support_case_events_select')
     AND pg_get_expr(polqual, polrelid) LIKE '%support_message_is_customer_facing_v1%'),
  'both customer-facing support visibility policies use the shared helper'
);
SELECT ok(
  (SELECT count(*) = 2
   FROM pg_policies
   WHERE schemaname = 'public'
     AND policyname IN ('support_messages_select', 'support_case_events_select')
     AND cmd = 'SELECT'
     AND 'authenticated' = ANY (roles)),
  'both RLS policies cover authenticated per-role reads'
);
SELECT ok(
  NOT EXISTS (
    SELECT 1 FROM pg_policy
    WHERE polname IN ('support_messages_select', 'support_case_events_select')
      AND pg_get_expr(polqual, polrelid) LIKE '%support_message_is_customer_facing_v1(organization_id%'
  ),
  'RLS policies do not pass a caller-controlled organization into the helper'
);
SELECT ok(
  NOT EXISTS (
    SELECT 1
    FROM pg_policy
    WHERE polname IN ('support_messages_select', 'support_case_events_select')
      AND pg_get_expr(polqual, polrelid) ~ $$direction IN \('inbound', 'outbound'\)|channel <> 'internal'$$
  ),
  'neither policy carries a copied direction or channel allowlist'
);
SELECT ok(
  (SELECT count(*) = 2
   FROM public.lookup_values lv
   JOIN public.lookup_definitions ld ON ld.id = lv.lookup_definition_id
   WHERE ld.category = 'support_message_direction'
     AND lv.value IN ('inbound', 'outbound')
     AND ld.scope_type = 'global'
     AND ld.organization_id IS NULL
     AND lv.organization_id IS NULL
     AND lv.metadata->>'customer_facing' = 'true'),
  'canonical customer-facing directions are marked in global lookup metadata'
);

SELECT * FROM finish();
ROLLBACK;
