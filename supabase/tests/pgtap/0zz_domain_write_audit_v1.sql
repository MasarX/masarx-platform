-- pgTAP: AUD-04 domain mutation and sensitive-access audit boundaries.
BEGIN;
SET LOCAL search_path TO public, extensions, pg_temp;
SELECT plan(30);

SELECT ok(to_regprocedure('public.audit_domain_write_capture_v1()') IS NOT NULL,
  'domain write capture trigger function exists');
SELECT ok(to_regprocedure('public.audit_sensitive_access_v1(text,text,text,jsonb,uuid)') IS NOT NULL,
  'sensitive access audit function exists');
SELECT ok(to_regprocedure('api.audit_sensitive_access_v1(text,text,text,jsonb,uuid)') IS NOT NULL,
  'API sensitive access audit wrapper exists');
SELECT ok(to_regprocedure('public.ui_get_shipment_pod_asset_download_v1(uuid,uuid)') IS NOT NULL,
  'POD download RPC exists at the canonical boundary');
SELECT is((SELECT prosrc LIKE '%security.sensitive_exported%' FROM pg_proc
  WHERE oid = 'public.tenant_export_page_v1(text,uuid,integer)'::regprocedure), true,
  'tenant export emits one sensitive export event at the first page');

SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.shipments'::regclass AND tgname = 'audit_domain_shipments'),
  'shipment status and COD trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.shipment_actions'::regclass AND tgname = 'audit_domain_shipment_actions'),
  'shipment action POD trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.settlement_events'::regclass AND tgname = 'audit_domain_settlement_events'),
  'settlement event trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.finance_events'::regclass AND tgname = 'audit_domain_finance_events'),
  'finance event trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.tasks'::regclass AND tgname = 'audit_domain_tasks'),
  'manual task reassignment trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.route_run_assignments'::regclass AND tgname = 'audit_domain_route_assignments'),
  'route assignment trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.tabular_import_runs'::regclass AND tgname = 'audit_domain_import_runs'),
  'import lifecycle trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.contactless_pod_submissions'::regclass AND tgname = 'audit_domain_pod_submissions'),
  'contactless POD trigger is installed');
SELECT ok(EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.route_stops'::regclass AND tgname = 'audit_domain_route_stop_pod'),
  'route-stop POD metadata trigger is installed');

SELECT ok(NOT has_function_privilege('authenticated', 'public.audit_sensitive_access_v1(text,text,text,jsonb,uuid)', 'EXECUTE'),
  'authenticated callers cannot invoke the sensitive access sink directly');
SELECT ok(NOT has_function_privilege('authenticated', 'api.audit_sensitive_access_v1(text,text,text,jsonb,uuid)', 'EXECUTE'),
  'authenticated callers cannot invoke the API sensitive access sink directly');
SELECT ok(has_function_privilege('service_role', 'public.audit_sensitive_access_v1(text,text,text,jsonb,uuid)', 'EXECUTE'),
  'service-role canonical callers can emit sensitive access events');
SELECT ok(has_function_privilege('service_role', 'api.audit_sensitive_access_v1(text,text,text,jsonb,uuid)', 'EXECUTE'),
  'service-role Edge callers can use the API sensitive access wrapper');
SELECT ok(NOT has_function_privilege('anon', 'public.audit_sensitive_access_v1(text,text,text,jsonb,uuid)', 'EXECUTE'),
  'anonymous callers cannot emit sensitive access events');
SELECT ok(NOT has_function_privilege('anon', 'api.audit_sensitive_access_v1(text,text,text,jsonb,uuid)', 'EXECUTE'),
  'anonymous callers cannot use the API audit wrapper');

SET LOCAL ROLE authenticated;
SELECT throws_ok(
  $$SELECT public.audit_sensitive_access_v1('security.sensitive_downloaded', 'fixture', 'fixture', '{}'::jsonb, '00000000-0000-0000-0000-000000000001'::uuid)$$,
  '42501', NULL, 'direct authenticated invocation of the public sink is denied');
SELECT throws_ok(
  $$SELECT api.audit_sensitive_access_v1('security.sensitive_downloaded', 'fixture', 'fixture', '{}'::jsonb, '00000000-0000-0000-0000-000000000001'::uuid)$$,
  '42501', NULL, 'direct authenticated invocation of the API wrapper is denied');
RESET ROLE;

-- Exercise the trigger rather than matching its dynamically composed action names.
CREATE TEMP TABLE shipment_actions (id uuid DEFAULT gen_random_uuid(), organization_id uuid DEFAULT gen_random_uuid(), action_type text);
CREATE TRIGGER capture AFTER INSERT ON pg_temp.shipment_actions
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1();
INSERT INTO pg_temp.shipment_actions (action_type) VALUES ('status_override'), ('pod');
SELECT is((SELECT e.action FROM public.audit_events e JOIN pg_temp.shipment_actions a
  ON e.organization_id = a.organization_id AND e.resource_id = a.id::text WHERE a.action_type = 'status_override'),
  'operations.shipment_status_overridden', 'shipment status overrides use a structured action');
SELECT is((SELECT e.action FROM public.audit_events e JOIN pg_temp.shipment_actions a
  ON e.organization_id = a.organization_id AND e.resource_id = a.id::text WHERE a.action_type = 'pod'),
  'operations.shipment_pod_changed', 'POD changes use a structured action');

-- Exercise actual PostgreSQL trigger cloning with leaf names unrelated to the logical tables.
CREATE TEMP TABLE audit_shipments (id uuid DEFAULT gen_random_uuid(), organization_id uuid DEFAULT gen_random_uuid(),
  status text, cod_amount numeric, cod_currency text) PARTITION BY HASH (id);
CREATE TEMP TABLE shipment_leaf PARTITION OF pg_temp.audit_shipments FOR VALUES WITH (MODULUS 1, REMAINDER 0);
CREATE TRIGGER capture AFTER UPDATE ON pg_temp.audit_shipments
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1('shipments');
INSERT INTO pg_temp.audit_shipments (status) VALUES ('pending');
UPDATE pg_temp.audit_shipments SET status = 'delivered';
SELECT is((SELECT e.action FROM public.audit_events e JOIN pg_temp.audit_shipments s
  ON e.organization_id = s.organization_id AND e.resource_id = s.id::text WHERE e.metadata->>'table_name' = 'shipments'),
  'operations.shipment_status_overridden', 'shipment partitions record the logical shipment event');

CREATE TEMP TABLE audit_finance (id uuid DEFAULT gen_random_uuid(), organization_id uuid DEFAULT gen_random_uuid(),
  event_type text) PARTITION BY HASH (id);
CREATE TEMP TABLE finance_leaf PARTITION OF pg_temp.audit_finance FOR VALUES WITH (MODULUS 1, REMAINDER 0);
CREATE TRIGGER capture AFTER INSERT ON pg_temp.audit_finance
  FOR EACH ROW EXECUTE FUNCTION public.audit_domain_write_capture_v1('finance_events');
INSERT INTO pg_temp.audit_finance (event_type) VALUES ('cod_adjustment');
SELECT is((SELECT e.action FROM public.audit_events e JOIN pg_temp.audit_finance f
  ON e.organization_id = f.organization_id AND e.resource_id = f.id::text WHERE e.metadata->>'table_name' = 'finance_events'),
  'operations.cod_adjusted', 'finance partitions record the logical finance event');

SELECT is((SELECT prosrc LIKE '%correlation_id%' FROM pg_proc
  WHERE oid = 'public.audit_domain_write_capture_v1()'::regprocedure), true,
  'domain events retain correlation metadata');
SELECT is((SELECT prosrc LIKE '%v_org UUID := p_organization_id%' AND prosrc LIKE '%explicit tenant scope%' FROM pg_proc
  WHERE oid = 'public.audit_sensitive_access_v1(text,text,text,jsonb,uuid)'::regprocedure), true,
  'sensitive access requires explicit tenant attribution');
SELECT is((SELECT prosrc LIKE '%audit_sensitive_access_v1%' FROM pg_proc
  WHERE oid = 'public.ui_get_shipment_pod_asset_download_v1(uuid,uuid)'::regprocedure), true,
  'POD download records a sensitive access event');
SELECT is((SELECT provolatile::text FROM pg_proc
  WHERE oid = 'api.ui_get_shipment_pod_asset_download_v1(uuid,uuid)'::regprocedure), 'v',
  'PostgREST must execute the POD API POST in a read-write transaction');

SELECT * FROM finish();
ROLLBACK;
