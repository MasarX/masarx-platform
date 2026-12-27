-- pgTAP: support message visibility has one lookup-backed rule for both RLS policies.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(12);

SELECT has_function(
  'public',
  'support_message_is_customer_facing_v1',
  ARRAY['text', 'text'],
  'two-argument customer-facing support message helper remains available'
);
SELECT has_function(
  'public',
  'support_message_is_customer_facing_v1',
  ARRAY['uuid', 'text', 'text'],
  'organization-scoped customer-facing support message helper exists'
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
  public.support_message_is_customer_facing_v1(NULL::uuid, 'inbound', 'in_app'),
  TRUE,
  'global customer-facing values remain available through the two-argument compatibility helper'
);
SELECT is(
  public.support_message_is_customer_facing_v1('00000000-0000-0000-0000-000000000001'::uuid, 'inbound', 'in_app'),
  TRUE,
  'global customer-facing values apply to an organization'
);
SELECT ok(
  (SELECT count(*) = 2
   FROM pg_policy
   WHERE polname IN ('support_messages_select', 'support_case_events_select')
     AND pg_get_expr(polqual, polrelid) LIKE '%support_message_is_customer_facing_v1%'),
  'both customer-facing support visibility policies use the shared helper'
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
