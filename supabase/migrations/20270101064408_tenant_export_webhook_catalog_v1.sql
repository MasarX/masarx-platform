-- Webhook exports use the catalog projections even when the reader bypasses RLS.
BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL search_path TO pg_catalog, public, pg_temp;

-- The child views match destination, organization and client together. The
-- registry's relation mode additionally checks the current client owner for
-- every row, including the destination itself. Resolve the views at apply time
-- so a missing contract aborts the migration instead of breaking all manifests.
INSERT INTO public.tenant_export_registry_v1
  (dataset_key, source_schema, source_table, scope_mode, tenant_column,
   relation_table, relation_fk_column, sort_order)
SELECT v.relname, 'api', v.relname, 'relation', 'organization_id',
       owner_view.relname, 'client_id', catalog.sort_order
FROM (VALUES
  ('api.webhook_destinations'::regclass, 370),
  ('api.webhook_subscriptions'::regclass, 371),
  ('api.webhook_destination_state_transitions'::regclass, 372),
  ('api.webhook_test_events'::regclass, 373)
) catalog(source_oid, sort_order)
JOIN pg_class v ON v.oid = catalog.source_oid
JOIN pg_class owner_view ON owner_view.oid = 'api.clients'::regclass
-- Accept either an earlier automatic registration or an excluded dataset.
ON CONFLICT (dataset_key) DO UPDATE SET
  source_schema = EXCLUDED.source_schema,
  source_table = EXCLUDED.source_table,
  scope_mode = EXCLUDED.scope_mode,
  tenant_column = EXCLUDED.tenant_column,
  relation_table = EXCLUDED.relation_table,
  relation_fk_column = EXCLUDED.relation_fk_column,
  relation_tenant_column = EXCLUDED.relation_tenant_column,
  sort_order = EXCLUDED.sort_order,
  enabled = true;

COMMIT;
