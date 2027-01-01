-- The Console and Portal menus: every item opens a page and somebody can open it.
-- navigation-menu.test.ts of Console V2 reads the Console list below and checks that each address is a real page and that
-- the capability is the one the page checks; portal-frame-menu.test.ts checks the Portal addresses. Change the menu, and this list, together.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT no_plan();

CREATE TEMP TABLE menu_items AS
SELECT s.scope_type, s.scope_id, app, section->>'id' AS section_id, item,
       COALESCE(item->>'route', item->>'href') AS address, item->>'capability' AS capability
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
 CROSS JOIN LATERAL unnest(ARRAY['console', 'portal']) app
 CROSS JOIN LATERAL jsonb_array_elements(sv.value#>ARRAY['apps', app, 'sections']) section
 CROSS JOIN LATERAL jsonb_array_elements(section->'items') item
 WHERE s.category = 'ui_navigation';

SELECT results_eq($$SELECT address, capability FROM menu_items WHERE scope_id IS NULL AND app = 'console' ORDER BY address COLLATE "C"$$, $$VALUES
  -- console menu: start
  ('/', NULL::text),
  ('/catalog/lookups', 'lookups.read'),
  ('/catalog/service-offerings', 'service_offerings.read'),
  ('/console/automation/marketplace', 'automation_marketplace.read'),
  ('/console/automation/marketplace/connections', 'automation_marketplace.manage_connections'),
  ('/console/automation/marketplace/installs', 'automation_marketplace.read'),
  ('/console/automation/marketplace/reviews', 'automation_marketplace.review'),
  ('/console/catalog/service-offerings', 'agreements.read'),
  ('/console/integrations/plugins', 'integration_plugins.read'),
  ('/console/integrations/provider-auth', 'provider_auth.read'),
  ('/console/marketplace/contracts', 'marketplace_contracts.read'),
  ('/console/marketplace/disputes', 'marketplace_disputes.read'),
  ('/console/marketplace/settlements', 'marketplace_contracts.read'),
  ('/console/observability/domain-events', 'observability.read'),
  ('/console/observability/workflow-runs', 'workflow_runs.read'),
  ('/console/operations/customer-shipment-changes', 'shipments.read'),
  ('/console/operations/exceptions/dispatch_exception_review', 'tasks.read'),
  ('/console/operations/exceptions/dispatch_exception_review_mine', 'tasks.read'),
  ('/console/operations/exceptions/mis_sort_exceptions', 'baskets.read'),
  ('/console/operations/exceptions/sla_deadline_alerts', 'tasks.read'),
  ('/console/operations/exceptions/unassigned_exceptions', 'tasks.read'),
  ('/console/operations/exceptions/wrong_zone_exceptions', 'baskets.read'),
  ('/console/operations/pickups/failures', 'shipments.read'),
  ('/console/operations/pickups/requests', 'shipments.read'),
  ('/console/operations/pickups/waves', 'shipments.read'),
  ('/console/operations/public-tracking-requests', 'shipments.read'),
  ('/console/organizations/requests', 'organizations.read'),
  ('/console/resources/addresses', 'addresses.read'),
  ('/console/resources/decision_log?decision_category=http_response_emitted&resource_type=webhook_inbox', 'audit_log.read'),
  ('/console/resources/handling_units', 'handling_units.read'),
  ('/console/resources/manual_review_tasks?task_type=settings_approval', 'manual_review.read'),
  ('/console/resources/operation_templates', 'integrations.read'),
  ('/console/resources/organizations', 'organizations.read'),
  ('/console/resources/providers', 'integrations.read'),
  ('/console/resources/return_to_branch_shipments', 'shipments.read'),
  ('/console/resources/route_plans', 'route_plans.read'),
  ('/console/resources/route_stops', 'routes.read'),
  ('/console/resources/routes', 'routes.read'),
  ('/console/resources/scan_events', 'scan_events.read'),
  ('/console/resources/settings_category_registry', 'settings.read'),
  ('/console/resources/settings_resolution_log', 'observability.read'),
  ('/console/resources/shipment_actions', 'shipments.read'),
  ('/console/resources/shipment_boxes', 'shipments.read'),
  ('/console/resources/shipment_reference_numbers', 'shipments.read'),
  ('/console/resources/shipments', 'shipments.read'),
  ('/console/resources/user_devices', 'user_devices.read'),
  ('/console/resources/users', 'users.read'),
  ('/console/resources/warehouse_transfer_items', 'warehouse_transfers.read'),
  ('/console/resources/warehouse_transfers', 'warehouse_transfers.read'),
  ('/console/resources/webhook_inbox', 'webhooks.read'),
  ('/console/resources/webhook_log', 'audit_log.read'),
  ('/console/resources/webhook_sources', 'webhooks.read'),
  ('/console/resources/workflow_run_steps', 'workflow_runs.read'),
  ('/console/resources/workflow_runs', 'workflow_runs.read'),
  ('/console/resources/workflow_template_steps', 'workflow_runs.read'),
  ('/console/resources/zone_districts', 'zones.read'),
  ('/console/resources/zones', 'zones.read'),
  ('/console/security/token-rotation', 'token_rotation.read'),
  ('/console/workflows/queue', 'manual_review.read'),
  ('/console/workflows/requests', 'requests.read'),
  ('/console/workflows/tasks', 'manual_review.read'),
  ('/console/workflows/templates', 'workflow_runs.read'),
  ('/customers/clients', 'clients.read'),
  ('/customers/recipients', 'recipients.read'),
  ('/customers/senders', 'senders.read'),
  ('/finance/bank-recon', 'finance.read'),
  ('/finance/billing', 'billing.read'),
  ('/finance/cod', 'cod.read'),
  ('/finance/disputes', 'disputes.read'),
  ('/finance/ledger', 'finance.read'),
  ('/finance/settlements', 'settlements.read'),
  ('/insights/api-gateway', 'api_gateway.read'),
  ('/insights/audit', 'audit_log.read'),
  ('/insights/decisions', 'observability.read'),
  ('/insights/reporting', 'insights.read'),
  ('/insights/traces', 'observability.read'),
  ('/insights/ui-events', 'observability.read'),
  ('/integrations/catalog', 'integration_plugins.read'),
  ('/integrations/credentials', 'provider_auth.read'),
  ('/integrations/customer-migration', 'integration_plugins.read'),
  ('/integrations/health', 'integrations.read'),
  ('/integrations/intake', 'webhooks.read'),
  ('/integrations/mapping', 'mappings.read'),
  ('/integrations/plugin-studio', 'integration_plugins.write'),
  ('/integrations/sources', 'webhooks.read'),
  ('/integrations/webhook-tester', 'webhooks.read'),
  ('/network/branches', 'branches.read'),
  ('/network/geocoding', 'network.read'),
  ('/network/marketplace', 'marketplace.read'),
  ('/network/participant-applications', 'marketplace_participant_requests.read'),
  ('/network/partners', 'marketplace.read'),
  ('/network/zones', 'zones.read'),
  ('/operate/amend-cancel', 'shipments.write'),
  ('/operate/baskets', 'baskets.read'),
  ('/operate/exceptions', 'tasks.read'),
  ('/operate/fleet/driver-applications', 'fleet.read'),
  ('/operate/fleet/drivers', 'fleet.read'),
  ('/operate/fleet/vehicles', 'fleet.read'),
  ('/operate/tracking-map', 'shipments.read'),
  ('/platform/access', 'access_policy.read'),
  ('/platform/account', 'organizations.read'),
  ('/platform/alerts', 'alerts.read'),
  ('/platform/auth-email', 'settings.read'),
  ('/platform/commands', 'audit_log.read'),
  ('/platform/config', 'settings.read'),
  ('/platform/exports', 'platform_exports.create'),
  ('/platform/feature-flags', 'feature_flags.read'),
  ('/platform/imports', 'imports.read'),
  ('/platform/labels', 'labels.read'),
  ('/platform/mobile-policy', 'settings.read'),
  ('/platform/onboarding-readiness', 'settings.read'),
  ('/platform/organization-settings', 'settings.read'),
  ('/platform/organizations', 'organizations.read'),
  ('/platform/plans', 'saas_plans.read'),
  ('/platform/records', 'settings.read'),
  ('/platform/release-proof', 'settings.read'),
  ('/platform/releases', NULL),
  ('/platform/subscription', 'saas_billing.read'),
  ('/platform/tenants', 'organizations.read'),
  ('/platform/users', 'users.read'),
  ('/platform/warehouse', 'warehouse.read'),
  ('/support/cases', 'support.read'),
  ('/workflows/bindings', 'workflows.read'),
  ('/workflows/overlaps', 'workflows.read')
  -- console menu: end
$$, 'the default Console menu holds these pages, each with the capability its page checks');

SELECT results_eq($$
  SELECT section_id, item->>'required_scope_type', item->>'label', item->>'label_ar'
    FROM menu_items WHERE scope_id IS NULL AND app = 'console' AND address = '/platform/exports'$$,
  $$VALUES ('platform', 'platform', 'Cross-tenant exports', 'تصدير متعدد المستأجرين')$$,
  'the default export entry is platform-only and has both translations');

SELECT results_eq($$SELECT address, capability FROM menu_items WHERE scope_id IS NULL AND app = 'portal' ORDER BY address COLLATE "C"$$, $$VALUES
  -- portal menu: start
  ('/portal', NULL::text),
  ('/portal/access', NULL),
  ('/portal/access-policy', 'access_policy.read'),
  ('/portal/commands', NULL),
  ('/portal/help', NULL),
  ('/portal/help/requests', 'support.read'),
  ('/portal/integrations/mappings', 'integrations.read'),
  ('/portal/labels/designer', 'label_design.read'),
  ('/portal/marketplace/contracts', 'marketplace_contracts.read'),
  ('/portal/marketplace/network', 'marketplace_participants.read'),
  ('/portal/marketplace/private-pools', 'marketplace_requests.read'),
  ('/portal/marketplace/provider', 'marketplace_offers.read'),
  ('/portal/marketplace/requests', 'marketplace_requests.read'),
  ('/portal/marketplace/requests/new', 'marketplace_requests.write'),
  ('/portal/marketplace/settlements', 'marketplace_contracts.read'),
  ('/portal/marketplace/work-packages', 'marketplace_work_packages.read'),
  ('/portal/money', 'client_statements.read'),
  ('/portal/operations/customer-shipment-changes', 'shipments.read'),
  ('/portal/operations/exceptions', 'tasks.read'),
  ('/portal/operations/exceptions/dispatch_exception_review', 'tasks.read'),
  ('/portal/operations/exceptions/dispatch_exception_review_mine', 'tasks.read'),
  ('/portal/operations/exceptions/mis_sort_exceptions', 'baskets.read'),
  ('/portal/operations/exceptions/sla_deadline_alerts', 'tasks.read'),
  ('/portal/operations/exceptions/unassigned_exceptions', 'tasks.read'),
  ('/portal/operations/exceptions/wrong_zone_exceptions', 'baskets.read'),
  ('/portal/operations/pickups/failures', 'shipments.read'),
  ('/portal/operations/pickups/requests', 'shipments.read'),
  ('/portal/operations/pickups/waves', 'shipments.read'),
  ('/portal/operations/public-tracking-requests', 'shipments.read'),
  ('/portal/operations/routes', 'routes.read'),
  ('/portal/releases', NULL),
  ('/portal/resources/addresses', 'addresses.read'),
  ('/portal/resources/basket_items', 'baskets.read'),
  ('/portal/resources/basket_transitions', 'baskets.read'),
  ('/portal/resources/baskets', 'baskets.read'),
  ('/portal/resources/cod_entries', 'cod.read'),
  ('/portal/resources/handling_units', 'handling_units.read'),
  ('/portal/resources/label_jobs', 'labels.read'),
  ('/portal/resources/labels', 'labels.download'),
  ('/portal/resources/recipients', 'recipients.read'),
  ('/portal/resources/return_to_branch_shipments', 'shipments.read'),
  ('/portal/resources/route_plans', 'route_plans.read'),
  ('/portal/resources/route_stops', 'routes.read'),
  ('/portal/resources/scan_events', 'scan_events.read'),
  ('/portal/resources/shipment_actions', 'shipments.read'),
  ('/portal/resources/shipment_boxes', 'shipments.read'),
  ('/portal/resources/shipment_reference_numbers', 'shipments.read'),
  ('/portal/resources/shipments', 'shipments.read'),
  ('/portal/resources/user_devices', 'user_devices.read'),
  ('/portal/resources/warehouse_transfer_items', 'warehouse_transfers.read'),
  ('/portal/resources/warehouse_transfers', 'warehouse_transfers.read'),
  ('/portal/resources/zone_districts', 'zones.read'),
  ('/portal/resources/zones', 'zones.read'),
  ('/portal/settings/readiness', 'settings.read'),
  ('/portal/settings/request', 'settings.request'),
  ('/portal/tracking', 'shipments.read'),
  ('/portal/workflows/queue', 'manual_review.read'),
  ('/portal/workflows/runs', 'workflow_runs.read'),
  ('/portal/workflows/templates', 'workflow_runs.read')
  -- portal menu: end
$$, 'the default Portal menu holds these pages');

SELECT is_empty($$
  SELECT DISTINCT app, address, capability FROM menu_items
   WHERE scope_id IS NULL AND capability IS NOT NULL AND capability NOT IN (
     SELECT held FROM jsonb_array_elements(public.resolve_settings_merged('access_control_policy', 'global', NULL)->'roles') role
      CROSS JOIN LATERAL jsonb_array_elements_text(role->'capability_keys') held
     UNION
     SELECT permission.value FROM public.rbac_role_template_permissions held
       JOIN public.rbac_role_templates template ON template.id = held.role_template_id AND template.key = 'super_admin'
       JOIN public.lookup_values permission ON permission.id = held.permission_id)$$,
  'every menu item names a capability some role holds');
CREATE TEMP TABLE added_pages AS SELECT unnest(ARRAY['/operate/amend-cancel', '/operate/tracking-map', '/operate/exceptions',
  '/workflows/overlaps', '/insights/reporting', '/insights/traces', '/insights/ui-events', '/platform/records',
  '/portal/resources/cod_entries', '/portal/money', '/portal/help/requests']) AS address;
SELECT is_empty($$SELECT scope_type, scope_id, app, item->>'id' FROM menu_items GROUP BY 1, 2, 3, 4
   HAVING count(*) > 1 AND bool_or(address IN (SELECT address FROM added_pages))$$, 'the added items have an id of their own');
SELECT is_empty($$SELECT address FROM menu_items JOIN added_pages USING (address)
   WHERE COALESCE(item->>'label', '') = '' OR COALESCE(item->>'label_ar', '') = ''$$,
  'the added items have an English and an Arabic name');
SELECT is_empty($$
  SELECT copy.scope_type, copy.scope_id, wanted.address
    FROM (SELECT DISTINCT scope_type, scope_id FROM menu_items) copy
   CROSS JOIN added_pages wanted
   WHERE NOT EXISTS (SELECT 1 FROM menu_items m WHERE m.scope_type = copy.scope_type
     AND m.scope_id IS NOT DISTINCT FROM copy.scope_id AND m.address = wanted.address)$$,
  'every stored menu, global or of a tenant, client or sender, has the added pages');
SELECT is_empty($$SELECT scope_id FROM menu_items WHERE address = '/platform/planning-os'$$, 'no menu offers the page that does not exist');
SELECT results_eq($$SELECT address, capability, item->'menu_scopes' FROM menu_items WHERE scope_id IS NULL AND app = 'portal'
    AND address IN ('/portal/resources/cod_entries', '/portal/money', '/portal/help/requests') ORDER BY 1$$,
  $$VALUES ('/portal/help/requests', 'support.read', '["sender", "client"]'::jsonb),
           ('/portal/money', 'client_statements.read', '["sender", "client"]'::jsonb),
           ('/portal/resources/cod_entries', 'cod.read', '[]'::jsonb)$$,
  'the Portal offers support requests and money to clients and senders');

CREATE FUNCTION pg_temp.test_menu() RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_user uuid := gen_random_uuid();
  v_role text;
  v_open text[];
BEGIN
  INSERT INTO public.organizations(id, name, slug) VALUES (v_org, 'Menu', 'menu-' || v_org);
  INSERT INTO public.users(id, organization_id, email, full_name, user_type, status, access_scope_type)
    VALUES (v_user, v_org, v_user || '@example.test', 'Menu', 'ops_admin', 'active', 'tenant');
  PERFORM set_config('request.jwt.claim.sub', v_user::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_user, 'role', 'authenticated')::text, true);

  FOREACH v_role IN ARRAY ARRAY['ops_admin', 'finance_viewer'] LOOP
    SET LOCAL ROLE postgres;
    UPDATE public.users SET user_type = v_role WHERE id = v_user;
    SET LOCAL ROLE authenticated;
    SELECT array_agg(COALESCE(item->>'route', item->>'href')) INTO v_open
      FROM jsonb_path_query(public.ui_navigation_v1('console'), 'lax $.**') item
     WHERE jsonb_typeof(item) = 'object' AND COALESCE(item->>'route', item->>'href') IS NOT NULL
       AND COALESCE(item->>'disabled_reason', '') = '';
    RETURN NEXT is(v_open @> ARRAY['/operate/amend-cancel', '/operate/tracking-map', '/operate/exceptions'], v_role = 'ops_admin',
      v_role || CASE WHEN v_role = 'ops_admin' THEN ' is offered' ELSE ' is not offered' END || ' the operations pages');
  END LOOP;

  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'anon', true);
  PERFORM set_config('request.jwt.claims', '{"role":"anon"}', true);
  SET LOCAL ROLE anon;
  RETURN NEXT throws_ok('SELECT api.ui_navigation_v1(''console'')', '42501', NULL::text, 'anon gets no menu');
  SET LOCAL ROLE postgres;
END;
$test$;

SELECT * FROM pg_temp.test_menu();
SELECT * FROM finish();
ROLLBACK;
