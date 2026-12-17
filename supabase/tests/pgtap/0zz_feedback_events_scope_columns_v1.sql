-- feedback_events read resource maps every customer partition column (#2558).
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(3);

CREATE TEMP TABLE feedback_resource ON COMMIT DROP AS
SELECT resource FROM jsonb_array_elements(public.resolve_settings_merged('ui_read_registry',
  public.get_root_scope_type_key_v1(), NULL)->'resources') resource
WHERE resource->>'key' = 'feedback_events';

SELECT is((SELECT count(*) FROM pg_temp.feedback_resource), 1::bigint,
  'feedback_events is registered once in the read registry');
SELECT is((SELECT resource->'scope_columns' FROM pg_temp.feedback_resource),
  jsonb_build_object('tenant', 'organization_id', 'client', 'client_id', 'sender', 'sender_id'),
  'feedback_events maps tenant, client and sender scope columns');
SELECT is((SELECT resource->'read_scope_types' FROM pg_temp.feedback_resource),
  jsonb_build_array('tenant', 'platform'),
  'feedback_events keeps tenant and platform read scope types');

SELECT * FROM finish();
ROLLBACK;
