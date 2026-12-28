-- pgTAP: support message visibility has one lookup-backed rule for both RLS policies.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(18);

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
  v_tenant_definition_id uuid := '00000000-0000-0000-0000-00000000f284';
BEGIN
  -- The catalog supports a global row and a tenant override for one lookup
  -- identifier. Drop the historical single-scope uniqueness constraints only
  -- inside this transaction so the precedence fixture can exercise both rows.
  ALTER TABLE public.lookup_definitions
    DROP CONSTRAINT IF EXISTS lookup_definitions_category_key;
  ALTER TABLE public.lookup_values
    DROP CONSTRAINT IF EXISTS lookup_values_lookup_definition_id_value_key;

  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Support helper tenant', 'support-helper-' || v_org),
    (v_other_org, 'Support helper other tenant', 'support-helper-' || v_other_org)
  ON CONFLICT (id) DO NOTHING;
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type)
  VALUES (v_user, v_org, v_user || '@example.test', 'Support helper user', 'client_admin', 'active', 'client')
  ON CONFLICT (id) DO NOTHING;
  SELECT id INTO v_direction_id
    FROM public.lookup_definitions
   WHERE category = 'support_message_direction'
     AND scope_type = 'global'
     AND organization_id IS NULL
   LIMIT 1;
  INSERT INTO public.lookup_values (lookup_definition_id, organization_id, value, label, status, metadata)
  VALUES (v_direction_id, v_other_org, 'pgtap_foreign_only_direction', 'Foreign-only direction', 'active', '{"customer_facing": true}'::jsonb)
  ON CONFLICT DO NOTHING;
  INSERT INTO public.lookup_definitions (id, category, organization_id, scope_type, is_mutable)
  VALUES (v_tenant_definition_id, 'support_message_direction', v_org, 'tenant', true);
  INSERT INTO public.lookup_values (lookup_definition_id, organization_id, value, label, status, metadata)
  VALUES (v_tenant_definition_id, v_org, 'inbound', 'Tenant inbound override', 'active', '{"customer_facing": false}'::jsonb);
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
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000f282', true);
SELECT is(
  public.support_message_is_customer_facing_v1('inbound', 'in_app'),
  TRUE,
  'the tenant override does not cross into a different organization'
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
