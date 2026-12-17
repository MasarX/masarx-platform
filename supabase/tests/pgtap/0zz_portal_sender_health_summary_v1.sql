-- pgTAP: Portal sender shipment health (#1668). The Portal shipment list reads every count through the scoped
-- api.ui_resource_metrics_v1 read with the payloads below. Each role sees only its own tenant, client or sender:
-- a sender never counts a sibling sender's shipments or requests, a caller filter cannot widen the scope, a denied
-- capability refuses every count and anonymous sessions cannot call the read.
BEGIN;
SET LOCAL search_path TO public, pgtap, extensions, pg_temp;
CREATE EXTENSION IF NOT EXISTS pgtap;
SELECT plan(14);

SELECT ok(EXISTS (
  SELECT 1
  FROM jsonb_array_elements(public.resolve_settings_merged('ui_read_registry',
    public.get_root_scope_type_key_v1(), NULL)->'resources') AS resource
  WHERE resource->>'key' = 'shipments'
    AND resource->'filters' @> '[{"key":"promised_window_end_at","column":"promised_window_end_at","op":"lt"}]'
    AND public.ui_read_projection_columns_v1(resource, 'public.shipments'::regclass) @> ARRAY['promised_window_end_at']),
  'the shipments read declares the late filter on a projected column');
SELECT is((
  SELECT count(*)::int
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  CROSS JOIN LATERAL jsonb_array_elements(sv.value->'resources') AS resource
  WHERE s.category = 'ui_read_registry'
    AND resource->>'key' = 'shipments'
    AND jsonb_typeof(resource->'filters') = 'array'
    AND NOT resource->'filters' @> '[{"key":"promised_window_end_at"}]'), 0,
  'no registry row that defines the shipments filters lacks the late filter');
SELECT ok((
  SELECT sv.value#>'{shipment_reporting,app_keys}' @> '["console","portal"]'
  FROM public.settings s
  JOIN public.settings_versions sv ON sv.id = s.settings_version_id AND sv.scope_hash = s.scope_hash
  WHERE s.category = 'ui_dashboard_config'
    AND s.scope_type = public.get_root_scope_type_key_v1() AND s.scope_id IS NULL),
  'shipment reporting is configured for the Portal as well as the Console');
-- A re-stamped file name that the settings writes do not follow fails here.
SELECT is(
  (SELECT array_agg(DISTINCT sv.system_actor)
     FROM public.settings_versions sv
    WHERE sv.change_reason IN ('Let shipment reads count shipments past their promised delivery window',
                               'Show scoped shipment reporting to Portal senders')),
  ARRAY[COALESCE(
    (SELECT 'migration:' || migration.version || '_' || migration.name || '.sql'
       FROM supabase_migrations.schema_migrations AS migration
      WHERE migration.name = 'portal_sender_shipment_health_v1'),
    'missing applied migration portal_sender_shipment_health_v1')],
  'both settings versions name the migration file that wrote them');
SELECT ok(NOT has_function_privilege('anon', 'api.ui_resource_metrics_v1(text,jsonb,text[])', 'EXECUTE')
  AND NOT has_function_privilege('anon', 'public.ui_resource_metrics_v1(text,jsonb,text[])', 'EXECUTE'),
  'anonymous sessions cannot read shipment health counts');

CREATE FUNCTION pg_temp.test_portal_sender_health_v1()
RETURNS SETOF text LANGUAGE plpgsql AS $test$
DECLARE
  v_org uuid := gen_random_uuid();
  v_other_org uuid := gen_random_uuid();
  v_client uuid := gen_random_uuid();
  v_other_client uuid := gen_random_uuid();
  v_other_org_client uuid := gen_random_uuid();
  v_sender uuid := gen_random_uuid();
  v_sibling_sender uuid := gen_random_uuid();
  v_other_client_sender uuid := gen_random_uuid();
  v_other_org_sender uuid := gen_random_uuid();
  v_denied_sender uuid := gen_random_uuid();
  u_sender uuid := gen_random_uuid();
  u_sibling_sender uuid := gen_random_uuid();
  u_client uuid := gen_random_uuid();
  u_operator uuid := gen_random_uuid();
  u_other_org_operator uuid := gen_random_uuid();
  u_denied_sender uuid := gen_random_uuid();
  v_policy jsonb;
  v_policy_version int;
  v_role record;
  v_counts bigint[];
  -- The payloads PortalShipmentListPage sends (packages/ui/src/portal-sender-health.ts).
  c_late jsonb := '{"op":"and","rules":[{"key":"promised_window_end_at","op":"lt","value":"$now"},
    {"key":"status","op":"ne","value":["delivered","cancelled","return_to_origin"]}]}';
  c_open jsonb := '{"request_outcome":"pending_review"}';
BEGIN
  PERFORM set_config('app.organization_onboarding_source', 'provision_demo_accounts_v1', true);
  INSERT INTO public.organizations (id, name, slug) VALUES
    (v_org, 'Sender health tenant', 'psh-' || v_org),
    (v_other_org, 'Sender health other tenant', 'psh-' || v_other_org);
  PERFORM set_config('app.organization_onboarding_source', '', true);
  INSERT INTO public.clients (id, organization_id, name, slug, status) VALUES
    (v_client, v_org, 'Sender health client', 'psh-' || v_client, 'active'),
    (v_other_client, v_org, 'Sender health other client', 'psh-' || v_other_client, 'active'),
    (v_other_org_client, v_other_org, 'Sender health other tenant client', 'psh-' || v_other_org_client, 'active');
  INSERT INTO public.senders (id, client_id, name, status) VALUES
    (v_sender, v_client, 'Sender health sender', 'active'),
    (v_sibling_sender, v_client, 'Sender health sibling sender', 'active'),
    (v_denied_sender, v_client, 'Sender health denied sender', 'active'),
    (v_other_client_sender, v_other_client, 'Sender health other client sender', 'active'),
    (v_other_org_sender, v_other_org_client, 'Sender health other tenant sender', 'active');
  INSERT INTO public.users (id, organization_id, email, full_name, user_type, status, access_scope_type, access_scope_id) VALUES
    (u_sender, v_org, u_sender || '@example.test', 'Sender user', 'sender_user', 'active', 'sender', v_sender),
    (u_sibling_sender, v_org, u_sibling_sender || '@example.test', 'Sibling sender user', 'sender_user', 'active', 'sender', v_sibling_sender),
    (u_denied_sender, v_org, u_denied_sender || '@example.test', 'Denied sender user', 'sender_user', 'active', 'sender', v_denied_sender),
    (u_client, v_org, u_client || '@example.test', 'Client admin', 'client_admin', 'active', 'client', v_client),
    (u_operator, v_org, u_operator || '@example.test', 'Operator', 'ops_admin', 'active', 'tenant', NULL),
    (u_other_org_operator, v_other_org, u_other_org_operator || '@example.test', 'Other tenant operator', 'ops_admin', 'active', 'tenant', NULL);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_org, ARRAY['ops_admin'], u_operator);
  PERFORM public.provision_rbac_roles_from_templates_v1(v_other_org, ARRAY['ops_admin'], u_other_org_operator);
  INSERT INTO public.rbac_user_role_assignments (organization_id, user_id, role_id, assigned_by_user_id)
  SELECT r.organization_id, u.id, r.id, u.id
  FROM (VALUES (v_org, u_operator), (v_other_org, u_other_org_operator)) AS u(org, id)
  JOIN public.rbac_roles r ON r.organization_id = u.org AND r.key = 'ops_admin'
  ON CONFLICT DO NOTHING;

  -- Shipments: status, and the promise window end relative to now (NULL: no promise yet).
  CREATE TEMP TABLE psh_shipments ON COMMIT DROP AS
  SELECT gen_random_uuid() AS id, f.org, f.client, f.sender, f.label, f.status, f.promise_end
  FROM (VALUES
    (v_org, v_client, v_sender, 'S1-LATE', 'in_transit', statement_timestamp() - interval '1 day'),
    (v_org, v_client, v_sender, 'S1-ONTIME', 'out_for_delivery', statement_timestamp() + interval '1 day'),
    (v_org, v_client, v_sender, 'S1-DELIVERED', 'delivered', statement_timestamp() - interval '2 days'),
    (v_org, v_client, v_sender, 'S1-FAILED', 'delivery_failed', statement_timestamp() - interval '1 day'),
    (v_org, v_client, v_sender, 'S1-PENDING', 'pending', NULL::timestamptz),
    (v_org, v_client, v_sibling_sender, 'S2-LATE', 'in_transit', statement_timestamp() - interval '1 day'),
    (v_org, v_client, v_sibling_sender, 'S2-FAILED', 'delivery_failed', NULL),
    (v_org, v_other_client, v_other_client_sender, 'S3-LATE', 'out_for_delivery', statement_timestamp() - interval '1 day'),
    (v_other_org, v_other_org_client, v_other_org_sender, 'S4-LATE', 'in_transit', statement_timestamp() - interval '1 day'),
    (v_other_org, v_other_org_client, v_other_org_sender, 'S4-CANCELLED', 'cancelled', statement_timestamp() - interval '1 day')
  ) AS f(org, client, sender, label, status, promise_end);
  INSERT INTO public.shipments (id, organization_id, client_id, sender_id, service_type, tracking_number, status,
    box_count, promised_window_end_at)
  SELECT id, org, client, sender, 'delivery', 'PSH-' || label || '-' || left(id::text, 8), status, 1, promise_end
  FROM psh_shipments;

  -- Customer change requests on those shipments: only pending_review is open. A plain support case is not one.
  INSERT INTO public.support_cases (organization_id, client_id, sender_id, resource_type, resource_id, status, metadata)
  SELECT s.org, s.client, s.sender, 'shipment', s.id, r.status,
    CASE WHEN r.outcome IS NULL THEN '{}'::jsonb
      ELSE jsonb_build_object('source', 'public_tracking', 'request_outcome', r.outcome) END
  FROM (VALUES
    ('S1-LATE', 'pending_review', 'open'),
    ('S1-ONTIME', 'pending_review', 'open'),
    ('S1-DELIVERED', 'applied', 'resolved'),
    ('S1-PENDING', NULL, 'open'),
    ('S2-LATE', 'pending_review', 'open'),
    ('S3-LATE', 'pending_review', 'open'),
    ('S4-LATE', 'pending_review', 'open'),
    ('S4-CANCELLED', 'rejected', 'resolved')
  ) AS r(label, outcome, status)
  JOIN psh_shipments s ON s.label = r.label;

  -- The denied sender's own scope refuses shipments.read.
  SELECT policy INTO STRICT v_policy FROM public.resolve_access_control_policy_v1('sender', v_denied_sender, FALSE);
  SELECT version INTO STRICT v_policy_version FROM public.schema_registry
   WHERE category = 'access_control_policy' AND is_active ORDER BY version DESC LIMIT 1;
  v_policy := v_policy || jsonb_build_object('denies', COALESCE(v_policy->'denies', '[]'::jsonb) || jsonb_build_array(
    jsonb_build_object('capability_key', 'shipments.read', 'scope_type', 'sender',
      'scope_id', v_denied_sender::text, 'reason', 'Rollback-only sender health denial')));
  PERFORM public.upsert_settings_value_v1('access_control_policy', 'sender', v_denied_sender, v_policy,
    v_policy_version, 'Rollback-only sender health denial');
  DELETE FROM public.settings_cache WHERE cache_key LIKE 'access_control_policy:%';

  -- [total, active (in transit + out for delivery), exceptions, late, open requests] per role.
  FOR v_role IN
    SELECT * FROM (VALUES
      (u_sender, 'sender_user', ARRAY[5, 2, 1, 2, 2]::bigint[]),
      (u_sibling_sender, 'sibling sender_user', ARRAY[2, 1, 1, 1, 1]::bigint[]),
      (u_client, 'client_admin', ARRAY[7, 3, 2, 3, 3]::bigint[]),
      (u_operator, 'tenant ops_admin', ARRAY[8, 4, 2, 4, 4]::bigint[]),
      (u_other_org_operator, 'other tenant ops_admin', ARRAY[2, 1, 0, 1, 1]::bigint[])
    ) AS roles(user_id, label, expected)
  LOOP
    PERFORM set_config('request.jwt.claim.sub', v_role.user_id::text, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', v_role.user_id, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    v_counts := ARRAY[
      (api.ui_resource_metrics_v1('shipments', '{}', ARRAY['id'])->>'total')::bigint,
      (api.ui_resource_metrics_v1('shipments', '{"status":"in_transit"}', ARRAY['id'])->>'total')::bigint
        + (api.ui_resource_metrics_v1('shipments', '{"status":"out_for_delivery"}', ARRAY['id'])->>'total')::bigint,
      (api.ui_resource_metrics_v1('shipments', '{"status":"delivery_failed"}', ARRAY['id'])->>'total')::bigint,
      (api.ui_resource_metrics_v1('shipments', c_late, ARRAY['id'])->>'total')::bigint,
      (api.ui_resource_metrics_v1('customer_shipment_changes', c_open, ARRAY['id'])->>'total')::bigint];
    SET LOCAL ROLE postgres;
    RETURN NEXT is(v_counts, v_role.expected, v_role.label || ' counts only its own scope');
  END LOOP;

  PERFORM set_config('request.jwt.claim.sub', u_sender::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', u_sender, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT is(ARRAY[
      (api.ui_resource_metrics_v1('shipments', jsonb_build_object('sender_id', v_sibling_sender), ARRAY['id'])->>'total')::bigint,
      (api.ui_resource_metrics_v1('shipments', jsonb_build_object('client_id', v_client), ARRAY['id'])->>'total')::bigint],
    ARRAY[0, 5]::bigint[], 'a sender filter for a sibling or its whole client cannot widen the server scope');
  RETURN NEXT ok(public.ui_dashboard_config_v1()#>'{shipment_reporting,app_keys}' @> '["portal"]',
    'the sender resolves reporting enabled for the Portal');
  SET LOCAL ROLE postgres;

  PERFORM set_config('request.jwt.claim.sub', u_denied_sender::text, true);
  PERFORM set_config('request.jwt.claims', jsonb_build_object('sub', u_denied_sender, 'role', 'authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  RETURN NEXT throws_ok(format('SELECT api.ui_resource_metrics_v1(%L, %L::jsonb, ARRAY[''id''])', 'shipments', c_late),
    '42501', NULL, 'a sender denied shipments.read cannot count late shipments');
  RETURN NEXT throws_ok(format('SELECT api.ui_resource_metrics_v1(%L, %L::jsonb, ARRAY[''id''])', 'customer_shipment_changes', c_open),
    '42501', NULL, 'a sender denied shipments.read cannot count open requests');
  SET LOCAL ROLE postgres;
END;
$test$;

SELECT * FROM pg_temp.test_portal_sender_health_v1();
RESET ROLE;
SELECT * FROM finish();
ROLLBACK;
